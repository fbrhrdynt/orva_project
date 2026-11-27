-- ORVA Finance & Accounting foundation: chart of accounts, journals,
-- double-entry journal entries (manual and automatic from Sales, Procurement
-- and Inventory events), bank reconciliation and period lock.
BEGIN;

CREATE SCHEMA IF NOT EXISTS finance;

CREATE TABLE IF NOT EXISTS finance.accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(20) NOT NULL,
  name varchar(160) NOT NULL,
  account_type varchar(20) NOT NULL CHECK (account_type IN ('asset','liability','equity','income','expense')),
  subtype varchar(30) NOT NULL DEFAULT 'other',
  system_key varchar(40),
  reconcile boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  description varchar(500) NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);
CREATE UNIQUE INDEX IF NOT EXISTS finance_accounts_system_uq ON finance.accounts(organization_id, system_key) WHERE system_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS finance.journals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(10) NOT NULL,
  name varchar(120) NOT NULL,
  journal_type varchar(20) NOT NULL CHECK (journal_type IN ('sales','purchase','bank','cash','stock','general')),
  default_account_id uuid REFERENCES finance.accounts(id) ON DELETE SET NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);

CREATE TABLE IF NOT EXISTS finance.entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40),
  journal_id uuid NOT NULL REFERENCES finance.journals(id) ON DELETE RESTRICT,
  entry_date date NOT NULL,
  reference varchar(160) NOT NULL DEFAULT '',
  description varchar(500) NOT NULL DEFAULT '',
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','cancelled')),
  source_module varchar(40),
  source_type varchar(40),
  source_id uuid,
  source_key varchar(160),
  source_link varchar(255) NOT NULL DEFAULT '',
  reversal_of uuid REFERENCES finance.entries(id) ON DELETE RESTRICT,
  reversed_by uuid REFERENCES finance.entries(id) ON DELETE SET NULL,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  posted_at timestamptz,
  posted_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'draft' OR status = 'cancelled' OR number IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS finance_entries_number_uq ON finance.entries(organization_id, number) WHERE number IS NOT NULL;
-- One automatic entry per source event (idempotent posting).
CREATE UNIQUE INDEX IF NOT EXISTS finance_entries_source_uq ON finance.entries(organization_id, source_key) WHERE source_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS finance_entries_list_idx ON finance.entries(organization_id, entry_date DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS finance.entry_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id uuid NOT NULL REFERENCES finance.entries(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  account_id uuid NOT NULL REFERENCES finance.accounts(id) ON DELETE RESTRICT,
  partner_type varchar(20) CHECK (partner_type IN ('customer','supplier')),
  partner_id uuid,
  partner_name varchar(200) NOT NULL DEFAULT '',
  description varchar(500) NOT NULL DEFAULT '',
  debit numeric(18,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  reconciled_at timestamptz,
  statement_ref varchar(120) NOT NULL DEFAULT '',
  CHECK (debit = 0 OR credit = 0),
  CHECK (debit > 0 OR credit > 0)
);
CREATE INDEX IF NOT EXISTS finance_lines_account_idx ON finance.entry_lines(organization_id, account_id);
CREATE INDEX IF NOT EXISTS finance_lines_entry_idx ON finance.entry_lines(entry_id, sequence);
CREATE INDEX IF NOT EXISTS finance_lines_partner_idx ON finance.entry_lines(organization_id, partner_type, partner_id);

CREATE TABLE IF NOT EXISTS finance.entry_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  entry_id uuid NOT NULL REFERENCES finance.entries(id) ON DELETE CASCADE,
  event_type varchar(40) NOT NULL,
  summary varchar(500) NOT NULL,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS finance_entry_events_idx ON finance.entry_events(entry_id, created_at DESC);

-- Module registry: Finance becomes available for organizations running Sales.
UPDATE core.modules SET status = 'available', version = '0.1.0.0', description = 'Akuntansi, jurnal otomatis, kas & bank, laporan keuangan', updated_at = now()
 WHERE module_key = 'finance';
INSERT INTO core.organization_modules(organization_id, module_key, enabled)
SELECT organization_id, 'finance', true FROM core.organization_modules WHERE module_key = 'sales' AND enabled
ON CONFLICT (organization_id, module_key) DO NOTHING;

COMMIT;
