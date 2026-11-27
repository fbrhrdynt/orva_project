// Procurement documents: suppliers, purchase requisitions, RFQs / purchase
// orders, receipts, supplier bills and payments.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { fail, readJson, requireUuid, isUuid, text, decimal, dateValue, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { audit, publish, nextNumber } from '../../../platform/lib/audit.mjs';
import { saveOrgSetting } from '../../../platform/lib/settings.mjs';
import { contract as inventory } from '../../mod-inventory/api/stock.mjs';
import {
  MODULE, SEQUENCES, round2, todayIso, addDays, purchasingSettings, logDocEvent, docEvents, notifyApprovers, notifyUser,
  priceLines, replaceLines, getLines, getSupplier, inventoryEnabled, catalog,
} from './common.mjs';

const EPS = 0.00005;
const lock = async (client, table, id, orgId, label) => {
  requireUuid(id, label);
  const { rows } = await client.query(`SELECT * FROM procurement.${table} WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [id, orgId]);
  if (!rows.length) fail(404, `${label} tidak ditemukan.`);
  return rows[0];
};
const reasonOf = (b, label = 'Alasan') => text(b.reason, { label, max: 500, required: true });

// =============================================================== SUPPLIERS
const SUPPLIER_FIELDS = (b) => ({
  code: text(b.code, { label: 'Kode supplier', max: 30, required: true }).toUpperCase(),
  name: text(b.name, { label: 'Nama supplier', max: 200, required: true }),
  category: text(b.category, { label: 'Kategori', max: 120 }),
  contact_name: text(b.contact_name, { label: 'Kontak', max: 160 }),
  email: (() => { const v = text(b.email, { label: 'Email', max: 254 }).toLowerCase(); if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) fail(422, 'Format email tidak valid.'); return v; })(),
  phone: text(b.phone, { label: 'Telepon', max: 40 }),
  address: text(b.address, { label: 'Alamat', max: 1000 }),
  tax_id: text(b.tax_id, { label: 'NPWP', max: 40 }),
  payment_term_days: (() => { const n = Number(b.payment_term_days ?? 30); if (!Number.isInteger(n) || n < 0 || n > 365) fail(422, 'Termin pembayaran harus 0–365 hari.'); return n; })(),
  bank_account: text(b.bank_account, { label: 'Rekening bank', max: 200 }),
  notes: text(b.notes, { label: 'Catatan', max: 5000 }),
});

export async function listSuppliers(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const { limit, page, offset } = pageParams(url, { maxLimit: 200 });
  const values = [s.organization.id];
  const where = ['s.organization_id = $1'];
  const status = url.searchParams.get('status') || 'active';
  if (status === 'active') where.push('s.active'); else if (status === 'archived') where.push('NOT s.active');
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) { values.push(q); where.push(`(s.name ILIKE '%' || $2 || '%' OR s.code ILIKE '%' || $2 || '%' OR s.email ILIKE '%' || $2 || '%' OR s.category ILIKE '%' || $2 || '%')`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM procurement.suppliers s WHERE ${w}`, values),
    pool.query(`SELECT s.*, (SELECT count(*) FROM procurement.orders o WHERE o.supplier_id = s.id AND o.status IN ('purchase','done')) AS po_count,
                       (SELECT COALESCE(sum(o.amount_total), 0) FROM procurement.orders o WHERE o.supplier_id = s.id AND o.status IN ('purchase','done')) AS po_total
                  FROM procurement.suppliers s WHERE ${w} ORDER BY lower(s.name) LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

export async function getSupplierDetail(req, url, { id }) {
  requireUuid(id, 'Supplier');
  const s = await requirePermission(req, MODULE, 'read');
  const { rows } = await pool.query(`SELECT * FROM procurement.suppliers WHERE id = $1 AND organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Supplier tidak ditemukan.');
  const [orders, perf, payable] = await Promise.all([
    pool.query(`SELECT id, rfq_number, po_number, status, order_date, expected_date, amount_total, currency FROM procurement.orders WHERE supplier_id = $1 ORDER BY created_at DESC LIMIT 20`, [id]),
    supplierPerformance(s.organization.id, id),
    pool.query(`SELECT COALESCE(sum(amount_residual), 0) AS open FROM procurement.bills WHERE supplier_id = $1 AND status = 'posted' AND move_type = 'bill' AND payment_state IN ('not_paid','partial')`, [id]),
  ]);
  return { data: { ...rows[0], orders: orders.rows, performance: perf[0] || null, payable: Number(payable.rows[0].open), events: await docEvents(s.organization.id, 'supplier', id) } };
}

export async function saveSupplier(req, url, { id }) {
  const s = await requirePermission(req, MODULE, id ? 'update' : 'create');
  const b = await readJson(req);
  const v = SUPPLIER_FIELDS(b);
  return tx(async (client) => {
    const dup = await client.query(`SELECT 1 FROM procurement.suppliers WHERE organization_id = $1 AND code = $2 AND id <> $3`, [s.organization.id, v.code, id || '00000000-0000-0000-0000-000000000000']);
    if (dup.rowCount) fail(409, `Kode supplier ${v.code} sudah digunakan.`);
    const keys = Object.keys(v);
    if (id) {
      requireUuid(id, 'Supplier');
      const r = await client.query(`UPDATE procurement.suppliers SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')}, active = $${keys.length + 3}, updated_at = now() WHERE id = $1 AND organization_id = $2 RETURNING id`,
        [id, s.organization.id, ...keys.map((k) => v[k]), b.active !== false]);
      if (!r.rowCount) fail(404, 'Supplier tidak ditemukan.');
      await logDocEvent(client, s, 'supplier', id, 'updated', 'Data supplier diperbarui');
      return { data: { id } };
    }
    const r = await client.query(`INSERT INTO procurement.suppliers(organization_id, ${keys.join(', ')}, created_by) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}, $${keys.length + 2}) RETURNING id`,
      [s.organization.id, ...keys.map((k) => v[k]), s.user.id]);
    await logDocEvent(client, s, 'supplier', r.rows[0].id, 'created', `Supplier ${v.name} dibuat`);
    await audit(client, s, { action: 'CREATE', resourceType: 'procurement.supplier', resourceId: r.rows[0].id, summary: `Created supplier ${v.code}`, moduleKey: MODULE });
    return { status: 201, body: { data: { id: r.rows[0].id } } };
  });
}

/** On-time delivery and lead time per supplier from receipts against expected dates. */
export async function supplierPerformance(orgId, supplierId = null) {
  const { rows } = await pool.query(
    `WITH po AS (
       SELECT o.id, o.supplier_id, o.supplier_name, o.confirmed_at, o.expected_date, o.amount_total,
              (SELECT max(r.received_at) FROM procurement.receipts r WHERE r.order_id = o.id) AS last_receipt,
              (SELECT bool_and(l.qty_received >= l.quantity - 0.00005) FROM procurement.order_lines l WHERE l.document_id = o.id) AS complete
         FROM procurement.orders o WHERE o.organization_id = $1 AND o.status IN ('purchase','done') ${supplierId ? 'AND o.supplier_id = $2' : ''})
     SELECT supplier_id, supplier_name, count(*) AS orders, sum(amount_total) AS amount,
            count(*) FILTER (WHERE complete) AS completed,
            count(*) FILTER (WHERE complete AND expected_date IS NOT NULL AND last_receipt::date <= expected_date) AS on_time,
            count(*) FILTER (WHERE complete AND expected_date IS NOT NULL) AS with_expected,
            avg(EXTRACT(EPOCH FROM (last_receipt - confirmed_at)) / 86400) FILTER (WHERE complete AND last_receipt IS NOT NULL) AS avg_lead_days
       FROM po GROUP BY 1, 2 ORDER BY amount DESC`, supplierId ? [orgId, supplierId] : [orgId]);
  return rows.map((r) => ({ ...r, on_time_rate: Number(r.with_expected) ? (Number(r.on_time) / Number(r.with_expected)) * 100 : null, avg_lead_days: r.avg_lead_days === null ? null : Math.round(Number(r.avg_lead_days) * 10) / 10 }));
}

// ============================================================ REQUISITIONS
export async function listRequisitions(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id];
  const where = ['r.organization_id = $1'];
  const status = url.searchParams.get('status');
  if (status === 'open') where.push(`r.status IN ('draft','submitted','approved')`);
  else if (status) { values.push(oneOf(status, ['draft', 'submitted', 'approved', 'rejected', 'ordered', 'cancelled'], 'Status')); where.push(`r.status = $${values.length}`); }
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) { values.push(q); where.push(`(r.number ILIKE '%' || $${values.length} || '%' OR r.department ILIKE '%' || $${values.length} || '%' OR r.reason ILIKE '%' || $${values.length} || '%')`); }
  if (url.searchParams.get('mine') === '1') { values.push(s.user.id); where.push(`r.requested_by = $${values.length}`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM procurement.requisitions r WHERE ${w}`, values),
    pool.query(`SELECT r.*, u.full_name AS requested_by_name, (SELECT count(*) FROM procurement.requisition_lines l WHERE l.requisition_id = r.id) AS line_count,
                       (SELECT count(*) FROM procurement.orders o WHERE o.requisition_id = r.id AND o.status <> 'cancelled') AS rfq_count
                  FROM procurement.requisitions r LEFT JOIN core.users u ON u.id = r.requested_by WHERE ${w}
                 ORDER BY r.created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

export async function getRequisition(req, url, { id }) {
  requireUuid(id, 'Purchase Requisition');
  const s = await requirePermission(req, MODULE, 'read');
  const { rows } = await pool.query(
    `SELECT r.*, u.full_name AS requested_by_name, a.full_name AS approved_by_name FROM procurement.requisitions r
       LEFT JOIN core.users u ON u.id = r.requested_by LEFT JOIN core.users a ON a.id = r.approved_by WHERE r.id = $1 AND r.organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Purchase Requisition tidak ditemukan.');
  const [lines, orders, events] = await Promise.all([
    pool.query(`SELECT * FROM procurement.requisition_lines WHERE requisition_id = $1 ORDER BY sequence`, [id]),
    pool.query(`SELECT id, rfq_number, po_number, status, supplier_name, amount_total, currency, expected_date FROM procurement.orders WHERE requisition_id = $1 ORDER BY created_at`, [id]),
    docEvents(s.organization.id, 'requisition', id),
  ]);
  return { data: { ...rows[0], lines: lines.rows, orders: orders.rows, events } };
}

async function requisitionLines(client, orgId, raw) {
  if (!Array.isArray(raw) || !raw.length) fail(422, 'Isi minimal satu barang/jasa yang diminta.');
  if (raw.length > 200) fail(422, 'Maksimal 200 baris.');
  const ids = [...new Set(raw.map((l) => l.product_id).filter(Boolean))];
  if (ids.some((x) => !isUuid(x))) fail(422, 'Produk tidak valid.');
  const products = new Map((await catalog.getProducts(orgId, ids, client)).map((p) => [p.id, p]));
  return raw.map((l, i) => {
    const p = l.product_id ? products.get(l.product_id) : null;
    if (l.product_id && !p) fail(422, `Produk baris ${i + 1} tidak ditemukan.`);
    return {
      product_id: p?.id || null, description: text(l.description || p?.name, { label: `Deskripsi baris ${i + 1}`, max: 1000, required: true }),
      quantity: decimal(l.quantity, { label: `Qty baris ${i + 1}`, min: 0.0001, max: 1e9, required: true }),
      uom_name: text(l.uom_name || p?.uom_name || '', { label: 'Satuan', max: 60 }),
      estimated_price: decimal(l.estimated_price ?? p?.cost_price ?? 0, { label: `Perkiraan harga baris ${i + 1}`, min: 0, max: 1e13 }),
    };
  });
}

async function writeRequisitionLines(client, id, lines) {
  await client.query(`DELETE FROM procurement.requisition_lines WHERE requisition_id = $1`, [id]);
  let seq = 10;
  for (const l of lines) {
    await client.query(`INSERT INTO procurement.requisition_lines(requisition_id, sequence, product_id, description, quantity, uom_name, estimated_price) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, seq, l.product_id, l.description, l.quantity, l.uom_name, l.estimated_price]);
    seq += 10;
  }
  return round2(lines.reduce((a, l) => a + l.quantity * l.estimated_price, 0));
}

