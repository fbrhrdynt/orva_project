-- Short Links: codes are unique across ORVA because they share /s/<code>.
BEGIN;
CREATE SCHEMA IF NOT EXISTS links;
CREATE TABLE IF NOT EXISTS links.links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(40) NOT NULL CHECK (code ~ '^[A-Za-z0-9_-]{3,40}$'),
  target_url varchar(2048) NOT NULL,
  title varchar(160) NOT NULL DEFAULT '',
  status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  expires_at timestamptz,
  clicks integer NOT NULL DEFAULT 0,
  last_clicked_at timestamptz,
  source varchar(40) NOT NULL DEFAULT 'orva',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS links_code_uidx ON links.links(lower(code));
CREATE INDEX IF NOT EXISTS links_org_idx ON links.links(organization_id, created_at DESC);
CREATE TABLE IF NOT EXISTS links.daily_clicks (
  link_id uuid NOT NULL REFERENCES links.links(id) ON DELETE CASCADE,
  day date NOT NULL,
  clicks integer NOT NULL DEFAULT 0,
  PRIMARY KEY (link_id, day)
);
COMMIT;
