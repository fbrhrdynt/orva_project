-- ORVA Asset Management: asset categories (depreciation rules), fixed assets
-- with depreciation schedules (straight line / declining balance, opening
-- balances for existing assets), depreciation posting batches, disposal,
-- custody history and maintenance (preventive plans and work logs).
BEGIN;

CREATE SCHEMA IF NOT EXISTS assets;

CREATE TABLE IF NOT EXISTS assets.categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(20) NOT NULL,
  name varchar(120) NOT NULL,
  method varchar(20) NOT NULL DEFAULT 'straight_line' CHECK (method IN ('straight_line','declining_balance','none')),
  useful_life_months integer NOT NULL DEFAULT 48 CHECK (useful_life_months BETWEEN 1 AND 600),
  tax_group varchar(30) NOT NULL DEFAULT '',          -- e.g. Kelompok 1 (PMK 72/2023)
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);

CREATE TABLE IF NOT EXISTS assets.assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(40) NOT NULL,
  name varchar(200) NOT NULL,
  category_id uuid NOT NULL REFERENCES assets.categories(id) ON DELETE RESTRICT,
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','running','fully_depreciated','disposed')),
  serial_number varchar(120) NOT NULL DEFAULT '',
  location varchar(200) NOT NULL DEFAULT '',
  custodian_employee_id uuid,                         -- HR employee (by id)
  custodian_name varchar(160) NOT NULL DEFAULT '',
  supplier_name varchar(200) NOT NULL DEFAULT '',
  purchase_reference varchar(120) NOT NULL DEFAULT '',
  acquisition_date date NOT NULL,
  in_service_date date NOT NULL,
  cost numeric(18,2) NOT NULL CHECK (cost > 0),
  salvage_value numeric(18,2) NOT NULL DEFAULT 0 CHECK (salvage_value >= 0),
  method varchar(20) NOT NULL CHECK (method IN ('straight_line','declining_balance','none')),
  useful_life_months integer NOT NULL CHECK (useful_life_months BETWEEN 1 AND 600),
  depreciation_start char(7) NOT NULL,                -- first month depreciated in ORVA (YYYY-MM)
  opening_accumulated numeric(18,2) NOT NULL DEFAULT 0 CHECK (opening_accumulated >= 0),
  acquisition_posting varchar(20) NOT NULL DEFAULT 'none' CHECK (acquisition_posting IN ('bank','cash','payable','opening','none')),
  warranty_until date,
  notes text NOT NULL DEFAULT '',
  disposal_date date,
  disposal_type varchar(10) CHECK (disposal_type IN ('sale','scrap')),
  disposal_proceeds numeric(18,2) NOT NULL DEFAULT 0,
  disposal_reason varchar(500) NOT NULL DEFAULT '',
  currency char(3) NOT NULL DEFAULT 'IDR',
  confirmed_at timestamptz,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code),
  CHECK (salvage_value < cost),
  CHECK (in_service_date >= acquisition_date),
  CHECK (opening_accumulated <= cost - salvage_value)
);
CREATE INDEX IF NOT EXISTS assets_list_idx ON assets.assets(organization_id, status, lower(name));

CREATE TABLE IF NOT EXISTS assets.depreciation_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  up_to char(7) NOT NULL,
  posting_date date NOT NULL,
  line_count integer NOT NULL DEFAULT 0,
  total numeric(18,2) NOT NULL DEFAULT 0,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);

CREATE TABLE IF NOT EXISTS assets.depreciation_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id uuid NOT NULL REFERENCES assets.assets(id) ON DELETE CASCADE,
  period char(7) NOT NULL,
  amount numeric(18,2) NOT NULL CHECK (amount >= 0),
  accumulated numeric(18,2) NOT NULL,
  book_value numeric(18,2) NOT NULL,
  batch_id uuid REFERENCES assets.depreciation_batches(id) ON DELETE SET NULL,
  posted_at timestamptz,
  UNIQUE (asset_id, period)
);
CREATE INDEX IF NOT EXISTS assets_depr_unposted_idx ON assets.depreciation_lines(period) WHERE posted_at IS NULL;

