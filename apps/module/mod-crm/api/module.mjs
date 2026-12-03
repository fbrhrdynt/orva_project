// ORVA CRM module: leads, customers, contacts, opportunities, activities and
// their configuration records. Stored as typed JSON documents in crm.records,
// validated against the entity contract in entities.mjs.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import {
  createRouter, dispatch, fail, readJson, isUuid, requireUuid, pageParams, pagination, DATE_RE,
} from '../../../platform/lib/http.mjs';
import { requirePermission, recordScope } from '../../../platform/lib/session.mjs';
import { audit, subscribe } from '../../../platform/lib/audit.mjs';
import { baseCurrency } from '../../../platform/lib/settings.mjs';
import { ENTITIES, ENTITY_KEYS, MAIN_ENTITIES, sortableKeys } from './entities.mjs';

export const key = 'crm';
const OPEN_ACTIVITY = `COALESCE(data->>'status','Planned') NOT IN ('Completed','Cancelled')`;

const today = () => todayIso();
const titleOf = (entity, data) => String(data?.[ENTITIES[entity].title] || '').trim();

function assertEntity(entity) {
  if (!ENTITY_KEYS.includes(entity)) fail(400, 'Entitas CRM tidak dikenal.');
  return ENTITIES[entity];
}

async function logEvent(db, { organizationId, recordId, recordType, eventType, summary, payload = {}, actorId }) {
  await db.query(
    `INSERT INTO crm.activity_events(organization_id, record_id, record_type, event_type, summary, payload, actor_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [organizationId, recordId, recordType, eventType, String(summary).slice(0, 500), JSON.stringify(payload), actorId || null],
  );
}

// ------------------------------------------------------------ normalization
async function lookupRecord(db, orgId, id, types) {
  const { rows } = await db.query(
    `SELECT id, record_type, data FROM crm.records WHERE id = $1 AND organization_id = $2 AND record_type = ANY($3::text[]) AND archived_at IS NULL`,
    [id, orgId, types],
  );
  return rows[0] || null;
}

async function lookupUser(db, orgId, id) {
  const { rows } = await db.query(
    `SELECT u.full_name FROM core.users u JOIN core.memberships m ON m.user_id = u.id
      WHERE u.id = $1 AND m.organization_id = $2 AND u.status = 'active' AND m.status = 'active'`,
    [id, orgId],
  );
  return rows[0]?.full_name || null;
}

function cleanScalar(field, key, raw) {
  const label = key.replace(/_/g, ' ');
  if (raw === undefined || raw === null || raw === '') return undefined;
  switch (field.type) {
    case 'text': case 'longtext': case 'phone': {
      const v = String(raw).trim();
      const max = field.max || (field.type === 'longtext' ? 5000 : field.type === 'phone' ? 40 : 255);
      if (v.length > max) fail(422, `${label} maksimal ${max} karakter.`);
      return v || undefined;
    }
    case 'email': {
      const v = String(raw).trim().toLowerCase();
      if (v.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) fail(422, `Format ${label} tidak valid.`);
      return v;
    }
    case 'url': {
      const v = String(raw).trim();
      if (v.length > 255) fail(422, `${label} terlalu panjang.`);
      return v;
    }
    case 'number': {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 1e15) fail(422, `${label} harus berupa angka positif.`);
      return n;
    }
    case 'percent': {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 100) fail(422, `${label} harus 0–100.`);
      return n;
    }
    case 'date': {
      const v = String(raw);
      if (!DATE_RE.test(v)) fail(422, `${label} harus berformat YYYY-MM-DD.`);
      return v;
    }
    case 'time': {
      const v = String(raw);
      if (!/^\d{2}:\d{2}$/.test(v)) fail(422, `${label} harus berformat HH:MM.`);
      return v;
    }
    case 'color': {
      const v = String(raw).trim();
      if (!/^#[0-9a-f]{6}$/i.test(v)) fail(422, `${label} harus berupa warna hex, mis. #4263D6.`);
      return v;
    }
    case 'enum': {
      const v = String(raw);
      if (field.options && !field.options.includes(v)) fail(422, `${label} tidak valid.`);
      if (v.length > 120) fail(422, `${label} tidak valid.`);
      return v;
    }
    case 'json': {
      if (typeof raw !== 'object') fail(422, `${label} harus berupa JSON.`);
      if (JSON.stringify(raw).length > 20000) fail(422, `${label} terlalu besar.`);
      return raw;
    }
    default:
      return raw;
  }
}

/**
 * Build the stored document from client input. System keys from the existing
 * record are preserved; clients cannot set them.
 */
async function normalize(db, orgId, entity, input, existing = {}) {
  const def = ENTITIES[entity];
  const data = {};
  for (const k of def.system || []) if (existing[k] !== undefined) data[k] = existing[k];

  for (const [k, field] of Object.entries(def.fields)) {
    const raw = input[k];
    if (field.type === 'ref') {
      if (!raw) { if (field.required) fail(422, `${(field.display || k).replace(/_/g, ' ')} wajib dipilih.`); continue; }
      if (!isUuid(raw)) fail(422, `${k} tidak valid.`);
      const ref = raw === existing[k] ? { data: { [ENTITIES[field.ref].title]: existing[field.display] } } : await lookupRecord(db, orgId, raw, [field.ref]);
      if (!ref) fail(422, `${(field.display || k).replace(/_/g, ' ')} tidak ditemukan pada organisasi ini.`);
      data[k] = raw;
      data[field.display] = titleOf(field.ref, ref.data);
      continue;
    }
    if (field.type === 'user') {
      if (!raw) continue;
      if (!isUuid(raw)) fail(422, `${k} tidak valid.`);
      const name = await lookupUser(db, orgId, raw);
      if (!name) fail(422, 'User yang dipilih bukan anggota aktif organisasi ini.');
      data[k] = raw;
      data[field.display] = name;
      continue;
    }
    if (field.type === 'related') {
      if (!raw) continue;
      const type = input.related_to_type;
      if (!isUuid(raw) || !MAIN_ENTITIES.includes(type) || type === 'activities') fail(422, 'Record terkait tidak valid.');
      const ref = await lookupRecord(db, orgId, raw, [type]);
      if (!ref) fail(422, 'Record terkait tidak ditemukan pada organisasi ini.');
      data[k] = raw;
      data[field.display] = titleOf(type, ref.data);
      continue;
    }
    const value = cleanScalar(field, k, raw);
    if (value === undefined) {
      if (field.required) fail(422, `${k.replace(/_/g, ' ')} wajib diisi.`);
      if (field.default !== undefined) data[k] = field.default;
      continue;
    }
    data[k] = value;
  }
  if (entity === 'activities' && !data.related_to_id) delete data.related_to_type;
  if (entity === 'activity_plans') validateActivityPlan(data);
  return data;
}