function requisitionHeader(b) {
  return {
    department: text(b.department, { label: 'Departemen', max: 120 }),
    needed_by: dateValue(b.needed_by, { label: 'Dibutuhkan tanggal' }),
    priority: oneOf(b.priority || 'normal', ['low', 'normal', 'high', 'urgent'], 'Prioritas'),
    reason: text(b.reason, { label: 'Alasan / kebutuhan', max: 5000 }),
  };
}

export async function createRequisition(req) {
  const s = await requirePermission(req, MODULE, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const h = requisitionHeader(b);
    const lines = await requisitionLines(client, s.organization.id, b.lines);
    const number = await nextNumber(client, s.organization.id, SEQUENCES.requisition.key, { prefix: SEQUENCES.requisition.prefix });
    const { rows } = await client.query(
      `INSERT INTO procurement.requisitions(organization_id, number, requested_by, department, needed_by, priority, reason) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [s.organization.id, number, s.user.id, h.department, h.needed_by, h.priority, h.reason]);
    const total = await writeRequisitionLines(client, rows[0].id, lines);
    await client.query(`UPDATE procurement.requisitions SET estimated_total = $2 WHERE id = $1`, [rows[0].id, total]);
    await logDocEvent(client, s, 'requisition', rows[0].id, 'created', `Permintaan ${number} dibuat`);
    return { status: 201, body: { data: { id: rows[0].id, number } } };
  });
}

/** Draft requisition prefilled from Inventory reorder suggestions. */
export async function requisitionFromReorder(req) {
  const s = await requirePermission(req, MODULE, 'create');
  const suggestions = await inventory.reorderSuggestions(s.organization.id);
  if (!suggestions.length) fail(409, 'Tidak ada produk di bawah stok minimum.');
  return tx(async (client) => {
    const products = new Map((await catalog.getProducts(s.organization.id, suggestions.map((x) => x.product_id), client)).map((p) => [p.id, p]));
    const lines = suggestions.filter((x) => products.has(x.product_id) && x.suggested_quantity > 0).map((x) => {
      const p = products.get(x.product_id);
      return { product_id: p.id, description: p.name, quantity: x.suggested_quantity, uom_name: p.uom_name, estimated_price: Number(p.cost_price) || 0 };
    });
    if (!lines.length) fail(409, 'Tidak ada saran pemesanan.');
    const number = await nextNumber(client, s.organization.id, SEQUENCES.requisition.key, { prefix: SEQUENCES.requisition.prefix });
    const { rows } = await client.query(
      `INSERT INTO procurement.requisitions(organization_id, number, requested_by, department, priority, reason, source) VALUES ($1,$2,$3,'Gudang','high',$4,'reorder') RETURNING id`,
      [s.organization.id, number, s.user.id, 'Pengisian ulang stok di bawah minimum (saran otomatis Inventory).']);
    const total = await writeRequisitionLines(client, rows[0].id, lines);
    await client.query(`UPDATE procurement.requisitions SET estimated_total = $2 WHERE id = $1`, [rows[0].id, total]);
    await logDocEvent(client, s, 'requisition', rows[0].id, 'created', `Dibuat dari saran pemesanan ulang Inventory (${lines.length} produk)`);
    return { status: 201, body: { data: { id: rows[0].id, number } } };
  });
}

export async function updateRequisition(req, url, { id }) {
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const r = await lock(client, 'requisitions', id, s.organization.id, 'Purchase Requisition');
    if (r.status !== 'draft') fail(409, 'Hanya permintaan Draft yang dapat diubah.');
    const h = requisitionHeader(b);
    const lines = await requisitionLines(client, s.organization.id, b.lines);
    const total = await writeRequisitionLines(client, id, lines);
    await client.query(`UPDATE procurement.requisitions SET department = $2, needed_by = $3, priority = $4, reason = $5, estimated_total = $6, updated_at = now() WHERE id = $1`,
      [id, h.department, h.needed_by, h.priority, h.reason, total]);
    await logDocEvent(client, s, 'requisition', id, 'updated', 'Permintaan diperbarui');
    return { data: { id } };
  });
}

export async function requisitionAction(req, url, { id, action }) {
  const perm = ['approve', 'reject'].includes(action) ? 'approve' : action === 'create_rfqs' ? 'create' : 'update';
  const s = await requirePermission(req, MODULE, perm);
  const b = await readJson(req);
  return tx(async (client) => {
    const r = await lock(client, 'requisitions', id, s.organization.id, 'Purchase Requisition');
    const link = `/procurement/requisitions/${id}`;
    const set = (status, extra = '', params = []) => client.query(`UPDATE procurement.requisitions SET status = $2, updated_at = now() ${extra} WHERE id = $1`, [id, status, ...params]);
    switch (action) {
      case 'submit':
        if (r.status !== 'draft') fail(409, 'Hanya permintaan Draft yang dapat diajukan.');
        await set('submitted', `, status_reason = ''`);
        await logDocEvent(client, s, 'requisition', id, 'submitted', 'Diajukan untuk persetujuan');
        await notifyApprovers(client, s, `Persetujuan ${r.number}`, `${r.department || 'Permintaan pembelian'} · estimasi ${Number(r.estimated_total).toLocaleString('id-ID')}`, link);
        return { data: { id } };
      case 'approve':
        if (r.status !== 'submitted') fail(409, 'Permintaan tidak sedang menunggu persetujuan.');
        await set('approved', ', approved_by = $3, approved_at = now()', [s.user.id]);
        await logDocEvent(client, s, 'requisition', id, 'approved', 'Permintaan disetujui');
        await notifyUser(client, s, r.requested_by, `${r.number} disetujui`, 'Permintaan pembelian Anda disetujui', link);
        return { data: { id } };
      case 'reject': {
        if (r.status !== 'submitted') fail(409, 'Permintaan tidak sedang menunggu persetujuan.');
        const reason = reasonOf(b);
        await set('rejected', ', status_reason = $3', [reason]);
        await logDocEvent(client, s, 'requisition', id, 'rejected', `Ditolak: ${reason}`);
        await notifyUser(client, s, r.requested_by, `${r.number} ditolak`, reason, link);
        return { data: { id } };
      }
      case 'cancel': {
        if (!['draft', 'submitted', 'approved'].includes(r.status)) fail(409, 'Permintaan ini tidak dapat dibatalkan.');
        const reason = reasonOf(b);
        await set('cancelled', ', status_reason = $3', [reason]);
        await logDocEvent(client, s, 'requisition', id, 'cancelled', `Dibatalkan: ${reason}`);
        return { data: { id } };
      }
      case 'reset_to_draft':
        if (!['rejected', 'cancelled'].includes(r.status)) fail(409, 'Hanya permintaan yang ditolak/dibatalkan yang dapat dikembalikan ke Draft.');
        await set('draft', ', approved_by = NULL, approved_at = NULL');
        await logDocEvent(client, s, 'requisition', id, 'reset', 'Dikembalikan ke Draft');
        return { data: { id } };
      case 'create_rfqs': {
        if (r.status !== 'approved') fail(409, 'RFQ hanya dapat dibuat dari permintaan yang sudah disetujui.');
        const supplierIds = Array.isArray(b.supplier_ids) ? [...new Set(b.supplier_ids)] : [];
        if (!supplierIds.length || supplierIds.length > 10) fail(422, 'Pilih 1–10 supplier.');
        const lines = (await client.query(`SELECT * FROM procurement.requisition_lines WHERE requisition_id = $1 ORDER BY sequence`, [id])).rows;
        const settings = await purchasingSettings(s.organization.id, client);
        const created = [];
        for (const sid of supplierIds) {
          const sup = await getSupplier(client, s.organization.id, sid);
          const priced = await priceLines(client, s.organization.id, lines.map((l) => ({ product_id: l.product_id, description: l.description, quantity: l.quantity, uom_name: l.uom_name, unit_price: l.estimated_price, requisition_line_id: l.id })));
          const o = await insertOrder(client, s, { supplier: sup, requisition_id: id, expected_date: r.needed_by, terms: settings.default_terms, currency: settings.currency }, priced);
          created.push({ id: o.id, number: o.rfq_number, supplier_name: sup.name });
        }
        await logDocEvent(client, s, 'requisition', id, 'rfq', `${created.length} RFQ dibuat: ${created.map((c) => `${c.number} (${c.supplier_name})`).join(', ')}`);
        return { data: { id, orders: created } };
      }
      default: fail(404, 'Aksi tidak dikenal.');
    }
  });
}

/** Side-by-side supplier offers for a requisition. */
export async function comparison(req, url, { id }) {
  requireUuid(id, 'Purchase Requisition');
  const s = await requirePermission(req, MODULE, 'read');
  const r = await pool.query(`SELECT id, number, status FROM procurement.requisitions WHERE id = $1 AND organization_id = $2`, [id, s.organization.id]);
  if (!r.rowCount) fail(404, 'Purchase Requisition tidak ditemukan.');
  const lines = (await pool.query(`SELECT id, description, quantity, uom_name, estimated_price FROM procurement.requisition_lines WHERE requisition_id = $1 ORDER BY sequence`, [id])).rows;
  const orders = (await pool.query(
    `SELECT id, rfq_number, po_number, status, supplier_id, supplier_name, expected_date, amount_untaxed, amount_total, currency, supplier_reference FROM procurement.orders
      WHERE requisition_id = $1 AND organization_id = $2 ORDER BY amount_total`, [id, s.organization.id])).rows;
  const olines = orders.length ? (await pool.query(`SELECT document_id, requisition_line_id, unit_price, discount_percent, amount_untaxed FROM procurement.order_lines WHERE document_id = ANY($1::uuid[])`, [orders.map((o) => o.id)])).rows : [];
  const offers = orders.map((o) => ({ ...o, prices: Object.fromEntries(olines.filter((l) => l.document_id === o.id).map((l) => [l.requisition_line_id, { unit_price: Number(l.unit_price), discount_percent: Number(l.discount_percent), amount: Number(l.amount_untaxed) }])) }));
  const valid = offers.filter((o) => o.status !== 'cancelled');
  const best = {};
  for (const l of lines) {
    let min = null;
    for (const o of valid) { const p = o.prices[l.id]; if (p && (min === null || p.amount < min.amount)) min = { order_id: o.id, amount: p.amount }; }
    if (min) best[l.id] = min.order_id;
  }
  const cheapest = valid.length ? valid.reduce((a, o) => (Number(o.amount_untaxed) < Number(a.amount_untaxed) ? o : a)).id : null;
  return { data: { requisition: r.rows[0], lines, offers, best_per_line: best, cheapest_order_id: cheapest } };
}

// ======================================================== RFQs / ORDERS
async function insertOrder(client, s, { supplier, requisition_id = null, expected_date = null, supplier_reference = '', notes = '', terms = '', currency = 'IDR', buyer_id = null, order_date = null }, priced) {
  const settings = await purchasingSettings(s.organization.id, client);
  const number = await nextNumber(client, s.organization.id, SEQUENCES.rfq.key, { prefix: SEQUENCES.rfq.prefix });
  const t = priced.totals;
  const { rows } = await client.query(
    `INSERT INTO procurement.orders(organization_id, rfq_number, requisition_id, supplier_id, supplier_name, supplier_email, supplier_address, supplier_reference,
       buyer_id, order_date, expected_date, payment_term_days, currency, approval_required, notes, terms, amount_untaxed, amount_discount, amount_tax, amount_total, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$21) RETURNING *`,
    [s.organization.id, number, requisition_id, supplier.id, supplier.name, supplier.email, supplier.address, supplier_reference, buyer_id || s.user.id,
      order_date || todayIso(), expected_date, supplier.payment_term_days, currency, settings.po_approval_threshold > 0 && t.amount_total >= settings.po_approval_threshold,
      notes, terms, t.amount_untaxed, t.amount_discount, t.amount_tax, t.amount_total, s.user.id]);
  await replaceLines(client, 'order_lines', rows[0].id, priced.lines);
  await logDocEvent(client, s, 'order', rows[0].id, 'created', `RFQ ${number} dibuat untuk ${supplier.name}`);
  return rows[0];
}

const ORDER_PROGRESS = `
  (SELECT CASE WHEN bool_and(l.qty_received >= l.quantity - 0.00005) THEN 'received' WHEN sum(l.qty_received) > 0 THEN 'partial' ELSE 'pending' END FROM procurement.order_lines l WHERE l.document_id = o.id) AS receipt_status,
  (SELECT CASE WHEN bool_and(l.qty_billed >= l.quantity - 0.00005) THEN 'billed' WHEN sum(l.qty_billed) > 0 THEN 'partial' ELSE 'to_bill' END FROM procurement.order_lines l WHERE l.document_id = o.id) AS bill_status`;

export async function listOrders(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id];
  const where = ['o.organization_id = $1'];
  const add = (sql, v) => { values.push(v); where.push(sql.replaceAll('?', `$${values.length}`)); };
  const status = url.searchParams.get('status');
  if (status === 'rfq') where.push(`o.status IN ('draft','sent')`);
  else if (status === 'to_receive') where.push(`o.status = 'purchase' AND EXISTS (SELECT 1 FROM procurement.order_lines l WHERE l.document_id = o.id AND l.qty_received < l.quantity)`);
  else if (status === 'to_bill') where.push(`o.status IN ('purchase','done') AND EXISTS (SELECT 1 FROM procurement.order_lines l WHERE l.document_id = o.id AND l.qty_billed < l.qty_received)`);
  else if (status) add('o.status = ?', oneOf(status, ['draft', 'sent', 'pending_approval', 'purchase', 'done', 'cancelled'], 'Status'));
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) add(`(o.rfq_number ILIKE '%' || ? || '%' OR o.po_number ILIKE '%' || ? || '%' OR o.supplier_name ILIKE '%' || ? || '%' OR o.supplier_reference ILIKE '%' || ? || '%')`, q);
  const supplier = url.searchParams.get('supplier_id');
  if (supplier) add('o.supplier_id = ?', requireUuid(supplier, 'Supplier'));
  const reqId = url.searchParams.get('requisition_id');
  if (reqId) add('o.requisition_id = ?', requireUuid(reqId, 'Requisition'));
  const sortMap = { number: 'COALESCE(o.po_number, o.rfq_number)', supplier_name: 'lower(o.supplier_name)', order_date: 'o.order_date', expected_date: 'o.expected_date', amount_total: 'o.amount_total', created_at: 'o.created_at' };
  const sort = sortMap[url.searchParams.get('sort')] || 'o.created_at';
  const dir = url.searchParams.get('direction') === 'asc' ? 'ASC' : 'DESC';
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM procurement.orders o WHERE ${w}`, values),
    pool.query(`SELECT o.id, o.rfq_number, o.po_number, o.revision, o.status, o.supplier_id, o.supplier_name, o.order_date, o.expected_date, o.amount_total, o.currency,
                       o.approval_required, r.number AS requisition_number, u.full_name AS buyer_name, ${ORDER_PROGRESS}
                  FROM procurement.orders o LEFT JOIN procurement.requisitions r ON r.id = o.requisition_id LEFT JOIN core.users u ON u.id = o.buyer_id
                 WHERE ${w} ORDER BY ${sort} ${dir} NULLS LAST, o.id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

export async function getOrder(req, url, { id }) {
  requireUuid(id, 'Purchase Order');
  const s = await requirePermission(req, MODULE, 'read');
  const { rows } = await pool.query(
    `SELECT o.*, ${ORDER_PROGRESS}, r.number AS requisition_number, u.full_name AS buyer_name, a.full_name AS approved_by_name, sp.phone AS supplier_phone, sp.tax_id AS supplier_tax_id
       FROM procurement.orders o LEFT JOIN procurement.requisitions r ON r.id = o.requisition_id LEFT JOIN core.users u ON u.id = o.buyer_id
       LEFT JOIN core.users a ON a.id = o.approved_by LEFT JOIN procurement.suppliers sp ON sp.id = o.supplier_id
      WHERE o.id = $1 AND o.organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Purchase Order tidak ditemukan.');
  const [lines, receipts, bills, events, drafted] = await Promise.all([
    getLines(pool, 'order_lines', id),
    pool.query(`SELECT r.*, l.description, u.full_name AS actor_name FROM procurement.receipts r JOIN procurement.order_lines l ON l.id = r.order_line_id LEFT JOIN core.users u ON u.id = r.actor_id WHERE r.order_id = $1 ORDER BY r.received_at DESC`, [id]),
    pool.query(`SELECT id, number, move_type, bill_date, due_date, status, payment_state, amount_total, amount_residual, supplier_invoice_number FROM procurement.bills WHERE order_id = $1 ORDER BY created_at`, [id]),
    docEvents(s.organization.id, 'order', id),
    pool.query(`SELECT bl.order_line_id, sum(bl.quantity) AS qty FROM procurement.bill_lines bl JOIN procurement.bills b ON b.id = bl.document_id WHERE b.order_id = $1 AND b.status = 'draft' GROUP BY 1`, [id]),
  ]);
  const viaInventory = await inventoryEnabled(pool, s.organization.id);
  const draftQty = new Map(drafted.rows.map((r) => [r.order_line_id, Number(r.qty)]));
  return {
    data: {
      ...rows[0], inventory_enabled: viaInventory, receipts: receipts.rows, bills: bills.rows, events,
      lines: lines.map((l) => ({ ...l, received_by_inventory: viaInventory && l.product_type === 'goods' && !!l.product_id, qty_to_receive: Math.max(0, Number(l.quantity) - Number(l.qty_received)), qty_to_bill: Math.max(0, Number(l.qty_received) - Number(l.qty_billed) - (draftQty.get(l.id) || 0)) })),
    },
  };
}

async function orderHeader(client, s, b) {
  const supplier = await getSupplier(client, s.organization.id, b.supplier_id);
  const settings = await purchasingSettings(s.organization.id, client);
  return {
    supplier, currency: settings.currency,
    expected_date: dateValue(b.expected_date, { label: 'Tanggal diharapkan' }),
    order_date: dateValue(b.order_date, { label: 'Tanggal' }) || todayIso(),
    supplier_reference: text(b.supplier_reference, { label: 'No. penawaran supplier', max: 120 }),
    notes: text(b.notes, { label: 'Catatan', max: 5000 }),
    terms: text(b.terms ?? settings.default_terms, { label: 'Syarat', max: 5000 }),
  };
}

export async function createOrder(req) {
  const s = await requirePermission(req, MODULE, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const h = await orderHeader(client, s, b);
    const priced = await priceLines(client, s.organization.id, b.lines);
    const o = await insertOrder(client, s, h, priced);
    await audit(client, s, { action: 'CREATE', resourceType: 'procurement.rfq', resourceId: o.id, summary: `Created RFQ ${o.rfq_number}`, moduleKey: MODULE });
    return { status: 201, body: { data: { id: o.id, number: o.rfq_number } } };
  });
}

export async function updateOrder(req, url, { id }) {
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const o = await lock(client, 'orders', id, s.organization.id, 'Purchase Order');
    if (!['draft', 'sent'].includes(o.status)) fail(409, 'Hanya RFQ (Draft/Terkirim) yang dapat diubah. Purchase Order yang sudah dikonfirmasi diubah lewat Revisi.');
    const h = await orderHeader(client, s, { ...b, supplier_id: b.supplier_id || o.supplier_id });
    const keep = new Map((await getLines(client, 'order_lines', id)).map((l) => [l.id, l.requisition_line_id]));
    const priced = await priceLines(client, s.organization.id, b.lines.map((l) => ({ ...l, requisition_line_id: l.requisition_line_id || keep.get(l.id) || null })));
    const settings = await purchasingSettings(s.organization.id, client);
    const t = priced.totals;
    await client.query(
      `UPDATE procurement.orders SET supplier_id = $2, supplier_name = $3, supplier_email = $4, supplier_address = $5, supplier_reference = $6, order_date = $7, expected_date = $8,
         payment_term_days = $9, notes = $10, terms = $11, amount_untaxed = $12, amount_discount = $13, amount_tax = $14, amount_total = $15,
         approval_required = $16, approved_by = NULL, approved_at = NULL, updated_by = $17, updated_at = now() WHERE id = $1`,
      [id, h.supplier.id, h.supplier.name, h.supplier.email, h.supplier.address, h.supplier_reference, h.order_date, h.expected_date, h.supplier.payment_term_days,
        h.notes, h.terms, t.amount_untaxed, t.amount_discount, t.amount_tax, t.amount_total, settings.po_approval_threshold > 0 && t.amount_total >= settings.po_approval_threshold, s.user.id]);
    await replaceLines(client, 'order_lines', id, priced.lines);
    await logDocEvent(client, s, 'order', id, 'updated', `RFQ diperbarui (total ${t.amount_total.toLocaleString('id-ID')})`);
    return { data: { id } };
  });
}

