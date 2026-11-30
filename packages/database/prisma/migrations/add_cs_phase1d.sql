-- Phase 1D — Webhook-Konfiguration vereinheitlichen + simulierter Automatikmodus.
-- Webhook-URL/Secret liegen AUSSCHLIESSLICH in der Serverumgebung (GROKBOT_/LEA_WEBHOOK_URL/-SECRET).
-- Die früheren cs_settings-Webhook-Spalten (webhook_*_url/webhook_secret_hash) bleiben bestehen,
-- werden aber NICHT mehr als Konfigurationsquelle verwendet (keine parallelen Mechanismen).

ALTER TABLE cs_settings
  ADD COLUMN IF NOT EXISTS simulated_automation boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_activation_grokbot_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_activation_lea_at timestamptz;
