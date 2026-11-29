// Service analytics contract: tickets in/out, SLA, satisfaction.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';

export async function analytics(s, r) {
  const p = [s.organization.id, r.from, r.to];
  const [c, z, k, cat] = await Promise.all([
    pool.query(`SELECT to_char(created_at, 'YYYY-MM') AS m, count(*) AS created FROM service.tickets WHERE organization_id = $1 AND created_at::date BETWEEN $2 AND $3 GROUP BY 1`, p),
    pool.query(`SELECT to_char(resolved_at, 'YYYY-MM') AS m, count(*) AS resolved FROM service.tickets WHERE organization_id = $1 AND resolved_at::date BETWEEN $2 AND $3 GROUP BY 1`, p),
    pool.query(`SELECT count(*) FILTER (WHERE resolved_at::date BETWEEN $2 AND $3) AS resolved, count(*) FILTER (WHERE resolved_at::date BETWEEN $2 AND $3 AND NOT resolution_breached) AS in_sla,
                        avg(satisfaction) FILTER (WHERE closed_at::date BETWEEN $2 AND $3) AS sat, count(*) FILTER (WHERE status IN ('new','open','pending')) AS open FROM service.tickets WHERE organization_id = $1`, p),
    pool.query(`SELECT COALESCE(c.name, 'Tanpa kategori') AS label, count(*) AS value FROM service.tickets t LEFT JOIN service.categories c ON c.id = t.category_id WHERE t.organization_id = $1 AND t.created_at::date BETWEEN $2 AND $3 GROUP BY 1 ORDER BY 2 DESC LIMIT 8`, p),
  ]);
  const created = byMonth(r.months, c.rows, ['created']); const resolved = new Map(byMonth(r.months, z.rows, ['resolved']).map((x) => [x.label, x.resolved]));
  const x = k.rows[0];
  return {
    section: 'Layanan pelanggan', order: 60,
    kpis: [{ key: 'open', label: 'Tiket terbuka', value: Number(x.open), format: 'number', exec: true }, { key: 'sla', label: 'Selesai sesuai SLA', value: Number(x.resolved) ? Math.round((Number(x.in_sla) / Number(x.resolved)) * 1000) / 10 : 0, format: 'percent', hint: `${x.resolved} tiket selesai` },
      { key: 'csat', label: 'Kepuasan pelanggan', value: x.sat === null ? 0 : num(x.sat), format: 'number', hint: 'skala 1–5' }],
    charts: [{ key: 'tickets', title: 'Tiket masuk & selesai', format: 'number', kind: 'column', series: [{ key: 'created', label: 'Masuk' }, { key: 'resolved', label: 'Selesai' }], rows: created.map((y) => ({ ...y, resolved: resolved.get(y.label) || 0 })) }],
    tops: [{ key: 'categories', title: 'Kategori tiket', format: 'number', rows: cat.rows.map((y) => ({ label: y.label, value: Number(y.value) })) }],
  };
}