async function confirmOrder(client, s, o) {
  const poNumber = o.po_number || await nextNumber(client, s.organization.id, SEQUENCES.order.key, { prefix: SEQUENCES.order.prefix });
  const { rows } = await client.query(
    `UPDATE procurement.orders SET status = 'purchase', po_number = $2, confirmed_at = now(), updated_by = $3, updated_at = now() WHERE id = $1 RETURNING *`, [o.id, poNumber, s.user.id]);
  const po = rows[0];
  const lines = await getLines(client, 'order_lines', o.id);
  await logDocEvent(client, s, 'order', o.id, 'confirmed', `Dikonfirmasi sebagai Purchase Order ${poNumber}${o.revision ? ` (revisi ${o.revision})` : ''}`);
  if (o.requisition_id) {
    await client.query(`UPDATE procurement.requisitions SET status = 'ordered', updated_at = now() WHERE id = $1 AND status = 'approved'`, [o.requisition_id]);
    await logDocEvent(client, s, 'requisition', o.requisition_id, 'ordered', `Dipesan lewat ${poNumber} (${o.supplier_name})`);
    // Offers that were not chosen are closed.
    const others = await client.query(
      `UPDATE procurement.orders SET status = 'cancelled', status_reason = $3, updated_at = now() WHERE requisition_id = $1 AND id <> $2 AND status IN ('draft','sent','pending_approval') RETURNING id, rfq_number`,
      [o.requisition_id, o.id, `Tidak dipilih; PR dipesan lewat ${poNumber}`]);
    for (const x of others.rows) await logDocEvent(client, s, 'order', x.id, 'cancelled', `Tidak dipilih; PR dipesan lewat ${poNumber}`);
  }
  await audit(client, s, { action: 'CONFIRM', resourceType: 'procurement.order', resourceId: o.id, summary: `Confirmed ${poNumber}`, metadata: { amount_total: Number(o.amount_total) }, moduleKey: MODULE });
  await publish(client, s, 'procurement.order.confirmed', {
    order_id: o.id, number: poNumber, supplier_id: o.supplier_id, supplier_name: o.supplier_name, order_date: o.order_date, expected_date: o.expected_date,
    amount_total: Number(o.amount_total), currency: o.currency, link: `/procurement/orders/${o.id}`,
    lines: lines.map((l) => ({ order_line_id: l.id, product_id: l.product_id, quantity: Number(l.quantity), uom_name: l.uom_name, unit_cost: Number(l.quantity) ? round2(Number(l.amount_untaxed) / Number(l.quantity)) : 0 })),
  });
  return po;
}

