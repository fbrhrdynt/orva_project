// ORVA Inventory module: API routes, Console summary/search and event wiring.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, isUuid, text, decimal, dateValue, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { fieldPolicy } from '../../../platform/lib/access.mjs';
import { audit, subscribe } from '../../../platform/lib/audit.mjs';
import { baseCurrency } from '../../../platform/lib/settings.mjs';
import {
  MODULE, TYPES, round4, ensureDefaults, defaultRoute, getLocation, assertRoute, resolveProducts, stockLevels, insertOperation,
  replaceOperationLines, logOpEvent, validateOperation, onSalesOrderConfirmed, onSalesOrderCancelled, onPurchaseOrderConfirmed, onPurchaseOrderCancelled, catalog,
} from './stock.mjs';

export const key = MODULE;
const today = () => todayIso();

// ---------------------------------------------------------------- stock
async function listStock(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const org = s.organization.id;
  await ensureDefaults(pool, org);
  const { limit, page, offset } = pageParams(url, { defaultLimit: 25, maxLimit: 200 });
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  const warehouse = url.searchParams.get('warehouse_id');
  if (warehouse) requireUuid(warehouse, 'Gudang');
  let ids = null;
  if (url.searchParams.get('low') === '1') {
    // Candidates with a reorder rule; the exact "low" test uses the forecast below.
    const r = await pool.query(`SELECT product_id FROM inventory.product_stock WHERE organization_id = $1 AND min_quantity > 0`, [org]);
    const levels = await stockLevels(pool, org, r.rows.map((x) => x.product_id), warehouse);
    ids = [...levels.entries()].filter(([, v]) => v.low).map(([id]) => id);
  }
  const { rows, total } = await catalog.listGoods(org, { q, limit, offset, ids }, pool);
  const levels = await stockLevels(pool, org, rows.map((r) => r.id), warehouse);
  return {
    data: rows.map((p) => ({ product_id: p.id, sku: p.sku, name: p.name, uom_name: p.uom_name, category_name: p.category_name, cost_price: p.cost_price, ...levels.get(p.id) })),
    pagination: pagination(page, limit, total),
  };
}

async function productStock(req, url, { product_id: id }) {
  requireUuid(id, 'Produk');
  const s = await requirePermission(req, MODULE, 'read');
  const org = s.organization.id;
  const [product] = await catalog.getProducts(org, [id]);
  if (!product) fail(404, 'Produk tidak ditemukan.');
  const [levels, byLocation, moves, open] = await Promise.all([
    stockLevels(pool, org, [id]),
    pool.query(`SELECT l.id, l.code, l.name, w.name AS warehouse_name, q.quantity FROM inventory.quants q JOIN inventory.locations l ON l.id = q.location_id
                LEFT JOIN inventory.warehouses w ON w.id = l.warehouse_id WHERE q.organization_id = $1 AND q.product_id = $2 AND q.quantity > 0 ORDER BY l.code`, [org, id]),
    pool.query(`SELECT m.id, m.quantity, m.unit_cost, m.value, m.reference, m.done_at, m.operation_id, fl.code AS from_code, fl.location_type AS from_type,
                       tl.code AS to_code, tl.location_type AS to_type, u.full_name AS actor_name
                  FROM inventory.stock_moves m JOIN inventory.locations fl ON fl.id = m.from_location_id JOIN inventory.locations tl ON tl.id = m.to_location_id
                  LEFT JOIN core.users u ON u.id = m.actor_id WHERE m.organization_id = $1 AND m.product_id = $2 ORDER BY m.done_at DESC LIMIT 50`, [org, id]),
    pool.query(`SELECT o.id, o.number, o.operation_type, o.status, o.scheduled_date, o.partner_name, o.origin, ol.quantity, ol.quantity_done
                  FROM inventory.operation_lines ol JOIN inventory.operations o ON o.id = ol.operation_id
                 WHERE o.organization_id = $1 AND ol.product_id = $2 AND o.status IN ('draft','ready') ORDER BY o.scheduled_date LIMIT 50`, [org, id]),
  ]);
  return { data: { product, levels: levels.get(id), locations: byLocation.rows, moves: moves.rows, open_operations: open.rows, currency: await baseCurrency(org) } };
}

