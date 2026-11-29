// HR analytics contract: headcount, payroll cost, leave.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';
import { fieldPolicy } from '../../../platform/lib/access.mjs';

export async function analytics(s, r) {
  const org = s.organization.id;
  const [hc, pay, leave, dep] = await Promise.all([
    pool.query(`SELECT to_char(mo, 'YYYY-MM') AS m, (SELECT count(*) FROM hr.employees e WHERE e.organization_id = $1 AND e.hire_date <= (mo + interval '1 month - 1 day')::date AND (e.exit_date IS NULL OR e.exit_date > (mo + interval '1 month - 1 day')::date)) AS headcount
                   FROM generate_series(date_trunc('month', $2::date), date_trunc('month', $3::date), interval '1 month') mo`, [org, r.from, r.to]),
    pool.query(`SELECT period AS m, total_earnings + total_employer AS payroll FROM hr.payroll_runs WHERE organization_id = $1 AND status IN ('confirmed','paid') AND period BETWEEN left($2, 7) AND left($3, 7)`, [org, r.from, r.to]),
    pool.query(`SELECT COALESCE(sum(days), 0) AS days FROM hr.leave_requests WHERE organization_id = $1 AND status = 'approved' AND date_from BETWEEN $2 AND $3`, [org, r.from, r.to]),
    pool.query(`SELECT COALESCE(d.name, 'Tanpa departemen') AS label, count(*) AS value FROM hr.employees e LEFT JOIN hr.departments d ON d.id = e.department_id WHERE e.organization_id = $1 AND e.status = 'active' GROUP BY 1 ORDER BY 2 DESC LIMIT 8`, [org]),
  ]);
  const hcRows = byMonth(r.months, hc.rows, ['headcount']); const payRows = byMonth(r.months, pay.rows, ['payroll']);
  const out = {
    section: 'SDM', order: 40,
    kpis: [{ key: 'headcount', label: 'Karyawan', value: hcRows.at(-1)?.headcount || 0, format: 'number', exec: true }, { key: 'payroll', label: 'Biaya gaji (termasuk BPJS)', value: num(payRows.reduce((t, x) => t + x.payroll, 0)), format: 'money' }, { key: 'leave', label: 'Hari cuti diambil', value: num(leave.rows[0].days), format: 'number' }],
    charts: [{ key: 'headcount', title: 'Jumlah karyawan (akhir bulan)', format: 'number', kind: 'line', series: [{ key: 'headcount', label: 'Karyawan' }], rows: hcRows }, { key: 'payroll', title: 'Biaya gaji per bulan', format: 'money', kind: 'column', series: [{ key: 'payroll', label: 'Biaya gaji' }], rows: payRows }],
    tops: [{ key: 'dept', title: 'Karyawan per departemen', format: 'number', rows: dep.rows.map((x) => ({ label: x.label, value: Number(x.value) })) }],
  };
  // Payroll cost is salary data: hidden for roles with "Gaji & payroll" hidden.
  if (fieldPolicy(s, 'hr.salary') === 'hidden') {
    out.kpis = out.kpis.filter((k) => k.key !== 'payroll');
    out.charts = out.charts.filter((c) => c.key !== 'payroll');
  }
  return out;
}
