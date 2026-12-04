// Spiegelt apps/api/.../cs-email-format.ts — die Hub-Vorschau einer Kundenantwort muss der
// tatsächlich versendeten E-Mail entsprechen (Helvetica/Arial, 12 pt, Schwarz, 400, 1,5, links,
// Absätze, **Fett**, Emojis). Nur für UNSERE Entwürfe/Antworten, nicht für Kundennachrichten.
// Keine feste Farbe/kein Hintergrund → erbt die moduskorrekte Farbe des Containers (Hub-Theme) bzw.
// des E-Mail-Clients. color-scheme:light dark für native Dark-Mode-Darstellung.
const BODY_STYLE =
  'font-family:Helvetica,Arial,sans-serif;font-size:12pt;font-weight:400;line-height:1.5;text-align:left;color-scheme:light dark;';
const P_STYLE = 'margin:0 0 14px 0;';

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function renderInline(block: string): string {
  return escapeHtml(block).replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>');
}
export function renderCustomerEmailHtml(raw: string | null | undefined): string {
  const text = (raw ?? '').replace(/\r\n/g, '\n').replace(/ /g, ' ').trim();
  if (!text) return '';
  const blocks = text.split(/\n{2,}/).map((b) => b.trim()).filter((b) => b.length > 0);
  const inner = blocks.map((b) => `<p style="${P_STYLE}">${renderInline(b)}</p>`).join('');
  return `<div style="${BODY_STYLE}">${inner}</div>`;
}

/**
 * AB14 §6: trennt den AKTUELLEN Nachrichteninhalt von zitierter Korrespondenz, Signatur und
 * Bestellbestätigung. `main` = der neue Text, `quoted` = der abtrennbare, separat aufklappbare Rest.
 */
export function splitEmailBody(raw: string | null | undefined): { main: string; quoted: string | null } {
  const text = (raw ?? '').replace(/\r\n/g, '\n');
  if (!text.trim()) return { main: '', quoted: null };
  const markers: RegExp[] = [
    /\n-{3,}\s*(ursprüngliche nachricht|original message|forwarded message|weitergeleitete nachricht)/i,
    /\n(am|on)\s.{3,80}?\s(schrieb|wrote)\s?.{0,40}?:\s*\n/i,
    /\n(von|from):\s.+\n(gesendet|sent|datum|date):\s/i,
    /\n>{1,}\s?.+/,
    /\n--\s*\n/,
    /\n(mit freundlichen grüßen|freundliche grüße|beste grüße|viele grüße|mit besten grüßen|liebe grüße|best regards|kind regards)/i,
    /\n(bestellbestätigung|order confirmation|ihre bestellung\s*#?\d|your order\s*#?\d)/i,
  ];
  let cut = -1;
  for (const re of markers) {
    const m = text.match(re);
    if (m && m.index !== undefined && (cut === -1 || m.index < cut)) cut = m.index;
  }
  if (cut <= 0) return { main: text.trim(), quoted: null };
  const main = text.slice(0, cut).trim();
  const quoted = text.slice(cut).trim();
  if (!main) return { main: text.trim(), quoted: null };
  return { main, quoted: quoted || null };
}

/** Lange technische URLs kompakt anzeigen (Tracking-/Query-Ketten): Host + gekürzter Pfad. */
export function compactUrls(s: string): string {
  return (s ?? '').replace(/https?:\/\/[^\s<>()]+/gi, (url) => {
    if (url.length <= 48) return url;
    try { const u = new URL(url); const tail = (u.pathname + u.search).replace(/\/$/, ''); return `${u.host}${tail.length > 24 ? tail.slice(0, 24) + '…' : tail}`; }
    catch { return url.slice(0, 45) + '…'; }
  });
}
