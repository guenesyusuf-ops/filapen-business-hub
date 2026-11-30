import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { KcAuthContext } from './kc-auth-context';
import { KcAuditService } from './kc-audit.service';
import { KcBotAuthService, KcBotContext } from './kc-bot-auth.service';
import { KcArticleService } from './kc-article.service';
import { computeKcReleaseSignature } from './kc-release.util';

const VALID_SCOPES = new Set(['read', 'suggest']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const contentChecksum = (s: string | null | undefined) => createHash('sha256').update((s ?? '').replace(/\r\n/g, '\n'), 'utf8').digest('hex');

@Injectable()
export class KcBotService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: KcAuditService,
    private readonly botAuth: KcBotAuthService,
    private readonly articles: KcArticleService,
  ) {}

  // =========================================================================
  // Admin: Verwaltung der Bot-Zugaenge (nur Owner/Admin — im Controller geprueft)
  // =========================================================================

  async listCredentials(orgId: string) {
    const rows = await this.prisma.kcBotCredential.findMany({ where: { orgId }, orderBy: { createdAt: 'desc' } });
    const now = Date.now();
    return rows.map((r) => {
      const expired = !!r.expiresAt && r.expiresAt.getTime() < now;
      const active = r.active && !r.revokedAt && !expired;
      const status: 'active' | 'revoked' | 'expired' = r.revokedAt || !r.active ? 'revoked' : expired ? 'expired' : 'active';
      return {
        id: r.id,
        name: r.name,
        tokenPrefix: r.tokenPrefix,
        scopes: r.scopes,
        active,
        status,
        expiresAt: r.expiresAt,
        lastUsedAt: r.lastUsedAt,
        requestCount: r.requestCount,
        lastError: r.lastError,
        lastErrorAt: r.lastErrorAt,
        revokedAt: r.revokedAt,
        createdByName: r.createdByName,
        createdAt: r.createdAt,
      };
    });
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

  /** Verbindungs-/Token-Check: Bot-Identitaet + Kurzstatus der Wissensbasis. */
  async ping(ctx: KcBotContext) {
    const rel = await this.release(ctx.orgId);
    return { ok: true, bot: { name: ctx.name, scopes: ctx.scopes }, ...rel };
  }

  /**
   * Vollständige, deterministische Release-Signatur über ALLE aktiven Einträge
   * (knowledgeId + aktuelle Version + Inhaltsprüfsumme), ohne Mengenbegrenzung,
   * plus dauerhaft monoton steigende Revision (persistenter DB-Zähler).
   *
   * Günstiger Fingerprint (Anzahl + max. updatedAt) vermeidet die teure
   * Voll-Neuberechnung, solange sich nichts geändert hat. Die Revision steigt
   * ausschließlich, wenn sich die Inhalts-Signatur tatsächlich ändert — auch
   * Archivieren/Wiederherstellen/Zurücksetzen ändert sie (und entwertet damit
   * zuverlässig alte Freigaben, die auf der alten Signatur beruhten).
   */
  async releaseSignature(orgId: string): Promise<{ signature: string; revision: number; entryCount: number; lastUpdatedAt: Date | null }> {
    const existing = await this.prisma.kcReleaseCounter.findUnique({ where: { orgId } });
    // Günstiger Fingerprint zuerst — teure Voll-Neuberechnung nur bei Änderung.
    const cheap = await Promise.all([
      this.prisma.kcArticle.count({ where: this.activeWhere(orgId) }),
      this.prisma.kcArticle.aggregate({ where: this.activeWhere(orgId), _max: { updatedAt: true } }),
    ]);
    const cheapFp = `${cheap[0]}:${cheap[1]._max.updatedAt ? cheap[1]._max.updatedAt!.getTime() : 0}`;
    if (existing && existing.fingerprint === cheapFp && existing.signature) {
      return { signature: existing.signature, revision: Number(existing.revision), entryCount: cheap[0], lastUpdatedAt: cheap[1]._max.updatedAt ?? null };
    }
    const full = await computeKcReleaseSignature(this.prisma, orgId);
    const prevRevision = existing ? Number(existing.revision) : 0;
    // Revision steigt NUR, wenn sich die Inhalts-Signatur tatsächlich geändert hat (monoton, nie abnehmend).
    const revision = existing && existing.signature === full.signature ? prevRevision : prevRevision + 1;
    await this.prisma.kcReleaseCounter.upsert({
      where: { orgId },
      create: { orgId, revision, signature: full.signature, fingerprint: full.fingerprint, entryCount: full.entryCount },
      update: { revision, signature: full.signature, fingerprint: full.fingerprint, entryCount: full.entryCount, computedAt: new Date() },
    });
    return { signature: full.signature, revision, entryCount: full.entryCount, lastUpdatedAt: full.lastUpdatedAt };
  }

  async release(orgId: string) {
    const sig = await this.releaseSignature(orgId);
    return {
      knowledgeBaseId: orgId,
      activeCount: sig.entryCount,
      lastUpdatedAt: sig.lastUpdatedAt,
      releaseSignature: sig.signature,
      releaseRevision: sig.revision,
    };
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

  async listEntries(
    orgId: string,
    opts: { q?: string; productId?: string; categoryId?: string; type?: string; since?: string; limit?: number; offset?: number },
  ) {
    const where: any = this.activeWhere(orgId);
    if (opts.type) where.contentType = opts.type;
    if (opts.categoryId) where.categoryId = opts.categoryId;
    if (opts.productId) where.products = { some: { productId: opts.productId } };
    const and: any[] = [];
    if (opts.since) {
      const since = new Date(opts.since);
      if (!isNaN(since.getTime())) and.push({ updatedAt: { gt: since } });
    }
    if (opts.q?.trim()) {
      const q = opts.q.trim();
      and.push({
        OR: [
          { title: { contains: q, mode: 'insensitive' } },
          { summary: { contains: q, mode: 'insensitive' } },
          { knowledgeId: { contains: q, mode: 'insensitive' } },
          { tags: { has: q } },
          { versions: { some: { contentMarkdown: { contains: q, mode: 'insensitive' } } } },
        ],
      });
    }
    if (and.length) where.AND = and;

    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const offset = Math.max(opts.offset ?? 0, 0);
    const [total, rows] = await Promise.all([
      this.prisma.kcArticle.count({ where }),
      this.prisma.kcArticle.findMany({
        where,
        // Deterministische Sortierung mit eindeutigem Tie-Breaker (id) — sonst
        // verliert die Offset-Paginierung bei gleichen updatedAt-Werten Zeilen.
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        skip: offset,
        take: limit,
        select: {
          id: true,
          knowledgeId: true,
          title: true,
          summary: true,
          contentType: true,
          language: true,
          tags: true,
          categoryId: true,
          updatedAt: true,
          currentVersionId: true,
        },
      }),
    ]);
    // Aktive Versionsnummer + Inhaltsprüfsumme je Eintrag (eine Sammelabfrage).
    const versionIds = rows.map((r) => r.currentVersionId).filter((x): x is string => !!x);
    const versions = versionIds.length
      ? await this.prisma.kcArticleVersion.findMany({ where: { id: { in: versionIds }, orgId }, select: { id: true, versionNum: true, contentMarkdown: true } })
      : [];
    const vmap = new Map(versions.map((v) => [v.id, v]));
    const items = rows.map((r) => {
      const v = r.currentVersionId ? vmap.get(r.currentVersionId) : undefined;
      const { currentVersionId, ...rest } = r;
      return { ...rest, version: v?.versionNum ?? null, checksum: v ? contentChecksum(v.contentMarkdown) : null };
    });
    return { items, total, limit, offset, hasMore: offset + items.length < total };
  }

  /** Einzelabruf per UUID ODER Wissens-ID (z. B. "KC-0009") — kein 500 bei Nicht-UUID. */
  async getEntry(orgId: string, idOrKnowledgeId: string) {
    const key = (idOrKnowledgeId ?? '').trim();
    const where = UUID_RE.test(key)
      ? { ...this.activeWhere(orgId), id: key }
      : { ...this.activeWhere(orgId), knowledgeId: key };
    const article = await this.prisma.kcArticle.findFirst({ where });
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
      version: version?.versionNum ?? null,
      checksum: version ? contentChecksum(version.contentMarkdown) : null,
      content: version?.contentMarkdown ?? '',
      structured: version?.structured ?? null,
      updatedAt: article.updatedAt,
    };
  }

  async getProduct(orgId: string, idOrName: string) {
    const key = (idOrName ?? '').trim();
    const product = await this.prisma.kcProduct.findFirst({
      where: UUID_RE.test(key) ? { id: key, orgId, status: 'active' } : { name: { equals: key, mode: 'insensitive' }, orgId, status: 'active' },
    });
    if (!product) throw new NotFoundException('Produkt nicht gefunden');
    const rows = product.categoryId
      ? await this.prisma.kcArticle.findMany({
          where: { ...this.activeWhere(orgId), categoryId: product.categoryId },
          orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
          select: { id: true, knowledgeId: true, title: true, contentType: true, currentVersionId: true },
        })
      : [];
    const vids = rows.map((r) => r.currentVersionId).filter((x): x is string => !!x);
    const versions = vids.length ? await this.prisma.kcArticleVersion.findMany({ where: { id: { in: vids }, orgId }, select: { id: true, versionNum: true, contentMarkdown: true } }) : [];
    const vmap = new Map(versions.map((v) => [v.id, v]));
    const articles = rows.map((r) => {
      const v = r.currentVersionId ? vmap.get(r.currentVersionId) : undefined;
      const { currentVersionId, ...rest } = r;
      return { ...rest, version: v?.versionNum ?? null, checksum: v ? contentChecksum(v.contentMarkdown) : null };
    });
    return { id: product.id, name: product.name, sku: product.sku, articles };
  }

  /**
   * Grokbot kann Vorschlaege einreichen (Scope 'suggest'). Niemals Freigabe —
   * der Vorschlag landet immer mit Status 'new' im Lernsystem. Mehrfach
   * eingereichte, offene Vorschlaege (gleicher Titel) werden erkannt und NICHT
   * doppelt angelegt; stattdessen wird der bestehende zurueckgegeben.
   *
   * Unterstuetzt Aenderungstypen: create (neu), update (ersetzen), extend
   * (ergaenzen), archive (archivieren). Fuer update/extend/archive referenziert
   * der Bot bestehende Eintraege ueber ihre Wissens-ID (z. B. "KC-0012").
   */
  async submitSuggestion(
    bot: KcBotContext,
    input: {
      title: string;
      problem?: string;
      proposedSolution?: string;
      rationale?: string;
      productId?: string;
      source?: string;
      changeType?: string;
      targets?: Array<{ knowledgeId: string; baseVersion?: number; proposedTitle?: string; proposedContent?: string; note?: string }>;
    },
  ) {
    if (!input.title?.trim()) throw new BadRequestException('Titel erforderlich');
    const title = input.title.trim();
    const changeType = ['create', 'update', 'extend', 'archive'].includes(input.changeType ?? '')
      ? (input.changeType as string)
      : 'create';

    // Fuer update/extend/archive muessen bestehende Eintraege referenziert werden.
    let targetArticleIds: string[] = [];
    let changes: any = null;
    if (changeType !== 'create') {
      const targets = input.targets ?? [];
      if (targets.length === 0) {
        throw new BadRequestException(`changeType "${changeType}" erfordert mindestens einen Ziel-Eintrag (targets[].knowledgeId).`);
      }
      const resolved: any[] = [];
      const missing: string[] = [];
      for (const t of targets) {
        const kid = (t.knowledgeId ?? '').trim();
        if (!kid) { missing.push('(leer)'); continue; }
        const art = await this.prisma.kcArticle.findFirst({
          where: { orgId: bot.orgId, knowledgeId: kid },
          select: { id: true, knowledgeId: true },
        });
        if (!art) { missing.push(kid); continue; }
        const max = await this.prisma.kcArticleVersion.aggregate({ where: { articleId: art.id }, _max: { versionNum: true } });
        resolved.push({
          articleId: art.id,
          knowledgeId: art.knowledgeId,
          baseVersionNum: max._max.versionNum ?? 1,
          proposedTitle: t.proposedTitle ?? null,
          proposedContent: t.proposedContent ?? null,
          note: t.note ?? null,
        });
      }
      if (missing.length) throw new BadRequestException(`Unbekannte Wissens-ID(s): ${missing.join(', ')}`);
      targetArticleIds = resolved.map((r) => r.articleId);
      changes = resolved;
    }

    // Duplikatpruefung 1: eindeutig identischer OFFENER Vorschlag desselben Bots → nicht doppelt anlegen.
    const existing = await this.prisma.kcSuggestion.findFirst({
      where: {
        orgId: bot.orgId,
        actorType: 'bot',
        createdByName: bot.name,
        status: { in: ['new', 'reviewing', 'deferred'] },
        title: { equals: title, mode: 'insensitive' },
      },
      select: { id: true, status: true },
    });
    if (existing) {
      return { id: existing.id, status: existing.status, duplicate: true };
    }

    // Duplikatpruefung 2 (nur create): inhaltlich ähnliche AKTIVE Einträge → Warnung,
    // keine Blockade. Empfiehlt ggf. update/extend statt create.
    let possibleDuplicates: Array<{ knowledgeId: string; title: string; score: number }> = [];
    let recommendation: 'update' | 'extend' | null = null;
    if (changeType === 'create') {
      const similar = await this.articles.findSimilar(bot.orgId, {
        title,
        content: [input.problem, input.proposedSolution, input.rationale].filter(Boolean).join('\n\n'),
        productId: input.productId ?? null,
      });
      possibleDuplicates = similar.map((s) => ({ knowledgeId: s.knowledgeId, title: s.title, score: s.score }));
      const top = similar[0];
      if (top) recommendation = top.identical || top.score >= 0.6 ? 'update' : 'extend';
    }

    const row = await this.prisma.kcSuggestion.create({
      data: {
        orgId: bot.orgId,
        title,
        problem: input.problem ?? null,
        proposedSolution: input.proposedSolution ?? null,
        rationale: input.rationale ?? null,
        source: input.source ?? null,
        productId: input.productId ?? null,
        changeType,
        targetArticleIds,
        changes: changes ?? undefined,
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
    return { id: row.id, status: row.status, changeType: row.changeType, duplicate: false, possibleDuplicates, recommendation };
  }

  /** Status der vom Bot selbst eingereichten Vorschlaege (Scope 'suggest'). */
  async listOwnSuggestions(bot: KcBotContext, opts: { limit?: number; offset?: number } = {}) {
    const where = { orgId: bot.orgId, actorType: 'bot', createdByName: bot.name };
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const offset = Math.max(opts.offset ?? 0, 0);
    const [total, items] = await Promise.all([
      this.prisma.kcSuggestion.count({ where }),
      this.prisma.kcSuggestion.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit,
        select: {
          id: true,
          title: true,
          status: true,
          changeType: true,
          targetArticleIds: true,
          productId: true,
          convertedArticleId: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    ]);
    return { items, total, limit, offset, hasMore: offset + items.length < total };
  }
}