function validateActivityPlan(data) {
  if (String(data.active || 'Yes') === 'No') return;
  if (!data.trigger) fail(422, 'Trigger Activity Plan wajib dipilih.');
  const steps = data.steps;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 20) fail(422, 'Activity Plan aktif wajib memiliki 1–20 langkah follow-up.');
  steps.forEach((step, i) => {
    if (!step || typeof step !== 'object' || !String(step.subject || '').trim() || String(step.subject).length > 200) fail(422, `Subject langkah ke-${i + 1} wajib diisi (maks. 200 karakter).`);
    const delay = Number(step.delay_days);
    if (!Number.isInteger(delay) || delay < 0 || delay > 365) fail(422, `Delay langkah ke-${i + 1} harus 0–365 hari.`);
    if (!['Call', 'Meeting', 'Email', 'Task'].includes(String(step.type || 'Call'))) fail(422, `Tipe aktivitas langkah ke-${i + 1} tidak valid.`);
  });
}

async function applyOpportunityLifecycle(db, orgId, data, before = {}) {
  if (data.stage_id) {
    const { rows } = await db.query(
      `SELECT data->>'name' AS name, data->>'probability' AS probability FROM crm.records
        WHERE id = $1 AND organization_id = $2 AND record_type = 'pipeline_stages'`, [data.stage_id, orgId]);
    if (!rows.length) fail(422, 'Pipeline stage tidak valid.');
    if (!['Won', 'Lost'].includes(data.stage)) {
      data.stage = rows[0].name;
      if (data.probability === undefined || before.stage_id !== data.stage_id) data.probability = Number(rows[0].probability) || 0;
    }
  }
  if (!data.stage) data.stage = 'New';
  if (data.stage === 'Won') {
    data.probability = 100;
    data.won_at = before.won_at || new Date().toISOString();
    delete data.lost_reason_id; delete data.lost_reason;
  } else if (data.stage === 'Lost') {
    if (!data.lost_reason_id) fail(422, 'Alasan kalah (lost reason) wajib dipilih saat opportunity Lost.');
    data.probability = 0;
    data.lost_at = before.lost_at || new Date().toISOString();
  } else {
    delete data.won_at; delete data.lost_at;
  }
}

async function findDuplicate(db, orgId, entity, data, excludeId) {
  if (!['leads', 'customers', 'contacts'].includes(entity)) return null;
  const conditions = [];
  const values = [orgId, entity, excludeId || '00000000-0000-0000-0000-000000000000'];
  if (data.email) { values.push(data.email); conditions.push(`lower(btrim(data->>'email')) = $${values.length}`); }
  if (entity === 'customers' && data.name) { values.push(data.name.toLowerCase()); conditions.push(`lower(btrim(data->>'name')) = $${values.length}`); }
  if (!conditions.length) return null;
  const { rows } = await db.query(
    `SELECT id, data->>'name' AS name FROM crm.records
      WHERE organization_id = $1 AND record_type = $2 AND id <> $3 AND archived_at IS NULL AND (${conditions.join(' OR ')})
      ORDER BY created_at LIMIT 1`, values);
  return rows[0] || null;
}

// ----------------------------------------------------------- activity plans
async function executeActivityPlans(client, session, { sourceId, sourceType, triggerKey, runKey = triggerKey, sourceData }) {
  const orgId = session.organization.id;
  const plans = await client.query(
    `SELECT id, data FROM crm.records WHERE organization_id = $1 AND record_type = 'activity_plans' AND archived_at IS NULL
        AND COALESCE(data->>'active','Yes') = 'Yes' AND data->>'trigger' = $2`, [orgId, triggerKey]);
  let created = 0;
  for (const plan of plans.rows) {
    const steps = Array.isArray(plan.data?.steps) ? plan.data.steps : [];
    if (!steps.length) continue;
    const run = await client.query(
      `INSERT INTO crm.activity_plan_runs(organization_id, plan_id, source_record_id, trigger_key) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING RETURNING id`, [orgId, plan.id, sourceId, runKey.slice(0, 40)]);
    if (!run.rowCount) continue;
    for (const [i, step] of steps.entries()) {
      const due = new Date();
      due.setUTCDate(due.getUTCDate() + Math.max(0, Math.min(365, Number(step.delay_days) || 0)));
      const activity = {
        subject: String(step.subject || '').trim().slice(0, 200), status: 'Planned', description: String(step.description || '').slice(0, 5000),
        type: String(step.type || 'Call'), due_date: due.toISOString().slice(0, 10),
        related_to_type: sourceType, related_to_id: sourceId, related_to: titleOf(sourceType, sourceData),
        owner_id: sourceData.owner_id, owner: sourceData.owner,
        source_plan_id: plan.id, plan_run_id: run.rows[0].id, plan_step_index: i,
      };
      if (!activity.subject) continue;
      const r = await client.query(
        `INSERT INTO crm.records(organization_id, record_type, data, created_by, updated_by) VALUES ($1, 'activities', $2::jsonb, $3, $3) RETURNING id`,
        [orgId, JSON.stringify(activity), session.user.id]);
      await logEvent(client, { organizationId: orgId, recordId: r.rows[0].id, recordType: 'activities', eventType: 'planned', summary: `Follow-up dibuat dari Activity Plan: ${activity.subject}`, actorId: session.user.id });
      created++;
    }
  }
  if (created) await logEvent(client, { organizationId: orgId, recordId: sourceId, recordType: sourceType, eventType: 'follow_ups_generated', summary: `${created} follow-up dibuat otomatis dari Activity Plan`, actorId: session.user.id });
  return created;
}

