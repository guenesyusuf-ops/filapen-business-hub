-- KI-Kundenservice-Leitstelle (cs_*) — additiv, idempotent, isoliert (keine FK in Kern-Tabellen).
-- Start im EINRICHTUNGSMODUS; keine externen Aktionen. Bestehende Daten unberührt.

-- Einstellungen / Betriebsmodus / Not-Aus (ein Datensatz je Org)
CREATE TABLE IF NOT EXISTS cs_settings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL UNIQUE,
  mode            varchar(20) NOT NULL DEFAULT 'setup',   -- setup | test | production
  kill_switch     boolean NOT NULL DEFAULT false,
  email_send_enabled boolean NOT NULL DEFAULT false,
  wait_minutes    integer NOT NULL DEFAULT 60,            -- E-Mail-Wartezeit
  first_reminder_hours integer NOT NULL DEFAULT 48,
  reminder_intervals_enabled boolean NOT NULL DEFAULT false,
  config          jsonb,
  updated_by      uuid,
  updated_by_name varchar(255),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Separate CS-Bot-Identitäten (csb_-Tokens, nur SHA-256-Hash gespeichert)
CREATE TABLE IF NOT EXISTS cs_bot_credentials (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  name            varchar(255) NOT NULL,
  bot_role        varchar(20) NOT NULL DEFAULT 'other',   -- lea | grokbot | other
  token_hash      varchar(128) NOT NULL UNIQUE,
  token_prefix    varchar(16) NOT NULL,
  scopes          text[] NOT NULL DEFAULT '{}',
  active          boolean NOT NULL DEFAULT true,
  expires_at      timestamptz,
  last_used_at    timestamptz,
  request_count   integer NOT NULL DEFAULT 0,
  last_error      varchar(500),
  last_error_at   timestamptz,
  revoked_at      timestamptz,
  created_by      uuid,
  created_by_name varchar(255),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_cs_bot_cred_org ON cs_bot_credentials(org_id);

-- Tickets
CREATE TABLE IF NOT EXISTS cs_tickets (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  ticket_no       varchar(30) NOT NULL,                   -- z. B. FT-0001
  channel         varchar(40),                            -- email | tiktok | shopify | ...
  customer_name   varchar(255),
  customer_email  varchar(320),
  customer_contact jsonb,
  order_number    varchar(120),
  product         varchar(255),
  subject         varchar(500),
  status          varchar(30) NOT NULL DEFAULT 'new',
  priority        varchar(20) NOT NULL DEFAULT 'normal',  -- low | normal | high | urgent
  assignee        varchar(30),                            -- lea | grokbot | yusuf | kris | lager | null
  external_thread_id varchar(255),
  dedup_key       varchar(400),                           -- org-eindeutig: verhindert Doppeltickets
  simulated       boolean NOT NULL DEFAULT true,          -- true = Testticket (kein Produktivfall)
  first_message_at timestamptz,
  resolved_at     timestamptz,
  metadata        jsonb,
  created_by_name varchar(255),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_ticket_no ON cs_tickets(org_id, ticket_no);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_ticket_dedup ON cs_tickets(org_id, dedup_key) WHERE dedup_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_cs_ticket_status ON cs_tickets(org_id, status);

-- Nachrichtenverlauf je Ticket
CREATE TABLE IF NOT EXISTS cs_ticket_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  ticket_id       uuid NOT NULL REFERENCES cs_tickets(id) ON DELETE CASCADE,
  direction       varchar(20) NOT NULL DEFAULT 'inbound', -- inbound | outbound | internal
  author          varchar(30) NOT NULL DEFAULT 'customer',-- customer | lea | grokbot | staff | system
  external_message_id varchar(255),
  subject         varchar(500),
  body            text,
  attachments     jsonb,
  received_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_cs_msg_ticket ON cs_ticket_messages(org_id, ticket_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_msg_external ON cs_ticket_messages(org_id, external_message_id) WHERE external_message_id IS NOT NULL;

-- Antwortentwürfe (je Version eine Zeile; draft_group_id = stabile Entwurfs-ID)
CREATE TABLE IF NOT EXISTS cs_drafts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  ticket_id       uuid NOT NULL REFERENCES cs_tickets(id) ON DELETE CASCADE,
  draft_group_id  uuid NOT NULL,                          -- stabile Entwurfs-ID über Versionen
  version_num     integer NOT NULL DEFAULT 1,
  customer_message_id varchar(255),                       -- zugehörige Kunden-Nachrichten-ID
  subject         varchar(500),
  body            text,
  recipients      jsonb,                                  -- ["kunde@..."]
  attachments     jsonb,
  planned_actions jsonb,                                  -- [{type, params}]
  knowledge_refs  jsonb,                                  -- [{knowledgeId, versionNum}]
  kc_release      jsonb,                                  -- Snapshot des KC-Release
  checksum        varchar(64) NOT NULL,                   -- serverseitige SHA-256 (kanonisch)
  status          varchar(20) NOT NULL DEFAULT 'submitted', -- submitted | superseded | approved | rejected | sent
  created_by_bot_id uuid,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_cs_draft_ticket ON cs_drafts(org_id, ticket_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_draft_version ON cs_drafts(draft_group_id, version_num);

-- Grokbot-Freigaben / Prüfentscheidungen
CREATE TABLE IF NOT EXISTS cs_approvals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  ticket_id       uuid NOT NULL REFERENCES cs_tickets(id) ON DELETE CASCADE,
  draft_id        uuid NOT NULL,                          -- konkrete Entwurfsversion
  draft_group_id  uuid NOT NULL,
  draft_version_num integer NOT NULL,
  decision        varchar(20) NOT NULL,                   -- approved | revision_required | escalate_kris | escalate_yusuf | blocked
  checksum        varchar(64),                            -- serverseitig berechnet bei Freigabe
  customer_message_id varchar(255),
  approved_actions jsonb,                                 -- ausdrücklich geprüfte Aktionen
  reviewed_knowledge jsonb,                               -- [{knowledgeId, versionNum}]
  reviewer_bot_id uuid,
  reviewer_bot_role varchar(20),
  correction_notes text,
  valid           boolean NOT NULL DEFAULT true,          -- wird ungültig bei Entwurfs-/Nachrichten-/Wissensänderung oder Verwendung
  invalidated_reason varchar(120),
  used_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_cs_approval_ticket ON cs_approvals(org_id, ticket_id);
CREATE INDEX IF NOT EXISTS ix_cs_approval_draft ON cs_approvals(draft_id);

-- Ausführungs-/Idempotenz-Register für freigegebene Aktionen
CREATE TABLE IF NOT EXISTS cs_executions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  ticket_id       uuid,
  approval_id     uuid,
  idempotency_key varchar(200) NOT NULL,
  action_type     varchar(60) NOT NULL,
  status          varchar(20) NOT NULL DEFAULT 'pending', -- pending | succeeded | failed | unknown | blocked
  simulated       boolean NOT NULL DEFAULT true,          -- true = simulierte Ausführung (kein echter externer Effekt)
  detail          jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_exec_idem ON cs_executions(org_id, idempotency_key);

-- Mitarbeiteranfragen (Eskalationen)
CREATE TABLE IF NOT EXISTS cs_staff_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  ticket_id       uuid NOT NULL REFERENCES cs_tickets(id) ON DELETE CASCADE,
  assignee        varchar(30) NOT NULL,                   -- yusuf | kris | lager
  reason          varchar(255),
  summary         text,
  customer_history text,
  question        text,
  urgency         varchar(20) NOT NULL DEFAULT 'normal',
  status          varchar(20) NOT NULL DEFAULT 'open',    -- open | answered | closed
  answer          text,
  answered_by     varchar(255),
  answered_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_cs_staff_req ON cs_staff_requests(org_id, status);

-- Wiedervorlagen
CREATE TABLE IF NOT EXISTS cs_followups (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  ticket_id       uuid REFERENCES cs_tickets(id) ON DELETE CASCADE,
  staff_request_id uuid,
  kind            varchar(40) NOT NULL DEFAULT 'staff_reminder',
  due_at          timestamptz NOT NULL,
  sent_at         timestamptz,
  status          varchar(20) NOT NULL DEFAULT 'pending', -- pending | sent | cancelled
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_cs_followup_due ON cs_followups(org_id, status, due_at);

-- Tagesberichte (Archiv; E-Mail-Versand vorerst deaktiviert)
CREATE TABLE IF NOT EXISTS cs_daily_reports (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  report_date     date NOT NULL,
  content         jsonb,
  markdown        text,
  recipients      jsonb,
  email_sent      boolean NOT NULL DEFAULT false,
  created_by_bot_id uuid,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_report_date ON cs_daily_reports(org_id, report_date);

-- Integrationsstatus (Anzeige/Vorbereitung, keine produktiven Schreibaktionen)
CREATE TABLE IF NOT EXISTS cs_integrations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  key             varchar(40) NOT NULL,                   -- email | shopify | dhl | tiktok | knowledge-center
  status          varchar(20) NOT NULL DEFAULT 'not_connected',
  permissions     jsonb,
  last_success_at timestamptz,
  last_error      varchar(500),
  last_error_at   timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_integration_key ON cs_integrations(org_id, key);

-- Aktivitätsprotokoll
CREATE TABLE IF NOT EXISTS cs_audit_logs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  actor_type      varchar(20) NOT NULL DEFAULT 'user',    -- user | bot | system
  actor_id        uuid,
  actor_name      varchar(255),
  action          varchar(80) NOT NULL,
  entity_type     varchar(40),
  entity_id       uuid,
  ticket_id       uuid,
  summary         text,
  metadata        jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_cs_audit_org ON cs_audit_logs(org_id, created_at);
CREATE INDEX IF NOT EXISTS ix_cs_audit_ticket ON cs_audit_logs(org_id, ticket_id);
