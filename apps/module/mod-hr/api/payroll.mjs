// ORVA Payroll (part of HR): salary profiles and components, monthly payroll
// runs and payslips with prorating, attendance-based allowances, unpaid
// leave, overtime (Kepmenaker 102/2004), BPJS and PPh 21:
//   - Jan–Nov: TER monthly rates (PP 58/2023, categories A/B/C) on gross income
//   - December, or the month an employee leaves: annual calculation
//     (Pasal 17 UU HPP) minus PPh 21 already withheld this year.
// Confirmed runs are journaled to Finance through hr.payroll.* events.
// Payroll data is visible to HR officers only; employees see their own payslips.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { fail, readJson, requireUuid, text, decimal, dateValue, oneOf } from '../../../platform/lib/http.mjs';
import { requireSession, hasModule, can } from '../../../platform/lib/session.mjs';
import { fieldPolicy } from '../../../platform/lib/access.mjs';
import { audit, publish, nextNumber } from '../../../platform/lib/audit.mjs';
import { baseCurrency, getOrgSetting, saveOrgSetting } from '../../../platform/lib/settings.mjs';

const M = 'hr';
// HR officers run payroll, unless their role hides "Gaji & payroll" (own payslips stay visible).
const isHrOfficer = (s) => s.isOrgAdmin || (can(s, M, 'approve') && fieldPolicy(s, 'hr.salary') !== 'hidden');
const rp = (n) => Math.round(Number(n) || 0);
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

export const PTKP_STATUSES = ['TK/0', 'TK/1', 'TK/2', 'TK/3', 'K/0', 'K/1', 'K/2', 'K/3'];
export const DEFAULT_SETTINGS = {
  bpjs_kes_employee: 1, bpjs_kes_employer: 4, bpjs_kes_cap: 12000000,
  jht_employee: 2, jht_employer: 3.7, jkk_rate: 0.24, jkm_rate: 0.3,
  jp_employee: 1, jp_employer: 2, jp_cap: 10547400,
  overtime_divisor: 173, daily_hours: 8,
};
const DEFAULT_COMPONENTS = [
  ['T_JABATAN', 'Tunjangan Jabatan', 'earning', 'fixed', true, true],
  ['T_TRANSPORT', 'Tunjangan Transport', 'earning', 'per_day', false, true],
  ['T_MAKAN', 'Uang Makan', 'earning', 'per_day', false, true],
  ['KASBON', 'Potongan Kasbon / Pinjaman', 'deduction', 'fixed', false, false],
];

// --------------------------------------------------------------- PPh 21
// TER monthly brackets: [upper bound of monthly gross, rate %]; last = open-ended.
const TER = {
  A: [[5400000, 0], [5650000, 0.25], [5950000, 0.5], [6300000, 0.75], [6750000, 1], [7500000, 1.25], [8550000, 1.5], [9650000, 1.75], [10050000, 2], [10350000, 2.25], [10700000, 2.5], [11050000, 3], [11600000, 3.5], [12500000, 4], [13750000, 5], [15100000, 6], [16950000, 7], [19750000, 8], [24150000, 9], [26450000, 10], [28000000, 11], [30050000, 12], [32400000, 13], [35400000, 14], [39100000, 15], [43850000, 16], [47800000, 17], [51400000, 18], [56300000, 19], [62200000, 20], [68600000, 21], [77500000, 22], [89000000, 23], [103000000, 24], [125000000, 25], [157000000, 26], [206000000, 27], [337000000, 28], [454000000, 29], [550000000, 30], [695000000, 31], [910000000, 32], [1400000000, 33], [Infinity, 34]],
  B: [[6200000, 0], [6500000, 0.25], [6850000, 0.5], [7300000, 0.75], [9200000, 1], [10750000, 1.5], [11250000, 2], [11600000, 2.5], [12600000, 3], [13600000, 4], [14950000, 5], [16400000, 6], [18450000, 7], [21850000, 8], [26000000, 9], [27700000, 10], [29350000, 11], [31450000, 12], [33950000, 13], [37100000, 14], [41100000, 15], [45800000, 16], [49500000, 17], [53800000, 18], [58500000, 19], [64000000, 20], [71000000, 21], [80000000, 22], [93000000, 23], [109000000, 24], [129000000, 25], [163000000, 26], [211000000, 27], [374000000, 28], [459000000, 29], [555000000, 30], [704000000, 31], [957000000, 32], [1405000000, 33], [Infinity, 34]],
  C: [[6600000, 0], [6950000, 0.25], [7350000, 0.5], [7800000, 0.75], [8850000, 1], [9800000, 1.25], [10950000, 1.5], [11200000, 1.75], [12050000, 2], [12950000, 3], [14150000, 4], [15550000, 5], [17050000, 6], [19500000, 7], [22700000, 8], [26600000, 9], [28100000, 10], [30100000, 11], [32600000, 12], [35400000, 13], [38900000, 14], [43000000, 15], [47400000, 16], [51200000, 17], [55800000, 18], [60400000, 19], [66700000, 20], [74500000, 21], [83200000, 22], [95600000, 23], [110000000, 24], [134000000, 25], [169000000, 26], [221000000, 27], [390000000, 28], [463000000, 29], [561000000, 30], [709000000, 31], [965000000, 32], [1419000000, 33], [Infinity, 34]],
};
export const terCategory = (ptkp) => (['TK/0', 'TK/1', 'K/0'].includes(ptkp) ? 'A' : ptkp === 'K/3' ? 'C' : 'B');
export const terRate = (cat, gross) => TER[cat].find(([upper]) => gross <= upper)[1];
export function ptkpAnnual(status) {
  const [k, n] = status.split('/');
  return 54000000 + (k === 'K' ? 4500000 : 0) + Math.min(3, Number(n)) * 4500000;
}
/** Pasal 17 UU HPP progressive tax on annual taxable income (PKP). */
export function pasal17(pkp) {
  const layers = [[60000000, 5], [250000000, 15], [500000000, 25], [5000000000, 30], [Infinity, 35]];
  let rest = pkp; let prev = 0; let tax = 0;
  for (const [upper, rate] of layers) {
    if (rest <= 0) break;
    const slice = Math.min(rest, upper - prev);
    tax += (slice * rate) / 100; rest -= slice; prev = upper;
  }
  return Math.floor(tax);
}