async function saveRule(req, url, { product_id: id }) {
  requireUuid(id, 'Produk');
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  const min = decimal(b.min_quantity, { label: 'Stok minimum', min: 0, max: 1e9 });
  const max = decimal(b.max_quantity, { label: 'Stok maksimum', min: 0, max: 1e9 });
  if (max && max < min) fail(422, 'Stok maksimum tidak boleh lebih kecil dari stok minimum.');
  return tx(async (client) => {
    await resolveProducts(client, s.organization.id, [id]);
    await client.query(`UPDATE inventory.product_stock SET min_quantity = $3, max_quantity = $4, updated_at = now() WHERE organization_id = $1 AND product_id = $2`, [s.organization.id, id, min, max]);
    await audit(client, s, { action: 'UPDATE', resourceType: 'inventory.reorder_rule', resourceId: id, summary: `Reorder rule min ${min} / max ${max}`, moduleKey: MODULE });
    return { ok: true };
  });
}

async function lookupProducts(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  const { rows } = await catalog.listGoods(s.organization.id, { q, limit: 20 });
  const levels = await stockLevels(pool, s.organization.id, rows.map((r) => r.id));
  return { data: rows.map((p) => ({ id: p.id, sku: p.sku, name: p.name, uom_name: p.uom_name, cost_price: p.cost_price, on_hand: levels.get(p.id).on_hand, available: levels.get(p.id).available, average_cost: levels.get(p.id).average_cost })) };
}

// -------------------------------------------------- warehouses/locations
async function listWarehouses(req) {
  const s = await requirePermission(req, MODULE, 'read');
  await ensureDefaults(pool, s.organization.id);
  const { rows } = await pool.query(
    `SELECT w.*, (SELECT count(*) FROM inventory.locations l WHERE l.warehouse_id = w.id) AS location_count,
            (SELECT COALESCE(sum(q.quantity * ps.average_cost), 0) FROM inventory.quants q JOIN inventory.locations l ON l.id = q.location_id
               JOIN inventory.product_stock ps ON ps.organization_id = q.organization_id AND ps.product_id = q.product_id WHERE l.warehouse_id = w.id) AS stock_value
       FROM inventory.warehouses w WHERE w.organization_id = $1 ORDER BY w.code`, [s.organization.id]);
  return { data: rows };
}

async function saveWarehouse(req, url, { id }) {
  const s = await requirePermission(req, MODULE, id ? 'update' : 'create');
  if (!s.isOrgAdmin) fail(403, 'Hanya admin organisasi yang dapat mengelola gudang.');
  const b = await readJson(req);
  const code = text(b.code, { label: 'Kode gudang', max: 10, required: true }).toUpperCase();
  if (!/^[A-Z0-9-]{1,10}$/.test(code)) fail(422, 'Kode gudang hanya huruf/angka (maks. 10).');
  const name = text(b.name, { label: 'Nama gudang', max: 120, required: true });
  const address = text(b.address, { label: 'Alamat', max: 1000 });
  return tx(async (client) => {
    await ensureDefaults(client, s.organization.id);
    if (id) {
      requireUuid(id, 'Gudang');
      const r = await client.query(`UPDATE inventory.warehouses SET code = $3, name = $4, address = $5, active = $6, updated_at = now() WHERE id = $1 AND organization_id = $2 RETURNING *`,
        [id, s.organization.id, code, name, address, b.active !== false]);
      if (!r.rowCount) fail(404, 'Gudang tidak ditemukan.');
      return { data: r.rows[0] };
    }
    const w = await client.query(`INSERT INTO inventory.warehouses(organization_id, code, name, address) VALUES ($1, $2, $3, $4) RETURNING *`, [s.organization.id, code, name, address]);
    await client.query(`INSERT INTO inventory.locations(organization_id, warehouse_id, code, name, location_type) VALUES ($1, $2, $3, $4, 'internal')`,
      [s.organization.id, w.rows[0].id, `${code}/Stock`, `${name} / Stok`]);
    await audit(client, s, { action: 'CREATE', resourceType: 'inventory.warehouse', resourceId: w.rows[0].id, summary: `Created warehouse ${code}`, moduleKey: MODULE });
    return { status: 201, body: { data: w.rows[0] } };
  });
}

