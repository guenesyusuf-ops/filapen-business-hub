'use client';

import { useEffect, useState } from 'react';
import { ShieldAlert, Power, Plus, Copy, Check, Trash2, KeyRound, ShieldCheck } from 'lucide-react';
import { PageHeader, Card, CardBody, CardHeader, Button, Field, Input, Select, StatusPill, EmptyState, Toggle } from '@/components/ds';
import { useAuthStore } from '@/stores/auth';
import { csApi, CsSettings, CsBotCredential, CsMode, CS_MODE_LABELS } from '@/lib/customer-service';

const MODE_TONE: Record<CsMode, 'ok' | 'warn' | 'neutral'> = { setup: 'neutral', test: 'warn', production: 'ok' };
const dt = (d: string | null) => (d ? new Date(d).toLocaleString('de-DE') : '—');

const SECURITY_RULES = [
  'Lea kann eigene Antworten technisch nicht freigeben (Rolle/Scope getrennt).',
  'Grokbot kann keine Kunden-E-Mails versenden (kein action:request).',
  'Jede externe Aktion läuft serverseitig durch die Freigabekontrolle (Prüfsumme, gültige Grokbot-Freigabe, unveränderte Version/Wissensstand, Wartezeit, Modus, Not-Aus).',
  'Idempotenz & atomare Freigabe-Verwendung verhindern doppelte/parallele Ausführung.',
  'Jede KC-Release-Änderung erzwingt eine erneute Freigabe.',
  'Bot-Identität kommt ausschließlich aus dem Token, nicht aus dem Request-Body.',
  'Tokens werden nur als SHA-256-Hash gespeichert; Klartext nur einmal bei Erstellung.',
];

