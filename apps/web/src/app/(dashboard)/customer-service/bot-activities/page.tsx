'use client';

import { useCallback, useEffect, useState } from 'react';
import { Bot, Activity, ArrowRight, ShieldCheck, ShieldAlert, Play } from 'lucide-react';
import { PageHeader, Card, CardBody, StatusPill, Select, Input, EmptyState } from '@/components/ds';
import { csApi, CsAuditEntry, CsBotCredential, CsBotMetric, CsMetrics } from '@/lib/customer-service';

const dt = (d: string | null) => (d ? new Date(d).toLocaleString('de-DE') : '—');
const tone = (a: string) => (a.includes('blocked') || a.includes('error') ? 'crit' : a.includes('approval') ? 'ok' : a.includes('draft') ? 'info' : 'neutral');
const availTone = (a: string) => (a === 'gesperrt' ? 'crit' : a === 'aktiv' ? 'ok' : 'neutral');

function BotOverview({ name, m, onResume }: { name: string; m: CsBotMetric; onResume: () => void }) {
  const Stat = ({ label, value }: { label: string; value: React.ReactNode }) => (
    <div className="flex flex-col"><span className="text-[11px] text-[var(--text-tertiary)]">{label}</span><span className="text-[14px] font-semibold text-[var(--text-primary)] tabular-nums">{value}</span></div>
  );
  return (
    <Card><CardBody>
      <div className="flex items-center gap-2 mb-3">
        <Bot size={16} className="text-primary-600" />
        <span className="font-semibold text-[var(--text-primary)]">{name}</span>
        <StatusPill tone={availTone(m.availability) as any}>{m.availability}</StatusPill>
        {m.costGuard.suppressed
          ? <span className="inline-flex items-center gap-1 text-[11px] text-[rgb(var(--color-error))]"><ShieldAlert size={12} />Kostenschutz aktiv</span>
          : <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-tertiary)]"><ShieldCheck size={12} />Überwachung</span>}
      </div>
      <div className="grid grid-cols-3 gap-x-4 gap-y-3">
        <Stat label="Aktivierungen (1h)" value={m.activationsLastHour} />
        <Stat label="Aktivierungen (heute)" value={m.activationsToday} />
        <Stat label="Fehlgeschlagen (heute)" value={m.failedActivationsToday} />
        <Stat label="Übernommen (heute)" value={m.claimsToday} />
        <Stat label="Abgeschlossen (heute)" value={m.completedToday} />
        <Stat label="Ø Aufträge/Lauf" value={m.avgTasksPerRun ?? '—'} />
        <Stat label="Fällig jetzt" value={m.dueNow} />
        <Stat label="In Bearbeitung" value={m.inflight} />
        <Stat label="Serie ohne Übernahme" value={m.noClaimStreak} />
      </div>
      <div className="mt-3 pt-3 border-t border-[var(--border-color)] grid grid-cols-2 gap-x-4 gap-y-1 text-[12px] text-[var(--text-secondary)]">
        <span>Letzte Übernahme: {dt(m.lastClaimAt)}</span>
        <span>Letzter Abschluss: {dt(m.lastDoneAt)}</span>
      </div>
      {m.costGuard.suppressed && (
        <div className="mt-3 rounded-lg border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-3 py-2 text-[12px] text-[var(--text-primary)] flex items-center justify-between gap-2">
          <span>{m.costGuard.reason ?? 'Weckrufe vorübergehend ausgesetzt'} · nächster Versuch: {dt(m.costGuard.nextAttemptAt)}</span>
          <button onClick={onResume} className="inline-flex items-center gap-1 rounded-md bg-primary-600 text-white px-2 py-1 text-[12px] hover:bg-primary-700"><Play size={12} />Jetzt aktivieren</button>
        </div>
      )}
    </CardBody></Card>
  );
}

