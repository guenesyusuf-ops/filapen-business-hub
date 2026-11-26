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

export interface ArticleListFilter {
  status?: string;
  categoryId?: string;
  productId?: string;
  contentType?: string;
  tag?: string;
  q?: string;
  includeArchived?: boolean;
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
  listVersions: (id: string) => call<KcVersion[]>(`/articles/${id}/versions`),
  restoreVersion: (id: string, versionId: string) =>
    call<KcArticleDetail>(`/articles/${id}/restore-version`, {
      method: 'POST',
      body: JSON.stringify({ versionId }),
    }),
  getVersion: (id: string) => call<KcVersion>(`/versions/${id}`),

  // Suche
  search: (q: string) => call<KcArticleListItem[]>(`/search${qs({ q })}`),

  // Audit
  listAudit: (filter: { entityType?: string; entityId?: string; action?: string } = {}) =>
    call<KcAuditEntry[]>(`/audit${qs(filter)}`),
};
