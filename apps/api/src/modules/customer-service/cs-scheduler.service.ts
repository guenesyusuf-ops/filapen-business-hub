import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { CsOrchestratorService } from './cs-orchestrator.service';
import { CsStaffService } from './cs-staff.service';
import { CsReportService } from './cs-report.service';
import { CsOutlookService } from './cs-outlook.service';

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
  ) {}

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
    const dueExecutions = await this.enqueueDueExecutions(orgId);
    // Posteingang abrufen — intern streng gated (nur Produktiv + freigeschaltet).
    const inbox = await this.outlook.ingestInbox(orgId).catch(() => ({ ingested: 0, reason: 'error' }));
    // Neue/offene Tickets an Lea übergeben (draft_request, FIFO, dedupliziert) — nur im Live-Betrieb.
    const activated = await this.orchestrator.activateNewTickets(orgId).catch(() => ({ activated: 0, reason: 'error' }));
    // Rückstand in kontrollierten Chargen abarbeiten — NUR wenn ausdrücklich freigeschaltet
    // (backlogEnabled; zusätzlich greift die Gatelogik in ingestBacklog: Produktiv + Not-Aus aus).
    const s = await this.prisma.csSettings.findUnique({ where: { orgId }, select: { backlogEnabled: true } });
    const backlog = s?.backlogEnabled
      ? await this.outlook.ingestBacklog(orgId, { maxPerMailbox: 50 }).catch(() => ({ processed: 0, reason: 'error' }))
      : { processed: 0, reason: 'disabled' };
    const dailyReport = await this.reports.ensureDailyDue(orgId);
    return { reclaimed, dueExecutions, inbox, activated, backlog, dailyReport };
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
    switch (reason) {
      case 'not_aus_aktiv': return !s?.killSwitch; // Not-Aus aufgehoben
      case 'einrichtungsmodus_kein_versand': return s?.mode !== 'setup'; // Einrichtungsmodus verlassen
      case 'wartezeit_nicht_abgelaufen': return true; // Kandidat ist ohnehin bereits fällig
      case 'bedingung_nicht_erfuellt': return false; // nur via confirmCondition
      default: return false; // dauerhaft/unbekannt → keine automatische Wiederholung
    }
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
      select: { id: true, ticketId: true, draftId: true, waitExemption: true, ticket: { select: { lastCustomerMessageAt: true, firstMessageAt: true, createdAt: true } } },
      take: 200,
    });

    let candidates = 0;
    let enqueued = 0;
    for (const a of approvals) {
      // Wartezeit mit DERSELBEN Referenz wie die Freigabekontrolle: letzte Kundennachricht
      // (sonst erste Nachricht / Erstellzeit). Wartezeit-Ausnahme → sofort fällig.
      const ref = a.ticket?.lastCustomerMessageAt ?? a.ticket?.firstMessageAt ?? a.ticket?.createdAt;
      const due = a.waitExemption || (ref != null && new Date(ref).getTime() <= cutoffMs);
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

      const lastExec = await this.prisma.csExecution.findFirst({ where: { orgId, ticketId: a.ticketId }, orderBy: { createdAt: 'desc' }, select: { status: true, detail: true } });
      if (lastExec) {
        if (lastExec.status === 'succeeded') continue; // bereits ausgeführt
        const reason = (lastExec.detail as any)?.reason as string | undefined;
        if (reason && !this.isRecheckable(reason, s)) continue; // dauerhaft blockiert oder Ursache besteht fort → keine Schleife
        // sonst: Ursache (vorübergehend) entfallen → kontrollierte erneute Prüfung
      } else {
        // noch keine Ausführung: existiert bereits ein (unverarbeiteter) execute_check, nicht erneut erstellen.
        const anyCheck = await this.prisma.csBotTask.findFirst({ where: { orgId, type: 'execute_check', approvalId: a.id }, select: { id: true } });
        if (anyCheck) continue;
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
      if (!r.deduplicated) {
        enqueued++;
        await this.orchestrator.dispatchWebhook(orgId, 'lea', r.id); // Aktivierung nur (gated)
      }
    }
    return { candidates, enqueued };
  }
}
