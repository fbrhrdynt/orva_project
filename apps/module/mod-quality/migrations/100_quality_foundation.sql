-- ORVA Quality Management: control points (what to check, when), quality
-- checks created automatically from goods receipts and production (or by
-- hand), and quality alerts (non-conformance with root cause and actions).
BEGIN;

CREATE SCHEMA IF NOT EXISTS quality;

CREATE TABLE IF NOT EXISTS quality.control_points (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  name varchar(160) NOT NULL,
  product_id uuid,                                   -- Sales catalog product; NULL = every product
  product_name varchar(200) NOT NULL DEFAULT '',
  trigger varchar(12) NOT NULL CHECK (trigger IN ('receipt','production','manual')),
  check_type varchar(12) NOT NULL DEFAULT 'pass_fail' CHECK (check_type IN ('pass_fail','measure','checklist')),
  instructions text NOT NULL DEFAULT '',
  measure_unit varchar(30) NOT NULL DEFAULT '',
  min_value numeric(18,4),
  max_value numeric(18,4),
  checklist jsonb NOT NULL DEFAULT '[]'::jsonb,       -- ["Kemasan utuh", ...]
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (min_value IS NULL OR max_value IS NULL OR min_value <= max_value)
);
CREATE INDEX IF NOT EXISTS quality_cp_idx ON quality.control_points(organization_id, trigger, active);

CREATE TABLE IF NOT EXISTS quality.checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  control_point_id uuid REFERENCES quality.control_points(id) ON DELETE SET NULL,
  title varchar(200) NOT NULL,
  check_type varchar(12) NOT NULL CHECK (check_type IN ('pass_fail','measure','checklist')),
  instructions text NOT NULL DEFAULT '',
  measure_unit varchar(30) NOT NULL DEFAULT '',
  min_value numeric(18,4),
  max_value numeric(18,4),
  checklist jsonb NOT NULL DEFAULT '[]'::jsonb,
  product_id uuid,
  product_name varchar(200) NOT NULL DEFAULT '',
  quantity numeric(18,4),
  source_module varchar(40) NOT NULL DEFAULT 'quality',
  source_reference varchar(120) NOT NULL DEFAULT '',
  source_id uuid,
  source_link varchar(200) NOT NULL DEFAULT '',
  partner_name varchar(200) NOT NULL DEFAULT '',
  status varchar(10) NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','pass','fail')),
  measured_value numeric(18,4),
  checklist_result jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text NOT NULL DEFAULT '',
  checked_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);
CREATE INDEX IF NOT EXISTS quality_checks_idx ON quality.checks(organization_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS quality_checks_source_uq ON quality.checks(organization_id, control_point_id, source_id, product_id) WHERE source_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS quality.alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  title varchar(200) NOT NULL,
  description text NOT NULL DEFAULT '',
  check_id uuid REFERENCES quality.checks(id) ON DELETE SET NULL,
  product_id uuid,
  product_name varchar(200) NOT NULL DEFAULT '',
  source_reference varchar(120) NOT NULL DEFAULT '',
  partner_name varchar(200) NOT NULL DEFAULT '',
  priority varchar(10) NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  stage varchar(14) NOT NULL DEFAULT 'new' CHECK (stage IN ('new','investigating','action','closed','cancelled')),
  root_cause text NOT NULL DEFAULT '',
  corrective_action text NOT NULL DEFAULT '',
  preventive_action text NOT NULL DEFAULT '',
  assignee_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  deadline date,
  closed_at timestamptz,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);
CREATE INDEX IF NOT EXISTS quality_alerts_idx ON quality.alerts(organization_id, stage, created_at DESC);

CREATE TABLE IF NOT EXISTS quality.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  document_type varchar(10) NOT NULL CHECK (document_type IN ('check','alert')),
  document_id uuid NOT NULL,
  summary varchar(500) NOT NULL,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS quality_events_idx ON quality.events(document_type, document_id, created_at DESC);

UPDATE core.modules SET status = 'available', updated_at = now() WHERE module_key = 'quality';
INSERT INTO core.organization_modules(organization_id, module_key, enabled)
SELECT om.organization_id, 'quality', true FROM core.organization_modules om JOIN core.modules m ON m.module_key = 'quality'
 WHERE om.module_key = 'inventory' AND om.enabled
ON CONFLICT (organization_id, module_key) DO NOTHING;

COMMIT;