async function listLocations(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  await ensureDefaults(pool, s.organization.id);
  const type = url.searchParams.get('type');
  const values = [s.organization.id];
  let filter = url.searchParams.get('all') === '1' ? '' : 'AND l.active';
  if (type) { values.push(oneOf(type, ['internal', 'supplier', 'customer', 'adjustment'], 'Tipe')); filter += ` AND l.location_type = $${values.length}`; }
  const { rows } = await pool.query(
    `SELECT l.*, w.code AS warehouse_code, w.name AS warehouse_name,
            (SELECT COALESCE(sum(q.quantity), 0) FROM inventory.quants q WHERE q.location_id = l.id) AS total_quantity
       FROM inventory.locations l LEFT JOIN inventory.warehouses w ON w.id = l.warehouse_id
      WHERE l.organization_id = $1 ${filter} ORDER BY l.location_type <> 'internal', l.code`, values);
  return { data: rows };
}

async function saveLocation(req, url, { id }) {
  const s = await requirePermission(req, MODULE, id ? 'update' : 'create');
  if (!s.isOrgAdmin) fail(403, 'Hanya admin organisasi yang dapat mengelola lokasi.');
  const b = await readJson(req);
  const name = text(b.name, { label: 'Nama lokasi', max: 120, required: true });
  if (id) {
    requireUuid(id, 'Lokasi');
    if (b.active === false) {
      const qty = await pool.query(`SELECT COALESCE(sum(quantity), 0) AS q FROM inventory.quants WHERE location_id = $1`, [id]);
      if (Number(qty.rows[0].q) > 0) fail(409, 'Lokasi masih berisi stok. Pindahkan stok sebelum menonaktifkan lokasi.');
    }
    const r = await pool.query(`UPDATE inventory.locations SET name = $3, active = $4 WHERE id = $1 AND organization_id = $2 AND location_type = 'internal' RETURNING *`,
      [id, s.organization.id, name, b.active !== false]);
    if (!r.rowCount) fail(404, 'Lokasi tidak ditemukan (lokasi virtual tidak dapat diubah).');
    return { data: r.rows[0] };
  }
  const warehouseId = requireUuid(b.warehouse_id, 'Gudang');
  const wh = await pool.query(`SELECT code FROM inventory.warehouses WHERE id = $1 AND organization_id = $2`, [warehouseId, s.organization.id]);
  if (!wh.rowCount) fail(422, 'Gudang tidak ditemukan.');
  const suffix = text(b.code, { label: 'Kode lokasi', max: 40, required: true }).toUpperCase().replace(/\s+/g, '-');
  if (!/^[A-Z0-9/_-]{1,40}$/.test(suffix)) fail(422, 'Kode lokasi hanya huruf, angka, -, _ atau /.');
  const r = await pool.query(`INSERT INTO inventory.locations(organization_id, warehouse_id, code, name, location_type) VALUES ($1, $2, $3, $4, 'internal') RETURNING *`,
    [s.organization.id, warehouseId, `${wh.rows[0].code}/${suffix}`, name]);
  await audit(null, s, { action: 'CREATE', resourceType: 'inventory.location', resourceId: r.rows[0].id, summary: `Created location ${r.rows[0].code}`, moduleKey: MODULE });
  return { status: 201, body: { data: r.rows[0] } };
}

// ------------------------------------------------------------ operations
const OP_SELECT = `
  SELECT o.*, sl.code AS source_code, sl.name AS source_name, sl.location_type AS source_type,
         dl.code AS destination_code, dl.name AS destination_name, dl.location_type AS destination_type,
         (SELECT count(*) FROM inventory.operation_lines x WHERE x.operation_id = o.id) AS line_count,
         (SELECT COALESCE(sum(x.quantity), 0) FROM inventory.operation_lines x WHERE x.operation_id = o.id) AS total_quantity,
         bo.number AS backorder_of_number
    FROM inventory.operations o
    JOIN inventory.locations sl ON sl.id = o.source_location_id JOIN inventory.locations dl ON dl.id = o.destination_location_id
    LEFT JOIN inventory.operations bo ON bo.id = o.backorder_of`;

