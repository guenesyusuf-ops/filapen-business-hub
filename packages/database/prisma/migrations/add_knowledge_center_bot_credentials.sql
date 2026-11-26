-- Filapen Knowledge Center — Phase E (Bot-API).
-- Rein additiv: nur neue Tabelle kc_bot_credentials. Es wird NUR der Token-Hash
-- gespeichert (nie Klartext). Tokens sind vom Hub-Login getrennt (kind:'bot').

CREATE TABLE IF NOT EXISTS kc_bot_credentials (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  name            varchar(255) NOT NULL,
  token_hash      varchar(128) NOT NULL,
  token_prefix    varchar(16) NOT NULL,
  scopes          text[] NOT NULL DEFAULT '{}',
  active          boolean NOT NULL DEFAULT true,
  expires_at      timestamptz,
  last_used_at    timestamptz,
  revoked_at      timestamptz,
  created_by      uuid,
  created_by_name varchar(255),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_kc_bot_token_hash UNIQUE (token_hash)
);
CREATE INDEX IF NOT EXISTS kc_bot_credentials_org_id_idx ON kc_bot_credentials(org_id);
