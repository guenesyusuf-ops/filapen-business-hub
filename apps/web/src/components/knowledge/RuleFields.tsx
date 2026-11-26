'use client';

import { Field, Input, Textarea } from '@/components/ds';
import { KcRuleStructured } from '@/lib/knowledge';

const FIELDS: Array<{ key: keyof KcRuleStructured; label: string; hint?: string; rows?: number }> = [
  { key: 'problem', label: 'Problemstellung', hint: 'Worum geht es?', rows: 2 },
  { key: 'trigger', label: 'WENN (Auslöser)', hint: 'In welcher Situation greift die Regel?', rows: 2 },
  { key: 'conditions', label: 'UND (Voraussetzungen)', hint: 'Was muss zusätzlich erfüllt sein?', rows: 2 },
  { key: 'checks', label: 'Notwendige Prüfungen', rows: 2 },
  { key: 'solution', label: 'DANN (Lösung)', hint: 'Was ist zu tun?', rows: 3 },
  { key: 'allowedActions', label: 'Erlaubte Maßnahmen', rows: 2 },
  { key: 'forbiddenActions', label: 'Nicht erlaubt', rows: 2 },
  { key: 'exceptions', label: 'Ausnahmen', rows: 2 },
  { key: 'escalation', label: 'Eskalation', hint: 'Wann eskalieren?', rows: 2 },
];

export function RuleFields({
  value,
  onChange,
  canWrite,
}: {
  value: KcRuleStructured;
  onChange: (next: KcRuleStructured) => void;
  canWrite: boolean;
}) {
  const set = (key: keyof KcRuleStructured, v: string) => onChange({ ...value, [key]: v });

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)] p-4">
      <p className="text-[13px] text-[var(--text-secondary)]">
        Strukturierte Wenn-dann-Regel. Aus diesen Feldern wird automatisch eine lesbare Markdown-Darstellung erzeugt.
        Dies ist eine Wissensdefinition — es werden keine Aktionen ausgelöst.
      </p>
      {FIELDS.map((f) => (
        <Field key={f.key} label={f.label} hint={f.hint}>
          {(id) => (
            <Textarea
              id={id}
              value={value[f.key] ?? ''}
              onChange={(e) => set(f.key, e.target.value)}
              rows={f.rows ?? 2}
              disabled={!canWrite}
            />
          )}
        </Field>
      ))}
      <Field label="Priorität" hint="z. B. niedrig / mittel / hoch">
        {(id) => (
          <Input id={id} value={value.priority ?? ''} onChange={(e) => set('priority', e.target.value)} disabled={!canWrite} />
        )}
      </Field>
    </div>
  );
}
