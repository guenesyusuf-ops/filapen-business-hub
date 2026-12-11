import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';

/**
 * AB14 — INHALTLICHE KI-Zusammenfassung des gesamten Ticketverlaufs (keine Feld-Aneinanderreihung).
 * Nutzt die BESTEHENDE Anthropic-Infrastruktur (derselbe ANTHROPIC_API_KEY, günstiges Haiku-Modell),
 * KEINE neue kostenpflichtige Integration. Erzeugt kurze deutsche Stichpunkte, die eine fremde Person
 * den gesamten Sachverhalt verstehen lassen. Wird gespeichert (cs_tickets.ai_summary) und nur bei
 * tatsächlicher Verlaufsänderung (Signatur) neu erzeugt → vermeidet unnötige KI-Aufrufe.
 *
 * Harte Regeln an das Modell: nichts erfinden; Entwurf ≠ versendete Antwort; geplante Maßnahme ≠
 * durchgeführte; interne Mitarbeiterantwort ≠ Kundenantwort; technischer Status ≠ Nachweis der Erledigung.
 */
@Injectable()
export class CsSummaryService {
  private readonly logger = new Logger('CsSummary');
  private readonly anthropic: Anthropic | null;
  private readonly openai: OpenAI | null;
  private readonly anthropicModel = process.env.CS_SUMMARY_ANTHROPIC_MODEL || 'claude-haiku-5-5';
  private readonly openaiModel = process.env.CS_SUMMARY_OPENAI_MODEL || 'gpt-4o-mini';

  constructor(private readonly config: ConfigService, private readonly prisma: PrismaService, private readonly audit: CsAuditService) {
    // Schlüssel DIREKT aus der Prozessumgebung lesen (robust gegen ConfigService-Eigenheiten), Fallback ConfigService.
    const anthropicKey = process.env.ANTHROPIC_API_KEY || this.config.get<string>('ANTHROPIC_API_KEY') || '';
    const openaiKey = process.env.OPENAI_API_KEY || this.config.get<string>('OPENAI_API_KEY') || '';
    this.anthropic = anthropicKey ? new Anthropic({ apiKey: anthropicKey, timeout: 60000, maxRetries: 1 }) : null;
    this.openai = openaiKey ? new OpenAI({ apiKey: openaiKey, timeout: 60000, maxRetries: 1 }) : null;
    // Beim Start protokollieren, WELCHE Anbieter verfügbar sind (in den Serverlogs sichtbar).
    this.logger.log(`KI-Zusammenfassung initialisiert — Anthropic: ${this.anthropic ? 'verfügbar' : 'FEHLT'} (${this.anthropicModel}), OpenAI-Fallback: ${this.openai ? 'verfügbar' : 'FEHLT'} (${this.openaiModel})`);
  }

  configured(): boolean { return !!this.anthropic || !!this.openai; }

