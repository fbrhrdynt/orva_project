BEGIN;
CREATE SCHEMA IF NOT EXISTS developer;
CREATE TABLE IF NOT EXISTS developer.api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
  name varchar(80) NOT NULL,
  prefix varchar(16) NOT NULL,
  token_hash char(64) NOT NULL UNIQUE,
  scopes text[] NOT NULL DEFAULT '{}',
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS developer_keys_org_idx ON developer.api_keys(organization_id, user_id);
CREATE TABLE IF NOT EXISTS developer.daily_usage (
  key_id uuid NOT NULL REFERENCES developer.api_keys(id) ON DELETE CASCADE,
  day date NOT NULL,
  requests integer NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, day)
);
COMMIT;
