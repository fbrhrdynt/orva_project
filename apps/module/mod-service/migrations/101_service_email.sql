-- Service email: replies, acknowledgements and resolution notices sent to the
-- customer by email (platform outbox); link each message to its email.
BEGIN;
ALTER TABLE service.messages ADD COLUMN IF NOT EXISTS email_id uuid REFERENCES core.email_outbox(id) ON DELETE SET NULL;
ALTER TABLE service.messages ADD COLUMN IF NOT EXISTS email_to varchar(254) NOT NULL DEFAULT '';
ALTER TABLE service.messages DROP CONSTRAINT IF EXISTS messages_kind_check;
ALTER TABLE service.messages ADD CONSTRAINT messages_kind_check CHECK (kind IN ('reply','customer','note','system'));
COMMIT;
