// Shared Procurement helpers: settings, line pricing, document history,
// approver notifications.
import { pool } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { fail, isUuid, text, decimal } from '../../../platform/lib/http.mjs';
import { getOrgSetting, baseCurrency } from '../../../platform/lib/settings.mjs';
import { contract as catalog } from '../../mod-sales/api/contract.mjs';

export const MODULE = 'procurement';
export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
export { todayIso };
export function addDays(iso, days) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}

export const SEQUENCES = {
  requisition: { key: 'procurement.requisition', prefix: 'PR' },
  rfq: { key: 'procurement.rfq', prefix: 'RFQ' },
  order: { key: 'procurement.order', prefix: 'PO' },
  bill: { key: 'procurement.bill', prefix: 'BILL' },
  debit_note: { key: 'procurement.debit_note', prefix: 'RBILL' },
  payment: { key: 'procurement.payment', prefix: 'BPAY' },
};

export const DEFAULT_SETTINGS = { po_approval_threshold: 0, default_terms: '' };

export async function purchasingSettings(orgId, db = pool) {
  const stored = await getOrgSetting(orgId, 'purchasing', db);
  return {
    po_approval_threshold: Number(stored.po_approval_threshold) || 0,
    default_terms: typeof stored.default_terms === 'string' ? stored.default_terms : '',
    currency: await baseCurrency(orgId, db),
  };
}

export async function logDocEvent(db, session, type, id, eventType, summary) {
  await db.query(
    `INSERT INTO procurement.document_events(organization_id, document_type, document_id, event_type, summary, actor_id) VALUES ($1, $2, $3, $4, $5, $6)`,
    [session.organization.id, type, id, eventType, String(summary).slice(0, 500), session.user.id]);
}

export async function docEvents(orgId, type, id) {
  const { rows } = await pool.query(
    `SELECT e.id, e.event_type, e.summary, e.created_at, u.full_name AS actor_name FROM procurement.document_events e LEFT JOIN core.users u ON u.id = e.actor_id
      WHERE e.organization_id = $1 AND e.document_type = $2 AND e.document_id = $3 ORDER BY e.created_at DESC LIMIT 200`, [orgId, type, id]);
  return rows;
}

export async function notifyApprovers(db, session, title, body, link) {
  await db.query(
    `INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link)
     SELECT $1, u.id, 'procurement', $2, $3, $4 FROM core.memberships m JOIN core.users u ON u.id = m.user_id
      WHERE m.organization_id = $1 AND m.status = 'active' AND u.status = 'active' AND u.id <> $5
        AND (m.role IN ('admin','owner','platform_owner') OR u.is_platform_owner
             OR EXISTS (SELECT 1 FROM core.role_permissions rp WHERE rp.role_id = m.role_id AND rp.effect = 'allow' AND rp.permission_key IN ('procurement.approve','procurement.*','*')))`,
    [session.organization.id, title, body, link, session.user.id]);
}

