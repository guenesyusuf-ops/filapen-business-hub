import { Body, Controller, Get, Headers, Param, Post, Query, Res, StreamableFile, NotFoundException, BadRequestException } from '@nestjs/common';
import type { Response } from 'express';
import { AuthService } from '../auth/auth.service';
import { CsAttachmentService } from './cs-attachment.service';
import { extractAuthContext, assertOwnerOrAdmin } from './cs-auth';
import { CsService } from './cs.service';
import { CsTicketService } from './cs-ticket.service';
import { CsStaffService } from './cs-staff.service';
import { CsReportService } from './cs-report.service';
import { CsBotCredService } from './cs-botcred.service';
import { CsAuditService } from './cs-audit.service';
import { CsApprovalService } from './cs-approval.service';
import { CsOrchestratorService } from './cs-orchestrator.service';
import { CsSchedulerService } from './cs-scheduler.service';
import { CsOutlookService } from './cs-outlook.service';
import { CsShopifyService } from './cs-shopify.service';
import { CsDraftService } from './cs-draft.service';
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
    private readonly approvals: CsApprovalService,
    private readonly orchestrator: CsOrchestratorService,
    private readonly scheduler: CsSchedulerService,
    private readonly outlook: CsOutlookService,
    private readonly shopify: CsShopifyService,
    private readonly attachments: CsAttachmentService,
    private readonly drafts: CsDraftService,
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

  /**
   * Verbindungstest einer Integration direkt aus der Übersicht (Owner/Admin, nur lesend).
   * key=email → Microsoft Graph (alle Postfächer), key=shopify → Shop + erteilte Scopes.
   * Verändert nichts, ruft keine Mails ab und versendet nichts.
   */
  @Post('integrations/:key/test')
  async testIntegration(@Headers('authorization') a: string, @Param('key') key: string, @Body() body: { mailbox?: string }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    // Rein lesende Verbindungstests — bewusst UNABHÄNGIG vom Not-Aus (ändern nichts, rufen
    // keine Mails ab, versenden nichts). Mit mailbox testbar auch ein NICHT freigegebenes
    // Postfach (Negativtest Admin-Konto → erwartet ok:false / ErrorAccessDenied via RBAC).
    if (key === 'email') return { key, ...(await this.outlook.testConnection(ctx.orgId, body?.mailbox)) };
    if (key === 'shopify') return { key, ...(await this.shopify.testConnection(ctx.orgId, { userId: ctx.userId, name: ctx.name })) };
    return { key, ok: false, reason: 'not_testable' };
  }

  @Get('tickets')
  async listTickets(@Headers('authorization') a: string, @Query('status') status?: string, @Query('assignee') assignee?: string, @Query('q') q?: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    // Liefert { items, total } — die Übersicht zeigt die Gesamttrefferzahl (nicht nur die geladene Seite).
    // Suche (q) wirkt serverseitig über den gesamten Ticketbestand; ohne Statusfilter inkl. aller Status.
    return this.tickets.listPaged(orgId, { status, assignee, q, limit: 500 });
  }

  @Get('tickets/:id')
  async getTicket(@Headers('authorization') a: string, @Param('id') id: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.tickets.get(orgId, id);
  }

  /** Anhänge eines Tickets (Metadaten). Geschützt über die bestehende Hub-Authentifizierung. */
  @Get('tickets/:id/attachments')
  async ticketAttachments(@Headers('authorization') a: string, @Param('id') id: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.attachments.list(orgId, id);
  }

  /** Geschützter Anhang-Stream (Vorschau/Download) — NIE öffentlich, immer über diese Auth. */
  @Get('attachments/:attId/content')
  async attachmentContent(@Headers('authorization') a: string, @Param('attId') attId: string, @Query('download') download: string | undefined, @Res({ passthrough: true }) res: Response): Promise<StreamableFile> {
    const { orgId } = extractAuthContext(a, this.auth);
    const obj = await this.attachments.getStream(orgId, attId);
    if (!obj) throw new NotFoundException('Anhang nicht verfügbar (an der Quelle nicht vorhanden oder noch nicht geladen)');
    res.set({
      'Content-Type': obj.contentType || 'application/octet-stream',
      'Content-Disposition': `${download === '1' ? 'attachment' : 'inline'}; filename="${(obj.name || 'anhang').replace(/"/g, '')}"`,
      ...(obj.contentLength ? { 'Content-Length': String(obj.contentLength) } : {}),
      'Cache-Control': 'private, max-age=300',
    });
    return new StreamableFile(obj.body as any);
  }

  @Get('staff-requests')
  async staffRequests(@Headers('authorization') a: string, @Query('assignee') assignee?: string, @Query('status') status?: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.staff.listOpen(orgId, { assignee, status });
  }

  /** Mitarbeiteranfrage weiterleiten / Zuständigkeit ändern (Priorität 5) — Owner/Admin. Keine E-Mail, keine Kundenantwort. */
  @Post('staff-requests/:id/reassign')
  async reassignStaffRequest(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { assignee: string }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.staff.reassign(ctx, id, body?.assignee);
  }

  /** Ticketzuständigkeit ändern (auch ohne offene Mitarbeiteranfrage) — Owner/Admin. Keine E-Mail, keine Kundenantwort. */
  @Post('tickets/:id/assign')
  async assignTicket(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { assignee: string }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    const assignee = body?.assignee;
    if (!['kris', 'yusuf', 'lager'].includes(assignee)) throw new BadRequestException('Ungültiger Empfänger (zulässig: kris, yusuf, lager)');
    const t = await this.prisma.csTicket.findFirst({ where: { id, orgId: ctx.orgId }, select: { id: true, status: true, ticketNo: true, assignee: true } });
    if (!t) throw new NotFoundException('Ticket nicht gefunden');
    const newStatus = assignee === 'kris' ? 'waiting_for_kris' : assignee === 'yusuf' ? 'waiting_for_yusuf' : t.status;
    await this.prisma.csTicket.update({ where: { id }, data: { assignee, status: newStatus } });
    // Offene Mitarbeiteranfrage(n) des Tickets mitnehmen (Verlauf bleibt erhalten).
    await this.prisma.csStaffRequest.updateMany({ where: { orgId: ctx.orgId, ticketId: id, status: 'open' }, data: { assignee } });
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: 'ticket.reassigned', entityType: 'ticket', entityId: id, ticketId: id, summary: `${t.ticketNo}: Zuständigkeit ${t.assignee ?? '—'} → ${assignee} (durch ${ctx.name ?? ctx.email})`, metadata: { from: t.assignee ?? null, to: assignee } });
    return { ok: true, assignee };
  }

  /** Neue Arbeitsanweisung an Lea (auch bei abgeschlossenen Tickets) — Owner/Admin. Startet die
   *  reguläre Bearbeitungsrunde (Lea → Grokbot → Versand); mode='template' erstellt nur eine Vorlage. */
  @Post('tickets/:id/instruct')
  async instruct(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { text: string; mode?: string }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.orchestrator.adminInstruct(ctx.orgId, id, { userId: ctx.userId, name: ctx.name }, { text: body?.text, templateOnly: body?.mode === 'template' });
  }

  /** Ausdrücklicher Versandauftrag für eine erstellte Vorlage (Versenden-Button) — Owner/Admin.
   *  Überführt die Vorlage in den regulären Ablauf (keine Umgehung der Sicherheitsprüfungen). */
  @Post('tickets/:id/drafts/:draftId/send-order')
  async sendTemplateOrder(@Headers('authorization') a: string, @Param('id') id: string, @Param('draftId') draftId: string) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.orchestrator.requestTemplateSend(ctx.orgId, id, draftId, { userId: ctx.userId, name: ctx.name });
  }

  /** §2: Vorlage direkt bearbeiten (Owner/Admin). Neue Version → ERNEUTE Grokbot-Prüfung; bleibt Vorlage
   *  bis zum ausdrücklichen Versandauftrag. Keine Umgehung der Sicherheitsprüfungen. */
  @Post('tickets/:id/drafts/:draftId/edit-template')
  async editTemplate(@Headers('authorization') a: string, @Param('id') id: string, @Param('draftId') draftId: string, @Body() body: { subject?: string; body: string }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    const res = await this.drafts.adminEditTemplate(ctx.orgId, id, draftId, { subject: body?.subject, body: body?.body }, { userId: ctx.userId, name: ctx.name });
    await this.orchestrator.requestTemplateReview(ctx.orgId, id, res.id, { userId: ctx.userId, name: ctx.name });
    return res;
  }

  @Post('staff-requests/:id/answer')
  async answerStaffRequest(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { answer: string }) {
    const ctx = extractAuthContext(a, this.auth);
    // Entscheidungen über zugewiesene Mitarbeiteranfragen dürfen ausschließlich Owner/Admin
    // treffen (bzw. übernehmen). Die Identität stammt allein aus dem authentifizierten
    // Hub-Benutzer — eine Freitextsignatur in der Antwort verleiht keine Berechtigung.
    assertOwnerOrAdmin(ctx.role);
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

  @Get('system-status')
  async systemStatus(@Headers('authorization') a: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.cs.systemStatus(orgId);
  }

  /** §3: kompakte, serverseitig berechnete KI-Aktivitätsübersicht je Bot (keine KI, keine erfundenen Kosten). */
  @Get('metrics')
  async metrics(@Headers('authorization') a: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.cs.csMetrics(orgId);
  }

  /** §1: manuelle Wiederaktivierung — hebt eine vorübergehende Kostenschutz-Weckruf-Sperre je Bot auf. */
  @Post('cost-guard/:role/resume')
  async resumeCostGuard(@Headers('authorization') a: string, @Param('role') role: string) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    if (role !== 'lea' && role !== 'grokbot') throw new BadRequestException('role muss lea oder grokbot sein');
    return this.orchestrator.resumeWakeGuard(ctx.orgId, role, ctx.name);
  }

  /** Pflichtbedingung (manual_check) einer Freigabe bestätigen (Owner/Admin). */
  @Post('approvals/:id/confirm-condition')
  async confirmCondition(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { conditionKey: string; note?: string }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.approvals.confirmCondition(ctx, id, body?.conditionKey, body?.note);
  }

  /** Eingangszeit eines Tickets korrigieren (dokumentiert, entwertet offene Freigaben). */
  @Post('tickets/:id/correct-received-at')
  async correctReceivedAt(@Headers('authorization') a: string, @Param('id') id: string, @Body() body: { receivedAt: string }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.tickets.correctReceivedAt(ctx.orgId, id, body?.receivedAt, { name: ctx.name, userId: ctx.userId });
  }

  // --- Orchestrierung (Hub-Einsicht + simulierte Zeitsteuerung) -------------
  @Get('orchestration/tasks')
  async orchestrationTasks(@Headers('authorization') a: string, @Query('status') status?: string, @Query('targetRole') targetRole?: string, @Query('ticketId') ticketId?: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.orchestrator.list(orgId, { status, targetRole, ticketId });
  }

  @Get('orchestration/stats')
  async orchestrationStats(@Headers('authorization') a: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.orchestrator.stats(orgId);
  }

  @Get('orchestration/conditions')
  async orchestrationConditions(@Headers('authorization') a: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.approvals.listConditions(orgId);
  }

  /**
   * Simulierte zeitgesteuerte Verarbeitung (Punkt 7): rollt fällige Wiedervorlagen
   * weiter und erzeugt – falls fällig – den Tagesbericht. KEIN echter Versand.
   * Nur Owner/Admin; ersetzt vorläufig einen produktiven Scheduler.
   */
  @Post('orchestration/tick')
  async orchestrationTick(@Headers('authorization') a: string) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    const r = await this.scheduler.runTick(ctx.orgId);
    return { ok: true, ...r };
  }

  /**
   * EINMALIGER Webhook-Verbindungstest (Owner/Admin). Liest GROKBOT_WEBHOOK_URL /
   * GROKBOT_WEBHOOK_SECRET aus der Serverumgebung und sendet genau EINEN POST
   * (Bearer, Body {"event":"connection_test"}). Keine Wiederholung, nur https,
   * keine Weiterleitung, kein Secret/keine vollständige URL im Ergebnis. Ändert
   * keine Tickets/Freigaben, aktiviert keine Auftragsauslieferung.
   */
  @Post('webhook-connection-test')
  async webhookConnectionTest(@Headers('authorization') a: string, @Body() body: { target?: 'grokbot' | 'lea' }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    const target = body?.target === 'lea' ? 'lea' : 'grokbot';
    return this.orchestrator.webhookConnectionTest(ctx.orgId, { type: 'human', name: ctx.name ?? ctx.email ?? 'owner' }, target);
  }

  // --- Outlook / Microsoft Graph (nur Owner/Admin) -------------------------
  /** Status der Outlook-Anbindung (nur lesend, keine Geheimnisse). */
  @Get('email-account')
  async emailAccount(@Headers('authorization') a: string) {
    const { orgId } = extractAuthContext(a, this.auth);
    return this.outlook.status(orgId);
  }

  /** Postfach konfigurieren/freischalten (mehrere je Org möglich). Speichert KEINE Zugangsdaten (App-Creds nur aus Env). */
  @Post('email-account')
  async setEmailAccount(@Headers('authorization') a: string, @Body() body: { mailbox?: string; purpose?: string; inboundEnabled?: boolean; ingestAllowlist?: string[] }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.outlook.setAccount(ctx, body ?? {});
  }

  /** Verbindungstest (nur lesend): App-Creds + Postfach-Zugriff, ohne Mails zu laden. Ohne mailbox werden ALLE Postfächer getestet. */
  @Post('email-account/test')
  async testEmailAccount(@Headers('authorization') a: string, @Body() body: { mailbox?: string }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.outlook.testConnection(ctx.orgId, body?.mailbox);
  }

  /** Manueller Posteingang-Abruf (gated: nur Produktiv + freigeschaltet + Not-Aus aus). */
  @Post('email-account/ingest')
  async ingestEmail(@Headers('authorization') a: string) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.outlook.ingestInbox(ctx.orgId);
  }

  /**
   * E-Mail-RÜCKSTAND in einer Charge abarbeiten (Owner/Admin). Verarbeitet ALLE noch offenen
   * (unbeantworteten) Konversationen beider Postfächer, älteste zuerst. Gated: nur Produktiv +
   * Not-Aus aus + freigeschaltetes Postfach; respektiert die Absender-Allowlist (Testschutz).
   * Legt Tickets an, versendet NICHTS (Antworten laufen über die Freigabekontrolle).
   */
  @Post('email-account/ingest-backlog')
  async ingestBacklog(@Headers('authorization') a: string, @Body() body: { maxPerMailbox?: number; sinceDays?: number }) {
    const ctx = extractAuthContext(a, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.outlook.ingestBacklog(ctx.orgId, { maxPerMailbox: body?.maxPerMailbox, sinceDays: body?.sinceDays });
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
