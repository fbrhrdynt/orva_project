// Subscriptions & Rental tests: period maths, plans, activation & catch-up
// billing, proration, pause/resume, cancel, invoice cancelled in Sales,
// rental pricing, availability, pickup/return with late fee, analytics.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';
import { addMonths, periodOf, priceRental, runBilling } from '../apps/module/mod-subscriptions/api/module.mjs';
import { todayIso } from '../apps/platform/lib/dates.mjs';

let server; let fx; let admin; let member; let adminA;
const ctx = {};
const day = (n) => { const d = new Date(todayIso() + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
before(async () => {
  fx = await createFixture();
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberB.email, fx.password);
  adminA = new Client(server.base); await adminA.login(fx.users.adminA.email, fx.password);
  ctx.customer = (await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Langganan' } })).data.data.id;
  ctx.service = (await admin.post('/api/sales/products', { sku: 'SUB-HOST', name: 'Hosting Bisnis', product_type: 'service', sale_price: 300000 })).data.data.id;
  ctx.genset = (await admin.post('/api/sales/products', { sku: 'RNT-GEN', name: 'Genset 5 kVA', product_type: 'goods', sale_price: 0 })).data.data.id;
});
after(async () => { server?.stop(); await fx?.cleanup(); await closePool(); });

test('subscriptions: period maths', () => {
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28', 'clamped to month end');
  assert.equal(addMonths('2026-02-28', 1, 31), '2026-03-31', 'anchor day restored');
  assert.equal(addMonths('2026-11-15', 3), '2027-02-15');
  const sub = { start_date: '2026-01-31', interval_months: 1, end_date: null, cancel_date: null };
  assert.deepEqual(periodOf(sub, '2026-01-31'), { start: '2026-01-31', end: '2026-02-27', factor: 1 });
  const fixed = { start_date: '2026-01-01', interval_months: 1, end_date: '2026-03-15', cancel_date: null };
  const last = periodOf(fixed, '2026-03-01');
  assert.equal(last.end, '2026-03-15');
  assert.equal(Math.round(last.factor * 31), 15, 'prorated 15 of 31 days');
  const rp = new Map([['p', { active: true, units: 3, price_day: 100, price_week: 600, price_month: null, deposit: 50 }]]);
  const [l] = priceRental([{ product_id: 'p', quantity: 2, description: 'G' }], rp, '2026-01-01', '2026-01-10');
  assert.deepEqual([l.rate_unit, l.periods, l.amount, l.deposit], ['week', 2, 2400, 100], '10 days = 2 weeks × 600 × 2 units');
  const [d] = priceRental([{ product_id: 'p', quantity: 1, description: 'G', rate_unit: 'day' }], rp, '2026-01-01', '2026-01-03');
  assert.equal(d.amount, 300);
});

test('subscriptions: plans and access', async () => {
  assert.equal((await adminA.get('/api/subscriptions/subscriptions')).status, 403, 'org A does not run Subscriptions');
  assert.equal((await member.post('/api/subscriptions/plans', { code: 'X', name: 'X', price: 1 })).status, 403, 'plans need approve');
  const p = await admin.post('/api/subscriptions/plans', { code: 'host-m', name: 'Hosting Bulanan', interval_months: 1, product_id: ctx.service, price: 300000 });
  assert.equal(p.status, 201, JSON.stringify(p.data));
  ctx.plan = p.data.data.id;
  assert.equal((await admin.post('/api/subscriptions/plans', { code: 'bad', name: 'Bad', interval_months: 2, price: 1 })).status, 422);
});

test('subscriptions: activation bills started periods, MRR, pause/resume, cancel', async () => {
  // Started three months ago (anchored on that day): activation bills the 3 started periods + the current one.
  const start = addMonths(todayIso(), -3);
  const r = await member.post('/api/subscriptions/subscriptions', { customer_id: ctx.customer, plan_id: ctx.plan, start_date: start, interval_months: 1, due_days: 14,
    lines: [{ product_id: ctx.service, quantity: 2, unit_price: 300000 }] });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  ctx.sub = r.data.data.id;
  const act = await member.post(`/api/subscriptions/subscriptions/${ctx.sub}/actions/activate`);
  assert.equal(act.status, 200, JSON.stringify(act.data));
  assert.equal(act.data.data.invoices, 4);
  let d = (await member.get(`/api/subscriptions/subscriptions/${ctx.sub}`)).data.data;
  assert.equal(d.status, 'active');
  assert.equal(d.mrr, 600000);
  assert.equal(d.next_invoice_date, addMonths(start, 4));
  assert.equal(d.billings.length, 4);
  const inv = d.billings[0].invoice;
  assert.equal(inv.status, 'draft');
  assert.equal(Number(inv.amount_total), 600000);
  assert.equal(inv.due_date, (() => { const x = new Date(inv.invoice_date + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + 14); return x.toISOString().slice(0, 10); })(), 'due in 14 days');
  const o = (await member.get('/api/subscriptions/overview')).data.data;
  assert.equal(o.mrr, 600000); assert.equal(o.arr, 7200000); assert.equal(o.due, 0);
  // Nothing due: the run bills nothing; "Tagih sekarang" bills the next period in advance.
  assert.equal((await runBilling(fx.orgs.B)).invoices, 0);
  const bill = await member.post(`/api/subscriptions/subscriptions/${ctx.sub}/actions/bill`);
  assert.equal(bill.data.data.invoices.length, 1);
  // A cancelled invoice frees the latest period.
  const latest = (await member.get(`/api/subscriptions/subscriptions/${ctx.sub}`)).data.data.billings[0];
  assert.equal((await admin.post(`/api/sales/invoices/${latest.invoice_id}/actions/cancel`, { reason: 'salah' })).status, 200);
  d = (await member.get(`/api/subscriptions/subscriptions/${ctx.sub}`)).data.data;
  assert.equal(d.next_invoice_date, latest.period_start, 'period billed again');
  assert.equal(d.billings.find((b) => b.id === latest.id).status, 'cancelled');
  // Pause / resume.
  assert.equal((await member.post(`/api/subscriptions/subscriptions/${ctx.sub}/actions/pause`, {})).status, 200);
  assert.equal((await member.get('/api/subscriptions/overview')).data.data.mrr, 0, 'paused subscriptions are not MRR');
  const res = await member.post(`/api/subscriptions/subscriptions/${ctx.sub}/actions/resume`, {});
  assert.equal(res.status, 200);
  assert.ok(res.data.data.next_invoice_date >= todayIso());
  // Cancel: only approvers, not beyond the billed period.
  assert.equal((await member.post(`/api/subscriptions/subscriptions/${ctx.sub}/actions/cancel`, { reason: 'x' })).status, 403);
  assert.equal((await admin.post(`/api/subscriptions/subscriptions/${ctx.sub}/actions/cancel`, { reason: 'x', date: day(400) })).status, 422);
  const c = await admin.post(`/api/subscriptions/subscriptions/${ctx.sub}/actions/cancel`, { reason: 'Pindah vendor' });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.equal((await member.post(`/api/subscriptions/subscriptions/${ctx.sub}/actions/bill`)).status, 409);
});

test('subscriptions: fixed term, auto billing run and expiry', async () => {
  const r = await admin.post('/api/subscriptions/subscriptions', { customer_id: ctx.customer, start_date: day(0), end_date: day(44), interval_months: 1, auto_invoice: true,
    lines: [{ description: 'Sewa server', quantity: 1, unit_price: 3100000 }] });
  ctx.fixed = r.data.data.id;
  await admin.post(`/api/subscriptions/subscriptions/${ctx.fixed}/actions/activate`);
  let d = (await admin.get(`/api/subscriptions/subscriptions/${ctx.fixed}`)).data.data;
  assert.equal(d.billings.length, 1, 'first period billed at activation');
  assert.ok(d.next_period.factor < 1, 'last period prorated');
  // The hourly job bills the next period once it starts.
  assert.equal((await runBilling(fx.orgs.B, d.next_invoice_date)).invoices, 1);
  d = (await admin.get(`/api/subscriptions/subscriptions/${ctx.fixed}`)).data.data;
  assert.equal(d.status, 'expired');
  assert.equal(d.billings[0].period_end, day(44));
  assert.ok(Number(d.billings[0].amount) < 3100000);
});

test('rental: availability, confirm, pickup, late return', async () => {
  assert.equal((await member.post('/api/subscriptions/rental-products', { product_id: ctx.genset, units: 2, price_day: 250000 })).status, 403);
  const rp = await admin.post('/api/subscriptions/rental-products', { product_id: ctx.genset, units: 2, price_day: 250000, price_week: 1500000, deposit: 1000000 });
  assert.equal(rp.status, 201, JSON.stringify(rp.data));
  assert.equal((await member.get('/api/subscriptions/lookup/products?rental=1')).data.data.length, 1);
  const mk = (start, end, quantity) => member.post('/api/subscriptions/rentals', { customer_id: ctx.customer, start_date: start, end_date: end, lines: [{ product_id: ctx.genset, quantity }] });
  const a = await mk(day(-5), day(-2), 2);
  assert.equal(a.status, 201, JSON.stringify(a.data));
  assert.equal(a.data.data.amount, 2 * 4 * 250000, '4 days daily');
  ctx.rental = a.data.data.id;
  let r = (await member.get(`/api/subscriptions/rentals/${ctx.rental}`)).data.data;
  assert.equal(Number(r.deposit), 2000000, 'deposit from the product');
  assert.equal((await member.post(`/api/subscriptions/rentals/${ctx.rental}/actions/confirm`)).status, 200);
  const b = await mk(day(-3), day(3), 1);
  assert.equal((await member.post(`/api/subscriptions/rentals/${b.data.data.id}/actions/confirm`)).status, 409, 'both units are reserved on overlapping days');
  assert.equal((await member.post(`/api/subscriptions/rentals/${ctx.rental}/actions/pickup`, { date: day(-5) })).status, 200);
  // Not returned on time: still holds the units today.
  const avail = (await member.get(`/api/subscriptions/availability?from=${day(0)}&days=3`)).data.data;
  assert.deepEqual(avail.products[0].booked, [2, 0, 0], 'overdue units held until returned');
  assert.ok((await member.get('/api/subscriptions/rentals?status=late')).data.data.some((x) => x.id === ctx.rental));
  const ret = await member.post(`/api/subscriptions/rentals/${ctx.rental}/actions/return`, { date: day(0), deposit_returned: true });
  assert.equal(ret.status, 200, JSON.stringify(ret.data));
  assert.equal(ret.data.data.late_days, 2);
  assert.equal(ret.data.data.late_fee, 2 * 2 * 250000);
  r = (await member.get(`/api/subscriptions/rentals/${ctx.rental}`)).data.data;
  assert.equal(r.status, 'returned');
  assert.deepEqual(r.billings.map((x) => x.kind), ['rental', 'late_fee']);
  assert.equal(Number(r.billings[0].invoice.amount_total), 2000000);
  assert.equal((await member.post(`/api/subscriptions/rentals/${b.data.data.id}/actions/confirm`)).status, 200, 'units free again');
  assert.equal((await member.post(`/api/subscriptions/rentals/${b.data.data.id}/actions/cancel`, { reason: 'x' })).status, 403);
  assert.equal((await admin.post(`/api/subscriptions/rentals/${b.data.data.id}/actions/cancel`, { reason: 'Batal acara' })).data.data.invoiced, true);
});

test('subscriptions: analytics, dashboard and search', async () => {
  const sec = (await admin.get('/api/analytics/dashboard')).data.data.sections.find((x) => x.module_key === 'subscriptions');
  assert.ok(sec);
  // Rental 2,000,000 + late fee 1,000,000 + the cancelled order's 1-week invoice (1,500,000) still open in Sales.
  assert.equal(sec.kpis.find((k) => k.key === 'rental').value, 2000000 + 1000000 + 1500000);
  assert.equal(sec.kpis.find((k) => k.key === 'new').value, 2);
  assert.equal(sec.kpis.find((k) => k.key === 'churned').value, 0, 'churn counts on the last day of service (end of the billed period, still ahead)');
  const home = (await admin.get('/api/console/dashboard')).data;
  assert.ok(JSON.stringify(home).includes('MRR'));
  const srch = (await admin.get('/api/console/search?q=Langganan')).data;
  assert.ok(JSON.stringify(srch).includes('SUB/'));
});
