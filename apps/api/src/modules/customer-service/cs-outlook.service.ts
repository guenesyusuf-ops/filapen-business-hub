import { ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';
import { CsTicketService } from './cs-ticket.service';
import { CsAuthContext } from './cs-auth';

/**
 * Zentrale Outlook-Anbindung über Microsoft Graph (App-only / Client-Credentials).
 *
 * MANDANTENTRENNUNG: je Org ein ODER MEHRERE Postfächer (cs_email_accounts, eindeutig je
 * (org_id, mailbox)). Die zentralen App-Zugangsdaten stammen AUSSCHLIESSLICH aus der
 * Serverumgebung (MS_GRAPH_TENANT_ID / MS_GRAPH_CLIENT_ID / MS_GRAPH_CLIENT_SECRET) —
 * niemals hartcodiert, niemals in der DB, niemals geloggt.
 *
 * SICHERHEIT:
 *  - Eingehende Mails werden NUR im Produktivbetrieb (mode=production), bei deaktiviertem
 *    Not-Aus und ausdrücklich freigeschaltetem Postfach (inboundEnabled) abgerufen. Im
 *    Einrichtungsmodus werden KEINE echten Kundendaten geladen.
 *  - Das Versenden (sendReply) ist eine echte Kundenaktion und wird NICHT direkt exponiert;
 *    es läuft ausschließlich über die serverseitige Freigabekontrolle (cs-approval). Lea/Grokbot
 *    haben keinen direkten Schreibzugriff auf Graph.
 */
@Injectable()
export class CsOutlookService {
  private readonly logger = new Logger('CsOutlook');
  private tokenCache?: { token: string; exp: number };

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: CsAuditService,
    private readonly tickets: CsTicketService,
  ) {}

  /** Sind die zentralen App-Zugangsdaten in der Serverumgebung vorhanden? (nur Boolean) */
  appConfigured(): boolean {
    return !!(process.env.MS_GRAPH_TENANT_ID && process.env.MS_GRAPH_CLIENT_ID && process.env.MS_GRAPH_CLIENT_SECRET);
  }

  /** Alle Postfächer der Org. */
  async listAccounts(orgId: string) {
    return this.prisma.csEmailAccount.findMany({ where: { orgId }, orderBy: { mailbox: 'asc' } });
  }

  /** Ein bestimmtes Postfach der Org (für Reply-Routing). */
  async getAccountByMailbox(orgId: string, mailbox: string) {
    return this.prisma.csEmailAccount.findFirst({ where: { orgId, mailbox } });
  }

  /** Nur-Lese-Status (keine Geheimnisse): App konfiguriert? Welche Postfächer? Freischaltung? Letzter Sync? */
  async status(orgId: string) {
    const accts = await this.listAccounts(orgId);
    return {
      provider: 'microsoft',
      appConfigured: this.appConfigured(),
      accounts: accts.map((a) => ({ mailbox: a.mailbox, purpose: a.purpose, inboundEnabled: a.inboundEnabled, ingestAllowlist: a.ingestAllowlist, lastSyncedAt: a.lastSyncedAt, lastMessageReceivedAt: a.lastMessageReceivedAt, lastSyncError: a.lastSyncError })),
    };
  }

  /** Postfach konfigurieren/freischalten (Owner/Admin). Mehrere je Org möglich. Speichert KEINE Zugangsdaten. */
  async setAccount(ctx: CsAuthContext, input: { mailbox?: string; purpose?: string; inboundEnabled?: boolean; ingestAllowlist?: string[] }) {
    const mailbox = (input.mailbox ?? '').trim().toLowerCase();
    if (!mailbox) throw new ForbiddenException('mailbox erforderlich');
    const existing = await this.getAccountByMailbox(ctx.orgId, mailbox);
    const purpose = input.purpose === 'marketing' ? 'marketing' : input.purpose === 'service' ? 'service' : existing?.purpose ?? 'service';
    const inboundEnabled = input.inboundEnabled ?? existing?.inboundEnabled ?? false;
    const allowlist = input.ingestAllowlist !== undefined
      ? input.ingestAllowlist.map((e) => e.trim().toLowerCase()).filter(Boolean)
      : (existing?.ingestAllowlist ?? []);

    // Beim ERSTMALIGEN/erneuten Einschalten des Abrufs die Wasserlinie auf JETZT setzen,
    // damit KEINE alten E-Mails automatisch verarbeitet werden (nur ab Aktivierung eingehende).
    const enablingNow = inboundEnabled && existing?.inboundEnabled !== true;
    const watermark = enablingNow ? { lastMessageReceivedAt: new Date() } : {};

    const acct = existing
      ? await this.prisma.csEmailAccount.update({ where: { id: existing.id }, data: { purpose, inboundEnabled, ingestAllowlist: allowlist, ...watermark } })
      : await this.prisma.csEmailAccount.create({ data: { orgId: ctx.orgId, mailbox, purpose, inboundEnabled, ingestAllowlist: allowlist, createdBy: ctx.userId, createdByName: ctx.name, ...(inboundEnabled ? { lastMessageReceivedAt: new Date() } : {}) } });
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: 'email.account_configured', entityType: 'email', entityId: acct.id, summary: `Postfach ${acct.mailbox} (${acct.purpose}, inbound=${acct.inboundEnabled}, allowlist=${allowlist.length}${enablingNow ? ', Wasserlinie=jetzt' : ''})` });
    return this.status(ctx.orgId);
  }

  // --- Microsoft Graph HTTP ---------------------------------------------------
  private async token(): Promise<string> {
    if (this.tokenCache && this.tokenCache.exp > Date.now() + 60_000) return this.tokenCache.token;
    const tenant = process.env.MS_GRAPH_TENANT_ID, cid = process.env.MS_GRAPH_CLIENT_ID, sec = process.env.MS_GRAPH_CLIENT_SECRET;
    if (!tenant || !cid || !sec) throw new ServiceUnavailableException('Microsoft-Graph-App nicht konfiguriert (MS_GRAPH_*).');
    const form = new URLSearchParams({ client_id: cid, client_secret: sec, grant_type: 'client_credentials', scope: 'https://graph.microsoft.com/.default' });
    const res = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(), signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new ServiceUnavailableException(`Microsoft-Graph-Token fehlgeschlagen (${res.status})`);
    const j: any = await res.json();
    this.tokenCache = { token: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
    return j.access_token;
  }

  private async graph(method: string, path: string, body?: any): Promise<any> {
    const tok = await this.token();
    const res = await fetch('https://graph.microsoft.com/v1.0' + path, {
      method,
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`graph_${res.status}: ${t.slice(0, 180)}`);
    }
    const ct = res.headers.get('content-type') ?? '';
    return ct.includes('application/json') ? res.json() : null;
  }

  /**
   * Verbindungstest EINES Postfachs (nur lesend). Nutzt die MAIL-geschützte Route
   * GET /users/{mailbox}/mailFolders/inbox?$select=id — funktioniert mit eingeschränkten
   * Mail-Rechten (Mail.Read), ohne Verzeichnis-Berechtigung (User.Read.All). Lädt KEINE Mails.
   */
  private async testMailbox(orgId: string, mailbox: string) {
    try {
      const f = await this.graph('GET', `/users/${encodeURIComponent(mailbox)}/mailFolders/inbox?$select=id`);
      await this.audit.log(orgId, { actorType: 'user', action: 'email.connection_test', entityType: 'email', summary: `OK: ${mailbox}` });
      return { mailbox, ok: true, folderId: f?.id ?? null };
    } catch (e: any) {
      return { mailbox, ok: false, reason: 'graph_error', error: String(e?.message ?? e).slice(0, 180) };
    }
  }

  /**
   * Verbindungstest (Owner/Admin, nur lesend). Ohne mailbox werden ALLE konfigurierten
   * Postfächer der Org getestet; mit mailbox genau dieses. Lädt KEINE Mails/sendet nichts.
   */
  async testConnection(orgId: string, mailbox?: string) {
    if (!this.appConfigured()) return { ok: false, reason: 'graph_not_configured', results: [] as any[] };
    const targets = mailbox
      ? [{ mailbox: mailbox.trim().toLowerCase() }]
      : await this.listAccounts(orgId);
    if (targets.length === 0) return { ok: false, reason: 'no_account', results: [] as any[] };
    const results = [];
    for (const t of targets) results.push(await this.testMailbox(orgId, t.mailbox));
    return { ok: results.every((r) => r.ok), results };
  }

  /**
   * Eingehende Mails abrufen → Tickets erzeugen/ergänzen. STRENG GATED: nur Produktivbetrieb,
   * Not-Aus aus, Postfach freigeschaltet, App konfiguriert. Sonst passiert NICHTS (keine echten
   * Kundendaten im Einrichtungsmodus).
   */
  async ingestInbox(orgId: string): Promise<{ ingested: number; reason?: string; perMailbox?: Record<string, number> }> {
    const settings = await this.prisma.csSettings.findUnique({ where: { orgId } });
    if (settings?.mode !== 'production' || settings?.killSwitch) return { ingested: 0, reason: 'not_production_or_notaus' };
    if (!this.appConfigured()) return { ingested: 0, reason: 'graph_not_configured' };
    const accts = (await this.listAccounts(orgId)).filter((a) => a.inboundEnabled);
    if (accts.length === 0) return { ingested: 0, reason: 'disabled' };

    let total = 0;
    const perMailbox: Record<string, number> = {};
    for (const acct of accts) {
      perMailbox[acct.mailbox] = 0;
      try {
        const since = acct.lastMessageReceivedAt ?? new Date(Date.now() - 24 * 3600 * 1000);
        const filter = encodeURIComponent(`receivedDateTime gt ${since.toISOString()}`);
        const data = await this.graph('GET', `/users/${encodeURIComponent(acct.mailbox)}/mailFolders/Inbox/messages?$top=25&$orderby=receivedDateTime%20asc&$filter=${filter}&$select=id,conversationId,subject,from,receivedDateTime,bodyPreview,internetMessageId`);
        const msgs: any[] = data?.value ?? [];
        const allow = (acct.ingestAllowlist ?? []).map((e) => e.toLowerCase());
        let maxTs = since;
        for (const m of msgs) {
          const from = m.from?.emailAddress ?? {};
          // Absender-Allowlist (kontrollierter Live-Test): ist sie gesetzt, werden NUR diese
          // Absender verarbeitet. Nicht-zugelassene Mails werden übersprungen, aber die
          // Wasserlinie rückt trotzdem vor (sie gelten als gesehen, nicht erneut geprüft).
          const sender = (from.address ?? '').toLowerCase();
          if (allow.length > 0 && !allow.includes(sender)) {
            const ts0 = new Date(m.receivedDateTime);
            if (ts0 > maxTs) maxTs = ts0;
            continue;
          }
          await this.tickets.createOrAppend(
            orgId,
            // mailbox = empfangendes Postfach → Reply geht später über dasselbe Postfach/denselben Thread.
            { channel: 'email', mailbox: acct.mailbox, customerName: from.name ?? undefined, customerEmail: from.address ?? undefined, subject: m.subject ?? undefined, body: m.bodyPreview ?? undefined, externalThreadId: m.conversationId ?? undefined, externalMessageId: m.id, receivedAt: m.receivedDateTime },
            { name: 'Outlook' },
            false,
            { trusted: true },
          );
          perMailbox[acct.mailbox]++;
          total++;
          const ts = new Date(m.receivedDateTime);
          if (ts > maxTs) maxTs = ts;
        }
        await this.prisma.csEmailAccount.update({ where: { id: acct.id }, data: { lastSyncedAt: new Date(), lastMessageReceivedAt: maxTs, lastSyncError: null, lastSyncErrorAt: null } });
      } catch (e: any) {
        await this.prisma.csEmailAccount.update({ where: { id: acct.id }, data: { lastSyncError: String(e?.message ?? e).slice(0, 500), lastSyncErrorAt: new Date() } }).catch(() => undefined);
        this.logger.warn(`ingestInbox fehlgeschlagen (${orgId}/${acct.mailbox})`);
      }
    }
    if (total) await this.audit.log(orgId, { actorType: 'system', action: 'email.ingested', entityType: 'email', summary: `${total} Nachricht(en) aus Outlook (${accts.length} Postfach/Postfächer)` });
    return { ingested: total, perMailbox };
  }

  /**
   * Freigegebene Antwort IM RICHTIGEN THREAD über das URSPRÜNGLICHE EMPFÄNGERPOSTFACH versenden
   * (Graph reply). Echte Kundenaktion — wird ausschließlich von der Freigabekontrolle (cs-approval)
   * aufgerufen, nie direkt von Bots. Das Postfach stammt aus dem Ticket (ticket.mailbox).
   */
  async sendReply(orgId: string, mailbox: string, graphMessageId: string, bodyHtml: string): Promise<{ sent: boolean; error?: string }> {
    if (!this.appConfigured()) return { sent: false, error: 'graph_not_configured' };
    const acct = await this.getAccountByMailbox(orgId, mailbox);
    if (!acct) return { sent: false, error: 'unknown_mailbox' };
    try {
      await this.graph('POST', `/users/${encodeURIComponent(acct.mailbox)}/messages/${graphMessageId}/reply`, { message: { body: { contentType: 'HTML', content: bodyHtml } } });
      await this.audit.log(orgId, { actorType: 'system', action: 'email.reply_sent', entityType: 'email', summary: `Antwort im Thread versendet (${acct.mailbox})` });
      return { sent: true };
    } catch (e: any) {
      return { sent: false, error: String(e?.message ?? e).slice(0, 180) };
    }
  }
}
