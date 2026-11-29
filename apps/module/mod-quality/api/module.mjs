// ORVA Quality Management: control points, quality checks (automatic from
// inventory.receipt.done and manufacturing.order.done, or manual) and
// quality alerts (non-conformance reports) with root cause and actions.
//
// Access: read = view; create/update = perform checks, raise and work alerts;
// approve = quality manager (control points, close alerts).
import { pool, tx } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, text, decimal, dateValue, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission, can } from '../../../platform/lib/session.mjs';
import { audit, nextNumber, subscribe } from '../../../platform/lib/audit.mjs';
import { contract as catalog } from '../../mod-sales/api/contract.mjs';

export const key = 'quality';
const M = key;
const TYPES = ['pass_fail', 'measure', 'checklist'];
const TRIGGERS = ['receipt', 'production', 'manual'];
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const STAGES = ['new', 'investigating', 'action', 'closed', 'cancelled'];

async function logEvent(db, s, type, id, summary) {
  await db.query(`INSERT INTO quality.events(organization_id, document_type, document_id, summary, actor_id) VALUES ($1,$2,$3,$4,$5)`, [s.organization.id, type, id, String(summary).slice(0, 500), s.user?.id || null]);
}
async function events(type, id) {
  const { rows } = await pool.query(`SELECT e.id, e.document_type AS event_type, e.summary, e.created_at, u.full_name AS actor_name FROM quality.events e LEFT JOIN core.users u ON u.id = e.actor_id WHERE e.document_type = $1 AND e.document_id = $2 ORDER BY e.created_at DESC`, [type, id]);
  return rows;
}
async function enabled(db, orgId) {
  const { rows } = await db.query(`SELECT 1 FROM core.organization_modules om JOIN core.modules m USING (module_key) WHERE om.organization_id = $1 AND om.module_key = $2 AND om.enabled AND m.status IN ('available','beta','maintenance')`, [orgId, M]);
  return rows.length > 0;
}

