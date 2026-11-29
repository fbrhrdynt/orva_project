// ORVA Sales module: routing, reports, Console summary and global search.
import { pool } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { baseCurrency } from '../../../platform/lib/settings.mjs';
import { MODULE, ownScope } from './common.mjs';
import * as md from './masterdata.mjs';
import * as doc from './documents.mjs';
import { emailDraft, sendEmail } from './email.mjs';
import { subscribe } from '../../../platform/lib/audit.mjs';
export { contract } from './contract.mjs';

export const key = MODULE;

async function computeReports(session, months = 6) {
  const org = session.organization.id;
  const own = ownScope(session, 'orders');
  const ownSql = own ? `AND o.salesperson_id = '${own}'` : '';
  const [monthly, topCustomers, topProducts, funnel, aging, totals] = await Promise.all([
    pool.query(
      `SELECT to_char(m, 'YYYY-MM') AS month,
              COALESCE((SELECT sum(o.amount_total) FROM sales.orders o WHERE o.organization_id = $1 AND o.status <> 'cancelled' ${ownSql}
                         AND date_trunc('month', o.order_date) = m), 0) AS ordered,
              COALESCE((SELECT sum(CASE WHEN i.move_type = 'credit_note' THEN -i.amount_total ELSE i.amount_total END) FROM sales.invoices i
                         WHERE i.organization_id = $1 AND i.status = 'posted' AND date_trunc('month', i.invoice_date) = m), 0) AS invoiced,
              COALESCE((SELECT sum(p.amount) FROM sales.payments p WHERE p.organization_id = $1 AND p.status = 'posted'
                         AND date_trunc('month', p.payment_date) = m), 0) AS collected
         FROM generate_series(date_trunc('month', CURRENT_DATE) - make_interval(months => $2 - 1), date_trunc('month', CURRENT_DATE), interval '1 month') AS m
        ORDER BY m`, [org, months]),
    pool.query(
      `SELECT o.customer_id, o.customer_name, count(*) AS orders, sum(o.amount_total) AS amount
         FROM sales.orders o WHERE o.organization_id = $1 AND o.status <> 'cancelled' AND o.order_date >= CURRENT_DATE - interval '12 months' ${ownSql}
        GROUP BY 1, 2 ORDER BY amount DESC LIMIT 5`, [org]),
    pool.query(
      `SELECT COALESCE(p.name, l.description) AS name, p.sku, sum(l.quantity) AS quantity, sum(l.amount_untaxed) AS amount
         FROM sales.order_lines l JOIN sales.orders o ON o.id = l.document_id LEFT JOIN sales.products p ON p.id = l.product_id
        WHERE o.organization_id = $1 AND o.status <> 'cancelled' AND o.order_date >= CURRENT_DATE - interval '12 months' ${ownSql}
        GROUP BY 1, 2 ORDER BY amount DESC LIMIT 5`, [org]),
    pool.query(
      `SELECT count(*) FILTER (WHERE status NOT IN ('superseded')) AS total,
              count(*) FILTER (WHERE status = 'accepted') AS accepted,
              count(*) FILTER (WHERE status IN ('rejected','cancelled')) AS lost,
              count(*) FILTER (WHERE status IN ('draft','pending_approval','approved','sent') AND valid_until >= CURRENT_DATE) AS open,
              COALESCE(sum(amount_total) FILTER (WHERE status IN ('draft','pending_approval','approved','sent') AND valid_until >= CURRENT_DATE), 0) AS open_value,
              count(*) FILTER (WHERE status = 'pending_approval') AS pending_approval
         FROM sales.quotations q WHERE q.organization_id = $1 AND q.quotation_date >= CURRENT_DATE - interval '12 months'
         ${own ? `AND q.salesperson_id = '${own}'` : ''}`, [org]),
    pool.query(
      `SELECT COALESCE(sum(amount_residual) FILTER (WHERE due_date >= CURRENT_DATE), 0) AS not_due,
              COALESCE(sum(amount_residual) FILTER (WHERE CURRENT_DATE - due_date BETWEEN 1 AND 30), 0) AS d1_30,
              COALESCE(sum(amount_residual) FILTER (WHERE CURRENT_DATE - due_date BETWEEN 31 AND 60), 0) AS d31_60,
              COALESCE(sum(amount_residual) FILTER (WHERE CURRENT_DATE - due_date BETWEEN 61 AND 90), 0) AS d61_90,
              COALESCE(sum(amount_residual) FILTER (WHERE CURRENT_DATE - due_date > 90), 0) AS d90_plus,
              COALESCE(sum(amount_residual), 0) AS total,
              count(*) FILTER (WHERE due_date < CURRENT_DATE) AS overdue_count
         FROM sales.invoices WHERE organization_id = $1 AND status = 'posted' AND move_type = 'invoice' AND payment_state IN ('not_paid','partial')`, [org]),
    pool.query(
      `SELECT COALESCE(sum(o.amount_total) FILTER (WHERE date_trunc('month', o.order_date) = date_trunc('month', CURRENT_DATE)), 0) AS month_orders,
              count(*) FILTER (WHERE o.status = 'confirmed' AND EXISTS (SELECT 1 FROM sales.order_lines l WHERE l.document_id = o.id AND l.qty_delivered < l.quantity)) AS to_deliver,
              count(*) FILTER (WHERE o.status <> 'cancelled' AND EXISTS (SELECT 1 FROM sales.order_lines l WHERE l.document_id = o.id AND l.qty_invoiced < l.quantity)) AS to_invoice
         FROM sales.orders o WHERE o.organization_id = $1 AND o.status <> 'cancelled' ${ownSql}`, [org]),
  ]);
  const f = funnel.rows[0];
  const decided = Number(f.accepted) + Number(f.lost);
  return {
    currency: await baseCurrency(org),
    monthly: monthly.rows,
    top_customers: topCustomers.rows,
    top_products: topProducts.rows,
    quotations: { ...f, conversion_rate: decided ? (Number(f.accepted) / decided) * 100 : 0 },
    receivables: aging.rows[0],
    orders: totals.rows[0],
  };
}