// -------------------------------------------------------------------- reads
async function listRecords(req, url) {
  const entity = url.searchParams.get('entity');
  const def = assertEntity(entity);
  const s = await requirePermission(req, key, 'read');
  const { limit, page, offset } = pageParams(url, { defaultLimit: 25, maxLimit: 500 });
  const values = [s.organization.id, entity];
  const where = ['organization_id = $1', 'record_type = $2'];
  const add = (sql, value) => { values.push(value); where.push(sql.replaceAll('?', `$${values.length}`)); };

  const archived = url.searchParams.get('archived');
  if (archived === 'only') where.push('archived_at IS NOT NULL');
  else if (archived !== 'all') where.push('archived_at IS NULL');

  const q = (url.searchParams.get('q') || '').trim().slice(0, 120);
  if (q) add(`(search_vector @@ plainto_tsquery('simple', ?) OR data->>'${def.title}' ILIKE '%' || ? || '%')`, q);

  // Field filters: ?status=New&owner_id=...&stage=Won&customer_id=...
  for (const [k, field] of Object.entries(def.fields)) {
    const v = url.searchParams.get(k);
    if (v === null || v === '') continue;
    if (!['enum', 'ref', 'user', 'related'].includes(field.type)) continue;
    if (v === '__none__') where.push(`COALESCE(data->>'${k}','') = ''`);
    else add(`data->>'${k}' = ?`, v);
  }
  if (entity === 'activities') {
    const due = url.searchParams.get('due');
    const d = today();
    if (due === 'overdue') add(`${OPEN_ACTIVITY} AND data->>'due_date' < ?`, d);
    else if (due === 'today') add(`${OPEN_ACTIVITY} AND data->>'due_date' = ?`, d);
    else if (due === 'upcoming') add(`${OPEN_ACTIVITY} AND data->>'due_date' > ?`, d);
    else if (due === 'open') where.push(OPEN_ACTIVITY);
  }
  if (entity === 'opportunities' && url.searchParams.get('open') === '1') where.push(`COALESCE(data->>'stage','') NOT IN ('Won','Lost')`);
  if (def.owner && (recordScope(s, `crm.${entity}`) === 'own' || url.searchParams.get('mine') === '1')) add(`data->>'owner_id' = ?`, s.user.id);

  const sortKey = url.searchParams.get('sort');
  const numeric = ['value', 'probability', 'expected_value', 'sequence', 'target'].includes(sortKey);
  const sort = sortKey === 'created_at' || sortKey === 'updated_at' ? sortKey
    : sortableKeys(entity).has(sortKey) ? (numeric ? `NULLIF(data->>'${sortKey}','')::numeric` : `lower(data->>'${sortKey}')`)
      : entity === 'pipeline_stages' ? `NULLIF(data->>'sequence','')::numeric` : 'updated_at';
  const direction = url.searchParams.get('direction') === 'asc' || (!sortKey && entity === 'pipeline_stages') ? 'ASC' : 'DESC';

  const whereSql = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM crm.records WHERE ${whereSql}`, values),
    pool.query(
      `SELECT id, record_type, data, created_at, updated_at, archived_at FROM crm.records WHERE ${whereSql}
        ORDER BY ${sort} ${direction} NULLS LAST, id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

async function getRecord(req, url, { id }) {
  requireUuid(id, 'Record ID');
  const s = await requirePermission(req, key, 'read');
  const { rows } = await pool.query(
    `SELECT r.id, r.record_type, r.data, r.created_at, r.updated_at, r.archived_at,
            cu.full_name AS created_by_name, uu.full_name AS updated_by_name
       FROM crm.records r LEFT JOIN core.users cu ON cu.id = r.created_by LEFT JOIN core.users uu ON uu.id = r.updated_by
      WHERE r.id = $1 AND r.organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Record tidak ditemukan.');
  const record = rows[0];
  if (ENTITIES[record.record_type].owner && recordScope(s, `crm.${record.record_type}`) === 'own' && record.data.owner_id !== s.user.id) fail(404, 'Record tidak ditemukan.');
  return { data: record };
}

async function timeline(req, url, { id }) {
  requireUuid(id, 'Record ID');
  const s = await requirePermission(req, key, 'read');
  const { rows } = await pool.query(
    `SELECT e.id, e.record_type, e.event_type, e.summary, e.payload, e.created_at, u.full_name AS actor_name
       FROM crm.activity_events e LEFT JOIN core.users u ON u.id = e.actor_id
      WHERE e.organization_id = $1 AND e.record_id = $2 ORDER BY e.created_at DESC LIMIT 200`, [s.organization.id, id]);
  return { data: rows };
}

async function options(req, url) {
  const s = await requirePermission(req, key, 'read');
  const kind = url.searchParams.get('kind') || '';
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  const limit = Math.min(50, Math.max(5, Number.parseInt(url.searchParams.get('limit') || '20', 10) || 20));
  if (kind === 'users') {
    const { rows } = await pool.query(
      `SELECT u.id, u.full_name AS label, u.email AS hint FROM core.users u JOIN core.memberships m ON m.user_id = u.id
        WHERE m.organization_id = $1 AND u.status = 'active' AND m.status = 'active'
          AND ($2 = '' OR u.full_name ILIKE '%' || $2 || '%' OR u.email ILIKE '%' || $2 || '%')
        ORDER BY u.full_name LIMIT $3`, [s.organization.id, q, limit]);
    return { data: rows };
  }
  const types = kind === 'related' ? ['leads', 'customers', 'contacts', 'opportunities'] : [kind];
  if (!types.every((t) => ENTITY_KEYS.includes(t))) fail(400, 'Jenis lookup tidak valid.');
  const activeOnly = types.length === 1 && ENTITIES[types[0]].config ? `AND COALESCE(data->>'active','Yes') = 'Yes'` : '';
  const { rows } = await pool.query(
    `SELECT id, record_type AS type, COALESCE(data->>'name', data->>'subject') AS label,
            COALESCE(data->>'email', data->>'company', data->>'customer', '') AS hint, data
       FROM crm.records WHERE organization_id = $1 AND record_type = ANY($2::text[]) AND archived_at IS NULL ${activeOnly}
        AND COALESCE(data->>'name', data->>'subject', '') ILIKE '%' || $3 || '%'
      ORDER BY ${kind === 'pipeline_stages' ? `NULLIF(data->>'sequence','')::numeric NULLS LAST,` : ''} label LIMIT $4`,
    [s.organization.id, types, q, limit]);
  return { data: rows.map(({ data, ...r }) => ({ ...r, probability: data.probability })) };
}

// ------------------------------------------------------------------- writes
async function createRecord(req) {
  const s = await requirePermission(req, key, 'create');
  const body = await readJson(req);
  const entity = body.entity;
  const def = assertEntity(entity);
  if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) fail(422, 'Data record tidak valid.');
  const result = await tx(async (client) => {
    const data = await normalize(client, s.organization.id, entity, body.data);
    if (entity === 'opportunities') await applyOpportunityLifecycle(client, s.organization.id, data);
    if (entity === 'leads' && data.status === 'Converted') fail(422, 'Gunakan aksi Convert untuk mengonversi lead.');
    if (!body.force) {
      const dup = await findDuplicate(client, s.organization.id, entity, data);
      if (dup) fail(409, `Kemungkinan duplikat: ${dup.name || 'record'} sudah terdaftar dengan nama/email yang sama.`, { duplicate: dup });
    }
    const { rows } = await client.query(
      `INSERT INTO crm.records(organization_id, record_type, data, created_by, updated_by) VALUES ($1, $2, $3::jsonb, $4, $4)
       RETURNING id, record_type, data, created_at, updated_at, archived_at`,
      [s.organization.id, entity, JSON.stringify(data), s.user.id]);
    const record = rows[0];
    await logEvent(client, { organizationId: s.organization.id, recordId: record.id, recordType: entity, eventType: 'created', summary: `${def.label.replace(/s$/, '')} dibuat: ${titleOf(entity, data)}`, actorId: s.user.id });
    if (entity === 'leads') await executeActivityPlans(client, s, { sourceId: record.id, sourceType: 'leads', triggerKey: 'Lead Created', sourceData: data });
    if (entity === 'opportunities') await executeActivityPlans(client, s, { sourceId: record.id, sourceType: 'opportunities', triggerKey: 'Opportunity Created', sourceData: data });
    await audit(client, s, { action: 'CREATE', resourceType: `crm.${entity}`, resourceId: record.id, summary: `Created ${entity.replace(/s$/, '')} ${titleOf(entity, data)}`, moduleKey: key });
    return record;
  });
  return { status: 201, body: { data: result } };
}

async function updateRecord(req, url, { id }) {
  requireUuid(id, 'Record ID');
  const s = await requirePermission(req, key, 'update');
  const body = await readJson(req);
  if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) fail(422, 'Data record tidak valid.');
  const result = await tx(async (client) => {
    const before = await client.query(
      `SELECT record_type, data, updated_at, archived_at FROM crm.records WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [id, s.organization.id]);
    if (!before.rowCount) fail(404, 'Record tidak ditemukan.');
    const { record_type: entity, data: old, archived_at: archivedAt } = before.rows[0];
    const def = ENTITIES[entity];
    if (archivedAt) fail(409, 'Record sudah diarsipkan. Pulihkan terlebih dahulu sebelum mengubahnya.');
    if (def.owner && recordScope(s, `crm.${entity}`) === 'own' && old.owner_id && old.owner_id !== s.user.id) fail(403, 'Record ini milik user lain.');
    if (entity === 'leads' && old.status === 'Converted') fail(409, 'Lead yang sudah dikonversi tidak dapat diubah.');
    // Partial updates: unspecified fields keep their stored values.
    const merged = { ...old, ...body.data };
    const data = await normalize(client, s.organization.id, entity, merged, old);
    if (entity === 'leads' && data.status === 'Converted') fail(422, 'Gunakan aksi Convert untuk mengonversi lead.');
    if (entity === 'opportunities') await applyOpportunityLifecycle(client, s.organization.id, data, old);
    if (entity === 'activities') {
      if (data.status === 'Completed' && old.status !== 'Completed') data.completed_at = new Date().toISOString();
      if (data.status !== 'Completed') delete data.completed_at;
    }
    if (!body.force) {
      const dup = await findDuplicate(client, s.organization.id, entity, data, id);
      if (dup) fail(409, `Kemungkinan duplikat: ${dup.name || 'record'} sudah terdaftar dengan nama/email yang sama.`, { duplicate: dup });
    }
    const { rows } = await client.query(
      `UPDATE crm.records SET data = $1::jsonb, updated_by = $2, updated_at = now() WHERE id = $3 AND organization_id = $4
       RETURNING id, record_type, data, created_at, updated_at, archived_at`, [JSON.stringify(data), s.user.id, id, s.organization.id]);
    const changed = Object.keys(def.fields).filter((k) => JSON.stringify(old[k]) !== JSON.stringify(data[k]));
    let summary = `Diperbarui: ${changed.map((k) => k.replace(/_id$/, '').replace(/_/g, ' ')).join(', ') || 'tanpa perubahan field'}`;
    if (entity === 'opportunities' && old.stage !== data.stage) summary = `Stage berubah: ${old.stage || '—'} → ${data.stage}`;
    if (entity === 'activities' && old.status !== data.status && data.status === 'Completed') summary = 'Aktivitas ditandai selesai';
    await logEvent(client, { organizationId: s.organization.id, recordId: id, recordType: entity, eventType: 'updated', summary, payload: { fields: changed }, actorId: s.user.id });
    if (entity === 'leads' && old.status !== 'Qualified' && data.status === 'Qualified') await executeActivityPlans(client, s, { sourceId: id, sourceType: 'leads', triggerKey: 'Lead Qualified', sourceData: data });
    if (entity === 'opportunities' && old.stage !== data.stage) {
      await executeActivityPlans(client, s, { sourceId: id, sourceType: 'opportunities', triggerKey: 'Stage Changed', runKey: `SC:${data.stage}:${Date.now().toString(36)}`, sourceData: data });
    }
    return rows[0];
  });
  return { data: result };
}

