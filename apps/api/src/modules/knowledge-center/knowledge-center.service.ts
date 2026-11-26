import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

/** Aggregierte Kennzahlen + Schnellzugriff fuer die Knowledge-Center-Uebersicht. */
@Injectable()
export class KnowledgeCenterService {
  constructor(private readonly prisma: PrismaService) {}

  async dashboard(orgId: string) {
    const now = new Date();
    const [byStatus, productCount, categoryCount, recent, lastEdited, dueReview] = await Promise.all([
      this.prisma.kcArticle.groupBy({
        by: ['status'],
        where: { orgId },
        _count: { _all: true },
      }),
      this.prisma.kcProduct.count({ where: { orgId, status: 'active' } }),
      this.prisma.kcCategory.count({ where: { orgId, archivedAt: null } }),
      this.prisma.kcArticle.findMany({
        where: { orgId, archivedAt: null },
        orderBy: { updatedAt: 'desc' },
        take: 8,
        select: {
          id: true,
          knowledgeId: true,
          title: true,
          contentType: true,
          status: true,
          updatedAt: true,
        },
      }),
      this.prisma.kcArticle.aggregate({ where: { orgId }, _max: { updatedAt: true } }),
      this.prisma.kcArticle.count({
        where: { orgId, archivedAt: null, nextReviewAt: { not: null, lte: now } },
      }),
    ]);

    const statusMap = new Map(byStatus.map((s) => [s.status, s._count._all]));
    const draft = statusMap.get('draft') ?? 0;
    const active = statusMap.get('active') ?? 0;
    const archived = statusMap.get('archived') ?? 0;

    return {
      counts: {
        articlesTotal: draft + active + archived,
        draft,
        active,
        archived,
        products: productCount,
        categories: categoryCount,
        dueReview,
        documents: 0, // Dokumentenverwaltung folgt in Phase D
      },
      recent,
      lastUpdatedAt: lastEdited._max.updatedAt ?? null,
    };
  }
}