async function listOperations(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id];
  const where = ['o.organization_id = $1'];
  const add = (sql, v) => { values.push(v); where.push(sql.replaceAll('?', `$${values.length}`)); };
  const type = url.searchParams.get('type');
  if (type) add('o.operation_type = ?', oneOf(type, Object.keys(TYPES), 'Tipe'));
  const status = url.searchParams.get('status');
  if (status === 'open') where.push(`o.status IN ('draft','ready')`);
  else if (status === 'late') where.push(`o.status IN ('draft','ready') AND o.scheduled_date < CURRENT_DATE`);
  else if (status) add('o.status = ?', oneOf(status, ['draft', 'ready', 'done', 'cancelled'], 'Status'));
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) add(`(o.number ILIKE '%' || ? || '%' OR o.partner_name ILIKE '%' || ? || '%' OR o.origin ILIKE '%' || ? || '%')`, q);
  const doc = url.searchParams.get('source_document_id');
  if (doc) add('o.source_document_id = ?', requireUuid(doc, 'Dokumen sumber'));
  const sortMap = { number: 'o.number', scheduled_date: 'o.scheduled_date', partner_name: 'lower(o.partner_name)', created_at: 'o.created_at', done_at: 'o.done_at' };
  const sort = sortMap[url.searchParams.get('sort')] || 'o.created_at';
  const dir = url.searchParams.get('direction') === 'asc' ? 'ASC' : 'DESC';
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM inventory.operations o WHERE ${w}`, values),
    pool.query(`${OP_SELECT} WHERE ${w} ORDER BY ${sort} ${dir} NULLS LAST, o.id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