async function archiveRecord(req, url, { id }) {
  requireUuid(id, 'Record ID');
  const s = await requirePermission(req, key, 'delete');
  await tx(async (client) => {
    const { rows } = await client.query(
      `UPDATE crm.records SET archived_at = now(), archived_by = $3, updated_at = now()
        WHERE id = $1 AND organization_id = $2 AND archived_at IS NULL RETURNING record_type, data`, [id, s.organization.id, s.user.id]);
    if (!rows.length) fail(404, 'Record tidak ditemukan atau sudah diarsipkan.');
    const { record_type: entity, data } = rows[0];
    await logEvent(client, { organizationId: s.organization.id, recordId: id, recordType: entity, eventType: 'archived', summary: `Diarsipkan: ${titleOf(entity, data)}`, actorId: s.user.id });
    await audit(client, s, { action: 'ARCHIVE', resourceType: `crm.${entity}`, resourceId: id, summary: `Archived ${titleOf(entity, data)}`, moduleKey: key });
  });
  return { ok: true };
}

async function restoreRecord(req, url, { id }) {
  requireUuid(id, 'Record ID');
  const s = await requirePermission(req, key, 'delete');
  await tx(async (client) => {
    const { rows } = await client.query(
      `UPDATE crm.records SET archived_at = NULL, archived_by = NULL, updated_at = now(), updated_by = $3
        WHERE id = $1 AND organization_id = $2 AND archived_at IS NOT NULL RETURNING record_type, data`, [id, s.organization.id, s.user.id]);
    if (!rows.length) fail(404, 'Record arsip tidak ditemukan.');
    await logEvent(client, { organizationId: s.organization.id, recordId: id, recordType: rows[0].record_type, eventType: 'restored', summary: 'Record dipulihkan dari arsip', actorId: s.user.id });
    await audit(client, s, { action: 'RESTORE', resourceType: `crm.${rows[0].record_type}`, resourceId: id, summary: `Restored ${titleOf(rows[0].record_type, rows[0].data)}`, moduleKey: key });
  });
  return { ok: true };
}

