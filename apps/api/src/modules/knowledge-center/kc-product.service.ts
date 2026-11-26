import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { KcAuthContext } from './kc-auth-context';
import { KcAuditService } from './kc-audit.service';
import { KcArticleService } from './kc-article.service';

/** Standard-Wissensbereiche jeder Produktakte (Reihenfolge = Anzeige). */
export const KC_PRODUCT_SECTIONS: Array<{ title: string; contentType: string }> = [
  { title: 'Produktinformationen', contentType: 'product_info' },
  { title: 'Bedienung', contentType: 'guide' },
  { title: 'Haeufige Fragen', contentType: 'faq' },
  { title: 'Fehlerdiagnose', contentType: 'troubleshooting' },
  { title: 'Problemloesungen', contentType: 'troubleshooting' },
  { title: 'Ersatzprodukte', contentType: 'replacement' },
  { title: 'Kulanz & Garantie', contentType: 'article' },
  { title: 'Eskalationsregeln', contentType: 'rule' },
  { title: 'Antwortbeispiele', contentType: 'answer_example' },
];

export interface CreateProductInput {
  name: string;
  sku?: string | null;
  productId?: string | null;
  imageUrl?: string | null;
  responsibleName?: string | null;
  metadata?: any;
  createStandardSections?: boolean; // default true
}

export interface UpdateProductInput {
  name?: string;
  sku?: string | null;
  imageUrl?: string | null;
  responsibleName?: string | null;
  metadata?: any;
  lastReviewedAt?: string | null;
}

@Injectable()
export class KcProductService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: KcAuditService,
    private readonly articles: KcArticleService,
  ) {}

  /** System-Wurzelordner "Produkte" sicherstellen (idempotent). */
  private async ensureProductsRoot(ctx: KcAuthContext): Promise<string> {
    const existing = await this.prisma.kcCategory.findFirst({
      where: { orgId: ctx.orgId, kind: 'system', name: 'Produkte', parentId: null },
    });
    if (existing) return existing.id;
    const root = await this.prisma.kcCategory.create({
      data: {
        orgId: ctx.orgId,
        name: 'Produkte',
        kind: 'system',
        icon: 'package',
        sortOrder: 30,
        createdById: ctx.userId,
        createdByName: ctx.name,
      },
    });
    return root.id;
  }

  async list(orgId: string, includeArchived = false) {
    const where: any = { orgId };
    if (!includeArchived) where.status = 'active';
    return this.prisma.kcProduct.findMany({
      where,
      orderBy: [{ name: 'asc' }],
    });
  }

  private async getOwned(orgId: string, id: string) {
    const p = await this.prisma.kcProduct.findFirst({ where: { id, orgId } });
    if (!p) throw new NotFoundException('Produktakte nicht gefunden');
    return p;
  }

  /** Produktakte inkl. Ordner, Artikeln und Vollstaendigkeits-Checkliste. */
  async get(orgId: string, id: string) {
    const product = await this.getOwned(orgId, id);
    const articles = product.categoryId
      ? await this.prisma.kcArticle.findMany({
          where: { orgId, categoryId: product.categoryId, archivedAt: null },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
          select: {
            id: true,
            knowledgeId: true,
            title: true,
            contentType: true,
            status: true,
            updatedAt: true,
          },
        })
      : [];

    // Vollstaendigkeit: je Standardbereich den besten vorhandenen Status ermitteln.
    const checklist = KC_PRODUCT_SECTIONS.map((section) => {
      const matches = articles.filter((a) => a.contentType === section.contentType);
      let state: 'missing' | 'draft' | 'active' = 'missing';
      if (matches.some((m) => m.status === 'active')) state = 'active';
      else if (matches.length > 0) state = 'draft';
      return { title: section.title, contentType: section.contentType, state };
    });
    const activeCount = checklist.filter((c) => c.state === 'active').length;
    const completeness = Math.round((activeCount / KC_PRODUCT_SECTIONS.length) * 100);

    return { ...product, articles, checklist, completeness };
  }

  async create(ctx: KcAuthContext, input: CreateProductInput) {
    if (!input.name?.trim()) throw new BadRequestException('Produktname erforderlich');
    const rootId = await this.ensureProductsRoot(ctx);

    const product = await this.prisma.kcProduct.create({
      data: {
        orgId: ctx.orgId,
        name: input.name.trim(),
        sku: input.sku ?? null,
        productId: input.productId ?? null,
        imageUrl: input.imageUrl ?? null,
        responsibleName: input.responsibleName ?? null,
        metadata: input.metadata ?? undefined,
        createdById: ctx.userId,
        createdByName: ctx.name,
      },
    });

    // Eigener Produktordner unter "Produkte".
    const category = await this.prisma.kcCategory.create({
      data: {
        orgId: ctx.orgId,
        parentId: rootId,
        name: product.name,
        kind: 'product',
        icon: 'box',
        productId: product.id,
        createdById: ctx.userId,
        createdByName: ctx.name,
      },
    });
    const updated = await this.prisma.kcProduct.update({
      where: { id: product.id },
      data: { categoryId: category.id },
    });

    // Standard-Wissensbereiche als Entwuerfe anlegen (optional, default an).
    if (input.createStandardSections !== false) {
      for (const section of KC_PRODUCT_SECTIONS) {
        await this.articles.create(ctx, {
          title: `${product.name} — ${section.title}`,
          contentMarkdown: '',
          categoryId: category.id,
          contentType: section.contentType,
          status: 'draft',
          productIds: [product.id],
        });
      }
    }

    await this.audit.log(ctx, {
      action: 'product.created',
      entityType: 'product',
      entityId: product.id,
      summary: product.name,
    });
    return this.get(ctx.orgId, updated.id);
  }

  async update(ctx: KcAuthContext, id: string, input: UpdateProductInput) {
    const product = await this.getOwned(ctx.orgId, id);
    const updated = await this.prisma.kcProduct.update({
      where: { id },
      data: {
        name: input.name?.trim(),
        sku: input.sku,
        imageUrl: input.imageUrl,
        responsibleName: input.responsibleName,
        metadata: input.metadata,
        lastReviewedAt: input.lastReviewedAt ? new Date(input.lastReviewedAt) : undefined,
      },
    });
    // Ordnername mit Produktname synchron halten.
    if (input.name && product.categoryId) {
      await this.prisma.kcCategory.update({
        where: { id: product.categoryId },
        data: { name: input.name.trim() },
      });
    }
    await this.audit.log(ctx, {
      action: 'product.updated',
      entityType: 'product',
      entityId: id,
      summary: updated.name,
    });
    return this.get(ctx.orgId, id);
  }

  async archive(ctx: KcAuthContext, id: string) {
    const product = await this.getOwned(ctx.orgId, id);
    const updated = await this.prisma.kcProduct.update({
      where: { id },
      data: { status: 'archived', archivedAt: new Date() },
    });
    await this.audit.log(ctx, {
      action: 'product.archived',
      entityType: 'product',
      entityId: id,
      summary: product.name,
    });
    return updated;
  }
}
