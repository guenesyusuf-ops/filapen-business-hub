import { describe, it, expect } from 'vitest';
import {
  extractOrderNumber,
  isNdrMail,
  extractCustomerEmailFromText,
  extractCustomerNameFromText,
  isRecheckableBlockReason,
} from '../cs-wait.util';
import { decideWakeGuard, WakeGuardState } from '../cs-wakeguard.util';

/**
 * AB15/AB16 — Regressionstests für die kritischen, zuvor fehlerhaften Logikbausteine der
 * KI-Kundenservice-Leitstelle. Reine Funktionen (kein DB-/Netzzugriff), damit sie die festen
 * Garantien dauerhaft absichern:
 *  - Bestellnummernerkennung (AB14) ohne Fehlgriffe bei Datum/Telefon/PLZ
 *  - NDR-/Bounce-Erkennung (AB6/#5), die KUNDENANFRAGEN niemals verschluckt
 *  - Kundenadressermittlung schließt interne/technische Absender aus
 *  - Wiederholbarkeit blockierter Ausführungen: nur vorübergehende Sperren
 */
describe('AB14 — Bestellnummernerkennung (extractOrderNumber)', () => {
  it('erkennt "Re: Bestellung #111640 bestätigt"', () => {
    expect(extractOrderNumber('Re: Bestellung #111640 bestätigt')).toBe('111640');
  });
  it('erkennt "Bestellnummer 111640" ohne Raute', () => {
    expect(extractOrderNumber('Meine Bestellnummer 111640 fehlt')).toBe('111640');
  });
  it('erkennt "Order #111640" (englisch)', () => {
    expect(extractOrderNumber('Order #111640 status?')).toBe('111640');
  });
  it('erkennt Großschreibung "BESTELLUNG #110119"', () => {
    expect(extractOrderNumber('BESTELLUNG #110119')).toBe('110119');
  });
  it('erkennt eine freistehende #-Nummer', () => {
    expect(extractOrderNumber('Betreff zu #111537 bitte')).toBe('111537');
  });
  it('nutzt den Body als Rückfallquelle, wenn der Betreff nichts enthält', () => {
    expect(extractOrderNumber('Frage', 'Es geht um Bestellung #111640.')).toBe('111640');
  });
  it('erkennt KEINE Telefonnummer ohne Kontext/Raute', () => {
    expect(extractOrderNumber('Rufen Sie mich an unter 017612345678')).toBeNull();
  });
  it('erkennt KEIN Datum als Bestellnummer', () => {
    expect(extractOrderNumber('Bestellt am 12.03.2026')).toBeNull();
  });
  it('erkennt KEINE zu kurze (4-stellige) Zahl', () => {
    expect(extractOrderNumber('Artikel 1234 defekt')).toBeNull();
  });
  it('erkennt „Die Bestellnummer lautet 69009" mit Füllwort (FT-1284)', () => {
    expect(extractOrderNumber('Vielen Dank. Die Bestellnummer lautet 69009. Anbei der Nachweis.')).toBe('69009');
  });
});

describe('§FT-1284 — Kundennamen aus Kontaktformular (extractCustomerNameFromText)', () => {
  const kf = 'Du hast eine neue Nachricht über das Kontaktformular erhalten.\r\nLändercode:\r\n\r\nDE\r\n\r\nName:\r\n\r\nKatrin Rathe\r\n\r\nE-Mail:\r\n\r\nkatrin.wetzler@icloud.com\r\n\r\nText:\r\n\r\nReklamation';
  it('liest den echten Namen aus dem Kontaktformular', () => {
    expect(extractCustomerNameFromText(kf)).toBe('Katrin Rathe');
  });
  it('liefert null, wenn kein Namensfeld vorhanden ist', () => {
    expect(extractCustomerNameFromText('Hallo, ich habe eine Frage zu meiner Lieferung.')).toBeNull();
  });
  it('verwechselt das E-Mail-Feld nicht mit dem Namen', () => {
    expect(extractCustomerNameFromText(kf)).not.toContain('@');
  });
});

