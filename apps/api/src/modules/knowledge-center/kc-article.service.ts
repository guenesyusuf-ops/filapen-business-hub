import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { KcAuthContext } from './kc-auth-context';
import { KcAuditService } from './kc-audit.service';

type KcStatus = 'draft' | 'active' | 'archived';

export interface CreateArticleInput {
  title: string;
  contentMarkdown: string;
  categoryId?: string | null;
  contentType?: string;
  status?: KcStatus;
  summary?: string | null;
  language?: string;
  tags?: string[];
  source?: string | null;
  knowledgeId?: string;
  ownerName?: string | null;
  productIds?: string[];
  structured?: any;
  validFrom?: string | null;
  validUntil?: string | null;
  nextReviewAt?: string | null;
}

export interface UpdateArticleInput {
  title?: string;
  contentMarkdown?: string;
  changeReason?: string | null;
  categoryId?: string | null;
  contentType?: string;
  status?: KcStatus;
  summary?: string | null;
  language?: string;
  tags?: string[];
  source?: string | null;
  ownerName?: string | null;
  productIds?: string[];
  structured?: any;
  validFrom?: string | null;
  validUntil?: string | null;
  nextReviewAt?: string | null;
}

export interface ListArticlesFilter {
  status?: string;
  categoryId?: string;
  productId?: string;
  contentType?: string;
  tag?: string;
  q?: string;
  includeArchived?: boolean;
  limit?: number;
}

const toDate = (v?: string | null) => (v ? new Date(v) : null);

