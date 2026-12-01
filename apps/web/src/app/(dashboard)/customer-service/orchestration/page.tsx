'use client';

import { useCallback, useEffect, useState } from 'react';
import { Workflow, RefreshCw, Plug, PlayCircle, Mail } from 'lucide-react';
import { PageHeader, Card, CardBody, KpiTile, StatusPill, Toggle, Button, EmptyState } from '@/components/ds';
import { csApi, CsSystemStatus, CsBotTask, CsOrchStats, CsEmailAccountStatus, CsEmailTestResult } from '@/lib/customer-service';

const dt = (d: string | null | undefined) => (d ? new Date(d).toLocaleString('de-DE') : '—');

const statusTone = (s: string): any =>
  s === 'done' ? 'ok' : s === 'failed' || s === 'dead' ? 'crit' : s === 'claimed' || s === 'processing' ? 'warn' : 'info';
const statusLabel: Record<string, string> = {
  queued: 'Wartend', claimed: 'Beansprucht', processing: 'In Bearbeitung', done: 'Erledigt',
  failed: 'Fehlgeschlagen', dead: 'Dead-Letter', cancelled: 'Storniert',
};
const typeLabel: Record<string, string> = {
  review_request: 'Prüfauftrag → Grokbot', decision_ready: 'Freigabe → Lea', revise: 'Pflichtkorrektur → Lea',
  staff_answered: 'Mitarbeiterentscheidung → Lea', escalation_notify: 'Eskalation → Mitarbeiter', execute_check: 'Ausführungsprüfung → Lea',
};

