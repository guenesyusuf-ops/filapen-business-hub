'use client';

import { useCallback, useEffect, useState } from 'react';
import { Users2, ArrowRight, Forward } from 'lucide-react';
import { PageHeader, Card, CardBody, StatusPill, Select, Button, Textarea, EmptyState, buttonClass } from '@/components/ds';
import { useAuthStore } from '@/stores/auth';
import { csApi, CsStaffRequest, CsFollowup } from '@/lib/customer-service';

const ASSIGNEES: Array<{ key: string; label: string }> = [{ key: 'kris', label: 'Kris' }, { key: 'yusuf', label: 'Geschäftsführung' }, { key: 'lager', label: 'Lager' }];

const URG_TONE: Record<string, 'crit' | 'warn' | 'neutral'> = { urgent: 'crit', high: 'warn', normal: 'neutral', low: 'neutral' };
const dt = (d: string | null) => (d ? new Date(d).toLocaleString('de-DE') : '—');

export default function CsStaffRequestsPage() {
  const user = useAuthStore((s) => s.user);
  const canWrite = user?.role !== 'viewer';
  const [items, setItems] = useState<CsStaffRequest[]>([]);
  const [followups, setFollowups] = useState<CsFollowup[]>([]);
  const [assignee, setAssignee] = useState('');
  const [status, setStatus] = useState('open');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setError(null);
      const [sr, fu] = await Promise.all([csApi.listStaffRequests({ assignee: assignee || undefined, status: status || undefined }), csApi.listFollowups('pending')]);
      setItems(sr); setFollowups(fu);
    } catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setLoading(false); }
  }, [assignee, status]);
  useEffect(() => { load(); }, [load]);

  const nextFollowup = (srId: string) => followups.find((f) => f.staffRequestId === srId)?.dueAt;

  const answer = async (id: string) => {
    const txt = (answers[id] ?? '').trim();
    if (!txt) return;
    setBusy(id);
    try { await csApi.answerStaffRequest(id, txt); setAnswers((a) => ({ ...a, [id]: '' })); await load(); }
    catch (e: any) { setError(e.message ?? 'Antwort fehlgeschlagen'); } finally { setBusy(null); }
  };
  const reassign = async (id: string, to: string) => {
    setBusy(id);
    try { await csApi.reassignStaffRequest(id, to); await load(); }
    catch (e: any) { setError(e.message ?? 'Weiterleitung fehlgeschlagen'); } finally { setBusy(null); }
  };

  return (
    <div className="max-w-5xl mx-auto px-4 py-6 flex flex-col gap-4">
      <PageHeader eyebrow="KI-Kundenservice" title="Mitarbeiteranfragen" subtitle="Eskalationen an Yusuf und Kris. Antworten werden dem Ticket zugeordnet und stoppen die Wiedervorlage." />
      {error && <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>}

      <div className="flex flex-wrap gap-2">
        <Select value={assignee} onChange={(e) => setAssignee(e.target.value)} className="w-44"><option value="">Alle Zuständigen</option><option value="yusuf">Yusuf</option><option value="kris">Kris</option><option value="lager">Lager</option></Select>
        <Select value={status} onChange={(e) => setStatus(e.target.value)} className="w-44"><option value="open">Offen</option><option value="answered">Beantwortet</option><option value="obsolete">Überholt</option><option value="">Alle</option></Select>
      </div>

      {loading ? <p className="text-[13px] text-[var(--text-tertiary)]">Lädt …</p> : items.length === 0 ? (
        <EmptyState icon={<Users2 size={28} />} title="Keine Anfragen" description="Keine Mitarbeiteranfragen in diesem Filter." />
      ) : (
        <div className="flex flex-col gap-3">
          {items.map((s) => (
            <Card key={s.id}>
              <CardBody>
                <div className="flex items-center gap-2 flex-wrap">
                  <StatusPill tone={s.status === 'answered' ? 'ok' : s.status === 'obsolete' ? 'neutral' : 'warn'}>{s.status === 'answered' ? 'Beantwortet' : s.status === 'obsolete' ? 'Überholt' : 'Offen'}</StatusPill>
                  <span className="text-[13px] font-medium text-[var(--text-primary)]">→ {s.assignee}</span>
                  <StatusPill tone={URG_TONE[s.urgency] ?? 'neutral'}>{s.urgency}</StatusPill>
                  {s.reason && <span className="text-[13px] text-[var(--text-secondary)]">· {s.reason}</span>}
                  {/* Nur Arbeitsaufträge lösen eine interne E-Mail aus; sonst reine Hub-Aufgabe (Prio 1). */}
                  {s.notifyByEmail ? (s.notifiedAt ? <StatusPill tone="ok">E-Mail gesendet {dt(s.notifiedAt)}</StatusPill> : <StatusPill tone="warn">E-Mail ausstehend</StatusPill>) : <StatusPill tone="neutral">nur Hub-Aufgabe</StatusPill>}
                  <a href={`/customer-service/tickets/${s.ticketId}`} className="text-[12px] text-primary-600 hover:underline ml-auto inline-flex items-center gap-1">Ticket <ArrowRight size={12} /></a>
                </div>
                {/* Kurze, verständliche Zusammenfassung (Prio 4) */}
                {s.brief && (s.brief.customerWants || s.brief.decision || s.brief.deadline || s.brief.order || s.brief.history) && (
                  <div className="mt-2 rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)]/30 p-2 flex flex-col gap-0.5 text-[12px]">
                    {s.brief.customerWants && <div><span className="text-[var(--text-tertiary)]">Kunde möchte: </span><span className="text-[var(--text-primary)]">{s.brief.customerWants}</span></div>}
                    {s.brief.history && <div><span className="text-[var(--text-tertiary)]">Bisher: </span><span className="text-[var(--text-primary)]">{s.brief.history}</span></div>}
                    {s.brief.decision && <div><span className="text-[var(--text-tertiary)]">Zu entscheiden/erledigen: </span><span className="text-[var(--text-primary)]">{s.brief.decision}</span></div>}
                    {s.brief.deadline && <div><span className="text-[var(--text-tertiary)]">Frist: </span><span className="text-[var(--text-primary)]">{s.brief.deadline}</span></div>}
                    {s.brief.order && <div><span className="text-[var(--text-tertiary)]">Bestellung/Produkt: </span><span className="text-[var(--text-primary)]">{s.brief.order}</span></div>}
                  </div>
                )}
                {s.summary && <p className="text-[13px] text-[var(--text-secondary)] mt-2">{s.summary}</p>}
                {s.question && <p className="text-[13px] text-[var(--text-primary)] mt-1"><span className="text-[var(--text-tertiary)]">Rückfrage: </span>{s.question}</p>}
                <div className="text-[12px] text-[var(--text-tertiary)] mt-2">
                  erstellt {dt(s.createdAt)}
                  {s.status === 'open' && nextFollowup(s.id) && ` · nächste Wiedervorlage ${dt(nextFollowup(s.id)!)}`}
                  {s.status === 'answered' && ` · beantwortet von ${s.answeredBy ?? '—'} am ${dt(s.answeredAt)}`}
                </div>
                {s.answer && <div className="text-[13px] text-[var(--text-secondary)] mt-1 rounded-lg bg-[var(--bg-secondary)]/40 p-2">Antwort: {s.answer}</div>}
                {s.status === 'open' && canWrite && (
                  <div className="flex flex-col gap-2 mt-3">
                    <div className="flex items-center gap-2 flex-wrap text-[12px]">
                      <span className="text-[var(--text-tertiary)] inline-flex items-center gap-1"><Forward size={12} />Weiterleiten:</span>
                      {ASSIGNEES.filter((as) => as.key !== s.assignee).map((as) => (
                        <button key={as.key} disabled={busy === s.id} onClick={() => reassign(s.id, as.key)} className={buttonClass('ghost', 'sm')}>{as.label}</button>
                      ))}
                    </div>
                    <Textarea rows={2} value={answers[s.id] ?? ''} onChange={(e) => setAnswers((a) => ({ ...a, [s.id]: e.target.value }))} placeholder="Antwort an den Kundenservice …" />
                    <Button variant="primary" size="sm" loading={busy === s.id} onClick={() => answer(s.id)} className="w-fit">Antwort senden</Button>
                  </div>
                )}
              </CardBody>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
