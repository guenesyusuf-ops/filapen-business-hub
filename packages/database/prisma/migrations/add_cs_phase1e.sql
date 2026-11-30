-- Phase 1E — Geschützter Sandbox-Modus: ECHTE Webhook-Aktivierung von Lea/Grokbot,
-- aber ausschließlich für simulierte Tickets und nur außerhalb des Produktivbetriebs.
-- Die eigentliche Kundenaktion bleibt durch die Freigabekontrolle (Einrichtungsmodus/Not-Aus) gesperrt.

ALTER TABLE cs_settings
  ADD COLUMN IF NOT EXISTS sandbox_automation boolean NOT NULL DEFAULT false;
