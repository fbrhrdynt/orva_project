BEGIN;
CREATE SCHEMA IF NOT EXISTS lab;
CREATE TABLE IF NOT EXISTS lab.items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  kind varchar(20) NOT NULL DEFAULT 'project' CHECK (kind IN ('project','experiment','article')),
  title varchar(160) NOT NULL,
  slug varchar(80) NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,79}$'),
  category varchar(80) NOT NULL DEFAULT '',
  summary varchar(400) NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 50000),
  url varchar(500) NOT NULL DEFAULT '',
  repo_url varchar(500) NOT NULL DEFAULT '',
  status varchar(20) NOT NULL DEFAULT 'in_progress' CHECK (status IN ('idea','in_progress','live','archived')),
  tags text[] NOT NULL DEFAULT '{}',
  published boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 100,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, slug)
);
COMMIT;
