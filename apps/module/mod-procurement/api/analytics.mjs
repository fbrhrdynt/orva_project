// Procurement analytics contract.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';

export async function analytics(s, r) {
  const p = [s.organization.id, r.from, r.to];
  const [m, sup] = await Promise.all([
    pool.query(`SELECT to_char(bill_date, 'YYYY-MM') AS m, sum(CASE WHEN move_type = 'debit_note' THEN -amount_untaxed ELSE amount_untaxed END) AS purchases FROM procurement.bills
                  WHERE organization_id = $1 AND status = 'posted' AND bill_date BETWEEN $2 AND $3 GROUP BY 1`, p),
    pool.query(`SELECT supplier_name AS label, sum(CASE WHEN move_type = 'debit_note' THEN -amount_untaxed ELSE amount_untaxed END) AS value FROM procurement.bills
                  WHERE organization_id = $1 AND status = 'posted' AND bill_date BETWEEN $2 AND $3 GROUP BY 1 ORDER BY 2 DESC LIMIT 8`, p),
  ]);
  const rows = byMonth(r.months, m.rows, ['purchases']);
  return {
    section: 'Pembelian', order: 20,
    kpis: [{ key: 'purchases', label: 'Pembelian (DPP)', value: num(rows.reduce((t, x) => t + x.purchases, 0)), format: 'money', exec: true }, { key: 'suppliers', label: 'Supplier aktif', value: sup.rows.length, format: 'number' }],
    charts: [{ key: 'purchases', title: 'Pembelian per bulan', format: 'money', kind: 'column', series: [{ key: 'purchases', label: 'Pembelian' }], rows }],
    tops: [{ key: 'suppliers', title: 'Supplier teratas', format: 'money', rows: sup.rows.map((x) => ({ label: x.label, value: num(x.value) })) }],
  };
}
