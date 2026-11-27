'use client';

import { useCallback, useEffect, useState } from 'react';
import { Bell, ArrowRight } from 'lucide-react';
import { PageHeader, Card, CardBody, StatusPill, Select, EmptyState } from '@/components/ds';
import { csApi, CsFollowup } from '@/lib/customer-service';

const dt = (d: string | null) => (d ? new Date(d).toLocaleString('de-DE') : '—');

export default function CsFollowupsPage() {
  const [items, setItems] = useState<CsFollowup[]>([]);
  const [status, setStatus] = useState('pending');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try { setError(null); setItems(await csApi.listFollowups(status || undefined)); }
    catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setLoading(false); }
  }, [status]);
  useEffect(() => { load(); }, [load]);

  const now = Date.now();
  const overdue = items.filter((f) => f.status === 'pending' && +new Date(f.dueAt) <= now).length;

  return (
    <div className="max-w-4xl mx-auto px-4 py-6 flex flex-col gap-4">
      <PageHeader eyebrow="KI-Kundenservice" title="Wiedervorlagen" subtitle="Erste interne Erinnerung nach 48 Stunden ohne verwertbare Antwort; dringende Eskalationen sofort. Weitere Intervalle sind standardmäßig deaktiviert." />
      {error && <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>}

      <div className="flex items-center gap-2">
        <Select value={status} onChange={(e) => setStatus(e.target.value)} className="w-48"><option value="pending">Offen</option><option value="sent">Erledigt</option><option value="cancelled">Storniert</option><option value="">Alle</option></Select>
        {overdue > 0 && <StatusPill tone="crit">{overdue} überfällig</StatusPill>}
      </div>

      {loading ? <p className="text-[13px] text-[var(--text-tertiary)]">Lädt …</p> : items.length === 0 ? (
        <EmptyState icon={<Bell size={28} />} title="Keine Wiedervorlagen" description="Keine Einträge in diesem Filter." />
      ) : (
        <div className="flex flex-col divide-y divide-[var(--border-color)] rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)]">
          {items.map((f) => {
            const isOverdue = f.status === 'pending' && +new Date(f.dueAt) <= now;
            return (
              <div key={f.id} className="flex items-center gap-3 px-4 py-3 text-[13px]">
                <Bell size={15} className={isOverdue ? 'text-[rgb(var(--color-error))]' : 'text-[var(--text-tertiary)]'} />
                <div className="flex flex-col min-w-0 flex-1">
                  <span className="text-[var(--text-primary)]">{f.kind}</span>
                  <span className="text-[12px] text-[var(--text-secondary)]">fällig {dt(f.dueAt)}{f.sentAt ? ` · gesendet ${dt(f.sentAt)}` : ''}</span>
                </div>
                <StatusPill tone={f.status === 'pending' ? (isOverdue ? 'crit' : 'warn') : f.status === 'sent' ? 'ok' : 'neutral'}>{isOverdue ? 'überfällig' : f.status}</StatusPill>
                {f.ticketId && <a href={`/customer-service/tickets/${f.ticketId}`} className="text-primary-600 hover:underline inline-flex items-center gap-1 text-[12px]">Ticket <ArrowRight size={12} /></a>}
              </div>
            );
          })}
        </div>
      )}
      <p className="text-[12px] text-[var(--text-tertiary)]">Hinweis: Der automatische Versand von Erinnerungen ist in Phase 1A/1B noch nicht aktiviert (kein E-Mail-Versand). Diese Übersicht zeigt die fälligen Wiedervorlagen zur manuellen Bearbeitung.</p>
    </div>
  );
}
