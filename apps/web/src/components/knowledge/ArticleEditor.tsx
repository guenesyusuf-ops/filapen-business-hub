'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Save, History, RotateCcw, ArrowLeft, Archive, CheckCircle2, Eye, Paperclip, Upload, Download, Trash2, FileDown } from 'lucide-react';
import { PageHeader, Button, Card, CardBody, CardHeader, Field, Input, Select, Textarea, StatusPill, buttonClass } from '@/components/ds';
import { useAuthStore } from '@/stores/auth';
import { MarkdownEditor, MarkdownPreview } from './MarkdownEditor';
import { RuleFields } from './RuleFields';
import {
  knowledgeApi,
  KcArticleDetail,
  KcCategory,
  KcStatus,
  KcVersion,
  KC_STATUS_LABELS,
  KC_CONTENT_TYPE_LABELS,
  KcContentType,
  KcRuleStructured,
  renderRuleMarkdown,
  KcAttachment,
} from '@/lib/knowledge';

const STATUS_TONE: Record<KcStatus, 'ok' | 'warn' | 'neutral'> = { active: 'ok', draft: 'warn', archived: 'neutral' };

interface FormState {
  title: string;
  contentType: KcContentType;
  status: KcStatus;
  categoryId: string;
  summary: string;
  tags: string;
  source: string;
  content: string;
  changeReason: string;
}

const EMPTY: FormState = {
  title: '',
  contentType: 'article',
  status: 'draft',
  categoryId: '',
  summary: '',
  tags: '',
  source: '',
  content: '',
  changeReason: '',
};

