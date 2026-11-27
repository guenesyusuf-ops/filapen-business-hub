'use client';

import { useEffect, useState } from 'react';
import { Plug, Mail, ShoppingBag, Truck, Music2, BookOpen } from 'lucide-react';
import { PageHeader, Card, CardBody, StatusPill } from '@/components/ds';
import { csApi, CsIntegration } from '@/lib/customer-service';

const META: Record<string, { label: string; icon: any; desc: string }> = {
  email: { label: 'E-Mail / Outlook', icon: Mail, desc: 'Posteingang/-ausgang für Kundenkommunikation' },
  shopify: { label: 'Shopify', icon: ShoppingBag, desc: 'Bestellungen, Adressen, Sendungsstatus' },
  dhl: { label: 'DHL', icon: Truck, desc: 'Retourenlabel, Sendungsverfolgung' },
  tiktok: { label: 'TikTok Shop', icon: Music2, desc: 'Bestellungen & Kommunikation TikTok' },
  'knowledge-center': { label: 'Knowledge Center', icon: BookOpen, desc: 'Freigegebenes Unternehmenswissen (Bot-API)' },
};
const STATUS: Record<string, { tone: 'ok' | 'warn' | 'crit' | 'neutral'; label: string }> = {
  connected: { tone: 'ok', label: 'Verbunden' }, not_connected: { tone: 'neutral', label: 'Nicht verbunden' },
  error: { tone: 'crit', label: 'Fehler' }, disabled: { tone: 'neutral', label: 'Deaktiviert' },
};
const dt = (d: string | null) => (d ? new Date(d).toLocaleString('de-DE') : '—');

export default function CsIntegrationsPage() {
  const [items, setItems] = useState<CsIntegration[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try { setItems(await csApi.listIntegrations()); } catch (e: any) { setError(e.message ?? 'Fehler'); } finally { setLoading(false); }
    })();
  }, []);

  return (
    <div className="max-w-4xl mx-auto px-4 py-6 flex flex-col gap-4">
      <PageHeader eyebrow="KI-Kundenservice" title="Integrationen" subtitle="Verbindungsstatus der externen Systeme. Produktive Schreibaktionen sind in dieser Phase NICHT aktiviert." />
      {error && <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>}

      {loading ? <p className="text-[13px] text-[var(--text-tertiary)]">Lädt …</p> : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {items.map((i) => {
            const meta = META[i.key] ?? { label: i.key, icon: Plug, desc: '' };
            const st = STATUS[i.status] ?? STATUS.not_connected;
            const Icon = meta.icon;
            return (
              <Card key={i.id}>
                <CardBody>
                  <div className="flex items-center gap-2"><Icon size={18} className="text-[var(--text-tertiary)]" /><span className="font-semibold text-[var(--text-primary)]">{meta.label}</span><div className="ml-auto"><StatusPill tone={st.tone}>{st.label}</StatusPill></div></div>
                  <p className="text-[12px] text-[var(--text-secondary)] mt-1">{meta.desc}</p>
                  <div className="text-[12px] text-[var(--text-tertiary)] mt-2 flex flex-col gap-0.5">
                    <span>Letzter erfolgreicher Zugriff: {dt(i.lastSuccessAt)}</span>
                    {i.lastError && <span className="text-[rgb(var(--color-error))]">Letzter Fehler: {i.lastError} ({dt(i.lastErrorAt)})</span>}
                    <span>Berechtigungen: {Array.isArray(i.permissions) && i.permissions.length ? i.permissions.join(', ') : (i.key === 'knowledge-center' ? 'Lesen (freigegebenes Wissen)' : 'keine (nicht eingerichtet)')}</span>
                  </div>
                  {i.status === 'not_connected' && <p className="text-[12px] text-[var(--text-tertiary)] mt-2 italic">Noch nicht implementiert — bewusst als „nicht verbunden" markiert.</p>}
                </CardBody>
              </Card>
            );
          })}
        </div>
      )}
      <p className="text-[12px] text-[var(--text-tertiary)]">Kritische Aktionen laufen künftig ausschließlich über die serverseitig kontrollierte Freigabelogik; die Bots können diese Kontrolle nicht durch Direktzugriff umgehen.</p>
    </div>
  );
}
