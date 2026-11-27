-- ORVA platform foundation: module registry metadata, audit module key,
-- domain event outbox, document numbering, preferences and notifications.
BEGIN;

-- Module registry metadata used by the launcher, navigation and module manager.
ALTER TABLE core.modules
  ADD COLUMN IF NOT EXISTS category varchar(60) NOT NULL DEFAULT 'platform',
  ADD COLUMN IF NOT EXISTS icon varchar(40) NOT NULL DEFAULT 'grid',
  ADD COLUMN IF NOT EXISTS color varchar(20) NOT NULL DEFAULT 'blue',
  ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS version varchar(32) NOT NULL DEFAULT '0.0.0.0',
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

UPDATE core.modules m SET category = v.category, icon = v.icon, color = v.color, sort_order = v.sort_order,
       description = v.description, status = v.status, version = v.version, updated_at = now()
FROM (VALUES
  ('crm',            'sales_customers', 'users',     'teal',   10, 'Leads, pipeline, customers & activities',  'available',   '0.3.0.0'),
  ('sales',          'sales_customers', 'cart',      'teal',   20, 'Quotations, orders, invoices & payments',  'available',   '0.1.0.0'),
  ('service',        'sales_customers', 'lifebuoy',  'teal',   30, 'Customer support & field service',         'coming_soon', '0.0.0.0'),
  ('subscriptions',  'sales_customers', 'repeat',    'teal',   40, 'Recurring services & rental',              'coming_soon', '0.0.0.0'),
  ('marketing',      'sales_customers', 'megaphone', 'teal',   50, 'Campaigns, website & commerce',            'coming_soon', '0.0.0.0'),
  ('finance',        'finance',         'ledger',    'green',  10, 'Accounting, payments & budgets',           'coming_soon', '0.0.0.0'),
  ('procurement',    'supply_chain',    'truck',     'amber',  10, 'Purchasing & supplier management',         'coming_soon', '0.0.0.0'),
  ('inventory',      'supply_chain',    'box',       'amber',  20, 'Products, stock & warehouse',              'coming_soon', '0.0.0.0'),
  ('manufacturing',  'supply_chain',    'factory',   'amber',  30, 'Production, BOM & MRP',                    'coming_soon', '0.0.0.0'),
  ('quality',        'supply_chain',    'shield',    'amber',  40, 'Inspections & quality control',            'coming_soon', '0.0.0.0'),
  ('fleet',          'supply_chain',    'car',       'amber',  50, 'Vehicles & fleet operations',              'coming_soon', '0.0.0.0'),
  ('assets',         'operations',      'wrench',    'slate',  10, 'Assets, equipment & maintenance',          'coming_soon', '0.0.0.0'),
  ('hr',             'people',          'id',        'indigo', 10, 'Employees, attendance & leave',            'coming_soon', '0.0.0.0'),
  ('projects',       'projects',        'kanban',    'violet', 10, 'Projects, tasks & timesheets',             'coming_soon', '0.0.0.0'),
  ('documents',      'projects',        'file',      'violet', 20, 'Documents, approvals & teamwork',          'coming_soon', '0.0.0.0'),
  ('analytics',      'platform',        'chart',     'blue',   10, 'Dashboards, reports & forecasting',        'coming_soon', '0.0.0.0'),
  ('administration', 'platform',        'settings',  'blue',   20, 'Platform settings & access control',       'coming_soon', '0.0.0.0')
) AS v(module_key, category, icon, color, sort_order, description, status, version)
WHERE m.module_key = v.module_key;

-- Sales was registered as "coming soon" before; organizations that already use
-- CRM receive Sales as well (same customer-to-cash flow). Other organizations
-- are not changed: entitlements stay an explicit administrator decision.
INSERT INTO core.organization_modules(organization_id, module_key, enabled)
SELECT om.organization_id, 'sales', true
  FROM core.organization_modules om
 WHERE om.module_key = 'crm' AND om.enabled = true
ON CONFLICT (organization_id, module_key) DO NOTHING;

-- Audit events carry the module that produced them.
ALTER TABLE core.admin_audit_events ADD COLUMN IF NOT EXISTS module_key varchar(80);
CREATE INDEX IF NOT EXISTS admin_audit_org_module_idx ON core.admin_audit_events(organization_id, module_key, created_at DESC);

-- Domain event outbox: cross-module integration goes through events, not
-- through another module's tables.
CREATE TABLE IF NOT EXISTS core.domain_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  event_type varchar(120) NOT NULL,
  producer varchar(80) NOT NULL,
  schema_version integer NOT NULL DEFAULT 1,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX IF NOT EXISTS domain_events_org_created_idx ON core.domain_events(organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS domain_events_pending_idx ON core.domain_events(created_at) WHERE delivered_at IS NULL;

-- Gap-free document numbering per organization, key and period (year).
CREATE TABLE IF NOT EXISTS core.document_sequences (
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  sequence_key varchar(80) NOT NULL,
  period varchar(10) NOT NULL,
  prefix varchar(20) NOT NULL,
  padding smallint NOT NULL DEFAULT 5 CHECK (padding BETWEEN 3 AND 10),
  next_value bigint NOT NULL DEFAULT 1 CHECK (next_value > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, sequence_key, period)
);

-- Per-user preferences (favorite apps, list settings, last organization).
CREATE TABLE IF NOT EXISTS core.user_preferences (
  user_id uuid NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
  preference_key varchar(80) NOT NULL,
  preference_value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, preference_key)
);

ALTER TABLE core.users ADD COLUMN IF NOT EXISTS last_organization_id uuid REFERENCES core.organizations(id) ON DELETE SET NULL;
ALTER TABLE core.users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;

-- In-app notifications.
CREATE TABLE IF NOT EXISTS core.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
  module_key varchar(80),
  title varchar(200) NOT NULL,
  body varchar(1000) NOT NULL DEFAULT '',
  link varchar(255) NOT NULL DEFAULT '',
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON core.notifications(user_id, organization_id, created_at DESC);

COMMIT;
