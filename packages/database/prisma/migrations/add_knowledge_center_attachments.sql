-- Filapen Knowledge Center — Phase D (Dokumentenverwaltung).
-- Rein additiv: nur neue Tabelle kc_attachments. Dateien liegen in R2
-- (StorageService); Download via authentifiziertem Proxy-Stream.

CREATE TABLE IF NOT EXISTS kc_attachments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL,
  article_id       uuid REFERENCES kc_articles(id) ON DELETE CASCADE,
  category_id      uuid,
  product_id       uuid,
  file_name        varchar(500) NOT NULL,
  file_url         text NOT NULL,
  storage_key      text NOT NULL,
  file_size        integer NOT NULL,
  mime_type        varchar(150) NOT NULL,
  file_type        varchar(30) NOT NULL DEFAULT 'other',
  title            varchar(500),
  description      text,
  language         varchar(10),
  uploaded_by      uuid,
  uploaded_by_name varchar(255),
  metadata         jsonb,
  archived_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kc_attachments_org_id_idx ON kc_attachments(org_id);
CREATE INDEX IF NOT EXISTS kc_attachments_org_article_idx ON kc_attachments(org_id, article_id);
CREATE INDEX IF NOT EXISTS kc_attachments_org_product_idx ON kc_attachments(org_id, product_id);
CREATE INDEX IF NOT EXISTS kc_attachments_org_category_idx ON kc_attachments(org_id, category_id);
