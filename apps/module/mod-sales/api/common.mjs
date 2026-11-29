// Shared Sales helpers: defaults, settings, line computation, document history.
import { pool } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { fail, isUuid, text, decimal } from '../../../platform/lib/http.mjs';
import { getOrgSetting, baseCurrency } from '../../../platform/lib/settings.mjs';
import { recordScope } from '../../../platform/lib/session.mjs';

export const MODULE = 'sales';
export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
export { todayIso };
export function addDays(iso, days) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}

export const SEQUENCES = {
  quotation: { key: 'sales.quotation', prefix: 'SQ' },
  order: { key: 'sales.order', prefix: 'SO' },
  invoice: { key: 'sales.invoice', prefix: 'INV' },
  credit_note: { key: 'sales.credit_note', prefix: 'RINV' },
  delivery: { key: 'sales.delivery', prefix: 'DO' },
  payment: { key: 'sales.payment', prefix: 'PAY' },
};

export const DEFAULT_SETTINGS = {
  quotation_validity_days: 30,
  quotation_approval_threshold: 0, // 0 = no amount-based approval
  max_discount_without_approval: 0, // 0 = discounts never require approval
  default_terms: '',
};

export async function salesSettings(orgId, db = pool) {
  const stored = await getOrgSetting(orgId, 'sales', db);
  const out = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (stored[k] === undefined || stored[k] === '') continue;
    out[k] = typeof DEFAULT_SETTINGS[k] === 'number' ? Number(stored[k]) || 0 : String(stored[k]);
  }
  out.currency = await baseCurrency(orgId, db);
  return out;
}

/** Seed units, taxes and payment terms the first time an organization uses Sales. */
export async function ensureDefaults(orgId) {
  const { rows } = await pool.query(
    `SELECT (SELECT count(*) FROM sales.uoms WHERE organization_id = $1) AS uoms,
            (SELECT count(*) FROM sales.taxes WHERE organization_id = $1) AS taxes,
            (SELECT count(*) FROM sales.payment_terms WHERE organization_id = $1) AS terms`, [orgId]);
  const c = rows[0];
  if (!c.uoms) {
    await pool.query(
      `INSERT INTO sales.uoms(organization_id, name) SELECT $1, n FROM unnest($2::text[]) n ON CONFLICT DO NOTHING`,
      [orgId, ['Unit', 'Pcs', 'Set', 'Box', 'Lot', 'Kg', 'Liter', 'Meter', 'Jam', 'Hari', 'Bulan']]);
  }
  if (!c.taxes) {
    await pool.query(
      `INSERT INTO sales.taxes(organization_id, name, rate, is_default) VALUES ($1, 'PPN 11%', 11, false), ($1, 'PPN 12%', 12, false), ($1, 'Non-PPN 0%', 0, false)
       ON CONFLICT DO NOTHING`, [orgId]);
  }
  if (!c.terms) {
    await pool.query(
      `INSERT INTO sales.payment_terms(organization_id, name, days) VALUES ($1, 'Tunai / Immediate', 0), ($1, 'Net 14', 14), ($1, 'Net 30', 30), ($1, 'Net 45', 45), ($1, 'Net 60', 60)
       ON CONFLICT DO NOTHING`, [orgId]);
  }
}

/** Record-scope filter on salesperson for list queries ('own' scope). */
export function ownScope(session, resource) {
  return recordScope(session, `sales.${resource}`) === 'own' ? session.user.id : null;
}

