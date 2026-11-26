import { BadRequestException, Injectable } from '@nestjs/common';
import { unzipSync } from 'fflate';
import { PrismaService } from '../../prisma/prisma.service';
import { KcAuthContext } from './kc-auth-context';
import { KcAuditService } from './kc-audit.service';
import { KcArticleService } from './kc-article.service';
import { parseMarkdownFile, isSafeRelativePath } from './kc-markdown.util';

const VALID_TYPES = new Set([
  'article', 'instruction', 'rule', 'guide', 'troubleshooting', 'faq',
  'product_info', 'replacement', 'discount', 'answer_example', 'checklist', 'decision_tree',
]);

const MD_RE = /\.(md|markdown|txt)$/i;
const MAX_ENTRY_BYTES = 5 * 1024 * 1024; // je Datei max 5 MB (auch im ZIP, unkomprimiert)
const MAX_ENTRIES = 500;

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

  /** Eine Markdown-Quelle (Datei oder ZIP-Eintrag) zu einem Vorschau-Eintrag verarbeiten. */
  private async buildEntry(orgId: string, fileName: string, raw: string): Promise<ImportPreviewEntry> {
    const { frontMatter, content } = parseMarkdownFile(raw);
    const fmType = typeof frontMatter.type === 'string' && VALID_TYPES.has(frontMatter.type) ? frontMatter.type : 'article';
    const base = fileName.split('/').pop() || fileName;
    const title = (frontMatter.title as string) || base.replace(MD_RE, '');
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
    return { fileName, title, knowledgeId, contentType: fmType, isNew: !existingId, existingId, tags, content };
  }

  /** Entpackt ein ZIP sicher und liefert die enthaltenen Markdown-Dateien als {pfad: text}. */
  private extractZip(buffer: Buffer): Array<{ path: string; text: string }> {
    let unzipped: Record<string, Uint8Array>;
    try {
      unzipped = unzipSync(new Uint8Array(buffer), {
        // Zip-Bomb-Schutz: nur Markdown/Text, sichere relative Pfade, unkomprimierte
        // Groesse begrenzt — andere Eintraege werden gar nicht erst dekomprimiert.
        filter: (file) =>
          MD_RE.test(file.name) &&
          !file.name.endsWith('/') &&
          isSafeRelativePath(file.name) &&
          file.originalSize <= MAX_ENTRY_BYTES,
      });
    } catch {
      throw new BadRequestException('ZIP-Datei konnte nicht gelesen werden (beschädigt?).');
    }
    const out: Array<{ path: string; text: string }> = [];
    for (const [path, data] of Object.entries(unzipped)) {
      if (out.length >= MAX_ENTRIES) break;
      out.push({ path, text: Buffer.from(data).toString('utf-8') });
    }
    return out;
  }

  /**
   * Analysiert hochgeladene .md-Dateien ODER .zip-Archive (mit Ordnerstruktur)
   * und erstellt eine Vorschau (ohne zu speichern).
   */
  async preview(orgId: string, files: Express.Multer.File[]): Promise<ImportPreviewEntry[]> {
    if (!files?.length) throw new BadRequestException('Keine Dateien empfangen');
    const out: ImportPreviewEntry[] = [];

    for (const f of files) {
      const name = f.originalname || 'datei';
      const isZip = /\.zip$/i.test(name) || f.mimetype === 'application/zip' || f.mimetype === 'application/x-zip-compressed';

      if (isZip) {
        for (const entry of this.extractZip(f.buffer)) {
          if (out.length >= MAX_ENTRIES) break;
          out.push(await this.buildEntry(orgId, entry.path, entry.text));
        }
      } else if (MD_RE.test(name)) {
        if (f.size > MAX_ENTRY_BYTES) continue;
        out.push(await this.buildEntry(orgId, name, f.buffer.toString('utf-8')));
      }
    }

    if (!out.length) throw new BadRequestException('Keine gültigen Markdown-Dateien gefunden (.md/.markdown/.txt oder ZIP mit solchen Dateien).');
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
