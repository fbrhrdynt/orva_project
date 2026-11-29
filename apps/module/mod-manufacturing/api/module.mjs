// ORVA Manufacturing: work centers, bills of materials, manufacturing orders
// (MO) with component requirements and work orders, production through the
// Inventory contract (components consumed, finished goods received at the
// consumed component cost), make-to-order MOs from confirmed sales orders
// and material requirements.
//
// Access: read = view; create/update = BOMs, MOs, work orders (operators);
// approve = supervisors (work centers, cancel MOs). Products come from the
// Sales catalog contract; stock from the Inventory contract.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, text, decimal, dateValue, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission, can } from '../../../platform/lib/session.mjs';
import { audit, publish, nextNumber, subscribe } from '../../../platform/lib/audit.mjs';
import { baseCurrency } from '../../../platform/lib/settings.mjs';
import { contract as catalog } from '../../mod-sales/api/contract.mjs';
import { contract as inventory } from '../../mod-inventory/api/module.mjs';

export const key = 'manufacturing';
const M = key;
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const today = () => todayIso();
const EPS = 0.00005;

async function logEvent(db, s, orderId, type, summary) {
  await db.query(`INSERT INTO manufacturing.events(order_id, event_type, summary, actor_id) VALUES ($1,$2,$3,$4)`, [orderId, type, String(summary).slice(0, 500), s.user.id]);
}
async function goods(db, orgId, ids) {
  const products = await catalog.getProducts(orgId, [...new Set(ids)], db);
  const map = new Map(products.map((p) => [p.id, p]));
  for (const id of ids) {
    const p = map.get(id);
    if (!p) fail(422, 'Produk tidak ditemukan di katalog.');
    if (p.product_type !== 'goods') fail(422, `${p.name} adalah jasa; BOM hanya untuk barang.`);
  }
  return map;
}

