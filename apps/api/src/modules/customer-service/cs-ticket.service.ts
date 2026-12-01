import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';

const STATUSES = [
  'new', 'in_progress', 'waiting_for_review', 'revision_required', 'approved',
  'waiting_for_send', 'waiting_for_customer', 'waiting_for_yusuf', 'waiting_for_kris', 'blocked', 'resolved',
];

export interface InboundInput {
  channel?: string;
  customerName?: string;
  customerEmail?: string;
  customerContact?: any;
  orderNumber?: string;
  product?: string;
  subject?: string;
  mailbox?: string;
  externalThreadId?: string;
  externalMessageId?: string;
  body?: string;
  attachments?: any;
  receivedAt?: string;
  priority?: string;
  simulated?: boolean;
}

@Injectable()
export class CsTicketService {
  constructor(private readonly prisma: PrismaService, private readonly audit: CsAuditService) {}

  private async nextTicketNo(orgId: string): Promise<string> {
    const count = await this.prisma.csTicket.count({ where: { orgId } });
    let n = count + 1;
    for (let i = 0; i < 50; i++) {
      const candidate = `FT-${String(n).padStart(4, '0')}`;
      const exists = await this.prisma.csTicket.findFirst({ where: { orgId, ticketNo: candidate }, select: { id: true } });
      if (!exists) return candidate;
      n++;
    }
    return `FT-${Date.now()}`;
  }

  /**
   * Serverseitige Validierung der Eingangszeit (Punkt 4). Verhindert frei
   * manipulierbare Zeitstempel: Zukunfts- und unplausible Zeiten werden abgelehnt
   * (und blockieren damit die weitere Verarbeitung). Simulierte Zeitverläufe sind
   * nur außerhalb des Produktivbetriebs zulässig und werden eindeutig als
   * "simulated" gekennzeichnet. Im Produktivbetrieb muss der Zeitstempel aus einer
   * vertrauenswürdigen Integration stammen (derzeit nicht angebunden → abgelehnt).
   */
  private resolveReceivedAt(raw: string | undefined, mode: string, forceSimulated: boolean, trusted = false): { date: Date; source: string } {
    const SKEW_MS = 120_000; // 2 Min. Uhren-Toleranz
    const prod = mode === 'production' && !forceSimulated;
    if (raw == null || raw === '') {
      return { date: new Date(), source: prod ? 'server' : 'simulated' };
    }
    const d = new Date(raw);
    if (isNaN(d.getTime())) throw new BadRequestException('ungueltige_eingangszeit: Zeitstempel nicht interpretierbar.');
    if (d.getTime() - Date.now() > SKEW_MS) throw new BadRequestException('eingangszeit_in_zukunft: Eingangszeit darf nicht in der Zukunft liegen.');
    if (Date.now() - d.getTime() > 2 * 365 * 24 * 3600 * 1000) throw new BadRequestException('eingangszeit_unplausibel: Eingangszeit zu weit in der Vergangenheit.');
    if (prod) {
      // Produktiv: nur eine angebundene, vertrauenswürdige Integration (trusted) darf den
      // Zeitstempel liefern; ein frei übergebener Zeitstempel wird weiterhin abgelehnt.
      if (trusted) return { date: d, source: 'trusted' };
      throw new BadRequestException('eingangszeit_keine_vertrauensquelle: Im Produktivbetrieb muss die Eingangszeit aus einer angebundenen Integration stammen.');
    }
    return { date: d, source: 'simulated' };
  }

