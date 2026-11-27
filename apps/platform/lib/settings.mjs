// Organization settings stored in core.organization_settings (managed in the Settings Center).
import { pool } from './db.mjs';

export async function getOrgSetting(organizationId, key, db = pool) {
  const { rows } = await db.query(
    `SELECT setting_value FROM core.organization_settings WHERE organization_id = $1 AND setting_key = $2`,
    [organizationId, key],
  );
  return rows[0]?.setting_value || {};
}

export async function baseCurrency(organizationId, db = pool) {
  const general = await getOrgSetting(organizationId, 'general', db);
  const code = String(general.base_currency || '').toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : 'IDR';
}

export async function saveOrgSetting(organizationId, key, value, userId, db = pool) {
  await db.query(
    `INSERT INTO core.organization_settings(organization_id, setting_key, setting_value, updated_by)
     VALUES ($1, $2, $3::jsonb, $4)
     ON CONFLICT (organization_id, setting_key) DO UPDATE
       SET setting_value = EXCLUDED.setting_value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [organizationId, key, JSON.stringify(value), userId],
  );
}
