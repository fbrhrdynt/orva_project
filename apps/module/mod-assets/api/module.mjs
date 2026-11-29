// ORVA Asset Management: categories, fixed assets with depreciation
// schedules (straight line / declining balance; opening balances for assets
// bought before go-live), monthly depreciation posting, disposal (sale or
// scrap), custody history and maintenance plans / work logs.
//
// Access: read = view; create/update = register assets, maintenance;
// approve = confirm assets, post depreciation, dispose, book maintenance cost.
// Finance journals are produced from assets.* events.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, text, decimal, dateValue, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission, can } from '../../../platform/lib/session.mjs';
import { audit, publish, nextNumber } from '../../../platform/lib/audit.mjs';
import { baseCurrency } from '../../../platform/lib/settings.mjs';
import { contract as hr } from '../../mod-hr/api/module.mjs';

export const key = 'assets';
const M = key;
const METHODS = ['straight_line', 'declining_balance', 'none'];
const POSTINGS = ['bank', 'cash', 'payable', 'opening', 'none'];
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const today = () => todayIso();
const ym = (iso) => iso.slice(0, 7);
const monthsBetween = (a, b) => { const [y1, m1] = a.split('-').map(Number); const [y2, m2] = b.split('-').map(Number); return (y2 - y1) * 12 + (m2 - m1); };
const addMonths = (p, n) => { const [y, m] = p.split('-').map(Number); const d = new Date(Date.UTC(y, m - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const monthEnd = (p) => { const [y, m] = p.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const DEFAULT_CATEGORIES = [
  ['KOM', 'Komputer & Elektronik', 'straight_line', 48, 'Kelompok 1'], ['FUR', 'Furnitur & Peralatan Kantor', 'straight_line', 48, 'Kelompok 1'],
  ['KND', 'Kendaraan', 'straight_line', 96, 'Kelompok 2'], ['MSN', 'Mesin & Peralatan', 'straight_line', 96, 'Kelompok 2'],
  ['BGN', 'Bangunan Permanen', 'straight_line', 240, 'Bangunan permanen'], ['TNH', 'Tanah', 'none', 1, 'Tidak disusutkan'],
];

async function ensureDefaults(db, orgId) {
  const has = await db.query(`SELECT 1 FROM assets.categories WHERE organization_id = $1 LIMIT 1`, [orgId]);
  if (has.rowCount) return;
  for (const [code, name, method, life, group] of DEFAULT_CATEGORIES) {
    await db.query(`INSERT INTO assets.categories(organization_id, code, name, method, useful_life_months, tax_group) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [orgId, code, name, method, life, group]);
  }
}
async function logEvent(db, s, assetId, type, summary) {
  await db.query(`INSERT INTO assets.events(organization_id, asset_id, event_type, summary, actor_id) VALUES ($1,$2,$3,$4,$5)`, [s.organization.id, assetId, type, String(summary).slice(0, 500), s.user.id]);
}

// ---------------------------------------------------------- depreciation
/**
 * Monthly schedule from the first month depreciated in ORVA. Opening assets
 * continue from their accumulated depreciation at go-live over the remaining
 * life. Declining balance uses 2 / life-in-years on the book value at the
 * start of each year and depreciates the remainder in the final month.
 */
export function buildSchedule(a) {
  if (a.method === 'none') return [];
  // Whole rupiah for IDR (no cents in journals); the final month absorbs rounding.
  const rnd = !a.currency || a.currency === 'IDR' ? (n) => Math.round(n) : round2;
  const cost = Number(a.cost); const salvage = Number(a.salvage_value); const opening = Number(a.opening_accumulated || 0);
  const elapsed = Math.max(0, monthsBetween(ym(a.in_service_date), a.depreciation_start));
  const remaining = Number(a.useful_life_months) - elapsed;
  if (remaining <= 0) return [];
  const depreciable = round2(cost - salvage - opening);
  if (depreciable <= 0) return [];
  const lines = []; let acc = opening; let book = cost - opening;
  const rate = Math.min(1, 2 / (Number(a.useful_life_months) / 12));
  let yearBook = book;
  for (let i = 0; i < remaining; i++) {
    const period = addMonths(a.depreciation_start, i);
    let amount;
    if (i === remaining - 1) amount = round2(book - salvage);
    else if (a.method === 'straight_line') amount = rnd(depreciable / remaining);
    else {
      if (i === 0 || period.endsWith('-01')) yearBook = book;
      amount = Math.min(rnd((yearBook * rate) / 12), round2(book - salvage));
    }
    amount = Math.max(0, amount);
    acc = round2(acc + amount); book = round2(cost - acc);
    lines.push({ period, amount, accumulated: acc, book_value: book });
  }
  return lines;
}

// -------------------------------------------------------------- categories
async function listCategories(req) {
  const s = await requirePermission(req, M, 'read');
  await ensureDefaults(pool, s.organization.id);
  const { rows } = await pool.query(`SELECT c.*, (SELECT count(*) FROM assets.assets a WHERE a.category_id = c.id AND a.status <> 'disposed') AS asset_count FROM assets.categories c WHERE c.organization_id = $1 ORDER BY c.code`, [s.organization.id]);
  return { data: rows };
}
async function saveCategory(req, url, { id }) {
  const s = await requirePermission(req, M, 'approve');
  const b = await readJson(req);
  const v = [text(b.code, { label: 'Kode', max: 20, required: true }).toUpperCase(), text(b.name, { label: 'Nama', max: 120, required: true }), oneOf(b.method || 'straight_line', METHODS, 'Metode'),
    Number.parseInt(b.useful_life_months, 10) || 0, text(b.tax_group, { label: 'Kelompok pajak', max: 30 }), b.active !== false];
  if (v[3] < 1 || v[3] > 600) fail(422, 'Masa manfaat harus 1–600 bulan.');
  if (id) {
    const r = await pool.query(`UPDATE assets.categories SET code=$3, name=$4, method=$5, useful_life_months=$6, tax_group=$7, active=$8 WHERE id=$1 AND organization_id=$2`, [requireUuid(id, 'Kategori'), s.organization.id, ...v]);
    if (!r.rowCount) fail(404, 'Kategori tidak ditemukan.');
    return { data: { id } };
  }
  const r = await pool.query(`INSERT INTO assets.categories(organization_id, code, name, method, useful_life_months, tax_group, active) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [s.organization.id, ...v]);
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}

// ------------------------------------------------------------------ assets
const ASSET_SELECT = `SELECT a.*, c.name AS category_name, c.code AS category_code,
    a.opening_accumulated + COALESCE((SELECT sum(l.amount) FROM assets.depreciation_lines l WHERE l.asset_id = a.id AND l.posted_at IS NOT NULL), 0) AS accumulated
  FROM assets.assets a JOIN assets.categories c ON c.id = a.category_id`;
const withBook = (a) => ({ ...a, accumulated: round2(a.accumulated), book_value: a.status === 'disposed' ? 0 : round2(Number(a.cost) - Number(a.accumulated)) });

async function listAssets(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id]; const where = ['a.organization_id = $1'];
  const status = url.searchParams.get('status') || 'active';
  if (status === 'active') where.push(`a.status IN ('draft','running','fully_depreciated')`);
  else if (status !== 'all') { values.push(oneOf(status, ['draft', 'running', 'fully_depreciated', 'disposed'], 'Status')); where.push(`a.status = $${values.length}`); }
  const cat = url.searchParams.get('category_id'); if (cat) { values.push(requireUuid(cat, 'Kategori')); where.push(`a.category_id = $${values.length}`); }
  const q = (url.searchParams.get('q') || '').trim();
  if (q) { values.push(q); where.push(`(a.name ILIKE '%' || $${values.length} || '%' OR a.code ILIKE '%' || $${values.length} || '%' OR a.serial_number ILIKE '%' || $${values.length} || '%' OR a.location ILIKE '%' || $${values.length} || '%' OR a.custodian_name ILIKE '%' || $${values.length} || '%')`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n, COALESCE(sum(a.cost), 0) AS cost FROM assets.assets a WHERE ${w}`, values),
    pool.query(`${ASSET_SELECT} WHERE ${w} ORDER BY a.code LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows.map(withBook), pagination: pagination(page, limit, Number(count.rows[0].n)), totals: { cost: Number(count.rows[0].cost) } };
}

async function loadAsset(db, s, id, lock = false) {
  const { rows } = await db.query(`${ASSET_SELECT} WHERE a.id = $1 AND a.organization_id = $2 ${lock ? 'FOR UPDATE OF a' : ''}`, [requireUuid(id, 'Aset'), s.organization.id]);
  if (!rows.length) fail(404, 'Aset tidak ditemukan.');
  return rows[0];
}

async function getAsset(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const a = await loadAsset(pool, s, id);
  const [lines, plans, logs, events] = await Promise.all([
    pool.query(`SELECT l.*, b.number AS batch_number FROM assets.depreciation_lines l LEFT JOIN assets.depreciation_batches b ON b.id = l.batch_id WHERE l.asset_id = $1 ORDER BY l.period`, [id]),
    pool.query(`SELECT * FROM assets.maintenance_plans WHERE asset_id = $1 ORDER BY active DESC, next_due`, [id]),
    pool.query(`SELECT * FROM assets.maintenance_logs WHERE asset_id = $1 ORDER BY scheduled_date DESC, created_at DESC LIMIT 100`, [id]),
    pool.query(`SELECT e.id, e.event_type, e.summary, e.created_at, u.full_name AS actor_name FROM assets.events e LEFT JOIN core.users u ON u.id = e.actor_id WHERE e.asset_id = $1 ORDER BY e.created_at DESC LIMIT 100`, [id]),
  ]);
  return {
    data: {
      ...withBook(a), schedule: a.status === 'draft' ? buildSchedule(a) : lines.rows, plans: plans.rows, logs: logs.rows, events: events.rows,
      maintenance_cost: round2(logs.rows.filter((l) => l.status === 'done').reduce((t, l) => t + Number(l.cost), 0)),
      can_approve: can(s, M, 'approve'),
    },
  };
}

async function assetFields(db, s, b, existing) {
  const cat = (await db.query(`SELECT * FROM assets.categories WHERE id = $1 AND organization_id = $2`, [requireUuid(b.category_id, 'Kategori'), s.organization.id])).rows[0];
  if (!cat) fail(422, 'Kategori tidak ditemukan.');
  const v = {
    name: text(b.name, { label: 'Nama aset', max: 200, required: true }), category_id: cat.id,
    serial_number: text(b.serial_number, { label: 'Nomor seri', max: 120 }), location: text(b.location, { label: 'Lokasi', max: 200 }),
    supplier_name: text(b.supplier_name, { label: 'Pemasok', max: 200 }), purchase_reference: text(b.purchase_reference, { label: 'Referensi pembelian', max: 120 }),
    warranty_until: dateValue(b.warranty_until, { label: 'Garansi s.d.' }), notes: text(b.notes, { label: 'Catatan', max: 5000 }),
    custodian_employee_id: null, custodian_name: '',
  };
  if (b.custodian_employee_id) {
    const e = (await hr.activeEmployees(s.organization.id, '', db)).find((x) => x.id === b.custodian_employee_id);
    if (!e) fail(422, 'Pemegang aset harus karyawan aktif di HR.');
    v.custodian_employee_id = e.id; v.custodian_name = e.full_name;
  } else v.custodian_name = text(b.custodian_name, { label: 'Pemegang', max: 160 });
  if (existing && existing.status !== 'draft') return v;
  Object.assign(v, {
    acquisition_date: dateValue(b.acquisition_date, { label: 'Tanggal perolehan', required: true }),
    in_service_date: dateValue(b.in_service_date || b.acquisition_date, { label: 'Tanggal mulai dipakai', required: true }),
    cost: decimal(b.cost, { label: 'Harga perolehan', min: 1, max: 1e14, places: 2, required: true }),
    salvage_value: decimal(b.salvage_value, { label: 'Nilai sisa', min: 0, max: 1e14, places: 2 }),
    method: oneOf(b.method || cat.method, METHODS, 'Metode penyusutan'),
    useful_life_months: Number.parseInt(b.useful_life_months || cat.useful_life_months, 10),
    acquisition_posting: oneOf(b.acquisition_posting || 'none', POSTINGS, 'Pencatatan perolehan'),
    opening_accumulated: decimal(b.opening_accumulated, { label: 'Akumulasi penyusutan awal', min: 0, max: 1e14, places: 2 }),
  });
  if (!(v.useful_life_months >= 1 && v.useful_life_months <= 600)) fail(422, 'Masa manfaat harus 1–600 bulan.');
  if (v.in_service_date < v.acquisition_date) fail(422, 'Tanggal mulai dipakai tidak boleh sebelum tanggal perolehan.');
  if (v.salvage_value >= v.cost) fail(422, 'Nilai sisa harus lebih kecil dari harga perolehan.');
  v.depreciation_start = b.depreciation_start && /^\d{4}-\d{2}$/.test(b.depreciation_start) ? b.depreciation_start : ym(v.in_service_date);
  if (v.depreciation_start < ym(v.in_service_date)) fail(422, 'Bulan mulai penyusutan tidak boleh sebelum bulan mulai dipakai.');
  if (v.acquisition_posting !== 'opening') {
    if (v.opening_accumulated > 0 || v.depreciation_start !== ym(v.in_service_date)) fail(422, 'Akumulasi penyusutan awal dan bulan mulai penyusutan hanya untuk aset saldo awal (perolehan sebelum memakai ORVA).');
  } else if (v.opening_accumulated > v.cost - v.salvage_value) fail(422, 'Akumulasi penyusutan awal melebihi nilai yang dapat disusutkan.');
  return v;
}

async function saveAsset(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    await ensureDefaults(client, s.organization.id);
    if (id) {
      const a = await loadAsset(client, s, id, true);
      if (a.status === 'disposed') fail(409, 'Aset yang sudah dilepas tidak dapat diubah.');
      const v = await assetFields(client, s, { ...b, category_id: a.status === 'draft' ? b.category_id : a.category_id }, a);
      const cols = Object.keys(v);
      await client.query(`UPDATE assets.assets SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...cols.map((c) => v[c])]);
      if ((v.custodian_name || '') !== (a.custodian_name || '')) await logEvent(client, s, id, 'custody', `Pemegang: ${a.custodian_name || '—'} → ${v.custodian_name || '—'}`);
      if ((v.location || '') !== (a.location || '')) await logEvent(client, s, id, 'location', `Lokasi: ${a.location || '—'} → ${v.location || '—'}`);
      return { data: { id } };
    }
    const v = await assetFields(client, s, b, null);
    const code = text(b.code, { label: 'Kode aset', max: 40 }).toUpperCase() || await nextNumber(client, s.organization.id, 'assets.asset', { prefix: 'AST', padding: 4 });
    const cols = Object.keys(v);
    const { rows } = await client.query(`INSERT INTO assets.assets(organization_id, code, currency, created_by, ${cols.join(', ')}) VALUES ($1,$2,$3,$4,${cols.map((_, i) => `$${i + 5}`).join(',')}) RETURNING id`,
      [s.organization.id, code, await baseCurrency(s.organization.id, client), s.user.id, ...cols.map((c) => v[c])]);
    await logEvent(client, s, rows[0].id, 'created', `Aset ${code} didaftarkan (draft)`);
    return { status: 201, body: { data: { id: rows[0].id, code } } };
  });
}

/** Post every unposted depreciation line up to `upTo` (one batch & journal per month). Optionally for one asset. */
async function postDepreciation(client, s, upTo, assetId = null) {
  const values = [s.organization.id, upTo]; let extra = '';
  if (assetId) { values.push(assetId); extra = `AND a.id = $3`; }
  const { rows } = await client.query(
    `SELECT l.id, l.period, l.amount, a.id AS asset_id FROM assets.depreciation_lines l JOIN assets.assets a ON a.id = l.asset_id
      WHERE a.organization_id = $1 AND a.status = 'running' AND l.posted_at IS NULL AND l.period <= $2 ${extra} ORDER BY l.period FOR UPDATE OF l`, values);
  const byPeriod = new Map();
  for (const r of rows) { if (!byPeriod.has(r.period)) byPeriod.set(r.period, []); byPeriod.get(r.period).push(r); }
  const batches = [];
  for (const [period, lines] of byPeriod) {
    const total = round2(lines.reduce((t, l) => t + Number(l.amount), 0));
    const date = monthEnd(period);
    const number = await nextNumber(client, s.organization.id, 'assets.depreciation', { prefix: 'DEP', date: new Date(date + 'T00:00:00Z') });
    const b = (await client.query(`INSERT INTO assets.depreciation_batches(organization_id, number, up_to, posting_date, line_count, total, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [s.organization.id, number, period, date, lines.length, total, s.user.id])).rows[0];
    await client.query(`UPDATE assets.depreciation_lines SET batch_id = $2, posted_at = now() WHERE id = ANY($1::uuid[])`, [lines.map((l) => l.id), b.id]);
    if (total > 0) await publish(client, s, 'assets.depreciation.posted', { batch_id: b.id, number, up_to: period, date, line_count: lines.length, total, link: '/fixed-assets/depreciation' });
    batches.push({ number, period, total, lines: lines.length });
  }
  await client.query(`UPDATE assets.assets a SET status = 'fully_depreciated', updated_at = now() WHERE a.organization_id = $1 AND a.status = 'running' AND a.method <> 'none'
                       AND NOT EXISTS (SELECT 1 FROM assets.depreciation_lines l WHERE l.asset_id = a.id AND l.posted_at IS NULL)`, [s.organization.id]);
  return batches;
}

async function assetAction(req, url, { id, action }) {
  const s = await requirePermission(req, M, action === 'delete' ? 'delete' : 'approve');
  const b = await readJson(req);
  return tx(async (client) => {
    const a = await loadAsset(client, s, id, true);
    const link = `/fixed-assets/${id}`;
    switch (action) {
      case 'confirm': {
        if (a.status !== 'draft') fail(409, 'Hanya aset draft yang dapat dikonfirmasi.');
        const schedule = buildSchedule(a);
        for (const l of schedule) await client.query(`INSERT INTO assets.depreciation_lines(asset_id, period, amount, accumulated, book_value) VALUES ($1,$2,$3,$4,$5)`, [id, l.period, l.amount, l.accumulated, l.book_value]);
        await client.query(`UPDATE assets.assets SET status = $2, confirmed_at = now(), updated_at = now() WHERE id = $1`, [id, schedule.length || a.method === 'none' ? 'running' : 'fully_depreciated']);
        await publish(client, s, 'assets.asset.acquired', {
          asset_id: id, code: a.code, name: a.name, date: a.acquisition_posting === 'opening' ? monthEnd(addMonths(a.depreciation_start, -1)) : a.acquisition_date,
          cost: Number(a.cost), opening_accumulated: Number(a.opening_accumulated), posting: a.acquisition_posting, supplier_name: a.supplier_name, link,
        });
        await logEvent(client, s, id, 'confirmed', `Aset dikonfirmasi; ${schedule.length} bulan penyusutan dijadwalkan`);
        await audit(client, s, { action: 'APPROVE', resourceType: 'assets.asset', resourceId: id, summary: `Confirmed asset ${a.code}`, metadata: { cost: Number(a.cost) }, moduleKey: M });
        return { data: { id, months: schedule.length } };
      }
      case 'dispose': {
        if (!['running', 'fully_depreciated'].includes(a.status)) fail(409, 'Hanya aset aktif yang dapat dilepas.');
        const date = dateValue(b.date, { label: 'Tanggal pelepasan', required: true });
        if (date < a.in_service_date) fail(422, 'Tanggal pelepasan sebelum tanggal mulai dipakai.');
        const type = oneOf(b.type, ['sale', 'scrap'], 'Jenis pelepasan');
        const proceeds = type === 'sale' ? decimal(b.proceeds, { label: 'Harga jual', min: 0, max: 1e14, places: 2, required: true }) : 0;
        const method = oneOf(b.method || 'bank', ['bank', 'cash'], 'Penerimaan');
        const reason = text(b.reason, { label: 'Alasan', max: 500, required: true });
        await postDepreciation(client, s, ym(date), id);   // depreciation through the disposal month
        await client.query(`DELETE FROM assets.depreciation_lines WHERE asset_id = $1 AND posted_at IS NULL`, [id]);
        const acc = Number((await client.query(`SELECT $2::numeric + COALESCE(sum(amount), 0) AS acc FROM assets.depreciation_lines WHERE asset_id = $1 AND posted_at IS NOT NULL`, [id, a.opening_accumulated])).rows[0].acc);
        await client.query(`UPDATE assets.assets SET status = 'disposed', disposal_date = $2, disposal_type = $3, disposal_proceeds = $4, disposal_reason = $5, updated_at = now() WHERE id = $1`, [id, date, type, proceeds, reason]);
        await client.query(`UPDATE assets.maintenance_plans SET active = false WHERE asset_id = $1`, [id]);
        await publish(client, s, 'assets.asset.disposed', { asset_id: id, code: a.code, name: a.name, date, type, cost: Number(a.cost), accumulated: round2(acc), proceeds, method, link });
        await logEvent(client, s, id, 'disposed', `${type === 'sale' ? 'Dijual' : 'Dihapuskan'} per ${date}${proceeds ? ` senilai ${proceeds.toLocaleString('id-ID')}` : ''}: ${reason}`);
        await audit(client, s, { action: 'DISPOSE', resourceType: 'assets.asset', resourceId: id, summary: `Disposed asset ${a.code}`, metadata: { proceeds, book_value: round2(Number(a.cost) - acc) }, moduleKey: M });
        return { data: { id, book_value: round2(Number(a.cost) - acc), gain_loss: round2(proceeds - (Number(a.cost) - acc)) } };
      }
      case 'delete': {
        if (a.status !== 'draft') fail(409, 'Hanya aset draft yang dapat dihapus.');
        await client.query(`DELETE FROM assets.assets WHERE id = $1`, [id]);
        return { data: { id } };
      }
      default: fail(404, 'Aksi tidak dikenal.');
    }
  });
}

async function depreciationOverview(req, url) {
  const s = await requirePermission(req, M, 'read');
  const upTo = url.searchParams.get('up_to') || ym(today());
  if (!/^\d{4}-\d{2}$/.test(upTo)) fail(422, 'Periode tidak valid.');
  const [pending, batches] = await Promise.all([
    pool.query(`SELECT a.id, a.code, a.name, c.name AS category_name, count(*) AS months, sum(l.amount) AS amount, min(l.period) AS from_period, max(l.period) AS to_period
                  FROM assets.depreciation_lines l JOIN assets.assets a ON a.id = l.asset_id JOIN assets.categories c ON c.id = a.category_id
                 WHERE a.organization_id = $1 AND a.status = 'running' AND l.posted_at IS NULL AND l.period <= $2 GROUP BY a.id, c.name ORDER BY a.code`, [s.organization.id, upTo]),
    pool.query(`SELECT b.*, u.full_name AS created_by_name FROM assets.depreciation_batches b LEFT JOIN core.users u ON u.id = b.created_by WHERE b.organization_id = $1 ORDER BY b.up_to DESC, b.created_at DESC LIMIT 36`, [s.organization.id]),
  ]);
  return { data: { up_to: upTo, pending: pending.rows, batches: batches.rows, total: round2(pending.rows.reduce((t, r) => t + Number(r.amount), 0)), currency: await baseCurrency(s.organization.id) } };
}
async function runDepreciation(req) {
  const s = await requirePermission(req, M, 'approve');
  const b = await readJson(req);
  const upTo = String(b.up_to || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(upTo)) fail(422, 'Periode harus berformat YYYY-MM.');
  if (upTo > ym(today())) fail(422, 'Penyusutan tidak dapat diposting untuk bulan yang akan datang.');
  return tx(async (client) => {
    const batches = await postDepreciation(client, s, upTo);
    if (!batches.length) fail(409, 'Tidak ada penyusutan yang perlu diposting sampai periode tersebut.');
    await audit(client, s, { action: 'POST', resourceType: 'assets.depreciation', summary: `Posted depreciation up to ${upTo}`, metadata: { batches: batches.length }, moduleKey: M });
    return { data: { batches } };
  });
}

// ------------------------------------------------------------ maintenance
async function savePlan(req, url, { id, plan_id: planId }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  const v = [text(b.name, { label: 'Nama perawatan', max: 160, required: true }), Number.parseInt(b.interval_days, 10) || 0, dateValue(b.next_due, { label: 'Jatuh tempo berikutnya', required: true }), b.active !== false];
  if (v[1] < 1 || v[1] > 3650) fail(422, 'Interval harus 1–3650 hari.');
  if (planId) {
    const r = await pool.query(`UPDATE assets.maintenance_plans SET name=$3, interval_days=$4, next_due=$5, active=$6 WHERE id=$1 AND organization_id=$2`, [requireUuid(planId, 'Rencana'), s.organization.id, ...v]);
    if (!r.rowCount) fail(404, 'Rencana tidak ditemukan.');
    return { data: { id: planId } };
  }
  const a = await loadAsset(pool, s, id);
  if (a.status === 'disposed') fail(409, 'Aset sudah dilepas.');
  const r = await pool.query(`INSERT INTO assets.maintenance_plans(organization_id, asset_id, name, interval_days, next_due, active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [s.organization.id, id, ...v]);
  await logEvent(pool, s, id, 'plan', `Rencana perawatan "${v[0]}" setiap ${v[1]} hari`);
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}

async function createLog(req, url, { id }) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const a = await loadAsset(client, s, id);
    if (a.status === 'disposed') fail(409, 'Aset sudah dilepas.');
    let plan = null;
    if (b.plan_id) {
      plan = (await client.query(`SELECT * FROM assets.maintenance_plans WHERE id = $1 AND asset_id = $2`, [requireUuid(b.plan_id, 'Rencana'), id])).rows[0];
      if (!plan) fail(404, 'Rencana tidak ditemukan.');
      const open = await client.query(`SELECT 1 FROM assets.maintenance_logs WHERE plan_id = $1 AND status = 'open'`, [plan.id]);
      if (open.rowCount) fail(409, 'Sudah ada work order terbuka untuk rencana ini.');
    }
    const { rows } = await client.query(
      `INSERT INTO assets.maintenance_logs(organization_id, asset_id, plan_id, maintenance_type, title, description, scheduled_date, vendor, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [s.organization.id, id, plan?.id || null, plan ? 'preventive' : oneOf(b.maintenance_type || 'corrective', ['preventive', 'corrective', 'inspection'], 'Jenis'),
        plan ? plan.name : text(b.title, { label: 'Judul', max: 200, required: true }), text(b.description, { label: 'Deskripsi', max: 5000 }),
        dateValue(b.scheduled_date, { label: 'Tanggal' }) || plan?.next_due || today(), text(b.vendor, { label: 'Vendor', max: 200 }), s.user.id]);
    await logEvent(client, s, id, 'maintenance', `Work order dibuat: ${plan ? plan.name : b.title}`);
    return { status: 201, body: { data: { id: rows[0].id } } };
  });
}

async function logAction(req, url, { log_id: logId, action }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const l = (await client.query(`SELECT l.*, a.code, a.name AS asset_name FROM assets.maintenance_logs l JOIN assets.assets a ON a.id = l.asset_id WHERE l.id = $1 AND l.organization_id = $2 FOR UPDATE OF l`, [requireUuid(logId, 'Work order'), s.organization.id])).rows[0];
    if (!l) fail(404, 'Work order tidak ditemukan.');
    if (l.status !== 'open') fail(409, 'Work order sudah ditutup.');
    if (action === 'cancel') {
      await client.query(`UPDATE assets.maintenance_logs SET status = 'cancelled', updated_at = now() WHERE id = $1`, [logId]);
      return { data: { id: logId } };
    }
    oneOf(action, ['done'], 'Aksi');
    const done = dateValue(b.done_date, { label: 'Tanggal selesai' }) || today();
    const cost = decimal(b.cost, { label: 'Biaya', min: 0, max: 1e13, places: 2 });
    let method = oneOf(b.payment_method || 'none', ['bank', 'cash', 'payable', 'none'], 'Pembayaran');
    if (cost > 0 && method !== 'none' && !can(s, M, 'approve')) fail(403, 'Mencatat biaya perawatan ke Finance memerlukan izin approve Assets. Pilih "tidak dijurnal".');
    if (!cost) method = 'none';
    await client.query(`UPDATE assets.maintenance_logs SET status = 'done', done_date = $2, cost = $3, payment_method = $4, vendor = $5, performed_by = $6, downtime_hours = $7, description = $8, updated_at = now() WHERE id = $1`,
      [logId, done, cost, method, text(b.vendor ?? l.vendor, { label: 'Vendor', max: 200 }), text(b.performed_by, { label: 'Pelaksana', max: 160 }), decimal(b.downtime_hours, { label: 'Downtime', min: 0, max: 10000, places: 2 }), text(b.description ?? l.description, { label: 'Catatan', max: 5000 })]);
    if (l.plan_id) await client.query(`UPDATE assets.maintenance_plans SET next_due = $2::date + interval_days WHERE id = $1`, [l.plan_id, done]);
    if (cost > 0 && method !== 'none') await publish(client, s, 'assets.maintenance.done', { log_id: logId, code: l.code, title: l.title, date: done, cost, method, vendor: b.vendor || l.vendor, link: `/fixed-assets/${l.asset_id}` });
    await logEvent(client, s, l.asset_id, 'maintenance', `Perawatan selesai: ${l.title}${cost ? ` (biaya ${cost.toLocaleString('id-ID')})` : ''}`);
    return { data: { id: logId } };
  });
}

async function listMaintenance(req, url) {
  const s = await requirePermission(req, M, 'read');
  const horizon = addDays(today(), Number.parseInt(url.searchParams.get('days') || '30', 10) || 30);
  const [plans, logs] = await Promise.all([
    pool.query(`SELECT p.*, a.code, a.name AS asset_name, a.location, (SELECT l.id FROM assets.maintenance_logs l WHERE l.plan_id = p.id AND l.status = 'open' LIMIT 1) AS open_log_id
                  FROM assets.maintenance_plans p JOIN assets.assets a ON a.id = p.asset_id WHERE p.organization_id = $1 AND p.active AND a.status <> 'disposed' AND p.next_due <= $2 ORDER BY p.next_due`, [s.organization.id, horizon]),
    pool.query(`SELECT l.*, a.code, a.name AS asset_name FROM assets.maintenance_logs l JOIN assets.assets a ON a.id = l.asset_id WHERE l.organization_id = $1
                 AND (l.status = 'open' OR l.done_date >= CURRENT_DATE - 90) ORDER BY (l.status = 'open') DESC, COALESCE(l.done_date, l.scheduled_date) DESC LIMIT 200`, [s.organization.id]),
  ]);
  return { data: { plans: plans.rows, logs: logs.rows, today: today() } };
}

// ---------------------------------------------------------------- overview
async function computeOverview(s) {
  const org = s.organization.id; const period = ym(today());
  const { rows } = await pool.query(
    `SELECT count(*) FILTER (WHERE a.status IN ('running','fully_depreciated')) AS active_count,
            count(*) FILTER (WHERE a.status = 'draft') AS draft_count,
            COALESCE(sum(a.cost) FILTER (WHERE a.status IN ('running','fully_depreciated')), 0) AS total_cost,
            COALESCE(sum(a.opening_accumulated + COALESCE((SELECT sum(l.amount) FROM assets.depreciation_lines l WHERE l.asset_id = a.id AND l.posted_at IS NOT NULL), 0)) FILTER (WHERE a.status IN ('running','fully_depreciated')), 0) AS total_accumulated,
            (SELECT COALESCE(sum(l.amount), 0) FROM assets.depreciation_lines l JOIN assets.assets x ON x.id = l.asset_id WHERE x.organization_id = $1 AND x.status = 'running' AND l.period = $2) AS month_depreciation,
            (SELECT count(*) FROM assets.depreciation_lines l JOIN assets.assets x ON x.id = l.asset_id WHERE x.organization_id = $1 AND x.status = 'running' AND l.posted_at IS NULL AND l.period <= $2) AS unposted_lines,
            (SELECT count(*) FROM assets.maintenance_plans p JOIN assets.assets x ON x.id = p.asset_id WHERE p.organization_id = $1 AND p.active AND x.status <> 'disposed' AND p.next_due < CURRENT_DATE) AS maintenance_overdue,
            (SELECT count(*) FROM assets.maintenance_logs l WHERE l.organization_id = $1 AND l.status = 'open') AS open_work_orders,
            (SELECT count(*) FROM assets.assets x WHERE x.organization_id = $1 AND x.status IN ('running','fully_depreciated') AND x.warranty_until BETWEEN CURRENT_DATE AND CURRENT_DATE + 60) AS warranty_expiring
       FROM assets.assets a WHERE a.organization_id = $1`, [org, period]);
  const byCat = await pool.query(`SELECT c.name, count(a.id) AS n, COALESCE(sum(a.cost), 0) AS cost FROM assets.categories c JOIN assets.assets a ON a.category_id = c.id AND a.status IN ('running','fully_depreciated')
                                   WHERE c.organization_id = $1 GROUP BY c.name ORDER BY 3 DESC`, [org]);
  const r = rows[0];
  return { ...r, book_value: round2(Number(r.total_cost) - Number(r.total_accumulated)), by_category: byCat.rows, period, currency: await baseCurrency(org) };
}
async function overview(req) {
  const s = await requirePermission(req, M, 'read');
  return { data: await computeOverview(s) };
}
async function employees(req, url) {
  const s = await requirePermission(req, M, 'read');
  return { data: await hr.activeEmployees(s.organization.id, (url.searchParams.get('q') || '').trim()) };
}

function csvCell(v) { if (v === null || v === undefined) return ''; let x = String(v); if (/^[=+\-@\t\r]/.test(x)) x = `'${x}`; return /[",\n\r]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; }
async function exportAssets(req, url, params, res) {
  const s = await requirePermission(req, M, 'export');
  const { rows } = await pool.query(`${ASSET_SELECT} WHERE a.organization_id = $1 ORDER BY a.code`, [s.organization.id]);
  const cols = ['code', 'name', 'category_name', 'status', 'serial_number', 'location', 'custodian_name', 'acquisition_date', 'in_service_date', 'cost', 'salvage_value', 'method', 'useful_life_months', 'accumulated', 'book_value', 'warranty_until', 'disposal_date'];
  const lines = [cols.join(','), ...rows.map(withBook).map((r) => cols.map((c) => csvCell(r[c])).join(','))];
  await audit(null, s, { action: 'EXPORT', resourceType: 'assets.asset', summary: `Exported ${rows.length} assets`, moduleKey: M });
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `attachment; filename="orva-aset-${today()}.csv"` });
  res.end('﻿' + lines.join('\r\n'));
}

const match = createRouter('/api/assets', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM assets.assets LIMIT 1'); return { status: 'ok', module: 'assets' }; }],
  ['GET', '/overview', overview],
  ['GET', '/employees', employees],
  ['GET', '/categories', listCategories],
  ['POST', '/categories', (req, url) => saveCategory(req, url, {})],
  ['PUT', '/categories/:id', saveCategory],
  ['GET', '/assets', listAssets],
  ['POST', '/assets', (req, url) => saveAsset(req, url, {})],
  ['GET', '/assets/:id', getAsset],
  ['PUT', '/assets/:id', saveAsset],
  ['POST', '/assets/:id/actions/:action', assetAction],
  ['POST', '/assets/:id/plans', savePlan],
  ['PUT', '/plans/:plan_id', savePlan],
  ['POST', '/assets/:id/work-orders', createLog],
  ['POST', '/work-orders/:log_id/actions/:action', logAction],
  ['GET', '/maintenance', listMaintenance],
  ['GET', '/depreciation', depreciationOverview],
  ['POST', '/depreciation/run', runDepreciation],
  ['GET', '/export/assets', exportAssets],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/assets/')) return false;
  return dispatch(match, req, res, pathname, 'Assets');
}

export async function summary(session) {
  const o = await computeOverview(session);
  return {
    title: 'Assets', currency: o.currency,
    kpis: [
      { key: 'book', label: 'Nilai buku aset', value: o.book_value, format: 'money', hint: `${o.active_count} aset aktif`, link: '/fixed-assets/list' },
      { key: 'dep', label: 'Penyusutan bulan ini', value: Number(o.month_depreciation), format: 'money', hint: Number(o.unposted_lines) ? `${o.unposted_lines} baris belum diposting` : 'sudah diposting', tone: Number(o.unposted_lines) ? 'warning' : 'neutral', link: '/fixed-assets/depreciation' },
      { key: 'maint', label: 'Perawatan terlambat', value: Number(o.maintenance_overdue), format: 'number', hint: `${o.open_work_orders} work order terbuka`, tone: Number(o.maintenance_overdue) ? 'warning' : 'neutral', link: '/fixed-assets/maintenance' },
    ],
  };
}

export async function search(session, q) {
  const { rows } = await pool.query(`SELECT id, code, name, location, custodian_name FROM assets.assets WHERE organization_id = $1 AND (name ILIKE '%' || $2 || '%' OR code ILIKE '%' || $2 || '%' OR serial_number ILIKE '%' || $2 || '%') ORDER BY code LIMIT 6`, [session.organization.id, q]);
  return rows.map((r) => ({ module_key: key, type: 'Aset', label: `${r.code} · ${r.name}`, hint: [r.location, r.custodian_name].filter(Boolean).join(' · '), link: `/fixed-assets/${r.id}` }));
}

export { analytics } from './analytics.mjs';
