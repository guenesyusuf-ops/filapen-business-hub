import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { KcAuthContext } from './kc-auth-context';

export interface KcAuditInput {
  action: string;
  entityType: string;
  entityId?: string | null;
  summary?: string | null;
  metadata?: any;
}

/** Aenderungsprotokoll (Audit) fuer das Knowledge Center. */
@Injectable()
export class KcAuditService {
  constructor(private readonly prisma: PrismaService) {}

  /** Protokolliert eine Aktion. Best-effort — ein Audit-Fehler darf die Aktion nie blockieren. */
  async log(ctx: Pick<KcAuthContext, 'orgId' | 'userId' | 'name'>, input: KcAuditInput) {
    try {
      await this.prisma.kcAuditLog.create({
        data: {
          orgId: ctx.orgId,
          actorType: 'user',
          actorId: ctx.userId ?? null,
          actorName: ctx.name ?? null,
          action: input.action,
          entityType: input.entityType,
          entityId: input.entityId ?? null,
          summary: input.summary ?? null,
          metadata: input.metadata ?? undefined,
        },
      });
    } catch {
      // bewusst verschluckt
    }
  }

  /** Audit-Eintraege filtern (Zeitraum, Aktion, Entitaet). */
  async list(
    orgId: string,
    opts: { entityType?: string; entityId?: string; action?: string; limit?: number } = {},
  ) {
    const where: any = { orgId };
    if (opts.entityType) where.entityType = opts.entityType;
    if (opts.entityId) where.entityId = opts.entityId;
    if (opts.action) where.action = opts.action;
    return this.prisma.kcAuditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Math.min(opts.limit ?? 100, 500),
    });
  }
}
