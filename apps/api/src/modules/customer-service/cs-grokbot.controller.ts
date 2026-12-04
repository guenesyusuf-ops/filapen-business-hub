import { Body, Controller, Get, Headers, Param, Post, Query, Res, StreamableFile, NotFoundException } from '@nestjs/common';
import type { Response } from 'express';
import { CsBotAuthService } from './cs-auth';
import { CsAttachmentService } from './cs-attachment.service';
import { CsDraftService } from './cs-draft.service';
import { CsApprovalService } from './cs-approval.service';
import { CsTicketService } from './cs-ticket.service';
import { CsReportService } from './cs-report.service';
import { CsService } from './cs.service';
import { CsOrchestratorService } from './cs-orchestrator.service';
import { CsStaffService } from './cs-staff.service';
import { CsShopifyService } from './cs-shopify.service';

/**
 * Grokbot (unabhängige Qualitätskontrolle + Berichte). Rolle "grokbot".
 * Darf Entwürfe abrufen, Prüfentscheidungen/Freigaben einreichen und Berichte
 * erstellen — darf aber NIEMALS Kunden-E-Mails versenden (kein action:request,
 * die Lea-Execute-Route lehnt Rolle grokbot ab).
 */
@Controller('customer-service/grokbot')
export class CsGrokbotController {
  constructor(
    private readonly botAuth: CsBotAuthService,
    private readonly drafts: CsDraftService,
    private readonly approvals: CsApprovalService,
    private readonly tickets: CsTicketService,
    private readonly reports: CsReportService,
    private readonly cs: CsService,
    private readonly orchestrator: CsOrchestratorService,
    private readonly staff: CsStaffService,
    private readonly shopify: CsShopifyService,
    private readonly attachments: CsAttachmentService,
  ) {}

  private async ctx(authHeader: string) {
    const c = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertRole(c, 'grokbot');
    return c;
  }

  @Get()
  async ping(@Headers('authorization') a: string) {
    const c = await this.ctx(a);
    return { ok: true, bot: { name: c.name, role: c.role, scopes: c.scopes } };
  }

  /** Live-Systemstatus (nur lesend). */
  @Get('system-status')
  async systemStatus(@Headers('authorization') a: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    return this.cs.systemStatus(c.orgId);
  }

  /** §7: serverseitig berechnete technische Kennzahlen (keine KI, kein Scannen tausender Tickets). */
  @Get('metrics')
  async metrics(@Headers('authorization') a: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    return this.cs.csMetrics(c.orgId);
  }

  /** Prüfauftrag automatisch beanspruchen (statt manueller Chatnachricht). */
  @Post('tasks/claim')
  async claimTask(@Headers('authorization') a: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    const task = await this.orchestrator.claimNext(c.orgId, 'grokbot', c.name);
    return { task };
  }

  @Get('tasks')
  async listTasks(@Headers('authorization') a: string, @Query('status') status?: string, @Query('limit') limit?: string, @Query('offset') offset?: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    // Paginierbar (behebt die 100er-Grenze). Ohne Parameter wie bisher (erste Seite).
    return this.orchestrator.listPaged(c.orgId, { targetRole: 'grokbot', status, limit: limit ? parseInt(limit, 10) : undefined, offset: offset ? parseInt(offset, 10) : undefined });
  }

  /** Paginierte Ticketliste — damit Grokbot im Rahmen seiner QC SÄMTLICHE Tickets prüfen kann. */
  @Get('tickets')
  async listTickets(@Headers('authorization') a: string, @Query('status') status?: string, @Query('q') q?: string, @Query('limit') limit?: string, @Query('offset') offset?: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    return this.tickets.listPaged(c.orgId, { status, q, limit: limit ? parseInt(limit, 10) : undefined, offset: offset ? parseInt(offset, 10) : undefined });
  }