describe('AB6/#5 — NDR-/Bounce-Erkennung (isNdrMail)', () => {
  it('erkennt mailer-daemon-Absender als NDR', () => {
    expect(isNdrMail('MAILER-DAEMON@mx0a-00082601.pphosted.com', 'Undeliverable: Meta Pro Team')).toBe(true);
  });
  it('erkennt postmaster-Absender als NDR', () => {
    expect(isNdrMail('postmaster@outlook.com', 'irgendein Betreff')).toBe(true);
  });
  it('erkennt microsoftexchange-Systemabsender als NDR', () => {
    expect(isNdrMail('x@microsoftexchange329e71ec88ae4615bbc36ab6ce41109e.onmicrosoft.com', 'x')).toBe(true);
  });
  it('erkennt den Exchange-Betreff "Undeliverable:" als NDR', () => {
    expect(isNdrMail('noreply@fremd.de', 'Undeliverable: Ihre Nachricht')).toBe(true);
  });
  it('erkennt den Postfix-Betreff "Mail delivery failed" als NDR', () => {
    expect(isNdrMail('x@y.com', 'Mail delivery failed: returning message to sender')).toBe(true);
  });
  it('KRITISCH: "Nicht zugestellte Bestellung" von einem Kunden ist KEIN NDR', () => {
    expect(isNdrMail('janaklaus90@googlemail.com', 'Nicht zugestellte Bestellung')).toBe(false);
  });
  it('KRITISCH: "Meine Bestellung ist unzustellbar" von einem Kunden ist KEIN NDR', () => {
    expect(isNdrMail('kunde@web.de', 'Meine Bestellung ist unzustellbar')).toBe(false);
  });
  it('normale Kundenmail ist kein NDR', () => {
    expect(isNdrMail('kunde@gmail.com', 'Frage zur Lieferung')).toBe(false);
  });
  it('erkennt den deutschen Exchange-Betreff "Unzustellbar:" als NDR (FT-1290)', () => {
    expect(isNdrMail('kunde@hmx.net', 'Unzustellbar: RE: Neue Kundennachricht vom 4. Dezember 2026')).toBe(true);
  });
  it('„unzustellbar" MITTEN im Kundensatz ist KEIN NDR (kein Präfix)', () => {
    expect(isNdrMail('kunde@web.de', 'Warum ist meine Bestellung unzustellbar?')).toBe(false);
  });
});

describe('Kundenadressermittlung (extractCustomerEmailFromText)', () => {
  it('liefert eine normale Kundenadresse', () => {
    expect(extractCustomerEmailFromText('Bitte antworten an kunde@example.com')).toBe('kunde@example.com');
  });
  it('bevorzugt die beschriftete E-Mail aus dem Kontaktformular', () => {
    expect(extractCustomerEmailFromText('E-Mail:\n  max.mustermann@gmx.de')).toBe('max.mustermann@gmx.de');
  });
  it('ignoriert eine Firmenadresse (filapen.de)', () => {
    expect(extractCustomerEmailFromText('Schreiben Sie an support@filapen.de')).toBeNull();
  });
  it('§15: erkennt eine echte @mail.de-Kundenadresse (kein technischer Absender)', () => {
    expect(extractCustomerEmailFromText('Name:\n\nStella Izzo\n\nE-Mail:\n\nstellamilan2015@mail.de')).toBe('stellamilan2015@mail.de');
  });
  it('liefert null, wenn gar keine Adresse enthalten ist', () => {
    expect(extractCustomerEmailFromText('Kein Kontakt angegeben')).toBeNull();
  });
});

