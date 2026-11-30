import { Injectable } from '@nestjs/common';
import { createHmac } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { CsAuditService } from './cs-audit.service';

const LEASE_MS = 5 * 60 * 1000; // Bearbeitungs-Lease; danach wird der Auftrag wieder vergeben.
const BACKOFF_BASE_MS = 30 * 1000; // exponentielles Backoff bei Wiederholung.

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
    input: { type: string; targetRole: string; ticketId?: string; draftId?: string; approvalId?: string; dedupKey?: string; payload?: any; availableAt?: Date; maxAttempts?: number; priority?: number },
  ) {
    if (input.dedupKey) {
      const active = await this.prisma.csBotTask.findFirst({ where: { orgId, dedupKey: input.dedupKey, status: { in: ['queued', 'claimed', 'processing'] } } });
      if (active) return { id: active.id, deduplicated: true };
    }
    try {
      const t = await this.prisma.csBotTask.create({
        data: {
          orgId, type: input.type, targetRole: input.targetRole,
          ticketId: input.ticketId ?? null, draftId: input.draftId ?? null, approvalId: input.approvalId ?? null,
          dedupKey: input.dedupKey ?? null, payload: input.payload ?? undefined,
          availableAt: input.availableAt ?? new Date(), maxAttempts: input.maxAttempts ?? 5, priority: input.priority ?? 0,
        },
      });
      await this.audit.log(orgId, { actorType: 'system', action: 'task.enqueued', entityType: 'task', entityId: t.id, ticketId: input.ticketId, summary: `${input.type} → ${input.targetRole}` });
      return { id: t.id, deduplicated: false };
    } catch (e: any) {
      // Unique-Verletzung (paralleles Enqueue) → bestehenden aktiven Auftrag liefern.
      const active = input.dedupKey ? await this.prisma.csBotTask.findFirst({ where: { orgId, dedupKey: input.dedupKey, status: { in: ['queued', 'claimed', 'processing'] } } }) : null;
      if (active) return { id: active.id, deduplicated: true };
      throw e;
    }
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
    if (task) await this.audit.log(orgId, { actorType: 'bot', actorName: claimedBy, action: 'task.claimed', entityType: 'task', entityId: task.id, ticketId: task.ticketId ?? undefined, summary: `${task.type} (Versuch ${task.attempts}/${task.maxAttempts})` });
    return task;
  }

  /** Auftrag erfolgreich abschließen. */
  async ack(orgId: string, taskId: string, claimedBy: string, result?: any) {
    const t = await this.prisma.csBotTask.findFirst({ where: { id: taskId, orgId } });
    if (!t) return { ok: false, reason: 'not_found' };
    if (t.claimedBy !== claimedBy || t.status !== 'claimed') return { ok: false, reason: 'not_claimed_by_you' };
    await this.prisma.csBotTask.update({ where: { id: taskId }, data: { status: 'done', result: result ?? undefined, leaseExpiresAt: null } });
    await this.audit.log(orgId, { actorType: 'bot', actorName: claimedBy, action: 'task.done', entityType: 'task', entityId: taskId, ticketId: t.ticketId ?? undefined, summary: t.type });
    return { ok: true };
  }

  /** Auftrag fehlgeschlagen: Wiederholen (Backoff) oder nach max. Versuchen Dead-Letter. */
  async fail(orgId: string, taskId: string, claimedBy: string, error: string) {
    const t = await this.prisma.csBotTask.findFirst({ where: { id: taskId, orgId } });
    if (!t) return { ok: false, reason: 'not_found' };
    if (t.claimedBy !== claimedBy || t.status !== 'claimed') return { ok: false, reason: 'not_claimed_by_you' };
    const dead = t.attempts >= t.maxAttempts;
    const backoff = new Date(Date.now() + BACKOFF_BASE_MS * Math.pow(2, Math.max(0, t.attempts - 1)));
    await this.prisma.csBotTask.update({
      where: { id: taskId },
      data: dead
        ? { status: 'dead', lastError: error.slice(0, 500), leaseExpiresAt: null }
        : { status: 'queued', claimedBy: null, leaseExpiresAt: null, availableAt: backoff, lastError: error.slice(0, 500) },
    });
    await this.audit.log(orgId, { actorType: 'bot', actorName: claimedBy, action: dead ? 'task.dead' : 'task.retry', entityType: 'task', entityId: taskId, ticketId: t.ticketId ?? undefined, summary: `${t.type}: ${error.slice(0, 120)}` });
    return { ok: true, dead };
  }

  async list(orgId: string, filter: { status?: string; targetRole?: string; ticketId?: string; limit?: number } = {}) {
    const where: any = { orgId };
    if (filter.status) where.status = filter.status;
    if (filter.targetRole) where.targetRole = filter.targetRole;
    if (filter.ticketId) where.ticketId = filter.ticketId;
    return this.prisma.csBotTask.findMany({ where, orderBy: { createdAt: 'desc' }, take: Math.min(filter.limit ?? 100, 300) });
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

  /**
   * Optionale aktive Auslieferung an eine hinterlegte Webhook-Gegenstelle (signiert,
   * HMAC-SHA256). Standardmäßig AUS (keine URL hinterlegt → kein Netzwerkzugriff).
   * Nur aktiv bei autoOrchestration + konfigurierter URL + gesetztem Secret.
   */
  async dispatchWebhook(orgId: string, targetRole: string, taskId: string, body: any): Promise<{ dispatched: boolean; reason?: string; statusCode?: number }> {
    const s = await this.prisma.csSettings.findUnique({ where: { orgId } });
    if (!s?.autoOrchestration) return { dispatched: false, reason: 'auto_orchestration_off' };
    const url = targetRole === 'grokbot' ? s.webhookGrokbotUrl : targetRole === 'lea' ? s.webhookLeaUrl : null;
    if (!url || !s.webhookSecretHash) return { dispatched: false, reason: 'no_webhook_configured' };
    try {
      const payload = JSON.stringify({ orgId, taskId, targetRole, body, ts: Date.now() });
      const sig = createHmac('sha256', s.webhookSecretHash).update(payload).digest('hex');
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cs-signature': sig }, body: payload, signal: AbortSignal.timeout(8000) });
      await this.prisma.csBotTask.update({ where: { id: taskId }, data: { dispatchedAt: new Date() } }).catch(() => undefined);
      await this.audit.log(orgId, { actorType: 'system', action: 'task.dispatched', entityType: 'task', entityId: taskId, summary: `Webhook → ${targetRole} (${res.status})` });
      return { dispatched: true, statusCode: res.status };
    } catch (e: any) {
      await this.audit.log(orgId, { actorType: 'system', action: 'task.dispatch_failed', entityType: 'task', entityId: taskId, summary: String(e?.message ?? e).slice(0, 200) });
      return { dispatched: false, reason: 'dispatch_error' };
    }
  }
}
