import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';
import { ticketAgeCutoff, isTechnicalSender, extractOrderNumber } from './cs-wait.util';

const STATUSES = [
  'new', 'in_progress', 'waiting_for_review', 'revision_required', 'approved',
  'waiting_for_send', 'waiting_for_customer', 'waiting_for_yusuf', 'waiting_for_kris', 'waiting_for_lager',
  'template_created', 'blocked', 'resolved', 'age_excluded',
];

export interface InboundInput {
  channel?: string;
  customerName?: string;
  customerEmail?: string;
  customerContact?: any;
  orderNumber?: string;
  product?: string;
  subject?: string;
  mailbox?: string;
  externalThreadId?: string;
  externalMessageId?: string;
  fromAddress?: string;
  body?: string;
  attachments?: any;
  receivedAt?: string;
  priority?: string;
  simulated?: boolean;
}

@Injectable()
export class CsTicketService {
  constructor(private readonly prisma: PrismaService, private readonly audit: CsAuditService) {}

  private async nextTicketNo(orgId: string): Promise<string> {
    const count = await this.prisma.csTicket.count({ where: { orgId } });
    let n = count + 1;
    for (let i = 0; i < 50; i++) {
      const candidate = `FT-${String(n).padStart(4, '0')}`;
      const exists = await this.prisma.csTicket.findFirst({ where: { orgId, ticketNo: candidate }, select: { id: true } });
      if (!exists) return candidate;
      n++;
    }
    return `FT-${Date.now()}`;
  }

  /**
   * Serverseitige Validierung der Eingangszeit (Punkt 4). Verhindert frei
   * manipulierbare Zeitstempel: Zukunfts- und unplausible Zeiten werden abgelehnt
   * (und blockieren damit die weitere Verarbeitung). Simulierte Zeitverläufe sind
   * nur außerhalb des Produktivbetriebs zulässig und werden eindeutig als
   * "simulated" gekennzeichnet. Im Produktivbetrieb muss der Zeitstempel aus einer
   * vertrauenswürdigen Integration stammen (derzeit nicht angebunden → abgelehnt).
   */
  private resolveReceivedAt(raw: string | undefined, mode: string, forceSimulated: boolean, trusted = false): { date: Date; source: string } {
    const SKEW_MS = 120_000; // 2 Min. Uhren-Toleranz
    const prod = mode === 'production' && !forceSimulated;
    if (raw == null || raw === '') {
      return { date: new Date(), source: prod ? 'server' : 'simulated' };
    }
    const d = new Date(raw);
    if (isNaN(d.getTime())) throw new BadRequestException('ungueltige_eingangszeit: Zeitstempel nicht interpretierbar.');
    if (d.getTime() - Date.now() > SKEW_MS) throw new BadRequestException('eingangszeit_in_zukunft: Eingangszeit darf nicht in der Zukunft liegen.');
    if (Date.now() - d.getTime() > 2 * 365 * 24 * 3600 * 1000) throw new BadRequestException('eingangszeit_unplausibel: Eingangszeit zu weit in der Vergangenheit.');
    if (prod) {
      // Produktiv: nur eine angebundene, vertrauenswürdige Integration (trusted) darf den
      // Zeitstempel liefern; ein frei übergebener Zeitstempel wird weiterhin abgelehnt.
      if (trusted) return { date: d, source: 'trusted' };
      throw new BadRequestException('eingangszeit_keine_vertrauensquelle: Im Produktivbetrieb muss die Eingangszeit aus einer angebundenen Integration stammen.');
    }
    return { date: d, source: 'simulated' };
  }

