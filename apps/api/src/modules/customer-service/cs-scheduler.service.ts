import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { CsOrchestratorService } from './cs-orchestrator.service';
import { CsStaffService } from './cs-staff.service';
import { CsReportService } from './cs-report.service';
import { CsOutlookService } from './cs-outlook.service';
import { CsAttachmentService } from './cs-attachment.service';
import { CsAuditService } from './cs-audit.service';
import { CsApprovalService } from './cs-approval.service';
import { CsSummaryService } from './cs-summary.service';
import { CsShopifyService } from './cs-shopify.service';
import { waitAnchorsByTicket, ticketAgeCutoff, CS_MAX_TICKET_AGE_DAYS, isRecheckableBlockReason, MARKETING_MAILBOX, extractCustomerEmailFromText } from './cs-wait.util';

/**
 * Zeitgesteuerte Absicherung der Auftragssteuerung (Phase 1D, Punkt 6).
 *
 * Läuft NUR, wenn die Serverumgebung CS_SCHEDULER_ENABLED=true setzt (Standard AUS),
 * damit die zeitgesteuerte Verarbeitung bewusst freigeschaltet werden muss. Dieselbe
 * konsolidierte Logik ist jederzeit manuell über POST /customer-service/orchestration/tick
 * (Owner/Admin) aufrufbar.
 *
 * Verarbeitet: abgelaufene Bearbeitungs-Leases (Rückrollen/Dead-Letter), wiederkehrende
 * 48-Stunden-Wiedervorlagen, fällige Ausführungen nach Ablauf der 60-Minuten-Wartezeit
 * (erneute Einreihung zur Freigabekontrolle) und den Tagesbericht 08:00 Europe/Berlin.
 *
 * KEIN echter E-Mail-Versand: die eigentliche Kundenaktion läuft weiterhin ausschließlich
 * durch die serverseitige Freigabekontrolle (im Einrichtungsmodus/Not-Aus blockiert/simuliert).
 */
@Injectable()
export class CsSchedulerService {
  private readonly log = new Logger('CsScheduler');
  private readonly enabled = process.env.CS_SCHEDULER_ENABLED === 'true';

  constructor(
    private readonly prisma: PrismaService,
    private readonly orchestrator: CsOrchestratorService,
    private readonly staff: CsStaffService,
    private readonly reports: CsReportService,
    private readonly outlook: CsOutlookService,
    private readonly attachments: CsAttachmentService,
    private readonly audit: CsAuditService,
    private readonly approvals: CsApprovalService,
    private readonly summaries: CsSummaryService,
    private readonly csShopify: CsShopifyService,
  ) {}

