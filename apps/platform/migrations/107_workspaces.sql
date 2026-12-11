-- Workspaces: product groups of modules (Corporate ERP, LogiSource, …).
-- A module belongs to one workspace (manifest field "workspace"); an
-- organization enables workspaces, then modules inside them.
-- Access groups: named sets of modules granted to members together.
-- Owner invites: emails that become platform owners when their account is
-- created (through Settings Center, a seed or the owner sign-up with a code).
BEGIN;

CREATE TABLE IF NOT EXISTS core.workspaces (
  key varchar(40) PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9-]{1,39}$'),
  name varchar(80) NOT NULL,
  description varchar(500) NOT NULL DEFAULT '',
  icon varchar(40) NOT NULL DEFAULT 'layers',
  color varchar(20) NOT NULL DEFAULT 'blue',
  sort_order integer NOT NULL DEFAULT 100,
  status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  is_system boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO core.workspaces(key, name, description, icon, color, sort_order, is_system)
VALUES ('corporate-erp', 'Corporate ERP', 'ERP perusahaan: penjualan, rantai pasok, keuangan, SDM, proyek, aset dan analitik', 'building', 'blue', 10, true)
ON CONFLICT (key) DO NOTHING;

ALTER TABLE core.modules ADD COLUMN IF NOT EXISTS workspace_key varchar(40) NOT NULL DEFAULT 'corporate-erp'
  REFERENCES core.workspaces(key) ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS core.organization_workspaces (
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  workspace_key varchar(40) NOT NULL REFERENCES core.workspaces(key) ON UPDATE CASCADE ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  granted_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, workspace_key)
);
-- Every existing organization keeps Corporate ERP, and new organizations start with it.
INSERT INTO core.organization_workspaces(organization_id, workspace_key, enabled)
SELECT id, 'corporate-erp', true FROM core.organizations ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION core.default_organization_workspace() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  INSERT INTO core.organization_workspaces(organization_id, workspace_key, enabled) VALUES (NEW.id, 'corporate-erp', true) ON CONFLICT DO NOTHING;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS organizations_default_workspace ON core.organizations;
CREATE TRIGGER organizations_default_workspace AFTER INSERT ON core.organizations FOR EACH ROW EXECUTE FUNCTION core.default_organization_workspace();

CREATE TABLE IF NOT EXISTS core.access_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  name varchar(120) NOT NULL,
  description varchar(500) NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);
CREATE TABLE IF NOT EXISTS core.access_group_modules (
  group_id uuid NOT NULL REFERENCES core.access_groups(id) ON DELETE CASCADE,
  module_key varchar(80) NOT NULL REFERENCES core.modules(module_key) ON DELETE CASCADE,
  PRIMARY KEY (group_id, module_key)
);
CREATE TABLE IF NOT EXISTS core.access_group_members (
  group_id uuid NOT NULL REFERENCES core.access_groups(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS access_group_members_user_idx ON core.access_group_members(user_id);

CREATE TABLE IF NOT EXISTS core.owner_invites (
  email varchar(254) PRIMARY KEY CHECK (email = lower(email)),
  code_hash varchar(200),                               -- scrypt hash of the sign-up code (NULL = no self sign-up)
  organization_id uuid REFERENCES core.organizations(id) ON DELETE SET NULL,   -- home organization for sign-up
  note varchar(300) NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz,
  used_by uuid REFERENCES core.users(id) ON DELETE SET NULL
);

-- An account created for an invited owner email is a platform owner, whichever path created it.
CREATE OR REPLACE FUNCTION core.apply_owner_invite() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM core.owner_invites WHERE email = lower(NEW.email) AND used_at IS NULL) THEN
    NEW.is_platform_owner := true;
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE FUNCTION core.mark_owner_invite() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  UPDATE core.owner_invites SET used_at = now(), used_by = NEW.id WHERE email = lower(NEW.email) AND used_at IS NULL;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS users_owner_invite ON core.users;
CREATE TRIGGER users_owner_invite BEFORE INSERT ON core.users FOR EACH ROW EXECUTE FUNCTION core.apply_owner_invite();
DROP TRIGGER IF EXISTS users_owner_invite_used ON core.users;
CREATE TRIGGER users_owner_invite_used AFTER INSERT ON core.users FOR EACH ROW WHEN (NEW.is_platform_owner) EXECUTE FUNCTION core.mark_owner_invite();

COMMIT;
