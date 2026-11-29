-- Inbound email: customer replies fetched from the support mailbox (IMAP)
-- are added to their ticket; new emails can open tickets. Message-IDs are
-- stored to never import the same email twice.
BEGIN;
ALTER TABLE service.messages ADD COLUMN IF NOT EXISTS external_id varchar(250);
CREATE UNIQUE INDEX IF NOT EXISTS service_messages_external_uq ON service.messages(external_id) WHERE external_id IS NOT NULL;
ALTER TABLE service.tickets ADD COLUMN IF NOT EXISTS email_message_id varchar(250);
CREATE UNIQUE INDEX IF NOT EXISTS service_tickets_email_uq ON service.tickets(organization_id, email_message_id) WHERE email_message_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS service.inbound_status (
  organization_id uuid PRIMARY KEY REFERENCES core.organizations(id) ON DELETE CASCADE,
  last_checked_at timestamptz,
  last_success_at timestamptz,
  last_error varchar(500) NOT NULL DEFAULT '',
  fetched_total integer NOT NULL DEFAULT 0,
  tickets_created integer NOT NULL DEFAULT 0,
  replies_added integer NOT NULL DEFAULT 0
);
COMMIT;
