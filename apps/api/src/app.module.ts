import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma/prisma.module';
import { EmailModule } from './common/email/email.module';
import { FinanceModule } from './modules/finance/finance.module';
import { CreatorModule } from './modules/creator/creator.module';
import { InfluencerModule } from './modules/influencer/influencer.module';
import { ContentModule } from './modules/content/content.module';
import { AdminModule } from './modules/admin/admin.module';
import { AuthModule } from './modules/auth/auth.module';
import { IntegrationModule } from './modules/integration/integration.module';
import { StorageModule } from './common/storage/storage.module';
import { WorkManagementModule } from './modules/work-management/work-management.module';
import { WhiteboardModule } from './modules/whiteboard/whiteboard.module';
import { ScreenShareModule } from './modules/screen-share/screen-share.module';
import { InfluencerPerformanceModule } from './modules/influencer-performance/influencer-performance.module';
import { HomeModule } from './modules/home/home.module';
import { AiModule } from './modules/ai/ai.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { PurchaseModule } from './modules/purchase/purchase.module';
import { EmailMarketingModule } from './modules/email-marketing/email-marketing.module';
import { ShippingModule } from './modules/shipping/shipping.module';
import { SalesModule } from './modules/sales/sales.module';
import { FilapenSendModule } from './modules/filapen-send/send.module';
import { InvoiceModule } from './modules/invoice/invoice.module';
import { ReturnModule } from './modules/return/return.module';
import { NfcModule } from './modules/nfc/nfc.module';
import { PasswordModule } from './modules/password/password.module';
import { ProfitAnalysisModule } from './modules/profit-analysis/profit-analysis.module';
import { MetaAdsModule } from './modules/meta-ads/meta-ads.module';
import { DropshippingModule } from './modules/dropshipping/dropshipping.module';
import { KnowledgeCenterModule } from './modules/knowledge-center/knowledge-center.module';
import { CustomerServiceModule } from './modules/customer-service/customer-service.module';
import { HealthController } from './health.controller';
import { TelemetryModule } from './common/telemetry/telemetry.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: process.env.NODE_ENV === 'production' ? [] : ['../../.env', '.env'],
    }),

    ScheduleModule.forRoot(),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const redisUrl = config.get<string>('REDIS_URL');
        if (!redisUrl) {
          // No Redis configured → give BullMQ a connection that never tries to reconnect.
          // Without this, ioredis spams the log with ECONNREFUSED 127.0.0.1:6379 endlessly.
          // We don't actually enqueue jobs in this mode (backfill is fire-and-forget), so
          // workers staying offline is fine.
          console.log('[Startup] REDIS_URL not set — BullMQ queues run in offline mode (no retry spam)');
          return {
            connection: {
              host: '127.0.0.1',
              port: 6379,
              lazyConnect: true,
              enableOfflineQueue: false,
              maxRetriesPerRequest: 0,
              retryStrategy: () => null,
              reconnectOnError: () => false,
            },
          };
        }
        const url = new URL(redisUrl);
        return {
          connection: {
            host: url.hostname,
            port: parseInt(url.port),
            password: url.password || undefined,
            username: url.username || undefined,
          },
        };
      },
    }),

    PrismaModule,
    TelemetryModule,
    EmailModule,
    FinanceModule,
    CreatorModule,
    InfluencerModule,
    ContentModule,
    AdminModule,
    AuthModule,
    IntegrationModule,
    StorageModule,
    WorkManagementModule,
    WhiteboardModule,
    ScreenShareModule,
    InfluencerPerformanceModule,
    HomeModule,
    AiModule,
    DocumentsModule,
    PurchaseModule,
    EmailMarketingModule,
    ShippingModule,
    SalesModule,
    FilapenSendModule,
    InvoiceModule,
    ReturnModule,
    NfcModule,
    PasswordModule,
    ProfitAnalysisModule,
    MetaAdsModule,
    DropshippingModule,
    KnowledgeCenterModule,
    CustomerServiceModule,
  ],
  controllers: [HealthController],
  providers: [],
})
export class AppModule {}