// ----------------------------------------------------------- work centers
async function listWorkcenters(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(
    `SELECT w.*, (SELECT count(*) FROM manufacturing.work_orders x WHERE x.workcenter_id = w.id AND x.status IN ('pending','running','paused')) AS queue,
            (SELECT COALESCE(sum(GREATEST(x.planned_minutes - x.actual_minutes, 0)), 0) FROM manufacturing.work_orders x JOIN manufacturing.orders o ON o.id = x.order_id
              WHERE x.workcenter_id = w.id AND x.status <> 'done' AND o.status IN ('confirmed','in_progress')) AS load_minutes
       FROM manufacturing.workcenters w WHERE w.organization_id = $1 ORDER BY w.active DESC, w.code`, [s.organization.id]);
  return { data: rows };
}
async function saveWorkcenter(req, url, { id }) {
  const s = await requirePermission(req, M, 'approve');
  const b = await readJson(req);
  const v = [text(b.code, { label: 'Kode', max: 20, required: true }).toUpperCase(), text(b.name, { label: 'Nama', max: 120, required: true }),
    decimal(b.cost_per_hour, { label: 'Biaya per jam', min: 0, max: 1e12, places: 2 }), decimal(b.hours_per_day || 8, { label: 'Jam kerja per hari', min: 0.5, max: 24, places: 2 }), b.active !== false];
  if (id) {
    const r = await pool.query(`UPDATE manufacturing.workcenters SET code=$3, name=$4, cost_per_hour=$5, hours_per_day=$6, active=$7 WHERE id=$1 AND organization_id=$2`, [requireUuid(id, 'Work center'), s.organization.id, ...v]);
    if (!r.rowCount) fail(404, 'Work center tidak ditemukan.');
    return { data: { id } };
  }
  const r = await pool.query(`INSERT INTO manufacturing.workcenters(organization_id, code, name, cost_per_hour, hours_per_day, active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [s.organization.id, ...v]);
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}

// ------------------------------------------------------------------ BOMs
async function listBoms(req, url) {
  const s = await requirePermission(req, M, 'read');
  const values = [s.organization.id]; let extra = '';
  const q = (url.searchParams.get('q') || '').trim();
  if (q) { values.push(q); extra += ` AND (b.product_name ILIKE '%' || $2 || '%' OR b.product_sku ILIKE '%' || $2 || '%' OR b.code ILIKE '%' || $2 || '%')`; }
  if (url.searchParams.get('active') !== 'all') extra += ' AND b.active';
  const { rows } = await pool.query(
    `SELECT b.*, (SELECT count(*) FROM manufacturing.bom_lines l WHERE l.bom_id = b.id) AS component_count,
            (SELECT COALESCE(sum(o.minutes), 0) FROM manufacturing.bom_operations o WHERE o.bom_id = b.id) AS minutes
       FROM manufacturing.boms b WHERE b.organization_id = $1 ${extra} ORDER BY b.product_name, b.code LIMIT 300`, values);
  return { data: rows };
}

async function bomCost(db, orgId, bom, lines, ops) {
  const levels = await inventory.stockLevels(orgId, lines.map((l) => l.product_id), db);
  const products = await catalog.getProducts(orgId, lines.map((l) => l.product_id), db);
  const cost = (id) => levels[id]?.average_cost || Number(products.find((p) => p.id === id)?.cost_price) || 0;
  const material = lines.reduce((t, l) => t + Number(l.quantity) * (1 + Number(l.scrap_percent) / 100) * cost(l.product_id), 0);
  const wcs = ops.length ? (await db.query(`SELECT id, cost_per_hour FROM manufacturing.workcenters WHERE id = ANY($1::uuid[])`, [ops.map((o) => o.workcenter_id)])).rows : [];
  const labor = ops.reduce((t, o) => t + Number(o.minutes) / 60 * Number(wcs.find((w) => w.id === o.workcenter_id)?.cost_per_hour || 0), 0);
  const r = (n) => Math.round(n);   // whole rupiah
  return { material: r(material), labor: r(labor), total: r(material + labor), unit: r((material + labor) / Number(bom.quantity)) };
}

async function getBom(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const bom = (await pool.query(`SELECT * FROM manufacturing.boms WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'BOM'), s.organization.id])).rows[0];
  if (!bom) fail(404, 'BOM tidak ditemukan.');
  const [lines, ops] = await Promise.all([
    pool.query(`SELECT * FROM manufacturing.bom_lines WHERE bom_id = $1 ORDER BY sequence`, [id]),
    pool.query(`SELECT o.*, w.name AS workcenter_name, w.code AS workcenter_code FROM manufacturing.bom_operations o JOIN manufacturing.workcenters w ON w.id = o.workcenter_id WHERE o.bom_id = $1 ORDER BY o.sequence`, [id]),
  ]);
  return { data: { ...bom, lines: lines.rows, operations: ops.rows, cost: await bomCost(pool, s.organization.id, bom, lines.rows, ops.rows), currency: await baseCurrency(s.organization.id) } };
}

