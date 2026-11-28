-- ORVA Projects & Timesheet foundation: projects with members and billing
-- settings, milestones, tasks (kanban) with comments, personnel rates and
-- timesheet entries (weekly entry, approval, billing through Sales).
BEGIN;

CREATE SCHEMA IF NOT EXISTS projects;

CREATE TABLE IF NOT EXISTS projects.projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(30) NOT NULL,
  name varchar(200) NOT NULL,
  description text NOT NULL DEFAULT '',
  customer_id uuid,                                  -- CRM customer (via CRM contract)
  customer_name varchar(200) NOT NULL DEFAULT '',
  manager_id uuid NOT NULL REFERENCES core.users(id) ON DELETE RESTRICT,
  status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('planning','active','on_hold','completed','cancelled')),
  billing_type varchar(20) NOT NULL DEFAULT 'non_billable' CHECK (billing_type IN ('non_billable','time_material','fixed_price')),
  default_bill_rate numeric(18,2) NOT NULL DEFAULT 0 CHECK (default_bill_rate >= 0),
  budget_hours numeric(10,2) NOT NULL DEFAULT 0 CHECK (budget_hours >= 0),
  budget_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (budget_amount >= 0),
  start_date date,
  end_date date,
  currency char(3) NOT NULL DEFAULT 'IDR',
  task_seq integer NOT NULL DEFAULT 0,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code),
  CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date),
  CHECK (billing_type = 'non_billable' OR customer_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS projects_list_idx ON projects.projects(organization_id, status, lower(name));

CREATE TABLE IF NOT EXISTS projects.members (
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects.projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
  bill_rate numeric(18,2) CHECK (bill_rate IS NULL OR bill_rate >= 0),   -- overrides the person's / project's rate
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS projects_members_user_idx ON projects.members(organization_id, user_id);

CREATE TABLE IF NOT EXISTS projects.milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects.projects(id) ON DELETE CASCADE,
  name varchar(200) NOT NULL,
  due_date date,
  amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),   -- billed amount for fixed-price projects
  reached_at timestamptz,
  invoice_id uuid,                                                 -- Sales invoice (by id, no cross-module FK)
  invoice_number varchar(40) NOT NULL DEFAULT '',
  sequence integer NOT NULL DEFAULT 10,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS projects_milestones_idx ON projects.milestones(project_id, sequence);

CREATE TABLE IF NOT EXISTS projects.tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects.projects(id) ON DELETE CASCADE,
  number integer NOT NULL,
  title varchar(250) NOT NULL,
  description text NOT NULL DEFAULT '',
  stage varchar(20) NOT NULL DEFAULT 'todo' CHECK (stage IN ('todo','in_progress','review','done','cancelled')),
  priority varchar(10) NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  assignee_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  milestone_id uuid REFERENCES projects.milestones(id) ON DELETE SET NULL,
  due_date date,
  planned_hours numeric(8,2) NOT NULL DEFAULT 0 CHECK (planned_hours >= 0),
  sequence integer NOT NULL DEFAULT 0,
  completed_at timestamptz,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, number)
);
CREATE INDEX IF NOT EXISTS projects_tasks_board_idx ON projects.tasks(project_id, stage, sequence);
CREATE INDEX IF NOT EXISTS projects_tasks_assignee_idx ON projects.tasks(organization_id, assignee_id, stage);

CREATE TABLE IF NOT EXISTS projects.task_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  task_id uuid NOT NULL REFERENCES projects.tasks(id) ON DELETE CASCADE,
  body varchar(4000) NOT NULL,
  author_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS projects_task_comments_idx ON projects.task_comments(task_id, created_at);

-- Hourly rates per person: cost (internal) and default billing rate.
CREATE TABLE IF NOT EXISTS projects.rates (
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
  cost_rate numeric(18,2) NOT NULL DEFAULT 0 CHECK (cost_rate >= 0),
  bill_rate numeric(18,2) NOT NULL DEFAULT 0 CHECK (bill_rate >= 0),
  updated_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);

CREATE TABLE IF NOT EXISTS projects.timesheets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES core.users(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL REFERENCES projects.projects(id) ON DELETE RESTRICT,
  task_id uuid REFERENCES projects.tasks(id) ON DELETE SET NULL,
  work_date date NOT NULL,
  hours numeric(5,2) NOT NULL CHECK (hours > 0 AND hours <= 24),
  description varchar(1000) NOT NULL DEFAULT '',
  billable boolean NOT NULL DEFAULT false,
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved')),
  reject_reason varchar(500) NOT NULL DEFAULT '',
  submitted_at timestamptz,
  approved_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  cost_rate numeric(18,2) NOT NULL DEFAULT 0,      -- snapshot at approval
  bill_rate numeric(18,2) NOT NULL DEFAULT 0,      -- snapshot at approval
  invoice_id uuid,                                  -- Sales invoice (by id)
  invoice_number varchar(40) NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- One cell per person / project / task / day in the weekly grid.
CREATE UNIQUE INDEX IF NOT EXISTS projects_timesheets_cell_uq
  ON projects.timesheets(user_id, project_id, COALESCE(task_id, '00000000-0000-0000-0000-000000000000'::uuid), work_date);
CREATE INDEX IF NOT EXISTS projects_timesheets_user_idx ON projects.timesheets(organization_id, user_id, work_date);
CREATE INDEX IF NOT EXISTS projects_timesheets_project_idx ON projects.timesheets(project_id, status, work_date);
CREATE INDEX IF NOT EXISTS projects_timesheets_invoice_idx ON projects.timesheets(invoice_id) WHERE invoice_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS projects.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  document_type varchar(20) NOT NULL CHECK (document_type IN ('project','task')),
  document_id uuid NOT NULL,
  event_type varchar(40) NOT NULL,
  summary varchar(500) NOT NULL,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS projects_events_doc_idx ON projects.events(organization_id, document_type, document_id, created_at DESC);

UPDATE core.modules SET status = 'available', version = '0.1.0.0', name = 'Projects',
       description = 'Proyek, tugas, milestone, timesheet & penagihan jam kerja', updated_at = now()
 WHERE module_key = 'projects';
INSERT INTO core.organization_modules(organization_id, module_key, enabled)
SELECT organization_id, 'projects', true FROM core.organization_modules WHERE module_key = 'hr' AND enabled
ON CONFLICT (organization_id, module_key) DO NOTHING;

COMMIT;
