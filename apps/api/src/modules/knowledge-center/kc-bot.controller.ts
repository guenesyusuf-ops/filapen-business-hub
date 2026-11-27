import { Body, Controller, Get, Headers, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { KcBotAuthService } from './kc-bot-auth.service';
import { KcBotService } from './kc-bot.service';
import { KcExportService } from './kc-export.service';
import { buildBotOpenApi } from './kc-bot-openapi';

/**
 * Externe Bot-API fuer KI-Assistenten (Grokbot/CS-Bot „Lea").
 * Unter /api/knowledge-center/bot. Eigene Token-Authentifizierung (kein Hub-Login).
 * Liefert ausschliesslich AKTIVES, freigegebenes Wissen. Scopes: 'read' / 'suggest'.
 * Bots koennen Wissen niemals veroeffentlichen, aendern oder loeschen.
 */
@Controller('knowledge-center/bot')
export class KcBotController {
  constructor(
    private readonly botAuth: KcBotAuthService,
    private readonly bot: KcBotService,
    private readonly exportSvc: KcExportService,
  ) {}

  /** OpenAPI-3.1-Spezifikation (ohne Token — reine Dokumentation). */
  @Get('openapi.json')
  openapi() {
    return buildBotOpenApi();
  }

  /** Verbindung & Token pruefen (Basis-Endpunkt). Jeder gueltige Token genuegt. */
  @Get()
  async root(@Headers('authorization') authHeader: string) {
    const ctx = await this.botAuth.extractContext(authHeader);
    return this.bot.ping(ctx);
  }

  @Get('ping')
  async ping(@Headers('authorization') authHeader: string) {
    const ctx = await this.botAuth.extractContext(authHeader);
    return this.bot.ping(ctx);
  }

  @Get('release')
  async release(@Headers('authorization') authHeader: string) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'read');
    return this.bot.release(ctx.orgId);
  }

  @Get('categories')
  async categories(@Headers('authorization') authHeader: string) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'read');
    return this.bot.listCategories(ctx.orgId);
  }

  @Get('products')
  async products(@Headers('authorization') authHeader: string) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'read');
    return this.bot.listProducts(ctx.orgId);
  }

  @Get('products/:id')
  async product(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'read');
    return this.bot.getProduct(ctx.orgId, id);
  }

  @Get('entries')
  async entries(
    @Headers('authorization') authHeader: string,
    @Query('q') q?: string,
    @Query('productId') productId?: string,
    @Query('categoryId') categoryId?: string,
    @Query('type') type?: string,
    @Query('since') since?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'read');
    return this.bot.listEntries(ctx.orgId, {
      q,
      productId,
      categoryId,
      type,
      since,
      limit: limit ? parseInt(limit, 10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });
  }

  @Get('entries/:id')
  async entry(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'read');
    return this.bot.getEntry(ctx.orgId, id);
  }

  @Get('search')
  async search(
    @Headers('authorization') authHeader: string,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'read');
    if (!q?.trim()) return { items: [], total: 0, limit: 0, offset: 0, hasMore: false };
    return this.bot.listEntries(ctx.orgId, {
      q,
      limit: limit ? parseInt(limit, 10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });
  }

  @Get('export')
  async export(@Headers('authorization') authHeader: string, @Res() res: Response) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'read');
    const archive = await this.exportSvc.buildZip(ctx.orgId, { profile: 'active' });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="filapen-knowledge-active.zip"');
    archive.pipe(res);
    await archive.finalize();
  }

  @Get('suggestions')
  async ownSuggestions(
    @Headers('authorization') authHeader: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'suggest');
    return this.bot.listOwnSuggestions(ctx, {
      limit: limit ? parseInt(limit, 10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });
  }

  @Post('suggestions')
  async suggest(
    @Headers('authorization') authHeader: string,
    @Body()
    body: {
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
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'suggest');
    return this.bot.submitSuggestion(ctx, body);
  }
}
