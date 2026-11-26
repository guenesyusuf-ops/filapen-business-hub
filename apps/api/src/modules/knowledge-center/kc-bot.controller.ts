import { Body, Controller, Get, Headers, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { KcBotAuthService } from './kc-bot-auth.service';
import { KcBotService } from './kc-bot.service';
import { KcExportService } from './kc-export.service';

/**
 * Externe Bot-API fuer KI-Assistenten (Grokbot/CS-Bot).
 * Unter /api/knowledge-center/bot. Eigene Token-Authentifizierung (kein Hub-Login).
 * Liefert ausschliesslich AKTIVES, freigegebenes Wissen. Scopes: 'read' / 'suggest'.
 * Keine echte Bot-Anbindung — nur die abgesicherte Grundlage.
 */
@Controller('knowledge-center/bot')
export class KcBotController {
  constructor(
    private readonly botAuth: KcBotAuthService,
    private readonly bot: KcBotService,
    private readonly exportSvc: KcExportService,
  ) {}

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
    @Query('type') type?: string,
  ) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'read');
    return this.bot.listEntries(ctx.orgId, { q, productId, type });
  }

  @Get('entries/:id')
  async entry(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'read');
    return this.bot.getEntry(ctx.orgId, id);
  }

  @Get('search')
  async search(@Headers('authorization') authHeader: string, @Query('q') q?: string) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'read');
    if (!q?.trim()) return [];
    return this.bot.listEntries(ctx.orgId, { q });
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

  @Post('suggestions')
  async suggest(
    @Headers('authorization') authHeader: string,
    @Body() body: { title: string; problem?: string; proposedSolution?: string; rationale?: string; productId?: string },
  ) {
    const ctx = await this.botAuth.extractContext(authHeader);
    this.botAuth.assertScope(ctx, 'suggest');
    return this.bot.submitSuggestion(ctx, body);
  }
}