export default function CsSettingsPage() {
  const user = useAuthStore((s) => s.user);
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';

  const [settings, setSettings] = useState<CsSettings | null>(null);
  const [creds, setCreds] = useState<CsBotCredential[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Bot-Erstellung
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [role, setRole] = useState<'lea' | 'grokbot'>('lea');
  const [expiry, setExpiry] = useState('never');
  const [newToken, setNewToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      setError(null);
      const [s, c] = await Promise.all([csApi.getSettings(), isAdmin ? csApi.listBotCredentials() : Promise.resolve([])]);
      setSettings(s); setCreds(c);
    } catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setLoading(false); }
  };
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [isAdmin]);

  const changeMode = async (mode: CsMode) => {
    if (mode === settings?.mode) return;
    const warn = mode === 'production'
      ? 'PRODUKTIVMODUS aktivieren? Danach können freigegebene Aktionen real ausgeführt werden (sofern Integrationen aktiv). Fortfahren?'
      : `Betriebsmodus auf „${CS_MODE_LABELS[mode]}" setzen?`;
    if (!window.confirm(warn)) return;
    setBusy(true);
    try { setSettings(await csApi.setMode(mode)); setInfo(`Modus: ${CS_MODE_LABELS[mode]}`); }
    catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setBusy(false); }
  };

  const toggleKill = async () => {
    if (!settings) return;
    const on = !settings.killSwitch;
    if (!window.confirm(on ? 'NOT-AUS aktivieren? Alle externen Aktionen, Kunden-E-Mails und Automatisierungen werden sofort gestoppt.' : 'Not-Aus deaktivieren? Externe Aktionen sind danach (je nach Modus) wieder möglich.')) return;
    setBusy(true);
    try { setSettings(await csApi.setKillSwitch(on)); setInfo(on ? 'Not-Aus aktiviert' : 'Not-Aus deaktiviert'); }
    catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setBusy(false); }
  };

  const saveConfig = async (patch: any) => {
    setBusy(true);
    try { setSettings(await csApi.updateConfig(patch)); setInfo('Konfiguration gespeichert.'); }
    catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setBusy(false); }
  };

  const createCred = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      const res = await csApi.createBotCredential({ name: name.trim(), role, expiresInDays: expiry === 'never' ? null : Number(expiry) });
      setNewToken(res.token); setName(''); setCreating(false); await load();
    } catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setBusy(false); }
  };

  const revoke = async (id: string, n: string) => {
    if (!window.confirm(`Zugang „${n}" widerrufen? Der Token wird sofort ungültig.`)) return;
    try { await csApi.revokeBotCredential(id); await load(); } catch (e: any) { setError(e.message ?? 'Fehler'); }
  };

  const copyToken = async () => { if (!newToken) return; try { await navigator.clipboard.writeText(newToken); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch {} };

  return (
    <div className="max-w-4xl mx-auto px-4 py-6 flex flex-col gap-5">
      <PageHeader eyebrow="KI-Kundenservice" title="Einstellungen" subtitle="Betriebsmodus, Not-Aus, CS-Bot-Zugänge und Automatisierungen. Sicherheitskritische Änderungen nur für Owner/Admin und mit Bestätigung." />
      {error && <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>}
      {info && <div className="rounded-xl border border-[rgb(var(--color-success))]/30 bg-[rgb(var(--color-success))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-success))]">{info}</div>}

      {loading || !settings ? <p className="text-[13px] text-[var(--text-tertiary)]">Lädt …</p> : (
        <>
          {/* Betriebsmodus + Not-Aus */}
          <Card>
            <CardHeader title="Betriebsmodus & Not-Aus" />
            <CardBody>
              <div className="flex items-center gap-2 flex-wrap mb-3">
                <span className="text-[13px] text-[var(--text-secondary)]">Aktueller Modus:</span>
                <StatusPill tone={MODE_TONE[settings.mode]}>{CS_MODE_LABELS[settings.mode]}</StatusPill>
                {settings.killSwitch && <StatusPill tone="crit"><ShieldAlert size={12} className="inline mr-1" />NOT-AUS AKTIV</StatusPill>}
              </div>
              {isAdmin ? (
                <div className="flex flex-wrap items-center gap-2">
                  {(['setup', 'test', 'production'] as CsMode[]).map((mde) => (
                    <Button key={mde} variant={settings.mode === mde ? 'primary' : 'secondary'} size="sm" loading={busy} disabled={settings.mode === mde} onClick={() => changeMode(mde)}>{CS_MODE_LABELS[mde]}</Button>
                  ))}
                  <span className="mx-1 h-5 w-px bg-[var(--border-color)]" />
                  <Button variant={settings.killSwitch ? 'secondary' : 'danger'} size="sm" leftIcon={<Power size={14} />} loading={busy} onClick={toggleKill}>
                    {settings.killSwitch ? 'Not-Aus deaktivieren' : 'NOT-AUS aktivieren'}
                  </Button>
                </div>
              ) : <p className="text-[12px] text-[var(--text-tertiary)]">Nur Owner/Admin dürfen Modus und Not-Aus ändern.</p>}
              <p className="text-[12px] text-[var(--text-tertiary)] mt-3">Einrichtung/Test: keine echten externen Aktionen (Ausführungen simuliert). Produktiv: nur ausdrücklich freigeschaltete Integrationen + freigegebene Aktionen.</p>
            </CardBody>
          </Card>

          {/* Konfiguration */}
          <Card>
            <CardHeader title="Automatisierungen" />
            <CardBody>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <Field label="E-Mail-Wartezeit (Minuten)" hint="Frühester Versand nach Kundennachricht">{(id) => <Input id={id} type="number" defaultValue={settings.waitMinutes} disabled={!isAdmin} onBlur={(e) => isAdmin && Number(e.target.value) !== settings.waitMinutes && saveConfig({ waitMinutes: Number(e.target.value) })} />}</Field>
                <Field label="Erste Wiedervorlage (Stunden)">{(id) => <Input id={id} type="number" defaultValue={settings.firstReminderHours} disabled={!isAdmin} onBlur={(e) => isAdmin && Number(e.target.value) !== settings.firstReminderHours && saveConfig({ firstReminderHours: Number(e.target.value) })} />}</Field>
              </div>
              <div className="flex flex-col gap-3 mt-4">
                <div className="flex items-start gap-3"><Toggle checked={settings.reminderIntervalsEnabled} onChange={(v) => isAdmin && saveConfig({ reminderIntervalsEnabled: v })} label="Weitere Erinnerungsintervalle" /><div className="flex flex-col"><span className="text-[14px] text-[var(--text-primary)]">Weitere Erinnerungsintervalle</span><span className="text-[12px] text-[var(--text-secondary)]">Zusätzliche Wiedervorlagen nach der ersten (standardmäßig aus).</span></div></div>
                <div className="flex items-start gap-3"><Toggle checked={settings.emailSendEnabled} onChange={(v) => isAdmin && saveConfig({ emailSendEnabled: v })} label="E-Mail-Versand" /><div className="flex flex-col"><span className="text-[14px] text-[var(--text-primary)]">Echter E-Mail-Versand</span><span className="text-[12px] text-[var(--text-secondary)]">In dieser Phase deaktiviert lassen — keine produktiven Kunden-E-Mails.</span></div></div>
                <div className="flex items-start gap-3"><Toggle checked={!!settings.backlogEnabled} onChange={(v) => isAdmin && saveConfig({ backlogEnabled: v })} label="Rückstandsverarbeitung" /><div className="flex flex-col"><span className="text-[14px] text-[var(--text-primary)]">Automatische Rückstandsverarbeitung</span><span className="text-[12px] text-[var(--text-secondary)]">Arbeitet beim offiziellen Livegang ALLE unbeantworteten Alt-E-Mails beider Postfächer in Chargen ab (älteste zuerst). Erst nach der kontrollierten Testphase aktivieren; greift nur im Produktivbetrieb mit deaktiviertem Not-Aus.</span></div></div>
                <div className="flex items-start gap-3"><Toggle checked={!!settings.shopifyWriteEnabled} onChange={(v) => isAdmin && saveConfig({ shopifyWriteEnabled: v })} label="Shopify-Schreibzugriff" /><div className="flex flex-col"><span className="text-[14px] text-[var(--text-primary)]">Produktive Shopify-Schreibaktionen (Adressänderung)</span><span className="text-[12px] text-[var(--text-secondary)]">Für den ersten E-Mail-Test AUS lassen — dann sind ausschließlich E-Mail-Antworten möglich, keine Bestelländerungen. Erst für den späteren Adress-Test aktivieren.</span></div></div>
                <div className="flex items-start gap-3"><Toggle checked={!!settings.shopifyOrderNotesEnabled} onChange={(v) => isAdmin && saveConfig({ shopifyOrderNotesEnabled: v })} label="Shopify-Bestellnotizen" /><div className="flex flex-col"><span className="text-[14px] text-[var(--text-primary)]">Shopify-Bestellnotizen dokumentieren</span><span className="text-[12px] text-[var(--text-secondary)]">EIGENER Schalter nur für das Order-Note-Feld: Lea dokumentiert freigegebene Kundenservice-Vorgänge (Reklamation, Retoure, Ersatz, Storno, Adressänderung, Vereinbarungen) in der Bestellnotiz. Bestehende Notizen bleiben erhalten, es wird nur ergänzt. Aktiviert KEINE anderen Shopify-Schreibfunktionen. Solange aus: nur simuliert.</span></div></div>
                <div className="flex items-start gap-3"><Toggle checked={!!settings.marketingPaused} onChange={(v) => isAdmin && saveConfig({ marketingPaused: v })} label="Marketing-Postfach pausieren" /><div className="flex flex-col"><span className="text-[14px] text-[var(--text-primary)]">Marketing-Postfach pausieren</span><span className="text-[12px] text-[var(--text-secondary)]">Pausiert Import, Bearbeitung und Versand für das Marketing-Postfach (auch bereits importierte Marketing-Tickets) — ohne Datenverlust. Bei Fortsetzung werden zwischenzeitliche Mails regulär nachgeholt. Das Service-Postfach läuft unverändert weiter.</span></div></div>
              </div>
            </CardBody>
          </Card>

          {/* CS-Bot-Zugänge */}
          {isAdmin && (
            <Card>
              <CardHeader title="CS-Bot-Zugänge (Lea & Grokbot)" meta="Getrennt von den Knowledge-Center-Zugängen" actions={<Button variant="primary" size="sm" leftIcon={<Plus size={14} />} onClick={() => setCreating((v) => !v)}>Neuer Zugang</Button>} />
              <CardBody>
                {newToken && (
                  <div className="rounded-xl border border-[rgb(var(--color-warning))]/40 bg-[rgb(var(--color-warning))]/10 p-3 mb-3">
                    <p className="text-[13px] text-[rgb(var(--color-warning))] mb-2">Dieser Token wird <strong>nur jetzt</strong> angezeigt. Sicher speichern.</p>
                    <div className="flex items-center gap-2"><code className="flex-1 text-[13px] font-mono bg-[var(--bg-secondary)] px-3 py-2 rounded-lg break-all">{newToken}</code><Button variant="secondary" leftIcon={copied ? <Check size={14} /> : <Copy size={14} />} onClick={copyToken}>{copied ? 'Kopiert' : 'Kopieren'}</Button></div>
                    <Button variant="ghost" size="sm" className="mt-2" onClick={() => setNewToken(null)}>Schließen</Button>
                  </div>
                )}
                {creating && (
                  <div className="rounded-xl border border-[var(--border-color)] p-3 mb-3 grid grid-cols-1 md:grid-cols-3 gap-3">
                    <Field label="Name" required>{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="z. B. Lea Produktiv" autoFocus />}</Field>
                    <Field label="Rolle">{(id) => <Select id={id} value={role} onChange={(e) => setRole(e.target.value as any)}><option value="lea">Lea (Service)</option><option value="grokbot">Grokbot (QC/Freigabe)</option></Select>}</Field>
                    <Field label="Ablauf">{(id) => <Select id={id} value={expiry} onChange={(e) => setExpiry(e.target.value)}><option value="never">Unbefristet</option><option value="90">90 Tage</option><option value="365">1 Jahr</option></Select>}</Field>
                    <div className="md:col-span-3 flex gap-2"><Button variant="primary" size="sm" loading={busy} onClick={createCred}>Zugang anlegen</Button><Button variant="ghost" size="sm" onClick={() => setCreating(false)}>Abbrechen</Button></div>
                    <p className="md:col-span-3 text-[12px] text-[var(--text-tertiary)]">Die Berechtigungen (Scopes) werden strikt aus der Rolle abgeleitet — Lea kann nicht freigeben, Grokbot nicht versenden.</p>
                  </div>
                )}
                {creds.length === 0 ? <EmptyState icon={<KeyRound size={24} />} title="Noch keine CS-Bot-Zugänge" description="Lege Zugänge für Lea und Grokbot an." /> : (
                  <div className="flex flex-col gap-2">
                    {creds.map((c) => (
                      <div key={c.id} className="flex items-start gap-3 py-2 border-b border-[var(--border-color)] last:border-0">
                        <KeyRound size={16} className="text-[var(--text-tertiary)] mt-0.5" />
                        <div className="flex flex-col min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap"><span className="font-medium text-[var(--text-primary)]">{c.name}</span><span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-secondary)]">{c.botRole}</span>{c.status === 'active' ? <StatusPill tone="ok">aktiv</StatusPill> : <StatusPill tone="crit">{c.status}</StatusPill>}{c.scopes.map((s) => <span key={s} className="text-[10px] px-1 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-tertiary)]">{s}</span>)}</div>
                          <span className="text-[12px] text-[var(--text-secondary)] mt-0.5"><code className="font-mono">{c.tokenPrefix}…</code> · {c.requestCount} Zugriffe · {c.lastUsedAt ? `zuletzt ${dt(c.lastUsedAt)}` : 'nie genutzt'}</span>
                          {c.lastError && <span className="text-[12px] text-[rgb(var(--color-error))]">Fehler: {c.lastError}</span>}
                        </div>
                        {c.status === 'active' && <Button variant="ghost" size="sm" leftIcon={<Trash2 size={14} />} onClick={() => revoke(c.id, c.name)}>Widerrufen</Button>}
                      </div>
                    ))}
                  </div>
                )}
                <p className="text-[12px] text-[var(--text-tertiary)] mt-3">Basis-URL: <code className="font-mono">{csApi.botApiBaseUrl()}</code> · Doku: <a className="text-primary-600 hover:underline" href={csApi.openApiUrl()} target="_blank" rel="noreferrer">OpenAPI</a>. Knowledge-Center-Zugänge bleiben unverändert.</p>
              </CardBody>
            </Card>
          )}

          {/* Sicherheitsregeln */}
          <Card>
            <CardHeader title="Sicherheitsregeln (aktiv)" />
            <CardBody>
              <ul className="flex flex-col gap-1.5">
                {SECURITY_RULES.map((r, i) => <li key={i} className="text-[13px] text-[var(--text-secondary)] flex items-start gap-2"><ShieldCheck size={14} className="text-[rgb(var(--color-success))] mt-0.5 shrink-0" />{r}</li>)}
              </ul>
            </CardBody>
          </Card>
        </>
      )}
    </div>
  );
}
