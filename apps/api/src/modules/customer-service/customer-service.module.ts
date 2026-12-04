import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { IntegrationModule } from '../integration/integration.module';
import { StorageModule } from '../../common/storage/storage.module';
import { CsAttachmentService } from './cs-attachment.service';
import { CsShopifyService } from './cs-shopify.service';
import { CsBotAuthService } from './cs-auth';
import { CsAuditService } from './cs-audit.service';
import { CsService } from './cs.service';
import { CsTicketService } from './cs-ticket.service';
import { CsDraftService } from './cs-draft.service';
import { CsApprovalService } from './cs-approval.service';
import { CsStaffService } from './cs-staff.service';
import { CsReportService } from './cs-report.service';
import { CsSummaryService } from './cs-summary.service';
import { CsBotCredService } from './cs-botcred.service';
import { CsOrchestratorService } from './cs-orchestrator.service';
import { CsSchedulerService } from './cs-scheduler.service';
import { CsOutlookService } from './cs-outlook.service';
import { CustomerServiceController } from './customer-service.controller';
import { CsLeaController } from './cs-lea.controller';
import { CsGrokbotController } from './cs-grokbot.controller';

/**
 * KI-Kundenservice-Leitstelle (Phase 1A — Backend-Fundament).
 * Isoliert (cs_*-Tabellen, keine FK in Kern-Tabellen). Start im EINRICHTUNGSMODUS;
 * keine externen Aktionen. Getrennte Bot-Identitäten (csb_) für Lea und Grokbot.
 */
@Module({
  imports: [AuthModule, IntegrationModule, StorageModule],
  controllers: [CustomerServiceController, CsLeaController, CsGrokbotController],
  providers: [
    CsAttachmentService,
    CsBotAuthService,
    CsAuditService,
    CsService,
    CsTicketService,
    CsDraftService,
    CsApprovalService,
    CsStaffService,
    CsReportService,
    CsSummaryService,
    CsBotCredService,
    CsOrchestratorService,
    CsSchedulerService,
    CsOutlookService,
    CsShopifyService,
  ],
})
export class CustomerServiceModule {}
