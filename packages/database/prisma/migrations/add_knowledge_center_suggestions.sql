-- Filapen Knowledge Center — Phase C (Lernsystem / Regelvorschlaege).
-- Rein additiv: legt nur die neue Tabelle kc_suggestions + ein Enum an.
-- Strukturierte Wenn-dann-Regeln brauchen KEINE neue Tabelle (werden im
-- vorhandenen kc_article_versions.structured JSONB gespeichert).

DO $$ BEGIN
  CREATE TYPE kc_suggestion_status AS ENUM ('new', 'reviewing', 'approved', 'rejected', 'deferred', 'converted');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS kc_suggestions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               uuid NOT NULL,
  title                varchar(500) NOT NULL,
  problem              text,
  product_id           uuid,
  proposed_solution    text,
  rationale            text,
  source               text,
  linked_article_id    uuid,
  status               kc_suggestion_status NOT NULL DEFAULT 'new',
  actor_type           varchar(20) NOT NULL DEFAULT 'user',
  created_by           uuid,
  created_by_name      varchar(255),
  converted_article_id uuid,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kc_suggestions_org_id_idx ON kc_suggestions(org_id);
CREATE INDEX IF NOT EXISTS kc_suggestions_org_status_idx ON kc_suggestions(org_id, status);
