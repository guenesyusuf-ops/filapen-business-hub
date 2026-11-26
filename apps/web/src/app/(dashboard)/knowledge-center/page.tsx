'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { BookOpen, FilePlus2, Boxes, Clock, FileText, AlertCircle, FolderTree, CheckCircle2, PencilLine } from 'lucide-react';
import { PageHeader, Button, Card, CardBody, CardHeader, KpiTile, StatusPill, EmptyState, buttonClass } from '@/components/ds';
import { knowledgeApi, KcDashboard, KC_CONTENT_TYPE_LABELS, KC_STATUS_LABELS, KcStatus } from '@/lib/knowledge';

const STATUS_TONE: Record<KcStatus, 'ok' | 'warn' | 'neutral'> = {
  active: 'ok',
  draft: 'warn',
  archived: 'neutral',
};

export default function KnowledgeCenterOverviewPage() {
  const [data, setData] = useState<KcDashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const d = await knowledgeApi.dashboard();
        if (active) setData(d);
      } catch (e: any) {
        if (active) setError(e.message ?? 'Fehler beim Laden');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const c = data?.counts;

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 flex flex-col gap-6">
      <PageHeader
        eyebrow="Knowledge Center"
        title="Übersicht"
        subtitle="Zentrale Unternehmenswissensdatenbank — Ordner, Produktakten, Wissenseinträge, Dokumente."
        actions={
          <div className="flex flex-wrap gap-2">
            <Link href="/knowledge-center/articles/new" className={buttonClass('primary', 'md')}>
              <FilePlus2 size={16} /> Neuer Eintrag
            </Link>
            <Link href="/knowledge-center/products" className={buttonClass('secondary', 'md')}>
              <Boxes size={16} /> Produkte
            </Link>
          </div>
        }
      />

      {error && (
        <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">
          {error}
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiTile label="Wissenseinträge" value={loading ? '—' : String(c?.articlesTotal ?? 0)} visual={<FileText size={18} />} />
        <KpiTile label="Aktiv" value={loading ? '—' : String(c?.active ?? 0)} visual={<CheckCircle2 size={18} />} />
        <KpiTile label="Entwürfe" value={loading ? '—' : String(c?.draft ?? 0)} visual={<PencilLine size={18} />} />
        <KpiTile label="Produkte" value={loading ? '—' : String(c?.products ?? 0)} visual={<Boxes size={18} />} />
        <KpiTile label="Ordner" value={loading ? '—' : String(c?.categories ?? 0)} visual={<FolderTree size={18} />} />
        <KpiTile label="Dokumente" value={loading ? '—' : String(c?.documents ?? 0)} visual={<BookOpen size={18} />} />
        <KpiTile label="Überprüfung fällig" value={loading ? '—' : String(c?.dueReview ?? 0)} visual={<AlertCircle size={18} />} />
        <KpiTile label="Archiviert" value={loading ? '—' : String(c?.archived ?? 0)} visual={<Clock size={18} />} />
      </div>

      <Card>
        <CardHeader
          title="Zuletzt bearbeitet"
          actions={
            <Link href="/knowledge-center/articles" className="text-[13px] text-primary-600 hover:underline">
              Alle Einträge →
            </Link>
          }
        />
        <CardBody>
          {loading ? (
            <p className="text-[14px] text-[var(--text-tertiary)]">Lädt …</p>
          ) : data && data.recent.length > 0 ? (
            <div className="flex flex-col divide-y divide-[var(--border-color)]">
              {data.recent.map((a) => (
                <Link
                  key={a.id}
                  href={`/knowledge-center/articles/${a.id}`}
                  className="flex items-center gap-3 py-2.5 hover:bg-[var(--bg-secondary)] -mx-2 px-2 rounded-lg transition-colors"
                >
                  <FileText size={16} className="text-[var(--text-tertiary)] shrink-0" />
                  <div className="flex flex-col min-w-0 flex-1">
                    <span className="text-[14px] text-[var(--text-primary)] truncate">{a.title}</span>
                    <span className="text-[12px] text-[var(--text-secondary)]">
                      {a.knowledgeId} · {KC_CONTENT_TYPE_LABELS[a.contentType]}
                    </span>
                  </div>
                  <StatusPill tone={STATUS_TONE[a.status]}>{KC_STATUS_LABELS[a.status]}</StatusPill>
                  <span className="text-[12px] text-[var(--text-tertiary)] shrink-0 w-24 text-right">
                    {new Date(a.updatedAt).toLocaleDateString('de-DE')}
                  </span>
                </Link>
              ))}
            </div>
          ) : (
            <EmptyState
              icon={<BookOpen size={28} />}
              title="Noch kein Wissen erfasst"
              description="Lege deinen ersten Wissenseintrag oder eine Produktakte an, um das Knowledge Center zu füllen."
              action={
                <Link href="/knowledge-center/articles/new" className={buttonClass('primary', 'md')}>
                  <FilePlus2 size={16} /> Ersten Eintrag anlegen
                </Link>
              }
            />
          )}
        </CardBody>
      </Card>

      {data?.lastUpdatedAt && (
        <p className="text-[12px] text-[var(--text-tertiary)]">
          Zuletzt aktualisiert: {new Date(data.lastUpdatedAt).toLocaleString('de-DE')}
        </p>
      )}
    </div>
  );
}
