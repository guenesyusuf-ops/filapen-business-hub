'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ShieldAlert, Activity, AlertTriangle, Bot, PlayCircle } from 'lucide-react';
import { PageHeader, Card, CardBody, StatusPill, Select } from '@/components/ds';
import { csApi, CsDashboard, CS_MODE_LABELS, CsMode } from '@/lib/customer-service';

const MODE_TONE: Record<CsMode, 'ok' | 'warn' | 'neutral'> = { setup: 'neutral', test: 'warn', production: 'ok' };

function ageLabel(min: number | null | undefined): string {
  if (min == null) return '—';
  if (min < 60) return `${min} min`;
  if (min < 1440) return `${Math.floor(min / 60)} h ${min % 60} min`;
  const d = Math.floor(min / 1440);
  return `${d} ${d === 1 ? 'Tag' : 'Tage'}`;
}

function Tile({ label, value, tone, onClick }: { label: string; value: number | string; tone?: 'default' | 'warn' | 'crit' | 'ok'; onClick?: () => void }) {
  const color = tone === 'crit' ? 'text-[rgb(var(--color-error))]' : tone === 'warn' ? 'text-[rgb(var(--color-warning))]' : tone === 'ok' ? 'text-[rgb(var(--color-success))]' : 'text-[var(--text-primary)]';
  return (
    <button
      onClick={onClick}
      disabled={!onClick}
      className={`text-left rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)] p-4 ${onClick ? 'hover:shadow-md transition-shadow cursor-pointer' : 'cursor-default'}`}
    >
      <div className={`text-[26px] font-semibold tabular-nums ${color}`}>{value}</div>
      <div className="text-[12px] text-[var(--text-secondary)] mt-1">{label}</div>
    </button>
  );
}

