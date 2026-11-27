import { Body, Controller, Get, Headers, Param, Post, Query } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { extractAuthContext, assertCanWrite, assertOwnerOrAdmin } from './cs-auth';
import { CsService } from './cs.service';
import { CsTicketService } from './cs-ticket.service';
import { CsStaffService } from './cs-staff.service';
import { CsReportService } from './cs-report.service';
import { CsBotCredService } from './cs-botcred.service';
import { CsAuditService } from './cs-audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { buildCsOpenApi } from './cs-openapi';

/**
 * Hub-Oberfläche der KI-Kundenservice-Leitstelle (Mensch, JWT). Alle Queries
 * org-gescoped. Modus/Not-Aus/Bot-Zugänge nur Owner/Admin.
 */
@Controller('customer-service')
export class CustomerServiceController {
  constructor(
    private readonly auth: AuthService,
    private readonly cs: CsService,
    private readonly tickets: CsTicketService,
    private readonly staff: CsStaffService,
    private readonly reports: CsReportService,
    private readonly botCred: CsBotCredService,
    private readonly audit: CsAuditService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('openapi.json')
  openapi() {
    return buildCsOpenApi();
  }

  @Get('dashboard')
  async dashboard(@Headers('authorization') a: string, @Query('since') since?: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    const data = await this.cs.dashboard(orgId, since);
    const bots = await this.prisma.csBotCredential.findMany({ where: { orgId }, select: { name: true, botRole: true, active: true, revokedAt: true, lastUsedAt: true, requestCount: true } });
    return { ...data, bots };
  }

  @Get('settings')
  async getSettings(@Headers('authorization') a: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.cs.getSettings(orgId);
  }

  @Post('settings/mode')
  async setMode(@Headers('authorization') a: string, @Body() body: { mode: string }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.cs.setMode(ctx, body?.mode);
  }

  @Post('settings/kill-switch')
  async killSwitch(@Headers('authorization') a: string, @Body() body: { on: boolean }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.cs.setKillSwitch(ctx, !!body?.on);
  }

  @Post('settings/config')
  async config(@Headers('authorization') a: string, @Body() body: any) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.cs.updateConfig(ctx, body ?? {});
  }

  @Get('integrations')
  async integrations(@Headers('authorization') a: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.cs.listIntegrations(orgId);
  }

  @Get('tickets')
  async listTickets(@Headers('authorization') a: string, @Query('status') status?: string, @Query('assignee') assignee?: string, @Query('q') q?: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.tickets.list(orgId, { status, assignee, q });
  }

  @Get('tickets/:id')
  async getTicket(@Headers('authorization') a: string, @Param('id') id: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.tickets.get(orgId, id);
  }

  @Get('staff-requests')
  async staffRequests(@Headers('authorization') a: string, @Query('assignee') assignee?: string, @Query('status') status?: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.staff.listOpen(orgId, { assignee, status });
  }

  @Post('staff-requests/:id/answer')
  async answerStaffRequest(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { answer: string }) {
    const ctx = extractAuthContext(a, this.auth);
    assertCanWrite(ctx.role);
    return this.staff.answer(ctx, id, body?.answer);
  }

  @Get('followups')
  async followups(@Headers('authorization') a: string, @Query('status') status?: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.staff.listFollowups(orgId, { status });
  }

  @Get('reports')
  async reportsList(@Headers('authorization') a: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.reports.list(orgId);
  }

  @Get('audit')
  async auditList(
    @Headers('authorization') a: string,
    @Query('ticketId') ticketId?: string,
    @Query('action') action?: string,
    @Query('actorType') actorType?: string,
    @Query('actorName') actorName?: string,
  ) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.audit.list(orgId, { ticketId, action, actorType, actorName });
  }

  // --- CS-Bot-Zugänge (nur Owner/Admin) -----------------------------------
  @Get('bot-credentials')
  async listBotCreds(@Headers('authorization') a: string) {
    const { orgId, role } = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(role);
    return this.botCred.list(orgId);
  }

  @Post('bot-credentials')
  async createBotCred(@Headers('authorization') a: string, @Body() body: { name: string; role: string; expiresInDays?: number | null }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.botCred.create(ctx, body);
  }

  @Post('bot-credentials/:id/revoke')
  async revokeBotCred(@Headers('authorization') a: string, @Param('id') id: string) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.botCred.revoke(ctx, id);
  }
}
