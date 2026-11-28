// HR API tests: employees and privacy, structure, leave (working days,
// balances, approvals by manager/HR), attendance, expense claims with Finance
// postings, offboarding and isolation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool } from './helpers.mjs';

let server; let fx; let admin; let member; let adminA;
const ctx = {};
before(async () => {
  fx = await createFixture();
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberB.email, fx.password);
  adminA = new Client(server.base); await adminA.login(fx.users.adminA.email, fx.password);
});
after(async () => { server?.stop(); await fx?.cleanup(); await closePool(); });

/** Next Monday (ISO date) at least a week ahead. */
function nextMonday(weeks = 1) { const d = new Date(); d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7) + 7 * (weeks - 1)); return d.toISOString().slice(0, 10); }
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

test('hr: structure, employees and privacy', async () => {
  assert.equal((await adminA.get('/api/hr/employees')).status, 403, 'org A does not run HR');
  const dep = (await admin.post('/api/hr/structure/departments', { code: 'ops', name: 'Operasional' })).data.data.id;
  const pos = (await admin.post('/api/hr/structure/positions', { name: 'Supervisor', department_id: dep })).data.data.id;
  const boss = await admin.post('/api/hr/employees', { employee_number: 'e-001', full_name: 'Bos Operasional', user_id: fx.users.adminB.id, department_id: dep, position_id: pos, hire_date: '2024-01-01', national_id: '3171000000000001', bank_account: 'BCA 123' });
  assert.equal(boss.status, 201, JSON.stringify(boss.data));
  ctx.boss = boss.data.data.id;
  const staff = await admin.post('/api/hr/employees', { employee_number: 'E-002', full_name: 'Staf Gudang', user_id: fx.users.memberB.id, department_id: dep, manager_id: ctx.boss, hire_date: '2025-01-01', national_id: '3171000000000002' });
  ctx.staff = staff.data.data.id;
  assert.equal((await admin.post('/api/hr/employees', { employee_number: 'E-002', full_name: 'Duplikat' })).status, 409);
  assert.equal((await admin.post('/api/hr/employees', { employee_number: 'E-003', full_name: 'Kontrak', employment_type: 'contract' })).status, 422, 'contract needs an end date');
  ctx.third = (await admin.post('/api/hr/employees', { employee_number: 'E-003', full_name: 'Teknisi Kontrak', employment_type: 'contract', contract_end_date: addDays(new Date().toISOString().slice(0, 10), 20), manager_id: ctx.staff, hire_date: '2025-06-01' })).data.data.id;
  assert.equal((await admin.put(`/api/hr/employees/${ctx.boss}`, { employee_number: 'E-001', full_name: 'Bos Operasional', manager_id: ctx.third })).status, 422, 'reporting cycle refused');
  assert.equal((await admin.post('/api/hr/employees', { employee_number: 'E-009', full_name: 'X', user_id: fx.users.memberB.id })).status, 409, 'one employee per user');

  const asMember = (await member.get(`/api/hr/employees/${ctx.boss}`)).data.data;
  assert.equal(asMember.national_id, undefined, 'colleagues cannot see personal data');
  assert.equal(asMember.personal_visible, false);
  const self = (await member.get('/api/hr/me')).data.data;
  assert.equal(self.employee.national_id, '3171000000000002', 'employees see their own personal data');
  assert.equal(self.team.reports, 1);
  assert.equal((await member.post('/api/hr/employees', { employee_number: 'E-010', full_name: 'Y' })).status, 201, 'members can create (default role) but cannot set personal data');
  const ending = (await admin.get('/api/hr/employees?contract_ending=1')).data.data;
  assert.ok(ending.some((e) => e.id === ctx.third));
});