async function refreshOrderDone(client, s, orderId) {
  const { rows } = await client.query(
    `SELECT o.status, bool_and(l.qty_received >= l.quantity - ${EPS}) AS received, bool_and(l.qty_billed >= l.quantity - ${EPS}) AS billed
       FROM procurement.orders o JOIN procurement.order_lines l ON l.document_id = o.id WHERE o.id = $1 GROUP BY o.status`, [orderId]);
  const r = rows[0];
  if (!r) return;
  if (r.status === 'purchase' && r.received && r.billed) {
    await client.query(`UPDATE procurement.orders SET status = 'done', updated_at = now() WHERE id = $1`, [orderId]);
    await logDocEvent(client, s, 'order', orderId, 'done', 'Purchase Order selesai: seluruh barang/jasa diterima dan ditagih');
  } else if (r.status === 'done' && !(r.received && r.billed)) {
    await client.query(`UPDATE procurement.orders SET status = 'purchase', updated_at = now() WHERE id = $1`, [orderId]);
  }
}

async function hasProgress(client, orderId) {
  const { rows } = await client.query(
    `SELECT (SELECT count(*) FROM procurement.receipts WHERE order_id = $1) AS receipts,
            (SELECT count(*) FROM procurement.bills WHERE order_id = $1 AND status <> 'cancelled') AS bills`, [orderId]);
  return Number(rows[0].receipts) > 0 || Number(rows[0].bills) > 0;
}

