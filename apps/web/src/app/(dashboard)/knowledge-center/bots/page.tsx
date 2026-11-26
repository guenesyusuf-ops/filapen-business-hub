'use client';

import { useEffect, useState } from 'react';
import { Bot, Plus, Copy, Check, ShieldAlert, Trash2, KeyRound } from 'lucide-react';
import { PageHeader, Button, Card, CardBody, CardHeader, Field, Input, Select, Toggle, StatusPill, EmptyState } from '@/components/ds';
import { useAuthStore } from '@/stores/auth';
import { knowledgeApi, KcBotCredential } from '@/lib/knowledge';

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
  const [copied, setCopied] = useState(false);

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

  const copyToken = async () => {
    if (!newToken) return;
    try {
      await navigator.clipboard.writeText(newToken);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* Clipboard evtl. nicht verfügbar */
    }
  };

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
        subtitle="API-Zugänge für KI-Assistenten (Grokbot, Kundenservice-Bot). Sie lesen nur freigegebenes Wissen; keiner darf Regeln veröffentlichen."
        actions={
          <Button variant="primary" leftIcon={<Plus size={16} />} onClick={() => setCreating((v) => !v)}>
            Neuer Zugang
          </Button>
        }
      />

      {error && (
        <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>
      )}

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
              <Button variant="secondary" leftIcon={copied ? <Check size={14} /> : <Copy size={14} />} onClick={copyToken}>
                {copied ? 'Kopiert' : 'Kopieren'}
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
              <Field label="Name" required>{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="z. B. Grokbot" autoFocus />}</Field>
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
                    <span className="text-[14px] text-[var(--text-primary)]">Lesen</span>
                    <span className="text-[12px] text-[var(--text-secondary)]">Freigegebenes Wissen abrufen — für jeden Bot nötig.</span>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <Toggle checked={canSuggest} onChange={setCanSuggest} label="Vorschläge einreichen" />
                  <div className="flex flex-col">
                    <span className="text-[14px] text-[var(--text-primary)]">Vorschläge einreichen</span>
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

      {loading ? (
        <p className="text-[14px] text-[var(--text-tertiary)]">Lädt …</p>
      ) : items.length === 0 ? (
        <EmptyState icon={<Bot size={28} />} title="Noch keine Bot-Zugänge" description="Lege einen Zugang an, damit Grokbot oder der Kundenservice-Bot das freigegebene Wissen abrufen können." />
      ) : (
        <div className="flex flex-col gap-3">
          {items.map((c) => (
            <Card key={c.id}>
              <CardBody>
                <div className="flex items-center gap-3">
                  <KeyRound size={18} className="text-[var(--text-tertiary)] shrink-0" />
                  <div className="flex flex-col min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-[var(--text-primary)]">{c.name}</span>
                      {c.active ? <StatusPill tone="ok">Aktiv</StatusPill> : <StatusPill tone="crit">Widerrufen</StatusPill>}
                      {c.scopes.map((s) => (
                        <span key={s} className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-secondary)]">{s}</span>
                      ))}
                    </div>
                    <span className="text-[12px] text-[var(--text-secondary)] mt-0.5">
                      <code className="font-mono">{c.tokenPrefix}…</code>
                      {c.expiresAt && ` · läuft ab ${new Date(c.expiresAt).toLocaleDateString('de-DE')}`}
                      {c.lastUsedAt ? ` · zuletzt genutzt ${new Date(c.lastUsedAt).toLocaleDateString('de-DE')}` : ' · noch nie genutzt'}
                    </span>
                  </div>
                  {c.active && (
                    <Button variant="ghost" size="sm" leftIcon={<Trash2 size={14} />} onClick={() => revoke(c.id, c.name)}>
                      Widerrufen
                    </Button>
                  )}
                </div>
              </CardBody>
            </Card>
          ))}
        </div>
      )}

      <p className="text-[12px] text-[var(--text-tertiary)]">
        Bot-Endpunkte (Lesen): <code className="font-mono">/api/knowledge-center/bot/…</code> mit Header{' '}
        <code className="font-mono">Authorization: Bearer kcb_…</code>. Noch keine echte Bot-Anbindung aktiv.
      </p>
    </div>
  );
}
