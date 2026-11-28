// Asset Management API tests: categories, asset registration and
// confirmation (acquisition journal), opening assets, monthly depreciation
// batches, disposal with gain/loss, maintenance plans and work orders, access.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';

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

const journal = async (key) => (await pool.query(
  `SELECT a.system_key, l.debit, l.credit FROM finance.entries e JOIN finance.entry_lines l ON l.entry_id = e.id JOIN finance.accounts a ON a.id = l.account_id
    WHERE e.organization_id = $1 AND e.source_key = $2`, [fx.orgs.B, key])).rows;
const side = (lines, k, s) => lines.filter((l) => l.system_key === k).reduce((t, l) => t + Number(l[s]), 0);
const ym = (d) => d.toISOString().slice(0, 7);
const monthsAgo = (n) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - n); return d; };

test('assets: register and confirm with acquisition journal', async () => {
  assert.equal((await adminA.get('/api/assets/assets')).status, 403, 'org A does not run Assets');
  const cats = (await admin.get('/api/assets/categories')).data.data;
  ctx.kom = cats.find((c) => c.code === 'KOM').id;
  const start = monthsAgo(3);
  const a = await member.post('/api/assets/assets', { name: 'Laptop Engineering', category_id: ctx.kom, cost: 12000000, acquisition_date: start.toISOString().slice(0, 10), acquisition_posting: 'bank', location: 'Kantor Jakarta' });
  assert.equal(a.status, 201, JSON.stringify(a.data));
  ctx.laptop = a.data.data.id;
  assert.match(a.data.data.code, /^AST\/\d{4}\/0001$/);
  const draft = (await member.get(`/api/assets/assets/${ctx.laptop}`)).data.data;
  assert.equal(draft.schedule.length, 48);
  assert.equal(Number(draft.schedule[0].amount), 250000);
  assert.equal((await member.post(`/api/assets/assets/${ctx.laptop}/actions/confirm`)).status, 403, 'confirm needs approve');
  assert.equal((await admin.post('/api/assets/assets', { name: 'X', category_id: ctx.kom, cost: 100, salvage_value: 100, acquisition_date: '2026-01-01' })).status, 422);
  assert.equal((await admin.post('/api/assets/assets', { name: 'X', category_id: ctx.kom, cost: 100, acquisition_date: '2026-01-01', opening_accumulated: 10 })).status, 422, 'opening only for opening assets');
  assert.equal((await admin.post(`/api/assets/assets/${ctx.laptop}/actions/confirm`)).status, 200);
  const j = await journal(`assets.acquired:${ctx.laptop}`);
  assert.equal(side(j, 'fixed_asset', 'debit'), 12000000);
  assert.equal(side(j, 'bank', 'credit'), 12000000);
});

test('assets: opening balance asset continues depreciation', async () => {
  const msn = (await admin.get('/api/assets/categories')).data.data.find((c) => c.code === 'MSN').id;
  const r = await admin.post('/api/assets/assets', { code: 'MSN-01', name: 'Forklift', category_id: msn, cost: 96000000, acquisition_date: '2022-01-10', acquisition_posting: 'opening', opening_accumulated: 48000000, depreciation_start: ym(monthsAgo(1)) });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  ctx.forklift = r.data.data.id;
  await admin.post(`/api/assets/assets/${ctx.forklift}/actions/confirm`);
  const a = (await admin.get(`/api/assets/assets/${ctx.forklift}`)).data.data;
  assert.equal(Number(a.accumulated), 48000000);
  assert.equal(Number(a.book_value), 48000000);
  const j = await journal(`assets.acquired:${ctx.forklift}`);
  assert.equal(side(j, 'fixed_asset', 'debit'), 96000000);
  assert.equal(side(j, 'accumulated_depreciation', 'credit'), 48000000);
  assert.equal(side(j, 'opening', 'credit'), 48000000);
});

