// Sales contract for other modules: read-only product catalog snapshots.
// Inventory (and later Procurement) use this instead of querying sales tables.
import { pool } from '../../../platform/lib/db.mjs';
import { fail, text, dateValue } from '../../../platform/lib/http.mjs';
import { audit } from '../../../platform/lib/audit.mjs';
import { contract as crm } from '../../mod-crm/api/module.mjs';
import { MODULE, todayIso, salesSettings, ensureDefaults, logDocEvent, priceLines, replaceLines, customerSnapshot } from './common.mjs';

const SELECT = `SELECT p.id, p.sku, p.name, p.product_type, p.active, p.cost_price, p.sale_price, p.tax_id, COALESCE(u.name, '') AS uom_name, c.name AS category_name
                  FROM sales.products p LEFT JOIN sales.uoms u ON u.id = p.uom_id LEFT JOIN sales.product_categories c ON c.id = p.category_id`;

export const contract = {
  /**
   * Create a draft customer invoice on behalf of another module (e.g. project
   * billing). The draft is reviewed and posted in Sales as usual; Sales
   * publishes sales.invoice.posted / sales.invoice.cancelled for it.
   * lines: [{ product_id?, description, quantity, unit_price, tax_id }]; due_days sets the due date.
   */
  async createDraftInvoice(client, session, { customer_id, lines, notes = '', invoice_date = null, source_label = '', due_days = 0 }) {
    const orgId = session.organization.id;
    const enabled = await client.query(
      `SELECT 1 FROM core.organization_modules om JOIN core.modules m USING (module_key)
        WHERE om.organization_id = $1 AND om.module_key = 'sales' AND om.enabled AND m.status = 'available'`, [orgId]);
    if (!enabled.rowCount) fail(409, 'Modul Sales tidak aktif untuk organisasi ini, sehingga invoice tidak dapat dibuat.');
    await ensureDefaults(orgId);
    const customer = await customerSnapshot(crm, orgId, customer_id, client);
    const { lines: priced, totals } = await priceLines(client, orgId, lines);
    const settings = await salesSettings(orgId, client);
    const date = dateValue(invoice_date, { label: 'Tanggal invoice' }) || todayIso();
    const dueDays = Math.min(365, Math.max(0, Number.parseInt(due_days, 10) || 0));
    const due = new Date(date + 'T00:00:00Z'); due.setUTCDate(due.getUTCDate() + dueDays);
    const { rows } = await client.query(
      `INSERT INTO sales.invoices(organization_id, customer_id, customer_name, customer_email, customer_address, invoice_date, due_date, currency,
         notes, amount_untaxed, amount_discount, amount_tax, amount_total, amount_residual, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$14,$7,$8,$9,$10,$11,$12,$12,$13,$13) RETURNING id, currency, amount_total`,
      [orgId, customer.customer_id, customer.customer_name, customer.customer_email, customer.customer_address, date, settings.currency,
        text(notes, { label: 'Catatan', max: 5000 }), totals.amount_untaxed, totals.amount_discount, totals.amount_tax, totals.amount_total, session.user.id, due.toISOString().slice(0, 10)]);
    await replaceLines(client, 'invoice_lines', rows[0].id, priced);
    await logDocEvent(client, session, 'invoice', rows[0].id, 'created', `Invoice draft dibuat dari ${source_label || 'modul lain'}`);
    await audit(client, session, { action: 'CREATE', resourceType: 'sales.invoice', resourceId: rows[0].id, summary: `Draft invoice from ${source_label || 'another module'}`, metadata: { amount_total: Number(totals.amount_total) }, moduleKey: MODULE });
    return { id: rows[0].id, currency: rows[0].currency, amount_total: Number(rows[0].amount_total), link: `/sales/invoices/${rows[0].id}` };
  },
  /** Status of invoices created on behalf of another module: number, status, payment state, totals. */
  async invoiceStates(orgId, ids, db = pool) {
    if (!ids.length) return [];
    const { rows } = await db.query(`SELECT id, number, status, payment_state, invoice_date, due_date, amount_total, amount_residual, currency FROM sales.invoices WHERE organization_id = $1 AND id = ANY($2::uuid[])`, [orgId, ids]);
    return rows;
  },
  /** Products by id (any status). */
  async getProducts(orgId, ids, db = pool) {
    if (!ids.length) return [];
    const { rows } = await db.query(`${SELECT} WHERE p.organization_id = $1 AND p.id = ANY($2::uuid[])`, [orgId, ids]);
    return rows;
  },
  /** Active products and services matching a search (purchasing lookups). */
  async searchProducts(orgId, q = '', limit = 20, db = pool) {
    const { rows } = await db.query(
      `${SELECT} WHERE p.organization_id = $1 AND p.active AND ($2 = '' OR p.name ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%')
        ORDER BY lower(p.name) LIMIT $3`, [orgId, q, limit]);
    return rows;
  },
  /** Taxes of the organization (shared by sales and purchasing documents). */
  async getTaxes(orgId, db = pool) {
    const { rows } = await db.query(`SELECT id, name, rate, active, is_default FROM sales.taxes WHERE organization_id = $1 ORDER BY rate, name`, [orgId]);
    return rows;
  },
  /** Active goods (stockable products), paginated, for stock lists and lookups. */
  async listGoods(orgId, { q = '', limit = 25, offset = 0, ids = null } = {}, db = pool) {
    const values = [orgId, q];
    let extra = '';
    if (ids) { values.push(ids); extra = `AND p.id = ANY($${values.length}::uuid[])`; }
    const where = `p.organization_id = $1 AND p.active AND p.product_type = 'goods'
                   AND ($2 = '' OR p.name ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%') ${extra}`;
    const [count, rows] = await Promise.all([
      db.query(`SELECT count(*) AS total FROM sales.products p WHERE ${where}`, values),
      db.query(`${SELECT} WHERE ${where} ORDER BY lower(p.name) LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
    ]);
    return { rows: rows.rows, total: count.rows[0].total };
  },
};
