import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { AuthService } from '../auth/auth.service';
import { extractAuthContext, assertCanWrite, assertOwnerOrAdmin } from './kc-auth-context';
import { KnowledgeCenterService } from './knowledge-center.service';
import { KcCategoryService } from './kc-category.service';
import { KcProductService } from './kc-product.service';
import { KcArticleService } from './kc-article.service';
import { KcSuggestionService } from './kc-suggestion.service';
import { KcAttachmentService } from './kc-attachment.service';
import { KcExportService } from './kc-export.service';
import { KcImportService } from './kc-import.service';
import { KcBotService } from './kc-bot.service';
import { KcAuditService } from './kc-audit.service';

/**
 * Filapen Knowledge Center — internes Hub-Modul (Owner/Admin/Mitarbeiter).
 * Auth pro Handler via extractAuthContext (eigenes JWT-Schema, kein globaler Guard).
 * Alle Queries sind org-gescoped. Schreiben: alle ausser viewer (assertCanWrite).
 */
@Controller('knowledge-center')
export class KnowledgeCenterController {
  constructor(
    private readonly auth: AuthService,
    private readonly kc: KnowledgeCenterService,
    private readonly categories: KcCategoryService,
    private readonly products: KcProductService,
    private readonly articles: KcArticleService,
    private readonly suggestions: KcSuggestionService,
    private readonly attachments: KcAttachmentService,
    private readonly exportSvc: KcExportService,
    private readonly importSvc: KcImportService,
    private readonly bot: KcBotService,
    private readonly audit: KcAuditService,
  ) {}

