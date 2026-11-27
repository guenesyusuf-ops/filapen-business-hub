import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export interface CsAuditInput {
  actorType?: 'user' | 'bot' | 'system';
  actorId?: string | null;
  actorName?: string | null;
  action: string;
  entityType?: string;
  entityId?: string | null;
  ticketId?: string | null;
  summary?: string | null;
  metadata?: any;
}

@Injectable()
export class CsAuditService {
  constructor(private readonly prisma: PrismaService) {}

  /** Best-effort-Protokoll (soll die eigentliche Aktion nie blockieren). */
  async log(orgId: string, input: CsAuditInput) {
    try {
      await this.prisma.csAuditLog.create({
        data: {
          orgId,
          actorType: input.actorType ?? 'system',
          actorId: input.actorId ?? null,
          actorName: input.actorName ?? null,
          action: input.action,
          entityType: input.entityType ?? null,
          entityId: input.entityId ?? null,
          ticketId: input.ticketId ?? null,
          summary: input.summary ?? null,
          metadata: input.metadata ?? undefined,
        },
      });
    } catch {
      /* ignore */
    }
  }

  async list(orgId: string, filter: { ticketId?: string; action?: string; actorType?: string; actorName?: string; limit?: number } = {}) {
    const where: any = { orgId };
    if (filter.ticketId) where.ticketId = filter.ticketId;
    if (filter.action) where.action = { contains: filter.action, mode: 'insensitive' };
    if (filter.actorType) where.actorType = filter.actorType;
    if (filter.actorName) where.actorName = filter.actorName;
    return this.prisma.csAuditLog.findMany({ where, orderBy: { createdAt: 'desc' }, take: Math.min(filter.limit ?? 200, 500) });
  }
}
