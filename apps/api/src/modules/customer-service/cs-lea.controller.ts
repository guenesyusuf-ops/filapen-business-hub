import { BadRequestException, Body, Controller, Get, Headers, Param, Post, Query, Res, StreamableFile, NotFoundException } from '@nestjs/common';
import type { Response } from 'express';
import { CsBotAuthService } from './cs-auth';
import { CsAttachmentService } from './cs-attachment.service';
import { CsTicketService } from './cs-ticket.service';
import { CsDraftService } from './cs-draft.service';
import { CsApprovalService } from './cs-approval.service';
import { CsStaffService } from './cs-staff.service';
import { CsService } from './cs.service';
import { CsOrchestratorService } from './cs-orchestrator.service';
import { CsShopifyService } from './cs-shopify.service';

/**
 * Lea (operativer Kundenservice). Rolle "lea". Darf Tickets dokumentieren,
 * Entwürfe erstellen, Prüfungen anfordern, Mitarbeiteranfragen vorbereiten und
 * freigegebene Aktionen anfordern — aber NIEMALS selbst freigeben.
 */
@Controller('customer-service/lea')
export class CsLeaController {
  constructor(
    private readonly botAuth: CsBotAuthService,
    private readonly tickets: CsTicketService,
    private readonly drafts: CsDraftService,
    private readonly approvals: CsApprovalService,
    private readonly staff: CsStaffService,
    private readonly cs: CsService,
    private readonly orchestrator: CsOrchestratorService,
    private readonly shopify: CsShopifyService,
    private readonly attachments: CsAttachmentService,
  ) {}

  private async ctx(authHeader: string) {
    const c = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertRole(c, 'lea');
    return c;
  }

  @Get()
  async ping(@Headers('authorization') a: string) {
    const c = await this.ctx(a);
    return { ok: true, bot: { name: c.name, role: c.role, scopes: c.scopes } };
  }

  /** Live-Systemstatus (nur lesend) — Sicherheitsvoraussetzungen vor einem Antrag. */
  @Get('system-status')
  async systemStatus(@Headers('authorization') a: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    return this.cs.systemStatus(c.orgId);
  }

  /** §7: serverseitig berechnete technische Kennzahlen (keine KI, kein Scannen tausender Tickets). */
  @Get('metrics')
  async metrics(@Headers('authorization') a: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    return this.cs.csMetrics(c.orgId);
  }

  /**
   * Leas lesende Routine: einmaliger Webhook-Verbindungstest gegen die in der
   * Serverumgebung hinterlegte Gegenstelle (LEA_WEBHOOK_URL/-SECRET). Genau ein
   * POST, keine Wiederholung, keine Weiterleitung, kein Secret/keine URL im Ergebnis.
   */
  @Post('webhook-test')
  async webhookTest(@Headers('authorization') a: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    return this.orchestrator.webhookConnectionTest(c.orgId, { type: 'bot', name: c.name }, 'lea');
  }

  /** Nächsten fälligen Auftrag beanspruchen (automatische Auftragsannahme). */
  @Post('tasks/claim')
  async claimTask(@Headers('authorization') a: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    const task = await this.orchestrator.claimNext(c.orgId, 'lea', c.name);
    return { task };
  }

  @Get('tasks')
  async listTasks(@Headers('authorization') a: string, @Query('status') status?: string, @Query('limit') limit?: string, @Query('offset') offset?: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    // Paginierbar (limit/offset/total) — damit Lea alle für ihre Arbeit nötigen Aufträge zuverlässig abruft.
    return this.orchestrator.listPaged(c.orgId, { targetRole: 'lea', status, limit: limit ? parseInt(limit, 10) : undefined, offset: offset ? parseInt(offset, 10) : undefined });
  }

  /** Paginierte Ticketliste für Lea (gleiche Filter wie Hub; 'sent'/'tech_error'/'staff_open' unterstützt). */
  @Get('tickets-list')
  async listTicketsPaged(@Headers('authorization') a: string, @Query('status') status?: string, @Query('q') q?: string, @Query('limit') limit?: string, @Query('offset') offset?: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    return this.tickets.listPaged(c.orgId, { status, q, limit: limit ? parseInt(limit, 10) : undefined, offset: offset ? parseInt(offset, 10) : undefined });
  }