/** Baut die Ordner-Auswahl mit Einrückung aus der flachen Liste. */
function categoryOptions(cats: KcCategory[]): Array<{ id: string; label: string }> {
  const byParent = new Map<string | null, KcCategory[]>();
  cats.forEach((c) => {
    const arr = byParent.get(c.parentId) ?? [];
    arr.push(c);
    byParent.set(c.parentId, arr);
  });
  const out: Array<{ id: string; label: string }> = [];
  const walk = (parentId: string | null, depth: number) => {
    const children = (byParent.get(parentId) ?? []).sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
    for (const c of children) {
      out.push({ id: c.id, label: `${'  '.repeat(depth)}${c.name}` });
      walk(c.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

export function ArticleEditor({ articleId, initialCategoryId }: { articleId?: string; initialCategoryId?: string }) {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const canWrite = user?.role !== 'viewer';
  const isNew = !articleId;

  const [form, setForm] = useState<FormState>({ ...EMPTY, categoryId: initialCategoryId ?? '' });
  const [rule, setRule] = useState<KcRuleStructured>({});
  const [article, setArticle] = useState<KcArticleDetail | null>(null);
  const [categories, setCategories] = useState<KcCategory[]>([]);
  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [previewVersion, setPreviewVersion] = useState<KcVersion | null>(null);
  const [attachments, setAttachments] = useState<KcAttachment[]>([]);
  const [uploading, setUploading] = useState(false);

  const set = <K extends keyof FormState>(key: K, val: FormState[K]) => {
    setForm((f) => ({ ...f, [key]: val }));
    setDirty(true);
  };

  const load = useCallback(async () => {
    const [cats, art] = await Promise.all([
      knowledgeApi.listCategories(),
      articleId ? knowledgeApi.getArticle(articleId) : Promise.resolve(null),
    ]);
    setCategories(cats);
    if (art) {
      setArticle(art);
      setForm({
        title: art.title,
        contentType: art.contentType,
        status: art.status,
        categoryId: art.categoryId ?? '',
        summary: art.summary ?? '',
        tags: (art.tags ?? []).join(', '),
        source: art.source ?? '',
        content: art.content ?? '',
        changeReason: '',
      });
      if (art.contentType === 'rule' && art.structured) {
        setRule(art.structured as KcRuleStructured);
      }
    }
    if (articleId) {
      try {
        setAttachments(await knowledgeApi.listAttachments({ articleId }));
      } catch {
        /* Anhänge sind nicht kritisch fürs Laden */
      }
    }
    setDirty(false);
  }, [articleId]);

  useEffect(() => {
    (async () => {
      try {
        await load();
      } catch (e: any) {
        setError(e.message ?? 'Fehler beim Laden');
      } finally {
        setLoading(false);
      }
    })();
  }, [load]);

  // Warnung bei ungespeicherten Änderungen
  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  const catOptions = useMemo(() => categoryOptions(categories), [categories]);

  const save = async () => {
    if (!form.title.trim()) {
      setError('Bitte einen Titel eingeben.');
      return;
    }
    setSaving(true);
    setError(null);
    setInfo(null);
    const isRule = form.contentType === 'rule';
    const payload: any = {
      title: form.title.trim(),
      contentType: form.contentType,
      status: form.status,
      categoryId: form.categoryId || null,
      summary: form.summary || null,
      tags: form.tags.split(',').map((t) => t.trim()).filter(Boolean),
      source: form.source || null,
      contentMarkdown: isRule ? renderRuleMarkdown(rule) : form.content,
      changeReason: form.changeReason || undefined,
    };
    if (isRule) payload.structured = rule;
    try {
      if (isNew) {
        const created = await knowledgeApi.createArticle(payload);
        setDirty(false);
        router.push(`/knowledge-center/articles/${created.id}`);
      } else {
        const updated = await knowledgeApi.updateArticle(articleId!, payload);
        setArticle(updated);
        setForm((f) => ({ ...f, changeReason: '' }));
        setDirty(false);
        setInfo('Gespeichert.');
      }
    } catch (e: any) {
      setError(e.message ?? 'Speichern fehlgeschlagen');
    } finally {
      setSaving(false);
    }
  };

  const changeStatus = async (status: KcStatus) => {
    if (!articleId) return;
    try {
      await knowledgeApi.setArticleStatus(articleId, status);
      setForm((f) => ({ ...f, status }));
      setInfo(`Status: ${KC_STATUS_LABELS[status]}`);
      await load();
    } catch (e: any) {
      setError(e.message ?? 'Status konnte nicht geändert werden');
    }
  };

  const restore = async (versionId: string) => {
    if (!articleId) return;
    if (!window.confirm('Diese Version als neue Version wiederherstellen? Die Historie bleibt erhalten.')) return;
    try {
      const updated = await knowledgeApi.restoreVersion(articleId, versionId);
      setArticle(updated);
      setForm((f) => ({
        ...f,
        title: updated.title,
        content: updated.content,
      }));
      setPreviewVersion(null);
      setInfo('Version wiederhergestellt.');
    } catch (e: any) {
      setError(e.message ?? 'Wiederherstellen fehlgeschlagen');
    }
  };

  const openVersion = async (versionId: string) => {
    try {
      setPreviewVersion(await knowledgeApi.getVersion(versionId));
    } catch (e: any) {
      setError(e.message ?? 'Version konnte nicht geladen werden');
    }
  };

  const uploadFiles = async (files: FileList | null) => {
    if (!files || !articleId) return;
    setUploading(true);
    setError(null);
    try {
      for (const file of Array.from(files)) {
        await knowledgeApi.uploadAttachment(file, { articleId });
      }
      setAttachments(await knowledgeApi.listAttachments({ articleId }));
    } catch (e: any) {
      setError(e.message ?? 'Upload fehlgeschlagen');
    } finally {
      setUploading(false);
    }
  };

  const removeAttachment = async (att: KcAttachment) => {
    if (!window.confirm(`Dokument „${att.fileName}" archivieren?`)) return;
    try {
      await knowledgeApi.archiveAttachment(att.id);
      setAttachments((prev) => prev.filter((a) => a.id !== att.id));
    } catch (e: any) {
      setError(e.message ?? 'Konnte nicht archiviert werden');
    }
  };

  const [deleting, setDeleting] = useState(false);
  const deleteArticle = async () => {
    if (!articleId || !article) return;
    if (
      !window.confirm(
        `Wissenseintrag „${article.knowledgeId} · ${article.title}" endgültig löschen? Das kann nicht rückgängig gemacht werden — inklusive Versionshistorie und Dokumenten. Tipp: Zum vorübergehenden Ausblenden lieber „Archivieren" nutzen.`,
      )
    )
      return;
    setDeleting(true);
    setError(null);
    try {
      await knowledgeApi.deleteArticle(articleId);
      setDirty(false);
      router.push('/knowledge-center/articles');
    } catch (e: any) {
      setError(e.message ?? 'Löschen fehlgeschlagen');
      setDeleting(false);
    }
  };

  const exportMd = async () => {
    if (!article) return;
    try {
      await knowledgeApi.exportArticleMarkdown(article.id, `${article.knowledgeId}.md`);
    } catch (e: any) {
      setError(e.message ?? 'Export fehlgeschlagen');
    }
  };

  const formatSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  };

  if (loading) {
    return <div className="max-w-5xl mx-auto px-4 py-10 text-[14px] text-[var(--text-tertiary)]">Lädt …</div>;
  }

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 flex flex-col gap-5">
      <PageHeader
        eyebrow={article ? `${article.knowledgeId} · ${KC_CONTENT_TYPE_LABELS[article.contentType]}` : 'Knowledge Center'}
        title={isNew ? 'Neuer Wissenseintrag' : form.title || 'Wissenseintrag'}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={() => router.push('/knowledge-center/articles')} className={buttonClass('ghost', 'md')}>
              <ArrowLeft size={16} /> Zurück
            </button>
            {!isNew && (
              <Button variant="ghost" leftIcon={<FileDown size={16} />} onClick={exportMd}>
                Export .md
              </Button>
            )}
            {!isNew && (
              <Button variant="secondary" leftIcon={<History size={16} />} onClick={() => setShowHistory((v) => !v)}>
                Versionen ({article?.versions.length ?? 0})
              </Button>
            )}
            {canWrite && (
              <Button variant="primary" leftIcon={<Save size={16} />} loading={saving} onClick={save}>
                {isNew ? 'Anlegen' : 'Speichern'}
              </Button>
            )}
          </div>
        }
      />

      {error && (
        <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>
      )}
      {info && (
        <div className="rounded-xl border border-[rgb(var(--color-success))]/30 bg-[rgb(var(--color-success))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-success))]">{info}</div>
      )}

      {/* Status-Schnellaktionen */}
      {!isNew && canWrite && (
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={STATUS_TONE[form.status]}>{KC_STATUS_LABELS[form.status]}</StatusPill>
          <span className="text-[13px] text-[var(--text-tertiary)]">→</span>
          {form.status !== 'active' && (
            <Button variant="secondary" size="sm" leftIcon={<CheckCircle2 size={14} />} onClick={() => changeStatus('active')}>
              Aktiv schalten
            </Button>
          )}
          {form.status !== 'draft' && (
            <Button variant="ghost" size="sm" onClick={() => changeStatus('draft')}>
              Auf Entwurf
            </Button>
          )}
          {form.status !== 'archived' && (
            <Button variant="ghost" size="sm" leftIcon={<Archive size={14} />} onClick={() => changeStatus('archived')}>
              Archivieren
            </Button>
          )}
          <div className="ml-auto">
            <Button variant="danger" size="sm" leftIcon={<Trash2 size={14} />} loading={deleting} onClick={deleteArticle}>
              Löschen
            </Button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_300px] gap-5">
        {/* Hauptspalte: Titel + Inhalt */}
        <div className="flex flex-col gap-4 min-w-0">
          <Field label="Titel" required>
            {(id) => (
              <Input id={id} value={form.title} onChange={(e) => set('title', e.target.value)} placeholder="Titel des Wissenseintrags" disabled={!canWrite} />
            )}
          </Field>
          {form.contentType === 'rule' ? (
            <Field label="Regel (strukturiert)">
              {() => (
                <div className="flex flex-col gap-3">
                  <RuleFields
                    value={rule}
                    onChange={(next) => {
                      setRule(next);
                      setDirty(true);
                    }}
                    canWrite={canWrite}
                  />
                  <details className="rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)] p-4">
                    <summary className="text-[13px] font-medium text-[var(--text-secondary)] cursor-pointer">
                      Markdown-Vorschau
                    </summary>
                    <div className="mt-3">
                      <MarkdownPreview value={renderRuleMarkdown(rule)} />
                    </div>
                  </details>
                </div>
              )}
            </Field>
          ) : (
            <Field label="Inhalt (Markdown)">
              {() =>
                canWrite ? (
                  <MarkdownEditor value={form.content} onChange={(v) => set('content', v)} />
                ) : (
                  <div className="rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)] p-4">
                    <MarkdownPreview value={form.content} />
                  </div>
                )
              }
            </Field>
          )}
          {!isNew && canWrite && (
            <Field label="Änderungsgrund (optional)" hint="Wird in der Versionshistorie gespeichert.">
              {(id) => (
                <Input id={id} value={form.changeReason} onChange={(e) => set('changeReason', e.target.value)} placeholder="z. B. Preise aktualisiert" />
              )}
            </Field>
          )}
        </div>

        {/* Seitenspalte: Metadaten */}
        <div className="flex flex-col gap-4">
          <Field label="Typ">
            {(id) => (
              <Select id={id} value={form.contentType} onChange={(e) => set('contentType', e.target.value as KcContentType)} disabled={!canWrite}>
                {Object.entries(KC_CONTENT_TYPE_LABELS).map(([val, label]) => (
                  <option key={val} value={val}>{label}</option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Status">
            {(id) => (
              <Select id={id} value={form.status} onChange={(e) => set('status', e.target.value as KcStatus)} disabled={!canWrite}>
                <option value="draft">Entwurf</option>
                <option value="active">Aktiv</option>
                <option value="archived">Archiviert</option>
              </Select>
            )}
          </Field>
          <Field label="Ordner">
            {(id) => (
              <Select id={id} value={form.categoryId} onChange={(e) => set('categoryId', e.target.value)} disabled={!canWrite}>
                <option value="">— Kein Ordner —</option>
                {catOptions.map((o) => (
                  <option key={o.id} value={o.id}>{o.label}</option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Kurzbeschreibung">
            {(id) => (
              <Textarea id={id} value={form.summary} onChange={(e) => set('summary', e.target.value)} rows={2} disabled={!canWrite} />
            )}
          </Field>
          <Field label="Schlagwörter" hint="Kommagetrennt">
            {(id) => (
              <Input id={id} value={form.tags} onChange={(e) => set('tags', e.target.value)} placeholder="z. B. 3d-stift, versand" disabled={!canWrite} />
            )}
          </Field>
          <Field label="Quelle (optional)">
            {(id) => (
              <Input id={id} value={form.source} onChange={(e) => set('source', e.target.value)} disabled={!canWrite} />
            )}
          </Field>
        </div>
      </div>

      {/* Dokumente / Anhänge */}
      {!isNew && (
        <Card>
          <CardHeader
            title="Dokumente"
            meta={`${attachments.length} Dateien`}
            actions={
              canWrite && (
                <label className={buttonClass('secondary', 'sm') + ' cursor-pointer'}>
                  <Upload size={14} /> {uploading ? 'Lädt hoch …' : 'Hochladen'}
                  <input
                    type="file"
                    multiple
                    className="hidden"
                    disabled={uploading}
                    onChange={(e) => uploadFiles(e.target.files)}
                  />
                </label>
              )
            }
          />
          <CardBody>
            {attachments.length === 0 ? (
              <p className="text-[13px] text-[var(--text-tertiary)]">
                Noch keine Dokumente. Erlaubt: PDF, Bilder, TXT/MD/CSV, DOC/DOCX (max. 50 MB).
              </p>
            ) : (
              <div className="flex flex-col divide-y divide-[var(--border-color)]">
                {attachments.map((att) => (
                  <div key={att.id} className="flex items-center gap-3 py-2.5">
                    <Paperclip size={15} className="text-[var(--text-tertiary)] shrink-0" />
                    <div className="flex flex-col min-w-0 flex-1">
                      <span className="text-[14px] text-[var(--text-primary)] truncate">{att.fileName}</span>
                      <span className="text-[12px] text-[var(--text-secondary)]">
                        {att.fileType} · {formatSize(att.fileSize)} · {att.uploadedByName ?? '—'}
                      </span>
                    </div>
                    <Button variant="ghost" size="sm" leftIcon={<Download size={14} />} onClick={() => knowledgeApi.downloadAttachment(att.id, att.fileName)}>
                      Download
                    </Button>
                    {canWrite && (
                      <Button variant="ghost" size="sm" leftIcon={<Trash2 size={14} />} onClick={() => removeAttachment(att)}>
                        Entfernen
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {/* Versionshistorie */}
      {showHistory && article && (
        <Card>
          <CardHeader title="Versionshistorie" meta={`${article.versions.length} Versionen`} />
          <CardBody>
            <div className="flex flex-col divide-y divide-[var(--border-color)]">
              {article.versions.map((v) => (
                <div key={v.id} className="flex items-center gap-3 py-2.5">
                  <span className="font-mono text-[12px] text-[var(--text-secondary)] w-10">v{v.versionNum}</span>
                  <div className="flex flex-col min-w-0 flex-1">
                    <span className="text-[14px] text-[var(--text-primary)] truncate">{v.title}</span>
                    <span className="text-[12px] text-[var(--text-secondary)]">
                      {v.changeReason ?? '—'} · {v.createdByName ?? 'System'} · {new Date(v.createdAt).toLocaleString('de-DE')}
                    </span>
                  </div>
                  <Button variant="ghost" size="sm" leftIcon={<Eye size={14} />} onClick={() => openVersion(v.id)}>Ansehen</Button>
                  {canWrite && (
                    <Button variant="ghost" size="sm" leftIcon={<RotateCcw size={14} />} onClick={() => restore(v.id)}>Wiederherstellen</Button>
                  )}
                </div>
              ))}
            </div>
          </CardBody>
        </Card>
      )}

      {/* Versions-Vorschau */}
      {previewVersion && (
        <Card>
          <CardHeader
            title={`Version ${previewVersion.versionNum}: ${previewVersion.title}`}
            actions={<Button variant="ghost" size="sm" onClick={() => setPreviewVersion(null)}>Schließen</Button>}
          />
          <CardBody>
            <MarkdownPreview value={previewVersion.contentMarkdown} />
          </CardBody>
        </Card>
      )}
    </div>
  );
}