async function reports(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const months = Math.min(24, Math.max(3, Number.parseInt(url.searchParams.get('months') || '6', 10) || 6));
  return { data: await computeReports(s, months) };
}

const match = createRouter('/api/sales', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM sales.quotations LIMIT 1'); return { status: 'ok', module: 'sales' }; }],
  // master data
  ['GET', '/products', md.listProducts],
  ['POST', '/products', md.createProduct],
  ['GET', '/products/:id', md.getProduct],
  ['PUT', '/products/:id', md.updateProduct],
  ['POST', '/products/:id/archive', (req, url, p) => md.setProductActive(req, url, p, false)],
  ['POST', '/products/:id/restore', (req, url, p) => md.setProductActive(req, url, p, true)],
  ['GET', '/catalog/:catalog', md.listCatalog],
  ['POST', '/catalog/:catalog', md.saveCatalog],
  ['PUT', '/catalog/:catalog/:id', md.saveCatalog],
  ['GET', '/settings', md.getSettings],
  ['PUT', '/settings', md.putSettings],
  // lookups (CRM data through the CRM contract)
  ['GET', '/lookup/customers', doc.lookupCustomers],
  ['GET', '/lookup/opportunities', doc.lookupOpportunities],
  ['GET', '/lookup/salespeople', doc.lookupSalespeople],
  // quotations
  ['GET', '/quotations', doc.listQuotations],
  ['POST', '/quotations', doc.createQuotation],
  ['GET', '/quotations/:id', doc.getQuotation],
  ['PUT', '/quotations/:id', doc.updateQuotation],
  ['POST', '/quotations/:id/actions/:action', doc.quotationAction],
  // orders
  ['GET', '/orders', doc.listOrders],
  ['POST', '/orders', doc.createDirectOrder],
  ['GET', '/orders/:id', doc.getOrder],
  ['PUT', '/orders/:id', doc.updateOrder],
  ['POST', '/orders/:id/actions/:action', doc.orderAction],
  // invoices & payments
  ['GET', '/invoices', doc.listInvoices],
  ['GET', '/invoices/:id', doc.getInvoice],
  ['PUT', '/invoices/:id', doc.updateInvoice],
  ['POST', '/invoices/:id/actions/:action', doc.invoiceAction],
  ['GET', '/payments', doc.listPayments],
  ['POST', '/payments/:id/cancel', doc.cancelPayment],
  // email to customers
  ...['quotations', 'orders', 'invoices'].flatMap((kind) => [
    ['GET', `/${kind}/:id/email`, (req, url, p) => emailDraft(req, url, { kind, id: p.id })],
    ['POST', `/${kind}/:id/email`, (req, url, p) => sendEmail(req, url, { kind, id: p.id })],
  ]),
  // reports
  ['GET', '/reports', reports],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/sales/')) return false;
  return dispatch(match, req, res, pathname, 'Sales');
}