  // --- Dashboard -----------------------------------------------------------
  @Get('dashboard')
  async dashboard(@Headers('authorization') authHeader: string) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.kc.dashboard(orgId);
  }

  // --- Kategorien / Ordner -------------------------------------------------
  @Get('categories')
  async listCategories(
    @Headers('authorization') authHeader: string,
    @Query('includeArchived') includeArchived?: string,
  ) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.categories.list(orgId, includeArchived === 'true');
  }

  @Post('categories')
  async createCategory(@Headers('authorization') authHeader: string, @Body() body: any) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.categories.create(ctx, body);
  }

  @Patch('categories/:id')
  async updateCategory(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Body() body: any,
  ) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.categories.update(ctx, id, body);
  }

  @Post('categories/:id/archive')
  async archiveCategory(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.categories.archive(ctx, id);
  }

  @Post('categories/:id/restore')
  async restoreCategory(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.categories.restore(ctx, id);
  }

  // --- Produktakten --------------------------------------------------------
  @Get('products')
  async listProducts(
    @Headers('authorization') authHeader: string,
    @Query('includeArchived') includeArchived?: string,
  ) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.products.list(orgId, includeArchived === 'true');
  }

  @Get('products/:id')
  async getProduct(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.products.get(orgId, id);
  }

  @Post('products')
  async createProduct(@Headers('authorization') authHeader: string, @Body() body: any) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.products.create(ctx, body);
  }

  @Patch('products/:id')
  async updateProduct(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Body() body: any,
  ) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.products.update(ctx, id, body);
  }

  @Post('products/:id/archive')
  async archiveProduct(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.products.archive(ctx, id);
  }

  // --- Wissenseintraege ----------------------------------------------------
  @Get('articles')
  async listArticles(
    @Headers('authorization') authHeader: string,
    @Query('status') status?: string,
    @Query('categoryId') categoryId?: string,
    @Query('productId') productId?: string,
    @Query('contentType') contentType?: string,
    @Query('tag') tag?: string,
    @Query('q') q?: string,
    @Query('includeArchived') includeArchived?: string,
  ) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.articles.list(orgId, {
      status,
      categoryId,
      productId,
      contentType,
      tag,
      q,
      includeArchived: includeArchived === 'true',
    });
  }

  @Get('articles/:id')
  async getArticle(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.articles.get(orgId, id);
  }

  @Post('articles')
  async createArticle(@Headers('authorization') authHeader: string, @Body() body: any) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.articles.create(ctx, body);
  }

  @Patch('articles/:id')
  async updateArticle(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Body() body: any,
  ) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.articles.update(ctx, id, body);
  }

  @Post('articles/bulk-status')
  async bulkArticleStatus(
    @Headers('authorization') authHeader: string,
    @Body() body: { ids: string[]; status: 'draft' | 'active' | 'archived' },
  ) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.articles.bulkSetStatus(ctx, body?.ids ?? [], body?.status);
  }

  @Post('articles/bulk-delete')
  async bulkDeleteArticles(
    @Headers('authorization') authHeader: string,
    @Body() body: { ids: string[] },
  ) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.articles.bulkDelete(ctx, body?.ids ?? []);
  }

  @Delete('articles/:id')
  async deleteArticle(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.articles.delete(ctx, id);
  }

  @Post('articles/:id/status')
  async setArticleStatus(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Body() body: { status: 'draft' | 'active' | 'archived' },
  ) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.articles.setStatus(ctx, id, body.status);
  }

  @Get('articles/:id/versions')
  async listVersions(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.articles.listVersions(orgId, id);
  }

  @Post('articles/:id/restore-version')
  async restoreVersion(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Body() body: { versionId: string },
  ) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.articles.restoreVersion(ctx, id, body.versionId);
  }

  @Get('versions/:id')
  async getVersion(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.articles.getVersion(orgId, id);
  }

  // --- Suche ---------------------------------------------------------------
  @Get('search')
  async search(@Headers('authorization') authHeader: string, @Query('q') q?: string) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    if (!q?.trim()) return [];
    return this.articles.list(orgId, { q, limit: 50 });
  }

  // --- Dokumente (Anhaenge) ------------------------------------------------
  @Get('attachments')
  async listAttachments(
    @Headers('authorization') authHeader: string,
    @Query('articleId') articleId?: string,
    @Query('categoryId') categoryId?: string,
    @Query('productId') productId?: string,
  ) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.attachments.list(orgId, { articleId, categoryId, productId });
  }

  @Post('attachments/upload')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 50 * 1024 * 1024 } }))
  async uploadAttachment(
    @Headers('authorization') authHeader: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: { articleId?: string; categoryId?: string; productId?: string; title?: string; description?: string },
  ) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.attachments.upload(ctx, file, {
      articleId: body?.articleId || null,
      categoryId: body?.categoryId || null,
      productId: body?.productId || null,
      title: body?.title || null,
      description: body?.description || null,
    });
  }

  @Get('attachments/:id/download')
  async downloadAttachment(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Query('inline') inline: string | undefined,
    @Res() res: Response,
  ) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    const { att, obj } = await this.attachments.getForDownload(orgId, id);
    res.setHeader('Content-Type', att.mimeType || obj.contentType || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `${inline === '1' ? 'inline' : 'attachment'}; filename="${encodeURIComponent(att.fileName)}"`,
    );
    if (att.fileSize) res.setHeader('Content-Length', String(att.fileSize));
    res.setHeader('Cache-Control', 'private, no-store');
    obj.body.pipe(res);
  }

  @Post('attachments/:id/archive')
  async archiveAttachment(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.attachments.archive(ctx, id);
  }

  // --- Export --------------------------------------------------------------
  @Get('articles/:id/export')
  async exportArticle(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    const { fileName, content } = await this.exportSvc.exportArticle(orgId, id);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileName)}"`);
    res.send(content);
  }

  @Get('export')
  async exportZip(
    @Headers('authorization') authHeader: string,
    @Query('profile') profile: string | undefined,
    @Query('categoryId') categoryId: string | undefined,
    @Query('productId') productId: string | undefined,
    @Res() res: Response,
  ) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    const archive = await this.exportSvc.buildZip(orgId, {
      profile: profile === 'active' ? 'active' : 'full',
      categoryId,
      productId,
    });
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="filapen-knowledge-${date}.zip"`);
    archive.pipe(res);
    await archive.finalize();
  }

  // --- Import --------------------------------------------------------------
  @Post('import/preview')
  @UseInterceptors(FilesInterceptor('files', 50, { limits: { fileSize: 30 * 1024 * 1024 } }))
  async importPreview(
    @Headers('authorization') authHeader: string,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.importSvc.preview(orgId, files);
  }

  @Post('import/commit')
  async importCommit(@Headers('authorization') authHeader: string, @Body() body: { entries: any[] }) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.importSvc.commit(ctx, body?.entries ?? []);
  }

  // --- Lernsystem / Regelvorschläge ---------------------------------------
  @Get('suggestions')
  async listSuggestions(@Headers('authorization') authHeader: string, @Query('status') status?: string) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.suggestions.list(orgId, status);
  }

  @Post('suggestions')
  async createSuggestion(@Headers('authorization') authHeader: string, @Body() body: any) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.suggestions.create(ctx, body);
  }

  @Post('suggestions/:id/status')
  async setSuggestionStatus(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Body() body: { status: 'new' | 'reviewing' | 'approved' | 'rejected' | 'deferred' | 'converted' },
  ) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.suggestions.updateStatus(ctx, id, body.status);
  }

  @Post('suggestions/:id/convert')
  async convertSuggestion(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Body() body: { categoryId?: string | null; contentType?: string },
  ) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.suggestions.convertToArticle(ctx, id, body ?? {});
  }

  @Get('suggestions/:id/review')
  async reviewSuggestion(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.suggestions.getReview(orgId, id);
  }

  @Post('suggestions/:id/apply')
  async applySuggestion(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Body()
    body: {
      changes?: Array<{ articleId: string; proposedTitle?: string | null; proposedContent?: string | null; acknowledgedVersion?: number }>;
      categoryId?: string | null;
      contentType?: string;
    },
  ) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertCanWrite(ctx.role);
    return this.suggestions.applySuggestion(ctx, id, body ?? {});
  }

  // --- Bot-Zugaenge (nur Owner/Admin) -------------------------------------
  @Get('bot-credentials')
  async listBotCredentials(@Headers('authorization') authHeader: string) {
    const { orgId, role } = extractAuthContext(authHeader, this.auth);
    assertOwnerOrAdmin(role);
    return this.bot.listCredentials(orgId);
  }

  @Post('bot-credentials')
  async createBotCredential(
    @Headers('authorization') authHeader: string,
    @Body() body: { name: string; scopes?: string[]; expiresInDays?: number | null },
  ) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.bot.createCredential(ctx, body);
  }

  @Post('bot-credentials/:id/revoke')
  async revokeBotCredential(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const ctx = extractAuthContext(authHeader, this.auth);
    assertOwnerOrAdmin(ctx.role);
    return this.bot.revokeCredential(ctx, id);
  }

  // --- Audit ---------------------------------------------------------------
  @Get('audit')
  async listAudit(
    @Headers('authorization') authHeader: string,
    @Query('entityType') entityType?: string,
    @Query('entityId') entityId?: string,
    @Query('action') action?: string,
  ) {
    const { orgId } = extractAuthContext(authHeader, this.auth);
    return this.audit.list(orgId, { entityType, entityId, action });
  }
}
