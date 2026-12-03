-- ORVA Marketing: audience contacts (subscription status, unsubscribe token),
-- lists, email campaigns sent through the organization's SMTP outbox,
-- per-recipient tracking (opens, clicks) and unsubscribes.
BEGIN;

CREATE SCHEMA IF NOT EXISTS marketing;

CREATE TABLE IF NOT EXISTS marketing.contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  email varchar(254) NOT NULL,                        -- lower case
  name varchar(200) NOT NULL DEFAULT '',
  company varchar(200) NOT NULL DEFAULT '',
  source varchar(20) NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','import','crm')),
  crm_record_id uuid,
  status varchar(20) NOT NULL DEFAULT 'subscribed' CHECK (status IN ('subscribed','unsubscribed','bounced')),
  consent_note varchar(300) NOT NULL DEFAULT '',      -- how consent was obtained
  unsubscribe_token varchar(64) NOT NULL,
  unsubscribed_at timestamptz,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, email),
  UNIQUE (unsubscribe_token)
);

CREATE TABLE IF NOT EXISTS marketing.lists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  name varchar(120) NOT NULL,
  description varchar(500) NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

CREATE TABLE IF NOT EXISTS marketing.list_members (
  list_id uuid NOT NULL REFERENCES marketing.lists(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES marketing.contacts(id) ON DELETE CASCADE,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, contact_id)
);

CREATE TABLE IF NOT EXISTS marketing.campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  name varchar(160) NOT NULL,
  subject varchar(200) NOT NULL DEFAULT '',
  preheader varchar(200) NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  reply_to varchar(254) NOT NULL DEFAULT '',
  list_ids uuid[] NOT NULL DEFAULT '{}',
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','sending','sent','cancelled')),
  scheduled_at timestamptz,
  sent_at timestamptz,
  base_url varchar(200) NOT NULL DEFAULT '',          -- public origin for tracking & unsubscribe links
  recipient_count integer NOT NULL DEFAULT 0,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);
CREATE INDEX IF NOT EXISTS marketing_campaigns_due_idx ON marketing.campaigns(status, scheduled_at);

CREATE TABLE IF NOT EXISTS marketing.campaign_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES marketing.campaigns(id) ON DELETE CASCADE,
  position integer NOT NULL,
  url varchar(2000) NOT NULL,
  UNIQUE (campaign_id, position)
);

CREATE TABLE IF NOT EXISTS marketing.recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES marketing.campaigns(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES marketing.contacts(id) ON DELETE SET NULL,
  email varchar(254) NOT NULL,
  token varchar(64) NOT NULL UNIQUE,
  outbox_id uuid,                                     -- core.email_outbox (by id)
  opened_at timestamptz,
  open_count integer NOT NULL DEFAULT 0,
  clicked_at timestamptz,
  click_count integer NOT NULL DEFAULT 0,
  unsubscribed_at timestamptz,
  UNIQUE (campaign_id, email)
);

CREATE TABLE IF NOT EXISTS marketing.clicks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id uuid NOT NULL REFERENCES marketing.recipients(id) ON DELETE CASCADE,
  link_id uuid NOT NULL REFERENCES marketing.campaign_links(id) ON DELETE CASCADE,
  clicked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS marketing_clicks_link_idx ON marketing.clicks(link_id);

UPDATE core.modules SET description = 'Audiens, kampanye email, pelacakan buka/klik & berhenti berlangganan', updated_at = now() WHERE module_key = 'marketing';

COMMIT;