  /**
   * AB5/AB15 — SERVERSEITIGE Ausführungs-Absicherung: Ein Bot darf eine notwendige Aktion nicht dadurch
   * verlieren, dass er den execute_check-Auftrag bestätigt, OHNE /execute aufzurufen. Dieser Schritt führt
   * gültige, fällige, noch NICHT ausgeführte freigegebene Aktionen nach einer Karenzzeit (Lea hat Vorrang)
   * SELBST über die bestehende Freigabekontrolle (Gate) aus — mit allen Pflichtprüfungen (Wartezeit,
   * Doppelantwort, Empfänger, Prüfsumme, Modus). Pro Aktion idempotent; bereits ausgeführte Aktionen werden
   * übersprungen. Kein Doppelversand, keine Umgehung des Gates. Behebt „freigegeben aber nie versendet"
   * (z. B. FT-0136/FT-1185) und holt fehlende Einzelaktionen von Mehrfach-Freigaben nach (FT-1304/0886/1273).
   */
  async executeDueApprovalsServerSide(orgId: string): Promise<{ attempted: number; executed: number; blocked: number }> {
    const s = await this.prisma.csSettings.findUnique({ where: { orgId }, select: { autoOrchestration: true, waitMinutes: true, marketingPaused: true } });
    if (!s?.autoOrchestration) return { attempted: 0, executed: 0, blocked: 0 };
    const leaCred = await this.prisma.csBotCredential.findFirst({ where: { orgId, botRole: 'lea', active: true, revokedAt: null }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true } }).catch(() => null);
    const leaCtx = { orgId, botId: leaCred?.id ?? '00000000-0000-0000-0000-000000000000', name: leaCred?.name ?? 'Hub-Ausführung', role: 'lea', scopes: ['action:request'] };
    // §4 KOSTEN: Die technische AUSFÜHRUNG freigegebener Aktionen erledigt der Hub SELBST (deterministisch,
    // durch dieselbe Freigabekontrolle) — es wird KEIN execute_check/decision_ready mehr an die KI-Bots
    // ausgegeben (das sind rein technische Schritte ohne fachliche KI-Arbeit). Grokbots fachliche Prüfung
    // bleibt unberührt. KEINE Karenzzeit mehr (keine doppelte KI-Ausführung durch Lea).
    const rows = await this.prisma.csApproval.findMany({
      where: { orgId, decision: 'approved', valid: true, usedAt: null },
      select: { id: true, ticketId: true, draftId: true, approvedActions: true, executedActions: true, createdAt: true, waitExemption: true,
        ticket: { select: { id: true, firstMessageAt: true, lastCustomerMessageAt: true, createdAt: true, resolvedAt: true, mailbox: true } } },
      orderBy: { createdAt: 'asc' }, take: 80,
    });
    const waitMin = s.waitMinutes ?? 60;
    const cutoffMs = Date.now() - waitMin * 60000;
    const anchorTickets = rows.map((r) => r.ticket).filter((t): t is NonNullable<typeof t> => !!t);
    const anchors = await waitAnchorsByTicket(this.prisma, orgId, anchorTickets);
    const marketingPaused = !!s.marketingPaused;
    let attempted = 0; let executed = 0; let blocked = 0; let skippedOverholt = 0; let skippedNotDue = 0;
    for (const a of rows) {
      if (executed >= 50) break;
      const actions = Array.isArray(a.approvedActions) ? (a.approvedActions as any[]) : [];
      const done: string[] = Array.isArray(a.executedActions) ? (a.executedActions as string[]) : [];
      // Marketing-Postfach pausiert → marketing@-Tickets nicht ausführen.
      if (marketingPaused && (a.ticket?.mailbox ?? '').toLowerCase() === MARKETING_MAILBOX) continue;
      // FACHLICH ÜBERHOLT / ABHÄNGIG: eine KUNDENANTWORT NICHT ausführen, wenn seit der Freigabe eine neue
      // Kundennachricht/Mitarbeiterentscheidung eingegangen ist oder eine offene Mitarbeiteranfrage besteht.
      const newerMsg = await this.prisma.csTicketMessage.count({ where: { orgId, ticketId: a.ticketId!, createdAt: { gt: (a as any).createdAt ?? new Date(0) }, direction: { in: ['inbound', 'internal'] } } }).catch(() => 0);
      const openStaff = await this.prisma.csStaffRequest.count({ where: { orgId, ticketId: a.ticketId!, status: 'open' } }).catch(() => 0);
      // Wartezeit-Fälligkeit (nur für Kundenantworten) — verhindert wiederholte „blocked"-Datensätze für
      // noch nicht fällige Freigaben. Interne Aktionen/Bestellnotizen unterliegen der Wartezeit NICHT.
      const ref = a.ticket ? anchors.get(a.ticket.id) ?? null : null;
      const waitDue = a.waitExemption === true || (ref != null && ref <= cutoffMs);
      for (let idx = 0; idx < actions.length; idx++) {
        const act = actions[idx];
        if (!act?.type) continue;
        const disc = String(act?.params?.to ?? act?.params?.sourceMessageId ?? act?.params?.orderExternalId ?? act?.params?.orderNumber ?? '').toLowerCase();
        const key = `${idx}:${act.type}:${disc}`;
        if (done.includes(key)) continue; // bereits ausgeführt → überspringen (kein Doppelversand)
        if (act.type === 'send_email') {
          if (newerMsg > 0 || openStaff > 0) { skippedOverholt++; continue; } // ggf. überholt/abhängig
          if (!waitDue) { skippedNotDue++; continue; } // Wartezeit noch nicht abgelaufen → kein Versuch (kein KI-Aufruf, kein Blocked-Datensatz)
        }
        attempted++;
        try {
          const r: any = await this.approvals.requestExecution(leaCtx as any, { ticketId: a.ticketId!, draftId: a.draftId!, approvalId: a.id, actionType: act.type, idempotencyKey: `srv:${a.id}:${idx}`, actionIndex: idx });
          if (r?.allowed || r?.idempotent) executed++; else blocked++;
        } catch { blocked++; }
      }
    }
    void skippedNotDue;
    if (skippedOverholt) await this.audit.log(orgId, { actorType: 'system', action: 'execution.server_side_skipped_overholt', entityType: 'approval', summary: `${skippedOverholt} Kundenantwort(en) NICHT serverseitig nachgeholt (neue Nachricht/Mitarbeiterentscheidung/offene Anfrage → ggf. fachlich überholt; regulärer Prozess)` }).catch(() => undefined);
    if (executed || blocked) await this.audit.log(orgId, { actorType: 'system', action: 'execution.server_side_nachhol', entityType: 'approval', summary: `Serverseitige Ausführungs-Absicherung: ${executed} Aktion(en) ausgeführt/idempotent, ${blocked} (noch) blockiert (reguläre Pflichtprüfungen) von ${attempted} geprüft` });
    return { attempted, executed, blocked };
  }

  @Cron(CronExpression.EVERY_5_MINUTES, { name: 'cs-orchestration-tick' })
  async scheduledTick() {
    if (!this.enabled) return;
    const orgs = await this.prisma.csSettings.findMany({ select: { orgId: true } });
    for (const o of orgs) {
      try {
        await this.runTick(o.orgId);
      } catch (e: any) {
        this.log.warn(`Tick fehlgeschlagen (${o.orgId}): ${String(e?.message ?? e).slice(0, 160)}`);
      }
    }
  }

  /** Konsolidierte zeitgesteuerte Verarbeitung (Scheduler + manueller Tick). */
  async runTick(orgId: string) {
    const reclaimed = await this.orchestrator.reclaimExpired(orgId);
    await this.staff.listFollowups(orgId, {}); // löst wiederkehrende Erinnerungen (rollOverdue) aus
    // HÖCHSTE PRIORITÄT: abgeschnittene Nachrichten (255 Zeichen, Alt-Import über bodyPreview)
    // vollständig nachladen und darauf basierende Entwürfe/Freigaben erneut prüfen lassen —
    // VOR der Übergabe neuer/fälliger Arbeit, damit nichts auf unvollständiger Basis läuft.
    const backfill = await this.outlook.backfillTruncatedBodies(orgId, { maxMessages: 40 }).catch((e: any) => ({ repaired: 0, affectedTicketIds: [] as string[], reason: String(e?.message ?? e).slice(0, 80), candidates: 0, failed: 0, morePending: false }));
    const reReviewed = backfill.affectedTicketIds.length
      ? await this.orchestrator.reReviewAfterBackfill(orgId, backfill.affectedTicketIds).catch(() => ({ invalidated: 0, revised: 0, skipped: 0 }))
      : { invalidated: 0, revised: 0, skipped: 0 };
    // Bereinigung: fälschlich als eingehend gespeicherte EIGENE Antworten als ausgehend korrigieren
    // und dadurch irrtümlich reaktivierte Tickets reparieren (keine Doppelantworten/Fristneustarts).
    const reclass = await this.outlook.reclassifyOwnOutbound(orgId, { maxMessages: 50 }).catch((e: any) => ({ reclassified: 0, affectedTicketIds: [] as string[], reason: String(e?.message ?? e).slice(0, 80), candidates: 0, tagged: 0, failed: 0, morePending: false }));
    const reclassRepair = reclass.affectedTicketIds.length
      ? await this.orchestrator.repairReactivatedByOwnMessage(orgId, reclass.affectedTicketIds).catch(() => ({ fixedStatus: 0, cancelled: 0, invalidated: 0 }))
      : { fixedStatus: 0, cancelled: 0, invalidated: 0 };
    // §14: lastCustomerMessageAt auf die letzte ECHTE Kundennachricht korrigieren (NDR/interne Nachricht darf
    // die Frist nicht vorrücken) — VOR der Altersprüfung, damit die 30-Tage-Grenze korrekt greift.
    const lcmFixed = await this.reconcileLastCustomerMessageAt(orgId).catch(() => ({ fixed: 0 }));
    // Altersgrenze: zu alte Tickets (letzte Kundennachricht > 30 Tage) aus der aktiven Bearbeitung nehmen.
    const aged = await this.excludeAgedTickets(orgId).catch(() => ({ excluded: 0, cancelledTasks: 0, invalidatedApprovals: 0 }));
    // Überholte Mitarbeiteranfragen (Ticket >30 Tage/ausgeschlossen) aus der aktiven Aufgabenliste nehmen.
    const staffObsolete = await this.obsoleteStaleStaffRequests(orgId).catch(() => ({ obsoleted: 0 }));
    const contactFix = await this.fixContactFormCustomers(orgId).catch(() => ({ checked: 0, fixed: 0 }));
    // §7: verwaiste, überholte Ausführungen (pending/sending, Freigabe ungültig/verbraucht) bereinigen,
    // bevor die Fälligkeitsprüfung läuft (keine Dauer-Blockade eines Slots).
    const orphanExec = await this.reconcileOrphanedExecutions(orgId).catch(() => ({ cleaned: 0 }));
    // §4/KOSTEN: Die technische AUSFÜHRUNG fälliger, freigegebener Aktionen erledigt der Hub SELBST über die
    // Freigabekontrolle — KEINE execute_check-/decision_ready-Aufträge mehr an die KI-Bots (rein technischer
    // Schritt ohne fachliche KI-Arbeit). Grokbots fachliche Prüfung bleibt unberührt.
    const serverSideExec = await this.executeDueApprovalsServerSide(orgId).catch(() => ({ attempted: 0, executed: 0, blocked: 0 }));
    const dueExecutions = { candidates: 0, enqueued: 0 }; // execute_check-Bot-Aufträge entfallen (Hub führt selbst aus)
    // Posteingang abrufen — intern streng gated (nur Produktiv + freigeschaltet).
    const inbox = await this.outlook.ingestInbox(orgId).catch(() => ({ ingested: 0, reason: 'error' }));
    // Importlücke heilen: aktive Tickets ohne importierte Kundennachricht aus dem bekannten Outlook-Thread
    // nachladen (verhindert leere Tickets mit Endlos-Entwurfsaufträgen, z. B. FT-0763). Vor der Übergabe an Lea.
    const recoveredMsgs = await this.outlook.recoverMissingInboundMessages(orgId, { max: 10 }).catch(() => ({ candidates: 0, recovered: 0, stillEmpty: 0 }));
    // Verifizierter Auto-Abschluss (Punkt 4): nur nachweisbar beantwortete / Grokbot-freigegebene No-Reply-Fälle.
    const autoClosed = await this.autoCloseVerified(orgId).catch(() => ({ closedCovered: 0, closedNoReply: 0 }));
    // Separate Prüfung bereits geschlossener Tickets: mit Nachweis (offene Mitarbeiteranfrage) reaktivieren.
    const reopened = await this.reactivateWrongfullyClosed(orgId).catch(() => ({ reactivated: 0 }));
    // Neue/offene Tickets an Lea übergeben (draft_request, FIFO, dedupliziert) — nur im Live-Betrieb.
    const activated = await this.orchestrator.activateNewTickets(orgId).catch(() => ({ activated: 0, reason: 'error' }));
    // Fehlende Mitarbeiterbenachrichtigungen nachziehen, dann real zustellen (Produktiv + Not-Aus aus).
    const staffNotifyEnsured = await this.ensureStaffNotifications(orgId).catch(() => ({ enqueued: 0, open: 0 }));
    const staffNotified = await this.processEscalationNotifications(orgId).catch(() => ({ sent: 0, reason: 'error' }));
    // Rückstand in kontrollierten Chargen abarbeiten — NUR wenn ausdrücklich freigeschaltet
    // (backlogEnabled; zusätzlich greift die Gatelogik in ingestBacklog: Produktiv + Not-Aus aus).
    const s = await this.prisma.csSettings.findUnique({ where: { orgId }, select: { backlogEnabled: true } });
    const backlog = s?.backlogEnabled
      ? await this.outlook.ingestBacklog(orgId, { maxPerMailbox: 50 }).catch(() => ({ processed: 0, reason: 'error' }))
      : { processed: 0, reason: 'disabled' };
    // Selbstheilung: Tickets, die ohne prüfbaren Entwurf in 'Wartet auf Grokbot/Versand' hängen,
    // aber bereits erfolgreich beantwortet wurden → korrekten Status wiederherstellen.
    const reconciled = await this.reconcileStuckTickets(orgId).catch(() => ({ reconciled: 0 }));
    // §3/AB7: gestrandete Tickets (Lea-draft_request terminal, kein Entwurf) in den regulären No-Reply-Review führen.
    const strandedRouted = await this.orchestrator.reconcileStrandedNoReply(orgId).catch(() => ({ routed: 0 }));
    // Status & Zuständigkeit aktiver Tickets konsistent daraus ableiten, wer als Nächstes handeln muss
    // (behebt „Wartet auf Kunde trotz offener Mitarbeiteranfrage" und veraltete Grokbot-Zuständigkeit).
    const stateReconciled = await this.reconcileTicketStatesAndAssignees(orgId).catch(() => ({ statusFixed: 0, assigneeFixed: 0 }));
    // §3/§4/§12: beantwortete Tickets ohne ausstehende Kundenhandlung korrekt auf 'resolved' setzen.
    const answeredResolved = await this.resolveAnsweredNoActionTickets(orgId).catch(() => ({ resolved: 0 }));
    // §8/§9: gestrandete aktive Tickets (reaktiviert/fälschlich geschlossen) ohne laufenden Auftrag erneut an Lea übergeben.
    const redriven = await this.redriveStalledActiveTickets(orgId).catch(() => ({ redriven: 0 }));
    const outboundBackfill = await this.backfillOutboundMessages(orgId).catch(() => ({ created: 0, candidates: 0 }));
    // Kundenanhänge aktiver Tickets aus Outlook nachladen (Bilder/Videos/PDFs/CID), privat in R2.
    const attachments = await this.attachments.backfill(orgId, { max: 15 }).catch(() => ({ messagesChecked: 0, imported: 0 }));
    // PUMPE: beide Rollen bis zur freien Kapazität wecken, solange fällige Aufträge warten —
    // auch solche aus früheren Takten, die nie abgeholt wurden (behebt liegengebliebene Freigaben).
    const pumpLea = await this.orchestrator.pumpRole(orgId, 'lea').catch(() => ({ pinged: 0, queuedDue: 0, inflight: 0 }));
    const pumpGrok = await this.orchestrator.pumpRole(orgId, 'grokbot').catch(() => ({ pinged: 0, queuedDue: 0, inflight: 0 }));
    // AB14: erkannte Bestellnummern gegen Shopify + Kundenidentität verifizieren (nur lesend, ratenbegrenzt).
    const orderVerify = await this.csShopify.verifyBatch(orgId, 10).catch(() => ({ verified: 0, checked: 0 }));
    // AB14/§1: inhaltliche KI-Zusammenfassungen aktuell halten. In try/catch gekapselt, damit ein (auch
    // SYNCHRONER) Fehler den Takt NICHT abbricht und der tatsächliche Fehlertext in den Audit-Logs sichtbar
    // wird (keine unbemerkte Stillstandslage).
    let summaries: any = { generated: 0, checked: 0 };
    try {
      summaries = await this.summaries.refreshBatch(orgId, 24);
    } catch (e: any) {
      summaries = { generated: 0, checked: 0, error: String(e?.message ?? e).slice(0, 200) };
      await this.audit.log(orgId, { actorType: 'system', action: 'summary.tick_error', entityType: 'ticket', summary: `KI-Zusammenfassung — Fehler im Takt: ${String(e?.message ?? e).slice(0, 200)}` }).catch(() => undefined);
    }
    const dailyReport = await this.reports.ensureDailyDue(orgId);
    return { reclaimed, summaries, orderVerify, strandedRouted, backfill, reReviewed, reclass, reclassRepair, lcmFixed, aged, staffObsolete, contactFix, recoveredMsgs, autoClosed, reopened, orphanExec, dueExecutions, serverSideExec, inbox, activated, staffNotifyEnsured, staffNotified, reconciled, stateReconciled, answeredResolved, redriven, outboundBackfill, attachments, pumpLea, pumpGrok, backlog, dailyReport };
  }

  /**
   * Repariert Tickets, die fälschlich in 'waiting_for_review'/'waiting_for_send' feststecken, obwohl es
   * KEINEN einreichbaren Entwurf mehr gibt und bereits eine Antwort erfolgreich versandt wurde (und keine
   * neuere Kundennachricht vorliegt) → zurück auf 'waiting_for_customer'. Behebt die Status-Sackgasse nach
   * einem Prüfauftrag ohne Entwurf, ohne den Doppelschutz zu berühren.
   */
  async reconcileStuckTickets(orgId: string) {
    const stuck = await this.prisma.csTicket.findMany({ where: { orgId, status: { in: ['waiting_for_review', 'waiting_for_send'] } }, select: { id: true, ticketNo: true, lastCustomerMessageAt: true } });
    let reconciled = 0;
    for (const t of stuck) {
      const submitted = await this.prisma.csDraft.findFirst({ where: { orgId, ticketId: t.id, status: 'submitted' }, select: { id: true } });
      if (submitted) continue; // legitim in Prüfung
      const lastSend = await this.prisma.csExecution.findFirst({ where: { orgId, ticketId: t.id, actionType: 'send_email', status: 'succeeded' }, orderBy: { completedAt: 'desc' }, select: { completedAt: true, createdAt: true } });
      if (!lastSend) continue; // nie beantwortet → nicht automatisch umstellen
      const sendMs = (lastSend.completedAt ?? lastSend.createdAt).getTime();
      const lcm = t.lastCustomerMessageAt ? t.lastCustomerMessageAt.getTime() : 0;
      if (lcm > sendMs) continue; // neue Kundennachricht → gehört in die normale Bearbeitung
      await this.prisma.csTicket.update({ where: { id: t.id }, data: { status: 'waiting_for_customer' } }).catch(() => undefined);
      await this.audit.log(orgId, { actorType: 'system', action: 'ticket.status_reconciled', entityType: 'ticket', entityId: t.id, ticketId: t.id, summary: `${t.ticketNo}: hängender Prüfstatus ohne Entwurf → waiting_for_customer (bereits beantwortet)` });
      reconciled++;
    }
    return { reconciled };
  }

  /** Von-Postfach für interne Mitarbeiter-Benachrichtigungen (Eskalationen). */
  private readonly STAFF_NOTIFY_FROM = process.env.CS_STAFF_NOTIFY_FROM || 'info@filapen.de';
  private staffEmail(assignee: string): string | null {
    if (!['kris', 'yusuf', 'lager'].includes(assignee)) return null;
    return `${assignee}@filapen.de`;
  }

  /**
   * Zustellung der Mitarbeiter-Eskalationen: offene escalation_notify-Aufgaben werden real per
   * E-Mail an den Zuständigen (Kris/Yusuf/Lager) aus info@ versendet, mit Nachweis am Staff-Request.
   * Streng gated: NUR Produktivmodus und Not-Aus aus. Sonst bleiben die Aufgaben in der Queue.
   */
  /**
   * Selbstheilung: offene Mitarbeiteranfragen OHNE Benachrichtigung (notifiedAt NULL) erhalten einen
   * escalation_notify-Auftrag. Behebt frühere von Lea vorbereitete Anfragen, die nie zugestellt wurden
   * (keine E-Mail an Kris/Yusuf → Kundenanliegen blieb liegen). Idempotent über dedupKey je Anfrage.
   */
  /**
   * ALTERSGRENZE: Tickets, deren letzte echte Kundennachricht älter als 30 Tage ist, aus der aktiven
   * Bearbeitung nehmen. Status → 'age_excluded' (NICHT beantwortet/resolved), offene Aufträge storniert,
   * offene Freigaben entwertet (kein Versand). KEIN Löschen von Tickets/Nachrichten/Entwürfen/Verläufen.
   * Schreibt der Kunde erneut, wird das Ticket über createOrAppend wieder auf 'new' gesetzt.
   */
  async excludeAgedTickets(orgId: string) {
    const cutoff = ticketAgeCutoff();
    // NUR noch UNBEANTWORTETE, aktive Tickets ausschließen. Bereits beantwortete (erfolgreicher
    // Versand) dürfen NIEMALS auf 'age_excluded' gesetzt werden — sonst verschwinden versendete
    // Antworten aus der Nachvollziehbarkeit. Auch 'waiting_for_customer'/'resolved' bleiben unberührt.
    const aged = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT t.id FROM cs_tickets t
      WHERE t.org_id = ${orgId}::uuid
        AND t.last_customer_message_at < ${cutoff}
        AND t.status NOT IN ('resolved','age_excluded','waiting_for_customer')
        AND NOT EXISTS (
          SELECT 1 FROM cs_executions e
          WHERE e.ticket_id = t.id AND e.action_type='send_email' AND e.status='succeeded' AND e.simulated = false
        )
      LIMIT 500`;
    if (!aged.length) return { excluded: 0, cancelledTasks: 0, invalidatedApprovals: 0 };
    const ids = aged.map((t) => t.id);
    const inv = await this.prisma.csApproval.updateMany({ where: { orgId, ticketId: { in: ids }, valid: true, usedAt: null }, data: { valid: false, invalidatedReason: 'age_exceeded' } });
    const canc = await this.prisma.csBotTask.updateMany({ where: { orgId, ticketId: { in: ids }, status: { in: ['queued', 'claimed', 'processing'] } }, data: { status: 'cancelled', lastError: 'age_exceeded' } });
    await this.prisma.csTicket.updateMany({ where: { id: { in: ids } }, data: { status: 'age_excluded' } });
    await this.audit.log(orgId, { actorType: 'system', action: 'ticket.age_excluded', entityType: 'ticket', summary: `${ids.length} Ticket(s) wegen Altersgrenze (>${CS_MAX_TICKET_AGE_DAYS} Tage) ausgeschlossen; ${canc.count} Auftrag/Aufträge storniert, ${inv.count} Freigabe(n) entwertet` });
    return { excluded: ids.length, cancelledTasks: canc.count, invalidatedApprovals: inv.count };
  }

  /**
   * KONTAKTFORMULAR-KUNDENZUORDNUNG (Priorität 7): bereits importierte Tickets mit technischem
   * Absender (z. B. mailer@shopify.com) auf die ECHTE Kundenadresse aus dem Formular-Body korrigieren.
   * Verbessert Zuordnung, Zusammengehörigkeit und die exakte Kundenantwort-Erkennung. Verlauf bleibt.
   */
  async fixContactFormCustomers(orgId: string, max = 25) {
    const cutoff = ticketAgeCutoff();
    const rows = await this.prisma.$queryRaw<Array<{ id: string; customer_email: string }>>`
      SELECT t.id, t.customer_email FROM cs_tickets t
      WHERE t.org_id = ${orgId}::uuid AND t.channel = 'email' AND t.customer_email IS NOT NULL
        AND t.last_customer_message_at >= ${cutoff} AND t.status <> 'age_excluded'
        AND (t.customer_email ILIKE '%@shopify.com' OR t.customer_email ILIKE 'mailer@%' OR t.customer_email ILIKE 'noreply@%' OR t.customer_email ILIKE 'no-reply@%')
      ORDER BY t.updated_at DESC
      LIMIT ${max}`;
    let fixed = 0;
    for (const r of rows) {
      const msg = await this.prisma.csTicketMessage.findFirst({ where: { orgId, ticketId: r.id, direction: 'inbound' }, orderBy: { receivedAt: 'asc' }, select: { body: true } });
      const real = extractCustomerEmailFromText(msg?.body);
      if (real && real !== (r.customer_email ?? '').toLowerCase()) {
        await this.prisma.csTicket.update({ where: { id: r.id }, data: { customerEmail: real } }).catch(() => undefined);
        await this.audit.log(orgId, { actorType: 'system', action: 'ticket.contact_form_customer_fixed', entityType: 'ticket', entityId: r.id, ticketId: r.id, summary: `Kontaktformular: echte Kundenadresse zugeordnet (${real})` });
        fixed++;
      }
    }
    return { checked: rows.length, fixed };
  }

  /**
   * ALTERSGRENZE für Mitarbeiteranfragen (Block 9): offene Anfragen zu Tickets, deren letzte echte
   * Kundennachricht älter als 30 Tage ist ODER die altersausgeschlossen sind, werden als 'obsolete'
   * aus der aktiven Aufgabenliste genommen (die 30-Tage-Regel ist ausnahmslos — ein solches Anliegen
   * wird ohnehin nicht mehr beantwortet). KEIN Löschen: Verlauf/Nachweise/Antworten bleiben erhalten.
   * Operative Anfragen zu AKTIVEN (≤30 Tage) Tickets bleiben unberührt (keine versehentliche Entfernung).
   * Schreibt der Kunde erneut, rückt lastCustomerMessageAt vor → das Ticket wird regulär reaktiviert.
   */
  async obsoleteStaleStaffRequests(orgId: string) {
    const cutoff = ticketAgeCutoff();
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT sr.id FROM cs_staff_requests sr JOIN cs_tickets t ON t.id = sr.ticket_id
      WHERE sr.org_id = ${orgId}::uuid AND sr.status = 'open'
        AND (t.status = 'age_excluded' OR t.last_customer_message_at < ${cutoff})
      LIMIT 500`;
    if (!rows.length) return { obsoleted: 0 };
    const ids = rows.map((r) => r.id);
    await this.prisma.csStaffRequest.updateMany({ where: { orgId, id: { in: ids } }, data: { status: 'obsolete' } });
    await this.prisma.csFollowup.updateMany({ where: { orgId, staffRequestId: { in: ids }, status: 'pending' }, data: { status: 'cancelled' } }).catch(() => undefined);
    await this.audit.log(orgId, { actorType: 'system', action: 'staff_request.obsoleted_age', entityType: 'staff_request', summary: `${ids.length} überholte Mitarbeiteranfrage(n) (Ticket älter als ${CS_MAX_TICKET_AGE_DAYS} Tage/ausgeschlossen) aus der aktiven Liste genommen (Verlauf bleibt erhalten)` });
    return { obsoleted: ids.length };
  }

  /**
   * VERIFIZIERTER Auto-Abschluss (Punkt 4): schließt ein Ticket NUR mit konkretem Nachweis.
   *  (a) Grokbot hat den Abschluss ohne Antwortbedarf freigegeben (Audit `ticket.closed_no_reply`), der
   *      Ticketstatus wurde aber nicht fortgeschrieben → nachziehen (fehlerhafte Statusfortschreibung).
   *  (b) Das Ticket ist durch eine TATSÄCHLICH VERSENDETE gemeinsame Antwort abgedeckt: es steht in den
   *      coveredTicketIds eines versendeten Entwurfs, dessen Hauptticket einen erfolgreichen send_email hat.
   * KEINE pauschale Schließung wegen fehlendem Entwurf; ein erledigter Bot-Auftrag oder eine reine interne
   * Weiterleitung genügen NICHT. Keine Schließung, wenn NACH dem Nachweis eine neue Kundennachricht kam.
   */
  async autoCloseVerified(orgId: string): Promise<{ closedCovered: number; closedNoReply: number }> {
    const noReply = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT DISTINCT t.id FROM cs_tickets t
      JOIN cs_audit_logs a ON a.entity_id = t.id AND a.action = 'ticket.closed_no_reply'
      WHERE t.org_id = ${orgId}::uuid AND t.status NOT IN ('resolved','age_excluded')
        AND NOT EXISTS (SELECT 1 FROM cs_ticket_messages m WHERE m.ticket_id = t.id AND m.direction = 'inbound' AND m.created_at > a.created_at)
        AND NOT EXISTS (SELECT 1 FROM cs_staff_requests s WHERE s.ticket_id = t.id AND s.status = 'open')
      LIMIT 200`;
    let closedNoReply = 0;
    for (const r of noReply) {
      await this.prisma.csTicket.update({ where: { id: r.id }, data: { status: 'resolved', resolvedAt: new Date(), resolvedReason: 'no_reply_needed', assignee: null } }).catch(() => undefined);
      await this.prisma.csBotTask.updateMany({ where: { orgId, ticketId: r.id, status: { in: ['queued', 'claimed', 'processing'] } }, data: { status: 'cancelled', lastError: 'closed_no_reply' } }).catch(() => undefined);
      closedNoReply++;
    }
    const covered = await this.prisma.$queryRaw<Array<{ id: string; main: string }>>`
      SELECT DISTINCT t.id, d.ticket_id AS main FROM cs_tickets t
      JOIN cs_drafts d ON t.id = ANY(d.covered_ticket_ids) AND d.status = 'sent' AND d.org_id = ${orgId}::uuid
      JOIN cs_executions e ON e.ticket_id = d.ticket_id AND e.action_type = 'send_email' AND e.status = 'succeeded'
      WHERE t.org_id = ${orgId}::uuid AND t.status NOT IN ('resolved','age_excluded') AND t.id <> d.ticket_id
        AND NOT EXISTS (SELECT 1 FROM cs_ticket_messages m WHERE m.ticket_id = t.id AND m.direction = 'inbound' AND m.created_at > COALESCE(e.completed_at, e.created_at))
        AND NOT EXISTS (SELECT 1 FROM cs_staff_requests s WHERE s.ticket_id = t.id AND s.status = 'open')
        -- Gemeinsame Antwort nur dann abschließend, wenn das HAUPTticket keine offene Mitarbeiteranfrage mehr hat
        -- (Zwischenbescheid ≠ Abschluss): sonst bleibt die abgedeckte Verpflichtung offen.
        AND NOT EXISTS (SELECT 1 FROM cs_staff_requests s2 WHERE s2.ticket_id = d.ticket_id AND s2.status = 'open')
      LIMIT 200`;
    let closedCovered = 0;
    for (const r of covered) {
      await this.prisma.csTicket.update({ where: { id: r.id }, data: { status: 'resolved', resolvedAt: new Date(), resolvedByTicketId: r.main, resolvedReason: 'covered_by_common_answer', assignee: null } }).catch(() => undefined);
      await this.prisma.csBotTask.updateMany({ where: { orgId, ticketId: r.id, status: { in: ['queued', 'claimed', 'processing'] } }, data: { status: 'cancelled', lastError: 'covered_by_common_answer' } }).catch(() => undefined);
      closedCovered++;
    }
    if (closedNoReply || closedCovered) await this.audit.log(orgId, { actorType: 'system', action: 'ticket.auto_closed_verified', entityType: 'ticket', summary: `Verifizierter Auto-Abschluss: ${closedNoReply}× No-Reply (Grokbot-freigegeben), ${closedCovered}× durch versendete gemeinsame Antwort abgedeckt` });
    return { closedCovered, closedNoReply };
  }

  /**
   * FEHLERHAFT ABGESCHLOSSENE TICKETS MIT NACHWEIS korrigieren (separate Prüfung bereits geschlossener
   * Tickets). Nachweis einer fehlerhaften Schließung: das Ticket ist 'resolved', es existiert aber noch
   * eine OFFENE operative Mitarbeiteranfrage (notwendige Entscheidung/Aufgabe NICHT umgesetzt) — ein
   * solches Kundenanliegen ist nicht vollständig erledigt. Nur diese eindeutig belegten Fälle werden
   * reaktiviert (auf den zuständigen Wartestatus), innerhalb der 30-Tage-Grenze. KEINE pauschale
   * Reaktivierung, KEIN Löschen, KEINE Kundenantwort.
   */
  async reactivateWrongfullyClosed(orgId: string): Promise<{ reactivated: number; reopenedOpenStaff: number; reopenedFalseStaffClose: number; reopenedPrematureCovered: number }> {
    const cutoff = ticketAgeCutoff();
    // Nachweis einer fehlerhaften Schließung (je Ticket geprüft, KEINE pauschale Reaktivierung), innerhalb
    // der 30-Tage-Grenze. Zwei belegte Klassen:
    //  (a) offene operative Mitarbeiteranfrage (Aufgabe nicht umgesetzt) → reaktivieren auf Wartestatus.
    //  (b) als answered_by_staff geschlossen, aber NACHWEISLICH keine Kundenantwort versendet (kein echter
    //      send_email UND keine ausgehende Nachricht im Verlauf) UND eine offene Kundennachricht liegt vor
    //      → der answered_by_staff-Abschluss war eine Fehlinterpretation → regulär weiterbearbeiten.
    // Doppelantwortschutz bleibt: bei (b) wurde nie eine Antwort gesendet, Lea erstellt die ERSTE Antwort.
    const rows = await this.prisma.$queryRaw<Array<{ id: string; ticket_no: string; assignee: string | null; reason: string | null; false_staff: boolean; premature_covered: boolean }>>`
      SELECT t.id, t.ticket_no, t.resolved_reason AS reason,
        (SELECT s.assignee FROM cs_staff_requests s WHERE s.ticket_id = t.id AND s.status = 'open' ORDER BY s.created_at ASC LIMIT 1) AS assignee,
        (t.resolved_reason = 'answered_by_staff'
          AND NOT EXISTS (SELECT 1 FROM cs_executions e WHERE e.ticket_id = t.id AND e.action_type = 'send_email' AND e.status = 'succeeded' AND e.simulated = false)
          AND NOT EXISTS (SELECT 1 FROM cs_ticket_messages m WHERE m.ticket_id = t.id AND m.direction = 'outbound')
          AND EXISTS (SELECT 1 FROM cs_ticket_messages m WHERE m.ticket_id = t.id AND m.direction = 'inbound')
        ) AS false_staff,
        (t.resolved_reason = 'covered_by_common_answer' AND t.resolved_by_ticket_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM cs_staff_requests s3 WHERE s3.ticket_id = t.resolved_by_ticket_id AND s3.status = 'open')
        ) AS premature_covered
      FROM cs_tickets t
      WHERE t.org_id = ${orgId}::uuid AND t.status = 'resolved'
        AND t.last_customer_message_at >= ${cutoff}
        AND (
          EXISTS (SELECT 1 FROM cs_staff_requests s WHERE s.ticket_id = t.id AND s.status = 'open')
          OR (t.resolved_reason = 'answered_by_staff'
              AND NOT EXISTS (SELECT 1 FROM cs_executions e WHERE e.ticket_id = t.id AND e.action_type = 'send_email' AND e.status = 'succeeded' AND e.simulated = false)
              AND NOT EXISTS (SELECT 1 FROM cs_ticket_messages m WHERE m.ticket_id = t.id AND m.direction = 'outbound'))
          OR (t.resolved_reason = 'covered_by_common_answer' AND t.resolved_by_ticket_id IS NOT NULL
              AND EXISTS (SELECT 1 FROM cs_staff_requests s3 WHERE s3.ticket_id = t.resolved_by_ticket_id AND s3.status = 'open'))
        )
      LIMIT 300`;
    let reopenedOpenStaff = 0; let reopenedFalseStaffClose = 0; let reopenedPrematureCovered = 0;
    for (const r of rows) {
      const a = (r.assignee ?? '').toLowerCase();
      const hasStaff = a === 'kris' || a === 'yusuf' || a === 'lager';
      // Offene eigene Mitarbeiteranfrage hat Vorrang; vorzeitig „gemeinsam beantwortet" (Hauptticket noch
      // offen) → zurück in Bearbeitung (die Verpflichtung bleibt am Hauptticket sichtbar); sonst reguläre Lea.
      const status = a === 'kris' ? 'waiting_for_kris' : a === 'yusuf' || a === 'gf' ? 'waiting_for_yusuf' : a === 'lager' ? 'waiting_for_lager' : (r.assignee || r.premature_covered ? 'in_progress' : 'new');
      const assignee = hasStaff ? a : 'lea';
      await this.prisma.csTicket.update({ where: { id: r.id }, data: { status, assignee, resolvedAt: null, resolvedReason: null } }).catch(() => undefined);
      let action: string; let why: string;
      if (r.premature_covered && !r.assignee && !r.false_staff) { reopenedPrematureCovered++; action = 'ticket.reopened_premature_covered'; why = 'als „gemeinsam beantwortet" geschlossen, obwohl das Hauptticket noch eine offene Mitarbeiteraufgabe hat (Zwischenbescheid ≠ Abschluss)'; }
      else if (r.false_staff && !r.assignee) { reopenedFalseStaffClose++; action = 'ticket.reopened_false_staff_close'; why = 'als „durch Mitarbeiter beantwortet" geschlossen, aber keine Kundenantwort nachweisbar'; }
      else { reopenedOpenStaff++; action = 'ticket.reopened_open_staff'; why = 'trotz offener Mitarbeiteranfrage abgeschlossen'; }
      await this.audit.log(orgId, { actorType: 'system', action, entityType: 'ticket', entityId: r.id, ticketId: r.id, summary: `${r.ticket_no}: ${why} → reaktiviert als ${status} (Verlauf unverändert, keine Kundenantwort ausgelöst)` }).catch(() => undefined);
    }
    const reactivated = reopenedOpenStaff + reopenedFalseStaffClose + reopenedPrematureCovered;
    if (reactivated) await this.audit.log(orgId, { actorType: 'system', action: 'ticket.reopened_batch', entityType: 'ticket', summary: `${reactivated} fälschlich abgeschlossene(s) Ticket(s) reaktiviert (${reopenedOpenStaff}× offene Mitarbeiteranfrage, ${reopenedFalseStaffClose}× unbelegter answered_by_staff, ${reopenedPrematureCovered}× vorzeitig gemeinsam beantwortet)` });
    return { reactivated, reopenedOpenStaff, reopenedFalseStaffClose, reopenedPrematureCovered };
  }

  /**
   * STATUS- & ZUSTÄNDIGKEITSLOGIK (Punkt 10/11/12/13): Status und Zuständigkeit AKTIVER Tickets
   * konsistent daraus ableiten, WER ALS NÄCHSTES handeln muss. Prioritätskette (operative Blocker zuerst):
   *   offene Mitarbeiteranfrage → wartet auf Kris/GF/Lager · eingereichter Entwurf in QC → wartet auf Grokbot ·
   *   gültige unbenutzte Freigabe → Versand ausstehend (Lea) · tatsächlich versendete Antwort → wartet auf Kunde ·
   *   sonst → Neu/In Bearbeitung (Lea). Sonderzustände 'blocked'/'revision_required' bleiben erhalten.
   * Ändert NUR Status/Zuständigkeit nicht-terminaler Tickets — niemals resolved/age_excluded/template_created,
   * KEINE Schließung, KEINE Reaktivierung, keine Kundenantwort. Behebt u. a. „Wartet auf Kunde trotz offener
   * Mitarbeiteranfrage" und „Grokbot zuständig trotz erledigter QC" (z. B. FT-0024).
   */
  async reconcileTicketStatesAndAssignees(orgId: string): Promise<{ statusFixed: number; assigneeFixed: number }> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; status: string; assignee: string | null; open_staff: string | null; has_submitted: boolean; has_template_pending: boolean; has_valid_approval: boolean; has_send: boolean }>>`
      SELECT t.id, t.status, t.assignee,
        (SELECT s.assignee FROM cs_staff_requests s WHERE s.ticket_id = t.id AND s.status = 'open' ORDER BY s.created_at ASC LIMIT 1) AS open_staff,
        EXISTS (SELECT 1 FROM cs_drafts d WHERE d.ticket_id = t.id AND d.status = 'submitted') AS has_submitted,
        EXISTS (SELECT 1 FROM cs_drafts d WHERE d.ticket_id = t.id AND d.template_only = true AND d.status IN ('approved','submitted')) AS has_template_pending,
        EXISTS (SELECT 1 FROM cs_approvals a JOIN cs_drafts d ON d.id = a.draft_id WHERE a.ticket_id = t.id AND a.decision = 'approved' AND a.valid = true AND a.used_at IS NULL AND (d.template_only IS NOT TRUE)) AS has_valid_approval,
        EXISTS (SELECT 1 FROM cs_executions e WHERE e.ticket_id = t.id AND e.action_type = 'send_email' AND e.status = 'succeeded') AS has_send
      FROM cs_tickets t
      WHERE t.org_id = ${orgId}::uuid
        AND t.status NOT IN ('resolved','age_excluded')
      LIMIT 2000`;
    let statusFixed = 0; let assigneeFixed = 0;
    for (const f of rows) {
      let tgtStatus: string | null = null; let tgtAssignee: string | null | undefined;
      if (f.open_staff) {
        // Operativer Blocker: eine offene Mitarbeiteranfrage hat Vorrang — unabhängig von einem
        // bereits versendeten Zwischenbescheid. Wir sind am Zug, nicht der Kunde.
        const a = f.open_staff.toLowerCase();
        if (a === 'kris') { tgtStatus = 'waiting_for_kris'; tgtAssignee = 'kris'; }
        else if (a === 'yusuf' || a === 'gf' || a === 'geschaeftsfuehrung' || a === 'geschäftsführung') { tgtStatus = 'waiting_for_yusuf'; tgtAssignee = 'yusuf'; }
        else if (a === 'lager' || a === 'lager@filapen.de') { tgtStatus = 'waiting_for_lager'; tgtAssignee = 'lager'; }
        // unbekannter Zuständiger → Status nicht erzwingen (keine Änderung in dieser Runde)
      } else if (f.has_submitted) { tgtStatus = 'waiting_for_review'; tgtAssignee = 'grokbot'; }
      else if (f.has_template_pending) { tgtStatus = 'template_created'; tgtAssignee = null; }
      else if (f.has_valid_approval) { tgtStatus = 'waiting_for_send'; tgtAssignee = 'lea'; }
      else {
        // KEIN operativer Blocker, keine laufende QC, keine offene Freigabe. Den Status NICHT aus einem
        // bloßen Versand ableiten (ein Zwischenbescheid bedeutet NICHT „Wartet auf Kunde"). „Wartet auf
        // Kunde"/„In Bearbeitung" werden beim Versand anhand des tatsächlich nötigen nächsten Schritts
        // gesetzt (awaitsCustomer/closesTicket) und bleiben hier erhalten. Nur eindeutig VERALTETE
        // QC-/Freigabe-Status korrigieren und eine veraltete Grokbot-Zuständigkeit bereinigen.
        if (f.status === 'waiting_for_review' || f.status === 'approved' || f.status === 'waiting_for_send' || f.status === 'template_created') {
          tgtStatus = 'in_progress'; tgtAssignee = 'lea';
        } else if ((f.assignee ?? '') === 'grokbot') {
          tgtAssignee = f.status === 'waiting_for_customer' ? null : 'lea';
        }
      }
      const statusChanged = tgtStatus !== null && tgtStatus !== f.status;
      const assigneeChanged = tgtAssignee !== undefined && (tgtAssignee ?? null) !== (f.assignee ?? null);
      if (!statusChanged && !assigneeChanged) continue;
      await this.prisma.csTicket.update({ where: { id: f.id }, data: { ...(statusChanged ? { status: tgtStatus } : {}), ...(assigneeChanged ? { assignee: tgtAssignee ?? null } : {}) } }).catch(() => undefined);
      if (statusChanged) statusFixed++;
      if (assigneeChanged) assigneeFixed++;
    }
    if (statusFixed || assigneeFixed) await this.audit.log(orgId, { actorType: 'system', action: 'ticket.state_reconciled', entityType: 'ticket', summary: `Status/Zuständigkeit konsistent abgeleitet: ${statusFixed} Status, ${assigneeFixed} Zuständigkeiten korrigiert (wer handelt als Nächstes)` });
    return { statusFixed, assigneeFixed };
  }

  /**
   * Nachtrag: tatsächlich versendete Antworten, die VOR Einführung der Verlauf-Protokollierung
   * gesendet wurden, als AUSGEHENDE Nachricht nachtragen — ausschließlich aus dem tatsächlich
   * gesendeten Entwurf (status='sent') und den vorhandenen Versanddaten. KEINE erfundenen Inhalte,
   * KEIN erneuter Versand. Idempotent (nur wo noch keine ausgehende Nachricht existiert).
   */
  async backfillOutboundMessages(orgId: string) {
    const rows = await this.prisma.$queryRaw<Array<{ ticket_id: string; completed_at: Date | null; detail: any; mailbox: string | null }>>`
      SELECT e.ticket_id, e.completed_at, e.detail, t.mailbox
      FROM cs_executions e JOIN cs_tickets t ON t.id = e.ticket_id
      WHERE e.org_id = ${orgId}::uuid AND e.action_type='send_email' AND e.status='succeeded' AND e.simulated = false
        AND NOT EXISTS (SELECT 1 FROM cs_ticket_messages m WHERE m.ticket_id = e.ticket_id AND m.direction='outbound')
      ORDER BY e.completed_at ASC LIMIT 150`;
    let created = 0;
    for (const r of rows) {
      const draft = await this.prisma.csDraft.findFirst({ where: { orgId, ticketId: r.ticket_id, status: 'sent' }, orderBy: { createdAt: 'desc' }, select: { subject: true, body: true } });
      if (!draft) continue; // kein gesendeter Entwurf belegbar → nichts erfinden
      const msgId = (r.detail as any)?.result?.sentMessageId ?? null;
      await this.prisma.csTicketMessage.create({ data: { orgId, ticketId: r.ticket_id, direction: 'outbound', author: 'bot', fromAddress: r.mailbox ?? null, externalMessageId: msgId, subject: draft.subject ?? null, body: draft.body ?? null, receivedAt: r.completed_at ?? new Date() } }).catch(() => undefined);
      created++;
    }
    if (created) await this.audit.log(orgId, { actorType: 'system', action: 'email.outbound_backfilled', entityType: 'email', summary: `${created} frühere versendete Antwort(en) im Verlauf nachgetragen` });
    return { created, candidates: rows.length };
  }

  /**
   * §7: VERWAISTE, ÜBERHOLTE Ausführungen bereinigen. Nicht-terminale Ausführungen (pending/sending) älter als
   * 15 Minuten, deren Freigabe inzwischen ungültig ODER verbraucht ist, werden in einen sichtbaren Endzustand
   * ('ueberholt_bereinigt') überführt — KEIN Versand. Freigaben, die weiterhin gültig & unbenutzt sind, bleiben
   * unberührt und laufen über die reguläre Fälligkeitsprüfung erneut durch die Freigabekontrolle.
   */
  async reconcileOrphanedExecutions(orgId: string): Promise<{ cleaned: number }> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT e.id FROM cs_executions e
      LEFT JOIN cs_approvals a ON a.id = e.approval_id
      WHERE e.org_id = ${orgId}::uuid
        AND e.status IN ('pending','sending')
        AND e.created_at < now() - interval '15 minutes'
        AND (e.approval_id IS NULL OR a.valid = false OR a.used_at IS NOT NULL)
      LIMIT 500`;
    if (!rows.length) return { cleaned: 0 };
    const ids = rows.map((r) => r.id);
    await this.prisma.csExecution.updateMany({ where: { id: { in: ids } }, data: { status: 'blocked', simulated: true, completedAt: new Date(), concernKey: null, detail: { reason: 'ueberholt_bereinigt' } as any } });
    await this.audit.log(orgId, { actorType: 'system', action: 'execution.orphan_cleaned', entityType: 'execution', summary: `${ids.length} verwaiste, überholte Ausführung(en) (Freigabe ungültig/verbraucht) in Endzustand überführt — KEIN Versand` });
    return { cleaned: ids.length };
  }

  /**
   * §14: lastCustomerMessageAt muss die letzte ECHTE Kundennachricht (direction='inbound') widerspiegeln.
   * Eine Unzustellbarkeitsmeldung/interne Nachricht darf die Kundenfrist NICHT vorrücken. Historische
   * Fehlzuordnungen korrigieren — ausschließlich, wenn der gespeicherte Wert SPÄTER liegt als die letzte echte
   * Kundennachricht (also fälschlich durch NDR/interne Nachricht vorgerückt). Verlauf/Versandhistorie bleiben.
   */
  async reconcileLastCustomerMessageAt(orgId: string): Promise<{ fixed: number }> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; correct: Date }>>`
      SELECT t.id, mi.max_in AS correct
      FROM cs_tickets t
      JOIN LATERAL (SELECT max(m.received_at) AS max_in FROM cs_ticket_messages m WHERE m.ticket_id = t.id AND m.direction='inbound') mi ON true
      WHERE t.org_id = ${orgId}::uuid AND t.status <> 'age_excluded'
        AND mi.max_in IS NOT NULL AND t.last_customer_message_at IS NOT NULL
        AND t.last_customer_message_at > mi.max_in + interval '1 second'
      LIMIT 500`;
    let fixed = 0;
    for (const r of rows) {
      await this.prisma.csTicket.update({ where: { id: r.id }, data: { lastCustomerMessageAt: r.correct } }).catch(() => undefined);
      fixed++;
    }
    if (fixed) await this.audit.log(orgId, { actorType: 'system', action: 'ticket.last_customer_message_recomputed', entityType: 'ticket', summary: `${fixed} Ticket(s): lastCustomerMessageAt auf die letzte ECHTE Kundennachricht korrigiert (Unzustellbarkeitsmeldung/interne Nachricht zählt nicht als Kundennachricht)` });
    return { fixed };
  }

  /**
   * §3/§4/§12: Ein Ticket steht fälschlich auf 'Wartet auf Kunde'/'In Bearbeitung', obwohl die Antwort bereits
   * VERSENDET wurde und KEINE Kundenhandlung aussteht → auf 'resolved' korrigieren. KEINE pauschale Änderung:
   * nur mit eindeutigem, serverseitig prüfbarem Signal und ohne offenen operativen Vorgang / neue Kundennachricht.
   *  (a) letzte gültige Grokbot-Freigabe: awaitsCustomer=false (Antwort erforderte keine Rückmeldung), ODER
   *  (b) letzte gültige Grokbot-Freigabe: closesTicket=true (abschließende Antwort), ODER
   *  (c) HISTORISCH: 'Wartet auf Kunde' und letzte Kundennachricht älter als 30 Tage (Abschluss alter Vorgänge).
   * KEINE Kundenantwort, KEIN Versand, Versandhistorie bleibt. resolved_reason dokumentiert die Ableitung.
   */
  async resolveAnsweredNoActionTickets(orgId: string): Promise<{ resolved: number }> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; ticket_no: string; kind: string }>>`
      SELECT t.id, t.ticket_no,
        CASE WHEN la.awaits_customer = false THEN 'awaits_false'
             WHEN la.closes_ticket = true THEN 'closes_ticket'
             ELSE 'historical' END AS kind
      FROM cs_tickets t
      JOIN LATERAL (
        SELECT a.awaits_customer, a.closes_ticket FROM cs_approvals a
        WHERE a.ticket_id = t.id AND a.decision='approved' ORDER BY a.created_at DESC LIMIT 1
      ) la ON true
      WHERE t.org_id = ${orgId}::uuid
        AND t.status IN ('waiting_for_customer','in_progress')
        AND EXISTS (SELECT 1 FROM cs_executions e WHERE e.ticket_id=t.id AND e.action_type='send_email' AND e.status='succeeded' AND e.simulated=false)
        AND NOT EXISTS (SELECT 1 FROM cs_staff_requests s WHERE s.ticket_id=t.id AND s.status='open')
        AND NOT EXISTS (
          SELECT 1 FROM cs_ticket_messages m
          WHERE m.ticket_id=t.id AND m.direction='inbound'
            AND m.received_at > (SELECT max(COALESCE(e2.completed_at,e2.created_at)) FROM cs_executions e2 WHERE e2.ticket_id=t.id AND e2.action_type='send_email' AND e2.status='succeeded'))
        AND (
          la.awaits_customer = false
          OR la.closes_ticket = true
          OR (t.status='waiting_for_customer' AND t.last_customer_message_at < now() - interval '30 days')
        )
      LIMIT 300`;
    let resolved = 0;
    for (const r of rows) {
      await this.prisma.csTicket.update({ where: { id: r.id }, data: { status: 'resolved', resolvedAt: new Date(), resolvedReason: r.kind === 'historical' ? 'answered_historical' : 'answered_no_customer_action', assignee: null } }).catch(() => undefined);
      await this.prisma.csBotTask.updateMany({ where: { orgId, ticketId: r.id, status: { in: ['queued', 'claimed', 'processing'] } }, data: { status: 'cancelled', lastError: 'answered_no_customer_action' } }).catch(() => undefined);
      resolved++;
    }
    if (resolved) await this.audit.log(orgId, { actorType: 'system', action: 'ticket.resolved_answered_no_action', entityType: 'ticket', summary: `${resolved} beantwortete(s) Ticket(s) ohne ausstehende Kundenhandlung auf 'resolved' korrigiert (awaitsCustomer=false/closesTicket=true/historisch) — keine Kundenantwort` });
    return { resolved };
  }

  /**
   * §8/§9: AKTIVE Tickets (z. B. reaktiviert oder fälschlich 'answered_by_staff' geschlossen und wieder
   * geöffnet), die Lea zugewiesen sind, aber KEINEN laufenden Arbeitsauftrag mehr haben und für die AKTUELLE
   * Runde weder einen prüfbaren Entwurf noch eine gültige Freigabe noch eine versendete Antwort besitzen →
   * einen FRISCHEN draft_request einreihen. activateNewTickets überspringt solche Tickets, weil aus einer
   * früheren Runde noch ein (erledigter) draft_request existiert. KEINE Doppelantwort: über den Versand
   * entscheidet weiterhin ausschließlich die Freigabekontrolle (inkl. Pre-Send-Thread-Prüfung).
   */
  async redriveStalledActiveTickets(orgId: string): Promise<{ redriven: number }> {
    const s = await this.prisma.csSettings.findUnique({ where: { orgId }, select: { autoOrchestration: true, marketingPaused: true } });
    if (!s?.autoOrchestration) return { redriven: 0 };
    const cutoff = ticketAgeCutoff();
    const marketingPaused = !!s.marketingPaused;
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT t.id FROM cs_tickets t
      WHERE t.org_id = ${orgId}::uuid
        AND t.status IN ('new','in_progress')
        AND (t.assignee IS NULL OR t.assignee = 'lea')
        AND t.last_customer_message_at >= ${cutoff}
        AND ( ${!marketingPaused}::boolean OR lower(coalesce(t.mailbox,'')) <> ${MARKETING_MAILBOX} )
        AND EXISTS (SELECT 1 FROM cs_ticket_messages m WHERE m.ticket_id=t.id AND m.direction='inbound')
        AND NOT EXISTS (SELECT 1 FROM cs_drafts d WHERE d.ticket_id=t.id AND d.status='submitted')
        AND NOT EXISTS (SELECT 1 FROM cs_approvals a WHERE a.ticket_id=t.id AND a.valid=true AND a.used_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM cs_executions e WHERE e.ticket_id=t.id AND e.action_type='send_email' AND e.status='succeeded' AND e.simulated=false AND COALESCE(e.completed_at,e.created_at) >= t.last_customer_message_at)
        AND NOT EXISTS (SELECT 1 FROM cs_bot_tasks b WHERE b.ticket_id=t.id AND b.status IN ('queued','claimed','processing'))
        AND NOT EXISTS (SELECT 1 FROM cs_staff_requests sr WHERE sr.ticket_id=t.id AND sr.status='open')
      ORDER BY t.first_message_at ASC NULLS LAST, t.created_at ASC
      LIMIT 50`;
    let redriven = 0;
    for (const r of rows) {
      const res = await this.orchestrator.enqueue(orgId, { type: 'draft_request', targetRole: 'lea', ticketId: r.id, dedupKey: `draftreq:${r.id}`, payload: { trigger: 'redrive_stalled' } }).catch(() => null);
      if (res && !res.deduplicated) redriven++;
    }
    if (redriven) {
      await this.orchestrator.wakeRole(orgId, 'lea').catch(() => undefined);
      await this.audit.log(orgId, { actorType: 'system', action: 'ticket.redrive_stalled', entityType: 'ticket', summary: `${redriven} gestrandete aktive Ticket(s) ohne laufenden Auftrag erneut an Lea übergeben (regulärer draft_request)` });
    }
    return { redriven };
  }

  async ensureStaffNotifications(orgId: string) {
    // NUR Arbeitsaufträge (notifyByEmail=true) erhalten eine interne E-Mail nachgezogen. Bewusst
    // unterdrückte Benachrichtigungen (normale Zuweisung/Rückfrage/Entscheidung/Weiterleitung) dürfen
    // NICHT nachträglich durch die Selbstheilung versendet werden (Priorität 1).
    const open = await this.prisma.csStaffRequest.findMany({ where: { orgId, status: 'open', notifiedAt: null, notifyByEmail: true }, select: { id: true, ticketId: true, assignee: true }, take: 100 });
    let enqueued = 0;
    for (const sr of open) {
      if (!sr.assignee) continue;
      const r = await this.orchestrator.enqueue(orgId, { type: 'escalation_notify', targetRole: 'staff', ticketId: sr.ticketId ?? undefined, dedupKey: `escalate:${sr.ticketId}:req:${sr.id}`, payload: { assignee: sr.assignee, staffRequestId: sr.id } });
      if (!r.deduplicated) enqueued++;
    }
    return { enqueued, open: open.length };
  }

  async processEscalationNotifications(orgId: string) {
    const s = await this.prisma.csSettings.findUnique({ where: { orgId }, select: { mode: true, killSwitch: true } });
    if (s?.mode !== 'production') return { sent: 0, reason: 'not_production' };
    if (s?.killSwitch) return { sent: 0, reason: 'not_aus_aktiv' };

    const tasks = await this.prisma.csBotTask.findMany({
      where: { orgId, type: 'escalation_notify', targetRole: 'staff', status: 'queued', availableAt: { lte: new Date() } },
      orderBy: { createdAt: 'asc' }, take: 20,
      select: { id: true, ticketId: true, payload: true, attempts: true },
    });
    let sent = 0;
    for (const t of tasks) {
      // Atomar beanspruchen (gegen parallele Ticks) — nur wer queued→processing dreht, verarbeitet.
      const claim = await this.prisma.csBotTask.updateMany({ where: { id: t.id, status: 'queued' }, data: { status: 'processing' } });
      if (claim.count !== 1) continue;
      const p = (t.payload ?? {}) as any;
      const assignee = String(p.assignee ?? 'kris');
      const to = this.staffEmail(assignee);
      const srId = p.staffRequestId as string | undefined;
      const ticket = t.ticketId ? await this.prisma.csTicket.findFirst({ where: { id: t.ticketId, orgId }, select: { ticketNo: true, subject: true, customerEmail: true } }) : null;
      if (!to) {
        await this.prisma.csBotTask.update({ where: { id: t.id }, data: { status: 'failed', lastError: `unbekannter Empfänger: ${assignee}` } }).catch(() => undefined);
        continue;
      }
      const subject = `[Kundenservice-Eskalation] ${ticket?.ticketNo ?? ''} — ${ticket?.subject ?? 'Kundenanliegen'}`.slice(0, 250);
      const body = [
        `Es wurde ein Kundenfall an dich eskaliert.`,
        ``,
        `Ticket: ${ticket?.ticketNo ?? t.ticketId}`,
        `Betreff: ${ticket?.subject ?? '—'}`,
        `Kunde: ${ticket?.customerEmail ?? '—'}`,
        `Grund: ${p.reason ?? p.correctionNotes ? (p.reason ?? 'Qualitätsprüfung') : 'Eskalation'}`,
        p.correctionNotes ? `\nHinweise aus der Qualitätsprüfung:\n${p.correctionNotes}` : ``,
        ``,
        `Bitte im Business Hub bearbeiten:`,
        `https://business.filapen.de/customer-service/tickets/${t.ticketId}`,
      ].join('\n');

      const r = await this.outlook.sendInternalMail(orgId, this.STAFF_NOTIFY_FROM, to, subject, body);
      if (r.sent) {
        sent++;
        await this.prisma.csBotTask.update({ where: { id: t.id }, data: { status: 'done' } }).catch(() => undefined);
        if (srId) await this.prisma.csStaffRequest.update({ where: { id: srId }, data: { notifiedAt: new Date(), notifiedTo: to, notifyError: null } }).catch(() => undefined);
      } else {
        // Unklar (Timeout/5xx) → zurück in die Queue für den nächsten Tick; definitiver Fehler → failed.
        const nextStatus = r.unclear ? 'queued' : 'failed';
        await this.prisma.csBotTask.update({ where: { id: t.id }, data: { status: nextStatus, lastError: (r.error ?? 'send_failed').slice(0, 500) } }).catch(() => undefined);
        if (srId) await this.prisma.csStaffRequest.update({ where: { id: srId }, data: { notifyError: (r.error ?? 'send_failed').slice(0, 500) } }).catch(() => undefined);
      }
    }
    return { sent, processed: tasks.length };
  }

  /**
   * 60-Minuten-Wartezeit: freigegebene, noch gültige & unbenutzte Kundenantworten,
   * deren Wartezeit abgelaufen ist, erneut zur Ausführung einreihen (execute_check für
   * Lea). Die eigentliche Ausführung läuft weiter durch die Freigabekontrolle — im
   * Einrichtungsmodus/Not-Aus blockiert/simuliert, niemals echter Versand.
   */
  /**
   * Darf nach einem Block erneut geprüft werden? true NUR, wenn die Sperre vorübergehend
   * war UND die Ursache inzwischen entfallen ist. Dauerhafte Sperren oder fortbestehende
   * Ursachen → false (keine Endlosschleife). Pflichtbedingungen werden ausschließlich über
   * die explizite Bestätigung (confirmCondition) erneut geprüft.
   */
  private isRecheckable(reason: string, s: { killSwitch?: boolean; mode?: string } | null): boolean {
    // Gemeinsame Grundlage mit der Freigabekontrolle (cs-wait.util).
    return isRecheckableBlockReason(reason, s);
  }

  async enqueueDueExecutions(orgId: string) {
    const s = await this.prisma.csSettings.findUnique({ where: { orgId } });
    const waitMin = s?.waitMinutes ?? 60;
    const live = !!s?.autoOrchestration;
    const cutoffMs = Date.now() - waitMin * 60000;

    // Kandidaten: freigegeben, gültig, noch nicht verwendet. Außerhalb des Live-Betriebs
    // AUSSCHLIESSLICH simulierte Tickets (Sandbox-Schutz).
    const approvals = await this.prisma.csApproval.findMany({
      where: {
        orgId, decision: 'approved', valid: true, usedAt: null,
        ...(live ? {} : { ticket: { is: { simulated: true } } }),
      },
      select: { id: true, ticketId: true, draftId: true, waitExemption: true, ticket: { select: { id: true, mailbox: true, lastCustomerMessageAt: true, firstMessageAt: true, createdAt: true, resolvedAt: true } } },
      take: 200,
    });
    const marketingPaused = !!s?.marketingPaused;
    // Ausdrücklich angeforderte Vorlagen (templateOnly) NIE automatisch ausführen — sie warten auf den
    // ausdrücklichen Versandauftrag (Versenden-Button).
    const tplDraftIds = new Set(
      (await this.prisma.csDraft.findMany({ where: { orgId, id: { in: approvals.map((a) => a.draftId).filter((d): d is string => !!d) }, templateOnly: true }, select: { id: true } })).map((d) => d.id),
    );

    // Wartezeit-Anker (erste noch unbeantwortete Kundennachricht) — DIESELBE Grundlage wie die
    // Freigabekontrolle (cs-approval.requestExecution über waitAnchorsByTicket).
    const anchorTickets = approvals.map((a) => a.ticket).filter((t): t is NonNullable<typeof t> => !!t);
    const anchors = await waitAnchorsByTicket(this.prisma, orgId, anchorTickets);

    const ageCutMs = ticketAgeCutoff().getTime();
    let candidates = 0;
    let enqueued = 0;
    for (const a of approvals) {
      // Altersgrenze: Freigaben zu Tickets, deren letzte Kundennachricht älter als 30 Tage ist,
      // führen zu KEINER Ausführung (werden separat ausgeschlossen).
      const lcmAge = a.ticket?.lastCustomerMessageAt ? new Date(a.ticket.lastCustomerMessageAt).getTime() : 0;
      if (lcmAge < ageCutMs) continue;
      // Vorlage (templateOnly) → kein automatischer Versand.
      if (a.draftId && tplDraftIds.has(a.draftId)) continue;
      // Marketing-Postfach pausiert → keine Versandprüfung/kein Versand für marketing@-Tickets.
      if (marketingPaused && (a.ticket?.mailbox ?? '').toLowerCase() === MARKETING_MAILBOX) continue;
      // Wartezeit ab der ERSTEN noch unbeantworteten Kundennachricht (nicht der letzten).
      // Folgefragen setzen die Frist nicht zurück. Wartezeit-Ausnahme → sofort fällig.
      const ref = a.ticket ? anchors.get(a.ticket.id) ?? null : null;
      const due = a.waitExemption || (ref != null && ref <= cutoffMs);
      if (!due) continue;
      candidates++;

      // Kontrollierte erneute Prüfung ohne Endlosschleife:
      //  - läuft bereits ein execute_check → nichts tun.
      //  - letzte Ausführung dauerhaft blockiert → NIE automatisch wiederholen.
      //  - letzte Ausführung vorübergehend blockiert UND Ursache besteht fort → warten.
      //  - letzte Ausführung vorübergehend blockiert UND Ursache entfallen → genau eine erneute Prüfung.
      //  - noch kein execute_check → erste Prüfung.
      const activeCheck = await this.prisma.csBotTask.findFirst({ where: { orgId, type: 'execute_check', approvalId: a.id, status: { in: ['queued', 'claimed', 'processing'] } }, select: { id: true } });
      if (activeCheck) continue;

      // WICHTIG: letzte Ausführung DIESER FREIGABE prüfen (nicht des gesamten Tickets). Sonst würde eine
      // bereits erfolgreich versandte ERSTANTWORT jede spätere FOLGEFREIGABE zum selben Ticket blockieren
      // (sie erhielte nie einen execute_check). Die Freigabe ist bereits auf valid+unbenutzt gefiltert —
      // ein erfolgreicher Versand DIESER Freigabe hätte usedAt gesetzt; sie wäre also gar kein Kandidat.
      const lastExec = await this.prisma.csExecution.findFirst({ where: { orgId, approvalId: a.id }, orderBy: { createdAt: 'desc' }, select: { status: true, detail: true, createdAt: true } });
      if (lastExec) {
        if (lastExec.status === 'succeeded') continue; // diese Freigabe wurde bereits ausgeführt
        const reason = (lastExec.detail as any)?.reason as string | undefined;
        const nonTerminal = lastExec.status === 'pending' || lastExec.status === 'sending';
        const ageMs = Date.now() - new Date(lastExec.createdAt).getTime();
        if (nonTerminal) {
          // §7: FRISCHER pending/sending-Zustand → legitimer paralleler Lauf, diesen Takt abwarten.
          // VERWAISTE (>10 Min) nicht-terminale Ausführung → erneut bewerten (der Gate-Recheck ist
          // idempotent und doppelversandsicher: bereits ausgeführte Aktionen werden übersprungen).
          if (ageMs <= 10 * 60000) continue;
        } else if (reason && !this.isRecheckable(reason, s)) {
          continue; // dauerhaft blockiert oder Ursache besteht fort → keine Schleife
        }
        // sonst: vorübergehende Sperre entfallen / verwaist → kontrollierte erneute Prüfung (Idempotenz-Recheck im Gate)
      } else {
        // Noch keine Ausführung FÜR DIESE FREIGABE → erste Prüfung. Begrenzung gegen Dauerschleifen, falls
        // ein Bot execute_checks schließt, ohne eine Ausführung zu erzeugen (max. 8 Anläufe, dann Audit + Stopp).
        const priorChecks = await this.prisma.csBotTask.count({ where: { orgId, type: 'execute_check', approvalId: a.id } });
        if (priorChecks >= 8) {
          // Nur EINMAL je Freigabe protokollieren (nicht in jedem Takt) — sonst wächst das Audit-Log
          // unbegrenzt, solange die Freigabe ungesendet bleibt. Ursache ist eine Bot-Routine, die den
          // execute_check abschließt, ohne POST /lea/execute aufzurufen.
          const already = await this.prisma.csAuditLog.findFirst({ where: { orgId, action: 'execution.stalled', entityId: a.id }, select: { id: true } });
          if (!already) await this.audit.log(orgId, { actorType: 'system', action: 'execution.stalled', entityType: 'approval', entityId: a.id, ticketId: a.ticketId ?? undefined, summary: `Freigabe ${a.id}: ${priorChecks} Versandprüfungen ohne Ausführung — automatische Wiederholung gestoppt (Lea muss POST /lea/execute aufrufen, nicht nur den Auftrag abschließen)` }).catch(() => undefined);
          continue;
        }
      }

      const r = await this.orchestrator.enqueue(orgId, {
        type: 'execute_check',
        targetRole: 'lea',
        ticketId: a.ticketId,
        draftId: a.draftId,
        approvalId: a.id,
        dedupKey: `execcheck:${a.id}`,
        payload: { approvalId: a.id, trigger: 'wait_elapsed' },
      });
      if (!r.deduplicated) enqueued++;
    }
    // EIN gebündelter Weckruf statt ein Weckruf je fälliger Ausführung (Drosselungsschutz).
    if (enqueued > 0) await this.orchestrator.wakeRole(orgId, 'lea');
    return { candidates, enqueued };
  }
}
