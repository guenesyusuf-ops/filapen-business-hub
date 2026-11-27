-- Knowledge Center: Bot-API-Metriken (additiv, idempotent)
-- Request-Zähler, letzter Fehler + Zeitpunkt für die Bot-Zugänge-UI.
ALTER TABLE kc_bot_credentials
  ADD COLUMN IF NOT EXISTS request_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error varchar(500),
  ADD COLUMN IF NOT EXISTS last_error_at timestamptz;