async function saveBom(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    if (!Array.isArray(b.lines) || !b.lines.length) fail(422, 'BOM wajib memiliki minimal satu komponen.');
    if (b.lines.length > 200 || (b.operations || []).length > 50) fail(422, 'Terlalu banyak baris.');
    const prodMap = await goods(client, s.organization.id, [b.product_id, ...b.lines.map((l) => l.product_id)].map((x) => requireUuid(x, 'Produk')));
    const product = prodMap.get(b.product_id);
    if (b.lines.some((l) => l.product_id === b.product_id)) fail(422, 'Produk jadi tidak boleh menjadi komponennya sendiri.');
    const lines = b.lines.map((l, i) => ({ product: prodMap.get(l.product_id), quantity: decimal(l.quantity, { label: `Qty komponen ${i + 1}`, min: 0.0001, max: 1e9, required: true }), scrap: decimal(l.scrap_percent, { label: `Scrap komponen ${i + 1}`, min: 0, max: 99, places: 2 }) }));
    const ops = [];
    for (const [i, o] of (b.operations || []).entries()) {
      const wc = (await client.query(`SELECT id FROM manufacturing.workcenters WHERE id = $1 AND organization_id = $2 AND active`, [requireUuid(o.workcenter_id, 'Work center'), s.organization.id])).rows[0];
      if (!wc) fail(422, `Work center operasi ${i + 1} tidak ditemukan/aktif.`);
      ops.push({ name: text(o.name, { label: `Nama operasi ${i + 1}`, max: 160, required: true }), workcenter_id: wc.id, minutes: decimal(o.minutes, { label: `Durasi operasi ${i + 1}`, min: 0.1, max: 100000, places: 2, required: true }) });
    }
    const head = [text(b.code, { label: 'Kode BOM', max: 40 }).toUpperCase() || `BOM-${product.sku}`, product.id, product.sku, product.name, product.uom_name || '',
      decimal(b.quantity || 1, { label: 'Qty hasil', min: 0.0001, max: 1e9, required: true }), b.make_to_order === true, b.active !== false, text(b.notes, { label: 'Catatan', max: 5000 })];
    let bomId = id;
    if (id) {
      const r = await client.query(`UPDATE manufacturing.boms SET code=$3, product_id=$4, product_sku=$5, product_name=$6, uom_name=$7, quantity=$8, make_to_order=$9, active=$10, notes=$11, updated_at=now() WHERE id=$1 AND organization_id=$2`,
        [requireUuid(id, 'BOM'), s.organization.id, ...head]);
      if (!r.rowCount) fail(404, 'BOM tidak ditemukan.');
      await client.query(`DELETE FROM manufacturing.bom_lines WHERE bom_id = $1`, [id]);
      await client.query(`DELETE FROM manufacturing.bom_operations WHERE bom_id = $1`, [id]);
    } else {
      bomId = (await client.query(`INSERT INTO manufacturing.boms(organization_id, code, product_id, product_sku, product_name, uom_name, quantity, make_to_order, active, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [s.organization.id, ...head, s.user.id])).rows[0].id;
    }
    let seq = 10;
    for (const l of lines) { await client.query(`INSERT INTO manufacturing.bom_lines(bom_id, sequence, product_id, sku, name, uom_name, quantity, scrap_percent) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [bomId, seq, l.product.id, l.product.sku, l.product.name, l.product.uom_name || '', l.quantity, l.scrap]); seq += 10; }
    seq = 10;
    for (const o of ops) { await client.query(`INSERT INTO manufacturing.bom_operations(bom_id, sequence, name, workcenter_id, minutes) VALUES ($1,$2,$3,$4,$5)`, [bomId, seq, o.name, o.workcenter_id, o.minutes]); seq += 10; }
    await audit(client, s, { action: id ? 'UPDATE' : 'CREATE', resourceType: 'manufacturing.bom', resourceId: bomId, summary: `${id ? 'Updated' : 'Created'} BOM ${head[0]}`, moduleKey: M });
    return { status: id ? 200 : 201, body: { data: { id: bomId } } };
  });
}

async function products(req, url) {
  const s = await requirePermission(req, M, 'read');
  const rows = await catalog.searchProducts(s.organization.id, (url.searchParams.get('q') || '').trim(), 20);
  return { data: rows.filter((p) => p.product_type === 'goods') };
}

// ------------------------------------------------------------------- MOs
const ORDER_SELECT = `SELECT o.*, u.full_name AS responsible_name,
    (SELECT count(*) FROM manufacturing.work_orders w WHERE w.order_id = o.id) AS wo_total,
    (SELECT count(*) FROM manufacturing.work_orders w WHERE w.order_id = o.id AND w.status = 'done') AS wo_done
  FROM manufacturing.orders o LEFT JOIN core.users u ON u.id = o.responsible_id`;

