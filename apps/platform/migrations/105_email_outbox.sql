-- Outbound email outbox (sent by the platform mailer through the
-- organization's SMTP servers from Settings Center, with retries).
BEGIN;
CREATE TABLE IF NOT EXISTS core.email_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  module_key varchar(80) NOT NULL,
  reference_type varchar(60) NOT NULL DEFAULT '',
  reference_id uuid,
  to_emails text[] NOT NULL,
  cc_emails text[] NOT NULL DEFAULT '{}',
  reply_to varchar(254) NOT NULL DEFAULT '',
  subject varchar(300) NOT NULL,
  text_body text NOT NULL DEFAULT '',
  html_body text NOT NULL DEFAULT '',
  message_id varchar(200) NOT NULL,
  in_reply_to varchar(200) NOT NULL DEFAULT '',
  ref_headers varchar(2000) NOT NULL DEFAULT '',
  status varchar(10) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','retry','sent','failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error varchar(500) NOT NULL DEFAULT '',
  server_reply varchar(500) NOT NULL DEFAULT '',
  smtp_server_id uuid REFERENCES core.smtp_servers(id) ON DELETE SET NULL,
  sent_at timestamptz,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_outbox_due_idx ON core.email_outbox(next_attempt_at) WHERE status IN ('queued','retry');
CREATE INDEX IF NOT EXISTS email_outbox_org_idx ON core.email_outbox(organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS email_outbox_ref_idx ON core.email_outbox(reference_type, reference_id);
COMMIT;
