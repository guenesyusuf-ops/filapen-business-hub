'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Search, Inbox, FlaskConical } from 'lucide-react';
import { PageHeader, Input, Select, DataTable, StatusPill, EmptyState, type Column } from '@/components/ds';
import { csApi, CsTicket, CsTicketStatus, CS_STATUS_LABELS } from '@/lib/customer-service';

const TONE: Record<CsTicketStatus, 'ok' | 'warn' | 'crit' | 'neutral' | 'info'> = {
  new: 'info', in_progress: 'info', waiting_for_review: 'warn', revision_required: 'warn', approved: 'ok',
  waiting_for_send: 'warn', waiting_for_customer: 'neutral', waiting_for_yusuf: 'warn', waiting_for_kris: 'warn',
  waiting_for_lager: 'warn', template_created: 'warn',
  blocked: 'crit', resolved: 'ok', age_excluded: 'neutral',
};
const STATUS_FILTERS = ['', 'sent', 'new', 'in_progress', 'waiting_for_review', 'revision_required', 'approved', 'waiting_for_send', 'template_created', 'waiting_for_customer', 'waiting_for_kris', 'waiting_for_yusuf', 'waiting_for_lager', 'resolved', 'age_excluded', 'tech_error', 'blocked'];
const PSEUDO_LABELS: Record<string, string> = { sent: 'Versendet', tech_error: 'Technischer Fehler' };

