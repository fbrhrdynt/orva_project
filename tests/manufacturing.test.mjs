// Manufacturing API tests: work centers, BOM validation & cost, MO with
// component requirements and shortages, work orders, production through
// Inventory (stock & valuation), make-to-order from sales orders, access.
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

const product = async (sku, name, type, cost) => (await admin.post('/api/sales/products', { sku, name, product_type: type, sale_price: cost * 2, cost_price: cost })).data.data.id;
const stock = async (id) => Number((await pool.query(`SELECT COALESCE(sum(q.quantity), 0) AS q FROM inventory.quants q JOIN inventory.locations l ON l.id = q.location_id WHERE q.organization_id = $1 AND q.product_id = $2 AND l.location_type = 'internal'`, [fx.orgs.B, id])).rows[0].q);
const avg = async (id) => Number((await pool.query(`SELECT average_cost FROM inventory.product_stock WHERE organization_id = $1 AND product_id = $2`, [fx.orgs.B, id])).rows[0]?.average_cost || 0);

test('manufacturing: work centers and BOMs', async () => {
  assert.equal((await adminA.get('/api/manufacturing/boms')).status, 403, 'org A does not run Manufacturing');
  ctx.table = await product('MFG-TABLE', 'Meja Kerja', 'goods', 0);
  ctx.top = await product('MFG-TOP', 'Papan Meja', 'goods', 200000);
  ctx.leg = await product('MFG-LEG', 'Kaki Besi', 'goods', 50000);
  ctx.svc = await product('MFG-SVC', 'Jasa Rakit', 'service', 100000);
  // Stock for the components: 3 tops @200k, 10 legs @50k.
  const r = (await admin.post('/api/inventory/operations', { operation_type: 'receipt', lines: [{ product_id: ctx.top, quantity: 3, unit_cost: 200000 }, { product_id: ctx.leg, quantity: 10, unit_cost: 50000 }] })).data.data.id;
  await admin.post(`/api/inventory/operations/${r}/actions/validate`, {});

  assert.equal((await member.post('/api/manufacturing/workcenters', { code: 'RKT', name: 'Lini Rakit' })).status, 403, 'work centers are supervisor data');
  ctx.wc = (await admin.post('/api/manufacturing/workcenters', { code: 'rkt', name: 'Lini Rakit', cost_per_hour: 60000 })).data.data.id;
  assert.equal((await member.post('/api/manufacturing/boms', { product_id: ctx.table, lines: [] })).status, 422, 'components required');
  assert.equal((await member.post('/api/manufacturing/boms', { product_id: ctx.table, lines: [{ product_id: ctx.svc, quantity: 1 }] })).status, 422, 'services are not components');
  assert.equal((await member.post('/api/manufacturing/boms', { product_id: ctx.table, lines: [{ product_id: ctx.table, quantity: 1 }] })).status, 422, 'no self reference');
  const bom = await member.post('/api/manufacturing/boms', { product_id: ctx.table, quantity: 1, lines: [{ product_id: ctx.top, quantity: 1 }, { product_id: ctx.leg, quantity: 4 }], operations: [{ name: 'Rakit', workcenter_id: ctx.wc, minutes: 30 }] });
  assert.equal(bom.status, 201, JSON.stringify(bom.data));
  ctx.bom = bom.data.data.id;
  const d = (await member.get(`/api/manufacturing/boms/${ctx.bom}`)).data.data;
  assert.equal(d.code, 'BOM-MFG-TABLE');
  assert.equal(d.cost.material, 400000);
  assert.equal(d.cost.labor, 30000);
  assert.equal(d.cost.unit, 430000);
});