export async function notifyUser(db, session, userId, title, body, link) {
  if (!userId || userId === session.user.id) return;
  await db.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1, $2, 'procurement', $3, $4, $5)`,
    [session.organization.id, userId, title, body, link]);
}

/** Price purchase lines; products and taxes are resolved through the catalog contract. */
export async function priceLines(db, orgId, rawLines, { allowZeroPrice = true } = {}) {
  if (!Array.isArray(rawLines) || !rawLines.length) fail(422, 'Dokumen wajib memiliki minimal satu baris.');
  if (rawLines.length > 300) fail(422, 'Maksimal 300 baris per dokumen.');
  const ids = [...new Set(rawLines.map((l) => l?.product_id).filter(Boolean))];
  if (ids.some((id) => !isUuid(id))) fail(422, 'Produk tidak valid.');
  const [products, taxes] = await Promise.all([catalog.getProducts(orgId, ids, db), catalog.getTaxes(orgId, db)]);
  const pmap = new Map(products.map((p) => [p.id, p]));
  const tmap = new Map(taxes.map((t) => [t.id, t]));
  const totals = { amount_untaxed: 0, amount_discount: 0, amount_tax: 0, amount_total: 0 };
  const lines = rawLines.map((raw, i) => {
    if (!raw || typeof raw !== 'object') fail(422, `Baris ${i + 1} tidak valid.`);
    const product = raw.product_id ? pmap.get(raw.product_id) : null;
    if (raw.product_id && !product) fail(422, `Produk pada baris ${i + 1} tidak ditemukan.`);
    // No tax given → the product's default tax; an explicit null/'' means "no tax".
    const taxId = raw.tax_id === undefined ? product?.tax_id || null : raw.tax_id || null;
    if (taxId && !isUuid(taxId)) fail(422, `Pajak pada baris ${i + 1} tidak valid.`);
    const tax = taxId ? tmap.get(taxId) : null;
    if (taxId && !tax) fail(422, `Pajak pada baris ${i + 1} tidak ditemukan.`);
    const quantity = decimal(raw.quantity, { label: `Qty baris ${i + 1}`, min: 0.0001, max: 1e9, required: true });
    const unitPrice = decimal(raw.unit_price ?? product?.cost_price ?? 0, { label: `Harga baris ${i + 1}`, min: 0, max: 1e13 });
    if (!allowZeroPrice && unitPrice <= 0) fail(422, `Harga baris ${i + 1} wajib diisi.`);
    const discountPercent = decimal(raw.discount_percent, { label: `Diskon baris ${i + 1}`, min: 0, max: 100 });
    const gross = quantity * unitPrice;
    const amountDiscount = round2((gross * discountPercent) / 100);
    const amountUntaxed = round2(gross - amountDiscount);
    const rate = tax ? Number(tax.rate) : 0;
    const amountTax = round2((amountUntaxed * rate) / 100);
    totals.amount_untaxed += amountUntaxed; totals.amount_discount += amountDiscount; totals.amount_tax += amountTax;
    return {
      sequence: (i + 1) * 10, product_id: product?.id || null, product_type: product?.product_type || (raw.product_type === 'goods' ? 'goods' : 'service'),
      description: text(raw.description || product?.name, { label: `Deskripsi baris ${i + 1}`, max: 1000, required: true }),
      quantity, uom_name: text(raw.uom_name || product?.uom_name || '', { label: 'Satuan', max: 60 }), unit_price: unitPrice, discount_percent: discountPercent,
      tax_id: tax?.id || null, tax_name: tax?.name || '', tax_rate: rate,
      amount_discount: amountDiscount, amount_untaxed: amountUntaxed, amount_tax: amountTax, amount_total: round2(amountUntaxed + amountTax),
      requisition_line_id: raw.requisition_line_id || null, order_line_id: raw.order_line_id || null,
    };
  });
  for (const k of Object.keys(totals)) totals[k] = round2(totals[k]);
  totals.amount_total = round2(totals.amount_untaxed + totals.amount_tax);
  return { lines, totals };
}

const ORDER_LINE_COLS = ['sequence', 'requisition_line_id', 'product_id', 'product_type', 'description', 'quantity', 'uom_name', 'unit_price', 'discount_percent', 'tax_id', 'tax_name', 'tax_rate', 'amount_discount', 'amount_untaxed', 'amount_tax', 'amount_total'];
const BILL_LINE_COLS = ['sequence', 'order_line_id', 'product_id', 'description', 'quantity', 'uom_name', 'unit_price', 'discount_percent', 'tax_id', 'tax_name', 'tax_rate', 'amount_discount', 'amount_untaxed', 'amount_tax', 'amount_total'];

export async function replaceLines(db, table, documentId, lines) {
  const cols = table === 'order_lines' ? ORDER_LINE_COLS : BILL_LINE_COLS;
  await db.query(`DELETE FROM procurement.${table} WHERE document_id = $1`, [documentId]);
  for (const l of lines) {
    await db.query(`INSERT INTO procurement.${table}(document_id, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')})`,
      [documentId, ...cols.map((c) => l[c] ?? null)]);
  }
}

export async function getLines(db, table, documentId) {
  const { rows } = await db.query(`SELECT * FROM procurement.${table} WHERE document_id = $1 ORDER BY sequence, id`, [documentId]);
  return rows;
}

export async function getSupplier(db, orgId, id) {
  if (!isUuid(id)) fail(422, 'Supplier wajib dipilih.');
  const { rows } = await db.query(`SELECT * FROM procurement.suppliers WHERE id = $1 AND organization_id = $2`, [id, orgId]);
  if (!rows.length) fail(422, 'Supplier tidak ditemukan.');
  if (!rows[0].active) fail(422, 'Supplier tidak aktif.');
  return rows[0];
}

export async function inventoryEnabled(db, orgId) {
  const { rows } = await db.query(
    `SELECT 1 FROM core.organization_modules om JOIN core.modules m USING (module_key)
      WHERE om.organization_id = $1 AND om.module_key = 'inventory' AND om.enabled AND m.status = 'available'`, [orgId]);
  return rows.length > 0;
}

export { catalog };
