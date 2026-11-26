import { Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import archiver = require('archiver');
import { PrismaService } from '../../prisma/prisma.service';
import { buildMarkdownFile, safeName, FrontMatterData } from './kc-markdown.util';

export type ExportProfile = 'full' | 'active';

interface ExportOpts {
  profile?: ExportProfile;
  categoryId?: string;
  productId?: string;
}

const ROOT = 'FILAPEN_KNOWLEDGE_BASE';

@Injectable()
export class KcExportService {
  constructor(private readonly prisma: PrismaService) {}

  /** Einzelner Wissenseintrag als Markdown (.md) mit Front Matter. */
  async exportArticle(orgId: string, id: string): Promise<{ fileName: string; content: string }> {
    const article = await this.prisma.kcArticle.findFirst({ where: { id, orgId } });
    if (!article) throw new NotFoundException('Wissenseintrag nicht gefunden');
    const version = article.currentVersionId
      ? await this.prisma.kcArticleVersion.findFirst({ where: { id: article.currentVersionId, orgId } })
      : null;
    const content = buildMarkdownFile(this.frontMatter(article, version?.versionNum), version?.contentMarkdown ?? '');
    return { fileName: `${safeName(article.title)}-${article.knowledgeId}.md`, content };
  }

  private frontMatter(article: any, versionNum?: number): FrontMatterData {
    return {
      id: article.knowledgeId,
      title: article.title,
      type: article.contentType,
      status: article.status,
      language: article.language,
      version: versionNum,
      tags: article.tags ?? [],
      updated_at: article.updatedAt ? new Date(article.updatedAt).toISOString() : null,
      valid_from: article.validFrom ? new Date(article.validFrom).toISOString() : null,
      valid_until: article.validUntil ? new Date(article.validUntil).toISOString() : null,
    };
  }

  /** Baut ein ZIP (Ordnerstruktur + Wissensindex.md + manifest.json). */
  async buildZip(orgId: string, opts: ExportOpts): Promise<archiver.Archiver> {
    const profile: ExportProfile = opts.profile ?? 'full';

    // Kategorien laden → Pfade bauen
    const categories = await this.prisma.kcCategory.findMany({ where: { orgId } });
    const catById = new Map(categories.map((c) => [c.id, c]));
    const pathFor = (categoryId: string | null): string => {
      const parts: string[] = [];
      let cur = categoryId ? catById.get(categoryId) : null;
      const guard = new Set<string>();
      while (cur && !guard.has(cur.id)) {
        guard.add(cur.id);
        parts.unshift(safeName(cur.name));
        cur = cur.parentId ? catById.get(cur.parentId) : null;
      }
      return parts.join('/');
    };

    // Welche Kategorien zaehlen beim Bereichsexport (inkl. Unterordner)?
    let allowedCatIds: Set<string> | null = null;
    if (opts.categoryId) {
      allowedCatIds = new Set<string>();
      const stack = [opts.categoryId];
      while (stack.length) {
        const id = stack.pop()!;
        if (allowedCatIds.has(id)) continue;
        allowedCatIds.add(id);
        categories.filter((c) => c.parentId === id).forEach((c) => stack.push(c.id));
      }
    }

    // Artikel-Filter
    const where: any = { orgId };
    if (profile === 'active') where.status = 'active';
    else where.archivedAt = null; // full: alles ausser archivierte-geloeschte? wir nehmen nicht-archivierte
    if (allowedCatIds) where.categoryId = { in: Array.from(allowedCatIds) };
    if (opts.productId) where.products = { some: { productId: opts.productId } };

    const articles = await this.prisma.kcArticle.findMany({ where, orderBy: { knowledgeId: 'asc' } });
    const versionIds = articles.map((a) => a.currentVersionId).filter(Boolean) as string[];
    const versions = await this.prisma.kcArticleVersion.findMany({ where: { id: { in: versionIds } } });
    const versionById = new Map(versions.map((v) => [v.id, v]));

    const archive = archiver('zip', { zlib: { level: 9 } });

    const manifestFiles: any[] = [];
    const indexLines: string[] = [
      '# Wissensindex',
      '',
      `Erstellt: ${new Date().toISOString()}`,
      `Profil: ${profile}`,
      `Einträge: ${articles.length}`,
      '',
      '| Wissens-ID | Titel | Typ | Status | Version | Pfad |',
      '| --- | --- | --- | --- | --- | --- |',
    ];
    const usedPaths = new Set<string>();

    for (const a of articles) {
      const version = a.currentVersionId ? versionById.get(a.currentVersionId) : undefined;
      const folder = pathFor(a.categoryId) || '_Unsortiert';
      let fileName = `${safeName(a.title)}-${a.knowledgeId}.md`;
      let rel = `${folder}/${fileName}`;
      while (usedPaths.has(rel)) {
        fileName = `${safeName(a.title)}-${a.knowledgeId}-${Math.random().toString(36).slice(2, 6)}.md`;
        rel = `${folder}/${fileName}`;
      }
      usedPaths.add(rel);

      const content = buildMarkdownFile(this.frontMatter(a, version?.versionNum), version?.contentMarkdown ?? '');
      const buf = Buffer.from(content, 'utf-8');
      archive.append(buf, { name: `${ROOT}/${rel}` });

      const sha256 = createHash('sha256').update(buf).digest('hex');
      manifestFiles.push({
        knowledgeId: a.knowledgeId,
        path: rel,
        size: buf.length,
        sha256,
        status: a.status,
        type: a.contentType,
        version: version?.versionNum ?? null,
      });
      indexLines.push(
        `| ${a.knowledgeId} | ${a.title.replace(/\|/g, '/')} | ${a.contentType} | ${a.status} | ${version?.versionNum ?? '-'} | ${rel} |`,
      );
    }

    const manifest = {
      manifestSchemaVersion: 1,
      knowledgeBaseId: orgId,
      exportProfile: profile,
      exportedAt: new Date().toISOString(),
      fileCount: manifestFiles.length,
      files: manifestFiles,
    };

    const readme = [
      '# Filapen Knowledge Base',
      '',
      'Dies ist ein generierter Export der Filapen-Wissensdatenbank.',
      `Exportprofil: **${profile}** (${profile === 'active' ? 'nur freigegebenes/aktives Wissen' : 'vollständig'}).`,
      `Exportzeitpunkt: ${new Date().toISOString()}`,
      '',
      'Die Datenbank im Business Hub ist die verbindliche Quelle. Diese Dateien sind ein',
      'abgeleiteter, synchronisierbarer Wissensstand. `manifest.json` enthält Prüfsummen zur',
      'Integritätsprüfung, `Wissensindex.md` eine Übersicht aller enthaltenen Einträge.',
      '',
    ].join('\n');

    archive.append(Buffer.from(readme, 'utf-8'), { name: `${ROOT}/00_SYSTEM/README.md` });
    archive.append(Buffer.from(indexLines.join('\n'), 'utf-8'), { name: `${ROOT}/00_SYSTEM/Wissensindex.md` });
    archive.append(Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8'), { name: `${ROOT}/00_SYSTEM/manifest.json` });

    // finalize() wird im Controller NACH dem pipe(res) aufgerufen, damit keine
    // fruehen Chunks verloren gehen.
    return archive;
  }
}
