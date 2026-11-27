'use client';

import { useEffect, useState } from 'react';
import {
  Bot, Plus, Copy, Check, ShieldAlert, Trash2, KeyRound, Link2, FileJson, Download,
  Play, Activity, AlertTriangle, CheckCircle2, XCircle, Clock,
} from 'lucide-react';
import { PageHeader, Button, Card, CardBody, CardHeader, Field, Input, Select, Toggle, StatusPill, EmptyState } from '@/components/ds';
import { useAuthStore } from '@/stores/auth';
import { knowledgeApi, KcBotCredential } from '@/lib/knowledge';

/** Übersicht der verfügbaren Bot-Endpunkte (nur Anzeige). */
const ENDPOINTS: Array<{ method: string; path: string; scope: string; desc: string }> = [
  { method: 'GET', path: '/', scope: 'read/suggest', desc: 'Verbindung & Token prüfen' },
  { method: 'GET', path: '/release', scope: 'read', desc: 'Stand der Wissensbasis (Änderungserkennung)' },
  { method: 'GET', path: '/entries', scope: 'read', desc: 'Einträge auflisten/suchen (q, productId, categoryId, type, since, limit, offset)' },
  { method: 'GET', path: '/entries/{id}', scope: 'read', desc: 'Einzelnen Eintrag vollständig abrufen' },
  { method: 'GET', path: '/search', scope: 'read', desc: 'Volltextsuche (Kurzform)' },
  { method: 'GET', path: '/products', scope: 'read', desc: 'Produkte auflisten' },
  { method: 'GET', path: '/products/{id}', scope: 'read', desc: 'Produkt inkl. Einträge' },
  { method: 'GET', path: '/categories', scope: 'read', desc: 'Ordner & Kategorien' },
  { method: 'GET', path: '/export', scope: 'read', desc: 'Gesamtes freigegebenes Wissen als ZIP' },
  { method: 'GET', path: '/suggestions', scope: 'suggest', desc: 'Status eigener Lernvorschläge' },
  { method: 'POST', path: '/suggestions', scope: 'suggest', desc: 'Lernvorschlag einreichen' },
];

const STATUS: Record<KcBotCredential['status'], { tone: 'ok' | 'warn' | 'crit'; label: string }> = {
  active: { tone: 'ok', label: 'Aktiv' },
  expired: { tone: 'warn', label: 'Abgelaufen' },
  revoked: { tone: 'crit', label: 'Widerrufen' },
};

