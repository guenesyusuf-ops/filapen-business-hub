'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { FilePlus2, Search, FileText, CheckCircle2, Archive, PencilLine, X, Trash2 } from 'lucide-react';
import { PageHeader, Button, Input, DataTable, StatusPill, EmptyState, buttonClass, type Column } from '@/components/ds';
import { useAuthStore } from '@/stores/auth';
import { CategoryTree } from '@/components/knowledge/CategoryTree';
import {
  knowledgeApi,
  KcArticleListItem,
  KcCategory,
  KcStatus,
  KC_STATUS_LABELS,
  KC_CONTENT_TYPE_LABELS,
} from '@/lib/knowledge';

const STATUS_TONE: Record<KcStatus, 'ok' | 'warn' | 'neutral'> = { active: 'ok', draft: 'warn', archived: 'neutral' };
const STATUS_FILTERS: Array<{ key: string; label: string }> = [
  { key: '', label: 'Alle' },
  { key: 'active', label: 'Aktiv' },
  { key: 'draft', label: 'Entwürfe' },
  { key: 'archived', label: 'Archiviert' },
];

export default function KnowledgeArticlesPage() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const canWrite = user?.role !== 'viewer';

  const [categories, setCategories] = useState<KcCategory[]>([]);
  const [selectedCat, setSelectedCat] = useState<string | null>(null);
  const [articles, setArticles] = useState<KcArticleListItem[]>([]);
  const [status, setStatus] = useState('');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);

  const loadCategories = useCallback(async () => {
    try {
      setCategories(await knowledgeApi.listCategories());
    } catch (e: any) {
      setError(e.message ?? 'Fehler beim Laden der Ordner');
    }
  }, []);

  const loadArticles = useCallback(async () => {
    setLoading(true);
    try {
      setError(null);
      const rows = await knowledgeApi.listArticles({
        status: status || undefined,
        categoryId: selectedCat || undefined,
        q: search || undefined,
        includeArchived: status === 'archived' || undefined,
      });
      setArticles(rows);
      setSelected(new Set()); // Auswahl bei neuer Liste zuruecksetzen
    } catch (e: any) {
      setError(e.message ?? 'Fehler beim Laden');
    } finally {
      setLoading(false);
    }
  }, [status, selectedCat, search]);

  useEffect(() => {
    loadCategories();
  }, [loadCategories]);
  useEffect(() => {
    loadArticles();
  }, [loadArticles]);

  const createFolder = async (parentId: string | null, name: string) => {
    try {
      await knowledgeApi.createCategory({ name, parentId });
      await loadCategories();
    } catch (e: any) {
      setError(e.message ?? 'Ordner konnte nicht angelegt werden');
    }
  };

  const allSelected = articles.length > 0 && articles.every((a) => selected.has(a.id));
  const toggleOne = (id: string) =>
    setSelected((prev) => {
      const n = new Set(prev);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(articles.map((a) => a.id)));
  const clearSel = () => setSelected(new Set());
  const bulkStatus = async (s: KcStatus) => {
    if (selected.size === 0) return;
    setBulkBusy(true);
    setError(null);
    try {
      await knowledgeApi.bulkSetStatus([...selected], s);
      await loadArticles();
    } catch (e: any) {
      setError(e.message ?? 'Sammelaktion fehlgeschlagen');
    } finally {
      setBulkBusy(false);
    }
  };
  const bulkDelete = async () => {
    if (selected.size === 0) return;
    if (
      !window.confirm(
        `${selected.size} Eintrag/Einträge endgültig löschen? Das kann nicht rückgängig gemacht werden — inklusive Versionshistorie und Dokumenten. Tipp: Zum vorübergehenden Ausblenden lieber „Archivieren" nutzen.`,
      )
    )
      return;
    setBulkBusy(true);
    setError(null);
    try {
      await knowledgeApi.bulkDelete([...selected]);
      await loadArticles();
    } catch (e: any) {
      setError(e.message ?? 'Löschen fehlgeschlagen');
    } finally {
      setBulkBusy(false);
    }
  };

  const selectColumn: Column<KcArticleListItem> = {
    key: 'select',
    header: (
      <input
        type="checkbox"
        aria-label="Alle auswählen"
        checked={allSelected}
        onChange={toggleAll}
        className="w-4 h-4 accent-[rgb(var(--accent-1))] cursor-pointer"
      />
    ),
    width: '40px',
    render: (a) => (
      <span onClick={(e) => e.stopPropagation()} className="inline-flex">
        <input
          type="checkbox"
          aria-label="Eintrag auswählen"
          checked={selected.has(a.id)}
          onChange={() => toggleOne(a.id)}
          className="w-4 h-4 accent-[rgb(var(--accent-1))] cursor-pointer"
        />
      </span>
    ),
  };

  const columns: Column<KcArticleListItem>[] = [
    ...(canWrite ? [selectColumn] : []),
    { key: 'kid', header: 'ID', width: '110px', render: (a) => <span className="font-mono text-[12px] text-[var(--text-secondary)]">{a.knowledgeId}</span> },
    {
      key: 'title',
      header: 'Titel',
      render: (a) => (
        <div className="flex flex-col">
          <span className="font-medium text-[var(--text-primary)]">{a.title}</span>
          {a.summary && <span className="text-[12px] text-[var(--text-secondary)] truncate max-w-md">{a.summary}</span>}
        </div>
      ),
    },
    { key: 'type', header: 'Typ', width: '150px', render: (a) => <span className="text-[13px] text-[var(--text-secondary)]">{KC_CONTENT_TYPE_LABELS[a.contentType]}</span> },
    { key: 'status', header: 'Status', width: '120px', render: (a) => <StatusPill tone={STATUS_TONE[a.status]}>{KC_STATUS_LABELS[a.status]}</StatusPill> },
    { key: 'updated', header: 'Aktualisiert', width: '120px', render: (a) => <span className="text-[13px] text-[var(--text-secondary)]">{new Date(a.updatedAt).toLocaleDateString('de-DE')}</span> },
  ];

  return (
    <div className="max-w-7xl mx-auto px-4 py-6 flex flex-col gap-5">
      <PageHeader
        eyebrow="Knowledge Center"
        title="Wissenseinträge"
        subtitle="Alle Artikel, Anleitungen, Regeln und Antwortbeispiele — nach Ordnern organisiert."
        actions={
          canWrite && (
            <Link href="/knowledge-center/articles/new" className={buttonClass('primary', 'md')}>
              <FilePlus2 size={16} /> Neuer Eintrag
            </Link>
          )
        }
      />

      {error && (
        <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[260px_1fr] gap-5">
        {/* Ordner-Baum */}
        <aside className="rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)] p-3 h-fit">
          <h3 className="text-[12px] font-semibold uppercase tracking-wide text-[var(--text-tertiary)] px-1 mb-2">Ordner</h3>
          <CategoryTree
            categories={categories}
            selectedId={selectedCat}
            onSelect={setSelectedCat}
            onCreate={createFolder}
            canWrite={canWrite}
          />
        </aside>

        {/* Einträge */}
        <div className="flex flex-col gap-3 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setSearch(query.trim());
              }}
              className="flex items-center gap-2 flex-1 min-w-[220px]"
            >
              <div className="relative flex-1">
                <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)] pointer-events-none" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Suche nach Titel, Inhalt, ID, Tag …"
                  className="pl-9"
                />
              </div>
              <Button type="submit" variant="secondary">Suchen</Button>
            </form>
          </div>

          <div className="flex flex-wrap gap-2">
            {STATUS_FILTERS.map((f) => (
              <button
                key={f.key}
                onClick={() => setStatus(f.key)}
                className={`px-3 py-1.5 rounded-full text-[13px] font-medium transition-colors ${
                  status === f.key ? 'bg-primary-600 text-white' : 'bg-[var(--bg-secondary)] text-[var(--text-secondary)] hover:bg-primary-500/10'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          {canWrite && selected.size > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-primary-500/30 bg-primary-500/5 px-4 py-2.5">
              <span className="text-[13px] font-medium text-[var(--text-primary)]">{selected.size} ausgewählt</span>
              <span className="text-[13px] text-[var(--text-tertiary)]">→</span>
              <Button variant="secondary" size="sm" leftIcon={<CheckCircle2 size={14} />} loading={bulkBusy} onClick={() => bulkStatus('active')}>
                Aktiv
              </Button>
              <Button variant="secondary" size="sm" leftIcon={<PencilLine size={14} />} loading={bulkBusy} onClick={() => bulkStatus('draft')}>
                Entwurf
              </Button>
              <Button variant="secondary" size="sm" leftIcon={<Archive size={14} />} loading={bulkBusy} onClick={() => bulkStatus('archived')}>
                Archivieren
              </Button>
              <span className="mx-1 h-5 w-px bg-[var(--border-color)]" aria-hidden />
              <Button variant="danger" size="sm" leftIcon={<Trash2 size={14} />} loading={bulkBusy} onClick={bulkDelete}>
                Löschen
              </Button>
              <button onClick={clearSel} className="ml-1 inline-flex items-center gap-1 text-[13px] text-[var(--text-tertiary)] hover:text-[var(--text-primary)]">
                <X size={14} /> Auswahl aufheben
              </button>
            </div>
          )}

          <DataTable
            columns={columns}
            rows={loading ? [] : articles}
            rowKey={(a) => a.id}
            minWidth={canWrite ? 760 : 720}
            onRowClick={(a) => router.push(`/knowledge-center/articles/${a.id}`)}
            empty={
              <EmptyState
                icon={<FileText size={28} />}
                title={loading ? 'Lädt …' : 'Keine Einträge'}
                description={loading ? undefined : 'In diesem Bereich gibt es noch keine Wissenseinträge.'}
              />
            }
          />
        </div>
      </div>
    </div>
  );
}
