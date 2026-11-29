// Quality analytics contract: pass / fail per month.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';

export async function analytics(s, r) {
  const p = [s.organization.id, r.from, r.to];
  const [m, ncr] = await Promise.all([
    pool.query(`SELECT to_char(checked_at, 'YYYY-MM') AS m, count(*) FILTER (WHERE status = 'pass') AS pass, count(*) FILTER (WHERE status = 'fail') AS fail FROM quality.checks WHERE organization_id = $1 AND status <> 'todo' AND checked_at::date BETWEEN $2 AND $3 GROUP BY 1`, p),
    pool.query(`SELECT count(*) FILTER (WHERE created_at::date BETWEEN $2 AND $3) AS raised, count(*) FILTER (WHERE stage IN ('new','investigating','action')) AS open FROM quality.alerts WHERE organization_id = $1`, p),
  ]);
  const rows = byMonth(r.months, m.rows, ['pass', 'fail']); const pass = rows.reduce((t, x) => t + x.pass, 0); const fail = rows.reduce((t, x) => t + x.fail, 0);
  return {
    section: 'Mutu', order: 37,
    kpis: [{ key: 'rate', label: 'Tingkat lulus pemeriksaan', value: pass + fail ? Math.round((pass / (pass + fail)) * 1000) / 10 : 0, format: 'percent', hint: `${pass + fail} pemeriksaan` }, { key: 'ncr', label: 'NCR terbuka', value: Number(ncr.rows[0].open), format: 'number', hint: `${ncr.rows[0].raised} NCR baru` }],
    charts: [{ key: 'checks', title: 'Hasil pemeriksaan mutu', format: 'number', kind: 'column', series: [{ key: 'pass', label: 'Lulus' }, { key: 'fail', label: 'Gagal' }], rows }],
    tops: [],
  };
}
