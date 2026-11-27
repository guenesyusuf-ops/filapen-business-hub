-- CS-Freigaben: serverseitige Wartezeit-Ausnahme (z. B. falsche Lieferadresse).
-- Wird ausschließlich von Grokbot bei der Freigabe gesetzt, nicht von Lea. Additiv.
ALTER TABLE cs_approvals
  ADD COLUMN IF NOT EXISTS wait_exemption boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS wait_exemption_reason varchar(120);
