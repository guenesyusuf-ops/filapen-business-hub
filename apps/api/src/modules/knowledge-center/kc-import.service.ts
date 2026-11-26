import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { KcAuthContext } from './kc-auth-context';
import { KcAuditService } from './kc-audit.service';
import { KcArticleService } from './kc-article.service';
import { parseMarkdownFile } from './kc-markdown.util';

const VALID_TYPES = new Set([
  'article', 'instruction', 'rule', 'guide', 'troubleshooting', 'faq',
  'product_info', 'replacement', 'discount', 'answer_example', 'checklist', 'decision_tree',
]);

export interface ImportPreviewEntry {
  fileName: string;
  title: string;
  knowledgeId: string | null;
  contentType: string;
  isNew: boolean;
  existingId: string | null;
  tags: string[];
  content: string;
}

export interface CommitEntry {
  title: string;
  content: string;
  contentType?: string;
  tags?: string[];
  resolution: 'skip' | 'new';
  categoryId?: string | null;
}

@Injectable()
export class KcImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: KcAuditService,
    private readonly articles: KcArticleService,
  ) {}

  /** Analysiert hochgeladene .md-Dateien und erstellt eine Vorschau (ohne zu speichern). */
  async preview(orgId: string, files: Express.Multer.File[]): Promise<ImportPreviewEntry[]> {
    if (!files?.length) throw new BadRequestException('Keine Dateien empfangen');
    const out: ImportPreviewEntry[] = [];
    for (const f of files) {
      const name = f.originalname || 'datei.md';
      if (!/\.(md|markdown|txt)$/i.test(name)) continue; // nur Markdown/Text
      if (f.size > 5 * 1024 * 1024) continue; // je Datei max 5 MB
      const raw = f.buffer.toString('utf-8');
      const { frontMatter, content } = parseMarkdownFile(raw);
      const fmType = typeof frontMatter.type === 'string' && VALID_TYPES.has(frontMatter.type) ? frontMatter.type : 'article';
      const title = (frontMatter.title as string) || name.replace(/\.(md|markdown|txt)$/i, '');
      const knowledgeId = (frontMatter.id as string) || null;
      const tags = Array.isArray(frontMatter.tags) ? frontMatter.tags : [];

      let existingId: string | null = null;
      if (knowledgeId) {
        const existing = await this.prisma.kcArticle.findFirst({
          where: { orgId, knowledgeId },
          select: { id: true },
        });
        existingId = existing?.id ?? null;
      }
      out.push({
        fileName: name,
        title,
        knowledgeId,
        contentType: fmType,
        isNew: !existingId,
        existingId,
        tags,
        content,
      });
    }
    if (!out.length) throw new BadRequestException('Keine gültigen Markdown-Dateien gefunden');
    return out;
  }

  /**
   * Importiert ausgewaehlte Eintraege. Importierte Inhalte sind IMMER Entwuerfe —
   * eine Datei kann sich NICHT selbst ueber Front Matter als freigegeben deklarieren.
   * Bestehende Eintraege werden nie ueberschrieben (nur 'new' oder 'skip').
   */
  async commit(ctx: KcAuthContext, entries: CommitEntry[]) {
    if (!entries?.length) throw new BadRequestException('Nichts zu importieren');
    let created = 0;
    let skipped = 0;
    for (const e of entries) {
      if (e.resolution === 'skip' || !e.title?.trim()) {
        skipped++;
        continue;
      }
      const contentType = e.contentType && VALID_TYPES.has(e.contentType) ? e.contentType : 'article';
      await this.articles.create(ctx, {
        title: e.title.trim(),
        contentMarkdown: e.content ?? '',
        contentType,
        status: 'draft', // erzwungen
        tags: e.tags ?? [],
        categoryId: e.categoryId ?? null,
      });
      created++;
    }
    await this.audit.log(ctx, {
      action: 'import.committed',
      entityType: 'import',
      summary: `${created} importiert, ${skipped} übersprungen`,
      metadata: { created, skipped },
    });
    return { created, skipped };
  }
}
