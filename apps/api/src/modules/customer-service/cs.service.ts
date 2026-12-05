import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuthContext } from './cs-auth';
import { CsAuditService } from './cs-audit.service';
import { CsOrchestratorService } from './cs-orchestrator.service';
import { CsTicketService } from './cs-ticket.service';
import { computeKcReleaseSignature } from '../knowledge-center/kc-release.util';
import { CS_API_VERSION } from './cs-openapi';

export type CsMode = 'setup' | 'test' | 'production';
const MODES: CsMode[] = ['setup', 'test', 'production'];
const INTEGRATION_KEYS = ['email', 'shopify', 'dhl', 'tiktok', 'knowledge-center'];

@Injectable()
export class CsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: CsAuditService, private readonly orchestrator: CsOrchestratorService, private readonly tickets: CsTicketService) {}

  // Kurz-Cache für den Systemstatus: Lea/Grokbot pollen diesen Wert häufig; er ändert sich
  // selten. Ein 5-Sekunden-Cache bündelt parallele Abfragen (deutlich weniger DB-Last/
  // Verbindungen unter Rückstandslast), ohne die Steuerung spürbar zu verzögern.
  private statusCache = new Map<string, { at: number; data: any }>();
  private static readonly STATUS_TTL_MS = 5000;

  /**
   * Live-Systemstatus für Bots (Punkt 2): authentifiziert, AUSSCHLIESSLICH LESEND.
   * Enthält keine Zugangsdaten/Geheimnisse (nur Booleans, ob etwas konfiguriert ist).
   * Bots dürfen diese Werte lesen, aber nicht verändern.
   */
  async systemStatus(orgId: string) {
    const cached = this.statusCache.get(orgId);
    if (cached && Date.now() - cached.at < CsService.STATUS_TTL_MS) return cached.data;
    const data = await this.computeSystemStatus(orgId);
    this.statusCache.set(orgId, { at: Date.now(), data });
    return data;
  }

  /**
   * §7/KOSTEN: SERVERSEITIG berechnete technische Kennzahlen — damit die Bots für einfache Zahlen NICHT
   * tausende Datensätze lesen (und dafür KI-Tokens verbrauchen) müssen. Reine, indexgestützte Zählungen;
   * keine KI. Ergänzt den Tagesbericht, ersetzt ihn nicht.
   */
  async csMetrics(orgId: string) {
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const hourAgo = new Date(Date.now() - 3600 * 1000);
    const [
      newToday, sentToday, openTasks, pendingApprovals, deadTasks, blockedRecent,
      strandedActive, botCallsToday, botCallsHour, dispatchesToday,
    ] = await Promise.all([
      this.prisma.csTicket.count({ where: { orgId, firstMessageAt: { gte: dayStart } } }),
      this.prisma.csExecution.count({ where: { orgId, actionType: 'send_email', status: 'succeeded', simulated: false, completedAt: { gte: dayStart } } }),
      this.prisma.csBotTask.count({ where: { orgId, status: { in: ['queued', 'claimed', 'processing'] } } }),
      this.prisma.csApproval.count({ where: { orgId, decision: 'approved', valid: true, usedAt: null } }),
      this.prisma.csBotTask.count({ where: { orgId, status: 'dead' } }),
      this.prisma.csExecution.count({ where: { orgId, status: 'blocked', completedAt: { gte: hourAgo } } }),
      this.prisma.csTicket.count({ where: { orgId, status: { in: ['new', 'in_progress'] } } }),
      this.prisma.csAuditLog.count({ where: { orgId, action: 'task.claimed', createdAt: { gte: dayStart } } }),
      this.prisma.csAuditLog.count({ where: { orgId, action: 'task.claimed', createdAt: { gte: hourAgo } } }),
      this.prisma.csAuditLog.count({ where: { orgId, action: 'task.dispatched', createdAt: { gte: dayStart } } }),
    ]);
    const settings = await this.ensureSettings(orgId);
    const [leaBot, grokBot] = await Promise.all([
      this.botMetrics(orgId, 'lea', settings, dayStart, hourAgo),
      this.botMetrics(orgId, 'grokbot', settings, dayStart, hourAgo),
    ]);
    return {
      serverTimeUtc: new Date().toISOString(),
      tickets: { newToday, activeOpen: strandedActive },
      answers: { sentToday },
      queue: { openTasks, pendingApprovals, deadTasks, blockedActionsLastHour: blockedRecent },
      // KI-Bot-Aktivität (im Hub messbar; die externen Token-/Credit-Kosten der Bot-Plattform sind hier NICHT einsehbar).
      botActivity: { claimsToday: botCallsToday, claimsLastHour: botCallsHour, dispatchesToday },
      // §3: kompakte Übersicht je Bot — ausschließlich tatsächlich messbare, serverseitige Werte.
      bots: { lea: leaBot, grokbot: grokBot },
    };
  }

  /**
   * §3: serverseitig berechnete Kennzahlen eines einzelnen Bots (keine KI, keine erfundenen Kosten).
   * Aktivierungen/Fehlschläge aus den Dispatch-Audits; Übernahmen/Abschlüsse aus den rollenmarkierten
   * Claim-/Done-Audits; Kostenschutz-Status aus den Settings.
   */
  private async botMetrics(orgId: string, role: 'lea' | 'grokbot', s: any, dayStart: Date, hourAgo: Date) {
    const roleMark = `→ ${role}`;
    const failMark = `[${role}]`;
    const [actToday, actHour, failToday, claimsToday, claimsHour, doneToday, dueNow, inflight, lastDone] = await Promise.all([
      this.prisma.csAuditLog.count({ where: { orgId, action: 'task.dispatched', summary: { contains: roleMark }, createdAt: { gte: dayStart } } }),
      this.prisma.csAuditLog.count({ where: { orgId, action: 'task.dispatched', summary: { contains: roleMark }, createdAt: { gte: hourAgo } } }),
      this.prisma.csAuditLog.count({ where: { orgId, action: 'task.dispatch_failed', summary: { contains: failMark }, createdAt: { gte: dayStart } } }),
      this.prisma.csAuditLog.count({ where: { orgId, action: 'task.claimed', metadata: { path: ['role'], equals: role }, createdAt: { gte: dayStart } } }),
      this.prisma.csAuditLog.count({ where: { orgId, action: 'task.claimed', metadata: { path: ['role'], equals: role }, createdAt: { gte: hourAgo } } }),
      this.prisma.csAuditLog.count({ where: { orgId, action: 'task.done', metadata: { path: ['role'], equals: role }, createdAt: { gte: dayStart } } }),
      this.prisma.csBotTask.count({ where: { orgId, targetRole: role, status: 'queued', availableAt: { lte: new Date() } } }),
      this.prisma.csBotTask.count({ where: { orgId, targetRole: role, status: { in: ['claimed', 'processing'] } } }),
      this.prisma.csBotTask.findFirst({ where: { orgId, targetRole: role, status: 'done' }, orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
    ]);
    const lastClaimAt = role === 'lea' ? s.lastClaimLeaAt : s.lastClaimGrokbotAt;
    const noClaimStreak = role === 'lea' ? s.wakeNoClaimLea : s.wakeNoClaimGrokbot;
    const suppressedUntil = role === 'lea' ? s.wakeSuppressedUntilLeaAt : s.wakeSuppressedUntilGrokbotAt;
    const suppressReason = role === 'lea' ? s.wakeSuppressReasonLea : s.wakeSuppressReasonGrokbot;
    const now = Date.now();
    const suppressed = !!suppressedUntil && suppressedUntil.getTime() > now;
    const avgTasksPerRun = actToday > 0 ? Math.round((claimsToday / actToday) * 100) / 100 : null;
    const availability = suppressed ? 'gesperrt' : inflight > 0 ? 'aktiv' : lastClaimAt && now - lastClaimAt.getTime() < 15 * 60 * 1000 ? 'aktiv' : 'leerlauf';
    return {
      activationsLastHour: actHour,
      activationsToday: actToday,
      claimsLastHour: claimsHour,
      claimsToday,
      completedToday: doneToday,
      avgTasksPerRun, // Übernahmen je Aktivierung (näherungsweise; null = keine Aktivierung heute)
      noClaimStreak, // aktuelle Serie Weckrufe ohne Übernahme
      failedActivationsToday: failToday,
      dueNow,
      inflight,
      lastClaimAt: lastClaimAt ?? null,
      lastDoneAt: lastDone?.updatedAt ?? null,
      availability, // 'aktiv' | 'leerlauf' | 'gesperrt'
      costGuard: {
        suppressed,
        status: suppressed ? 'aktiv_gesperrt' : 'ueberwachung',
        reason: suppressed ? suppressReason : null,
        nextAttemptAt: suppressed ? suppressedUntil : null,
      },
    };
  }

  private async computeSystemStatus(orgId: string) {
    const s = await this.ensureSettings(orgId);
    const graphConfigured = !!(process.env.MS_GRAPH_TENANT_ID && process.env.MS_GRAPH_CLIENT_ID && process.env.MS_GRAPH_CLIENT_SECRET);
    const [csIntegrations, emailAccts, shopify, release, queue, counter] = await Promise.all([
      this.prisma.csIntegration.findMany({ where: { orgId }, select: { key: true, status: true }, orderBy: { key: 'asc' } }),
      this.prisma.csEmailAccount.findMany({ where: { orgId }, select: { inboundEnabled: true } }),
      this.prisma.integration.findFirst({ where: { orgId, type: 'shopify' as any }, select: { status: true, scopes: true } }),
      computeKcReleaseSignature(this.prisma, orgId),
      this.orchestrator.stats(orgId),
      this.prisma.kcReleaseCounter.findUnique({ where: { orgId }, select: { revision: true, signature: true } }),
    ]);
    // TECHNISCHE Verbindung (echt) vs. PRODUKTIVE Freischaltung getrennt ausweisen.
    const prod = s.mode === 'production' && !s.killSwitch;
    const emailConnected = graphConfigured && emailAccts.length > 0;
    const shopifyConnected = shopify?.status === 'connected';
    const shopifyWriteGranted = shopifyConnected && ((shopify?.scopes as string[]) ?? []).includes('write_orders');
    const emailActivated = prod && s.emailSendEnabled && emailConnected; // produktiver Versand wirksam
    const shopifyActivated = prod && shopifyWriteGranted; // produktive Schreibaktion (Adresse) wirksam
    const integrations = csIntegrations.map((i) => {
      if (i.key === 'email') return { key: 'email', status: emailConnected ? 'connected' : 'not_connected', connected: emailConnected, activated: emailActivated };
      if (i.key === 'shopify') return { key: 'shopify', status: shopifyConnected ? 'connected' : 'not_connected', connected: shopifyConnected, activated: shopifyActivated };
      const conn = i.status === 'connected';
      return { key: i.key, status: i.status, connected: conn, activated: i.key === 'knowledge-center' ? conn : false };
    });
    return {
      serverTimeUtc: new Date().toISOString(),
      // Punkt 5: API-Version kostengünstig hier mitliefern — Bots müssen die vollständige openapi.json
      // nicht laden, nur um Version/Signatur zu prüfen (KC-Signatur steht ohnehin in knowledgeRelease).
      apiVersion: CS_API_VERSION,
      mode: s.mode,
      notAus: s.killSwitch,
      // „Echter E-Mail-Versand" nur dann, wenn Produktivbetrieb UND freigeschaltet UND technisch verbunden.
      realEmailSendEnabled: emailActivated,
      // Technische Verbindung (Microsoft Graph + Postfach vorhanden) — unabhängig von der Freischaltung.
      emailConnected,
      // Produktive Freischaltung des Versands (Flag) — NICHT die technische Verbindung.
      emailSendConfigured: s.emailSendEnabled,
      emailSendActivated: emailActivated,
      simulationActive: !prod,
      // §17: LESBARE Statusflags, damit Lea/Grokbot bewusst blockierte Funktionen erkennen (keine Rechte­
      // erweiterung, kein Schalten — nur Anzeige). marketingPaused = Marketing-Postfach pausiert;
      // shopifyWriteEnabled = produktiver Shopify-Schreibzugriff (Adressänderung); shopifyOrderNotesEnabled =
      // separater Schalter für die Shopify-Bestellnotiz (shopify_add_order_note).
      marketingPaused: s.marketingPaused,
      shopifyWriteEnabled: s.shopifyWriteEnabled,
      shopifyOrderNotesEnabled: s.shopifyOrderNotesEnabled,
      integrations, // status = TECHNISCHE Verbindung; zusätzlich je Eintrag connected + activated (produktiv)
      integrationsConnected: integrations.filter((i) => i.key !== 'knowledge-center' && i.connected).map((i) => i.key),
      productiveIntegrationsConnected: integrations.filter((i) => i.key !== 'knowledge-center' && i.activated).map((i) => i.key),
      emailWaitMinutes: s.waitMinutes,
      firstReminderHours: s.firstReminderHours,
      reminderIntervalHours: s.reminderIntervalHours,
      recurringRemindersEnabled: s.reminderIntervalsEnabled,
      // Revision konsistent zur KC-Bot-Ansicht: der Zähler wird erst beim nächsten releaseSignature-
      // Aufruf hochgezählt. Weicht die gespeicherte Signatur vom aktuellen Stand ab, steht bereits
      // eine Erhöhung an → +1 anzeigen, damit CS und Knowledge Center nicht 7 vs. 8 zeigen.
      knowledgeRelease: { signature: release.signature, revision: counter ? Number(counter.revision) + (counter.signature === release.signature ? 0 : 1) : (release.entryCount > 0 ? 1 : 0), activeCount: release.entryCount, lastUpdatedAt: release.lastUpdatedAt },
      autoOrchestration: {
        enabled: s.autoOrchestration,
        simulatedAutomation: s.simulatedAutomation,
        sandboxAutomation: s.sandboxAutomation,
        mode: s.autoOrchestration ? 'live' : s.sandboxAutomation ? 'sandbox' : s.simulatedAutomation ? 'simulated' : 'off',
        // EINZIGE Konfigurationsquelle: Serverumgebung (gleiche Variablen wie der Verbindungstest).
        webhookConfigured: {
          grokbot: !!((process.env.GROKBOT_WEBHOOK_URL ?? '').trim() && (process.env.GROKBOT_WEBHOOK_SECRET ?? '').trim()),
          lea: !!((process.env.LEA_WEBHOOK_URL ?? '').trim() && (process.env.LEA_WEBHOOK_SECRET ?? '').trim()),
        },
        lastActivation: { grokbot: s.lastActivationGrokbotAt, lea: s.lastActivationLeaAt },
        queue,
      },
    };
  }

  /** Einstellungen sicherstellen (Singleton je Org). Startet im EINRICHTUNGSMODUS. */
  async ensureSettings(orgId: string) {
    const existing = await this.prisma.csSettings.findUnique({ where: { orgId } });
    if (existing) return existing;
    return this.prisma.csSettings.create({ data: { orgId } });
  }

  async getSettings(orgId: string) {
    return this.ensureSettings(orgId);
  }

  async setMode(ctx: CsAuthContext, mode: string) {
    if (!MODES.includes(mode as CsMode)) throw new BadRequestException('Ungültiger Modus');
    await this.ensureSettings(ctx.orgId);
    const updated = await this.prisma.csSettings.update({
      where: { orgId: ctx.orgId },
      data: { mode, updatedBy: ctx.userId, updatedByName: ctx.name },
    });
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: 'settings.mode_changed', entityType: 'settings', summary: `Modus → ${mode}` });
    return updated;
  }

  async setKillSwitch(ctx: CsAuthContext, on: boolean) {
    await this.ensureSettings(ctx.orgId);
    const updated = await this.prisma.csSettings.update({
      where: { orgId: ctx.orgId },
      data: { killSwitch: on, updatedBy: ctx.userId, updatedByName: ctx.name },
    });
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: on ? 'killswitch.activated' : 'killswitch.deactivated', entityType: 'settings', summary: on ? 'NOT-AUS aktiviert' : 'Not-Aus deaktiviert' });
    return updated;
  }

  async updateConfig(ctx: CsAuthContext, data: { waitMinutes?: number; firstReminderHours?: number; reminderIntervalHours?: number; reminderIntervalsEnabled?: boolean; emailSendEnabled?: boolean; autoOrchestration?: boolean; simulatedAutomation?: boolean; sandboxAutomation?: boolean; backlogEnabled?: boolean; shopifyWriteEnabled?: boolean; shopifyOrderNotesEnabled?: boolean; marketingPaused?: boolean }) {
    await this.ensureSettings(ctx.orgId);
    const updated = await this.prisma.csSettings.update({
      where: { orgId: ctx.orgId },
      data: {
        waitMinutes: data.waitMinutes,
        firstReminderHours: data.firstReminderHours,
        reminderIntervalHours: data.reminderIntervalHours,
        reminderIntervalsEnabled: data.reminderIntervalsEnabled,
        emailSendEnabled: data.emailSendEnabled,
        autoOrchestration: data.autoOrchestration,
        simulatedAutomation: data.simulatedAutomation,
        sandboxAutomation: data.sandboxAutomation,
        backlogEnabled: data.backlogEnabled,
        shopifyWriteEnabled: data.shopifyWriteEnabled,
        shopifyOrderNotesEnabled: data.shopifyOrderNotesEnabled,
        marketingPaused: data.marketingPaused,
        updatedBy: ctx.userId,
        updatedByName: ctx.name,
      },
    });
    await this.audit.log(ctx.orgId, { actorType: 'user', actorId: ctx.userId, actorName: ctx.name, action: 'settings.updated', entityType: 'settings' });
    return updated;
  }

  /** Integrationsstatus-Zeilen sicherstellen (Anzeige/Vorbereitung, keine Schreibaktionen). */
  async ensureIntegrations(orgId: string) {
    const existing = await this.prisma.csIntegration.findMany({ where: { orgId } });
    const have = new Set(existing.map((e) => e.key));
    const missing = INTEGRATION_KEYS.filter((k) => !have.has(k));
    if (missing.length) {
      await this.prisma.csIntegration.createMany({
        data: missing.map((key) => ({ orgId, key, status: key === 'knowledge-center' ? 'connected' : 'not_connected' })),
        skipDuplicates: true,
      });
    }
    return this.prisma.csIntegration.findMany({ where: { orgId }, orderBy: { key: 'asc' } });
  }

  async listIntegrations(orgId: string) {
    const rows = await this.ensureIntegrations(orgId);
    const settings = await this.ensureSettings(orgId);
    const graphConfigured = !!(process.env.MS_GRAPH_TENANT_ID && process.env.MS_GRAPH_CLIENT_ID && process.env.MS_GRAPH_CLIENT_SECRET);
    const [emailAccts, shopify, lastEmail, lastShopify] = await Promise.all([
      this.prisma.csEmailAccount.findMany({ where: { orgId }, orderBy: { mailbox: 'asc' } }),
      this.prisma.integration.findFirst({ where: { orgId, type: 'shopify' as any } }),
      this.prisma.csAuditLog.findFirst({ where: { orgId, action: { in: ['email.connection_test', 'email.ingested', 'email.reply_sent'] } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
      this.prisma.csAuditLog.findFirst({ where: { orgId, action: { in: ['shopify.connection_test', 'shopify.address_changed'] } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
    ]);

    return rows.map((r) => {
      // Outlook/E-Mail — echte Quelle: MS_GRAPH-Env + konfigurierte Postfächer + Audit.
      if (r.key === 'email') {
        const errAcct = emailAccts.find((a) => a.lastSyncError);
        const configured = graphConfigured && emailAccts.length > 0;
        const status = errAcct ? 'error' : configured ? 'connected' : 'not_connected';
        const lastSuccessAt = lastEmail?.createdAt ?? null;
        return {
          ...r, status, lastSuccessAt,
          lastError: errAcct?.lastSyncError ?? null,
          lastErrorAt: errAcct?.lastSyncErrorAt ?? null,
          grantedPermissions: configured ? ['Mail.Read', 'Mail.Send'] : [],
          writeActions: settings.emailSendEnabled ? ['E-Mail senden'] : [],
          testable: true,
          detail: { provider: 'microsoft', graphConfigured, mailboxes: emailAccts.map((a) => ({ mailbox: a.mailbox, purpose: a.purpose, inboundEnabled: a.inboundEnabled, lastSyncedAt: a.lastSyncedAt })) },
        };
      }
      // Shopify — echte Quelle: bestehende Integration-Tabelle + Audit.
      if (r.key === 'shopify') {
        const connected = shopify?.status === 'connected';
        const status = connected ? 'connected' : shopify?.status === 'error' ? 'error' : 'not_connected';
        const scopes = shopify?.scopes ?? [];
        return {
          ...r, status,
          lastSuccessAt: lastShopify?.createdAt ?? shopify?.lastSyncedAt ?? null,
          lastError: null, lastErrorAt: null,
          grantedPermissions: scopes,
          // Aktivierte Schreibaktionen: nur echte, freigeschaltete Writes. Adressänderung ist
          // bis zur Produktivschaltung simuliert → noch KEINE aktive Schreibaktion.
          writeActions: [] as string[],
          testable: true,
          detail: { connected, scopes, writeOrdersGranted: scopes.includes('write_orders'), addressChange: scopes.includes('write_orders') ? 'bereit (läuft über Freigabekontrolle, derzeit simuliert)' : 'write_orders fehlt — Reconnect nötig', lastSyncedAt: shopify?.lastSyncedAt ?? null },
        };
      }
      // Übrige (dhl, tiktok, knowledge-center): unveränderter Status-Datensatz.
      return { ...r, grantedPermissions: (r.permissions as any) ?? [], writeActions: [] as string[], testable: false, detail: null };
    });
  }

  /** Dashboard-Kennzahlen (org-gescoped), optional nach Zeitraum. */
  async dashboard(orgId: string, since?: string) {
    const settings = await this.ensureSettings(orgId);
    const sinceDate = since ? new Date(since) : new Date(new Date().setHours(0, 0, 0, 0));
    const now = new Date();
    // Last reduziert (verhindert intermittierende 500 durch zu viele parallele Queries + DB-Latenz):
    // alle Ticket-Status in EINEM groupBy statt ~8 Einzel-Counts, Executions ebenso.
    const [ticketStatus, execStatus, incomingToday, overdueFollowups, approvals, rejected, backlog, sentRows, staffOpenGroups] = await Promise.all([
      this.prisma.csTicket.groupBy({ by: ['status'], where: { orgId }, _count: { _all: true } }),
      this.prisma.csExecution.groupBy({ by: ['status'], where: { orgId }, _count: { _all: true } }),
      this.prisma.csTicket.count({ where: { orgId, createdAt: { gte: sinceDate } } }),
      this.prisma.csFollowup.count({ where: { orgId, status: 'pending', dueAt: { lte: now } } }),
      this.prisma.csApproval.count({ where: { orgId, decision: 'approved' } }),
      this.prisma.csApproval.count({ where: { orgId, decision: 'revision_required' } }),
      this.tickets.backlogMetrics(orgId),
      // Tatsächlich versendete Kundenantworten (distinct Tickets mit erfolgreichem echtem Versand).
      this.prisma.$queryRaw<Array<{ c: bigint }>>`SELECT count(DISTINCT ticket_id)::bigint c FROM cs_executions WHERE org_id = ${orgId}::uuid AND action_type='send_email' AND status='succeeded' AND simulated = false`,
      // OFFENE Mitarbeiteranfragen je Zuständigem — UNABHÄNGIG vom Ticketstatus (sonst unsichtbar,
      // sobald der Ticketstatus durch Entwurf/Prüfung/Versand weiterzieht).
      this.prisma.csStaffRequest.groupBy({ by: ['assignee'], where: { orgId, status: 'open' }, _count: { _all: true } }),
    ]);
    const staffOpenBy = (who: string) => staffOpenGroups.find((g) => g.assignee === who)?._count._all ?? 0;
    const openStaffKris = staffOpenBy('kris');
    const openStaffYusuf = staffOpenBy('yusuf');
    const openStaffTotal = staffOpenGroups.reduce((a, g) => a + g._count._all, 0);
    const tc = (s: string) => ticketStatus.find((g) => g.status === s)?._count._all ?? 0;
    const ec = (s: string) => execStatus.find((g) => g.status === s)?._count._all ?? 0;
    // 'Offen' zählt NUR aktive Tickets — abgeschlossene UND altersbedingt ausgeschlossene bleiben außen vor.
    const open = ticketStatus.filter((g) => g.status !== 'resolved' && g.status !== 'age_excluded').reduce((a, g) => a + g._count._all, 0);
    const resolved = tc('resolved');
    const ageExcluded = tc('age_excluded');
    const waitGrokbot = tc('waiting_for_review');
    const waitYusuf = tc('waiting_for_yusuf');
    const waitKris = tc('waiting_for_kris');
    const revisionTickets = tc('revision_required');
    const errors = ec('failed') + ec('unknown');
    const blockedActions = ec('blocked');
    const newSuggestions = 0;

    return {
      mode: settings.mode,
      killSwitch: settings.killSwitch,
      autoOrchestration: settings.autoOrchestration, // für den zentralen LIVE/STOP-Schalter (kein separater systemStatus-Call nötig)
      backlog, // Rückstands-Transparenz: offen/unbeantwortet, Mehrfachanfragen, bearbeitet, Rest, Alter der ältesten Anfrage
      backlogEnabled: (settings as any).backlogEnabled ?? false,
      metrics: {
        incomingToday,
        open,
        resolved,
        ageExcluded, // altersbedingt ausgeschlossen (nicht in 'offen' enthalten)
        sent: Number(sentRows?.[0]?.c ?? 0), // tatsächlich versendete Kundenantworten (nachvollziehbar)
        waitingForGrokbot: waitGrokbot,
        // Sichtbarkeit: offene Mitarbeiteranfragen zählen nach der ANFRAGE (status='open'),
        // nicht nach dem Ticketstatus — so bleiben sie sichtbar, egal wie das Ticket weiterläuft.
        waitingForYusuf: openStaffYusuf,
        waitingForKris: openStaffKris,
        openStaffRequests: openStaffTotal,
        overdueStaffRequests: overdueFollowups,
        avgResponseMinutes: null, // folgt in 1B (benötigt Versand-Zeitstempel)
        approvedResponses: approvals,
        rejectedDrafts: rejected,
        revisionTickets,
        blockedActions,
        knowledgeGaps: 0,
        newSuggestions,
        technicalErrors: errors,
      },
      // Bot-Verbindungsstatus: letzter Zugriff je CS-Bot
      since: sinceDate.toISOString(),
    };
  }
}
