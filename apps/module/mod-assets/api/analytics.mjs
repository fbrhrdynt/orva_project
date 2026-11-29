// Asset analytics contract: book value and depreciation.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';

export async function analytics(s, r) {
  const org = s.organization.id;
  const [m, v] = await Promise.all([
    pool.query(`SELECT l.period AS m, sum(l.amount) AS depreciation FROM assets.depreciation_lines l JOIN assets.assets a ON a.id = l.asset_id WHERE a.organization_id = $1 AND l.posted_at IS NOT NULL AND l.period BETWEEN left($2, 7) AND left($3, 7) GROUP BY 1`, [org, r.from, r.to]),
    pool.query(`SELECT COALESCE(sum(a.cost - a.opening_accumulated - COALESCE((SELECT sum(l.amount) FROM assets.depreciation_lines l WHERE l.asset_id = a.id AND l.posted_at IS NOT NULL), 0)), 0) AS book, count(*) AS n
                   FROM assets.assets a WHERE a.organization_id = $1 AND a.status IN ('running','fully_depreciated')`, [org]),
  ]);
  const rows = byMonth(r.months, m.rows, ['depreciation']);
  return {
    section: 'Aset tetap', order: 70,
    kpis: [{ key: 'book', label: 'Nilai buku aset', value: num(v.rows[0].book), format: 'money', hint: `${v.rows[0].n} aset` }, { key: 'dep', label: 'Penyusutan diposting', value: num(rows.reduce((t, x) => t + x.depreciation, 0)), format: 'money' }],
    charts: [{ key: 'dep', title: 'Penyusutan per bulan', format: 'money', kind: 'column', series: [{ key: 'depreciation', label: 'Penyusutan' }], rows }],
    tops: [],
  };
}