async function addNote(req, url, { id }) {
  requireUuid(id, 'Record ID');
  const s = await requirePermission(req, key, 'update');
  const body = await readJson(req);
  const note = String(body.note || '').trim();
  if (!note || note.length > 2000) fail(422, 'Catatan wajib diisi (maks. 2000 karakter).');
  const { rows } = await pool.query(`SELECT record_type FROM crm.records WHERE id = $1 AND organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Record tidak ditemukan.');
  await logEvent(pool, { organizationId: s.organization.id, recordId: id, recordType: rows[0].record_type, eventType: 'note', summary: note, actorId: s.user.id });
  return { status: 201, body: { ok: true } };
}

async function convertLead(req, url, { id }) {
  requireUuid(id, 'Lead ID');
  const s = await requirePermission(req, key, 'create');
  const body = await readJson(req);
  const orgId = s.organization.id;
  return tx(async (client) => {
    const lead = await client.query(
      `SELECT data FROM crm.records WHERE id = $1 AND organization_id = $2 AND record_type = 'leads' AND archived_at IS NULL FOR UPDATE`, [id, orgId]);
    if (!lead.rowCount) fail(404, 'Lead tidak ditemukan.');
    const data = lead.rows[0].data || {};
    if (data.status === 'Converted' || data.converted_customer_id) fail(409, 'Lead sudah pernah dikonversi.');

    // Customer: link to an existing one, or create it from the lead.
    let customerId = body.customer_id || null;
    let customerName;
    if (customerId) {
      const existing = await lookupRecord(client, orgId, requireUuid(customerId, 'Customer'), ['customers']);
      if (!existing) fail(422, 'Customer yang dipilih tidak ditemukan.');
      customerName = existing.data.name;
    } else {
      customerName = String(data.company || data.name || '').trim();
      if (!customerName) fail(422, 'Nama perusahaan atau nama lead wajib tersedia.');
      const dup = await findDuplicate(client, orgId, 'customers', { name: customerName, email: data.email });
      if (dup) fail(409, `Customer "${dup.name}" sudah terdaftar. Pilih customer tersebut untuk dihubungkan.`, { duplicate: dup });
      const c = await client.query(
        `INSERT INTO crm.records(organization_id, record_type, data, created_by, updated_by) VALUES ($1, 'customers', $2::jsonb, $3, $3) RETURNING id`,
        [orgId, JSON.stringify({ name: customerName, type: data.company ? 'Company' : 'Individual', email: data.email, phone: data.phone, created_from_lead_id: id }), s.user.id]);
      customerId = c.rows[0].id;
      await logEvent(client, { organizationId: orgId, recordId: customerId, recordType: 'customers', eventType: 'created_from_lead', summary: 'Customer dibuat dari lead', payload: { lead_id: id }, actorId: s.user.id });
    }

    let contactId = null;
    if (data.company && data.name) {
      const c = await client.query(
        `INSERT INTO crm.records(organization_id, record_type, data, created_by, updated_by) VALUES ($1, 'contacts', $2::jsonb, $3, $3) RETURNING id`,
        [orgId, JSON.stringify({ name: data.name, company_id: customerId, company: customerName, email: data.email, phone: data.phone, owner_id: data.owner_id, owner: data.owner, created_from_lead_id: id }), s.user.id]);
      contactId = c.rows[0].id;
      await logEvent(client, { organizationId: orgId, recordId: contactId, recordType: 'contacts', eventType: 'created_from_lead', summary: 'Contact dibuat dari lead', payload: { lead_id: id }, actorId: s.user.id });
    }

    let opportunityId = null;
    if (body.create_opportunity !== false) {
      const stage = await client.query(
        `SELECT id, data->>'name' AS name, data->>'probability' AS probability FROM crm.records
          WHERE organization_id = $1 AND record_type = 'pipeline_stages' AND archived_at IS NULL AND COALESCE(data->>'active','Yes') = 'Yes'
          ORDER BY NULLIF(data->>'sequence','')::numeric NULLS LAST LIMIT 1`, [orgId]);
      const opp = {
        name: String(body.opportunity_name || `${customerName} — ${data.name || 'Opportunity'}`).trim().slice(0, 200),
        customer_id: customerId, customer: customerName, contact_id: contactId || undefined, contact: contactId ? data.name : undefined,
        value: Number(body.expected_value ?? data.expected_value) || 0,
        stage_id: stage.rows[0]?.id, stage: stage.rows[0]?.name || 'New', probability: Number(stage.rows[0]?.probability) || 10,
        owner_id: data.owner_id, owner: data.owner, lead_id: id,
      };
      const o = await client.query(
        `INSERT INTO crm.records(organization_id, record_type, data, created_by, updated_by) VALUES ($1, 'opportunities', $2::jsonb, $3, $3) RETURNING id`,
        [orgId, JSON.stringify(opp), s.user.id]);
      opportunityId = o.rows[0].id;
      await logEvent(client, { organizationId: orgId, recordId: opportunityId, recordType: 'opportunities', eventType: 'created_from_lead', summary: 'Opportunity dibuat dari lead', payload: { lead_id: id }, actorId: s.user.id });
      await executeActivityPlans(client, s, { sourceId: opportunityId, sourceType: 'opportunities', triggerKey: 'Opportunity Created', sourceData: opp });
    }

    const converted = { ...data, status: 'Converted', converted_customer_id: customerId, converted_contact_id: contactId, converted_opportunity_id: opportunityId, converted_at: new Date().toISOString(), converted_by: s.user.id };
    await client.query(`UPDATE crm.records SET data = $1::jsonb, updated_by = $2, updated_at = now() WHERE id = $3`, [JSON.stringify(converted), s.user.id, id]);
    await logEvent(client, { organizationId: orgId, recordId: id, recordType: 'leads', eventType: 'converted', summary: `Lead dikonversi menjadi customer ${customerName}${opportunityId ? ' dan opportunity' : ''}`, payload: { customer_id: customerId, contact_id: contactId, opportunity_id: opportunityId }, actorId: s.user.id });
    await audit(client, s, { action: 'CONVERT', resourceType: 'crm.leads', resourceId: id, summary: `Converted lead to customer ${customerName}`, moduleKey: key });
    return { data: { lead_id: id, customer_id: customerId, contact_id: contactId, opportunity_id: opportunityId } };
  });
}

// ---------------------------------------------------------------- reporting
async function computeReporting(orgId, scopeOwnerId) {
  const ownerFilter = scopeOwnerId ? `AND data->>'owner_id' = $2` : '';
  const params = scopeOwnerId ? [orgId, scopeOwnerId] : [orgId];
  const [opps, leads, acts] = await Promise.all([
    pool.query(`SELECT data FROM crm.records WHERE organization_id = $1 AND record_type = 'opportunities' AND archived_at IS NULL ${ownerFilter}`, params),
    pool.query(`SELECT COALESCE(data->>'status','New') AS status, count(*) AS count FROM crm.records
                 WHERE organization_id = $1 AND record_type = 'leads' AND archived_at IS NULL ${ownerFilter} GROUP BY 1`, params),
    pool.query(`SELECT count(*) FILTER (WHERE data->>'due_date' < $${params.length + 1}) AS overdue,
                       count(*) FILTER (WHERE data->>'due_date' = $${params.length + 1}) AS today,
                       count(*) AS open
                  FROM crm.records WHERE organization_id = $1 AND record_type = 'activities' AND archived_at IS NULL AND ${OPEN_ACTIVITY} ${ownerFilter}`,
    [...params, today()]),
  ]);
  const byStage = new Map(); const byMonth = new Map();
  const t = { opportunities: opps.rowCount, open_count: 0, open_value: 0, weighted_forecast: 0, won_count: 0, won_value: 0, lost_count: 0, lost_value: 0, won_this_month: 0 };
  const month = today().slice(0, 7);
  for (const { data: d } of opps.rows) {
    const stage = String(d.stage || 'New'); const value = Math.max(0, Number(d.value) || 0); const p = Math.max(0, Math.min(100, Number(d.probability) || 0));
    const item = byStage.get(stage) || { stage, count: 0, value: 0 }; item.count++; item.value += value; byStage.set(stage, item);
    if (stage === 'Won') { t.won_count++; t.won_value += value; if (String(d.won_at || '').slice(0, 7) === month) t.won_this_month += value; }
    else if (stage === 'Lost') { t.lost_count++; t.lost_value += value; }
    else {
      t.open_count++; t.open_value += value; t.weighted_forecast += (value * p) / 100;
      if (DATE_RE.test(String(d.expected_close || ''))) {
        const m = String(d.expected_close).slice(0, 7); const e = byMonth.get(m) || { month: m, count: 0, value: 0, weighted: 0 };
        e.count++; e.value += value; e.weighted += (value * p) / 100; byMonth.set(m, e);
      }
    }
  }
  const closed = t.won_count + t.lost_count;
  t.win_rate = closed ? (t.won_count / closed) * 100 : 0;
  return {
    totals: t,
    stages: [...byStage.values()],
    forecast: [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month)),
    leads: Object.fromEntries(leads.rows.map((r) => [r.status, r.count])),
    activities: acts.rows[0],
  };
}

async function stageOrder(orgId) {
  const stages = await pool.query(
    `SELECT data->>'name' AS name FROM crm.records WHERE organization_id = $1 AND record_type = 'pipeline_stages' AND archived_at IS NULL
      AND COALESCE(data->>'active','Yes') = 'Yes' ORDER BY NULLIF(data->>'sequence','')::numeric NULLS LAST`, [orgId]);
  const order = [...stages.rows.map((r) => r.name), 'Won', 'Lost'];
  return (a, b) => (order.indexOf(a.stage) + 1 || 99) - (order.indexOf(b.stage) + 1 || 99);
}

async function reporting(req) {
  const s = await requirePermission(req, key, 'read');
  const own = recordScope(s, 'crm.opportunities') === 'own' ? s.user.id : null;
  const data = await computeReporting(s.organization.id, own);
  data.stages.sort(await stageOrder(s.organization.id));
  return { data: { ...data, currency: await baseCurrency(s.organization.id) } };
}

// ------------------------------------------------------------------- export
function csvCell(v) {
  if (v === null || v === undefined) return '';
  let str = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(str)) str = `'${str}`; // neutralize spreadsheet formulas
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

async function exportCsv(req, url, params, res) {
  const entity = url.searchParams.get('entity');
  const def = assertEntity(entity);
  const s = await requirePermission(req, key, 'export');
  const ownFilter = def.owner && recordScope(s, `crm.${entity}`) === 'own' ? `AND data->>'owner_id' = $3` : '';
  const { rows } = await pool.query(
    `SELECT id, data, created_at, updated_at FROM crm.records WHERE organization_id = $1 AND record_type = $2 AND archived_at IS NULL ${ownFilter}
      ORDER BY created_at LIMIT 20000`, ownFilter ? [s.organization.id, entity, s.user.id] : [s.organization.id, entity]);
  const columns = [];
  for (const [k, f] of Object.entries(def.fields)) {
    if (f.type === 'json') continue;
    columns.push(f.display || k);
  }
  const lines = [['id', ...columns, 'created_at', 'updated_at'].join(',')];
  for (const r of rows) lines.push([r.id, ...columns.map((c) => r.data[c]), r.created_at.toISOString(), r.updated_at.toISOString()].map(csvCell).join(','));
  await audit(null, s, { action: 'EXPORT', resourceType: `crm.${entity}`, summary: `Exported ${rows.length} ${entity}`, metadata: { count: rows.length }, moduleKey: key });
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `attachment; filename="orva-crm-${entity}-${today()}.csv"`,
  });
  res.end('﻿' + lines.join('\r\n'));
}

