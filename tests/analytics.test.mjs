// Analytics tests: dashboard combines module sections by access, periods,
// figures match source documents (sales, finance, service), CSV export.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool } from './helpers.mjs';

let server; let fx; let admin; let member; let dev; let adminA;
before(async () => {
  fx = await createFixture();
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberB.email, fx.password);
  dev = new Client(server.base); await dev.login(fx.users.devB.email, fx.password);
  adminA = new Client(server.base); await adminA.login(fx.users.adminA.email, fx.password);
});
after(async () => { server?.stop(); await fx?.cleanup(); await closePool(); });

test('analytics: access, periods and validation', async () => {
  assert.equal((await adminA.get('/api/analytics/dashboard')).status, 403, 'org A does not run Analytics');
  assert.equal((await dev.get('/api/analytics/dashboard')).status, 403, 'needs Analytics access');
  const d = (await admin.get('/api/analytics/dashboard')).data.data;
  assert.equal(d.range.months.length, 12);
  const keys = d.sections.map((s) => s.module_key);
  for (const k of ['sales', 'finance', 'inventory', 'hr', 'service', 'manufacturing', 'quality', 'projects', 'assets', 'procurement']) assert.ok(keys.includes(k), `${k} section`);
  assert.equal(d.sections[0].module_key, 'finance', 'ordered by section order');
  assert.equal((await admin.get('/api/analytics/dashboard?period=custom&from=2020-01-01&to=2026-01-01')).status, 422, 'max 36 months');
  assert.equal((await admin.get('/api/analytics/dashboard?period=custom&from=2026-05-01&to=2026-01-01')).status, 422);
  const ytd = (await admin.get('/api/analytics/dashboard?period=ytd')).data.data;
  assert.equal(ytd.range.from.slice(5), '01-01');
});

test('analytics: figures come from the modules', async () => {
  const customer = (await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Analitik' } })).data.data.id;
  const so = (await admin.post('/api/sales/orders', { customer_id: customer, direct_reason: 'uji', lines: [{ description: 'Jasa konsultasi', quantity: 2, unit_price: 5000000 }] })).data.data.id;
  const inv = (await admin.post(`/api/sales/orders/${so}/actions/create_invoice`)).data.data.invoice_id;
  await admin.post(`/api/sales/invoices/${inv}/actions/post`);
  await admin.post('/api/service/tickets', { subject: 'Tanya invoice', contact_name: 'Andi' });
  const d = (await admin.get('/api/analytics/dashboard')).data.data;
  const sec = (k) => d.sections.find((s) => s.module_key === k);
  const sales = sec('sales');
  assert.equal(sales.kpis.find((k) => k.key === 'revenue').value, 10000000);
  const month = new Date().toISOString().slice(0, 7);
  assert.equal(sales.charts[0].rows.find((r) => r.label === month).revenue, 10000000);
  assert.equal(sales.tops.find((t) => t.key === 'customers').rows[0].label, 'PT Analitik');
  const fin = sec('finance');
  assert.equal(fin.kpis.find((k) => k.key === 'income').value, 10000000, 'income from the automatic sales journal');
  assert.equal(fin.kpis.find((k) => k.key === 'ar').value, 10000000, 'unpaid invoice is a receivable');
  assert.equal(fin.charts.find((c) => c.key === 'profit').rows.find((r) => r.label === month).profit, 10000000);
  assert.equal(sec('service').kpis.find((k) => k.key === 'open').value, 1);
  assert.ok(d.executive.some((k) => k.key === 'revenue' && k.value === 10000000), 'executive KPIs');
  // A member sees only the modules they can read.
  const md = (await member.get('/api/analytics/dashboard')).data.data;
  assert.ok(md.sections.length > 0);
  const csv = await admin.get('/api/analytics/export');
  assert.equal(csv.status, 200);
  assert.ok(String(csv.data).includes('Penjualan (DPP)'));
  assert.ok(String(csv.data).includes('PT Analitik'));
});