export default function CsBotActivitiesPage() {
  const [log, setLog] = useState<CsAuditEntry[]>([]);
  const [bots, setBots] = useState<CsBotCredential[]>([]);
  const [metrics, setMetrics] = useState<CsMetrics | null>(null);
  const [actor, setActor] = useState('');
  const [action, setAction] = useState('');
  const [ticket, setTicket] = useState('');
  const [tq, setTq] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setError(null);
      const [l, b, m] = await Promise.all([
        csApi.listAudit({ actorType: 'bot', actorName: actor || undefined, action: action || undefined, ticketId: ticket || undefined }),
        csApi.listBotCredentials(),
        csApi.botMetrics().catch(() => null),
      ]);
      setLog(l); setBots(b); setMetrics(m);
    } catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setLoading(false); }
  }, [actor, action, ticket]);
  useEffect(() => { load(); }, [load]);

  const resume = useCallback(async (role: 'lea' | 'grokbot') => {
    try { await csApi.resumeCostGuard(role); await load(); } catch (e: any) { setError(e.message ?? 'Fehler'); }
  }, [load]);

  return (
    <div className="max-w-5xl mx-auto px-4 py-6 flex flex-col gap-4">
      <PageHeader eyebrow="KI-Kundenservice" title="Bot-Aktivitäten" subtitle="API-Zugriffe, Entwürfe, Prüfentscheidungen, Fehler und blockierte Aktionen von Lea und Grokbot." />
      {error && <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>}

      {/* §3: KI-Aktivitätsübersicht je Bot + Kostenschutz-Status (nur messbare Werte, keine Token-/Dollarschätzung) */}
      {metrics && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <BotOverview name="Lea" m={metrics.bots.lea} onResume={() => resume('lea')} />
          <BotOverview name="Grokbot" m={metrics.bots.grokbot} onResume={() => resume('grokbot')} />
        </div>
      )}

      {/* Bot-Kacheln */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {bots.length === 0 ? (
          <p className="text-[13px] text-[var(--text-tertiary)] md:col-span-2">Noch keine CS-Bot-Zugänge angelegt.</p>
        ) : bots.map((b) => (
          <Card key={b.id}><CardBody>
            <div className="flex items-center gap-2"><Bot size={16} className="text-primary-600" /><span className="font-semibold text-[var(--text-primary)]">{b.name}</span><span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-secondary)]">{b.botRole}</span>{b.status === 'active' ? <StatusPill tone="ok">aktiv</StatusPill> : <StatusPill tone="crit">{b.status}</StatusPill>}</div>
            <div className="text-[12px] text-[var(--text-secondary)] mt-2 flex items-center gap-3">
              <span className="inline-flex items-center gap-1"><Activity size={12} />{b.requestCount} API-Zugriffe</span>
              <span>letzter: {b.lastUsedAt ? dt(b.lastUsedAt) : 'nie'}</span>
            </div>
            {b.lastError && <div className="text-[12px] text-[rgb(var(--color-error))] mt-1">letzter Fehler: {b.lastError}</div>}
          </CardBody></Card>
        ))}
      </div>

      {/* Filter */}
      <div className="flex flex-wrap gap-2">
        <Select value={actor} onChange={(e) => setActor(e.target.value)} className="w-48"><option value="">Alle Bots</option>{bots.map((b) => <option key={b.id} value={b.name}>{b.name}</option>)}</Select>
        <Select value={action} onChange={(e) => setAction(e.target.value)} className="w-52"><option value="">Alle Aktivitäten</option><option value="ticket">Tickets</option><option value="draft">Entwürfe</option><option value="approval">Prüfungen</option><option value="execution">Aktionen</option><option value="blocked">Blockiert</option><option value="suggestion">Vorschläge</option><option value="report">Berichte</option></Select>
        <form onSubmit={(e) => { e.preventDefault(); setTicket(tq.trim()); }}><Input value={tq} onChange={(e) => setTq(e.target.value)} placeholder="Ticket-ID …" className="w-48" /></form>
      </div>

      {/* Log */}
      {loading ? <p className="text-[13px] text-[var(--text-tertiary)]">Lädt …</p> : log.length === 0 ? (
        <EmptyState icon={<Activity size={28} />} title="Keine Aktivitäten" description="Keine Bot-Aktivitäten in diesem Filter." />
      ) : (
        <div className="flex flex-col divide-y divide-[var(--border-color)] rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)]">
          {log.map((e) => (
            <div key={e.id} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
              <StatusPill tone={tone(e.action) as any}>{e.action}</StatusPill>
              <span className="text-[var(--text-primary)] min-w-0 flex-1 truncate">{e.summary ?? '—'}</span>
              <span className="text-[12px] text-[var(--text-tertiary)]">{e.actorName ?? 'Bot'}</span>
              <span className="text-[12px] text-[var(--text-tertiary)]">{dt(e.createdAt)}</span>
              {e.ticketId && <a href={`/customer-service/tickets/${e.ticketId}`} className="text-primary-600 hover:underline inline-flex items-center gap-1 text-[12px]"><ArrowRight size={12} /></a>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
