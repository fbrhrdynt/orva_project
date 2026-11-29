// Quality API tests: control points, checks created from goods receipts and
// production, measure / checklist / pass-fail recording, failed checks raise
// NCRs, NCR workflow and permissions, reports.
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

const product = async (sku, name, cost) => (await admin.post('/api/sales/products', { sku, name, product_type: 'goods', sale_price: cost * 2, cost_price: cost })).data.data.id;

test('quality: control points', async () => {
  assert.equal((await adminA.get('/api/quality/checks')).status, 403, 'org A does not run Quality');
  ctx.pipe = await product('QC-PIPE', 'Pipa Baja 50mm', 100000);
  ctx.box = await product('QC-BOX', 'Kardus Packing', 2000);
  assert.equal((await member.post('/api/quality/control-points', { name: 'x', trigger: 'receipt' })).status, 403, 'control points are quality-manager data');
  assert.equal((await admin.post('/api/quality/control-points', { name: 'Diameter', trigger: 'receipt', check_type: 'measure' })).status, 422, 'limits required');
  assert.equal((await admin.post('/api/quality/control-points', { name: 'Diameter', trigger: 'receipt', check_type: 'measure', min_value: 51, max_value: 49 })).status, 422);
  ctx.cpDiameter = (await admin.post('/api/quality/control-points', { name: 'Ukur diameter', trigger: 'receipt', product_id: ctx.pipe, check_type: 'measure', measure_unit: 'mm', min_value: 49.5, max_value: 50.5 })).data.data.id;
  ctx.cpAll = (await admin.post('/api/quality/control-points', { name: 'Cek kemasan & jumlah', trigger: 'receipt', check_type: 'checklist', checklist: 'Kemasan utuh\nJumlah sesuai surat jalan' })).data.data.id;
  ctx.cpProd = (await admin.post('/api/quality/control-points', { name: 'Final inspection', trigger: 'production', check_type: 'pass_fail', instructions: 'Cek visual dan fungsi' })).data.data.id;
});

test('quality: receipts create checks; measuring and checklist results', async () => {
  const r = (await admin.post('/api/inventory/operations', { operation_type: 'receipt', partner_name: 'PT Baja Uji', lines: [{ product_id: ctx.pipe, quantity: 20, unit_cost: 100000 }, { product_id: ctx.box, quantity: 100, unit_cost: 2000 }] })).data.data.id;
  await admin.post(`/api/inventory/operations/${r}/actions/validate`, {});
  const todo = (await member.get('/api/quality/checks?status=todo')).data.data;
  assert.equal(todo.length, 3, 'diameter for the pipe + packaging checklist for both products');
  assert.ok(todo.every((c) => c.partner_name === 'PT Baja Uji' && c.source_module === 'inventory'));
  const diam = todo.find((c) => c.title === 'Ukur diameter');
  assert.equal((await member.post(`/api/quality/checks/${diam.id}/record`, {})).status, 422, 'measurement required');
  const fail = await member.post(`/api/quality/checks/${diam.id}/record`, { measured_value: 51.2 });
  assert.equal(fail.status, 422, 'a failing check needs notes');
  const f = (await member.post(`/api/quality/checks/${diam.id}/record`, { measured_value: 51.2, notes: '3 batang oversize' })).data.data;
  assert.equal(f.status, 'fail');
  assert.ok(f.alert_id, 'NCR raised');
  ctx.alert = f.alert_id;
  assert.equal((await member.post(`/api/quality/checks/${diam.id}/record`, { measured_value: 50 })).status, 409, 'recorded once');
  const box = todo.find((c) => c.title === 'Cek kemasan & jumlah' && c.product_name === 'Kardus Packing');
  assert.equal((await member.post(`/api/quality/checks/${box.id}/record`, { checklist_result: [true] })).status, 422, 'every item');
  assert.equal((await member.post(`/api/quality/checks/${box.id}/record`, { checklist_result: [true, true] })).data.data.status, 'pass');
});

test('quality: production checks and NCR workflow', async () => {
  // Production through Manufacturing creates a final inspection.
  const finished = await product('QC-RACK', 'Rak Pipa', 0);
  const wc = (await admin.post('/api/manufacturing/workcenters', { code: 'QCW', name: 'Las' })).data.data.id;
  const bom = (await admin.post('/api/manufacturing/boms', { product_id: finished, lines: [{ product_id: ctx.pipe, quantity: 2 }], operations: [{ name: 'Las', workcenter_id: wc, minutes: 10 }] })).data.data.id;
  const mo = (await admin.post('/api/manufacturing/orders', { bom_id: bom, quantity: 2 })).data.data.id;
  await admin.post(`/api/manufacturing/orders/${mo}/actions/confirm`);
  assert.equal((await admin.post(`/api/manufacturing/orders/${mo}/actions/produce`, {})).status, 200);
  const prod = (await member.get('/api/quality/checks?status=todo')).data.data.find((c) => c.source_module === 'manufacturing');
  assert.ok(prod && prod.product_name === 'Rak Pipa');
  assert.equal((await member.post(`/api/quality/checks/${prod.id}/record`, { result: 'pass' })).data.data.status, 'pass');

  // NCR: member investigates; only the quality manager closes, with root cause & action.
  const a = (await member.get(`/api/quality/alerts/${ctx.alert}`)).data.data;
  assert.equal(a.stage, 'new'); assert.equal(a.priority, 'high'); assert.equal(a.partner_name, 'PT Baja Uji');
  await member.put(`/api/quality/alerts/${ctx.alert}`, { stage: 'investigating', assignee_id: fx.users.memberB.id });
  assert.equal((await member.put(`/api/quality/alerts/${ctx.alert}`, { stage: 'closed' })).status, 403);
  assert.equal((await admin.put(`/api/quality/alerts/${ctx.alert}`, { stage: 'closed' })).status, 422, 'root cause & corrective action required');
  await member.put(`/api/quality/alerts/${ctx.alert}`, { stage: 'action', root_cause: 'Toleransi mesin supplier', corrective_action: 'Retur 3 batang ke supplier', preventive_action: 'Minta sertifikat dimensi tiap pengiriman' });
  assert.equal((await admin.put(`/api/quality/alerts/${ctx.alert}`, { stage: 'closed' })).status, 200);
  assert.equal((await member.put(`/api/quality/alerts/${ctx.alert}`, { root_cause: 'x' })).status, 409, 'closed NCRs are locked');
  const manual = await member.post('/api/quality/alerts', { title: 'Keluhan customer: cat mengelupas', priority: 'urgent', product_id: finished });
  assert.equal(manual.status, 201);
  const o = (await member.get('/api/quality/overview')).data.data;
  assert.equal(Number(o.passed), 2); assert.equal(Number(o.failed), 1);
  assert.equal(o.pass_rate, 66.7);
  assert.equal(Number(o.open_alerts), 1);
  assert.ok(o.by_supplier.some((s) => s.label === 'PT Baja Uji' && Number(s.fail) === 1));
});
