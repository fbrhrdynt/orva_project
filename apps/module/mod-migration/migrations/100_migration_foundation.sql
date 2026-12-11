-- Migration Center: contacts of former apps, the subdomain map and
-- announcement emails about the move to ORVA.
BEGIN;
CREATE SCHEMA IF NOT EXISTS migration;
CREATE TABLE IF NOT EXISTS migration.contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  email varchar(254) NOT NULL CHECK (email = lower(email)),
  name varchar(160) NOT NULL DEFAULT '',
  source_app varchar(60) NOT NULL,
  source_ref varchar(80) NOT NULL DEFAULT '',
  registered_at timestamptz,
  email_verified boolean NOT NULL DEFAULT false,
  login_method varchar(40) NOT NULL DEFAULT '',
  notes varchar(500) NOT NULL DEFAULT '',
  status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','unsubscribed','bounced','excluded')),
  unsubscribe_token char(40) NOT NULL UNIQUE,
  unsubscribed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, email, source_app)
);
CREATE TABLE IF NOT EXISTS migration.sites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  source_app varchar(60) NOT NULL,
  host varchar(253) NOT NULL,
  purpose varchar(300) NOT NULL DEFAULT '',
  new_url varchar(500) NOT NULL DEFAULT '',
  status varchar(20) NOT NULL DEFAULT 'running' CHECK (status IN ('running','redirect_ready','redirected','deletable','deleted','keep')),
  notes varchar(1000) NOT NULL DEFAULT '',
  sort_order integer NOT NULL DEFAULT 100,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, host)
);
CREATE TABLE IF NOT EXISTS migration.announcements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  subject varchar(200) NOT NULL,
  body text NOT NULL CHECK (length(body) <= 20000),
  audience varchar(60) NOT NULL DEFAULT 'all',
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent')),
  recipient_count integer NOT NULL DEFAULT 0,
  sent_at timestamptz,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS migration.recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  announcement_id uuid NOT NULL REFERENCES migration.announcements(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES migration.contacts(id) ON DELETE SET NULL,
  email varchar(254) NOT NULL,
  outbox_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS migration_recipients_ann_idx ON migration.recipients(announcement_id);
COMMIT;
