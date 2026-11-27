import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';
import { CsAuthContext, CsBotContext } from './cs-auth';

@Injectable()
export class CsStaffService {
  constructor(private readonly prisma: PrismaService, private readonly audit: CsAuditService) {}

  /** Lea bereitet eine Mitarbeiteranfrage (Eskalation) vor. Erste Wiedervorlage nach firstReminderHours. */
  async create(bot: CsBotContext, input: { ticketId: string; assignee: string; reason?: string; summary?: string; customerHistory?: string; question?: string; urgency?: string }) {
    if (!['yusuf', 'kris', 'lager'].includes(input.assignee)) throw new BadRequestException('Ungültiger Empfänger');
    const ticket = await this.prisma.csTicket.findFirst({ where: { id: input.ticketId, orgId: bot.orgId } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    const settings = await this.prisma.csSettings.findUnique({ where: { orgId: bot.orgId } });
    const urgent = input.urgency === 'urgent';

    const req = await this.prisma.csStaffRequest.create({
      data: {
        orgId: bot.orgId,
        ticketId: input.ticketId,
        assignee: input.assignee,
        reason: input.reason ?? null,
        summary: input.summary ?? null,
        customerHistory: input.customerHistory ?? null,
        question: input.question ?? null,
        urgency: input.urgency ?? 'normal',
        status: 'open',
      },
    });
    await this.prisma.csTicket.update({ where: { id: input.ticketId }, data: { status: input.assignee === 'kris' ? 'waiting_for_kris' : input.assignee === 'yusuf' ? 'waiting_for_yusuf' : 'in_progress', assignee: input.assignee } });

    // Erste Wiedervorlage: sofort bei dringend, sonst nach firstReminderHours. Doppelte vermeiden.
    const hours = settings?.firstReminderHours ?? 48;
    const dueAt = urgent ? new Date() : new Date(Date.now() + hours * 60 * 60 * 1000);
    await this.prisma.csFollowup.create({ data: { orgId: bot.orgId, ticketId: input.ticketId, staffRequestId: req.id, kind: 'staff_reminder', dueAt, status: 'pending' } });

    await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'staff_request.created', entityType: 'staff_request', entityId: req.id, ticketId: input.ticketId, summary: `${ticket.ticketNo} → ${input.assignee}` });
    return req;
  }

  async listOpen(orgId: string, filter: { assignee?: string; status?: string } = {}) {
    const where: any = { orgId };
    if (filter.assignee) where.assignee = filter.assignee;
    where.status = filter.status ?? 'open';
    return this.prisma.csStaffRequest.findMany({ where, orderBy: [{ urgency: 'desc' }, { createdAt: 'asc' }] });
  }

  /** Mitarbeiter (Hub) beantwortet. Antwort wird dem Ticket zugeordnet, Wiedervorlagen storniert. */
  async answer(ctx: CsAuthContext, id: string, answer: string) {
    const req = await this.prisma.csStaffRequest.findFirst({ where: { id, orgId: ctx.orgId } });
    if (!req) throw new NotFoundException('Mitarbeiteranfrage nicht gefunden');
    if (!answer?.trim()) throw new BadRequestException('Antwort erforderlich');
    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.csStaffRequest.update({ where: { id }, data: { status: 'answered', answer, answeredBy: ctx.name ?? ctx.email, answeredAt: new Date() } });
      await tx.csTicketMessage.create({ data: { orgId: ctx.orgId, ticketId: req.ticketId, direction: 'internal', author: 'staff', subject: `Antwort: ${req.reason ?? 'Mitarbeiteranfrage'}`, body: answer } });
      await tx.csFollowup.updateMany({ where: { orgId: ctx.orgId, staffRequestId: id, status: 'pending' }, data: { status: 'cancelled' } });
      await tx.csTicket.update({ where: { id: req.ticketId }, data: { status: 'in_progress' } });
      return u;
    });
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: 'staff_request.answered', entityType: 'staff_request', entityId: id, ticketId: req.ticketId });
    return updated;
  }

  async listFollowups(orgId: string, filter: { status?: string; dueOnly?: boolean } = {}) {
    const where: any = { orgId };
    if (filter.status) where.status = filter.status;
    if (filter.dueOnly) { where.status = 'pending'; where.dueAt = { lte: new Date() }; }
    return this.prisma.csFollowup.findMany({ where, orderBy: { dueAt: 'asc' }, take: 300 });
  }
}
