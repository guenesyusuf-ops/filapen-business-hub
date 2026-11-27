'use client';

import { useEffect, useState } from 'react';
import { FileText } from 'lucide-react';
import { PageHeader, Card, CardBody, CardHeader, StatusPill, EmptyState } from '@/components/ds';
import { csApi, CsReport } from '@/lib/customer-service';

export default function CsReportsPage() {
  const [items, setItems] = useState<CsReport[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try { const r = await csApi.listReports(); setItems(r); if (r[0]) setOpen(r[0].id); }
      catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setLoading(false); }
    })();
  }, []);

  const Row = ({ label, value }: { label: string; value: any }) => (
    <div className="flex justify-between py-1 text-[13px]"><span className="text-[var(--text-secondary)]">{label}</span><span className="text-[var(--text-primary)] tabular-nums">{value ?? '—'}</span></div>
  );

  return (
    <div className="max-w-4xl mx-auto px-4 py-6 flex flex-col gap-4">
      <PageHeader eyebrow="KI-Kundenservice" title="Tagesberichte" subtitle="Von Grokbot erstellte Tagesberichte (08:00 Europe/Berlin über den Vortag). E-Mail-Versand ist noch deaktiviert — Berichte werden nur archiviert." />
      {error && <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>}

      {loading ? <p className="text-[13px] text-[var(--text-tertiary)]">Lädt …</p> : items.length === 0 ? (
        <EmptyState icon={<FileText size={28} />} title="Noch keine Tagesberichte" description="Grokbot hat noch keinen Tagesbericht erstellt." />
      ) : (
        <div className="flex flex-col gap-3">
          {items.map((r) => {
            const c = r.content ?? {};
            const isOpen = open === r.id;
            return (
              <Card key={r.id}>
                <CardHeader
                  title={`Tagesbericht ${new Date(r.reportDate).toLocaleDateString('de-DE')}`}
                  meta={r.emailSent ? 'per E-Mail versendet' : 'nur archiviert (kein Versand)'}
                  actions={<button onClick={() => setOpen(isOpen ? null : r.id)} className="text-[13px] text-primary-600 hover:underline">{isOpen ? 'Einklappen' : 'Details'}</button>}
                />
                {isOpen && (
                  <CardBody>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6">
                      <Row label="Eingegangene Anfragen" value={c.incoming} />
                      <Row label="Abgeschlossene Tickets" value={c.resolved} />
                      <Row label="Offene Tickets" value={c.open} />
                      <Row label="Eskalationen" value={c.escalations} />
                      <Row label="Überfällige Mitarbeiteranfragen" value={c.overdueStaffRequests} />
                      <Row label="Beanstandungen (Revision)" value={c.rejectedDrafts} />
                      <Row label="Freigegebene Antworten" value={c.approvedResponses} />
                      <Row label="Technische Fehler" value={c.technicalErrors} />
                    </div>
                    {c.note && <p className="text-[12px] text-[var(--text-tertiary)] mt-2">{c.note}</p>}
                    <div className="text-[12px] text-[var(--text-tertiary)] mt-2">Empfänger: {Array.isArray(r.recipients) ? r.recipients.join(', ') : '—'} · {r.emailSent ? <StatusPill tone="ok">versendet</StatusPill> : <StatusPill tone="neutral">Versand deaktiviert</StatusPill>}</div>
                  </CardBody>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
