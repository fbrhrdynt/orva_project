-- ORVA Analytics: no own tables; it reads every module through its
-- analytics contract. Enable it for organizations running Finance or Sales.
BEGIN;
UPDATE core.modules SET status = 'available', updated_at = now() WHERE module_key = 'analytics';
INSERT INTO core.organization_modules(organization_id, module_key, enabled)
SELECT DISTINCT om.organization_id, 'analytics', true FROM core.organization_modules om JOIN core.modules m ON m.module_key = 'analytics'
 WHERE om.module_key IN ('finance','sales') AND om.enabled
ON CONFLICT (organization_id, module_key) DO NOTHING;
COMMIT;