// --------------------------------------------------------- control points
async function listPoints(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(
    `SELECT cp.*, (SELECT count(*) FROM quality.checks c WHERE c.control_point_id = cp.id) AS check_count,
            (SELECT count(*) FROM quality.checks c WHERE c.control_point_id = cp.id AND c.status = 'fail') AS fail_count
       FROM quality.control_points cp WHERE cp.organization_id = $1 ORDER BY cp.active DESC, cp.trigger, cp.name`, [s.organization.id]);
  return { data: rows };
}
async function savePoint(req, url, { id }) {
  const s = await requirePermission(req, M, 'approve');
  const b = await readJson(req);
  const v = {
    name: text(b.name, { label: 'Nama titik kontrol', max: 160, required: true }), trigger: oneOf(b.trigger, TRIGGERS, 'Pemicu'), check_type: oneOf(b.check_type || 'pass_fail', TYPES, 'Jenis pemeriksaan'),
    instructions: text(b.instructions, { label: 'Instruksi', max: 5000 }), measure_unit: text(b.measure_unit, { label: 'Satuan ukur', max: 30 }),
    min_value: b.min_value === '' || b.min_value === null || b.min_value === undefined ? null : decimal(b.min_value, { label: 'Nilai minimum', min: -1e12, max: 1e12 }),
    max_value: b.max_value === '' || b.max_value === null || b.max_value === undefined ? null : decimal(b.max_value, { label: 'Nilai maksimum', min: -1e12, max: 1e12 }),
    checklist: JSON.stringify((Array.isArray(b.checklist) ? b.checklist : String(b.checklist || '').split('\n')).map((x) => String(x).trim()).filter(Boolean).slice(0, 30).map((x) => x.slice(0, 200))),
    active: b.active !== false, product_id: null, product_name: '',
  };
  if (v.check_type === 'measure' && v.min_value === null && v.max_value === null) fail(422, 'Pengukuran wajib memiliki nilai minimum dan/atau maksimum.');
  if (v.min_value !== null && v.max_value !== null && v.min_value > v.max_value) fail(422, 'Nilai minimum lebih besar dari maksimum.');
  if (v.check_type === 'checklist' && JSON.parse(v.checklist).length === 0) fail(422, 'Checklist wajib berisi minimal satu butir.');
  if (b.product_id) {
    const p = (await catalog.getProducts(s.organization.id, [requireUuid(b.product_id, 'Produk')]))[0];
    if (!p) fail(422, 'Produk tidak ditemukan.');
    v.product_id = p.id; v.product_name = p.name;
  }
  const cols = Object.keys(v);
  if (id) {
    const r = await pool.query(`UPDATE quality.control_points SET ${cols.map((c, i) => `${c} = $${i + 3}`).join(', ')} WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Titik kontrol'), s.organization.id, ...cols.map((c) => v[c])]);
    if (!r.rowCount) fail(404, 'Titik kontrol tidak ditemukan.');
    return { data: { id } };
  }
  const r = await pool.query(`INSERT INTO quality.control_points(organization_id, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`, [s.organization.id, ...cols.map((c) => v[c])]);
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}

// ----------------------------------------------------------------- checks
async function createCheck(db, s, cp, { product_id, product_name, quantity = null, source_module, source_reference = '', source_id = null, source_link = '', partner_name = '' }) {
  const number = await nextNumber(db, s.organization.id, 'quality.check', { prefix: 'QC' });
  const { rows } = await db.query(
    `INSERT INTO quality.checks(organization_id, number, control_point_id, title, check_type, instructions, measure_unit, min_value, max_value, checklist, product_id, product_name, quantity, source_module, source_reference, source_id, source_link, partner_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT DO NOTHING RETURNING id`,
    [s.organization.id, number, cp?.id || null, cp?.name || 'Pemeriksaan manual', cp?.check_type || 'pass_fail', cp?.instructions || '', cp?.measure_unit || '', cp?.min_value ?? null, cp?.max_value ?? null, JSON.stringify(cp?.checklist || []),
      product_id, product_name, quantity, source_module, source_reference, source_id, source_link, partner_name]);
  return rows[0]?.id || null;
}

/** Create checks for every active control point matching the trigger and products. */
async function checksFor(db, s, trigger, lines, source) {
  if (!(await enabled(db, s.organization.id))) return 0;
  const ids = [...new Set(lines.map((l) => l.product_id).filter(Boolean))];
  if (!ids.length) return 0;
  const points = (await db.query(`SELECT * FROM quality.control_points WHERE organization_id = $1 AND trigger = $2 AND active AND (product_id IS NULL OR product_id = ANY($3::uuid[]))`, [s.organization.id, trigger, ids])).rows;
  if (!points.length) return 0;
  const products = new Map((await catalog.getProducts(s.organization.id, ids, db)).map((p) => [p.id, p]));
  let n = 0;
  for (const l of lines) {
    const p = products.get(l.product_id); if (!p) continue;
    for (const cp of points.filter((x) => !x.product_id || x.product_id === l.product_id)) {
      if (await createCheck(db, s, cp, { product_id: p.id, product_name: p.name, quantity: l.quantity, ...source })) n++;
    }
  }
  return n;
}

const CHECK_SELECT = `SELECT c.*, u.full_name AS checked_by_name, (SELECT a.id FROM quality.alerts a WHERE a.check_id = c.id LIMIT 1) AS alert_id FROM quality.checks c LEFT JOIN core.users u ON u.id = c.checked_by`;

async function listChecks(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id]; const where = ['c.organization_id = $1'];
  const st = url.searchParams.get('status') || 'todo';
  if (st !== 'all') { values.push(oneOf(st, ['todo', 'pass', 'fail'], 'Status')); where.push(`c.status = $${values.length}`); }
  const q = (url.searchParams.get('q') || '').trim();
  if (q) { values.push(q); where.push(`(c.number ILIKE '%' || $${values.length} || '%' OR c.product_name ILIKE '%' || $${values.length} || '%' OR c.source_reference ILIKE '%' || $${values.length} || '%' OR c.title ILIKE '%' || $${values.length} || '%')`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([pool.query(`SELECT count(*) AS n FROM quality.checks c WHERE ${w}`, values), pool.query(`${CHECK_SELECT} WHERE ${w} ORDER BY c.created_at DESC LIMIT ${limit} OFFSET ${offset}`, values)]);
  return { data: rows.rows, pagination: pagination(page, limit, Number(count.rows[0].n)) };
}
async function getCheck(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const c = (await pool.query(`${CHECK_SELECT} WHERE c.id = $1 AND c.organization_id = $2`, [requireUuid(id, 'Pemeriksaan'), s.organization.id])).rows[0];
  if (!c) fail(404, 'Pemeriksaan tidak ditemukan.');
  return { data: { ...c, events: await events('check', id) } };
}
async function manualCheck(req) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    let cp = null;
    if (b.control_point_id) { cp = (await client.query(`SELECT * FROM quality.control_points WHERE id = $1 AND organization_id = $2`, [requireUuid(b.control_point_id, 'Titik kontrol'), s.organization.id])).rows[0]; if (!cp) fail(404, 'Titik kontrol tidak ditemukan.'); }
    let product = null;
    if (b.product_id) { product = (await catalog.getProducts(s.organization.id, [requireUuid(b.product_id, 'Produk')], client))[0]; if (!product) fail(422, 'Produk tidak ditemukan.'); }
    const id = await createCheck(client, s, cp ? { ...cp, name: text(b.title, { label: 'Judul', max: 200 }) || cp.name } : { name: text(b.title, { label: 'Judul', max: 200, required: true }), check_type: 'pass_fail', instructions: text(b.instructions, { label: 'Instruksi', max: 5000 }), checklist: [] },
      { product_id: product?.id || null, product_name: product?.name || '', quantity: b.quantity ? decimal(b.quantity, { label: 'Qty', min: 0, max: 1e9 }) : null, source_module: 'quality', source_reference: text(b.source_reference, { label: 'Referensi', max: 120 }) });
    await logEvent(client, s, 'check', id, 'Pemeriksaan manual dibuat');
    return { status: 201, body: { data: { id } } };
  });
}

async function recordCheck(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const c = (await client.query(`SELECT * FROM quality.checks WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [requireUuid(id, 'Pemeriksaan'), s.organization.id])).rows[0];
    if (!c) fail(404, 'Pemeriksaan tidak ditemukan.');
    if (c.status !== 'todo') fail(409, 'Pemeriksaan sudah dicatat.');
    let status; let measured = null; let checklistResult = [];
    if (c.check_type === 'measure') {
      measured = decimal(b.measured_value, { label: 'Hasil ukur', min: -1e12, max: 1e12, required: true });
      const okMin = c.min_value === null || measured >= Number(c.min_value); const okMax = c.max_value === null || measured <= Number(c.max_value);
      status = okMin && okMax ? 'pass' : 'fail';
    } else if (c.check_type === 'checklist') {
      const items = c.checklist || [];
      const res = Array.isArray(b.checklist_result) ? b.checklist_result : [];
      if (res.length !== items.length) fail(422, 'Isi semua butir checklist.');
      checklistResult = items.map((label, i) => ({ label, ok: res[i] === true }));
      status = checklistResult.every((x) => x.ok) ? 'pass' : 'fail';
    } else status = oneOf(b.result, ['pass', 'fail'], 'Hasil');
    const notes = text(b.notes, { label: 'Catatan', max: 5000 });
    if (status === 'fail' && !notes) fail(422, 'Jelaskan temuan pada pemeriksaan yang gagal.');
    await client.query(`UPDATE quality.checks SET status = $2, measured_value = $3, checklist_result = $4, notes = $5, checked_by = $6, checked_at = now() WHERE id = $1`, [id, status, measured, JSON.stringify(checklistResult), notes, s.user.id]);
    await logEvent(client, s, 'check', id, `Dicatat: ${status === 'pass' ? 'LULUS' : 'GAGAL'}${measured !== null ? ` (${measured} ${c.measure_unit})` : ''}`);
    let alertId = null;
    if (status === 'fail') {
      alertId = await insertAlert(client, s, { title: `${c.title}: ${c.product_name || c.source_reference || 'temuan'}`, description: notes, check_id: id, product_id: c.product_id, product_name: c.product_name, source_reference: c.source_reference, partner_name: c.partner_name, priority: b.priority && PRIORITIES.includes(b.priority) ? b.priority : 'high' });
    }
    return { data: { id, status, alert_id: alertId } };
  });
}

