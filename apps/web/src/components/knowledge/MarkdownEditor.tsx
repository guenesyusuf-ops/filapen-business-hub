'use client';

import { useEffect, useState } from 'react';
import CodeMirror, { EditorView } from '@uiw/react-codemirror';
import { markdown } from '@codemirror/lang-markdown';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeSanitize from 'rehype-sanitize';
import { SegmentedControl } from '@/components/ds';
import { Eye, Pencil, Columns2 } from 'lucide-react';

type Mode = 'edit' | 'preview' | 'split';

const PROSE =
  'text-[14px] leading-relaxed text-[var(--text-primary)] ' +
  '[&_h1]:text-[22px] [&_h1]:font-bold [&_h1]:mt-4 [&_h1]:mb-2 ' +
  '[&_h2]:text-[18px] [&_h2]:font-semibold [&_h2]:mt-4 [&_h2]:mb-2 ' +
  '[&_h3]:text-[15px] [&_h3]:font-semibold [&_h3]:mt-3 [&_h3]:mb-1.5 ' +
  '[&_p]:my-2 [&_ul]:my-2 [&_ul]:pl-5 [&_ul]:list-disc [&_ol]:my-2 [&_ol]:pl-5 [&_ol]:list-decimal ' +
  '[&_li]:my-0.5 [&_a]:text-primary-600 [&_a]:underline ' +
  '[&_blockquote]:border-l-4 [&_blockquote]:border-[var(--border-color)] [&_blockquote]:pl-3 [&_blockquote]:text-[var(--text-secondary)] [&_blockquote]:italic ' +
  '[&_code]:bg-[var(--bg-secondary)] [&_code]:px-1 [&_code]:py-0.5 [&_code]:rounded [&_code]:text-[13px] ' +
  '[&_pre]:bg-[var(--bg-secondary)] [&_pre]:p-3 [&_pre]:rounded-lg [&_pre]:overflow-x-auto [&_pre]:my-2 ' +
  '[&_table]:w-full [&_table]:my-2 [&_table]:border-collapse ' +
  '[&_th]:border [&_th]:border-[var(--border-color)] [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:bg-[var(--bg-secondary)] ' +
  '[&_td]:border [&_td]:border-[var(--border-color)] [&_td]:px-2 [&_td]:py-1 ' +
  '[&_hr]:my-4 [&_hr]:border-[var(--border-color)] [&_strong]:font-semibold';

export function MarkdownPreview({ value }: { value: string }) {
  if (!value?.trim()) {
    return <p className="text-[14px] text-[var(--text-tertiary)] italic">Keine Vorschau — der Inhalt ist leer.</p>;
  }
  return (
    <div className={PROSE}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSanitize]}>
        {value}
      </ReactMarkdown>
    </div>
  );
}

export function MarkdownEditor({
  value,
  onChange,
  minHeight = 420,
}: {
  value: string;
  onChange: (v: string) => void;
  minHeight?: number;
}) {
  const [mode, setMode] = useState<Mode>('split');
  const [isDark, setIsDark] = useState(false);

  useEffect(() => {
    const check = () => setIsDark(document.documentElement.classList.contains('dark'));
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  const editor = (
    <div
      className="rounded-xl border border-[var(--border-color)] overflow-hidden bg-[var(--card-bg)]"
      style={{ minHeight }}
    >
      <CodeMirror
        value={value}
        onChange={onChange}
        extensions={[markdown(), EditorView.lineWrapping]}
        theme={isDark ? 'dark' : 'light'}
        minHeight={`${minHeight}px`}
        basicSetup={{ lineNumbers: false, foldGutter: false, highlightActiveLine: false }}
        placeholder="Inhalt in Markdown schreiben …"
      />
    </div>
  );

  const preview = (
    <div
      className="rounded-xl border border-[var(--border-color)] bg-[var(--card-bg)] p-4 overflow-y-auto"
      style={{ minHeight, maxHeight: minHeight + 200 }}
    >
      <MarkdownPreview value={value} />
    </div>
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex justify-end">
        <SegmentedControl<Mode>
          value={mode}
          onChange={setMode}
          ariaLabel="Editor-Ansicht"
          options={[
            { value: 'edit', label: 'Bearbeiten', icon: <Pencil size={14} /> },
            { value: 'split', label: 'Geteilt', icon: <Columns2 size={14} /> },
            { value: 'preview', label: 'Vorschau', icon: <Eye size={14} /> },
          ]}
        />
      </div>
      {mode === 'edit' && editor}
      {mode === 'preview' && preview}
      {mode === 'split' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {editor}
          {preview}
        </div>
      )}
    </div>
  );
}