test('hr: leave working days, balances and approvals', async () => {
  const types = (await member.get('/api/hr/leave-types')).data.data;
  ctx.annual = types.find((t) => t.code === 'ANNUAL').id;
  ctx.sick = types.find((t) => t.code === 'SICK').id;
  const year = Number(new Date().toISOString().slice(0, 4));
  let bal = (await member.get('/api/hr/me')).data.data.balances.find((b) => b.leave_type_id === ctx.annual);
  assert.equal(bal.allocated, 12, 'annual allocation created on hire');
  const mon = nextMonday(2);
  if (mon.slice(0, 4) !== String(year)) return; // year boundary: skip balance checks
  await admin.post('/api/hr/holidays', { holiday_date: addDays(mon, 2), name: 'Libur Uji' });
  const r = await member.post('/api/hr/leave', { leave_type_id: ctx.annual, date_from: mon, date_to: addDays(mon, 6), reason: 'Liburan' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.data.days, 4, 'Mon–Sun minus weekend and one holiday = 4 working days');
  assert.equal((await member.post('/api/hr/leave', { leave_type_id: ctx.sick, date_from: addDays(mon, 1), date_to: addDays(mon, 1) })).status, 409, 'overlap refused');
  assert.equal((await member.post('/api/hr/leave', { leave_type_id: ctx.annual, date_from: nextMonday(4), date_to: addDays(nextMonday(4), 11) })).status, 422, 'over balance (12 − 4 pending)');
  bal = (await member.get('/api/hr/me')).data.data.balances.find((b) => b.leave_type_id === ctx.annual);
  assert.equal(bal.pending, 4); assert.equal(bal.remaining, 8);
  assert.equal((await member.post(`/api/hr/leave/${r.data.data.id}/actions/approve`)).status, 403, 'no self-approval');
  assert.ok((await admin.get('/api/console/notifications')).data.data.some((n) => n.title.includes('Staf Gudang')), 'manager notified');
  assert.equal((await admin.post(`/api/hr/leave/${r.data.data.id}/actions/approve`)).status, 200);
  bal = (await member.get('/api/hr/me')).data.data.balances.find((b) => b.leave_type_id === ctx.annual);
  assert.equal(bal.taken, 4);

  // Direct manager without approve permission can process their report's request.
  const t = await admin.post('/api/hr/leave', { employee_id: ctx.third, leave_type_id: ctx.sick, date_from: nextMonday(3), date_to: nextMonday(3) });
  assert.equal(t.status, 201);
  const team = (await member.get('/api/hr/leave?scope=team')).data.data;
  assert.ok(team.some((x) => x.id === t.data.data.id));
  assert.equal((await member.post(`/api/hr/leave/${t.data.data.id}/actions/reject`, { reason: 'Jadwal padat' })).status, 200);
  assert.equal((await member.get('/api/hr/leave?scope=all')).status, 403, 'only HR sees all requests');
  const cal = (await member.get(`/api/hr/leave-calendar?month=${mon.slice(0, 7)}`)).data.data;
  assert.ok(cal.leaves.length >= 1);
});

test('hr: attendance', async () => {
  assert.equal((await member.post('/api/hr/me/check-out')).status, 409, 'check-in first');
  assert.equal((await member.post('/api/hr/me/check-in')).status, 200);
  assert.equal((await member.post('/api/hr/me/check-in')).status, 409);
  assert.equal((await member.post('/api/hr/me/check-out')).status, 200);
  const mine = (await member.get('/api/hr/attendance')).data.data;
  assert.equal(mine.length, 1);
  assert.equal((await admin.post('/api/hr/attendance', { employee_id: ctx.third, work_date: '2026-11-02', check_in: '08:00', check_out: '17:30' })).status, 200);
  const all = (await admin.get('/api/hr/attendance?date_from=2026-11-01&date_to=2026-11-30')).data.data;
  assert.equal(all.find((a) => a.employee_id === ctx.third).hours, 9.5);
});

test('hr: expense claims are approved, paid and journalised', async () => {
  const c = await member.post('/api/hr/expenses', { title: 'Kunjungan customer Bekasi', lines: [{ expense_date: '2026-11-20', category: 'transport', description: 'Tol + bensin', amount: 175000 }, { expense_date: '2026-11-20', category: 'meals', description: 'Makan siang', amount: 85000 }] });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  const id = c.data.data.id;
  assert.equal((await member.post(`/api/hr/expenses/${id}/actions/submit`)).status, 200);
  assert.equal((await member.post(`/api/hr/expenses/${id}/actions/approve`)).status, 403);
  assert.equal((await admin.post(`/api/hr/expenses/${id}/actions/approve`)).status, 200);
  assert.equal((await member.post(`/api/hr/expenses/${id}/actions/pay`, { method: 'cash' })).status, 403, 'only HR pays');
  assert.equal((await admin.post(`/api/hr/expenses/${id}/actions/pay`, { method: 'cash' })).status, 200);
  const claim = (await member.get(`/api/hr/expenses/${id}`)).data.data;
  assert.equal(claim.status, 'paid'); assert.equal(Number(claim.total), 260000);
  const entries = (await admin.get(`/api/finance/entries?q=${encodeURIComponent(claim.number)}`)).data.data;
  assert.equal(entries.length, 2, 'approval and payment journals');
  const tb = (await admin.get('/api/finance/reports/trial-balance')).data.data;
  const payable = tb.rows.find((r) => r.code === '2-1500');
  assert.equal(payable.closing, 0, 'employee payable settled');
  assert.equal(tb.rows.find((r) => r.code === '6-8000').closing, 260000);
});

test('hr: offboarding and reports', async () => {
  const lv = await admin.post('/api/hr/leave', { employee_id: ctx.third, leave_type_id: ctx.sick, date_from: nextMonday(5), date_to: nextMonday(5) });
  assert.equal((await member.post(`/api/hr/employees/${ctx.third}/status`, { status: 'resigned', exit_date: '2026-12-31', reason: 'x' })).status, 200, 'default member role can update');
  const e = (await admin.get(`/api/hr/employees/${ctx.third}`)).data.data;
  assert.equal(e.status, 'resigned');
  const req = (await admin.get('/api/hr/leave?scope=all')).data.data.find((x) => x.id === lv.data.data.id);
  assert.equal(req.status, 'cancelled', 'pending leave cancelled on exit');
  const ov = (await admin.get('/api/hr/overview')).data.data;
  assert.ok(Number(ov.headcount) >= 2);
  const chart = (await member.get('/api/hr/org-chart')).data.data;
  assert.ok(chart.some((x) => x.id === ctx.staff && x.manager_id === ctx.boss));
  assert.equal((await member.get('/api/hr/export/employees')).status, 403);
  assert.equal((await admin.get('/api/hr/export/employees')).status, 200);
});