test('manufacturing: MO requirements, shortages and work orders', async () => {
  const mo = await member.post('/api/manufacturing/orders', { bom_id: ctx.bom, quantity: 4, deadline: '2099-01-01' });
  assert.equal(mo.status, 201, JSON.stringify(mo.data));
  ctx.mo = mo.data.data.id;
  let o = (await member.get(`/api/manufacturing/orders/${ctx.mo}`)).data.data;
  assert.equal(o.components.find((c) => c.product_id === ctx.leg).quantity_required, '16.0000');
  assert.equal(o.components.find((c) => c.product_id === ctx.top).shortage, 1, '4 tops needed, 3 in stock');
  assert.equal(o.ready, false);
  assert.equal(Number(o.work_orders[0].planned_minutes), 120);
  const req = (await member.get('/api/manufacturing/requirements')).data.data;
  assert.equal(req.find((r) => r.product_id === ctx.leg).shortage, 6);
  assert.equal((await member.post(`/api/manufacturing/work-orders/${o.work_orders[0].id}/start`)).status, 409, 'confirm first');
  await member.post(`/api/manufacturing/orders/${ctx.mo}/actions/confirm`);
  assert.equal((await member.post(`/api/manufacturing/work-orders/${o.work_orders[0].id}/start`)).status, 200);
  o = (await member.get(`/api/manufacturing/orders/${ctx.mo}`)).data.data;
  assert.equal(o.status, 'in_progress', 'starting a work order starts the MO');
  await member.post(`/api/manufacturing/work-orders/${o.work_orders[0].id}/pause`);
  assert.equal((await member.post(`/api/manufacturing/work-orders/${o.work_orders[0].id}/pause`)).status, 409);
});

test('manufacturing: production moves stock and values finished goods', async () => {
  // Producing 4 needs 16 legs but only 10 are in stock: refused, nothing moves.
  const fail = await member.post(`/api/manufacturing/orders/${ctx.mo}/actions/produce`, {});
  assert.equal(fail.status, 409, JSON.stringify(fail.data));
  assert.equal(await stock(ctx.leg), 10);
  // Produce 2 tables with what is there.
  const o = (await member.get(`/api/manufacturing/orders/${ctx.mo}`)).data.data;
  const consumed = Object.fromEntries(o.components.map((c) => [c.id, c.product_id === ctx.top ? 2 : 8]));
  const r = await member.post(`/api/manufacturing/orders/${ctx.mo}/actions/produce`, { quantity: 2, consumed });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.data.component_cost, 2 * 200000 + 8 * 50000);
  assert.equal(await stock(ctx.top), 1);
  assert.equal(await stock(ctx.leg), 2);
  assert.equal(await stock(ctx.table), 2);
  assert.equal(await avg(ctx.table), 400000, 'finished goods valued at consumed material cost');
  const done = (await member.get(`/api/manufacturing/orders/${ctx.mo}`)).data.data;
  assert.equal(done.status, 'done');
  assert.equal(Number(done.quantity_produced), 2);
  assert.ok(done.inventory_reference.includes('MFG/'));
  assert.ok(done.work_orders.every((w) => w.status === 'done'), 'open work orders are closed');
  assert.equal((await member.post(`/api/manufacturing/orders/${ctx.mo}/actions/produce`, {})).status, 409);
  // Inventory shows the production operations.
  const ops = await pool.query(`SELECT operation_type, status FROM inventory.operations WHERE organization_id = $1 AND source_document_id = $2`, [fx.orgs.B, ctx.mo]);
  assert.equal(ops.rows.length, 2);
  assert.ok(ops.rows.every((x) => x.operation_type === 'production' && x.status === 'done'));
});

test('manufacturing: make-to-order from a confirmed sales order', async () => {
  await member.put(`/api/manufacturing/boms/${ctx.bom}`, { product_id: ctx.table, quantity: 1, make_to_order: true, lines: [{ product_id: ctx.top, quantity: 1 }, { product_id: ctx.leg, quantity: 4 }], operations: [] });
  const customer = (await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Kantor Baru' } })).data.data.id;
  const so = await admin.post('/api/sales/orders', { customer_id: customer, direct_reason: 'Pesanan ulang', lines: [{ product_id: ctx.table, quantity: 5, unit_price: 900000 }] });
  assert.equal(so.status, 201, JSON.stringify(so.data));
  // A direct sales order is confirmed on creation (sales.order.confirmed).
  const list = (await member.get('/api/manufacturing/orders?status=draft')).data.data;
  const mto = list.find((x) => x.origin === so.data.data.number || x.source_order_id === so.data.data.id);
  assert.ok(mto, 'draft MO created from the sales order');
  assert.equal(Number(mto.quantity), 5);
  assert.equal((await member.post(`/api/manufacturing/orders/${mto.id}/actions/cancel`, { reason: 'x' })).status, 403, 'cancel is supervisor only');
  assert.equal((await admin.post(`/api/manufacturing/orders/${mto.id}/actions/cancel`, { reason: 'Pelanggan batal' })).status, 200);
  const ov = (await member.get('/api/manufacturing/overview')).data.data;
  assert.equal(Number(ov.done_month), 1);
});