export default function CsTicketsPage() {
  const router = useRouter();
  const [rows, setRows] = useState<CsTicket[]>([]);
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState('updated');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // §2: Sequenznummer je Abruf → eine ÄLTERE (z. B. ungefilterte) Antwort darf eine NEUERE (gefilterte) NIE
  // überschreiben. Verhindert „Filter zeigt GF, aber alle Tickets erscheinen" durch verspätete Antworten.
  const reqSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqSeq.current;
    setLoading(true);
    try {
      setError(null);
      const r = await csApi.listTickets({ status: status || undefined, q: query || undefined });
      if (seq !== reqSeq.current) return; // eine neuere Anfrage läuft/ist eingetroffen → diese Antwort verwerfen
      const sorted = [...r.items].sort((a, b) =>
        sort === 'created' ? +new Date(b.createdAt) - +new Date(a.createdAt)
        : sort === 'ticket' ? a.ticketNo.localeCompare(b.ticketNo)
        : +new Date(b.updatedAt) - +new Date(a.updatedAt),
      );
      setRows(sorted);
      setTotal(r.total);
    } catch (e: any) {
      if (seq === reqSeq.current) setError(e.message ?? 'Fehler beim Laden');
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [status, query, sort]);
  // §2/Prio 6: Ausgangszustand aus der URL übernehmen (Filter/Suche/Sortierung bleiben beim Zurück erhalten).
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      const s = sp.get('status'); if (s) setStatus(s);
      const qq = sp.get('q'); if (qq) { setQ(qq); setQuery(qq); }
      const so = sp.get('sort'); if (so) setSort(so);
    }
    setRestored(true);
  }, []);
  // ERST laden, wenn der Filter aus der URL wiederhergestellt ist → kein ungefilterter Erst-Abruf, der die
  // gefilterte Antwort überholen könnte (zusammen mit der Sequenznummer race-sicher).
  useEffect(() => { if (restored) load(); }, [load, restored]);
  // Scrollposition beim Zurückkehren wiederherstellen (nach dem ersten Laden der Zeilen).
  useEffect(() => {
    if (!restored || loading || typeof window === 'undefined') return;
    const y = sessionStorage.getItem('cs-tickets-scroll');
    if (y) { window.scrollTo(0, parseInt(y, 10) || 0); sessionStorage.removeItem('cs-tickets-scroll'); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, restored]);
  // Aktuellen Filterzustand in die URL schreiben (ohne Navigation) → Browser-Zurück landet exakt hier.
  useEffect(() => {
    if (!restored || typeof window === 'undefined') return;
    const sp = new URLSearchParams();
    if (status) sp.set('status', status);
    if (query) sp.set('q', query);
    if (sort && sort !== 'updated') sp.set('sort', sort);
    const qsStr = sp.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${qsStr ? `?${qsStr}` : ''}`);
  }, [status, query, sort, restored]);

  const columns: Column<CsTicket>[] = [
    { key: 'no', header: 'Ticket', width: '110px', render: (t) => <span className="font-mono text-[12px] text-[var(--text-secondary)]">{t.ticketNo}</span> },
    {
      key: 'subject', header: 'Betreff', render: (t) => (
        <div className="flex flex-col">
          <span className="font-medium text-[var(--text-primary)] flex items-center gap-2">
            {t.subject || '(ohne Betreff)'}
            {t.simulated && <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-tertiary)] inline-flex items-center gap-1"><FlaskConical size={10} />SIMULIERT</span>}
          </span>
          <span className="text-[12px] text-[var(--text-secondary)]">{t.customerName || t.customerEmail || '—'}{t.orderNumber ? ` · Best. ${t.orderNumber}` : ''}</span>
        </div>
      ),
    },
    { key: 'channel', header: 'Kanal', width: '90px', render: (t) => <span className="text-[13px] text-[var(--text-secondary)]">{t.channel ?? '—'}</span> },
    { key: 'status', header: 'Status', width: '160px', render: (t) => <StatusPill tone={TONE[t.status]}>{CS_STATUS_LABELS[t.status]}</StatusPill> },
    { key: 'assignee', header: 'Zuständig', width: '90px', render: (t) => <span className="text-[13px] text-[var(--text-secondary)]">{t.assignee ?? '—'}</span> },
    { key: 'updated', header: 'Aktualisiert', width: '120px', render: (t) => <span className="text-[13px] text-[var(--text-secondary)]">{new Date(t.updatedAt).toLocaleDateString('de-DE')}</span> },
  ];

  return (
    <div className="max-w-7xl mx-auto px-4 py-6 flex flex-col gap-4">
      <PageHeader eyebrow="KI-Kundenservice" title="Tickets" subtitle="Alle Kundenanfragen mit Verlauf, Entwürfen, Freigaben und Aktionen. Simulierte Tickets sind gekennzeichnet." />
      {error && <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>}

      <div className="flex flex-wrap items-center gap-2">
        <form onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }} className="flex items-center gap-2 flex-1 min-w-[220px]">
          <div className="relative flex-1">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)] pointer-events-none" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="E-Mail, Name, Ticket-Nr., Betreff, Bestellnummer …" className="pl-9" />
          </div>
        </form>
        <Select value={status} onChange={(e) => setStatus(e.target.value)} className="w-52">
          {STATUS_FILTERS.map((s) => <option key={s} value={s}>{s === '' ? 'Alle Status' : PSEUDO_LABELS[s] ?? CS_STATUS_LABELS[s as CsTicketStatus]}</option>)}
        </Select>
        <Select value={sort} onChange={(e) => setSort(e.target.value)} className="w-44">
          <option value="updated">Zuletzt aktualisiert</option>
          <option value="created">Neueste zuerst</option>
          <option value="ticket">Ticket-Nr.</option>
        </Select>
      </div>

      {!loading && (
        <div className="text-[13px] text-[var(--text-secondary)] -mt-1">
          {query
            ? <>{total} {total === 1 ? 'Treffer' : 'Treffer'} für „{query}"{status ? ' (gefiltert)' : ''}</>
            : <>{total} {total === 1 ? 'Ticket' : 'Tickets'}{status ? ' (gefiltert)' : ''}</>}
          {total > rows.length ? ` · ${rows.length} angezeigt` : ''}
        </div>
      )}

      <DataTable
        columns={columns}
        rows={loading ? [] : rows}
        rowKey={(t) => t.id}
        minWidth={820}
        onRowClick={(t) => { try { sessionStorage.setItem('cs-tickets-scroll', String(window.scrollY)); } catch { /* ignore */ } router.push(`/customer-service/tickets/${t.id}`); }}
        empty={<EmptyState icon={<Inbox size={28} />} title={loading ? 'Lädt …' : 'Keine Tickets'} description={loading ? undefined : 'In diesem Filter gibt es keine Tickets.'} />}
      />
    </div>
  );
}
