import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';
import { ticketAgeCutoff, isTechnicalSender, MARKETING_MAILBOX } from './cs-wait.util';
import { decideWakeGuard, WakeGuardState } from './cs-wakeguard.util';

// Bearbeitungs-Lease: externe Bot-Läufe (LLM) können länger dauern; 10 Min reduziert unnötige
// Neueinreihungen durch Lease-Ablauf. Doppelverarbeitung ist ohnehin durch Idempotenz
// (idempotencyKey) + atomaren Freigabe-Verbrauch ausgeschlossen. Per Env übersteuerbar.
const LEASE_MS = Math.max(1, parseInt(process.env.CS_LEASE_MINUTES ?? '10', 10) || 10) * 60 * 1000;
const BACKOFF_BASE_MS = 30 * 1000; // exponentielles Backoff bei Wiederholung.
// Kapazitätssteuerung: höchstens so viele gleichzeitig in Bearbeitung befindliche Aufträge
// je Rolle. Der Webhook ist nur ein inhaltsloser „Arbeit vorhanden"-Weckruf; der Bot zieht
// die Aufträge selbst (claimNext, FIFO). Deshalb reicht EIN Weckruf je Rolle pro Durchlauf —
// NICHT ein Weckruf je Auftrag (das stürmte die externen Bots in Drosselung/Abbrüche).
// Per Env tunebar (CS_MAX_INFLIGHT_PER_ROLE), Default bewusst konservativ.
const MAX_INFLIGHT_PER_ROLE = Math.max(1, parseInt(process.env.CS_MAX_INFLIGHT_PER_ROLE ?? '5', 10) || 5);
// KOSTEN/Weckruf-Entprellung (Punkt 1-3): Ein ausgelöster, aber noch nicht beanspruchter Weckruf
// gilt für dieses Fenster als bereits laufende Aktivierung und zählt gegen die Kapazität. So wird
// NICHT in jedem 5-Minuten-Takt erneut die volle Kapazität an Weckrufen für dieselben, bereits
// geweckten Aufträge abgefeuert (gemessen: 33 Weckrufe / 0 Claims bei 9 fälligen Aufträgen). Nach
// EINEM Weckruf zieht der Bot selbst alle fälligen Aufträge (claimNext, FIFO) bis MAX_INFLIGHT —
// die parallele Bearbeitung echter Anfragen bleibt also unverändert erhalten.
const WAKE_COOLDOWN_MS = Math.max(0, parseInt(process.env.CS_WAKE_COOLDOWN_MS ?? '120000', 10) || 120000);
// KOSTENSCHUTZ No-Progress-Breaker (§1/§2): nach so vielen fruchtlosen Weckrufen (Weckruf erfolgt,
// aber trotz fälliger Aufträge keine Übernahme) wird vorübergehend nicht mehr geweckt; nach der
// Sperrdauer genau EIN kontrollierter Versuch. Eine erfolgreiche Übernahme setzt alles zurück.
const NOPROGRESS_LIMIT = Math.max(1, parseInt(process.env.CS_NOPROGRESS_LIMIT ?? '3', 10) || 3);
const NOPROGRESS_SUPPRESS_MS = Math.max(60000, (parseInt(process.env.CS_NOPROGRESS_SUPPRESS_MINUTES ?? '30', 10) || 30) * 60 * 1000);

// Auftragspriorität je Typ. claimNext sortiert ORDER BY priority DESC, available_at ASC. Ohne
// Priorität würden VERSANDaufträge (execute_check/decision_ready, availableAt=Freigabezeitpunkt)
// hinter den historischen ERSTENTWÜRFEN (draft_request, availableAt=altes E-Mail-Datum) einsortiert
// und dauerhaft verdrängt. Höhere Priorität für Versand/Fortsetzung stellt sicher, dass gültig
// freigegebene, fällige Antworten ZUERST ausgeführt werden — die FIFO-Reihenfolge der Erstentwürfe
// (nach E-Mail-Eingangsdatum) bleibt innerhalb des Typs erhalten.
const TYPE_PRIORITY: Record<string, number> = {
  execute_check: 30, // Versand freigegebener Antworten
  decision_ready: 30, // Grokbot-Entscheidung → Versand
  staff_answered: 25, // Mitarbeiterentscheidung liegt vor → fortsetzen
  revise: 20, // Korrektur/Neuprüfung eines bestehenden Vorgangs
  review_request: 15, // Grokbot-QC
  close_review: 15, // Grokbot-QC für Fälle ohne Antwortbedarf
  escalation_notify: 15, // Mitarbeiterbenachrichtigung
  draft_request: 0, // Erstbearbeitung neuer/historischer Anfragen (niedrigste, FIFO nach Eingang)
};

/**
 * HUB-SEITE der automatischen Bot-Zusammenarbeit.
 *
 * Der Hub ist eine REST-API; Lea/Grokbot sind externe Agenten. Der Hub kann die
 * Zusammenarbeit zuverlässig STEUERN (persistente Warteschlange mit Idempotenz,
 * Wiederholungen, Leases, Zeitüberschreitungen, Dead-Letter, Endlosschleifen-
 * Schutz, vollständigem Audit) und – sofern eine Webhook-URL hinterlegt ist –
 * Aufträge aktiv AUSLIEFERN (signiert). Die tatsächliche AKTIVIERUNG des externen
 * Grok-Bots erfordert eine nachweislich verfügbare Gegenstelle (Webhook-Empfang,
 * Polling oder serverseitige Ausführung per xAI-API-Schlüssel) — siehe Bericht.
 */
@Injectable()
export class CsOrchestratorService {
  constructor(private readonly prisma: PrismaService, private readonly audit: CsAuditService) {}

  /** Auftrag einreihen (idempotent über dedupKey: nur EIN aktiver Auftrag je Schlüssel). */
  async enqueue(
    orgId: string,
    input: { type: string; targetRole: string; ticketId?: string; draftId?: string; approvalId?: string; dedupKey?: string; customerKey?: string; payload?: any; availableAt?: Date; maxAttempts?: number; priority?: number },
  ) {
    const ACTIVE = ['queued', 'claimed', 'processing'];
    if (input.dedupKey) {
      const active = await this.prisma.csBotTask.findFirst({ where: { orgId, dedupKey: input.dedupKey, status: { in: ACTIVE } } });
      if (active) return { id: active.id, deduplicated: true };
    }
    // Einzel-Flug je Kunde (nur draft_request): höchstens ein aktiver Auftrag pro customerKey →
    // verhindert konkurrierende Lea-Läufe für zusammengehörige Anfragen desselben Kunden.
    if (input.customerKey && input.type === 'draft_request') {
      const activeCust = await this.prisma.csBotTask.findFirst({ where: { orgId, customerKey: input.customerKey, type: 'draft_request', status: { in: ACTIVE } } });
      if (activeCust) return { id: activeCust.id, deduplicated: true };
    }
    try {
      const t = await this.prisma.csBotTask.create({
        data: {
          orgId, type: input.type, targetRole: input.targetRole,
          ticketId: input.ticketId ?? null, draftId: input.draftId ?? null, approvalId: input.approvalId ?? null,
          dedupKey: input.dedupKey ?? null, customerKey: input.customerKey ?? null, payload: input.payload ?? undefined,
          availableAt: input.availableAt ?? new Date(), maxAttempts: input.maxAttempts ?? 5, priority: input.priority ?? TYPE_PRIORITY[input.type] ?? 0,
        },
      });
      await this.audit.log(orgId, { actorType: 'system', action: 'task.enqueued', entityType: 'task', entityId: t.id, ticketId: input.ticketId, summary: `${input.type} → ${input.targetRole}` });
      return { id: t.id, deduplicated: false };
    } catch (e: any) {
      // Unique-Verletzung (paralleles Enqueue) → bestehenden aktiven Auftrag liefern (dedupKey ODER customerKey).
      const active =
        (input.dedupKey ? await this.prisma.csBotTask.findFirst({ where: { orgId, dedupKey: input.dedupKey, status: { in: ACTIVE } } }) : null) ??
        (input.customerKey && input.type === 'draft_request' ? await this.prisma.csBotTask.findFirst({ where: { orgId, customerKey: input.customerKey, type: 'draft_request', status: { in: ACTIVE } } }) : null);
      if (active) return { id: active.id, deduplicated: true };
      throw e;
    }
  }

