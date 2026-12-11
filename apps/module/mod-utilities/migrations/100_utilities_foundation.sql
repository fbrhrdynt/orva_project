-- Utilities: saved QR codes (the text tools and PDF tools keep no data).
BEGIN;
CREATE SCHEMA IF NOT EXISTS utilities;
CREATE TABLE IF NOT EXISTS utilities.qr_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  name varchar(120) NOT NULL,
  kind varchar(20) NOT NULL CHECK (kind IN ('url','text','wifi','vcard','email','phone','whatsapp')),
  fields jsonb NOT NULL DEFAULT '{}',
  content varchar(1600) NOT NULL,
  options jsonb NOT NULL DEFAULT '{}',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS utilities_qr_org_idx ON utilities.qr_codes(organization_id, updated_at DESC);
COMMIT;