// ------------------------------------------------------------- helpers
async function requireHr(req) {
  const s = await requireSession(req);
  if (!hasModule(s, M)) fail(403, 'Modul HR tidak tersedia untuk akun atau organisasi ini.');
  return s;
}
async function requirePayrollOfficer(req) {
  const s = await requireHr(req);
  if (!isHrOfficer(s)) fail(403, 'Payroll hanya dapat diakses oleh HR (administrator atau pemegang izin approve HR).');
  return s;
}
export async function payrollSettings(orgId, db = pool) {
  const stored = await getOrgSetting(orgId, 'payroll', db);
  const out = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (stored[k] !== undefined && stored[k] !== '' && Number.isFinite(Number(stored[k]))) out[k] = Number(stored[k]);
  return out;
}
async function ensureComponents(db, orgId) {
  const has = await db.query(`SELECT 1 FROM hr.salary_components WHERE organization_id = $1 LIMIT 1`, [orgId]);
  if (has.rowCount) return;
  for (const [code, name, kind, calc, fixed, taxable] of DEFAULT_COMPONENTS) {
    await db.query(`INSERT INTO hr.salary_components(organization_id, code, name, kind, calc, fixed_allowance, taxable) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, [orgId, code, name, kind, calc, fixed, taxable]);
  }
}
async function logEvent(db, s, id, eventType, summary) {
  await db.query(`INSERT INTO hr.events(organization_id, document_type, document_id, event_type, summary, actor_id) VALUES ($1,'payroll',$2,$3,$4,$5)`, [s.organization.id, id, eventType, String(summary).slice(0, 500), s.user.id]);
}
const monthEnd = (period) => { const [y, m] = period.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };

async function workingDays(db, orgId, from, to) {
  if (to < from) return 0;
  const { rows } = await db.query(
    `SELECT count(*) AS n FROM generate_series($2::date, $3::date, interval '1 day') d
      WHERE EXTRACT(ISODOW FROM d) < 6 AND NOT EXISTS (SELECT 1 FROM hr.holidays h WHERE h.organization_id = $1 AND h.holiday_date = d::date)`, [orgId, from, to]);
  return Number(rows[0].n);
}

// ---------------------------------------------------------- calculation
/**
 * Compute one payslip. Returns { header, lines } (lines exclude manual ones,
 * which the caller passes in `manual` and are included in totals).
 */
async function computePayslip(db, orgId, run, emp, settings, manual = []) {
  const from = run.date_from; const to = run.date_to;
  const wd = await workingDays(db, orgId, from, to);
  const empFrom = emp.hire_date > from ? emp.hire_date : from;
  const empTo = emp.exit_date && emp.exit_date < to ? emp.exit_date : to;
  const paidDays = await workingDays(db, orgId, empFrom, empTo);
  const factor = wd ? paidDays / wd : 0;
  const att = (await db.query(
    `SELECT a.work_date, a.check_in, a.check_out, EXTRACT(ISODOW FROM a.work_date) AS dow,
            EXISTS (SELECT 1 FROM hr.holidays h WHERE h.organization_id = a.organization_id AND h.holiday_date = a.work_date) AS holiday
       FROM hr.attendance a WHERE a.employee_id = $1 AND a.work_date BETWEEN $2 AND $3 AND a.check_in IS NOT NULL`, [emp.id, empFrom, empTo])).rows;
  const unpaid = Number((await db.query(
    `SELECT count(*) AS n FROM hr.leave_requests r JOIN hr.leave_types t ON t.id = r.leave_type_id,
            generate_series(GREATEST(r.date_from, $2::date), LEAST(r.date_to, $3::date), interval '1 day') d
      WHERE r.employee_id = $1 AND r.status = 'approved' AND NOT t.paid AND EXTRACT(ISODOW FROM d) < 6
        AND NOT EXISTS (SELECT 1 FROM hr.holidays h WHERE h.organization_id = r.organization_id AND h.holiday_date = d::date)`, [emp.id, empFrom, empTo])).rows[0].n);
  const comps = (await db.query(
    `SELECT c.*, ec.amount FROM hr.employee_components ec JOIN hr.salary_components c ON c.id = ec.component_id WHERE ec.employee_id = $1 AND c.active ORDER BY c.kind, c.code`, [emp.id])).rows;

  const lines = []; let seq = 10;
  const add = (code, name, kind, amount, taxable = false) => { if (rp(amount) !== 0) lines.push({ sequence: seq += 10, code, name, kind, amount: rp(amount), taxable, manual: false }); };
  const basic = Number(emp.basic_salary) * factor;
  add('BASIC', factor < 1 ? `Gaji pokok (${paidDays}/${wd} hari kerja)` : 'Gaji pokok', 'earning', basic, true);
  let fixedWage = rp(basic);
  for (const c of comps.filter((x) => x.kind === 'earning')) {
    const amount = c.calc === 'per_day' ? Number(c.amount) * att.length : Number(c.amount) * factor;
    add(c.code, c.calc === 'per_day' ? `${c.name} (${att.length} hari hadir)` : c.name, 'earning', amount, c.taxable);
    if (c.fixed_allowance) fixedWage += rp(amount);
  }
  if (unpaid && wd) add('UNPAID', `Potongan izin tidak dibayar (${unpaid} hari)`, 'earning', -(Number(emp.basic_salary) / wd) * unpaid, true);

  // Overtime (Kepmenaker 102/2004): hourly = upah tetap / 173.
  let otHours = 0;
  if (emp.overtime_eligible) {
    let units = 0;
    for (const a of att) {
      if (!a.check_out) continue;
      const h = (new Date(a.check_out) - new Date(a.check_in)) / 3600000;
      if (Number(a.dow) >= 6 || a.holiday) {
        const w = Math.max(0, h > 5 ? h - 1 : h); // rest-day work, minus a break
        otHours += w; units += Math.min(w, 8) * 2 + Math.min(Math.max(w - 8, 0), 1) * 3 + Math.max(w - 9, 0) * 4;
      } else {
        const w = Math.max(0, h - settings.daily_hours - 1);
        otHours += w; units += Math.min(w, 1) * 1.5 + Math.max(w - 1, 0) * 2;
      }
    }
    otHours = round2(otHours);
    add('OVERTIME', `Lembur (${otHours} jam)`, 'earning', (fixedWage / settings.overtime_divisor) * units, true);
  }

  // BPJS on upah tetap (basic + fixed allowances).
  let employer = 0; let employee = 0;
  const pct = (base, rate) => rp((base * rate) / 100);
  const er = (code, name, amount) => { add(code, name, 'employer', amount); employer += rp(amount); };
  const ee = (code, name, amount) => { add(code, name, 'deduction', amount); employee += rp(amount); };
  let kesEr = 0; let jkk = 0; let jkm = 0;
  if (emp.bpjs_kesehatan) {
    const base = Math.min(fixedWage, settings.bpjs_kes_cap);
    ee('BPJS_KES', `BPJS Kesehatan ${settings.bpjs_kes_employee}%`, pct(base, settings.bpjs_kes_employee));
    kesEr = pct(base, settings.bpjs_kes_employer); er('BPJS_KES_ER', `BPJS Kesehatan ${settings.bpjs_kes_employer}% (perusahaan)`, kesEr);
  }
  if (emp.bpjs_ketenagakerjaan) {
    ee('BPJS_JHT', `JHT ${settings.jht_employee}%`, pct(fixedWage, settings.jht_employee));
    er('JHT_ER', `JHT ${settings.jht_employer}% (perusahaan)`, pct(fixedWage, settings.jht_employer));
    jkk = pct(fixedWage, settings.jkk_rate); er('JKK', `JKK ${settings.jkk_rate}%`, jkk);
    jkm = pct(fixedWage, settings.jkm_rate); er('JKM', `JKM ${settings.jkm_rate}%`, jkm);
  }
  if (emp.bpjs_pensiun) {
    const base = Math.min(fixedWage, settings.jp_cap);
    ee('BPJS_JP', `Jaminan Pensiun ${settings.jp_employee}%`, pct(base, settings.jp_employee));
    er('JP_ER', `Jaminan Pensiun ${settings.jp_employer}% (perusahaan)`, pct(base, settings.jp_employer));
  }
  for (const c of comps.filter((x) => x.kind === 'deduction')) add(c.code, c.name, 'deduction', c.calc === 'per_day' ? Number(c.amount) * att.length : Number(c.amount));

  const all = [...lines, ...manual];
  const earnings = all.filter((l) => l.kind === 'earning');
  const gross = rp(earnings.reduce((a, l) => a + Number(l.amount), 0));
  // Penghasilan bruto: taxable earnings + employer-paid JKK, JKM and BPJS Kesehatan.
  const taxBase = Math.max(0, rp(earnings.filter((l) => l.taxable).reduce((a, l) => a + Number(l.amount), 0) + jkk + jkm + kesEr));

  // PPh 21
  const year = run.period.slice(0, 4);
  const leaving = !!(emp.exit_date && emp.exit_date >= from && emp.exit_date <= to);
  const annualized = run.period.endsWith('-12') || leaving;
  const cat = terCategory(emp.ptkp_status);
  let pph; let rate = null;
  if (!annualized) {
    rate = terRate(cat, taxBase);
    pph = Math.floor((taxBase * rate) / 100);
  } else {
    const prior = (await db.query(
      `SELECT count(*) AS months, COALESCE(sum(p.tax_base), 0) AS bruto, COALESCE(sum(p.pph21), 0) AS pph,
              COALESCE(sum((SELECT COALESCE(sum(l.amount), 0) FROM hr.payslip_lines l WHERE l.payslip_id = p.id AND l.code IN ('BPJS_JHT','BPJS_JP'))), 0) AS pension
         FROM hr.payslips p JOIN hr.payroll_runs r ON r.id = p.run_id
        WHERE p.employee_id = $1 AND r.status IN ('confirmed','paid') AND left(r.period, 4) = $2 AND r.period < $3`, [emp.id, year, run.period])).rows[0];
    const months = Number(prior.months) + 1;
    const pension = Number(prior.pension) + all.filter((l) => ['BPJS_JHT', 'BPJS_JP'].includes(l.code)).reduce((a, l) => a + Number(l.amount), 0);
    const bruto = Number(prior.bruto) + taxBase;
    const jabatan = Math.min(bruto * 0.05, 500000 * months);
    const netto = bruto - jabatan - pension;
    const pkp = Math.max(0, Math.floor((netto - ptkpAnnual(emp.ptkp_status)) / 1000) * 1000);
    pph = pasal17(pkp) - Number(prior.pph);
  }
  if (pph !== 0) all.push({ sequence: 900, code: 'PPH21', name: annualized ? (pph < 0 ? 'PPh 21 lebih potong (dikembalikan)' : 'PPh 21 (perhitungan tahunan)') : `PPh 21 TER ${cat} ${rate}%`, kind: 'deduction', amount: pph, taxable: false, manual: false });

  const deductions = all.filter((l) => l.kind === 'deduction');
  const totalDed = rp(deductions.reduce((a, l) => a + Number(l.amount), 0));
  const other = rp(deductions.filter((l) => !['BPJS_KES', 'BPJS_JHT', 'BPJS_JP', 'PPH21'].includes(l.code)).reduce((a, l) => a + Number(l.amount), 0));
  return {
    header: {
      working_days: wd, paid_days: paidDays, attendance_days: att.length, unpaid_leave_days: unpaid, overtime_hours: otHours,
      gross, tax_base: taxBase, ter_category: cat, ter_rate: rate, annualized, pph21: pph, bpjs_employee: employee, bpjs_employer: employer,
      other_deductions: other, net: gross - totalDed,
    },
    lines: all.filter((l) => !l.manual),
  };
}

const EMP_FOR_PAYROLL = `SELECT e.id, e.full_name, e.employee_number, e.hire_date, e.exit_date, e.user_id, e.bank_account, e.tax_id,
                                d.name AS department_name, ps.name AS position_name, pp.*
                           FROM hr.employees e JOIN hr.payroll_profiles pp ON pp.employee_id = e.id
                           LEFT JOIN hr.departments d ON d.id = e.department_id LEFT JOIN hr.positions ps ON ps.id = e.position_id`;

async function writePayslip(db, run, emp, settings) {
  const existing = (await db.query(`SELECT id FROM hr.payslips WHERE run_id = $1 AND employee_id = $2`, [run.id, emp.id])).rows[0];
  const manual = existing ? (await db.query(`SELECT * FROM hr.payslip_lines WHERE payslip_id = $1 AND manual`, [existing.id])).rows : [];
  const { header: h, lines } = await computePayslip(db, run.organization_id, run, emp, settings, manual.map((m) => ({ ...m, amount: Number(m.amount) })));
  const vals = [emp.full_name, emp.employee_number, emp.department_name || '', emp.position_name || '', emp.bank_account || '', emp.tax_id || '', emp.ptkp_status,
    h.working_days, h.paid_days, h.attendance_days, h.unpaid_leave_days, h.overtime_hours, h.gross, h.tax_base, h.ter_category, h.ter_rate, h.annualized, h.pph21, h.bpjs_employee, h.bpjs_employer, h.other_deductions, h.net];
  let id;
  if (existing) {
    id = existing.id;
    await db.query(`UPDATE hr.payslips SET employee_name=$2, employee_number=$3, department_name=$4, position_name=$5, bank_account=$6, tax_id=$7, ptkp_status=$8, working_days=$9, paid_days=$10,
                    attendance_days=$11, unpaid_leave_days=$12, overtime_hours=$13, gross=$14, tax_base=$15, ter_category=$16, ter_rate=$17, annualized=$18, pph21=$19, bpjs_employee=$20, bpjs_employer=$21, other_deductions=$22, net=$23 WHERE id=$1`, [id, ...vals]);
    await db.query(`DELETE FROM hr.payslip_lines WHERE payslip_id = $1 AND NOT manual`, [id]);
  } else {
    id = (await db.query(`INSERT INTO hr.payslips(organization_id, run_id, employee_id, employee_name, employee_number, department_name, position_name, bank_account, tax_id, ptkp_status, working_days, paid_days,
                          attendance_days, unpaid_leave_days, overtime_hours, gross, tax_base, ter_category, ter_rate, annualized, pph21, bpjs_employee, bpjs_employer, other_deductions, net)
                          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25) RETURNING id`, [run.organization_id, run.id, emp.id, ...vals])).rows[0].id;
  }
  for (const l of lines) await db.query(`INSERT INTO hr.payslip_lines(payslip_id, sequence, code, name, kind, amount, taxable, manual) VALUES ($1,$2,$3,$4,$5,$6,$7,false)`, [id, l.sequence, l.code, l.name, l.kind, l.amount, l.taxable]);
  return id;
}

async function refreshTotals(db, runId) {
  await db.query(
    `UPDATE hr.payroll_runs r SET total_earnings = t.g, total_deductions = t.g - t.n, total_net = t.n, total_pph21 = t.p, total_employer = t.e, employee_count = t.c, updated_at = now()
       FROM (SELECT COALESCE(sum(gross), 0) g, COALESCE(sum(net), 0) n, COALESCE(sum(pph21), 0) p, COALESCE(sum(bpjs_employer), 0) e, count(*) c FROM hr.payslips WHERE run_id = $1) t
      WHERE r.id = $1`, [runId]);
}

/** (Re)compute every eligible employee's payslip in a draft run. */
async function computeRun(db, run) {
  const settings = await payrollSettings(run.organization_id, db);
  const emps = (await db.query(`${EMP_FOR_PAYROLL} WHERE e.organization_id = $1 AND pp.active AND e.hire_date <= $3 AND (e.exit_date IS NULL OR e.exit_date >= $2)
                                  AND (e.status = 'active' OR e.exit_date IS NOT NULL) ORDER BY e.employee_number`, [run.organization_id, run.date_from, run.date_to])).rows;
  const ids = [];
  for (const e of emps) { await writePayslip(db, run, e, settings); ids.push(e.id); }
  await db.query(`DELETE FROM hr.payslips WHERE run_id = $1 AND NOT (employee_id = ANY($2::uuid[]))`, [run.id, ids]);
  await refreshTotals(db, run.id);
  return emps.length;
}

// ------------------------------------------------------------ endpoints
async function lockRun(db, s, id) {
  const { rows } = await db.query(`SELECT * FROM hr.payroll_runs WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [requireUuid(id, 'Payroll'), s.organization.id]);
  if (!rows.length) fail(404, 'Payroll tidak ditemukan.');
  return rows[0];
}