test('assets: monthly depreciation batches', async () => {
  const upTo = ym(monthsAgo(1));
  const ov = (await admin.get(`/api/assets/depreciation?up_to=${upTo}`)).data.data;
  assert.equal(ov.pending.length, 2);
  assert.equal((await member.post('/api/assets/depreciation/run', { up_to: upTo })).status, 403);
  assert.equal((await admin.post('/api/assets/depreciation/run', { up_to: '2999-01' })).status, 422, 'no future months');
  const run = await admin.post('/api/assets/depreciation/run', { up_to: upTo });
  assert.equal(run.status, 200, JSON.stringify(run.data));
  assert.equal(run.data.data.batches.length, 3, 'one batch per month (3 months of laptop, forklift from last month)');
  const laptop = (await admin.get(`/api/assets/assets/${ctx.laptop}`)).data.data;
  assert.equal(Number(laptop.accumulated), 750000);
  const forklift = (await admin.get(`/api/assets/assets/${ctx.forklift}`)).data.data;
  const [y, m] = upTo.split('-').map(Number);
  const remaining = 96 - ((y - 2022) * 12 + (m - 1));     // in service since 2022-01, 96 months life
  ctx.forkliftMonthly = Math.round(48000000 / remaining);   // whole rupiah
  assert.equal(Number(forklift.accumulated), 48000000 + ctx.forkliftMonthly, 'remaining book value spread over the remaining life');
  const last = run.data.data.batches.at(-1);
  const batch = (await pool.query(`SELECT id FROM assets.depreciation_batches WHERE organization_id = $1 AND number = $2`, [fx.orgs.B, last.number])).rows[0];
  const j = await journal(`assets.depreciation:${batch.id}`);
  assert.equal(side(j, 'depreciation_expense', 'debit'), Math.round((250000 + ctx.forkliftMonthly) * 100) / 100);
  assert.equal((await admin.post('/api/assets/depreciation/run', { up_to: upTo })).status, 409, 'nothing left to post');
});

test('assets: disposal books gain or loss', async () => {
  const today = new Date().toISOString().slice(0, 10);
  assert.equal((await admin.post(`/api/assets/assets/${ctx.laptop}/actions/dispose`, { date: today, type: 'sale', proceeds: 12000000 })).status, 422, 'reason required');
  const d = await admin.post(`/api/assets/assets/${ctx.laptop}/actions/dispose`, { date: today, type: 'sale', proceeds: 12000000, method: 'bank', reason: 'Dijual ke karyawan' });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  // Current month depreciation is posted first: 4 months x 250,000.
  assert.equal(d.data.data.book_value, 11000000);
  assert.equal(d.data.data.gain_loss, 1000000);
  const j = await journal(`assets.disposed:${ctx.laptop}`);
  assert.equal(side(j, 'accumulated_depreciation', 'debit'), 1000000);
  assert.equal(side(j, 'fixed_asset', 'credit'), 12000000);
  assert.equal(side(j, 'other_income', 'credit'), 1000000);
  assert.equal(j.reduce((t, l) => t + Number(l.debit) - Number(l.credit), 0), 0);
  const a = (await admin.get(`/api/assets/assets/${ctx.laptop}`)).data.data;
  assert.equal(a.status, 'disposed');
  assert.equal(a.schedule.filter((l) => !l.posted_at).length, 0, 'future lines removed');
  assert.equal((await admin.put(`/api/assets/assets/${ctx.laptop}`, { name: 'X', category_id: ctx.kom })).status, 409);
});

test('assets: maintenance plans and work orders', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const plan = await member.post(`/api/assets/assets/${ctx.forklift}/plans`, { name: 'Servis berkala 3 bulan', interval_days: 90, next_due: today });
  assert.equal(plan.status, 201, JSON.stringify(plan.data));
  const due = (await member.get('/api/assets/maintenance')).data.data;
  assert.equal(due.plans.length, 1);
  const wo = (await member.post(`/api/assets/assets/${ctx.forklift}/work-orders`, { plan_id: plan.data.data.id })).data.data.id;
  assert.equal((await member.post(`/api/assets/assets/${ctx.forklift}/work-orders`, { plan_id: plan.data.data.id })).status, 409, 'one open work order per plan');
  assert.equal((await member.post(`/api/assets/work-orders/${wo}/actions/done`, { cost: 1500000, payment_method: 'bank' })).status, 403, 'booking cost needs approve');
  const done = await admin.post(`/api/assets/work-orders/${wo}/actions/done`, { cost: 1500000, payment_method: 'cash', vendor: 'Bengkel Forklift Jaya', performed_by: 'Teknisi', downtime_hours: 4 });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const j = await journal(`assets.maintenance:${wo}`);
  assert.equal(side(j, 'maintenance_expense', 'debit'), 1500000);
  assert.equal(side(j, 'cash', 'credit'), 1500000);
  const a = (await admin.get(`/api/assets/assets/${ctx.forklift}`)).data.data;
  assert.equal(a.plans[0].next_due > today, true, 'next due moves by the interval');
  assert.equal(a.maintenance_cost, 1500000);
  const ov = (await admin.get('/api/assets/overview')).data.data;
  assert.equal(Number(ov.active_count), 1);
});
