import { PrismaService } from '../../prisma/prisma.service';

/**
 * Altersgrenze: Kundenanfragen, deren LETZTE echte Kundennachricht älter als N Tage ist, werden
 * nicht mehr bearbeitet/beantwortet. Dynamisch (rollierendes Fenster relativ zu jetzt), für beide
 * Postfächer. Maßgeblich ist lastCustomerMessageAt (tatsächliches Eingangsdatum), NICHT Import-/
 * Erstelldatum. Per Env übersteuerbar. Schreibt ein Ticket erneut, rückt lastCustomerMessageAt vor
 * → es wird automatisch wieder bearbeitbar.
 */
export const CS_MAX_TICKET_AGE_DAYS = Math.max(1, parseInt(process.env.CS_MAX_TICKET_AGE_DAYS ?? '30', 10) || 30);

/**
 * TECHNISCHE/Benachrichtigungs-Absender, über die NICHT gruppiert werden darf (sonst würden
 * UNTERSCHIEDLICHE Kunden/Vorgänge anhand einer gemeinsamen Maschinenadresse zusammengeführt —
 * z. B. mailer@shopify.com, Facebook-/Alibaba-/Marktplatz-Benachrichtigungen). Betrifft die
 * Zusammengehörigkeits-Abfrage (related), den Einzel-Flug je Kunde und die Mehrfachantwort-Gruppierung.
 */
const TECH_SENDER_DOMAINS = [
  'shopify.com', 'alibaba.com', 'aliexpress.com', 'facebookmail.com', 'facebook.com', 'support.facebook.com',
  'kaufland-marketplace.com', 'kaufland.de', 'stripe.com', 'amazon.com', 'amazon.de', 'ebay.com', 'ebay.de',
  'paypal.com', 'paypal.de', 'google.com', 'klarna.com', 'otto.market', 'otto.de',
];
const TECH_LOCAL_PARTS = ['noreply', 'no-reply', 'donotreply', 'do-not-reply', 'notification', 'notifications', 'mailer', 'mailer-daemon', 'postmaster', 'bounce', 'bounces', 'maildaemon'];
export function isTechnicalSender(email?: string | null): boolean {
  if (!email) return true;
  const e = email.toLowerCase().trim();
  const at = e.indexOf('@');
  if (at < 0) return true;
  const local = e.slice(0, at);
  const domain = e.slice(at + 1);
  if (TECH_SENDER_DOMAINS.some((d) => domain === d || domain.endsWith('.' + d))) return true;
  if (TECH_LOCAL_PARTS.some((p) => local === p || local.startsWith(p + '+') || local.startsWith(p + '-') || local.startsWith(p + '.'))) return true;
  if (local.startsWith('case+') || local.startsWith('case++')) return true; // Facebook-Support-Cases
  // 'mail.'/'email.'/'notice.'/'service.' NUR als Benachrichtigungs-SUBDOMAIN behandeln (>= 3 Labels, z. B.
  // email.marke.com) — NICHT bei echten 2-Label-Providern wie mail.de (häufiger deutscher E-Mail-Anbieter).
  // §15: zuvor wurde jede @mail.de-Kundenadresse fälschlich als technisch eingestuft (keine Zuordnung/Bindung).
  const labels = domain.split('.').length;
  const isNoticeSubdomain = labels >= 3 && (domain.startsWith('notice.') || domain.startsWith('service.') || domain.startsWith('mail.') || domain.startsWith('email.'));
  if (domain.includes('marketplace') || isNoticeSubdomain) return true;
  return false;
}
export function ticketAgeCutoff(): Date {
  return new Date(Date.now() - CS_MAX_TICKET_AGE_DAYS * 86400000);
}

/**
 * Firmendomain(s) — eine E-Mail an eine dieser Domains ist INTERN (Mitarbeiter/Geschäftsführung),
 * niemals eine Kundenantwort. Per Env (CS_COMPANY_DOMAINS, kommagetrennt) übersteuerbar.
 */
export const COMPANY_DOMAINS = (process.env.CS_COMPANY_DOMAINS ?? 'filapen.de')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