async function listOrders(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id]; const where = ['o.organization_id = $1'];
  const st = url.searchParams.get('status') || 'open';
  if (st === 'open') where.push(`o.status IN ('draft','confirmed','in_progress')`);
  else if (st !== 'all') { values.push(oneOf(st, ['draft', 'confirmed', 'in_progress', 'done', 'cancelled'], 'Status')); where.push(`o.status = $${values.length}`); }
  const q = (url.searchParams.get('q') || '').trim();
  if (q) { values.push(q); where.push(`(o.number ILIKE '%' || $${values.length} || '%' OR o.product_name ILIKE '%' || $${values.length} || '%' OR o.origin ILIKE '%' || $${values.length} || '%')`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM manufacturing.orders o WHERE ${w}`, values),
    pool.query(`${ORDER_SELECT} WHERE ${w} ORDER BY CASE o.status WHEN 'in_progress' THEN 0 WHEN 'confirmed' THEN 1 WHEN 'draft' THEN 2 ELSE 3 END, o.planned_start, o.number LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, Number(count.rows[0].n)) };
}

/** Create an MO (and its components & work orders) from a BOM. */
async function createOrderFromBom(client, s, { bom_id, quantity, planned_start, deadline, origin = '', source_order_id = null, responsible_id = null, location_id = null, notes = '' }) {
  const bom = (await client.query(`SELECT * FROM manufacturing.boms WHERE id = $1 AND organization_id = $2 AND active`, [requireUuid(bom_id, 'BOM'), s.organization.id])).rows[0];
  if (!bom) fail(422, 'BOM tidak ditemukan atau tidak aktif.');
  const factor = Number(quantity) / Number(bom.quantity);
  const number = await nextNumber(client, s.organization.id, 'manufacturing.order', { prefix: 'MO' });
  const o = (await client.query(
    `INSERT INTO manufacturing.orders(organization_id, number, bom_id, product_id, product_sku, product_name, uom_name, quantity, planned_start, deadline, origin, source_order_id, responsible_id, location_id, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
    [s.organization.id, number, bom.id, bom.product_id, bom.product_sku, bom.product_name, bom.uom_name, quantity, planned_start || today(), deadline || null, origin, source_order_id, responsible_id, location_id, notes, s.user.id])).rows[0];
  const lines = (await client.query(`SELECT * FROM manufacturing.bom_lines WHERE bom_id = $1 ORDER BY sequence`, [bom.id])).rows;
  for (const l of lines) {
    await client.query(`INSERT INTO manufacturing.order_components(order_id, sequence, product_id, sku, name, uom_name, quantity_required) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [o.id, l.sequence, l.product_id, l.sku, l.name, l.uom_name, round4(Number(l.quantity) * factor * (1 + Number(l.scrap_percent) / 100))]);
  }
  const ops = (await client.query(`SELECT * FROM manufacturing.bom_operations WHERE bom_id = $1 ORDER BY sequence`, [bom.id])).rows;
  for (const op of ops) {
    await client.query(`INSERT INTO manufacturing.work_orders(order_id, organization_id, sequence, name, workcenter_id, planned_minutes) VALUES ($1,$2,$3,$4,$5,$6)`,
      [o.id, s.organization.id, op.sequence, op.name, op.workcenter_id, round2(Number(op.minutes) * factor)]);
  }
  await logEvent(client, s, o.id, 'created', `MO ${number} dibuat dari ${bom.code}${origin ? ` (${origin})` : ''}`);
  return o;
}

async function createOrder(req) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const quantity = decimal(b.quantity, { label: 'Qty produksi', min: 0.0001, max: 1e9, required: true });
    const o = await createOrderFromBom(client, s, {
      bom_id: b.bom_id, quantity, planned_start: dateValue(b.planned_start, { label: 'Mulai' }), deadline: dateValue(b.deadline, { label: 'Tenggat' }),
      origin: text(b.origin, { label: 'Referensi', max: 120 }), responsible_id: b.responsible_id || s.user.id, location_id: b.location_id || null, notes: text(b.notes, { label: 'Catatan', max: 5000 }),
    });
    return { status: 201, body: { data: { id: o.id, number: o.number } } };
  });
}

async function loadOrder(db, s, id, lock = false) {
  const { rows } = await db.query(`${ORDER_SELECT} WHERE o.id = $1 AND o.organization_id = $2 ${lock ? 'FOR UPDATE OF o' : ''}`, [requireUuid(id, 'MO'), s.organization.id]);
  if (!rows.length) fail(404, 'Perintah produksi tidak ditemukan.');
  return rows[0];
}

