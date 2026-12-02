/**
 * Einheitliche, E-Mail-sichere HTML-Darstellung für Kundenantworten.
 *
 * Lea liefert den Entwurf als KLARTEXT (mit \n für Zeilenumbrüche und \n\n für Absätze) —
 * fachliche Inhalte stammen aus dem Knowledge Center. Dieser Renderer erhält Absätze,
 * Zeilenumbrüche, **Fett**-Hervorhebungen und Emojis und erzeugt inline-formatiertes HTML,
 * das auf Desktop und Smartphone sauber dargestellt wird. KEINE sichtbaren HTML-Tags oder
 * Markdown-Zeichen beim Empfänger (alles wird escaped bzw. in echte Formatierung übersetzt).
 *
 * Verbindliche Formatierung: Helvetica (Fallback Arial), 12 pt, Stärke 400, Zeilenabstand 1,5,
 * linksbündig, saubere Absatzabstände. Diese EINE Funktion wird für den echten Versand UND die
 * Hub-Vorschau genutzt (Darstellung stimmt überein).
 *
 * LIGHT/DARK-MODE: KEINE feste Textfarbe und KEIN fester Hintergrund — so nutzt jeder E-Mail-Client
 * automatisch seine moduskorrekte Standardfarbe (schwarze Schrift auf hellem, weiße Schrift auf
 * dunklem Hintergrund). `color-scheme:light dark` signalisiert unterstützenden Clients (v. a. Apple
 * Mail) die native Mehrmodus-Darstellung statt erzwungener Invertierung. Robust für Gmail, Outlook
 * und Apple Mail (Gmail/Outlook ignorieren Media-Queries — daher bewusst keine erzwungene Farbe).
 */
const BODY_STYLE =
  'font-family:Helvetica,Arial,sans-serif;font-size:12pt;font-weight:400;line-height:1.5;text-align:left;color-scheme:light dark;';
const P_STYLE = 'margin:0 0 14px 0;';

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Escapen, dann **Fett** → <strong> und einzelne Zeilenumbrüche → <br>. */
function renderInline(block: string): string {
  const escaped = escapeHtml(block).replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  return escaped.replace(/\n/g, '<br>');
}

/** Innerer HTML-Körper (Absätze) ohne Wrapper — für Wiederverwendung/Vorschau. */
export function renderCustomerEmailInner(raw: string | null | undefined): string {
  const text = (raw ?? '').replace(/\r\n/g, '\n').replace(/ /g, ' ').trim();
  if (!text) return '';
  const blocks = text.split(/\n{2,}/).map((b) => b.trim()).filter((b) => b.length > 0);
  return blocks.map((b) => `<p style="${P_STYLE}">${renderInline(b)}</p>`).join('');
}

/** Vollständiges, versandfertiges HTML (Wrapper mit verbindlicher Formatierung). */
export function renderCustomerEmailHtml(raw: string | null | undefined): string {
  return `<div style="${BODY_STYLE}">${renderCustomerEmailInner(raw)}</div>`;
}
