'use client';

import { useEffect, useState } from 'react';
import { Clock } from 'lucide-react';
import { PageHeader, DataTable, EmptyState, type Column } from '@/components/ds';
import { knowledgeApi, KcAuditEntry } from '@/lib/knowledge';

const ACTION_LABELS: Record<string, string> = {
  'category.created': 'Ordner angelegt',
  'category.updated': 'Ordner geändert',
  'category.archived': 'Ordner archiviert',
  'category.restored': 'Ordner wiederhergestellt',
  'product.created': 'Produkt angelegt',
  'product.updated': 'Produkt geändert',
  'product.archived': 'Produkt archiviert',
  'article.created': 'Eintrag erstellt',
  'article.updated': 'Eintrag bearbeitet',
  'article.active': 'Eintrag aktiv geschaltet',
  'article.draft': 'Eintrag auf Entwurf',
  'article.archived': 'Eintrag archiviert',
  'article.version_restored': 'Version wiederhergestellt',
};

export default function KnowledgeAuditPage() {
  const [entries, setEntries] = useState<KcAuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        setEntries(await knowledgeApi.listAudit());
      } catch (e: any) {
        setError(e.message ?? 'Fehler beim Laden');
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const columns: Column<KcAuditEntry>[] = [
    { key: 'time', header: 'Zeitpunkt', width: '170px', render: (e) => <span className="text-[13px] text-[var(--text-secondary)]">{new Date(e.createdAt).toLocaleString('de-DE')}</span> },
    { key: 'actor', header: 'Benutzer', width: '160px', render: (e) => <span className="text-[13px] text-[var(--text-primary)]">{e.actorName ?? (e.actorType === 'bot' ? 'Bot' : 'System')}</span> },
    { key: 'action', header: 'Aktion', width: '200px', render: (e) => <span className="text-[13px] text-[var(--text-primary)]">{ACTION_LABELS[e.action] ?? e.action}</span> },
    { key: 'summary', header: 'Details', render: (e) => <span className="text-[13px] text-[var(--text-secondary)]">{e.summary ?? '—'}</span> },
  ];

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 flex flex-col gap-5">
      <PageHeader
        eyebrow="Knowledge Center"
        title="Änderungsverlauf"
        subtitle="Lückenloses Protokoll aller Änderungen an Ordnern, Produkten und Wissenseinträgen."
      />

      {error && (
        <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>
      )}

      <DataTable
        columns={columns}
        rows={loading ? [] : entries}
        rowKey={(e) => e.id}
        minWidth={760}
        empty={
          <EmptyState
            icon={<Clock size={28} />}
            title={loading ? 'Lädt …' : 'Noch keine Einträge'}
            description={loading ? undefined : 'Sobald Änderungen vorgenommen werden, erscheinen sie hier.'}
          />
        }
      />
    </div>
  );
}
