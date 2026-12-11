BEGIN;
CREATE SCHEMA IF NOT EXISTS snippets;
CREATE TABLE IF NOT EXISTS snippets.snippets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  title varchar(160) NOT NULL,
  language varchar(30) NOT NULL DEFAULT 'plaintext' CHECK (language ~ '^[a-z0-9+#_-]{1,30}$'),
  description varchar(1000) NOT NULL DEFAULT '',
  content text NOT NULL CHECK (length(content) <= 100000),
  tags text[] NOT NULL DEFAULT '{}',
  visibility varchar(20) NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','organization','public')),
  public_views integer NOT NULL DEFAULT 0,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS snippets_org_idx ON snippets.snippets(organization_id, updated_at DESC);
COMMIT;
