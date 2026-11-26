'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Boxes, Plus, Box, ChevronRight } from 'lucide-react';
import { PageHeader, Button, Card, CardBody, Field, Input, Toggle, EmptyState } from '@/components/ds';
import { useAuthStore } from '@/stores/auth';
import { knowledgeApi, KcProduct } from '@/lib/knowledge';

export default function KnowledgeProductsPage() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const canWrite = user?.role !== 'viewer';

  const [products, setProducts] = useState<KcProduct[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [sku, setSku] = useState('');
  const [responsible, setResponsible] = useState('');
  const [standardSections, setStandardSections] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      setError(null);
      setProducts(await knowledgeApi.listProducts());
    } catch (e: any) {
      setError(e.message ?? 'Fehler beim Laden');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const create = async () => {
    if (!name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const created = await knowledgeApi.createProduct({
        name: name.trim(),
        sku: sku.trim() || undefined,
        responsibleName: responsible.trim() || undefined,
        createStandardSections: standardSections,
      });
      router.push(`/knowledge-center/products/${created.id}`);
    } catch (e: any) {
      setError(e.message ?? 'Produkt konnte nicht angelegt werden');
      setSaving(false);
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 flex flex-col gap-5">
      <PageHeader
        eyebrow="Knowledge Center"
        title="Produkte"
        subtitle="Vollständige Produktwissensakten — je Produkt ein Ordner mit allen Standardbereichen."
        actions={
          canWrite && (
            <Button variant="primary" leftIcon={<Plus size={16} />} onClick={() => setCreating((v) => !v)}>
              Neues Produkt
            </Button>
          )
        }
      />

      {error && (
        <div className="rounded-xl border border-[rgb(var(--color-error))]/30 bg-[rgb(var(--color-error))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-error))]">{error}</div>
      )}

      {creating && canWrite && (
        <Card>
          <CardBody>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Field label="Produktname" required>
                {(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="z. B. Filapen 3D-Stift" autoFocus />}
              </Field>
              <Field label="SKU (optional)">
                {(id) => <Input id={id} value={sku} onChange={(e) => setSku(e.target.value)} />}
              </Field>
              <Field label="Verantwortlich (optional)">
                {(id) => <Input id={id} value={responsible} onChange={(e) => setResponsible(e.target.value)} />}
              </Field>
              <div className="flex items-center gap-3 md:col-span-2">
                <Toggle checked={standardSections} onChange={setStandardSections} label="Standard-Wissensbereiche als Entwürfe anlegen" />
                <span className="text-[14px] text-[var(--text-primary)]">Standard-Wissensbereiche als Entwürfe anlegen</span>
              </div>
            </div>
            <div className="flex gap-2 mt-4">
              <Button variant="primary" loading={saving} onClick={create}>Produktakte anlegen</Button>
              <Button variant="ghost" onClick={() => setCreating(false)}>Abbrechen</Button>
            </div>
          </CardBody>
        </Card>
      )}

      {loading ? (
        <p className="text-[14px] text-[var(--text-tertiary)]">Lädt …</p>
      ) : products.length === 0 ? (
        <EmptyState
          icon={<Boxes size={28} />}
          title="Noch keine Produktakten"
          description="Lege dein erstes Produkt an — die Standardstruktur (Bedienung, FAQ, Fehlerdiagnose, Ersatz, Garantie …) wird automatisch erstellt."
        />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {products.map((p) => (
            <button
              key={p.id}
              onClick={() => router.push(`/knowledge-center/products/${p.id}`)}
              className="text-left rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)] p-4 hover:shadow-md transition-shadow"
            >
              <div className="flex items-center gap-3">
                {p.imageUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={p.imageUrl} alt={p.name} className="w-10 h-10 rounded-lg object-cover border border-[var(--border-color)]" />
                ) : (
                  <div className="w-10 h-10 rounded-lg bg-[var(--bg-secondary)] grid place-items-center text-[var(--text-tertiary)]"><Box size={18} /></div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-[var(--text-primary)] truncate">{p.name}</div>
                  {p.sku && <div className="text-[12px] text-[var(--text-secondary)]">SKU {p.sku}</div>}
                </div>
                <ChevronRight size={16} className="text-[var(--text-tertiary)]" />
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