export default function CsOrchestrationPage() {
  const [status, setStatus] = useState<CsSystemStatus | null>(null);
  const [stats, setStats] = useState<CsOrchStats>({});
  const [tasks, setTasks] = useState<CsBotTask[]>([]);
  const [conditions, setConditions] = useState<Array<{ approvalId: string; ticketId: string; createdAt: string; conditions: any[] }>>([]);
  const [email, setEmail] = useState<CsEmailAccountStatus | null>(null);
  const [emailTest, setEmailTest] = useState<CsEmailTestResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setError(null);
      const [st, sc, tk, cd, em] = await Promise.all([
        csApi.systemStatus(), csApi.orchestrationStats(), csApi.orchestrationTasks({}), csApi.orchestrationConditions(),
        csApi.emailAccountStatus().catch(() => null),
      ]);
      setStatus(st); setStats(sc); setTasks(tk); setConditions(cd); setEmail(em);
    } catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const act = async (key: string, fn: () => Promise<any>, ok: string) => {
    setBusy(key); setNotice(null); setError(null);
    try { await fn(); setNotice(ok); await load(); }
    catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setBusy(null); }
  };

  const auto = status?.autoOrchestration;
  const retried = tasks.filter((t) => t.attempts > 1).length;
  const inProgress = (stats.claimed ?? 0) + (stats.processing ?? 0);

  const webhookCard = (role: 'grokbot' | 'lea', title: string) => {
    const configured = auto?.webhookConfigured?.[role];
    const last = auto?.lastActivation?.[role];
    return (
      <Card>
        <CardBody>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 font-semibold text-[15px]"><Plug className="w-4 h-4" />{title}</div>
            <StatusPill tone={configured ? 'ok' : 'crit'}>{configured ? 'Webhook konfiguriert' : 'Nicht konfiguriert'}</StatusPill>
          </div>
          <div className="mt-2 text-[13px] text-[var(--text-secondary)]">Letzte automatische Aktivierung: <span className="text-[var(--text-primary)]">{dt(last)}</span></div>
          <div className="mt-3">
            <Button size="sm" variant="secondary" disabled={busy !== null || !configured}
              onClick={() => act(`test-${role}`, () => csApi.webhookConnectionTest(role), `Verbindungstest ${title}: gesendet.`)}>
              {busy === `test-${role}` ? 'Teste…' : 'Verbindung testen'}
            </Button>
          </div>
        </CardBody>
      </Card>
    );
  };

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 flex flex-col gap-4">
      <PageHeader eyebrow="KI-Kundenservice" title="Automatische Auftragssteuerung"
        subtitle="Webhook-Status, Betriebsart und die persistente Auftragswarteschlange von Lea und Grokbot. Keine Secrets oder vollständigen Webhook-Adressen."
        actions={<Button variant="secondary" size="sm" onClick={load} disabled={loading}><RefreshCw className="w-4 h-4" />Aktualisieren</Button>} />

      {error && <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>}
      {notice && <div className="rounded-xl border border-[rgb(var(--color-success))]/30 bg-[rgb(var(--color-success))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-success))]">{notice}</div>}

      {/* Betriebsart + Steuerung */}
      <Card>
        <CardBody>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <Workflow className="w-5 h-5" />
              <div>
                <div className="text-[13px] text-[var(--text-secondary)]">Betriebsart der Auftragssteuerung</div>
                <div className="mt-0.5">
                  <StatusPill tone={auto?.mode === 'live' ? 'ok' : auto?.mode === 'sandbox' ? 'info' : auto?.mode === 'simulated' ? 'warn' : 'neutral'}>
                    {auto?.mode === 'live' ? 'Live (echte Auslieferung)' : auto?.mode === 'sandbox' ? 'Sandbox (echte Aktivierung, nur simulierte Tickets)' : auto?.mode === 'simulated' ? 'Simuliert (nur intern)' : 'Inaktiv'}
                  </StatusPill>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-6 flex-wrap">
              <div className="flex items-center gap-2">
                <Toggle checked={!!auto?.simulatedAutomation}
                  onChange={(v) => act('sim', () => csApi.updateConfig({ simulatedAutomation: v }), v ? 'Simulierter Automatikmodus aktiviert.' : 'Simulierter Automatikmodus deaktiviert.')}
                  label="Simulierter Automatikmodus" />
                <span className="text-[13px]">Simuliert (nur Protokoll)</span>
              </div>
              <div className="flex items-center gap-2">
                <Toggle checked={!!auto?.sandboxAutomation}
                  onChange={(v) => act('sandbox', () => csApi.updateConfig({ sandboxAutomation: v }), v ? 'Sandbox aktiviert: echte Aktivierung, nur simulierte Tickets.' : 'Sandbox deaktiviert.')}
                  label="Sandbox-Modus" />
                <span className="text-[13px]">Sandbox (echte Aktivierung, simulierte Tickets)</span>
              </div>
              <div className="flex items-center gap-2">
                <Toggle checked={!!auto?.enabled}
                  onChange={(v) => act('live', () => csApi.updateConfig({ autoOrchestration: v }), v ? 'Live-Auftragssteuerung aktiviert: echte Aktivierung von Lea & Grokbot für alle Tickets.' : 'Live-Auftragssteuerung deaktiviert.')}
                  label="Live-Auftragssteuerung" />
                <span className="text-[13px] font-semibold">Live (echte Aktivierung, alle Tickets)</span>
              </div>
              <Button size="sm" variant="secondary" disabled={busy !== null}
                onClick={() => act('tick', () => csApi.orchestrationTick(), 'Tick ausgeführt (Leases, Erinnerungen, fällige Ausführungen, Tagesbericht).')}>
                <PlayCircle className="w-4 h-4" />{busy === 'tick' ? 'Läuft…' : 'Tick ausführen'}
              </Button>
            </div>
          </div>
          <div className="mt-3 text-[12.5px] text-[var(--text-secondary)] leading-relaxed">
            Echte externe Auslieferung (Live) ist <span className="font-semibold text-[var(--text-primary)]">{auto?.enabled ? 'AKTIV' : 'deaktiviert'}</span>.
            <span className="block mt-1"><b>Sandbox:</b> ruft die echten Bots per Webhook auf, aber nur außerhalb des Produktivbetriebs und ausschließlich für simulierte Tickets. <b>Simuliert:</b> protokolliert die Aktivierung nur, ohne Netzwerkaufruf. In allen Fällen bleiben Not-Aus und Einrichtungsmodus unberührt — die eigentliche Kundenaktion läuft immer durch die Freigabekontrolle und bleibt gesperrt.</span>
          </div>
        </CardBody>
      </Card>

      {/* Webhook-Status je Bot */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {webhookCard('grokbot', 'Grokbot')}
        {webhookCard('lea', 'Lea')}
      </div>

      {/* Outlook-Postfächer (Microsoft Graph) */}
      <Card>
        <CardBody>
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 font-semibold text-[15px]"><Mail className="w-4 h-4" />Outlook-Postfächer (Lea)</div>
            <div className="flex items-center gap-2">
              <StatusPill tone={email?.appConfigured ? 'ok' : 'crit'}>{email?.appConfigured ? 'Microsoft-Graph-App konfiguriert' : 'App nicht konfiguriert'}</StatusPill>
              <Button size="sm" variant="secondary" disabled={busy !== null || !email?.appConfigured || !(email?.accounts?.length)}
                onClick={() => act('email-test', async () => { const r = await csApi.emailAccountTest(); setEmailTest(r); }, 'Verbindungstest Postfächer abgeschlossen.')}>
                {busy === 'email-test' ? 'Teste…' : 'Verbindung testen'}
              </Button>
            </div>
          </div>
          <div className="mt-1 text-[12.5px] text-[var(--text-secondary)]">Nur-Lese-Test des Posteingang-Ordners (mail-geschützt). Es werden keine E-Mails abgerufen oder versendet. Zugangsdaten nur aus der Serverumgebung.</div>
          <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-2">
            {(email?.accounts ?? []).map((a) => {
              const res = emailTest?.results?.find((r) => r.mailbox === a.mailbox);
              return (
                <div key={a.mailbox} className="rounded-lg border border-[var(--border)] px-3 py-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[13px]">{a.mailbox}</span>
                    <StatusPill tone={a.purpose === 'marketing' ? 'warn' : 'info'}>{a.purpose === 'marketing' ? 'Marketing' : 'Kundenservice'}</StatusPill>
                  </div>
                  <div className="mt-1 flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)]">
                    <StatusPill tone={a.inboundEnabled ? 'ok' : 'neutral'}>{a.inboundEnabled ? 'Abruf aktiv' : 'Abruf aus'}</StatusPill>
                    {res && <StatusPill tone={res.ok ? 'ok' : 'crit'}>{res.ok ? 'Verbindung OK' : `Fehler: ${res.reason ?? res.error ?? 'unbekannt'}`}</StatusPill>}
                  </div>
                </div>
              );
            })}
            {!(email?.accounts?.length) && <div className="text-[13px] text-[var(--text-secondary)]">Noch kein Postfach konfiguriert.</div>}
          </div>
        </CardBody>
      </Card>

      {/* Warteschlangen-Kennzahlen */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        <KpiTile label="Wartend" value={stats.queued ?? 0} />
        <KpiTile label="In Bearbeitung" value={inProgress} />
        <KpiTile label="Erfolgreich" value={stats.done ?? 0} />
        <KpiTile label="Fehlgeschlagen" value={stats.failed ?? 0} trend={(stats.failed ?? 0) > 0 ? 'down' : 'flat'} />
        <KpiTile label="Wiederholungen" value={retried} />
        <KpiTile label="Dead-Letter" value={stats.dead ?? 0} trend={(stats.dead ?? 0) > 0 ? 'down' : 'flat'} />
      </div>

      {/* Auftragsliste */}
      <Card>
        <CardBody>
          <div className="font-semibold text-[15px] mb-3">Aufträge</div>
          {tasks.length === 0 ? (
            <EmptyState title="Keine Aufträge" description="Aktuell befinden sich keine Aufträge in der Warteschlange." />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[13px] [font-variant-numeric:tabular-nums]">
                <thead>
                  <tr className="text-left text-[var(--text-secondary)] border-b border-[var(--border-color)]">
                    <th className="py-2 pr-3">Typ</th><th className="py-2 pr-3">Ziel</th><th className="py-2 pr-3">Status</th>
                    <th className="py-2 pr-3">Versuche</th><th className="py-2 pr-3">Lease bis</th><th className="py-2 pr-3">Letzter Fehler</th><th className="py-2 pr-3">Erstellt</th>
                  </tr>
                </thead>
                <tbody>
                  {tasks.map((t) => (
                    <tr key={t.id} className="border-b border-[var(--border-color)]/60">
                      <td className="py-2 pr-3">{typeLabel[t.type] ?? t.type}</td>
                      <td className="py-2 pr-3">{t.targetRole}</td>
                      <td className="py-2 pr-3"><StatusPill tone={statusTone(t.status)}>{statusLabel[t.status] ?? t.status}</StatusPill></td>
                      <td className="py-2 pr-3">{t.attempts}/{t.maxAttempts}</td>
                      <td className="py-2 pr-3">{dt(t.leaseExpiresAt)}</td>
                      <td className="py-2 pr-3 max-w-[220px] truncate text-[rgb(var(--color-error))]" title={t.lastError ?? ''}>{t.lastError ?? '—'}</td>
                      <td className="py-2 pr-3">{dt(t.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardBody>
      </Card>

      {/* Strukturierte Freigabebedingungen */}
      <Card>
        <CardBody>
          <div className="font-semibold text-[15px] mb-3">Strukturierte Freigabebedingungen</div>
          {conditions.length === 0 ? (
            <EmptyState title="Keine offenen Bedingungen" description="Es gibt keine gültigen Freigaben mit strukturierten Pflichtbedingungen." />
          ) : (
            <div className="flex flex-col gap-3">
              {conditions.map((c) => (
                <div key={c.approvalId} className="rounded-xl border border-[var(--border-color)] p-3">
                  <div className="text-[12.5px] text-[var(--text-secondary)]">Freigabe {c.approvalId.slice(0, 8)} · Ticket {c.ticketId.slice(0, 8)} · {dt(c.createdAt)}</div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {c.conditions.map((cond: any, i: number) => (
                      <StatusPill key={i} tone={cond.type === 'manual_check' ? (cond.fulfilled ? 'ok' : 'warn') : 'info'}>
                        {(cond.label ?? cond.type)}{cond.type === 'manual_check' ? (cond.fulfilled ? ' ✓ bestätigt' : ' – offen') : ' · serverseitig geprüft'}
                      </StatusPill>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
