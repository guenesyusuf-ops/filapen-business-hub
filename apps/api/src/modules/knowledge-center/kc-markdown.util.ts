/**
 * Markdown-Hilfen fuer Export/Import: sichere Datei-/Ordnernamen, YAML Front
 * Matter erzeugen und (robust, ohne Fremd-Lib) wieder parsen.
 */

/** Macht einen String betriebssystem-sicher als Datei-/Ordnernamen. */
export function safeName(input: string, fallback = 'eintrag'): string {
  const base = (input || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // Diakritika entfernen
    .replace(/[^a-zA-Z0-9 _.-]/g, '') // nur sichere Zeichen
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 120);
  return base || fallback;
}

export interface FrontMatterData {
  id: string;
  title: string;
  type: string;
  status: string;
  language: string;
  version?: number;
  tags?: string[];
  updated_at?: string | null;
  valid_from?: string | null;
  valid_until?: string | null;
}

/** Erzeugt eine .md-Datei mit YAML Front Matter + Inhalt. */
export function buildMarkdownFile(fm: FrontMatterData, content: string): string {
  const lines: string[] = ['---'];
  lines.push(`id: ${fm.id}`);
  lines.push(`title: ${yamlStr(fm.title)}`);
  lines.push(`type: ${fm.type}`);
  lines.push(`status: ${fm.status}`);
  lines.push(`language: ${fm.language}`);
  if (fm.version != null) lines.push(`version: ${fm.version}`);
  if (fm.tags && fm.tags.length) lines.push(`tags: [${fm.tags.map(yamlStr).join(', ')}]`);
  lines.push(`updated_at: ${fm.updated_at ?? 'null'}`);
  lines.push(`valid_from: ${fm.valid_from ?? 'null'}`);
  lines.push(`valid_until: ${fm.valid_until ?? 'null'}`);
  lines.push('---', '');
  return `${lines.join('\n')}\n${content ?? ''}\n`;
}

function yamlStr(s: string): string {
  const v = String(s ?? '');
  if (/[:#\[\]{}",\n]/.test(v)) return `"${v.replace(/"/g, '\\"')}"`;
  return v;
}

export interface ParsedMarkdown {
  frontMatter: Record<string, any>;
  content: string;
}

/** Trennt YAML Front Matter vom Inhalt (minimaler, toleranter Parser). */
export function parseMarkdownFile(raw: string): ParsedMarkdown {
  const text = raw.replace(/^﻿/, ''); // BOM
  const m = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (!m) return { frontMatter: {}, content: text };
  const fm: Record<string, any> = {};
  for (const line of m[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let val: any = line.slice(idx + 1).trim();
    if (!key) continue;
    if (val === 'null' || val === '') val = null;
    else if (/^\[.*\]$/.test(val)) {
      val = val
        .slice(1, -1)
        .split(',')
        .map((x: string) => x.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    } else {
      val = val.replace(/^["']|["']$/g, '');
    }
    fm[key] = val;
  }
  return { frontMatter: fm, content: m[2] ?? '' };
}

/** Verhindert ZIP-Slip / Path-Traversal in Import-Pfaden. */
export function isSafeRelativePath(p: string): boolean {
  if (!p) return false;
  if (p.startsWith('/') || p.includes('..') || /^[a-zA-Z]:[\\/]/.test(p) || p.includes('\0')) return false;
  return true;
}
