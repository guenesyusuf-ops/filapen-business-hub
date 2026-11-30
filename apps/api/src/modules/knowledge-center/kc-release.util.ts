import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';

/** Inhaltsprüfsumme eines Markdown-Texts (\r\n → \n normalisiert). */
export const kcContentChecksum = (s: string | null | undefined): string =>
  createHash('sha256').update((s ?? '').replace(/\r\n/g, '\n'), 'utf8').digest('hex');

/** „Aktiv"-Filter identisch zur Bot-Ansicht (Status aktiv, nicht archiviert, nicht abgelaufen). */
export function kcActiveWhere(orgId: string) {
  const now = new Date();
  return { orgId, status: 'active' as const, archivedAt: null, OR: [{ validUntil: null }, { validUntil: { gte: now } }] };
}

/**
 * Vollständige, deterministische Release-Signatur über ALLE aktiven Einträge:
 * je Eintrag knowledgeId + aktuelle Versionsnummer + Inhaltsprüfsumme, sortiert,
 * dann SHA-256. KEINE Mengenbegrenzung. Read-only (kein Zählerschreiben) —
 * identisch in Entscheidungs- und Ausführungsprüfung, damit beide nie abweichen.
 */
export async function computeKcReleaseSignature(
  prisma: PrismaService,
  orgId: string,
): Promise<{ signature: string; entryCount: number; lastUpdatedAt: Date | null; fingerprint: string }> {
  const where = kcActiveWhere(orgId);
  const [count, agg, articles] = await Promise.all([
    prisma.kcArticle.count({ where }),
    prisma.kcArticle.aggregate({ where, _max: { updatedAt: true } }),
    prisma.kcArticle.findMany({ where, select: { id: true, knowledgeId: true } }),
  ]);
  const lastUpdatedAt = agg._max.updatedAt ?? null;
  const fingerprint = `${count}:${lastUpdatedAt ? lastUpdatedAt.getTime() : 0}`;
  const ids = articles.map((a) => a.id);
  const versions = ids.length
    ? await prisma.kcArticleVersion.findMany({ where: { articleId: { in: ids } }, select: { articleId: true, versionNum: true, contentMarkdown: true }, orderBy: { versionNum: 'desc' } })
    : [];
  const latest = new Map<string, { versionNum: number; contentMarkdown: string }>();
  for (const v of versions) if (!latest.has(v.articleId)) latest.set(v.articleId, { versionNum: v.versionNum, contentMarkdown: v.contentMarkdown });
  const rows = articles
    .map((a) => {
      const v = latest.get(a.id);
      return `${a.knowledgeId}:${v?.versionNum ?? 0}:${v ? kcContentChecksum(v.contentMarkdown) : 'none'}`;
    })
    .sort();
  const signature = createHash('sha256').update(rows.join('\n'), 'utf8').digest('hex');
  return { signature, entryCount: count, lastUpdatedAt, fingerprint };
}
