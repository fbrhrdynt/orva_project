// Inventory core: default locations, stock quantities, operations, validation
// (stock moves + moving-average valuation) and the Sales integration.
import { pool } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { fail, isUuid } from '../../../platform/lib/http.mjs';
import { nextNumber, publish } from '../../../platform/lib/audit.mjs';
import { contract as catalog } from '../../mod-sales/api/contract.mjs';

export const MODULE = 'inventory';
const EPS = 0.00005;
export const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

export const TYPES = {
  receipt: { label: 'Penerimaan', prefix: 'IN', key: 'inventory.receipt' },
  delivery: { label: 'Pengiriman', prefix: 'OUT', key: 'inventory.delivery' },
  internal: { label: 'Transfer internal', prefix: 'INT', key: 'inventory.internal' },
  adjustment: { label: 'Stock opname', prefix: 'ADJ', key: 'inventory.adjustment' },
  production: { label: 'Produksi', prefix: 'MFG', key: 'inventory.production' },
};

// ------------------------------------------------------------ defaults
/** Create the main warehouse, its stock location and the virtual locations once per organization. */
export async function ensureDefaults(db, orgId) {
  const existing = await db.query(`SELECT 1 FROM inventory.locations WHERE organization_id = $1 AND location_type = 'adjustment' LIMIT 1`, [orgId]);
  if (existing.rowCount) return;
  const wh = await db.query(
    `INSERT INTO inventory.warehouses(organization_id, code, name) VALUES ($1, 'WH', 'Gudang Utama')
     ON CONFLICT (organization_id, code) DO UPDATE SET code = EXCLUDED.code RETURNING id`, [orgId]);
  await db.query(
    `INSERT INTO inventory.locations(organization_id, warehouse_id, code, name, location_type, is_default) VALUES
       ($1, $2, 'WH/Stock', 'Gudang Utama / Stok', 'internal', true),
       ($1, NULL, 'Partner/Supplier', 'Supplier', 'supplier', true),
       ($1, NULL, 'Partner/Customer', 'Customer', 'customer', true),
       ($1, NULL, 'Virtual/Adjustment', 'Penyesuaian stok', 'adjustment', true)
     ON CONFLICT (organization_id, code) DO NOTHING`, [orgId, wh.rows[0].id]);
}

export async function defaultLocation(db, orgId, type) {
  await ensureDefaults(db, orgId);
  const { rows } = await db.query(
    `SELECT id FROM inventory.locations WHERE organization_id = $1 AND location_type = $2 AND active
      ORDER BY is_default DESC, created_at LIMIT 1`, [orgId, type]);
  return rows[0]?.id;
}

export async function getLocation(db, orgId, id, label = 'Lokasi') {
  if (!isUuid(id)) fail(422, `${label} tidak valid.`);
  const { rows } = await db.query(`SELECT id, code, name, location_type, warehouse_id, active FROM inventory.locations WHERE id = $1 AND organization_id = $2`, [id, orgId]);
  if (!rows.length) fail(422, `${label} tidak ditemukan.`);
  return rows[0];
}

/** Default source/destination for each operation type. */
export async function defaultRoute(db, orgId, type) {
  const stock = await defaultLocation(db, orgId, 'internal');
  if (type === 'receipt') return { source: await defaultLocation(db, orgId, 'supplier'), destination: stock };
  if (type === 'delivery') return { source: stock, destination: await defaultLocation(db, orgId, 'customer') };
  if (type === 'adjustment') return { source: await defaultLocation(db, orgId, 'adjustment'), destination: stock };
  return { source: stock, destination: stock };
}

/** Validate the source/destination location types for an operation type. */
export function assertRoute(type, src, dst) {
  const ok = {
    receipt: src.location_type === 'supplier' && dst.location_type === 'internal',
    delivery: src.location_type === 'internal' && dst.location_type === 'customer',
    internal: src.location_type === 'internal' && dst.location_type === 'internal' && src.id !== dst.id,
    adjustment: src.location_type === 'adjustment' && dst.location_type === 'internal',
    production: (src.location_type === 'internal' && dst.location_type === 'production') || (src.location_type === 'production' && dst.location_type === 'internal'),
  }[type];
  if (!ok) {
    const msg = {
      receipt: 'Penerimaan harus dari lokasi Supplier ke lokasi gudang.',
      delivery: 'Pengiriman harus dari lokasi gudang ke lokasi Customer.',
      internal: 'Transfer internal harus antar dua lokasi gudang yang berbeda.',
      adjustment: 'Stock opname dilakukan pada satu lokasi gudang.',
      production: 'Produksi memindahkan barang antara lokasi gudang dan lokasi produksi.',
    }[type];
    fail(422, msg);
  }
}

