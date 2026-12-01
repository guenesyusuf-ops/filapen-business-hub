'use client';

import { useEffect, useState } from 'react';
import { CheckCircle2, AlertTriangle, ShieldAlert } from 'lucide-react';
import { PageHeader, Card, CardBody, StatusPill, EmptyState, buttonClass } from '@/components/ds';
import { csApi, CsTicket, CsTicketDetail, CS_STATUS_LABELS, CsTicketStatus } from '@/lib/customer-service';

const QUEUE: CsTicketStatus[] = ['waiting_for_review', 'revision_required', 'approved', 'waiting_for_send', 'blocked'];
const DEC_TONE: Record<string, 'ok' | 'warn' | 'crit' | 'neutral'> = { approved: 'ok', revision_required: 'warn', escalate_kris: 'warn', escalate_yusuf: 'warn', blocked: 'crit' };
const dt = (d: string | null) => (d ? new Date(d).toLocaleString('de-DE') : '—');

export default function CsApprovalsPage() {
  const [tickets, setTickets] = useState<CsTicket[]>([]);
  const [sel, setSel] = useState<string | null>(null);
  const [detail, setDetail] = useState<CsTicketDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reloadDetail = () => { if (sel) csApi.getTicket(sel).then(setDetail).catch((e) => setError(e.message)); };
  const releaseHuman = async (id: string) => {
    setBusy(true); setError(null);
    try { await csApi.humanReleaseApproval(id); reloadDetail(); }
    catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setBusy(false); }
  };

  useEffect(() => {
    (async () => {
      try {
        const all = await Promise.all(QUEUE.map((s) => csApi.listTickets({ status: s })));
        const merged = ([] as CsTicket[]).concat(...all).sort((a, b) => +new Date(b.updatedAt) - +new Date(a.updatedAt));
        setTickets(merged);
        if (merged[0]) setSel(merged[0].id);
      } catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setLoading(false); }
    })();
  }, []);

  useEffect(() => {
    if (!sel) { setDetail(null); return; }
    csApi.getTicket(sel).then(setDetail).catch((e) => setError(e.message));
  }, [sel]);

  const latestDraft = detail?.drafts?.filter((d) => d.status !== 'superseded').slice(-1)[0] ?? detail?.drafts?.slice(-1)[0];
  const latestApproval = detail?.approvals?.[0];
  const lastCustomerMsg = detail?.messages?.filter((m) => m.direction === 'inbound').slice(-1)[0];
  const lastBlocked = detail?.executions?.find((x) => x.status === 'blocked');

  return (
    <div className="max-w-7xl mx-auto px-4 py-6 flex flex-col gap-4">
      <PageHeader eyebrow="KI-Kundenservice" title="Antwortfreigaben" subtitle="Monitoring der Grokbot-Prüfungen. Freigaben erfolgen serverseitig über die Bot-API — diese Ansicht umgeht die Freigabelogik nicht." />
      {error && <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>}

      <div className="grid grid-cols-1 lg:grid-cols-[300px_1fr] gap-4">
        {/* Queue */}
        <div className="flex flex-col gap-2">
          {loading ? <p className="text-[13px] text-[var(--text-tertiary)]">Lädt …</p> : tickets.length === 0 ? (
            <EmptyState icon={<CheckCircle2 size={24} />} title="Nichts offen" description="Keine Entwürfe in Prüfung." />
          ) : tickets.map((t) => (
            <button key={t.id} onClick={() => setSel(t.id)} className={`text-left rounded-xl border p-3 transition-colors ${sel === t.id ? 'border-primary-500 bg-primary-500/5' : 'border-[var(--border-color)] bg-[var(--card-bg)] hover:bg-[var(--bg-secondary)]/40'}`}>
              <div className="flex items-center gap-2"><span className="font-mono text-[11px] text-[var(--text-tertiary)]">{t.ticketNo}</span><StatusPill tone={t.status === 'blocked' ? 'crit' : t.status === 'approved' ? 'ok' : 'warn'}>{CS_STATUS_LABELS[t.status]}</StatusPill></div>
              <div className="text-[13px] text-[var(--text-primary)] truncate mt-1">{t.subject || '(ohne Betreff)'}</div>
            </button>
          ))}
        </div>

        {/* Review */}
        <div className="min-w-0">
          {!detail ? <p className="text-[13px] text-[var(--text-tertiary)]">Bitte links ein Ticket wählen.</p> : (
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <Card><CardBody>
                  <div className="text-[12px] font-semibold text-[var(--text-tertiary)] uppercase mb-2">Kundenanfrage</div>
                  <div className="text-[13px] text-[var(--text-primary)] whitespace-pre-wrap">{lastCustomerMsg?.body ?? '—'}</div>
                </CardBody></Card>
                <Card><CardBody>
                  <div className="text-[12px] font-semibold text-[var(--text-tertiary)] uppercase mb-2 flex items-center justify-between">
                    <span>Antwortentwurf {latestDraft ? `v${latestDraft.versionNum}` : ''}</span>
                    {latestDraft && <span className="font-mono text-[10px] normal-case text-[var(--text-tertiary)]">SHA256 {latestDraft.checksum.slice(0, 12)}…</span>}
                  </div>
                  <div className="text-[13px] text-[var(--text-primary)] whitespace-pre-wrap">{latestDraft?.body ?? '—'}</div>
                </CardBody></Card>
              </div>

              {/* Grokbot-Prüfbericht */}
              <Card>
                <CardBody>
                  <div className="text-[12px] font-semibold text-[var(--text-tertiary)] uppercase mb-2">Grokbots Prüfbericht</div>
                  {!latestApproval ? <p className="text-[13px] text-[var(--text-tertiary)]">Noch keine Prüfentscheidung.</p> : (
                    <div className="flex flex-col gap-1 text-[13px]">
                      <div className="flex items-center gap-2 flex-wrap">
                        <StatusPill tone={DEC_TONE[latestApproval.decision] ?? 'neutral'}>{latestApproval.decision}</StatusPill>
                        {latestApproval.valid ? <StatusPill tone="ok">Freigabe gültig</StatusPill> : <StatusPill tone="neutral">ungültig{latestApproval.invalidatedReason ? ` (${latestApproval.invalidatedReason})` : ''}</StatusPill>}
                        <span className="text-[var(--text-tertiary)]">{dt(latestApproval.createdAt)}</span>
                      </div>
                      {latestApproval.correctionNotes && <div className="text-[var(--text-secondary)]">Korrekturhinweis: {latestApproval.correctionNotes}</div>}
                      {Array.isArray(latestApproval.approvedActions) && latestApproval.approvedActions.length > 0 && <div className="text-[var(--text-tertiary)] text-[12px]">Freigegebene Aktionen: {latestApproval.approvedActions.map((a: any) => a.type).join(', ')}</div>}
                      {Array.isArray(latestApproval.requiredConditions) && latestApproval.requiredConditions.length > 0 && (
                        <div className="text-[12px] text-[rgb(var(--color-warning))] inline-flex items-center gap-1"><AlertTriangle size={12} />Offene Ausführungsvoraussetzung(en): {latestApproval.requiredConditions.map((c: any) => c.type).join(', ')}</div>
                      )}
                      {latestApproval.waitExemption && (
                        <div className="text-[12px] text-[rgb(var(--color-warning))]">⏱ Wartezeit-Ausnahme aktiv: {latestApproval.waitExemptionReason ?? 'falsche Lieferadresse'} — 60-Minuten-Sperre entfällt für diese Adressänderung.</div>
                      )}
                      {/* Zusätzliche MENSCHLICHE Freigabe — serverseitig verbindlich vor jeder realen Aktion */}
                      {latestApproval.decision === 'approved' && latestApproval.valid && !latestApproval.usedAt && (
                        latestApproval.humanReleasedAt ? (
                          <div className="text-[12px] text-[rgb(var(--color-success))] inline-flex items-center gap-1"><CheckCircle2 size={12} />Menschliche Freigabe erteilt{latestApproval.humanReleasedByName ? ' von ' + latestApproval.humanReleasedByName : ''} · {dt(latestApproval.humanReleasedAt)}</div>
                        ) : (
                          <div className="flex items-center gap-2 flex-wrap pt-1">
                            <StatusPill tone="warn">Menschliche Freigabe ausstehend</StatusPill>
                            <button className={buttonClass('primary', 'sm')} disabled={busy} onClick={() => releaseHuman(latestApproval.id)}>{busy ? 'Gebe frei…' : 'Menschlich freigeben'}</button>
                            <span className="text-[11.5px] text-[var(--text-tertiary)]">Zwingend vor jeder realen Kundenaktion (nach Grokbots Freigabe).</span>
                          </div>
                        )
                      )}
                    </div>
                  )}
                </CardBody>
              </Card>

              {/* Blockierter Versand */}
              {lastBlocked && (
                <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[13px] text-[rgb(var(--color-error))] flex items-start gap-2">
                  <ShieldAlert size={15} className="mt-0.5 shrink-0" />
                  <span>Letzter Versandversuch blockiert — Grund: <strong>{lastBlocked.detail?.reason ?? 'unbekannt'}</strong> ({dt(lastBlocked.createdAt)}). Die serverseitige Freigabekontrolle hat den Versand verhindert.</span>
                </div>
              )}

              {/* Versionsvergleich */}
              {detail.drafts.length > 1 && (
                <Card>
                  <CardBody>
                    <div className="text-[12px] font-semibold text-[var(--text-tertiary)] uppercase mb-2">Entwurfsversionen</div>
                    <div className="flex flex-col divide-y divide-[var(--border-color)] text-[13px]">
                      {detail.drafts.map((d) => (
                        <div key={d.id} className="py-1.5 flex items-center gap-2">
                          <span className="font-mono text-[12px]">v{d.versionNum}</span>
                          <StatusPill tone={d.status === 'approved' || d.status === 'sent' ? 'ok' : d.status === 'superseded' ? 'neutral' : d.status === 'rejected' ? 'crit' : 'warn'}>{d.status}</StatusPill>
                          <span className="font-mono text-[10px] text-[var(--text-tertiary)]">{d.checksum.slice(0, 10)}…</span>
                          <span className="text-[var(--text-tertiary)] ml-auto">{dt(d.createdAt)}</span>
                        </div>
                      ))}
                    </div>
                  </CardBody>
                </Card>
              )}

              <a href={`/customer-service/tickets/${detail.id}`} className={buttonClass('ghost', 'sm') + ' w-fit'}>Vollständiges Ticket öffnen</a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
