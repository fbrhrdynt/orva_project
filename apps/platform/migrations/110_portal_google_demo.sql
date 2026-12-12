-- 1. The Space workspace is folded into LogiSource: its modules and external
--    apps move there and the workspace is removed.
-- 2. Google sign-in: identities linked to ORVA users.
-- 3. Portal users (signed up with Google) can request a Corporate ERP demo;
--    the owner approves it, which grants a time-limited membership.
BEGIN;
INSERT INTO core.workspaces(key, name, description, icon, color, sort_order)
VALUES ('logisource', 'LogiSource', 'Tools, layanan dan aplikasi LogiSource', 'layers', 'teal', 20)
ON CONFLICT (key) DO UPDATE SET name = CASE WHEN core.workspaces.name = core.workspaces.key THEN EXCLUDED.name ELSE core.workspaces.name END;
INSERT INTO core.organization_workspaces(organization_id, workspace_key, enabled)
SELECT organization_id, 'logisource', true FROM core.organization_workspaces WHERE workspace_key = 'toolkit' AND enabled
ON CONFLICT (organization_id, workspace_key) DO UPDATE SET enabled = true;
UPDATE core.modules SET workspace_key = 'logisource'
 WHERE workspace_key = 'toolkit' AND EXISTS (SELECT 1 FROM core.workspaces WHERE key = 'logisource');
DO $$ BEGIN
  IF to_regclass('connected.apps') IS NOT NULL THEN
    UPDATE connected.apps SET workspace_key = NULL WHERE workspace_key = 'toolkit';
  END IF;
END $$;
DELETE FROM core.workspaces w WHERE w.key = 'toolkit' AND NOT EXISTS (SELECT 1 FROM core.modules m WHERE m.workspace_key = w.key);

CREATE TABLE IF NOT EXISTS core.user_identities (
  provider varchar(20) NOT NULL,
  subject varchar(255) NOT NULL,
  user_id uuid NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
  email varchar(254) NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS user_identities_user_idx ON core.user_identities(user_id);

ALTER TABLE core.memberships ADD COLUMN IF NOT EXISTS expires_at timestamptz;

CREATE TABLE IF NOT EXISTS core.platform_settings (
  key varchar(80) PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS core.demo_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
  company varchar(160) NOT NULL,
  job_title varchar(120) NOT NULL DEFAULT '',
  phone varchar(40) NOT NULL DEFAULT '',
  company_size varchar(20) NOT NULL DEFAULT '',
  needs varchar(2000) NOT NULL DEFAULT '',
  status varchar(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired','cancelled')),
  demo_organization_id uuid REFERENCES core.organizations(id) ON DELETE SET NULL,
  expires_at timestamptz,
  decided_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  decision_note varchar(500) NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS demo_requests_status_idx ON core.demo_requests(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS demo_requests_one_open_idx ON core.demo_requests(user_id) WHERE status = 'pending';
COMMIT;
