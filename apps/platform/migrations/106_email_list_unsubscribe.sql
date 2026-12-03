-- Bulk mail (marketing campaigns): per-message List-Unsubscribe URL; the
-- mailer adds List-Unsubscribe and List-Unsubscribe-Post (RFC 8058) headers.
BEGIN;
ALTER TABLE core.email_outbox ADD COLUMN IF NOT EXISTS list_unsubscribe varchar(500) NOT NULL DEFAULT '';
COMMIT;