export async function logDocEvent(db, session, documentType, documentId, eventType, summary, payload = {}) {
  await db.query(
    `INSERT INTO sales.document_events(organization_id, document_type, document_id, event_type, summary, payload, actor_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [session.organization.id, documentType, documentId, eventType, String(summary).slice(0, 500), JSON.stringify(payload), session.user.id]);
}

export async function docEvents(orgId, documentType, documentId) {
  const { rows } = await pool.query(
    `SELECT e.id, e.event_type, e.summary, e.payload, e.created_at, u.full_name AS actor_name
       FROM sales.document_events e LEFT JOIN core.users u ON u.id = e.actor_id
      WHERE e.organization_id = $1 AND e.document_type = $2 AND e.document_id = $3 ORDER BY e.created_at DESC LIMIT 200`,
    [orgId, documentType, documentId]);
  return rows;
}

/** Notify users who can approve Sales documents in the organization. */
export async function notifyApprovers(db, session, title, body, link) {
  await db.query(
    `INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link)
     SELECT $1, u.id, 'sales', $2, $3, $4
       FROM core.memberships m JOIN core.users u ON u.id = m.user_id
      WHERE m.organization_id = $1 AND m.status = 'active' AND u.status = 'active' AND u.id <> $5
        AND (m.role IN ('admin','owner','platform_owner') OR u.is_platform_owner
             OR EXISTS (SELECT 1 FROM core.role_permissions rp WHERE rp.role_id = m.role_id AND rp.effect = 'allow'
                         AND rp.permission_key IN ('sales.approve','sales.*','*')))`,
    [session.organization.id, title, body, link, session.user.id]);
}

export async function notifyUser(db, session, userId, title, body, link) {
  if (!userId || userId === session.user.id) return;
  await db.query(
    `INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1, $2, 'sales', $3, $4, $5)`,
    [session.organization.id, userId, title, body, link]);
}

/**
 * Validate and price document lines. Product, unit and tax snapshots are
 * resolved server-side; client amounts are ignored.
 */
export async function priceLines(db, orgId, rawLines) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) fail(422, 'Dokumen wajib memiliki minimal satu baris produk/jasa.');
  if (rawLines.length > 200) fail(422, 'Maksimal 200 baris per dokumen.');
  const productIds = [...new Set(rawLines.map((l) => l?.product_id).filter(Boolean))];
  const taxIds = [...new Set(rawLines.map((l) => l?.tax_id).filter(Boolean))];
  if ([...productIds, ...taxIds].some((id) => !isUuid(id))) fail(422, 'Referensi produk atau pajak tidak valid.');
  const [products, taxes] = await Promise.all([
    productIds.length ? db.query(
      `SELECT p.id, p.name, p.active, u.name AS uom_name FROM sales.products p LEFT JOIN sales.uoms u ON u.id = p.uom_id
        WHERE p.organization_id = $1 AND p.id = ANY($2::uuid[])`, [orgId, productIds]) : { rows: [] },
    taxIds.length ? db.query(`SELECT id, name, rate FROM sales.taxes WHERE organization_id = $1 AND id = ANY($2::uuid[])`, [orgId, taxIds]) : { rows: [] },
  ]);
  const productMap = new Map(products.rows.map((p) => [p.id, p]));
  const taxMap = new Map(taxes.rows.map((t) => [t.id, t]));
  const totals = { amount_untaxed: 0, amount_discount: 0, amount_tax: 0, amount_total: 0 };
  let maxDiscount = 0;
  const lines = rawLines.map((raw, i) => {
    if (!raw || typeof raw !== 'object') fail(422, `Baris ${i + 1} tidak valid.`);
    const product = raw.product_id ? productMap.get(raw.product_id) : null;
    if (raw.product_id && !product) fail(422, `Produk pada baris ${i + 1} tidak ditemukan.`);
    const tax = raw.tax_id ? taxMap.get(raw.tax_id) : null;
    if (raw.tax_id && !tax) fail(422, `Pajak pada baris ${i + 1} tidak ditemukan.`);
    const description = text(raw.description || product?.name, { label: `Deskripsi baris ${i + 1}`, max: 1000, required: true });
    const quantity = decimal(raw.quantity, { label: `Qty baris ${i + 1}`, min: 0.0001, max: 1e9, required: true });
    const unitPrice = decimal(raw.unit_price, { label: `Harga baris ${i + 1}`, min: 0, max: 1e13, required: true });
    const discountPercent = decimal(raw.discount_percent, { label: `Diskon baris ${i + 1}`, min: 0, max: 100, places: 4 });
    const gross = quantity * unitPrice;
    const amountDiscount = round2((gross * discountPercent) / 100);
    const amountUntaxed = round2(gross - amountDiscount);
    const taxRate = tax ? Number(tax.rate) : 0;
    const amountTax = round2((amountUntaxed * taxRate) / 100);
    maxDiscount = Math.max(maxDiscount, discountPercent);
    totals.amount_untaxed += amountUntaxed; totals.amount_discount += amountDiscount; totals.amount_tax += amountTax;
    return {
      sequence: (i + 1) * 10, product_id: product ? raw.product_id : null, description, quantity,
      uom_name: text(raw.uom_name || product?.uom_name || '', { label: 'Satuan', max: 60 }),
      unit_price: unitPrice, discount_percent: discountPercent,
      tax_id: tax ? raw.tax_id : null, tax_name: tax?.name || '', tax_rate: taxRate,
      amount_discount: amountDiscount, amount_untaxed: amountUntaxed, amount_tax: amountTax, amount_total: round2(amountUntaxed + amountTax),
      ...(raw.order_line_id ? { order_line_id: raw.order_line_id } : {}),
    };
  });
  for (const k of Object.keys(totals)) totals[k] = round2(totals[k]);
  totals.amount_total = round2(totals.amount_untaxed + totals.amount_tax);
  return { lines, totals, maxDiscount };
}

const LINE_COLUMNS = ['sequence', 'product_id', 'description', 'quantity', 'uom_name', 'unit_price', 'discount_percent', 'tax_id', 'tax_name', 'tax_rate', 'amount_discount', 'amount_untaxed', 'amount_tax', 'amount_total'];

export async function replaceLines(db, table, documentId, lines, extraColumns = []) {
  await db.query(`DELETE FROM sales.${table} WHERE document_id = $1`, [documentId]);
  const columns = [...LINE_COLUMNS, ...extraColumns];
  const out = [];
  for (const line of lines) {
    const values = columns.map((c) => line[c] ?? (c.startsWith('qty_') ? 0 : null));
    const placeholders = values.map((_, i) => `$${i + 2}`).join(', ');
    const { rows } = await db.query(
      `INSERT INTO sales.${table}(document_id, ${columns.join(', ')}) VALUES ($1, ${placeholders}) RETURNING *`, [documentId, ...values]);
    out.push(rows[0]);
  }
  return out;
}

export async function getLines(db, table, documentId) {
  const { rows } = await db.query(`SELECT * FROM sales.${table} WHERE document_id = $1 ORDER BY sequence, id`, [documentId]);
  return rows;
}

/** Load a CRM customer through the CRM contract and return the document snapshot. */
export async function customerSnapshot(crmContract, orgId, customerId, db) {
  if (!isUuid(customerId)) fail(422, 'Customer wajib dipilih.');
  const customer = await crmContract.getCustomer(orgId, customerId, db);
  if (!customer) fail(422, 'Customer tidak ditemukan atau sudah diarsipkan di CRM.');
  return {
    customer_id: customer.id, customer_name: customer.name, customer_email: customer.email || '',
    customer_phone: customer.phone || '', customer_address: customer.address || '',
  };
}

export async function paymentTermDays(db, orgId, termId) {
  if (!termId) return 0;
  if (!isUuid(termId)) fail(422, 'Payment term tidak valid.');
  const { rows } = await db.query(`SELECT days FROM sales.payment_terms WHERE id = $1 AND organization_id = $2`, [termId, orgId]);
  if (!rows.length) fail(422, 'Payment term tidak ditemukan.');
  return rows[0].days;
}

export async function assertSalesperson(db, orgId, userId) {
  if (!userId) return null;
  if (!isUuid(userId)) fail(422, 'Salesperson tidak valid.');
  const { rows } = await db.query(
    `SELECT 1 FROM core.memberships m JOIN core.users u ON u.id = m.user_id WHERE m.user_id = $1 AND m.organization_id = $2 AND m.status = 'active' AND u.status = 'active'`,
    [userId, orgId]);
  if (!rows.length) fail(422, 'Salesperson bukan anggota aktif organisasi ini.');
  return userId;
}

export const STATUS_LABELS = {
  quotation: { draft: 'Draft', pending_approval: 'Menunggu Persetujuan', approved: 'Disetujui', sent: 'Terkirim', accepted: 'Diterima', rejected: 'Ditolak Customer', cancelled: 'Dibatalkan', superseded: 'Direvisi', expired: 'Kedaluwarsa' },
  order: { confirmed: 'Dikonfirmasi', done: 'Selesai', cancelled: 'Dibatalkan' },
  invoice: { draft: 'Draft', posted: 'Posted', cancelled: 'Dibatalkan' },
};
