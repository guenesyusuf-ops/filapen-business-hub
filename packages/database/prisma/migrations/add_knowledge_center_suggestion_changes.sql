-- Knowledge Center Lernsystem: strukturierte Änderungsvorschläge (additiv, idempotent)
-- Unterstützt Änderungstypen create|update|extend|archive mit Referenz auf bestehende Einträge.
ALTER TABLE kc_suggestions
  ADD COLUMN IF NOT EXISTS change_type varchar(20) NOT NULL DEFAULT 'create',
  ADD COLUMN IF NOT EXISTS target_article_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS changes jsonb,
  ADD COLUMN IF NOT EXISTS applied_by_name varchar(255),
  ADD COLUMN IF NOT EXISTS applied_at timestamptz;
