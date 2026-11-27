import { BadRequestException, ConflictException, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { KcAuthContext } from './kc-auth-context';
import { KcAuditService } from './kc-audit.service';
import { KcArticleService } from './kc-article.service';

type SuggestionStatus = 'new' | 'reviewing' | 'approved' | 'rejected' | 'deferred' | 'converted';
type ChangeType = 'create' | 'update' | 'extend' | 'archive';

interface ChangeItem {
  articleId: string;
  knowledgeId: string;
  baseVersionNum: number;
  proposedTitle?: string | null;
  proposedContent?: string | null;
  note?: string | null;
  resultVersionNum?: number | null;
  action?: string;
}

export interface CreateSuggestionInput {
  title: string;
  problem?: string | null;
  productId?: string | null;
  proposedSolution?: string | null;
  rationale?: string | null;
  source?: string | null;
  linkedArticleId?: string | null;
  changeType?: string;
  targets?: Array<{ knowledgeId: string; proposedTitle?: string; proposedContent?: string; note?: string }>;
}

/** Overrides aus der Freigabeoberfläche (bearbeitete Inhalte vor der Freigabe). */
export interface ApplySuggestionInput {
  changes?: Array<{
    articleId: string;
    proposedTitle?: string | null;
    proposedContent?: string | null;
    /**
     * Ausdrückliche Bestätigung, dass der Inhalt gegen die AKTUELLE Version
     * geprüft wurde. Muss der aktuellen Versionsnummer entsprechen, damit ein
     * zwischenzeitlich geänderter Eintrag überschrieben werden darf.
     */
    acknowledgedVersion?: number;
  }>;
  categoryId?: string | null;
  contentType?: string;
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

  private norm(type?: string): ChangeType {
    return (['create', 'update', 'extend', 'archive'].includes(type ?? '') ? type : 'create') as ChangeType;
  }

  /** Wissens-IDs zu Einträgen + aktueller Versionsnummer auflösen (org-gescoped). */
  private async resolveTargets(
    orgId: string,
    targets: Array<{ knowledgeId: string; proposedTitle?: string; proposedContent?: string; note?: string }>,
  ): Promise<ChangeItem[]> {
    const out: ChangeItem[] = [];
    const missing: string[] = [];
    for (const t of targets ?? []) {
      const kid = (t.knowledgeId ?? '').trim();
      if (!kid) { missing.push('(leer)'); continue; }
      const art = await this.prisma.kcArticle.findFirst({ where: { orgId, knowledgeId: kid }, select: { id: true, knowledgeId: true } });
      if (!art) { missing.push(kid); continue; }
      const max = await this.prisma.kcArticleVersion.aggregate({ where: { articleId: art.id }, _max: { versionNum: true } });
      out.push({
        articleId: art.id,
        knowledgeId: art.knowledgeId,
        baseVersionNum: max._max.versionNum ?? 1,
        proposedTitle: t.proposedTitle ?? null,
        proposedContent: t.proposedContent ?? null,
        note: t.note ?? null,
      });
    }
    if (missing.length) throw new BadRequestException(`Unbekannte Wissens-ID(s): ${missing.join(', ')}`);
    return out;
  }

  async create(ctx: KcAuthContext, input: CreateSuggestionInput) {
    if (!input.title?.trim()) throw new BadRequestException('Titel erforderlich');
    const changeType = this.norm(input.changeType);
    let targetArticleIds: string[] = [];
    let changes: ChangeItem[] | null = null;
    if (changeType !== 'create') {
      if (!input.targets?.length) throw new BadRequestException(`changeType "${changeType}" erfordert mindestens einen Ziel-Eintrag.`);
      changes = await this.resolveTargets(ctx.orgId, input.targets);
      targetArticleIds = changes.map((c) => c.articleId);
    }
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
        changeType,
        targetArticleIds,
        changes: (changes as any) ?? undefined,
        actorType: 'user',
        createdById: ctx.userId,
        createdByName: ctx.name,
      },
    });
    await this.audit.log(ctx, { action: 'suggestion.created', entityType: 'suggestion', entityId: row.id, summary: row.title });
    return row;
  }

  async updateStatus(ctx: KcAuthContext, id: string, status: SuggestionStatus) {
    const existing = await this.prisma.kcSuggestion.findFirst({ where: { id, orgId: ctx.orgId } });
    if (!existing) throw new NotFoundException('Vorschlag nicht gefunden');
    const row = await this.prisma.kcSuggestion.update({ where: { id }, data: { status } });
    await this.audit.log(ctx, { action: `suggestion.${status}`, entityType: 'suggestion', entityId: id, summary: existing.title });
    return row;
  }

  /**
   * Review-Daten für die Freigabeoberfläche: der Vorschlag plus — bei
   * update/extend/archive — je Ziel-Eintrag der aktuelle Inhalt, die aktuelle
   * Versionsnummer und ob sich der Eintrag seit der Einreichung geändert hat.
   */
  async getReview(orgId: string, id: string) {
    const s = await this.prisma.kcSuggestion.findFirst({ where: { id, orgId } });
    if (!s) throw new NotFoundException('Vorschlag nicht gefunden');
    const changes: ChangeItem[] = Array.isArray(s.changes) ? (s.changes as any) : [];
    const targets = [];
    for (const ch of changes) {
      const art = await this.prisma.kcArticle.findFirst({
        where: { id: ch.articleId, orgId },
        select: { id: true, knowledgeId: true, title: true, status: true, contentType: true, currentVersionId: true },
      });
      let currentContent = '';
      let currentVersionNum: number | null = null;
      if (art?.currentVersionId) {
        const v = await this.prisma.kcArticleVersion.findFirst({ where: { id: art.currentVersionId, orgId }, select: { contentMarkdown: true, versionNum: true } });
        currentContent = v?.contentMarkdown ?? '';
        currentVersionNum = v?.versionNum ?? null;
      }
      targets.push({
        articleId: ch.articleId,
        knowledgeId: ch.knowledgeId,
        baseVersionNum: ch.baseVersionNum,
        proposedTitle: ch.proposedTitle ?? null,
        proposedContent: ch.proposedContent ?? null,
        note: ch.note ?? null,
        exists: !!art,
        current: art
          ? { title: art.title, status: art.status, contentType: art.contentType, content: currentContent, versionNum: currentVersionNum }
          : null,
        changedSinceBase: currentVersionNum != null && ch.baseVersionNum != null && currentVersionNum !== ch.baseVersionNum,
      });
    }

    // Für create-Vorschläge: inhaltlich ähnliche aktive Einträge (frisch) als Warnung anzeigen.
    let possibleDuplicates: Array<{ id: string; knowledgeId: string; title: string; score: number; reasons: string[] }> = [];
    if (this.norm(s.changeType) === 'create') {
      const similar = await this.articles.findSimilar(
        orgId,
        {
          title: s.title,
          content: [s.problem, s.proposedSolution, s.rationale].filter(Boolean).join('\n\n'),
          productId: s.productId,
        },
        { excludeIds: s.convertedArticleId ? [s.convertedArticleId] : [] },
      );
      possibleDuplicates = similar.map((x) => ({ id: x.id, knowledgeId: x.knowledgeId, title: x.title, score: x.score, reasons: x.reasons }));
    }
    return { ...s, targets, possibleDuplicates };
  }

  private buildCreateMarkdown(s: any): string {
    const parts: string[] = [];
    if (s.problem) parts.push(`## Problemstellung\n\n${s.problem}`);
    if (s.proposedSolution) parts.push(`## Vorgeschlagene Lösung\n\n${s.proposedSolution}`);
    if (s.rationale) parts.push(`## Begründung\n\n${s.rationale}`);
    if (s.source) parts.push(`## Quelle\n\n${s.source}`);
    return parts.join('\n\n') || '';
  }

  /**
   * Wendet einen freigegebenen Vorschlag an.
   * - create : neuen Eintrag anlegen und FREIGEBEN (aktiv)
   * - update : Inhalt ersetzen → neue Version (ID bleibt, Historie bleibt)
   * - extend : Inhalt ergänzen → neue Version
   * - archive: Eintrag archivieren (Historie bleibt)
   * Konfliktschutz: wurde ein Ziel-Eintrag seit der Einreichung geändert, wird
   * abgebrochen (ConflictException) — außer opts.force. Mehrere Einträge werden
   * atomar (eine Transaktion) geändert.
   */
  async applySuggestion(ctx: KcAuthContext, id: string, opts: ApplySuggestionInput = {}) {
    const s = await this.prisma.kcSuggestion.findFirst({ where: { id, orgId: ctx.orgId } });
    if (!s) throw new NotFoundException('Vorschlag nicht gefunden');
    if (s.appliedAt || s.status === 'converted') throw new BadRequestException('Vorschlag wurde bereits angewendet.');
    const changeType = this.norm(s.changeType);
    const overrideMap = new Map((opts.changes ?? []).map((c) => [c.articleId, c]));

    // ---- create: neuen Eintrag anlegen + freigeben -------------------------
    if (changeType === 'create') {
      const ov = opts.changes?.[0];
      const content = ov?.proposedContent ?? this.buildCreateMarkdown(s);
      const title = (ov?.proposedTitle ?? s.title) || s.title;
      const article = await this.articles.create(ctx, {
        title,
        contentMarkdown: content,
        categoryId: opts.categoryId ?? null,
        contentType: opts.contentType ?? 'rule',
        status: 'active', // Freigabe durch Mensch → aktiv
        source: s.source ?? undefined,
        productIds: s.productId ? [s.productId] : undefined,
      });
      await this.prisma.kcSuggestion.update({
        where: { id },
        data: { status: 'converted', convertedArticleId: article.id, appliedByName: ctx.name, appliedAt: new Date() },
      });
      await this.audit.log(ctx, {
        action: 'suggestion.applied',
        entityType: 'suggestion',
        entityId: id,
        summary: `create → ${article.knowledgeId} · ${title}`,
        metadata: { changeType, articleIds: [article.id], approver: ctx.name },
      });
      return { ok: true, changeType, articleIds: [article.id] };
    }

    // ---- update / extend / archive ----------------------------------------
    const changes: ChangeItem[] = Array.isArray(s.changes) ? (s.changes as any) : [];
    if (!changes.length) throw new BadRequestException('Keine Ziel-Einträge im Vorschlag.');

    // 1) Alles VOR der Transaktion laden + prüfen (hält die Transaktion schlank → kein
    //    Timeout bei vielen Einträgen; Inhalte/Konflikte werden hier aufgelöst).
    const conflicts: Array<{ knowledgeId: string; base: number; current: number | null; requiresReReview: boolean }> = [];
    const notFound: string[] = [];
    interface PlanItem {
      ch: ChangeItem;
      articleId: string;
      currentVersionNum: number;
      oldCurrentVersionId: string | null;
      needsNewVersion: boolean;
      newTitle: string;
      newContent: string;
    }
    const plan: PlanItem[] = [];
    for (const ch of changes) {
      const art = await this.prisma.kcArticle.findFirst({ where: { id: ch.articleId, orgId: ctx.orgId }, select: { id: true, title: true, currentVersionId: true } });
      if (!art) { notFound.push(ch.knowledgeId); continue; }
      const max = await this.prisma.kcArticleVersion.aggregate({ where: { articleId: ch.articleId }, _max: { versionNum: true } });
      const currentVersionNum = max._max.versionNum ?? 0;
      const acked = overrideMap.get(ch.articleId)?.acknowledgedVersion;
      if (ch.baseVersionNum != null && currentVersionNum !== ch.baseVersionNum && acked !== currentVersionNum) {
        conflicts.push({ knowledgeId: ch.knowledgeId, base: ch.baseVersionNum, current: currentVersionNum, requiresReReview: true });
        continue;
      }
      const ov = overrideMap.get(ch.articleId);
      const proposedTitle = ov?.proposedTitle ?? ch.proposedTitle ?? null;
      const proposedContent = ov?.proposedContent ?? ch.proposedContent ?? null;
      const currentVersion = art.currentVersionId
        ? await this.prisma.kcArticleVersion.findFirst({ where: { id: art.currentVersionId }, select: { title: true, contentMarkdown: true } })
        : null;
      const currentContent = currentVersion?.contentMarkdown ?? '';
      const newTitle = proposedTitle?.trim() ? proposedTitle.trim() : art.title;
      const newContent = changeType === 'extend'
        ? (currentContent ? `${currentContent}\n\n` : '') + (proposedContent ?? '')
        : proposedContent ?? currentContent;
      const needsNewVersion = changeType !== 'archive' && (newContent !== currentContent || newTitle !== (currentVersion?.title ?? art.title));
      plan.push({ ch, articleId: ch.articleId, currentVersionNum, oldCurrentVersionId: art.currentVersionId ?? null, needsNewVersion, newTitle, newContent });
    }
    if (notFound.length) throw new BadRequestException(`Ziel-Eintrag/Einträge nicht gefunden: ${notFound.join(', ')}`);
    if (conflicts.length) {
      throw new ConflictException({
        message: `Diese Einträge wurden seit der Einreichung geändert: ${conflicts.map((c) => `${c.knowledgeId} (v${c.current})`).join(', ')}. Bitte die aktualisierte Vorschau erneut prüfen und die aktuelle Version ausdrücklich bestätigen.`,
        conflicts,
      });
    }

    const appliedChanges: ChangeItem[] = [];
    const resultIds: string[] = [];
    const reason = `Freigabe Lernvorschlag „${s.title}" durch ${ctx.name}`;

    // 2) Atomar schreiben: alle Einträge in EINER Transaktion (ganz oder gar nicht).
    //    Nur Schreibzugriffe + optimistischer Guard → schnell, kein Timeout.
    try {
      await this.prisma.$transaction(
        async (tx) => {
          for (const p of plan) {
            if (changeType === 'archive') {
              await tx.kcArticle.updateMany({ where: { id: p.articleId, orgId: ctx.orgId }, data: { status: 'archived', archivedAt: new Date() } });
              appliedChanges.push({ ...p.ch, action: 'archived' });
              resultIds.push(p.articleId);
              continue;
            }
            let resultVersionNum = p.currentVersionNum;
            if (p.needsNewVersion) {
              resultVersionNum = p.currentVersionNum + 1;
              const version = await tx.kcArticleVersion.create({
                data: { orgId: ctx.orgId, articleId: p.articleId, versionNum: resultVersionNum, title: p.newTitle, contentMarkdown: p.newContent, changeReason: reason, createdById: ctx.userId, createdByName: ctx.name },
              });
              // Optimistischer Konfliktschutz: nur aktualisieren, wenn seit dem Vorab-Laden
              // nichts dazwischenkam (currentVersionId unverändert).
              const upd = await tx.kcArticle.updateMany({
                where: { id: p.articleId, orgId: ctx.orgId, currentVersionId: p.oldCurrentVersionId },
                data: { title: p.newTitle, currentVersionId: version.id, status: 'active', archivedAt: null },
              });
              if (upd.count !== 1) {
                throw new ConflictException({ message: `Eintrag ${p.ch.knowledgeId} wurde während der Freigabe geändert. Keine Änderungen vorgenommen — bitte erneut prüfen.`, conflicts: [{ knowledgeId: p.ch.knowledgeId }] });
              }
            } else {
              await tx.kcArticle.updateMany({ where: { id: p.articleId, orgId: ctx.orgId }, data: { status: 'active', archivedAt: null } });
            }
            appliedChanges.push({ ...p.ch, action: changeType, resultVersionNum });
            resultIds.push(p.articleId);
          }
          await tx.kcSuggestion.update({
            where: { id },
            data: { status: 'approved', appliedByName: ctx.name, appliedAt: new Date(), changes: appliedChanges as any },
          });
        },
        { timeout: 30000, maxWait: 15000 },
      );
    } catch (e: any) {
      if (e instanceof ConflictException || e instanceof BadRequestException || e instanceof NotFoundException) throw e;
      // DB-/Transaktionsfehler: alles wurde zurückgerollt (keine Teiländerungen).
      throw new InternalServerErrorException(
        `Freigabe fehlgeschlagen – alle ${plan.length} Einträge wurden unverändert zurückgerollt (keine Teiländerung). Ursache: ${e?.message ?? 'unbekannter Transaktionsfehler'}`,
      );
    }

    // Audit außerhalb der Transaktion (best-effort), ein Eintrag je betroffenem Artikel + einer für den Vorschlag.
    for (const ch of appliedChanges) {
      await this.audit.log(ctx, {
        action: `article.${ch.action === 'archived' ? 'archived' : 'updated'}`,
        entityType: 'article',
        entityId: ch.articleId,
        summary: `${ch.knowledgeId} · via Lernvorschlag „${s.title}"`,
        metadata: { suggestionId: id, changeType, resultVersionNum: ch.resultVersionNum ?? null, approver: ctx.name },
      });
    }
    await this.audit.log(ctx, {
      action: 'suggestion.applied',
      entityType: 'suggestion',
      entityId: id,
      summary: `${changeType} → ${appliedChanges.map((c) => c.knowledgeId).join(', ')}`,
      metadata: { changeType, articleIds: resultIds, approver: ctx.name },
    });
    return { ok: true, changeType, articleIds: resultIds };
  }

  /**
   * Rückwärtskompatibel: baut aus einem (create-)Vorschlag einen Eintrag.
   * Delegiert jetzt an applySuggestion, erzeugt den Eintrag aber als ENTWURF,
   * um das bisherige Verhalten („In Eintrag übernehmen") beizubehalten.
   */
  async convertToArticle(ctx: KcAuthContext, id: string, opts: { categoryId?: string | null; contentType?: string } = {}) {
    const s = await this.prisma.kcSuggestion.findFirst({ where: { id, orgId: ctx.orgId } });
    if (!s) throw new NotFoundException('Vorschlag nicht gefunden');
    const markdown = this.buildCreateMarkdown(s);
    const article = await this.articles.create(ctx, {
      title: s.title,
      contentMarkdown: markdown,
      categoryId: opts.categoryId ?? null,
      contentType: opts.contentType ?? 'rule',
      status: 'draft',
      source: s.source ?? undefined,
    });
    await this.prisma.kcSuggestion.update({ where: { id }, data: { status: 'converted', convertedArticleId: article.id } });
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
