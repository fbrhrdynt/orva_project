-- CRM: archive (soft delete) instead of permanent deletion, plus indexes for
-- duplicate detection and activity agendas.
BEGIN;

ALTER TABLE crm.records
  ADD COLUMN IF NOT EXISTS archived_at timestamptz,
  ADD COLUMN IF NOT EXISTS archived_by uuid REFERENCES core.users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS crm_records_active_idx
  ON crm.records(organization_id, record_type, updated_at DESC) WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_records_name_norm_idx
  ON crm.records(organization_id, record_type, lower(btrim(data->>'name')))
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_activities_due_idx
  ON crm.records(organization_id, (data->>'due_date'))
  WHERE record_type = 'activities' AND archived_at IS NULL;

COMMIT;
