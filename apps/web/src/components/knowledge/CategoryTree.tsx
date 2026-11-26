'use client';

import { useMemo, useState } from 'react';
import { ChevronRight, ChevronDown, Folder, FolderOpen, Package, Box, Plus, Check, X } from 'lucide-react';
import { KcCategory } from '@/lib/knowledge';

interface TreeNode extends KcCategory {
  childNodes: TreeNode[];
}

function buildTree(flat: KcCategory[]): TreeNode[] {
  const map = new Map<string, TreeNode>();
  flat.forEach((c) => map.set(c.id, { ...c, childNodes: [] }));
  const roots: TreeNode[] = [];
  map.forEach((node) => {
    if (node.parentId && map.has(node.parentId)) {
      map.get(node.parentId)!.childNodes.push(node);
    } else {
      roots.push(node);
    }
  });
  const sortRec = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
    nodes.forEach((n) => sortRec(n.childNodes));
  };
  sortRec(roots);
  return roots;
}

function iconFor(kind: string, open: boolean) {
  if (kind === 'product') return <Box size={15} />;
  if (kind === 'system') return <Package size={15} />;
  return open ? <FolderOpen size={15} /> : <Folder size={15} />;
}

function Node({
  node,
  depth,
  selectedId,
  onSelect,
  onCreate,
  canWrite,
}: {
  node: TreeNode;
  depth: number;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onCreate: (parentId: string | null, name: string) => void;
  canWrite: boolean;
}) {
  const [open, setOpen] = useState(depth < 1);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const hasChildren = node.childNodes.length > 0;
  const selected = selectedId === node.id;

  const submit = () => {
    if (name.trim()) onCreate(node.id, name.trim());
    setName('');
    setAdding(false);
    setOpen(true);
  };

  return (
    <div>
      <div
        className={`group flex items-center gap-1 rounded-lg pr-1.5 py-1 cursor-pointer transition-colors ${
          selected ? 'bg-primary-500/15 text-primary-600' : 'hover:bg-[var(--bg-secondary)] text-[var(--text-primary)]'
        }`}
        style={{ paddingLeft: depth * 14 + 4 }}
      >
        <button
          onClick={(e) => {
            e.stopPropagation();
            setOpen((v) => !v);
          }}
          className="shrink-0 w-4 h-4 grid place-items-center text-[var(--text-tertiary)]"
          aria-label={open ? 'Zuklappen' : 'Aufklappen'}
        >
          {hasChildren ? (open ? <ChevronDown size={13} /> : <ChevronRight size={13} />) : <span className="w-3" />}
        </button>
        <button onClick={() => onSelect(node.id)} className="flex items-center gap-1.5 min-w-0 flex-1 text-left">
          <span className="shrink-0 text-[var(--text-tertiary)]">{iconFor(node.kind, open)}</span>
          <span className="text-[13px] truncate">{node.name}</span>
          {typeof node.articleCount === 'number' && node.articleCount > 0 && (
            <span className="text-[11px] text-[var(--text-tertiary)] ml-1">{node.articleCount}</span>
          )}
        </button>
        {canWrite && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              setAdding(true);
              setOpen(true);
            }}
            className="shrink-0 opacity-0 group-hover:opacity-100 text-[var(--text-tertiary)] hover:text-primary-600 transition-opacity"
            title="Unterordner anlegen"
          >
            <Plus size={14} />
          </button>
        )}
      </div>

      {adding && (
        <div className="flex items-center gap-1 py-1" style={{ paddingLeft: (depth + 1) * 14 + 8 }}>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit();
              if (e.key === 'Escape') setAdding(false);
            }}
            placeholder="Ordnername"
            className="flex-1 text-[13px] px-2 py-1 rounded-md border border-[var(--border-color)] bg-[var(--card-bg)] text-[var(--text-primary)]"
          />
          <button onClick={submit} className="text-[rgb(var(--color-success))]"><Check size={15} /></button>
          <button onClick={() => setAdding(false)} className="text-[var(--text-tertiary)]"><X size={15} /></button>
        </div>
      )}

      {open && hasChildren && (
        <div>
          {node.childNodes.map((child) => (
            <Node
              key={child.id}
              node={child}
              depth={depth + 1}
              selectedId={selectedId}
              onSelect={onSelect}
              onCreate={onCreate}
              canWrite={canWrite}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function CategoryTree({
  categories,
  selectedId,
  onSelect,
  onCreate,
  canWrite,
}: {
  categories: KcCategory[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onCreate: (parentId: string | null, name: string) => void;
  canWrite: boolean;
}) {
  const tree = useMemo(() => buildTree(categories), [categories]);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');

  const submitRoot = () => {
    if (name.trim()) onCreate(null, name.trim());
    setName('');
    setAdding(false);
  };

  return (
    <div className="flex flex-col gap-1">
      <button
        onClick={() => onSelect(null)}
        className={`flex items-center gap-1.5 rounded-lg px-2 py-1 text-[13px] transition-colors ${
          selectedId === null ? 'bg-primary-500/15 text-primary-600' : 'hover:bg-[var(--bg-secondary)] text-[var(--text-primary)]'
        }`}
      >
        <FolderOpen size={15} /> Alle Einträge
      </button>

      {tree.map((node) => (
        <Node
          key={node.id}
          node={node}
          depth={0}
          selectedId={selectedId}
          onSelect={onSelect}
          onCreate={onCreate}
          canWrite={canWrite}
        />
      ))}

      {canWrite &&
        (adding ? (
          <div className="flex items-center gap-1 py-1 px-1">
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitRoot();
                if (e.key === 'Escape') setAdding(false);
              }}
              placeholder="Neuer Ordner"
              className="flex-1 text-[13px] px-2 py-1 rounded-md border border-[var(--border-color)] bg-[var(--card-bg)] text-[var(--text-primary)]"
            />
            <button onClick={submitRoot} className="text-[rgb(var(--color-success))]"><Check size={15} /></button>
            <button onClick={() => setAdding(false)} className="text-[var(--text-tertiary)]"><X size={15} /></button>
          </div>
        ) : (
          <button
            onClick={() => setAdding(true)}
            className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-[13px] text-[var(--text-tertiary)] hover:text-primary-600 hover:bg-[var(--bg-secondary)] transition-colors mt-1"
          >
            <Plus size={14} /> Neuer Ordner
          </button>
        ))}
    </div>
  );
}
