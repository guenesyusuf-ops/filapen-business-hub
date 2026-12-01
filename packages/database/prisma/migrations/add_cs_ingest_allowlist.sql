-- Kontrollierter Live-Test: Absender-Allowlist je Postfach. Ist sie nicht leer, werden
-- NUR E-Mails dieser Absender zu Tickets verarbeitet (z. B. ausschließlich die eigene
-- Test-E-Mail). Leer = keine Einschränkung.
ALTER TABLE cs_email_accounts ADD COLUMN IF NOT EXISTS ingest_allowlist text[] NOT NULL DEFAULT '{}';
