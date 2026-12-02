import { Injectable, OnModuleInit, OnModuleDestroy, INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({
      log:
        process.env.NODE_ENV !== 'production'
          ? ['query', 'info', 'warn', 'error']
          : ['warn', 'error'],
      // Verbindungspool hart begrenzen. Der Supabase-Pooler (Session-Modus) erlaubt pro
      // Nutzer nur pool_size=15 Clients; ohne Begrenzung öffnet Prisma (CPU*2+1) und unter
      // Last (Rückstands-Verarbeitung + parallele Bot-Rückrufe) läuft der Pool über
      // („FATAL: max clients reached … pool_size: 15"). connection_limit unter 15 + ein
      // großzügigeres pool_timeout halten die App innerhalb des Limits und lassen Anfragen
      // kurz auf eine Verbindung warten, statt mit 500 abzubrechen. Per Env übersteuerbar
      // (DATABASE_URL mit eigenem connection_limit ODER CS_DB_CONNECTION_LIMIT).
      datasources: PrismaService.boundedDatasource(),
    });
  }

  /** DATABASE_URL mit erzwungener connection_limit/pool_timeout (nur falls nicht bereits gesetzt). */
  private static boundedDatasource(): { db: { url: string } } | undefined {
    const raw = process.env.DATABASE_URL;
    if (!raw) return undefined;
    try {
      const u = new URL(raw);
      if (!u.searchParams.has('connection_limit')) {
        const limit = Math.max(2, Math.min(12, parseInt(process.env.CS_DB_CONNECTION_LIMIT ?? '10', 10) || 10));
        u.searchParams.set('connection_limit', String(limit));
      }
      if (!u.searchParams.has('pool_timeout')) u.searchParams.set('pool_timeout', '20');
      return { db: { url: u.toString() } };
    } catch {
      return undefined; // ungültige URL → unverändert lassen, Prisma meldet den Fehler
    }
  }

  async onModuleInit(): Promise<void> {
    // Non-blocking Connect: verhindert dass ein langsamer DB-Handshake den
    // gesamten NestJS-Startup blockiert (Railway Healthcheck failed sonst,
    // neuer Container kommt nie hoch, alter bleibt aktiv). Prisma verbindet
    // ohnehin lazy bei der ersten echten Query.
    this.$connect().catch((err) => {
      // eslint-disable-next-line no-console
      console.warn(`[Prisma] initial $connect failed: ${err?.message}. Will connect lazily on first query.`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  enableShutdownHooks(app: INestApplication): void {
    process.on('beforeExit', async () => {
      await app.close();
    });
  }
}
