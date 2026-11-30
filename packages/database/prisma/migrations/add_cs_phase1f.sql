-- Phase 1F — Wartezeit auf Basis der LETZTEN relevanten Kundennachricht (nicht der ersten).
-- last_customer_message_at wird bei jeder eingehenden Kundennachricht aktualisiert und
-- ist die gemeinsame Berechnungsgrundlage für Freigabekontrolle + Scheduler.

ALTER TABLE cs_tickets
  ADD COLUMN IF NOT EXISTS last_customer_message_at timestamptz;

-- Bestehende Tickets: mit firstMessageAt vorbelegen (sonst NULL → Fallback greift ohnehin).
UPDATE cs_tickets SET last_customer_message_at = first_message_at WHERE last_customer_message_at IS NULL;
