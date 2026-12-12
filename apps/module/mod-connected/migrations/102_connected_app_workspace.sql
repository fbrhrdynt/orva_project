-- A connected app can be shown in another workspace than Connected Apps itself
-- (e.g. Itinerary in Space). NULL = the workspace of the Connected Apps module.
BEGIN;
ALTER TABLE connected.apps ADD COLUMN IF NOT EXISTS workspace_key varchar(40) REFERENCES core.workspaces(key) ON UPDATE CASCADE ON DELETE SET NULL;
COMMIT;
