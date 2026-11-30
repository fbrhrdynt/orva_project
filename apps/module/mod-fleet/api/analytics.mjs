// Fleet analytics contract: vehicle running costs (fuel, service, documents) and fuel use.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';

const COSTS = `SELECT f.organization_id, f.vehicle_id, f.fill_date AS d, f.total AS fuel, 0 AS service, 0 AS documents, f.liters FROM fleet.fuel_logs f WHERE f.status = 'posted'
  UNION ALL SELECT x.organization_id, x.vehicle_id, x.done_date, 0, x.cost, 0, 0 FROM fleet.services x WHERE x.status = 'done'
  UNION ALL SELECT d.organization_id, d.vehicle_id, COALESCE(d.issued_date, d.created_at::date), 0, 0, d.cost, 0 FROM fleet.documents d WHERE d.cost > 0`;

export async function analytics(s, r) {
  const org = s.organization.id;
  const [m, top, v] = await Promise.all([
    pool.query(`SELECT to_char(c.d, 'YYYY-MM') AS m, sum(c.fuel) AS fuel, sum(c.service) AS service, sum(c.documents) AS documents, sum(c.liters) AS liters
                  FROM (${COSTS}) c WHERE c.organization_id = $1 AND c.d BETWEEN $2 AND $3 GROUP BY 1`, [org, r.from, r.to]),
    pool.query(`SELECT v.plate_number || ' · ' || v.name AS label, sum(c.fuel + c.service + c.documents) AS value FROM (${COSTS}) c JOIN fleet.vehicles v ON v.id = c.vehicle_id
                 WHERE c.organization_id = $1 AND c.d BETWEEN $2 AND $3 GROUP BY 1 HAVING sum(c.fuel + c.service + c.documents) > 0 ORDER BY 2 DESC LIMIT 8`, [org, r.from, r.to]),
    pool.query(`SELECT count(*) FILTER (WHERE status IN ('active','in_service')) AS n FROM fleet.vehicles WHERE organization_id = $1`, [org]),
  ]);
  const rows = byMonth(r.months, m.rows, ['fuel', 'service', 'documents', 'liters']);
  const sum = (k) => num(rows.reduce((t, x) => t + x[k], 0));
  return {
    section: 'Armada', order: 75,
    kpis: [
      { key: 'cost', label: 'Biaya kendaraan', value: num(sum('fuel') + sum('service') + sum('documents')), format: 'money', hint: `${v.rows[0].n} kendaraan aktif` },
      { key: 'fuel', label: 'Biaya BBM', value: sum('fuel'), format: 'money' },
      { key: 'liters', label: 'BBM terpakai (liter)', value: sum('liters'), format: 'number' },
    ],
    charts: [{ key: 'costs', title: 'Biaya kendaraan per bulan', format: 'money', kind: 'column', series: [{ key: 'fuel', label: 'BBM' }, { key: 'service', label: 'Servis' }, { key: 'documents', label: 'Dokumen & pajak' }], rows: rows.map(({ liters, ...x }) => x) }],
    tops: [{ key: 'vehicles', title: 'Biaya terbesar per kendaraan', format: 'money', rows: top.rows.map((x) => ({ label: x.label, value: num(x.value) })) }],
  };
}
