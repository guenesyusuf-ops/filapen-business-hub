/**
 * Menu permissions — must stay in sync with dashboard nav (apps/web/src/app/(dashboard)/layout.tsx).
 * Admins/Owners bypass these entirely. For Mitarbeiter, the user only sees menus where
 * the permission key is in their `menuPermissions` array.
 */
export const MENU_PERMISSIONS = [
  { key: 'finance', label: 'Finanzen', description: 'Finance Hub (Umsatz, Produkte, Kampagnen ...)' },
  { key: 'channels', label: 'Channels', description: 'Shopify und andere Sales Channels' },
  { key: 'creators', label: 'Creator Hub', description: 'Creator, Projekte, Uploads, Briefings' },
  { key: 'influencers', label: 'Influencer Hub', description: 'Influencer Discovery, Brands, Watchlists' },
  { key: 'content', label: 'Content Hub', description: 'Content Bibliothek, Generator, Templates' },
  { key: 'meta-ads', label: 'Meta Ads', description: 'Creative Intelligence: Ads, Performance, Retention, Creative Lab, Generator' },
  { key: 'work-management', label: 'Work Management', description: 'Projekte, Aufgaben, Board, Team-Chat' },
  { key: 'whiteboard', label: 'Whiteboard', description: 'Kollaboratives Canvas: Brainstorming, Roadmaps, Workshops' },
  { key: 'purchases', label: 'Einkauf', description: 'Lieferanten, Bestellungen, Rechnungen, Zahlungen, CSV/DATEV-Export' },
  { key: 'email-marketing', label: 'Email Marketing', description: 'Kontakte, Segmente, Kampagnen, Automations (Flows), Analytics' },
  { key: 'shipping', label: 'Versand', description: 'Bestellungen, Labels, Sendungen, Versandregeln, Carrier-Konten' },
  { key: 'sales', label: 'Verkauf', description: 'B2B-Bestellungen (E-Mail/PDF-Import), Kunden, easybill-Integration' },
  { key: 'invoices', label: 'Rechnungen', description: 'Eingangsrechnungen mit OCR, Fälligkeits-Tracking, Lieferanten, Statistiken' },
  { key: 'returns', label: 'Retouren', description: 'Retouren-Management TikTok/Shopify mit Bilder, Status-Workflow, Erstattungen' },
  { key: 'nfc', label: 'NFC', description: 'NFC-Bänder generieren, CSV-Export, Bands verwalten (keine Kundendaten)' },
  { key: 'dropshipping', label: 'Dropshipping', description: 'Dropship-SKUs auswählen, Bestellungen an externen Partner bereitstellen, Versand-Workflow (China→DE). DSGVO-relevant (Kundendaten).' },
  { key: 'nfc-customer-data', label: 'NFC-Kundendaten', description: 'Zugriff auf personenbezogene Daten der aktivierten Bänder (DSGVO-relevant — nur Owner/Admin sinnvoll)' },
  { key: 'screen-share', label: 'Bildschirm teilen', description: 'Live Bildschirm + Voice-Chat mit Team oder externen Gaesten (LiveKit)' },
  { key: 'send', label: 'Filapen Send', description: 'Dateien und Ordner an Team-Mitglieder senden (LocalSend-Style)' },
  { key: 'passwords', label: 'Passwort-Manager', description: 'Zentrale Zugangsdaten (AES-256-GCM verschluesselt). Nutzer sehen nur ihre eigenen + explizit freigegebene Eintraege — Owner/Admin sehen alle.' },
  { key: 'profit-analysis', label: 'Gewinnanalyse', description: 'Internes Controlling: Tages- und Monatsauswertung von Umsatz, Kosten, Profit, Marge, ROAS je Verkaufskanal + Grosshandel + Gemeinkosten. Historisierte Gebuehren und Produktkosten.' },
  { key: 'profit-analysis.edit-daily',         label: 'Gewinnanalyse: Tageswerte bearbeiten', description: 'Umsatz/Werbung/Versand/Produktverkaeufe pro Tag eintragen.' },
  { key: 'profit-analysis.edit-product-costs', label: 'Gewinnanalyse: Produktkosten pflegen', description: 'Produktkosten + Amazon-Fulfillment historisiert setzen.' },
  { key: 'profit-analysis.edit-wholesale',     label: 'Gewinnanalyse: Grosshandel bearbeiten', description: 'B2B-Auftraege anlegen und aendern.' },
  { key: 'profit-analysis.edit-overhead',      label: 'Gewinnanalyse: Gemeinkosten bearbeiten', description: 'Monatliche Fixkosten + Vorlagen verwalten.' },
  { key: 'profit-analysis.edit-settings',      label: 'Gewinnanalyse: Einstellungen', description: 'Gebuehren, Versand-Preise, USt-Saetze aendern (historisiert).' },
  { key: 'profit-analysis.edit-targets',       label: 'Gewinnanalyse: Ziele setzen', description: 'Margen- und Umsatz-Ziele definieren.' },
  { key: 'profit-analysis.export',             label: 'Gewinnanalyse: Exporte', description: 'CSV/XLSX/PDF-Berichte generieren.' },
  { key: 'profit-analysis.import',             label: 'Gewinnanalyse: Import', description: 'CSV-Import mit Vorschau.' },
  { key: 'profit-analysis.close-month',        label: 'Gewinnanalyse: Monat abschliessen', description: 'Monat als "abgeschlossen" markieren + Snapshot einfrieren.' },
  { key: 'profit-analysis.view-audit',         label: 'Gewinnanalyse: Audit ansehen', description: 'Aenderungs-Historie einsehen.' },
  { key: 'knowledge-center', label: 'Knowledge Center', description: 'Zentrale Unternehmenswissensdatenbank: Ordner, Produktakten, Wissenseintraege, Regeln, Dokumente. Markdown-Import/-Export.' },
  { key: 'knowledge-center.export', label: 'Knowledge Center: Export', description: 'Wissenseintraege/Ordner als Markdown/ZIP exportieren.' },
  { key: 'knowledge-center.import', label: 'Knowledge Center: Import', description: 'Markdown-Dateien/ZIP importieren.' },
  { key: 'knowledge-center.manage-bots', label: 'Knowledge Center: Bot-Zugaenge', description: 'API-Zugaenge fuer KI-Assistenten (Grokbot/CS-Bot) verwalten.' },
  { key: 'knowledge-center.view-audit', label: 'Knowledge Center: Audit ansehen', description: 'Aenderungs-Historie einsehen.' },
  { key: 'customer-service', label: 'KI-Kundenservice', description: 'Kundenservice-Leitstelle: Tickets, Antwortfreigaben, Mitarbeiteranfragen, Bot-Aktivitaeten, Betriebsmodi/Not-Aus.' },
] as const;