export default function KnowledgeBotsPage() {
  const user = useAuthStore((s) => s.user);
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';

  const [items, setItems] = useState<KcBotCredential[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [canRead, setCanRead] = useState(true);
  const [canSuggest, setCanSuggest] = useState(false);
  const [expiry, setExpiry] = useState('never');
  const [newToken, setNewToken] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // API-Doku + Verbindungstest
  const baseUrl = knowledgeApi.botApiBaseUrl();
  const [testToken, setTestToken] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const copy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((k) => (k === key ? null : k)), 2000);
    } catch {
      /* Clipboard evtl. nicht verfügbar */
    }
  };

  const load = async () => {
    setLoading(true);
    try {
      setError(null);
      setItems(await knowledgeApi.listBotCredentials());
    } catch (e: any) {
      setError(e.message ?? 'Fehler beim Laden');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isAdmin) load();
    else setLoading(false);
  }, [isAdmin]);

  const create = async () => {
    if (!name.trim()) return;
    const scopes = [canRead ? 'read' : null, canSuggest ? 'suggest' : null].filter(Boolean) as string[];
    setSaving(true);
    setError(null);
    try {
      const res = await knowledgeApi.createBotCredential({
        name: name.trim(),
        scopes,
        expiresInDays: expiry === 'never' ? null : Number(expiry),
      });
      setNewToken(res.token);
      setName('');
      setCanSuggest(false);
      setCreating(false);
      await load();
    } catch (e: any) {
      setError(e.message ?? 'Konnte nicht angelegt werden');
    } finally {
      setSaving(false);
    }
  };

  const revoke = async (id: string, botName: string) => {
    if (!window.confirm(`Zugang „${botName}" widerrufen? Der Token wird sofort ungültig.`)) return;
    try {
      await knowledgeApi.revokeBotCredential(id);
      await load();
    } catch (e: any) {
      setError(e.message ?? 'Widerruf fehlgeschlagen');
    }
  };

  const downloadOpenApi = async () => {
    try {
      const spec = await knowledgeApi.getBotOpenApi();
      const blob = new Blob([JSON.stringify(spec, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'filapen-knowledge-bot-openapi.json';
      a.click();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      setError(e.message ?? 'OpenAPI-Download fehlgeschlagen');
    }
  };

  const copyOpenApi = async () => {
    try {
      const spec = await knowledgeApi.getBotOpenApi();
      await copy(JSON.stringify(spec, null, 2), 'openapi');
    } catch (e: any) {
      setError(e.message ?? 'OpenAPI konnte nicht geladen werden');
    }
  };

  const runTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const r = await knowledgeApi.testBotConnection(testToken || undefined);
      if (testToken) {
        if (r.ok) {
          const scopes = r.body?.bot?.scopes?.join(', ') ?? '—';
          setTestResult({ ok: true, text: `Token gültig (${r.ms} ms). Bot: ${r.body?.bot?.name ?? '?'} · Rechte: ${scopes} · aktive Einträge: ${r.body?.activeCount ?? '?'}.` });
        } else {
          setTestResult({ ok: false, text: `Token abgelehnt (HTTP ${r.httpStatus}): ${r.body?.message ?? 'ungültig/widerrufen/abgelaufen'}.` });
        }
      } else {
        setTestResult(
          r.ok
            ? { ok: true, text: `API erreichbar (${r.ms} ms). Basis-URL & Dokumentation sind online.` }
            : { ok: false, text: `API nicht erreichbar (HTTP ${r.httpStatus}).` },
        );
      }
    } catch (e: any) {
      setTestResult({ ok: false, text: `Verbindung fehlgeschlagen: ${e.message ?? 'Netzwerkfehler'}.` });
    } finally {
      setTesting(false);
    }
  };

  const fmtDate = (d: string | null) => (d ? new Date(d).toLocaleString('de-DE') : null);

  if (!isAdmin) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-10">
        <EmptyState icon={<ShieldAlert size={28} />} title="Nur für Owner/Admin" description="Bot-Zugänge können nur von Owner oder Admin verwaltet werden." />
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto px-4 py-6 flex flex-col gap-5">
      <PageHeader
        eyebrow="Knowledge Center"
        title="Bot-Zugänge"
        subtitle="API-Zugänge für KI-Assistenten (Grokbot, Kundenservice-Bot „Lea“). Sie lesen nur freigegebenes Wissen; keiner darf Regeln veröffentlichen, ändern oder löschen."
        actions={
          <Button variant="primary" leftIcon={<Plus size={16} />} onClick={() => setCreating((v) => !v)}>
            Neuer Zugang
          </Button>
        }
      />

      {error && (
        <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>
      )}

      {/* === API-Zugang & Dokumentation === */}
      <Card>
        <CardHeader title="API-Zugang & Dokumentation" meta="Für die Anbindung von Grokbot und Lea" />
        <CardBody>
          <div className="flex flex-col gap-4">
            {/* Basis-URL */}
            <div className="flex flex-col gap-1">
              <span className="text-[12px] font-semibold uppercase tracking-wide text-[var(--text-tertiary)]">Basis-URL</span>
              <div className="flex items-center gap-2">
                <code className="flex-1 text-[13px] font-mono bg-[var(--bg-secondary)] px-3 py-2 rounded-lg break-all flex items-center gap-2">
                  <Link2 size={14} className="text-[var(--text-tertiary)] shrink-0" /> {baseUrl}
                </code>
                <Button variant="secondary" leftIcon={copiedKey === 'base' ? <Check size={14} /> : <Copy size={14} />} onClick={() => copy(baseUrl, 'base')}>
                  {copiedKey === 'base' ? 'Kopiert' : 'Kopieren'}
                </Button>
              </div>
              <p className="text-[12px] text-[var(--text-tertiary)]">
                Authentifizierung: Header <code className="font-mono">Authorization: Bearer kcb_…</code>. Die nackte Basis-URL dient als Verbindungstest (<code className="font-mono">GET /</code>); alle anderen Funktionen hängen am Pfad an (z. B. <code className="font-mono">/entries</code>).
              </p>
            </div>

            {/* OpenAPI */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13px] text-[var(--text-secondary)] mr-1 inline-flex items-center gap-1"><FileJson size={15} /> OpenAPI 3.1:</span>
              <Button variant="secondary" size="sm" leftIcon={<Download size={14} />} onClick={downloadOpenApi}>JSON herunterladen</Button>
              <Button variant="ghost" size="sm" leftIcon={copiedKey === 'openapi' ? <Check size={14} /> : <Copy size={14} />} onClick={copyOpenApi}>
                {copiedKey === 'openapi' ? 'Kopiert' : 'Als Text kopieren'}
              </Button>
              <a className="text-[13px] text-primary-600 hover:underline ml-1" href="/api/knowledge-center/bot/openapi.json" target="_blank" rel="noreferrer">im Browser öffnen</a>
            </div>

            {/* Endpunkte */}
            <div className="flex flex-col gap-1">
              <span className="text-[12px] font-semibold uppercase tracking-wide text-[var(--text-tertiary)]">Verfügbare Endpunkte</span>
              <div className="rounded-xl border border-[var(--border-color)] overflow-hidden">
                <div className="divide-y divide-[var(--border-color)]">
                  {ENDPOINTS.map((e) => (
                    <div key={e.method + e.path} className="flex items-center gap-3 px-3 py-2 text-[13px]">
                      <span className={`font-mono text-[11px] font-bold w-12 shrink-0 ${e.method === 'POST' ? 'text-[rgb(var(--color-warning))]' : 'text-primary-600'}`}>{e.method}</span>
                      <code className="font-mono text-[var(--text-primary)] w-40 shrink-0 truncate">{e.path}</code>
                      <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-secondary)] shrink-0">{e.scope}</span>
                      <span className="text-[var(--text-secondary)] truncate">{e.desc}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Verbindungstest */}
            <div className="flex flex-col gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)]/40 p-3">
              <span className="text-[12px] font-semibold uppercase tracking-wide text-[var(--text-tertiary)]">Verbindung testen</span>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={testToken}
                  onChange={(e) => setTestToken(e.target.value)}
                  placeholder="Optional: kcb_… Token einfügen, um ihn zu prüfen"
                  className="flex-1 min-w-[240px] text-[13px] font-mono px-3 py-2 rounded-lg border border-[var(--border-color)] bg-[var(--card-bg)] text-[var(--text-primary)]"
                />
                <Button variant="primary" size="sm" leftIcon={<Play size={14} />} loading={testing} onClick={runTest}>
                  {testToken ? 'Token prüfen' : 'Erreichbarkeit prüfen'}
                </Button>
              </div>
              {testResult && (
                <div className={`flex items-start gap-2 text-[13px] ${testResult.ok ? 'text-[rgb(var(--color-success))]' : 'text-[rgb(var(--color-error))]'}`}>
                  {testResult.ok ? <CheckCircle2 size={15} className="mt-0.5 shrink-0" /> : <XCircle size={15} className="mt-0.5 shrink-0" />}
                  <span>{testResult.text}</span>
                </div>
              )}
              <p className="text-[12px] text-[var(--text-tertiary)]">
                Der eingegebene Token wird nur für diesen Test verwendet und nicht gespeichert. Bestehende Zugänge werden aus Sicherheitsgründen nie erneut im Klartext angezeigt.
              </p>
            </div>
          </div>
        </CardBody>
      </Card>

      {/* Token nur einmal anzeigen */}
      {newToken && (
        <Card>
          <CardHeader title="Neuer Token — jetzt kopieren" />
          <CardBody>
            <p className="text-[13px] text-[rgb(var(--color-warning))] mb-2">
              Dieser Token wird <strong>nur jetzt</strong> angezeigt und ist danach nicht mehr abrufbar. Sicher speichern.
            </p>
            <div className="flex items-center gap-2">
              <code className="flex-1 text-[13px] font-mono bg-[var(--bg-secondary)] px-3 py-2 rounded-lg break-all">{newToken}</code>
              <Button variant="secondary" leftIcon={copiedKey === 'new' ? <Check size={14} /> : <Copy size={14} />} onClick={() => copy(newToken, 'new')}>
                {copiedKey === 'new' ? 'Kopiert' : 'Kopieren'}
              </Button>
            </div>
            <Button variant="ghost" size="sm" className="mt-3" onClick={() => setNewToken(null)}>Schließen</Button>
          </CardBody>
        </Card>
      )}

      {creating && (
        <Card>
          <CardBody>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Field label="Name" required>{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="z. B. Grokbot oder Lea" autoFocus />}</Field>
              <Field label="Ablauf">
                {(id) => (
                  <Select id={id} value={expiry} onChange={(e) => setExpiry(e.target.value)}>
                    <option value="never">Unbefristet</option>
                    <option value="30">30 Tage</option>
                    <option value="90">90 Tage</option>
                    <option value="365">1 Jahr</option>
                  </Select>
                )}
              </Field>
              <div className="flex flex-col gap-3">
                <span className="text-[13px] font-semibold text-[var(--text-primary)]">Berechtigungen</span>
                <div className="flex items-start gap-3">
                  <Toggle checked={canRead} onChange={setCanRead} label="Lesen" />
                  <div className="flex flex-col">
                    <span className="text-[14px] text-[var(--text-primary)]">Lesen (read)</span>
                    <span className="text-[12px] text-[var(--text-secondary)]">Freigegebenes Wissen abrufen — für jeden Bot nötig (z. B. Lea).</span>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <Toggle checked={canSuggest} onChange={setCanSuggest} label="Vorschläge einreichen" />
                  <div className="flex flex-col">
                    <span className="text-[14px] text-[var(--text-primary)]">Vorschläge einreichen (suggest)</span>
                    <span className="text-[12px] text-[var(--text-secondary)]">Regelvorschläge ins Lernsystem schreiben (z. B. Grokbot). Veröffentlichen kann der Bot nie.</span>
                  </div>
                </div>
              </div>
            </div>
            <div className="flex gap-2 mt-4">
              <Button variant="primary" loading={saving} onClick={create}>Zugang anlegen</Button>
              <Button variant="ghost" onClick={() => setCreating(false)}>Abbrechen</Button>
            </div>
          </CardBody>
        </Card>
      )}

      {/* Liste der Zugänge */}
      {loading ? (
        <p className="text-[14px] text-[var(--text-tertiary)]">Lädt …</p>
      ) : items.length === 0 ? (
        <EmptyState icon={<Bot size={28} />} title="Noch keine Bot-Zugänge" description="Lege einen Zugang an, damit Grokbot oder Lea das freigegebene Wissen abrufen können." />
      ) : (
        <div className="flex flex-col gap-3">
          {items.map((c) => {
            const st = STATUS[c.status];
            return (
              <Card key={c.id}>
                <CardBody>
                  <div className="flex items-start gap-3">
                    <KeyRound size={18} className="text-[var(--text-tertiary)] shrink-0 mt-0.5" />
                    <div className="flex flex-col min-w-0 flex-1 gap-1.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-[var(--text-primary)]">{c.name}</span>
                        <StatusPill tone={st.tone}>{st.label}</StatusPill>
                        {c.scopes.map((s) => (
                          <span key={s} className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-secondary)]">{s}</span>
                        ))}
                      </div>
                      <span className="text-[12px] text-[var(--text-secondary)]">
                        <code className="font-mono">{c.tokenPrefix}…</code>
                        {c.expiresAt && ` · läuft ab ${new Date(c.expiresAt).toLocaleDateString('de-DE')}`}
                      </span>
                      {/* Metriken */}
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-[var(--text-secondary)]">
                        <span className="inline-flex items-center gap-1"><Activity size={13} /> {c.requestCount} Anfragen</span>
                        <span className="inline-flex items-center gap-1">
                          <Clock size={13} /> {c.lastUsedAt ? `zuletzt ${fmtDate(c.lastUsedAt)}` : 'noch nie genutzt'}
                        </span>
                      </div>
                      {c.lastError && (
                        <span className="inline-flex items-start gap-1 text-[12px] text-[rgb(var(--color-error))]">
                          <AlertTriangle size={13} className="mt-0.5 shrink-0" /> Letzter Fehler: {c.lastError}{c.lastErrorAt ? ` (${fmtDate(c.lastErrorAt)})` : ''}
                        </span>
                      )}
                    </div>
                    {c.status === 'active' && (
                      <Button variant="ghost" size="sm" leftIcon={<Trash2 size={14} />} onClick={() => revoke(c.id, c.name)}>
                        Widerrufen
                      </Button>
                    )}
                  </div>
                </CardBody>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
