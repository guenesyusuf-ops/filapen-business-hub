'use client';

import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, AlertTriangle, Loader2, FileText, Archive } from 'lucide-react';
import { Button, Textarea, Input, Select } from '@/components/ds';
import {
  knowledgeApi,
  KcSuggestion,
  KcSuggestionReview,
  KcSuggestionReviewTarget,
  KcChangeType,
  KC_CHANGE_TYPE_LABELS,
  KC_CONTENT_TYPE_LABELS,
  KcContentType,
} from '@/lib/knowledge';

/** Einfache zeilenbasierte Diff-Berechnung (LCS) für die Hervorhebung. */
type DiffLine = { type: 'same' | 'add' | 'del'; text: string };
function diffLines(oldStr: string, newStr: string): DiffLine[] {
  const a = (oldStr || '').split('\n');
  const b = (newStr || '').split('\n');
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ type: 'same', text: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: 'del', text: a[i] }); i++; }
    else { out.push({ type: 'add', text: b[j] }); j++; }
  }
  while (i < n) out.push({ type: 'del', text: a[i++] });
  while (j < m) out.push({ type: 'add', text: b[j++] });
  return out;
}

function DiffView({ oldStr, newStr }: { oldStr: string; newStr: string }) {
  const lines = useMemo(() => diffLines(oldStr, newStr), [oldStr, newStr]);
  return (
    <div className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)]/40 p-2 font-mono text-[12px] leading-relaxed overflow-x-auto max-h-80 overflow-y-auto">
      {lines.map((l, idx) => (
        <div
          key={idx}
          className={
            l.type === 'add'
              ? 'bg-[rgb(var(--color-success))]/12 text-[rgb(var(--color-success))] whitespace-pre-wrap'
              : l.type === 'del'
              ? 'bg-[rgb(var(--color-error))]/12 text-[rgb(var(--color-error))] line-through whitespace-pre-wrap'
              : 'text-[var(--text-secondary)] whitespace-pre-wrap'
          }
        >
          <span className="select-none opacity-60 mr-2">{l.type === 'add' ? '+' : l.type === 'del' ? '−' : ' '}</span>
          {l.text || ' '}
        </div>
      ))}
    </div>
  );
}

interface EditState {
  // für create
  title: string;
  content: string;
  contentType: KcContentType;
  // für update/extend/archive: je articleId bearbeitbarer Inhalt/Titel
  perTarget: Record<string, { proposedTitle: string; proposedContent: string }>;
}

