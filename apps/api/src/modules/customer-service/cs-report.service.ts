import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';
import { CsBotContext } from './cs-auth';

const RECIPIENTS = ['yusuf@filapen.de', 'kris@filapen.de'];

@Injectable()
export class CsReportService {
  constructor(private readonly prisma: PrismaService, private readonly audit: CsAuditService) {}

  /**
   * Erstellt/aktualisiert den Tagesbericht für einen Tag (Vortag-Standard) und
   * archiviert ihn. E-Mail-Versand ist bewusst DEAKTIVIERT (email_sent=false).
   */
  async build(bot: CsBotContext, dateStr?: string) {
    const day = dateStr ? new Date(dateStr) : new Date(Date.now() - 24 * 60 * 60 * 1000);
    return this.buildCore(bot.orgId, day, bot.botId, bot.name);
  }

  /**
   * Zeitgesteuerter Tagesbericht (Punkt 7): Grokbots Qualitätsbericht wird um
   * 08:00 Europe/Berlin für den Vortag erzeugt. Simuliert, KEIN E-Mail-Versand.
   * Idempotent (ein Bericht je Tag). Vorläufiger Ersatz für produktiven Scheduler.
   */
  async ensureDailyDue(orgId: string) {
    // Aktuelle Berliner Wanduhr bestimmen.
    const berlinNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Berlin' }));
    if (berlinNow.getHours() < 8) return { built: false, reason: 'vor_08_uhr_europe_berlin' };
    const yesterday = new Date(berlinNow); yesterday.setDate(yesterday.getDate() - 1); yesterday.setHours(0, 0, 0, 0);
    const existing = await this.prisma.csDailyReport.findUnique({ where: { orgId_reportDate: { orgId, reportDate: yesterday } } });
    if (existing) return { built: false, reason: 'bereits_erstellt', date: yesterday.toISOString().slice(0, 10) };
    const report = await this.buildCore(orgId, yesterday, null, 'system (08:00 Europe/Berlin)');
    return { built: true, date: report.reportDate.toISOString().slice(0, 10), reportId: report.id };
  }

  private async buildCore(orgId: string, day: Date, createdByBotId: string | null, actorName: string) {
    const start = new Date(day); start.setHours(0, 0, 0, 0);
    const end = new Date(start); end.setDate(end.getDate() + 1);
    const range = { gte: start, lt: end };

    const [incoming, resolved, open, escalations, overdue, rejected, approvals, errors] = await Promise.all([
      this.prisma.csTicket.count({ where: { orgId, createdAt: range } }),
      this.prisma.csTicket.count({ where: { orgId, resolvedAt: range } }),
      this.prisma.csTicket.count({ where: { orgId, status: { notIn: ['resolved'] } } }),
      this.prisma.csStaffRequest.count({ where: { orgId, createdAt: range } }),
      this.prisma.csFollowup.count({ where: { orgId, status: 'pending', dueAt: { lte: new Date() } } }),
      this.prisma.csApproval.count({ where: { orgId, decision: 'revision_required', createdAt: range } }),
      this.prisma.csApproval.count({ where: { orgId, decision: 'approved', createdAt: range } }),
      this.prisma.csExecution.count({ where: { orgId, status: { in: ['failed', 'unknown'] }, createdAt: range } }),
    ]);

    const content = {
      date: start.toISOString().slice(0, 10),
      incoming, resolved, open, escalations, overdueStaffRequests: overdue,
      rejectedDrafts: rejected, approvedResponses: approvals, technicalErrors: errors,
      topCustomerIssues: [], productAnomalies: [], newSuggestions: 0, improvements: [],
      note: 'Phase 1A: Kennzahlen aus simulierten Tickets. E-Mail-Versand deaktiviert.',
    };
    const markdown = [
      `# Filapen Kundenservice — Tagesbericht ${content.date}`,
      '',
      `- Eingegangene Anfragen: ${incoming}`,
      `- Abgeschlossene Tickets: ${resolved}`,
      `- Offene Tickets: ${open}`,
      `- Eskalationen: ${escalations}`,
      `- Überfällige Mitarbeiteranfragen: ${overdue}`,
      `- Beanstandungen durch Grokbot (Revision): ${rejected}`,
      `- Freigegebene Antworten: ${approvals}`,
      `- Technische Fehler: ${errors}`,
      '',
      '_E-Mail-Versand ist in Phase 1A deaktiviert; Bericht nur archiviert._',
    ].join('\n');

    const report = await this.prisma.csDailyReport.upsert({
      where: { orgId_reportDate: { orgId, reportDate: start } },
      update: { content, markdown, recipients: RECIPIENTS, createdByBotId },
      create: { orgId, reportDate: start, content, markdown, recipients: RECIPIENTS, emailSent: false, createdByBotId },
    });
    await this.audit.log(orgId, { actorType: createdByBotId ? 'bot' : 'system', actorId: createdByBotId ?? undefined, actorName, action: 'report.built', entityType: 'daily_report', entityId: report.id, summary: `Tagesbericht ${content.date} (nur archiviert)` });
    return report;
  }

  async list(orgId: string, limit = 60) {
    return this.prisma.csDailyReport.findMany({ where: { orgId }, orderBy: { reportDate: 'desc' }, take: Math.min(limit, 180) });
  }
}
