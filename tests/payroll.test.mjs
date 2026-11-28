// Payroll API tests: salary profiles, payroll run with prorating, attendance
// allowances, BPJS, PPh 21 TER and annual (December) calculation, manual
// adjustments, Finance journals (confirm, pay, cancel), privacy.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';

let server; let fx; let admin; let member;
const ctx = {};
before(async () => {
  fx = await createFixture();
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberB.email, fx.password);
});
after(async () => { server?.stop(); await fx?.cleanup(); await closePool(); });

const entryLines = async (sourceKey) => (await pool.query(
  `SELECT a.system_key, l.debit, l.credit FROM finance.entries e JOIN finance.entry_lines l ON l.entry_id = e.id JOIN finance.accounts a ON a.id = l.account_id
    WHERE e.organization_id = $1 AND e.source_key = $2`, [fx.orgs.B, sourceKey])).rows;

test('payroll: profiles and access', async () => {
  ctx.emp = (await admin.post('/api/hr/employees', { employee_number: 'P-001', full_name: 'Staf Payroll', user_id: fx.users.memberB.id, hire_date: '2024-01-01', bank_account: 'BCA 111' })).data.data.id;
  ctx.emp2 = (await admin.post('/api/hr/employees', { employee_number: 'P-002', full_name: 'Karyawan Desember', hire_date: '2025-12-01' })).data.data.id;
  assert.equal((await member.get('/api/hr/payroll/runs')).status, 403, 'payroll is HR only');
  assert.equal((await member.put(`/api/hr/payroll/profiles/${ctx.emp}`, { basic_salary: 1 })).status, 403);
  const prof = (await admin.get('/api/hr/payroll/profiles')).data;
  const comp = (code) => prof.components.find((c) => c.code === code).id;
  ctx.kasbon = comp('KASBON');
  const r = await admin.put(`/api/hr/payroll/profiles/${ctx.emp}`, { basic_salary: 10000000, ptkp_status: 'TK/0', components: [{ component_id: comp('T_JABATAN'), amount: 2000000 }, { component_id: comp('T_MAKAN'), amount: 50000 }] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  await admin.put(`/api/hr/payroll/profiles/${ctx.emp2}`, { basic_salary: 10000000, ptkp_status: 'K/1', bpjs_pensiun: false });
  for (const d of ['2025-03-03', '2025-03-04']) await admin.post('/api/hr/attendance', { employee_id: ctx.emp, work_date: d, check_in: '08:00', check_out: '17:00' });
});

test('payroll: monthly run with BPJS and PPh 21 TER', async () => {
  assert.equal((await admin.post('/api/hr/payroll/runs', { period: '2025-13' })).status, 422);
  const run = await admin.post('/api/hr/payroll/runs', { period: '2025-03' });
  assert.equal(run.status, 201, JSON.stringify(run.data));
  ctx.run = run.data.data.id;
  assert.equal((await admin.post('/api/hr/payroll/runs', { period: '2025-03' })).status, 409, 'one run per period');
  const d = (await admin.get(`/api/hr/payroll/runs/${ctx.run}`)).data.data;
  assert.equal(d.payslips.length, 1, 'the December hire is not in March');
  const slip = (await admin.get(`/api/hr/payroll/payslips/${d.payslips[0].id}`)).data.data;
  ctx.slip = slip.id;
  const line = (code) => Number(slip.lines.find((l) => l.code === code)?.amount || 0);
  assert.equal(slip.working_days, 21);
  assert.equal(line('BASIC'), 10000000);
  assert.equal(line('T_MAKAN'), 100000, 'meal allowance per attendance day');
  assert.equal(line('BPJS_KES'), 120000);
  assert.equal(line('BPJS_KES_ER'), 480000);
  assert.equal(line('BPJS_JHT'), 240000);
  assert.equal(line('BPJS_JP'), 105474, 'JP capped');
  assert.equal(Number(slip.tax_base), 12644800, 'bruto includes employer JKK, JKM and BPJS Kesehatan');
  assert.equal(slip.ter_category, 'A');
  assert.equal(Number(slip.ter_rate), 5);
  assert.equal(Number(slip.pph21), 632240);
  assert.equal(Number(slip.net), 12100000 - 120000 - 240000 - 105474 - 632240);
  assert.equal(Number(slip.bpjs_employer), 480000 + 444000 + 28800 + 36000 + 210948);

  // Manual one-off deduction (loan) kept across recalculation.
  assert.equal((await admin.post(`/api/hr/payroll/payslips/${ctx.slip}/lines`, { kind: 'deduction', name: 'Cicilan kasbon', amount: 500000 })).status, 201);
  await admin.post(`/api/hr/payroll/runs/${ctx.run}/actions/recalculate`);
  const s2 = (await admin.get(`/api/hr/payroll/payslips/${ctx.slip}`)).data.data;
  assert.equal(Number(s2.other_deductions), 500000);
  assert.equal(Number(s2.net), Number(slip.net) - 500000);
  assert.equal((await member.get(`/api/hr/payroll/payslips/${ctx.slip}`)).status, 404, 'draft payslips are not visible to employees');
});

test('payroll: confirm, Finance journal, payslip self-service, pay', async () => {
  const c = await admin.post(`/api/hr/payroll/runs/${ctx.run}/actions/confirm`);
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.match(c.data.data.number, /^PAY\/2025\//);
  const lines = await entryLines(`hr.payroll:${ctx.run}`);
  const sum = (k, side) => lines.filter((l) => l.system_key === k).reduce((a, l) => a + Number(l[side]), 0);
  assert.equal(sum('salary_expense', 'debit'), 12100000);
  assert.equal(sum('pph21_payable', 'credit'), 632240);
  assert.equal(sum('employee_receivable', 'credit'), 500000);
  assert.equal(lines.reduce((a, l) => a + Number(l.debit) - Number(l.credit), 0), 0, 'balanced');
  const mine = (await member.get('/api/hr/payroll/my-payslips')).data.data;
  assert.equal(mine.length, 1);
  assert.equal((await member.get(`/api/hr/payroll/payslips/${mine[0].id}`)).status, 200);
  assert.equal((await admin.post(`/api/hr/payroll/payslips/${ctx.slip}/lines`, { kind: 'earning', name: 'X', amount: 1 })).status, 409, 'confirmed payslips are locked');
  const csv = await admin.get(`/api/hr/payroll/runs/${ctx.run}/export`);
  assert.ok(String(csv.data).includes('BCA 111'));
  await admin.post(`/api/hr/payroll/runs/${ctx.run}/actions/pay`, { method: 'bank_transfer' });
  const paid = await entryLines(`hr.payroll.paid:${ctx.run}`);
  assert.equal(paid.find((l) => l.system_key === 'salary_payable').debit, String((12100000 - 120000 - 240000 - 105474 - 632240 - 500000).toFixed(2)));
  assert.equal((await admin.post(`/api/hr/payroll/runs/${ctx.run}/actions/cancel`, { reason: 'x' })).status, 409, 'paid runs cannot be cancelled');
});

test('payroll: December annual PPh 21 and cancellation reversal', async () => {
  const dec = (await admin.post('/api/hr/payroll/runs', { period: '2025-12' })).data.data.id;
  const d = (await admin.get(`/api/hr/payroll/runs/${dec}`)).data.data;
  const s = d.payslips.find((p) => p.employee_number === 'P-002');
  const slip = (await admin.get(`/api/hr/payroll/payslips/${s.id}`)).data.data;
  assert.equal(slip.annualized, true);
  assert.equal(Number(slip.pph21), 0, 'one month of salary stays below PTKP K/1');
  const regular = (await admin.get(`/api/hr/payroll/payslips/${d.payslips.find((p) => p.employee_number === 'P-001').id}`)).data.data;
  assert.equal(regular.annualized, true);
  // Jan–Nov were not run, so the year's tax is computed on March + December.
  assert.ok(Number(regular.pph21) < 0, 'over-withholding from the TER month is returned in December');
  const conf = await admin.post(`/api/hr/payroll/runs/${dec}/actions/confirm`); assert.equal(conf.status, 200, JSON.stringify(conf.data));
  assert.equal((await admin.post(`/api/hr/payroll/runs/${dec}/actions/cancel`, {})).status, 422, 'reason required');
  assert.equal((await admin.post(`/api/hr/payroll/runs/${dec}/actions/cancel`, { reason: 'Salah data' })).status, 200);
  const rev = await entryLines(`hr.payroll:${dec}:reversal`);
  assert.ok(rev.length > 0, 'cancelling a confirmed run reverses its journal');
  assert.equal((await admin.post('/api/hr/payroll/runs', { period: '2025-12' })).status, 201, 'a cancelled period can be run again');
});