  @Post('tasks/:id/ack')
  async ackTask(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { result?: any }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'review:write');
    return this.orchestrator.ack(c.orgId, id, c.name, body?.result);
  }

  @Post('tasks/:id/fail')
  async failTask(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { error?: string; permanent?: boolean }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'review:write');
    return this.orchestrator.fail(c.orgId, id, c.name, body?.error ?? 'unspecified', !!body?.permanent);
  }

  /**
   * Grokbots lesende Routine: einmaliger Webhook-Verbindungstest gegen die in der
   * Serverumgebung hinterlegte Gegenstelle (GROKBOT_WEBHOOK_URL/-SECRET). Genau ein
   * POST, keine Wiederholung, keine Weiterleitung, kein Secret/keine URL im Ergebnis.
   */
  @Post('webhook-test')
  async webhookTest(@Headers('authorization') a: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    return this.orchestrator.webhookConnectionTest(c.orgId, { type: 'bot', name: c.name }, 'grokbot');
  }

  @Get('drafts')
  async listDrafts(@Headers('authorization') a: string, @Query('ticketId') ticketId?: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    return this.drafts.listForReview(c.orgId, { ticketId });
  }

  @Get('drafts/:id')
  async getDraft(@Headers('authorization') a: string, @Param('id') id: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    return this.drafts.get(c.orgId, id);
  }

  @Get('tickets/:id')
  async getTicket(@Headers('authorization') a: string, @Param('id') id: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    return this.tickets.get(c.orgId, id);
  }

  /** Zusammengehörige Kundenfälle + bereits versendete Antworten (für die Freigabeentscheidung). */
  /** Anhänge eines Tickets (lesend) — für Grokbots unabhängige QC (Bilder/Dokumente des Kunden). */
  @Get('tickets/:id/attachments')
  async attachmentsList(@Headers('authorization') a: string, @Param('id') id: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    return this.attachments.list(c.orgId, id);
  }

  /** Geschützter Anhang-Stream (lesend) — nie öffentlich; nur mit gültigem Grokbot-Token. */
  @Get('attachments/:attId/content')
  async attachmentContent(@Headers('authorization') a: string, @Param('attId') attId: string, @Query('download') download: string | undefined, @Res({ passthrough: true }) res: Response): Promise<StreamableFile> {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    const obj = await this.attachments.getStream(c.orgId, attId);
    if (!obj) throw new NotFoundException('Anhang nicht verfügbar');
    res.set({ 'Content-Type': obj.contentType || 'application/octet-stream', 'Content-Disposition': `${download === '1' ? 'attachment' : 'inline'}; filename="${(obj.name || 'anhang').replace(/"/g, '')}"`, ...(obj.contentLength ? { 'Content-Length': String(obj.contentLength) } : {}), 'Cache-Control': 'private, max-age=300' });
    return new StreamableFile(obj.body as any);
  }

  @Get('tickets/:id/related')
  async relatedCases(@Headers('authorization') a: string, @Param('id') id: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    return this.tickets.relatedCases(c.orgId, id);
  }

  @Post('decisions')
  async decide(@Headers('authorization') a: string, @Body() body: any) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'approve');
    return this.approvals.submitDecision(c, body);
  }

  /** Freigabe zurückziehen (vor Versand) — Schutz vor (Doppel-)Versand. */
  @Post('approvals/:id/revoke')
  async revokeApproval(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { reason?: string }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'approve');
    return this.approvals.revokeApproval(c, id, body?.reason);
  }

  /** Alle offenen Mitarbeiteranfragen paginiert (für die unabhängige QC). */
  @Get('staff-requests')
  async staffRequests(@Headers('authorization') a: string, @Query('assignee') assignee?: string, @Query('status') status?: string, @Query('limit') limit?: string, @Query('offset') offset?: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    return this.staff.listPaged(c.orgId, { assignee, status, limit: limit ? parseInt(limit, 10) : undefined, offset: offset ? parseInt(offset, 10) : undefined });
  }

  /** Shopify-Bestellungen (nur lesend) — damit Grokbot Bestellpositionen unabhängig verifizieren kann. */
  @Get('shopify/orders')
  async shopifyOrders(@Headers('authorization') a: string, @Query('orderNumber') orderNumber?: string, @Query('email') email?: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    return this.shopify.findOrders(c.orgId, { orderNumber, email });
  }

  @Get('shopify/order-status')
  async shopifyOrderStatus(@Headers('authorization') a: string, @Query('orderExternalId') orderExternalId: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:read');
    return this.shopify.getOrderStatus(c.orgId, orderExternalId);
  }

  /** Unabhängige Entscheidung über einen Abschluss OHNE Antwortbedarf (kein Entwurf, kein Versand). */
  @Post('close-decisions')
  async decideClose(@Headers('authorization') a: string, @Body() body: { ticketId: string; approve: boolean; notes?: string; knowledgeRefs?: any }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'approve');
    return this.approvals.decideClose(c, { ticketId: body?.ticketId, approve: !!body?.approve, notes: body?.notes, knowledgeRefs: body?.knowledgeRefs });
  }

  @Post('reports')
  async buildReport(@Headers('authorization') a: string, @Body() body: { date?: string }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'report:write');
    return this.reports.build(c, body?.date);
  }

  @Get('reports')
  async listReports(@Headers('authorization') a: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'report:write');
    return this.reports.list(c.orgId);
  }
}
