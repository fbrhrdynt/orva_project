// Inventory API tests: receipts and average cost, Sales → Delivery Order →
// Sales delivered quantities, partial validation with backorder, stock
// counts, permissions and tenant isolation.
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

test('inventory: defaults, products and access', async () => {
  const wh = (await admin.get('/api/inventory/warehouses')).data.data;
  assert.equal(wh.length, 1);
  assert.equal(wh[0].code, 'WH');
  const locs = (await admin.get('/api/inventory/locations')).data.data;
  ctx.stock = locs.find((l) => l.code === 'WH/Stock').id;
  assert.ok(locs.some((l) => l.location_type === 'customer') && locs.some((l) => l.location_type === 'adjustment'));
  assert.equal((await adminA.get('/api/inventory/stock')).status, 403, 'org A does not run Inventory');

  const taxes = (await admin.get('/api/sales/catalog/taxes')).data.data;
  ctx.tax = taxes.find((t) => Number(t.rate) === 11).id;
  ctx.pump = (await admin.post('/api/sales/products', { sku: 'INV-PUMP', name: 'Pompa Uji', product_type: 'goods', sale_price: 2000000, cost_price: 1000000 })).data.data.id;
  ctx.valve = (await admin.post('/api/sales/products', { sku: 'INV-VALVE', name: 'Valve Uji', product_type: 'goods', sale_price: 300000, cost_price: 100000 })).data.data.id;
  ctx.svc = (await admin.post('/api/sales/products', { sku: 'INV-SVC', name: 'Jasa Uji', product_type: 'service', sale_price: 500000 })).data.data.id;
  const stock = (await admin.get('/api/inventory/stock')).data.data;
  assert.ok(stock.some((p) => p.product_id === ctx.pump));
  assert.ok(!stock.some((p) => p.product_id === ctx.svc), 'services have no stock');
  const bad = await admin.post('/api/inventory/operations', { operation_type: 'receipt', lines: [{ product_id: ctx.svc, quantity: 1 }] });
  assert.equal(bad.status, 422);
});

test('inventory: receipts update stock and moving average cost', async () => {
  const r1 = await member.post('/api/inventory/operations', { operation_type: 'receipt', partner_name: 'PT Supplier Uji', lines: [{ product_id: ctx.pump, quantity: 10, unit_cost: 1000000 }, { product_id: ctx.valve, quantity: 50 }] });
  assert.equal(r1.status, 201, JSON.stringify(r1.data));
  assert.match(r1.data.data.number, /^IN\/\d{4}\/\d{5}$/);
  let st = (await member.get(`/api/inventory/stock/${ctx.pump}`)).data.data.levels;
  assert.equal(st.on_hand, 0);
  assert.equal((await member.post(`/api/inventory/operations/${r1.data.data.id}/actions/confirm`)).status, 200);
  assert.equal((await member.get(`/api/inventory/stock/${ctx.pump}`)).data.data.levels.incoming, 10);
  assert.equal((await member.post(`/api/inventory/operations/${r1.data.data.id}/actions/validate`, {})).status, 200);
  st = (await member.get(`/api/inventory/stock/${ctx.pump}`)).data.data.levels;
  assert.equal(st.on_hand, 10);
  assert.equal(st.average_cost, 1000000);
  // Second receipt at a higher cost → weighted average.
  const r2 = (await member.post('/api/inventory/operations', { operation_type: 'receipt', lines: [{ product_id: ctx.pump, quantity: 10, unit_cost: 1200000 }] })).data.data;
  await member.post(`/api/inventory/operations/${r2.id}/actions/validate`, {});
  st = (await member.get(`/api/inventory/stock/${ctx.pump}`)).data.data.levels;
  assert.equal(st.on_hand, 20);
  assert.equal(st.average_cost, 1100000);
  assert.equal(st.value, 22000000);
  assert.equal((await member.post(`/api/inventory/operations/${r2.id}/actions/validate`, {})).status, 409, 'cannot validate twice');
});

