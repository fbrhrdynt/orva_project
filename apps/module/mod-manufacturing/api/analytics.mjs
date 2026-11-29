// Manufacturing analytics contract: production output and cost.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';

export async function analytics(s, r) {
  const p = [s.organization.id, r.from, r.to];
  const [m, top] = await Promise.all([
    pool.query(`SELECT to_char(done_at, 'YYYY-MM') AS m, count(*) AS orders, sum(component_cost + labor_cost) AS cost FROM manufacturing.orders WHERE organization_id = $1 AND status = 'done' AND done_at::date BETWEEN $2 AND $3 GROUP BY 1`, p),
    pool.query(`SELECT product_name AS label, sum(quantity_produced) AS value FROM manufacturing.orders WHERE organization_id = $1 AND status = 'done' AND done_at::date BETWEEN $2 AND $3 GROUP BY 1 ORDER BY 2 DESC LIMIT 8`, p),
  ]);
  const rows = byMonth(r.months, m.rows, ['orders', 'cost']);
  return {
    section: 'Produksi', order: 35,
    kpis: [{ key: 'orders', label: 'Perintah produksi selesai', value: rows.reduce((t, x) => t + x.orders, 0), format: 'number' }, { key: 'cost', label: 'Biaya produksi', value: num(rows.reduce((t, x) => t + x.cost, 0)), format: 'money' }],
    charts: [{ key: 'cost', title: 'Biaya produksi per bulan', format: 'money', kind: 'column', series: [{ key: 'cost', label: 'Biaya produksi' }], rows: rows.map((x) => ({ label: x.label, cost: x.cost })) }],
    tops: [{ key: 'products', title: 'Produk paling banyak diproduksi', format: 'number', rows: top.rows.map((x) => ({ label: x.label, value: num(x.value) })) }],
  };
}
