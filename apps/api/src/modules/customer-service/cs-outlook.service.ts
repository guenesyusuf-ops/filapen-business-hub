import { ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';
import { CsTicketService } from './cs-ticket.service';
import { CsOrchestratorService } from './cs-orchestrator.service';
import { CsAuthContext } from './cs-auth';
import { renderCustomerEmailHtml } from './cs-email-format';
import { ticketAgeCutoff, isCompanyAddress, isTechnicalSender, extractCustomerEmailFromText, extractCustomerNameFromText, isNdrMail, MARKETING_MAILBOX } from './cs-wait.util';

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
    private readonly orchestrator: CsOrchestratorService,
  ) {}

  /**
   * AB3: Mitarbeiter-ANTWORT auf eine interne E-Mail dem URSPRUNGSticket zuordnen. Markiert eine offene
   * Mitarbeiteranfrage als beantwortet (mit dem tatsächlichen Antworttext/Verfasser), setzt das Ticket auf
   * „In Bearbeitung" (Lea muss die Entscheidung umsetzen) und reiht den bestehenden Folgeauftrag staff_answered
   * für Lea ein. Zählt NIEMALS als Kundenantwort. Nicht jede Antwort schließt automatisch alle Anfragen —
   * nur die (älteste) offene Anfrage dieses Tickets wird fortgeschrieben.
   */
  private async linkStaffEmailReply(orgId: string, ticketId: string, reply: { from: string; subject: string; body: string }): Promise<void> {
    const sr = await this.prisma.csStaffRequest.findFirst({ where: { orgId, ticketId, status: 'open' }, orderBy: { createdAt: 'asc' }, select: { id: true } });
    if (sr) {
      await this.prisma.csStaffRequest.update({ where: { id: sr.id }, data: { status: 'answered', answer: (reply.body || reply.subject || '').slice(0, 2000), answeredBy: reply.from, answeredAt: new Date() } }).catch(() => undefined);
      await this.orchestrator.enqueue(orgId, { type: 'staff_answered', targetRole: 'lea', ticketId, dedupKey: `staffanswer:${sr.id}`, payload: { staffRequestId: sr.id, source: 'email_reply' } }).catch(() => undefined);
      await this.orchestrator.wakeRole(orgId, 'lea').catch(() => undefined);
    }
    // Ticketstatus: nach einer Mitarbeiterentscheidung ist WIR am Zug (Lea setzt um) — nicht der Kunde.
    await this.prisma.csTicket.update({ where: { id: ticketId }, data: { status: 'in_progress', assignee: 'lea' } }).catch(() => undefined);
  }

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

  private async graph(method: string, path: string, body?: any, extraHeaders?: Record<string, string>): Promise<any> {
    // path kann ein absoluter @odata.nextLink sein (Paging) oder ein relativer Pfad.
    const url = path.startsWith('http') ? path : 'https://graph.microsoft.com/v1.0' + path;
    // Drosselung/ vorübergehende Serverfehler respektieren: bei 429/503 mit Retry-After
    // (bzw. Backoff) bis zu 3x erneut versuchen, statt den Lauf abzubrechen.
    const maxAttempts = 3;
    for (let attempt = 1; ; attempt++) {
      const tok = await this.token();
      const res = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', ...(extraHeaders ?? {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) {
        const ct = res.headers.get('content-type') ?? '';
        return ct.includes('application/json') ? res.json() : null;
      }
      if ((res.status === 429 || res.status === 503) && attempt < maxAttempts) {
        const ra = parseInt(res.headers.get('retry-after') ?? '', 10);
        const waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 20000) : Math.min(1000 * 2 ** (attempt - 1), 8000);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      const t = await res.text().catch(() => '');
      throw new Error(`graph_${res.status}: ${t.slice(0, 180)}`);
    }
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
  /** Adressen ALLER konfigurierten Postfächer (lowercase) — zum Ausschluss eigener Nachrichten. */
  private async ownMailboxAddresses(orgId: string): Promise<Set<string>> {
    const accts = await this.listAccounts(orgId);
    return new Set(accts.map((a) => (a.mailbox ?? '').toLowerCase()).filter((x) => x.length > 0));
  }

  async ingestInbox(orgId: string): Promise<{ ingested: number; reason?: string; perMailbox?: Record<string, number> }> {
    const settings = await this.prisma.csSettings.findUnique({ where: { orgId } });
    // Abruf = INTERNES Einlesen, KEINE Kundenaktion → NICHT durch Not-Aus blockiert. Der Not-Aus
    // sperrt ausschließlich die reale Kundenaktion (Versand) in der Freigabekontrolle. So kann im
    // kontrollierten Live-Test die Test-Mail importiert werden, während der Versand gesperrt bleibt.
    if (settings?.mode !== 'production') return { ingested: 0, reason: 'not_production' };
    if (!this.appConfigured()) return { ingested: 0, reason: 'graph_not_configured' };
    const accts = (await this.listAccounts(orgId)).filter((a) => a.inboundEnabled);
    if (accts.length === 0) return { ingested: 0, reason: 'disabled' };
    // EIGENE Postfachadressen (beide Postfächer) — damit eigene AUSGEHENDE Antworten, die im
    // Posteingang auftauchen, NIEMALS als eingehende Kundennachricht importiert werden.
    const ownAddrs = await this.ownMailboxAddresses(orgId);
    const ageCut = ticketAgeCutoff().getTime(); // 30-Tage-Grenze: ältere Mails gar nicht erst importieren

    let total = 0;
    const perMailbox: Record<string, number> = {};
    const marketingPaused = !!(settings as any)?.marketingPaused;
    for (const acct of accts) {
      perMailbox[acct.mailbox] = 0;
      // Marketing-Postfach pausiert → nicht importieren (Wasserlinie bleibt stehen; bei Fortsetzung
      // werden die zwischenzeitlichen Mails regulär nachgeholt, kein Datenverlust).
      if (marketingPaused && acct.mailbox.toLowerCase() === MARKETING_MAILBOX) continue;
      try {
        const since = acct.lastMessageReceivedAt ?? new Date(Date.now() - 24 * 3600 * 1000);
        const filter = encodeURIComponent(`receivedDateTime gt ${since.toISOString()}`);
        // VOLLSTÄNDIGER Nachrichtentext (body.content) statt der auf 255 Zeichen gekürzten
        // bodyPreview. Prefer-Header liefert den Body als reinen Text (kein HTML).
        const data = await this.graph('GET', `/users/${encodeURIComponent(acct.mailbox)}/mailFolders/Inbox/messages?$top=25&$orderby=receivedDateTime%20asc&$filter=${filter}&$select=id,conversationId,subject,from,receivedDateTime,body,bodyPreview,internetMessageId`, undefined, { Prefer: 'outlook.body-content-type="text"' });
        const msgs: any[] = data?.value ?? [];
        const allow = (acct.ingestAllowlist ?? []).map((e) => e.toLowerCase());
        let maxTs = since;
        for (const m of msgs) {
          const from = m.from?.emailAddress ?? {};
          // Absender-Allowlist (kontrollierter Live-Test): ist sie gesetzt, werden NUR diese
          // Absender verarbeitet. Nicht-zugelassene Mails werden übersprungen, aber die
          // Wasserlinie rückt trotzdem vor (sie gelten als gesehen, nicht erneut geprüft).
          const sender = (from.address ?? '').toLowerCase();
          // EIGENE ausgehende Nachricht (von einem unserer Postfächer) → NIE als Kundennachricht
          // importieren. Verhindert Doppelantworten, falsche Fristneustarts und Reaktivierung
          // bereits beantworteter Tickets. Wasserlinie rückt trotzdem vor.
          if (ownAddrs.has(sender)) {
            const ts0 = new Date(m.receivedDateTime);
            if (ts0 > maxTs) maxTs = ts0;
            continue;
          }
          if (allow.length > 0 && !allow.includes(sender)) {
            const ts0 = new Date(m.receivedDateTime);
            if (ts0 > maxTs) maxTs = ts0;
            continue;
          }
          // ALTERSGRENZE beim Import: Nachricht älter als 30 Tage → kein Ticket anlegen.
          // Wasserlinie trotzdem vorrücken (gilt als gesehen, nicht erneut geprüft).
          if (new Date(m.receivedDateTime).getTime() < ageCut) {
            const ts0 = new Date(m.receivedDateTime);
            if (ts0 > maxTs) maxTs = ts0;
            continue;
          }
          // AB6/#5: UNZUSTELLBARKEITSMELDUNG (NDR/Bounce). Absender ist ein Mailserver (postmaster/
          // mailer-daemon) bzw. der Betreff signalisiert eine fehlgeschlagene Zustellung. Solche Nachrichten
          // sind KEINE Kundenanfrage und dürfen NICHT als neues Ticket angelegt werden. Der ursprüngliche
          // Versand wird NICHT als erfolgreich zugestellt behandelt: wir ordnen die Meldung – soweit die
          // fehlgeschlagene Adresse im Text erkennbar ist – dem betreffenden Ticket zu und setzen es wieder
          // in Bearbeitung (Zustellung nicht bestätigt).
          // WICHTIG: nicht auf Kunden-Formulierungen hereinfallen (siehe isNdrMail).
          if (isNdrMail(from.address, m.subject)) {
            const ndrBody = (m.body?.content ?? m.bodyPreview) ?? '';
            const failed = extractCustomerEmailFromText(ndrBody) ?? (ndrBody.match(/[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}/i)?.[0] ?? null);
            if (failed) {
              const target = await this.prisma.csTicket.findFirst({ where: { orgId, customerEmail: failed.toLowerCase(), status: { notIn: ['age_excluded'] } }, orderBy: { lastCustomerMessageAt: 'desc' }, select: { id: true, ticketNo: true } });
              if (target) {
                const lastSend = await this.prisma.csExecution.findFirst({ where: { orgId, ticketId: target.id, actionType: 'send_email', status: 'succeeded', simulated: false }, orderBy: { createdAt: 'desc' } });
                if (lastSend) await this.prisma.csExecution.update({ where: { id: lastSend.id }, data: { detail: { ...(lastSend.detail as any), delivered: false, ndr: true, ndrAt: m.receivedDateTime, failedRecipient: failed } } }).catch(() => undefined);
                await this.prisma.csTicketMessage.create({ data: { orgId, ticketId: target.id, direction: 'internal', author: 'system', fromAddress: from.address ?? undefined, externalMessageId: m.id, subject: `Unzustellbar: ${m.subject ?? ''}`.slice(0, 500), body: ndrBody.slice(0, 2000) || undefined, receivedAt: m.receivedDateTime } }).catch(() => undefined);
                // Zustellung nicht bestätigt → Anliegen nicht als erledigt behandeln; zurück in Bearbeitung.
                await this.prisma.csTicket.update({ where: { id: target.id }, data: { status: 'in_progress', assignee: 'lea', resolvedAt: null, resolvedReason: null } }).catch(() => undefined);
                await this.audit.log(orgId, { actorType: 'system', action: 'email.ndr_linked', entityType: 'ticket', entityId: target.id, ticketId: target.id, summary: `Unzustellbarkeitsmeldung für ${failed} dem Ticket ${target.ticketNo} zugeordnet — Versand NICHT bestätigt, Ticket wieder in Bearbeitung` }).catch(() => undefined);
              } else {
                await this.audit.log(orgId, { actorType: 'system', action: 'email.ndr_unmatched', entityType: 'email', summary: `Unzustellbarkeitsmeldung (${failed}) — kein passendes Ticket gefunden` }).catch(() => undefined);
              }
            }
            const ts0 = new Date(m.receivedDateTime);
            if (ts0 > maxTs) maxTs = ts0;
            continue; // NDR erzeugt nie ein Kundenticket
          }
          // AB3: ANTWORT EINES MITARBEITERS auf eine interne E-Mail (Absender = Firmenadresse, z. B.
          // kris@/yusuf@filapen.de). Solche Nachrichten sind KEINE Kundenanfragen und dürfen NICHT als neues
          // Kundenticket angelegt werden. Passt die conversationId zu einer zuvor versendeten internen
          // E-Mail (gespeichert als interne Nachricht mit externalThreadId), wird die Antwort dem
          // URSPRUNGSticket als interne Mitarbeiterantwort zugeordnet und ein Folgeauftrag für Lea erzeugt.
          if (isCompanyAddress(from.address) && !ownAddrs.has(sender)) {
            const conv = (m.conversationId ?? '').toString();
            const internalMsg = conv ? await this.prisma.csTicketMessage.findFirst({ where: { orgId, direction: 'internal', externalThreadId: conv }, orderBy: { createdAt: 'desc' }, select: { ticketId: true } }) : null;
            if (internalMsg?.ticketId) {
              const already = await this.prisma.csTicketMessage.findFirst({ where: { orgId, ticketId: internalMsg.ticketId, externalMessageId: m.id }, select: { id: true } });
              if (!already) {
                const staffBody = (m.body?.content ?? m.bodyPreview) ?? '';
                await this.prisma.csTicketMessage.create({ data: { orgId, ticketId: internalMsg.ticketId, direction: 'internal', author: 'staff', fromAddress: from.address ?? undefined, externalThreadId: conv, externalMessageId: m.id, subject: m.subject ?? undefined, body: staffBody || undefined, receivedAt: m.receivedDateTime } }).catch(() => undefined);
                await this.linkStaffEmailReply(orgId, internalMsg.ticketId, { from: from.address ?? '', body: staffBody, subject: m.subject ?? '' }).catch(() => undefined);
                await this.audit.log(orgId, { actorType: 'system', action: 'ticket.staff_email_reply_linked', entityType: 'ticket', entityId: internalMsg.ticketId, ticketId: internalMsg.ticketId, summary: `Mitarbeiterantwort (${from.address}) der internen E-Mail dem Ursprungsticket zugeordnet (kein neues Ticket, keine Kundenantwort)` }).catch(() => undefined);
              }
            }
            const ts0 = new Date(m.receivedDateTime);
            if (ts0 > maxTs) maxTs = ts0;
            continue; // Firmenabsender erzeugt NIE ein Kundenticket
          }
          // KONTAKTFORMULAR-KUNDENZUORDNUNG: ist der Absender technisch (z. B. mailer@shopify.com),
          // die ECHTE Kundenadresse aus dem Formular-Body extrahieren (für korrekte Zuordnung + exakte
          // Kundenantwort-Erkennung). fromAddress bleibt der tatsächliche Umschlag-Absender.
          const bodyText = (m.body?.content ?? m.bodyPreview) ?? '';
          const technical = isTechnicalSender(from.address);
          const realCustomerEmail = technical ? extractCustomerEmailFromText(bodyText) : null;
          // §FT-1284: bei Kontaktformular/technischem Absender den echten Namen aus dem Body lesen.
          const realCustomerName = technical ? extractCustomerNameFromText(bodyText) : null;
          await this.tickets.createOrAppend(
            orgId,
            // mailbox = empfangendes Postfach → Reply geht später über dasselbe Postfach/denselben Thread.
            { channel: 'email', mailbox: acct.mailbox, customerName: (realCustomerName ?? from.name) ?? undefined, customerEmail: (realCustomerEmail ?? from.address) ?? undefined, fromAddress: from.address ?? undefined, subject: m.subject ?? undefined, body: bodyText || undefined, externalThreadId: m.conversationId ?? undefined, externalMessageId: m.id, receivedAt: m.receivedDateTime },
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
   * RECOVERY (Importlücke): Aktive Tickets OHNE importierte Kundennachricht, aber mit bekanntem Outlook-Thread,
   * erneut aus Outlook nachladen. Verhindert „leere" Tickets, die endlos Entwurfsaufträge erzeugen
   * (z. B. FT-0763). Lädt NUR eingehende (nicht eigene) Nachrichten des Threads und hängt sie am
   * bestehenden Ticket an (createOrAppend, Thread-Dedup). Keine Reaktivierung, keine Löschung.
   * Existiert in Outlook keine passende Nachricht, bleibt das Ticket ohne Nachricht → wird von der
   * Entwurfsübergabe ausgeschlossen (kein erneuter Auftrag).
   */
  async recoverMissingInboundMessages(orgId: string, opts: { max?: number } = {}): Promise<{ candidates: number; recovered: number; stillEmpty: number }> {
    if (!this.appConfigured()) return { candidates: 0, recovered: 0, stillEmpty: 0 };
    const max = Math.max(1, Math.min(opts.max ?? 10, 30));
    const cutoff = ticketAgeCutoff();
    const rows = await this.prisma.$queryRaw<Array<{ id: string; mailbox: string; thread: string }>>`
      SELECT t.id, t.mailbox, t.external_thread_id AS thread
      FROM cs_tickets t
      WHERE t.org_id = ${orgId}::uuid
        AND t.status NOT IN ('resolved','age_excluded')
        AND t.mailbox IS NOT NULL AND t.external_thread_id IS NOT NULL
        AND t.last_customer_message_at >= ${cutoff}
        AND NOT EXISTS (SELECT 1 FROM cs_ticket_messages m WHERE m.ticket_id = t.id AND m.direction = 'inbound')
      ORDER BY t.last_customer_message_at DESC
      LIMIT ${max}`;
    if (!rows.length) return { candidates: 0, recovered: 0, stillEmpty: 0 };
    const ownAddrs = await this.ownMailboxAddresses(orgId);
    const ageCut = ticketAgeCutoff().getTime();
    let recovered = 0; let stillEmpty = 0;
    for (const r of rows) {
      let imported = 0;
      try {
        const filter = encodeURIComponent(`conversationId eq '${r.thread}'`);
        const d = await this.graph('GET', `/users/${encodeURIComponent(r.mailbox)}/messages?$filter=${filter}&$top=50&$select=id,conversationId,subject,from,toRecipients,receivedDateTime,body,bodyPreview,internetMessageId`, undefined, { Prefer: 'outlook.body-content-type="text"' });
        const msgs: any[] = (d?.value ?? []).sort((a: any, b: any) => new Date(a.receivedDateTime).getTime() - new Date(b.receivedDateTime).getTime());
        for (const m of msgs) {
          const from = m.from?.emailAddress ?? {};
          const sender = (from.address ?? '').toLowerCase();
          if (!sender || ownAddrs.has(sender)) continue; // eigene ausgehende Nachrichten nie als Kundennachricht
          if (new Date(m.receivedDateTime).getTime() < ageCut) continue; // Altersgrenze wahren
          const bodyText = (m.body?.content ?? m.bodyPreview) ?? '';
          const realCustomerEmail = isTechnicalSender(from.address) ? extractCustomerEmailFromText(bodyText) : null;
          await this.tickets.createOrAppend(
            orgId,
            { channel: 'email', mailbox: r.mailbox, customerName: from.name ?? undefined, customerEmail: (realCustomerEmail ?? from.address) ?? undefined, fromAddress: from.address ?? undefined, subject: m.subject ?? undefined, body: bodyText || undefined, externalThreadId: m.conversationId ?? r.thread, externalMessageId: m.id, receivedAt: m.receivedDateTime },
            { name: 'Outlook-Recovery' },
            false,
            { trusted: true },
          );
          imported++;
        }
      } catch { /* vorübergehender Graph-Fehler → nächster Takt */ }
      if (imported > 0) recovered++; else stillEmpty++;
    }
    await this.audit.log(orgId, { actorType: 'system', action: 'email.recovered_missing', entityType: 'email', summary: `Importlücke geprüft: ${rows.length} Ticket(s) ohne Kundennachricht, ${recovered} nachgeladen, ${stillEmpty} weiterhin ohne Nachricht in Outlook` }).catch(() => undefined);
    return { candidates: rows.length, recovered, stillEmpty };
  }

  /**
   * Konversation analysieren: welche eingehenden Nachrichten sind NOCH NICHT beantwortet?
   * „Beantwortet" = es gibt eine spätere vom Postfach SELBST gesendete Nachricht im Thread
   * (auch durch einen Mitarbeiter in Outlook — nicht nur Gelesen/Ungelesen). Nachrichten NACH
   * der letzten gesendeten Antwort gelten als offen (neue Frage in beantwortetem Thread).
   */
  private async analyzeConversation(mailbox: string, conversationId: string, customerEmail?: string | null): Promise<{ answered: boolean; outboundCount: number; unanswered: Array<{ id: string; fromName?: string; fromAddr?: string; subject?: string; body?: string; receivedAt: string }> }> {
    const filter = encodeURIComponent(`conversationId eq '${conversationId}'`);
    // VOLLSTÄNDIGER Body (body.content als Text) statt der 255-Zeichen-bodyPreview. Empfänger
    // (toRecipients/ccRecipients) werden mitgeladen, um ECHTE Kundenantworten von INTERNEN E-Mails
    // zu unterscheiden (siehe unten).
    const d = await this.graph('GET', `/users/${encodeURIComponent(mailbox)}/messages?$filter=${filter}&$top=50&$select=id,from,toRecipients,ccRecipients,subject,body,bodyPreview,receivedDateTime`, undefined, { Prefer: 'outlook.body-content-type="text"' });
    const msgs: any[] = (d?.value ?? []).slice().sort((a, b) => new Date(a.receivedDateTime).getTime() - new Date(b.receivedDateTime).getTime());
    const mb = mailbox.toLowerCase();
    // EINDEUTIGE Kundenantwort-Erkennung (Priorität 2): Eine vom Postfach gesendete Nachricht zählt NUR
    // dann als echte KUNDENANTWORT, wenn sie TATSÄCHLICH AN DIE KUNDENADRESSE ging. Ist die Kundenadresse
    // bekannt (und keine technische Absenderadresse wie mailer@shopify.com), muss ein Empfänger exakt
    // dieser Adresse entsprechen. Ist sie unbekannt/technisch, gilt ersatzweise: mindestens ein EXTERNER
    // Empfänger (Domain ≠ Firmendomain). KRITISCH (Block 8): interne E-Mails, Weiterleitungen an kris@/
    // yusuf@, Notizen und Arbeitsanweisungen (nur Firmendomain-Empfänger) sind NIEMALS eine Kundenantwort.
    const custEmail = customerEmail && !isTechnicalSender(customerEmail) ? customerEmail.toLowerCase().trim() : null;
    const recipientsOf = (m: any): string[] => [...(m.toRecipients ?? []), ...(m.ccRecipients ?? [])]
      .map((r: any) => String(r?.emailAddress?.address ?? '').toLowerCase()).filter(Boolean);
    const isCustomerAnswer = (m: any): boolean => {
      if ((m.from?.emailAddress?.address ?? '').toLowerCase() !== mb) return false;
      const rcpts = recipientsOf(m);
      if (custEmail) return rcpts.includes(custEmail); // exakt an die Kundenadresse
      return rcpts.some((a) => !isCompanyAddress(a)); // sonst: mind. ein externer Empfänger
    };
    let lastSentIdx = -1;
    let outboundCount = 0;
    msgs.forEach((m, i) => { if (isCustomerAnswer(m)) { lastSentIdx = i; outboundCount++; } });
    // Offene Kundennachrichten = eingehende Nachrichten (NICHT vom Postfach) nach der letzten echten Kundenantwort.
    const after = msgs.slice(lastSentIdx + 1).filter((m) => (m.from?.emailAddress?.address ?? '').toLowerCase() !== mb);
    return {
      answered: after.length === 0,
      outboundCount, // Anzahl ECHTER Kundenantworten im Thread (vom Postfach an die Kundenadresse)
      unanswered: after.map((m) => ({ id: m.id, fromName: m.from?.emailAddress?.name, fromAddr: m.from?.emailAddress?.address, subject: m.subject, body: (m.body?.content ?? m.bodyPreview), receivedAt: m.receivedDateTime })),
    };
  }

  /**
   * Pre-Send-Schutz: prüft am ECHTEN Postfach, ob der Thread bereits (ggf. durch einen
   * Mitarbeiter in Outlook ODER über den Hub) beantwortet wurde. „answered" = die letzte
   * Nachricht im Thread stammt vom Postfach selbst und es gibt danach KEINE offene
   * Kundennachricht. „open" = es liegt (weiterhin) eine unbeantwortete Kundennachricht vor.
   * „unknown" = Graph-Prüfung nicht möglich (im Zweifel NICHT senden → vorübergehende Sperre).
   */
  async threadAnsweredSince(mailbox: string, conversationId: string, customerEmail?: string | null): Promise<'answered' | 'open' | 'unknown'> {
    if (!this.appConfigured()) return 'unknown';
    try {
      const a = await this.analyzeConversation(mailbox, conversationId, customerEmail);
      return a.answered ? 'answered' : 'open';
    } catch {
      return 'unknown';
    }
  }

  /**
   * Thread-Antwortinfo für den Pre-Send-Schutz: Anzahl AUSGEHENDER Nachrichten im Thread und ob
   * die letzte Nachricht vom Kunden stammt. Der Aufrufer vergleicht outboundCount mit den EIGENEN
   * protokollierten Sendungen: liegt outboundCount darüber, hat ein MITARBEITER zusätzlich geantwortet
   * (→ nicht erneut senden). Eigene Zwischenbescheide blockieren die finale Antwort dadurch NICHT.
   */
  async threadOutboundInfo(mailbox: string, conversationId: string, customerEmail?: string | null): Promise<{ outboundCount: number; lastIsCustomer: boolean } | 'unknown'> {
    if (!this.appConfigured()) return 'unknown';
    try {
      const a = await this.analyzeConversation(mailbox, conversationId, customerEmail);
      return { outboundCount: a.outboundCount, lastIsCustomer: !a.answered };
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

    const ownAddrs = await this.ownMailboxAddresses(orgId);
    let processed = 0;
    const perMailbox: Record<string, any> = {};
    for (const acct of accts) {
      const stats = { created: 0, skippedAnswered: 0, skippedAllowlist: 0, skippedExisting: 0, skippedOwn: 0, skippedAged: 0, uncertain: 0, scanned: 0, pages: 0 };
      const allow = (acct.ingestAllowlist ?? []).map((e) => e.toLowerCase());
      const seenConv = new Set<string>();
      try {
        const filter = encodeURIComponent(`receivedDateTime ge ${sinceIso}`);
        let next: string | null = `/users/${encodeURIComponent(acct.mailbox)}/mailFolders/Inbox/messages?$top=50&$orderby=receivedDateTime%20asc&$filter=${filter}&$select=id,conversationId,from,receivedDateTime`;
        // FORTSCHRITT: maxPer begrenzt die Zahl NEUER Threads pro Lauf (nicht die Zahl der
        // betrachteten Nachrichten). Bereits importierte Threads werden günstig per DB
        // übersprungen (KEIN Graph-Aufruf) und zählen NICHT gegen maxPer — sonst stagniert
        // der Import, weil jeder Lauf dieselben ersten N bereits importierten Threads prüft.
        let createdThisRun = 0;
        // Sicherheitsnetz gegen Endlos-Paging bei sehr großen Postfächern.
        const maxPages = 200;
        while (next && createdThisRun < maxPer && stats.pages < maxPages) {
          const data: any = await this.graph('GET', next);
          stats.pages++;
          for (const m of data?.value ?? []) {
            if (createdThisRun >= maxPer) break;
            const cid = m.conversationId as string | undefined;
            if (!cid || seenConv.has(cid)) continue;
            seenConv.add(cid);
            stats.scanned++;
            const sender = (m.from?.emailAddress?.address ?? '').toLowerCase();
            if (ownAddrs.has(sender)) { stats.skippedOwn++; continue; } // eigene ausgehende Nachricht
            if (allow.length > 0 && !allow.includes(sender)) { stats.skippedAllowlist++; continue; }
            // Bereits importierter Thread? → günstig überspringen (kein Graph, kein maxPer-Verbrauch).
            const existing = await this.prisma.csTicket.findFirst({ where: { orgId, externalThreadId: cid }, select: { id: true } });
            if (existing) { stats.skippedExisting++; continue; }
            let analysis;
            try { analysis = await this.analyzeConversation(acct.mailbox, cid); }
            catch { stats.uncertain++; continue; } // im Zweifel NICHT erneut beantworten
            if (analysis.answered) { stats.skippedAnswered++; continue; }
            // ALTERSGRENZE beim Import: liegt die NEUESTE offene Kundennachricht älter als 30 Tage,
            // wird KEIN Ticket angelegt (kein Rückstand aus vergangenen Monaten).
            const newestOpen = analysis.unanswered.reduce((mx, u) => Math.max(mx, new Date(u.receivedAt).getTime()), 0);
            if (newestOpen > 0 && newestOpen < ticketAgeCutoff().getTime()) { stats.skippedAged++; continue; }
            // Offene Nachrichten (nach der letzten gesendeten Antwort) als Ticket anlegen/ergänzen.
            for (const um of analysis.unanswered) {
              await this.tickets.createOrAppend(
                orgId,
                { channel: 'email', mailbox: acct.mailbox, customerName: um.fromName, customerEmail: um.fromAddr, fromAddress: um.fromAddr, subject: um.subject, body: um.body, externalThreadId: cid, externalMessageId: um.id, receivedAt: um.receivedAt },
                { name: 'Outlook-Rückstand' }, false, { trusted: true },
              );
            }
            stats.created++; createdThisRun++; processed++;
          }
          next = data?.['@odata.nextLink'] ?? null;
        }
        stats['morePages'] = !!next; // true = weitere Seiten offen (nächster Lauf macht weiter)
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
   * NACHLADEN vollständiger Nachrichtentexte für bereits importierte, auf 255 Zeichen
   * abgeschnittene Nachrichten (Alt-Import über bodyPreview). KEINE neuen Tickets, KEINE
   * Kundenaktion — reine Datenreparatur am echten Postfach. Idempotent (nur length=255),
   * in Chargen (maxMessages). Gibt die betroffenen Ticket-IDs zurück, damit die Orchestrierung
   * darauf basierende Entwürfe/Freigaben erneut prüfen lassen kann.
   */
  async backfillTruncatedBodies(orgId: string, opts: { maxMessages?: number } = {}): Promise<{ reason?: string; candidates: number; repaired: number; failed: number; affectedTicketIds: string[]; morePending: boolean }> {
    const empty = { candidates: 0, repaired: 0, failed: 0, affectedTicketIds: [] as string[], morePending: false };
    const settings = await this.prisma.csSettings.findUnique({ where: { orgId } });
    if (settings?.mode !== 'production') return { ...empty, reason: 'not_production' };
    if (!this.appConfigured()) return { ...empty, reason: 'graph_not_configured' };
    const max = Math.min(Math.max(opts.maxMessages ?? 40, 1), 200);
    const rows = await this.prisma.$queryRaw<Array<{ id: string; emid: string; ticketId: string; mailbox: string | null }>>`
      SELECT m.id, m.external_message_id AS emid, m.ticket_id AS "ticketId", t.mailbox
      FROM cs_ticket_messages m JOIN cs_tickets t ON t.id = m.ticket_id
      WHERE m.org_id = ${orgId}::uuid AND m.direction='inbound'
        AND m.external_message_id IS NOT NULL AND length(m.body) = 255 AND m.body_complete = false
      LIMIT ${max + 1}`;
    const batch = rows.slice(0, max);
    const morePending = rows.length > max;
    let repaired = 0; let failed = 0;
    const affected = new Set<string>();
    for (const r of batch) {
      if (!r.mailbox) { failed++; continue; }
      try {
        const d = await this.graph('GET', `/users/${encodeURIComponent(r.mailbox)}/messages/${encodeURIComponent(r.emid)}?$select=body,bodyPreview`, undefined, { Prefer: 'outlook.body-content-type="text"' });
        const full: string | null = d?.body?.content ?? d?.bodyPreview ?? null;
        if (full && full.length > 255) {
          // Tatsächlich abgeschnitten → Vollinhalt speichern und als vollständig markieren.
          await this.prisma.csTicketMessage.update({ where: { id: r.id }, data: { body: full, bodyComplete: true } });
          repaired++; affected.add(r.ticketId);
        } else if (full != null) {
          // §11/FT-1185 FALSE POSITIVE: der Vollabruf aus Graph ist NICHT länger als 255 → die Nachricht war
          // nie abgeschnitten (sie ist zufällig exakt 255 Zeichen lang). Als vollständig markieren, damit sie
          // NICHT dauerhaft als „nachricht_unvollstaendig" den Versand blockiert.
          await this.prisma.csTicketMessage.update({ where: { id: r.id }, data: { bodyComplete: true } }).catch(() => undefined);
        } else {
          failed++; // Graph lieferte keinen Inhalt (vorübergehend nicht lesbar) — nicht markieren, erneut versuchen
        }
      } catch { failed++; }
    }
    if (repaired) await this.audit.log(orgId, { actorType: 'system', action: 'email.body_backfilled', entityType: 'email', summary: `${repaired} abgeschnittene Nachricht(en) vollständig nachgeladen (${affected.size} Ticket(s))` });
    return { candidates: batch.length, repaired, failed, affectedTicketIds: [...affected], morePending };
  }

  /**
   * BEREINIGUNG: bereits importierte Nachrichten, deren Absender noch unbekannt ist (from_address
   * NULL, Alt-Import), anhand von Outlook nachtragen. Stammt die Nachricht von einem EIGENEN
   * Postfach, wird sie als AUSGEHEND umklassifiziert (direction='outbound') — der Verlauf bleibt
   * vollständig erhalten (kein Löschen), aber sie zählt nicht mehr als Kundennachricht. Idempotent
   * (nur from_address IS NULL), in Chargen. Gibt betroffene (umklassifizierte) Ticket-IDs zurück.
   */
  async reclassifyOwnOutbound(orgId: string, opts: { maxMessages?: number } = {}): Promise<{ reason?: string; candidates: number; reclassified: number; tagged: number; failed: number; affectedTicketIds: string[]; morePending: boolean }> {
    const empty = { candidates: 0, reclassified: 0, tagged: 0, failed: 0, affectedTicketIds: [] as string[], morePending: false };
    const settings = await this.prisma.csSettings.findUnique({ where: { orgId } });
    if (settings?.mode !== 'production') return { ...empty, reason: 'not_production' };
    if (!this.appConfigured()) return { ...empty, reason: 'graph_not_configured' };
    const ownAddrs = await this.ownMailboxAddresses(orgId);
    const max = Math.min(Math.max(opts.maxMessages ?? 50, 1), 200);
    const rows = await this.prisma.$queryRaw<Array<{ id: string; emid: string; ticketId: string; mailbox: string | null }>>`
      SELECT m.id, m.external_message_id AS emid, m.ticket_id AS "ticketId", t.mailbox
      FROM cs_ticket_messages m JOIN cs_tickets t ON t.id = m.ticket_id
      WHERE m.org_id = ${orgId}::uuid AND m.direction='inbound'
        AND m.from_address IS NULL AND m.external_message_id IS NOT NULL
      LIMIT ${max + 1}`;
    const batch = rows.slice(0, max);
    const morePending = rows.length > max;
    let reclassified = 0; let tagged = 0; let failed = 0;
    const affected = new Set<string>();
    for (const r of batch) {
      if (!r.mailbox) { failed++; continue; }
      try {
        const d = await this.graph('GET', `/users/${encodeURIComponent(r.mailbox)}/messages/${encodeURIComponent(r.emid)}?$select=from`);
        const addr = (d?.from?.emailAddress?.address ?? '').toLowerCase();
        if (!addr) { failed++; continue; }
        if (ownAddrs.has(addr)) {
          await this.prisma.csTicketMessage.update({ where: { id: r.id }, data: { fromAddress: addr, direction: 'outbound', author: 'staff' } });
          reclassified++; affected.add(r.ticketId);
        } else {
          await this.prisma.csTicketMessage.update({ where: { id: r.id }, data: { fromAddress: addr } });
          tagged++;
        }
      } catch { failed++; }
    }
    if (reclassified) await this.audit.log(orgId, { actorType: 'system', action: 'email.own_outbound_reclassified', entityType: 'email', summary: `${reclassified} fälschlich als eingehend gespeicherte EIGENE Nachricht(en) als ausgehend korrigiert (${affected.size} Ticket(s))` });
    return { candidates: batch.length, reclassified, tagged, failed, affectedTicketIds: [...affected], morePending };
  }

  /**
   * Freigegebene Antwort IM RICHTIGEN THREAD über das URSPRÜNGLICHE EMPFÄNGERPOSTFACH versenden
   * (Graph reply). Echte Kundenaktion — wird ausschließlich von der Freigabekontrolle (cs-approval)
   * aufgerufen, nie direkt von Bots. Das Postfach stammt aus dem Ticket (ticket.mailbox).
   */
  async sendReply(orgId: string, mailbox: string, graphMessageId: string, bodyHtml: string): Promise<{ sent: boolean; error?: string; unclear?: boolean; acceptedAt?: string; sentMessageId?: string | null; internetMessageId?: string | null }> {
    if (!this.appConfigured()) return { sent: false, unclear: false, error: 'graph_not_configured' };
    const acct = await this.getAccountByMailbox(orgId, mailbox);
    if (!acct) return { sent: false, unclear: false, error: 'unknown_mailbox' };
    try {
      // Klartext-Entwurf → E-Mail-sicheres HTML (Absätze/Zeilenumbrüche/Fett/Emojis bleiben erhalten;
      // sonst verschluckt HTML alle \n und der Text erscheint als ein Block).
      const html = renderCustomerEmailHtml(bodyHtml);
      await this.graph('POST', `/users/${encodeURIComponent(acct.mailbox)}/messages/${graphMessageId}/reply`, { message: { body: { contentType: 'HTML', content: html } } });
      // Versandnachweis = ANNAHME durch den Mailserver (Graph hat den Sendeauftrag akzeptiert).
      // Eine bestätigte ZUSTELLUNG ist über Graph App-only nicht verfügbar (separates Message-Trace).
      const acceptedAt = new Date().toISOString();
      // Best-effort: Mailserver-Identifikator der gesendeten Nachricht aus dem Thread nachladen.
      let sentMessageId: string | null = null; let internetMessageId: string | null = null;
      try {
        const parent = await this.graph('GET', `/users/${encodeURIComponent(acct.mailbox)}/messages/${graphMessageId}?$select=conversationId`);
        const cid = parent?.conversationId;
        if (cid) {
          const f = encodeURIComponent(`conversationId eq '${cid}'`);
          const sentList = await this.graph('GET', `/users/${encodeURIComponent(acct.mailbox)}/messages?$filter=${f}&$orderby=sentDateTime desc&$top=5&$select=id,internetMessageId,from,sentDateTime`);
          const mb = acct.mailbox.toLowerCase();
          const mine = (sentList?.value ?? []).find((m: any) => (m.from?.emailAddress?.address ?? '').toLowerCase() === mb);
          if (mine) { sentMessageId = mine.id ?? null; internetMessageId = mine.internetMessageId ?? null; }
        }
      } catch { /* Nachweis-Nachladen ist best-effort; der Versand selbst gilt als angenommen */ }
      await this.audit.log(orgId, { actorType: 'system', action: 'email.reply_sent', entityType: 'email', summary: `Antwort im Thread versendet (${acct.mailbox})${internetMessageId ? ` · ${internetMessageId}` : ''}` });
      return { sent: true, acceptedAt, sentMessageId, internetMessageId };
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

  /** Absenderadresse einer Graph-Nachricht (für die Empfänger-Bindung: entspricht der Thread-Reply-Empfänger?). */
  async messageFromAddress(mailbox: string, messageId: string): Promise<string | null> {
    if (!this.appConfigured()) return null;
    try {
      const m = await this.graph('GET', `/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(messageId)}?$select=from`);
      return (m?.from?.emailAddress?.address ?? null)?.toLowerCase() ?? null;
    } catch { return null; }
  }

  /**
   * Kundenantwort an einen EXPLIZITEN, freigegebenen Empfänger senden (NEUE E-Mail, kein Thread-Reply).
   * Wird verwendet, wenn der freigegebene Kundenempfänger NICHT dem Thread-Absender entspricht (z. B.
   * Kontaktformular: Thread-Absender = mailer@shopify.com, echter Kunde = andere Adresse). Bindet den
   * tatsächlichen Versand an den von Grokbot geprüften Empfänger (AB4) und liefert die Versand-IDs.
   */
  async sendDirectMail(orgId: string, fromMailbox: string, toEmail: string, subject: string, bodyHtml: string): Promise<{ sent: boolean; error?: string; unclear?: boolean; acceptedAt?: string; sentMessageId?: string | null; internetMessageId?: string | null }> {
    if (!this.appConfigured()) return { sent: false, unclear: false, error: 'graph_not_configured' };
    const acct = await this.getAccountByMailbox(orgId, fromMailbox);
    const from = acct?.mailbox ?? fromMailbox;
    try {
      const html = renderCustomerEmailHtml(bodyHtml);
      await this.graph('POST', `/users/${encodeURIComponent(from)}/sendMail`, {
        message: { subject, body: { contentType: 'HTML', content: html }, toRecipients: [{ emailAddress: { address: toEmail } }] },
        saveToSentItems: true,
      });
      const acceptedAt = new Date().toISOString();
      let sentMessageId: string | null = null; let internetMessageId: string | null = null;
      try {
        const f = encodeURIComponent(`toRecipients/any(r:r/emailAddress/address eq '${toEmail}')`);
        const sentList = await this.graph('GET', `/users/${encodeURIComponent(from)}/mailFolders/SentItems/messages?$filter=${f}&$orderby=sentDateTime desc&$top=3&$select=id,internetMessageId,sentDateTime`);
        const mine = (sentList?.value ?? [])[0];
        if (mine) { sentMessageId = mine.id ?? null; internetMessageId = mine.internetMessageId ?? null; }
      } catch { /* Nachweis best-effort */ }
      await this.audit.log(orgId, { actorType: 'system', action: 'email.reply_sent', entityType: 'email', summary: `Kundenantwort an freigegebenen Empfänger ${toEmail} versendet (${from}, Direktversand)` });
      return { sent: true, acceptedAt, sentMessageId, internetMessageId };
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      const mStatus = msg.match(/graph_(\d{3})/);
      const status = mStatus ? parseInt(mStatus[1], 10) : null;
      const definitiveFailure = status !== null && status >= 400 && status < 500 && status !== 429;
      return { sent: false, unclear: !definitiveFailure, error: msg.slice(0, 180) };
    }
  }

  /** Interne Benachrichtigung (NEUE E-Mail, kein Thread-Reply) an einen Mitarbeiter — z. B. Eskalation an Kris. */
  async sendInternalMail(orgId: string, fromMailbox: string, toEmail: string, subject: string, bodyHtml: string): Promise<{ sent: boolean; error?: string; unclear?: boolean; conversationId?: string | null; internetMessageId?: string | null; sentMessageId?: string | null }> {
    if (!this.appConfigured()) return { sent: false, unclear: false, error: 'graph_not_configured' };
    const acct = await this.getAccountByMailbox(orgId, fromMailbox);
    const from = acct?.mailbox ?? fromMailbox;
    try {
      const html = renderCustomerEmailHtml(bodyHtml);
      await this.graph('POST', `/users/${encodeURIComponent(from)}/sendMail`, {
        message: { subject, body: { contentType: 'HTML', content: html }, toRecipients: [{ emailAddress: { address: toEmail } }] },
        saveToSentItems: true,
      });
      // Versand-IDs der internen E-Mail nachladen → ermöglicht die Zuordnung einer späteren Mitarbeiter-
      // ANTWORT (gleiche conversationId) zum URSPRUNGSticket (AB3), statt sie als neues Ticket zu importieren.
      let conversationId: string | null = null; let internetMessageId: string | null = null; let sentMessageId: string | null = null;
      try {
        const f = encodeURIComponent(`toRecipients/any(r:r/emailAddress/address eq '${toEmail}')`);
        const sentList = await this.graph('GET', `/users/${encodeURIComponent(from)}/mailFolders/SentItems/messages?$filter=${f}&$orderby=sentDateTime desc&$top=3&$select=id,conversationId,internetMessageId,subject,sentDateTime`);
        const mine = (sentList?.value ?? []).find((m: any) => (m.subject ?? '').includes(subject.slice(0, 30))) ?? (sentList?.value ?? [])[0];
        if (mine) { conversationId = mine.conversationId ?? null; internetMessageId = mine.internetMessageId ?? null; sentMessageId = mine.id ?? null; }
      } catch { /* best-effort */ }
      await this.audit.log(orgId, { actorType: 'system', action: 'email.staff_notified', entityType: 'email', summary: `Mitarbeiter-Benachrichtigung an ${toEmail} (${from})` });
      return { sent: true, conversationId, internetMessageId, sentMessageId };
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      const mStatus = msg.match(/graph_(\d{3})/);
      const status = mStatus ? parseInt(mStatus[1], 10) : null;
      const definitiveFailure = status !== null && status >= 400 && status < 500 && status !== 429;
      return { sent: false, unclear: !definitiveFailure, error: msg.slice(0, 180) };
    }
  }

  /**
   * Anhänge einer Graph-Nachricht laden. fileAttachment enthält contentBytes (base64);
   * inline-Bilder (CID) tragen isInline=true + contentId. itemAttachment/referenceAttachment
   * sind nicht direkt als Datei herunterladbar (nur Metadaten).
   */
  async getMessageAttachments(mailbox: string, messageId: string): Promise<any[]> {
    if (!this.appConfigured()) return [];
    const d = await this.graph('GET', `/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(messageId)}/attachments`);
    return Array.isArray(d?.value) ? d.value : [];
  }

  /**
   * Bestehende E-Mail VOLLSTÄNDIG weiterleiten (inkl. aller Originalanhänge). Nutzt die Graph-forward-
   * Aktion, die Betreff („FW: …") und sämtliche Anhänge automatisch übernimmt. Läuft ausschließlich über
   * die Freigabekontrolle (cs-approval), nie direkt durch Bots. Ziel ist eine INTERNE Adresse.
   */
  async forwardMessage(orgId: string, mailbox: string, sourceMessageId: string, toEmail: string, comment?: string): Promise<{ sent: boolean; error?: string; unclear?: boolean }> {
    if (!this.appConfigured()) return { sent: false, unclear: false, error: 'graph_not_configured' };
    const acct = await this.getAccountByMailbox(orgId, mailbox);
    const from = acct?.mailbox ?? mailbox;
    try {
      await this.graph('POST', `/users/${encodeURIComponent(from)}/messages/${encodeURIComponent(sourceMessageId)}/forward`, {
        comment: comment ?? '',
        toRecipients: [{ emailAddress: { address: toEmail } }],
      });
      await this.audit.log(orgId, { actorType: 'system', action: 'email.forwarded', entityType: 'email', summary: `E-Mail weitergeleitet an ${toEmail} (${from})` });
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
