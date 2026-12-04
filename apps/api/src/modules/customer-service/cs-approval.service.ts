import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';
import { CsAuthContext, CsBotContext } from './cs-auth';
import { CsDraftService } from './cs-draft.service';
import { CsService } from './cs.service';
import { CsOrchestratorService } from './cs-orchestrator.service';
import { CsOutlookService } from './cs-outlook.service';
import { CsShopifyService } from './cs-shopify.service';
import { computeKcReleaseSignature } from '../knowledge-center/kc-release.util';
import { waitAnchorsByTicket, ticketAgeCutoff, isTechnicalSender, isRecheckableBlockReason, INTERNAL_EMAIL_ACTIONS, isCompanyAddress } from './cs-wait.util';

const DECISIONS = ['approved', 'revision_required', 'escalate_kris', 'escalate_yusuf', 'blocked'];
const ACTION_INTEGRATION: Record<string, string> = {
  send_email: 'email',
  shopify_update: 'shopify',
  shopify_address_change: 'shopify',
  dhl_label: 'dhl',
  tiktok_update: 'tiktok',
};
// Tatsächliche Adressänderungs-Aktionen (für den Bestellstatus-Recheck).
const ADDRESS_ACTIONS = new Set(['shopify_address_change', 'address_change']);
// Zulässige, serverseitig geprüfte Gründe für eine zeitkritische Kundenantwort
// bei Lieferadress-Fällen. Die Ausnahme hängt NICHT von einer Adressänderungs-
// Aktion ab — sie gilt für die von Grokbot freigegebene Antwort selbst.
const WAIT_EXEMPTION_REASONS = new Set([
  'delivery_address',            // allgemeiner Lieferadress-Fall
  'address_missing',             // neue Adresse fehlt noch
  'address_incomplete',          // einzelne Adressangaben fehlen
  'identity_check',              // Identität muss noch geprüft werden
  'already_shipped',            // Bestellung bereits versendet (Kunde informieren)
  'address_change_confirmation', // erfolgreiche Änderung bestätigen
]);

// Strukturierte, serverseitig prüfbare Pflichtbedingungen. Eine Freitext-
// begründung ersetzt NIEMALS eine dieser technischen Bedingungen. Unbekannte oder
// unvollständige Bedingungen werden bei der Freigabe abgelehnt und im Gate als
// „nicht erfüllt" behandelt (fail-safe → Ausführung blockiert).
const CONDITION_TYPES = new Set(['staff_answered', 'escalation_completed', 'manual_check', 'ticket_status', 'order_not_shipped', 'distinct_concern']);
// Verbindliche Obergrenze für Korrekturschleifen je Ticket; danach Eskalation an Kris.
const MAX_REVISION_CYCLES = 3;

function validateConditions(conds: any[]): void {
  for (const c of conds) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new BadRequestException('Pflichtbedingung muss ein Objekt mit "type" sein.');
    if (!CONDITION_TYPES.has(c.type)) throw new BadRequestException(`Unbekannter Bedingungstyp "${c.type}". Zulässig: ${[...CONDITION_TYPES].join(', ')}.`);
    if (c.type === 'staff_answered' && !String(c.staffRequestId ?? '').trim()) throw new BadRequestException('Bedingung staff_answered benötigt staffRequestId.');
    if (c.type === 'escalation_completed' && !String(c.assignee ?? '').trim()) throw new BadRequestException('Bedingung escalation_completed benötigt assignee.');
    if (c.type === 'manual_check' && !String(c.key ?? '').trim()) throw new BadRequestException('Bedingung manual_check benötigt einen eindeutigen key.');
    if (c.type === 'ticket_status' && !String(c.value ?? '').trim()) throw new BadRequestException('Bedingung ticket_status benötigt value.');
  }
}

