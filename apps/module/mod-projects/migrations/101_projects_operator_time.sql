-- Operator time: internal projects open to every employee, and time logged
-- by a supervisor for crew members (also HR employees without an ORVA login).
BEGIN;

ALTER TABLE projects.projects ADD COLUMN IF NOT EXISTS open_to_all boolean NOT NULL DEFAULT false;
ALTER TABLE projects.projects DROP CONSTRAINT IF EXISTS projects_open_internal_check;
ALTER TABLE projects.projects ADD CONSTRAINT projects_open_internal_check CHECK (NOT open_to_all OR billing_type = 'non_billable');

ALTER TABLE projects.timesheets ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE projects.timesheets ADD COLUMN IF NOT EXISTS employee_id uuid;                 -- HR employee (by id, no cross-module FK)
ALTER TABLE projects.timesheets ADD COLUMN IF NOT EXISTS worker_name varchar(160) NOT NULL DEFAULT '';
ALTER TABLE projects.timesheets ADD COLUMN IF NOT EXISTS entered_by uuid REFERENCES core.users(id) ON DELETE SET NULL;
ALTER TABLE projects.timesheets DROP CONSTRAINT IF EXISTS timesheets_worker_check;
ALTER TABLE projects.timesheets ADD CONSTRAINT timesheets_worker_check CHECK (user_id IS NOT NULL OR employee_id IS NOT NULL);
UPDATE projects.timesheets x SET worker_name = u.full_name, entered_by = COALESCE(x.entered_by, x.user_id) FROM core.users u WHERE u.id = x.user_id AND x.worker_name = '';

DROP INDEX IF EXISTS projects.projects_timesheets_cell_uq;
CREATE UNIQUE INDEX IF NOT EXISTS projects_timesheets_cell_uq
  ON projects.timesheets(COALESCE(user_id, employee_id), project_id, COALESCE(task_id, '00000000-0000-0000-0000-000000000000'::uuid), work_date);
CREATE INDEX IF NOT EXISTS projects_timesheets_employee_idx ON projects.timesheets(organization_id, employee_id, work_date) WHERE employee_id IS NOT NULL;

COMMIT;
