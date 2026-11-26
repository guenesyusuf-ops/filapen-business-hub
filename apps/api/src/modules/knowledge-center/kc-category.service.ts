import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { KcAuthContext } from './kc-auth-context';
import { KcAuditService } from './kc-audit.service';

export interface CreateCategoryInput {
  name: string;
  parentId?: string | null;
  kind?: string;
  icon?: string | null;
  description?: string | null;
  sortOrder?: number;
}

export interface UpdateCategoryInput {
  name?: string;
  icon?: string | null;
  description?: string | null;
  parentId?: string | null;
  sortOrder?: number;
}

/** Flexible, beliebig tiefe Ordnerstruktur. */
@Injectable()
export class KcCategoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: KcAuditService,
  ) {}

  /** Alle (nicht archivierten) Kategorien der Org, flach — der Baum wird im Frontend gebaut. */
  async list(orgId: string, includeArchived = false) {
    const where: any = { orgId };
    if (!includeArchived) where.archivedAt = null;
    const rows = await this.prisma.kcCategory.findMany({
      where,
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    // Artikelzaehler je Kategorie (nur aktiv/entwurf, nicht archiviert)
    const counts = await this.prisma.kcArticle.groupBy({
      by: ['categoryId'],
      where: { orgId, archivedAt: null },
      _count: { _all: true },
    });
    const countMap = new Map(counts.map((c) => [c.categoryId, c._count._all]));
    return rows.map((r) => ({ ...r, articleCount: countMap.get(r.id) ?? 0 }));
  }

  private async getOwned(orgId: string, id: string) {
    const cat = await this.prisma.kcCategory.findFirst({ where: { id, orgId } });
    if (!cat) throw new NotFoundException('Ordner nicht gefunden');
    return cat;
  }

  /** Verhindert Zyklen: ein Ordner darf nicht unter einen seiner Nachfahren verschoben werden. */
  private async assertNoCycle(orgId: string, id: string, newParentId: string) {
    if (id === newParentId) throw new BadRequestException('Ordner kann nicht sein eigener Elternordner sein');
    let cursor: string | null = newParentId;
    const seen = new Set<string>();
    while (cursor) {
      if (cursor === id) throw new BadRequestException('Ungueltiges Verschieben (Zyklus)');
      if (seen.has(cursor)) break;
      seen.add(cursor);
      const parent: { parentId: string | null } | null = await this.prisma.kcCategory.findFirst({
        where: { id: cursor, orgId },
        select: { parentId: true },
      });
      cursor = parent?.parentId ?? null;
    }
  }

  async create(ctx: KcAuthContext, input: CreateCategoryInput) {
    if (!input.name?.trim()) throw new BadRequestException('Name erforderlich');
    if (input.parentId) await this.getOwned(ctx.orgId, input.parentId);
    const cat = await this.prisma.kcCategory.create({
      data: {
        orgId: ctx.orgId,
        parentId: input.parentId ?? null,
        name: input.name.trim(),
        kind: input.kind ?? 'folder',
        icon: input.icon ?? null,
        description: input.description ?? null,
        sortOrder: input.sortOrder ?? 0,
        createdById: ctx.userId,
        createdByName: ctx.name,
      },
    });
    await this.audit.log(ctx, {
      action: 'category.created',
      entityType: 'category',
      entityId: cat.id,
      summary: cat.name,
    });
    return cat;
  }

  async update(ctx: KcAuthContext, id: string, input: UpdateCategoryInput) {
    await this.getOwned(ctx.orgId, id);
    if (input.parentId !== undefined && input.parentId !== null) {
      await this.getOwned(ctx.orgId, input.parentId);
      await this.assertNoCycle(ctx.orgId, id, input.parentId);
    }
    const cat = await this.prisma.kcCategory.update({
      where: { id },
      data: {
        name: input.name?.trim(),
        icon: input.icon,
        description: input.description,
        parentId: input.parentId,
        sortOrder: input.sortOrder,
      },
    });
    await this.audit.log(ctx, {
      action: 'category.updated',
      entityType: 'category',
      entityId: id,
      summary: cat.name,
    });
    return cat;
  }

  /** Archiviert einen Ordner (nicht loeschen — nachvollziehbar). Artikel bleiben erhalten. */
  async archive(ctx: KcAuthContext, id: string) {
    await this.getOwned(ctx.orgId, id);
    const cat = await this.prisma.kcCategory.update({
      where: { id },
      data: { archivedAt: new Date() },
    });
    await this.audit.log(ctx, {
      action: 'category.archived',
      entityType: 'category',
      entityId: id,
      summary: cat.name,
    });
    return cat;
  }

  async restore(ctx: KcAuthContext, id: string) {
    await this.getOwned(ctx.orgId, id);
    const cat = await this.prisma.kcCategory.update({
      where: { id },
      data: { archivedAt: null },
    });
    await this.audit.log(ctx, {
      action: 'category.restored',
      entityType: 'category',
      entityId: id,
      summary: cat.name,
    });
    return cat;
  }
}
