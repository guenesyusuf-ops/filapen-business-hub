import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { KcAuthContext } from './kc-auth-context';
import { KcAuditService } from './kc-audit.service';
import { safeName } from './kc-markdown.util';

/** Erlaubte Dateitypen (Allowlist) + Mapping auf eine grobe Kategorie. */
const ALLOWED: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/webp': 'image',
  'image/gif': 'image',
  'text/plain': 'text',
  'text/markdown': 'text',
  'text/csv': 'text',
  'application/msword': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
};

const MAX_BYTES = 50 * 1024 * 1024; // 50 MB

export interface UploadScope {
  articleId?: string | null;
  categoryId?: string | null;
  productId?: string | null;
  title?: string | null;
  description?: string | null;
}

@Injectable()
export class KcAttachmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: KcAuditService,
  ) {}

  async list(orgId: string, scope: { articleId?: string; categoryId?: string; productId?: string }) {
    const where: any = { orgId, archivedAt: null };
    if (scope.articleId) where.articleId = scope.articleId;
    if (scope.categoryId) where.categoryId = scope.categoryId;
    if (scope.productId) where.productId = scope.productId;
    return this.prisma.kcAttachment.findMany({ where, orderBy: { createdAt: 'desc' } });
  }

  async upload(ctx: KcAuthContext, file: Express.Multer.File | undefined, scope: UploadScope) {
    if (!file) throw new BadRequestException('Keine Datei empfangen');
    const mime = file.mimetype || 'application/octet-stream';
    const fileType = ALLOWED[mime];
    if (!fileType) {
      throw new BadRequestException(`Dateityp nicht erlaubt: ${mime}. Erlaubt: PDF, Bilder, TXT/MD/CSV, DOC/DOCX.`);
    }
    if (file.size > MAX_BYTES) {
      throw new BadRequestException(`Datei zu groß (max. ${MAX_BYTES / 1024 / 1024} MB).`);
    }
    if (scope.articleId) {
      const a = await this.prisma.kcArticle.findFirst({ where: { id: scope.articleId, orgId: ctx.orgId }, select: { id: true } });
      if (!a) throw new BadRequestException('Wissenseintrag nicht gefunden');
    }

    const clean = safeName(file.originalname || 'datei', 'datei');
    const storageKey = `kc/${ctx.orgId}/${Date.now()}-${clean}`;
    const fileUrl = await this.storage.upload(storageKey, file.buffer, mime);

    const row = await this.prisma.kcAttachment.create({
      data: {
        orgId: ctx.orgId,
        articleId: scope.articleId ?? null,
        categoryId: scope.categoryId ?? null,
        productId: scope.productId ?? null,
        fileName: file.originalname || clean,
        fileUrl,
        storageKey,
        fileSize: file.size,
        mimeType: mime,
        fileType,
        title: scope.title ?? null,
        description: scope.description ?? null,
        uploadedById: ctx.userId,
        uploadedByName: ctx.name,
      },
    });
    await this.audit.log(ctx, {
      action: 'attachment.uploaded',
      entityType: 'attachment',
      entityId: row.id,
      summary: row.fileName,
      metadata: { articleId: scope.articleId, productId: scope.productId },
    });
    return row;
  }

  /** Laedt eine Anhang-Datei als Stream (fuer authentifizierten Proxy-Download). */
  async getForDownload(orgId: string, id: string) {
    const att = await this.prisma.kcAttachment.findFirst({ where: { id, orgId } });
    if (!att) throw new NotFoundException('Dokument nicht gefunden');
    const obj = await this.storage.getObject(att.storageKey);
    return { att, obj };
  }

  async archive(ctx: KcAuthContext, id: string) {
    const att = await this.prisma.kcAttachment.findFirst({ where: { id, orgId: ctx.orgId } });
    if (!att) throw new NotFoundException('Dokument nicht gefunden');
    await this.prisma.kcAttachment.update({ where: { id }, data: { archivedAt: new Date() } });
    await this.audit.log(ctx, {
      action: 'attachment.archived',
      entityType: 'attachment',
      entityId: id,
      summary: att.fileName,
    });
    return { ok: true };
  }
}
