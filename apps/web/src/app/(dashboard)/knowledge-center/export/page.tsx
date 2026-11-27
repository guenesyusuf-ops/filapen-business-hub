'use client';

import { useEffect, useState } from 'react';
import { Download, Upload, FileArchive, FileText, CheckCircle2 } from 'lucide-react';
import { PageHeader, Button, Card, CardBody, CardHeader, StatusPill, buttonClass } from '@/components/ds';
import { useAuthStore } from '@/stores/auth';
import { knowledgeApi, ImportPreviewEntry, ImportCommitEntry, KcProduct } from '@/lib/knowledge';

export default function KnowledgeExportImportPage() {
  const user = useAuthStore((s) => s.user);
  const canWrite = user?.role !== 'viewer';

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  // Import-State
  const [preview, setPreview] = useState<ImportPreviewEntry[] | null>(null);
  const [resolutions, setResolutions] = useState<Record<number, 'new' | 'skip'>>({});
  const [targets, setTargets] = useState<Record<number, string>>({}); // '' = allgemein, sonst Produktname
  const [products, setProducts] = useState<KcProduct[]>([]);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);

  useEffect(() => {
    knowledgeApi.listProducts().then(setProducts).catch(() => undefined);
  }, []);

  const doExport = async (profile: 'full' | 'active') => {
    setBusy(profile);
    setError(null);
    try {
      await knowledgeApi.exportZip({ profile });
    } catch (e: any) {
      setError(e.message ?? 'Export fehlgeschlagen');
    } finally {
      setBusy(null);
    }
  };

  const onFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setError(null);
    setInfo(null);
    setPreview(null);
    try {
      const entries = await knowledgeApi.importPreview(Array.from(files));
      setPreview(entries);
      const res: Record<number, 'new' | 'skip'> = {};
      const tg: Record<number, string> = {};
      entries.forEach((e, i) => {
        res[i] = e.isNew ? 'new' : 'skip';
        tg[i] = e.suggestedProductName ?? '';
      });
      setResolutions(res);
      setTargets(tg);
    } catch (e: any) {
      setError(e.message ?? 'Vorschau fehlgeschlagen');
    }
  };

  const commit = async () => {
    if (!preview) return;
    setImporting(true);
    setError(null);
    setProgress(null);
    try {
      const entries: ImportCommitEntry[] = preview.map((e, i) => ({
        title: e.title,
        content: e.content,
        contentType: e.contentType,
        tags: e.tags,
        resolution: resolutions[i] ?? 'skip',
        productName: targets[i] || null,
      }));

      // In Häppchen senden, damit grosse Importe (viele Dateien) nicht in einen
      // Gateway-Timeout laufen ("failed to fetch"). Jeder Batch ist ein eigener Request.
      const CHUNK = 20;
      let created = 0;
      let skipped = 0;
      let products = 0;
      for (let i = 0; i < entries.length; i += CHUNK) {
        const batch = entries.slice(i, i + CHUNK);
        setProgress(`Importiere ${Math.min(i + batch.length, entries.length)} / ${entries.length} …`);
        const r = await knowledgeApi.importCommit(batch);
        created += r.created;
        skipped += r.skipped;
        products += r.products ?? 0;
      }
      setProgress(null);
      setInfo(
        `${created} Einträge als Entwurf importiert, ${skipped} übersprungen${products ? `, ${products} Produkt(e) angelegt` : ''}.`,
      );
      setPreview(null);
    } catch (e: any) {
      setError(
        (e.message ?? 'Import fehlgeschlagen') +
          ' — bereits importierte Häppchen bleiben erhalten; du kannst den Rest erneut importieren (bestehende Einträge werden nicht doppelt angelegt).',
      );
      setProgress(null);
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto px-4 py-6 flex flex-col gap-5">
      <PageHeader
        eyebrow="Knowledge Center"
        title="Export & Import"
        subtitle="Wissensdatenbank als Markdown/ZIP sichern oder bestehende Markdown-Dateien einlesen."
      />

      {error && (
        <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>
      )}
      {info && (
        <div className="rounded-xl border border-[rgb(var(--color-success))]/30 bg-[rgb(var(--color-success))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-success))]">{info}</div>
      )}

      {/* Export */}
      <Card>
        <CardHeader title="Export" meta="ZIP mit Ordnerstruktur, Wissensindex & manifest.json" />
        <CardBody>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <button
              onClick={() => doExport('full')}
              disabled={busy !== null}
              className="text-left rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)] p-4 hover:shadow-md transition-shadow disabled:opacity-60"
            >
              <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]"><FileArchive size={18} /> Vollständiger Export</div>
              <p className="text-[13px] text-[var(--text-secondary)] mt-1">Alle Einträge (Entwürfe + aktiv), vollständige Ordnerstruktur.</p>
              {busy === 'full' && <p className="text-[12px] text-primary-600 mt-2">Wird erstellt …</p>}
            </button>
            <button
              onClick={() => doExport('active')}
              disabled={busy !== null}
              className="text-left rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)] p-4 hover:shadow-md transition-shadow disabled:opacity-60"
            >
              <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]"><CheckCircle2 size={18} /> Nur freigegebenes Wissen</div>
              <p className="text-[13px] text-[var(--text-secondary)] mt-1">Nur aktive Einträge — geeignet als Wissenspaket für Bots.</p>
              {busy === 'active' && <p className="text-[12px] text-primary-600 mt-2">Wird erstellt …</p>}
            </button>
          </div>
          <p className="text-[12px] text-[var(--text-tertiary)] mt-3">
            Einzelne Einträge lassen sich direkt im jeweiligen Wissenseintrag über „Export .md" herunterladen.
          </p>
        </CardBody>
      </Card>

      {/* Import */}
      {canWrite && (
        <Card>
          <CardHeader title="Import" meta="Markdown (.md) oder ZIP mit Ordnerstruktur — importierte Inhalte sind immer Entwürfe" />
          <CardBody>
            {!preview ? (
              <div className="flex flex-col">
                <label className={buttonClass('primary', 'md') + ' cursor-pointer w-fit'}>
                  <Upload size={16} /> Markdown- oder ZIP-Datei wählen
                  <input type="file" multiple accept=".md,.markdown,.txt,.zip" className="hidden" onChange={(e) => onFiles(e.target.files)} />
                </label>
                <p className="text-[12px] text-[var(--text-tertiary)] mt-2">
                  ZIP-Archive (z. B. ein früherer Export) werden entpackt; nur enthaltene .md/.txt-Dateien werden gelesen.
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                <p className="text-[13px] text-[var(--text-secondary)]">
                  {preview.length} Datei(en) erkannt. Bestehende Einträge werden standardmäßig übersprungen (kein Überschreiben).
                </p>
                <div className="flex flex-col divide-y divide-[var(--border-color)] rounded-xl border border-[var(--border-color)]">
                  {preview.map((e, i) => (
                    <div key={i} className="flex items-center gap-3 px-3 py-2.5">
                      <FileText size={16} className="text-[var(--text-tertiary)] shrink-0" />
                      <div className="flex flex-col min-w-0 flex-1">
                        <span className="text-[14px] text-[var(--text-primary)] truncate">{e.title}</span>
                        <span className="text-[12px] text-[var(--text-secondary)]">
                          {e.fileName} · {e.contentType}
                        </span>
                      </div>
                      {e.isNew ? (
                        <StatusPill tone="ok">Neu</StatusPill>
                      ) : (
                        <StatusPill tone="warn">Existiert ({e.knowledgeId})</StatusPill>
                      )}
                      {(() => {
                        const sug = e.suggestedProductName;
                        const extraNew = sug && !products.some((p) => p.name.toLowerCase() === sug.toLowerCase()) ? sug : null;
                        return (
                          <select
                            value={targets[i] ?? ''}
                            onChange={(ev) => setTargets((t) => ({ ...t, [i]: ev.target.value }))}
                            title="Ziel: Wissenseintrag oder Produktakte"
                            className="text-[13px] px-2 py-1 rounded-md border border-[var(--border-color)] bg-[var(--card-bg)] text-[var(--text-primary)] max-w-[200px]"
                          >
                            <option value="">Allgemein (Wissenseintrag)</option>
                            {extraNew && <option value={extraNew}>Produkt (neu): {extraNew}</option>}
                            {products.map((p) => (
                              <option key={p.id} value={p.name}>Produkt: {p.name}</option>
                            ))}
                          </select>
                        );
                      })()}
                      <select
                        value={resolutions[i] ?? 'skip'}
                        onChange={(ev) => setResolutions((r) => ({ ...r, [i]: ev.target.value as 'new' | 'skip' }))}
                        className="text-[13px] px-2 py-1 rounded-md border border-[var(--border-color)] bg-[var(--card-bg)] text-[var(--text-primary)]"
                      >
                        <option value="new">Als neuen Entwurf</option>
                        <option value="skip">Überspringen</option>
                      </select>
                    </div>
                  ))}
                </div>
                <div className="flex items-center gap-3">
                  <Button variant="primary" leftIcon={<Download size={16} />} loading={importing} onClick={commit}>
                    Importieren
                  </Button>
                  <Button variant="ghost" disabled={importing} onClick={() => setPreview(null)}>Abbrechen</Button>
                  {progress && <span className="text-[13px] text-[var(--text-secondary)]">{progress}</span>}
                </div>
              </div>
            )}
          </CardBody>
        </Card>
      )}
    </div>
  );
}
