import { BadRequestException, Injectable } from '@nestjs/common';
import { unzipSync } from 'fflate';
import { PrismaService } from '../../prisma/prisma.service';
import { KcAuthContext } from './kc-auth-context';
import { KcAuditService } from './kc-audit.service';
import { KcArticleService } from './kc-article.service';
import { parseMarkdownFile, isSafeRelativePath } from './kc-markdown.util';
import { KcProductService } from './kc-product.service';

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
  /** Erkannter Ordnerpfad (ohne Dateiname). */
  folder: string;
  /** Vorgeschlagenes Produkt (Name) — null = allgemeiner Wissenseintrag. */
  suggestedProductName: string | null;
}

export interface CommitEntry {
  title: string;
  content: string;
  contentType?: string;
  tags?: string[];
  resolution: 'skip' | 'new';
  categoryId?: string | null;
  /** Wenn gesetzt: Eintrag gehoert zu dieser Produktakte (wird bei Bedarf angelegt). */
  productName?: string | null;
}

interface ProductLite {
  id: string;
  name: string;
  sku: string | null;
}

@Injectable()
export class KcImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: KcAuditService,
    private readonly articles: KcArticleService,
    private readonly products: KcProductService,
  ) {}

  private norm(s: string): string {
    return (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  private cleanFolderName(s: string): string {
    return (s || '')
      .replace(/^\d+[_-]/, '') // fuehrende Nummer wie "03_" entfernen
      .replace(/[_-]+/g, ' ')
      .trim();
  }

  /**
   * Leitet aus dem Ordnerpfad ein Produkt ab:
   * 1. Segment unter einem "Produkte"/"Products"-Ordner → das naechste Segment.
   * 2. sonst: ein Segment, das zu einem vorhandenen Produkt (Name/SKU) passt.
   * 3. sonst null (allgemeiner Wissenseintrag).
   */
  private detectProduct(path: string, products: ProductLite[]): string | null {
    const segs = path.split('/').slice(0, -1).filter(Boolean); // nur Ordner
    if (segs.length === 0) return null;

    const prodParentIdx = segs.findIndex((d) => /^(\d+[_-])?produkte?s?$/i.test(d) || /^(\d+[_-])?products?$/i.test(d));
    if (prodParentIdx >= 0 && segs[prodParentIdx + 1]) {
      return this.cleanFolderName(segs[prodParentIdx + 1]);
    }

    // Treffer gegen vorhandene Produkte (Name oder SKU im Ordnernamen enthalten)
    for (const seg of segs) {
      const n = this.norm(seg);
      for (const p of products) {
        const pn = this.norm(p.name);
        if (pn && (n.includes(pn) || pn.includes(n))) return p.name;
        if (p.sku && this.norm(p.sku).length >= 2 && n.includes(this.norm(p.sku))) return p.name;
      }
    }
    return null;
  }

  /**
   * Eine Markdown-Quelle (Datei oder ZIP-Eintrag) zu einem Vorschau-Eintrag
   * verarbeiten. Ohne DB-Zugriff — die Existenzpruefung erfolgt gesammelt in
   * preview() (vermeidet N+1-Abfragen bei Massen-Importen).
   */
  private buildEntry(fileName: string, raw: string, suggestedProductName: string | null): ImportPreviewEntry {
    const { frontMatter, content } = parseMarkdownFile(raw);
    const fmType = typeof frontMatter.type === 'string' && VALID_TYPES.has(frontMatter.type) ? frontMatter.type : 'article';
    const base = fileName.split('/').pop() || fileName;
    const title = (frontMatter.title as string) || base.replace(MD_RE, '');
    const knowledgeId = (frontMatter.id as string) || null;
    const tags = Array.isArray(frontMatter.tags) ? frontMatter.tags : [];
    const folder = fileName.split('/').slice(0, -1).join('/');

    return {
      fileName,
      title,
      knowledgeId,
      contentType: fmType,
      isNew: true, // wird in preview() gesammelt korrigiert
      existingId: null,
      tags,
      content,
      folder,
      suggestedProductName,
    };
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

    // Vorhandene Produkte einmal laden (fuer die Produkt-Erkennung).
    const existingProducts: ProductLite[] = (await this.prisma.kcProduct.findMany({
      where: { orgId, status: 'active' },
      select: { id: true, name: true, sku: true },
    })) as ProductLite[];

    for (const f of files) {
      const name = f.originalname || 'datei';
      const isZip = /\.zip$/i.test(name) || f.mimetype === 'application/zip' || f.mimetype === 'application/x-zip-compressed';

      if (isZip) {
        for (const entry of this.extractZip(f.buffer)) {
          if (out.length >= MAX_ENTRIES) break;
          const suggested = this.detectProduct(entry.path, existingProducts);
          out.push(this.buildEntry(entry.path, entry.text, suggested));
        }
      } else if (MD_RE.test(name)) {
        if (f.size > MAX_ENTRY_BYTES) continue;
        const suggested = this.detectProduct(name, existingProducts);
        out.push(this.buildEntry(name, f.buffer.toString('utf-8'), suggested));
      }
    }

    if (!out.length) throw new BadRequestException('Keine gültigen Markdown-Dateien gefunden (.md/.markdown/.txt oder ZIP mit solchen Dateien).');

    // Existenzpruefung gesammelt: eine Abfrage fuer alle Eintraege mit Front-Matter-ID.
    const knowledgeIds = [...new Set(out.map((e) => e.knowledgeId).filter((x): x is string => !!x))];
    if (knowledgeIds.length) {
      const existing = await this.prisma.kcArticle.findMany({
        where: { orgId, knowledgeId: { in: knowledgeIds } },
        select: { id: true, knowledgeId: true },
      });
      const byKid = new Map(existing.map((a) => [a.knowledgeId, a.id]));
      for (const e of out) {
        const hit = e.knowledgeId ? byKid.get(e.knowledgeId) : undefined;
        e.existingId = hit ?? null;
        e.isNew = !hit;
      }
    }
    return out;
  }

  /**
   * Importiert ausgewaehlte Eintraege. Importierte Inhalte sind IMMER Entwuerfe —
   * eine Datei kann sich NICHT selbst ueber Front Matter als freigegeben deklarieren.
   * Bestehende Eintraege werden nie ueberschrieben (nur 'new' oder 'skip').
   */
  /** Produkt per Name finden oder anlegen (cached pro Commit). */
  private async resolveProduct(
    ctx: KcAuthContext,
    name: string,
    cache: Map<string, { id: string; categoryId: string | null }>,
  ): Promise<{ id: string; categoryId: string | null }> {
    const key = this.norm(name);
    const hit = cache.get(key);
    if (hit) return hit;
    const existing = await this.prisma.kcProduct.findFirst({
      where: { orgId: ctx.orgId, name: { equals: name, mode: 'insensitive' } },
      select: { id: true, categoryId: true },
    });
    let resolved: { id: string; categoryId: string | null };
    if (existing) {
      resolved = { id: existing.id, categoryId: existing.categoryId };
    } else {
      const created = await this.products.create(ctx, { name, createStandardSections: false });
      resolved = { id: created.id, categoryId: created.categoryId };
    }
    cache.set(key, resolved);
    return resolved;
  }

  async commit(ctx: KcAuthContext, entries: CommitEntry[]) {
    if (!entries?.length) throw new BadRequestException('Nichts zu importieren');
    let created = 0;
    let skipped = 0;
    let products = 0;
    const productCache = new Map<string, { id: string; categoryId: string | null }>();

    // Zu erstellende Eintraege bestimmen und Wissens-IDs in EINEM Rutsch reservieren
    // (statt count+Suche pro Eintrag) — verhindert Timeouts bei grossen Importen.
    const toCreate = entries.filter((e) => e.resolution !== 'skip' && !!e.title?.trim());
    const reservedIds = await this.articles.reserveKnowledgeIds(ctx.orgId, toCreate.length);
    let idIdx = 0;

    for (const e of entries) {
      if (e.resolution === 'skip' || !e.title?.trim()) {
        skipped++;
        continue;
      }
      const contentType = e.contentType && VALID_TYPES.has(e.contentType) ? e.contentType : 'article';

      // Produkt-Ziel: Eintrag in die Produktakte (Ordner + Verknuepfung).
      let categoryId = e.categoryId ?? null;
      let productIds: string[] | undefined;
      if (e.productName?.trim()) {
        const before = productCache.size;
        const prod = await this.resolveProduct(ctx, e.productName.trim(), productCache);
        if (productCache.size > before) products++;
        categoryId = prod.categoryId ?? categoryId;
        productIds = [prod.id];
      }

      await this.articles.create(ctx, {
        title: e.title.trim(),
        contentMarkdown: e.content ?? '',
        contentType,
        status: 'draft', // erzwungen
        tags: e.tags ?? [],
        categoryId,
        productIds,
        knowledgeId: reservedIds[idIdx++],
      });
      created++;
    }
    await this.audit.log(ctx, {
      action: 'import.committed',
      entityType: 'import',
      summary: `${created} importiert, ${skipped} übersprungen${products ? `, ${products} Produkt(e) angelegt` : ''}`,
      metadata: { created, skipped, products },
    });
    return { created, skipped, products };
  }
}
