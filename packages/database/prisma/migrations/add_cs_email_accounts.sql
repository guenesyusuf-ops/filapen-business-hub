-- Phase 2 (Kundenservice-Echtbetrieb-Vorbereitung): zentrale Outlook/Microsoft-Graph-Anbindung.
-- Mandantenbezogen: je Org ein Postfach. Die zentralen App-Zugangsdaten (Tenant/Client/Secret)
-- liegen AUSSCHLIESSLICH in Serverumgebungsvariablen (MS_GRAPH_*), NICHT in der DB.
-- inbound_enabled bleibt false bis zur ausdrücklichen Produktivfreigabe.

CREATE TABLE IF NOT EXISTS cs_email_accounts (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                    uuid NOT NULL UNIQUE,
  provider                  varchar(20) NOT NULL DEFAULT 'microsoft',
  mailbox                   varchar(320) NOT NULL,
  inbound_enabled           boolean NOT NULL DEFAULT false,
  last_synced_at            timestamptz,
  last_message_received_at  timestamptz,
  last_sync_error           varchar(500),
  last_sync_error_at        timestamptz,
  created_by                uuid,
  created_by_name           varchar(255),
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);