async function getOrder(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const o = await loadOrder(pool, s, id);
  const [comps, wos, events, locations] = await Promise.all([
    pool.query(`SELECT * FROM manufacturing.order_components WHERE order_id = $1 ORDER BY sequence`, [id]),
    pool.query(`SELECT w.*, c.name AS workcenter_name, c.code AS workcenter_code, c.cost_per_hour, u.full_name AS operator_name,
                       w.actual_minutes + CASE WHEN w.status = 'running' THEN EXTRACT(EPOCH FROM (now() - w.running_since)) / 60 ELSE 0 END AS live_minutes
                  FROM manufacturing.work_orders w JOIN manufacturing.workcenters c ON c.id = w.workcenter_id LEFT JOIN core.users u ON u.id = w.operator_id WHERE w.order_id = $1 ORDER BY w.sequence`, [id]),
    pool.query(`SELECT e.id, e.event_type, e.summary, e.created_at, u.full_name AS actor_name FROM manufacturing.events e LEFT JOIN core.users u ON u.id = e.actor_id WHERE e.order_id = $1 ORDER BY e.created_at DESC`, [id]),
    inventory.stockLocations(s.organization.id),
  ]);
  const levels = await inventory.stockLevels(s.organization.id, comps.rows.map((c) => c.product_id));
  const components = comps.rows.map((c) => {
    const lv = levels[c.product_id] || { available: 0, on_hand: 0, average_cost: 0 };
    const need = Math.max(0, Number(c.quantity_required) - Number(c.quantity_consumed));
    return { ...c, on_hand: lv.on_hand, available: lv.available, average_cost: lv.average_cost, shortage: o.status === 'done' || o.status === 'cancelled' ? 0 : round4(Math.max(0, need - lv.available)) };
  });
  return {
    data: {
      ...o, components, work_orders: wos.rows.map((w) => ({ ...w, live_minutes: round2(w.live_minutes) })), events: events.rows, locations,
      ready: components.every((c) => c.shortage <= EPS), est_material: Math.round(components.reduce((t, c) => t + Number(c.quantity_required) * c.average_cost, 0)),
      est_labor: Math.round(wos.rows.reduce((t, w) => t + Number(w.planned_minutes) / 60 * Number(w.cost_per_hour), 0)),
      currency: await baseCurrency(s.organization.id), can_supervise: can(s, M, 'approve'),
    },
  };
}