export type MenuPermissionKey = (typeof MENU_PERMISSIONS)[number]['key'];

/**
 * Map pathname to the permission key that gates it.
 * Pages not in this map are visible to everyone (login, settings, dashboard root).
 */
export function pathToPermission(pathname: string): MenuPermissionKey | null {
  if (pathname.startsWith('/finance')) return 'finance';
  if (pathname.startsWith('/channels')) return 'channels';
  if (pathname.startsWith('/creators')) return 'creators';
  if (pathname.startsWith('/influencers')) return 'influencers';
  if (pathname.startsWith('/meta-ads')) return 'meta-ads';
  if (pathname.startsWith('/content')) return 'content';
  if (pathname.startsWith('/work-management')) return 'work-management';
  if (pathname.startsWith('/whiteboard')) return 'whiteboard';
  if (pathname.startsWith('/purchases')) return 'purchases';
  if (pathname.startsWith('/email-marketing')) return 'email-marketing';
  if (pathname.startsWith('/shipping')) return 'shipping';
  if (pathname.startsWith('/sales')) return 'sales';
  if (pathname.startsWith('/invoices')) return 'invoices';
  if (pathname.startsWith('/returns')) return 'returns';
  if (pathname.startsWith('/nfc')) return 'nfc';
  if (pathname.startsWith('/dropshipping')) return 'dropshipping';
  if (pathname.startsWith('/screen-share')) return 'screen-share';
  if (pathname.startsWith('/send')) return 'send';
  if (pathname.startsWith('/passwords')) return 'passwords';
  if (pathname.startsWith('/profit-analysis')) return 'profit-analysis';
  if (pathname.startsWith('/knowledge-center')) return 'knowledge-center';
  if (pathname.startsWith('/customer-service')) return 'customer-service';
  return null;
}

/**
 * Returns true if a user with given role + menuPermissions can access a given permission key.
 * Admins and owners always return true.
 */
export function hasMenuAccess(
  role: string | undefined,
  menuPermissions: string[] | undefined,
  key: MenuPermissionKey | null,
): boolean {
  if (!key) return true; // unrestricted path
  if (role === 'admin' || role === 'owner') return true;
  return (menuPermissions ?? []).includes(key);
}
