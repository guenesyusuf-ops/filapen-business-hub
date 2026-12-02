import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';
import { CsBotContext } from './cs-auth';

export interface DraftInput {
  ticketId: string;
  draftGroupId?: string; // gesetzt = neue Version eines bestehenden Entwurfs
  customerMessageId?: string;
  subject?: string;
  body?: string;
  recipients?: string[];
  attachments?: Array<{ name?: string; sha256?: string; key?: string }>;
  plannedActions?: Array<{ type: string; params?: any }>;
  knowledgeRefs?: Array<{ knowledgeId: string; versionNum: number }>;
  kcRelease?: any;
  /** Weitere Tickets (zusammengehörige Mehrfachanfragen), die DIESE eine Antwort mit abdeckt.
   *  Nach erfolgreichem Versand werden sie automatisch abgeschlossen. Fachliche Zuordnung: Lea/Grokbot (KC-0182). */
  coveredTicketIds?: string[];
  /** Strukturierte Recherche-Doku (z. B. Shopify-Abgleich) — für Grokbots Nachvollziehbarkeit. */
  researchNotes?: any;
}

/** Deterministische Serialisierung (Schlüssel rekursiv sortiert) für reproduzierbare Prüfsummen. */
function stableStringify(v: any): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',')}}`;
}

@Injectable()
export class CsDraftService {
  constructor(private readonly prisma: PrismaService, private readonly audit: CsAuditService) {}

  /**
   * Kanonische Darstellung ALLER versandrelevanten Inhalte → SHA-256.
   * Reihenfolge-stabil: Empfänger und Aktionen werden normalisiert sortiert.
   */
  computeChecksum(d: {
    subject?: string | null;
    body?: string | null;
    recipients?: any;
    attachments?: any;
    plannedActions?: any;
    customerMessageId?: string | null;
  }): string {
    const recipients = Array.isArray(d.recipients) ? [...d.recipients].map((r) => String(r).trim().toLowerCase()).sort() : [];
    const attachments = Array.isArray(d.attachments)
      ? [...d.attachments].map((a) => ({ name: a?.name ?? null, sha256: a?.sha256 ?? null, key: a?.key ?? null })).sort((x, y) => stableStringify(x).localeCompare(stableStringify(y)))
      : [];
    const plannedActions = Array.isArray(d.plannedActions)
      ? [...d.plannedActions].map((a) => ({ type: a?.type ?? null, params: a?.params ?? null })).sort((x, y) => stableStringify(x).localeCompare(stableStringify(y)))
      : [];
    const canonical = stableStringify({
      subject: (d.subject ?? '').trim(),
      body: (d.body ?? '').replace(/\r\n/g, '\n').trim(),
      recipients,
      attachments,
      plannedActions,
      customerMessageId: d.customerMessageId ?? null,
    });
    return createHash('sha256').update(canonical, 'utf8').digest('hex');
  }

  /** Lea reicht einen Entwurf ein; jede Änderung erzeugt eine NEUE Version. */
  async submit(bot: CsBotContext, input: DraftInput) {
    const ticket = await this.prisma.csTicket.findFirst({ where: { id: input.ticketId, orgId: bot.orgId } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');

    const groupId = input.draftGroupId ?? randomUUID();
    if (input.draftGroupId) {
      const belongs = await this.prisma.csDraft.findFirst({ where: { orgId: bot.orgId, draftGroupId: input.draftGroupId, ticketId: input.ticketId }, select: { id: true } });
      if (!belongs) throw new BadRequestException('Unbekannte Entwurfs-ID für dieses Ticket');
    }
    const max = await this.prisma.csDraft.aggregate({ where: { draftGroupId: groupId }, _max: { versionNum: true } });
    const versionNum = (max._max.versionNum ?? 0) + 1;
    const checksum = this.computeChecksum(input);

    // Abgedeckte Tickets validieren: nur existierende Tickets DIESER Org; das eigene Ticket nie doppelt.
    let coveredTicketIds: string[] = [];
    if (Array.isArray(input.coveredTicketIds) && input.coveredTicketIds.length) {
      const wanted = [...new Set(input.coveredTicketIds.map((x) => String(x)))].filter((x) => x && x !== input.ticketId);
      if (wanted.length) {
        const found = await this.prisma.csTicket.findMany({ where: { orgId: bot.orgId, id: { in: wanted } }, select: { id: true } });
        coveredTicketIds = found.map((t) => t.id);
        const missing = wanted.filter((w) => !coveredTicketIds.includes(w));
        if (missing.length) throw new BadRequestException(`Unbekannte abgedeckte Ticket-ID(s): ${missing.join(', ')}`);
      }
    }

    const draft = await this.prisma.$transaction(async (tx) => {
      // frühere Versionen als überholt markieren
      await tx.csDraft.updateMany({ where: { orgId: bot.orgId, draftGroupId: groupId, status: 'submitted' }, data: { status: 'superseded' } });
      // KONKURRIERENDE Entwürfe desselben Tickets aus ANDEREN Gruppen ebenfalls überholen → es bleibt
      // IMMER nur EIN eingereichter Entwurf je Ticket (Grokbot prüft stets den aktuellen). Schützt gegen
      // Reste paralleler Läufe; die v-Sperre (nur 'submitted' prüfbar) bleibt dadurch eindeutig.
      await tx.csDraft.updateMany({ where: { orgId: bot.orgId, ticketId: input.ticketId, status: 'submitted', draftGroupId: { not: groupId } }, data: { status: 'superseded' } });
      // Durch diese gemeinsame Antwort abgedeckte Tickets: offene draft_request-Aufträge entwerten →
      // kein paralleler Eigen-Entwurf der Geschwister-Tickets, bis gesendet (dann werden sie geschlossen).
      if (coveredTicketIds.length) {
        await tx.csBotTask.updateMany({ where: { orgId: bot.orgId, ticketId: { in: coveredTicketIds }, type: 'draft_request', status: { in: ['queued', 'claimed', 'processing'] } }, data: { status: 'cancelled', lastError: 'covered_by_pending_common_answer' } });
      }
      const created = await tx.csDraft.create({
        data: {
          orgId: bot.orgId,
          ticketId: input.ticketId,
          draftGroupId: groupId,
          versionNum,
          customerMessageId: input.customerMessageId ?? null,
          subject: input.subject ?? null,
          body: input.body ?? null,
          recipients: input.recipients ?? undefined,
          attachments: input.attachments ?? undefined,
          plannedActions: input.plannedActions ?? undefined,
          coveredTicketIds,
          researchNotes: input.researchNotes ?? undefined,
          knowledgeRefs: input.knowledgeRefs ?? undefined,
          kcRelease: input.kcRelease ?? undefined,
          checksum,
          status: 'submitted',
          createdByBotId: bot.botId,
        },
      });
      // Jede Entwurfsänderung macht frühere Freigaben ungültig.
      await tx.csApproval.updateMany({ where: { orgId: bot.orgId, draftGroupId: groupId, valid: true, usedAt: null }, data: { valid: false, invalidatedReason: 'draft_changed' } });
      return created;
    });

    await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'draft.submitted', entityType: 'draft', entityId: draft.id, ticketId: input.ticketId, summary: `${ticket.ticketNo} · Entwurf v${versionNum}${coveredTicketIds.length ? ` · deckt ${coveredTicketIds.length} weitere(s) Ticket(s)` : ''}`, metadata: { draftGroupId: groupId, versionNum, checksum, coveredTicketIds } });
    return { id: draft.id, draftGroupId: groupId, versionNum, checksum, status: draft.status, coveredTicketIds };
  }

  /** Aktuell einreichbarer (eingereichter) Entwurf eines Tickets — oder null. */
  async currentSubmitted(orgId: string, ticketId: string) {
    return this.prisma.csDraft.findFirst({ where: { orgId, ticketId, status: 'submitted' }, orderBy: { createdAt: 'desc' } });
  }

  async get(orgId: string, draftId: string) {
    const d = await this.prisma.csDraft.findFirst({ where: { id: draftId, orgId } });
    if (!d) throw new NotFoundException('Entwurf nicht gefunden');
    return d;
  }

  /** Aktuelle (eingereichte) Entwürfe, die auf Prüfung warten (für Grokbot). */
  async listForReview(orgId: string, filter: { ticketId?: string; limit?: number } = {}) {
    const where: any = { orgId, status: 'submitted' };
    if (filter.ticketId) where.ticketId = filter.ticketId;
    return this.prisma.csDraft.findMany({ where, orderBy: { createdAt: 'asc' }, take: Math.min(filter.limit ?? 50, 200) });
  }

  async listVersions(orgId: string, draftGroupId: string) {
    return this.prisma.csDraft.findMany({ where: { orgId, draftGroupId }, orderBy: { versionNum: 'asc' } });
  }
}
