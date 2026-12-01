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
  const [allowDraft, setAllowDraft] = useState<Record<string, string>>({});
  const [negMailbox, setNegMailbox] = useState('');
  const [negResult, setNegResult] = useState<CsIntegrationTestResult | null>(null);

  const load = useCallback(async () => {
    try { setError(null); setItems(await csApi.listIntegrations()); }
    catch (e: any) { setError(e.message ?? 'Fehler'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const run = async (key: string, fn: () => Promise<any>) => {
    setBusy(key);
    try { await fn(); await load(); }
    catch (e: any) { setError(e.message ?? 'Fehler'); }
    finally { setBusy(null); }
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
              <Card key={i.id} className={i.key === 'email' ? 'md:col-span-2' : ''}>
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

                  {i.testable && (
                    <div className="mt-3 flex items-center gap-2 flex-wrap">
                      <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => run(`test-${i.key}`, async () => { const res = await csApi.integrationTest(i.key); setResults((p) => ({ ...p, [i.key]: res })); })}>
                        {busy === `test-${i.key}` ? 'Teste…' : 'Verbindung testen'}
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

                  {/* E-Mail: Live-Test-Steuerung pro Postfach + Admin-Negativtest */}
                  {i.key === 'email' && (
                    <div className="mt-3 border-t border-[var(--border)] pt-3 flex flex-col gap-3">
                      {mailboxes.map((m: any) => {
                        const key = `mb-${m.mailbox}`;
                        const draft = allowDraft[m.mailbox] ?? (m.ingestAllowlist ?? []).join(', ');
                        return (
                          <div key={m.mailbox} className="rounded-lg border border-[var(--border)] px-3 py-2 flex flex-col gap-2">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <span className="font-mono text-[13px]">{m.mailbox} <span className="text-[var(--text-tertiary)]">· {m.purpose === 'marketing' ? 'Marketing' : 'Kundenservice'}</span></span>
                              <div className="flex items-center gap-2">
                                <StatusPill tone={m.inboundEnabled ? 'ok' : 'neutral'}>{m.inboundEnabled ? 'Abruf an' : 'Abruf aus'}</StatusPill>
                                <Button size="sm" variant="secondary" disabled={busy !== null}
                                  onClick={() => run(key, () => csApi.emailAccountConfigure({ mailbox: m.mailbox, inboundEnabled: !m.inboundEnabled }))}>
                                  {busy === key ? '…' : m.inboundEnabled ? 'Abruf deaktivieren' : 'Abruf aktivieren'}
                                </Button>
                              </div>
                            </div>
                            <div className="flex items-end gap-2 flex-wrap">
                              <label className="flex flex-col gap-1 flex-1 min-w-[220px]">
                                <span className="text-[11.5px] text-[var(--text-tertiary)]">Nur diese Absender abrufen (Komma-getrennt; leer = alle)</span>
                                <input className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[13px] font-mono"
                                  placeholder="z. B. deine-test-adresse@…"
                                  value={draft}
                                  onChange={(e) => setAllowDraft((p) => ({ ...p, [m.mailbox]: e.target.value }))} />
                              </label>
                              <Button size="sm" variant="secondary" disabled={busy !== null}
                                onClick={() => run(`al-${m.mailbox}`, () => csApi.emailAccountConfigure({ mailbox: m.mailbox, ingestAllowlist: draft.split(',').map((s) => s.trim()).filter(Boolean) }))}>
                                {busy === `al-${m.mailbox}` ? '…' : 'Allowlist speichern'}
                              </Button>
                            </div>
                            {(m.ingestAllowlist?.length ?? 0) > 0 && <span className="text-[11.5px] text-[rgb(var(--color-warning))]">Aktiv: nur {m.ingestAllowlist.join(', ')} werden verarbeitet.</span>}
                            <span className="text-[11px] text-[var(--text-tertiary)]">Beim Aktivieren des Abrufs werden keine alten E-Mails verarbeitet (nur ab Aktivierung eingehende).</span>
                          </div>
                        );
                      })}

                      {/* Negativtest: nicht freigegebenes Postfach (z. B. Admin) — Erfolg = Zugriff verweigert */}
                      <div className="rounded-lg border border-[var(--border)] px-3 py-2 flex flex-col gap-2">
                        <span className="text-[12px] font-semibold">Negativtest: nicht freigegebenes Postfach</span>
                        <span className="text-[11.5px] text-[var(--text-tertiary)]">Nur lesend, funktioniert auch bei aktivem Not-Aus. Erfolg = Zugriff wird VERWEIGERT (Exchange RBAC).</span>
                        <div className="flex items-end gap-2 flex-wrap">
                          <input className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[13px] font-mono flex-1 min-w-[220px]"
                            placeholder="admin@filapen.de" value={negMailbox} onChange={(e) => setNegMailbox(e.target.value)} />
                          <Button size="sm" variant="secondary" disabled={busy !== null || !negMailbox.trim()}
                            onClick={() => run('neg', async () => setNegResult(await csApi.integrationTest('email', negMailbox.trim())))}>
                            {busy === 'neg' ? 'Teste…' : 'Zugriff testen'}
                          </Button>
                        </div>
                        {negResult && (() => {
                          const res = negResult.results?.[0];
                          const denied = res ? !res.ok : !(negResult.ok ?? negResult.connected);
                          return <StatusPill tone={denied ? 'ok' : 'crit'}>{denied ? 'Zugriff verweigert ✓ (erwartet)' : '⚠ Zugriff möglich — RBAC prüfen!'}</StatusPill>;
                        })()}
                      </div>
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
