// ORVA Procurement module: routing, reports, Console summary/search, events.
import { pool } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { subscribe } from '../../../platform/lib/audit.mjs';
import { baseCurrency } from '../../../platform/lib/settings.mjs';
import { MODULE } from './common.mjs';
import * as d from './documents.mjs';

export const key = MODULE;

async function computeReports(orgId, months = 6) {
  const [monthly, suppliers, payables, counts] = await Promise.all([
    pool.query(
      `SELECT to_char(m, 'YYYY-MM') AS month,
              COALESCE((SELECT sum(o.amount_total) FROM procurement.orders o WHERE o.organization_id = $1 AND o.status IN ('purchase','done') AND date_trunc('month', o.confirmed_at) = m), 0) AS ordered,
              COALESCE((SELECT sum(CASE WHEN b.move_type = 'debit_note' THEN -b.amount_total ELSE b.amount_total END) FROM procurement.bills b WHERE b.organization_id = $1 AND b.status = 'posted' AND date_trunc('month', b.bill_date) = m), 0) AS billed,
              COALESCE((SELECT sum(p.amount) FROM procurement.payments p WHERE p.organization_id = $1 AND p.status = 'posted' AND date_trunc('month', p.payment_date) = m), 0) AS paid
         FROM generate_series(date_trunc('month', CURRENT_DATE) - make_interval(months => $2 - 1), date_trunc('month', CURRENT_DATE), interval '1 month') m ORDER BY m`, [orgId, months]),
    d.supplierPerformance(orgId),
    pool.query(
      `SELECT COALESCE(sum(amount_residual) FILTER (WHERE due_date >= CURRENT_DATE), 0) AS not_due,
              COALESCE(sum(amount_residual) FILTER (WHERE CURRENT_DATE - due_date BETWEEN 1 AND 30), 0) AS d1_30,
              COALESCE(sum(amount_residual) FILTER (WHERE CURRENT_DATE - due_date BETWEEN 31 AND 60), 0) AS d31_60,
              COALESCE(sum(amount_residual) FILTER (WHERE CURRENT_DATE - due_date > 60), 0) AS d60_plus,
              COALESCE(sum(amount_residual), 0) AS total, count(*) FILTER (WHERE due_date < CURRENT_DATE) AS overdue_count
         FROM procurement.bills WHERE organization_id = $1 AND status = 'posted' AND move_type = 'bill' AND payment_state IN ('not_paid','partial')`, [orgId]),
    pool.query(
      `SELECT (SELECT count(*) FROM procurement.requisitions WHERE organization_id = $1 AND status = 'submitted') AS pr_pending,
              (SELECT count(*) FROM procurement.requisitions WHERE organization_id = $1 AND status = 'approved') AS pr_approved,
              (SELECT count(*) FROM procurement.orders WHERE organization_id = $1 AND status IN ('draft','sent')) AS rfq_open,
              (SELECT count(*) FROM procurement.orders WHERE organization_id = $1 AND status = 'pending_approval') AS po_pending,
              (SELECT count(*) FROM procurement.orders o WHERE organization_id = $1 AND status = 'purchase' AND EXISTS (SELECT 1 FROM procurement.order_lines l WHERE l.document_id = o.id AND l.qty_received < l.quantity)) AS to_receive,
              (SELECT count(*) FROM procurement.orders o WHERE organization_id = $1 AND status = 'purchase' AND expected_date < CURRENT_DATE AND EXISTS (SELECT 1 FROM procurement.order_lines l WHERE l.document_id = o.id AND l.qty_received < l.quantity)) AS late,
              (SELECT count(*) FROM procurement.orders o WHERE organization_id = $1 AND status IN ('purchase','done') AND EXISTS (SELECT 1 FROM procurement.order_lines l WHERE l.document_id = o.id AND l.qty_billed < l.qty_received)) AS to_bill,
              (SELECT COALESCE(sum(amount_total), 0) FROM procurement.orders WHERE organization_id = $1 AND status IN ('purchase','done') AND date_trunc('month', confirmed_at) = date_trunc('month', CURRENT_DATE)) AS month_ordered`, [orgId]),
  ]);
  return { currency: await baseCurrency(orgId), monthly: monthly.rows, suppliers, payables: payables.rows[0], counts: counts.rows[0] };
}

async function reports(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const months = Math.min(24, Math.max(3, Number.parseInt(url.searchParams.get('months') || '6', 10) || 6));
  return { data: await computeReports(s.organization.id, months) };
}