export function SuggestionReview({
  suggestion,
  onApplied,
  onError,
}: {
  suggestion: KcSuggestion;
  onApplied: () => void;
  onError: (msg: string) => void;
}) {
  const changeType = suggestion.changeType as KcChangeType;
  const [review, setReview] = useState<KcSuggestionReview | null>(null);
  const [loading, setLoading] = useState(true);
  const [applying, setApplying] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [edit, setEdit] = useState<EditState>({ title: suggestion.title, content: '', contentType: 'rule', perTarget: {} });

  useEffect(() => {
    (async () => {
      try {
        const r = await knowledgeApi.reviewSuggestion(suggestion.id);
        setReview(r);
        // Editierfelder vorbelegen
        const perTarget: EditState['perTarget'] = {};
        for (const t of r.targets) {
          perTarget[t.articleId] = {
            proposedTitle: t.proposedTitle ?? t.current?.title ?? '',
            proposedContent: t.proposedContent ?? '',
          };
        }
        const createContent =
          [r.problem && `## Problemstellung\n\n${r.problem}`, r.proposedSolution && `## Vorgeschlagene Lösung\n\n${r.proposedSolution}`, r.rationale && `## Begründung\n\n${r.rationale}`, r.source && `## Quelle\n\n${r.source}`]
            .filter(Boolean)
            .join('\n\n') || '';
        setEdit({ title: r.title, content: createContent, contentType: 'rule', perTarget });
      } catch (e: any) {
        onError(e.message ?? 'Review konnte nicht geladen werden');
      } finally {
        setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggestion.id]);

  // acknowledge=true: aktuelle Version jedes geänderten Ziels ausdrücklich bestätigen
  // (nur nach erneuter Prüfung der frischen Vorschau).
  const apply = async (acknowledge = false) => {
    setApplying(true);
    setConflict(null);
    setApplyError(null);
    try {
      let body;
      if (changeType === 'create') {
        body = { changes: [{ articleId: 'new', proposedTitle: edit.title, proposedContent: edit.content }], contentType: edit.contentType };
      } else {
        body = {
          changes: (review?.targets ?? []).map((t) => ({
            articleId: t.articleId,
            proposedTitle: edit.perTarget[t.articleId]?.proposedTitle ?? null,
            proposedContent: changeType === 'archive' ? null : edit.perTarget[t.articleId]?.proposedContent ?? null,
            ...(acknowledge && t.current?.versionNum != null ? { acknowledgedVersion: t.current.versionNum } : {}),
          })),
        };
      }
      await knowledgeApi.applySuggestion(suggestion.id, body);
      onApplied();
    } catch (e: any) {
      const msg = e.message ?? 'Freigabe fehlgeschlagen';
      if (/geändert|konflikt|prüfen/i.test(msg)) {
        setConflict(msg);
        // frische Vorschau nachladen, damit der aktuelle Inhalt angezeigt wird (erneuter Vergleich)
        try {
          const r = await knowledgeApi.reviewSuggestion(suggestion.id);
          setReview(r);
          setEdit((s) => {
            const perTarget = { ...s.perTarget };
            for (const t of r.targets) if (!perTarget[t.articleId]) perTarget[t.articleId] = { proposedTitle: t.proposedTitle ?? t.current?.title ?? '', proposedContent: t.proposedContent ?? '' };
            return { ...s, perTarget };
          });
        } catch {
          /* Vorschau-Reload optional */
        }
      } else {
        setApplyError(msg);
      }
    } finally {
      setApplying(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-[13px] text-[var(--text-tertiary)] py-3">
        <Loader2 size={14} className="animate-spin" /> Lädt Vergleich …
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 mt-3 border-t border-[var(--border-color)] pt-4">
      {/* Mögliche Dubletten (nur create) */}
      {changeType === 'create' && (review?.possibleDuplicates?.length ?? 0) > 0 && (
        <div className="rounded-xl border border-[rgb(var(--color-warning))]/40 bg-[rgb(var(--color-warning))]/10 px-3 py-2.5 flex flex-col gap-1.5">
          <span className="text-[13px] font-semibold text-[rgb(var(--color-warning))] inline-flex items-center gap-1">
            <AlertTriangle size={14} /> Mögliche Dubletten gefunden
          </span>
          <p className="text-[12px] text-[var(--text-secondary)]">
            Es gibt ähnliche aktive Einträge. Prüfe, ob statt eines neuen Eintrags eine Aktualisierung (update) oder Ergänzung (extend) eines bestehenden sinnvoller ist.
          </p>
          <div className="flex flex-col gap-1 mt-1">
            {review!.possibleDuplicates!.map((d) => (
              <a
                key={d.id}
                href={`/knowledge-center/articles/${d.id}`}
                target="_blank"
                rel="noreferrer"
                className="text-[13px] text-primary-600 hover:underline inline-flex items-center gap-2"
              >
                <code className="font-mono text-[11px] text-[var(--text-tertiary)]">{d.knowledgeId}</code>
                <span className="truncate">{d.title}</span>
                <span className="text-[11px] text-[var(--text-tertiary)]">({Math.round(d.score * 100)}% · {d.reasons.join(', ') || 'ähnlich'})</span>
              </a>
            ))}
          </div>
        </div>
      )}

      {/* CREATE */}
      {changeType === 'create' && (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 md:grid-cols-[1fr_200px] gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[12px] font-semibold text-[var(--text-secondary)]">Titel</span>
              <Input value={edit.title} onChange={(e) => setEdit((s) => ({ ...s, title: e.target.value }))} />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[12px] font-semibold text-[var(--text-secondary)]">Typ</span>
              <Select value={edit.contentType} onChange={(e) => setEdit((s) => ({ ...s, contentType: e.target.value as KcContentType }))}>
                {Object.entries(KC_CONTENT_TYPE_LABELS).map(([v, l]) => (
                  <option key={v} value={v}>{l}</option>
                ))}
              </Select>
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] font-semibold text-[var(--text-secondary)]">Inhalt (bearbeitbar vor Freigabe)</span>
            <Textarea rows={10} value={edit.content} onChange={(e) => setEdit((s) => ({ ...s, content: e.target.value }))} className="font-mono text-[13px]" />
          </label>
          <p className="text-[12px] text-[var(--text-tertiary)]">Wird bei Freigabe als <strong>neuer, aktiver</strong> Wissenseintrag angelegt.</p>
        </div>
      )}

      {/* UPDATE / EXTEND / ARCHIVE */}
      {changeType !== 'create' &&
        (review?.targets ?? []).map((t) => (
          <TargetReview
            key={t.articleId}
            target={t}
            changeType={changeType}
            value={edit.perTarget[t.articleId] ?? { proposedTitle: '', proposedContent: '' }}
            onChange={(v) => setEdit((s) => ({ ...s, perTarget: { ...s.perTarget, [t.articleId]: v } }))}
          />
        ))}

      {applyError && (
        <div className="rounded-lg border border-[rgb(var(--color-error))]/40 bg-[rgb(var(--color-error))]/10 px-3 py-2 text-[13px] text-[rgb(var(--color-error))] flex items-start gap-2">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span>{applyError}</span>
        </div>
      )}

      {conflict && (
        <div className="rounded-lg border border-[rgb(var(--color-warning))]/40 bg-[rgb(var(--color-warning))]/10 px-3 py-2 text-[13px] text-[rgb(var(--color-warning))] flex items-start gap-2">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <div className="flex flex-col gap-2">
            <span>{conflict} Die Vorschau oben zeigt jetzt den aktuellen Stand — bitte prüfen, ggf. anpassen und dann bestätigen.</span>
            <Button variant="danger" size="sm" loading={applying} onClick={() => apply(true)}>
              Aktuelle Version geprüft — jetzt anwenden
            </Button>
          </div>
        </div>
      )}

      <div className="flex gap-2">
        <Button
          variant="primary"
          leftIcon={changeType === 'archive' ? <Archive size={15} /> : <CheckCircle2 size={15} />}
          loading={applying}
          onClick={() => apply(false)}
        >
          {changeType === 'archive' ? 'Archivieren & freigeben' : 'Freigeben & anwenden'}
        </Button>
      </div>
    </div>
  );
}

function TargetReview({
  target,
  changeType,
  value,
  onChange,
}: {
  target: KcSuggestionReviewTarget;
  changeType: KcChangeType;
  value: { proposedTitle: string; proposedContent: string };
  onChange: (v: { proposedTitle: string; proposedContent: string }) => void;
}) {
  const [showDiff, setShowDiff] = useState(true);
  const current = target.current?.content ?? '';
  const preview = changeType === 'extend' ? (current ? `${current}\n\n` : '') + value.proposedContent : value.proposedContent;

  return (
    <div className="rounded-xl border border-[var(--border-color)] p-3 flex flex-col gap-2">
      <div className="flex items-center gap-2 flex-wrap">
        <FileText size={15} className="text-[var(--text-tertiary)]" />
        <code className="font-mono text-[12px] text-[var(--text-secondary)]">{target.knowledgeId}</code>
        <span className="font-medium text-[var(--text-primary)]">{target.current?.title ?? '(nicht gefunden)'}</span>
        <span className="text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg-secondary)] text-[var(--text-secondary)]">
          v{target.current?.versionNum ?? '—'}
        </span>
        {target.changedSinceBase && (
          <span className="text-[11px] px-1.5 py-0.5 rounded bg-[rgb(var(--color-warning))]/15 text-[rgb(var(--color-warning))] inline-flex items-center gap-1">
            <AlertTriangle size={11} /> seit Einreichung geändert (Basis v{target.baseVersionNum})
          </span>
        )}
      </div>

      {target.note && <p className="text-[12px] text-[var(--text-tertiary)]">Hinweis von Grokbot: {target.note}</p>}

      {changeType === 'archive' ? (
        <p className="text-[13px] text-[var(--text-secondary)]">
          Dieser Eintrag wird <strong>archiviert</strong> (Versionshistorie bleibt erhalten, nicht mehr über die Bot-API sichtbar).
        </p>
      ) : (
        <>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] font-semibold text-[var(--text-secondary)]">
              {changeType === 'extend' ? 'Ergänzung (wird angehängt)' : 'Neuer Inhalt (bearbeitbar)'}
            </span>
            <Textarea
              rows={6}
              value={value.proposedContent}
              onChange={(e) => onChange({ ...value, proposedContent: e.target.value })}
              className="font-mono text-[13px]"
            />
          </label>
          <button
            type="button"
            onClick={() => setShowDiff((v) => !v)}
            className="text-[12px] text-primary-600 hover:underline self-start"
          >
            {showDiff ? 'Unterschiede ausblenden' : 'Unterschiede anzeigen'}
          </button>
          {showDiff && <DiffView oldStr={current} newStr={preview} />}
        </>
      )}
    </div>
  );
}