export async function orderAction(req, url, { id, action }) {
  const perm = ['approve', 'reject_approval'].includes(action) ? 'approve' : action === 'create_bill' ? 'create' : 'update';
  const s = await requirePermission(req, MODULE, perm);
  const b = await readJson(req);
  return tx(async (client) => {
    const o = await lock(client, 'orders', id, s.organization.id, 'Purchase Order');
    const link = `/procurement/orders/${id}`;
    const label = o.po_number || o.rfq_number;
    switch (action) {
      case 'send':
        if (!['draft', 'sent'].includes(o.status)) fail(409, 'Hanya RFQ yang dapat dikirim ke supplier.');
        await client.query(`UPDATE procurement.orders SET status = 'sent', sent_at = now(), updated_at = now() WHERE id = $1`, [id]);
        await logDocEvent(client, s, 'order', id, 'sent', `RFQ ditandai terkirim ke ${o.supplier_name}`);
        return { data: { id } };
      case 'confirm': {
        if (!['draft', 'sent'].includes(o.status)) fail(409, 'RFQ pada status ini tidak dapat dikonfirmasi.');
        if (Number(o.amount_total) <= 0) fail(422, 'Isi harga dari supplier sebelum mengonfirmasi Purchase Order.');
        if (o.approval_required && !o.approved_at) {
          await client.query(`UPDATE procurement.orders SET status = 'pending_approval', updated_at = now() WHERE id = $1`, [id]);
          await logDocEvent(client, s, 'order', id, 'approval_requested', 'Nilai melebihi batas; menunggu persetujuan');
          await notifyApprovers(client, s, `Persetujuan PO ${o.rfq_number}`, `${o.supplier_name} · ${o.currency} ${Number(o.amount_total).toLocaleString('id-ID')}`, link);
          return { data: { id, status: 'pending_approval' } };
        }
        const po = await confirmOrder(client, s, o);
        return { data: { id, status: 'purchase', po_number: po.po_number } };
      }
      case 'approve': {
        if (o.status !== 'pending_approval') fail(409, 'Purchase Order tidak sedang menunggu persetujuan.');
        await client.query(`UPDATE procurement.orders SET approved_by = $2, approved_at = now() WHERE id = $1`, [id, s.user.id]);
        await logDocEvent(client, s, 'order', id, 'approved', 'Purchase Order disetujui');
        const po = await confirmOrder(client, s, { ...o, approved_at: new Date() });
        await notifyUser(client, s, o.buyer_id, `${po.po_number} disetujui`, o.supplier_name, link);
        return { data: { id, status: 'purchase', po_number: po.po_number } };
      }
      case 'reject_approval': {
        if (o.status !== 'pending_approval') fail(409, 'Purchase Order tidak sedang menunggu persetujuan.');
        const reason = reasonOf(b);
        await client.query(`UPDATE procurement.orders SET status = 'draft', status_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
        await logDocEvent(client, s, 'order', id, 'approval_rejected', `Persetujuan ditolak: ${reason}`);
        await notifyUser(client, s, o.buyer_id, `${o.rfq_number} perlu perbaikan`, reason, link);
        return { data: { id } };
      }
      case 'revise': {
        // Change a confirmed PO before anything is received or billed: back to draft, new revision.
        if (o.status !== 'purchase') fail(409, 'Revisi hanya untuk Purchase Order aktif.');
        if (await hasProgress(client, id)) fail(409, 'Purchase Order sudah memiliki penerimaan atau tagihan dan tidak dapat direvisi.');
        const reason = reasonOf(b, 'Alasan revisi');
        await client.query(`UPDATE procurement.orders SET status = 'draft', revision = revision + 1, approved_by = NULL, approved_at = NULL, status_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
        await logDocEvent(client, s, 'order', id, 'revised', `Revisi ${o.revision + 1}: ${reason}`);
        await publish(client, s, 'procurement.order.cancelled', { order_id: id, number: label, reason: `Purchase Order ${label} direvisi` });
        return { data: { id } };
      }
      case 'cancel': {
        if (!['draft', 'sent', 'pending_approval', 'purchase'].includes(o.status)) fail(409, 'Dokumen ini tidak dapat dibatalkan.');
        if (o.status === 'purchase' && await hasProgress(client, id)) fail(409, 'Purchase Order sudah memiliki penerimaan atau tagihan dan tidak dapat dibatalkan.');
        const reason = reasonOf(b);
        await client.query(`UPDATE procurement.orders SET status = 'cancelled', status_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
        await logDocEvent(client, s, 'order', id, 'cancelled', `Dibatalkan: ${reason}`);
        if (o.status === 'purchase') {
          await audit(client, s, { action: 'CANCEL', resourceType: 'procurement.order', resourceId: id, summary: `Cancelled ${label}`, moduleKey: MODULE });
          await publish(client, s, 'procurement.order.cancelled', { order_id: id, number: label, reason: `Purchase Order ${label} dibatalkan` });
        }
        return { data: { id } };
      }
      case 'reset_to_draft':
        if (o.status !== 'cancelled' || o.po_number && await hasProgress(client, id)) fail(409, 'Hanya dokumen yang dibatalkan yang dapat dikembalikan ke Draft.');
        await client.query(`UPDATE procurement.orders SET status = 'draft', status_reason = '', approved_by = NULL, approved_at = NULL, updated_at = now() WHERE id = $1`, [id]);
        await logDocEvent(client, s, 'order', id, 'reset', 'Dikembalikan ke Draft');
        return { data: { id } };
      case 'receive': {
        // Services (and goods when Inventory is not used) are confirmed here.
        if (o.status !== 'purchase') fail(409, 'Penerimaan hanya untuk Purchase Order aktif.');
        if (!Array.isArray(b.lines) || !b.lines.length) fail(422, 'Isi qty yang diterima.');
        const viaInventory = await inventoryEnabled(client, s.organization.id);
        const lines = new Map((await getLines(client, 'order_lines', id)).map((l) => [l.id, l]));
        let n = 0;
        for (const it of b.lines) {
          const qty = decimal(it.quantity, { label: 'Qty diterima', min: 0, max: 1e9 });
          if (!qty) continue;
          const l = lines.get(it.order_line_id);
          if (!l) fail(422, 'Baris Purchase Order tidak valid.');
          if (viaInventory && l.product_type === 'goods' && l.product_id) fail(409, `"${l.description}" adalah barang stok: penerimaannya divalidasi di modul Inventory.`);
          if (Number(l.qty_received) + qty > Number(l.quantity) + EPS) fail(422, `Qty diterima untuk "${l.description}" melebihi qty pesanan.`);
          await client.query(`UPDATE procurement.order_lines SET qty_received = qty_received + $2 WHERE id = $1`, [l.id, qty]);
          await client.query(`INSERT INTO procurement.receipts(organization_id, order_id, order_line_id, quantity, source, reference, actor_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [s.organization.id, id, l.id, qty, l.product_type === 'service' ? 'service' : 'manual', text(b.reference, { label: 'Referensi', max: 120 }), s.user.id]);
          n++;
        }
        if (!n) fail(422, 'Isi qty yang diterima.');
        await logDocEvent(client, s, 'order', id, 'received', `Penerimaan ${n} baris dicatat`);
        await refreshOrderDone(client, s, id);
        return { data: { id } };
      }
      case 'create_bill': {
        if (!['purchase', 'done'].includes(o.status)) fail(409, 'Tagihan hanya untuk Purchase Order yang dikonfirmasi.');
        const lines = await getLines(client, 'order_lines', id);
        const drafted = await client.query(`SELECT bl.order_line_id, sum(bl.quantity) AS qty FROM procurement.bill_lines bl JOIN procurement.bills b ON b.id = bl.document_id WHERE b.order_id = $1 AND b.status = 'draft' GROUP BY 1`, [id]);
        const draftQty = new Map(drafted.rows.map((r) => [r.order_line_id, Number(r.qty)]));
        const raw = lines.map((l) => ({ l, qty: Math.round((Number(l.qty_received) - Number(l.qty_billed) - (draftQty.get(l.id) || 0)) * 10000) / 10000 }))
          .filter((x) => x.qty > EPS)
          .map(({ l, qty }) => ({ product_id: l.product_id, description: l.description, quantity: qty, uom_name: l.uom_name, unit_price: l.unit_price, discount_percent: l.discount_percent, tax_id: l.tax_id || null, order_line_id: l.id }));
        if (!raw.length) fail(409, 'Tidak ada qty diterima yang belum ditagihkan. Tagihan dibuat berdasarkan barang/jasa yang sudah diterima.');
        const priced = await priceLines(client, s.organization.id, raw);
        const billDate = todayIso();
        const { rows } = await client.query(
          `INSERT INTO procurement.bills(organization_id, order_id, supplier_id, supplier_name, bill_date, due_date, currency, amount_untaxed, amount_discount, amount_tax, amount_total, amount_residual, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12) RETURNING id`,
          [s.organization.id, id, o.supplier_id, o.supplier_name, billDate, addDays(billDate, o.payment_term_days), o.currency,
            priced.totals.amount_untaxed, priced.totals.amount_discount, priced.totals.amount_tax, priced.totals.amount_total, s.user.id]);
        await replaceLines(client, 'bill_lines', rows[0].id, priced.lines);
        await logDocEvent(client, s, 'order', id, 'bill_drafted', 'Tagihan supplier draft dibuat');
        await logDocEvent(client, s, 'bill', rows[0].id, 'created', `Tagihan draft dari ${label}`);
        return { data: { id, bill_id: rows[0].id } };
      }
      default: fail(404, 'Aksi tidak dikenal.');
    }
  });
}

/** inventory.receipt.done for a purchase order → received quantities. */
export async function applyInventoryReceipt(client, s, event) {
  const p = event.payload;
  if (p.source_module !== 'procurement' || !p.source_document_id) return;
  const o = await client.query(`SELECT id FROM procurement.orders WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [p.source_document_id, s.organization.id]);
  if (!o.rowCount) return;
  let n = 0;
  for (const it of p.lines || []) {
    if (!it.source_line_id || !(Number(it.quantity) > 0)) continue;
    const ins = await client.query(
      `INSERT INTO procurement.receipts(organization_id, order_id, order_line_id, quantity, source, reference, inventory_operation_id, actor_id)
       SELECT $1, $2, l.id, $4, 'inventory', $5, $6, $7 FROM procurement.order_lines l WHERE l.id = $3 AND l.document_id = $2
       ON CONFLICT DO NOTHING RETURNING id`,
      [s.organization.id, p.source_document_id, it.source_line_id, it.quantity, p.number, p.operation_id, s.user.id]);
    if (!ins.rowCount) continue;
    await client.query(`UPDATE procurement.order_lines SET qty_received = qty_received + $2 WHERE id = $1`, [it.source_line_id, it.quantity]);
    n++;
  }
  if (!n) return;
  await logDocEvent(client, s, 'order', p.source_document_id, 'received', `Barang diterima di gudang lewat ${p.number}`);
  await refreshOrderDone(client, s, p.source_document_id);
}

/** Accounting figures for procurement.bill.posted: goods (stock) vs services/expenses, tax. */
async function billAccounting(client, bill) {
  const lines = await getLines(client, 'bill_lines', bill.id);
  const types = new Map();
  const ids = lines.map((l) => l.order_line_id).filter(Boolean);
  if (ids.length) for (const r of (await client.query(`SELECT id, product_type, product_id FROM procurement.order_lines WHERE id = ANY($1::uuid[])`, [ids])).rows) types.set(r.id, r.product_type === 'goods' && r.product_id ? 'goods' : 'service');
  let goods = 0; let services = 0;
  for (const l of lines) { if (types.get(l.order_line_id) === 'goods') goods += Number(l.amount_untaxed); else services += Number(l.amount_untaxed); }
  return {
    move_type: bill.move_type, bill_date: bill.bill_date, due_date: bill.due_date, supplier_name: bill.supplier_name, supplier_invoice_number: bill.supplier_invoice_number,
    amount_untaxed: Number(bill.amount_untaxed), amount_tax: Number(bill.amount_tax), goods_amount: round2(goods), service_amount: round2(services),
  };
}

// ================================================================== BILLS
const BILL_OVERDUE = `(b.status = 'posted' AND b.move_type = 'bill' AND b.payment_state IN ('not_paid','partial') AND b.due_date < CURRENT_DATE)`;

export async function listBills(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id];
  const where = ['b.organization_id = $1'];
  const status = url.searchParams.get('status');
  if (status === 'overdue') where.push(BILL_OVERDUE);
  else if (status === 'unpaid') where.push(`b.status = 'posted' AND b.move_type = 'bill' AND b.payment_state IN ('not_paid','partial')`);
  else if (status === 'paid') where.push(`b.status = 'posted' AND b.payment_state = 'paid'`);
  else if (status) { values.push(oneOf(status, ['draft', 'posted', 'cancelled'], 'Status')); where.push(`b.status = $${values.length}`); }
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) { values.push(q); where.push(`(b.number ILIKE '%' || $${values.length} || '%' OR b.supplier_name ILIKE '%' || $${values.length} || '%' OR b.supplier_invoice_number ILIKE '%' || $${values.length} || '%' OR o.po_number ILIKE '%' || $${values.length} || '%')`); }
  const w = where.join(' AND ');
  const sortMap = { bill_date: 'b.bill_date', due_date: 'b.due_date', amount_total: 'b.amount_total', amount_residual: 'b.amount_residual', created_at: 'b.created_at' };
  const sort = sortMap[url.searchParams.get('sort')] || 'b.created_at';
  const dir = url.searchParams.get('direction') === 'asc' ? 'ASC' : 'DESC';
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM procurement.bills b LEFT JOIN procurement.orders o ON o.id = b.order_id WHERE ${w}`, values),
    pool.query(`SELECT b.id, b.number, b.move_type, b.supplier_id, b.supplier_name, b.supplier_invoice_number, b.bill_date, b.due_date, b.currency, b.amount_total, b.amount_residual,
                       b.status, b.payment_state, ${BILL_OVERDUE} AS overdue, o.po_number
                  FROM procurement.bills b LEFT JOIN procurement.orders o ON o.id = b.order_id WHERE ${w}
                 ORDER BY ${sort} ${dir} NULLS LAST, b.id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

export async function getBill(req, url, { id }) {
  requireUuid(id, 'Tagihan');
  const s = await requirePermission(req, MODULE, 'read');
  const { rows } = await pool.query(
    `SELECT b.*, ${BILL_OVERDUE} AS overdue, o.po_number, rb.number AS reversed_bill_number, pu.full_name AS posted_by_name,
            (SELECT json_build_object('id', d.id, 'number', d.number) FROM procurement.bills d WHERE d.reversed_bill_id = b.id LIMIT 1) AS debit_note
       FROM procurement.bills b LEFT JOIN procurement.orders o ON o.id = b.order_id LEFT JOIN procurement.bills rb ON rb.id = b.reversed_bill_id LEFT JOIN core.users pu ON pu.id = b.posted_by
      WHERE b.id = $1 AND b.organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Tagihan tidak ditemukan.');
  const [lines, payments, events] = await Promise.all([
    getLines(pool, 'bill_lines', id),
    pool.query(`SELECT p.*, u.full_name AS created_by_name FROM procurement.payments p LEFT JOIN core.users u ON u.id = p.created_by WHERE p.bill_id = $1 ORDER BY p.payment_date, p.created_at`, [id]),
    docEvents(s.organization.id, 'bill', id),
  ]);
  return { data: { ...rows[0], lines, payments: payments.rows, events } };
}

export async function updateBill(req, url, { id }) {
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const bill = await lock(client, 'bills', id, s.organization.id, 'Tagihan');
    if (bill.status !== 'draft') fail(409, 'Tagihan yang sudah diposting tidak dapat diubah. Gunakan debit note untuk koreksi.');
    const billDate = dateValue(b.bill_date, { label: 'Tanggal tagihan', required: true });
    const due = dateValue(b.due_date, { label: 'Jatuh tempo', required: true });
    if (due < billDate) fail(422, 'Jatuh tempo tidak boleh sebelum tanggal tagihan.');
    await client.query(`UPDATE procurement.bills SET bill_date = $2, due_date = $3, supplier_invoice_number = $4, notes = $5, updated_at = now() WHERE id = $1`,
      [id, billDate, due, text(b.supplier_invoice_number, { label: 'No. invoice supplier', max: 120 }), text(b.notes, { label: 'Catatan', max: 5000 })]);
    await logDocEvent(client, s, 'bill', id, 'updated', 'Data tagihan draft diperbarui');
    return { data: { id } };
  });
}

