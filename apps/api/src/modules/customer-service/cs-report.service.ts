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
    const start = new Date(day); start.setHours(0, 0, 0, 0);
    const end = new Date(start); end.setDate(end.getDate() + 1);
    const orgId = bot.orgId;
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
      update: { content, markdown, recipients: RECIPIENTS, createdByBotId: bot.botId },
      create: { orgId, reportDate: start, content, markdown, recipients: RECIPIENTS, emailSent: false, createdByBotId: bot.botId },
    });
    await this.audit.log(orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'report.built', entityType: 'daily_report', entityId: report.id, summary: `Tagesbericht ${content.date} (nur archiviert)` });
    return report;
  }

  async list(orgId: string, limit = 60) {
    return this.prisma.csDailyReport.findMany({ where: { orgId }, orderBy: { reportDate: 'desc' }, take: Math.min(limit, 180) });
  }
}
