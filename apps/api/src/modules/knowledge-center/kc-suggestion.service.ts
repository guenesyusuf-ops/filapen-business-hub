import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { KcAuthContext } from './kc-auth-context';
import { KcAuditService } from './kc-audit.service';
import { KcArticleService } from './kc-article.service';

type SuggestionStatus = 'new' | 'reviewing' | 'approved' | 'rejected' | 'deferred' | 'converted';

export interface CreateSuggestionInput {
  title: string;
  problem?: string | null;
  productId?: string | null;
  proposedSolution?: string | null;
  rationale?: string | null;
  source?: string | null;
  linkedArticleId?: string | null;
}

@Injectable()
export class KcSuggestionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: KcAuditService,
    private readonly articles: KcArticleService,
  ) {}

  async list(orgId: string, status?: string) {
    const where: any = { orgId };
    if (status) where.status = status;
    return this.prisma.kcSuggestion.findMany({ where, orderBy: { createdAt: 'desc' }, take: 300 });
  }

  async create(ctx: KcAuthContext, input: CreateSuggestionInput) {
    if (!input.title?.trim()) throw new BadRequestException('Titel erforderlich');
    const row = await this.prisma.kcSuggestion.create({
      data: {
        orgId: ctx.orgId,
        title: input.title.trim(),
        problem: input.problem ?? null,
        productId: input.productId ?? null,
        proposedSolution: input.proposedSolution ?? null,
        rationale: input.rationale ?? null,
        source: input.source ?? null,
        linkedArticleId: input.linkedArticleId ?? null,
        actorType: 'user',
        createdById: ctx.userId,
        createdByName: ctx.name,
      },
    });
    await this.audit.log(ctx, {
      action: 'suggestion.created',
      entityType: 'suggestion',
      entityId: row.id,
      summary: row.title,
    });
    return row;
  }

  async updateStatus(ctx: KcAuthContext, id: string, status: SuggestionStatus) {
    const existing = await this.prisma.kcSuggestion.findFirst({ where: { id, orgId: ctx.orgId } });
    if (!existing) throw new NotFoundException('Vorschlag nicht gefunden');
    const row = await this.prisma.kcSuggestion.update({ where: { id }, data: { status } });
    await this.audit.log(ctx, {
      action: `suggestion.${status}`,
      entityType: 'suggestion',
      entityId: id,
      summary: existing.title,
    });
    return row;
  }

  /** Baut aus einem Vorschlag einen (Entwurfs-)Wissenseintrag. */
  async convertToArticle(
    ctx: KcAuthContext,
    id: string,
    opts: { categoryId?: string | null; contentType?: string } = {},
  ) {
    const s = await this.prisma.kcSuggestion.findFirst({ where: { id, orgId: ctx.orgId } });
    if (!s) throw new NotFoundException('Vorschlag nicht gefunden');

    const parts: string[] = [];
    if (s.problem) parts.push(`## Problemstellung\n\n${s.problem}`);
    if (s.proposedSolution) parts.push(`## Vorgeschlagene Lösung\n\n${s.proposedSolution}`);
    if (s.rationale) parts.push(`## Begründung\n\n${s.rationale}`);
    if (s.source) parts.push(`## Quelle\n\n${s.source}`);
    const markdown = parts.join('\n\n') || '';

    const article = await this.articles.create(ctx, {
      title: s.title,
      contentMarkdown: markdown,
      categoryId: opts.categoryId ?? null,
      contentType: opts.contentType ?? 'rule',
      status: 'draft',
      source: s.source ?? undefined,
    });

    await this.prisma.kcSuggestion.update({
      where: { id },
      data: { status: 'converted', convertedArticleId: article.id },
    });
    await this.audit.log(ctx, {
      action: 'suggestion.converted',
      entityType: 'suggestion',
      entityId: id,
      summary: `${s.title} → ${article.knowledgeId}`,
      metadata: { articleId: article.id },
    });
    return { article, suggestionId: id };
  }
}
