-- ORVA Documents: folders (optionally restricted to members), documents with
-- versioned files (stored in the database, max 20 MB each, SHA-256), approval
-- workflows (all / any / in sequence) with comments, expiry reminders,
-- archive and an access/download history.
BEGIN;

CREATE SCHEMA IF NOT EXISTS documents;

CREATE TABLE IF NOT EXISTS documents.folders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  parent_id uuid REFERENCES documents.folders(id) ON DELETE CASCADE,   -- the API refuses to delete non-empty folders
  name varchar(120) NOT NULL,
  description varchar(500) NOT NULL DEFAULT '',
  restricted boolean NOT NULL DEFAULT false,         -- only members (and admins) see it
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS documents_folders_name_uq ON documents.folders(organization_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name));

CREATE TABLE IF NOT EXISTS documents.folder_members (
  folder_id uuid NOT NULL REFERENCES documents.folders(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
  PRIMARY KEY (folder_id, user_id)
);

CREATE TABLE IF NOT EXISTS documents.documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  folder_id uuid REFERENCES documents.folders(id) ON DELETE SET NULL,
  number varchar(40) NOT NULL,
  title varchar(200) NOT NULL,
  doc_type varchar(20) NOT NULL DEFAULT 'other' CHECK (doc_type IN ('contract','policy','sop','letter','certificate','report','form','other')),
  description text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}',
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','in_review','approved','rejected','archived')),
  current_version integer NOT NULL DEFAULT 0,
  approved_version integer,
  effective_date date,
  expiry_date date,
  reminded_at timestamptz,
  owner_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  counterparty varchar(200) NOT NULL DEFAULT '',     -- e.g. the other party of a contract
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);
CREATE INDEX IF NOT EXISTS documents_folder_idx ON documents.documents(organization_id, folder_id, status);
CREATE INDEX IF NOT EXISTS documents_expiry_idx ON documents.documents(organization_id, expiry_date) WHERE status <> 'archived';
CREATE INDEX IF NOT EXISTS documents_tags_idx ON documents.documents USING gin (tags);

CREATE TABLE IF NOT EXISTS documents.versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES documents.documents(id) ON DELETE CASCADE,
  version_no integer NOT NULL,
  file_name varchar(255) NOT NULL,
  content_type varchar(120) NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 20971520),
  sha256 char(64) NOT NULL,
  data bytea NOT NULL,
  note varchar(500) NOT NULL DEFAULT '',
  uploaded_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version_no)
);

CREATE TABLE IF NOT EXISTS documents.approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents.documents(id) ON DELETE CASCADE,
  version_no integer NOT NULL,
  mode varchar(10) NOT NULL CHECK (mode IN ('all','any','sequence')),
  status varchar(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  note varchar(1000) NOT NULL DEFAULT '',
  due_date date,
  requested_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS documents_approvals_doc_idx ON documents.approvals(document_id, requested_at DESC);

CREATE TABLE IF NOT EXISTS documents.approval_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_id uuid NOT NULL REFERENCES documents.approvals(id) ON DELETE CASCADE,
  sequence integer NOT NULL,
  approver_id uuid NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
  status varchar(20) NOT NULL CHECK (status IN ('waiting','pending','approved','rejected','skipped')),
  comment varchar(1000) NOT NULL DEFAULT '',
  acted_at timestamptz,
  UNIQUE (approval_id, approver_id)
);
CREATE INDEX IF NOT EXISTS documents_steps_approver_idx ON documents.approval_steps(approver_id, status);

CREATE TABLE IF NOT EXISTS documents.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents.documents(id) ON DELETE CASCADE,
  event_type varchar(40) NOT NULL,
  summary varchar(500) NOT NULL,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS documents_events_idx ON documents.events(document_id, created_at DESC);

UPDATE core.modules SET name = 'Documents', description = 'Arsip dokumen, versi, persetujuan & masa berlaku', updated_at = now() WHERE module_key = 'documents';

COMMIT;
