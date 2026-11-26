'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Lightbulb, Plus, ArrowRight, ExternalLink } from 'lucide-react';
import { PageHeader, Button, Card, CardBody, Field, Input, Textarea, Select, StatusPill, EmptyState } from '@/components/ds';
import { useAuthStore } from '@/stores/auth';
import { knowledgeApi, KcSuggestion, KcSuggestionStatus, KC_SUGGESTION_STATUS_LABELS } from '@/lib/knowledge';

const STATUS_TONE: Record<KcSuggestionStatus, 'ok' | 'warn' | 'info' | 'crit' | 'neutral'> = {
  new: 'info',
  reviewing: 'warn',
  approved: 'ok',
  rejected: 'crit',
  deferred: 'neutral',
  converted: 'ok',
};

export default function KnowledgeSuggestionsPage() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const canWrite = user?.role !== 'viewer';

  const [items, setItems] = useState<KcSuggestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ title: '', problem: '', proposedSolution: '', rationale: '', source: '' });

  const load = async () => {
    setLoading(true);
    try {
      setError(null);
      setItems(await knowledgeApi.listSuggestions());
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
    if (!form.title.trim()) return;
    setSaving(true);
    try {
      await knowledgeApi.createSuggestion({
        title: form.title.trim(),
        problem: form.problem || null,
        proposedSolution: form.proposedSolution || null,
        rationale: form.rationale || null,
        source: form.source || null,
      });
      setForm({ title: '', problem: '', proposedSolution: '', rationale: '', source: '' });
      setCreating(false);
      await load();
    } catch (e: any) {
      setError(e.message ?? 'Konnte nicht angelegt werden');
    } finally {
      setSaving(false);
    }
  };

  const setStatus = async (id: string, status: KcSuggestionStatus) => {
    try {
      await knowledgeApi.setSuggestionStatus(id, status);
      await load();
    } catch (e: any) {
      setError(e.message ?? 'Status konnte nicht geändert werden');
    }
  };

  const convert = async (id: string) => {
    if (!window.confirm('Aus diesem Vorschlag einen Wissenseintrag (Entwurf) erstellen?')) return;
    try {
      const res = await knowledgeApi.convertSuggestion(id, { contentType: 'rule' });
      router.push(`/knowledge-center/articles/${res.article.id}`);
    } catch (e: any) {
      setError(e.message ?? 'Übernahme fehlgeschlagen');
    }
  };

  return (
    <div className="max-w-5xl mx-auto px-4 py-6 flex flex-col gap-5">
      <PageHeader
        eyebrow="Knowledge Center"
        title="Lernsystem"
        subtitle="Regelvorschläge sammeln und bei Bedarf in Wissenseinträge übernehmen. Grokbot kann später per API einreichen."
        actions={
          canWrite && (
            <Button variant="primary" leftIcon={<Plus size={16} />} onClick={() => setCreating((v) => !v)}>
              Neuer Vorschlag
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
            <div className="flex flex-col gap-4">
              <Field label="Titel" required>{(id) => <Input id={id} value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} autoFocus />}</Field>
              <Field label="Problemstellung">{(id) => <Textarea id={id} rows={2} value={form.problem} onChange={(e) => setForm((f) => ({ ...f, problem: e.target.value }))} />}</Field>
              <Field label="Vorgeschlagene Lösung">{(id) => <Textarea id={id} rows={3} value={form.proposedSolution} onChange={(e) => setForm((f) => ({ ...f, proposedSolution: e.target.value }))} />}</Field>
              <Field label="Begründung">{(id) => <Textarea id={id} rows={2} value={form.rationale} onChange={(e) => setForm((f) => ({ ...f, rationale: e.target.value }))} />}</Field>
              <Field label="Quelle (optional)">{(id) => <Input id={id} value={form.source} onChange={(e) => setForm((f) => ({ ...f, source: e.target.value }))} />}</Field>
            </div>
            <div className="flex gap-2 mt-4">
              <Button variant="primary" loading={saving} onClick={create}>Vorschlag speichern</Button>
              <Button variant="ghost" onClick={() => setCreating(false)}>Abbrechen</Button>
            </div>
          </CardBody>
        </Card>
      )}

      {loading ? (
        <p className="text-[14px] text-[var(--text-tertiary)]">Lädt …</p>
      ) : items.length === 0 ? (
        <EmptyState
          icon={<Lightbulb size={28} />}
          title="Noch keine Vorschläge"
          description="Sammle hier Verbesserungs- und Regelvorschläge. Genehmigte Vorschläge lassen sich per Klick in einen Wissenseintrag übernehmen."
        />
      ) : (
        <div className="flex flex-col gap-3">
          {items.map((s) => (
            <Card key={s.id}>
              <CardBody>
                <div className="flex items-start gap-3">
                  <Lightbulb size={18} className="text-[var(--text-tertiary)] mt-0.5 shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-[var(--text-primary)]">{s.title}</span>
                      <StatusPill tone={STATUS_TONE[s.status]}>{KC_SUGGESTION_STATUS_LABELS[s.status]}</StatusPill>
                    </div>
                    {s.problem && <p className="text-[13px] text-[var(--text-secondary)] mt-1">{s.problem}</p>}
                    {s.proposedSolution && (
                      <p className="text-[13px] text-[var(--text-primary)] mt-1">
                        <span className="text-[var(--text-tertiary)]">Lösung: </span>{s.proposedSolution}
                      </p>
                    )}
                    <div className="text-[12px] text-[var(--text-tertiary)] mt-2">
                      {s.createdByName ?? (s.actorType === 'bot' ? 'Bot' : 'System')} · {new Date(s.createdAt).toLocaleDateString('de-DE')}
                    </div>
                  </div>
                  {canWrite && (
                    <div className="flex flex-col items-end gap-2 shrink-0">
                      {s.status !== 'converted' ? (
                        <>
                          <Select value={s.status} onChange={(e) => setStatus(s.id, e.target.value as KcSuggestionStatus)} className="w-40">
                            {(Object.keys(KC_SUGGESTION_STATUS_LABELS) as KcSuggestionStatus[])
                              .filter((k) => k !== 'converted')
                              .map((k) => (
                                <option key={k} value={k}>{KC_SUGGESTION_STATUS_LABELS[k]}</option>
                              ))}
                          </Select>
                          <Button variant="secondary" size="sm" rightIcon={<ArrowRight size={14} />} onClick={() => convert(s.id)}>
                            In Eintrag übernehmen
                          </Button>
                        </>
                      ) : (
                        s.convertedArticleId && (
                          <Button
                            variant="ghost"
                            size="sm"
                            leftIcon={<ExternalLink size={14} />}
                            onClick={() => router.push(`/knowledge-center/articles/${s.convertedArticleId}`)}
                          >
                            Eintrag öffnen
                          </Button>
                        )
                      )}
                    </div>
                  )}
                </div>
              </CardBody>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