  /**
   * Korrektur einer relevanten Eingangszeit (Punkt 4): dokumentiert und entwertet
   * bestehende offene Freigaben des Tickets (die auf der alten Zeit beruhten).
   */
  async correctReceivedAt(orgId: string, ticketId: string, newReceivedAt: string, actor: { name?: string | null; userId?: string }) {
    const ticket = await this.prisma.csTicket.findFirst({ where: { id: ticketId, orgId } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    const settings = await this.prisma.csSettings.findUnique({ where: { orgId } });
    const { date } = this.resolveReceivedAt(newReceivedAt, settings?.mode ?? 'setup', true);
    const old = ticket.firstMessageAt;
    await this.prisma.$transaction(async (tx) => {
      await tx.csTicket.update({ where: { id: ticketId }, data: { firstMessageAt: date, lastCustomerMessageAt: date } });
      await tx.csApproval.updateMany({ where: { orgId, ticketId, valid: true, usedAt: null }, data: { valid: false, invalidatedReason: 'received_at_corrected' } });
    });
    await this.audit.log(orgId, { actorType: 'user', actorId: actor.userId, actorName: actor.name, action: 'ticket.received_at_corrected', entityType: 'ticket', entityId: ticketId, ticketId, summary: `${ticket.ticketNo}: Eingangszeit ${old?.toISOString() ?? 'n/a'} → ${date.toISOString()}`, metadata: { old: old?.toISOString() ?? null, new: date.toISOString() } });
    return { ticketId, firstMessageAt: date, invalidatedApprovals: true };
  }

  private dedupKey(input: InboundInput): string | null {
    const ch = (input.channel || 'email').toLowerCase();
    if (input.externalThreadId) return `${ch}:thread:${input.externalThreadId}`;
    if (input.customerEmail && input.subject) return `${ch}:${input.customerEmail.toLowerCase()}:${input.subject.trim().toLowerCase().slice(0, 200)}`;
    return null;
  }

  /**
   * Erzeugt ein Ticket aus einer eingehenden Nachricht ODER hängt die Nachricht
   * an ein bestehendes Ticket an (Dedup über dedup_key / external_message_id).
   * Verhindert Doppeltickets. Im Einrichtungs-/Testmodus sind Tickets simuliert.
   */
  async createOrAppend(orgId: string, input: InboundInput, actor: { name?: string | null }, forceSimulated: boolean, opts: { trusted?: boolean } = {}) {
    const dedup = this.dedupKey(input);
    // simulated-Herkunft: forceSimulated (Bot-/Testweg) → immer simuliert. Eine VERTRAUENSWÜRDIGE
    // Integrationsquelle (opts.trusted, z. B. echter Outlook-Abruf) → ECHT (simulated=false).
    // Sonst explizit input.simulated, Default true (fail-safe für manuelle Testeingaben).
    const simulated = forceSimulated ? true : opts.trusted === true ? false : (input.simulated ?? true);

    // Eingangszeit serverseitig validieren (Zukunft/unplausibel → Ablehnung).
    const settings = await this.prisma.csSettings.findUnique({ where: { orgId } });
    const received = this.resolveReceivedAt(input.receivedAt, settings?.mode ?? 'setup', forceSimulated, opts.trusted === true);

    let ticket = dedup ? await this.prisma.csTicket.findFirst({ where: { orgId, dedupKey: dedup } }) : null;
    let created = false;
    if (!ticket) {
      const ticketNo = await this.nextTicketNo(orgId);
      ticket = await this.prisma.csTicket.create({
        data: {
          orgId,
          ticketNo,
          channel: input.channel ?? 'email',
          customerName: input.customerName ?? null,
          customerEmail: input.customerEmail ?? null,
          customerContact: input.customerContact ?? undefined,
          orderNumber: input.orderNumber ?? null,
          product: input.product ?? null,
          subject: input.subject ?? null,
          status: 'new',
          priority: input.priority ?? 'normal',
          mailbox: input.mailbox ?? null,
          externalThreadId: input.externalThreadId ?? null,
          dedupKey: dedup,
          simulated,
          receivedAtSource: received.source,
          firstMessageAt: received.date,
          lastCustomerMessageAt: received.date,
          createdByName: actor.name ?? null,
        },
      });
      created = true;
    }

    // Nachricht anhängen (Dedup über external_message_id).
    if (input.externalMessageId) {
      const dup = await this.prisma.csTicketMessage.findFirst({ where: { orgId, externalMessageId: input.externalMessageId }, select: { id: true } });
      if (dup) {
        await this.audit.log(orgId, { actorType: 'bot', actorName: actor.name, action: 'ticket.message_duplicate_ignored', entityType: 'ticket', entityId: ticket.id, ticketId: ticket.id, summary: ticket.ticketNo });
        return this.get(orgId, ticket.id);
      }
    }
    await this.prisma.csTicketMessage.create({
      data: {
        orgId,
        ticketId: ticket.id,
        direction: 'inbound',
        author: 'customer',
        externalMessageId: input.externalMessageId ?? null,
        subject: input.subject ?? null,
        body: input.body ?? null,
        attachments: input.attachments ?? undefined,
        receivedAt: received.date,
        receivedAtSource: received.source,
      },
    });
    // Letzte Kundennachricht als Wartezeit-Basis fortschreiben (gilt für create + append).
    await this.prisma.csTicket.update({ where: { id: ticket.id }, data: { lastCustomerMessageAt: received.date } });
    // Neue Kundennachricht → bestehende offene Freigaben dieses Tickets ungültig machen.
    if (!created) {
      await this.prisma.csApproval.updateMany({
        where: { orgId, ticketId: ticket.id, valid: true, usedAt: null },
        data: { valid: false, invalidatedReason: 'new_customer_message' },
      });
    }
    await this.audit.log(orgId, { actorType: 'bot', actorName: actor.name, action: created ? 'ticket.created' : 'ticket.message_appended', entityType: 'ticket', entityId: ticket.id, ticketId: ticket.id, summary: `${ticket.ticketNo} · ${input.subject ?? ''}` });
    return this.get(orgId, ticket.id);
  }

  /**
   * Zusammengehörige Kundenfälle (Mehrfachanfragen) erkennen — über ALLE Threads UND beide
   * Postfächer hinweg, anhand gleicher Kunden-E-Mail oder gleicher Bestellnummer. Liefert je
   * Schwester-Ticket, ob bereits eine Antwort versendet wurde (und wann). Nur lesend; die
   * bestehende Thread-Dedup bleibt unverändert (verschiedene Anliegen = getrennte Tickets).
   */
  async relatedCases(orgId: string, ticketId: string) {
    const t = await this.prisma.csTicket.findFirst({ where: { id: ticketId, orgId }, select: { id: true, customerEmail: true, orderNumber: true, externalThreadId: true } });
    if (!t) throw new NotFoundException('Ticket nicht gefunden');
    const email = t.customerEmail?.toLowerCase() ?? null;
    const order = t.orderNumber ?? null;
    if (!email && !order) return { ticketId, customerEmail: email, orderNumber: order, siblings: [] as any[] };
    const or: any[] = [];
    if (email) or.push({ customerEmail: { equals: email, mode: 'insensitive' } });
    if (order) or.push({ orderNumber: order });
    const siblings = await this.prisma.csTicket.findMany({
      where: { orgId, id: { not: ticketId }, OR: or },
      select: { id: true, ticketNo: true, subject: true, status: true, mailbox: true, customerEmail: true, orderNumber: true, externalThreadId: true, createdAt: true, lastCustomerMessageAt: true },
      orderBy: { createdAt: 'desc' }, take: 50,
    });
    const ids = siblings.map((s) => s.id);
    const sent = ids.length
      ? await this.prisma.csExecution.findMany({ where: { orgId, ticketId: { in: ids }, actionType: 'send_email', status: 'succeeded' }, select: { ticketId: true, simulated: true, completedAt: true }, orderBy: { completedAt: 'desc' } })
      : [];
    const sentByTicket = new Map<string, { simulated: boolean; at: Date | null }>();
    for (const e of sent) if (e.ticketId && !sentByTicket.has(e.ticketId)) sentByTicket.set(e.ticketId, { simulated: e.simulated, at: e.completedAt });
    return {
      ticketId, customerEmail: email, orderNumber: order,
      siblings: siblings.map((s) => {
        const a = sentByTicket.get(s.id);
        return {
          ticketId: s.id, ticketNo: s.ticketNo, subject: s.subject, status: s.status, mailbox: s.mailbox,
          sameOrder: !!order && s.orderNumber === order,
          sameCustomer: !!email && s.customerEmail?.toLowerCase() === email,
          sameThread: !!t.externalThreadId && s.externalThreadId === t.externalThreadId,
          createdAt: s.createdAt, lastCustomerMessageAt: s.lastCustomerMessageAt,
          answered: !!a, answeredSimulated: a?.simulated ?? null, answeredAt: a?.at ?? null,
        };
      }),
    };
  }

  /** IDs der Tickets, für die bereits eine Kundenantwort (send_email) erfolgreich erfolgte. */
  private async answeredTicketIds(orgId: string): Promise<string[]> {
    const rows = await this.prisma.csExecution.findMany({ where: { orgId, actionType: 'send_email', status: 'succeeded' }, select: { ticketId: true }, distinct: ['ticketId'] });
    return rows.map((r) => r.ticketId).filter((x): x is string => !!x);
  }

  /**
   * FIFO-Arbeitswarteschlange: offene, noch UNBEANTWORTETE Fälle, älteste zuerst — maßgeblich ist
   * die ERSTE noch offene Anfrage (firstMessageAt). Mehrfachanfragen verschieben einen Kunden NICHT
   * ans Ende (eine neue Nachricht aktualisiert nur lastCustomerMessageAt, nicht firstMessageAt).
   */
  async queue(orgId: string, opts: { limit?: number } = {}) {
    const answered = await this.answeredTicketIds(orgId);
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    return this.prisma.csTicket.findMany({
      where: { orgId, status: { not: 'resolved' }, id: { notIn: answered } },
      orderBy: [{ firstMessageAt: 'asc' }, { createdAt: 'asc' }],
      take: limit,
      select: { id: true, ticketNo: true, subject: true, status: true, mailbox: true, customerEmail: true, orderNumber: true, firstMessageAt: true, lastCustomerMessageAt: true },
    });
  }

  /** Rückstands-Kennzahlen fürs Dashboard (Transparenz). */
  async backlogMetrics(orgId: string) {
    const answered = await this.answeredTicketIds(orgId);
    const [openUnanswered, oldest, groups] = await Promise.all([
      this.prisma.csTicket.count({ where: { orgId, status: { not: 'resolved' }, id: { notIn: answered } } }),
      this.prisma.csTicket.findFirst({ where: { orgId, status: { not: 'resolved' }, id: { notIn: answered } }, orderBy: { firstMessageAt: 'asc' }, select: { firstMessageAt: true, ticketNo: true } }),
      this.prisma.csTicket.groupBy({ by: ['customerEmail', 'orderNumber'], where: { orgId, customerEmail: { not: null }, orderNumber: { not: null } }, _count: { _all: true } }),
    ]);
    const multiRequestCases = groups.filter((g) => g._count._all > 1).length;
    const oldestAt = oldest?.firstMessageAt ?? null;
    return {
      openUnanswered,
      processed: answered.length,
      remainingBacklog: openUnanswered,
      multiRequestCases,
      oldestOpenTicketNo: oldest?.ticketNo ?? null,
      oldestOpenAt: oldestAt,
      oldestOpenAgeMinutes: oldestAt ? Math.floor((Date.now() - new Date(oldestAt).getTime()) / 60000) : null,
    };
  }

  async list(orgId: string, filter: { status?: string; assignee?: string; q?: string; limit?: number } = {}) {
    const where: any = { orgId };
    if (filter.status) where.status = filter.status;
    if (filter.assignee) where.assignee = filter.assignee;
    if (filter.q?.trim()) {
      const q = filter.q.trim();
      where.OR = [
        { ticketNo: { contains: q, mode: 'insensitive' } },
        { subject: { contains: q, mode: 'insensitive' } },
        { customerName: { contains: q, mode: 'insensitive' } },
        { customerEmail: { contains: q, mode: 'insensitive' } },
        { orderNumber: { contains: q, mode: 'insensitive' } },
      ];
    }
    return this.prisma.csTicket.findMany({ where, orderBy: { updatedAt: 'desc' }, take: Math.min(filter.limit ?? 100, 300) });
  }

  async get(orgId: string, id: string) {
    const ticket = await this.prisma.csTicket.findFirst({ where: { id, orgId } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    const [messages, drafts, approvals, staffRequests, executions] = await Promise.all([
      this.prisma.csTicketMessage.findMany({ where: { ticketId: id, orgId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.csDraft.findMany({ where: { ticketId: id, orgId }, orderBy: [{ draftGroupId: 'asc' }, { versionNum: 'asc' }] }),
      this.prisma.csApproval.findMany({ where: { ticketId: id, orgId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.csStaffRequest.findMany({ where: { ticketId: id, orgId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.csExecution.findMany({ where: { ticketId: id, orgId }, orderBy: { createdAt: 'desc' } }),
    ]);
    return { ...ticket, messages, drafts, approvals, staffRequests, executions };
  }

  async setStatus(orgId: string, id: string, status: string, actor: { name?: string | null; type?: 'user' | 'bot' }) {
    if (!STATUSES.includes(status)) throw new BadRequestException('Ungültiger Ticketstatus');
    const ticket = await this.prisma.csTicket.findFirst({ where: { id, orgId } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    const updated = await this.prisma.csTicket.update({
      where: { id },
      data: { status, resolvedAt: status === 'resolved' ? new Date() : ticket.resolvedAt, assignee: status === 'waiting_for_yusuf' ? 'yusuf' : status === 'waiting_for_kris' ? 'kris' : status === 'waiting_for_review' ? 'grokbot' : ticket.assignee },
    });
    await this.audit.log(orgId, { actorType: actor.type ?? 'bot', actorName: actor.name, action: 'ticket.status_changed', entityType: 'ticket', entityId: id, ticketId: id, summary: `${ticket.ticketNo} → ${status}` });
    return updated;
  }
}