async function listRuns(req) {
  const s = await requirePayrollOfficer(req);
  const { rows } = await pool.query(`SELECT * FROM hr.payroll_runs WHERE organization_id = $1 ORDER BY period DESC, created_at DESC LIMIT 60`, [s.organization.id]);
  const missing = await pool.query(`SELECT count(*) AS n FROM hr.employees e WHERE e.organization_id = $1 AND e.status = 'active' AND NOT EXISTS (SELECT 1 FROM hr.payroll_profiles p WHERE p.employee_id = e.id AND p.active)`, [s.organization.id]);
  return { data: rows, employees_without_profile: Number(missing.rows[0].n), currency: await baseCurrency(s.organization.id) };
}

async function createRun(req) {
  const s = await requirePayrollOfficer(req);
  const b = await readJson(req);
  const period = String(b.period || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) fail(422, 'Periode harus berformat YYYY-MM.');
  const from = `${period}-01`; const to = monthEnd(period);
  const payDate = dateValue(b.pay_date, { label: 'Tanggal bayar' }) || to;
  return tx(async (client) => {
    await ensureComponents(client, s.organization.id);
    const dup = await client.query(`SELECT 1 FROM hr.payroll_runs WHERE organization_id = $1 AND period = $2 AND status <> 'cancelled'`, [s.organization.id, period]);
    if (dup.rowCount) fail(409, `Payroll periode ${period} sudah ada.`);
    const { rows } = await client.query(`INSERT INTO hr.payroll_runs(organization_id, period, date_from, date_to, pay_date, currency, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [s.organization.id, period, from, to, payDate, await baseCurrency(s.organization.id, client), text(b.notes, { label: 'Catatan', max: 1000 }), s.user.id]);
    const n = await computeRun(client, rows[0]);
    if (!n) fail(422, 'Belum ada karyawan dengan profil gaji aktif. Atur gaji pokok di Payroll → Data Gaji Karyawan.');
    await logEvent(client, s, rows[0].id, 'created', `Payroll ${period} dihitung untuk ${n} karyawan`);
    return { status: 201, body: { data: { id: rows[0].id } } };
  });
}

async function getRun(req, url, { id }) {
  const s = await requirePayrollOfficer(req);
  const run = (await pool.query(`SELECT r.*, u.full_name AS confirmed_by_name FROM hr.payroll_runs r LEFT JOIN core.users u ON u.id = r.confirmed_by WHERE r.id = $1 AND r.organization_id = $2`, [requireUuid(id, 'Payroll'), s.organization.id])).rows[0];
  if (!run) fail(404, 'Payroll tidak ditemukan.');
  const [slips, events] = await Promise.all([
    pool.query(`SELECT id, employee_id, employee_name, employee_number, department_name, paid_days, working_days, attendance_days, overtime_hours, gross, bpjs_employee, bpjs_employer, pph21, other_deductions, net, annualized, bank_account FROM hr.payslips WHERE run_id = $1 ORDER BY employee_number`, [id]),
    pool.query(`SELECT e.id, e.event_type, e.summary, e.created_at, u.full_name AS actor_name FROM hr.events e LEFT JOIN core.users u ON u.id = e.actor_id WHERE e.document_type = 'payroll' AND e.document_id = $1 ORDER BY e.created_at DESC`, [id]),
  ]);
  return { data: { ...run, payslips: slips.rows, events: events.rows, bpjs_employee: slips.rows.reduce((a, r) => a + Number(r.bpjs_employee), 0) } };
}

async function runAction(req, url, { id, action }) {
  const s = await requirePayrollOfficer(req);
  const b = await readJson(req);
  return tx(async (client) => {
    const run = await lockRun(client, s, id);
    const link = `/hr/payroll/${id}`;
    switch (action) {
      case 'recalculate': {
        if (run.status !== 'draft') fail(409, 'Hanya payroll draft yang dapat dihitung ulang.');
        const n = await computeRun(client, run);
        await logEvent(client, s, id, 'recalculated', `Dihitung ulang untuk ${n} karyawan`);
        return { data: { count: n } };
      }
      case 'confirm': {
        if (run.status !== 'draft') fail(409, 'Hanya payroll draft yang dapat dikonfirmasi.');
        await computeRun(client, run);
        const negative = await client.query(`SELECT employee_name FROM hr.payslips WHERE run_id = $1 AND net < 0 LIMIT 1`, [id]);
        if (negative.rowCount) fail(422, `Gaji bersih ${negative.rows[0].employee_name} negatif. Periksa potongan sebelum konfirmasi.`);
        const number = await nextNumber(client, s.organization.id, 'hr.payroll', { prefix: 'PAY', date: new Date(run.date_to + 'T00:00:00Z') });
        const r = (await client.query(`UPDATE hr.payroll_runs SET status = 'confirmed', number = $2, confirmed_by = $3, confirmed_at = now(), updated_at = now() WHERE id = $1 RETURNING *`, [id, number, s.user.id])).rows[0];
        const t = (await client.query(`SELECT COALESCE(sum(bpjs_employee), 0) AS ee, COALESCE(sum(bpjs_employer), 0) AS er, COALESCE(sum(other_deductions), 0) AS other FROM hr.payslips WHERE run_id = $1`, [id])).rows[0];
        await publish(client, s, 'hr.payroll.confirmed', {
          run_id: id, number, period: run.period, date: run.date_to, employee_count: r.employee_count, currency: r.currency, link,
          total_earnings: Number(r.total_earnings), total_net: Number(r.total_net), total_pph21: Number(r.total_pph21),
          bpjs_employee: Number(t.ee), bpjs_employer: Number(t.er), other_deductions: Number(t.other),
        });
        const users = await client.query(`SELECT e.user_id, p.id FROM hr.payslips p JOIN hr.employees e ON e.id = p.employee_id WHERE p.run_id = $1 AND e.user_id IS NOT NULL`, [id]);
        for (const u of users.rows) await client.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1,$2,'hr',$3,$4,$5)`, [s.organization.id, u.user_id, `Slip gaji ${run.period} tersedia`, 'Lihat rincian gaji Anda di HR → Saya.', `/hr/payslips/${u.id}`]);
        await logEvent(client, s, id, 'confirmed', `Payroll dikonfirmasi sebagai ${number} dan dijurnal ke Finance`);
        await audit(client, s, { action: 'APPROVE', resourceType: 'hr.payroll', resourceId: id, summary: `Confirmed payroll ${number}`, metadata: { total_net: Number(r.total_net), employees: r.employee_count }, moduleKey: M });
        return { data: { id, number } };
      }
      case 'pay': {
        if (run.status !== 'confirmed') fail(409, 'Hanya payroll terkonfirmasi yang dapat dibayar.');
        const method = oneOf(b.method || 'bank_transfer', ['bank_transfer', 'cash'], 'Metode pembayaran');
        const paidDate = dateValue(b.paid_date, { label: 'Tanggal bayar' }) || run.pay_date;
        await client.query(`UPDATE hr.payroll_runs SET status = 'paid', paid_at = now(), payment_method = $2, pay_date = $3, updated_at = now() WHERE id = $1`, [id, method, paidDate]);
        await publish(client, s, 'hr.payroll.paid', { run_id: id, number: run.number, period: run.period, total_net: Number(run.total_net), method, paid_date: paidDate, link });
        await logEvent(client, s, id, 'paid', `Gaji dibayar (${method === 'cash' ? 'tunai' : 'transfer bank'})`);
        await audit(client, s, { action: 'PAYMENT', resourceType: 'hr.payroll', resourceId: id, summary: `Paid payroll ${run.number}`, metadata: { total_net: Number(run.total_net) }, moduleKey: M });
        return { data: { id } };
      }
      case 'cancel': {
        if (!['draft', 'confirmed'].includes(run.status)) fail(409, 'Payroll yang sudah dibayar tidak dapat dibatalkan.');
        const reason = text(b.reason, { label: 'Alasan', max: 500, required: run.status === 'confirmed' });
        const later = await client.query(`SELECT 1 FROM hr.payroll_runs WHERE organization_id = $1 AND status IN ('confirmed','paid') AND period > $2 AND left(period, 4) = left($2, 4)`, [s.organization.id, run.period]);
        if (run.status === 'confirmed' && later.rowCount) fail(409, 'Ada payroll periode berikutnya yang sudah dikonfirmasi. Batalkan dari periode terakhir.');
        await client.query(`UPDATE hr.payroll_runs SET status = 'cancelled', status_reason = $2, updated_at = now() WHERE id = $1`, [id, reason || 'Draft dibatalkan']);
        if (run.status === 'confirmed') await publish(client, s, 'hr.payroll.cancelled', { run_id: id, number: run.number, link });
        await logEvent(client, s, id, 'cancelled', `Payroll dibatalkan${reason ? ': ' + reason : ''}`);
        return { data: { id } };
      }
      default: fail(404, 'Aksi tidak dikenal.');
    }
  });
}

