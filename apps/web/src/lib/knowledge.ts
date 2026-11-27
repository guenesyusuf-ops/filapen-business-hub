import { API_URL } from './api';
import { getAuthHeaders } from '@/stores/auth';

const baseHeaders = () => ({ 'Content-Type': 'application/json', ...getAuthHeaders() });

async function call<T = any>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL}/api/knowledge-center${path}`, { headers: baseHeaders(), ...init });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = await res.json();
      msg = j.message || j.error || msg;
    } catch {}
    throw new Error(msg);
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

export type KcStatus = 'draft' | 'active' | 'archived';
export type KcContentType =
  | 'article'
  | 'instruction'
  | 'rule'
  | 'guide'
  | 'troubleshooting'
  | 'faq'
  | 'product_info'
  | 'replacement'
  | 'discount'
  | 'answer_example'
  | 'checklist'
  | 'decision_tree';

export const KC_STATUS_LABELS: Record<KcStatus, string> = {
  draft: 'Entwurf',
  active: 'Aktiv',
  archived: 'Archiviert',
};

export const KC_CONTENT_TYPE_LABELS: Record<KcContentType, string> = {
  article: 'Wissensartikel',
  instruction: 'Arbeitsanweisung',
  rule: 'Regel',
  guide: 'Anleitung',
  troubleshooting: 'Fehlerdiagnose',
  faq: 'Häufige Frage',
  product_info: 'Produktinfo',
  replacement: 'Ersatzprozess',
  discount: 'Rabattcode',
  answer_example: 'Antwortbeispiel',
  checklist: 'Checkliste',
  decision_tree: 'Entscheidungsbaum',
};

export interface KcCategory {
  id: string;
  parentId: string | null;
  name: string;
  description: string | null;
  icon: string | null;
  kind: string;
  productId: string | null;
  sortOrder: number;
  archivedAt: string | null;
  articleCount?: number;
}

export interface KcProduct {
  id: string;
  productId: string | null;
  categoryId: string | null;
  name: string;
  sku: string | null;
  imageUrl: string | null;
  status: string;
  responsibleName: string | null;
  lastReviewedAt: string | null;
  metadata: any;
  createdAt: string;
  updatedAt: string;
}

export interface KcProductChecklistItem {
  title: string;
  contentType: KcContentType;
  state: 'missing' | 'draft' | 'active';
}

export interface KcProductDetail extends KcProduct {
  articles: KcArticleListItem[];
  checklist: KcProductChecklistItem[];
  completeness: number;
}

export interface KcArticleListItem {
  id: string;
  knowledgeId: string;
  title: string;
  summary?: string | null;
  contentType: KcContentType;
  status: KcStatus;
  language?: string;
  tags?: string[];
  categoryId?: string | null;
  authorName?: string | null;
  ownerName?: string | null;
  updatedAt: string;
  createdAt?: string;
}

export interface KcVersionMeta {
  id: string;
  versionNum: number;
  title: string;
  changeReason: string | null;
  createdByName: string | null;
  createdAt: string;
}

export interface KcArticleDetail extends KcArticleListItem {
  content: string;
  structured: any;
  source?: string | null;
  validFrom?: string | null;
  validUntil?: string | null;
  nextReviewAt?: string | null;
  currentVersionId?: string | null;
  versions: KcVersionMeta[];
  productIds: string[];
}

export interface KcVersion extends KcVersionMeta {
  contentMarkdown: string;
  structured: any;
}

export interface KcAuditEntry {
  id: string;
  actorType: string;
  actorName: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  summary: string | null;
  createdAt: string;
}

export interface KcDashboard {
  counts: {
    articlesTotal: number;
    draft: number;
    active: number;
    archived: number;
    products: number;
    categories: number;
    dueReview: number;
    documents: number;
  };
  recent: KcArticleListItem[];
  lastUpdatedAt: string | null;
}

// Strukturierte Wenn-dann-Regel (liegt im structured-Feld der Artikel-Version)
export interface KcRuleStructured {
  problem?: string;
  trigger?: string;
  conditions?: string;
  checks?: string;
  solution?: string;
  allowedActions?: string;
  forbiddenActions?: string;
  exceptions?: string;
  escalation?: string;
  priority?: string;
}

/** Erzeugt eine gut lesbare Markdown-Darstellung aus einer strukturierten Regel. */
export function renderRuleMarkdown(r: KcRuleStructured): string {
  const s: string[] = [];
  const add = (heading: string, val?: string) => {
    if (val?.trim()) s.push(`## ${heading}\n\n${val.trim()}`);
  };
  add('Problemstellung', r.problem);
  add('WENN (Auslöser)', r.trigger);
  add('UND (Voraussetzungen)', r.conditions);
  add('Notwendige Prüfungen', r.checks);
  add('DANN (Lösung)', r.solution);
  add('Erlaubte Maßnahmen', r.allowedActions);
  add('Nicht erlaubt', r.forbiddenActions);
  add('Ausnahmen', r.exceptions);
  add('Eskalation', r.escalation);
  if (r.priority?.trim()) s.push(`**Priorität:** ${r.priority.trim()}`);
  return s.join('\n\n');
}

