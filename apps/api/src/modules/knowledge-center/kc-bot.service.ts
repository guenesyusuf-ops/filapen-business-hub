import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { KcAuthContext } from './kc-auth-context';
import { KcAuditService } from './kc-audit.service';
import { KcBotAuthService, KcBotContext } from './kc-bot-auth.service';

const VALID_SCOPES = new Set(['read', 'suggest']);

@Injectable()
export class KcBotService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: KcAuditService,
    private readonly botAuth: KcBotAuthService,
  ) {}

  // =========================================================================
  // Admin: Verwaltung der Bot-Zugaenge (nur Owner/Admin — im Controller geprueft)
  // =========================================================================

  async listCredentials(orgId: string) {
    const rows = await this.prisma.kcBotCredential.findMany({ where: { orgId }, orderBy: { createdAt: 'desc' } });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      tokenPrefix: r.tokenPrefix,
      scopes: r.scopes,
      active: r.active && !r.revokedAt,
      expiresAt: r.expiresAt,
      lastUsedAt: r.lastUsedAt,
      revokedAt: r.revokedAt,
      createdByName: r.createdByName,
      createdAt: r.createdAt,
    }));
  }

  async createCredential(
    ctx: KcAuthContext,
    input: { name: string; scopes?: string[]; expiresInDays?: number | null },
  ) {
    if (!input.name?.trim()) throw new BadRequestException('Name erforderlich');
    const scopes = (input.scopes ?? ['read']).filter((s) => VALID_SCOPES.has(s));
    if (scopes.length === 0) scopes.push('read');
    const { token, hash, prefix } = this.botAuth.generateToken();
    const expiresAt =
      input.expiresInDays && input.expiresInDays > 0
        ? new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000)
        : null;

    const cred = await this.prisma.kcBotCredential.create({
      data: {
        orgId: ctx.orgId,
        name: input.name.trim(),
        tokenHash: hash,
        tokenPrefix: prefix,
        scopes,
        expiresAt,
        createdById: ctx.userId,
        createdByName: ctx.name,
      },
    });
    await this.audit.log(ctx, {
      action: 'bot.credential_created',
      entityType: 'bot_credential',
      entityId: cred.id,
      summary: `${cred.name} (${scopes.join(', ')})`,
    });
    // Klartext-Token NUR hier zurueckgeben.
    return {
      token,
      credential: { id: cred.id, name: cred.name, tokenPrefix: cred.tokenPrefix, scopes: cred.scopes, expiresAt: cred.expiresAt },
    };
  }

  async revokeCredential(ctx: KcAuthContext, id: string) {
    const cred = await this.prisma.kcBotCredential.findFirst({ where: { id, orgId: ctx.orgId } });
    if (!cred) throw new NotFoundException('Bot-Zugang nicht gefunden');
    await this.prisma.kcBotCredential.update({ where: { id }, data: { active: false, revokedAt: new Date() } });
    await this.audit.log(ctx, {
      action: 'bot.credential_revoked',
      entityType: 'bot_credential',
      entityId: id,
      summary: cred.name,
    });
    return { ok: true };
  }

  // =========================================================================
  // Bot-seitig: liefert ausschliesslich AKTIVES, gueltiges Wissen
  // =========================================================================

  /** Where-Filter fuer aktive, aktuell gueltige Eintraege. */
  private activeWhere(orgId: string) {
    const now = new Date();
    return {
      orgId,
      status: 'active' as const,
      archivedAt: null,
      OR: [{ validUntil: null }, { validUntil: { gte: now } }],
    };
  }

  async release(orgId: string) {
    const [count, last] = await Promise.all([
      this.prisma.kcArticle.count({ where: this.activeWhere(orgId) }),
      this.prisma.kcArticle.aggregate({ where: { orgId, status: 'active' }, _max: { updatedAt: true } }),
    ]);
    return { knowledgeBaseId: orgId, activeCount: count, lastUpdatedAt: last._max.updatedAt ?? null };
  }

  async listCategories(orgId: string) {
    return this.prisma.kcCategory.findMany({
      where: { orgId, archivedAt: null },
      select: { id: true, parentId: true, name: true, kind: true },
      orderBy: { name: 'asc' },
    });
  }

  async listProducts(orgId: string) {
    return this.prisma.kcProduct.findMany({
      where: { orgId, status: 'active' },
      select: { id: true, name: true, sku: true, categoryId: true },
      orderBy: { name: 'asc' },
    });
  }

  async listEntries(orgId: string, opts: { q?: string; productId?: string; type?: string }) {
    const where: any = this.activeWhere(orgId);
    if (opts.type) where.contentType = opts.type;
    if (opts.productId) where.products = { some: { productId: opts.productId } };
    if (opts.q?.trim()) {
      const q = opts.q.trim();
      where.AND = [
        {
          OR: [
            { title: { contains: q, mode: 'insensitive' } },
            { summary: { contains: q, mode: 'insensitive' } },
            { knowledgeId: { contains: q, mode: 'insensitive' } },
            { tags: { has: q } },
            { versions: { some: { contentMarkdown: { contains: q, mode: 'insensitive' } } } },
          ],
        },
      ];
    }
    return this.prisma.kcArticle.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      take: 100,
      select: {
        id: true,
        knowledgeId: true,
        title: true,
        summary: true,
        contentType: true,
        language: true,
        tags: true,
        updatedAt: true,
      },
    });
  }

  async getEntry(orgId: string, id: string) {
    const article = await this.prisma.kcArticle.findFirst({ where: { ...this.activeWhere(orgId), id } });
    if (!article) throw new NotFoundException('Eintrag nicht gefunden oder nicht freigegeben');
    const version = article.currentVersionId
      ? await this.prisma.kcArticleVersion.findFirst({ where: { id: article.currentVersionId, orgId } })
      : null;
    return {
      id: article.id,
      knowledgeId: article.knowledgeId,
      title: article.title,
      summary: article.summary,
      contentType: article.contentType,
      language: article.language,
      tags: article.tags,
      content: version?.contentMarkdown ?? '',
      structured: version?.structured ?? null,
      updatedAt: article.updatedAt,
    };
  }

  async getProduct(orgId: string, id: string) {
    const product = await this.prisma.kcProduct.findFirst({ where: { id, orgId, status: 'active' } });
    if (!product) throw new NotFoundException('Produkt nicht gefunden');
    const articles = product.categoryId
      ? await this.prisma.kcArticle.findMany({
          where: { ...this.activeWhere(orgId), categoryId: product.categoryId },
          select: { id: true, knowledgeId: true, title: true, contentType: true },
        })
      : [];
    return { id: product.id, name: product.name, sku: product.sku, articles };
  }

  /** Grokbot kann Vorschlaege einreichen (Scope 'suggest'). Niemals Freigabe. */
  async submitSuggestion(
    bot: KcBotContext,
    input: { title: string; problem?: string; proposedSolution?: string; rationale?: string; productId?: string },
  ) {
    if (!input.title?.trim()) throw new BadRequestException('Titel erforderlich');
    const row = await this.prisma.kcSuggestion.create({
      data: {
        orgId: bot.orgId,
        title: input.title.trim(),
        problem: input.problem ?? null,
        proposedSolution: input.proposedSolution ?? null,
        rationale: input.rationale ?? null,
        productId: input.productId ?? null,
        actorType: 'bot',
        createdByName: bot.name,
      },
    });
    await this.prisma.kcAuditLog
      .create({
        data: {
          orgId: bot.orgId,
          actorType: 'bot',
          actorName: bot.name,
          action: 'suggestion.created',
          entityType: 'suggestion',
          entityId: row.id,
          summary: row.title,
        },
      })
      .catch(() => undefined);
    return { id: row.id, status: row.status };
  }
}