async function payslipFor(s, id, db = pool) {
  const p = (await db.query(`SELECT p.*, r.period, r.status AS run_status, r.number AS run_number, r.pay_date, r.currency, e.user_id
                               FROM hr.payslips p JOIN hr.payroll_runs r ON r.id = p.run_id JOIN hr.employees e ON e.id = p.employee_id
                              WHERE p.id = $1 AND p.organization_id = $2`, [requireUuid(id, 'Slip gaji'), s.organization.id])).rows[0];
  if (!p) fail(404, 'Slip gaji tidak ditemukan.');
  const own = p.user_id === s.user.id && ['confirmed', 'paid'].includes(p.run_status);
  if (!isHrOfficer(s) && !own) fail(404, 'Slip gaji tidak ditemukan.');
  return p;
}
async function getPayslip(req, url, { id }) {
  const s = await requireHr(req);
  const p = await payslipFor(s, id);
  const lines = (await pool.query(`SELECT * FROM hr.payslip_lines WHERE payslip_id = $1 ORDER BY kind, manual, sequence`, [id])).rows;
  return { data: { ...p, lines, can_edit: isHrOfficer(s) && p.run_status === 'draft' } };
}
async function addLine(req, url, { id }) {
  const s = await requirePayrollOfficer(req);
  const b = await readJson(req);
  return tx(async (client) => {
    const p = await payslipFor(s, id, client);
    const run = await lockRun(client, s, p.run_id);
    if (run.status !== 'draft') fail(409, 'Slip gaji hanya dapat diubah saat payroll masih draft.');
    const kind = oneOf(b.kind, ['earning', 'deduction'], 'Jenis');
    const name = text(b.name, { label: 'Nama komponen', max: 160, required: true });
    const amount = decimal(b.amount, { label: 'Jumlah', min: 1, max: 1e12, places: 0, required: true });
    await client.query(`INSERT INTO hr.payslip_lines(payslip_id, sequence, code, name, kind, amount, taxable, manual) VALUES ($1, 500, 'MANUAL', $2, $3, $4, $5, true)`,
      [id, name, kind, amount, kind === 'earning' && b.taxable !== false]);
    const emp = (await client.query(`${EMP_FOR_PAYROLL} WHERE e.id = $1`, [p.employee_id])).rows[0];
    await writePayslip(client, run, emp, await payrollSettings(s.organization.id, client));
    await refreshTotals(client, run.id);
    await logEvent(client, s, run.id, 'adjusted', `${kind === 'earning' ? 'Tambahan' : 'Potongan'} "${name}" untuk ${p.employee_name}`);
    return { status: 201, body: { data: { ok: true } } };
  });
}
async function deleteLine(req, url, { id }) {
  const s = await requirePayrollOfficer(req);
  return tx(async (client) => {
    const l = (await client.query(`SELECT l.*, p.id AS payslip_id FROM hr.payslip_lines l JOIN hr.payslips p ON p.id = l.payslip_id WHERE l.id = $1 AND p.organization_id = $2 AND l.manual`, [requireUuid(id, 'Baris'), s.organization.id])).rows[0];
    if (!l) fail(404, 'Baris tidak ditemukan.');
    const p = await payslipFor(s, l.payslip_id, client);
    const run = await lockRun(client, s, p.run_id);
    if (run.status !== 'draft') fail(409, 'Slip gaji hanya dapat diubah saat payroll masih draft.');
    await client.query(`DELETE FROM hr.payslip_lines WHERE id = $1`, [id]);
    const emp = (await client.query(`${EMP_FOR_PAYROLL} WHERE e.id = $1`, [p.employee_id])).rows[0];
    await writePayslip(client, run, emp, await payrollSettings(s.organization.id, client));
    await refreshTotals(client, run.id);
    return { data: { ok: true } };
  });
}
async function myPayslips(req) {
  const s = await requireHr(req);
  const { rows } = await pool.query(
    `SELECT p.id, r.period, r.status, r.pay_date, p.gross, p.net, r.currency FROM hr.payslips p JOIN hr.payroll_runs r ON r.id = p.run_id JOIN hr.employees e ON e.id = p.employee_id
      WHERE p.organization_id = $1 AND e.user_id = $2 AND r.status IN ('confirmed','paid') ORDER BY r.period DESC LIMIT 24`, [s.organization.id, s.user.id]);
  return { data: rows };
}