export function isCompanyAddress(email?: string | null): boolean {
  if (!email) return false;
  const e = email.toLowerCase().trim();
  const at = e.indexOf('@');
  if (at < 0) return false;
  const d = e.slice(at + 1);
  return COMPANY_DOMAINS.some((cd) => d === cd || d.endsWith('.' + cd));
}

/**
 * Interne E-Mail-Aktionen (NICHT kundengerichtet): gezielte interne E-Mail und Weiterleitung.
 * Laufen durch dieselbe Freigabekontrolle wie Kundenantworten, aber OHNE kundenspezifische Prüfungen
 * (Wartezeit, Doppelantwort-Schutz, Thread-Pre-Send, Altersgrenze) und zählen NIEMALS als Kundenantwort.
 */
export const INTERNAL_EMAIL_ACTIONS = new Set(['send_internal_email', 'forward_email']);

/** Marketing-Postfach (separat pausierbar). Per Env übersteuerbar. */
export const MARKETING_MAILBOX = (process.env.CS_MARKETING_MAILBOX ?? 'marketing@filapen.de').toLowerCase();

/**
 * Tatsächliche Kundenadresse aus einem Nachrichtentext extrahieren (Priorität 7: Kontaktformular-
 * Kundenzuordnung). Shopify-Kontaktformulare kommen vom technischen Absender (mailer@shopify.com),
 * die echte Adresse steht im Body ("E-Mail:\n\n<adresse>"). Fallback: erste Nicht-Firmen-/Nicht-
 * technische Adresse im Text. Liefert null, wenn keine plausible Kundenadresse gefunden wird.
 */
export function extractCustomerEmailFromText(text?: string | null): string | null {
  if (!text) return null;
  const labelled = text.match(/E-?Mail\s*:?\s*\r?\n+\s*([^\s<>@]+@[^\s<>]+\.[a-z]{2,})/i);
  if (labelled && !isCompanyAddress(labelled[1]) && !isTechnicalSender(labelled[1])) return labelled[1].toLowerCase();
  const all = text.match(/[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}/gi) ?? [];
  for (const a of all) {
    const low = a.toLowerCase();
    if (!isCompanyAddress(low) && !isTechnicalSender(low)) return low;
  }
  return null;
}

/**
 * AB14: Bestellnummer aus Betreff/Body/zitierter Bestätigung erkennen. Unterstützt „Bestellung #111640",
 * „Bestellnummer 111640", „Order #111640", „#111640" (5–7 Ziffern; # oder Kontextwort erforderlich, damit
 * Datteln/PLZ/Telefonnummern NICHT fälschlich erkannt werden). Nur Erkennung — die Verifikation gegen
 * Shopify erfolgt separat (orderNumberVerified).
 */