  /**
   * Neue Arbeitsanweisung an Lea (Super-Admin/Owner) — auch bei bereits abgeschlossenen Tickets.
   * Legt die Anweisung als internen Verlaufseintrag ab und startet GENAU für dieses Ticket eine neue
   * Bearbeitungsrunde (draft_request an Lea). KEINE pauschale Reaktivierung anderer Tickets, keine
   * Umgehung der Sicherheitsprüfungen: Lea erstellt, Grokbot prüft, der Hub führt aus (automatischer
   * Versand nach Freigabe). mode='template' (templateOnly) → ausdrücklich angeforderte Vorlage, die
   * NICHT automatisch versendet wird (wartet auf den Versenden-Button).
   */
  async adminInstruct(orgId: string, ticketId: string, actor: { userId?: string; name?: string | null }, body: { text: string; templateOnly?: boolean }) {
    const ticket = await this.prisma.csTicket.findFirst({ where: { id: ticketId, orgId }, select: { id: true, ticketNo: true, status: true } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    const text = (body.text ?? '').trim();
    if (!text) throw new BadRequestException('Anweisungstext erforderlich');
    const templateOnly = body.templateOnly === true;
    await this.prisma.csTicketMessage.create({ data: { orgId, ticketId, direction: 'internal', author: 'staff', fromAddress: actor.name ?? 'Business Hub', subject: `Arbeitsanweisung an Lea${templateOnly ? ' (nur Vorlage)' : ''}`, body: text, receivedAt: new Date() } }).catch(() => undefined);
    // Abgeschlossenes/ausgeschlossenes Ticket NUR für diese Runde wieder aktiv setzen (explizite Anweisung).
    if (ticket.status === 'resolved' || ticket.status === 'age_excluded') {
      await this.prisma.csTicket.update({ where: { id: ticketId }, data: { status: 'in_progress', assignee: 'lea', resolvedAt: null, resolvedReason: null } }).catch(() => undefined);
    }
    const r = await this.enqueue(orgId, { type: 'draft_request', targetRole: 'lea', ticketId, dedupKey: `instruct:${ticketId}:${Date.now()}`, payload: { trigger: 'admin_instruction', instruction: text, templateOnly } });
    await this.wakeRole(orgId, 'lea').catch(() => undefined);
    await this.audit.log(orgId, { actorType: 'user', actorId: actor.userId, actorName: actor.name ?? undefined, action: 'ticket.admin_instruction', entityType: 'ticket', entityId: ticketId, ticketId, summary: `${ticket.ticketNo}: neue Anweisung an Lea${templateOnly ? ' (nur Vorlage, kein Auto-Versand)' : ' (regulärer Ablauf, Versand nach Grokbot-Freigabe)'}` });
    return { ok: true, taskId: r.id };
  }

  /**
   * Ausdrücklicher Versandauftrag für eine zuvor als Vorlage erstellte Antwort (Versenden-Button).
   * Hebt die Vorlagen-Sperre (templateOnly) auf und überführt den Entwurf in den REGULÄREN Ablauf
   * (Grokbot-Prüfung bzw. serverseitige Ausführung bei vorhandener Freigabe). UMGEHT KEINE
   * Sicherheitsprüfungen. Bereits versendete/ersetzte Vorlagen werden nicht erneut versendet.
   */
  /**
   * §2: Nach dem Bearbeiten einer Vorlage (neue, eingereichte Version) die ERNEUTE Grokbot-Prüfung
   * anstoßen. Die Vorlage bleibt templateOnly (kein Auto-Versand); erst ein ausdrücklicher Versandauftrag
   * (requestTemplateSend) überführt die geprüfte Fassung in den Versand.
   */
  async requestTemplateReview(orgId: string, ticketId: string, draftId: string, actor: { userId?: string; name?: string | null }) {
    await this.enqueue(orgId, { type: 'review_request', targetRole: 'grokbot', ticketId, draftId, dedupKey: `review:${draftId}:tpledit`, payload: { trigger: 'template_edited' } });
    await this.prisma.csTicket.update({ where: { id: ticketId }, data: { status: 'waiting_for_review', assignee: 'grokbot' } }).catch(() => undefined);
    await this.wakeRole(orgId, 'grokbot').catch(() => undefined);
    await this.audit.log(orgId, { actorType: 'user', actorId: actor.userId, actorName: actor.name ?? undefined, action: 'ticket.template_review_requested', entityType: 'draft', entityId: draftId, ticketId, summary: 'Bearbeitete Vorlage zur erneuten Grokbot-Prüfung eingereicht (bleibt Vorlage bis ausdrücklicher Versandauftrag)' });
    return { ok: true, draftId };
  }

  async requestTemplateSend(orgId: string, ticketId: string, draftId: string, actor: { userId?: string; name?: string | null }) {
    const draft = await this.prisma.csDraft.findFirst({ where: { id: draftId, orgId, ticketId }, select: { id: true, status: true } });
    if (!draft) throw new NotFoundException('Entwurf nicht gefunden');
    if (draft.status === 'sent') throw new BadRequestException('Diese Vorlage wurde bereits versendet.');
    if (draft.status === 'superseded' || draft.status === 'rejected') throw new BadRequestException('Diese Vorlage ist nicht mehr aktuell (ersetzt/abgelehnt).');
    await this.prisma.csDraft.update({ where: { id: draftId }, data: { templateOnly: false } });
    const approval = await this.prisma.csApproval.findFirst({ where: { orgId, draftId, decision: 'approved', valid: true, usedAt: null }, orderBy: { createdAt: 'desc' }, select: { id: true } });
    if (draft.status === 'approved' && approval) {
      await this.enqueue(orgId, { type: 'execute_check', targetRole: 'lea', ticketId, draftId, approvalId: approval.id, dedupKey: `execcheck:${approval.id}`, payload: { approvalId: approval.id, trigger: 'template_send_order' } });
      await this.prisma.csTicket.update({ where: { id: ticketId }, data: { status: 'waiting_for_send', assignee: 'lea' } }).catch(() => undefined);
      await this.wakeRole(orgId, 'lea').catch(() => undefined);
    } else {
      await this.enqueue(orgId, { type: 'review_request', targetRole: 'grokbot', ticketId, draftId, dedupKey: `review:${draftId}:sendorder`, payload: { trigger: 'template_send_order' } });
      await this.prisma.csTicket.update({ where: { id: ticketId }, data: { status: 'waiting_for_review', assignee: 'grokbot' } }).catch(() => undefined);
      await this.wakeRole(orgId, 'grokbot').catch(() => undefined);
    }
    await this.audit.log(orgId, { actorType: 'user', actorId: actor.userId, actorName: actor.name ?? undefined, action: 'ticket.template_send_ordered', entityType: 'draft', entityId: draftId, ticketId, summary: `Versandauftrag für Vorlage erteilt (${draft.status === 'approved' && approval ? 'Ausführung' : 'Grokbot-Prüfung'} angestoßen) — regulärer Ablauf, keine Umgehung` });
    return { ok: true };
  }

  /**
   * Übergabe neuer Kundenanfragen an Lea (Teil des vereinbarten automatischen Ablaufs). Für jedes
   * offene, noch unbearbeitete Ticket (status 'new', KEIN Entwurf) wird GENAU EIN draft_request-
   * Auftrag für Lea eingereiht (dedupKey je Ticket → keine Doppelaufträge) und Lea aktiviert.
   * FIFO: availableAt = erste Kundennachricht → claimNext (ORDER BY available_at ASC) liefert die
   * ÄLTESTE unbeantwortete Anfrage zuerst. Nur im Live-Betrieb (autoOrchestration). Deckt neu
   * importierte UND bereits vorhandene offene Tickets ab (z. B. beim Klick auf LIVE).
   */
  async activateNewTickets(orgId: string, limit = 50): Promise<{ activated: number; reason?: string }> {
    const s = await this.prisma.csSettings.findUnique({ where: { orgId }, select: { autoOrchestration: true, marketingPaused: true } });
    if (!s?.autoOrchestration) return { activated: 0, reason: 'not_live' };
    const marketingPaused = !!s.marketingPaused;
    // Kandidaten FIFO (älteste Anfrage zuerst). Auch bereits beantwortete/abgeschlossene Tickets,
    // damit FOLGEFRAGEN erfasst werden. „Zu bearbeiten" = letzte Kundennachricht ist neuer als die
    // letzte gesendete Antwort UND es existiert noch kein Entwurf FÜR DIESE RUNDE.
    // Altersgrenze: nur Tickets, deren LETZTE Kundennachricht innerhalb der 30-Tage-Grenze liegt,
    // an Lea übergeben (ältere werden separat ausgeschlossen, s. Scheduler.excludeAgedTickets).
    // Kandidaten SERVERSEITIG vorfiltern (FIFO) — nur Tickets, deren AKTUELLE Runde noch NICHT an Lea
    // übergeben, noch nicht beantwortet und nicht abgeschlossen ist. Vorher wurden pauschal die 300
    // ÄLTESTEN Tickets innerhalb der Altersgrenze geladen — INKLUSIVE bereits übergebener; diese
    // verstopften das Fenster, sodass neuere unbeantwortete Tickets NIE einen draft_request erhielten
    // (Entwurfsstau). Der Vorfilter entfernt bereits übergebene/beantwortete/abgeschlossene Runden,
    // sodass die ältesten WIRKLICH OFFENEN Anfragen (auch neu eingegangene) zuerst erfasst werden.
    const cutoff = ticketAgeCutoff();
    const candidateRows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT t.id FROM cs_tickets t
      WHERE t.org_id = ${orgId}::uuid
        AND t.last_customer_message_at >= ${cutoff}
        AND t.status <> 'age_excluded'
        -- Ohne importierte Kundennachricht ist KEIN regelkonformer Entwurf möglich. Solche Tickets (z. B.
        -- Importlücke) NICHT an Lea übergeben — sonst entsteht eine Endlosschleife aus sterbenden
        -- draft_request-Aufträgen (tote Tasks blockieren die Neuübergabe nicht). Sobald die Nachricht
        -- (per Recovery/ingest) vorliegt, wird das Ticket automatisch wieder berücksichtigt.
        AND EXISTS (
          SELECT 1 FROM cs_ticket_messages m
          WHERE m.ticket_id = t.id AND m.direction = 'inbound' )
        AND NOT EXISTS (
          SELECT 1 FROM cs_bot_tasks b
          WHERE b.ticket_id = t.id AND b.type = 'draft_request'
            AND b.status NOT IN ('cancelled','dead')
            AND b.created_at >= t.last_customer_message_at )
        AND NOT EXISTS (
          SELECT 1 FROM cs_executions e
          WHERE e.ticket_id = t.id AND e.action_type = 'send_email' AND e.status = 'succeeded'
            AND COALESCE(e.completed_at, e.created_at) >= t.last_customer_message_at )
        AND (t.resolved_at IS NULL OR t.resolved_at < t.last_customer_message_at)
        AND ( ${!marketingPaused}::boolean OR lower(coalesce(t.mailbox,'')) <> ${MARKETING_MAILBOX} )
      ORDER BY t.first_message_at ASC NULLS LAST, t.created_at ASC
      LIMIT 400`;
    if (candidateRows.length === 0) return { activated: 0 };
    const candidateIds = candidateRows.map((r) => r.id);
    const orderIdx = new Map(candidateIds.map((id, i) => [id, i] as const));
    const ticketsUnordered = await this.prisma.csTicket.findMany({
      where: { orgId, id: { in: candidateIds } },
      select: { id: true, firstMessageAt: true, createdAt: true, lastCustomerMessageAt: true, resolvedAt: true, mailbox: true, customerEmail: true },
    });
    const tickets = ticketsUnordered.sort((a, b) => (orderIdx.get(a.id)! - orderIdx.get(b.id)!));
    if (tickets.length === 0) return { activated: 0 };
    const ids = tickets.map((t) => t.id);
    const [sends, draftReqs, inflightDrafts] = await Promise.all([
      this.prisma.csExecution.findMany({ where: { orgId, ticketId: { in: ids }, actionType: 'send_email', status: 'succeeded' }, select: { ticketId: true, completedAt: true, createdAt: true }, orderBy: { createdAt: 'desc' } }),
      // Letzte ÜBERGABE an Lea (draft_request) als „Runde bereits angestoßen"-Marker — UNABHÄNGIG davon,
      // ob daraus ein Entwurf wurde. Lea kann eine Anfrage bewusst ohne Entwurf abschließen (durch eine
      // gemeinsame Antwort abgedeckt); dann darf NICHT alle 5 Min erneut übergeben werden (Endlosschleife).
      this.prisma.csBotTask.findMany({ where: { orgId, ticketId: { in: ids }, type: 'draft_request', status: { notIn: ['cancelled', 'dead'] } }, select: { ticketId: true, createdAt: true }, orderBy: { createdAt: 'desc' } }),
      // Entwürfe mit einer laufenden Antwort (eingereicht/freigegeben, noch nicht versandt): weder das
      // Hauptticket noch die davon ABGEDECKTEN Tickets dürfen in diesem Fenster neu an Lea übergeben werden.
      this.prisma.csDraft.findMany({ where: { orgId, status: { in: ['submitted', 'approved'] } }, select: { ticketId: true, coveredTicketIds: true } }),
    ]);
    const lastAnswer = new Map<string, number>();
    for (const e of sends) if (e.ticketId && !lastAnswer.has(e.ticketId)) lastAnswer.set(e.ticketId, (e.completedAt ?? e.createdAt).getTime());
    const lastHandoff = new Map<string, number>();
    for (const b of draftReqs) if (b.ticketId && !lastHandoff.has(b.ticketId)) lastHandoff.set(b.ticketId, b.createdAt.getTime());
    // In-flight: Ticket mit laufendem Entwurf ODER durch einen laufenden gemeinsamen Entwurf abgedeckt.
    const inFlight = new Set<string>();
    for (const d of inflightDrafts) { inFlight.add(d.ticketId); for (const c of (d.coveredTicketIds ?? [])) inFlight.add(c); }
    // Einzel-Flug je Kunde NUR über echte Kundenadressen. Technische/Benachrichtigungs-Absender
    // (z. B. mailer@shopify.com, 217 Tickets) würden sonst 217 unabhängige Vorgänge zu EINEM Kunden
    // serialisieren → je Ticket ein eigener Schlüssel.
    const custKey = (t: { mailbox: string | null; customerEmail: string | null; id: string }) =>
      t.customerEmail && !isTechnicalSender(t.customerEmail) ? `${(t.mailbox ?? '').toLowerCase()}|${t.customerEmail.toLowerCase()}` : `tid:${t.id}`;
    const seenCustomers = new Set<string>();
    let activated = 0;
    for (const t of tickets) {
      if (activated >= limit) break;
      const lcm = t.lastCustomerMessageAt!.getTime();
      // „Erledigt/angestoßen bis" = spätester Zeitpunkt aus: letzte Antwort, Abschluss (resolvedAt),
      // letzte Übergabe an Lea (draft_request). NUR eine Kundennachricht NACH dieser Grenze (echte neue
      // Anfrage/Folgefrage) führt zu neuer Übergabe.
      const handledUntil = Math.max(lastAnswer.get(t.id) ?? 0, t.resolvedAt ? t.resolvedAt.getTime() : 0, lastHandoff.get(t.id) ?? 0);
      if (lcm <= handledUntil) continue;
      // Läuft bereits eine Antwort für dieses Ticket (eigener Entwurf oder als abgedeckt)? → nicht neu übergeben.
      if (inFlight.has(t.id)) continue;
      // EINZEL-FLUG je Kunde: pro Durchlauf höchstens EIN draft_request je Kunde (FIFO: ältestes Ticket
      // zuerst). Die DB-Unique-Sicherung (uq_cs_draftreq_per_customer) garantiert dies auch gegen
      // parallele Durchläufe. Verhindert konkurrierende Lea-Läufe für zusammengehörige Anfragen.
      const ck = custKey(t);
      if (seenCustomers.has(ck)) continue;
      seenCustomers.add(ck);
      const r = await this.enqueue(orgId, {
        type: 'draft_request', targetRole: 'lea', ticketId: t.id,
        dedupKey: `draftreq:${t.id}`, customerKey: ck, availableAt: t.firstMessageAt ?? t.createdAt,
        payload: { trigger: (lastAnswer.get(t.id) ?? 0) > 0 ? 'followup' : 'new_ticket' },
      });
      if (!r.deduplicated) activated++;
    }
    // EIN gebündelter Weckruf statt ein Weckruf je Ticket (Schutz vor Drosselung/Abbrüchen).
    if (activated > 0) await this.wakeRole(orgId, 'lea');
    return { activated };
  }

  /**
   * SICHERHEITSNETZ (AB7/§3): Tickets, die in 'new'/'in_progress' hängen, OBWOHL Lea ihren draft_request
   * bereits terminal (done/dead/cancelled) bearbeitet hat, KEIN Entwurf existiert, KEINE offene
   * Mitarbeiteranfrage besteht und KEIN aktiver Auftrag läuft, werden NICHT pauschal geschlossen, sondern
   * in den REGULÄREN No-Reply-/Spam-Prozess überführt: GENAU EIN close_review-Auftrag an Grokbot. Grokbot
   * entscheidet je Ticket (kein Antwortbedarf → resolved no_reply_needed, ODER Antwort nötig → zurück an Lea).
   * Behebt die Strandung, wenn der externe Lea-Lauf eine Nicht-Kundenmail zwar als „done" quittiert, aber
   * KEINEN No-Reply-Vorschlag gestellt hat (oder ein früherer close_review „dead" lief). >48h, FIFO.
   */
  async reconcileStrandedNoReply(orgId: string, limit = 25): Promise<{ routed: number }> {
    const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT t.id FROM cs_tickets t
       WHERE t.org_id = $1 AND t.status IN ('new','in_progress') AND t.created_at < now() - interval '48 hours'
         AND EXISTS (SELECT 1 FROM cs_ticket_messages m WHERE m.ticket_id=t.id AND m.direction='inbound')
         AND NOT EXISTS (SELECT 1 FROM cs_drafts d WHERE d.ticket_id=t.id)
         AND NOT EXISTS (SELECT 1 FROM cs_staff_requests s WHERE s.ticket_id=t.id AND s.status='open')
         AND EXISTS (SELECT 1 FROM cs_bot_tasks b WHERE b.ticket_id=t.id AND b.type='draft_request' AND b.status IN ('done','dead','cancelled'))
         AND NOT EXISTS (SELECT 1 FROM cs_bot_tasks b WHERE b.ticket_id=t.id AND b.status IN ('queued','claimed','processing'))
       ORDER BY t.created_at ASC LIMIT $2`,
      orgId, limit,
    ).catch(() => [] as Array<{ id: string }>);
    let routed = 0;
    for (const r of rows) {
      // Frischer dedupKey je Anlauf, damit ein zuvor „dead" gelaufener close_review den neuen nicht blockiert.
      const res = await this.enqueue(orgId, { type: 'close_review', targetRole: 'grokbot', ticketId: r.id, dedupKey: `closereview:stranded:${r.id}:${Date.now()}`, payload: { source: 'stranded_safety_net', note: 'draft_request terminal ohne Entwurf — regulärer No-Reply-/Spam-Review durch Grokbot' } }).catch(() => null);
      if (res) routed++;
    }
    if (routed > 0) await this.wakeRole(orgId, 'grokbot');
    return { routed };
  }

  /**
   * Nach dem Nachladen vollständiger Nachrichtentexte: Entwürfe/Freigaben, die auf der
   * ABGESCHNITTENEN Nachricht beruhten, erneut prüfen lassen. Entwertet offene Freigaben
   * (kein Versand auf unvollständiger Basis), stoppt laufende Ausführungsprüfungen und stößt
   * eine Neubearbeitung durch Lea an (bestehender Prozess). Bereits versendete/abgeschlossene
   * Tickets werden NICHT erneut bearbeitet (nur separater Bericht). Keine zusätzliche Freigabestufe.
   */
  async reReviewAfterBackfill(orgId: string, ticketIds: string[]): Promise<{ invalidated: number; revised: number; skipped: number }> {
    let invalidated = 0; let revised = 0; let skipped = 0;
    for (const tid of ticketIds) {
      const t = await this.prisma.csTicket.findFirst({ where: { id: tid, orgId }, select: { id: true, resolvedAt: true } });
      if (!t) { skipped++; continue; }
      const sent = await this.prisma.csExecution.findFirst({ where: { orgId, ticketId: tid, actionType: 'send_email', status: 'succeeded' }, select: { id: true } });
      if (t.resolvedAt || sent) { skipped++; continue; } // bereits beantwortet/abgeschlossen → nicht erneut
      const inv = await this.prisma.csApproval.updateMany({ where: { orgId, ticketId: tid, valid: true, usedAt: null }, data: { valid: false, invalidatedReason: 'message_backfilled' } });
      invalidated += inv.count;
      await this.prisma.csBotTask.updateMany({ where: { orgId, ticketId: tid, type: 'execute_check', status: { in: ['queued', 'claimed', 'processing'] } }, data: { status: 'cancelled', lastError: 'message_backfilled' } }).catch(() => undefined);
      const draft = await this.prisma.csDraft.findFirst({ where: { orgId, ticketId: tid, status: { in: ['submitted', 'approved', 'draft'] } }, orderBy: { createdAt: 'desc' }, select: { id: true } });
      if (draft) {
        const r = await this.enqueue(orgId, { type: 'revise', targetRole: 'lea', ticketId: tid, draftId: draft.id, dedupKey: `revise:${draft.id}:backfill`, payload: { correctionNotes: 'Die ursprüngliche Kundennachricht war auf 255 Zeichen abgeschnitten und wurde vollständig nachgeladen. Bitte den Entwurf auf Basis des VOLLSTÄNDIGEN Kundenanliegens neu erstellen.' } });
        if (!r.deduplicated) revised++;
        await this.prisma.csTicket.update({ where: { id: tid }, data: { status: 'in_progress' } }).catch(() => undefined);
      }
      await this.audit.log(orgId, { actorType: 'system', action: 'ticket.rereview_after_backfill', entityType: 'ticket', entityId: tid, ticketId: tid, summary: `Vollständiger Inhalt nachgeladen → Freigaben entwertet (${inv.count}), Neubearbeitung${draft ? ' angestoßen' : ' nicht nötig'}` });
    }
    if (revised > 0) await this.wakeRole(orgId, 'lea');
    return { invalidated, revised, skipped };
  }

  /**
   * Nach dem Umklassifizieren fälschlich eingehender EIGENER Nachrichten: betroffene Tickets
   * reparieren. Setzt lastCustomerMessageAt auf die letzte ECHTE Kundennachricht zurück und — falls
   * das Ticket dadurch bereits beantwortet ist (Versand erfolgt, keine neuere echte Kundennachricht)
   * — stoppt die irrtümlich ausgelöste neue Runde: offene Freigaben entwerten, offene Aufträge
   * stornieren, Status auf 'waiting_for_customer'. Verhindert Doppelantworten. Verlauf bleibt erhalten.
   */
  async repairReactivatedByOwnMessage(orgId: string, ticketIds: string[]): Promise<{ fixedStatus: number; cancelled: number; invalidated: number }> {
    let fixedStatus = 0; let cancelled = 0; let invalidated = 0;
    for (const tid of ticketIds) {
      const t = await this.prisma.csTicket.findFirst({ where: { id: tid, orgId }, select: { id: true, status: true, firstMessageAt: true, resolvedAt: true } });
      if (!t) continue;
      const lastIn = await this.prisma.csTicketMessage.findFirst({ where: { orgId, ticketId: tid, direction: 'inbound' }, orderBy: { receivedAt: 'desc' }, select: { receivedAt: true } });
      const lcm = lastIn?.receivedAt ?? t.firstMessageAt ?? null;
      if (lcm) await this.prisma.csTicket.update({ where: { id: tid }, data: { lastCustomerMessageAt: lcm } }).catch(() => undefined);
      const sent = await this.prisma.csExecution.findFirst({ where: { orgId, ticketId: tid, actionType: 'send_email', status: 'succeeded' }, orderBy: { createdAt: 'desc' }, select: { completedAt: true, createdAt: true } });
      const answerAt = sent ? (sent.completedAt ?? sent.createdAt) : null;
      // Bereits beantwortet UND keine echte neuere Kundennachricht → irrtümliche Runde stoppen.
      if (answerAt && (!lcm || lcm.getTime() <= answerAt.getTime()) && !t.resolvedAt) {
        const inv = await this.prisma.csApproval.updateMany({ where: { orgId, ticketId: tid, valid: true, usedAt: null }, data: { valid: false, invalidatedReason: 'own_message_reclassified' } });
        invalidated += inv.count;
        const c = await this.prisma.csBotTask.updateMany({ where: { orgId, ticketId: tid, type: { in: ['draft_request', 'revise', 'execute_check', 'review_request'] }, status: { in: ['queued', 'claimed', 'processing'] } }, data: { status: 'cancelled', lastError: 'own_message_reclassified' } });
        cancelled += c.count;
        if (['new', 'in_progress', 'waiting_for_review', 'waiting_for_send', 'approved'].includes(t.status)) {
          await this.prisma.csTicket.update({ where: { id: tid }, data: { status: 'waiting_for_customer' } }).catch(() => undefined);
          fixedStatus++;
        }
        await this.audit.log(orgId, { actorType: 'system', action: 'ticket.repaired_own_message', entityType: 'ticket', entityId: tid, ticketId: tid, summary: 'Eigene Nachricht umklassifiziert → irrtümliche Neu-Runde gestoppt (keine Doppelantwort)' });
      }
    }
    return { fixedStatus, cancelled, invalidated };
  }

  /** Aktuell in Bearbeitung (claimed/processing) je Rolle — für die Kapazitätssteuerung. */
  private async inflightCount(orgId: string, targetRole: string): Promise<number> {
    return this.prisma.csBotTask.count({ where: { orgId, targetRole, status: { in: ['claimed', 'processing'] } } });
  }

  /**
   * Punkt 2: Berücksichtigt bereits AUSGELÖSTE, aber noch nicht beanspruchte Weckrufe in der
   * Kapazitätsrechnung. true = innerhalb des Entprell-Fensters wurde bereits geweckt (ein Lauf ist
   * also unterwegs); dann wird NICHT erneut geweckt, bis der Bot beansprucht (inflight steigt) oder
   * das Fenster abläuft. Quelle: der vorhandene lastActivation-Zeitstempel (kein neues Schema).
   */
  private async recentlyWoken(orgId: string, targetRole: 'lea' | 'grokbot'): Promise<boolean> {
    if (WAKE_COOLDOWN_MS <= 0) return false;
    const s = await this.prisma.csSettings.findUnique({ where: { orgId }, select: { lastActivationLeaAt: true, lastActivationGrokbotAt: true } });
    const ts = targetRole === 'lea' ? s?.lastActivationLeaAt : s?.lastActivationGrokbotAt;
    return !!ts && (Date.now() - ts.getTime()) < WAKE_COOLDOWN_MS;
  }

  /**
   * KOSTENSCHUTZ (§1/§2): deterministischer No-Progress-Breaker. Entscheidet, ob ein ohnehin
   * anstehender Weckruf ausgelöst werden darf. Zählt nur FRUCHTLOSE Weckrufe (Weckruf erfolgt, aber
   * trotz fälliger Aufträge keine Übernahme). Hohes Kundenaufkommen MIT Fortschritt löst nie eine
   * Sperre aus; eine Übernahme (claimNext) setzt alles zurück. Lea/Grokbot getrennt. Keine KI.
   */
  private async evaluateWakeGuard(orgId: string, role: 'lea' | 'grokbot', inflight: number): Promise<{ allow: boolean; suppressed: boolean; reason: string | null }> {
    const s = await this.prisma.csSettings.findUnique({
      where: { orgId },
      select: {
        lastActivationLeaAt: true, lastActivationGrokbotAt: true, lastClaimLeaAt: true, lastClaimGrokbotAt: true,
        wakeNoClaimLea: true, wakeNoClaimGrokbot: true, wakeSuppressedUntilLeaAt: true, wakeSuppressedUntilGrokbotAt: true,
        wakeSuppressReasonLea: true, wakeSuppressReasonGrokbot: true,
      },
    });
    if (!s) return { allow: true, suppressed: false, reason: null };
    const dueCount = await this.prisma.csBotTask.count({ where: { orgId, targetRole: role, status: 'queued', availableAt: { lte: new Date() } } });
    const state: WakeGuardState = role === 'lea'
      ? { noClaim: s.wakeNoClaimLea, suppressedUntil: s.wakeSuppressedUntilLeaAt, reason: s.wakeSuppressReasonLea, lastActivation: s.lastActivationLeaAt, lastClaim: s.lastClaimLeaAt }
      : { noClaim: s.wakeNoClaimGrokbot, suppressedUntil: s.wakeSuppressedUntilGrokbotAt, reason: s.wakeSuppressReasonGrokbot, lastActivation: s.lastActivationGrokbotAt, lastClaim: s.lastClaimGrokbotAt };
    const d = decideWakeGuard(state, { now: Date.now(), inflight, dueCount, limit: NOPROGRESS_LIMIT, suppressMs: NOPROGRESS_SUPPRESS_MS });
    if (d.patch) {
      const p = d.patch;
      const data: any = role === 'lea'
        ? { ...(p.noClaim !== undefined ? { wakeNoClaimLea: p.noClaim } : {}), ...(p.suppressedUntil !== undefined ? { wakeSuppressedUntilLeaAt: p.suppressedUntil } : {}), ...(p.reason !== undefined ? { wakeSuppressReasonLea: p.reason } : {}) }
        : { ...(p.noClaim !== undefined ? { wakeNoClaimGrokbot: p.noClaim } : {}), ...(p.suppressedUntil !== undefined ? { wakeSuppressedUntilGrokbotAt: p.suppressedUntil } : {}), ...(p.reason !== undefined ? { wakeSuppressReasonGrokbot: p.reason } : {}) };
      if (Object.keys(data).length) await this.prisma.csSettings.update({ where: { orgId }, data }).catch(() => undefined);
    }
    // Beobachtbarkeit (deterministisch, keine KI): genau einmal beim Sperren bzw. beim kontrollierten Versuch.
    if (!d.allow && d.suppressed && d.patch?.suppressedUntil) {
      await this.audit.log(orgId, { actorType: 'system', action: 'wake.suppressed', entityType: 'bot', entityId: null, summary: `Kostenschutz: Weckrufe für ${role} vorübergehend ausgesetzt (${d.reason}); nächster kontrollierter Versuch in ~${Math.round(NOPROGRESS_SUPPRESS_MS / 60000)} Min`, metadata: { role, reason: d.reason } }).catch(() => undefined);
    } else if (d.allow && d.controlledRetry) {
      await this.audit.log(orgId, { actorType: 'system', action: 'wake.controlled_retry', entityType: 'bot', entityId: null, summary: `Kostenschutz: kontrollierter erneuter Weckruf für ${role}`, metadata: { role } }).catch(() => undefined);
    }
    return { allow: d.allow, suppressed: d.suppressed, reason: d.reason };
  }

  /**
   * §1: manuelle Wiederaktivierung. Hebt eine vorübergehende Weckruf-Sperre auf, setzt die
   * Fruchtlos-Serie zurück und löst sofort einen kontrollierten Weckruf aus. Je Rolle getrennt —
   * der eine Bot bleibt unberührt.
   */
  async resumeWakeGuard(orgId: string, role: 'lea' | 'grokbot', actorName?: string | null) {
    const data: any = role === 'lea'
      ? { wakeNoClaimLea: 0, wakeSuppressedUntilLeaAt: null, wakeSuppressReasonLea: null }
      : { wakeNoClaimGrokbot: 0, wakeSuppressedUntilGrokbotAt: null, wakeSuppressReasonGrokbot: null };
    await this.prisma.csSettings.update({ where: { orgId }, data }).catch(() => undefined);
    await this.audit.log(orgId, { actorType: 'user', actorName: actorName ?? null, action: 'wake.manual_resume', entityType: 'bot', entityId: null, summary: `Kostenschutz: Weckruf-Sperre für ${role} manuell aufgehoben`, metadata: { role } });
    await this.wakeRole(orgId, role).catch(() => undefined);
    return { ok: true, role };
  }

  /**
   * EIN gebündelter „Arbeit vorhanden"-Weckruf je Rolle — nur wenn Kapazität frei ist.
   * Ersetzt das frühere Weckruf-pro-Auftrag (Sturm → Rate-Limits/Abbrüche). Der Bot zieht
   * danach selbst so viele Aufträge, wie seine Routine erlaubt (claimNext, FIFO).
   */
  async wakeRole(orgId: string, targetRole: 'lea' | 'grokbot'): Promise<void> {
    try {
      const inflight = await this.inflightCount(orgId, targetRole);
      if (inflight >= MAX_INFLIGHT_PER_ROLE) return; // Bot ist ausgelastet — nicht nachstürmen.
      if (await this.recentlyWoken(orgId, targetRole)) return; // Punkt 1/2: Weckruf bereits unterwegs — nicht erneut feuern.
      const guard = await this.evaluateWakeGuard(orgId, targetRole, inflight); // Kostenschutz: No-Progress-Breaker.
      if (!guard.allow) return;
      await this.dispatchWebhook(orgId, targetRole); // ohne taskId = reiner Weckruf
    } catch { /* Weckruf ist best-effort; der Scheduler weckt im nächsten Takt erneut. */ }
  }

  /**
   * PUMPE: weckt eine Rolle je Takt bis zur freien Kapazität, SOLANGE fällige Aufträge in der
   * Warteschlange liegen — unabhängig davon, ob in diesem Takt NEUE Arbeit entstand. Behebt das
   * Verhungern bereits eingereihter, aber nie abgeholter Aufträge (execute_check/decision_ready/
   * draft_request/revise), das sonst freigegebene Antworten dauerhaft liegen lässt. Jeder Weckruf
   * ist inhaltslos; der Bot zieht die Aufträge selbst (claimNext, FIFO). Kapazitätsbasiert statt
   * Sturm (CS_MAX_INFLIGHT_PER_ROLE), mit leichtem Jitter.
   */
  async pumpRole(orgId: string, targetRole: 'lea' | 'grokbot'): Promise<{ pinged: number; queuedDue: number; inflight: number }> {
    try {
      const inflight = await this.inflightCount(orgId, targetRole);
      const queuedDue = await this.prisma.csBotTask.count({ where: { orgId, targetRole, status: 'queued', availableAt: { lte: new Date() } } });
      const capacity = MAX_INFLIGHT_PER_ROLE - inflight;
      if (capacity <= 0 || queuedDue <= 0) return { pinged: 0, queuedDue, inflight };
      // Punkt 2/3: Ein bereits ausgelöster, noch nicht beanspruchter Weckruf zählt als laufende
      // Aktivierung → dann NICHT erneut wecken (verhindert den Weckruf-Sturm für dieselben Aufträge).
      if (await this.recentlyWoken(orgId, targetRole)) return { pinged: 0, queuedDue, inflight };
      const guard = await this.evaluateWakeGuard(orgId, targetRole, inflight); // Kostenschutz: No-Progress-Breaker.
      if (!guard.allow) return { pinged: 0, queuedDue, inflight };
      // EIN gebündelter Weckruf genügt: der Bot zieht danach selbst alle fälligen Aufträge (claimNext,
      // FIFO) bis zur freien Kapazität. Kein Weckruf je Auftrag mehr (früher: Sturm → Leerläufe/Rate-Limits).
      const r = await this.dispatchWebhook(orgId, targetRole);
      const pinged = (r.dispatched || r.simulated) ? 1 : 0;
      return { pinged, queuedDue, inflight };
    } catch { return { pinged: 0, queuedDue: 0, inflight: 0 }; }
  }

  /** Abgelaufene Leases zurückrollen (Zeitüberschreitung): wieder verfügbar machen oder Dead-Letter. */
  async reclaimExpired(orgId: string) {
    const now = new Date();
    const expired = await this.prisma.csBotTask.findMany({ where: { orgId, status: { in: ['claimed', 'processing'] }, leaseExpiresAt: { lt: now } }, take: 100 });
    for (const t of expired) {
      if (t.attempts >= t.maxAttempts) {
        await this.prisma.csBotTask.update({ where: { id: t.id }, data: { status: 'dead', lastError: 'lease_expired_max_attempts' } }).catch(() => undefined);
        await this.audit.log(orgId, { actorType: 'system', action: 'task.dead', entityType: 'task', entityId: t.id, ticketId: t.ticketId ?? undefined, summary: 'Zeitüberschreitung, max. Versuche erreicht' });
      } else {
        await this.prisma.csBotTask.update({ where: { id: t.id }, data: { status: 'queued', claimedBy: null, leaseExpiresAt: null, availableAt: new Date(Date.now() + BACKOFF_BASE_MS) } }).catch(() => undefined);
      }
    }
    return { reclaimed: expired.length };
  }

  /** Nächsten fälligen Auftrag atomar beanspruchen (FOR UPDATE SKIP LOCKED). */
  async claimNext(orgId: string, targetRole: string, claimedBy: string) {
    await this.reclaimExpired(orgId);
    const lease = new Date(Date.now() + LEASE_MS);
    const rows = await this.prisma.$queryRaw<Array<any>>`
      UPDATE cs_bot_tasks SET status='claimed', claimed_by=${claimedBy}, lease_expires_at=${lease}, attempts=attempts+1, updated_at=now()
      WHERE id = (
        SELECT id FROM cs_bot_tasks
        WHERE org_id=${orgId}::uuid AND target_role=${targetRole} AND status='queued' AND available_at<=now()
        ORDER BY priority DESC, available_at ASC
        FOR UPDATE SKIP LOCKED LIMIT 1
      )
      RETURNING id, type, ticket_id AS "ticketId", draft_id AS "draftId", approval_id AS "approvalId", payload, attempts, max_attempts AS "maxAttempts", lease_expires_at AS "leaseExpiresAt";`;
    const task = rows[0] ?? null;
    if (task) {
      // KOSTENSCHUTZ Auto-Rückkehr: erfolgreiche Übernahme hebt eine Sperre auf und setzt die
      // Fruchtlos-Serie der Rolle zurück → sofortiger Normalbetrieb (keine Verzögerung für gesunde Bots).
      if (targetRole === 'lea' || targetRole === 'grokbot') {
        const data: any = targetRole === 'lea'
          ? { lastClaimLeaAt: new Date(), wakeNoClaimLea: 0, wakeSuppressedUntilLeaAt: null, wakeSuppressReasonLea: null }
          : { lastClaimGrokbotAt: new Date(), wakeNoClaimGrokbot: 0, wakeSuppressedUntilGrokbotAt: null, wakeSuppressReasonGrokbot: null };
        await this.prisma.csSettings.update({ where: { orgId }, data }).catch(() => undefined);
      }
      await this.audit.log(orgId, { actorType: 'bot', actorName: claimedBy, action: 'task.claimed', entityType: 'task', entityId: task.id, ticketId: task.ticketId ?? undefined, summary: `${task.type} (Versuch ${task.attempts}/${task.maxAttempts})`, metadata: { role: targetRole } });
    }
    return task;
  }

  /**
   * Prüft, ob der Aufrufer den Auftrag aktuell gültig beansprucht (gleicher claimedBy,
   * Status 'claimed' UND Lease nicht abgelaufen). Verhindert verspätetes ack/fail nach
   * Lease-Ablauf (der Auftrag ist dann evtl. schon wieder vergeben → Doppelverarbeitung).
   */
  private claimGuard(t: { claimedBy: string | null; status: string; leaseExpiresAt: Date | null }, claimedBy: string): string | null {
    if (t.claimedBy !== claimedBy || t.status !== 'claimed') return 'not_claimed_by_you';
    if (t.leaseExpiresAt && t.leaseExpiresAt.getTime() < Date.now()) return 'lease_expired';
    return null;
  }

  /** Auftrag erfolgreich abschließen. */
  async ack(orgId: string, taskId: string, claimedBy: string, result?: any) {
    const t = await this.prisma.csBotTask.findFirst({ where: { id: taskId, orgId } });
    if (!t) return { ok: false, reason: 'not_found' };
    const bad = this.claimGuard(t, claimedBy);
    if (bad) return { ok: false, reason: bad };
    await this.prisma.csBotTask.update({ where: { id: taskId }, data: { status: 'done', result: result ?? undefined, leaseExpiresAt: null } });
    await this.audit.log(orgId, { actorType: 'bot', actorName: claimedBy, action: 'task.done', entityType: 'task', entityId: taskId, ticketId: t.ticketId ?? undefined, summary: t.type, metadata: { role: t.targetRole } });
    // No-Reply aus dem Entwurfsauftrag: schließt Lea eine Anfrage OHNE Entwurf ab, weil keine Kundenantwort
    // nötig ist (reine Dankes-/Systemnachricht, durch gemeinsame Antwort abgedeckt), meldet sie dies über
    // result.closeProposed=true (bzw. outcome='no_reply_needed'). Dann wird AUTOMATISCH eine UNABHÄNGIGE
    // Grokbot-Prüfung (close_review) angestoßen — KEIN Auto-Abschluss ohne Grokbot. Verhindert, dass
    // „kein Antwortbedarf"-Tickets dauerhaft in 'neu' hängen bleiben (Statusfortschreibung, Punkt 4).
    if (t.type === 'draft_request' && t.ticketId && result && (result.closeProposed === true || result.outcome === 'no_reply_needed')) {
      const tk = await this.prisma.csTicket.findFirst({ where: { id: t.ticketId, orgId }, select: { status: true, resolvedAt: true } });
      const sent = await this.prisma.csExecution.findFirst({ where: { orgId, ticketId: t.ticketId, actionType: 'send_email', status: 'succeeded' }, select: { id: true } });
      if (tk && !tk.resolvedAt && !sent && tk.status !== 'age_excluded') {
        await this.enqueue(orgId, { type: 'close_review', targetRole: 'grokbot', ticketId: t.ticketId, dedupKey: `closereview:${t.ticketId}`, payload: { reason: result.reason ?? result.grund ?? result.befund ?? null, source: 'lea_ack' } }).catch(() => undefined);
        await this.wakeRole(orgId, 'grokbot').catch(() => undefined);
      }
    }
    return { ok: true };
  }

  /**
   * Auftrag fehlgeschlagen: Wiederholen (Backoff) oder Dead-Letter.
   * permanent=true → SOFORT Dead-Letter ohne Wiederholung (für dauerhaft blockierte
   * Ausführungen, z. B. aktion_nicht_freigegeben — keine automatischen Wiederholungen).
   */
  async fail(orgId: string, taskId: string, claimedBy: string, error: string, permanent = false) {
    const t = await this.prisma.csBotTask.findFirst({ where: { id: taskId, orgId } });
    if (!t) return { ok: false, reason: 'not_found' };
    const bad = this.claimGuard(t, claimedBy);
    if (bad) return { ok: false, reason: bad };
    const dead = permanent || t.attempts >= t.maxAttempts;
    const backoff = new Date(Date.now() + BACKOFF_BASE_MS * Math.pow(2, Math.max(0, t.attempts - 1)));
    await this.prisma.csBotTask.update({
      where: { id: taskId },
      data: dead
        ? { status: 'dead', lastError: `${permanent ? '[permanent] ' : ''}${error}`.slice(0, 500), leaseExpiresAt: null }
        : { status: 'queued', claimedBy: null, leaseExpiresAt: null, availableAt: backoff, lastError: error.slice(0, 500) },
    });
    await this.audit.log(orgId, { actorType: 'bot', actorName: claimedBy, action: dead ? 'task.dead' : 'task.retry', entityType: 'task', entityId: taskId, ticketId: t.ticketId ?? undefined, summary: `${t.type}: ${(permanent ? '[permanent] ' : '') + error.slice(0, 110)}` });
    return { ok: true, dead };
  }

  async list(orgId: string, filter: { status?: string; targetRole?: string; ticketId?: string; limit?: number } = {}) {
    const where: any = { orgId };
    if (filter.status) where.status = filter.status;
    if (filter.targetRole) where.targetRole = filter.targetRole;
    if (filter.ticketId) where.ticketId = filter.ticketId;
    return this.prisma.csBotTask.findMany({ where, orderBy: { createdAt: 'desc' }, take: Math.min(filter.limit ?? 100, 300) });
  }

  /** Paginierte Auftragsliste (behebt die 100er-Grenze ohne Paginierung für Grokbot). */
  async listPaged(orgId: string, filter: { status?: string; targetRole?: string; ticketId?: string; limit?: number; offset?: number } = {}) {
    const where: any = { orgId };
    if (filter.status) where.status = filter.status;
    if (filter.targetRole) where.targetRole = filter.targetRole;
    if (filter.ticketId) where.ticketId = filter.ticketId;
    const take = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const skip = Math.max(filter.offset ?? 0, 0);
    const [items, total] = await Promise.all([
      this.prisma.csBotTask.findMany({ where, orderBy: { createdAt: 'desc' }, take, skip }),
      this.prisma.csBotTask.count({ where }),
    ]);
    return { items, total, limit: take, offset: skip, nextOffset: skip + items.length < total ? skip + items.length : null };
  }

  async stats(orgId: string) {
    const grouped = await this.prisma.csBotTask.groupBy({ by: ['status'], where: { orgId }, _count: { _all: true } });
    const out: Record<string, number> = { queued: 0, claimed: 0, processing: 0, done: 0, failed: 0, dead: 0, cancelled: 0 };
    for (const g of grouped) out[g.status] = g._count._all;
    return out;
  }

  /**
   * EINMALIGER Webhook-Verbindungstest (Punkt B der Bot-Aktivierung).
   *
   * Liest die Gegenstelle AUSSCHLIESSLICH aus den Railway-Serverumgebungsvariablen
   * (target=grokbot → GROKBOT_WEBHOOK_URL/-SECRET; target=lea → LEA_WEBHOOK_URL/
   * -SECRET; nicht aus cs_settings, nicht aus dem Request-Body). Führt GENAU EINEN
   * POST aus, Bearer-Auth mit dem Secret, Body {"event":"connection_test"}. Keine
   * Wiederholung.
   *
   * Sicherheit: nur https; Weiterleitungen werden NICHT gefolgt (redirect:'manual')
   * → keine Umleitung an andere Hosts; 8 s Timeout; es werden WEDER das Secret NOCH
   * die vollständige URL zurückgegeben/protokolliert (nur der Host). Ändert keine
   * Tickets/Freigaben und aktiviert KEINE automatische Auftragsauslieferung.
   */
  async webhookConnectionTest(orgId: string, actor: { type: 'human' | 'bot'; name: string }, target: 'grokbot' | 'lea' = 'grokbot') {
    const urlVar = target === 'lea' ? 'LEA_WEBHOOK_URL' : 'GROKBOT_WEBHOOK_URL';
    const secretVar = target === 'lea' ? 'LEA_WEBHOOK_SECRET' : 'GROKBOT_WEBHOOK_SECRET';
    const rawUrl = (process.env[urlVar] ?? '').trim();
    const rawSecret = (process.env[secretVar] ?? '').trim();
    const envVars: Record<string, boolean> = { [urlVar]: rawUrl.length > 0, [secretVar]: rawSecret.length > 0 };
    const base = { actorType: (actor.type === 'human' ? 'user' : 'bot') as 'user' | 'bot', actorName: actor.name, action: 'webhook.connection_test', entityType: 'webhook' };

    if (!envVars[urlVar] || !envVars[secretVar]) {
      await this.audit.log(orgId, { ...base, summary: `[${target}] Env fehlt (url=${envVars[urlVar]}, secret=${envVars[secretVar]})` });
      return { target, envVars, performed: false, reason: 'env_vars_missing', calledAt: null, httpStatus: null, ok: false, error: null };
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      await this.audit.log(orgId, { ...base, summary: `[${target}] URL nicht parsebar` });
      return { target, envVars, performed: false, reason: 'url_invalid', calledAt: null, httpStatus: null, ok: false, error: null };
    }
    if (parsed.protocol !== 'https:') {
      await this.audit.log(orgId, { ...base, summary: `[${target}] Kein https (${parsed.protocol})` });
      return { target, envVars, performed: false, reason: 'url_not_https', host: parsed.host, calledAt: null, httpStatus: null, ok: false, error: null };
    }

    const calledAt = new Date().toISOString();
    try {
      const res = await fetch(parsed.toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rawSecret}` },
        body: JSON.stringify({ event: 'connection_test' }),
        redirect: 'manual', // Keine Weiterleitung an andere Hosts zulassen.
        signal: AbortSignal.timeout(8000),
      });

      if ((res as any).type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        await this.audit.log(orgId, { ...base, summary: `[${target}] host=${parsed.host} Weiterleitung blockiert` });
        return { target, envVars, performed: true, calledAt, host: parsed.host, httpStatus: res.status || null, redirectBlocked: true, ok: false, responseExcerpt: null, error: 'redirect_not_followed', note: 'Die Gegenstelle antwortete mit einer Weiterleitung — aus Sicherheitsgründen nicht gefolgt.' };
      }

      let excerpt: string | null = null;
      try {
        excerpt = (await res.text()).slice(0, 300);
        if (rawSecret) excerpt = excerpt.split(rawSecret).join('***'); // defensiv: evtl. Echo maskieren
      } catch {
        excerpt = null;
      }

      await this.audit.log(orgId, { ...base, summary: `[${target}] host=${parsed.host} status=${res.status}` });
      return { target, envVars, performed: true, calledAt, host: parsed.host, httpStatus: res.status, ok: res.status >= 200 && res.status < 300, redirectBlocked: false, responseExcerpt: excerpt || null, error: null };
    } catch (e: any) {
      const kind = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout_8s' : e?.name === 'TypeError' ? 'netzwerk_oder_dns' : (e?.name ?? 'fehler');
      await this.audit.log(orgId, { ...base, summary: `[${target}] host=${parsed.host} Fehler=${kind}` });
      return { target, envVars, performed: true, calledAt, host: parsed.host, httpStatus: null, ok: false, redirectBlocked: false, responseExcerpt: null, error: `${kind}: ${String(e?.message ?? e).slice(0, 180)}` };
    }
  }

  /** Zeitstempel der letzten automatischen Aktivierung je Bot (für die Hub-Anzeige). */
  private async touchLastActivation(orgId: string, targetRole: 'grokbot' | 'lea') {
    const data = targetRole === 'lea' ? { lastActivationLeaAt: new Date() } : { lastActivationGrokbotAt: new Date() };
    await this.prisma.csSettings.update({ where: { orgId }, data }).catch(() => undefined);
  }

  /** Gehört der Auftrag zu einem SIMULIERTEN Ticket? (Sandbox-Schutz: nur simulierte Daten.) */
  private async isSimulatedTask(orgId: string, taskId?: string): Promise<boolean> {
    if (!taskId) return false;
    const task = await this.prisma.csBotTask.findFirst({ where: { id: taskId, orgId }, select: { ticketId: true } });
    if (!task?.ticketId) return false;
    const ticket = await this.prisma.csTicket.findFirst({ where: { id: task.ticketId, orgId }, select: { simulated: true } });
    return ticket?.simulated === true;
  }

  /**
   * AKTIVIERUNG der externen Bot-Routine (Phase 1D, vereinheitlicht).
   *
   * EINZIGE Konfigurationsquelle ist die Serverumgebung (GROKBOT_WEBHOOK_URL/-SECRET
   * bzw. LEA_WEBHOOK_URL/-SECRET) — dieselben Variablen wie beim Verbindungstest.
   * Authentifizierung: Authorization: Bearer <SECRET> (keine HMAC-Signatur mehr).
   *
   * Der Webhook dient AUSSCHLIESSLICH zur Aktivierung: Payload {"event":"task_available",
   * "target": <rolle>, "ts": <ms>} — KEINE Kundendaten, Entwürfe, IDs, Zugangsdaten
   * oder Arbeitsanweisungen. Der Bot ruft den tatsächlichen Auftrag anschließend
   * authentifiziert über /{rolle}/tasks/claim ab.
   *
   * Betriebsarten (eindeutige Trennung intern/extern):
   *  - autoOrchestration=true  → LIVE: echte externe Auslieferung für ALLE Tickets.
   *  - sandboxAutomation=true   → SANDBOX: ECHTE externe Auslieferung, aber NUR außerhalb
   *    des Produktivbetriebs UND nur für SIMULIERTE Tickets (geschützter End-to-End-Test
   *    mit simulierten Kundendaten). Für echte/nicht-simulierte Tickets: übersprungen.
   *  - simulatedAutomation=true → NUR interner Audit-Eintrag, KEIN Netzwerkaufruf.
   *  - sonst → nichts (deaktiviert).
   * In JEDEM Fall bleibt die eigentliche Kundenaktion durch die Freigabekontrolle
   * (cs-approval requestExecution) gesperrt — Not-Aus/Einrichtungsmodus unberührt.
   */
  async dispatchWebhook(orgId: string, targetRole: string, taskId?: string): Promise<{ dispatched: boolean; reason?: string; statusCode?: number | null; simulated?: boolean; redirectBlocked?: boolean; sandbox?: boolean }> {
    if (targetRole !== 'grokbot' && targetRole !== 'lea') return { dispatched: false, reason: 'no_external_target' };
    const role = targetRole as 'grokbot' | 'lea';
    const s = await this.prisma.csSettings.findUnique({ where: { orgId } });

    const urlVar = role === 'lea' ? 'LEA_WEBHOOK_URL' : 'GROKBOT_WEBHOOK_URL';
    const secretVar = role === 'lea' ? 'LEA_WEBHOOK_SECRET' : 'GROKBOT_WEBHOOK_SECRET';
    const url = (process.env[urlVar] ?? '').trim();
    const secret = (process.env[secretVar] ?? '').trim();
    const configured = url.length > 0 && secret.length > 0;

    // Betriebsart bestimmen. Reihenfolge: live > sandbox > simuliert > aus.
    let sandbox = false;
    if (s?.autoOrchestration) {
      // LIVE: echte Auslieferung für alle Tickets.
    } else if (s?.sandboxAutomation) {
      // SANDBOX: echte Auslieferung NUR außerhalb Produktiv UND nur für simulierte Tickets.
      sandbox = true;
      if (s.mode === 'production') return { dispatched: false, reason: 'sandbox_blocked_in_production', sandbox: true };
      const simulated = await this.isSimulatedTask(orgId, taskId);
      if (!simulated) {
        await this.audit.log(orgId, { actorType: 'system', action: 'task.activation_skipped', entityType: 'task', entityId: taskId ?? null, summary: `[sandbox] übersprungen (kein simuliertes Ticket) → ${role}` });
        return { dispatched: false, reason: 'sandbox_non_simulated_skipped', sandbox: true };
      }
    } else if (s?.simulatedAutomation) {
      // Nur interne Protokollierung, kein Netzwerkaufruf.
      await this.touchLastActivation(orgId, role);
      await this.audit.log(orgId, { actorType: 'system', action: 'task.activation_simulated', entityType: 'task', entityId: taskId ?? null, summary: `Simulierte Aktivierung → ${role}` });
      return { dispatched: false, simulated: true, reason: 'simulated' };
    } else {
      return { dispatched: false, reason: 'auto_orchestration_off' };
    }

    if (!configured) return { dispatched: false, reason: 'no_webhook_configured', sandbox: sandbox || undefined };

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      await this.audit.log(orgId, { actorType: 'system', action: 'task.dispatch_failed', entityType: 'task', entityId: taskId ?? null, summary: `[${role}] URL ungültig` });
      return { dispatched: false, reason: 'url_invalid' };
    }
    if (parsed.protocol !== 'https:') {
      await this.audit.log(orgId, { actorType: 'system', action: 'task.dispatch_failed', entityType: 'task', entityId: taskId ?? null, summary: `[${role}] kein https` });
      return { dispatched: false, reason: 'url_not_https' };
    }

    try {
      // Reine Aktivierung — keine Nutzlast über die Aktivierung hinaus.
      const payload = JSON.stringify({ event: 'task_available', target: role, ts: Date.now() });
      const res = await fetch(parsed.toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
        body: payload,
        redirect: 'manual', // keine Weiterleitung an andere Hosts
        signal: AbortSignal.timeout(8000),
      });
      const redirected = (res as any).type === 'opaqueredirect' || (res.status >= 300 && res.status < 400);
      if (taskId) await this.prisma.csBotTask.update({ where: { id: taskId }, data: { dispatchedAt: new Date() } }).catch(() => undefined);
      await this.touchLastActivation(orgId, role);
      await this.audit.log(orgId, { actorType: 'system', action: 'task.dispatched', entityType: 'task', entityId: taskId ?? null, summary: `${sandbox ? '[sandbox] ' : ''}Aktivierung → ${role} host=${parsed.host} (${res.status})${redirected ? ' Weiterleitung blockiert' : ''}` });
      return { dispatched: !redirected, statusCode: res.status || null, redirectBlocked: redirected || undefined, sandbox: sandbox || undefined };
    } catch (e: any) {
      await this.audit.log(orgId, { actorType: 'system', action: 'task.dispatch_failed', entityType: 'task', entityId: taskId ?? null, summary: `[${role}] ${String(e?.message ?? e).slice(0, 180)}` });
      return { dispatched: false, reason: 'dispatch_error' };
    }
  }
}