@Injectable()
export class KcArticleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: KcAuditService,
    private readonly storage: StorageService,
  ) {}

  /** Eindeutige, lesbare Wissens-ID je Org erzeugen (KC-0001, KC-0002, ...). */
  private async nextKnowledgeId(orgId: string): Promise<string> {
    const count = await this.prisma.kcArticle.count({ where: { orgId } });
    let n = count + 1;
    // Kollisionen (z. B. durch manuell vergebene IDs) ueberspringen.
    for (let i = 0; i < 50; i++) {
      const candidate = `KC-${String(n).padStart(4, '0')}`;
      const exists = await this.prisma.kcArticle.findFirst({
        where: { orgId, knowledgeId: candidate },
        select: { id: true },
      });
      if (!exists) return candidate;
      n++;
    }
    return `KC-${Date.now()}`;
  }

  // --- Dubletten-Erkennung ---------------------------------------------------
  private static readonly STOPWORDS = new Set([
    'und', 'oder', 'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen', 'einem', 'eines',
    'für', 'von', 'mit', 'bei', 'nach', 'ohne', 'auf', 'aus', 'ist', 'sind', 'wird', 'werden', 'nicht',
    'auch', 'noch', 'nur', 'bzw', 'sowie', 'zum', 'zur', 'als', 'wenn', 'bei', 'über', 'unter', 'kc',
    'the', 'and', 'for', 'with', 'von', 'per', 'via', 'bzw.',
  ]);

  private tokenize(s: string | null | undefined): string[] {
    return (s ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9äöüß\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 4 && !KcArticleService.STOPWORDS.has(t));
  }

  private normTitle(s: string | null | undefined): string {
    return (s ?? '').toLowerCase().replace(/[^a-z0-9äöüß]/g, '');
  }

  private jaccard(a: Set<string>, b: Set<string>): number {
    if (a.size === 0 || b.size === 0) return 0;
    let inter = 0;
    for (const t of a) if (b.has(t)) inter++;
    return inter / (a.size + b.size - inter);
  }

  /**
   * Findet inhaltlich ähnliche AKTIVE Einträge zu einem (create-)Vorschlag.
   * Berücksichtigt Titel, Inhalt (über die Kandidatensuche), Tags, Produkt und
   * Kategorie. Liefert eine Warnliste — blockiert niemals und ändert nie Wissen.
   */
  async findSimilar(
    orgId: string,
    input: { title: string; content?: string | null; tags?: string[]; productId?: string | null; categoryId?: string | null },
    opts: { excludeIds?: string[]; limit?: number; threshold?: number } = {},
  ) {
    const threshold = opts.threshold ?? 0.4;
    const limit = opts.limit ?? 5;
    const titleTokens = new Set(this.tokenize(input.title));
    const contentTokens = this.tokenize(input.content).slice(0, 12);
    const tags = (input.tags ?? []).map((t) => t.toLowerCase());
    const keyTerms = [...new Set([...titleTokens, ...contentTokens, ...tags])].slice(0, 12);
    if (keyTerms.length === 0 && !input.productId && !input.categoryId) return [];

    // Kandidaten: aktive Einträge mit Treffer in Titel/Summary/Tags/Inhalt oder gleichem Produkt/Ordner.
    const or: any[] = [];
    for (const term of keyTerms) {
      or.push({ title: { contains: term, mode: 'insensitive' } });
      or.push({ summary: { contains: term, mode: 'insensitive' } });
    }
    if (keyTerms.length) or.push({ tags: { hasSome: keyTerms } });
    if (titleTokens.size) or.push({ versions: { some: { contentMarkdown: { contains: [...titleTokens][0], mode: 'insensitive' } } } });
    if (input.productId) or.push({ products: { some: { productId: input.productId } } });
    if (input.categoryId) or.push({ categoryId: input.categoryId });
    if (or.length === 0) return [];

    const where: Prisma.KcArticleWhereInput = {
      orgId,
      status: 'active',
      archivedAt: null,
      OR: or,
    };
    if (opts.excludeIds?.length) where.id = { notIn: opts.excludeIds };

    const candidates = await this.prisma.kcArticle.findMany({
      where,
      take: 60,
      select: { id: true, knowledgeId: true, title: true, summary: true, tags: true, categoryId: true },
    });

    const normInput = this.normTitle(input.title);
    const scored = candidates.map((c) => {
      const ct = new Set(this.tokenize(c.title));
      const titleScore = this.jaccard(titleTokens, ct);
      const summaryScore = this.jaccard(titleTokens, new Set(this.tokenize(c.summary)));
      const ctags = (c.tags ?? []).map((t) => t.toLowerCase());
      const tagOverlap = tags.length && ctags.length ? ctags.filter((t) => tags.includes(t)).length / Math.max(tags.length, 1) : 0;
      const sameCat = input.categoryId && c.categoryId === input.categoryId ? 1 : 0;
      const identical = this.normTitle(c.title) === normInput && normInput.length > 0;
      const score = Math.min(1, titleScore * 0.6 + summaryScore * 0.2 + tagOverlap * 0.15 + sameCat * 0.1 + (identical ? 0.5 : 0));
      const reasons: string[] = [];
      if (identical) reasons.push('fast identischer Titel');
      else if (titleScore >= 0.3) reasons.push('ähnlicher Titel');
      if (tagOverlap > 0) reasons.push('gemeinsame Tags');
      if (sameCat) reasons.push('gleicher Ordner');
      return { id: c.id, knowledgeId: c.knowledgeId, title: c.title, score: Math.round(score * 100) / 100, identical, reasons };
    });

    return scored
      .filter((s) => s.identical || s.score >= threshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /**
   * Reserviert n eindeutige Wissens-IDs in einem Rutsch (eine DB-Abfrage statt
   * count+Suche pro Eintrag). Für Massen-Importe, damit kein Timeout entsteht.
   */
  async reserveKnowledgeIds(orgId: string, n: number): Promise<string[]> {
    if (n <= 0) return [];
    const existing = await this.prisma.kcArticle.findMany({ where: { orgId }, select: { knowledgeId: true } });
    const taken = new Set(existing.map((e) => e.knowledgeId));
    const ids: string[] = [];
    let num = existing.length + 1;
    while (ids.length < n && num < existing.length + n + 10000) {
      const candidate = `KC-${String(num).padStart(4, '0')}`;
      if (!taken.has(candidate)) {
        ids.push(candidate);
        taken.add(candidate);
      }
      num++;
    }
    // Fallback (sollte nie eintreten): mit Zeitstempel auffuellen.
    while (ids.length < n) ids.push(`KC-${Date.now()}-${ids.length}`);
    return ids;
  }

  async list(orgId: string, filter: ListArticlesFilter = {}) {
    const where: Prisma.KcArticleWhereInput = { orgId };
    if (!filter.includeArchived) where.archivedAt = null;
    if (filter.status) where.status = filter.status as any;
    if (filter.categoryId) where.categoryId = filter.categoryId;
    if (filter.contentType) where.contentType = filter.contentType as any;
    if (filter.tag) where.tags = { has: filter.tag };
    if (filter.productId) where.products = { some: { productId: filter.productId } };
    if (filter.q?.trim()) {
      const q = filter.q.trim();
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { summary: { contains: q, mode: 'insensitive' } },
        { knowledgeId: { contains: q, mode: 'insensitive' } },
        { tags: { has: q } },
        { versions: { some: { contentMarkdown: { contains: q, mode: 'insensitive' } } } },
      ];
    }
    return this.prisma.kcArticle.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }],
      take: Math.min(filter.limit ?? 200, 500),
      select: {
        id: true,
        knowledgeId: true,
        title: true,
        summary: true,
        contentType: true,
        status: true,
        language: true,
        tags: true,
        categoryId: true,
        authorName: true,
        ownerName: true,
        updatedAt: true,
        createdAt: true,
      },
    });
  }

  private async getOwned(orgId: string, id: string) {
    const article = await this.prisma.kcArticle.findFirst({ where: { id, orgId } });
    if (!article) throw new NotFoundException('Wissenseintrag nicht gefunden');
    return article;
  }

  /** Vollansicht inkl. aktuellem Inhalt, Versions-Historie (Meta) und Produkt-Verknuepfungen. */
  async get(orgId: string, id: string) {
    const article = await this.getOwned(orgId, id);
    const [current, versions, links] = await Promise.all([
      article.currentVersionId
        ? this.prisma.kcArticleVersion.findFirst({ where: { id: article.currentVersionId, orgId } })
        : null,
      this.prisma.kcArticleVersion.findMany({
        where: { articleId: id, orgId },
        orderBy: { versionNum: 'desc' },
        select: {
          id: true,
          versionNum: true,
          title: true,
          changeReason: true,
          createdByName: true,
          createdAt: true,
        },
      }),
      this.prisma.kcArticleProduct.findMany({ where: { articleId: id, orgId }, select: { productId: true } }),
    ]);
    return {
      ...article,
      content: current?.contentMarkdown ?? '',
      structured: current?.structured ?? null,
      versions,
      productIds: links.map((l) => l.productId),
    };
  }

  async create(ctx: KcAuthContext, input: CreateArticleInput) {
    if (!input.title?.trim()) throw new BadRequestException('Titel erforderlich');
    if (input.categoryId) {
      const cat = await this.prisma.kcCategory.findFirst({ where: { id: input.categoryId, orgId: ctx.orgId } });
      if (!cat) throw new BadRequestException('Ordner nicht gefunden');
    }
    const knowledgeId = input.knowledgeId?.trim() || (await this.nextKnowledgeId(ctx.orgId));

    const result = await this.prisma.$transaction(async (tx) => {
      const article = await tx.kcArticle.create({
        data: {
          orgId: ctx.orgId,
          categoryId: input.categoryId ?? null,
          knowledgeId,
          title: input.title.trim(),
          summary: input.summary ?? null,
          contentType: (input.contentType as any) ?? 'article',
          status: (input.status as any) ?? 'draft',
          language: input.language ?? 'de-DE',
          tags: input.tags ?? [],
          source: input.source ?? null,
          authorId: ctx.userId,
          authorName: ctx.name,
          ownerName: input.ownerName ?? ctx.name,
          validFrom: toDate(input.validFrom),
          validUntil: toDate(input.validUntil),
          nextReviewAt: toDate(input.nextReviewAt),
        },
      });
      const version = await tx.kcArticleVersion.create({
        data: {
          orgId: ctx.orgId,
          articleId: article.id,
          versionNum: 1,
          title: article.title,
          contentMarkdown: input.contentMarkdown ?? '',
          structured: input.structured ?? undefined,
          changeReason: 'Erstellt',
          createdById: ctx.userId,
          createdByName: ctx.name,
        },
      });
      await tx.kcArticle.update({ where: { id: article.id }, data: { currentVersionId: version.id } });
      if (input.productIds?.length) {
        await tx.kcArticleProduct.createMany({
          data: input.productIds.map((pid) => ({ orgId: ctx.orgId, articleId: article.id, productId: pid })),
          skipDuplicates: true,
        });
      }
      return { ...article, currentVersionId: version.id };
    });

    await this.audit.log(ctx, {
      action: 'article.created',
      entityType: 'article',
      entityId: result.id,
      summary: `${knowledgeId} · ${result.title}`,
    });
    return this.get(ctx.orgId, result.id);
  }

  async update(ctx: KcAuthContext, id: string, input: UpdateArticleInput) {
    const article = await this.getOwned(ctx.orgId, id);
    if (input.categoryId) {
      const cat = await this.prisma.kcCategory.findFirst({ where: { id: input.categoryId, orgId: ctx.orgId } });
      if (!cat) throw new BadRequestException('Ordner nicht gefunden');
    }

    // Aktuellen Inhalt laden, um zu entscheiden, ob eine neue Version noetig ist.
    const current = article.currentVersionId
      ? await this.prisma.kcArticleVersion.findFirst({ where: { id: article.currentVersionId, orgId: ctx.orgId } })
      : null;
    const newTitle = input.title?.trim() ?? article.title;
    const contentChanged =
      input.contentMarkdown !== undefined && input.contentMarkdown !== (current?.contentMarkdown ?? '');
    const titleChanged = input.title !== undefined && newTitle !== (current?.title ?? article.title);
    const structuredChanged = input.structured !== undefined;

    await this.prisma.$transaction(async (tx) => {
      // Neue (unveraenderliche) Version nur bei Inhalts-/Titel-/Struktur-Aenderung.
      let newVersionId = article.currentVersionId;
      if (contentChanged || titleChanged || structuredChanged) {
        const max = await tx.kcArticleVersion.aggregate({
          where: { articleId: id },
          _max: { versionNum: true },
        });
        const nextNum = (max._max.versionNum ?? 0) + 1;
        const version = await tx.kcArticleVersion.create({
          data: {
            orgId: ctx.orgId,
            articleId: id,
            versionNum: nextNum,
            title: newTitle,
            contentMarkdown:
              input.contentMarkdown !== undefined ? input.contentMarkdown : current?.contentMarkdown ?? '',
            structured: structuredChanged ? input.structured ?? undefined : current?.structured ?? undefined,
            changeReason: input.changeReason ?? 'Bearbeitet',
            createdById: ctx.userId,
            createdByName: ctx.name,
          },
        });
        newVersionId = version.id;
      }

      await tx.kcArticle.update({
        where: { id },
        data: {
          title: input.title !== undefined ? newTitle : undefined,
          summary: input.summary,
          categoryId: input.categoryId,
          contentType: input.contentType as any,
          status: input.status as any,
          language: input.language,
          tags: input.tags,
          source: input.source,
          ownerName: input.ownerName,
          currentVersionId: newVersionId,
          validFrom: input.validFrom !== undefined ? toDate(input.validFrom) : undefined,
          validUntil: input.validUntil !== undefined ? toDate(input.validUntil) : undefined,
          nextReviewAt: input.nextReviewAt !== undefined ? toDate(input.nextReviewAt) : undefined,
        },
      });

      // Produkt-Verknuepfungen abgleichen, falls uebergeben.
      if (input.productIds !== undefined) {
        await tx.kcArticleProduct.deleteMany({ where: { articleId: id, orgId: ctx.orgId } });
        if (input.productIds.length) {
          await tx.kcArticleProduct.createMany({
            data: input.productIds.map((pid) => ({ orgId: ctx.orgId, articleId: id, productId: pid })),
            skipDuplicates: true,
          });
        }
      }
    });

    await this.audit.log(ctx, {
      action: 'article.updated',
      entityType: 'article',
      entityId: id,
      summary: `${article.knowledgeId} · ${newTitle}`,
      metadata: { newVersion: contentChanged || titleChanged || structuredChanged },
    });
    return this.get(ctx.orgId, id);
  }

  /** Status setzen (draft | active | archived). */
  async setStatus(ctx: KcAuthContext, id: string, status: KcStatus) {
    const article = await this.getOwned(ctx.orgId, id);
    const updated = await this.prisma.kcArticle.update({
      where: { id },
      data: { status, archivedAt: status === 'archived' ? new Date() : null },
    });
    await this.audit.log(ctx, {
      action: `article.${status}`,
      entityType: 'article',
      entityId: id,
      summary: `${article.knowledgeId} · ${article.title}`,
    });
    return updated;
  }

  /** Mehrere Eintraege gleichzeitig auf einen Status setzen (Sammelaktion). */
  async bulkSetStatus(ctx: KcAuthContext, ids: string[], status: KcStatus) {
    const clean = (ids ?? []).filter((x) => typeof x === 'string' && x.length > 0).slice(0, 500);
    if (clean.length === 0) throw new BadRequestException('Keine Eintraege ausgewaehlt');
    if (!['draft', 'active', 'archived'].includes(status)) throw new BadRequestException('Ungueltiger Status');
    const res = await this.prisma.kcArticle.updateMany({
      where: { id: { in: clean }, orgId: ctx.orgId },
      data: { status, archivedAt: status === 'archived' ? new Date() : null },
    });
    await this.audit.log(ctx, {
      action: `article.bulk_${status}`,
      entityType: 'article',
      summary: `${res.count} Eintraege → ${status}`,
      metadata: { count: res.count, status },
    });
    return { updated: res.count };
  }

  /**
   * Löscht einen Wissenseintrag endgültig. Versionen, Produkt-Verknüpfungen und
   * Anhang-Datensätze verschwinden per DB-Cascade; die zugehörigen R2-Objekte
   * räumen wir zusätzlich auf (kein automatisches Cascade im Objektspeicher).
   */
  async delete(ctx: KcAuthContext, id: string) {
    const article = await this.getOwned(ctx.orgId, id);
    const atts = await this.prisma.kcAttachment.findMany({
      where: { articleId: id, orgId: ctx.orgId },
      select: { storageKey: true },
    });
    await this.prisma.kcArticle.delete({ where: { id } });
    for (const a of atts) {
      try {
        await this.storage.delete(a.storageKey);
      } catch {
        /* Datei evtl. schon weg — Löschen des Eintrags soll nicht scheitern */
      }
    }
    await this.audit.log(ctx, {
      action: 'article.deleted',
      entityType: 'article',
      entityId: id,
      summary: `${article.knowledgeId} · ${article.title}`,
    });
    return { ok: true, deleted: 1 };
  }

  /** Mehrere Einträge endgültig löschen (Sammelaktion). */
  async bulkDelete(ctx: KcAuthContext, ids: string[]) {
    const clean = (ids ?? []).filter((x) => typeof x === 'string' && x.length > 0).slice(0, 500);
    if (clean.length === 0) throw new BadRequestException('Keine Eintraege ausgewaehlt');
    // Nur Einträge der eigenen Org berücksichtigen.
    const owned = await this.prisma.kcArticle.findMany({
      where: { id: { in: clean }, orgId: ctx.orgId },
      select: { id: true },
    });
    const ownedIds = owned.map((o) => o.id);
    if (ownedIds.length === 0) return { deleted: 0 };
    const atts = await this.prisma.kcAttachment.findMany({
      where: { articleId: { in: ownedIds }, orgId: ctx.orgId },
      select: { storageKey: true },
    });
    const res = await this.prisma.kcArticle.deleteMany({ where: { id: { in: ownedIds }, orgId: ctx.orgId } });
    for (const a of atts) {
      try {
        await this.storage.delete(a.storageKey);
      } catch {
        /* siehe delete() */
      }
    }
    await this.audit.log(ctx, {
      action: 'article.bulk_deleted',
      entityType: 'article',
      summary: `${res.count} Eintraege geloescht`,
      metadata: { count: res.count },
    });
    return { deleted: res.count };
  }

  async listVersions(orgId: string, articleId: string) {
    await this.getOwned(orgId, articleId);
    return this.prisma.kcArticleVersion.findMany({
      where: { articleId, orgId },
      orderBy: { versionNum: 'desc' },
    });
  }

  async getVersion(orgId: string, versionId: string) {
    const v = await this.prisma.kcArticleVersion.findFirst({ where: { id: versionId, orgId } });
    if (!v) throw new NotFoundException('Version nicht gefunden');
    return v;
  }

  /**
   * Stellt eine fruehere Version als NEUE Version wieder her — ohne die Historie
   * zu ueberschreiben oder zu loeschen.
   */
  async restoreVersion(ctx: KcAuthContext, articleId: string, versionId: string) {
    const article = await this.getOwned(ctx.orgId, articleId);
    const old = await this.prisma.kcArticleVersion.findFirst({
      where: { id: versionId, orgId: ctx.orgId, articleId },
    });
    if (!old) throw new NotFoundException('Version nicht gefunden');

    await this.prisma.$transaction(async (tx) => {
      const max = await tx.kcArticleVersion.aggregate({
        where: { articleId },
        _max: { versionNum: true },
      });
      const version = await tx.kcArticleVersion.create({
        data: {
          orgId: ctx.orgId,
          articleId,
          versionNum: (max._max.versionNum ?? 0) + 1,
          title: old.title,
          contentMarkdown: old.contentMarkdown,
          structured: old.structured ?? undefined,
          changeReason: `Wiederhergestellt aus Version ${old.versionNum}`,
          createdById: ctx.userId,
          createdByName: ctx.name,
        },
      });
      await tx.kcArticle.update({
        where: { id: articleId },
        data: { title: old.title, currentVersionId: version.id },
      });
    });

    await this.audit.log(ctx, {
      action: 'article.version_restored',
      entityType: 'article',
      entityId: articleId,
      summary: `${article.knowledgeId} · aus Version ${old.versionNum}`,
    });
    return this.get(ctx.orgId, articleId);
  }
}