function csvCell(v) { if (v === null || v === undefined) return ''; let x = String(v); if (/^[=+\-@\t\r]/.test(x)) x = `'${x}`; return /[",\n\r]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; }
async function exportBank(req, url, { id }, res) {
  const s = await requirePayrollOfficer(req);
  const run = (await pool.query(`SELECT * FROM hr.payroll_runs WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Payroll'), s.organization.id])).rows[0];
  if (!run || run.status === 'draft' || run.status === 'cancelled') fail(409, 'Daftar transfer tersedia setelah payroll dikonfirmasi.');
  const { rows } = await pool.query(`SELECT employee_number, employee_name, bank_account, net FROM hr.payslips WHERE run_id = $1 AND net > 0 ORDER BY employee_number`, [id]);
  const lines = ['nomor_induk,nama,rekening,jumlah,keterangan', ...rows.map((r) => [r.employee_number, r.employee_name, r.bank_account, Number(r.net).toFixed(0), `Gaji ${run.period}`].map(csvCell).join(','))];
  await audit(null, s, { action: 'EXPORT', resourceType: 'hr.payroll', resourceId: id, summary: `Exported bank transfer list ${run.number}`, moduleKey: M });
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `attachment; filename="orva-transfer-gaji-${run.period}.csv"` });
  res.end('﻿' + lines.join('\r\n'));
}

// ---------------------------------------------------- profiles & components
async function listProfiles(req) {
  const s = await requirePayrollOfficer(req);
  await ensureComponents(pool, s.organization.id);
  const [emps, comps, ecs] = await Promise.all([
    pool.query(`SELECT e.id, e.full_name, e.employee_number, e.status, e.employment_type, d.name AS department_name, e.tax_id, e.bank_account,
                       pp.basic_salary, pp.ptkp_status, pp.bpjs_kesehatan, pp.bpjs_ketenagakerjaan, pp.bpjs_pensiun, pp.overtime_eligible, pp.active AS payroll_active, pp.updated_at
                  FROM hr.employees e LEFT JOIN hr.payroll_profiles pp ON pp.employee_id = e.id LEFT JOIN hr.departments d ON d.id = e.department_id
                 WHERE e.organization_id = $1 AND e.status = 'active' ORDER BY e.employee_number`, [s.organization.id]),
    pool.query(`SELECT * FROM hr.salary_components WHERE organization_id = $1 ORDER BY kind DESC, code`, [s.organization.id]),
    pool.query(`SELECT ec.* FROM hr.employee_components ec JOIN hr.employees e ON e.id = ec.employee_id WHERE e.organization_id = $1`, [s.organization.id]),
  ]);
  return { data: emps.rows.map((e) => ({ ...e, components: ecs.rows.filter((c) => c.employee_id === e.id) })), components: comps.rows, currency: await baseCurrency(s.organization.id) };
}
async function saveProfile(req, url, { employee_id: empId }) {
  const s = await requirePayrollOfficer(req);
  const b = await readJson(req);
  return tx(async (client) => {
    const e = await client.query(`SELECT id FROM hr.employees WHERE id = $1 AND organization_id = $2`, [requireUuid(empId, 'Karyawan'), s.organization.id]);
    if (!e.rowCount) fail(404, 'Karyawan tidak ditemukan.');
    const v = [decimal(b.basic_salary, { label: 'Gaji pokok', min: 0, max: 1e12, places: 0, required: true }), oneOf(b.ptkp_status || 'TK/0', PTKP_STATUSES, 'Status PTKP'),
      b.bpjs_kesehatan !== false, b.bpjs_ketenagakerjaan !== false, b.bpjs_pensiun !== false, b.overtime_eligible === true, b.active !== false];
    await client.query(`INSERT INTO hr.payroll_profiles(employee_id, organization_id, basic_salary, ptkp_status, bpjs_kesehatan, bpjs_ketenagakerjaan, bpjs_pensiun, overtime_eligible, active, updated_by)
                        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
                        ON CONFLICT (employee_id) DO UPDATE SET basic_salary=EXCLUDED.basic_salary, ptkp_status=EXCLUDED.ptkp_status, bpjs_kesehatan=EXCLUDED.bpjs_kesehatan, bpjs_ketenagakerjaan=EXCLUDED.bpjs_ketenagakerjaan,
                          bpjs_pensiun=EXCLUDED.bpjs_pensiun, overtime_eligible=EXCLUDED.overtime_eligible, active=EXCLUDED.active, updated_by=EXCLUDED.updated_by, updated_at=now()`,
    [empId, s.organization.id, ...v, s.user.id]);
    if (Array.isArray(b.components)) {
      await client.query(`DELETE FROM hr.employee_components WHERE employee_id = $1`, [empId]);
      for (const c of b.components) {
        const amount = decimal(c.amount, { label: 'Nilai komponen', min: 0, max: 1e12, places: 0 });
        if (!amount) continue;
        const ok = await client.query(`SELECT 1 FROM hr.salary_components WHERE id = $1 AND organization_id = $2`, [requireUuid(c.component_id, 'Komponen'), s.organization.id]);
        if (!ok.rowCount) fail(422, 'Komponen gaji tidak ditemukan.');
        await client.query(`INSERT INTO hr.employee_components(employee_id, component_id, amount) VALUES ($1,$2,$3)`, [empId, c.component_id, amount]);
      }
    }
    await audit(client, s, { action: 'UPDATE', resourceType: 'hr.payroll_profile', resourceId: empId, summary: 'Updated salary profile', moduleKey: M });
    return { data: { ok: true } };
  });
}
async function saveComponent(req, url, { id }) {
  const s = await requirePayrollOfficer(req);
  const b = await readJson(req);
  const v = [text(b.code, { label: 'Kode', max: 20, required: true }).toUpperCase().replace(/[^A-Z0-9_]/g, '_'), text(b.name, { label: 'Nama', max: 120, required: true }),
    oneOf(b.kind, ['earning', 'deduction'], 'Jenis'), oneOf(b.calc || 'fixed', ['fixed', 'per_day'], 'Perhitungan'), b.fixed_allowance === true && b.kind === 'earning', b.kind === 'earning' && b.taxable !== false, b.active !== false];
  if (['BASIC', 'OVERTIME', 'UNPAID', 'PPH21', 'MANUAL'].includes(v[0]) || /^(BPJS|JHT|JKK|JKM|JP)/.test(v[0])) fail(422, 'Kode ini dipakai sistem. Gunakan kode lain.');
  if (id) {
    const r = await pool.query(`UPDATE hr.salary_components SET code=$3, name=$4, kind=$5, calc=$6, fixed_allowance=$7, taxable=$8, active=$9 WHERE id=$1 AND organization_id=$2`, [requireUuid(id, 'Komponen'), s.organization.id, ...v]);
    if (!r.rowCount) fail(404, 'Komponen tidak ditemukan.');
    return { data: { id } };
  }
  const r = await pool.query(`INSERT INTO hr.salary_components(organization_id, code, name, kind, calc, fixed_allowance, taxable, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [s.organization.id, ...v]);
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}
async function getSettings(req) {
  const s = await requirePayrollOfficer(req);
  return { data: await payrollSettings(s.organization.id) };
}
async function putSettings(req) {
  const s = await requirePayrollOfficer(req);
  const b = await readJson(req);
  const out = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) out[k] = decimal(b[k] ?? DEFAULT_SETTINGS[k], { label: k, min: 0, max: k.endsWith('_cap') ? 1e10 : 1000, places: 4 });
  if (!out.overtime_divisor) fail(422, 'Pembagi upah lembur tidak boleh 0.');
  await saveOrgSetting(s.organization.id, 'payroll', out, s.user.id);
  await audit(null, s, { action: 'UPDATE', resourceType: 'hr.payroll_settings', summary: 'Updated payroll settings', moduleKey: M });
  return { data: out };
}

export const payrollRoutes = [
  ['GET', '/payroll/runs', listRuns],
  ['POST', '/payroll/runs', createRun],
  ['GET', '/payroll/runs/:id', getRun],
  ['POST', '/payroll/runs/:id/actions/:action', runAction],
  ['GET', '/payroll/runs/:id/export', exportBank],
  ['GET', '/payroll/payslips/:id', getPayslip],
  ['POST', '/payroll/payslips/:id/lines', addLine],
  ['DELETE', '/payroll/lines/:id', deleteLine],
  ['GET', '/payroll/my-payslips', myPayslips],
  ['GET', '/payroll/profiles', listProfiles],
  ['PUT', '/payroll/profiles/:employee_id', saveProfile],
  ['POST', '/payroll/components', (req, url) => saveComponent(req, url, {})],
  ['PUT', '/payroll/components/:id', saveComponent],
  ['GET', '/payroll/settings', getSettings],
  ['PUT', '/payroll/settings', putSettings],
];
export { isHrOfficer as isPayrollOfficer };
