-- Phase 1C: Bot-Orchestrierung, Systemstatus, strukturierte Pflichtbedingungen,
-- Eingangszeit-Validierung, vollständige KC-Release-Signatur (monoton).
-- Isoliert in cs_*/kc_* — keine FK in Kern-Tabellen. Keine Produktivaktivierung.

-- 1) Persistente Auftragswarteschlange (Hub-Seite der Bot-Zusammenarbeit).
CREATE TABLE IF NOT EXISTS cs_bot_tasks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL,
  ticket_id        uuid,
  draft_id         uuid,
  approval_id      uuid,
  type             varchar(40) NOT NULL,          -- review_request|decision_ready|revise|escalation_notify|daily_report|followup_due
  target_role      varchar(20) NOT NULL,          -- grokbot|lea|staff|system
  status           varchar(20) NOT NULL DEFAULT 'queued', -- queued|claimed|processing|done|failed|dead|cancelled
  priority         int NOT NULL DEFAULT 0,
  attempts         int NOT NULL DEFAULT 0,
  max_attempts     int NOT NULL DEFAULT 5,
  available_at     timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz,
  claimed_by       varchar(60),
  dedup_key        varchar(200),
  idempotency_key  varchar(200),
  payload          jsonb,
  last_error       varchar(500),
  result           jsonb,
  dispatched_at    timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
-- Nur EIN aktiver Auftrag je dedup_key (Schutz vor Doppelaufträgen/Endlosschleifen).
CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_task_dedup ON cs_bot_tasks(org_id, dedup_key)
  WHERE dedup_key IS NOT NULL AND status IN ('queued','claimed','processing');
CREATE INDEX IF NOT EXISTS ix_cs_task_claim ON cs_bot_tasks(org_id, target_role, status, available_at);
CREATE INDEX IF NOT EXISTS ix_cs_task_ticket ON cs_bot_tasks(org_id, ticket_id);

-- 2) Manuelle Bestätigungen für nicht automatisch prüfbare Pflichtbedingungen (manual_check).
CREATE TABLE IF NOT EXISTS cs_condition_confirmations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL,
  ticket_id      uuid NOT NULL,
  approval_id    uuid,
  condition_key  varchar(120) NOT NULL,
  confirmed_by   varchar(255),
  confirmed_by_id uuid,
  note           text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_cs_condconf ON cs_condition_confirmations(org_id, ticket_id, condition_key);

-- 3) Persistenter, monoton steigender KC-Release-Zähler + vollständige Signatur-Cache.
CREATE TABLE IF NOT EXISTS kc_release_counter (
  org_id      uuid PRIMARY KEY,
  revision    bigint NOT NULL DEFAULT 0,
  signature   varchar(64),
  fingerprint varchar(128),
  entry_count int NOT NULL DEFAULT 0,
  computed_at timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- 4) Einstellungen: Auto-Orchestrierung + weiteres Erinnerungsintervall.
ALTER TABLE cs_settings
  ADD COLUMN IF NOT EXISTS auto_orchestration     boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reminder_interval_hours int    NOT NULL DEFAULT 48,
  ADD COLUMN IF NOT EXISTS webhook_lea_url         varchar(500),
  ADD COLUMN IF NOT EXISTS webhook_grokbot_url     varchar(500),
  ADD COLUMN IF NOT EXISTS webhook_secret_hash     varchar(128);

-- 5) Ticket: Herkunft der Eingangszeit (trusted|simulated|manual) für Zeitstempel-Validierung.
ALTER TABLE cs_tickets
  ADD COLUMN IF NOT EXISTS received_at_source varchar(20) NOT NULL DEFAULT 'simulated';

-- 6) Nachricht: Herkunft der Eingangszeit je Nachricht.
ALTER TABLE cs_ticket_messages
  ADD COLUMN IF NOT EXISTS received_at_source varchar(20) NOT NULL DEFAULT 'simulated';
