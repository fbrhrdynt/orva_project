// Projects analytics contract: hours logged.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';

export async function analytics(s, r) {
  const p = [s.organization.id, r.from, r.to];
  const [m, top] = await Promise.all([
    pool.query(`SELECT to_char(work_date, 'YYYY-MM') AS m, sum(hours) AS hours, sum(hours) FILTER (WHERE billable) AS billable FROM projects.timesheets WHERE organization_id = $1 AND work_date BETWEEN $2 AND $3 GROUP BY 1`, p),
    pool.query(`SELECT pr.code || ' · ' || pr.name AS label, sum(x.hours) AS value FROM projects.timesheets x JOIN projects.projects pr ON pr.id = x.project_id WHERE x.organization_id = $1 AND x.work_date BETWEEN $2 AND $3 GROUP BY 1 ORDER BY 2 DESC LIMIT 8`, p),
  ]);
  const rows = byMonth(r.months, m.rows, ['hours', 'billable']); const h = rows.reduce((t, x) => t + x.hours, 0); const bh = rows.reduce((t, x) => t + x.billable, 0);
  return {
    section: 'Proyek', order: 50,
    kpis: [{ key: 'hours', label: 'Jam kerja tercatat', value: num(h), format: 'number', hint: h ? `${Math.round((bh / h) * 100)}% ditagihkan` : '' }],
    charts: [{ key: 'hours', title: 'Jam kerja per bulan', format: 'number', kind: 'column', series: [{ key: 'hours', label: 'Total jam' }, { key: 'billable', label: 'Jam ditagihkan' }], rows }],
    tops: [{ key: 'projects', title: 'Proyek dengan jam terbanyak', format: 'number', rows: top.rows.map((x) => ({ label: x.label, value: num(x.value) })) }],
  };
}