async function orderAction(req, url, { id, action }) {
  const s = await requirePermission(req, M, action === 'cancel' ? 'approve' : 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const o = await loadOrder(client, s, id, true);
    const set = async (fields, summary) => {
      const cols = Object.keys(fields);
      await client.query(`UPDATE manufacturing.orders SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...cols.map((c) => fields[c])]);
      await logEvent(client, s, id, action, summary);
    };
    switch (action) {
      case 'confirm': {
        if (o.status !== 'draft') fail(409, 'Hanya MO draft yang dapat dikonfirmasi.');
        await set({ status: 'confirmed' }, 'MO dikonfirmasi; bahan direncanakan');
        return { data: { id } };
      }
      case 'start': {
        if (!['confirmed'].includes(o.status)) fail(409, 'MO harus dikonfirmasi sebelum dimulai.');
        await set({ status: 'in_progress', started_at: new Date() }, 'Produksi dimulai');
        return { data: { id } };
      }
      case 'produce': {
        if (!['confirmed', 'in_progress'].includes(o.status)) fail(409, 'Hanya MO terkonfirmasi/berjalan yang dapat diselesaikan.');
        const qty = decimal(b.quantity ?? o.quantity, { label: 'Qty dihasilkan', min: 0.0001, max: 1e9, required: true });
        if (qty > Number(o.quantity) * 1.5) fail(422, 'Qty dihasilkan jauh melebihi rencana (maks. 150%).');
        const comps = (await client.query(`SELECT * FROM manufacturing.order_components WHERE order_id = $1 ORDER BY sequence FOR UPDATE`, [id])).rows;
        const consumed = comps.map((c) => {
          const given = b.consumed?.[c.id];
          const q = given !== undefined ? decimal(given, { label: `Qty ${c.name}`, min: 0, max: 1e9 }) : round4(Number(c.quantity_required) * qty / Number(o.quantity));
          return { ...c, q };
        });
        // Work orders still running are closed with their elapsed time.
        await client.query(`UPDATE manufacturing.work_orders SET actual_minutes = actual_minutes + CASE WHEN status = 'running' THEN EXTRACT(EPOCH FROM (now() - running_since)) / 60 ELSE 0 END,
                              status = 'done', finished_at = COALESCE(finished_at, now()), running_since = NULL WHERE order_id = $1 AND status <> 'done'`, [id]);
        const res = await inventory.recordProduction(client, s, {
          reference: `${o.number} · ${o.product_name}`, document_id: id, location_id: o.location_id,
          consume: consumed.map((c) => ({ product_id: c.product_id, quantity: c.q })), produce: { product_id: o.product_id, quantity: qty },
        });
        for (const c of consumed) await client.query(`UPDATE manufacturing.order_components SET quantity_consumed = $2 WHERE id = $1`, [c.id, c.q]);
        const labor = (await client.query(`SELECT COALESCE(sum(w.actual_minutes / 60 * c.cost_per_hour), 0) AS v FROM manufacturing.work_orders w JOIN manufacturing.workcenters c ON c.id = w.workcenter_id WHERE w.order_id = $1`, [id])).rows[0].v;
        await set({ status: 'done', quantity_produced: qty, done_at: new Date(), started_at: o.started_at || new Date(), component_cost: res.component_cost, labor_cost: Math.round(labor),
          inventory_consumption_id: res.consumption_id, inventory_output_id: res.output_id, inventory_reference: [res.consumption_number, res.output_number].filter(Boolean).join(' · ') },
        `Produksi selesai: ${qty} ${o.uom_name} ${o.product_name}; stok via ${[res.consumption_number, res.output_number].filter(Boolean).join(' & ')}`);
        await publish(client, s, 'manufacturing.order.done', { order_id: id, number: o.number, product_id: o.product_id, quantity: qty, component_cost: res.component_cost, labor_cost: round2(labor), source_order_id: o.source_order_id, link: `/manufacturing/orders/${id}` });
        return { data: { id, ...res } };
      }
      case 'cancel': {
        if (!['draft', 'confirmed', 'in_progress'].includes(o.status)) fail(409, 'MO sudah selesai atau dibatalkan.');
        await set({ status: 'cancelled', status_reason: text(b.reason, { label: 'Alasan', max: 500, required: true }) }, `MO dibatalkan: ${b.reason}`);
        return { data: { id } };
      }
      default: fail(404, 'Aksi tidak dikenal.');
    }
  });
}

/** Work order timer: start / pause / finish (operators). */
async function workOrderAction(req, url, { id, action }) {
  const s = await requirePermission(req, M, 'update');
  return tx(async (client) => {
    const w = (await client.query(`SELECT w.*, o.status AS order_status, o.id AS mo_id, o.number FROM manufacturing.work_orders w JOIN manufacturing.orders o ON o.id = w.order_id WHERE w.id = $1 AND w.organization_id = $2 FOR UPDATE OF w`, [requireUuid(id, 'Work order'), s.organization.id])).rows[0];
    if (!w) fail(404, 'Work order tidak ditemukan.');
    if (!['confirmed', 'in_progress'].includes(w.order_status)) fail(409, 'MO harus dikonfirmasi dulu.');
    const elapsed = `actual_minutes + CASE WHEN status = 'running' THEN EXTRACT(EPOCH FROM (now() - running_since)) / 60 ELSE 0 END`;
    if (action === 'start') {
      if (!['pending', 'paused'].includes(w.status)) fail(409, 'Work order sudah berjalan/selesai.');
      await client.query(`UPDATE manufacturing.work_orders SET status = 'running', running_since = now(), started_at = COALESCE(started_at, now()), operator_id = $2 WHERE id = $1`, [id, s.user.id]);
      if (w.order_status === 'confirmed') await client.query(`UPDATE manufacturing.orders SET status = 'in_progress', started_at = now(), updated_at = now() WHERE id = $1`, [w.mo_id]);
      await logEvent(client, s, w.mo_id, 'wo_start', `${w.name} dimulai`);
    } else if (action === 'pause') {
      if (w.status !== 'running') fail(409, 'Work order tidak sedang berjalan.');
      await client.query(`UPDATE manufacturing.work_orders SET actual_minutes = ${elapsed}, status = 'paused', running_since = NULL WHERE id = $1`, [id]);
    } else if (action === 'finish') {
      if (w.status === 'done') fail(409, 'Work order sudah selesai.');
      await client.query(`UPDATE manufacturing.work_orders SET actual_minutes = ${elapsed}, status = 'done', running_since = NULL, finished_at = now(), operator_id = COALESCE(operator_id, $2) WHERE id = $1`, [id, s.user.id]);
      await logEvent(client, s, w.mo_id, 'wo_done', `${w.name} selesai`);
    } else fail(404, 'Aksi tidak dikenal.');
    return { data: { id } };
  });
}

// --------------------------------------------- planning & material needs
async function requirements(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(
    `SELECT c.product_id, c.sku, c.name, c.uom_name, sum(GREATEST(c.quantity_required - c.quantity_consumed, 0)) AS needed, count(DISTINCT o.id) AS orders,
            string_agg(DISTINCT o.number, ', ') AS order_numbers, min(o.planned_start) AS first_needed
       FROM manufacturing.order_components c JOIN manufacturing.orders o ON o.id = c.order_id
      WHERE o.organization_id = $1 AND o.status IN ('draft','confirmed','in_progress') GROUP BY 1, 2, 3, 4 ORDER BY min(o.planned_start), 3`, [s.organization.id]);
  const levels = await inventory.stockLevels(s.organization.id, rows.map((r) => r.product_id));
  return {
    data: rows.map((r) => { const lv = levels[r.product_id] || { available: 0, incoming: 0 }; const shortage = round4(Math.max(0, Number(r.needed) - lv.available - lv.incoming)); return { ...r, needed: Number(r.needed), available: lv.available, incoming: lv.incoming, shortage }; }),
  };
}
async function workQueue(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(
    `SELECT w.*, c.name AS workcenter_name, c.code AS workcenter_code, o.number, o.product_name, o.quantity, o.uom_name, o.planned_start, o.deadline, u.full_name AS operator_name,
            w.actual_minutes + CASE WHEN w.status = 'running' THEN EXTRACT(EPOCH FROM (now() - w.running_since)) / 60 ELSE 0 END AS live_minutes
       FROM manufacturing.work_orders w JOIN manufacturing.workcenters c ON c.id = w.workcenter_id JOIN manufacturing.orders o ON o.id = w.order_id LEFT JOIN core.users u ON u.id = w.operator_id
      WHERE w.organization_id = $1 AND w.status <> 'done' AND o.status IN ('confirmed','in_progress') ORDER BY c.code, o.planned_start, w.sequence`, [s.organization.id]);
  return { data: rows.map((r) => ({ ...r, live_minutes: round2(r.live_minutes) })) };
}

async function computeOverview(s) {
  const org = s.organization.id;
  const { rows } = await pool.query(
    `SELECT count(*) FILTER (WHERE status = 'draft') AS draft, count(*) FILTER (WHERE status = 'confirmed') AS confirmed, count(*) FILTER (WHERE status = 'in_progress') AS in_progress,
            count(*) FILTER (WHERE status IN ('draft','confirmed','in_progress') AND deadline < CURRENT_DATE) AS late,
            count(*) FILTER (WHERE status = 'done' AND done_at >= date_trunc('month', now())) AS done_month,
            COALESCE(sum(component_cost + labor_cost) FILTER (WHERE status = 'done' AND done_at >= date_trunc('month', now())), 0) AS cost_month
       FROM manufacturing.orders WHERE organization_id = $1`, [org]);
  const top = await pool.query(`SELECT product_name, sum(quantity_produced) AS qty, max(uom_name) AS uom FROM manufacturing.orders WHERE organization_id = $1 AND status = 'done' AND done_at >= now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC LIMIT 6`, [org]);
  return { ...rows[0], top_products: top.rows, currency: await baseCurrency(org) };
}
async function overview(req) {
  const s = await requirePermission(req, M, 'read');
  const o = await computeOverview(s);
  const req2 = await requirements(req);
  return { data: { ...o, shortages: req2.data.filter((r) => r.shortage > EPS) } };
}

const match = createRouter('/api/manufacturing', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM manufacturing.orders LIMIT 1'); return { status: 'ok', module: 'manufacturing' }; }],
  ['GET', '/overview', overview],
  ['GET', '/products', products],
  ['GET', '/workcenters', listWorkcenters],
  ['POST', '/workcenters', (req, url) => saveWorkcenter(req, url, {})],
  ['PUT', '/workcenters/:id', saveWorkcenter],
  ['GET', '/boms', listBoms],
  ['POST', '/boms', (req, url) => saveBom(req, url, {})],
  ['GET', '/boms/:id', getBom],
  ['PUT', '/boms/:id', saveBom],
  ['GET', '/orders', listOrders],
  ['POST', '/orders', createOrder],
  ['GET', '/orders/:id', getOrder],
  ['POST', '/orders/:id/actions/:action', orderAction],
  ['POST', '/work-orders/:id/:action', workOrderAction],
  ['GET', '/requirements', requirements],
  ['GET', '/work-queue', workQueue],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/manufacturing/')) return false;
  return dispatch(match, req, res, pathname, 'Manufacturing');
}

export async function summary(session) {
  const o = await computeOverview(session);
  return {
    title: 'Manufacturing', currency: o.currency,
    kpis: [
      { key: 'progress', label: 'MO berjalan', value: Number(o.in_progress), format: 'number', hint: `${o.confirmed} siap · ${o.draft} draft`, link: '/manufacturing/orders' },
      { key: 'late', label: 'MO terlambat', value: Number(o.late), format: 'number', tone: Number(o.late) ? 'warning' : 'neutral', link: '/manufacturing/orders' },
      { key: 'done', label: 'Selesai bulan ini', value: Number(o.done_month), format: 'number', link: '/manufacturing/orders?status=done' },
    ],
  };
}

export async function search(session, q) {
  const { rows } = await pool.query(`SELECT id, number, product_name, status FROM manufacturing.orders WHERE organization_id = $1 AND (number ILIKE '%' || $2 || '%' OR product_name ILIKE '%' || $2 || '%') ORDER BY created_at DESC LIMIT 6`, [session.organization.id, q]);
  return rows.map((r) => ({ module_key: key, type: 'Perintah produksi', label: `${r.number} · ${r.product_name}`, hint: r.status, link: `/manufacturing/orders/${r.id}` }));
}

// ------------------------------------------------------- event subscribers
export function init() {
  // Make-to-order: a confirmed sales order creates draft MOs for products with a make-to-order BOM.
  subscribe('sales.order.confirmed', async (client, session, event) => {
    const p = event.payload;
    const enabled = await client.query(`SELECT 1 FROM core.organization_modules WHERE organization_id = $1 AND module_key = 'manufacturing' AND enabled`, [session.organization.id]);
    if (!enabled.rowCount) return;
    for (const l of p.lines || []) {
      if (!l.product_id) continue;
      const bom = (await client.query(`SELECT id FROM manufacturing.boms WHERE organization_id = $1 AND product_id = $2 AND active AND make_to_order ORDER BY created_at LIMIT 1`, [session.organization.id, l.product_id])).rows[0];
      if (!bom) continue;
      await createOrderFromBom(client, session, { bom_id: bom.id, quantity: Number(l.quantity), planned_start: today(), deadline: p.commitment_date || null, origin: p.number, source_order_id: p.order_id || null, responsible_id: session.user.id });
    }
  });
}

export { analytics } from './analytics.mjs';