async function getOperation(req, url, { id }) {
  requireUuid(id, 'Operasi');
  const s = await requirePermission(req, MODULE, 'read');
  const { rows } = await pool.query(`${OP_SELECT} WHERE o.id = $1 AND o.organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Operasi tidak ditemukan.');
  const op = rows[0];
  const [lines, events, backorders, people] = await Promise.all([
    pool.query(`SELECT * FROM inventory.operation_lines WHERE operation_id = $1 ORDER BY sequence`, [id]),
    pool.query(`SELECT e.id, e.event_type, e.summary, e.created_at, u.full_name AS actor_name FROM inventory.operation_events e LEFT JOIN core.users u ON u.id = e.actor_id
                 WHERE e.operation_id = $1 ORDER BY e.created_at DESC`, [id]),
    pool.query(`SELECT id, number, status FROM inventory.operations WHERE backorder_of = $1`, [id]),
    pool.query(`SELECT cu.full_name AS created_by_name, du.full_name AS done_by_name FROM inventory.operations o
                  LEFT JOIN core.users cu ON cu.id = o.created_by LEFT JOIN core.users du ON du.id = o.done_by WHERE o.id = $1`, [id]),
  ]);
  // Stock available at the source location, to guide validation.
  const avail = op.source_type === 'internal' && lines.rows.length ? await pool.query(
    `SELECT product_id, quantity FROM inventory.quants WHERE organization_id = $1 AND location_id = $2 AND product_id = ANY($3::uuid[])`,
    [s.organization.id, op.source_location_id, lines.rows.map((l) => l.product_id)]) : { rows: [] };
  const atSource = new Map(avail.rows.map((r) => [r.product_id, Number(r.quantity)]));
  const atDest = op.operation_type === 'adjustment' && op.status !== 'done' && lines.rows.length ? new Map((await pool.query(
    `SELECT product_id, quantity FROM inventory.quants WHERE organization_id = $1 AND location_id = $2 AND product_id = ANY($3::uuid[])`,
    [s.organization.id, op.destination_location_id, lines.rows.map((l) => l.product_id)])).rows.map((r) => [r.product_id, Number(r.quantity)])) : new Map();
  return {
    data: {
      ...op, ...people.rows[0], events: events.rows, backorders: backorders.rows, currency: await baseCurrency(s.organization.id),
      lines: lines.rows.map((l) => ({ ...l, available_at_source: op.source_type === 'internal' ? atSource.get(l.product_id) || 0 : null, current_quantity: op.operation_type === 'adjustment' && op.status !== 'done' ? atDest.get(l.product_id) || 0 : null })),
    },
  };
}

async function operationInput(client, s, b, type) {
  const org = s.organization.id;
  const route = await defaultRoute(client, org, type);
  const src = await getLocation(client, org, b.source_location_id || route.source, 'Lokasi asal');
  const dst = await getLocation(client, org, b.destination_location_id || route.destination, 'Lokasi tujuan');
  assertRoute(type, src, dst);
  if (!src.active || !dst.active) fail(422, 'Lokasi tidak aktif.');
  if (!Array.isArray(b.lines) || !b.lines.length) fail(422, 'Isi minimal satu produk.');
  if (b.lines.length > 300) fail(422, 'Maksimal 300 baris per operasi.');
  const products = await resolveProducts(client, org, b.lines.map((l) => l.product_id));
  const seen = new Set();
  const costHidden = fieldPolicy(s, 'inventory.cost') === 'hidden';  // the role cannot see, so cannot set, cost
  const lines = b.lines.map((l, i) => {
    const p = products.get(l.product_id);
    if (type === 'adjustment') { if (seen.has(l.product_id)) fail(422, `${p.name} tercantum lebih dari sekali.`); seen.add(l.product_id); }
    const quantity = decimal(l.quantity, { label: `Qty baris ${i + 1}`, min: type === 'adjustment' ? 0 : 0.0001, max: 1e9, required: true });
    return { product_id: p.id, sku: p.sku, name: p.name, uom_name: p.uom_name, quantity, unit_cost: type === 'receipt' ? decimal((costHidden ? null : l.unit_cost) ?? p.cost_price, { label: `Harga pokok baris ${i + 1}`, min: 0, max: 1e13 }) : 0 };
  });
  return {
    operation_type: type, source_location_id: src.id, destination_location_id: dst.id,
    partner_name: text(b.partner_name, { label: type === 'receipt' ? 'Supplier' : 'Penerima', max: 200 }),
    origin: text(b.origin, { label: 'Dokumen sumber', max: 120 }),
    scheduled_date: dateValue(b.scheduled_date, { label: 'Tanggal' }) || today(),
    notes: text(b.notes, { label: 'Catatan', max: 5000 }), lines,
  };
}

async function createOperation(req) {
  const s = await requirePermission(req, MODULE, 'create');
  const b = await readJson(req);
  const type = oneOf(b.operation_type, Object.keys(TYPES), 'Tipe operasi');
  if (type === 'production') fail(422, 'Operasi produksi dibuat dari perintah produksi di Manufacturing.');
  return tx(async (client) => {
    const input = await operationInput(client, s, b, type);
    const op = await insertOperation(client, s, { ...input, status: 'draft' }, input.lines);
    await logOpEvent(client, s, op.id, 'created', `${TYPES[type].label} ${op.number} dibuat`);
    await audit(client, s, { action: 'CREATE', resourceType: `inventory.${type}`, resourceId: op.id, summary: `Created ${type} ${op.number}`, moduleKey: MODULE });
    return { status: 201, body: { data: { id: op.id, number: op.number } } };
  });
}

async function updateOperation(req, url, { id }) {
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const op = await lockOperation(client, s, id);
    if (op.status !== 'draft') fail(409, 'Hanya operasi Draft yang dapat diubah.');
    if (op.source_module) fail(409, 'Operasi dari dokumen lain tidak dapat diubah barisnya.');
    const input = await operationInput(client, s, b, op.operation_type);
    await client.query(
      `UPDATE inventory.operations SET source_location_id = $2, destination_location_id = $3, partner_name = $4, origin = $5, scheduled_date = $6, notes = $7, updated_by = $8, updated_at = now() WHERE id = $1`,
      [id, input.source_location_id, input.destination_location_id, input.partner_name, input.origin, input.scheduled_date, input.notes, s.user.id]);
    await replaceOperationLines(client, id, input.lines);
    await logOpEvent(client, s, id, 'updated', 'Operasi diperbarui');
    return { data: { id } };
  });
}

async function lockOperation(client, s, id) {
  requireUuid(id, 'Operasi');
  const { rows } = await client.query(`SELECT * FROM inventory.operations WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Operasi tidak ditemukan.');
  return rows[0];
}

async function operationAction(req, url, { id, action }) {
  // Stock counts change valuation directly: validating them needs approval rights.
  const peek = isUuid(id) ? await pool.query(`SELECT operation_type FROM inventory.operations WHERE id = $1`, [id]) : { rows: [] };
  const needsApprove = action === 'validate' && peek.rows[0]?.operation_type === 'adjustment';
  const s = await requirePermission(req, MODULE, needsApprove ? 'approve' : 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const op = await lockOperation(client, s, id);
    if (action === 'confirm') {
      if (op.status !== 'draft') fail(409, 'Hanya operasi Draft yang dapat dikonfirmasi.');
      await client.query(`UPDATE inventory.operations SET status = 'ready', updated_by = $2, updated_at = now() WHERE id = $1`, [id, s.user.id]);
      await logOpEvent(client, s, id, 'ready', 'Dikonfirmasi, siap diproses');
      return { data: { id } };
    }
    if (action === 'validate') {
      const done = {};
      if (b.lines && typeof b.lines === 'object') for (const [lineId, qty] of Object.entries(b.lines)) { if (!isUuid(lineId)) fail(422, 'Baris tidak valid.'); done[lineId] = decimal(qty, { label: 'Qty selesai', min: 0, max: 1e9 }); }
      const r = await validateOperation(client, s, op, done, { backorder: b.backorder !== false });
      await audit(client, s, { action: 'VALIDATE', resourceType: `inventory.${op.operation_type}`, resourceId: id, summary: `Validated ${op.number}`, moduleKey: MODULE });
      return { data: { id, backorder_id: r.backorder?.id || null, backorder_number: r.backorder?.number || null } };
    }
    if (action === 'cancel') {
      if (!['draft', 'ready'].includes(op.status)) fail(409, 'Operasi yang sudah selesai tidak dapat dibatalkan.');
      if (op.source_module === 'sales') fail(409, 'Delivery Order dari Sales dibatalkan dengan membatalkan Sales Order-nya.');
      if (op.source_module === 'procurement') fail(409, 'Penerimaan dari Purchase Order dibatalkan dengan membatalkan Purchase Order-nya.');
      const reason = text(b.reason, { label: 'Alasan', max: 500, required: true });
      await client.query(`UPDATE inventory.operations SET status = 'cancelled', status_reason = $2, updated_by = $3, updated_at = now() WHERE id = $1`, [id, reason, s.user.id]);
      await logOpEvent(client, s, id, 'cancelled', `Dibatalkan: ${reason}`);
      return { data: { id } };
    }
    fail(404, 'Aksi tidak dikenal.');
  });
}

