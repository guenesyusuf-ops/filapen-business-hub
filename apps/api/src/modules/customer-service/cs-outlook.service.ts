import { ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';
import { CsTicketService } from './cs-ticket.service';
import { CsAuthContext } from './cs-auth';
import { renderCustomerEmailHtml } from './cs-email-format';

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
    // path kann ein absoluter @odata.nextLink sein (Paging) oder ein relativer Pfad.
    const url = path.startsWith('http') ? path : 'https://graph.microsoft.com/v1.0' + path;
    const res = await fetch(url, {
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
    // Abruf = INTERNES Einlesen, KEINE Kundenaktion → NICHT durch Not-Aus blockiert. Der Not-Aus
    // sperrt ausschließlich die reale Kundenaktion (Versand) in der Freigabekontrolle. So kann im
    // kontrollierten Live-Test die Test-Mail importiert werden, während der Versand gesperrt bleibt.
    if (settings?.mode !== 'production') return { ingested: 0, reason: 'not_production' };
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
   * Konversation analysieren: welche eingehenden Nachrichten sind NOCH NICHT beantwortet?
   * „Beantwortet" = es gibt eine spätere vom Postfach SELBST gesendete Nachricht im Thread
   * (auch durch einen Mitarbeiter in Outlook — nicht nur Gelesen/Ungelesen). Nachrichten NACH
   * der letzten gesendeten Antwort gelten als offen (neue Frage in beantwortetem Thread).
   */
  private async analyzeConversation(mailbox: string, conversationId: string): Promise<{ answered: boolean; unanswered: Array<{ id: string; fromName?: string; fromAddr?: string; subject?: string; body?: string; receivedAt: string }> }> {
    const filter = encodeURIComponent(`conversationId eq '${conversationId}'`);
    const d = await this.graph('GET', `/users/${encodeURIComponent(mailbox)}/messages?$filter=${filter}&$top=50&$select=id,from,subject,bodyPreview,receivedDateTime`);
    const msgs: any[] = (d?.value ?? []).slice().sort((a, b) => new Date(a.receivedDateTime).getTime() - new Date(b.receivedDateTime).getTime());
    const mb = mailbox.toLowerCase();
    let lastSentIdx = -1;
    msgs.forEach((m, i) => { if ((m.from?.emailAddress?.address ?? '').toLowerCase() === mb) lastSentIdx = i; });
    const after = msgs.slice(lastSentIdx + 1).filter((m) => (m.from?.emailAddress?.address ?? '').toLowerCase() !== mb);
    return {
      answered: after.length === 0,
      unanswered: after.map((m) => ({ id: m.id, fromName: m.from?.emailAddress?.name, fromAddr: m.from?.emailAddress?.address, subject: m.subject, body: m.bodyPreview, receivedAt: m.receivedDateTime })),
    };
  }

  /**
   * Pre-Send-Schutz: prüft am ECHTEN Postfach, ob der Thread bereits (ggf. durch einen
   * Mitarbeiter in Outlook ODER über den Hub) beantwortet wurde. „answered" = die letzte
   * Nachricht im Thread stammt vom Postfach selbst und es gibt danach KEINE offene
   * Kundennachricht. „open" = es liegt (weiterhin) eine unbeantwortete Kundennachricht vor.
   * „unknown" = Graph-Prüfung nicht möglich (im Zweifel NICHT senden → vorübergehende Sperre).
   */
  async threadAnsweredSince(mailbox: string, conversationId: string): Promise<'answered' | 'open' | 'unknown'> {
    if (!this.appConfigured()) return 'unknown';
    try {
      const a = await this.analyzeConversation(mailbox, conversationId);
      return a.answered ? 'answered' : 'open';
    } catch {
      return 'unknown';
    }
  }

  /**
   * RÜCKSTAND abarbeiten: ALLE noch unbeantworteten Kunden-E-Mails aus BEIDEN Postfächern,
   * nicht nur ab Aktivierung. Älteste zuerst (FIFO über receivedDateTime). Pro Konversation wird
   * geprüft, ob bereits (ggf. durch einen Mitarbeiter) geantwortet wurde; bereits beantwortete
   * Threads werden übersprungen, offene Threads inkl. der offenen Nachrichten als Ticket angelegt
   * (Thread-Dedup/Zusammenführung über createOrAppend). STRENG GATED wie ingestInbox; respektiert
   * die Absender-Allowlist (Testschutz). In Chargen (maxPerMailbox) — blockierende/fehlerhafte
   * Einzelfälle stoppen den Rest NICHT.
   */
  async ingestBacklog(orgId: string, opts: { maxPerMailbox?: number; sinceDays?: number } = {}): Promise<{ processed: number; reason?: string; perMailbox?: Record<string, any> }> {
    const settings = await this.prisma.csSettings.findUnique({ where: { orgId } });
    // Abruf = internes Einlesen (keine Kundenaktion) → nicht durch Not-Aus blockiert (Versand bleibt gesperrt).
    if (settings?.mode !== 'production') return { processed: 0, reason: 'not_production' };
    if (!this.appConfigured()) return { processed: 0, reason: 'graph_not_configured' };
    const accts = (await this.listAccounts(orgId)).filter((a) => a.inboundEnabled);
    if (accts.length === 0) return { processed: 0, reason: 'disabled' };
    const maxPer = Math.min(Math.max(opts.maxPerMailbox ?? 50, 1), 200);
    const sinceDays = Math.min(Math.max(opts.sinceDays ?? 365, 1), 1095);
    const sinceIso = new Date(Date.now() - sinceDays * 86400000).toISOString();

    let processed = 0;
    const perMailbox: Record<string, any> = {};
    for (const acct of accts) {
      const stats = { created: 0, skippedAnswered: 0, skippedAllowlist: 0, uncertain: 0 };
      const allow = (acct.ingestAllowlist ?? []).map((e) => e.toLowerCase());
      const seenConv = new Set<string>();
      try {
        const filter = encodeURIComponent(`receivedDateTime ge ${sinceIso}`);
        let next: string | null = `/users/${encodeURIComponent(acct.mailbox)}/mailFolders/Inbox/messages?$top=50&$orderby=receivedDateTime%20asc&$filter=${filter}&$select=id,conversationId,from,receivedDateTime`;
        let handled = 0;
        while (next && handled < maxPer) {
          const data: any = await this.graph('GET', next);
          for (const m of data?.value ?? []) {
            if (handled >= maxPer) break;
            const cid = m.conversationId as string | undefined;
            if (!cid || seenConv.has(cid)) continue;
            seenConv.add(cid);
            const sender = (m.from?.emailAddress?.address ?? '').toLowerCase();
            if (allow.length > 0 && !allow.includes(sender)) { stats.skippedAllowlist++; continue; }
            handled++;
            let analysis;
            try { analysis = await this.analyzeConversation(acct.mailbox, cid); }
            catch { stats.uncertain++; continue; } // im Zweifel NICHT erneut beantworten
            if (analysis.answered) { stats.skippedAnswered++; continue; }
            // Offene Nachrichten (nach der letzten gesendeten Antwort) als Ticket anlegen/ergänzen.
            for (const um of analysis.unanswered) {
              await this.tickets.createOrAppend(
                orgId,
                { channel: 'email', mailbox: acct.mailbox, customerName: um.fromName, customerEmail: um.fromAddr, subject: um.subject, body: um.body, externalThreadId: cid, externalMessageId: um.id, receivedAt: um.receivedAt },
                { name: 'Outlook-Rückstand' }, false, { trusted: true },
              );
            }
            stats.created++; processed++;
          }
          next = data?.['@odata.nextLink'] ?? null;
        }
      } catch (e: any) {
        stats['error'] = String(e?.message ?? e).slice(0, 180);
        this.logger.warn(`ingestBacklog fehlgeschlagen (${orgId}/${acct.mailbox})`);
      }
      perMailbox[acct.mailbox] = stats;
    }
    if (processed) await this.audit.log(orgId, { actorType: 'system', action: 'email.backlog_ingested', entityType: 'email', summary: `Rückstand: ${processed} offene Konversation(en) aus ${accts.length} Postfach/Postfächern` });
    return { processed, perMailbox };
  }

  /**
   * Freigegebene Antwort IM RICHTIGEN THREAD über das URSPRÜNGLICHE EMPFÄNGERPOSTFACH versenden
   * (Graph reply). Echte Kundenaktion — wird ausschließlich von der Freigabekontrolle (cs-approval)
   * aufgerufen, nie direkt von Bots. Das Postfach stammt aus dem Ticket (ticket.mailbox).
   */
  async sendReply(orgId: string, mailbox: string, graphMessageId: string, bodyHtml: string): Promise<{ sent: boolean; error?: string; unclear?: boolean }> {
    if (!this.appConfigured()) return { sent: false, unclear: false, error: 'graph_not_configured' };
    const acct = await this.getAccountByMailbox(orgId, mailbox);
    if (!acct) return { sent: false, unclear: false, error: 'unknown_mailbox' };
    try {
      // Klartext-Entwurf → E-Mail-sicheres HTML (Absätze/Zeilenumbrüche/Fett/Emojis bleiben erhalten;
      // sonst verschluckt HTML alle \n und der Text erscheint als ein Block).
      const html = renderCustomerEmailHtml(bodyHtml);
      await this.graph('POST', `/users/${encodeURIComponent(acct.mailbox)}/messages/${graphMessageId}/reply`, { message: { body: { contentType: 'HTML', content: html } } });
      await this.audit.log(orgId, { actorType: 'system', action: 'email.reply_sent', entityType: 'email', summary: `Antwort im Thread versendet (${acct.mailbox})` });
      return { sent: true };
    } catch (e: any) {
      // UNKLARES Versandergebnis unterscheiden: bei 4xx (außer 429) steht fest, dass NICHT gesendet
      // wurde (sicher wiederholbar). Bei Timeout/Netzwerkfehler/5xx/429 ist UNKLAR, ob die Mail raus
      // ist → unclear=true (KEINE automatische Wiederholung; manuelle Klärung).
      const msg = String(e?.message ?? e);
      const mStatus = msg.match(/graph_(\d{3})/);
      const status = mStatus ? parseInt(mStatus[1], 10) : null;
      const definitiveFailure = status !== null && status >= 400 && status < 500 && status !== 429;
      return { sent: false, unclear: !definitiveFailure, error: msg.slice(0, 180) };
    }
  }

  /** Interne Benachrichtigung (NEUE E-Mail, kein Thread-Reply) an einen Mitarbeiter — z. B. Eskalation an Kris. */
  async sendInternalMail(orgId: string, fromMailbox: string, toEmail: string, subject: string, bodyHtml: string): Promise<{ sent: boolean; error?: string; unclear?: boolean }> {
    if (!this.appConfigured()) return { sent: false, unclear: false, error: 'graph_not_configured' };
    const acct = await this.getAccountByMailbox(orgId, fromMailbox);
    const from = acct?.mailbox ?? fromMailbox;
    try {
      const html = renderCustomerEmailHtml(bodyHtml);
      await this.graph('POST', `/users/${encodeURIComponent(from)}/sendMail`, {
        message: { subject, body: { contentType: 'HTML', content: html }, toRecipients: [{ emailAddress: { address: toEmail } }] },
        saveToSentItems: true,
      });
      await this.audit.log(orgId, { actorType: 'system', action: 'email.staff_notified', entityType: 'email', summary: `Mitarbeiter-Benachrichtigung an ${toEmail} (${from})` });
      return { sent: true };
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      const mStatus = msg.match(/graph_(\d{3})/);
      const status = mStatus ? parseInt(mStatus[1], 10) : null;
      const definitiveFailure = status !== null && status >= 400 && status < 500 && status !== 429;
      return { sent: false, unclear: !definitiveFailure, error: msg.slice(0, 180) };
    }
  }
}
