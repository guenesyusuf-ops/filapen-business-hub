import { API_URL } from './api';
import { getAuthHeaders } from '@/stores/auth';

const baseHeaders = () => ({ 'Content-Type': 'application/json', ...getAuthHeaders() });

async function call<T = any>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL}/api/customer-service${path}`, { headers: baseHeaders(), ...init });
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

const qs = (o: Record<string, any>) => {
  const p = new URLSearchParams();
  Object.entries(o).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') p.append(k, String(v)); });
  const s = p.toString();
  return s ? `?${s}` : '';
};

// ----------------------------------------------------------------------------
export type CsMode = 'setup' | 'test' | 'production';
export const CS_MODE_LABELS: Record<CsMode, string> = { setup: 'Einrichtung', test: 'Test', production: 'Produktiv' };

export type CsTicketStatus =
  | 'new' | 'in_progress' | 'waiting_for_review' | 'revision_required' | 'approved'
  | 'waiting_for_send' | 'waiting_for_customer' | 'waiting_for_yusuf' | 'waiting_for_kris' | 'waiting_for_lager'
  | 'template_created' | 'blocked' | 'resolved'
  | 'age_excluded';

export const CS_STATUS_LABELS: Record<CsTicketStatus, string> = {
  new: 'Neu', in_progress: 'In Bearbeitung', waiting_for_review: 'Wartet auf Grokbot',
  revision_required: 'Überarbeitung nötig', approved: 'Freigegeben', waiting_for_send: 'Versand ausstehend',
  waiting_for_customer: 'Wartet auf Kunde', waiting_for_yusuf: 'Wartet auf Geschäftsführung', waiting_for_kris: 'Wartet auf Kris',
  waiting_for_lager: 'Wartet auf Lager', template_created: 'Vorlage erstellt',
  blocked: 'Blockiert', resolved: 'Abgeschlossen', age_excluded: 'Älter als 30 Tage (ausgeschlossen)',
};

export interface CsSettings {
  mode: CsMode; killSwitch: boolean; emailSendEnabled: boolean;
  waitMinutes: number; firstReminderHours: number; reminderIntervalHours?: number; reminderIntervalsEnabled: boolean;
  autoOrchestration?: boolean; simulatedAutomation?: boolean; sandboxAutomation?: boolean; backlogEnabled?: boolean; shopifyWriteEnabled?: boolean; shopifyOrderNotesEnabled?: boolean; marketingPaused?: boolean;
  updatedByName: string | null; updatedAt: string;
}

export interface CsAttachment { id: string; name: string | null; contentType: string | null; size: number | null; isInline: boolean; contentId: string | null; status: string; available: boolean; createdAt: string; }

/** Anhang authentifiziert laden und als Blob-URL bereitstellen (private Vorschau/Download, nie öffentlich). */
export async function fetchAttachmentBlobUrl(attId: string, download = false): Promise<string> {
  const res = await fetch(`${API_URL}/api/customer-service/attachments/${attId}/content${download ? '?download=1' : ''}`, { headers: getAuthHeaders() });
  if (!res.ok) throw new Error('Anhang nicht verfügbar');
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export interface CsSystemStatus {
  serverTimeUtc: string; mode: CsMode; notAus: boolean;
  realEmailSendEnabled: boolean; emailSendConfigured: boolean; emailSendActivated?: boolean; emailConnected?: boolean; simulationActive: boolean;
  integrations: Array<{ key: string; status: string; connected?: boolean; activated?: boolean }>; productiveIntegrationsConnected: string[]; integrationsConnected?: string[];
  emailWaitMinutes: number; firstReminderHours: number; reminderIntervalHours: number; recurringRemindersEnabled: boolean;
  knowledgeRelease: { signature: string; revision: number; activeCount: number; lastUpdatedAt: string | null };
  autoOrchestration: {
    enabled: boolean; simulatedAutomation: boolean; sandboxAutomation: boolean; mode: 'off' | 'simulated' | 'sandbox' | 'live';
    webhookConfigured: { grokbot: boolean; lea: boolean };
    lastActivation: { grokbot: string | null; lea: string | null };
    queue: Record<string, number>;
  };
}

export interface CsBotTask {
  id: string; type: string; targetRole: string; status: string; priority: number;
  attempts: number; maxAttempts: number; availableAt: string; leaseExpiresAt: string | null;
  claimedBy: string | null; dedupKey: string | null; ticketId: string | null; draftId: string | null;
  approvalId: string | null; lastError: string | null; dispatchedAt: string | null; createdAt: string; updatedAt: string;
}
export type CsOrchStats = Record<string, number>;

export interface CsBacklog {
  openUnanswered: number; processed: number; remainingBacklog: number; multiRequestCases: number;
  oldestOpenTicketNo: string | null; oldestOpenAt: string | null; oldestOpenAgeMinutes: number | null;
}
export interface CsDashboard {
  mode: CsMode; killSwitch: boolean; autoOrchestration?: boolean; since: string; backlogEnabled?: boolean; backlog?: CsBacklog;
  metrics: {
    incomingToday: number; open: number; resolved: number; sent?: number; ageExcluded?: number; waitingForGrokbot: number;
    waitingForYusuf: number; waitingForKris: number; openStaffRequests?: number; overdueStaffRequests: number;
    avgResponseMinutes: number | null; approvedResponses: number; rejectedDrafts: number;
    revisionTickets: number; blockedActions: number; knowledgeGaps: number; newSuggestions: number; technicalErrors: number;
  };
  bots: Array<{ name: string; botRole: string; active: boolean; revokedAt: string | null; lastUsedAt: string | null; requestCount: number }>;
}

export interface CsTicket {
  id: string; ticketNo: string; channel: string | null; customerName: string | null; customerEmail: string | null;
  orderNumber: string | null; product: string | null; subject: string | null; status: CsTicketStatus;
  priority: string; assignee: string | null; simulated: boolean; firstMessageAt: string | null;
  resolvedAt: string | null; createdByName: string | null; createdAt: string; updatedAt: string;
  orderNumberVerified?: boolean | null;
  orderInfo?: CsOrderInfo | null;
  orderVerifiedAt?: string | null;
}
export interface CsOrderInfo { externalId?: string; name?: string | null; email?: string | null; customerName?: string | null; financialStatus?: string | null; fulfillmentStatus?: string | null; cancelledAt?: string | null; totalPrice?: string | null; currency?: string | null; lineItems?: Array<{ title?: string | null; variant?: string | null; sku?: string | null; quantity?: number | null; fulfillmentStatus?: string | null }>; fulfillments?: Array<{ shipmentStatus?: string | null; trackingNumber?: string | null; trackingCompany?: string | null }>; shippingAddress?: any; verifiedAt?: string; }
export interface CsAiSummary { text?: string }

export interface CsMessage { id: string; direction: string; author: string; externalMessageId: string | null; fromAddress: string | null; subject: string | null; body: string | null; attachments: any; receivedAt: string | null; createdAt: string; }
export interface CsDraft { id: string; draftGroupId: string; versionNum: number; customerMessageId: string | null; subject: string | null; body: string | null; recipients: any; attachments: any; plannedActions: any; knowledgeRefs: any; checksum: string; status: string; templateOnly?: boolean | null; createdByBotId: string | null; createdAt: string; }
export interface CsApproval { id: string; draftId: string; draftGroupId: string; draftVersionNum: number; decision: string; checksum: string | null; approvedActions: any; reviewedKnowledge: any; requiredConditions: any; reviewerBotRole: string | null; correctionNotes: string | null; valid: boolean; invalidatedReason: string | null; usedAt: string | null; createdAt: string; kcReleaseSig?: string | null; waitExemption?: boolean; waitExemptionReason?: string | null; }
export interface CsExecution { id: string; approvalId: string | null; idempotencyKey: string; actionType: string; status: string; simulated: boolean; detail: any; createdAt: string; completedAt: string | null; }
export interface CsTicketSummary { wants: string | null; history: string[]; answered: string[]; measures: string[]; staffDecisions: string[]; open: string[]; deadlines: string[]; }
export interface CsTicketDetail extends CsTicket { messages: CsMessage[]; drafts: CsDraft[]; approvals: CsApproval[]; staffRequests: CsStaffRequest[]; executions: CsExecution[]; summary?: CsTicketSummary; aiSummary?: CsAiSummary | null; aiSummaryAt?: string | null; }

export interface CsStaffRequestBrief { customerWants?: string; history?: string; decision?: string; deadline?: string; order?: string; }
export interface CsStaffRequest { id: string; ticketId: string; assignee: string; reason: string | null; summary: string | null; customerHistory: string | null; question: string | null; brief?: CsStaffRequestBrief | null; notifyByEmail?: boolean; urgency: string; status: string; answer: string | null; answeredBy: string | null; answeredAt: string | null; notifiedAt?: string | null; notifiedTo?: string | null; notifyError?: string | null; createdAt: string; updatedAt: string; }
export interface CsFollowup { id: string; ticketId: string | null; staffRequestId: string | null; kind: string; dueAt: string; sentAt: string | null; status: string; createdAt: string; }
export interface CsReport { id: string; reportDate: string; content: any; markdown: string | null; recipients: any; emailSent: boolean; createdAt: string; }
export interface CsIntegration { id: string; key: string; status: string; permissions: any; lastSuccessAt: string | null; lastError: string | null; lastErrorAt: string | null; updatedAt: string; grantedPermissions?: string[]; writeActions?: string[]; testable?: boolean; detail?: any; }
export interface CsIntegrationTestResult { key: string; ok?: boolean; connected?: boolean; reason?: string; error?: string; results?: Array<{ mailbox: string; ok: boolean; reason?: string | null; error?: string | null }>; shopName?: string; domain?: string; grantedScopes?: string[]; writeOrdersGranted?: boolean; }
export interface CsAuditEntry { id: string; actorType: string; actorName: string | null; action: string; entityType: string | null; entityId: string | null; ticketId: string | null; summary: string | null; metadata: any; createdAt: string; }
export interface CsBotCredential { id: string; name: string; botRole: string; tokenPrefix: string; scopes: string[]; active: boolean; status: 'active' | 'revoked' | 'expired'; expiresAt: string | null; lastUsedAt: string | null; requestCount: number; lastError: string | null; lastErrorAt: string | null; revokedAt: string | null; createdByName: string | null; createdAt: string; }

export interface CsEmailAccount { mailbox: string; purpose: 'service' | 'marketing'; inboundEnabled: boolean; ingestAllowlist?: string[]; lastSyncedAt: string | null; lastMessageReceivedAt: string | null; lastSyncError: string | null; }
export interface CsEmailAccountStatus { provider: string; appConfigured: boolean; accounts: CsEmailAccount[]; }
export interface CsEmailTestResult { ok: boolean; reason?: string | null; results: Array<{ mailbox: string; ok: boolean; folderId?: string | null; reason?: string | null; error?: string | null }>; }

export interface CsBotMetric {
  activationsLastHour: number; activationsToday: number;
  claimsLastHour: number; claimsToday: number; completedToday: number;
  avgTasksPerRun: number | null; noClaimStreak: number; failedActivationsToday: number;
  dueNow: number; inflight: number;
  lastClaimAt: string | null; lastDoneAt: string | null;
  availability: 'aktiv' | 'leerlauf' | 'gesperrt';
  costGuard: { suppressed: boolean; status: 'aktiv_gesperrt' | 'ueberwachung'; reason: string | null; nextAttemptAt: string | null };
}
export interface CsMetrics {
  serverTimeUtc: string;
  tickets: { newToday: number; activeOpen: number };
  answers: { sentToday: number };
  queue: { openTasks: number; pendingApprovals: number; deadTasks: number; blockedActionsLastHour: number };
  botActivity: { claimsToday: number; claimsLastHour: number; dispatchesToday: number };
  bots: { lea: CsBotMetric; grokbot: CsBotMetric };
}

export const csApi = {
  dashboard: (since?: string) => call<CsDashboard>(`/dashboard${qs({ since })}`),
  botMetrics: () => call<CsMetrics>('/metrics'),
  resumeCostGuard: (role: 'lea' | 'grokbot') => call<{ ok: boolean; role: string }>(`/cost-guard/${role}/resume`, { method: 'POST' }),
  getSettings: () => call<CsSettings>('/settings'),
  setMode: (mode: CsMode) => call<CsSettings>('/settings/mode', { method: 'POST', body: JSON.stringify({ mode }) }),
  setKillSwitch: (on: boolean) => call<CsSettings>('/settings/kill-switch', { method: 'POST', body: JSON.stringify({ on }) }),
  updateConfig: (body: Partial<Pick<CsSettings, 'waitMinutes' | 'firstReminderHours' | 'reminderIntervalHours' | 'reminderIntervalsEnabled' | 'emailSendEnabled' | 'autoOrchestration' | 'simulatedAutomation' | 'sandboxAutomation' | 'backlogEnabled' | 'shopifyWriteEnabled' | 'shopifyOrderNotesEnabled' | 'marketingPaused'>>) =>
    call<CsSettings>('/settings/config', { method: 'POST', body: JSON.stringify(body) }),
  systemStatus: () => call<CsSystemStatus>('/system-status'),
  orchestrationTasks: (filter: { status?: string; targetRole?: string; ticketId?: string } = {}) => call<CsBotTask[]>(`/orchestration/tasks${qs(filter)}`),
  orchestrationStats: () => call<CsOrchStats>('/orchestration/stats'),
  orchestrationConditions: () => call<Array<{ approvalId: string; ticketId: string; createdAt: string; conditions: any[] }>>('/orchestration/conditions'),
  orchestrationTick: () => call<{ ok: boolean; reclaimed: any; dueExecutions: any; dailyReport: any }>('/orchestration/tick', { method: 'POST' }),
  webhookConnectionTest: (target: 'grokbot' | 'lea') => call<any>('/webhook-connection-test', { method: 'POST', body: JSON.stringify({ target }) }),
  emailAccountStatus: () => call<CsEmailAccountStatus>('/email-account'),
  emailAccountConfigure: (body: { mailbox: string; purpose?: 'service' | 'marketing'; inboundEnabled?: boolean; ingestAllowlist?: string[] }) => call<CsEmailAccountStatus>('/email-account', { method: 'POST', body: JSON.stringify(body) }),
  emailAccountTest: (mailbox?: string) => call<CsEmailTestResult>('/email-account/test', { method: 'POST', body: JSON.stringify(mailbox ? { mailbox } : {}) }),
  emailIngestBacklog: (body: { maxPerMailbox?: number; sinceDays?: number } = {}) => call<{ processed: number; reason?: string; perMailbox?: any }>('/email-account/ingest-backlog', { method: 'POST', body: JSON.stringify(body) }),
  listIntegrations: () => call<CsIntegration[]>('/integrations'),
  integrationTest: (key: string, mailbox?: string) => call<CsIntegrationTestResult>(`/integrations/${key}/test`, { method: 'POST', body: JSON.stringify(mailbox ? { mailbox } : {}) }),
  listTickets: (filter: { status?: string; assignee?: string; q?: string } = {}) => call<{ items: CsTicket[]; total: number; limit: number; offset: number; nextOffset: number | null }>(`/tickets${qs(filter)}`),
  getTicket: (id: string) => call<CsTicketDetail>(`/tickets/${id}`),
  listStaffRequests: (filter: { assignee?: string; status?: string } = {}) => call<CsStaffRequest[]>(`/staff-requests${qs(filter)}`),
  answerStaffRequest: (id: string, answer: string) => call(`/staff-requests/${id}/answer`, { method: 'POST', body: JSON.stringify({ answer }) }),
  reassignStaffRequest: (id: string, assignee: string) => call(`/staff-requests/${id}/reassign`, { method: 'POST', body: JSON.stringify({ assignee }) }),
  assignTicket: (id: string, assignee: string) => call(`/tickets/${id}/assign`, { method: 'POST', body: JSON.stringify({ assignee }) }),
  instructTicket: (id: string, text: string, mode: 'auto' | 'template' = 'auto') => call(`/tickets/${id}/instruct`, { method: 'POST', body: JSON.stringify({ text, mode }) }),
  sendTemplateOrder: (id: string, draftId: string) => call(`/tickets/${id}/drafts/${draftId}/send-order`, { method: 'POST' }),
  editTemplate: (id: string, draftId: string, body: string, subject?: string) => call(`/tickets/${id}/drafts/${draftId}/edit-template`, { method: 'POST', body: JSON.stringify({ body, subject }) }),
  listTicketAttachments: (ticketId: string) => call<CsAttachment[]>(`/tickets/${ticketId}/attachments`),
  attachmentContentUrl: (attId: string, download = false) => `${API_URL}/api/customer-service/attachments/${attId}/content${download ? '?download=1' : ''}`,
  listFollowups: (status?: string) => call<CsFollowup[]>(`/followups${qs({ status })}`),
  listReports: () => call<CsReport[]>('/reports'),
  listAudit: (filter: { ticketId?: string; action?: string; actorType?: string; actorName?: string } = {}) => call<CsAuditEntry[]>(`/audit${qs(filter)}`),
  listBotCredentials: () => call<CsBotCredential[]>('/bot-credentials'),
  createBotCredential: (body: { name: string; role: 'lea' | 'grokbot'; expiresInDays?: number | null }) =>
    call<{ token: string; credential: { id: string; name: string; botRole: string; tokenPrefix: string; scopes: string[]; expiresAt: string | null } }>('/bot-credentials', { method: 'POST', body: JSON.stringify(body) }),
  revokeBotCredential: (id: string) => call(`/bot-credentials/${id}/revoke`, { method: 'POST' }),
  openApiUrl: () => (typeof window !== 'undefined' ? window.location.origin : 'https://business.filapen.de') + '/api/customer-service/openapi.json',
  botApiBaseUrl: () => (typeof window !== 'undefined' ? window.location.origin : 'https://business.filapen.de') + '/api/customer-service',
};
