import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { CsOrchestratorService } from './cs-orchestrator.service';
import { CsStaffService } from './cs-staff.service';
import { CsReportService } from './cs-report.service';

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
    const dailyReport = await this.reports.ensureDailyDue(orgId);
    return { reclaimed, dueExecutions, dailyReport };
  }

  /**
   * 60-Minuten-Wartezeit: freigegebene, noch gültige & unbenutzte Kundenantworten,
   * deren Wartezeit abgelaufen ist, erneut zur Ausführung einreihen (execute_check für
   * Lea). Die eigentliche Ausführung läuft weiter durch die Freigabekontrolle — im
   * Einrichtungsmodus/Not-Aus blockiert/simuliert, niemals echter Versand.
   */
  async enqueueDueExecutions(orgId: string) {
    const s = await this.prisma.csSettings.findUnique({ where: { orgId } });
    const waitMin = s?.waitMinutes ?? 60;
    const cutoff = new Date(Date.now() - waitMin * 60000);
    const due = await this.prisma.csApproval.findMany({
      where: { orgId, decision: 'approved', valid: true, usedAt: null, createdAt: { lte: cutoff } },
      select: { id: true, ticketId: true, draftId: true },
      take: 100,
    });
    let enqueued = 0;
    for (const a of due) {
      const r = await this.orchestrator.enqueue(orgId, {
        type: 'execute_check',
        targetRole: 'lea',
        ticketId: a.ticketId,
        draftId: a.draftId,
        approvalId: a.id,
        dedupKey: `execcheck:${a.id}`,
        payload: { approvalId: a.id },
      });
      if (!r.deduplicated) {
        enqueued++;
        await this.orchestrator.dispatchWebhook(orgId, 'lea', r.id); // Aktivierung nur (gated)
      }
    }
    return { candidates: due.length, enqueued };
  }
}