describe('Wiederholbarkeit blockierter Ausführungen (isRecheckableBlockReason)', () => {
  it('abgelaufene Wartezeit ist wiederholbar (Frist läuft weiter)', () => {
    expect(isRecheckableBlockReason('wartezeit_nicht_abgelaufen', { killSwitch: false, mode: 'live' })).toBe(true);
  });
  it('Not-Aus bleibt blockiert, solange der Killswitch aktiv ist', () => {
    expect(isRecheckableBlockReason('not_aus_aktiv', { killSwitch: true, mode: 'live' })).toBe(false);
  });
  it('Not-Aus wird wiederholbar, sobald der Killswitch aufgehoben ist', () => {
    expect(isRecheckableBlockReason('not_aus_aktiv', { killSwitch: false, mode: 'live' })).toBe(true);
  });
  it('Einrichtungsmodus bleibt blockiert, solange mode=setup', () => {
    expect(isRecheckableBlockReason('einrichtungsmodus_kein_versand', { killSwitch: false, mode: 'setup' })).toBe(false);
  });
  it('fachliche Sperre (bedingung_nicht_erfuellt) ist NICHT automatisch wiederholbar', () => {
    expect(isRecheckableBlockReason('bedingung_nicht_erfuellt', { killSwitch: false, mode: 'live' })).toBe(false);
  });
  it('unbekannter Grund ist nicht automatisch wiederholbar', () => {
    expect(isRecheckableBlockReason('irgendwas_dauerhaftes', { killSwitch: false, mode: 'live' })).toBe(false);
  });
  // §13: Adressänderungs-Bestätigung darf bei DEAKTIVIERTEM Shopify-Schreibzugriff KEINE Dauerschleife
  // (fortlaufende execute_check/Dead-Letter) erzeugen — erst mit aktivem Schreibzugriff wird sie wiederholbar.
  it('adressaenderung_noch_nicht_erfolgt ist NICHT wiederholbar, solange Shopify-Schreibzugriff deaktiviert ist', () => {
    expect(isRecheckableBlockReason('adressaenderung_noch_nicht_erfolgt', { killSwitch: false, mode: 'production', shopifyWriteEnabled: false })).toBe(false);
  });
  it('adressaenderung_noch_nicht_erfolgt ist wiederholbar, sobald Shopify-Schreibzugriff aktiv ist', () => {
    expect(isRecheckableBlockReason('adressaenderung_noch_nicht_erfolgt', { killSwitch: false, mode: 'production', shopifyWriteEnabled: true })).toBe(true);
  });
  it('produktiv_shopify_schreibzugriff_nicht_aktiviert bleibt blockiert, solange der Schreibzugriff aus ist', () => {
    expect(isRecheckableBlockReason('produktiv_shopify_schreibzugriff_nicht_aktiviert', { killSwitch: false, mode: 'production', shopifyWriteEnabled: false })).toBe(false);
  });
  it('bestellnotizen_deaktiviert ist nur bei aktivem Bestellnotizen-Schalter wiederholbar', () => {
    expect(isRecheckableBlockReason('bestellnotizen_deaktiviert', { killSwitch: false, mode: 'production', shopifyOrderNotesEnabled: false })).toBe(false);
    expect(isRecheckableBlockReason('bestellnotizen_deaktiviert', { killSwitch: false, mode: 'production', shopifyOrderNotesEnabled: true })).toBe(true);
  });
  // §7: ein vorübergehender Verarbeitungsfehler muss erneut bewertet werden (keine verwaiste Ausführung).
  it('verarbeitungsfehler ist wiederholbar (vorübergehender technischer Fehler)', () => {
    expect(isRecheckableBlockReason('verarbeitungsfehler', { killSwitch: false, mode: 'production' })).toBe(true);
  });
});

