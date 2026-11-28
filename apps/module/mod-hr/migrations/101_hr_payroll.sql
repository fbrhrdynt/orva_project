-- ORVA Payroll (HR): salary profiles, salary components, monthly payroll runs
-- and payslips with BPJS and PPh 21 (TER), journaled to Finance.
BEGIN;

CREATE TABLE IF NOT EXISTS hr.payroll_profiles (
  employee_id uuid PRIMARY KEY REFERENCES hr.employees(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  basic_salary numeric(18,2) NOT NULL DEFAULT 0 CHECK (basic_salary >= 0),
  ptkp_status varchar(5) NOT NULL DEFAULT 'TK/0' CHECK (ptkp_status IN ('TK/0','TK/1','TK/2','TK/3','K/0','K/1','K/2','K/3')),
  bpjs_kesehatan boolean NOT NULL DEFAULT true,
  bpjs_ketenagakerjaan boolean NOT NULL DEFAULT true,   -- JHT, JKK, JKM
  bpjs_pensiun boolean NOT NULL DEFAULT true,           -- JP
  overtime_eligible boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  updated_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS hr.salary_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(20) NOT NULL,
  name varchar(120) NOT NULL,
  kind varchar(12) NOT NULL CHECK (kind IN ('earning','deduction')),
  calc varchar(12) NOT NULL DEFAULT 'fixed' CHECK (calc IN ('fixed','per_day')),   -- per_day = per attendance day
  fixed_allowance boolean NOT NULL DEFAULT false,   -- part of "upah tetap" (BPJS base, overtime rate)
  taxable boolean NOT NULL DEFAULT true,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);

CREATE TABLE IF NOT EXISTS hr.employee_components (
  employee_id uuid NOT NULL REFERENCES hr.employees(id) ON DELETE CASCADE,
  component_id uuid NOT NULL REFERENCES hr.salary_components(id) ON DELETE CASCADE,
  amount numeric(18,2) NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (employee_id, component_id)
);

CREATE TABLE IF NOT EXISTS hr.payroll_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40),
  period char(7) NOT NULL,                  -- YYYY-MM
  date_from date NOT NULL,
  date_to date NOT NULL,
  pay_date date NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','confirmed','paid','cancelled')),
  currency char(3) NOT NULL DEFAULT 'IDR',
  total_earnings numeric(18,2) NOT NULL DEFAULT 0,
  total_deductions numeric(18,2) NOT NULL DEFAULT 0,
  total_net numeric(18,2) NOT NULL DEFAULT 0,
  total_pph21 numeric(18,2) NOT NULL DEFAULT 0,
  total_employer numeric(18,2) NOT NULL DEFAULT 0,
  employee_count integer NOT NULL DEFAULT 0,
  notes varchar(1000) NOT NULL DEFAULT '',
  status_reason varchar(500) NOT NULL DEFAULT '',
  confirmed_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  confirmed_at timestamptz,
  paid_at timestamptz,
  payment_method varchar(20) CHECK (payment_method IN ('bank_transfer','cash')),
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (date_to >= date_from)
);
-- One active (non-cancelled) run per period.
CREATE UNIQUE INDEX IF NOT EXISTS hr_payroll_runs_period_uq ON hr.payroll_runs(organization_id, period) WHERE status <> 'cancelled';
CREATE UNIQUE INDEX IF NOT EXISTS hr_payroll_runs_number_uq ON hr.payroll_runs(organization_id, number) WHERE number IS NOT NULL;

CREATE TABLE IF NOT EXISTS hr.payslips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES hr.payroll_runs(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES hr.employees(id) ON DELETE RESTRICT,
  employee_name varchar(160) NOT NULL,
  employee_number varchar(30) NOT NULL,
  department_name varchar(120) NOT NULL DEFAULT '',
  position_name varchar(120) NOT NULL DEFAULT '',
  bank_account varchar(200) NOT NULL DEFAULT '',
  tax_id varchar(40) NOT NULL DEFAULT '',
  ptkp_status varchar(5) NOT NULL,
  working_days integer NOT NULL DEFAULT 0,      -- working days in the period
  paid_days integer NOT NULL DEFAULT 0,         -- working days employed in the period
  attendance_days integer NOT NULL DEFAULT 0,
  unpaid_leave_days numeric(6,2) NOT NULL DEFAULT 0,
  overtime_hours numeric(8,2) NOT NULL DEFAULT 0,
  gross numeric(18,2) NOT NULL DEFAULT 0,        -- total earnings
  tax_base numeric(18,2) NOT NULL DEFAULT 0,     -- penghasilan bruto for PPh 21
  ter_category char(1),
  ter_rate numeric(5,2),
  annualized boolean NOT NULL DEFAULT false,     -- December / leaver: annual PPh 21 calculation
  pph21 numeric(18,2) NOT NULL DEFAULT 0,
  bpjs_employee numeric(18,2) NOT NULL DEFAULT 0,
  bpjs_employer numeric(18,2) NOT NULL DEFAULT 0,
  other_deductions numeric(18,2) NOT NULL DEFAULT 0,
  net numeric(18,2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, employee_id)
);
CREATE INDEX IF NOT EXISTS hr_payslips_employee_idx ON hr.payslips(employee_id, created_at DESC);

CREATE TABLE IF NOT EXISTS hr.payslip_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payslip_id uuid NOT NULL REFERENCES hr.payslips(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  code varchar(30) NOT NULL,
  name varchar(160) NOT NULL,
  kind varchar(12) NOT NULL CHECK (kind IN ('earning','deduction','employer')),
  amount numeric(18,2) NOT NULL,
  taxable boolean NOT NULL DEFAULT false,
  manual boolean NOT NULL DEFAULT false        -- one-off line kept across recalculation (bonus, THR, kasbon)
);
CREATE INDEX IF NOT EXISTS hr_payslip_lines_idx ON hr.payslip_lines(payslip_id, sequence);

ALTER TABLE hr.events DROP CONSTRAINT IF EXISTS events_document_type_check;
ALTER TABLE hr.events ADD CONSTRAINT events_document_type_check CHECK (document_type IN ('employee','leave','expense','payroll'));

-- Finance accounts for payroll (orgs already using Finance).
UPDATE finance.accounts SET system_key = 'salary_expense' WHERE code = '6-1000' AND system_key IS NULL;
INSERT INTO finance.accounts(organization_id, code, name, account_type, subtype, system_key)
SELECT DISTINCT j.organization_id, a.code, a.name, a.type, a.subtype, a.key
  FROM finance.journals j CROSS JOIN (VALUES
    ('6-1000', 'Beban Gaji & Tunjangan', 'expense', 'expense', 'salary_expense'),
    ('6-1100', 'Beban BPJS Perusahaan', 'expense', 'expense', 'payroll_employer'),
    ('2-1600', 'Hutang Gaji', 'liability', 'current_liability', 'salary_payable'),
    ('2-1700', 'Hutang PPh 21', 'liability', 'current_liability', 'pph21_payable'),
    ('2-1800', 'Hutang BPJS', 'liability', 'current_liability', 'bpjs_payable'),
    ('1-1700', 'Piutang Karyawan', 'asset', 'current_asset', 'employee_receivable')) AS a(code, name, type, subtype, key)
ON CONFLICT DO NOTHING;

UPDATE core.modules SET version = '0.2.0.0', description = 'Karyawan, struktur, cuti, absensi, klaim biaya & payroll', updated_at = now() WHERE module_key = 'hr';

COMMIT;
