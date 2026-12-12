-- Connected Apps for apps with accounts (Lamariva, VoltLab): visitors carry the
-- app's account id and email; events cover sign-up, login, logout and activity.
-- Apps can appear in the ORVA launcher.
BEGIN;
ALTER TABLE connected.visitors ADD COLUMN IF NOT EXISTS email varchar(254) NOT NULL DEFAULT '';
ALTER TABLE connected.visitors ADD COLUMN IF NOT EXISTS account_ref varchar(80) NOT NULL DEFAULT '';
ALTER TABLE connected.visitors ADD COLUMN IF NOT EXISTS logins integer NOT NULL DEFAULT 0;
ALTER TABLE connected.visitors ADD COLUMN IF NOT EXISTS last_login_at timestamptz;
ALTER TABLE connected.visitors ADD COLUMN IF NOT EXISTS login_method varchar(40) NOT NULL DEFAULT '';
ALTER TABLE connected.events DROP CONSTRAINT IF EXISTS events_kind_check;
ALTER TABLE connected.events ADD CONSTRAINT events_kind_check CHECK (kind IN ('register','visit','rename','action','signup','login','logout','login_failed','active'));
ALTER TABLE connected.apps ADD COLUMN IF NOT EXISTS kind varchar(20) NOT NULL DEFAULT 'visitors' CHECK (kind IN ('visitors','accounts'));
ALTER TABLE connected.apps ADD COLUMN IF NOT EXISTS show_in_launcher boolean NOT NULL DEFAULT true;
ALTER TABLE connected.apps ADD COLUMN IF NOT EXISTS icon varchar(40) NOT NULL DEFAULT 'link';
CREATE INDEX IF NOT EXISTS connected_visitors_email_idx ON connected.visitors(app_id, email);
COMMIT;
