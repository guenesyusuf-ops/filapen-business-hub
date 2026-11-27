'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Lightbulb, Plus, ExternalLink, GitPullRequestArrow, ChevronUp, Bot } from 'lucide-react';
import { PageHeader, Button, Card, CardBody, Field, Input, Textarea, Select, StatusPill, EmptyState } from '@/components/ds';
import { useAuthStore } from '@/stores/auth';
import { SuggestionReview } from '@/components/knowledge/SuggestionReview';
import {
  knowledgeApi,
  KcSuggestion,
  KcSuggestionStatus,
  KcChangeType,
  KC_SUGGESTION_STATUS_LABELS,
  KC_CHANGE_TYPE_LABELS,
} from '@/lib/knowledge';

const STATUS_TONE: Record<KcSuggestionStatus, 'ok' | 'warn' | 'info' | 'crit' | 'neutral'> = {
  new: 'info',
  reviewing: 'warn',
  approved: 'ok',
  rejected: 'crit',
  deferred: 'neutral',
  converted: 'ok',
};

const CHANGE_TONE: Record<KcChangeType, string> = {
  create: 'bg-[rgb(var(--color-success))]/15 text-[rgb(var(--color-success))]',
  update: 'bg-primary-500/15 text-primary-600',
  extend: 'bg-[rgb(var(--color-warning))]/15 text-[rgb(var(--color-warning))]',
  archive: 'bg-[var(--bg-secondary)] text-[var(--text-secondary)]',
};

const MANUAL_STATUS: KcSuggestionStatus[] = ['new', 'reviewing', 'deferred', 'rejected'];

export default function KnowledgeSuggestionsPage() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const canWrite = user?.role !== 'viewer';

  const [items, setItems] = useState<KcSuggestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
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

  const onApplied = async () => {
    setExpanded(null);
    setInfo('Vorschlag freigegeben und angewendet. Wissen wurde aktualisiert (Versionshistorie erhalten).');
    await load();
  };

  const isApplied = (s: KcSuggestion) => !!s.appliedAt || s.status === 'converted';

  return (
    <div className="max-w-5xl mx-auto px-4 py-6 flex flex-col gap-5">
      <PageHeader
        eyebrow="Knowledge Center"
        title="Lernsystem"
        subtitle="Lernvorschläge prüfen und freigeben. Grokbot kann neues Wissen erstellen (create) oder bestehendes aktualisieren (update), ergänzen (extend) oder archivieren (archive) — nie selbst veröffentlichen."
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
      {info && (
        <div className="rounded-xl border border-[rgb(var(--color-success))]/30 bg-[rgb(var(--color-success))]/10 px-4 py-3 text-[14px] text-[rgb(var(--color-success))]">{info}</div>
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
          description="Hier landen Lernvorschläge von Grokbot und aus dem Team. Prüfe und gib sie frei — bestehendes Wissen wird dann versioniert aktualisiert."
        />
      ) : (
        <div className="flex flex-col gap-3">
          {items.map((s) => {
            const applied = isApplied(s);
            const open = expanded === s.id;
            return (
              <Card key={s.id}>
                <CardBody>
                  <div className="flex items-start gap-3">
                    {s.actorType === 'bot' ? (
                      <Bot size={18} className="text-primary-600 mt-0.5 shrink-0" />
                    ) : (
                      <Lightbulb size={18} className="text-[var(--text-tertiary)] mt-0.5 shrink-0" />
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className={`text-[11px] font-semibold px-1.5 py-0.5 rounded ${CHANGE_TONE[s.changeType]}`}>
                          {KC_CHANGE_TYPE_LABELS[s.changeType]}
                        </span>
                        <span className="font-semibold text-[var(--text-primary)]">{s.title}</span>
                        <StatusPill tone={STATUS_TONE[s.status]}>{KC_SUGGESTION_STATUS_LABELS[s.status]}</StatusPill>
                        {s.changeType !== 'create' && s.targetArticleIds.length > 0 && (
                          <span className="text-[11px] text-[var(--text-tertiary)]">{s.targetArticleIds.length} Eintrag/Einträge betroffen</span>
                        )}
                      </div>
                      {s.problem && <p className="text-[13px] text-[var(--text-secondary)] mt-1">{s.problem}</p>}
                      {s.rationale && (
                        <p className="text-[13px] text-[var(--text-secondary)] mt-1"><span className="text-[var(--text-tertiary)]">Begründung: </span>{s.rationale}</p>
                      )}
                      <div className="text-[12px] text-[var(--text-tertiary)] mt-2">
                        {s.createdByName ?? (s.actorType === 'bot' ? 'Bot' : 'System')} · {new Date(s.createdAt).toLocaleDateString('de-DE')}
                        {applied && s.appliedByName && ` · freigegeben von ${s.appliedByName}${s.appliedAt ? ` am ${new Date(s.appliedAt).toLocaleDateString('de-DE')}` : ''}`}
                      </div>
                    </div>
                    {canWrite && (
                      <div className="flex flex-col items-end gap-2 shrink-0">
                        {applied ? (
                          s.convertedArticleId ? (
                            <Button variant="ghost" size="sm" leftIcon={<ExternalLink size={14} />} onClick={() => router.push(`/knowledge-center/articles/${s.convertedArticleId}`)}>
                              Eintrag öffnen
                            </Button>
                          ) : (
                            <span className="text-[12px] text-[rgb(var(--color-success))]">✓ angewendet</span>
                          )
                        ) : (
                          <>
                            <Button
                              variant={open ? 'secondary' : 'primary'}
                              size="sm"
                              leftIcon={open ? <ChevronUp size={14} /> : <GitPullRequestArrow size={14} />}
                              onClick={() => setExpanded(open ? null : s.id)}
                            >
                              {open ? 'Schließen' : 'Prüfen & Freigeben'}
                            </Button>
                            <Select value={s.status} onChange={(e) => setStatus(s.id, e.target.value as KcSuggestionStatus)} className="w-36">
                              {MANUAL_STATUS.map((k) => (
                                <option key={k} value={k}>{KC_SUGGESTION_STATUS_LABELS[k]}</option>
                              ))}
                            </Select>
                          </>
                        )}
                      </div>
                    )}
                  </div>

                  {open && canWrite && !applied && (
                    <SuggestionReview suggestion={s} onApplied={onApplied} onError={(m) => setError(m)} />
                  )}
                </CardBody>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
