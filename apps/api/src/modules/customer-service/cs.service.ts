import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuthContext } from './cs-auth';
import { CsAuditService } from './cs-audit.service';

export type CsMode = 'setup' | 'test' | 'production';
const MODES: CsMode[] = ['setup', 'test', 'production'];
const INTEGRATION_KEYS = ['email', 'shopify', 'dhl', 'tiktok', 'knowledge-center'];

@Injectable()
export class CsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: CsAuditService) {}

  /** Einstellungen sicherstellen (Singleton je Org). Startet im EINRICHTUNGSMODUS. */
  async ensureSettings(orgId: string) {
    const existing = await this.prisma.csSettings.findUnique({ where: { orgId } });
    if (existing) return existing;
    return this.prisma.csSettings.create({ data: { orgId } });
  }

  async getSettings(orgId: string) {
    return this.ensureSettings(orgId);
  }

  async setMode(ctx: CsAuthContext, mode: string) {
    if (!MODES.includes(mode as CsMode)) throw new BadRequestException('Ungültiger Modus');
    await this.ensureSettings(ctx.orgId);
    const updated = await this.prisma.csSettings.update({
      where: { orgId: ctx.orgId },
      data: { mode, updatedBy: ctx.userId, updatedByName: ctx.name },
    });
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: 'settings.mode_changed', entityType: 'settings', summary: `Modus → ${mode}` });
    return updated;
  }

  async setKillSwitch(ctx: CsAuthContext, on: boolean) {
    await this.ensureSettings(ctx.orgId);
    const updated = await this.prisma.csSettings.update({
      where: { orgId: ctx.orgId },
      data: { killSwitch: on, updatedBy: ctx.userId, updatedByName: ctx.name },
    });
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: on ? 'killswitch.activated' : 'killswitch.deactivated', entityType: 'settings', summary: on ? 'NOT-AUS aktiviert' : 'Not-Aus deaktiviert' });
    return updated;
  }

  async updateConfig(ctx: CsAuthContext, data: { waitMinutes?: number; firstReminderHours?: number; reminderIntervalsEnabled?: boolean; emailSendEnabled?: boolean }) {
    await this.ensureSettings(ctx.orgId);
    const updated = await this.prisma.csSettings.update({
      where: { orgId: ctx.orgId },
      data: {
        waitMinutes: data.waitMinutes,
        firstReminderHours: data.firstReminderHours,
        reminderIntervalsEnabled: data.reminderIntervalsEnabled,
        emailSendEnabled: data.emailSendEnabled,
        updatedBy: ctx.userId,
        updatedByName: ctx.name,
      },
    });
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: 'settings.updated', entityType: 'settings' });
    return updated;
  }

  /** Integrationsstatus-Zeilen sicherstellen (Anzeige/Vorbereitung, keine Schreibaktionen). */
  async ensureIntegrations(orgId: string) {
    const existing = await this.prisma.csIntegration.findMany({ where: { orgId } });
    const have = new Set(existing.map((e) => e.key));
    const missing = INTEGRATION_KEYS.filter((k) => !have.has(k));
    if (missing.length) {
      await this.prisma.csIntegration.createMany({
        data: missing.map((key) => ({ orgId, key, status: key === 'knowledge-center' ? 'connected' : 'not_connected' })),
        skipDuplicates: true,
      });
    }
    return this.prisma.csIntegration.findMany({ where: { orgId }, orderBy: { key: 'asc' } });
  }

  async listIntegrations(orgId: string) {
    return this.ensureIntegrations(orgId);
  }

  /** Dashboard-Kennzahlen (org-gescoped), optional nach Zeitraum. */
  async dashboard(orgId: string, since?: string) {
    const settings = await this.ensureSettings(orgId);
    const sinceDate = since ? new Date(since) : new Date(new Date().setHours(0, 0, 0, 0));
    const now = new Date();
    const baseTicket = { orgId };
    const [incomingToday, open, resolved, waitReview, waitYusuf, waitKris, blocked, overdueFollowups, approvals, rejected, newSuggestions] = await Promise.all([
      this.prisma.csTicket.count({ where: { ...baseTicket, createdAt: { gte: sinceDate } } }),
      this.prisma.csTicket.count({ where: { ...baseTicket, status: { notIn: ['resolved'] } } }),
      this.prisma.csTicket.count({ where: { ...baseTicket, status: 'resolved' } }),
      this.prisma.csTicket.count({ where: { ...baseTicket, status: 'waiting_for_review' } }),
      this.prisma.csTicket.count({ where: { ...baseTicket, status: 'waiting_for_yusuf' } }),
      this.prisma.csTicket.count({ where: { ...baseTicket, status: 'waiting_for_kris' } }),
      this.prisma.csTicket.count({ where: { ...baseTicket, status: 'blocked' } }),
      this.prisma.csFollowup.count({ where: { orgId, status: 'pending', dueAt: { lte: now } } }),
      this.prisma.csApproval.count({ where: { orgId, decision: 'approved' } }),
      this.prisma.csApproval.count({ where: { orgId, decision: 'revision_required' } }),
      // Lernvorschläge werden im Knowledge Center geführt; hier als 0 (eigener Zähler folgt in 1B).
      Promise.resolve(0),
    ]);
    const waitGrokbot = waitReview;
    const [errors, blockedActions, revisionTickets] = await Promise.all([
      this.prisma.csExecution.count({ where: { orgId, status: { in: ['failed', 'unknown'] } } }),
      this.prisma.csExecution.count({ where: { orgId, status: 'blocked' } }),
      this.prisma.csTicket.count({ where: { ...baseTicket, status: 'revision_required' } }),
    ]);

    return {
      mode: settings.mode,
      killSwitch: settings.killSwitch,
      metrics: {
        incomingToday,
        open,
        resolved,
        waitingForGrokbot: waitGrokbot,
        waitingForYusuf: waitYusuf,
        waitingForKris: waitKris,
        overdueStaffRequests: overdueFollowups,
        avgResponseMinutes: null, // folgt in 1B (benötigt Versand-Zeitstempel)
        approvedResponses: approvals,
        rejectedDrafts: rejected,
        revisionTickets,
        blockedActions,
        knowledgeGaps: 0,
        newSuggestions,
        technicalErrors: errors,
      },
      // Bot-Verbindungsstatus: letzter Zugriff je CS-Bot
      since: sinceDate.toISOString(),
    };
  }
}
