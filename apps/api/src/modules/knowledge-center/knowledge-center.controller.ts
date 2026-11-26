import { Body, Controller, Get, Headers, Param, Patch, Post, Query } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { extractAuthContext, assertCanWrite } from './kc-auth-context';
import { KnowledgeCenterService } from './knowledge-center.service';
import { KcCategoryService } from './kc-category.service';
import { KcProductService } from './kc-product.service';
import { KcArticleService } from './kc-article.service';
import { KcSuggestionService } from './kc-suggestion.service';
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