export default function CsDashboardPage() {
  const router = useRouter();
  const [data, setData] = useState<CsDashboard | null>(null);
  const [range, setRange] = useState('today');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      setError(null);
      const since = range === 'today' ? undefined : new Date(Date.now() - Number(range) * 86400000).toISOString();
      setData(await csApi.dashboard(since));
    } catch (e: any) {
      setError(e.message ?? 'Fehler beim Laden');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [range]);

  const m = data?.metrics;
  const go = (status: string) => router.push(`/customer-service/tickets?status=${status}`);

  // LIVE = Produktivbetrieb + Live-Orchestrierung AN + Not-Aus AUS. Ein Klick setzt die bestehenden
  // Schalter (autoOrchestration an, Not-Aus aus) und stößt einmalig die Übergabe offener Tickets an
  // Lea an (orchestration/tick → activateNewTickets). STOP aktiviert den bestehenden Not-Aus.
  const isLive = !!data && data.mode === 'production' && !data.killSwitch && !!data.autoOrchestration;
  const goLive = async () => {
    if (typeof window !== 'undefined' && !window.confirm('KI-Kundenservice LIVE schalten?\n\nLea & Grokbot werden automatisch aktiviert; freigegebene Antworten werden gemäß deinen Einstellungen REAL versendet. Not-Aus wird deaktiviert.')) return;
    setBusy('live'); setError(null);
    try {
      await csApi.updateConfig({ autoOrchestration: true });
      await csApi.setKillSwitch(false);
      await csApi.orchestrationTick().catch(() => undefined); // offene Tickets sofort an Lea übergeben
      await load();
    } catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setBusy(null); }
  };
  const stop = async () => {
    setBusy('stop'); setError(null);
    try { await csApi.setKillSwitch(true); await load(); }
    catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setBusy(null); }
  };

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 flex flex-col gap-5">
      {/* Zentraler LIVE/STOP-Schalter — oben, gut sichtbar */}
      {data && (
        <div className={`rounded-2xl border px-5 py-4 flex items-center justify-between gap-4 flex-wrap ${isLive ? 'border-[rgb(var(--color-success))]/40 bg-[rgb(var(--color-success))]/10' : 'border-[var(--border-color)] bg-[var(--card-bg)]'}`}>
          <div className="flex items-center gap-3">
            {isLive ? (
              <>
                <span className="relative flex h-3.5 w-3.5"><span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[rgb(var(--color-success))] opacity-60" /><span className="relative inline-flex rounded-full h-3.5 w-3.5 bg-[rgb(var(--color-success))]" /></span>
                <div>
                  <div className="text-[20px] font-bold text-[rgb(var(--color-success))] leading-tight">LIVE — Kundenservice aktiv</div>
                  <div className="text-[12.5px] text-[var(--text-secondary)]">Scheduler, E-Mail-Abruf, Warteschlange, Lea &amp; Grokbot und Ausführung nach Grokbots Freigabe laufen automatisch.</div>
                </div>
              </>
            ) : (
              <div>
                <div className="text-[18px] font-bold text-[var(--text-primary)] leading-tight">Kundenservice gestoppt</div>
                <div className="text-[12.5px] text-[var(--text-secondary)]">
                  {data.killSwitch ? 'Not-Aus aktiv — keine externen Aktionen. ' : ''}
                  {data.mode !== 'production' ? `Betriebsmodus: ${data.mode} (für Live „production" nötig). ` : ''}
                  Mit „LIVE starten" läuft alles gemäß deinen Einstellungen automatisch an.
                </div>
              </div>
            )}
          </div>
          {isLive ? (
            <button onClick={stop} disabled={busy !== null}
              className="inline-flex items-center gap-2 rounded-xl px-5 py-3 text-[15px] font-bold text-white bg-[rgb(var(--color-error))] hover:opacity-90 disabled:opacity-50">
              <ShieldAlert size={18} />{busy === 'stop' ? 'Stoppe…' : 'STOP (Not-Aus)'}
            </button>
          ) : (
            <button onClick={goLive} disabled={busy !== null}
              className="inline-flex items-center gap-2 rounded-xl px-6 py-3 text-[16px] font-bold text-white bg-[rgb(var(--color-success))] hover:opacity-90 disabled:opacity-50">
              <PlayCircle size={20} />{busy === 'live' ? 'Starte…' : 'LIVE starten'}
            </button>
          )}
        </div>
      )}

      <PageHeader
        eyebrow="KI-Kundenservice"
        title="Dashboard"
        subtitle="Zentrale Leitstelle für Lea (Service) und Grokbot (Qualitätskontrolle). Nur echte Backend-Daten."
        actions={
          <Select value={range} onChange={(e) => setRange(e.target.value)} className="w-40">
            <option value="today">Heute</option>
            <option value="7">7 Tage</option>
            <option value="30">30 Tage</option>
          </Select>
        }
      />

      {error && <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>}

      {/* Betriebsmodus + Not-Aus */}
      {data && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)] px-4 py-3">
          <span className="text-[13px] text-[var(--text-secondary)]">Betriebsmodus:</span>
          <StatusPill tone={MODE_TONE[data.mode]}>{CS_MODE_LABELS[data.mode]}</StatusPill>
          {data.mode !== 'production' && <span className="text-[12px] text-[var(--text-tertiary)]">keine externen Aktionen</span>}
          <span className="mx-1 h-5 w-px bg-[var(--border-color)]" />
          <span className="text-[13px] text-[var(--text-secondary)]">Not-Aus:</span>
          {data.killSwitch ? (
            <StatusPill tone="crit"><ShieldAlert size={12} className="inline mr-1" />AKTIV — alles gestoppt</StatusPill>
          ) : (
            <StatusPill tone="ok">bereit</StatusPill>
          )}
        </div>
      )}

      {loading || !m ? (
        <p className="text-[14px] text-[var(--text-tertiary)]">Lädt …</p>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Tile label="Eingegangen (Zeitraum)" value={m.incomingToday} />
            <Tile label="Offene Tickets" value={m.open} onClick={() => go('')} />
            <Tile label="Abgeschlossen" value={m.resolved} tone="ok" onClick={() => go('resolved')} />
            <Tile label="Versendete Antworten" value={m.sent ?? 0} tone="ok" onClick={() => go('sent')} />
            <Tile label="Wartet auf Grokbot" value={m.waitingForGrokbot} tone={m.waitingForGrokbot ? 'warn' : 'default'} onClick={() => go('waiting_for_review')} />
            <Tile label="Wartet auf Yusuf" value={m.waitingForYusuf} onClick={() => go('waiting_for_yusuf')} />
            <Tile label="Wartet auf Kris" value={m.waitingForKris} onClick={() => go('waiting_for_kris')} />
            <Tile label="Abgelehnte Entwürfe" value={m.revisionTickets} tone={m.revisionTickets ? 'warn' : 'default'} onClick={() => go('revision_required')} />
            <Tile label="Freigegebene Antworten" value={m.approvedResponses} tone="ok" />
            <Tile label="Offene Mitarbeiteranfragen" value={m.openStaffRequests ?? m.overdueStaffRequests} tone={(m.openStaffRequests ?? m.overdueStaffRequests) ? 'warn' : 'default'} onClick={() => router.push('/customer-service/staff-requests')} />
            <Tile label="Überfällige Wiedervorlagen" value={m.overdueStaffRequests} tone={m.overdueStaffRequests ? 'crit' : 'default'} onClick={() => router.push('/customer-service/followups')} />
            <Tile label="Blockierte Aktionen" value={m.blockedActions} tone={m.blockedActions ? 'crit' : 'default'} onClick={() => go('blocked')} />
            <Tile label="Technische Fehler" value={m.technicalErrors} tone={m.technicalErrors ? 'crit' : 'default'} />
          </div>

          {/* E-Mail-Rückstand (Transparenz) */}
          {data.backlog && (
            <Card>
              <CardBody>
                <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
                  <div className="flex items-center gap-2"><Activity size={16} className="text-[var(--text-tertiary)]" /><span className="font-semibold text-[var(--text-primary)]">E-Mail-Rückstand</span></div>
                  <StatusPill tone={data.backlogEnabled ? 'ok' : 'neutral'}>{data.backlogEnabled ? 'Rückstandsverarbeitung aktiv' : 'Rückstandsverarbeitung aus'}</StatusPill>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                  <Tile label="Offen / unbeantwortet" value={data.backlog.openUnanswered} tone={data.backlog.openUnanswered ? 'warn' : 'default'} onClick={() => go('')} />
                  <Tile label="Zusammengefasste Mehrfachanfragen" value={data.backlog.multiRequestCases} />
                  <Tile label="Bereits bearbeitet" value={data.backlog.processed} tone="ok" />
                  <Tile label="Verbleibender Rückstand" value={data.backlog.remainingBacklog} tone={data.backlog.remainingBacklog ? 'warn' : 'ok'} />
                  <Tile label={`Älteste offene Anfrage${data.backlog.oldestOpenTicketNo ? ' (' + data.backlog.oldestOpenTicketNo + ')' : ''}`} value={ageLabel(data.backlog.oldestOpenAgeMinutes)} tone={(data.backlog.oldestOpenAgeMinutes ?? 0) > 1440 ? 'crit' : 'default'} />
                </div>
              </CardBody>
            </Card>
          )}

          {/* Bot-Status */}
          <Card>
            <CardBody>
              <div className="flex items-center gap-2 mb-3"><Bot size={16} className="text-[var(--text-tertiary)]" /><span className="font-semibold text-[var(--text-primary)]">Bot-Verbindungen</span></div>
              {data.bots.length === 0 ? (
                <p className="text-[13px] text-[var(--text-tertiary)]">Noch keine CS-Bot-Zugänge angelegt. Unter „Einstellungen" erstellen.</p>
              ) : (
                <div className="flex flex-col divide-y divide-[var(--border-color)]">
                  {data.bots.map((b) => (
                    <div key={b.name} className="flex items-center gap-3 py-2 text-[13px]">
                      <span className="font-medium text-[var(--text-primary)] w-40 truncate">{b.name}</span>
                      <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-secondary)]">{b.botRole}</span>
                      {b.active && !b.revokedAt ? <StatusPill tone="ok">aktiv</StatusPill> : <StatusPill tone="crit">widerrufen</StatusPill>}
                      <span className="text-[var(--text-secondary)] inline-flex items-center gap-1"><Activity size={13} />{b.requestCount} Zugriffe</span>
                      <span className="text-[var(--text-tertiary)] ml-auto">{b.lastUsedAt ? `letzter Zugriff ${new Date(b.lastUsedAt).toLocaleString('de-DE')}` : 'noch nie genutzt'}</span>
                    </div>
                  ))}
                </div>
              )}
            </CardBody>
          </Card>

          {(m.technicalErrors > 0 || m.blockedActions > 0) && (
            <div className="rounded-xl border border-[rgb(var(--color-warning))]/30 bg-[rgb(var(--color-warning))]/10 px-4 py-3 text-[13px] text-[rgb(var(--color-warning))] inline-flex items-center gap-2">
              <AlertTriangle size={15} /> {m.blockedActions} blockierte Aktion(en), {m.technicalErrors} technische Fehler — Details unter Tickets/Bot-Aktivitäten.
            </div>
          )}
        </>
      )}
    </div>
  );
}