  /**
   * Ruft ein Modell auf und liefert den JSON-Rohtext. Primär Anthropic (Haiku); schlägt das fehl (Fehler
   * ODER leere Antwort), wird der vorhandene OpenAI-Schlüssel mit einem schnellen, günstigen Modell genutzt.
   * Jeder Fehlversuch wird protokolliert. Gibt {raw, provider} oder wirft, wenn ALLE Anbieter scheitern.
   */
  private async callModel(system: string, user: string): Promise<{ raw: string; provider: string }> {
    const errors: string[] = [];
    if (this.anthropic) {
      try {
        const resp = await this.anthropic.messages.create({ model: this.anthropicModel, thinking: { type: 'disabled' }, max_tokens: 700, system, messages: [{ role: 'user', content: user }] });
        const raw = resp.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n').trim();
        if (raw) return { raw, provider: 'anthropic' };
        errors.push('anthropic:leer');
      } catch (e: any) { errors.push(`anthropic:${String(e?.message ?? e).slice(0, 140)}`); this.logger.warn(`Anthropic-Zusammenfassung fehlgeschlagen: ${String(e?.message ?? e).slice(0, 140)}`); }
    }
    if (this.openai) {
      try {
        const resp = await this.openai.chat.completions.create({ model: this.openaiModel, max_tokens: 700, temperature: 0.2, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] });
        const raw = (resp.choices?.[0]?.message?.content ?? '').trim();
        if (raw) return { raw, provider: 'openai' };
        errors.push('openai:leer');
      } catch (e: any) { errors.push(`openai:${String(e?.message ?? e).slice(0, 140)}`); this.logger.warn(`OpenAI-Zusammenfassung fehlgeschlagen: ${String(e?.message ?? e).slice(0, 140)}`); }
    }
    throw new Error(errors.length ? errors.join(' | ') : 'kein_ki_anbieter_konfiguriert');
  }

  private clean(s: any, n = 1500): string {
    return String(s ?? '').replace(/<[^>]+>/g, ' ').replace(/https?:\/\/\S+/g, '[Link]').replace(/\[cid:[^\]]+\]/g, '').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  }

  /** Signatur des relevanten Verlaufs → Neuerzeugung nur bei Änderung. */
  private signature(parts: { msgs: any[]; execs: any[]; apps: any[]; staff: any[]; status: string; order: string | null; orderVerified?: string }): string {
    const h = createHash('sha256');
    h.update(parts.status + '|' + (parts.order ?? '') + '|' + (parts.orderVerified ?? ''));
    for (const m of parts.msgs) h.update(`m:${m.id}:${m.direction}`);
    for (const e of parts.execs) h.update(`e:${e.id}:${e.status}`);
    for (const a of parts.apps) h.update(`a:${a.id}:${a.decision}:${a.valid}:${a.usedAt ? 1 : 0}`);
    for (const s of parts.staff) h.update(`s:${s.id}:${s.status}`);
    return h.digest('hex').slice(0, 64);
  }

  /** Erzeugt die Zusammenfassung EINES Tickets und speichert sie (falls sich der Verlauf geändert hat). */
  async generateForTicket(orgId: string, ticketId: string, opts: { force?: boolean } = {}): Promise<{ generated: boolean; reason?: string; provider?: string }> {
    if (!this.anthropic && !this.openai) return { generated: false, reason: 'ai_not_configured' };
    const ticket = await this.prisma.csTicket.findFirst({ where: { id: ticketId, orgId } });
    if (!ticket) return { generated: false, reason: 'not_found' };
    const [messages, execs, apps, staff] = await Promise.all([
      this.prisma.csTicketMessage.findMany({ where: { ticketId, orgId }, orderBy: { createdAt: 'asc' }, select: { id: true, direction: true, author: true, fromAddress: true, subject: true, body: true, receivedAt: true, createdAt: true } }),
      this.prisma.csExecution.findMany({ where: { ticketId, orgId }, orderBy: { createdAt: 'asc' }, select: { id: true, actionType: true, status: true, simulated: true, detail: true, completedAt: true } }),
      this.prisma.csApproval.findMany({ where: { ticketId, orgId }, orderBy: { createdAt: 'asc' }, select: { id: true, decision: true, valid: true, usedAt: true, correctionNotes: true, closesTicket: true, awaitsCustomer: true } }),
      this.prisma.csStaffRequest.findMany({ where: { ticketId, orgId }, orderBy: { createdAt: 'asc' }, select: { id: true, assignee: true, status: true, question: true, answer: true, answeredBy: true } }),
    ]);
    const sig = this.signature({ msgs: messages, execs, apps, staff, status: ticket.status, order: ticket.orderNumber, orderVerified: `${ticket.orderNumberVerified ? 1 : 0}:${ticket.orderVerifiedAt ? +ticket.orderVerifiedAt : 0}` });
    if (!opts.force && ticket.aiSummarySig === sig && ticket.aiSummary) return { generated: false, reason: 'unchanged' };

    // Kompakten, aber VOLLSTÄNDIGEN Verlauf als Fakten an das Modell geben (keine abgeschnittene Einzelnachricht).
    const facts: string[] = [];
    facts.push(`TICKET ${ticket.ticketNo} · Status: ${ticket.status} · Zuständig: ${ticket.assignee ?? '—'} · Bestellung: ${ticket.orderNumber ?? 'unbekannt'}${ticket.product ? ` · Produkt: ${ticket.product}` : ''}`);
    // Verifizierte Shopify-Bestelldaten (nur wenn gegen Kundenidentität bestätigt) → exakter Zahl-/Versand-/
    // Stornostatus, damit das Modell Rückerstattung NICHT mit Stornierung verwechselt und keine Fakten erfindet.
    const oi: any = ticket.orderNumberVerified === true ? ticket.orderInfo : null;
    if (oi) {
      const items = Array.isArray(oi.lineItems) ? oi.lineItems.map((li: any) => `${li.quantity ?? 1}× ${li.title ?? ''}${li.variant ? ` (${li.variant})` : ''}`).join('; ') : '';
      facts.push(`VERIFIZIERTE SHOPIFY-BESTELLUNG ${oi.name ?? ''}: Zahlstatus=${oi.financialStatus ?? '?'} · Versandstatus=${oi.fulfillmentStatus ?? 'unversendet'} · Storniert=${oi.cancelledAt ? `JA (${oi.cancelledAt})` : 'NEIN'} · Summe=${oi.totalPrice ?? '?'} ${oi.currency ?? ''}${items ? ` · Positionen: ${items}` : ''}. WICHTIG: „refunded" bedeutet zurückerstattet, NICHT automatisch storniert; Stornierung nur wenn Storniert=JA.`);
    } else if (ticket.orderNumber) {
      facts.push(`BESTELLNUMMER ${ticket.orderNumber} ist ERKANNT, aber NICHT gegen Shopify verifiziert — Bestelldetails/Storno-/Zahlstatus NICHT als gesichert darstellen.`);
    }
    for (const m of messages) {
      const who = m.direction === 'inbound' ? 'KUNDE' : m.direction === 'outbound' ? (m.author === 'staff' ? 'MITARBEITER→KUNDE (versendet)' : 'BOT→KUNDE (versendet)') : `INTERN (${m.author})`;
      facts.push(`[${who} ${m.receivedAt ? new Date(m.receivedAt).toLocaleString('de-DE') : ''}] ${this.clean(m.subject, 120)} :: ${this.clean(m.body, 900)}`);
    }
    for (const s of staff) facts.push(`MITARBEITERANFRAGE an ${s.assignee} (${s.status})${s.question ? `: ${this.clean(s.question, 300)}` : ''}${s.answer ? ` — ANTWORT (${s.answeredBy ?? ''}): ${this.clean(s.answer, 400)}` : ''}`);
    for (const a of apps) facts.push(`GROKBOT-ENTSCHEIDUNG: ${a.decision}${a.valid ? ' (gültig)' : ' (ungültig)'}${a.usedAt ? ' · ausgeführt' : ''}${a.closesTicket ? ' · schließt Ticket' : ''}${a.awaitsCustomer ? ' · erwartet Kundenhandlung' : ''}${a.correctionNotes ? ` · Hinweis: ${this.clean(a.correctionNotes, 200)}` : ''}`);
    for (const e of execs) facts.push(`AKTION: ${e.actionType} → ${e.status}${e.simulated ? ' (simuliert)' : ''}${(e.detail as any)?.reason ? ` (${(e.detail as any).reason})` : ''}`);
    // Systemseitige Rahmenbedingung: Shopify-Schreibzugriff ist deaktiviert → Lea kann Adressänderungen/
    // Shopify-Schreibaktionen NICHT selbst ausführen (sie bleiben blockiert; zuständig ist das Team im Shopify-Backend).
    facts.push('RAHMEN: Shopify-Schreibzugriff ist derzeit DEAKTIVIERT. Lea kann KEINE Adressänderung/Shopify-Schreibaktion ausführen — solche Schritte sind blockiert und liegen beim menschlichen Team (Shopify-Backend), nicht bei Lea.');

    const system = 'Du bist Analyst im Kundenservice von Filapen (3D-Stifte, Filament, Lernprodukte). Fasse den GESAMTEN Gesprächsverlauf in natürlichem, flüssigem Deutsch zu einem kurzen Fließtext zusammen, sodass eine fremde Person ohne Vorwissen den Sachverhalt sofort versteht. ' +
      'FORMAT: 2–3 verständliche Sätze; bei komplexeren Fällen einige Sätze mehr. KEINE Kategorien, KEINE Zwischenüberschriften, KEINE Stichpunkte/Aufzählungen — ausschließlich zusammenhängende Sätze. ' +
      'STRIKTE REGELN: Nichts erfinden. Gib ausschließlich den TATSÄCHLICHEN Sachstand und die BESTEHENDEN Zuständigkeiten wieder — erfinde KEINE Geschäftsentscheidungen, Fristen, Mitarbeiteraufgaben oder Kundenpflichten. ' +
      'Ein Entwurf ist KEINE versendete Antwort. Eine interne Mitarbeiterantwort ist KEINE Kundenantwort. Eine Rückerstattung gilt nur als erfolgt, wenn sie ausdrücklich bestätigt/ausgeführt ist; „refunded" ist NICHT „storniert" (Stornierung nur bei Storniert=JA). ' +
      'Unterscheide GEPLANT ≠ VERBINDLICH ZUGESAGT ≠ DURCHGEFÜHRT: stelle einen geplanten Termin NIEMALS als verbindliche Frist dar. ' +
      'Ist eine Aktion systemseitig blockiert (z. B. Shopify-Schreibzugriff deaktiviert), kann Lea sie NICHT ausführen — nenne die reale Blockierung und den zuständigen menschlichen Akteur (Team/Shopify-Backend). Muss der Kunde nichts tun (wartet nur auf eine veranlasste Gutschrift), erfinde KEINE Kundenpflicht. ' +
      'Keine technischen IDs, Prüfsummen, UUIDs, KC-Verweise, Kontaktformular-Rohtexte, abgeschnittene Originalnachrichten oder Zeitstempel-Aufzählungen. ' +
      'Antworte AUSSCHLIESSLICH als JSON: {"zusammenfassung":"<der Fließtext>"}.';
    const user = `Verlauf:\n${facts.join('\n')}\n\nGib die natürliche Fließtext-Zusammenfassung als JSON {"zusammenfassung":"…"} zurück.`;

    let provider = '';
    try {
      const r = await this.callModel(system, user);
      const raw = r.raw; provider = r.provider;
      // Robust entpacken: Modell liefert teils ```json```-Hüllen oder DOPPELT verschachtelte
      // {"zusammenfassung": "{\"zusammenfassung\": ...}"}-Objekte. Bis zu dreimal die Hülle abtragen.
      const unwrap = (s: string): string => {
        let v = (s ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
        for (let i = 0; i < 3; i++) {
          const m = v.match(/\{[\s\S]*\}/);
          if (!m) break;
          try { const p = JSON.parse(m[0]); if (p && typeof p.zusammenfassung === 'string') { v = p.zusammenfassung.trim(); continue; } } catch { /* kein valides JSON */ }
          break;
        }
        return v;
      };
      let text = unwrap(raw);
      // Falls das Modell doch Aufzählungszeichen/Überschriften liefert → zu Fließtext glätten.
      text = text.replace(/\r/g, '').replace(/^\s*[-*•]\s*/gm, '').replace(/^#{1,6}\s*/gm, '').replace(/\n{2,}/g, ' ').replace(/\n/g, ' ').replace(/\s{2,}/g, ' ').trim();
      // Sicherheitsnetz: falls immer noch eine JSON-Hülle übrig ist, nicht speichern.
      if (/^\{\s*"?zusammenfassung"?\s*:/.test(text)) return { generated: false, reason: 'unparsed_json' };
      if (text.length < 10) return { generated: false, reason: 'empty' };
      await this.prisma.csTicket.update({ where: { id: ticketId }, data: { aiSummary: { text } as any, aiSummaryAt: new Date(), aiSummarySig: sig } });
      return { generated: true, provider };
    } catch (e: any) {
      const reason = String(e?.message ?? e).slice(0, 180);
      this.logger.warn(`Summary-Erzeugung fehlgeschlagen (${ticketId}): ${reason}`);
      return { generated: false, reason };
    }
  }

  /**
   * Scheduler-Batch. WICHTIG (AB14): GEÄNDERTE Tickets haben VORRANG vor dem historischen Rückstand —
   * neue Kundennachricht / Mitarbeiterentscheidung / versendete Antwort führt zeitnah zu einer
   * aktualisierten Zusammenfassung und wartet NICHT hinter dem Altbestand. 2-Minuten-Marge schließt die
   * gerade erst erzeugten Tickets aus (keine Selbst-Neuerzeugung). Danach füllt der Rückstand das Restbudget.
   */
  async refreshBatch(orgId: string, max = 4): Promise<{ generated: number; checked: number; changedQueued: number }> {
    if (!this.anthropic && !this.openai) {
      const recent = await this.prisma.csAuditLog.findFirst({ where: { orgId, action: 'summary.ai_unconfigured', createdAt: { gt: new Date(Date.now() - 30 * 60000) } }, select: { id: true } }).catch(() => null);
      if (!recent) await this.audit.log(orgId, { actorType: 'system', action: 'summary.ai_unconfigured', entityType: 'ticket', summary: 'KI-Zusammenfassung inaktiv: weder ANTHROPIC_API_KEY noch OPENAI_API_KEY ist im API-Dienst geladen.' }).catch(() => undefined);
      return { generated: 0, checked: 0, changedQueued: 0 };
    }
    // §1 DURCHSATZ & FAIRNESS: höchstens die HÄLFTE des Budgets für bereits zusammengefasste, nur VERÄNDERTE
    // Tickets (zeitnahe Aktualisierung) — die andere Hälfte ist für FEHLENDE (neue) Zusammenfassungen
    // reserviert, damit der Rückstand an Erstzusammenfassungen nicht durch ständige Aktualisierungen
    // ausgehungert wird. Ungenutztes Budget fließt jeweils in die andere Gruppe. AKTIVE Tickets zuerst.
    const changedCap = Math.max(1, Math.floor(max / 2));
    // WICHTIG: org_id ist eine uuid-Spalte. $queryRawUnsafe bindet $1 als TEXT → ohne ::uuid-Cast schlägt
    // „uuid = text" fehl (Query wirft → leeres Ergebnis → kein Modellaufruf, keine Zusammenfassung). Daher $1::uuid.
    const changed = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id FROM cs_tickets WHERE org_id=$1::uuid AND status <> 'age_excluded' AND ai_summary_at IS NOT NULL AND updated_at > ai_summary_at + interval '2 minutes'
       ORDER BY (status IN ('resolved','waiting_for_customer')) ASC, updated_at DESC LIMIT $2`,
      orgId, changedCap,
    ).catch((e) => { this.logger.warn(`changed-Query: ${String((e as any)?.message ?? e).slice(0, 120)}`); return [] as Array<{ id: string }>; });
    const missing = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id FROM cs_tickets WHERE org_id=$1::uuid AND status <> 'age_excluded' AND ai_summary_at IS NULL
       ORDER BY (status = 'resolved') ASC, updated_at DESC LIMIT $2`,
      orgId, max,
    ).catch((e) => { this.logger.warn(`missing-Query: ${String((e as any)?.message ?? e).slice(0, 120)}`); return [] as Array<{ id: string }>; });
    // changed (bis changedCap) + missing, auf max begrenzt → fehlende Tickets füllen das von changed
    // ungenutzte Budget auf und erhalten garantiert mindestens die Hälfte.
    const ids = [...changed.map((r) => r.id), ...missing.map((r) => r.id)].slice(0, max);
    let generated = 0; let checked = 0; let firstFailReason: string | null = null; let providerUsed = '';
    // In kleinen PARALLELEN Blöcken ausführen, um die Wartezeit je Takt zu begrenzen.
    for (let i = 0; i < ids.length; i += 4) {
      const chunk = ids.slice(i, i + 4);
      const results = await Promise.all(chunk.map((id) => this.generateForTicket(orgId, id).catch((e: any) => ({ generated: false, reason: String(e?.message ?? e).slice(0, 180) }))));
      for (const res of results) { checked++; if (res.generated) { generated++; if (!providerUsed && (res as any).provider) providerUsed = (res as any).provider; } else if (!firstFailReason && (res as any).reason && (res as any).reason !== 'unchanged') firstFailReason = (res as any).reason; }
    }
    // §1 BEOBACHTBARKEIT: Fehlschlag (Kandidaten geprüft, 0 erzeugt, nicht nur „unchanged") → ersten Fehlergrund
    // protokollieren. Erfolg → EINMAL je ~15 Min den genutzten Anbieter protokollieren (positiver Funktionsnachweis).
    if (generated === 0 && checked > 0 && firstFailReason) {
      await this.audit.log(orgId, { actorType: 'system', action: 'summary.batch_failed', entityType: 'ticket', summary: `KI-Zusammenfassung: ${checked} Ticket(s) geprüft, 0 erzeugt — erster Fehlergrund: ${firstFailReason}` }).catch(() => undefined);
    } else if (generated > 0) {
      const recent = await this.prisma.csAuditLog.findFirst({ where: { orgId, action: 'summary.batch_ok', createdAt: { gt: new Date(Date.now() - 15 * 60000) } }, select: { id: true } }).catch(() => null);
      if (!recent) await this.audit.log(orgId, { actorType: 'system', action: 'summary.batch_ok', entityType: 'ticket', summary: `KI-Zusammenfassung aktiv (Anbieter: ${providerUsed || 'unbekannt'}): ${generated} von ${checked} geprüften Tickets erzeugt.` }).catch(() => undefined);
    }
    return { generated, checked, changedQueued: changed.length };
  }
}