/** Prefill a stock count with everything currently stored at a location. */
async function countTemplate(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const loc = await getLocation(pool, s.organization.id, url.searchParams.get('location_id'));
  if (loc.location_type !== 'internal') fail(422, 'Pilih lokasi gudang.');
  const { rows } = await pool.query(
    `SELECT q.product_id, q.quantity, ps.sku, ps.name, ps.uom_name FROM inventory.quants q
       JOIN inventory.product_stock ps ON ps.organization_id = q.organization_id AND ps.product_id = q.product_id
      WHERE q.organization_id = $1 AND q.location_id = $2 AND q.quantity > 0 ORDER BY lower(ps.name)`, [s.organization.id, loc.id]);
  return { data: rows };
}

// ------------------------------------------------------------ ledger etc.
async function listMoves(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const { limit, page, offset } = pageParams(url, { defaultLimit: 50, maxLimit: 200 });
  const values = [s.organization.id];
  const where = ['m.organization_id = $1'];
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) { values.push(q); where.push(`(m.sku ILIKE '%' || $2 || '%' OR m.name ILIKE '%' || $2 || '%' OR m.reference ILIKE '%' || $2 || '%')`); }
  const product = url.searchParams.get('product_id');
  if (product) { values.push(requireUuid(product, 'Produk')); where.push(`m.product_id = $${values.length}`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM inventory.stock_moves m WHERE ${w}`, values),
    pool.query(`SELECT m.*, fl.code AS from_code, fl.location_type AS from_type, tl.code AS to_code, tl.location_type AS to_type, u.full_name AS actor_name
                  FROM inventory.stock_moves m JOIN inventory.locations fl ON fl.id = m.from_location_id JOIN inventory.locations tl ON tl.id = m.to_location_id
                  LEFT JOIN core.users u ON u.id = m.actor_id WHERE ${w} ORDER BY m.done_at DESC, m.id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  let str = String(v);
  if (/^[=+\-@\t\r]/.test(str)) str = `'${str}`;
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

async function exportStock(req, url, params, res) {
  const s = await requirePermission(req, MODULE, 'export');
  const { rows } = await catalog.listGoods(s.organization.id, { limit: 20000 });
  const levels = await stockLevels(pool, s.organization.id, rows.map((r) => r.id));
  const lines = [['sku', 'name', 'uom', 'on_hand', 'reserved', 'incoming', 'available', 'average_cost', 'value', 'min_quantity', 'max_quantity'].join(',')];
  for (const p of rows) { const l = levels.get(p.id); lines.push([p.sku, p.name, p.uom_name, l.on_hand, l.reserved, l.incoming, l.available, l.average_cost, l.value, l.min_quantity, l.max_quantity].map(csvCell).join(',')); }
  await audit(null, s, { action: 'EXPORT', resourceType: 'inventory.stock', summary: `Exported stock (${rows.length} products)`, moduleKey: MODULE });
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `attachment; filename="orva-stok-${today()}.csv"` });
  res.end('﻿' + lines.join('\r\n'));
}