// ----------------------------------------------------------------- alerts
async function insertAlert(db, s, a) {
  const number = await nextNumber(db, s.organization.id, 'quality.alert', { prefix: 'NCR' });
  const { rows } = await db.query(
    `INSERT INTO quality.alerts(organization_id, number, title, description, check_id, product_id, product_name, source_reference, partner_name, priority, assignee_id, deadline, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [s.organization.id, number, a.title.slice(0, 200), a.description || '', a.check_id || null, a.product_id || null, a.product_name || '', a.source_reference || '', a.partner_name || '', a.priority || 'normal', a.assignee_id || null, a.deadline || null, s.user.id]);
  await logEvent(db, s, 'alert', rows[0].id, `Peringatan mutu ${number} dibuat${a.check_id ? ' dari pemeriksaan gagal' : ''}`);
  return rows[0].id;
}
const ALERT_SELECT = `SELECT a.*, u.full_name AS assignee_name, c.number AS check_number FROM quality.alerts a LEFT JOIN core.users u ON u.id = a.assignee_id LEFT JOIN quality.checks c ON c.id = a.check_id`;

async function listAlerts(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id]; const where = ['a.organization_id = $1'];
  const st = url.searchParams.get('stage') || 'open';
  if (st === 'open') where.push(`a.stage IN ('new','investigating','action')`);
  else if (st !== 'all') { values.push(oneOf(st, STAGES, 'Tahap')); where.push(`a.stage = $${values.length}`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([pool.query(`SELECT count(*) AS n FROM quality.alerts a WHERE ${w}`, values), pool.query(`${ALERT_SELECT} WHERE ${w} ORDER BY CASE a.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, a.created_at DESC LIMIT ${limit} OFFSET ${offset}`, values)]);
  return { data: rows.rows, pagination: pagination(page, limit, Number(count.rows[0].n)) };
}
async function getAlert(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const a = (await pool.query(`${ALERT_SELECT} WHERE a.id = $1 AND a.organization_id = $2`, [requireUuid(id, 'Peringatan'), s.organization.id])).rows[0];
  if (!a) fail(404, 'Peringatan mutu tidak ditemukan.');
  const users = await pool.query(`SELECT u.id, u.full_name FROM core.users u JOIN core.memberships m ON m.user_id = u.id WHERE m.organization_id = $1 AND m.status = 'active' ORDER BY u.full_name`, [s.organization.id]);
  return { data: { ...a, events: await events('alert', id), users: users.rows, can_close: can(s, M, 'approve') } };
}
async function createAlert(req) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    let product = null;
    if (b.product_id) { product = (await catalog.getProducts(s.organization.id, [requireUuid(b.product_id, 'Produk')], client))[0]; if (!product) fail(422, 'Produk tidak ditemukan.'); }
    const id = await insertAlert(client, s, { title: text(b.title, { label: 'Judul', max: 200, required: true }), description: text(b.description, { label: 'Deskripsi', max: 10000 }), product_id: product?.id, product_name: product?.name, source_reference: text(b.source_reference, { label: 'Referensi', max: 120 }), partner_name: text(b.partner_name, { label: 'Supplier/customer', max: 200 }), priority: oneOf(b.priority || 'normal', PRIORITIES, 'Prioritas'), deadline: dateValue(b.deadline, { label: 'Tenggat' }) });
    return { status: 201, body: { data: { id } } };
  });
}
async function updateAlert(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const a = (await client.query(`SELECT * FROM quality.alerts WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [requireUuid(id, 'Peringatan'), s.organization.id])).rows[0];
    if (!a) fail(404, 'Peringatan mutu tidak ditemukan.');
    if (['closed', 'cancelled'].includes(a.stage)) fail(409, 'Peringatan mutu sudah ditutup.');
    const stage = oneOf(b.stage || a.stage, STAGES, 'Tahap');
    if (['closed', 'cancelled'].includes(stage) && !can(s, M, 'approve')) fail(403, 'Hanya manajer mutu yang dapat menutup peringatan.');
    const v = { root_cause: text(b.root_cause ?? a.root_cause, { label: 'Akar masalah', max: 10000 }), corrective_action: text(b.corrective_action ?? a.corrective_action, { label: 'Tindakan korektif', max: 10000 }), preventive_action: text(b.preventive_action ?? a.preventive_action, { label: 'Tindakan pencegahan', max: 10000 }),
      priority: oneOf(b.priority || a.priority, PRIORITIES, 'Prioritas'), assignee_id: b.assignee_id === undefined ? a.assignee_id : b.assignee_id || null, deadline: b.deadline === undefined ? a.deadline : dateValue(b.deadline, { label: 'Tenggat' }) };
    if (stage === 'closed' && (!v.root_cause || !v.corrective_action)) fail(422, 'Isi akar masalah dan tindakan korektif sebelum menutup.');
    if (v.assignee_id) { const ok = await client.query(`SELECT 1 FROM core.memberships WHERE organization_id = $1 AND user_id = $2 AND status = 'active'`, [s.organization.id, requireUuid(v.assignee_id, 'PIC')]); if (!ok.rowCount) fail(422, 'PIC bukan pengguna organisasi ini.'); }
    await client.query(`UPDATE quality.alerts SET stage = $2, root_cause = $3, corrective_action = $4, preventive_action = $5, priority = $6, assignee_id = $7, deadline = $8, closed_at = CASE WHEN $2::varchar IN ('closed','cancelled') THEN now() ELSE NULL END, updated_at = now() WHERE id = $1`,
      [id, stage, v.root_cause, v.corrective_action, v.preventive_action, v.priority, v.assignee_id, v.deadline]);
    await logEvent(client, s, 'alert', id, stage !== a.stage ? `Tahap: ${a.stage} → ${stage}` : 'Peringatan mutu diperbarui');
    if (v.assignee_id && v.assignee_id !== a.assignee_id && v.assignee_id !== s.user.id) await client.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1,$2,'quality',$3,$4,$5)`, [s.organization.id, v.assignee_id, `Peringatan mutu: ${a.number}`, a.title, `/quality/alerts/${id}`]);
    if (stage === 'closed') await audit(client, s, { action: 'CLOSE', resourceType: 'quality.alert', resourceId: id, summary: `Closed NCR ${a.number}`, moduleKey: M });
    return { data: { id } };
  });
}

// ---------------------------------------------------------------- reports
async function computeOverview(s, days = 90) {
  const org = s.organization.id;
  const { rows } = await pool.query(
    `SELECT (SELECT count(*) FROM quality.checks WHERE organization_id = $1 AND status = 'todo') AS todo,
            (SELECT count(*) FROM quality.checks WHERE organization_id = $1 AND status = 'pass' AND checked_at >= now() - make_interval(days => $2)) AS passed,
            (SELECT count(*) FROM quality.checks WHERE organization_id = $1 AND status = 'fail' AND checked_at >= now() - make_interval(days => $2)) AS failed,
            (SELECT count(*) FROM quality.alerts WHERE organization_id = $1 AND stage IN ('new','investigating','action')) AS open_alerts,
            (SELECT count(*) FROM quality.alerts WHERE organization_id = $1 AND stage IN ('new','investigating','action') AND deadline < CURRENT_DATE) AS late_alerts`, [org, days]);
  const [byProduct, bySource, byPartner] = await Promise.all([
    pool.query(`SELECT product_name AS label, count(*) FILTER (WHERE status = 'pass') AS pass, count(*) FILTER (WHERE status = 'fail') AS fail FROM quality.checks WHERE organization_id = $1 AND status <> 'todo' AND checked_at >= now() - make_interval(days => $2) AND product_name <> '' GROUP BY 1 ORDER BY 3 DESC, 2 DESC LIMIT 10`, [org, days]),
    pool.query(`SELECT source_module AS label, count(*) FILTER (WHERE status = 'pass') AS pass, count(*) FILTER (WHERE status = 'fail') AS fail FROM quality.checks WHERE organization_id = $1 AND status <> 'todo' AND checked_at >= now() - make_interval(days => $2) GROUP BY 1`, [org, days]),
    pool.query(`SELECT partner_name AS label, count(*) FILTER (WHERE status = 'pass') AS pass, count(*) FILTER (WHERE status = 'fail') AS fail FROM quality.checks WHERE organization_id = $1 AND status <> 'todo' AND checked_at >= now() - make_interval(days => $2) AND partner_name <> '' AND source_module = 'inventory' GROUP BY 1 ORDER BY 3 DESC LIMIT 8`, [org, days]),
  ]);
  const r = rows[0]; const total = Number(r.passed) + Number(r.failed);
  return { ...r, days, pass_rate: total ? Math.round((Number(r.passed) / total) * 1000) / 10 : null, by_product: byProduct.rows, by_source: bySource.rows, by_supplier: byPartner.rows };
}
async function overview(req, url) {
  const s = await requirePermission(req, M, 'read');
  return { data: await computeOverview(s, Math.min(365, Math.max(7, Number.parseInt(url.searchParams.get('days') || '90', 10) || 90))) };
}
async function products(req, url) {
  const s = await requirePermission(req, M, 'read');
  return { data: await catalog.searchProducts(s.organization.id, (url.searchParams.get('q') || '').trim(), 20) };
}

const match = createRouter('/api/quality', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM quality.checks LIMIT 1'); return { status: 'ok', module: 'quality' }; }],
  ['GET', '/overview', overview],
  ['GET', '/products', products],
  ['GET', '/control-points', listPoints],
  ['POST', '/control-points', (req, url) => savePoint(req, url, {})],
  ['PUT', '/control-points/:id', savePoint],
  ['GET', '/checks', listChecks],
  ['POST', '/checks', manualCheck],
  ['GET', '/checks/:id', getCheck],
  ['POST', '/checks/:id/record', recordCheck],
  ['GET', '/alerts', listAlerts],
  ['POST', '/alerts', createAlert],
  ['GET', '/alerts/:id', getAlert],
  ['PUT', '/alerts/:id', updateAlert],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/quality/')) return false;
  return dispatch(match, req, res, pathname, 'Quality');
}

export async function summary(session) {
  const o = await computeOverview(session);
  return {
    title: 'Quality',
    kpis: [
      { key: 'todo', label: 'Pemeriksaan menunggu', value: Number(o.todo), format: 'number', tone: Number(o.todo) ? 'warning' : 'neutral', link: '/quality/checks' },
      { key: 'rate', label: 'Tingkat lulus 90 hari', value: o.pass_rate ?? 0, format: 'percent', link: '/quality' },
      { key: 'alerts', label: 'NCR terbuka', value: Number(o.open_alerts), format: 'number', tone: Number(o.late_alerts) ? 'warning' : 'neutral', link: '/quality/alerts' },
    ],
  };
}
export async function search(session, q) {
  const { rows } = await pool.query(`SELECT id, number, title, 'alert' AS kind FROM quality.alerts WHERE organization_id = $1 AND (number ILIKE '%' || $2 || '%' OR title ILIKE '%' || $2 || '%')
                                     UNION ALL SELECT id, number, title || ' · ' || product_name, 'check' FROM quality.checks WHERE organization_id = $1 AND (number ILIKE '%' || $2 || '%' OR product_name ILIKE '%' || $2 || '%') LIMIT 8`, [session.organization.id, q]);
  return rows.map((r) => ({ module_key: key, type: r.kind === 'alert' ? 'NCR' : 'Pemeriksaan mutu', label: `${r.number} · ${r.title}`, link: `/quality/${r.kind === 'alert' ? 'alerts' : 'checks'}/${r.id}` }));
}

// ------------------------------------------------------- event subscribers
export function init() {
  subscribe('inventory.receipt.done', async (client, session, e) => {
    const p = e.payload;
    await checksFor(client, session, 'receipt', p.lines || [], { source_module: 'inventory', source_reference: p.number, source_id: p.operation_id, source_link: p.link || '', partner_name: p.partner_name || '' });
  });
  subscribe('manufacturing.order.done', async (client, session, e) => {
    const p = e.payload;
    await checksFor(client, session, 'production', [{ product_id: p.product_id, quantity: p.quantity }], { source_module: 'manufacturing', source_reference: p.number, source_id: p.order_id, source_link: p.link || '' });
  });
}

export { analytics } from './analytics.mjs';