// ------------------------------------------------------------------ routing
const match = createRouter('/api/crm', [
  ['GET', '/health', async () => { await pool.query('SELECT 1'); return { status: 'ok', module: 'crm' }; }],
  ['GET', '/records', listRecords],
  ['POST', '/records', createRecord],
  ['GET', '/records/:id', getRecord],
  ['PUT', '/records/:id', updateRecord],
  ['PATCH', '/records/:id', updateRecord],
  ['DELETE', '/records/:id', archiveRecord],
  ['POST', '/records/:id/restore', restoreRecord],
  ['GET', '/records/:id/timeline', timeline],
  ['POST', '/records/:id/notes', addNote],
  ['POST', '/leads/:id/convert', convertLead],
  ['GET', '/options', options],
  ['GET', '/reporting', reporting],
  ['GET', '/export', exportCsv],
  // Backwards-compatible alias used by the first CRM UI.
  ['GET', '/timeline', (req, url) => timeline(req, url, { id: url.searchParams.get('record_id') })],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/crm/')) return false;
  return dispatch(match, req, res, pathname, 'CRM');
}

// ------------------------------------------------------ console integration
export async function summary(session) {
  const own = recordScope(session, 'crm.opportunities') === 'own' ? session.user.id : null;
  const r = await computeReporting(session.organization.id, own);
  r.stages.sort(await stageOrder(session.organization.id));
  const upcoming = await pool.query(
    `SELECT id, data->>'subject' AS subject, data->>'due_date' AS due_date, data->>'related_to' AS related_to, data->>'type' AS type
       FROM crm.records WHERE organization_id = $1 AND record_type = 'activities' AND archived_at IS NULL AND ${OPEN_ACTIVITY}
      ${own ? `AND data->>'owner_id' = $2` : ''}
      ORDER BY data->>'due_date' NULLS LAST LIMIT 6`, own ? [session.organization.id, own] : [session.organization.id]);
  const newLeads = (r.leads.New || 0) + (r.leads.Contacted || 0) + (r.leads.Qualified || 0);
  return {
    title: 'CRM',
    currency: await baseCurrency(session.organization.id),
    kpis: [
      { key: 'open_leads', label: 'Lead aktif', value: newLeads, format: 'number', link: '/crm/leads' },
      { key: 'open_pipeline', label: 'Nilai pipeline terbuka', value: r.totals.open_value, format: 'currency', hint: `${r.totals.open_count} opportunity`, link: '/crm/pipeline' },
      { key: 'weighted', label: 'Forecast tertimbang', value: Math.round(r.totals.weighted_forecast), format: 'currency', link: '/crm/reporting' },
      { key: 'overdue', label: 'Aktivitas terlambat', value: r.activities.overdue, format: 'number', tone: r.activities.overdue ? 'warning' : 'neutral', link: '/crm/activities?due=overdue' },
    ],
    pipeline: r.stages.filter((x) => !['Won', 'Lost'].includes(x.stage)),
    upcoming: upcoming.rows,
  };
}

export async function search(session, q) {
  const own = (entity) => ENTITIES[entity].owner && recordScope(session, `crm.${entity}`) === 'own';
  const { rows } = await pool.query(
    `SELECT id, record_type, COALESCE(data->>'name', data->>'subject') AS label, COALESCE(data->>'email', data->>'customer', data->>'company', '') AS hint, data->>'owner_id' AS owner_id
       FROM crm.records WHERE organization_id = $1 AND archived_at IS NULL AND record_type = ANY($2::text[])
        AND COALESCE(data->>'name', data->>'subject', '') ILIKE '%' || $3 || '%'
      ORDER BY updated_at DESC LIMIT 15`, [session.organization.id, MAIN_ENTITIES, q]);
  return rows
    .filter((r) => !own(r.record_type) || r.owner_id === session.user.id)
    .map((r) => ({ module_key: key, type: ENTITIES[r.record_type].label.replace(/s$/, '').replace(/ie$/, 'y'), label: r.label, hint: r.hint, link: `/crm/${r.record_type}/${r.id}` }));
}

// ------------------------------------------------------ contract for modules
/** Customer lookup for other modules (e.g. Sales). Returns snapshot fields only. */
export const contract = {
  async searchCustomers(orgId, q, limit = 20) {
    const { rows } = await pool.query(
      `SELECT id, data FROM crm.records WHERE organization_id = $1 AND record_type = 'customers' AND archived_at IS NULL
          AND (data->>'name' ILIKE '%' || $2 || '%' OR COALESCE(data->>'email','') ILIKE '%' || $2 || '%')
        ORDER BY lower(data->>'name') LIMIT $3`, [orgId, q, limit]);
    return rows.map((r) => customerSnapshot(r.id, r.data));
  },
  /** People with an email address (customers, contacts, leads) for marketing audiences. A customer is a company: its name is returned as company, not as a person's name. */
  async emailAudience(orgId, entities = ['customers', 'contacts', 'leads'], db = pool) {
    const allowed = entities.filter((e) => ['customers', 'contacts', 'leads'].includes(e));
    if (!allowed.length) return [];
    const { rows } = await db.query(
      `SELECT r.id, r.record_type, CASE WHEN r.record_type = 'customers' THEN '' ELSE r.data->>'name' END AS name, lower(trim(r.data->>'email')) AS email,
              COALESCE(NULLIF(r.data->>'company', ''), c.data->>'name', CASE WHEN r.record_type = 'customers' THEN r.data->>'name' END, '') AS company
         FROM crm.records r LEFT JOIN crm.records c ON c.id::text = r.data->>'company_id' AND c.organization_id = r.organization_id
        WHERE r.organization_id = $1 AND r.record_type = ANY($2::text[]) AND r.archived_at IS NULL AND COALESCE(trim(r.data->>'email'), '') <> ''
        ORDER BY r.created_at LIMIT 20000`, [orgId, allowed]);
    return rows;
  },
  async getCustomer(orgId, id, db = pool) {
    if (!isUuid(id)) return null;
    const r = await lookupRecord(db, orgId, id, ['customers']);
    return r ? customerSnapshot(r.id, r.data) : null;
  },
  async getOpportunity(orgId, id, db = pool) {
    if (!isUuid(id)) return null;
    const r = await lookupRecord(db, orgId, id, ['opportunities']);
    return r ? { id: r.id, name: r.data.name, customer_id: r.data.customer_id, stage: r.data.stage, value: r.data.value } : null;
  },
  async listOpportunities(orgId, customerId) {
    const { rows } = await pool.query(
      `SELECT id, data->>'name' AS name, data->>'stage' AS stage FROM crm.records
        WHERE organization_id = $1 AND record_type = 'opportunities' AND archived_at IS NULL AND data->>'customer_id' = $2
          AND COALESCE(data->>'stage','') NOT IN ('Won','Lost') ORDER BY updated_at DESC LIMIT 50`, [orgId, customerId]);
    return rows;
  },
};

function customerSnapshot(id, d) {
  const address = [d.address, d.city, d.country].filter(Boolean).join(', ');
  return { id, name: d.name, email: d.email || '', phone: d.phone || '', address, tax_id: d.tax_id || '' };
}

// ------------------------------------------------------- event subscribers
export function init() {
  // Sales documents appear on the customer's and opportunity's CRM timeline.
  const timelineFor = (eventType, verb) => subscribe(eventType, async (client, session, event) => {
    const p = event.payload;
    const orgId = session.organization.id;
    for (const [recordId, recordType] of [[p.customer_id, 'customers'], [p.opportunity_id, 'opportunities']]) {
      if (!recordId) continue;
      const exists = await client.query(`SELECT 1 FROM crm.records WHERE id = $1 AND organization_id = $2`, [recordId, orgId]);
      if (!exists.rowCount) continue;
      await logEvent(client, { organizationId: orgId, recordId, recordType, eventType: `sales_${verb}`, summary: `${p.document_label} ${p.number} ${p.status_label || ''}`.trim(), payload: { link: p.link, amount_total: p.amount_total, currency: p.currency }, actorId: session.user.id });
    }
  });
  timelineFor('sales.quotation.created', 'quotation_created');
  timelineFor('sales.quotation.sent', 'quotation_sent');
  timelineFor('sales.invoice.posted', 'invoice_posted');
  // Service tickets appear on the customer's timeline.
  for (const [ev, verb] of [['service.ticket.created', 'created'], ['service.ticket.resolved', 'resolved']]) {
    subscribe(ev, async (client, session, event) => {
      const p = event.payload;
      if (!p.customer_id) return;
      const exists = await client.query(`SELECT 1 FROM crm.records WHERE id = $1 AND organization_id = $2 AND record_type = 'customers'`, [p.customer_id, session.organization.id]);
      if (!exists.rowCount) return;
      await logEvent(client, { organizationId: session.organization.id, recordId: p.customer_id, recordType: 'customers', eventType: `service_ticket_${verb}`, summary: `Tiket ${p.number} ${p.status_label}: ${p.subject}`.slice(0, 480), payload: { link: p.link }, actorId: session.user.id });
    });
  }

  // A confirmed sales order wins the linked opportunity.
  subscribe('sales.order.confirmed', async (client, session, event) => {
    const p = event.payload;
    const orgId = session.organization.id;
    if (p.customer_id) {
      await logEvent(client, { organizationId: orgId, recordId: p.customer_id, recordType: 'customers', eventType: 'sales_order_confirmed', summary: `Sales Order ${p.number} dikonfirmasi`, payload: { link: p.link, amount_total: p.amount_total }, actorId: session.user.id });
    }
    if (!p.opportunity_id) return;
    const opp = await client.query(
      `SELECT data FROM crm.records WHERE id = $1 AND organization_id = $2 AND record_type = 'opportunities' FOR UPDATE`, [p.opportunity_id, orgId]);
    if (!opp.rowCount) return;
    const d = opp.rows[0].data;
    if (d.stage !== 'Won') {
      const won = { ...d, stage: 'Won', probability: 100, won_at: new Date().toISOString(), won_by_order_id: p.order_id, won_by_order_number: p.number };
      delete won.lost_reason_id; delete won.lost_reason;
      await client.query(`UPDATE crm.records SET data = $1::jsonb, updated_by = $2, updated_at = now() WHERE id = $3`, [JSON.stringify(won), session.user.id, p.opportunity_id]);
    }
    await logEvent(client, { organizationId: orgId, recordId: p.opportunity_id, recordType: 'opportunities', eventType: 'won', summary: `Opportunity dimenangkan lewat Sales Order ${p.number}`, payload: { link: p.link }, actorId: session.user.id });
  });
}
