// Sales analytics contract (see platform/lib/analytics.mjs).
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';

export async function analytics(s, r) {
  const org = s.organization.id; const p = [org, r.from, r.to];
  const [m, q, cust, prod] = await Promise.all([
    pool.query(`SELECT to_char(invoice_date, 'YYYY-MM') AS m, sum(CASE WHEN move_type = 'credit_note' THEN -amount_untaxed ELSE amount_untaxed END) AS revenue, count(*) FILTER (WHERE move_type = 'invoice') AS invoices
                  FROM sales.invoices WHERE organization_id = $1 AND status = 'posted' AND invoice_date BETWEEN $2 AND $3 GROUP BY 1`, p),
    pool.query(`SELECT count(*) AS total, count(*) FILTER (WHERE status = 'confirmed') AS won, COALESCE(sum(amount_untaxed) FILTER (WHERE status IN ('draft','approved','sent','pending_approval')), 0) AS open_value
                  FROM sales.quotations WHERE organization_id = $1 AND quotation_date BETWEEN $2 AND $3`, p),
    pool.query(`SELECT customer_name AS label, sum(CASE WHEN move_type = 'credit_note' THEN -amount_untaxed ELSE amount_untaxed END) AS value FROM sales.invoices
                  WHERE organization_id = $1 AND status = 'posted' AND invoice_date BETWEEN $2 AND $3 GROUP BY 1 ORDER BY 2 DESC LIMIT 8`, p),
    pool.query(`SELECT l.description AS label, sum(CASE WHEN i.move_type = 'credit_note' THEN -l.amount_untaxed ELSE l.amount_untaxed END) AS value FROM sales.invoice_lines l JOIN sales.invoices i ON i.id = l.document_id
                  WHERE i.organization_id = $1 AND i.status = 'posted' AND i.invoice_date BETWEEN $2 AND $3 GROUP BY 1 ORDER BY 2 DESC LIMIT 8`, p),
  ]);
  const rows = byMonth(r.months, m.rows, ['revenue', 'invoices']);
  const revenue = rows.reduce((t, x) => t + x.revenue, 0); const invoices = rows.reduce((t, x) => t + x.invoices, 0);
  const qq = q.rows[0];
  return {
    section: 'Penjualan', order: 10,
    kpis: [
      { key: 'revenue', label: 'Penjualan (DPP)', value: num(revenue), format: 'money', hint: `${invoices} invoice`, exec: true },
      { key: 'avg', label: 'Rata-rata invoice', value: invoices ? num(revenue / invoices) : 0, format: 'money' },
      { key: 'win', label: 'Quotation jadi order', value: Number(qq.total) ? Math.round((Number(qq.won) / Number(qq.total)) * 1000) / 10 : 0, format: 'percent', hint: `${qq.won} dari ${qq.total} quotation` },
      { key: 'pipeline', label: 'Quotation terbuka', value: num(qq.open_value), format: 'money' },
    ],
    charts: [{ key: 'revenue', title: 'Penjualan per bulan', format: 'money', kind: 'column', series: [{ key: 'revenue', label: 'Penjualan' }], rows }],
    tops: [{ key: 'customers', title: 'Customer teratas', format: 'money', rows: cust.rows.map((x) => ({ label: x.label, value: num(x.value) })) },
      { key: 'products', title: 'Produk/jasa teratas', format: 'money', rows: prod.rows.map((x) => ({ label: x.label, value: num(x.value) })) }],
  };
}
