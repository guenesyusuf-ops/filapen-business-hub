-- Phase 2: Mehrere Postfächer je Unternehmen (Org) + Reply-Routing über das Empfängerpostfach.
-- Zuvor: ein Postfach je Org (UNIQUE auf org_id). Jetzt: mehrere Postfächer je Org,
-- eindeutig über (org_id, mailbox). Jedes Ticket merkt sich das empfangende Postfach,
-- damit Antworten immer über das ursprüngliche Empfängerpostfach / im richtigen Thread laufen.

-- 1) Einzel-Postfach-UNIQUE auf org_id entfernen (Constraint ODER Index, je nach Erzeugung).
ALTER TABLE cs_email_accounts DROP CONSTRAINT IF EXISTS cs_email_accounts_org_id_key;
DROP INDEX IF EXISTS cs_email_accounts_org_id_key;

-- 2) Eindeutigkeit je (org_id, mailbox) + Org-Index.
CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_email_account ON cs_email_accounts (org_id, mailbox);
CREATE INDEX IF NOT EXISTS cs_email_accounts_org_id_idx ON cs_email_accounts (org_id);

-- 3) Verwendungszweck des Postfachs (Hinweis; Lea unterscheider inhaltlich über das Knowledge Center).
ALTER TABLE cs_email_accounts ADD COLUMN IF NOT EXISTS purpose varchar(20) NOT NULL DEFAULT 'service';

-- 4) Empfangendes Postfach je Ticket (Reply-Routing).
ALTER TABLE cs_tickets ADD COLUMN IF NOT EXISTS mailbox varchar(320);
