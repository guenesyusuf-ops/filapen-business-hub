import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';

const STATUSES = [
  'new', 'in_progress', 'waiting_for_review', 'revision_required', 'approved',
  'waiting_for_send', 'waiting_for_customer', 'waiting_for_yusuf', 'waiting_for_kris', 'blocked', 'resolved',
];

export interface InboundInput {
  channel?: string;
  customerName?: string;
  customerEmail?: string;
  customerContact?: any;
  orderNumber?: string;
  product?: string;
  subject?: string;
  externalThreadId?: string;
  externalMessageId?: string;
  body?: string;
  attachments?: any;
  receivedAt?: string;
  priority?: string;
  simulated?: boolean;
}

@Injectable()
export class CsTicketService {
  constructor(private readonly prisma: PrismaService, private readonly audit: CsAuditService) {}

  private async nextTicketNo(orgId: string): Promise<string> {
    const count = await this.prisma.csTicket.count({ where: { orgId } });
    let n = count + 1;
    for (let i = 0; i < 50; i++) {
      const candidate = `FT-${String(n).padStart(4, '0')}`;
      const exists = await this.prisma.csTicket.findFirst({ where: { orgId, ticketNo: candidate }, select: { id: true } });
      if (!exists) return candidate;
      n++;
    }
    return `FT-${Date.now()}`;
  }

  private dedupKey(input: InboundInput): string | null {
    const ch = (input.channel || 'email').toLowerCase();
    if (input.externalThreadId) return `${ch}:thread:${input.externalThreadId}`;
    if (input.customerEmail && input.subject) return `${ch}:${input.customerEmail.toLowerCase()}:${input.subject.trim().toLowerCase().slice(0, 200)}`;
    return null;
  }

  /**
   * Erzeugt ein Ticket aus einer eingehenden Nachricht ODER hängt die Nachricht
   * an ein bestehendes Ticket an (Dedup über dedup_key / external_message_id).
   * Verhindert Doppeltickets. Im Einrichtungs-/Testmodus sind Tickets simuliert.
   */
  async createOrAppend(orgId: string, input: InboundInput, actor: { name?: string | null }, forceSimulated: boolean) {
    const dedup = this.dedupKey(input);
    const simulated = forceSimulated ? true : input.simulated ?? true;

    let ticket = dedup ? await this.prisma.csTicket.findFirst({ where: { orgId, dedupKey: dedup } }) : null;
    let created = false;
    if (!ticket) {
      const ticketNo = await this.nextTicketNo(orgId);
      ticket = await this.prisma.csTicket.create({
        data: {
          orgId,
          ticketNo,
          channel: input.channel ?? 'email',
          customerName: input.customerName ?? null,
          customerEmail: input.customerEmail ?? null,
          customerContact: input.customerContact ?? undefined,
          orderNumber: input.orderNumber ?? null,
          product: input.product ?? null,
          subject: input.subject ?? null,
          status: 'new',
          priority: input.priority ?? 'normal',
          externalThreadId: input.externalThreadId ?? null,
          dedupKey: dedup,
          simulated,
          firstMessageAt: input.receivedAt ? new Date(input.receivedAt) : new Date(),
          createdByName: actor.name ?? null,
        },
      });
      created = true;
    }

    // Nachricht anhängen (Dedup über external_message_id).
    if (input.externalMessageId) {
      const dup = await this.prisma.csTicketMessage.findFirst({ where: { orgId, externalMessageId: input.externalMessageId }, select: { id: true } });
      if (dup) {
        await this.audit.log(orgId, { actorType: 'bot', actorName: actor.name, action: 'ticket.message_duplicate_ignored', entityType: 'ticket', entityId: ticket.id, ticketId: ticket.id, summary: ticket.ticketNo });
        return this.get(orgId, ticket.id);
      }
    }
    await this.prisma.csTicketMessage.create({
      data: {
        orgId,
        ticketId: ticket.id,
        direction: 'inbound',
        author: 'customer',
        externalMessageId: input.externalMessageId ?? null,
        subject: input.subject ?? null,
        body: input.body ?? null,
        attachments: input.attachments ?? undefined,
        receivedAt: input.receivedAt ? new Date(input.receivedAt) : new Date(),
      },
    });
    // Neue Kundennachricht → bestehende offene Freigaben dieses Tickets ungültig machen.
    if (!created) {
      await this.prisma.csApproval.updateMany({
        where: { orgId, ticketId: ticket.id, valid: true, usedAt: null },
        data: { valid: false, invalidatedReason: 'new_customer_message' },
      });
    }
    await this.audit.log(orgId, { actorType: 'bot', actorName: actor.name, action: created ? 'ticket.created' : 'ticket.message_appended', entityType: 'ticket', entityId: ticket.id, ticketId: ticket.id, summary: `${ticket.ticketNo} · ${input.subject ?? ''}` });
    return this.get(orgId, ticket.id);
  }

  async list(orgId: string, filter: { status?: string; assignee?: string; q?: string; limit?: number } = {}) {
    const where: any = { orgId };
    if (filter.status) where.status = filter.status;
    if (filter.assignee) where.assignee = filter.assignee;
    if (filter.q?.trim()) {
      const q = filter.q.trim();
      where.OR = [
        { ticketNo: { contains: q, mode: 'insensitive' } },
        { subject: { contains: q, mode: 'insensitive' } },
        { customerName: { contains: q, mode: 'insensitive' } },
        { customerEmail: { contains: q, mode: 'insensitive' } },
        { orderNumber: { contains: q, mode: 'insensitive' } },
      ];
    }
    return this.prisma.csTicket.findMany({ where, orderBy: { updatedAt: 'desc' }, take: Math.min(filter.limit ?? 100, 300) });
  }

  async get(orgId: string, id: string) {
    const ticket = await this.prisma.csTicket.findFirst({ where: { id, orgId } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    const [messages, drafts, approvals, staffRequests, executions] = await Promise.all([
      this.prisma.csTicketMessage.findMany({ where: { ticketId: id, orgId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.csDraft.findMany({ where: { ticketId: id, orgId }, orderBy: [{ draftGroupId: 'asc' }, { versionNum: 'asc' }] }),
      this.prisma.csApproval.findMany({ where: { ticketId: id, orgId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.csStaffRequest.findMany({ where: { ticketId: id, orgId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.csExecution.findMany({ where: { ticketId: id, orgId }, orderBy: { createdAt: 'desc' } }),
    ]);
    return { ...ticket, messages, drafts, approvals, staffRequests, executions };
  }

  async setStatus(orgId: string, id: string, status: string, actor: { name?: string | null; type?: 'user' | 'bot' }) {
    if (!STATUSES.includes(status)) throw new BadRequestException('Ungültiger Ticketstatus');
    const ticket = await this.prisma.csTicket.findFirst({ where: { id, orgId } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    const updated = await this.prisma.csTicket.update({
      where: { id },
      data: { status, resolvedAt: status === 'resolved' ? new Date() : ticket.resolvedAt, assignee: status === 'waiting_for_yusuf' ? 'yusuf' : status === 'waiting_for_kris' ? 'kris' : status === 'waiting_for_review' ? 'grokbot' : ticket.assignee },
    });
    await this.audit.log(orgId, { actorType: actor.type ?? 'bot', actorName: actor.name, action: 'ticket.status_changed', entityType: 'ticket', entityId: id, ticketId: id, summary: `${ticket.ticketNo} → ${status}` });
    return updated;
  }
}
