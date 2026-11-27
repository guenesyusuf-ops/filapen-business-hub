import { Body, Controller, Get, Headers, Param, Post, Query } from '@nestjs/common';
import { CsBotAuthService } from './cs-auth';
import { CsTicketService } from './cs-ticket.service';
import { CsDraftService } from './cs-draft.service';
import { CsApprovalService } from './cs-approval.service';
import { CsStaffService } from './cs-staff.service';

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

  @Post('tickets')
  async createTicket(@Headers('authorization') a: string, @Body() body: any) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'ticket:write');
    // Im Einrichtungs-/Testmodus sind Tickets immer simuliert.
    return this.tickets.createOrAppend(c.orgId, body ?? {}, { name: c.name }, true);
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
  async requestReview(@Headers('authorization') a: string, @Body() body: { ticketId: string }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'review:request');
    return this.tickets.setStatus(c.orgId, body.ticketId, 'waiting_for_review', { name: c.name, type: 'bot' });
  }

  @Post('staff-requests')
  async prepareStaffRequest(@Headers('authorization') a: string, @Body() body: any) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'staff:prepare');
    return this.staff.create(c, body);
  }

  /** Freigegebene Aktion anfordern — läuft durch die serverseitige Freigabekontrolle (Gate). */
  @Post('execute')
  async execute(@Headers('authorization') a: string, @Body() body: { ticketId: string; draftId: string; approvalId?: string; actionType: string; idempotencyKey: string }) {
    const c = await this.ctx(a);
    this.botAuth.assertScope(c, 'action:request');
    return this.approvals.requestExecution(c, body);
  }
}
