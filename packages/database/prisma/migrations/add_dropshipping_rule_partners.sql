-- Dropshipping: Mehrere Dropshipper je Regel (Viele-zu-viele) + abgeleitete
-- Bestell-Sichtbarkeit. Rein additiv — keine bestehende Spalte/Tabelle wird
-- geaendert oder entfernt.

CREATE TABLE IF NOT EXISTS ds_rule_partners (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL,
  rule_id    uuid NOT NULL REFERENCES ds_rules(id) ON DELETE CASCADE,
  partner_id uuid NOT NULL REFERENCES ds_partners(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_ds_rule_partner UNIQUE (rule_id, partner_id)
);
CREATE INDEX IF NOT EXISTS ds_rule_partners_org_id_idx ON ds_rule_partners(org_id);
CREATE INDEX IF NOT EXISTS ds_rule_partners_rule_id_idx ON ds_rule_partners(rule_id);
CREATE INDEX IF NOT EXISTS ds_rule_partners_partner_id_idx ON ds_rule_partners(partner_id);

CREATE TABLE IF NOT EXISTS ds_order_partners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL,
  ds_order_id  uuid NOT NULL REFERENCES ds_orders(id) ON DELETE CASCADE,
  partner_id   uuid NOT NULL REFERENCES ds_partners(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_ds_order_partner UNIQUE (ds_order_id, partner_id)
);
CREATE INDEX IF NOT EXISTS ds_order_partners_org_id_idx ON ds_order_partners(org_id);
CREATE INDEX IF NOT EXISTS ds_order_partners_ds_order_id_idx ON ds_order_partners(ds_order_id);
CREATE INDEX IF NOT EXISTS ds_order_partners_partner_id_idx ON ds_order_partners(partner_id);
