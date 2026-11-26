-- Filapen Knowledge Center — Phase B (Kern).
-- Rein additiv: legt ausschliesslich neue kc_* Tabellen und Enums an.
-- Keine bestehende Tabelle/Spalte wird geaendert oder entfernt.
-- Status bewusst schlank: draft -> active -> archived (keine mehrstufige Freigabe).

-- Enums (idempotent) -------------------------------------------------------
DO $$ BEGIN
  CREATE TYPE kc_article_status AS ENUM ('draft', 'active', 'archived');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE kc_content_type AS ENUM (
    'article', 'instruction', 'rule', 'guide', 'troubleshooting', 'faq',
    'product_info', 'replacement', 'discount', 'answer_example', 'checklist', 'decision_tree'
  );
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- Ordnerstruktur -----------------------------------------------------------
CREATE TABLE IF NOT EXISTS kc_categories (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  parent_id       uuid REFERENCES kc_categories(id) ON DELETE CASCADE,
  name            varchar(255) NOT NULL,
  description     text,
  icon            varchar(60),
  kind            varchar(30) NOT NULL DEFAULT 'folder',
  product_id      uuid,
  sort_order      integer NOT NULL DEFAULT 0,
  created_by      uuid,
  created_by_name varchar(255),
  archived_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kc_categories_org_id_idx ON kc_categories(org_id);
CREATE INDEX IF NOT EXISTS kc_categories_org_parent_idx ON kc_categories(org_id, parent_id);
CREATE INDEX IF NOT EXISTS kc_categories_org_product_idx ON kc_categories(org_id, product_id);

-- Produktwissensakten ------------------------------------------------------
CREATE TABLE IF NOT EXISTS kc_products (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id              uuid NOT NULL,
  product_id          uuid,
  category_id         uuid,
  name                varchar(255) NOT NULL,
  sku                 varchar(120),
  image_url           text,
  status              varchar(20) NOT NULL DEFAULT 'active',
  responsible_user_id uuid,
  responsible_name    varchar(255),
  last_reviewed_at    timestamptz,
  metadata            jsonb,
  created_by          uuid,
  created_by_name     varchar(255),
  archived_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kc_products_org_id_idx ON kc_products(org_id);
CREATE INDEX IF NOT EXISTS kc_products_org_product_idx ON kc_products(org_id, product_id);
CREATE INDEX IF NOT EXISTS kc_products_org_category_idx ON kc_products(org_id, category_id);

-- Wissenseintraege ---------------------------------------------------------
CREATE TABLE IF NOT EXISTS kc_articles (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL,
  category_id        uuid REFERENCES kc_categories(id) ON DELETE SET NULL,
  knowledge_id       varchar(60) NOT NULL,
  title              varchar(500) NOT NULL,
  summary            text,
  content_type       kc_content_type NOT NULL DEFAULT 'article',
  status             kc_article_status NOT NULL DEFAULT 'draft',
  language           varchar(10) NOT NULL DEFAULT 'de-DE',
  tags               text[] NOT NULL DEFAULT '{}',
  source             text,
  author_id          uuid,
  author_name        varchar(255),
  owner_id           uuid,
  owner_name         varchar(255),
  current_version_id uuid,
  valid_from         timestamptz,
  valid_until        timestamptz,
  next_review_at     timestamptz,
  sort_order         integer NOT NULL DEFAULT 0,
  archived_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_kc_article_org_knowledge UNIQUE (org_id, knowledge_id)
);
CREATE INDEX IF NOT EXISTS kc_articles_org_id_idx ON kc_articles(org_id);
CREATE INDEX IF NOT EXISTS kc_articles_org_status_idx ON kc_articles(org_id, status);
CREATE INDEX IF NOT EXISTS kc_articles_org_category_idx ON kc_articles(org_id, category_id);
CREATE INDEX IF NOT EXISTS kc_articles_org_type_idx ON kc_articles(org_id, content_type);

-- Versions-Historie --------------------------------------------------------
CREATE TABLE IF NOT EXISTS kc_article_versions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL,
  article_id       uuid NOT NULL REFERENCES kc_articles(id) ON DELETE CASCADE,
  version_num      integer NOT NULL,
  title            varchar(500) NOT NULL,
  content_markdown text NOT NULL,
  structured       jsonb,
  change_reason    text,
  created_by       uuid,
  created_by_name  varchar(255),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_kc_article_version UNIQUE (article_id, version_num)
);
CREATE INDEX IF NOT EXISTS kc_article_versions_org_id_idx ON kc_article_versions(org_id);
CREATE INDEX IF NOT EXISTS kc_article_versions_article_idx ON kc_article_versions(article_id);

-- Querverweise Wissenseintrag <-> Produktakte ------------------------------
CREATE TABLE IF NOT EXISTS kc_article_products (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL,
  article_id uuid NOT NULL REFERENCES kc_articles(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES kc_products(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_kc_article_product UNIQUE (article_id, product_id)
);
CREATE INDEX IF NOT EXISTS kc_article_products_org_id_idx ON kc_article_products(org_id);
CREATE INDEX IF NOT EXISTS kc_article_products_article_idx ON kc_article_products(article_id);
CREATE INDEX IF NOT EXISTS kc_article_products_product_idx ON kc_article_products(product_id);

-- Aenderungsprotokoll (Audit) ----------------------------------------------
CREATE TABLE IF NOT EXISTS kc_audit_logs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  actor_type  varchar(20) NOT NULL DEFAULT 'user',
  actor_id    uuid,
  actor_name  varchar(255),
  action      varchar(60) NOT NULL,
  entity_type varchar(40) NOT NULL,
  entity_id   uuid,
  summary     text,
  metadata    jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kc_audit_logs_org_id_idx ON kc_audit_logs(org_id);
CREATE INDEX IF NOT EXISTS kc_audit_logs_org_entity_idx ON kc_audit_logs(org_id, entity_type, entity_id);
CREATE INDEX IF NOT EXISTS kc_audit_logs_org_created_idx ON kc_audit_logs(org_id, created_at);
