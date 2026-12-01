'use client';

import { useCallback, useEffect, useState } from 'react';
import { Plug, Mail, ShoppingBag, Truck, Music2, BookOpen, RefreshCw } from 'lucide-react';
import { PageHeader, Card, CardBody, StatusPill, Button } from '@/components/ds';
import { csApi, CsIntegration, CsIntegrationTestResult } from '@/lib/customer-service';

const META: Record<string, { label: string; icon: any; desc: string }> = {
  email: { label: 'E-Mail / Outlook', icon: Mail, desc: 'Posteingang/-ausgang für Kundenkommunikation (Microsoft Graph)' },
  shopify: { label: 'Shopify', icon: ShoppingBag, desc: 'Bestellungen, Zahlungs-/Versandstatus, Tracking, Lieferadressen' },
  dhl: { label: 'DHL', icon: Truck, desc: 'Retourenlabel, Sendungsverfolgung' },
  tiktok: { label: 'TikTok Shop', icon: Music2, desc: 'Bestellungen & Kommunikation TikTok' },
  'knowledge-center': { label: 'Knowledge Center', icon: BookOpen, desc: 'Freigegebenes Unternehmenswissen (Bot-API)' },
};
// connected → grün, error → rot, sonst grau. Status nie nur über Farbe (Punkt + Text).
const STATUS: Record<string, { tone: 'ok' | 'warn' | 'crit' | 'neutral'; label: string }> = {
  connected: { tone: 'ok', label: 'Verbunden' },
  not_connected: { tone: 'neutral', label: 'Nicht verbunden' },
  error: { tone: 'crit', label: 'Fehler' },
  disabled: { tone: 'neutral', label: 'Deaktiviert' },
};
const dt = (d: string | null | undefined) => (d ? new Date(d).toLocaleString('de-DE') : '—');

export default function CsIntegrationsPage() {
  const [items, setItems] = useState<CsIntegration[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, CsIntegrationTestResult>>({});

  const load = useCallback(async () => {
    try { setError(null); setItems(await csApi.listIntegrations()); }
    catch (e: any) { setError(e.message ?? 'Fehler'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const test = async (key: string) => {
    setBusy(key);
    try {
      const r = await csApi.integrationTest(key);
      setResults((prev) => ({ ...prev, [key]: r }));
      await load();
    } catch (e: any) {
      setResults((prev) => ({ ...prev, [key]: { key, ok: false, error: e.message ?? 'Fehler' } }));
    } finally { setBusy(null); }
  };

  const testTone = (r: CsIntegrationTestResult): 'ok' | 'crit' => {
    if (r.results) return r.results.every((x) => x.ok) ? 'ok' : 'crit';
    return (r.ok ?? r.connected) ? 'ok' : 'crit';
  };

  return (
    <div className="max-w-4xl mx-auto px-4 py-6 flex flex-col gap-4">
      <PageHeader eyebrow="KI-Kundenservice" title="Integrationen"
        subtitle="Echter Verbindungsstatus der bestehenden Systeme. Produktive Schreibaktionen sind in dieser Phase nicht aktiviert."
        actions={<Button variant="secondary" size="sm" onClick={load} disabled={loading}><RefreshCw className="w-4 h-4" />Aktualisieren</Button>} />

      {error && <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>}

      {loading ? <p className="text-[13px] text-[var(--text-tertiary)]">Lädt …</p> : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {items.map((i) => {
            const meta = META[i.key] ?? { label: i.key, icon: Plug, desc: '' };
            const st = STATUS[i.status] ?? STATUS.not_connected;
            const Icon = meta.icon;
            const r = results[i.key];
            const granted: string[] = i.grantedPermissions ?? [];
            const writeActions: string[] = i.writeActions ?? [];
            const mailboxes = i.key === 'email' ? (i.detail?.mailboxes ?? []) : [];
            return (
              <Card key={i.id}>
                <CardBody>
                  <div className="flex items-center gap-2">
                    <Icon size={18} className="text-[var(--text-tertiary)]" />
                    <span className="font-semibold text-[var(--text-primary)]">{meta.label}</span>
                    <div className="ml-auto"><StatusPill tone={st.tone}>{st.label}</StatusPill></div>
                  </div>
                  <p className="text-[12px] text-[var(--text-secondary)] mt-1">{meta.desc}</p>

                  <div className="text-[12px] text-[var(--text-tertiary)] mt-2 flex flex-col gap-0.5">
                    <span>Letzter erfolgreicher Zugriff: <span className="text-[var(--text-secondary)]">{dt(i.lastSuccessAt)}</span></span>
                    {i.lastError && <span className="text-[rgb(var(--color-error))]">Letzter Fehler: {i.lastError} ({dt(i.lastErrorAt)})</span>}
                    <span>Erteilte Rechte: <span className="text-[var(--text-secondary)] font-mono">{granted.length ? granted.join(', ') : (i.key === 'knowledge-center' ? 'Lesen (freigegebenes Wissen)' : '—')}</span></span>
                    <span>Aktive Schreibaktionen: <span className="text-[var(--text-secondary)]">{writeActions.length ? writeActions.join(', ') : 'keine'}</span></span>
                    {i.key === 'shopify' && i.detail && (
                      <span>Adressänderung: <span className="text-[var(--text-secondary)]">{i.detail.writeOrdersGranted ? 'write_orders erteilt' : 'write_orders fehlt — Reconnect nötig'}</span></span>
                    )}
                  </div>

                  {mailboxes.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {mailboxes.map((m: any) => (
                        <StatusPill key={m.mailbox} tone={m.purpose === 'marketing' ? 'warn' : 'info'} dot={false}>
                          <span className="font-mono">{m.mailbox}</span> · {m.purpose === 'marketing' ? 'Marketing' : 'Kundenservice'} · Abruf {m.inboundEnabled ? 'an' : 'aus'}
                        </StatusPill>
                      ))}
                    </div>
                  )}

                  {i.testable && (
                    <div className="mt-3 flex items-center gap-2 flex-wrap">
                      <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => test(i.key)}>
                        {busy === i.key ? 'Teste…' : 'Verbindung testen'}
                      </Button>
                      {r && (
                        <StatusPill tone={testTone(r)}>
                          {r.results
                            ? `${r.results.filter((x) => x.ok).length}/${r.results.length} Postfächer OK`
                            : (r.ok ?? r.connected)
                              ? `OK${r.shopName ? ' · ' + r.shopName : ''}${r.writeOrdersGranted ? ' · write_orders' : ''}`
                              : `Fehler: ${r.reason ?? r.error ?? 'unbekannt'}`}
                        </StatusPill>
                      )}
                    </div>
                  )}
                  {!i.testable && i.status === 'not_connected' && (
                    <p className="text-[12px] text-[var(--text-tertiary)] mt-2 italic">Noch nicht implementiert — bewusst als „nicht verbunden" markiert.</p>
                  )}
                </CardBody>
              </Card>
            );
          })}
        </div>
      )}
      <p className="text-[12px] text-[var(--text-tertiary)]">Kritische Schreibaktionen laufen ausschließlich über die serverseitige Freigabekontrolle; die Bots können diese Kontrolle nicht durch Direktzugriff umgehen. Verbindungstests sind nur lesend (kein Mailabruf, kein Versand, keine Bestelländerung).</p>
    </div>
  );
}