@Injectable()
export class CsApprovalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: CsAuditService,
    private readonly drafts: CsDraftService,
    private readonly cs: CsService,
    private readonly orchestrator: CsOrchestratorService,
    private readonly outlook: CsOutlookService,
    private readonly shopify: CsShopifyService,
  ) {}

  /** Graph-Message-ID der letzten eingehenden Kundennachricht (für In-Thread-Reply). */
  private async resolveReplyMessageId(orgId: string, ticketId: string): Promise<string | null> {
    const msg = await this.prisma.csTicketMessage.findFirst({
      where: { orgId, ticketId, direction: 'inbound', externalMessageId: { not: null } },
      orderBy: { createdAt: 'desc' }, select: { externalMessageId: true },
    });
    return msg?.externalMessageId ?? null;
  }

  /**
   * Anliegen wurde durch einen Mitarbeiter (Outlook/Hub) beantwortet → als erledigt behandeln:
   *  - offene Freigabe(n) entwerten (kein erneuter execute_check im Scheduler),
   *  - Ticket auf „resolved" setzen (verhindert neue draft_request/Aufträge über handledUntil),
   *  - offene Aufträge dieses Tickets stornieren.
   * KEINE Kundenaktion, KEINE zusätzliche Freigabestufe.
   */
  /**
   * Freigabe wurde durch eine Wissensänderung (KC) unausführbar → NICHT dauerhaft „freigegeben"
   * liegen lassen: Freigabe entwerten und den Entwurf über den bestehenden Lea-/Grokbot-Prozess
   * erneut erstellen/prüfen lassen (keine zusätzliche Freigabestufe).
   */
  private async requeueForReview(bot: CsBotContext, ticketId: string, approvalId: string, reason: string) {
    await this.prisma.csApproval.updateMany({ where: { id: approvalId, valid: true }, data: { valid: false, invalidatedReason: reason } }).catch(() => undefined);
    const draft = await this.prisma.csDraft.findFirst({ where: { orgId: bot.orgId, ticketId, status: { in: ['submitted', 'approved', 'draft'] } }, orderBy: { createdAt: 'desc' }, select: { id: true } });
    if (draft) {
      await this.orchestrator.enqueue(bot.orgId, { type: 'revise', targetRole: 'lea', ticketId, draftId: draft.id, dedupKey: `revise:${draft.id}:${reason}`, payload: { correctionNotes: 'Der Wissensstand (Knowledge Center) hat sich seit der Freigabe geändert — bitte den Entwurf auf Basis des AKTUELLEN Wissens neu erstellen.' } }).catch(() => undefined);
      await this.prisma.csTicket.update({ where: { id: ticketId }, data: { status: 'in_progress' } }).catch(() => undefined);
    }
    await this.audit.log(bot.orgId, { actorType: 'system', action: 'approval.requeued_kc_change', entityType: 'ticket', entityId: ticketId, ticketId, summary: `Freigabe entwertet (${reason}) → Neuprüfung angestoßen` });
  }

  private async markAnsweredByStaff(bot: CsBotContext, ticketId: string, approvalId: string) {
    await this.prisma.csApproval.updateMany({ where: { orgId: bot.orgId, ticketId, valid: true, usedAt: null }, data: { valid: false, invalidatedReason: 'answered_by_staff' } }).catch(() => undefined);
    await this.prisma.csTicket.update({ where: { id: ticketId }, data: { status: 'resolved', resolvedAt: new Date(), resolvedReason: 'answered_by_staff', assignee: null } }).catch(() => undefined);
    await this.prisma.csBotTask.updateMany({ where: { orgId: bot.orgId, ticketId, status: { in: ['queued', 'claimed', 'processing'] } }, data: { status: 'cancelled', lastError: 'answered_by_staff' } }).catch(() => undefined);
    await this.audit.log(bot.orgId, { actorType: 'system', action: 'ticket.answered_by_staff', entityType: 'ticket', entityId: ticketId, ticketId, summary: 'Durch Mitarbeiter beantwortet (Outlook/Hub) — kein automatischer Versand, Ticket erledigt' });
  }

  /**
   * Grokbot reicht eine Prüfentscheidung ein. Identität kommt aus dem Token.
   * SELBSTFREIGABE-SPERRE: der prüfende Bot darf nicht der Ersteller des Entwurfs
   * sein und muss Rolle "grokbot" haben. Prüfsumme wird serverseitig berechnet.
   */
  /**
   * Vollständige, deterministische Signatur des aktiven KC-Wissensstands
   * (je Eintrag knowledgeId + Version + Inhaltsprüfsumme, ohne Mengenbegrenzung).
   * Identische Berechnung wie in der Bot-Release-Ansicht (gemeinsames Util), damit
   * Entscheidungs- und Ausführungsprüfung nie voneinander abweichen.
   */
  private async kcReleaseSig(orgId: string): Promise<string> {
    return (await computeKcReleaseSignature(this.prisma, orgId)).signature;
  }

  /**
   * AB13: Referenzierte Knowledge-Center-Regeln, die zum AUSFÜHRUNGSZEITPUNKT ABGELAUFEN sind (validUntil
   * in der Vergangenheit). Ein auf einer abgelaufenen zeitlich begrenzten Regel (z. B. Versandinfo)
   * beruhender Entwurf darf nicht auf überholter Basis versendet werden.
   */
  private async kcExpiredRefs(orgId: string, knowledgeRefs: any): Promise<string[]> {
    const refs = Array.isArray(knowledgeRefs) ? knowledgeRefs : [];
    const ids = [...new Set(refs.map((r: any) => r?.knowledgeId).filter(Boolean))] as string[];
    if (!ids.length) return [];
    const rows = await this.prisma.kcArticle.findMany({ where: { orgId, knowledgeId: { in: ids }, validUntil: { not: null, lt: new Date() } }, select: { knowledgeId: true } }).catch(() => [] as Array<{ knowledgeId: string }>);
    return rows.map((r) => r.knowledgeId);
  }

  /** Eindeutiger Schlüssel einer freigegebenen EINZELaktion (für Pro-Aktion-Ausführung bei Mehrfach-Freigaben). */
  private actionKeyOf(idx: number, act: any): string {
    const disc = String(act?.params?.to ?? act?.params?.sourceMessageId ?? act?.params?.orderExternalId ?? act?.params?.orderNumber ?? '').toLowerCase();
    return `${idx}:${act?.type ?? ''}:${disc}`;
  }

  /**
   * Markiert EINE freigegebene Aktion als ausgeführt (Mehrfach-Freigaben). Setzt usedAt ERST, wenn ALLE
   * Aktionen der Freigabe ausgeführt sind → die Ausführung der ersten Aktion blockiert die übrigen nicht.
   */
  private async markActionExecuted(orgId: string, approvalId: string, actionKey: string, totalActions: number): Promise<boolean> {
    const cur = await this.prisma.csApproval.findFirst({ where: { id: approvalId, orgId }, select: { executedActions: true } });
    const keys = new Set<string>([...(Array.isArray(cur?.executedActions) ? (cur!.executedActions as string[]) : []), actionKey]);
    const fully = keys.size >= Math.max(totalActions, 1);
    await this.prisma.csApproval.update({ where: { id: approvalId }, data: { executedActions: [...keys] as any, ...(fully ? { usedAt: new Date() } : {}) } }).catch(() => undefined);
    return fully;
  }

  /** Prüft serverseitig, ob eine strukturierte Pflichtbedingung erfüllt ist. */
  private async conditionMet(orgId: string, ticketId: string, c: any): Promise<boolean> {
    if (!c || typeof c !== 'object') return false;
    if (c.type === 'staff_answered' && c.staffRequestId) {
      const sr = await this.prisma.csStaffRequest.findFirst({ where: { id: c.staffRequestId, orgId, ticketId }, select: { status: true } });
      return !!sr && sr.status === 'answered';
    }
    if (c.type === 'escalation_completed' && c.assignee) {
      const sr = await this.prisma.csStaffRequest.findFirst({ where: { orgId, ticketId, assignee: c.assignee, status: 'answered' }, select: { id: true } });
      return !!sr;
    }
    if (c.type === 'manual_check' && c.key) {
      // Nicht automatisch prüfbar → benötigt eine protokollierte Bestätigung durch
      // einen Hub-Mitarbeiter (Owner/Admin). Ohne Bestätigung bleibt sie offen.
      const conf = await this.prisma.csConditionConfirmation.findFirst({ where: { orgId, ticketId, conditionKey: String(c.key) }, select: { id: true } });
      return !!conf;
    }
    if (c.type === 'ticket_status' && c.value) {
      const t = await this.prisma.csTicket.findFirst({ where: { id: ticketId, orgId }, select: { status: true } });
      return !!t && t.status === c.value;
    }
    if (c.type === 'order_not_shipped') {
      const t = await this.prisma.csTicket.findFirst({ where: { id: ticketId, orgId }, select: { metadata: true } });
      return !!t && (t.metadata as any)?.orderShipped !== true;
    }
    // Erklärung von Grokbot: dieses Ticket ist ein ABWEICHENDES Anliegen (trotz gleicher Bestellung/Kunde)
    // und darf zusätzlich beantwortet werden. Die Präsenz hebt den Doppelantwort-Schutz auf.
    if (c.type === 'distinct_concern') return true;
    return false; // unbekannte/unvollständige Bedingung → nicht erfüllt (fail-safe)
  }

  /** Hub-Mitarbeiter bestätigt eine manual_check-Pflichtbedingung (protokolliert). */
  async confirmCondition(ctx: CsAuthContext, approvalId: string, conditionKey: string, note?: string) {
    const approval = await this.prisma.csApproval.findFirst({ where: { id: approvalId, orgId: ctx.orgId } });
    if (!approval) throw new NotFoundException('Freigabe nicht gefunden');
    const conds = Array.isArray(approval.requiredConditions) ? (approval.requiredConditions as any[]) : [];
    const match = conds.find((c) => c?.type === 'manual_check' && String(c?.key) === conditionKey);
    if (!match) throw new BadRequestException('Keine manual_check-Bedingung mit diesem key in der Freigabe.');
    const conf = await this.prisma.csConditionConfirmation.create({
      data: { orgId: ctx.orgId, ticketId: approval.ticketId, approvalId, conditionKey, confirmedBy: ctx.name ?? ctx.email, confirmedById: ctx.userId, note: note ?? null },
    });
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: 'condition.confirmed', entityType: 'approval', entityId: approvalId, ticketId: approval.ticketId, summary: `Pflichtbedingung bestätigt: ${conditionKey}` });

    // Gezielte erneute Ausführungsprüfung anstoßen (Lea), da eine Pflichtbedingung
    // nun erfüllt ist. Die Ausführung läuft weiter durch die Freigabekontrolle.
    try {
      const t = await this.orchestrator.enqueue(ctx.orgId, { type: 'execute_check', targetRole: 'lea', ticketId: approval.ticketId, draftId: approval.draftId, approvalId, dedupKey: `execcheck:${approvalId}`, payload: { approvalId, trigger: 'condition_confirmed' } });
      await this.orchestrator.dispatchWebhook(ctx.orgId, 'lea', t.id);
    } catch { /* best-effort */ }

    return { id: conf.id, conditionKey, confirmedAt: conf.createdAt };
  }

  /**
   * Kompakte Übersicht strukturierter Pflichtbedingungen aller gültigen Freigaben
   * (für die Hub-Anzeige). manual_check-Bedingungen zeigen den Bestätigungsstatus
   * aus cs_condition_confirmations; übrige Typen werden serverseitig bei der
   * Ausführung geprüft (fulfillment: 'server_checked').
   */
  async listConditions(orgId: string) {
    const approvals = await this.prisma.csApproval.findMany({
      where: { orgId, valid: true, usedAt: null, NOT: { requiredConditions: { equals: [] as any } } },
      select: { id: true, ticketId: true, decision: true, requiredConditions: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const out: Array<{ approvalId: string; ticketId: string; createdAt: Date; conditions: any[] }> = [];
    for (const a of approvals) {
      const conds = Array.isArray(a.requiredConditions) ? (a.requiredConditions as any[]) : [];
      if (!conds.length) continue;
      const mapped = [];
      for (const c of conds) {
        if (c?.type === 'manual_check') {
          const conf = await this.prisma.csConditionConfirmation.findFirst({ where: { orgId, ticketId: a.ticketId, conditionKey: String(c.key) }, select: { confirmedBy: true, createdAt: true } });
          mapped.push({ type: 'manual_check', key: c.key, label: c.label ?? c.key, fulfilled: !!conf, confirmedBy: conf?.confirmedBy ?? null, confirmedAt: conf?.createdAt ?? null });
        } else {
          mapped.push({ type: c?.type, label: c?.label ?? c?.type, fulfillment: 'server_checked' });
        }
      }
      out.push({ approvalId: a.id, ticketId: a.ticketId, createdAt: a.createdAt, conditions: mapped });
    }
    return out;
  }

  async submitDecision(
    bot: CsBotContext,
    input: { draftId: string; decision: string; correctionNotes?: string; approvedActions?: Array<{ type: string; params?: any }>; reviewedKnowledge?: any; requiredConditions?: any[]; waitExemption?: boolean; waitExemptionReason?: string; closesTicket?: boolean; awaitsCustomer?: boolean },
  ) {
    if (bot.role !== 'grokbot') throw new ForbiddenException('Nur Grokbot darf Entwürfe prüfen/freigeben');
    if (!DECISIONS.includes(input.decision)) throw new BadRequestException('Ungültige Entscheidung');

    const draft = await this.prisma.csDraft.findFirst({ where: { id: input.draftId, orgId: bot.orgId } });
    if (!draft) throw new NotFoundException('Entwurf nicht gefunden');
    if (draft.createdByBotId === bot.botId) throw new ForbiddenException('Selbstfreigabe ist nicht erlaubt');

    // Idempotenz gegen Doppel-Entscheidung bei Wiederholung nach Netzwerkfehler:
    // existiert bereits eine identische Entscheidung für genau diese Entwurfsversion,
    // wird sie unverändert zurückgegeben (keine zweite Freigabe/Entscheidung).
    const dupe = await this.prisma.csApproval.findFirst({
      where: { orgId: bot.orgId, draftId: draft.id, draftVersionNum: draft.versionNum, decision: input.decision, ...(input.decision === 'approved' ? { valid: true, usedAt: null } : {}) },
      orderBy: { createdAt: 'desc' },
    });
    if (dupe) return { id: dupe.id, decision: dupe.decision, draftId: draft.id, checksum: dupe.checksum, valid: dupe.valid, idempotent: true };

    if (draft.status !== 'submitted') throw new BadRequestException('Nur der aktuelle eingereichte Entwurf kann geprüft werden');

    if (input.decision !== 'approved' && !input.correctionNotes?.trim()) {
      throw new BadRequestException('Bei Ablehnung/Eskalation sind Korrekturhinweise erforderlich');
    }

    // Prüfsumme serverseitig aus den gespeicherten Entwurfsinhalten neu berechnen.
    const serverChecksum = this.drafts.computeChecksum({
      subject: draft.subject,
      body: draft.body,
      recipients: draft.recipients,
      attachments: draft.attachments,
      plannedActions: draft.plannedActions,
      customerMessageId: draft.customerMessageId,
    });

    // Wartezeit-Ausnahme für eine ZEITKRITISCHE KUNDENANTWORT (Lieferadress-Fall).
    // Entkoppelt von der tatsächlichen Adressänderungs-Aktion: gilt für die von
    // Grokbot freigegebene Antwort selbst, gebunden an diesen Entwurf + dessen
    // Kunden-Nachrichten-ID. Der Grund wird serverseitig gegen eine feste Liste
    // geprüft. Lea kann die Ausnahme nicht setzen.
    let waitExemption = false;
    let waitExemptionReason: string | null = null;
    if (input.waitExemption) {
      if (input.decision !== 'approved') throw new BadRequestException('Wartezeit-Ausnahme nur bei Freigabe (approved) möglich.');
      const reason = (input.waitExemptionReason ?? '').trim();
      if (!WAIT_EXEMPTION_REASONS.has(reason)) {
        throw new BadRequestException(`Ungültiger/fehlender Ausnahmegrund. Zulässig: ${[...WAIT_EXEMPTION_REASONS].join(', ')}.`);
      }
      waitExemption = true;
      waitExemptionReason = reason;
    }

    // Strukturierte Pflichtbedingungen validieren (nur bei Freigabe). Fehlerhafte/
    // unbekannte Bedingungen werden hier abgelehnt — eine Freitextbegründung ersetzt
    // niemals eine strukturierte, serverseitig prüfbare Bedingung.
    if (input.decision === 'approved' && Array.isArray(input.requiredConditions)) {
      validateConditions(input.requiredConditions);
    }

    // Eine Freigabe OHNE konkrete freigegebene Aktion ist unausführbar (FT-0564): sie bliebe dauerhaft
    // „gültig & unbenutzt", ohne je versendet werden zu können. Daher bei Freigabe mindestens eine
    // gültige Aktion verlangen — verhindert leere approvedActions an der Quelle.
    if (input.decision === 'approved') {
      const validActions = Array.isArray(input.approvedActions)
        ? input.approvedActions.filter((a) => a && typeof a.type === 'string' && a.type.trim().length > 0)
        : [];
      if (validActions.length === 0) {
        throw new BadRequestException('Freigabe benötigt mindestens eine konkrete freigegebene Aktion (approvedActions), z. B. { "type": "send_email" }.');
      }
    }

    const releaseSig = await this.kcReleaseSig(bot.orgId);
    const approval = await this.prisma.$transaction(async (tx) => {
      // frühere Freigaben dieses Entwurfs-Satzes entwerten
      await tx.csApproval.updateMany({ where: { orgId: bot.orgId, draftGroupId: draft.draftGroupId, valid: true, usedAt: null }, data: { valid: false, invalidatedReason: 'superseded_by_new_decision' } });
      const created = await tx.csApproval.create({
        data: {
          orgId: bot.orgId,
          ticketId: draft.ticketId,
          draftId: draft.id,
          draftGroupId: draft.draftGroupId,
          draftVersionNum: draft.versionNum,
          decision: input.decision,
          checksum: serverChecksum,
          customerMessageId: draft.customerMessageId,
          approvedActions: input.decision === 'approved' ? input.approvedActions ?? [] : undefined,
          reviewedKnowledge: input.reviewedKnowledge ?? draft.knowledgeRefs ?? undefined,
          kcReleaseSig: input.decision === 'approved' ? releaseSig : null,
          requiredConditions: input.decision === 'approved' ? input.requiredConditions ?? [] : undefined,
          waitExemption,
          waitExemptionReason,
          // Grokbots QC-Urteil: schließt diese Antwort das Kundenanliegen vollständig ab?
          // true → Ticket nach Versand automatisch 'resolved' (sofern keine Mitarbeiteranfrage offen);
          // false/null → 'Wartet auf Kunde' (bestehendes Verhalten, Rückmeldung erwartet).
          closesTicket: input.decision === 'approved' ? (input.closesTicket ?? null) : null,
          awaitsCustomer: input.decision === 'approved' ? (input.awaitsCustomer ?? null) : null,
          reviewerBotId: bot.botId,
          reviewerBotRole: bot.role,
          correctionNotes: input.correctionNotes ?? null,
          valid: input.decision === 'approved',
        },
      });
      // Entwurf + Ticketstatus anpassen
      const statusByDecision: Record<string, string> = {
        approved: 'approved',
        revision_required: 'revision_required',
        escalate_kris: 'waiting_for_kris',
        escalate_yusuf: 'waiting_for_yusuf',
        blocked: 'blocked',
      };
      if (input.decision === 'approved') {
        await tx.csDraft.update({ where: { id: draft.id }, data: { status: 'approved' } });
      } else if (input.decision === 'revision_required') {
        await tx.csDraft.update({ where: { id: draft.id }, data: { status: 'rejected' } });
      }
      await tx.csTicket.update({
        where: { id: draft.ticketId },
        data: {
          status: statusByDecision[input.decision],
          assignee: input.decision === 'escalate_kris' ? 'kris' : input.decision === 'escalate_yusuf' ? 'yusuf' : undefined,
        },
      });
      return created;
    });

    await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: `approval.${input.decision}`, entityType: 'approval', entityId: approval.id, ticketId: draft.ticketId, summary: `Entwurf v${draft.versionNum} → ${input.decision}`, metadata: { draftId: draft.id, checksum: serverChecksum } });

    // AUTOMATISCHE AUFTRAGSSTEUERUNG: Folgeauftrag für Lea/Mitarbeiter einreihen,
    // damit die Entscheidung ohne manuelle Chatnachricht weiterläuft.
    try {
      if (input.decision === 'approved') {
        const t = await this.orchestrator.enqueue(bot.orgId, { type: 'decision_ready', targetRole: 'lea', ticketId: draft.ticketId, draftId: draft.id, approvalId: approval.id, dedupKey: `decision:${approval.id}`, payload: { decision: 'approved' } });
        await this.orchestrator.dispatchWebhook(bot.orgId, 'lea', t.id); // Aktivierung nur (keine IDs/Daten im Payload)
      } else if (input.decision === 'revision_required') {
        // Obergrenze für Korrekturschleifen: ab MAX_REVISION_CYCLES keine weitere Korrektur,
        // sondern Eskalation an Kris (verhindert Endlos-Korrekturschleifen je Ticket).
        const revCount = await this.prisma.csApproval.count({ where: { orgId: bot.orgId, ticketId: draft.ticketId, decision: 'revision_required' } });
        if (revCount >= MAX_REVISION_CYCLES) {
          await this.prisma.csTicket.update({ where: { id: draft.ticketId }, data: { status: 'waiting_for_kris', assignee: 'kris' } }).catch(() => undefined);
          await this.ensureEscalationStaffRequest(bot, draft.ticketId, 'kris', `max_revision_cycles (${revCount})`, input.correctionNotes ?? null, draft);
          // Priorität 1: erforderliche Mitarbeiterentscheidung → KEINE automatische E-Mail, nur Hub-Aufgabenliste.
          await this.audit.log(bot.orgId, { actorType: 'system', action: 'approval.revision_cap_escalated', entityType: 'ticket', entityId: draft.ticketId, ticketId: draft.ticketId, summary: `Korrekturschleifen-Obergrenze (${MAX_REVISION_CYCLES}) erreicht → Eskalation an Kris (Hub-Aufgabe, keine E-Mail)` });
        } else {
          const t = await this.orchestrator.enqueue(bot.orgId, { type: 'revise', targetRole: 'lea', ticketId: draft.ticketId, draftId: draft.id, dedupKey: `revise:${draft.id}`, payload: { correctionNotes: input.correctionNotes ?? null } });
          await this.orchestrator.dispatchWebhook(bot.orgId, 'lea', t.id);
        }
      } else if (input.decision === 'escalate_kris' || input.decision === 'escalate_yusuf') {
        const assignee = input.decision === 'escalate_kris' ? 'kris' : 'yusuf';
        await this.ensureEscalationStaffRequest(bot, draft.ticketId, assignee, input.decision, input.correctionNotes ?? null, draft);
        // Priorität 1: Eskalation zur Entscheidung → KEINE automatische E-Mail, nur Hub-Aufgabenliste des Zuständigen.
      }
    } catch { /* Orchestrierung ist best-effort; Entscheidung bleibt gültig. */ }

    return { id: approval.id, decision: approval.decision, draftId: draft.id, checksum: serverChecksum, valid: approval.valid };
  }

  /** Geprüft, ob relevante Wissensversionen unverändert sind (read-only auf kc_*). */
  private async knowledgeUnchanged(orgId: string, refs: any): Promise<boolean> {
    if (!Array.isArray(refs) || refs.length === 0) return true;
    for (const r of refs) {
      if (!r?.knowledgeId || r?.versionNum == null) continue;
      const art = await this.prisma.kcArticle.findFirst({ where: { orgId, knowledgeId: r.knowledgeId }, select: { id: true, status: true } });
      if (!art || art.status !== 'active') return false;
      const max = await this.prisma.kcArticleVersion.aggregate({ where: { articleId: art.id }, _max: { versionNum: true } });
      if ((max._max.versionNum ?? 0) !== r.versionNum) return false;
    }
    return true;
  }

  /**
   * Interne E-Mail-Aktion ausführen (send_internal_email / forward_email). Die gemeinsamen Gate-Prüfungen
   * (Not-Aus, Ticket/Entwurf/Freigabe, Prüfsumme) sind bereits erfolgt. Hier: Aktion freigegeben, INTERNER
   * Empfänger (Firmendomain), Betriebsmodus, EINMALIGER Freigabe-Verbrauch, echte/simulierte Zustellung,
   * Verlaufseintrag (direction='internal'). Dies ist KEINE Kundenantwort: kein Ticketabschluss, keine
   * Fristen, kein Doppelantwort-Schutz, keine ausgehende Kundennachricht.
   */
  private async executeInternalEmailAction(
    bot: CsBotContext,
    input: { ticketId: string; draftId: string; actionType: string; idempotencyKey: string },
    ctx: { ticket: any; draft: any; approval: any; settings: any; execId: string; checks: Record<string, boolean>; targetAct?: any; actionKey?: string; totalActions?: number },
  ): Promise<any> {
    const { ticket, draft, approval, settings, execId, checks, targetAct, actionKey, totalActions } = ctx;
    const block = async (reason: string) => {
      await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'blocked', simulated: true, detail: { reason, internal: true, checks }, completedAt: new Date() } }).catch(() => undefined);
      await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'execution.blocked', entityType: 'execution', entityId: execId, ticketId: input.ticketId, summary: reason });
      return { allowed: false, reason, checks, executionId: execId };
    };

    // KONKRETE Einzelaktion (per actionIndex bestimmt) — NICHT nur die erste passende; so werden bei
    // mehreren gleichartigen Aktionen (z. B. zwei interne E-Mails an verschiedene Empfänger) beide erfasst.
    const approvedActions = Array.isArray(approval.approvedActions) ? (approval.approvedActions as any[]) : [];
    const act = targetAct ?? approvedActions.find((a) => a?.type === input.actionType) ?? null;
    checks.actionApproved = !!act && act.type === input.actionType;
    if (!act || act.type !== input.actionType) return block('aktion_nicht_freigegeben');

    const to = String(act?.params?.to ?? (Array.isArray(draft.recipients) ? draft.recipients[0] : '') ?? '').trim();
    checks.recipientPresent = to.length > 0;
    if (!to) return block('interner_empfaenger_fehlt');
    // SICHERHEIT: interne Aktionen gehen AUSSCHLIESSLICH an Firmenadressen — kein versehentlicher
    // Kundenversand über den internen Pfad (der die Kundenprüfungen umgeht).
    checks.recipientIsInternal = isCompanyAddress(to);
    if (!checks.recipientIsInternal) return block('interner_empfaenger_erforderlich');

    checks.operatingModeAllows = settings?.mode === 'test' || settings?.mode === 'production';
    if (!checks.operatingModeAllows) return block('einrichtungsmodus_kein_versand');

    // Pro-Aktion-Ausführung: KEINE Sperre der gesamten Freigabe mehr. Die Doppelausführungs-Sicherung
    // je Einzelaktion erfolgt über die Idempotenz (eindeutiger idempotencyKey) + den actionKey in
    // executedActions (oben geprüft). Nach erfolgreichem Versand wird die Aktion markiert (markActionExecuted).
    checks.approvalNotUsed = true;

    const isProd = settings?.mode === 'production';
    const canReal = isProd && ticket.simulated === false && this.outlook.appConfigured();
    const fromMailbox = ticket.mailbox || (process.env.CS_STAFF_NOTIFY_FROM || 'info@filapen.de');
    const subject = draft.subject ?? `Interne Mitteilung (${ticket.ticketNo ?? ''})`;
    const bodyText = draft.body ?? '';
    let actionResult: any = null;
    let simulated = true;
    let internalConvId: string | null = null; // conversationId der internen E-Mail → für Zuordnung späterer Mitarbeiterantworten (AB3)
    let internalMsgId: string | null = null;

    if (canReal) {
      try {
        if (input.actionType === 'send_internal_email') {
          const r = await this.outlook.sendInternalMail(bot.orgId, fromMailbox, to, subject, bodyText);
          if (!r.sent) {
            if (r.unclear) { await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'unknown', simulated: false, approvalId: approval.id, detail: { reason: 'versandergebnis_unklar', error: r.error, internal: true, checks }, completedAt: new Date() } }); return { allowed: false, unclear: true, reason: 'versandergebnis_unklar', executionId: execId, checks }; }
            throw new Error(r.error || 'internal_send_failed');
          }
          internalConvId = r.conversationId ?? null; internalMsgId = r.sentMessageId ?? null;
          actionResult = { internal: true, to, subject, conversationId: internalConvId };
        } else {
          const sourceMessageId = String(act?.params?.sourceMessageId ?? act?.params?.messageId ?? '').trim();
          if (!sourceMessageId) return block('weiterleitung_quelle_fehlt');
          const r = await this.outlook.forwardMessage(bot.orgId, fromMailbox, sourceMessageId, to, bodyText);
          if (!r.sent) {
            if (r.unclear) { await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'unknown', simulated: false, approvalId: approval.id, detail: { reason: 'versandergebnis_unklar', error: r.error, internal: true, checks }, completedAt: new Date() } }); return { allowed: false, unclear: true, reason: 'versandergebnis_unklar', executionId: execId, checks }; }
            throw new Error(r.error || 'forward_failed');
          }
          actionResult = { internal: true, forwarded: true, to, sourceMessageId };
        }
        simulated = false;
      } catch (e: any) {
        const error = String(e?.message ?? e).slice(0, 200);
        await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'failed', simulated: false, approvalId: approval.id, detail: { reason: 'interne_aktion_fehlgeschlagen', error, internal: true, checks }, completedAt: new Date() } });
        await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'execution.failed', entityType: 'execution', entityId: execId, ticketId: input.ticketId, summary: `${input.actionType} intern fehlgeschlagen: ${error}` });
        return { allowed: false, failed: true, reason: 'interne_aktion_fehlgeschlagen', error, executionId: execId, checks };
      }
    } else {
      actionResult = { internal: true, to, subject, simulatedOnly: true };
    }

    // Einzelaktion als ausgeführt markieren; Entwurf erst auf 'sent' setzen, wenn ALLE Aktionen der
    // Freigabe erledigt sind (sonst würde die zweite Aktion an der Prüfung „Entwurf unverändert" scheitern).
    const fullyDone = await this.markActionExecuted(bot.orgId, approval.id, actionKey ?? `0:${input.actionType}:`, totalActions ?? 1);
    await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'succeeded', simulated, approvalId: approval.id, detail: { reason: simulated ? 'intern_simuliert' : 'intern_ausgefuehrt', internal: true, actionType: input.actionType, to, actionKey, result: actionResult, checks }, completedAt: new Date() } });
    if (fullyDone) await this.prisma.csDraft.update({ where: { id: draft.id }, data: { status: 'sent' } }).catch(() => undefined);
    // Interne Nachricht MIT conversationId/messageId der internen E-Mail protokollieren → eine spätere
    // Mitarbeiter-ANTWORT (gleiche conversationId) wird so dem URSPRUNGSticket zugeordnet (AB3), statt als
    // neues Kundenticket importiert zu werden. externalThreadId trägt die interne conversationId.
    await this.prisma.csTicketMessage.create({ data: { orgId: bot.orgId, ticketId: input.ticketId, direction: 'internal', author: 'bot', fromAddress: fromMailbox, externalThreadId: internalConvId ?? undefined, externalMessageId: internalMsgId ?? undefined, subject: `${input.actionType === 'forward_email' ? 'Weiterleitung' : 'Interne E-Mail'} an ${to}: ${subject}`.slice(0, 500), body: bodyText, receivedAt: new Date() } }).catch(() => undefined);
    await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: simulated ? 'execution.internal_simulated' : 'execution.internal_sent', entityType: 'execution', entityId: execId, ticketId: input.ticketId, summary: `${input.actionType} → ${to} ${simulated ? '(simuliert)' : '(versendet)'}`, metadata: { internal: true, to, actionType: input.actionType, conversationId: internalConvId } });
    return { allowed: true, simulated, internal: true, executionId: execId, checks };
  }

  /**
   * SHOPIFY-BESTELLNOTIZ ausführen. Lea erstellt die Aktion (plannedAction `shopify_add_order_note`),
   * Grokbot gibt sie frei, der Hub führt sie aus. Schreibt AUSSCHLIESSLICH in das Order-Note-Feld,
   * wenn der EIGENE Schalter (shopifyOrderNotesEnabled) aktiv ist — niemals andere Shopify-Schreibfunktionen.
   * Bestehende Notizen bleiben erhalten, Dubletten werden verhindert, das Ergebnis wird verifiziert.
   */
  private async executeOrderNoteAction(
    bot: CsBotContext,
    input: { ticketId: string; draftId: string; actionType: string; idempotencyKey: string },
    ctx: { ticket: any; draft: any; approval: any; settings: any; execId: string; checks: Record<string, boolean>; targetAct?: any; actionKey?: string; totalActions?: number },
  ): Promise<any> {
    const { ticket, draft, approval, settings, execId, checks, targetAct, actionKey, totalActions } = ctx;
    const block = async (reason: string) => {
      await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'blocked', simulated: true, detail: { reason, orderNote: true, checks }, completedAt: new Date() } }).catch(() => undefined);
      await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'execution.blocked', entityType: 'execution', entityId: execId, ticketId: input.ticketId, summary: reason });
      return { allowed: false, reason, checks, executionId: execId };
    };

    const approvedActions = Array.isArray(approval.approvedActions) ? (approval.approvedActions as any[]) : [];
    const act = targetAct ?? approvedActions.find((a) => a?.type === 'shopify_add_order_note') ?? null;
    checks.actionApproved = !!act && act.type === 'shopify_add_order_note';
    if (!act || act.type !== 'shopify_add_order_note') return block('aktion_nicht_freigegeben');

    const description = String(act?.params?.text ?? act?.params?.note ?? act?.params?.description ?? '').trim();
    checks.noteTextPresent = description.length > 0;
    if (!description) return block('bestellnotiz_text_fehlt');

    // Shopify-Order-ID bestimmen (bevorzugt direkt, sonst über die Bestellnummer auflösen).
    let orderExternalId = String(act?.params?.orderExternalId ?? act?.params?.orderId ?? '').replace(/[^0-9]/g, '');
    const orderNumber = String(act?.params?.orderNumber ?? ticket.orderNumber ?? '').trim();
    if (!orderExternalId && orderNumber) {
      const found = await this.shopify.findOrders(bot.orgId, { orderNumber, limit: 1 }).catch(() => null);
      orderExternalId = String((found as any)?.orders?.[0]?.id ?? '').replace(/[^0-9]/g, '');
    }
    checks.orderResolved = orderExternalId.length > 0;
    if (!orderExternalId) return block('bestellung_nicht_bestimmbar');

    checks.operatingModeAllows = settings?.mode === 'test' || settings?.mode === 'production';
    if (!checks.operatingModeAllows) return block('einrichtungsmodus_kein_schreibzugriff');

    // EIGENER Schalter: im Produktivbetrieb wird OHNE aktivierten Bestellnotizen-Schalter NICHT geschrieben.
    // Rückstellbare Sperre (die Freigabe wird NICHT verbraucht) → sobald der Schalter an ist, läuft dieselbe
    // Ausführung automatisch durch. Im Testmodus wird wie üblich simuliert.
    checks.orderNotesEnabled = settings?.shopifyOrderNotesEnabled === true;
    if (settings?.mode === 'production' && !checks.orderNotesEnabled) return block('bestellnotizen_deaktiviert');

    // Pro-Aktion-Ausführung: Freigabe nicht pauschal sperren (Doppelschutz über idempotencyKey + actionKey).
    checks.approvalNotUsed = true;

    // Eintrag aufbauen: Datum/Uhrzeit · „Lea – Filapen Kundenservice" · Ticketnummer · Beschreibung · Dublettenmarker.
    const now = new Date();
    const dateStr = now.toLocaleString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const hash8 = createHash('sha256').update(`${ticket.ticketNo}|${description}`).digest('hex').slice(0, 8);
    const marker = `{#${hash8}}`; // identischer Eintrag (gleiches Ticket + gleiche Beschreibung) → kein Doppeleintrag
    const text = `[${dateStr}] Lea – Filapen Kundenservice · ${ticket.ticketNo} · ${description} ${marker}`;

    const canReal = settings?.mode === 'production' && ticket.simulated === false && checks.orderNotesEnabled;
    let simulated = true; let result: any = null;
    if (canReal) {
      const hasScope = await this.shopify.hasWriteOrders(bot.orgId).catch(() => false);
      checks.writeOrdersScope = hasScope;
      if (!hasScope) return block('write_orders_scope_fehlt');
      const r = await this.shopify.addOrderNote(bot.orgId, orderExternalId, { marker, text }, { botId: bot.botId, name: bot.name });
      if (!r.ok) {
        await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'failed', simulated: false, approvalId: approval.id, detail: { reason: r.scopeMissing ? 'write_orders_scope_fehlt' : 'bestellnotiz_fehlgeschlagen', error: r.error, orderNote: true, orderExternalId, checks }, completedAt: new Date() } });
        await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'execution.failed', entityType: 'execution', entityId: execId, ticketId: input.ticketId, summary: `Bestellnotiz fehlgeschlagen: ${r.error}` });
        return { allowed: false, failed: true, reason: r.scopeMissing ? 'write_orders_scope_fehlt' : 'bestellnotiz_fehlgeschlagen', error: r.error, executionId: execId, checks };
      }
      simulated = false;
      result = { orderExternalId, alreadyPresent: !!r.alreadyPresent };
    } else {
      result = { orderExternalId, simulatedOnly: true };
    }

    await this.markActionExecuted(bot.orgId, approval.id, actionKey ?? `0:shopify_add_order_note:`, totalActions ?? 1);
    await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'succeeded', simulated, approvalId: approval.id, detail: { reason: simulated ? 'bestellnotiz_simuliert' : 'bestellnotiz_ergaenzt', orderNote: true, actionType: input.actionType, orderExternalId, actionKey, result, checks }, completedAt: new Date() } });
    // Interner Verlaufseintrag (KEINE Kundenantwort): dokumentiert die Notiz im Ticketverlauf.
    await this.prisma.csTicketMessage.create({ data: { orgId: bot.orgId, ticketId: input.ticketId, direction: 'internal', author: 'bot', fromAddress: 'shopify', subject: `Shopify-Bestellnotiz (Bestellung ${orderExternalId})${simulated ? ' — simuliert' : ''}`.slice(0, 500), body: text, receivedAt: new Date() } }).catch(() => undefined);
    await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: simulated ? 'execution.order_note_simulated' : 'execution.order_note_added', entityType: 'execution', entityId: execId, ticketId: input.ticketId, summary: `Bestellnotiz ${simulated ? 'simuliert' : 'ergänzt'} (Bestellung ${orderExternalId})`, metadata: { orderNote: true, orderExternalId } });
    return { allowed: true, simulated, orderNote: true, executionId: execId, checks };
  }

  /**
   * SERVERSEITIGE FREIGABEKONTROLLE. Prüft vor jeder externen Aktion 11 Bedingungen,
   * erzwingt Idempotenz und verhindert doppelte/parallele Ausführung. Lea-only.
   * In Phase 1A (Einrichtung/Test, keine Integrationen) ist jede Ausführung simuliert.
   */
  async requestExecution(
    bot: CsBotContext,
    input: { ticketId: string; draftId: string; approvalId?: string; actionType: string; idempotencyKey: string; actionIndex?: number },
  ) {
    // §7 THROW-SICHERHEIT: Ein unerwarteter Fehler (Netz/DB/Graph) darf NIEMALS eine Ausführung dauerhaft im
    // Zustand 'pending'/'sending' hinterlassen (verwaiste Ausführung, die den Slot blockiert). Tritt ein
    // Fehler auf, nachdem der Ausführungs-Datensatz angelegt/zurückgesetzt wurde, wird er in einen
    // WIEDERHOLBAREN Blockzustand ('verarbeitungsfehler') überführt — der Scheduler bewertet ihn im nächsten
    // Takt erneut (kein Doppelversand: die Freigabekontrolle prüft dann alle Bedingungen inkl. „bereits
    // ausgeführt" erneut).
    const ref: { execId: string | null } = { execId: null };
    try {
      return await this.requestExecutionInner(bot, input, ref);
    } catch (e: any) {
      if (ref.execId) {
        await this.prisma.csExecution.update({
          where: { id: ref.execId },
          data: { status: 'blocked', simulated: true, completedAt: new Date(), concernKey: null, detail: { reason: 'verarbeitungsfehler', error: String(e?.message ?? e).slice(0, 200) } },
        }).catch(() => undefined);
        await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'execution.processing_error', entityType: 'execution', entityId: ref.execId, ticketId: input.ticketId, summary: `Verarbeitungsfehler — Ausführung wiederholbar zurückgestellt: ${String(e?.message ?? e).slice(0, 160)}` }).catch(() => undefined);
      }
      throw e;
    }
  }

  private async requestExecutionInner(
    bot: CsBotContext,
    input: { ticketId: string; draftId: string; approvalId?: string; actionType: string; idempotencyKey: string; actionIndex?: number },
    ref: { execId: string | null },
  ) {
    if (!input.idempotencyKey?.trim()) throw new BadRequestException('idempotencyKey erforderlich');
    if (!input.actionType?.trim()) throw new BadRequestException('actionType erforderlich');

    const settings = await this.cs.ensureSettings(bot.orgId);

    // Ticket/Entwurf/Freigabe + Zielaktion ZUERST bestimmen → KANONISCHER, stabiler Idempotency-Key je
    // Einzelaktion (a:<approvalId>:<index:typ:empfänger>). Lea UND der serverseitige Scheduler binden damit
    // an DENSELBEN atomaren Ausführungs-Slot (cs_executions.idempotencyKey ist eindeutig) — unabhängig vom
    // jeweils übergebenen Aufrufer-Key. So gibt es nur EINEN zentralen Versandweg und KEINE doppelte
    // parallele Ausführung derselben Aktion.
    const ticket = await this.prisma.csTicket.findFirst({ where: { id: input.ticketId, orgId: bot.orgId } });
    const draft = await this.prisma.csDraft.findFirst({ where: { id: input.draftId, orgId: bot.orgId } });
    const approval = draft
      ? await this.prisma.csApproval.findFirst({ where: { orgId: bot.orgId, draftId: draft.id, decision: 'approved' }, orderBy: { createdAt: 'desc' } })
      : null;
    const allApprovedActions = Array.isArray(approval?.approvedActions) ? (approval!.approvedActions as any[]) : [];
    const actIdx = (typeof input.actionIndex === 'number' && input.actionIndex >= 0 && input.actionIndex < allApprovedActions.length)
      ? input.actionIndex
      : allApprovedActions.findIndex((a) => a?.type === input.actionType);
    const targetAct = actIdx >= 0 ? allApprovedActions[actIdx] : null;
    const actionKey = targetAct ? this.actionKeyOf(actIdx, targetAct) : `0:${input.actionType}:`;
    const totalActions = Math.max(allApprovedActions.length, 1);
    const execedKeys: string[] = Array.isArray((approval as any)?.executedActions) ? ((approval as any).executedActions as string[]) : [];
    const slotKey = approval ? `a:${approval.id}:${actionKey}` : input.idempotencyKey;

    // Idempotenz/atomarer Slot über den KANONISCHEN Schlüssel. Vorübergehende Sperren
    // (wartezeit_nicht_abgelaufen, nachricht_unvollstaendig, thread_status_unklar, …) werden erneut
    // bewertet; endgültige/erfolgreiche NICHT wiederholt (kein Doppelversand).
    let execId: string;
    const STALE_INFLIGHT_MS = 10 * 60 * 1000; // Karenz für einen legitim parallel laufenden Versand
    const prior = await this.prisma.csExecution.findFirst({ where: { orgId: bot.orgId, idempotencyKey: slotKey } });
    if (prior) {
      const priorReason = (prior.detail as any)?.reason as string | undefined;
      const ageMs = Date.now() - new Date(prior.createdAt).getTime();
      const isTerminalFinal = prior.status === 'succeeded' || prior.status === 'failed' || prior.status === 'unknown';
      const blockedRecheckable = prior.status === 'blocked' && isRecheckableBlockReason(priorReason, settings);
      // §7: eine VERWAISTE nicht-terminale Ausführung (pending/sending), die nach einer Karenzzeit nie zu
      // einem Endzustand kam, wird ERNEUT bewertet (statt dauerhaft als „in Bearbeitung" den Slot zu
      // blockieren). Ein FRISCHER pending/sending-Zustand ist ein legitimer paralleler Lauf → idempotent
      // zurückgeben (kein Doppelstart, race-sicher über den concernKey-Claim weiter unten).
      const staleNonTerminal = (prior.status === 'pending' || prior.status === 'sending') && ageMs > STALE_INFLIGHT_MS;
      const freshInflight = (prior.status === 'pending' || prior.status === 'sending') && !staleNonTerminal;
      if (isTerminalFinal || (prior.status === 'blocked' && !blockedRecheckable) || freshInflight) {
        return { idempotent: true, status: prior.status, simulated: prior.simulated, detail: prior.detail, executionId: prior.id };
      }
      // recheckbarer Block ODER verwaiste nicht-terminale Ausführung → Slot zurücksetzen und neu bewerten.
      execId = prior.id;
      await this.prisma.csExecution.update({ where: { id: prior.id }, data: { status: 'pending', completedAt: null, concernKey: null } }).catch(() => undefined);
    } else {
      try {
        const exec = await this.prisma.csExecution.create({
          data: { orgId: bot.orgId, ticketId: input.ticketId, approvalId: approval?.id ?? input.approvalId ?? null, idempotencyKey: slotKey, actionType: input.actionType, status: 'pending' },
        });
        execId = exec.id;
      } catch {
        const now = await this.prisma.csExecution.findFirst({ where: { orgId: bot.orgId, idempotencyKey: slotKey } });
        return { idempotent: true, status: now?.status ?? 'pending', simulated: now?.simulated ?? true, detail: now?.detail ?? null, executionId: now?.id };
      }
    }
    ref.execId = execId; // für die Throw-Sicherheit im äußeren requestExecution-Wrapper

    const block = async (reason: string, checks: any) => {
      await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'blocked', simulated: true, detail: { reason, checks }, completedAt: new Date() } });
      await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'execution.blocked', entityType: 'execution', entityId: execId, ticketId: input.ticketId, summary: reason });
      return { allowed: false, reason, checks, executionId: execId };
    };

    const checks: Record<string, boolean> = {};
    // Not-Aus zuerst
    checks.killSwitchOff = !!settings && !settings.killSwitch;
    if (!checks.killSwitchOff) return block('not_aus_aktiv', checks);

    // 1. Ticket & Entwurf vorhanden und zusammengehörig
    checks.ticketExists = !!ticket;
    checks.draftExists = !!draft;
    checks.ticketDraftMatch = !!draft && draft.ticketId === input.ticketId;
    if (!checks.ticketExists || !checks.draftExists || !checks.ticketDraftMatch) return block('ticket_draft_mismatch', checks);

    // 4. Authentifizierte, gültige Grokbot-Freigabe (keine Selbstfreigabe).
    // PRO-AKTION-AUSFÜHRUNG (Mehrfach-Freigaben): nicht die GANZE Freigabe über usedAt sperren, sondern die
    // konkrete Einzelaktion (actionKey oben kanonisch bestimmt).
    checks.approvalExists = !!approval;
    checks.approvalValid = !!approval && approval.valid;
    checks.reviewerIsGrokbot = !!approval && approval.reviewerBotRole === 'grokbot' && approval.reviewerBotId !== draft!.createdByBotId;
    if (!checks.approvalExists || !checks.approvalValid || !checks.reviewerIsGrokbot) return block('keine_gueltige_grokbot_freigabe', checks);
    // Diese EINZELaktion bereits ausgeführt? → idempotent, NICHT erneut ausführen (kein Doppelversand).
    if (execedKeys.includes(actionKey)) {
      await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'succeeded', simulated: true, approvalId: approval!.id, detail: { reason: 'aktion_bereits_ausgefuehrt', actionKey, checks }, completedAt: new Date() } }).catch(() => undefined);
      return { allowed: true, idempotent: true, alreadyExecuted: true, actionKey, executionId: execId, checks };
    }

    // 3. Entwurfsversion unverändert (freigegebener Entwurf ist noch der aktuelle)
    checks.draftVersionUnchanged = draft!.status === 'approved' && approval!.draftId === draft!.id;
    if (!checks.draftVersionUnchanged) return block('entwurf_veraendert', checks);

    // 2. Prüfsumme stimmt (Entwurf jetzt == Freigabe-Prüfsumme)
    const current = this.drafts.computeChecksum({ subject: draft!.subject, body: draft!.body, recipients: draft!.recipients, attachments: draft!.attachments, plannedActions: draft!.plannedActions, customerMessageId: draft!.customerMessageId });
    checks.checksumMatches = current === draft!.checksum && current === approval!.checksum;
    if (!checks.checksumMatches) return block('pruefsumme_abweichung', checks);

    // AB13: Zeitlich begrenzte KC-Regeln AUCH zum AUSFÜHRUNGSZEITPUNKT prüfen (nicht nur bei Erstellung/
    // Prüfung). Beruht der Entwurf auf einer inzwischen ABGELAUFENEN Regel → NICHT auf überholter Basis
    // versenden: Freigabe entwerten + Neubearbeitung mit aktuellen Regeln anstoßen.
    const expiredKc = await this.kcExpiredRefs(bot.orgId, draft!.knowledgeRefs);
    checks.kcRulesCurrent = expiredKc.length === 0;
    if (!checks.kcRulesCurrent) {
      await this.prisma.csApproval.updateMany({ where: { id: approval!.id, valid: true }, data: { valid: false, invalidatedReason: `kc_abgelaufen:${expiredKc.join(',')}`.slice(0, 120) } }).catch(() => undefined);
      await this.orchestrator.enqueue(bot.orgId, { type: 'draft_request', targetRole: 'lea', ticketId: input.ticketId, dedupKey: `kcexpired:${approval!.id}`, payload: { trigger: 'kc_expired', expiredKc } }).catch(() => undefined);
      await this.prisma.csTicket.update({ where: { id: input.ticketId }, data: { status: 'in_progress', assignee: 'lea' } }).catch(() => undefined);
      return block('kc_regel_abgelaufen', checks);
    }

    // AUSDRÜCKLICH ANGEFORDERTE VORLAGE (templateOnly): NICHT automatisch versenden. Erst der ausdrückliche
    // Versandauftrag (Versenden-Button) hebt templateOnly auf und überführt den Entwurf in den regulären
    // Ablauf. Schützt vor versehentlichem Auto-Versand durch Scheduler/Gate.
    if ((draft as any).templateOnly === true) return block('vorlage_nicht_zum_versand', checks);

    // INTERNE E-MAIL-AKTIONEN (send_internal_email / forward_email): NICHT kundengerichtet. Laufen durch
    // dieselbe Freigabekontrolle (gültige Grokbot-Freigabe, Prüfsumme, Modus, Idempotenz, einmaliger
    // Verbrauch), ABER ohne kundenspezifische Prüfungen (Wartezeit, Doppelantwort-Schutz, Thread-Pre-Send,
    // Altersgrenze, neue Kundennachricht) — und zählen NIEMALS als Kundenantwort.
    if (INTERNAL_EMAIL_ACTIONS.has(input.actionType)) {
      return await this.executeInternalEmailAction(bot, input, { ticket: ticket!, draft: draft!, approval: approval!, settings, execId, checks, targetAct, actionKey, totalActions });
    }

    // SHOPIFY-BESTELLNOTIZ (shopify_add_order_note): KEINE Kundenaktion, sondern eine Dokumentation im
    // Order-Note-Feld. Läuft durch dieselbe Freigabekontrolle (gültige Grokbot-Freigabe, Prüfsumme,
    // einmaliger Verbrauch), aber mit EIGENEM Aktivierungsschalter und ohne kundenspezifische Prüfungen.
    // Zählt NIEMALS als Kundenantwort.
    if (input.actionType === 'shopify_add_order_note') {
      return await this.executeOrderNoteAction(bot, input, { ticket: ticket!, draft: draft!, approval: approval!, settings, execId, checks, targetAct, actionKey, totalActions });
    }

    // 5. Keine neue Kundennachricht seit der Freigabe
    const newerMsg = await this.prisma.csTicketMessage.findFirst({ where: { orgId: bot.orgId, ticketId: input.ticketId, direction: 'inbound', createdAt: { gt: approval!.createdAt } }, select: { id: true } });
    checks.noNewerCustomerMessage = !newerMsg;
    if (!checks.noNewerCustomerMessage) return block('neue_kundennachricht', checks);

    // 5b. SICHERHEIT: NIE auf einer unvollständig importierten (auf 255 Zeichen abgeschnittenen)
    // Kundennachricht ausführen — sonst droht eine falsche Antwort auf Basis des halben Anliegens.
    // Der Vollinhalt wird per Backfill nachgeladen; bis dahin wird die Ausführung zurückgestellt
    // (recheckbar: nach dem Nachladen greift ohnehin die Freigabe-Entwertung + Neuprüfung).
    const truncatedRows = await this.prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*)::bigint AS n FROM cs_ticket_messages
      WHERE org_id = ${bot.orgId}::uuid AND ticket_id = ${input.ticketId}::uuid
        AND direction='inbound' AND length(body) = 255 AND body_complete = false`;
    checks.messageComplete = Number(truncatedRows[0]?.n ?? 0) === 0;
    if (!checks.messageComplete) return block('nachricht_unvollstaendig', checks);

    // 5c. ALTERSGRENZE (unmittelbar vor Versand): letzte Kundennachricht älter als 30 Tage → NICHT
    // senden (Anfrage zu alt). Dauerhafte Sperre; bei erneutem Kundenschreiben rückt lastCustomerMessageAt
    // vor und das Ticket wird regulär wieder bearbeitet.
    const lcmTs = ticket!.lastCustomerMessageAt ? new Date(ticket!.lastCustomerMessageAt).getTime() : 0;
    checks.withinMaxAge = lcmTs >= ticketAgeCutoff().getTime();
    if (!checks.withinMaxAge) return block('anfrage_zu_alt', checks);

    // 6. Relevante Wissensversionen unverändert (feingranular)
    checks.knowledgeUnchanged = await this.knowledgeUnchanged(bot.orgId, approval!.reviewedKnowledge);
    if (!checks.knowledgeUnchanged) { await this.requeueForReview(bot, input.ticketId, approval!.id, 'knowledge_changed'); return block('wissen_geaendert', checks); }

    // 6b. Zuverlässige Grobprüfung: KC-Release unverändert — JEDE Release-Änderung
    // seit der Freigabe erzwingt eine erneute Freigabe (Punkt 5).
    const curSig = await this.kcReleaseSig(bot.orgId);
    checks.kcReleaseUnchanged = !!approval!.kcReleaseSig && curSig === approval!.kcReleaseSig;
    if (!checks.kcReleaseUnchanged) { await this.requeueForReview(bot, input.ticketId, approval!.id, 'kc_release_changed'); return block('wissen_release_geaendert', checks); }

    // 6c. Freigabe-Vorbedingungen erfüllt (z. B. vorgeschriebene interne Eskalation, Punkt 6).
    const conds = Array.isArray(approval!.requiredConditions) ? (approval!.requiredConditions as any[]) : [];
    checks.preconditionsMet = true;
    for (const c of conds) {
      if (!(await this.conditionMet(bot.orgId, input.ticketId, c))) { checks.preconditionsMet = false; break; }
    }
    if (!checks.preconditionsMet) return block('bedingung_nicht_erfuellt', checks);

    // 9. Aktion ausdrücklich freigegeben (nur geprüfte Aktionstypen)
    const approvedTypes = Array.isArray(approval!.approvedActions) ? (approval!.approvedActions as any[]).map((a) => a?.type) : [];
    checks.actionApproved = approvedTypes.includes(input.actionType);
    if (!checks.actionApproved) return block('aktion_nicht_freigegeben', checks);

    // 9b. ADRESSÄNDERUNGS-KOPPLUNG (FT-0182/FT-0276): Umfasst die Freigabe NEBEN der Bestätigungs-E-Mail
    // auch eine Adressänderung, darf die Bestätigung an den Kunden erst NACH TATSÄCHLICH ERFOLGREICHER
    // Adressänderung versendet werden — niemals vorab (sonst „Adresse geändert", obwohl sie es nicht ist).
    // Solange der Shopify-Schreibzugriff nicht aktiviert ist, bleibt die Bestätigung damit zurückgestellt.
    if (input.actionType === 'send_email' && approvedTypes.some((t) => ADDRESS_ACTIONS.has(t))) {
      const addrApplied = await this.prisma.csExecution.findFirst({
        where: { orgId: bot.orgId, ticketId: input.ticketId, approvalId: approval!.id, actionType: { in: [...ADDRESS_ACTIONS] }, status: 'succeeded' },
        select: { id: true },
      });
      checks.addressChangeApplied = !!addrApplied;
      if (!addrApplied) return block('adressaenderung_noch_nicht_erfolgt', checks);
    }

    // Doppelantwort-Schutz PRO ANFRAGE-RUNDE (unterscheidet berechtigte Folgefrage von wiederholter
    // Nachfrage): Der concernKey enthält einen RUNDEN-MARKER = Zeitpunkt der letzten beantworteten
    // Runde dieses Anliegens (über alle Threads + beide Postfächer, gleiche E-Mail + Bestellnummer).
    //  - Mehrere Nachrichten VOR einer Antwort → selbe Runde → nur EINE Antwort (Unique-Index unten).
    //  - Neue Frage NACH einer Antwort → neuer Runden-Marker → eigene Antwort zulässig.
    //  - Dieselbe Runde in anderem Thread/Postfach → selber concernKey → blockiert (cross-thread-sicher).
    //  - Grokbot kann ein ABWEICHENDES Anliegen bestätigen (distinct_concern) → kein Schutz.
    // Die fachliche „gleiche Frage?"-Beurteilung treffen Lea/Grokbot über das Knowledge Center (KC-0182).
    const distinctConcern = conds.some((c: any) => c?.type === 'distinct_concern');
    let concernKey: string | null = null;
    // Über eine TECHNISCHE Absenderadresse OHNE Bestellnummer NICHT gruppieren (sonst würden
    // unterschiedliche Vorgänge, z. B. 217 Shopify-Benachrichtigungen, fälschlich als „bereits
    // beantwortet" blockiert). Mit echter Bestellnummer bleibt die Gruppierung zulässig.
    const concernGroupable = !isTechnicalSender(ticket!.customerEmail) || !!ticket!.orderNumber;
    if (input.actionType === 'send_email' && ticket!.customerEmail && !distinctConcern && concernGroupable) {
      const email = ticket!.customerEmail.toLowerCase();
      const order = ticket!.orderNumber ?? '';
      const concernTickets = await this.prisma.csTicket.findMany({ where: { orgId: bot.orgId, customerEmail: { equals: email, mode: 'insensitive' }, orderNumber: ticket!.orderNumber ?? null }, select: { id: true } });
      const lastAns = await this.prisma.csExecution.findFirst({ where: { orgId: bot.orgId, ticketId: { in: concernTickets.map((t) => t.id) }, actionType: 'send_email', status: 'succeeded' }, orderBy: { completedAt: 'desc' }, select: { completedAt: true, createdAt: true } });
      const roundMs = lastAns ? (lastAns.completedAt ?? lastAns.createdAt).getTime() : 0;
      concernKey = `${email}::${order}::${roundMs}`;
      // Schnellprüfung: ist DIESE Runde bereits in einem ANDEREN Ticket beantwortet/in Zustellung?
      const dup = await this.prisma.csExecution.findFirst({ where: { orgId: bot.orgId, ticketId: { not: ticket!.id }, concernKey, actionType: 'send_email', status: { in: ['sending', 'succeeded', 'unknown'] } }, select: { id: true } });
      checks.noDuplicateAnswer = !dup;
      if (dup) return block('anliegen_ggf_bereits_beantwortet', checks);
    }

    // Adressänderung: Bestellstatus UNMITTELBAR vor Ausführung erneut prüfen.
    // (Produktiv: Live-Shopify-Check; Phase 1A: bekannter Status aus ticket.metadata.orderShipped.)
    const isAddressAction = ADDRESS_ACTIONS.has(input.actionType);
    if (isAddressAction) {
      const shipped = (ticket!.metadata as any)?.orderShipped === true;
      checks.orderNotShipped = !shipped;
      if (shipped) return block('bestellung_bereits_versendet', checks);
    }

    // 11. Wartezeit — serverseitig anhand tatsächlichem Eingang. AUSNAHME: Für eine
    // von Grokbot freigegebene Adressänderung (approval.waitExemption) entfällt die
    // 60-Minuten-Sperre. Lea kann die Ausnahme NICHT selbst setzen — maßgeblich ist
    // ausschließlich die serverseitig gespeicherte Freigabe.
    const waitMin = settings?.waitMinutes ?? 60;
    // Wartezeit ab der ERSTEN noch unbeantworteten Kundennachricht (nicht der letzten) — Folgefragen
    // setzen die Frist NICHT zurück; nach einer Antwort beginnt eine neue Frist. GEMEINSAME
    // Berechnungsgrundlage mit dem Scheduler über waitAnchorsByTicket (cs-wait.util).
    const anchors = await waitAnchorsByTicket(this.prisma, bot.orgId, [ticket!]);
    const refMs = anchors.get(ticket!.id) ?? new Date(ticket!.lastCustomerMessageAt ?? ticket!.firstMessageAt ?? ticket!.createdAt).getTime();
    checks.waitElapsed = Date.now() - refMs >= waitMin * 60 * 1000;
    // Ausnahme gilt für die von Grokbot freigegebene (zeitkritische) Antwort selbst —
    // unabhängig vom Aktionstyp. So darf Lea z. B. auch bei fehlender Adresse, offener
    // Identitätsprüfung oder bereits versendeter Bestellung sofort antworten.
    const waitExemptionApplies = approval!.waitExemption === true;
    checks.waitExemptionApplies = waitExemptionApplies;
    if (!checks.waitElapsed && !waitExemptionApplies) return block('wartezeit_nicht_abgelaufen', checks);

    // 10. Produktivbetrieb aktiv? setup → blockiert. test/production → (simulierte) Ausführung erlaubt.
    checks.operatingModeAllows = settings?.mode === 'test' || settings?.mode === 'production';
    if (!checks.operatingModeAllows) return block('einrichtungsmodus_kein_versand', checks);

    // Externer Effekt NUR im Produktivbetrieb. Im PRODUKTIVMODUS gilt: fehlen Voraussetzungen
    // für die echte Aktion, wird die Ausführung ausdrücklich BLOCKIERT (VOR Freigabe-Verbrauch) —
    // NIEMALS als „simuliert erfolgreich" gewertet. Im Testmodus bleibt alles simuliert.
    const integrationKey = ACTION_INTEGRATION[input.actionType];
    const isProd = settings?.mode === 'production';
    type RealPlan = { kind: 'email'; mailbox: string; graphMessageId: string; recipient: string; mode: 'reply' | 'direct' } | { kind: 'shopify'; orderExternalId: string; address: any };
    let realPlan: RealPlan | null = null;
    // HARTE INVARIANTE: ein SIMULIERTES Ticket löst NIEMALS einen realen Effekt aus — unabhängig
    // vom Betriebsmodus. Nur echte (simulated=false) Tickets können real ausgeführt werden.
    if (isProd && integrationKey && ticket!.simulated === false) {
      if (integrationKey === 'email') {
        if (!settings?.emailSendEnabled) return block('produktiv_email_versand_nicht_aktiviert', checks);
        if (!this.outlook.appConfigured()) return block('produktiv_graph_nicht_konfiguriert', checks);
        const acct = ticket!.mailbox ? await this.outlook.getAccountByMailbox(bot.orgId, ticket!.mailbox) : null;
        if (!ticket!.mailbox || !acct) return block('produktiv_postfach_unbekannt', checks);
        const graphMessageId = await this.resolveReplyMessageId(bot.orgId, input.ticketId);
        if (!graphMessageId) return block('produktiv_kein_thread_bezug', checks);
        // PRE-SEND-SCHUTZ: unmittelbar vor dem Versand erneut am echten Postfach prüfen, ob das
        // Anliegen bereits (durch einen Mitarbeiter in Outlook ODER über den Hub) beantwortet wurde.
        // Wenn ja → NICHT senden und Ticket als erledigt behandeln (keine weiteren Aufträge). Eine
        // weiterhin offene (neue) Kundenfrage ⇒ 'open' ⇒ regulärer Versand.
        if (ticket!.externalThreadId) {
          const info = await this.outlook.threadOutboundInfo(ticket!.mailbox, ticket!.externalThreadId, ticket!.customerEmail);
          if (info === 'unknown') {
            // Im Zweifel NICHT senden; vorübergehende Sperre → erneute Prüfung in der nächsten Runde.
            checks.threadStatusKnown = false;
            return block('thread_status_unklar', checks);
          }
          // „Durch Mitarbeiter beantwortet" NUR annehmen, wenn die AKTUELLE Kundennachricht bereits
          // beantwortet ist — d. h. die LETZTE Nachricht im Thread ist eine ausgehende Antwort (nicht die
          // Kundennachricht) UND es gibt mehr ausgehende Antworten als WIR selbst gesendet haben.
          // WICHTIG (Behebung answered_by_staff-Regression): Ist die letzte Thread-Nachricht die Kundennachricht
          // (lastIsCustomer=true), wartet der Kunde → NICHT blockieren, auch wenn der Thread aus früheren Runden
          // bereits eine ausgehende Antwort enthält (outboundCount aus Altrunden darf eine NEUE unbeantwortete
          // Kundennachricht nicht fälschlich als „durch Mitarbeiter beantwortet" sperren).
          const ourSends = await this.prisma.csExecution.count({ where: { orgId: bot.orgId, ticketId: input.ticketId, actionType: 'send_email', status: { in: ['succeeded', 'sending'] }, simulated: false } });
          const staffReplied = !info.lastIsCustomer && info.outboundCount > ourSends;
          checks.notAnsweredByStaff = !staffReplied;
          if (staffReplied) {
            await this.markAnsweredByStaff(bot, input.ticketId, approval!.id);
            return block('anliegen_durch_mitarbeiter_beantwortet', checks);
          }
        }
        // AB4: Der tatsächliche Empfänger MUSS dem von Grokbot geprüften/freigegebenen Empfänger entsprechen —
        // NICHT blind an den Thread-Absender antworten. Der freigegebene Empfänger ist durch die Prüfsumme an
        // die Freigabe gebunden (draft.recipients). Entspricht er dem Thread-Absender → Thread-Reply (threading
        // bleibt erhalten); weicht er ab (z. B. Kontaktformular: Thread = mailer@shopify.com, echter Kunde =
        // andere Adresse) → Direktversand an den freigegebenen Empfänger. Technische Empfänger sind unzulässig.
        const approvedActionsArr = Array.isArray(approval!.approvedActions) ? (approval!.approvedActions as any[]) : [];
        const sendAct = approvedActionsArr.find((a) => a?.type === 'send_email') ?? null;
        const approvedRecipient = String(sendAct?.params?.to ?? (Array.isArray(draft!.recipients) ? draft!.recipients[0] : '') ?? ticket!.customerEmail ?? '').trim().toLowerCase();
        checks.recipientKnown = approvedRecipient.length > 3 && approvedRecipient.includes('@') && !isTechnicalSender(approvedRecipient);
        if (!checks.recipientKnown) return block('kundenempfaenger_unklar', checks);
        const threadFrom = await this.outlook.messageFromAddress(ticket!.mailbox, graphMessageId);
        const mode: 'reply' | 'direct' = threadFrom && threadFrom === approvedRecipient ? 'reply' : 'direct';
        realPlan = { kind: 'email', mailbox: ticket!.mailbox, graphMessageId, recipient: approvedRecipient, mode };
      } else if (integrationKey === 'shopify') {
        if (!(settings as any)?.shopifyWriteEnabled) return block('produktiv_shopify_schreibzugriff_nicht_aktiviert', checks);
        const sh = await this.prisma.integration.findFirst({ where: { orgId: bot.orgId, type: 'shopify' as any } });
        if (!sh || sh.status !== 'connected' || !((sh.scopes as string[]) ?? []).includes('write_orders')) return block('produktiv_shopify_nicht_bereit', checks);
        if (isAddressAction) {
          const act = (approval!.approvedActions as any[]).find((a) => a?.type === input.actionType) ?? {};
          const orderExternalId = act.orderExternalId ?? (ticket!.metadata as any)?.orderExternalId ?? null;
          const address = act.address ?? null;
          if (!orderExternalId || !address) return block('produktiv_adresse_oder_bestellung_fehlt', checks);
          realPlan = { kind: 'shopify', orderExternalId: String(orderExternalId), address };
        } else {
          return block('produktiv_keine_aktion_fuer_typ', checks);
        }
      }
    }
    const realEffect = realPlan !== null;

    // 7./8. Doppel-/Parallelausführungs-Schutz: PRO AKTION. Diese Einzelaktion wurde oben bereits gegen
    // executedActions geprüft (idempotent, falls schon erfolgt). Der zusätzliche RACE-SICHERE Schutz gegen
    // doppelte KUNDENANTWORTEN erfolgt unten über den concernKey-Claim (uq_cs_answer_once). Die Freigabe wird
    // NICHT mehr pauschal über usedAt gesperrt (sonst blieben weitere freigegebene Aktionen unausgeführt);
    // usedAt wird erst nach der LETZTEN Aktion gesetzt (markActionExecuted).
    checks.approvalNotUsed = true;

    const exemptionUsed = waitExemptionApplies && !checks.waitElapsed;

    // --- Ausführung: real (nur bei realPlan) sonst simuliert (nur Testmodus) -----
    const simulated = !realPlan;
    let actionResult: any = null;
    if (realPlan) {
      try {
        if (realPlan.kind === 'email') {
          // RACE-SICHERER Doppelantwort-Schutz: VOR dem Versand das Anliegen atomar beanspruchen.
          // Der partielle Unique-Index uq_cs_answer_once (status in sending/succeeded, nicht simuliert)
          // lässt nur EINE reale Antwort je concernKey zu — zwei gleichzeitig freigegebene Tickets
          // zum selben Anliegen können NICHT doppelt versenden (der zweite scheitert hier → Block).
          if (concernKey) {
            // Verwaiste „sending" aus abgebrochenen Läufen (>5 Min) freigeben, dann beanspruchen.
            await this.prisma.csExecution.updateMany({ where: { orgId: bot.orgId, concernKey, status: 'sending', createdAt: { lt: new Date(Date.now() - 5 * 60000) } }, data: { status: 'failed' } }).catch(() => undefined);
            try {
              await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'sending', simulated: false, concernKey } });
            } catch {
              // Paralleler Anliegens-Claim unterlag → es wurde NICHTS versendet. Die Freigabe wurde NICHT
              // verbraucht (Pro-Aktion-Modell markiert erst nach Erfolg), daher nichts freizugeben.
              // Doppelversand bleibt ausgeschlossen (concernKey-Claim + executedActions).
              await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'blocked', simulated: true, detail: { reason: 'anliegen_ggf_bereits_beantwortet', race: true, checks }, completedAt: new Date() } }).catch(() => undefined);
              await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'execution.blocked', entityType: 'execution', entityId: execId, ticketId: input.ticketId, summary: 'anliegen_ggf_bereits_beantwortet (parallel) — Freigabe wieder freigegeben' });
              return { allowed: false, reason: 'anliegen_ggf_bereits_beantwortet', race: true, executionId: execId, checks };
            }
          }
          // Versand an den FREIGEGEBENEN Empfänger: Thread-Reply, wenn er dem Thread-Absender entspricht;
          // sonst Direktversand an genau diesen Empfänger (AB4 — keine stillschweigende Empfängeränderung).
          const r = realPlan.mode === 'reply'
            ? await this.outlook.sendReply(bot.orgId, realPlan.mailbox, realPlan.graphMessageId, draft!.body ?? '')
            : await this.outlook.sendDirectMail(bot.orgId, realPlan.mailbox, realPlan.recipient, draft!.subject ?? 'Ihre Anfrage bei Filapen', draft!.body ?? '');
          if (!r.sent) {
            const error = r.error || 'email_send_failed';
            if (r.unclear) {
              // UNKLARES Versandergebnis (Timeout/Netzwerk/5xx): KEINE automatische Wiederholung.
              // Execution 'unknown' — das Anliegen bleibt über concernKey beansprucht (Index deckt
              // 'unknown' mit ab) → ein erneuter Versand ist gesperrt, bis manuell geklärt.
              await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'unknown', simulated: false, approvalId: approval!.id, detail: { reason: 'versandergebnis_unklar', error, realEffect: true, checks }, completedAt: new Date() } });
              await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'execution.unknown', entityType: 'execution', entityId: execId, ticketId: input.ticketId, summary: `${input.actionType} Versandergebnis UNKLAR — keine Wiederholung: ${error}`, metadata: { realEffect: true, error } });
              return { allowed: false, unclear: true, reason: 'versandergebnis_unklar', error, executionId: execId, checks };
            }
            throw new Error(error); // definitiver Fehler → generischer catch → 'failed', Anliegen freigegeben
          }
          // Versandnachweis festhalten: Annahme durch den Mailserver + verfügbare Identifikatoren.
          actionResult = { sent: true, mailbox: realPlan.mailbox, recipient: realPlan.recipient, mode: realPlan.mode, acceptedAt: r.acceptedAt ?? new Date().toISOString(), sentMessageId: r.sentMessageId ?? null, internetMessageId: r.internetMessageId ?? null, deliveryConfirmed: false };
        } else {
          const r = await this.shopify.updateShippingAddress(bot.orgId, realPlan.orderExternalId, realPlan.address, { botId: bot.botId, name: bot.name });
          if (!r.ok) throw new Error(r.error || 'address_change_failed');
          actionResult = { orderExternalId: realPlan.orderExternalId, changed: true };
        }
      } catch (e: any) {
        // PRODUKTIVVERSUCH FEHLGESCHLAGEN → gilt NIEMALS als Erfolg. Execution 'failed',
        // Entwurf NICHT auf 'sent', Ticket-Status unverändert.
        const error = String(e?.message ?? e).slice(0, 200);
        await this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'failed', simulated: false, approvalId: approval!.id, detail: { reason: 'produktivaktion_fehlgeschlagen', error, realEffect: true, checks }, completedAt: new Date() } });
        await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'execution.failed', entityType: 'execution', entityId: execId, ticketId: input.ticketId, summary: `${input.actionType} PRODUKTIV fehlgeschlagen: ${error}`, metadata: { realEffect: true, error } });
        return { allowed: false, failed: true, simulated: false, reason: 'produktivaktion_fehlgeschlagen', error, executionId: execId, checks };
      }
    }

    // Erfolg (real ODER simuliert im Testmodus) abschließen.
    const effectReason = simulated ? 'simuliert' : 'ausgefuehrt';
    // AUTOMATISCHER ABSCHLUSS: Wenn Grokbot die Antwort als vollständig abschließend beurteilt
    // (approval.closesTicket===true) UND keine Mitarbeiteranfrage mehr offen ist → Ticket direkt
    // 'resolved'. Sonst 'Wartet auf Kunde' (Rückmeldung erwartet). Nur bei send_email.
    // NÄCHSTER ERFORDERLICHER SCHRITT bestimmt Status/Zuständigkeit — NICHT allein die Tatsache eines
    // Versands. Reihenfolge: offene Mitarbeiteranfrage (operativer Blocker) → vollständige Antwort (resolved)
    // → Antwort erfordert ausdrücklich Kundenhandeln (waiting_for_customer) → sonst Zwischenbescheid/kein
    // Kundenhandeln nötig → der nächste Schritt liegt bei uns (in_progress, NICHT „Wartet auf Kunde").
    let finalStatus: string | null = null;
    let finalResolvedReason: string | null = null;
    let finalAssignee: string | null | undefined;
    if (input.actionType === 'send_email') {
      const openStaff = await this.prisma.csStaffRequest.findFirst({ where: { orgId: bot.orgId, ticketId: input.ticketId, status: 'open' }, orderBy: { createdAt: 'asc' }, select: { assignee: true } });
      const sa = (openStaff?.assignee ?? '').toLowerCase();
      if (openStaff) {
        finalStatus = sa === 'kris' ? 'waiting_for_kris' : sa === 'yusuf' || sa === 'gf' ? 'waiting_for_yusuf' : sa === 'lager' ? 'waiting_for_lager' : 'in_progress';
        finalAssignee = sa === 'kris' || sa === 'yusuf' || sa === 'lager' ? sa : 'lea';
      } else if (approval!.closesTicket === true) {
        finalStatus = 'resolved'; finalResolvedReason = 'answered_complete'; finalAssignee = null;
      } else if (approval!.awaitsCustomer === true) {
        finalStatus = 'waiting_for_customer'; finalAssignee = null;
      } else {
        finalStatus = 'in_progress'; finalAssignee = 'lea';
      }
    }
    // Einzelaktion als ausgeführt markieren (usedAt wird erst bei der letzten Aktion gesetzt). Entwurf nur
    // dann auf 'sent' setzen, wenn ALLE Aktionen der Freigabe erledigt sind (sonst scheiterte eine
    // nachfolgende Aktion an „Entwurf unverändert").
    const fullyDone = await this.markActionExecuted(bot.orgId, approval!.id, actionKey, totalActions);
    await this.prisma.$transaction([
      this.prisma.csExecution.update({ where: { id: execId }, data: { status: 'succeeded', simulated, approvalId: approval!.id, detail: { reason: effectReason, realEffect, result: actionResult, actionKey, waitExemption: exemptionUsed, waitExemptionReason: exemptionUsed ? approval!.waitExemptionReason : null, checks }, completedAt: new Date() } }),
      ...(fullyDone ? [this.prisma.csDraft.update({ where: { id: draft!.id }, data: { status: 'sent' } })] : []),
      ...(finalStatus ? [this.prisma.csTicket.update({ where: { id: input.ticketId }, data: { status: finalStatus, assignee: finalAssignee, ...(finalStatus === 'resolved' ? { resolvedAt: new Date(), resolvedReason: finalResolvedReason } : {}) } })] : []),
    ]);

    // Tatsächlich versendete E-Mail als AUSGEHENDE Nachricht im Kommunikationsverlauf festhalten
    // (eindeutig vom Entwurf unterschieden; mit Mailserver-Identifikator als Versandnachweis).
    if (!simulated && input.actionType === 'send_email') {
      await this.prisma.csTicketMessage.create({
        data: {
          orgId: bot.orgId, ticketId: input.ticketId, direction: 'outbound', author: 'bot',
          fromAddress: realPlan && realPlan.kind === 'email' ? realPlan.mailbox : null,
          externalMessageId: (actionResult as any)?.sentMessageId ?? null,
          subject: draft!.subject ?? null, body: draft!.body ?? null, receivedAt: new Date(),
        },
      }).catch(() => undefined);
    }
    await this.audit.log(bot.orgId, {
      actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: simulated ? 'execution.simulated' : 'execution.executed', entityType: 'execution', entityId: execId, ticketId: input.ticketId,
      summary: `${input.actionType} ${simulated ? 'simuliert' : 'PRODUKTIV ausgeführt'} (Freigabe ${approval!.id})${exemptionUsed ? ` · Wartezeit-Ausnahme: ${approval!.waitExemptionReason}` : ''}`,
      metadata: { simulated, realEffect, waitExemption: exemptionUsed, waitExemptionReason: exemptionUsed ? approval!.waitExemptionReason : null },
    });

    // §2: Gemeinsame Antwort deckt mehrere zusammengehörige Anfragen ab → nach bestätigtem Versand
    // werden ALLE abgedeckten Tickets automatisch abgeschlossen (resolvedAt greift → keine Reaktivierung,
    // keine weiteren Aufträge). Welche Tickets abgedeckt sind, bestimmen Lea/Grokbot fachlich (KC-0182)
    // über draft.coveredTicketIds. Funktioniert für 2, 3, 5, 10 … Nachrichten.
    let coveredClosed = 0;
    const covered = Array.isArray((draft as any)?.coveredTicketIds) ? ((draft as any).coveredTicketIds as string[]) : [];
    if (input.actionType === 'send_email' && covered.length) {
      coveredClosed = await this.closeCoveredTickets(bot, input.ticketId, covered, execId);
    }
    return { allowed: true, simulated, executionId: execId, realEffect, waitExemptionUsed: exemptionUsed, coveredClosed, checks };
  }

  /**
   * ABSCHLUSS OHNE ANTWORTBEDARF — Vorschlag durch Lea (z. B. automatische Benachrichtigung ohne
   * Handlungsbedarf, bereits ausreichend beantwortete Mehrfachanfrage, laut KC keine Antwort nötig).
   * Erzeugt eine UNABHÄNGIGE Grokbot-Prüfung (close_review) OHNE künstlichen Entwurf/E-Mail-Versand.
   * Der bestehende Schutz gegen leere Review-Requests bei bereits versendeten Antworten bleibt unberührt
   * (dies ist ein getrennter Pfad).
   */
  async proposeCloseReview(leaBot: CsBotContext, ticketId: string, input: { reason?: string; knowledgeRefs?: any }) {
    if (leaBot.role !== 'lea') throw new ForbiddenException('Nur Lea darf einen Abschluss ohne Antwortbedarf vorschlagen');
    const ticket = await this.prisma.csTicket.findFirst({ where: { id: ticketId, orgId: leaBot.orgId }, select: { id: true, ticketNo: true } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    const r = await this.orchestrator.enqueue(leaBot.orgId, { type: 'close_review', targetRole: 'grokbot', ticketId, dedupKey: `closereview:${ticketId}`, payload: { reason: input.reason ?? null, knowledgeRefs: input.knowledgeRefs ?? null } });
    await this.prisma.csTicket.update({ where: { id: ticketId }, data: { status: 'waiting_for_review' } }).catch(() => undefined);
    if (!r.deduplicated) await this.orchestrator.dispatchWebhook(leaBot.orgId, 'grokbot').catch(() => undefined);
    await this.audit.log(leaBot.orgId, { actorType: 'bot', actorId: leaBot.botId, actorName: leaBot.name, action: 'ticket.close_proposed', entityType: 'ticket', entityId: ticketId, ticketId, summary: `${ticket.ticketNo}: Abschluss ohne Antwortbedarf vorgeschlagen (${input.reason ?? '—'})` });
    return { ok: true, taskId: r.id };
  }

  /**
   * Grokbots UNABHÄNGIGE Entscheidung über einen Abschluss ohne Antwortbedarf. approve=true →
   * Ticket 'resolved' (Grund 'no_reply_needed'), offene Aufträge storniert; approve=false → zurück
   * in die reguläre Bearbeitung (Lea erstellt eine echte Antwort). KEIN E-Mail-Versand in beiden Fällen.
   */
  async decideClose(grokBot: CsBotContext, input: { ticketId: string; approve: boolean; notes?: string; knowledgeRefs?: any }) {
    if (grokBot.role !== 'grokbot') throw new ForbiddenException('Nur Grokbot darf diese Prüfung abschließen');
    const ticket = await this.prisma.csTicket.findFirst({ where: { id: input.ticketId, orgId: grokBot.orgId }, select: { id: true, ticketNo: true } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    if (input.approve) {
      await this.prisma.csTicket.update({ where: { id: input.ticketId }, data: { status: 'resolved', resolvedAt: new Date(), resolvedReason: 'no_reply_needed' } });
      await this.prisma.csBotTask.updateMany({ where: { orgId: grokBot.orgId, ticketId: input.ticketId, status: { in: ['queued', 'claimed', 'processing'] } }, data: { status: 'cancelled', lastError: 'closed_no_reply' } }).catch(() => undefined);
      await this.audit.log(grokBot.orgId, { actorType: 'bot', actorId: grokBot.botId, actorName: grokBot.name, action: 'ticket.closed_no_reply', entityType: 'ticket', entityId: input.ticketId, ticketId: input.ticketId, summary: `${ticket.ticketNo}: ohne Antwortbedarf abgeschlossen${input.notes ? ` — ${input.notes}` : ''}`, metadata: { knowledgeRefs: input.knowledgeRefs ?? null } });
    } else {
      await this.prisma.csTicket.update({ where: { id: input.ticketId }, data: { status: 'in_progress' } }).catch(() => undefined);
      const r = await this.orchestrator.enqueue(grokBot.orgId, { type: 'draft_request', targetRole: 'lea', ticketId: input.ticketId, dedupKey: `draftreq:${input.ticketId}`, payload: { trigger: 'close_rejected' } });
      if (!r.deduplicated) await this.orchestrator.dispatchWebhook(grokBot.orgId, 'lea').catch(() => undefined);
      await this.audit.log(grokBot.orgId, { actorType: 'bot', actorId: grokBot.botId, actorName: grokBot.name, action: 'ticket.close_rejected', entityType: 'ticket', entityId: input.ticketId, ticketId: input.ticketId, summary: `${ticket.ticketNo}: Abschluss abgelehnt — reguläre Antwort nötig${input.notes ? ` (${input.notes})` : ''}` });
    }
    return { ok: true, decision: input.approve ? 'closed' : 'needs_answer' };
  }

  /**
   * Freigabe ZURÜCKZIEHEN (Grokbot) — VOR dem Versand. Entwertet die Freigabe und stoppt laufende
   * Ausführungsprüfungen, damit keine (auch keine gemeinsame) Antwort mehr versendet wird. Bereits
   * VERWENDETE Freigaben (Versand erfolgt) können NICHT zurückgezogen werden — kein erneuter Versand.
   */
  async revokeApproval(grokBot: CsBotContext, approvalId: string, reason?: string) {
    if (grokBot.role !== 'grokbot') throw new ForbiddenException('Nur Grokbot darf eine Freigabe zurückziehen');
    const a = await this.prisma.csApproval.findFirst({ where: { id: approvalId, orgId: grokBot.orgId }, select: { id: true, ticketId: true, valid: true, usedAt: true, draftGroupId: true } });
    if (!a) throw new NotFoundException('Freigabe nicht gefunden');
    if (a.usedAt) return { ok: false, reason: 'already_used', message: 'Freigabe bereits verwendet (Antwort versendet) — kein Rückzug, kein erneuter Versand.' };
    const upd = await this.prisma.csApproval.updateMany({ where: { id: approvalId, valid: true, usedAt: null }, data: { valid: false, invalidatedReason: reason ? `revoked:${reason}`.slice(0, 120) : 'revoked_by_grokbot' } });
    // Laufende Ausführungsprüfungen und fällige Versandaufträge dieses Tickets stoppen (Doppelversandschutz).
    await this.prisma.csBotTask.updateMany({ where: { orgId: grokBot.orgId, ticketId: a.ticketId, type: { in: ['execute_check', 'decision_ready'] }, status: { in: ['queued', 'claimed', 'processing'] } }, data: { status: 'cancelled', lastError: 'approval_revoked' } }).catch(() => undefined);
    await this.audit.log(grokBot.orgId, { actorType: 'bot', actorId: grokBot.botId, actorName: grokBot.name, action: 'approval.revoked', entityType: 'approval', entityId: approvalId, ticketId: a.ticketId, summary: `Freigabe zurückgezogen${reason ? `: ${reason}` : ''}` });
    return { ok: upd.count === 1, revoked: upd.count === 1, alreadyInvalid: upd.count === 0 };
  }

  /** Legt bei einer Eskalation ein nachvollziehbares Staff-Request an (idempotent je Ticket+Empfänger+offen). */
  private async ensureEscalationStaffRequest(bot: { orgId: string; botId: string; name: string }, ticketId: string, assignee: string, reason: string, correctionNotes: string | null, draft?: { id: string; draftGroupId: string; versionNum: number }): Promise<string | null> {
    try {
      const existing = await this.prisma.csStaffRequest.findFirst({ where: { orgId: bot.orgId, ticketId, assignee, status: 'open' }, select: { id: true } });
      if (existing) return existing.id;
      const ticket = await this.prisma.csTicket.findFirst({ where: { id: ticketId, orgId: bot.orgId }, select: { ticketNo: true, subject: true, customerEmail: true } });
      const sr = await this.prisma.csStaffRequest.create({
        data: {
          orgId: bot.orgId, ticketId, assignee,
          reason: reason.slice(0, 255),
          summary: `${ticket?.ticketNo ?? ''}: ${ticket?.subject ?? ''}`.slice(0, 2000),
          customerHistory: ticket?.customerEmail ?? null,
          question: correctionNotes ?? null,
          correctionNotes: correctionNotes ?? null,
          draftRef: draft ? { draftId: draft.id, draftGroupId: draft.draftGroupId, versionNum: draft.versionNum } : undefined,
          urgency: 'high', status: 'open',
        },
      });
      // Erinnerungs-Followup (4h), damit eine unbeantwortete Eskalation sichtbar bleibt.
      await this.prisma.csFollowup.create({ data: { orgId: bot.orgId, ticketId, staffRequestId: sr.id, kind: 'staff_reminder', dueAt: new Date(Date.now() + 4 * 3600 * 1000), status: 'pending' } }).catch(() => undefined);
      await this.audit.log(bot.orgId, { actorType: 'system', action: 'staff_request.created', entityType: 'staff_request', entityId: sr.id, ticketId, summary: `${ticket?.ticketNo ?? ticketId} Eskalation → ${assignee} (${reason})` });
      return sr.id;
    } catch { return null; }
  }

  /** Schließt die durch eine gemeinsame Antwort abgedeckten Tickets und entwertet ihre offenen Aufträge. */
  private async closeCoveredTickets(bot: { orgId: string; botId: string; name: string }, mainTicketId: string, coveredIds: string[], execId: string): Promise<number> {
    const ids = [...new Set(coveredIds.map((x) => String(x)))].filter((x) => x && x !== mainTicketId);
    if (!ids.length) return 0;
    // ABSCHLIESSEND statt Zwischenbescheid (AB10/Klarstellung 2): abgedeckte Tickets NUR schließen, wenn das
    // Hauptticket KEINE offene operative Mitarbeiteranfrage mehr hat — sonst war die gemeinsame Antwort kein
    // vollständiger Abschluss, und offene Verpflichtungen würden verloren gehen.
    const mainOpenStaff = await this.prisma.csStaffRequest.count({ where: { orgId: bot.orgId, ticketId: mainTicketId, status: 'open' } });
    if (mainOpenStaff > 0) {
      await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'ticket.covered_close_deferred', entityType: 'ticket', entityId: mainTicketId, ticketId: mainTicketId, summary: `Gemeinsamer Abschluss zurückgestellt: Hauptticket hat noch eine offene Mitarbeiteranfrage (Zwischenbescheid ≠ Abschluss)` }).catch(() => undefined);
      return 0;
    }
    // Nur noch nicht abgeschlossene Tickets der Org.
    const tickets = await this.prisma.csTicket.findMany({ where: { orgId: bot.orgId, id: { in: ids }, status: { not: 'resolved' } }, select: { id: true, ticketNo: true } });
    let closed = 0;
    for (const t of tickets) {
      try {
        // Abgedeckte Tickets mit EIGENER offener Mitarbeiteranfrage NICHT mitschließen (eigene Verpflichtung bleibt).
        const ownOpenStaff = await this.prisma.csStaffRequest.count({ where: { orgId: bot.orgId, ticketId: t.id, status: 'open' } });
        if (ownOpenStaff > 0) continue;
        await this.prisma.$transaction([
          this.prisma.csTicket.update({ where: { id: t.id }, data: { status: 'resolved', resolvedAt: new Date(), resolvedByTicketId: mainTicketId, resolvedReason: 'covered_by_common_answer', assignee: null } }),
          // Offene Entwürfe/Freigaben dieses abgedeckten Tickets entwerten.
          this.prisma.csApproval.updateMany({ where: { orgId: bot.orgId, ticketId: t.id, valid: true, usedAt: null }, data: { valid: false, invalidatedReason: 'covered_by_common_answer' } }),
          // Offene Aufträge (draft_request etc.) entwerten → keine Endlosschleife, keine Doppelbearbeitung.
          this.prisma.csBotTask.updateMany({ where: { orgId: bot.orgId, ticketId: t.id, status: { in: ['queued', 'claimed', 'processing'] } }, data: { status: 'cancelled', lastError: 'covered_by_common_answer' } }),
        ]);
        closed++;
        await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'ticket.covered_closed', entityType: 'ticket', entityId: t.id, ticketId: t.id, summary: `${t.ticketNo} durch gemeinsame Antwort abgeschlossen (Ausführung ${execId})`, metadata: { resolvedByTicketId: mainTicketId, execId } });
      } catch { /* einzelnes Ticket darf den Hauptversand nicht scheitern lassen */ }
    }
    return closed;
  }
}