// ------------------------------------------------------------- products
/** Resolve catalog products (goods only) and keep the inventory snapshot row up to date. */
export async function resolveProducts(db, orgId, ids) {
  const unique = [...new Set(ids)];
  if (unique.some((id) => !isUuid(id))) fail(422, 'Produk tidak valid.');
  const products = await catalog.getProducts(orgId, unique, db);
  const map = new Map(products.map((p) => [p.id, p]));
  for (const id of unique) {
    const p = map.get(id);
    if (!p) fail(422, 'Produk tidak ditemukan di katalog.');
    if (p.product_type !== 'goods') fail(422, `${p.name} adalah jasa dan tidak memiliki stok.`);
    await db.query(
      `INSERT INTO inventory.product_stock(organization_id, product_id, sku, name, uom_name, average_cost)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (organization_id, product_id) DO UPDATE SET sku = EXCLUDED.sku, name = EXCLUDED.name, uom_name = EXCLUDED.uom_name, updated_at = now()`,
      [orgId, p.id, p.sku, p.name, p.uom_name, Number(p.cost_price) || 0]);
  }
  return map;
}

/** On hand / reserved / incoming per product (optionally limited to a warehouse). */
export async function stockLevels(db, orgId, productIds, warehouseId = null) {
  if (!productIds.length) return new Map();
  const whFilter = warehouseId ? 'AND l.warehouse_id = $3' : '';
  const params = warehouseId ? [orgId, productIds, warehouseId] : [orgId, productIds];
  const [onhand, pending, meta] = await Promise.all([
    db.query(`SELECT q.product_id, sum(q.quantity) AS qty FROM inventory.quants q JOIN inventory.locations l ON l.id = q.location_id
               WHERE q.organization_id = $1 AND q.product_id = ANY($2::uuid[]) ${whFilter} GROUP BY 1`, params),
    db.query(`SELECT ol.product_id, o.operation_type, sum(GREATEST(ol.quantity - ol.quantity_done, 0)) AS qty
                FROM inventory.operation_lines ol JOIN inventory.operations o ON o.id = ol.operation_id
                JOIN inventory.locations l ON l.id = CASE WHEN o.operation_type = 'receipt' THEN o.destination_location_id ELSE o.source_location_id END
               WHERE o.organization_id = $1 AND ol.product_id = ANY($2::uuid[]) AND o.status = 'ready' AND o.operation_type IN ('receipt','delivery') ${whFilter}
               GROUP BY 1, 2`, params),
    db.query(`SELECT product_id, average_cost, min_quantity, max_quantity FROM inventory.product_stock WHERE organization_id = $1 AND product_id = ANY($2::uuid[])`, [orgId, productIds]),
  ]);
  const out = new Map(productIds.map((id) => [id, { on_hand: 0, reserved: 0, incoming: 0, average_cost: 0, min_quantity: 0, max_quantity: 0 }]));
  for (const r of onhand.rows) out.get(r.product_id).on_hand = Number(r.qty);
  for (const r of pending.rows) out.get(r.product_id)[r.operation_type === 'delivery' ? 'reserved' : 'incoming'] = Number(r.qty);
  for (const r of meta.rows) Object.assign(out.get(r.product_id), { average_cost: Number(r.average_cost), min_quantity: Number(r.min_quantity), max_quantity: Number(r.max_quantity) });
  for (const v of out.values()) {
    v.available = round4(v.on_hand - v.reserved);
    v.forecast = round4(v.on_hand - v.reserved + v.incoming);
    v.value = round2(v.on_hand * v.average_cost);
    v.low = v.min_quantity > 0 && v.forecast < v.min_quantity;
    v.suggested_order = v.low ? round4(Math.max(v.max_quantity || v.min_quantity, v.min_quantity) - v.forecast) : 0;
  }
  return out;
}

// ----------------------------------------------------------- operations
export async function logOpEvent(db, session, operationId, eventType, summary) {
  await db.query(`INSERT INTO inventory.operation_events(organization_id, operation_id, event_type, summary, actor_id) VALUES ($1, $2, $3, $4, $5)`,
    [session.organization.id, operationId, eventType, String(summary).slice(0, 500), session.user.id]);
}