async function computeOverview(session) {
  const org = session.organization.id;
  await ensureDefaults(pool, org);
  const [value, ops, products] = await Promise.all([
    pool.query(`SELECT COALESCE(sum(q.quantity * ps.average_cost), 0) AS value, COALESCE(count(DISTINCT q.product_id) FILTER (WHERE q.quantity > 0), 0) AS products
                  FROM inventory.quants q JOIN inventory.product_stock ps ON ps.organization_id = q.organization_id AND ps.product_id = q.product_id WHERE q.organization_id = $1`, [org]),
    pool.query(`SELECT operation_type, count(*) FILTER (WHERE status IN ('draft','ready')) AS open, count(*) FILTER (WHERE status IN ('draft','ready') AND scheduled_date < CURRENT_DATE) AS late
                  FROM inventory.operations WHERE organization_id = $1 GROUP BY 1`, [org]),
    pool.query(`SELECT product_id FROM inventory.product_stock WHERE organization_id = $1 AND min_quantity > 0`, [org]),
  ]);
  const levels = await stockLevels(pool, org, products.rows.map((r) => r.product_id));
  const low = [];
  for (const [pid, l] of levels) if (l.low) low.push(pid);
  const byType = Object.fromEntries(ops.rows.map((r) => [r.operation_type, { open: Number(r.open), late: Number(r.late) }]));
  return { currency: await baseCurrency(org), stock_value: Number(value.rows[0].value), stocked_products: Number(value.rows[0].products), low_stock: low.length, operations: byType };
}

async function overview(req) {
  const s = await requirePermission(req, MODULE, 'read');
  return { data: await computeOverview(s) };
}

