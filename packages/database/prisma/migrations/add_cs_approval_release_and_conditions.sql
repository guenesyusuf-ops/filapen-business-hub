-- CS-Freigaben: KC-Release-Signatur (für zuverlässige Wissensstand-Prüfung) und
-- Vorbedingungen (z. B. erforderliche interne Eskalation). Additiv, idempotent.
ALTER TABLE cs_approvals
  ADD COLUMN IF NOT EXISTS kc_release_sig varchar(64),
  ADD COLUMN IF NOT EXISTS required_conditions jsonb;