export type KcSuggestionStatus = 'new' | 'reviewing' | 'approved' | 'rejected' | 'deferred' | 'converted';

export const KC_SUGGESTION_STATUS_LABELS: Record<KcSuggestionStatus, string> = {
  new: 'Neu',
  reviewing: 'In Prüfung',
  approved: 'Genehmigt',
  rejected: 'Abgelehnt',
  deferred: 'Zurückgestellt',
  converted: 'Übernommen',
};

export type KcChangeType = 'create' | 'update' | 'extend' | 'archive';

export const KC_CHANGE_TYPE_LABELS: Record<KcChangeType, string> = {
  create: 'Neu erstellen',
  update: 'Aktualisieren',
  extend: 'Ergänzen',
  archive: 'Archivieren',
};

export interface KcSuggestion {
  id: string;
  title: string;
  problem: string | null;
  productId: string | null;
  proposedSolution: string | null;
  rationale: string | null;
  source: string | null;
  linkedArticleId: string | null;
  status: KcSuggestionStatus;
  changeType: KcChangeType;
  targetArticleIds: string[];
  actorType: string;
  createdByName: string | null;
  convertedArticleId: string | null;
  appliedByName: string | null;
  appliedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface KcSuggestionReviewTarget {
  articleId: string;
  knowledgeId: string;
  baseVersionNum: number;
  proposedTitle: string | null;
  proposedContent: string | null;
  note: string | null;
  exists: boolean;
  current: { title: string; status: string; contentType: string; content: string; versionNum: number | null } | null;
  changedSinceBase: boolean;
}

export interface KcSuggestionDuplicate {
  id: string;
  knowledgeId: string;
  title: string;
  score: number;
  reasons: string[];
}

export interface KcSuggestionReview extends KcSuggestion {
  targets: KcSuggestionReviewTarget[];
  possibleDuplicates?: KcSuggestionDuplicate[];
}

export interface ApplySuggestionBody {
  changes?: Array<{ articleId: string; proposedTitle?: string | null; proposedContent?: string | null; acknowledgedVersion?: number }>;
  categoryId?: string | null;
  contentType?: string;
}

export interface ArticleListFilter {
  status?: string;
  categoryId?: string;
  productId?: string;
  contentType?: string;
  tag?: string;
  q?: string;
  includeArchived?: boolean;
}

export interface KcAttachment {
  id: string;
  articleId: string | null;
  categoryId: string | null;
  productId: string | null;
  fileName: string;
  fileUrl: string;
  fileSize: number;
  mimeType: string;
  fileType: string;
  title: string | null;
  description: string | null;
  uploadedByName: string | null;
  createdAt: string;
}

export interface ImportPreviewEntry {
  fileName: string;
  title: string;
  knowledgeId: string | null;
  contentType: string;
  isNew: boolean;
  existingId: string | null;
  tags: string[];
  content: string;
  folder: string;
  suggestedProductName: string | null;
}

export interface ImportCommitEntry {
  title: string;
  content: string;
  contentType?: string;
  tags?: string[];
  resolution: 'skip' | 'new';
  productName?: string | null;
}

export interface KcBotCredential {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  active: boolean;
  status: 'active' | 'revoked' | 'expired';
  expiresAt: string | null;
  lastUsedAt: string | null;
  requestCount: number;
  lastError: string | null;
  lastErrorAt: string | null;
  revokedAt: string | null;
  createdByName: string | null;
  createdAt: string;
}

async function postForm<T = any>(path: string, form: FormData): Promise<T> {
  const res = await fetch(`${API_URL}/api/knowledge-center${path}`, {
    method: 'POST',
    headers: getAuthHeaders(), // KEIN Content-Type — Browser setzt multipart-boundary
    body: form,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = await res.json();
      msg = j.message || j.error || msg;
    } catch {}
    throw new Error(msg);
  }
  return res.json();
}

async function downloadBlob(path: string, filename: string): Promise<void> {
  const res = await fetch(`${API_URL}/api/knowledge-center${path}`, { headers: getAuthHeaders() });
  if (!res.ok) throw new Error(`Download fehlgeschlagen (HTTP ${res.status})`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function qs(params: Record<string, any>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

// -----------------------------------------------------------------------------
// API
// -----------------------------------------------------------------------------

export const knowledgeApi = {
  dashboard: () => call<KcDashboard>('/dashboard'),

  // Kategorien / Ordner
  listCategories: (includeArchived = false) =>
    call<KcCategory[]>(`/categories${qs({ includeArchived })}`),
  createCategory: (body: Partial<KcCategory>) =>
    call<KcCategory>('/categories', { method: 'POST', body: JSON.stringify(body) }),
  updateCategory: (id: string, body: Partial<KcCategory>) =>
    call<KcCategory>(`/categories/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  archiveCategory: (id: string) => call(`/categories/${id}/archive`, { method: 'POST' }),
  restoreCategory: (id: string) => call(`/categories/${id}/restore`, { method: 'POST' }),

  // Produktakten
  listProducts: (includeArchived = false) =>
    call<KcProduct[]>(`/products${qs({ includeArchived })}`),
  getProduct: (id: string) => call<KcProductDetail>(`/products/${id}`),
  createProduct: (body: {
    name: string;
    sku?: string;
    productId?: string;
    imageUrl?: string;
    responsibleName?: string;
    metadata?: any;
    createStandardSections?: boolean;
  }) => call<KcProductDetail>('/products', { method: 'POST', body: JSON.stringify(body) }),
  updateProduct: (id: string, body: Partial<KcProduct>) =>
    call<KcProductDetail>(`/products/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  archiveProduct: (id: string) => call(`/products/${id}/archive`, { method: 'POST' }),

  // Wissenseinträge
  listArticles: (filter: ArticleListFilter = {}) =>
    call<KcArticleListItem[]>(`/articles${qs(filter as any)}`),
  getArticle: (id: string) => call<KcArticleDetail>(`/articles/${id}`),
  createArticle: (body: any) => call<KcArticleDetail>('/articles', { method: 'POST', body: JSON.stringify(body) }),
  updateArticle: (id: string, body: any) =>
    call<KcArticleDetail>(`/articles/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  setArticleStatus: (id: string, status: KcStatus) =>
    call(`/articles/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }),
  bulkSetStatus: (ids: string[], status: KcStatus) =>
    call<{ updated: number }>('/articles/bulk-status', { method: 'POST', body: JSON.stringify({ ids, status }) }),
  deleteArticle: (id: string) => call<{ ok: boolean }>(`/articles/${id}`, { method: 'DELETE' }),
  bulkDelete: (ids: string[]) =>
    call<{ deleted: number }>('/articles/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) }),
  listVersions: (id: string) => call<KcVersion[]>(`/articles/${id}/versions`),
  restoreVersion: (id: string, versionId: string) =>
    call<KcArticleDetail>(`/articles/${id}/restore-version`, {
      method: 'POST',
      body: JSON.stringify({ versionId }),
    }),
  getVersion: (id: string) => call<KcVersion>(`/versions/${id}`),

  // Suche
  search: (q: string) => call<KcArticleListItem[]>(`/search${qs({ q })}`),

  // Lernsystem / Regelvorschläge
  listSuggestions: (status?: string) => call<KcSuggestion[]>(`/suggestions${qs({ status })}`),
  createSuggestion: (body: Partial<KcSuggestion>) =>
    call<KcSuggestion>('/suggestions', { method: 'POST', body: JSON.stringify(body) }),
  setSuggestionStatus: (id: string, status: KcSuggestionStatus) =>
    call(`/suggestions/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }),
  convertSuggestion: (id: string, body: { categoryId?: string | null; contentType?: string } = {}) =>
    call<{ article: KcArticleDetail; suggestionId: string }>(`/suggestions/${id}/convert`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  reviewSuggestion: (id: string) => call<KcSuggestionReview>(`/suggestions/${id}/review`),
  applySuggestion: (id: string, body: ApplySuggestionBody = {}) =>
    call<{ ok: boolean; changeType: KcChangeType; articleIds: string[] }>(`/suggestions/${id}/apply`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Dokumente (Anhänge)
  listAttachments: (scope: { articleId?: string; categoryId?: string; productId?: string }) =>
    call<KcAttachment[]>(`/attachments${qs(scope)}`),
  uploadAttachment: (file: File, scope: { articleId?: string; categoryId?: string; productId?: string; title?: string }) => {
    const form = new FormData();
    form.append('file', file);
    if (scope.articleId) form.append('articleId', scope.articleId);
    if (scope.categoryId) form.append('categoryId', scope.categoryId);
    if (scope.productId) form.append('productId', scope.productId);
    if (scope.title) form.append('title', scope.title);
    return postForm<KcAttachment>('/attachments/upload', form);
  },
  downloadAttachment: (id: string, fileName: string) => downloadBlob(`/attachments/${id}/download`, fileName),
  archiveAttachment: (id: string) => call(`/attachments/${id}/archive`, { method: 'POST' }),

  // Export
  exportArticleMarkdown: (id: string, fileName: string) => downloadBlob(`/articles/${id}/export`, fileName),
  exportZip: (opts: { profile?: 'full' | 'active'; categoryId?: string; productId?: string } = {}) => {
    const date = new Date().toISOString().slice(0, 10);
    return downloadBlob(`/export${qs(opts)}`, `filapen-knowledge-${date}.zip`);
  },

  // Import
  importPreview: (files: File[]) => {
    const form = new FormData();
    files.forEach((f) => form.append('files', f));
    return postForm<ImportPreviewEntry[]>('/import/preview', form);
  },
  importCommit: (entries: ImportCommitEntry[]) =>
    call<{ created: number; skipped: number; products?: number }>('/import/commit', {
      method: 'POST',
      body: JSON.stringify({ entries }),
    }),

  // Bot-Zugänge (nur Owner/Admin)
  listBotCredentials: () => call<KcBotCredential[]>('/bot-credentials'),
  createBotCredential: (body: { name: string; scopes?: string[]; expiresInDays?: number | null }) =>
    call<{ token: string; credential: { id: string; name: string; tokenPrefix: string; scopes: string[]; expiresAt: string | null } }>(
      '/bot-credentials',
      { method: 'POST', body: JSON.stringify(body) },
    ),
  revokeBotCredential: (id: string) => call(`/bot-credentials/${id}/revoke`, { method: 'POST' }),

  // Bot-API (öffentliche Basis-URL + Dokumentation + Verbindungstest)
  /** Vollständige Basis-URL, die die Bots verwenden (gleiche Domain wie der Hub). */
  botApiBaseUrl: () =>
    (typeof window !== 'undefined' ? window.location.origin : 'https://business.filapen.de') +
    '/api/knowledge-center/bot',
  /** OpenAPI-3.1-Spezifikation laden (ohne Token, über den Domain-Proxy). */
  getBotOpenApi: async () => {
    const res = await fetch('/api/knowledge-center/bot/openapi.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`OpenAPI konnte nicht geladen werden (HTTP ${res.status})`);
    return res.json();
  },
  /**
   * Verbindungstest. Ohne Token: nur Erreichbarkeit (OpenAPI). Mit Token: /ping
   * mit genau dem Pfad, den die Bots nutzen. Gibt Status + Dauer zurück.
   */
  testBotConnection: async (token?: string): Promise<{ ok: boolean; httpStatus: number; ms: number; body: any }> => {
    const start = Date.now();
    const path = token ? '/api/knowledge-center/bot/ping' : '/api/knowledge-center/bot/openapi.json';
    const res = await fetch(path, {
      cache: 'no-store',
      headers: token ? { Authorization: `Bearer ${token.trim()}` } : undefined,
    });
    let body: any = null;
    try {
      body = await res.json();
    } catch {
      /* egal */
    }
    return { ok: res.ok, httpStatus: res.status, ms: Date.now() - start, body };
  },

  // Audit
  listAudit: (filter: { entityType?: string; entityId?: string; action?: string } = {}) =>
    call<KcAuditEntry[]>(`/audit${qs(filter)}`),
};
