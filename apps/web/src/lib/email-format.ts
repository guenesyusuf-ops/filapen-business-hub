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
