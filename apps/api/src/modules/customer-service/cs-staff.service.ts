import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';
import { CsAuthContext, CsBotContext } from './cs-auth';
import { CsOrchestratorService } from './cs-orchestrator.service';
import { CsOutlookService } from './cs-outlook.service';

@Injectable()
export class CsStaffService {
  constructor(private readonly prisma: PrismaService, private readonly audit: CsAuditService, private readonly orchestrator: CsOrchestratorService, private readonly outlook: CsOutlookService) {}

  /** Lea bereitet eine Mitarbeiteranfrage (Eskalation) vor. Erste Wiedervorlage nach firstReminderHours. */
  async create(bot: CsBotContext, input: { ticketId: string; assignee: string; reason?: string; summary?: string; customerHistory?: string; question?: string; urgency?: string; notifyByEmail?: boolean; brief?: any }) {
    if (!['yusuf', 'kris', 'lager'].includes(input.assignee)) throw new BadRequestException('Ungültiger Empfänger');
    const ticket = await this.prisma.csTicket.findFirst({ where: { id: input.ticketId, orgId: bot.orgId } });
    if (!ticket) throw new NotFoundException('Ticket nicht gefunden');
    const settings = await this.prisma.csSettings.findUnique({ where: { orgId: bot.orgId } });
    const urgent = input.urgency === 'urgent';
    // BENACHRICHTIGUNGSLOGIK (Priorität 1): Eine interne E-Mail wird NUR versendet, wenn ein konkreter
    // operativer Arbeitsauftrag vorliegt (notifyByEmail=true) ODER es sich um eine dringende/sicherheits-
    // relevante Meldung handelt (urgency='urgent', KC-0185). Normale Zuweisungen, Rückfragen, Wissens-
    // lücken, erforderliche Entscheidungen und Weiterleitungen erscheinen AUSSCHLIESSLICH in der Hub-
    // Aufgabenübersicht — keine automatische E-Mail.
    const notifyByEmail = input.notifyByEmail === true;

    const req = await this.prisma.csStaffRequest.create({
      data: {
        orgId: bot.orgId,
        ticketId: input.ticketId,
        assignee: input.assignee,
        reason: input.reason ?? null,
        summary: input.summary ?? null,
        customerHistory: input.customerHistory ?? null,
        question: input.question ?? null,
        brief: input.brief ?? undefined,
        notifyByEmail,
        urgency: input.urgency ?? 'normal',
        status: 'open',
      },
    });
    await this.prisma.csTicket.update({ where: { id: input.ticketId }, data: { status: input.assignee === 'kris' ? 'waiting_for_kris' : input.assignee === 'yusuf' ? 'waiting_for_yusuf' : 'in_progress', assignee: input.assignee } });

    // Erste Wiedervorlage: sofort bei dringend, sonst nach firstReminderHours. Doppelte vermeiden.
    const hours = settings?.firstReminderHours ?? 48;
    const dueAt = urgent ? new Date() : new Date(Date.now() + hours * 60 * 60 * 1000);
    await this.prisma.csFollowup.create({ data: { orgId: bot.orgId, ticketId: input.ticketId, staffRequestId: req.id, kind: 'staff_reminder', dueAt, status: 'pending' } });

    // Interne E-Mail-Benachrichtigung NUR bei konkretem Arbeitsauftrag (notifyByEmail) oder dringend.
    // Sonst erscheint die Anfrage ausschließlich in der Hub-Aufgabenübersicht.
    if (notifyByEmail || urgent) {
      try {
        await this.orchestrator.enqueue(bot.orgId, { type: 'escalation_notify', targetRole: 'staff', ticketId: input.ticketId, dedupKey: `escalate:${input.ticketId}:req:${req.id}`, payload: { assignee: input.assignee, staffRequestId: req.id } });
      } catch { /* best-effort; der Scheduler stellt zu (nur für notifyByEmail/urgent) */ }
    }

    // SICHERHEITSRELEVANT/DRINGEND (z. B. KC: Rauch, Brandgeruch, Überhitzung): SOFORT benachrichtigen,
    // nicht erst im nächsten 5-Minuten-Takt. Best-effort; bei Erfolg wird der Queue-Auftrag abgeschlossen
    // (kein Doppelversand). Fehlschlag → der Scheduler stellt regulär zu.
    if (urgent && settings?.mode === 'production' && !settings?.killSwitch) {
      const to = ['kris', 'yusuf', 'lager'].includes(input.assignee) ? `${input.assignee}@filapen.de` : null;
      if (to) {
        const from = process.env.CS_STAFF_NOTIFY_FROM || 'info@filapen.de';
        const subject = `[DRINGEND – Kundenservice] ${ticket.ticketNo} — ${ticket.subject ?? 'Sicherheitsrelevanter Kundenfall'}`.slice(0, 250);
        const body = [
          `DRINGENDE Eskalation – bitte sofort prüfen.`, ``,
          `Ticket: ${ticket.ticketNo}`, `Betreff: ${ticket.subject ?? '—'}`, `Kunde: ${ticket.customerEmail ?? '—'}`,
          `Grund: ${input.reason ?? 'dringend'}`, input.question ? `\nFrage: ${input.question}` : ``, input.summary ? `\n${input.summary}` : ``, ``,
          `Im Business Hub bearbeiten: https://business.filapen.de/customer-service/tickets/${input.ticketId}`,
        ].join('\n');
        try {
          const r = await this.outlook.sendInternalMail(bot.orgId, from, to, subject, body);
          if (r.sent) {
            await this.prisma.csStaffRequest.update({ where: { id: req.id }, data: { notifiedAt: new Date(), notifiedTo: to, notifyError: null } }).catch(() => undefined);
            await this.prisma.csBotTask.updateMany({ where: { orgId: bot.orgId, dedupKey: `escalate:${input.ticketId}:req:${req.id}`, status: 'queued' }, data: { status: 'done' } }).catch(() => undefined);
          }
        } catch { /* Scheduler stellt regulär zu */ }
      }
    }

    await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'staff_request.created', entityType: 'staff_request', entityId: req.id, ticketId: input.ticketId, summary: `${ticket.ticketNo} → ${input.assignee}` });
    return req;
  }

  /**
   * Zuständigkeit einer Mitarbeiteranfrage ändern / weiterleiten (Priorität 5). Owner/Admin.
   * Verlauf bleibt vollständig erhalten (nur assignee wird geändert). Die Anfrage erscheint danach in der
   * Aufgabenübersicht des neuen Zuständigen und verschwindet aus der bisherigen. Eine normale Weiterleitung
   * löst KEINE interne E-Mail und KEINE Kundenantwort aus.
   */
  async reassign(ctx: CsAuthContext, staffRequestId: string, newAssignee: string) {
    if (!['yusuf', 'kris', 'lager'].includes(newAssignee)) throw new BadRequestException('Ungültiger Empfänger (zulässig: kris, yusuf, lager)');
    const sr = await this.prisma.csStaffRequest.findFirst({ where: { id: staffRequestId, orgId: ctx.orgId } });
    if (!sr) throw new NotFoundException('Mitarbeiteranfrage nicht gefunden');
    if (sr.assignee === newAssignee) return { ok: true, from: sr.assignee, to: newAssignee, unchanged: true };
    const prev = sr.assignee;
    await this.prisma.csStaffRequest.update({ where: { id: staffRequestId }, data: { assignee: newAssignee } });
    // Ticketzuständigkeit nur mitziehen, wenn das Ticket aktuell auf den bisherigen Zuständigen wartet.
    const ticket = await this.prisma.csTicket.findFirst({ where: { id: sr.ticketId, orgId: ctx.orgId }, select: { id: true, status: true } });
    if (ticket && ['waiting_for_kris', 'waiting_for_yusuf', 'in_progress'].includes(ticket.status)) {
      await this.prisma.csTicket.update({ where: { id: sr.ticketId }, data: { assignee: newAssignee, status: newAssignee === 'kris' ? 'waiting_for_kris' : newAssignee === 'yusuf' ? 'waiting_for_yusuf' : 'in_progress' } }).catch(() => undefined);
    }
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: 'staff_request.reassigned', entityType: 'staff_request', entityId: staffRequestId, ticketId: sr.ticketId, summary: `Weitergeleitet: ${prev ?? '—'} → ${newAssignee} (durch ${ctx.name ?? ctx.email})`, metadata: { from: prev, to: newAssignee } });
    return { ok: true, from: prev, to: newAssignee };
  }

  /**
   * Bestehende Mitarbeiteranfrage AKTUALISIEREN (Priorität 4). Geht eine neue Kundennachricht ein, soll
   * Lea die OFFENE Anfrage ergänzen/aktualisieren (z. B. aus „Versandfrage" wird „Stornowunsch"), statt
   * eine zweite Anfrage anzulegen. Nur offene Anfragen; Verlauf (answer/answeredBy) bleibt unberührt.
   */
  async updateRequest(bot: CsBotContext, id: string, input: { brief?: any; question?: string; summary?: string; reason?: string; urgency?: string; notifyByEmail?: boolean }) {
    const sr = await this.prisma.csStaffRequest.findFirst({ where: { id, orgId: bot.orgId }, select: { id: true, ticketId: true, status: true } });
    if (!sr) throw new NotFoundException('Mitarbeiteranfrage nicht gefunden');
    if (sr.status !== 'open') throw new BadRequestException('Nur offene Mitarbeiteranfragen können aktualisiert werden');
    const data: any = {};
    if (input.brief !== undefined) data.brief = input.brief;
    if (input.question !== undefined) data.question = input.question;
    if (input.summary !== undefined) data.summary = input.summary;
    if (input.reason !== undefined) data.reason = input.reason?.slice(0, 255);
    if (input.urgency !== undefined) data.urgency = input.urgency;
    if (input.notifyByEmail !== undefined) data.notifyByEmail = !!input.notifyByEmail;
    await this.prisma.csStaffRequest.update({ where: { id }, data });
    await this.audit.log(bot.orgId, { actorType: 'bot', actorId: bot.botId, actorName: bot.name, action: 'staff_request.updated', entityType: 'staff_request', entityId: id, ticketId: sr.ticketId, summary: 'Mitarbeiteranfrage aktualisiert (neuer Kundenwunsch berücksichtigt)' });
    return { ok: true };
  }

  async listOpen(orgId: string, filter: { assignee?: string; status?: string } = {}) {
    const where: any = { orgId };
    if (filter.assignee) where.assignee = filter.assignee;
    where.status = filter.status ?? 'open';
    return this.prisma.csStaffRequest.findMany({ where, orderBy: [{ urgency: 'desc' }, { createdAt: 'asc' }] });
  }

  /** Paginierte Liste (für Grokbots vollständige QC über ALLE offenen Mitarbeiteranfragen). */
  async listPaged(orgId: string, filter: { assignee?: string; status?: string; limit?: number; offset?: number } = {}) {
    const where: any = { orgId, status: filter.status ?? 'open' };
    if (filter.assignee) where.assignee = filter.assignee;
    const take = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const skip = Math.max(filter.offset ?? 0, 0);
    const [items, total] = await Promise.all([
      this.prisma.csStaffRequest.findMany({ where, orderBy: [{ urgency: 'desc' }, { createdAt: 'asc' }], take, skip }),
      this.prisma.csStaffRequest.count({ where }),
    ]);
    return { items, total, limit: take, offset: skip, nextOffset: skip + items.length < total ? skip + items.length : null };
  }

  /** Mitarbeiter (Hub) beantwortet. Antwort wird dem Ticket zugeordnet, Wiedervorlagen storniert. */
  async answer(ctx: CsAuthContext, id: string, answer: string) {
    const req = await this.prisma.csStaffRequest.findFirst({ where: { id, orgId: ctx.orgId } });
    if (!req) throw new NotFoundException('Mitarbeiteranfrage nicht gefunden');
    if (!answer?.trim()) throw new BadRequestException('Antwort erforderlich');
    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.csStaffRequest.update({ where: { id }, data: { status: 'answered', answer, answeredBy: ctx.name ?? ctx.email, answeredAt: new Date() } });
      await tx.csTicketMessage.create({ data: { orgId: ctx.orgId, ticketId: req.ticketId, direction: 'internal', author: 'staff', subject: `Antwort: ${req.reason ?? 'Mitarbeiteranfrage'}`, body: answer } });
      await tx.csFollowup.updateMany({ where: { orgId: ctx.orgId, staffRequestId: id, status: 'pending' }, data: { status: 'cancelled' } });
      // Neue Mitarbeiterinformation → offene Freigaben dieses Tickets entwerten
      // (der Entwurf muss die neue Info berücksichtigen und neu geprüft werden).
      await tx.csApproval.updateMany({ where: { orgId: ctx.orgId, ticketId: req.ticketId, valid: true, usedAt: null }, data: { valid: false, invalidatedReason: 'new_staff_info' } });
      await tx.csTicket.update({ where: { id: req.ticketId }, data: { status: 'in_progress' } });
      return u;
    });
    // Dokumentiere tatsächlichen Antwortenden (authentifizierter Hub-Benutzer), ursprünglichen
    // Zuständigen und – falls abweichend – die Übernahme. Die Antwort-Freitextsignatur ist reiner
    // Inhalt und verleiht keine Berechtigung; maßgeblich ist ausschließlich ctx.
    const responder = ctx.name ?? ctx.email ?? ctx.userId;
    const takeover = (req.assignee ?? null) !== null; // Owner/Admin beantwortet eine zugewiesene Anfrage → Übernahme
    await this.audit.log(ctx.orgId, {
      actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: 'staff_request.answered',
      entityType: 'staff_request', entityId: id, ticketId: req.ticketId,
      summary: `Zugewiesen: ${req.assignee ?? '—'} · beantwortet von ${responder} [${ctx.role}]${takeover ? ' (Übernahme)' : ''}`,
      metadata: { originalAssignee: req.assignee ?? null, actualResponder: responder, responderUserId: ctx.userId, responderRole: ctx.role, takeover },
    });

    // AUTOMATISCHE AUFTRAGSSTEUERUNG: Mitarbeiterentscheidung liegt vor → Lea aktivieren,
    // damit sie den Entwurf mit der neuen Information fortführt (best-effort; Aktivierung nur).
    // §5.1: Ausdrückliche Vorlagenbitte INNERHALB der Mitarbeiterantwort erkennen → templateOnly an Lea
    // weitergeben (kein automatischer Versand; Lea erstellt eine Vorlage, die auf einen ausdrücklichen
    // Versandauftrag wartet). Greift genauso wie bei der Owner-Anweisung (adminInstruct).
    const templateOnly = /\b(nur\s+(eine\s+)?(vorlage|entwurf)|erstelle?\s+(mir\s+)?(nur\s+)?(eine\s+)?(vorlage|entwurf)|als\s+vorlage|template\s*only|nicht\s+(ab)?senden)\b/i.test(answer);
    try {
      const t = await this.orchestrator.enqueue(ctx.orgId, { type: 'staff_answered', targetRole: 'lea', ticketId: req.ticketId, dedupKey: `staffanswer:${id}`, payload: { staffRequestId: id, templateOnly } });
      await this.orchestrator.dispatchWebhook(ctx.orgId, 'lea', t.id);
    } catch { /* Orchestrierung best-effort */ }

    return updated;
  }

  /**
   * Wiederkehrende interne Erinnerungen: überfällige, offene Wiedervorlagen eine
   * Stufe weiterrollen (alle firstReminderHours) BIS zur Mitarbeiterantwort.
   * Nur aktiv, wenn „Weitere Erinnerungsintervalle" eingeschaltet ist. Ohne
   * Scheduler: wird beim Abruf der Wiedervorlagen lazy ausgeführt (idempotent).
   */
  async rollOverdue(orgId: string) {
    const settings = await this.prisma.csSettings.findUnique({ where: { orgId } });
    if (!settings?.reminderIntervalsEnabled) return;
    // Wiederkehrende Erinnerungen laufen im (separaten) Wiederholungsintervall.
    const hours = settings.reminderIntervalHours ?? settings.firstReminderHours ?? 48;
    const now = new Date();
    const due = await this.prisma.csFollowup.findMany({ where: { orgId, status: 'pending', kind: 'staff_reminder', dueAt: { lte: now }, staffRequestId: { not: null } }, take: 200 });
    for (const f of due) {
      const sr = f.staffRequestId ? await this.prisma.csStaffRequest.findFirst({ where: { id: f.staffRequestId, orgId }, select: { status: true } }) : null;
      if (!sr || sr.status !== 'open') {
        await this.prisma.csFollowup.update({ where: { id: f.id }, data: { status: 'cancelled' } }).catch(() => undefined);
        continue;
      }
      // nur eine nächste offene Erinnerung je Anfrage
      const hasFuture = await this.prisma.csFollowup.findFirst({ where: { orgId, staffRequestId: f.staffRequestId, status: 'pending', dueAt: { gt: now } }, select: { id: true } });
      await this.prisma.csFollowup.update({ where: { id: f.id }, data: { status: 'sent', sentAt: now } }).catch(() => undefined);
      if (!hasFuture) {
        await this.prisma.csFollowup.create({ data: { orgId, ticketId: f.ticketId, staffRequestId: f.staffRequestId, kind: 'staff_reminder', dueAt: new Date(now.getTime() + hours * 3600000), status: 'pending' } }).catch(() => undefined);
      }
    }
  }

  async listFollowups(orgId: string, filter: { status?: string; dueOnly?: boolean } = {}) {
    await this.rollOverdue(orgId);
    const where: any = { orgId };
    if (filter.status) where.status = filter.status;
    if (filter.dueOnly) { where.status = 'pending'; where.dueAt = { lte: new Date() }; }
    return this.prisma.csFollowup.findMany({ where, orderBy: { dueAt: 'asc' }, take: 300 });
  }
}
