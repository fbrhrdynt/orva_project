// Inventory analytics contract: stock value and movements.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';
import { fieldPolicy } from '../../../platform/lib/access.mjs';

export async function analytics(s, r) {
  const org = s.organization.id;
  const [m, val, top] = await Promise.all([
    pool.query(`SELECT to_char(m.done_at, 'YYYY-MM') AS m, sum(m.value) FILTER (WHERE t.location_type = 'internal' AND f.location_type <> 'internal') AS stock_in,
                        sum(m.value) FILTER (WHERE f.location_type = 'internal' AND t.location_type <> 'internal') AS stock_out
                   FROM inventory.stock_moves m JOIN inventory.locations f ON f.id = m.from_location_id JOIN inventory.locations t ON t.id = m.to_location_id
                  WHERE m.organization_id = $1 AND m.done_at::date BETWEEN $2 AND $3 GROUP BY 1`, [org, r.from, r.to]),
    pool.query(`SELECT COALESCE(sum(q.quantity * ps.average_cost), 0) AS value, count(DISTINCT q.product_id) FILTER (WHERE q.quantity > 0) AS products
                   FROM inventory.quants q JOIN inventory.locations l ON l.id = q.location_id AND l.location_type = 'internal' JOIN inventory.product_stock ps ON ps.organization_id = q.organization_id AND ps.product_id = q.product_id
                  WHERE q.organization_id = $1`, [org]),
    pool.query(`SELECT ps.name AS label, sum(q.quantity * ps.average_cost) AS value FROM inventory.quants q JOIN inventory.locations l ON l.id = q.location_id AND l.location_type = 'internal'
                   JOIN inventory.product_stock ps ON ps.organization_id = q.organization_id AND ps.product_id = q.product_id WHERE q.organization_id = $1 GROUP BY 1 HAVING sum(q.quantity) > 0 ORDER BY 2 DESC LIMIT 8`, [org]),
  ]);
  const v = val.rows[0];
  // Stock values are cost: a role with "Harga pokok & nilai persediaan" hidden sees counts only.
  if (fieldPolicy(s, 'inventory.cost') === 'hidden') {
    return { section: 'Persediaan', order: 30, kpis: [{ key: 'products', label: 'Produk berstok', value: Number(v.products), format: 'number', hint: 'Nilai persediaan disembunyikan untuk role Anda' }], charts: [], tops: [] };
  }
  return {
    section: 'Persediaan', order: 30,
    kpis: [{ key: 'value', label: 'Nilai persediaan', value: num(v.value), format: 'money', hint: `${v.products} produk berstok`, exec: true }],
    charts: [{ key: 'moves', title: 'Nilai barang masuk & keluar', format: 'money', kind: 'column', series: [{ key: 'stock_in', label: 'Masuk' }, { key: 'stock_out', label: 'Keluar' }], rows: byMonth(r.months, m.rows, ['stock_in', 'stock_out']) }],
    tops: [{ key: 'value', title: 'Nilai stok terbesar', format: 'money', rows: top.rows.map((x) => ({ label: x.label, value: num(x.value) })) }],
  };
}
