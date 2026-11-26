'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ArrowLeft, Pencil, Save, FilePlus2, FileText, Archive } from 'lucide-react';
import { PageHeader, Button, Card, CardBody, CardHeader, Field, Input, StatusPill, buttonClass } from '@/components/ds';
import { useAuthStore } from '@/stores/auth';
import { knowledgeApi, KcProductDetail, KcStatus, KC_STATUS_LABELS, KC_CONTENT_TYPE_LABELS } from '@/lib/knowledge';

const STATUS_TONE: Record<KcStatus, 'ok' | 'warn' | 'neutral'> = { active: 'ok', draft: 'warn', archived: 'neutral' };
const CHECK_TONE: Record<'missing' | 'draft' | 'active', 'crit' | 'warn' | 'ok'> = { missing: 'crit', draft: 'warn', active: 'ok' };
const CHECK_LABEL: Record<'missing' | 'draft' | 'active', string> = { missing: 'Fehlt', draft: 'Entwurf', active: 'Freigegeben' };

export default function ProductFilePage() {
  const params = useParams<{ id: string }>();
  const id = Array.isArray(params.id) ? params.id[0] : params.id;
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const canWrite = user?.role !== 'viewer';

  const [product, setProduct] = useState<KcProductDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ name: '', sku: '', responsibleName: '', imageUrl: '' });

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    try {
      setError(null);
      const p = await knowledgeApi.getProduct(id);
      setProduct(p);
      setForm({ name: p.name, sku: p.sku ?? '', responsibleName: p.responsibleName ?? '', imageUrl: p.imageUrl ?? '' });
    } catch (e: any) {
      setError(e.message ?? 'Fehler beim Laden');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  const save = async () => {
    if (!id) return;
    setSaving(true);
    try {
      await knowledgeApi.updateProduct(id, {
        name: form.name.trim(),
        sku: form.sku.trim() || null,
        responsibleName: form.responsibleName.trim() || null,
        imageUrl: form.imageUrl.trim() || null,
      });
      setEditing(false);
      await load();
    } catch (e: any) {
      setError(e.message ?? 'Speichern fehlgeschlagen');
    } finally {
      setSaving(false);
    }
  };

  const archive = async () => {
    if (!id || !window.confirm('Produktakte archivieren?')) return;
    try {
      await knowledgeApi.archiveProduct(id);
      router.push('/knowledge-center/products');
    } catch (e: any) {
      setError(e.message ?? 'Archivieren fehlgeschlagen');
    }
  };

  if (loading) return <div className="max-w-5xl mx-auto px-4 py-10 text-[14px] text-[var(--text-tertiary)]">Lädt …</div>;
  if (!product) return <div className="max-w-5xl mx-auto px-4 py-10 text-[14px] text-[rgb(var(--color-error))]">{error ?? 'Nicht gefunden'}</div>;

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 flex flex-col gap-5">
      <PageHeader
        eyebrow="Produktwissensakte"
        title={product.name}
        subtitle={product.sku ? `SKU ${product.sku}` : undefined}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={() => router.push('/knowledge-center/products')} className={buttonClass('ghost', 'md')}>
              <ArrowLeft size={16} /> Zurück
            </button>
            {canWrite && !editing && (
              <Button variant="secondary" leftIcon={<Pencil size={16} />} onClick={() => setEditing(true)}>Bearbeiten</Button>
            )}
          </div>
        }
      />

      {error && (
        <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-5">
        {/* Links: Stammdaten + Einträge */}
        <div className="flex flex-col gap-5 min-w-0">
          {editing ? (
            <Card>
              <CardHeader title="Stammdaten bearbeiten" />
              <CardBody>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <Field label="Produktname" required>{(fid) => <Input id={fid} value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />}</Field>
                  <Field label="SKU">{(fid) => <Input id={fid} value={form.sku} onChange={(e) => setForm((f) => ({ ...f, sku: e.target.value }))} />}</Field>
                  <Field label="Verantwortlich">{(fid) => <Input id={fid} value={form.responsibleName} onChange={(e) => setForm((f) => ({ ...f, responsibleName: e.target.value }))} />}</Field>
                  <Field label="Bild-URL">{(fid) => <Input id={fid} value={form.imageUrl} onChange={(e) => setForm((f) => ({ ...f, imageUrl: e.target.value }))} />}</Field>
                </div>
                <div className="flex flex-wrap gap-2 mt-4">
                  <Button variant="primary" leftIcon={<Save size={16} />} loading={saving} onClick={save}>Speichern</Button>
                  <Button variant="ghost" onClick={() => setEditing(false)}>Abbrechen</Button>
                  <div className="flex-1" />
                  <Button variant="ghost" leftIcon={<Archive size={16} />} onClick={archive}>Archivieren</Button>
                </div>
              </CardBody>
            </Card>
          ) : null}

          <Card>
            <CardHeader
              title="Wissenseinträge"
              meta={`${product.articles.length} Einträge`}
              actions={
                canWrite && (
                  <Link href="/knowledge-center/articles/new" className="text-[13px] text-primary-600 hover:underline inline-flex items-center gap-1">
                    <FilePlus2 size={14} /> Neuer Eintrag
                  </Link>
                )
              }
            />
            <CardBody>
              {product.articles.length === 0 ? (
                <p className="text-[14px] text-[var(--text-tertiary)]">Noch keine Einträge in dieser Akte.</p>
              ) : (
                <div className="flex flex-col divide-y divide-[var(--border-color)]">
                  {product.articles.map((a) => (
                    <Link
                      key={a.id}
                      href={`/knowledge-center/articles/${a.id}`}
                      className="flex items-center gap-3 py-2.5 hover:bg-[var(--bg-secondary)] -mx-2 px-2 rounded-lg transition-colors"
                    >
                      <FileText size={16} className="text-[var(--text-tertiary)] shrink-0" />
                      <div className="flex flex-col min-w-0 flex-1">
                        <span className="text-[14px] text-[var(--text-primary)] truncate">{a.title}</span>
                        <span className="text-[12px] text-[var(--text-secondary)]">{KC_CONTENT_TYPE_LABELS[a.contentType]}</span>
                      </div>
                      <StatusPill tone={STATUS_TONE[a.status]}>{KC_STATUS_LABELS[a.status]}</StatusPill>
                    </Link>
                  ))}
                </div>
              )}
            </CardBody>
          </Card>
        </div>

        {/* Rechts: Vollständigkeit */}
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader title="Vollständigkeit" />
            <CardBody>
              <div className="flex items-center gap-3 mb-3">
                <div className="text-[28px] font-bold tabular-nums text-[var(--text-primary)]">{product.completeness}%</div>
                <div className="flex-1 h-2 rounded-full bg-[var(--bg-secondary)] overflow-hidden">
                  <div className="h-full bg-primary-600 rounded-full transition-all" style={{ width: `${product.completeness}%` }} />
                </div>
              </div>
              <div className="flex flex-col gap-1.5">
                {product.checklist.map((c) => (
                  <div key={c.title} className="flex items-center justify-between gap-2">
                    <span className="text-[13px] text-[var(--text-secondary)]">{c.title}</span>
                    <StatusPill tone={CHECK_TONE[c.state]} dot>{CHECK_LABEL[c.state]}</StatusPill>
                  </div>
                ))}
              </div>
            </CardBody>
          </Card>

          {product.responsibleName && (
            <Card flat>
              <CardBody>
                <div className="text-[12px] text-[var(--text-tertiary)]">Verantwortlich</div>
                <div className="text-[14px] text-[var(--text-primary)]">{product.responsibleName}</div>
              </CardBody>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