export async function summary(session) {
  const r = await computeReports(session, 6);
  const recent = await pool.query(
    `SELECT * FROM (
       SELECT 'quotation' AS kind, q.id, q.number, q.customer_name, q.amount_total, q.currency, q.status, q.updated_at FROM sales.quotations q WHERE q.organization_id = $1 AND q.status <> 'superseded'
       UNION ALL SELECT 'order', o.id, o.number, o.customer_name, o.amount_total, o.currency, o.status, o.updated_at FROM sales.orders o WHERE o.organization_id = $1
       UNION ALL SELECT 'invoice', i.id, COALESCE(i.number, 'Draft'), i.customer_name, i.amount_total, i.currency, i.status || ':' || i.payment_state, i.updated_at FROM sales.invoices i WHERE i.organization_id = $1
     ) d ORDER BY updated_at DESC LIMIT 8`, [session.organization.id]);
  return {
    title: 'Sales',
    currency: r.currency,
    kpis: [
      { key: 'month_orders', label: 'Penjualan bulan ini', value: Number(r.orders.month_orders), format: 'currency', link: '/sales/orders' },
      { key: 'open_quotations', label: 'Quotation terbuka', value: Number(r.quotations.open_value), format: 'currency', hint: `${r.quotations.open} dokumen`, link: '/sales/quotations?status=open' },
      { key: 'receivables', label: 'Piutang belum lunas', value: Number(r.receivables.total), format: 'currency', hint: `${r.receivables.overdue_count} jatuh tempo`, tone: Number(r.receivables.overdue_count) ? 'warning' : 'neutral', link: '/sales/invoices?status=unpaid' },
      { key: 'to_deliver', label: 'Order perlu dikirim', value: Number(r.orders.to_deliver), format: 'number', link: '/sales/orders?progress=to_deliver' },
    ],
    monthly: r.monthly,
    approvals: Number(r.quotations.pending_approval),
    recent: recent.rows,
  };
}

export async function search(session, q) {
  const { rows } = await pool.query(
    `SELECT * FROM (
       SELECT 'Quotation' AS type, number AS label, customer_name AS hint, '/sales/quotations/' || id AS link, updated_at FROM sales.quotations
        WHERE organization_id = $1 AND (number ILIKE '%' || $2 || '%' OR customer_name ILIKE '%' || $2 || '%')
       UNION ALL SELECT 'Sales Order', number, customer_name, '/sales/orders/' || id, updated_at FROM sales.orders
        WHERE organization_id = $1 AND (number ILIKE '%' || $2 || '%' OR customer_name ILIKE '%' || $2 || '%' OR customer_reference ILIKE '%' || $2 || '%')
       UNION ALL SELECT CASE WHEN move_type = 'credit_note' THEN 'Credit Note' ELSE 'Invoice' END, COALESCE(number, 'Draft'), customer_name, '/sales/invoices/' || id, updated_at FROM sales.invoices
        WHERE organization_id = $1 AND (number ILIKE '%' || $2 || '%' OR customer_name ILIKE '%' || $2 || '%')
       UNION ALL SELECT 'Produk', sku || ' · ' || name, product_type, '/sales/products/' || id, updated_at FROM sales.products
        WHERE organization_id = $1 AND active AND (name ILIKE '%' || $2 || '%' OR sku ILIKE '%' || $2 || '%')
     ) r ORDER BY updated_at DESC LIMIT 15`, [session.organization.id, q]);
  return rows.map((r) => ({ module_key: key, type: r.type, label: r.label, hint: r.hint, link: r.link }));
}

export function init() {
  subscribe('inventory.delivery.done', doc.applyInventoryDelivery);
}

export { analytics } from './analytics.mjs';