test('integration: confirmed sales order → delivery order → delivered quantities', async () => {
  const customer = (await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Pelanggan Inventory' } })).data.data.id;
  const q = (await member.post('/api/sales/quotations', { customer_id: customer, lines: [
    { product_id: ctx.pump, quantity: 6, unit_price: 2000000, tax_id: ctx.tax },
    { product_id: ctx.svc, quantity: 1, unit_price: 500000 }] })).data.data;
  const conf = await member.post(`/api/sales/quotations/${q.id}/actions/confirm`, {});
  assert.equal(conf.status, 200, JSON.stringify(conf.data));
  ctx.order = conf.data.data.order_id;
  const ops = (await member.get(`/api/inventory/operations?source_document_id=${ctx.order}`)).data.data;
  assert.equal(ops.length, 1, 'delivery order created from the sales order');
  const out = ops[0];
  assert.equal(out.operation_type, 'delivery');
  assert.equal(out.status, 'ready');
  assert.equal(out.origin, conf.data.data.order_number);
  assert.match(out.number, /^OUT\//);
  assert.equal(Number(out.total_quantity), 6, 'only goods lines are delivered through inventory');
  assert.equal((await member.get(`/api/inventory/stock/${ctx.pump}`)).data.data.levels.reserved, 6);

  // Manual Sales delivery of a stock product is refused (goes through Inventory); the service line is fine.
  const order = (await member.get(`/api/sales/orders/${ctx.order}`)).data.data;
  const pumpLine = order.lines.find((l) => l.product_id === ctx.pump);
  const svcLine = order.lines.find((l) => l.product_id === ctx.svc);
  assert.equal((await member.post(`/api/sales/orders/${ctx.order}/actions/register_delivery`, { lines: [{ order_line_id: pumpLine.id, quantity: 1 }] })).status, 409);
  assert.equal((await member.post(`/api/sales/orders/${ctx.order}/actions/register_delivery`, { lines: [{ order_line_id: svcLine.id, quantity: 1 }] })).status, 200);

  // Partial validation: 4 of 6 → backorder for 2.
  const detail = (await member.get(`/api/inventory/operations/${out.id}`)).data.data;
  const line = detail.lines[0];
  assert.equal(line.available_at_source, 20);
  const v = await member.post(`/api/inventory/operations/${out.id}/actions/validate`, { lines: { [line.id]: 4 } });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.ok(v.data.data.backorder_id);
  let so = (await member.get(`/api/sales/orders/${ctx.order}`)).data.data;
  assert.equal(Number(so.lines.find((l) => l.id === pumpLine.id).qty_delivered), 4, 'sales delivered quantity follows inventory');
  assert.equal(so.delivery_status, 'partial');
  assert.ok(so.deliveries.some((d) => d.number === out.number));
  assert.equal((await member.get(`/api/inventory/stock/${ctx.pump}`)).data.data.levels.on_hand, 16);

  await member.post(`/api/inventory/operations/${v.data.data.backorder_id}/actions/validate`, {});
  so = (await member.get(`/api/sales/orders/${ctx.order}`)).data.data;
  assert.equal(so.delivery_status, 'delivered');
  const moves = (await member.get(`/api/inventory/moves?product_id=${ctx.pump}`)).data.data;
  assert.ok(moves.some((m) => m.to_type === 'customer' && Number(m.unit_cost) === 1100000), 'deliveries leave at average cost');
});

test('inventory: stock cannot go negative; internal transfers; stock counts', async () => {
  const tooMuch = (await member.post('/api/inventory/operations', { operation_type: 'internal', destination_location_id: undefined, lines: [{ product_id: ctx.valve, quantity: 5 }] }));
  assert.equal(tooMuch.status, 422, 'internal transfer needs two different locations');
  const loc = await admin.post('/api/inventory/locations', { warehouse_id: (await admin.get('/api/inventory/warehouses')).data.data[0].id, code: 'RAK-A', name: 'Rak A' });
  assert.equal(loc.status, 201);
  assert.equal((await member.post('/api/inventory/locations', { warehouse_id: loc.data.data.warehouse_id, code: 'X', name: 'X' })).status, 403, 'only admins manage locations');
  const tr = (await member.post('/api/inventory/operations', { operation_type: 'internal', source_location_id: ctx.stock, destination_location_id: loc.data.data.id, lines: [{ product_id: ctx.valve, quantity: 60 }] })).data.data;
  assert.equal((await member.post(`/api/inventory/operations/${tr.id}/actions/validate`, {})).status, 409, 'not enough stock');
  const tr2 = (await member.post('/api/inventory/operations', { operation_type: 'internal', source_location_id: ctx.stock, destination_location_id: loc.data.data.id, lines: [{ product_id: ctx.valve, quantity: 20 }] })).data.data;
  assert.equal((await member.post(`/api/inventory/operations/${tr2.id}/actions/validate`, {})).status, 200);
  const st = (await member.get(`/api/inventory/stock/${ctx.valve}`)).data.data;
  assert.equal(st.levels.on_hand, 50, 'transfers do not change total stock');
  assert.equal(st.locations.find((l) => l.code === 'WH/RAK-A').quantity, '20.0000');

  // Stock count at WH/Stock: valve counted 27 (system 30) → −3 moved to adjustment.
  const tpl = (await member.get(`/api/inventory/count-template?location_id=${ctx.stock}`)).data.data;
  assert.ok(tpl.some((r) => r.product_id === ctx.valve && Number(r.quantity) === 30));
  const count = (await member.post('/api/inventory/operations', { operation_type: 'adjustment', destination_location_id: ctx.stock, lines: [{ product_id: ctx.valve, quantity: 27 }] })).data.data;
  assert.equal((await member.post(`/api/inventory/operations/${count.id}/actions/validate`, {})).status, 403, 'validating a stock count needs approve');
  assert.equal((await admin.post(`/api/inventory/operations/${count.id}/actions/validate`, {})).status, 200);
  const after = (await member.get(`/api/inventory/stock/${ctx.valve}`)).data.data.levels;
  assert.equal(after.on_hand, 47);
  const op = (await member.get(`/api/inventory/operations/${count.id}`)).data.data;
  assert.equal(Number(op.lines[0].theoretical_quantity), 30);
});

test('inventory: reorder rules, overview, cancelled order, isolation', async () => {
  assert.equal((await member.put(`/api/inventory/stock/${ctx.valve}/rule`, { min_quantity: 100, max_quantity: 200 })).status, 200);
  const low = (await member.get('/api/inventory/stock?low=1')).data.data;
  const v = low.find((x) => x.product_id === ctx.valve);
  assert.ok(v && v.low);
  assert.equal(v.suggested_order, 153);
  const ov = (await member.get('/api/inventory/overview')).data.data;
  assert.equal(ov.low_stock, 1);
  assert.ok(ov.stock_value > 0);

  // Cancelling a sales order cancels its open delivery order.
  const customer = (await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Batal' } })).data.data.id;
  const o = (await admin.post('/api/sales/orders', { customer_id: customer, direct_reason: 'Tes batal', lines: [{ product_id: ctx.pump, quantity: 1, unit_price: 2000000 }] })).data.data;
  assert.equal((await admin.post(`/api/sales/orders/${o.id}/actions/cancel`, { reason: 'Customer batal' })).status, 200);
  const ops = (await admin.get(`/api/inventory/operations?source_document_id=${o.id}`)).data.data;
  assert.equal(ops[0].status, 'cancelled');

  // Another organization cannot read this organization's operations.
  const any = (await admin.get('/api/inventory/operations')).data.data[0];
  const other = new Client(server.base); await other.login(fx.users.adminA.email, fx.password);
  assert.equal((await other.get(`/api/inventory/operations/${any.id}`)).status, 403);
  const dash = (await admin.get('/api/console/dashboard')).data;
  assert.ok(dash.sections.some((s) => s.module_key === 'inventory'));
});