CREATE TABLE IF NOT EXISTS assets.maintenance_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  asset_id uuid NOT NULL REFERENCES assets.assets(id) ON DELETE CASCADE,
  name varchar(160) NOT NULL,
  interval_days integer NOT NULL CHECK (interval_days BETWEEN 1 AND 3650),
  next_due date NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assets_plans_due_idx ON assets.maintenance_plans(organization_id, next_due) WHERE active;

CREATE TABLE IF NOT EXISTS assets.maintenance_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  asset_id uuid NOT NULL REFERENCES assets.assets(id) ON DELETE CASCADE,
  plan_id uuid REFERENCES assets.maintenance_plans(id) ON DELETE SET NULL,
  maintenance_type varchar(12) NOT NULL CHECK (maintenance_type IN ('preventive','corrective','inspection')),
  status varchar(12) NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
  title varchar(200) NOT NULL,
  description text NOT NULL DEFAULT '',
  scheduled_date date NOT NULL,
  done_date date,
  vendor varchar(200) NOT NULL DEFAULT '',
  performed_by varchar(160) NOT NULL DEFAULT '',
  cost numeric(18,2) NOT NULL DEFAULT 0 CHECK (cost >= 0),
  payment_method varchar(20) CHECK (payment_method IN ('bank','cash','payable','none')),
  downtime_hours numeric(8,2) NOT NULL DEFAULT 0 CHECK (downtime_hours >= 0),
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assets_logs_idx ON assets.maintenance_logs(organization_id, status, scheduled_date);

CREATE TABLE IF NOT EXISTS assets.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  asset_id uuid NOT NULL REFERENCES assets.assets(id) ON DELETE CASCADE,
  event_type varchar(40) NOT NULL,
  summary varchar(500) NOT NULL,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assets_events_idx ON assets.events(asset_id, created_at DESC);

-- Finance accounts used by asset journals (orgs already using Finance).
UPDATE finance.accounts SET system_key = 'fixed_asset' WHERE code = '1-2100' AND system_key IS NULL
   AND NOT EXISTS (SELECT 1 FROM finance.accounts x WHERE x.organization_id = finance.accounts.organization_id AND x.system_key = 'fixed_asset');
UPDATE finance.accounts SET system_key = 'accumulated_depreciation' WHERE code = '1-2200' AND system_key IS NULL
   AND NOT EXISTS (SELECT 1 FROM finance.accounts x WHERE x.organization_id = finance.accounts.organization_id AND x.system_key = 'accumulated_depreciation');
UPDATE finance.accounts SET system_key = 'other_payable' WHERE code = '2-1400' AND system_key IS NULL
   AND NOT EXISTS (SELECT 1 FROM finance.accounts x WHERE x.organization_id = finance.accounts.organization_id AND x.system_key = 'other_payable');
UPDATE finance.accounts SET system_key = 'other_income' WHERE code = '7-1000' AND system_key IS NULL
   AND NOT EXISTS (SELECT 1 FROM finance.accounts x WHERE x.organization_id = finance.accounts.organization_id AND x.system_key = 'other_income');
UPDATE finance.accounts SET system_key = 'other_expense' WHERE code = '8-1000' AND system_key IS NULL
   AND NOT EXISTS (SELECT 1 FROM finance.accounts x WHERE x.organization_id = finance.accounts.organization_id AND x.system_key = 'other_expense');
INSERT INTO finance.accounts(organization_id, code, name, account_type, subtype, system_key)
SELECT DISTINCT j.organization_id, a.code, a.name, a.type, a.subtype, a.key
  FROM finance.journals j CROSS JOIN (VALUES
    ('6-5000', 'Beban Penyusutan', 'expense', 'expense', 'depreciation_expense'),
    ('6-5100', 'Beban Pemeliharaan & Perbaikan', 'expense', 'expense', 'maintenance_expense')) AS a(code, name, type, subtype, key)
ON CONFLICT DO NOTHING;

UPDATE core.modules SET status = 'available', version = '0.1.0.0', route = '/fixed-assets',
       description = 'Aset tetap, penyusutan otomatis, pelepasan aset & perawatan', updated_at = now()
 WHERE module_key = 'assets';
INSERT INTO core.organization_modules(organization_id, module_key, enabled)
SELECT organization_id, 'assets', true FROM core.organization_modules WHERE module_key = 'finance' AND enabled
ON CONFLICT (organization_id, module_key) DO NOTHING;

COMMIT;