export async function billAction(req, url, { id, action }) {
  const s = await requirePermission(req, MODULE, action === 'reverse' ? 'approve' : 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const bill = await lock(client, 'bills', id, s.organization.id, 'Tagihan');
    switch (action) {
      case 'post': {
        if (bill.status !== 'draft') fail(409, 'Hanya tagihan draft yang dapat diposting.');
        if (!bill.supplier_invoice_number) fail(422, 'Isi nomor invoice dari supplier sebelum memposting tagihan.');
        const dup = await client.query(`SELECT number FROM procurement.bills WHERE organization_id = $1 AND supplier_id = $2 AND lower(supplier_invoice_number) = lower($3) AND status = 'posted' AND id <> $4 LIMIT 1`,
          [s.organization.id, bill.supplier_id, bill.supplier_invoice_number, id]);
        if (dup.rowCount) fail(409, `Invoice supplier ${bill.supplier_invoice_number} sudah tercatat pada ${dup.rows[0].number}.`);
        const lines = await getLines(client, 'bill_lines', id);
        for (const l of lines) {
          if (!l.order_line_id) continue;
          const ol = (await client.query(`SELECT qty_received, qty_billed, description FROM procurement.order_lines WHERE id = $1 FOR UPDATE`, [l.order_line_id])).rows[0];
          if (ol && Number(ol.qty_billed) + Number(l.quantity) > Number(ol.qty_received) + EPS) fail(409, `Qty tagihan "${ol.description}" melebihi qty yang sudah diterima.`);
          await client.query(`UPDATE procurement.order_lines SET qty_billed = qty_billed + $2 WHERE id = $1`, [l.order_line_id, l.quantity]);
        }
        const number = await nextNumber(client, s.organization.id, SEQUENCES.bill.key, { prefix: SEQUENCES.bill.prefix, date: new Date(bill.bill_date + 'T00:00:00Z') });
        await client.query(`UPDATE procurement.bills SET number = $2, status = 'posted', posted_at = now(), posted_by = $3, amount_paid = 0, amount_residual = amount_total, payment_state = 'not_paid', updated_at = now() WHERE id = $1`, [id, number, s.user.id]);
        await logDocEvent(client, s, 'bill', id, 'posted', `Tagihan diposting sebagai ${number}`);
        if (bill.order_id) { await logDocEvent(client, s, 'order', bill.order_id, 'billed', `Tagihan ${number} diposting`); await refreshOrderDone(client, s, bill.order_id); }
        await audit(client, s, { action: 'POST', resourceType: 'procurement.bill', resourceId: id, summary: `Posted bill ${number}`, metadata: { amount_total: Number(bill.amount_total) }, moduleKey: MODULE });
        await publish(client, s, 'procurement.bill.posted', { ...(await billAccounting(client, bill)), bill_id: id, number, supplier_id: bill.supplier_id, amount_total: Number(bill.amount_total), currency: bill.currency, link: `/procurement/bills/${id}` });
        return { data: { id, number } };
      }
      case 'cancel':
        if (bill.status !== 'draft') fail(409, 'Tagihan posted tidak dapat dibatalkan langsung. Gunakan debit note.');
        await client.query(`UPDATE procurement.bills SET status = 'cancelled', status_reason = 'Draft dibatalkan', updated_at = now() WHERE id = $1`, [id]);
        await logDocEvent(client, s, 'bill', id, 'cancelled', 'Tagihan draft dibatalkan');
        return { data: { id } };
      case 'reverse': {
        if (bill.status !== 'posted' || bill.move_type !== 'bill') fail(409, 'Debit note hanya dari tagihan yang sudah diposting.');
        if (bill.payment_state === 'reversed') fail(409, 'Tagihan ini sudah dibalik.');
        if (Number(bill.amount_paid) > 0) fail(409, 'Tagihan sudah dibayar sebagian/penuh. Batalkan pembayaran terlebih dahulu.');
        const reason = reasonOf(b, 'Alasan koreksi');
        const number = await nextNumber(client, s.organization.id, SEQUENCES.debit_note.key, { prefix: SEQUENCES.debit_note.prefix });
        const { rows } = await client.query(
          `INSERT INTO procurement.bills(organization_id, number, move_type, order_id, reversed_bill_id, supplier_id, supplier_name, supplier_invoice_number, bill_date, due_date, currency, status, payment_state,
             status_reason, amount_untaxed, amount_discount, amount_tax, amount_total, amount_paid, amount_residual, posted_at, posted_by, created_by)
           SELECT organization_id, $2, 'debit_note', order_id, id, supplier_id, supplier_name, supplier_invoice_number, CURRENT_DATE, CURRENT_DATE, currency, 'posted', 'paid',
                  $3, amount_untaxed, amount_discount, amount_tax, amount_total, amount_total, 0, now(), $4, $4 FROM procurement.bills WHERE id = $1 RETURNING id`,
          [id, number, reason, s.user.id]);
        const lines = await getLines(client, 'bill_lines', id);
        await replaceLines(client, 'bill_lines', rows[0].id, lines);
        for (const l of lines) if (l.order_line_id) await client.query(`UPDATE procurement.order_lines SET qty_billed = GREATEST(qty_billed - $2, 0) WHERE id = $1`, [l.order_line_id, l.quantity]);
        await client.query(`UPDATE procurement.bills SET payment_state = 'reversed', amount_residual = 0, status_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
        await logDocEvent(client, s, 'bill', id, 'reversed', `Dibalik dengan debit note ${number}: ${reason}`);
        await logDocEvent(client, s, 'bill', rows[0].id, 'posted', `Debit note untuk ${bill.number}`);
        if (bill.order_id) await refreshOrderDone(client, s, bill.order_id);
        await audit(client, s, { action: 'REVERSE', resourceType: 'procurement.bill', resourceId: id, summary: `Reversed ${bill.number} with ${number}`, moduleKey: MODULE });
        await publish(client, s, 'procurement.bill.posted', { ...(await billAccounting(client, { ...bill, id: rows[0].id, move_type: 'debit_note', bill_date: todayIso() })), bill_id: rows[0].id, reversed_bill_id: id, number, supplier_id: bill.supplier_id, amount_total: Number(bill.amount_total), currency: bill.currency, link: `/procurement/bills/${rows[0].id}` });
        return { data: { id, debit_note_id: rows[0].id, number } };
      }
      case 'register_payment': {
        if (bill.status !== 'posted' || bill.move_type !== 'bill') fail(409, 'Pembayaran hanya untuk tagihan yang sudah diposting.');
        if (!['not_paid', 'partial'].includes(bill.payment_state)) fail(409, 'Tagihan ini sudah lunas atau dibalik.');
        const residual = Number(bill.amount_residual);
        const amount = round2(decimal(b.amount ?? residual, { label: 'Jumlah', min: 0.01, max: 1e15, required: true }));
        if (amount > residual + 0.001) fail(422, `Jumlah pembayaran melebihi sisa tagihan (${residual}).`);
        const number = await nextNumber(client, s.organization.id, SEQUENCES.payment.key, { prefix: SEQUENCES.payment.prefix });
        const p = await client.query(
          `INSERT INTO procurement.payments(organization_id, number, bill_id, supplier_id, supplier_name, payment_date, amount, currency, method, reference, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, payment_date, method`,
          [s.organization.id, number, id, bill.supplier_id, bill.supplier_name, dateValue(b.payment_date, { label: 'Tanggal bayar' }) || todayIso(), amount, bill.currency,
            oneOf(b.method || 'bank_transfer', ['bank_transfer', 'cash', 'card', 'giro', 'other'], 'Metode'), text(b.reference, { label: 'Referensi', max: 120 }), s.user.id]);
        const left = round2(residual - amount);
        await client.query(`UPDATE procurement.bills SET amount_paid = amount_paid + $2, amount_residual = $3, payment_state = $4, updated_at = now() WHERE id = $1`, [id, amount, left, left <= 0.001 ? 'paid' : 'partial']);
        await logDocEvent(client, s, 'bill', id, 'payment', `Pembayaran ${number} sebesar ${amount.toLocaleString('id-ID')} dicatat`);
        await audit(client, s, { action: 'PAYMENT', resourceType: 'procurement.payment', resourceId: p.rows[0].id, summary: `Paid ${number} for ${bill.number}`, metadata: { amount }, moduleKey: MODULE });
        await publish(client, s, 'procurement.payment.registered', { number, payment_id: p.rows[0].id, payment_date: p.rows[0].payment_date, method: p.rows[0].method, supplier_name: bill.supplier_name, bill_number: bill.number, bill_id: id, supplier_id: bill.supplier_id, amount, currency: bill.currency, link: `/procurement/bills/${id}` });
        return { data: { id, payment_id: p.rows[0].id, number } };
      }
      default: fail(404, 'Aksi tidak dikenal.');
    }
  });
}

export async function listPayments(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id];
  const where = ['p.organization_id = $1'];
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) { values.push(q); where.push(`(p.number ILIKE '%' || $2 || '%' OR p.supplier_name ILIKE '%' || $2 || '%' OR b.number ILIKE '%' || $2 || '%' OR p.reference ILIKE '%' || $2 || '%')`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM procurement.payments p JOIN procurement.bills b ON b.id = p.bill_id WHERE ${w}`, values),
    pool.query(`SELECT p.*, b.number AS bill_number FROM procurement.payments p JOIN procurement.bills b ON b.id = p.bill_id WHERE ${w}
                 ORDER BY p.payment_date DESC, p.created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

export async function cancelPayment(req, url, { id }) {
  const s = await requirePermission(req, MODULE, 'approve');
  const b = await readJson(req);
  const reason = reasonOf(b);
  return tx(async (client) => {
    const p = await lock(client, 'payments', id, s.organization.id, 'Pembayaran');
    if (p.status !== 'posted') fail(409, 'Pembayaran sudah dibatalkan.');
    const bill = await lock(client, 'bills', p.bill_id, s.organization.id, 'Tagihan');
    await client.query(`UPDATE procurement.payments SET status = 'cancelled', status_reason = $2 WHERE id = $1`, [id, reason]);
    const paid = round2(Number(bill.amount_paid) - Number(p.amount));
    await client.query(`UPDATE procurement.bills SET amount_paid = $2, amount_residual = $3, payment_state = $4, updated_at = now() WHERE id = $1`,
      [bill.id, paid, round2(Number(bill.amount_residual) + Number(p.amount)), paid <= 0.001 ? 'not_paid' : 'partial']);
    await logDocEvent(client, s, 'bill', bill.id, 'payment_cancelled', `Pembayaran ${p.number} dibatalkan: ${reason}`);
    await audit(client, s, { action: 'CANCEL', resourceType: 'procurement.payment', resourceId: id, summary: `Cancelled payment ${p.number}`, moduleKey: MODULE });
    await publish(client, s, 'procurement.payment.cancelled', { payment_id: id, number: p.number, reason, link: `/procurement/bills/${bill.id}` });
    return { data: { id } };
  });
}

// =============================================================== SETTINGS
export async function getSettings(req) {
  const s = await requirePermission(req, MODULE, 'read');
  return { data: await purchasingSettings(s.organization.id), can_edit: s.isOrgAdmin };
}

export async function putSettings(req) {
  const s = await requirePermission(req, MODULE, 'update');
  if (!s.isOrgAdmin) fail(403, 'Hanya admin organisasi yang dapat mengubah pengaturan pembelian.');
  const b = await readJson(req);
  const value = {
    po_approval_threshold: decimal(b.po_approval_threshold, { label: 'Batas persetujuan PO', min: 0, max: 1e15 }),
    default_terms: text(b.default_terms, { label: 'Syarat default', max: 5000 }),
  };
  await saveOrgSetting(s.organization.id, 'purchasing', value, s.user.id);
  await audit(null, s, { action: 'UPDATE', resourceType: 'procurement.settings', summary: 'Updated purchasing settings', metadata: { threshold: value.po_approval_threshold }, moduleKey: MODULE });
  return { data: await purchasingSettings(s.organization.id) };
}

export async function lookupProducts(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const rows = await catalog.searchProducts(s.organization.id, (url.searchParams.get('q') || '').trim().slice(0, 80), 20);
  return { data: rows };
}

export async function lookupTaxes(req) {
  const s = await requirePermission(req, MODULE, 'read');
  return { data: (await catalog.getTaxes(s.organization.id)).filter((t) => t.active) };
}