  @Post('tasks/:id/ack')
  async ackTask(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { result?: any }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:write');
    return this.orchestrator.ack(c.orgId, id, c.name, body?.result);
  }

  @Post('tasks/:id/fail')
  async failTask(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { error?: string; permanent?: boolean }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:write');
    return this.orchestrator.fail(c.orgId, id, c.name, body?.error ?? 'unspecified', !!body?.permanent);
  }

  @Post('tickets')
  async createTicket(@Headers('authorization') a: string, @Body() body: any) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:write');
    // Im Einrichtungs-/Testmodus sind Tickets immer simuliert.
    return this.tickets.createOrAppend(c.orgId, body ?? {}, { name: c.name }, true);
  }

  /** FIFO-Arbeitswarteschlange: offene, unbeantwortete Fälle, älteste zuerst (erste offene Anfrage). */
  @Get('queue')
  async queue(@Headers('authorization') a: string, @Query('limit') limit?: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    return this.tickets.queue(c.orgId, { limit: limit ? parseInt(limit, 10) : undefined });
  }

  @Get('tickets')
  async listTickets(@Headers('authorization') a: string, @Query('status') status?: string, @Query('q') q?: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    return this.tickets.list(c.orgId, { status, q });
  }

  @Get('tickets/:id')
  async getTicket(@Headers('authorization') a: string, @Param('id') id: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    return this.tickets.get(c.orgId, id);
  }

  /** Zusammengehörige Kundenfälle (gleiche E-Mail/Bestellung, alle Threads/Postfächer) + bereits versendete Antworten. */
  @Get('tickets/:id/related')
  async relatedCases(@Headers('authorization') a: string, @Param('id') id: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    return this.tickets.relatedCases(c.orgId, id);
  }

  /** Anhänge eines Tickets (lesend, Metadaten) — für Lea zur Berücksichtigung von Kundenbildern/Dokumenten. */
  @Get('tickets/:id/attachments')
  async attachmentsList(@Headers('authorization') a: string, @Param('id') id: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    return this.attachments.list(c.orgId, id);
  }

  /** Geschützter Anhang-Stream (lesend) — nie öffentlich; nur mit gültigem Lea-Token. */
  @Get('attachments/:attId/content')
  async attachmentContent(@Headers('authorization') a: string, @Param('attId') attId: string, @Query('download') download: string | undefined, @Res({ passthrough: true }) res: Response): Promise<StreamableFile> {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    const obj = await this.attachments.getStream(c.orgId, attId);
    if (!obj) throw new NotFoundException('Anhang nicht verfügbar');
    res.set({ 'Content-Type': obj.contentType || 'application/octet-stream', 'Content-Disposition': `${download === '1' ? 'attachment' : 'inline'}; filename="${(obj.name || 'anhang').replace(/"/g, '')}"`, ...(obj.contentLength ? { 'Content-Length': String(obj.contentLength) } : {}), 'Cache-Control': 'private, max-age=300' });
    return new StreamableFile(obj.body as any);
  }

  @Post('tickets/:id/messages')
  async appendMessage(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: any) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:write');
    // an bestehendes Ticket anhängen: wir nutzen createOrAppend mit erzwungener Ticket-Zuordnung
    const ticket = await this.tickets.get(c.orgId, id);
    return this.tickets.createOrAppend(c.orgId, { ...body, externalThreadId: ticket.externalThreadId ?? undefined, channel: ticket.channel ?? undefined, customerEmail: ticket.customerEmail ?? undefined, subject: body?.subject ?? ticket.subject ?? undefined }, { name: c.name }, true);
  }

  @Post('tickets/:id/status')
  async setStatus(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { status: string }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:write');
    return this.tickets.setStatus(c.orgId, id, body?.status, { name: c.name, type: 'bot' });
  }

  @Post('drafts')
  async submitDraft(@Headers('authorization') a: string, @Body() body: any) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'draft:write');
    return this.drafts.submit(c, body);
  }

  @Post('review-request')
  async requestReview(@Headers('authorization') a: string, @Body() body: { ticketId: string; draftId?: string }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'review:request');
    // Ohne aktuell EINGEREICHTEN Entwurf KEIN Prüfauftrag und KEINE Statusänderung — verhindert
    // „Prüfauftrag ohne Entwurf" (Grokbot weist zurück, Ticket bliebe fälschlich auf 'Wartet auf Grokbot').
    const submitted = await this.drafts.currentSubmitted(c.orgId, body.ticketId);
    if (!submitted) throw new BadRequestException('Kein einreichbarer Entwurf vorhanden — Prüfauftrag abgelehnt, Ticketstatus unverändert.');
    const draftId = body.draftId ?? submitted.id;
    const res = await this.tickets.setStatus(c.orgId, body.ticketId, 'waiting_for_review', { name: c.name, type: 'bot' });
    // Prüfauftrag für Grokbot einreihen (automatische Zusammenarbeit) + optional ausliefern. Grokbot prüft
    // stets den aktuellen eingereichten Entwurf (ältere wurden beim Einreichen überholt).
    const t = await this.orchestrator.enqueue(c.orgId, { type: 'review_request', targetRole: 'grokbot', ticketId: body.ticketId, draftId, dedupKey: `review:${body.ticketId}`, payload: { ticketId: body.ticketId, draftId } });
    await this.orchestrator.dispatchWebhook(c.orgId, 'grokbot', t.id); // Aktivierung nur
    return res;
  }

  /** Abschluss ohne Antwortbedarf vorschlagen (automatische Benachrichtigung / laut KC keine Antwort /
   *  bereits ausreichend beantwortete Mehrfachanfrage) → UNABHÄNGIGE Grokbot-Prüfung, kein Entwurf. */
  @Post('close-review-request')
  async requestCloseReview(@Headers('authorization') a: string, @Body() body: { ticketId: string; reason?: string; knowledgeRefs?: any }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'review:request');
    if (!body?.ticketId) throw new BadRequestException('ticketId erforderlich');
    return this.approvals.proposeCloseReview(c, body.ticketId, { reason: body.reason, knowledgeRefs: body.knowledgeRefs });
  }

  @Post('staff-requests')
  async prepareStaffRequest(@Headers('authorization') a: string, @Body() body: any) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'staff:prepare');
    return this.staff.create(c, body);
  }

  /** Bestehende (offene) Mitarbeiteranfrage aktualisieren — neuer Kundenwunsch ergänzt sie (Priorität 4). */
  @Post('staff-requests/:id/update')
  async updateStaffRequest(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: any) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'staff:prepare');
    return this.staff.updateRequest(c, id, body ?? {});
  }

  /** Freigegebene Aktion anfordern — läuft durch die serverseitige Freigabekontrolle (Gate). */
  @Post('execute')
  async execute(@Headers('authorization') a: string, @Body() body: { ticketId: string; draftId: string; approvalId?: string; actionType: string; idempotencyKey: string; actionIndex?: number }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'action:request');
    return this.approvals.requestExecution(c, body);
  }

  // --- Shopify-Bestelldaten (nur LESEND, bestehende Integration) ------------
  /** Bestellungen anhand Bestellnummer ODER E-Mail finden (Status/Zahlung/Versand/Tracking/Adresse). */
  @Get('shopify/orders')
  async shopifyOrders(@Headers('authorization') a: string, @Query('orderNumber') orderNumber?: string, @Query('email') email?: string, @Query('limit') limit?: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    return this.shopify.findOrders(c.orgId, { orderNumber, email, limit: limit ? parseInt(limit, 10) : undefined });
  }

  /** Einzelne Bestellung mit Status/Zahlung/Versand/Tracking-Link/Lieferadresse. */
  @Get('shopify/orders/:id')
  async shopifyOrder(@Headers('authorization') a: string, @Param('id') id: string) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:read');
    return this.shopify.getOrderStatus(c.orgId, id);
  }
}
