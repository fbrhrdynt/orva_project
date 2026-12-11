-- Document Verification: PDFs stamped with a QR code that opens /v/<id>.
-- The original and stamped files are kept (bytea); the public page shows
-- metadata only, never the file.
BEGIN;
CREATE SCHEMA IF NOT EXISTS verification;
CREATE TABLE IF NOT EXISTS verification.documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  title varchar(200) NOT NULL,
  notes varchar(1000) NOT NULL DEFAULT '',
  original_name varchar(255) NOT NULL,
  page_count integer NOT NULL,
  page_sizes jsonb NOT NULL DEFAULT '[]',
  source bytea NOT NULL,
  source_sha256 char(64) NOT NULL,
  output bytea,
  output_sha256 char(64),
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','valid','revoked')),
  stamp jsonb NOT NULL DEFAULT '{}',
  valid_until date,
  issuer_name varchar(160),
  issuer_email varchar(254),
  issued_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  issued_at timestamptz,
  revoked_at timestamptz,
  revoke_reason varchar(500),
  views integer NOT NULL DEFAULT 0,
  last_viewed_at timestamptz,
  source_system varchar(40) NOT NULL DEFAULT 'orva',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);
CREATE INDEX IF NOT EXISTS verification_docs_org_idx ON verification.documents(organization_id, created_at DESC);
CREATE TABLE IF NOT EXISTS verification.checks (
  id bigserial PRIMARY KEY,
  document_id uuid NOT NULL REFERENCES verification.documents(id) ON DELETE CASCADE,
  kind varchar(20) NOT NULL CHECK (kind IN ('view','match','mismatch')),
  checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS verification_checks_doc_idx ON verification.checks(document_id, checked_at DESC);
COMMIT;