  /**
   * Korrektur einer relevanten Eingangszeit (Punkt 4): dokumentiert und entwertet
   * bestehende offene Freigaben des Tickets (die auf der alten Zeit beruhten).
   */
  async correctReceivedAt(orgId: string, ticketId: string, newReceivedAt: string, actor: { name?: string | null; userId?: string }) {
    const ticket = await this.prisma.csTicket.findFirst({ where: { id: ticketId, orgId } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    const settings = await this.prisma.csSettings.findUnique({ where: { orgId } });
    const { date } = this.resolveReceivedAt(newReceivedAt, settings?.mode ?? 'setup', true);
    const old = ticket.firstMessageAt;
    await this.prisma.$transaction(async (tx) => {
      await tx.csTicket.update({ where: { id: ticketId }, data: { firstMessageAt: date, lastCustomerMessageAt: date } });
      await tx.csApproval.updateMany({ where: { orgId, ticketId, valid: true, usedAt: null }, data: { valid: false, invalidatedReason: 'received_at_corrected' } });
    });
    await this.audit.log(orgId, { actorType: 'user', actorId: actor.userId, actorName: actor.name, action: 'ticket.received_at_corrected', entityType: 'ticket', entityId: ticketId, ticketId, summary: `${ticket.ticketNo}: Eingangszeit ${old?.toISOString() ?? 'n/a'} → ${date.toISOString()}`, metadata: { old: old?.toISOString() ?? null, new: date.toISOString() } });
    return { ticketId, firstMessageAt: date, invalidatedApprovals: true };
  }

  private dedupKey(input: InboundInput): string | null {
    const ch = (input.channel || 'email').toLowerCase();
    if (input.externalThreadId) return `${ch}:thread:${input.externalThreadId}`;
    if (input.customerEmail && input.subject) return `${ch}:${input.customerEmail.toLowerCase()}:${input.subject.trim().toLowerCase().slice(0, 200)}`;
    return null;
  }

  /**
   * Erzeugt ein Ticket aus einer eingehenden Nachricht ODER hängt die Nachricht
   * an ein bestehendes Ticket an (Dedup über dedup_key / external_message_id).
   * Verhindert Doppeltickets. Im Einrichtungs-/Testmodus sind Tickets simuliert.
   */
  async createOrAppend(orgId: string, input: InboundInput, actor: { name?: string | null }, forceSimulated: boolean, opts: { trusted?: boolean } = {}) {
    const dedup = this.dedupKey(input);
    // simulated-Herkunft: forceSimulated (Bot-/Testweg) → immer simuliert. Eine VERTRAUENSWÜRDIGE
    // Integrationsquelle (opts.trusted, z. B. echter Outlook-Abruf) → ECHT (simulated=false).
    // Sonst explizit input.simulated, Default true (fail-safe für manuelle Testeingaben).
    const simulated = forceSimulated ? true : opts.trusted === true ? false : (input.simulated ?? true);

    // Eingangszeit serverseitig validieren (Zukunft/unplausibel → Ablehnung).
    const settings = await this.prisma.csSettings.findUnique({ where: { orgId } });
    const received = this.resolveReceivedAt(input.receivedAt, settings?.mode ?? 'setup', forceSimulated, opts.trusted === true);

    let ticket = dedup ? await this.prisma.csTicket.findFirst({ where: { orgId, dedupKey: dedup } }) : null;
    let created = false;
    if (!ticket) {
      const ticketNo = await this.nextTicketNo(orgId);
      ticket = await this.prisma.csTicket.create({
        data: {
          orgId,
          ticketNo,
          channel: input.channel ?? 'email',
          customerName: input.customerName ?? null,
          customerEmail: input.customerEmail ?? null,
          customerContact: input.customerContact ?? undefined,
          // AB14: Bestellnummer aus Betreff/Nachricht erkennen (erkannt, noch nicht verifiziert), falls nicht geliefert.
          orderNumber: input.orderNumber ?? extractOrderNumber(input.subject, input.body) ?? null,
          orderNumberVerified: input.orderNumber ? undefined : (extractOrderNumber(input.subject, input.body) ? false : undefined),
          product: input.product ?? null,
          subject: input.subject ?? null,
          status: 'new',
          priority: input.priority ?? 'normal',
          mailbox: input.mailbox ?? null,
          externalThreadId: input.externalThreadId ?? null,
          dedupKey: dedup,
          simulated,
          receivedAtSource: received.source,
          firstMessageAt: received.date,
          lastCustomerMessageAt: received.date,
          createdByName: actor.name ?? null,
        },
      });
      created = true;
    }

    // Nachricht anhängen (Dedup über external_message_id).
    if (input.externalMessageId) {
      const dup = await this.prisma.csTicketMessage.findFirst({ where: { orgId, externalMessageId: input.externalMessageId }, select: { id: true } });
      if (dup) {
        await this.audit.log(orgId, { actorType: 'bot', actorName: actor.name, action: 'ticket.message_duplicate_ignored', entityType: 'ticket', entityId: ticket.id, ticketId: ticket.id, summary: ticket.ticketNo });
        return this.get(orgId, ticket.id);
      }
    }
    await this.prisma.csTicketMessage.create({
      data: {
        orgId,
        ticketId: ticket.id,
        direction: 'inbound',
        author: 'customer',
        fromAddress: input.fromAddress ?? input.customerEmail ?? null,
        externalMessageId: input.externalMessageId ?? null,
        subject: input.subject ?? null,
        body: input.body ?? null,
        attachments: input.attachments ?? undefined,
        receivedAt: received.date,
        receivedAtSource: received.source,
      },
    });
    // Letzte Kundennachricht als Wartezeit-Basis fortschreiben (gilt für create + append).
    // Eine NEUE Kundennachricht auf einem bereits abgeschlossenen ODER altersbedingt
    // ausgeschlossenen Ticket ist ein neues/weiter offenes Anliegen → zurück auf 'new', damit es
    // regulär (wieder) bearbeitet wird. Der bisherige Verlauf bleibt vollständig erhalten.
    const reactivate = !created && (ticket.status === 'age_excluded' || ticket.status === 'resolved');
    await this.prisma.csTicket.update({
      where: { id: ticket.id },
      data: { lastCustomerMessageAt: received.date, ...(reactivate ? { status: 'new', resolvedAt: null, resolvedReason: null } : {}) },
    });
    if (reactivate) await this.audit.log(orgId, { actorType: 'system', action: 'ticket.reactivated', entityType: 'ticket', entityId: ticket.id, ticketId: ticket.id, summary: `Neue Kundennachricht auf ${ticket.status} → erneute Bearbeitung` });
    // Neue Kundennachricht → bestehende offene Freigaben dieses Tickets ungültig machen.
    if (!created) {
      await this.prisma.csApproval.updateMany({
        where: { orgId, ticketId: ticket.id, valid: true, usedAt: null },
        data: { valid: false, invalidatedReason: 'new_customer_message' },
      });
    }
    await this.audit.log(orgId, { actorType: 'bot', actorName: actor.name, action: created ? 'ticket.created' : 'ticket.message_appended', entityType: 'ticket', entityId: ticket.id, ticketId: ticket.id, summary: `${ticket.ticketNo} · ${input.subject ?? ''}` });
    return this.get(orgId, ticket.id);
  }

  /**
   * Zusammengehörige Kundenfälle (Mehrfachanfragen) erkennen — über ALLE Threads UND beide
   * Postfächer hinweg, anhand gleicher Kunden-E-Mail oder gleicher Bestellnummer. Liefert je
   * Schwester-Ticket, ob bereits eine Antwort versendet wurde (und wann). Nur lesend; die
   * bestehende Thread-Dedup bleibt unverändert (verschiedene Anliegen = getrennte Tickets).
   */
  async relatedCases(orgId: string, ticketId: string) {
    const t = await this.prisma.csTicket.findFirst({ where: { id: ticketId, orgId }, select: { id: true, customerEmail: true, orderNumber: true, externalThreadId: true } });
    if (!t) throw new NotFoundException('Ticket nicht gefunden');
    const rawEmail = t.customerEmail?.toLowerCase() ?? null;
    // Über eine TECHNISCHE/Benachrichtigungs-Absenderadresse (z. B. mailer@shopify.com) NICHT gruppieren —
    // sonst würden unterschiedliche Kunden/Vorgänge fälschlich zusammengeführt. Dann nur über Bestellnummer.
    const email = rawEmail && !isTechnicalSender(rawEmail) ? rawEmail : null;
    const order = t.orderNumber ?? null;
    if (!email && !order) return { ticketId, customerEmail: rawEmail, orderNumber: order, siblings: [] as any[] };
    const or: any[] = [];
    if (email) or.push({ customerEmail: { equals: email, mode: 'insensitive' } });
    if (order) or.push({ orderNumber: order });
    const siblings = await this.prisma.csTicket.findMany({
      where: { orgId, id: { not: ticketId }, OR: or },
      select: { id: true, ticketNo: true, subject: true, status: true, mailbox: true, customerEmail: true, orderNumber: true, externalThreadId: true, createdAt: true, lastCustomerMessageAt: true, resolvedByTicketId: true, resolvedReason: true, resolvedAt: true },
      orderBy: { createdAt: 'desc' }, take: 50,
    });
    const ids = siblings.map((s) => s.id);
    const sent = ids.length
      ? await this.prisma.csExecution.findMany({ where: { orgId, ticketId: { in: ids }, actionType: 'send_email', status: 'succeeded' }, select: { ticketId: true, simulated: true, completedAt: true }, orderBy: { completedAt: 'desc' } })
      : [];
    const sentByTicket = new Map<string, { simulated: boolean; at: Date | null }>();
    for (const e of sent) if (e.ticketId && !sentByTicket.has(e.ticketId)) sentByTicket.set(e.ticketId, { simulated: e.simulated, at: e.completedAt });
    // Für gemeinsam beantwortete (abgedeckte) Schwester-Tickets: Ticketnummer + Versandzeit des
    // HAUPTTICKETS nachschlagen (Verlinkung + „Antwort über Hauptticket versendet").
    const mainIds = [...new Set(siblings.map((s) => s.resolvedByTicketId).filter((x): x is string => !!x))];
    const mainMap = new Map<string, { ticketNo: string; sentAt: Date | null }>();
    if (mainIds.length) {
      const mains = await this.prisma.csTicket.findMany({ where: { orgId, id: { in: mainIds } }, select: { id: true, ticketNo: true } });
      const mainSends = await this.prisma.csExecution.findMany({ where: { orgId, ticketId: { in: mainIds }, actionType: 'send_email', status: 'succeeded' }, select: { ticketId: true, completedAt: true }, orderBy: { completedAt: 'desc' } });
      const sendAt = new Map<string, Date | null>();
      for (const e of mainSends) if (e.ticketId && !sendAt.has(e.ticketId)) sendAt.set(e.ticketId, e.completedAt);
      for (const m of mains) mainMap.set(m.id, { ticketNo: m.ticketNo, sentAt: sendAt.get(m.id) ?? null });
    }
    return {
      ticketId, customerEmail: rawEmail, orderNumber: order,
      siblings: siblings.map((s) => {
        const a = sentByTicket.get(s.id);
        const coveredBy = s.resolvedByTicketId ? mainMap.get(s.resolvedByTicketId) ?? null : null;
        // „answered" = eigener Versand ODER durch gemeinsame Antwort abgedeckt ODER resolved.
        const answered = !!a || !!s.resolvedByTicketId || s.status === 'resolved';
        return {
          ticketId: s.id, ticketNo: s.ticketNo, subject: s.subject, status: s.status, mailbox: s.mailbox,
          sameOrder: !!order && s.orderNumber === order,
          sameCustomer: !!email && s.customerEmail?.toLowerCase() === email,
          sameThread: !!t.externalThreadId && s.externalThreadId === t.externalThreadId,
          createdAt: s.createdAt, lastCustomerMessageAt: s.lastCustomerMessageAt,
          answered, answeredSimulated: a?.simulated ?? null,
          answeredAt: a?.at ?? coveredBy?.sentAt ?? s.resolvedAt ?? null,
          // Gemeinsame Antwort: Verlinkung + Grund, damit nachvollziehbar ist, worüber beantwortet wurde.
          coveredByTicketId: s.resolvedByTicketId ?? null,
          coveredByTicketNo: coveredBy?.ticketNo ?? null,
          closeReason: s.resolvedReason ?? null,
        };
      }),
    };
  }

  /** Zeitpunkt der letzten erfolgreichen Kundenantwort je Ticket (ms) — für Runden-Logik. */
  private async lastAnswerByTicket(orgId: string, ids: string[]): Promise<Map<string, number>> {
    const m = new Map<string, number>();
    if (!ids.length) return m;
    const rows = await this.prisma.csExecution.findMany({ where: { orgId, ticketId: { in: ids }, actionType: 'send_email', status: 'succeeded' }, select: { ticketId: true, completedAt: true, createdAt: true }, orderBy: { createdAt: 'desc' } });
    for (const e of rows) if (e.ticketId && !m.has(e.ticketId)) m.set(e.ticketId, (e.completedAt ?? e.createdAt).getTime());
    return m;
  }

  /**
   * FIFO-Arbeitswarteschlange: Fälle, die Lea bearbeiten muss — älteste Anfrage zuerst (firstMessageAt).
   * „Zu bearbeiten" = letzte Kundennachricht ist NEUER als die letzte gesendete Antwort UND es gibt
   * noch keinen Entwurf für diese Runde. Deckt neue Tickets UND Folgefragen (auch auf beantworteten/
   * abgeschlossenen Tickets) ab. Mehrfachanfragen verschieben den Kunden nicht ans Ende (firstMessageAt bleibt).
   */
  async queue(orgId: string, opts: { limit?: number } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const tickets = await this.prisma.csTicket.findMany({
      // Altersgrenze: nur Tickets mit letzter Kundennachricht innerhalb der 30-Tage-Grenze.
      where: { orgId, lastCustomerMessageAt: { gte: ticketAgeCutoff() } },
      orderBy: [{ firstMessageAt: 'asc' }, { createdAt: 'asc' }], take: 300,
      select: { id: true, ticketNo: true, subject: true, status: true, mailbox: true, customerEmail: true, orderNumber: true, firstMessageAt: true, lastCustomerMessageAt: true, resolvedAt: true },
    });
    const ids = tickets.map((t) => t.id);
    const [lastAnswer, draftReqs] = await Promise.all([
      this.lastAnswerByTicket(orgId, ids),
      // Letzte ÜBERGABE an Lea (draft_request) als „Runde bereits angestoßen"-Marker — s. Orchestrator.
      ids.length ? this.prisma.csBotTask.findMany({ where: { orgId, ticketId: { in: ids }, type: 'draft_request', status: { notIn: ['cancelled', 'dead'] } }, select: { ticketId: true, createdAt: true }, orderBy: { createdAt: 'desc' } }) : Promise.resolve([] as any[]),
    ]);
    const lastHandoff = new Map<string, number>();
    for (const b of draftReqs) if (b.ticketId && !lastHandoff.has(b.ticketId)) lastHandoff.set(b.ticketId, b.createdAt.getTime());
    return tickets.filter((t) => {
      const lcm = t.lastCustomerMessageAt!.getTime();
      const handledUntil = Math.max(lastAnswer.get(t.id) ?? 0, t.resolvedAt ? t.resolvedAt.getTime() : 0, lastHandoff.get(t.id) ?? 0);
      return lcm > handledUntil;
    }).slice(0, limit);
  }

  /** Rückstands-Kennzahlen fürs Dashboard (Transparenz) — runden-korrekt (Folgefragen zählen). */
  async backlogMetrics(orgId: string) {
    const tickets = await this.prisma.csTicket.findMany({
      // Nur relevante Anfragen innerhalb der 30-Tage-Grenze; Altlasten zählen nicht mit.
      where: { orgId, lastCustomerMessageAt: { gte: ticketAgeCutoff() }, status: { not: 'age_excluded' } },
      select: { id: true, ticketNo: true, firstMessageAt: true, lastCustomerMessageAt: true, customerEmail: true, orderNumber: true, resolvedAt: true },
    });
    const lastAnswer = await this.lastAnswerByTicket(orgId, tickets.map((t) => t.id));
    // offen/unbeantwortet = letzte Kundennachricht neuer als letzte Antwort ODER Abschluss (resolvedAt).
    // Abgeschlossene Tickets ohne neuere Kundennachricht zählen NICHT als offen (keine Alt-Testtickets).
    const openTickets = tickets.filter((t) => t.lastCustomerMessageAt!.getTime() > Math.max(lastAnswer.get(t.id) ?? 0, t.resolvedAt ? t.resolvedAt.getTime() : 0));
    const processed = tickets.length - openTickets.length;
    const oldest = openTickets.reduce<{ at: Date; no: string } | null>((acc, t) => {
      const at = t.firstMessageAt ?? t.lastCustomerMessageAt!;
      return !acc || at.getTime() < acc.at.getTime() ? { at, no: t.ticketNo } : acc;
    }, null);
    const groups = new Map<string, number>();
    for (const t of tickets) if (t.customerEmail && t.orderNumber) { const k = `${t.customerEmail.toLowerCase()}::${t.orderNumber}`; groups.set(k, (groups.get(k) ?? 0) + 1); }
    const multiRequestCases = [...groups.values()].filter((n) => n > 1).length;
    return {
      openUnanswered: openTickets.length,
      processed,
      remainingBacklog: openTickets.length,
      multiRequestCases,
      oldestOpenTicketNo: oldest?.no ?? null,
      oldestOpenAt: oldest?.at ?? null,
      oldestOpenAgeMinutes: oldest ? Math.floor((Date.now() - oldest.at.getTime()) / 60000) : null,
    };
  }

  /** Where-Aufbau für Ticketlisten inkl. Pseudo-Filter ('sent','tech_error') + Ausblenden von age_excluded. */
  private async buildListWhere(orgId: string, filter: { status?: string; assignee?: string; q?: string }): Promise<any> {
    const where: any = { orgId };
    if (filter.status === 'sent') {
      const sentRows = await this.prisma.$queryRaw<Array<{ ticket_id: string }>>`SELECT DISTINCT ticket_id FROM cs_executions WHERE org_id = ${orgId}::uuid AND action_type='send_email' AND status='succeeded' AND simulated = false AND ticket_id IS NOT NULL`;
      where.id = { in: sentRows.map((r) => r.ticket_id) };
    } else if (filter.status === 'tech_error') {
      const errRows = await this.prisma.$queryRaw<Array<{ ticket_id: string }>>`SELECT DISTINCT ticket_id FROM cs_executions WHERE org_id = ${orgId}::uuid AND status IN ('failed','unknown') AND ticket_id IS NOT NULL`;
      where.id = { in: errRows.map((r) => r.ticket_id) };
    } else if (filter.status === 'waiting_for_kris' || filter.status === 'waiting_for_yusuf' || filter.status === 'waiting_for_lager') {
      // Sichtbarkeit offener Mitarbeiteranfragen: ein Ticket erscheint hier, wenn sein Status so ist
      // ODER eine OFFENE Mitarbeiteranfrage für diese Person existiert — unabhängig davon, wie der
      // Ticketstatus inzwischen weitergezogen ist (Entwurf/Prüfung/Versand).
      const who = filter.status === 'waiting_for_kris' ? 'kris' : filter.status === 'waiting_for_lager' ? 'lager' : 'yusuf';
      const srRows = await this.prisma.$queryRaw<Array<{ ticket_id: string }>>`SELECT DISTINCT ticket_id FROM cs_staff_requests WHERE org_id = ${orgId}::uuid AND status='open' AND assignee=${who} AND ticket_id IS NOT NULL`;
      where.OR = [{ status: filter.status }, { id: { in: srRows.map((r) => r.ticket_id) } }];
    } else if (filter.status === 'staff_open') {
      // Alle Tickets mit IRGENDEINER offenen Mitarbeiteranfrage.
      const srRows = await this.prisma.$queryRaw<Array<{ ticket_id: string }>>`SELECT DISTINCT ticket_id FROM cs_staff_requests WHERE org_id = ${orgId}::uuid AND status='open' AND ticket_id IS NOT NULL`;
      where.id = { in: srRows.map((r) => r.ticket_id) };
    } else if (filter.status) {
      where.status = filter.status;
    } else if (!filter.q?.trim()) {
      where.status = { not: 'age_excluded' };
    }
    // Sonderfall: Volltextsuche OHNE expliziten Statusfilter → bewusst KEINE Status-Einschränkung,
    // damit eine Suche (z. B. nach Kunden-E-Mail) SÄMTLICHE zugehörigen Tickets findet — unabhängig
    // vom Bearbeitungsstatus und einschließlich altersausgeschlossener (>30 Tage) Vorgänge.
    if (filter.assignee) where.assignee = filter.assignee;
    if (filter.q?.trim()) {
      const q = filter.q.trim();
      const qOr = [
        { ticketNo: { contains: q, mode: 'insensitive' } }, { subject: { contains: q, mode: 'insensitive' } },
        { customerName: { contains: q, mode: 'insensitive' } }, { customerEmail: { contains: q, mode: 'insensitive' } },
        { orderNumber: { contains: q, mode: 'insensitive' } },
      ];
      // Falls bereits eine OR-Bedingung gesetzt ist (z. B. Mitarbeiteranfrage-Sichtbarkeit),
      // per AND kombinieren, statt sie zu überschreiben.
      if (where.OR) { where.AND = [{ OR: where.OR }, { OR: qOr }]; delete where.OR; }
      else where.OR = qOr;
    }
    return where;
  }

  /** Paginierte Ticketliste (für Grokbots vollständige QC über ALLE Tickets). */
  async listPaged(orgId: string, filter: { status?: string; assignee?: string; q?: string; limit?: number; offset?: number } = {}) {
    const where = await this.buildListWhere(orgId, filter);
    const take = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const skip = Math.max(filter.offset ?? 0, 0);
    const [items, total] = await Promise.all([
      this.prisma.csTicket.findMany({ where, orderBy: { updatedAt: 'desc' }, take, skip }),
      this.prisma.csTicket.count({ where }),
    ]);
    return { items, total, limit: take, offset: skip, nextOffset: skip + items.length < total ? skip + items.length : null };
  }

  async list(orgId: string, filter: { status?: string; assignee?: string; q?: string; limit?: number } = {}) {
    const where = await this.buildListWhere(orgId, filter);
    return this.prisma.csTicket.findMany({ where, orderBy: { updatedAt: 'desc' }, take: Math.min(filter.limit ?? 100, 300) });
  }

  async get(orgId: string, id: string) {
    const ticket = await this.prisma.csTicket.findFirst({ where: { id, orgId } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    const [messages, drafts, approvals, staffRequests, executions] = await Promise.all([
      this.prisma.csTicketMessage.findMany({ where: { ticketId: id, orgId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.csDraft.findMany({ where: { ticketId: id, orgId }, orderBy: [{ draftGroupId: 'asc' }, { versionNum: 'asc' }] }),
      this.prisma.csApproval.findMany({ where: { ticketId: id, orgId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.csStaffRequest.findMany({ where: { ticketId: id, orgId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.csExecution.findMany({ where: { ticketId: id, orgId }, orderBy: { createdAt: 'desc' } }),
    ]);
    // Nachvollziehbarkeit: Abschlussgrund, Verlinkung zum Hauptticket (bei gemeinsamer Antwort)
    // und zusammengehörige Tickets — alles in einem Aufruf für die Ticketansicht.
    let resolvedByTicketNo: string | null = null;
    if (ticket.resolvedByTicketId) {
      const main = await this.prisma.csTicket.findFirst({ where: { id: ticket.resolvedByTicketId, orgId }, select: { ticketNo: true } });
      resolvedByTicketNo = main?.ticketNo ?? null;
    }
    const related = await this.relatedCases(orgId, id).catch(() => ({ siblings: [] as any[] }));
    const siblings = (related as any).siblings ?? [];
    const summary = this.summarize({ ...ticket, resolvedByTicketNo }, messages, drafts, approvals, staffRequests, executions, siblings);
    return { ...ticket, resolvedByTicketNo, related: siblings, summary, messages, drafts, approvals, staffRequests, executions };
  }

  /**
   * ZUSAMMENFASSUNG DES TICKETS (Punkt 2): automatisch aus dem vorhandenen Verlauf berechnet (keine
   * gespeicherte Momentaufnahme → immer aktuell, auch für bestehende Tickets). Kurze deutsche Stichpunkte,
   * OHNE technische IDs, Prüfsummen, KC-Versionen oder lange Fließtexte. Berücksichtigt Kundennachrichten,
   * TATSÄCHLICH versendete Antworten, durchgeführte Maßnahmen, Mitarbeiterentscheidungen, offene Punkte,
   * Fristen/Zusagen und zusammengehörige Tickets. Gibt NICHT nur die Mitarbeiteranfrage wieder.
   */
  private summarize(ticket: any, messages: any[], drafts: any[], approvals: any[], staffRequests: any[], executions: any[], related: any[]): {
    wants: string | null; history: string[]; answered: string[]; measures: string[]; staffDecisions: string[]; open: string[]; deadlines: string[];
  } {
    const fmt = (d: any) => d ? new Date(d).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    const fmtDate = (d: any) => d ? new Date(d).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' }) : '';
    const clean = (s: any) => String(s ?? '').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim();
    const short = (s: any, n = 160) => { const c = clean(s); return c.length > n ? `${c.slice(0, n).trim()}…` : c; };
    const reasonLabel: Record<string, string> = { answered_complete: 'beantwortet', no_reply_needed: 'kein Antwortbedarf', covered_by_common_answer: 'durch gemeinsame Antwort', answered_by_staff: 'durch Mitarbeiter beantwortet', age_excluded: 'Altersausschluss (>30 Tage)' };

    const inbound = messages.filter((m) => m.direction === 'inbound').sort((a, b) => +new Date(a.receivedAt ?? a.createdAt) - +new Date(b.receivedAt ?? b.createdAt));
    const outbound = messages.filter((m) => m.direction === 'outbound').sort((a, b) => +new Date(a.receivedAt ?? a.createdAt) - +new Date(b.receivedAt ?? b.createdAt));
    const realSends = executions.filter((e) => e.actionType === 'send_email' && e.status === 'succeeded');

    let wants: string | null = null;
    if (inbound[0]) wants = [clean(inbound[0].subject), short(inbound[0].body, 200)].filter(Boolean).join(' — ') || null;
    if (!wants && ticket.subject) wants = clean(ticket.subject);

    const history: string[] = [];
    if (inbound[0]) history.push(`Erstkontakt am ${fmtDate(inbound[0].receivedAt ?? inbound[0].createdAt)}${ticket.mailbox ? ` über ${ticket.mailbox}` : ''}.`);
    if (inbound.length > 1) history.push(`${inbound.length} Kundennachrichten insgesamt (zuletzt ${fmtDate(inbound[inbound.length - 1].receivedAt ?? inbound[inbound.length - 1].createdAt)}).`);
    if (ticket.orderNumber) history.push(`Bezug zu Bestellung ${ticket.orderNumber}.`);
    const relNos = (related ?? []).map((r) => r.ticketNo).filter(Boolean);
    if (relNos.length) history.push(`Zusammengehörige Tickets: ${relNos.join(', ')}.`);

    const answered: string[] = [];
    for (const e of realSends) answered.push(`Antwort an die Kundin/den Kunden versendet am ${fmt(e.completedAt ?? e.createdAt)}${e.simulated ? ' (simuliert)' : ''}.`);
    if (!realSends.length && outbound.length) { const last = outbound[outbound.length - 1]; answered.push(`Antwort im Postfach vorhanden (${fmtDate(last.receivedAt ?? last.createdAt)})${clean(last.subject) ? ` – Betreff „${short(last.subject, 80)}"` : ''}.`); }
    if (ticket.resolvedByTicketNo) answered.push(`Gemeinsam mit Ticket ${ticket.resolvedByTicketNo} beantwortet.`);
    if (!answered.length) answered.push('Noch keine Kundenantwort versendet.');

    const measures: string[] = [];
    const measureLabel: Record<string, string> = { shopify_address_change: 'Lieferadresse in Shopify geändert', address_change: 'Lieferadresse geändert', forward_email: 'Vorgang intern weitergeleitet', send_internal_email: 'Interne E-Mail versendet', shopify_add_order_note: 'Bestellnotiz in Shopify ergänzt', dhl_label: 'DHL-Versandlabel erstellt' };
    for (const e of executions.filter((e) => e.status === 'succeeded' && e.actionType !== 'send_email')) {
      const lbl = measureLabel[e.actionType] ?? e.actionType;
      const to = (e.detail as any)?.to ? ` an ${(e.detail as any).to}` : '';
      measures.push(`${lbl}${to} am ${fmt(e.completedAt ?? e.createdAt)}${e.simulated ? ' (simuliert)' : ''}.`);
    }

    const staffDecisions: string[] = [];
    for (const s of staffRequests.filter((s) => s.status === 'answered' && s.answer)) staffDecisions.push(`${s.assignee ? `${s.assignee}: ` : ''}${short(s.answer, 200)}`);
    for (const a of approvals.filter((a) => a.decision === 'escalate_kris' || a.decision === 'escalate_yusuf')) staffDecisions.push(`An ${a.decision === 'escalate_kris' ? 'Kris' : 'Yusuf'} eskaliert.`);

    const open: string[] = [];
    if (ticket.status === 'resolved') {
      open.push(`Abgeschlossen${ticket.resolvedReason ? ` (${reasonLabel[ticket.resolvedReason] ?? ticket.resolvedReason})` : ''}.`);
    } else {
      for (const s of staffRequests.filter((s) => s.status === 'open')) open.push(`Wartet auf Mitarbeiter${s.assignee ? ` (${s.assignee})` : ''}${s.question || s.summary ? `: ${short(s.question || s.summary, 140)}` : ''}.`);
      if (approvals.some((a) => a.decision === 'approved' && a.valid && !a.usedAt)) open.push('Antwort freigegeben – Versand steht noch aus.');
      if (ticket.status === 'waiting_for_customer') open.push('Wartet auf Rückmeldung der Kundin/des Kunden.');
      else if ((ticket.status === 'new' || ticket.status === 'in_progress') && !realSends.length && !open.length) open.push('In Bearbeitung – Entwurf/Antwort ausstehend.');
      if (!open.length) open.push('Keine offenen Punkte erkennbar.');
    }

    const deadlines: string[] = [];
    const scanText = [...outbound.map((m) => m.body), ...staffRequests.map((s) => s.answer)].filter(Boolean).map((t) => clean(t)).join(' ');
    const re = /([^.?!]*\b(bis zum|bis spätestens|spätestens|innerhalb von|innerhalb|werktage|zugesagt|zugesichert)\b[^.?!]*[.?!])/gi;
    let mm: RegExpExecArray | null; let c = 0;
    while ((mm = re.exec(scanText)) !== null && c < 3) { const s = short(mm[1], 160); if (s && s.length > 8) { deadlines.push(s); c++; } }

    return { wants, history, answered, measures, staffDecisions, open, deadlines };
  }

  async setStatus(orgId: string, id: string, status: string, actor: { name?: string | null; type?: 'user' | 'bot' }) {
    if (!STATUSES.includes(status)) throw new BadRequestException('Ungültiger Ticketstatus');
    const ticket = await this.prisma.csTicket.findFirst({ where: { id, orgId } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    const updated = await this.prisma.csTicket.update({
      where: { id },
      data: { status, resolvedAt: status === 'resolved' ? new Date() : ticket.resolvedAt, assignee: status === 'waiting_for_yusuf' ? 'yusuf' : status === 'waiting_for_kris' ? 'kris' : status === 'waiting_for_review' ? 'grokbot' : ticket.assignee },
    });
    await this.audit.log(orgId, { actorType: actor.type ?? 'bot', actorName: actor.name, action: 'ticket.status_changed', entityType: 'ticket', entityId: id, ticketId: id, summary: `${ticket.ticketNo} → ${status}` });
    return updated;
  }
}