// Kostenschutz — No-Progress-Breaker (§1/§2). Deterministische Entscheidungslogik, keine KI.
describe('Kostenschutz — decideWakeGuard', () => {
  const LIMIT = 3;
  const SUPP = 30 * 60 * 1000;
  const t0 = Date.parse('2026-12-05T00:00:00Z');
  const base: WakeGuardState = { noClaim: 0, suppressedUntil: null, reason: null, lastActivation: null, lastClaim: null };
  const ctx = (over: Partial<{ now: number; inflight: number; dueCount: number }> = {}) =>
    ({ now: over.now ?? t0, inflight: over.inflight ?? 0, dueCount: over.dueCount ?? 9, limit: LIMIT, suppressMs: SUPP });

  it('erster Weckruf ist erlaubt (kein vorheriger)', () => {
    const d = decideWakeGuard(base, ctx());
    expect(d.allow).toBe(true);
    expect(d.suppressed).toBe(false);
  });

  it('arbeitender Bot (inflight>0) wird nie gesperrt und setzt die Serie zurück', () => {
    const s = { ...base, noClaim: 2, suppressedUntil: new Date(t0 + SUPP), reason: 'x', lastActivation: new Date(t0 - 1000), lastClaim: null };
    const d = decideWakeGuard(s, ctx({ inflight: 2 }));
    expect(d.allow).toBe(true);
    expect(d.suppressed).toBe(false);
    expect(d.patch).toEqual({ noClaim: 0, suppressedUntil: null, reason: null });
  });

  it('fruchtloser Vorlauf erhöht die Serie, erlaubt aber weiter (unter dem Limit)', () => {
    const s = { ...base, noClaim: 1, lastActivation: new Date(t0 - 1000), lastClaim: null };
    const d = decideWakeGuard(s, ctx());
    expect(d.allow).toBe(true);
    expect(d.patch?.noClaim).toBe(2);
  });

  it('beim Erreichen des Limits (3 fruchtlos) wird gesperrt', () => {
    const s = { ...base, noClaim: 2, lastActivation: new Date(t0 - 1000), lastClaim: null };
    const d = decideWakeGuard(s, ctx());
    expect(d.allow).toBe(false);
    expect(d.suppressed).toBe(true);
    expect(d.patch?.suppressedUntil?.getTime()).toBe(t0 + SUPP);
    expect(d.reason).toContain('3 Aktivierungen');
  });

  it('innerhalb des Sperrfensters: kein Weckruf', () => {
    const s = { ...base, noClaim: 3, suppressedUntil: new Date(t0 + SUPP), reason: '3 Aktivierungen ohne Auftragsübernahme' };
    const d = decideWakeGuard(s, ctx({ now: t0 + 60_000 }));
    expect(d.allow).toBe(false);
    expect(d.suppressed).toBe(true);
    expect(d.patch).toBeNull();
  });

  it('nach Ablauf des Fensters: genau ein kontrollierter Versuch, Fenster neu armiert', () => {
    const s = { ...base, noClaim: 3, suppressedUntil: new Date(t0), reason: '3 Aktivierungen ohne Auftragsübernahme' };
    const now = t0 + 1;
    const d = decideWakeGuard(s, ctx({ now }));
    expect(d.allow).toBe(true);
    expect(d.controlledRetry).toBe(true);
    expect(d.patch?.suppressedUntil?.getTime()).toBe(now + SUPP);
  });

  it('keine fälligen Aufträge: ein Leer-Weckruf zählt NICHT als fruchtlos (keine Sperre)', () => {
    const s = { ...base, noClaim: 2, lastActivation: new Date(t0 - 1000), lastClaim: null };
    const d = decideWakeGuard(s, ctx({ dueCount: 0 }));
    expect(d.allow).toBe(true);
    expect(d.suppressed).toBe(false);
  });

  it('erfolgreiche Übernahme nach dem Weckruf gilt als Fortschritt (Serie zurückgesetzt)', () => {
    const s = { ...base, noClaim: 2, lastActivation: new Date(t0 - 2000), lastClaim: new Date(t0 - 1000) };
    const d = decideWakeGuard(s, ctx());
    expect(d.allow).toBe(true);
    expect(d.patch).toEqual({ noClaim: 0, suppressedUntil: null, reason: null });
  });
});