const match = createRouter('/api/inventory', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM inventory.operations LIMIT 1'); return { status: 'ok', module: 'inventory' }; }],
  ['GET', '/overview', overview],
  ['GET', '/stock', listStock],
  ['GET', '/stock/:product_id', productStock],
  ['PUT', '/stock/:product_id/rule', saveRule],
  ['GET', '/lookup/products', lookupProducts],
  ['GET', '/warehouses', listWarehouses],
  ['POST', '/warehouses', (req, url) => saveWarehouse(req, url, {})],
  ['PUT', '/warehouses/:id', saveWarehouse],
  ['GET', '/locations', listLocations],
  ['POST', '/locations', (req, url) => saveLocation(req, url, {})],
  ['PUT', '/locations/:id', saveLocation],
  ['GET', '/operations', listOperations],
  ['POST', '/operations', createOperation],
  ['GET', '/operations/:id', getOperation],
  ['PUT', '/operations/:id', updateOperation],
  ['POST', '/operations/:id/actions/:action', operationAction],
  ['GET', '/count-template', countTemplate],
  ['GET', '/moves', listMoves],
  ['GET', '/export/stock', exportStock],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/inventory/')) return false;
  return dispatch(match, req, res, pathname, 'Inventory');
}

export async function summary(session) {
  const o = await computeOverview(session);
  const ready = await pool.query(
    `SELECT id, number, operation_type, partner_name, origin, scheduled_date FROM inventory.operations
      WHERE organization_id = $1 AND status = 'ready' ORDER BY scheduled_date, created_at LIMIT 6`, [session.organization.id]);
  return {
    title: 'Inventory', currency: o.currency,
    kpis: [
      fieldPolicy(session, 'inventory.cost') === 'hidden'
        ? { key: 'stocked_products', label: 'Produk berstok', value: o.stocked_products, format: 'number', link: '/inventory/stock' }
        : { key: 'stock_value', label: 'Nilai persediaan', value: o.stock_value, format: 'currency', hint: `${o.stocked_products} produk berstok`, link: '/inventory/stock' },
      { key: 'to_deliver', label: 'Pengiriman siap proses', value: o.operations.delivery?.open || 0, format: 'number', link: '/inventory/operations?type=delivery&status=open' },
      { key: 'to_receive', label: 'Penerimaan siap proses', value: o.operations.receipt?.open || 0, format: 'number', link: '/inventory/operations?type=receipt&status=open' },
      { key: 'low_stock', label: 'Stok di bawah minimum', value: o.low_stock, format: 'number', tone: o.low_stock ? 'warning' : 'neutral', link: '/inventory/stock?low=1' },
    ],
    ready: ready.rows,
  };
}

export async function search(session, q) {
  const { rows } = await pool.query(
    `SELECT id, number, operation_type, partner_name, origin FROM inventory.operations
      WHERE organization_id = $1 AND (number ILIKE '%' || $2 || '%' OR partner_name ILIKE '%' || $2 || '%' OR origin ILIKE '%' || $2 || '%')
      ORDER BY created_at DESC LIMIT 8`, [session.organization.id, q]);
  return rows.map((r) => ({ module_key: key, type: TYPES[r.operation_type].label, label: r.number, hint: [r.partner_name, r.origin].filter(Boolean).join(' · '), link: `/inventory/operations/${r.id}` }));
}

export function init() {
  subscribe('sales.order.confirmed', async (client, session, event) => {
    if (!session.modules.has(MODULE) && !(await enabledFor(client, session.organization.id))) return;
    await onSalesOrderConfirmed(client, session, event);
  });
  subscribe('sales.order.cancelled', onSalesOrderCancelled);
  subscribe('procurement.order.confirmed', async (client, session, event) => {
    if (!(await enabledFor(client, session.organization.id))) return;
    await onPurchaseOrderConfirmed(client, session, event);
  });
  subscribe('procurement.order.cancelled', onPurchaseOrderCancelled);
}

export { contract } from './stock.mjs';

/** Inventory reacts for organizations that run it, even if the acting user has no Inventory access. */
async function enabledFor(db, orgId) {
  const { rows } = await db.query(
    `SELECT 1 FROM core.organization_modules om JOIN core.modules m USING (module_key) WHERE om.organization_id = $1 AND om.module_key = 'inventory' AND om.enabled AND m.status = 'available'`, [orgId]);
  return rows.length > 0;
}

export { round4 };

export { analytics } from './analytics.mjs';
