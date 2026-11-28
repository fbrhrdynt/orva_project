-- ORVA HR / People Management foundation: departments, positions, employees
-- (linked to ORVA users), leave types/allocations/requests, public holidays,
-- attendance and expense claims.
BEGIN;

CREATE SCHEMA IF NOT EXISTS hr;

CREATE TABLE IF NOT EXISTS hr.departments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(20) NOT NULL,
  name varchar(120) NOT NULL,
  parent_id uuid REFERENCES hr.departments(id) ON DELETE SET NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);

CREATE TABLE IF NOT EXISTS hr.positions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  name varchar(120) NOT NULL,
  department_id uuid REFERENCES hr.departments(id) ON DELETE SET NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

CREATE TABLE IF NOT EXISTS hr.employees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  employee_number varchar(30) NOT NULL,
  full_name varchar(160) NOT NULL,
  work_email varchar(254) NOT NULL DEFAULT '',
  work_phone varchar(40) NOT NULL DEFAULT '',
  user_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  department_id uuid REFERENCES hr.departments(id) ON DELETE SET NULL,
  position_id uuid REFERENCES hr.positions(id) ON DELETE SET NULL,
  manager_id uuid REFERENCES hr.employees(id) ON DELETE SET NULL,
  employment_type varchar(20) NOT NULL DEFAULT 'permanent' CHECK (employment_type IN ('permanent','contract','probation','intern','freelance')),
  status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','resigned','terminated')),
  hire_date date NOT NULL DEFAULT CURRENT_DATE,
  contract_end_date date,
  exit_date date,
  exit_reason varchar(500) NOT NULL DEFAULT '',
  -- Personal data: visible to HR (approve permission / admins) and the employee only.
  birth_date date,
  gender varchar(10) CHECK (gender IN ('male','female')),
  national_id varchar(40) NOT NULL DEFAULT '',
  tax_id varchar(40) NOT NULL DEFAULT '',
  personal_email varchar(254) NOT NULL DEFAULT '',
  personal_phone varchar(40) NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  bank_account varchar(200) NOT NULL DEFAULT '',
  emergency_contact varchar(300) NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, employee_number),
  CHECK (manager_id IS NULL OR manager_id <> id)
);
CREATE UNIQUE INDEX IF NOT EXISTS hr_employees_user_uq ON hr.employees(organization_id, user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS hr_employees_list_idx ON hr.employees(organization_id, status, lower(full_name));
CREATE INDEX IF NOT EXISTS hr_employees_manager_idx ON hr.employees(manager_id);

CREATE TABLE IF NOT EXISTS hr.holidays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  holiday_date date NOT NULL,
  name varchar(160) NOT NULL,
  UNIQUE (organization_id, holiday_date)
);

CREATE TABLE IF NOT EXISTS hr.leave_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(20) NOT NULL,
  name varchar(120) NOT NULL,
  days_per_year numeric(6,2) NOT NULL DEFAULT 0 CHECK (days_per_year >= 0),
  requires_allocation boolean NOT NULL DEFAULT true,
  paid boolean NOT NULL DEFAULT true,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);

CREATE TABLE IF NOT EXISTS hr.leave_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES hr.employees(id) ON DELETE CASCADE,
  leave_type_id uuid NOT NULL REFERENCES hr.leave_types(id) ON DELETE CASCADE,
  year integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  days numeric(6,2) NOT NULL CHECK (days >= 0),
  updated_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (employee_id, leave_type_id, year)
);

CREATE TABLE IF NOT EXISTS hr.leave_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  employee_id uuid NOT NULL REFERENCES hr.employees(id) ON DELETE CASCADE,
  leave_type_id uuid NOT NULL REFERENCES hr.leave_types(id) ON DELETE RESTRICT,
  date_from date NOT NULL,
  date_to date NOT NULL,
  days numeric(6,2) NOT NULL CHECK (days > 0),
  reason varchar(1000) NOT NULL DEFAULT '',
  status varchar(20) NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','approved','rejected','cancelled')),
  status_reason varchar(500) NOT NULL DEFAULT '',
  approved_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number),
  CHECK (date_to >= date_from)
);
CREATE INDEX IF NOT EXISTS hr_leave_requests_emp_idx ON hr.leave_requests(employee_id, date_from);
CREATE INDEX IF NOT EXISTS hr_leave_requests_list_idx ON hr.leave_requests(organization_id, status, date_from DESC);

CREATE TABLE IF NOT EXISTS hr.attendance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES hr.employees(id) ON DELETE CASCADE,
  work_date date NOT NULL,
  check_in timestamptz,
  check_out timestamptz,
  source varchar(20) NOT NULL DEFAULT 'self' CHECK (source IN ('self','manual')),
  notes varchar(500) NOT NULL DEFAULT '',
  updated_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (employee_id, work_date),
  CHECK (check_out IS NULL OR check_in IS NULL OR check_out >= check_in)
);
CREATE INDEX IF NOT EXISTS hr_attendance_list_idx ON hr.attendance(organization_id, work_date DESC);

CREATE TABLE IF NOT EXISTS hr.expense_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  employee_id uuid NOT NULL REFERENCES hr.employees(id) ON DELETE RESTRICT,
  title varchar(200) NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved','rejected','paid','cancelled')),
  status_reason varchar(500) NOT NULL DEFAULT '',
  total numeric(18,2) NOT NULL DEFAULT 0,
  currency char(3) NOT NULL DEFAULT 'IDR',
  approved_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  paid_at timestamptz,
  payment_method varchar(20) CHECK (payment_method IN ('bank_transfer','cash')),
  payment_reference varchar(120) NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);
CREATE INDEX IF NOT EXISTS hr_expense_claims_list_idx ON hr.expense_claims(organization_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS hr.expense_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id uuid NOT NULL REFERENCES hr.expense_claims(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  expense_date date NOT NULL,
  category varchar(30) NOT NULL CHECK (category IN ('transport','travel','meals','accommodation','communication','office','other')),
  description varchar(500) NOT NULL,
  amount numeric(18,2) NOT NULL CHECK (amount > 0)
);

CREATE TABLE IF NOT EXISTS hr.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  document_type varchar(20) NOT NULL CHECK (document_type IN ('employee','leave','expense')),
  document_id uuid NOT NULL,
  event_type varchar(40) NOT NULL,
  summary varchar(500) NOT NULL,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hr_events_doc_idx ON hr.events(organization_id, document_type, document_id, created_at DESC);

-- Finance accounts used by approved / paid expense claims (orgs already using Finance).
INSERT INTO finance.accounts(organization_id, code, name, account_type, subtype, system_key)
SELECT DISTINCT j.organization_id, '2-1500', 'Hutang Klaim Karyawan', 'liability', 'current_liability', 'employee_payable'
  FROM finance.journals j
ON CONFLICT DO NOTHING;
INSERT INTO finance.accounts(organization_id, code, name, account_type, subtype, system_key)
SELECT DISTINCT j.organization_id, '6-8000', 'Beban Perjalanan & Klaim Karyawan', 'expense', 'expense', 'employee_expense'
  FROM finance.journals j
ON CONFLICT DO NOTHING;

UPDATE core.modules SET status = 'available', version = '0.1.0.0', description = 'Karyawan, struktur organisasi, cuti, absensi & klaim biaya', updated_at = now()
 WHERE module_key = 'hr';
INSERT INTO core.organization_modules(organization_id, module_key, enabled)
SELECT organization_id, 'hr', true FROM core.organization_modules WHERE module_key = 'finance' AND enabled
ON CONFLICT (organization_id, module_key) DO NOTHING;

COMMIT;
