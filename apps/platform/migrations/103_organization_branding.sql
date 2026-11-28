-- Company branding: one logo per organization (PNG/JPEG/WebP, max 512 KB),
-- served only to signed-in members of that organization.
BEGIN;
CREATE TABLE IF NOT EXISTS core.organization_logos (
  organization_id uuid PRIMARY KEY REFERENCES core.organizations(id) ON DELETE CASCADE,
  content_type varchar(30) NOT NULL CHECK (content_type IN ('image/png','image/jpeg','image/webp')),
  data bytea NOT NULL CHECK (octet_length(data) <= 524288),
  version integer NOT NULL DEFAULT 1,
  updated_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