export function extractOrderNumber(...texts: Array<string | null | undefined>): string | null {
  const hay = texts.filter(Boolean).join('\n');
  if (!hay) return null;
  // Kontextwort + optionale Füllwörter („lautet", „ist", „:", „=") + optionale Raute + 5–7 Ziffern.
  const m = hay.match(/(?:bestell(?:ung|nummer)?|order)\s*(?:nr\.?|nummer|number)?\s*(?:lautet|ist|lautet:|:|=|-|–)?\s*#?\s*(\d{5,7})\b/i) || hay.match(/#\s*(\d{5,7})\b/);
  return m ? m[1] : null;
}

/**
 * AB14 §FT-1284: echten KUNDENNAMEN aus einem Kontaktformular-Text lesen („Name:\n\n<Name>"), wenn der
 * technische Absender (Shopify/Kontaktformular) nicht den echten Namen trägt. Konservativ: nur das
 * beschriftete Namensfeld, keine Rateheuristik.
 */
export function extractCustomerNameFromText(text?: string | null): string | null {
  if (!text) return null;
  const m = text.match(/\bName\s*:?\s*\r?\n+\s*([^\r\n<>@]{2,80}?)\s*\r?\n/i) || text.match(/\bName\s*:\s*([^\r\n<>@]{2,80})/i);
  if (!m) return null;
  const name = m[1].trim().replace(/\s{2,}/g, ' ');
  // keine E-Mail, keine reine Zahl, nicht offensichtlich ein Label
  if (!name || /@/.test(name) || /^\d+$/.test(name) || /^(e-?mail|text|ländercode|country|betreff)$/i.test(name)) return null;
  return name.slice(0, 120);
}

/**
 * AB6/#5: Ist diese eingehende E-Mail eine Unzustellbarkeitsmeldung (NDR/Bounce)? Erkennung NUR am
 * Mailserver-ABSENDER (postmaster/mailer-daemon/microsoftexchange) oder an maschinellen Betreff-FORMATEN
 * (Exchange/Postfix/DSN). BEWUSST NICHT an Kunden-Formulierungen wie „nicht zugestellte Bestellung" oder
 * „unzustellbar" — das sind echte Kundenanfragen und dürfen kein Ticket verlieren.
 */
export function isNdrMail(fromAddress?: string | null, subject?: string | null): boolean {
  const sender = (fromAddress ?? '').toLowerCase();
  if (sender.startsWith('postmaster@') || sender.startsWith('mailer-daemon@') || sender.includes('microsoftexchange')) return true;
  const s = (subject ?? '').toLowerCase().trim();
  // Maschinelle NDR-Betreff-PRÄFIXE (Exchange DE/EN, Postfix, DSN). „unzustellbar:" NUR als Präfix mit
  // Doppelpunkt — NICHT das Wort „unzustellbar" mitten im Kundensatz (z. B. FT-1211 „Nicht zugestellte Bestellung").
  if (/^(undeliverable:|unzustellbar:|delivery status notification|mail delivery (failed|subsystem)|returned mail|mail delivery failed|delivery has failed)/.test(s)) return true;
  if (/delivery has failed to these recipients|die nachricht konnte nicht an .* zugestellt werden/.test(s)) return true;
  return false;
}

/**
 * Darf eine zuvor BLOCKIERTE Ausführung erneut geprüft werden? true NUR, wenn die Sperre
 * vorübergehend war (Ursache kann entfallen). Dauerhafte/fachliche Sperren → false (keine
 * Endlosschleife). EINZIGE gemeinsame Grundlage für Scheduler (enqueueDueExecutions) UND
 * Freigabekontrolle (requestExecution-Idempotenz) — sonst bliebe eine vorübergehende Sperre
 * (wartezeit/thread_status/unvollständig/Adressänderung) über die Idempotenz dauerhaft hängen.
 */
export function isRecheckableBlockReason(reason: string | undefined | null, s: { killSwitch?: boolean | null; mode?: string | null; shopifyWriteEnabled?: boolean | null; shopifyOrderNotesEnabled?: boolean | null } | null): boolean {
  switch (reason) {
    case 'not_aus_aktiv': return !s?.killSwitch; // Not-Aus aufgehoben
    case 'einrichtungsmodus_kein_versand': return s?.mode !== 'setup'; // Einrichtungsmodus verlassen
    case 'wartezeit_nicht_abgelaufen': return true; // Frist läuft weiter → wird fällig
    case 'thread_status_unklar': return true; // vorübergehender Graph-Fehler
    case 'nachricht_unvollstaendig': return true; // Vollinhalt wird per Backfill nachgeladen
    case 'verarbeitungsfehler': return true; // vorübergehender technischer Fehler (Netz/DB/Graph) → erneut versuchen
    // Die Bestätigung einer Adressänderung kann NUR fällig werden, wenn der Shopify-Schreibzugriff aktiv ist
    // (sonst kann die Adressänderung nicht erfolgen → die Bestätigung bleibt dauerhaft blockiert). Ist der
    // Schreibzugriff deaktiviert, darf KEIN fortlaufender execute_check erzeugt werden (Dead-Letter-Schleife,
    // §13). Sobald der Schalter aktiviert wird, wird die Bedingung wieder wiederholbar.
    case 'adressaenderung_noch_nicht_erfolgt': return s?.shopifyWriteEnabled === true;
    case 'produktiv_shopify_schreibzugriff_nicht_aktiviert': return s?.shopifyWriteEnabled === true;
    case 'produktiv_shopify_nicht_bereit': return s?.shopifyWriteEnabled === true;
    case 'bestellnotizen_deaktiviert': return s?.shopifyOrderNotesEnabled === true; // nur bei aktiviertem Bestellnotizen-Schalter
    case 'einrichtungsmodus_kein_schreibzugriff': return s?.mode !== 'setup'; // Produktiv-/Testmodus verlassen Setup
    case 'bedingung_nicht_erfuellt': return false; // nur via confirmCondition
    default: return false; // dauerhaft/unbekannt → keine automatische Wiederholung
  }
}

/**
 * Wartezeit-Anker je Ticket = Zeitpunkt der ERSTEN noch unbeantworteten Kundennachricht.
 *
 * Verbindliche Regeln (Grokbot-Korrektur):
 *  - Die 60-Minuten-Frist läuft ab der ERSTEN noch offenen Kundennachricht — NICHT ab der letzten.
 *  - Weitere Nachfragen zum selben (noch offenen) Anliegen setzen die Frist NICHT zurück.
 *  - Nach einer bereits gesendeten Antwort (oder Ticket-Abschluss) beginnt die nächste
 *    Kundennachricht eine NEUE Frist.
 *
 * Diese Funktion ist die EINZIGE Berechnungsgrundlage für Freigabekontrolle
 * (cs-approval.requestExecution) UND Scheduler (cs-scheduler.enqueueDueExecutions),
 * damit beide garantiert identisch rechnen.
 */
export type WaitAnchorTicket = {
  id: string;
  firstMessageAt: Date | null;
  lastCustomerMessageAt: Date | null;
  createdAt?: Date | null;
  resolvedAt?: Date | null;
};

export async function waitAnchorsByTicket(
  prisma: PrismaService,
  orgId: string,
  tickets: WaitAnchorTicket[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const ids = tickets.map((t) => t.id);
  if (!ids.length) return out;

  // Letzte erfolgreich GESENDETE Kundenantwort je Ticket = Rundengrenze.
  const sends = await prisma.csExecution.findMany({
    where: { orgId, ticketId: { in: ids }, actionType: 'send_email', status: 'succeeded' },
    select: { ticketId: true, completedAt: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  });
  const lastAnswer = new Map<string, number>();
  for (const e of sends) {
    if (e.ticketId && !lastAnswer.has(e.ticketId)) lastAnswer.set(e.ticketId, (e.completedAt ?? e.createdAt).getTime());
  }

  // Alle eingehenden Kundennachrichten (aufsteigend) — zur Bestimmung der ersten offenen Nachricht.
  const msgs = await prisma.csTicketMessage.findMany({
    where: { orgId, ticketId: { in: ids }, direction: 'inbound' },
    select: { ticketId: true, receivedAt: true, createdAt: true },
    orderBy: [{ receivedAt: 'asc' }, { createdAt: 'asc' }],
  });
  const inboundByTicket = new Map<string, number[]>();
  for (const m of msgs) {
    const at = (m.receivedAt ?? m.createdAt).getTime();
    const arr = inboundByTicket.get(m.ticketId);
    if (arr) arr.push(at);
    else inboundByTicket.set(m.ticketId, [at]);
  }

  for (const t of tickets) {
    // Rundengrenze: alles bis zur letzten Antwort ODER bis zum Abschluss gilt als erledigt.
    const base = Math.max(
      lastAnswer.get(t.id) ?? 0,
      t.resolvedAt ? t.resolvedAt.getTime() : 0,
    );

    let anchor: number | null = null;
    const inbound = inboundByTicket.get(t.id);
    if (inbound && inbound.length) {
      // ERSTE eingehende Nachricht NACH der Rundengrenze = erste offene Nachricht dieser Runde.
      for (const at of inbound) {
        if (at > base) { anchor = at; break; }
      }
    }

    if (anchor == null) {
      // Fallback für Tickets ohne Nachrichtendatensätze (z. B. simulierte Tickets):
      //  - firstMessageAt liegt NACH der Rundengrenze → neue Runde begann dort (= erste offene Nachricht),
      //  - sonst letzte Kundennachricht, sonst firstMessageAt/createdAt.
      const fm = t.firstMessageAt?.getTime() ?? null;
      const lcm = t.lastCustomerMessageAt?.getTime() ?? null;
      const cat = t.createdAt?.getTime() ?? null;
      if (fm != null && fm > base) anchor = fm;
      else if (lcm != null) anchor = lcm;
      else anchor = fm ?? cat;
    }

    if (anchor != null) out.set(t.id, anchor);
  }
  return out;
}
