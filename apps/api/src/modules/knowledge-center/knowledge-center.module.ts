import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { StorageModule } from '../../common/storage/storage.module';
import { KnowledgeCenterController } from './knowledge-center.controller';
import { KnowledgeCenterService } from './knowledge-center.service';
import { KcCategoryService } from './kc-category.service';
import { KcProductService } from './kc-product.service';
import { KcArticleService } from './kc-article.service';
import { KcSuggestionService } from './kc-suggestion.service';
import { KcAttachmentService } from './kc-attachment.service';
import { KcExportService } from './kc-export.service';
import { KcImportService } from './kc-import.service';
import { KcBotAuthService } from './kc-bot-auth.service';
import { KcBotService } from './kc-bot.service';
import { KcBotController } from './kc-bot.controller';
import { KcAuditService } from './kc-audit.service';

/**
 * Filapen Knowledge Center — zentrale Unternehmenswissensdatenbank.
 *
 * Phase B (Kern): Ordnerstruktur, Produktwissensakten, Wissenseintraege mit
 * Markdown-Inhalt + Versions-Historie, Status (draft/active/archived), Suche,
 * Dashboard, Audit-Log. Bewusst isoliert (kc_*-Tabellen, keine FK in Kern-Tabellen).
 *
 * Folgephasen: strukturierte Regeln, Dokumente (R2), Export/Import (ZIP/Manifest),
 * abgesicherte Bot-API.
 */
@Module({
  imports: [AuthModule, StorageModule],
  controllers: [KnowledgeCenterController, KcBotController],
  providers: [
    KnowledgeCenterService,
    KcCategoryService,
    KcProductService,
    KcArticleService,
    KcSuggestionService,
    KcAttachmentService,
    KcExportService,
    KcImportService,
    KcBotAuthService,
    KcBotService,
    KcAuditService,
  ],
  exports: [KnowledgeCenterService],
})
export class KnowledgeCenterModule {}