const match = createRouter('/api/procurement', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM procurement.orders LIMIT 1'); return { status: 'ok', module: 'procurement' }; }],
  ['GET', '/suppliers', d.listSuppliers],
  ['POST', '/suppliers', (req, url) => d.saveSupplier(req, url, {})],
  ['GET', '/suppliers/:id', d.getSupplierDetail],
  ['PUT', '/suppliers/:id', d.saveSupplier],
  ['GET', '/requisitions', d.listRequisitions],
  ['POST', '/requisitions', d.createRequisition],
  ['POST', '/requisitions/from-reorder', d.requisitionFromReorder],
  ['GET', '/requisitions/:id', d.getRequisition],
  ['PUT', '/requisitions/:id', d.updateRequisition],
  ['GET', '/requisitions/:id/comparison', d.comparison],
  ['POST', '/requisitions/:id/actions/:action', d.requisitionAction],
  ['GET', '/orders', d.listOrders],
  ['POST', '/orders', d.createOrder],
  ['GET', '/orders/:id', d.getOrder],
  ['PUT', '/orders/:id', d.updateOrder],
  ['POST', '/orders/:id/actions/:action', d.orderAction],
  ['GET', '/bills', d.listBills],
  ['GET', '/bills/:id', d.getBill],
  ['PUT', '/bills/:id', d.updateBill],
  ['POST', '/bills/:id/actions/:action', d.billAction],
  ['GET', '/payments', d.listPayments],
  ['POST', '/payments/:id/cancel', d.cancelPayment],
  ['GET', '/settings', d.getSettings],
  ['PUT', '/settings', d.putSettings],
  ['GET', '/lookup/products', d.lookupProducts],
  ['GET', '/lookup/taxes', d.lookupTaxes],
  ['GET', '/reports', reports],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/procurement/')) return false;
  return dispatch(match, req, res, pathname, 'Procurement');
}

export async function summary(session) {
  const r = await computeReports(session.organization.id, 6);
  const c = r.counts;
  return {
    title: 'Procurement', currency: r.currency,
    kpis: [
      { key: 'month_ordered', label: 'Pembelian bulan ini', value: Number(c.month_ordered), format: 'currency', link: '/procurement/orders?status=purchase' },
      { key: 'approvals', label: 'Menunggu persetujuan', value: Number(c.pr_pending) + Number(c.po_pending), format: 'number', hint: `${c.pr_pending} PR · ${c.po_pending} PO`, tone: Number(c.pr_pending) + Number(c.po_pending) ? 'warning' : 'neutral', link: '/procurement/requisitions?status=submitted' },
      { key: 'to_receive', label: 'PO menunggu barang', value: Number(c.to_receive), format: 'number', hint: Number(c.late) ? `${c.late} terlambat` : '', tone: Number(c.late) ? 'warning' : 'neutral', link: '/procurement/orders?status=to_receive' },
      { key: 'payables', label: 'Hutang supplier', value: Number(r.payables.total), format: 'currency', hint: `${r.payables.overdue_count} jatuh tempo`, tone: Number(r.payables.overdue_count) ? 'warning' : 'neutral', link: '/procurement/bills?status=unpaid' },
    ],
  };
}

export async function search(session, q) {
  const { rows } = await pool.query(
    `SELECT * FROM (
       SELECT CASE WHEN po_number IS NULL THEN 'RFQ' ELSE 'Purchase Order' END AS type, COALESCE(po_number, rfq_number) AS label, supplier_name AS hint, '/procurement/orders/' || id AS link, updated_at
         FROM procurement.orders WHERE organization_id = $1 AND (rfq_number ILIKE '%' || $2 || '%' OR po_number ILIKE '%' || $2 || '%' OR supplier_name ILIKE '%' || $2 || '%')
       UNION ALL SELECT 'Purchase Requisition', number, department, '/procurement/requisitions/' || id, updated_at FROM procurement.requisitions
        WHERE organization_id = $1 AND (number ILIKE '%' || $2 || '%' OR department ILIKE '%' || $2 || '%')
       UNION ALL SELECT 'Tagihan supplier', COALESCE(number, 'Draft'), supplier_name || COALESCE(' · ' || NULLIF(supplier_invoice_number, ''), ''), '/procurement/bills/' || id, updated_at FROM procurement.bills
        WHERE organization_id = $1 AND (number ILIKE '%' || $2 || '%' OR supplier_invoice_number ILIKE '%' || $2 || '%' OR supplier_name ILIKE '%' || $2 || '%')
       UNION ALL SELECT 'Supplier', name, code, '/procurement/suppliers/' || id, updated_at FROM procurement.suppliers
        WHERE organization_id = $1 AND active AND (name ILIKE '%' || $2 || '%' OR code ILIKE '%' || $2 || '%')
     ) x ORDER BY updated_at DESC LIMIT 12`, [session.organization.id, q]);
  return rows.map((r) => ({ module_key: key, type: r.type, label: r.label, hint: r.hint, link: r.link }));
}

export function init() {
  subscribe('inventory.receipt.done', d.applyInventoryReceipt);
}

export { analytics } from './analytics.mjs';