export async function insertOperation(db, session, op, lines) {
  const t = TYPES[op.operation_type];
  const number = await nextNumber(db, session.organization.id, t.key, { prefix: t.prefix });
  const { rows } = await db.query(
    `INSERT INTO inventory.operations(organization_id, number, operation_type, status, source_location_id, destination_location_id, partner_id, partner_name,
       origin, source_module, source_document_id, backorder_of, scheduled_date, notes, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15) RETURNING *`,
    [session.organization.id, number, op.operation_type, op.status || 'draft', op.source_location_id, op.destination_location_id, op.partner_id || null,
      op.partner_name || '', op.origin || '', op.source_module || null, op.source_document_id || null, op.backorder_of || null,
      op.scheduled_date || todayIso(), op.notes || '', session.user.id]);
  await replaceOperationLines(db, rows[0].id, lines);
  return rows[0];
}

export async function replaceOperationLines(db, operationId, lines) {
  await db.query(`DELETE FROM inventory.operation_lines WHERE operation_id = $1`, [operationId]);
  let seq = 10;
  for (const l of lines) {
    await db.query(
      `INSERT INTO inventory.operation_lines(operation_id, sequence, product_id, sku, name, uom_name, quantity, quantity_done, unit_cost, source_line_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [operationId, seq, l.product_id, l.sku, l.name, l.uom_name || '', l.quantity, l.quantity_done || 0, l.unit_cost || 0, l.source_line_id || null]);
    seq += 10;
  }
}

async function moveQuant(db, orgId, productId, locationId, delta, label) {
  const { rows } = await db.query(
    `SELECT quantity FROM inventory.quants WHERE organization_id = $1 AND product_id = $2 AND location_id = $3 FOR UPDATE`, [orgId, productId, locationId]);
  const current = rows.length ? Number(rows[0].quantity) : 0;
  const next = round4(current + delta);
  if (next < -EPS) fail(409, `Stok ${label} tidak cukup: tersedia ${current}, dibutuhkan ${-delta}.`);
  await db.query(
    `INSERT INTO inventory.quants(organization_id, product_id, location_id, quantity) VALUES ($1, $2, $3, $4)
     ON CONFLICT (organization_id, product_id, location_id) DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = now()`,
    [orgId, productId, locationId, Math.max(0, next)]);
  return current;
}

async function totalOnHand(db, orgId, productId) {
  const { rows } = await db.query(
    `SELECT COALESCE(sum(q.quantity), 0) AS qty FROM inventory.quants q JOIN inventory.locations l ON l.id = q.location_id
      WHERE q.organization_id = $1 AND q.product_id = $2 AND l.location_type = 'internal'`, [orgId, productId]);
  return Number(rows[0].qty);
}

/**
 * Validate (complete) an operation. `done` maps line id → quantity done
 * (defaults to the demand). Creates stock moves, updates quants and
 * average cost, creates a backorder for remaining demand and publishes
 * inventory.<type>.done.
 */
export async function validateOperation(db, session, op, done = {}, { backorder = true } = {}) {
  const orgId = session.organization.id;
  if (!['draft', 'ready'].includes(op.status)) fail(409, 'Operasi ini sudah selesai atau dibatalkan.');
  const [src, dst] = await Promise.all([getLocation(db, orgId, op.source_location_id), getLocation(db, orgId, op.destination_location_id)]);
  assertRoute(op.operation_type, src, dst);
  const lines = (await db.query(`SELECT * FROM inventory.operation_lines WHERE operation_id = $1 ORDER BY sequence`, [op.id])).rows;
  if (!lines.length) fail(422, 'Operasi tidak memiliki baris produk.');
  await resolveProducts(db, orgId, lines.map((l) => l.product_id));

  const remaining = [];
  const doneLines = [];
  const valueMoves = [];
  let moved = 0;
  for (const l of lines) {
    const demand = Number(l.quantity);
    if (op.operation_type === 'adjustment') {
      // Stock count: the line quantity is the counted quantity at the destination location.
      const current = await moveQuant(db, orgId, l.product_id, dst.id, 0, `${l.name} di ${dst.code}`);
      const diff = round4(demand - current);
      await db.query(`UPDATE inventory.operation_lines SET theoretical_quantity = $2, quantity_done = $3 WHERE id = $1`, [l.id, current, demand]);
      if (Math.abs(diff) < EPS) continue;
      const cost = await avgCost(db, orgId, l.product_id, l.unit_cost);
      if (diff > 0) await moveQuant(db, orgId, l.product_id, dst.id, diff, `${l.name} di ${dst.code}`);
      else await moveQuant(db, orgId, l.product_id, dst.id, diff, `${l.name} di ${dst.code}`);
      await insertMove(db, session, op, l, diff > 0 ? src.id : dst.id, diff > 0 ? dst.id : src.id, Math.abs(diff), cost);
      valueMoves.push({ product_id: l.product_id, sku: l.sku, quantity: Math.abs(diff), direction: diff > 0 ? 'in' : 'out', value: round2(Math.abs(diff) * cost) });
      moved++;
      continue;
    }
    const qty = done[l.id] !== undefined ? round4(done[l.id]) : demand;
    if (!(qty >= 0)) fail(422, `Qty selesai untuk ${l.name} tidak valid.`);
    if (qty > demand + EPS && op.operation_type !== 'receipt') fail(422, `Qty ${l.name} melebihi permintaan (${demand}).`);
    await db.query(`UPDATE inventory.operation_lines SET quantity_done = $2 WHERE id = $1`, [l.id, qty]);
    if (qty < demand - EPS) remaining.push({ ...l, quantity: round4(demand - qty), quantity_done: 0 });
    if (qty <= EPS) continue;

    let cost;
    if (op.operation_type === 'receipt' || (op.operation_type === 'production' && src.location_type === 'production')) {
      cost = Number(l.unit_cost) || await avgCost(db, orgId, l.product_id, 0);
      const before = await totalOnHand(db, orgId, l.product_id);
      const avg = await avgCost(db, orgId, l.product_id, 0);
      const newAvg = before + qty > 0 ? (before * avg + qty * cost) / (before + qty) : cost;
      await db.query(`UPDATE inventory.product_stock SET average_cost = $3, updated_at = now() WHERE organization_id = $1 AND product_id = $2`, [orgId, l.product_id, round4(newAvg)]);
    } else {
      cost = await avgCost(db, orgId, l.product_id, 0);
    }
    if (src.location_type === 'internal') await moveQuant(db, orgId, l.product_id, src.id, -qty, `${l.name} di ${src.code}`);
    if (dst.location_type === 'internal') await moveQuant(db, orgId, l.product_id, dst.id, qty, `${l.name} di ${dst.code}`);
    await insertMove(db, session, op, l, src.id, dst.id, qty, cost);
    doneLines.push({ source_line_id: l.source_line_id, product_id: l.product_id, quantity: qty, value: round2(qty * cost) });
    moved++;
  }
  if (!moved && op.operation_type !== 'adjustment') fail(422, 'Isi minimal satu qty selesai.');

  await db.query(`UPDATE inventory.operations SET status = 'done', done_at = now(), done_by = $2, updated_by = $2, updated_at = now() WHERE id = $1`, [op.id, session.user.id]);
  await logOpEvent(db, session, op.id, 'done', `${TYPES[op.operation_type].label} ${op.number} divalidasi`);

  let back = null;
  if (remaining.length && backorder) {
    back = await insertOperation(db, session, { ...op, status: 'ready', backorder_of: op.id, scheduled_date: op.scheduled_date }, remaining);
    await logOpEvent(db, session, back.id, 'created', `Backorder dari ${op.number}`);
    await logOpEvent(db, session, op.id, 'backorder', `Sisa qty dipindahkan ke backorder ${back.number}`);
  }
  await publish(db, session, `inventory.${op.operation_type}.done`, {
    operation_id: op.id, number: op.number, source_module: op.source_module, source_document_id: op.source_document_id, origin: op.origin,
    lines: doneLines, backorder_id: back?.id || null, link: `/inventory/operations/${op.id}`,
    operation_type: op.operation_type, partner_name: op.partner_name, done_date: todayIso(),
    // Valuation for accounting: receipts/deliveries use the line values, stock counts the in/out differences.
    total_value: round2(op.operation_type === 'adjustment' ? 0 : doneLines.reduce((a, l) => a + l.value, 0)),
    adjustments: valueMoves,
  });
  return { backorder: back };
}

async function avgCost(db, orgId, productId, fallback) {
  const { rows } = await db.query(`SELECT average_cost FROM inventory.product_stock WHERE organization_id = $1 AND product_id = $2`, [orgId, productId]);
  return Number(rows[0]?.average_cost) || Number(fallback) || 0;
}

async function insertMove(db, session, op, line, from, to, qty, cost) {
  await db.query(
    `INSERT INTO inventory.stock_moves(organization_id, operation_id, product_id, sku, name, from_location_id, to_location_id, quantity, unit_cost, value, reference, actor_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [session.organization.id, op.id, line.product_id, line.sku, line.name, from, to, qty, round4(cost), round2(qty * cost), op.origin ? `${op.number} · ${op.origin}` : op.number, session.user.id]);
}

// ---------------------------------------------------- Sales integration
/** sales.order.confirmed → a ready Delivery Order for the stockable lines. */
export async function onSalesOrderConfirmed(db, session, event) {
  const p = event.payload;
  const goodsIds = (p.lines || []).map((l) => l.product_id).filter(Boolean);
  if (!goodsIds.length) return;
  const products = await catalog.getProducts(session.organization.id, goodsIds, db);
  const goods = new Map(products.filter((x) => x.product_type === 'goods').map((x) => [x.id, x]));
  const lines = p.lines.filter((l) => goods.has(l.product_id)).map((l) => {
    const prod = goods.get(l.product_id);
    return { product_id: l.product_id, sku: prod.sku, name: prod.name, uom_name: l.uom_name || prod.uom_name, quantity: l.quantity, source_line_id: l.order_line_id };
  });
  if (!lines.length) return;
  await resolveProducts(db, session.organization.id, lines.map((l) => l.product_id));
  const route = await defaultRoute(db, session.organization.id, 'delivery');
  const op = await insertOperation(db, session, {
    operation_type: 'delivery', status: 'ready', source_location_id: route.source, destination_location_id: route.destination,
    partner_id: p.customer_id, partner_name: p.customer_name || '', origin: p.number, source_module: 'sales', source_document_id: p.order_id,
    scheduled_date: p.commitment_date || p.order_date,
  }, lines);
  await logOpEvent(db, session, op.id, 'created', `Delivery Order dibuat otomatis dari Sales Order ${p.number}`);
}

/** sales.order.cancelled → cancel open deliveries of that order. */
export async function onSalesOrderCancelled(db, session, event) {
  const { rows } = await db.query(
    `UPDATE inventory.operations SET status = 'cancelled', status_reason = $3, updated_at = now()
      WHERE organization_id = $1 AND source_module = 'sales' AND source_document_id = $2 AND status IN ('draft','ready') RETURNING id`,
    [session.organization.id, event.payload.order_id, `Sales Order ${event.payload.number} dibatalkan`]);
  for (const r of rows) await logOpEvent(db, session, r.id, 'cancelled', `Dibatalkan karena Sales Order ${event.payload.number} dibatalkan`);
}

/** procurement.order.confirmed → a ready Receipt for the stockable lines, at the purchase price. */
export async function onPurchaseOrderConfirmed(db, session, event) {
  const p = event.payload;
  const ids = (p.lines || []).map((l) => l.product_id).filter(Boolean);
  if (!ids.length) return;
  const products = await catalog.getProducts(session.organization.id, ids, db);
  const goods = new Map(products.filter((x) => x.product_type === 'goods').map((x) => [x.id, x]));
  const lines = p.lines.filter((l) => goods.has(l.product_id)).map((l) => {
    const prod = goods.get(l.product_id);
    return { product_id: l.product_id, sku: prod.sku, name: prod.name, uom_name: l.uom_name || prod.uom_name, quantity: l.quantity, unit_cost: l.unit_cost, source_line_id: l.order_line_id };
  });
  if (!lines.length) return;
  await resolveProducts(db, session.organization.id, lines.map((l) => l.product_id));
  const route = await defaultRoute(db, session.organization.id, 'receipt');
  const op = await insertOperation(db, session, {
    operation_type: 'receipt', status: 'ready', source_location_id: route.source, destination_location_id: route.destination,
    partner_id: p.supplier_id, partner_name: p.supplier_name || '', origin: p.number, source_module: 'procurement', source_document_id: p.order_id,
    scheduled_date: p.expected_date || p.order_date,
  }, lines);
  await logOpEvent(db, session, op.id, 'created', `Penerimaan dibuat otomatis dari Purchase Order ${p.number}`);
}

/** procurement.order.cancelled / reset → cancel open receipts of that order. */
export async function onPurchaseOrderCancelled(db, session, event) {
  const { rows } = await db.query(
    `UPDATE inventory.operations SET status = 'cancelled', status_reason = $3, updated_at = now()
      WHERE organization_id = $1 AND source_module = 'procurement' AND source_document_id = $2 AND status IN ('draft','ready') RETURNING id`,
    [session.organization.id, event.payload.order_id, event.payload.reason || `Purchase Order ${event.payload.number} dibatalkan`]);
  for (const r of rows) await logOpEvent(db, session, r.id, 'cancelled', event.payload.reason || `Dibatalkan karena Purchase Order ${event.payload.number} dibatalkan`);
}

/** Contract for other modules: products whose forecast is below the reorder minimum. */
/** Virtual production location (created on first use). */
async function productionLocation(db, orgId) {
  await ensureDefaults(db, orgId);
  await db.query(`INSERT INTO inventory.locations(organization_id, warehouse_id, code, name, location_type, is_default) VALUES ($1, NULL, 'Virtual/Production', 'Produksi', 'production', true) ON CONFLICT (organization_id, code) DO NOTHING`, [orgId]);
  return defaultLocation(db, orgId, 'production');
}

export const contract = {
  /** Stock figures per product (on hand, reserved, incoming, available, average cost) for other modules. */
  async stockLevels(orgId, productIds, db = pool) {
    const m = await stockLevels(db, orgId, productIds);
    return Object.fromEntries([...m.entries()].map(([k, v]) => [k, { on_hand: v.on_hand, available: v.available, incoming: v.incoming, reserved: v.reserved, average_cost: v.average_cost }]));
  },
  /** Warehouse stock locations (for production source/destination). */
  async stockLocations(orgId, db = pool) {
    await ensureDefaults(db, orgId);
    const { rows } = await db.query(`SELECT l.id, l.code, l.name, w.name AS warehouse_name, l.is_default FROM inventory.locations l LEFT JOIN inventory.warehouses w ON w.id = l.warehouse_id
                                      WHERE l.organization_id = $1 AND l.location_type = 'internal' AND l.active ORDER BY l.is_default DESC, l.code`, [orgId]);
    return rows;
  },
  /**
   * Record a production run: consume components from `location_id` (or the
   * default stock location) and receive the finished product there, valued
   * at the consumed component cost. Runs inside the caller's transaction and
   * publishes inventory.production.done twice (consumption and output).
   */
  async recordProduction(db, session, { reference, document_id, location_id = null, consume, produce }) {
    const orgId = session.organization.id;
    const stock = location_id || await defaultLocation(db, orgId, 'internal');
    await getLocation(db, orgId, stock, 'Lokasi produksi');
    const prod = await productionLocation(db, orgId);
    const comps = consume.filter((c) => Number(c.quantity) > EPS);
    const ids = [...new Set([...comps.map((c) => c.product_id), produce.product_id])];
    const byId = await resolveProducts(db, orgId, ids);
    const line = (p, qty, cost = 0) => ({ product_id: p.id, sku: p.sku, name: p.name, uom_name: p.uom_name || '', quantity: round4(qty), unit_cost: cost });
    let componentCost = 0; let consumption = null;
    if (comps.length) {
      consumption = await insertOperation(db, session, { operation_type: 'production', status: 'ready', source_location_id: stock, destination_location_id: prod, origin: reference, source_module: 'manufacturing', source_document_id: document_id, partner_name: 'Konsumsi bahan' },
        comps.map((c) => line(byId.get(c.product_id), c.quantity)));
      await validateOperation(db, session, consumption, {}, { backorder: false });
      const v = await db.query(`SELECT COALESCE(sum(value), 0) AS v FROM inventory.stock_moves WHERE operation_id = $1`, [consumption.id]);
      componentCost = Number(v.rows[0].v);
    }
    const qty = round4(produce.quantity);
    const unitCost = qty > 0 ? round4(componentCost / qty) : 0;
    const output = await insertOperation(db, session, { operation_type: 'production', status: 'ready', source_location_id: prod, destination_location_id: stock, origin: reference, source_module: 'manufacturing', source_document_id: document_id, partner_name: 'Hasil produksi' },
      [line(byId.get(produce.product_id), qty, unitCost)]);
    await validateOperation(db, session, output, {}, { backorder: false });
    return { consumption_id: consumption?.id || null, consumption_number: consumption?.number || null, output_id: output.id, output_number: output.number, component_cost: round2(componentCost), unit_cost: unitCost };
  },
  async reorderSuggestions(orgId, db = pool) {
    const { rows } = await db.query(`SELECT product_id FROM inventory.product_stock WHERE organization_id = $1 AND min_quantity > 0`, [orgId]);
    const levels = await stockLevels(db, orgId, rows.map((r) => r.product_id));
    return [...levels.entries()].filter(([, l]) => l.low).map(([product_id, l]) => ({ product_id, suggested_quantity: l.suggested_order, forecast: l.forecast, min_quantity: l.min_quantity }));
  },
};

export { pool, catalog };
