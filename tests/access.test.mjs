// Role access policies: catalog from manifests, permission matrix, sensitive
// fields (hidden / readonly), action guards, record scopes, admin bypass.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';
import { hashPassword } from '../apps/platform/lib/session.mjs';
import { validateManifest } from '../apps/platform/registry.mjs';

let server; let fx; let owner; let admin; let member; let ownerId; let roleId;
const ctx = {};
before(async () => {
  fx = await createFixture();
  server = await startServer();
  const email = `owner.${fx.tag}@test.orva.local`;
  ownerId = (await pool.query(`INSERT INTO core.users(email, full_name, password_hash, is_platform_owner) VALUES ($1, 'Test Owner', $2, true) RETURNING id`, [email, await hashPassword(fx.password)])).rows[0].id;
  await pool.query(`INSERT INTO core.memberships(user_id, organization_id, role) VALUES ($1, $2, 'admin')`, [ownerId, fx.orgs.B]);
  owner = new Client(server.base); await owner.login(email, fx.password);
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberB.email, fx.password);
});
after(async () => {
  server?.stop();
  await pool.query(`UPDATE core.memberships SET role_id = NULL WHERE role_id = $1`, [roleId]).catch(() => {});
  await fx?.cleanup();
  await pool.query(`DELETE FROM core.users WHERE id = $1`, [ownerId]);
  await closePool();
});

test('access: manifest validation', () => {
  const base = { key: 'demo', name: 'Demo', version: '0.1.0.0', route: '/demo', changelog: [{ version: '0.1.0.0', notes: ['x'] }] };
  assert.deepEqual(validateManifest({ ...base, access: { actions: [{ key: 'demo.orders.cancel', label: 'Batal', routes: ['POST /orders/:id/actions/cancel'] }] } }), []);
  const errs = validateManifest({ ...base, access: { actions: [{ key: 'other.x.y', label: 'X', routes: ['GO /x'] }], fields: [{ key: 'demo.cost', label: 'C', policies: ['secret'] }] } });
  assert.equal(errs.length, 3, errs.join('; '));
});

test('access: catalog and role editor round trip', async () => {
  assert.equal((await member.get('/api/admin/access-catalog')).status, 403);
  const cat = (await owner.get(`/api/admin/access-catalog?organization_id=${fx.orgs.B}`)).data.data;
  assert.deepEqual(cat.actions, ['read', 'create', 'update', 'delete', 'export', 'approve']);
  const sales = cat.modules.find((m) => m.module_key === 'sales');
  assert.ok(sales.enabled && sales.actions.some((a) => a.key === 'sales.invoices.cancel') && sales.fields.some((f) => f.key === 'sales.cost_price') && sales.scopes.length === 2);
  // A disabled module is not offered in the role editor.
  await pool.query(`UPDATE core.modules SET status = 'disabled' WHERE module_key = 'quality'`);
  try {
    const cat2 = (await owner.get(`/api/admin/access-catalog?organization_id=${fx.orgs.B}`)).data.data;
    assert.ok(!cat2.modules.some((m) => m.module_key === 'quality'), 'disabled modules are not listed');
    assert.ok(cat.modules.some((m) => m.module_key === 'quality'));
  } finally { await pool.query(`UPDATE core.modules SET status = 'available' WHERE module_key = 'quality'`); }
  const perms = ['sales', 'inventory', 'analytics'].flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.update`]).concat(['hr.read', 'hr.approve']);
  const r = await owner.post('/api/admin/roles', { organization_id: fx.orgs.B, name: 'Gudang Terbatas', code: `gudang_${fx.tag}`, permissions: perms });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  roleId = r.data.data.id;
  const policies = {
    record_scopes: [{ resource_key: 'sales.quotations', scope_type: 'own' }],
    field_policies: [{ resource_key: 'inventory', field_key: 'cost', policy: 'hidden' }, { resource_key: 'sales', field_key: 'cost_price', policy: 'hidden' }, { resource_key: 'hr', field_key: 'salary', policy: 'readonly' }],
    action_policies: [{ resource_key: 'inventory.operations', action_key: 'cancel', allowed: false }],
  };
  assert.equal((await owner.put(`/api/admin/roles/${roleId}/policies`, policies)).status, 200);
  const back = (await owner.get(`/api/admin/roles/${roleId}/policies`)).data.data;
  assert.equal(back.field_policies.length, 3);
  assert.equal(back.action_policies[0].allowed, false);
  assert.equal((await owner.put(`/api/admin/users/${fx.users.memberB.id}/role`, { organization_id: fx.orgs.B, role_id: roleId })).status, 200);
  const me = (await member.get('/api/console/me')).data;
  assert.equal(me.restrictions.fields['inventory.cost'], 'hidden');
  assert.deepEqual(me.restrictions.denied_actions, ['inventory.operations.cancel']);
  assert.deepEqual(me.modules.find((m) => m.module_key === 'inventory').permissions, ['read', 'create', 'update']);
  assert.equal((await member.del('/api/crm/records/00000000-0000-4000-8000-000000000000')).status, 403, 'CRM is not in the role');
});

test('access: hidden cost is masked and cannot be written', async () => {
  ctx.pump = (await admin.post('/api/sales/products', { sku: 'ACC-PUMP', name: 'Pompa Akses', product_type: 'goods', sale_price: 2000, cost_price: 1000 })).data.data.id;
  const list = (await member.get('/api/sales/products?q=ACC-PUMP')).data.data;
  assert.equal(list[0].cost_price, null, 'cost masked for the role');
  assert.equal(Number((await admin.get(`/api/sales/products/${ctx.pump}`)).data.data.cost_price), 1000, 'admins are not restricted');
  // Saving the product (form sends an empty cost) keeps the stored cost.
  assert.equal((await member.put(`/api/sales/products/${ctx.pump}`, { sku: 'ACC-PUMP', name: 'Pompa Akses 2', product_type: 'goods', sale_price: 2100, cost_price: 0 })).status, 200);
  assert.equal(Number((await admin.get(`/api/sales/products/${ctx.pump}`)).data.data.cost_price), 1000);
  const created = (await member.post('/api/sales/products', { sku: 'ACC-NEW', name: 'Baru', product_type: 'goods', sale_price: 10, cost_price: 7 })).data.data.id;
  assert.equal(Number((await admin.get(`/api/sales/products/${created}`)).data.data.cost_price), 0);
  // Inventory: receipt cost comes from the product, not from the hidden field.
  const op = await member.post('/api/inventory/operations', { operation_type: 'receipt', lines: [{ product_id: ctx.pump, quantity: 5, unit_cost: 999999 }] });
  assert.equal(op.status, 201, JSON.stringify(op.data));
  ctx.op = op.data.data.id;
  assert.equal(Number((await admin.get(`/api/inventory/operations/${ctx.op}`)).data.data.lines[0].unit_cost), 1000);
  assert.equal((await member.post(`/api/inventory/operations/${ctx.op}/actions/validate`, {})).status, 200);
  const stock = (await member.get('/api/inventory/stock')).data.data.find((p) => p.product_id === ctx.pump);
  assert.equal(stock.on_hand, 5);
  assert.equal(stock.average_cost, null); assert.equal(stock.value, null);
  assert.equal((await member.get('/api/inventory/overview')).data.data.stock_value, null);
  assert.equal((await member.get('/api/inventory/export/stock')).status, 403);
  assert.equal((await admin.get('/api/inventory/export/stock')).status, 200);
  const dash = (await member.get('/api/analytics/dashboard')).data.data;
  const inv = dash.sections.find((s) => s.module_key === 'inventory');
  assert.ok(!inv.kpis.some((k) => k.format === 'money') && !inv.tops.length, 'no stock value in analytics');
  const home = (await member.get('/api/console/dashboard')).data;
  assert.ok(!JSON.stringify(home).includes('"stock_value"'), 'no stock value on the home dashboard');
});

test('access: action guards and readonly salary', async () => {
  const op = (await member.post('/api/inventory/operations', { operation_type: 'receipt', lines: [{ product_id: ctx.pump, quantity: 1 }] })).data.data.id;
  const denied = await member.post(`/api/inventory/operations/${op}/actions/cancel`, { reason: 'uji' });
  assert.equal(denied.status, 403);
  assert.match(denied.data.error, /dibatasi/);
  assert.equal((await admin.post(`/api/inventory/operations/${op}/actions/cancel`, { reason: 'uji' })).status, 200);
  // Readonly salary: HR approver can read payroll but not change it.
  assert.equal((await member.get('/api/hr/payroll/runs')).status, 200);
  const w = await member.post('/api/hr/payroll/runs', { period: '2025-04' });
  assert.equal(w.status, 403); assert.match(w.data.error, /hanya dapat melihat/);
  // Hidden salary: payroll disappears (own payslips stay reachable).
  await pool.query(`UPDATE core.role_field_policies SET policy = 'hidden' WHERE role_id = $1 AND resource_key = 'hr'`, [roleId]);
  assert.equal((await member.get('/api/hr/payroll/runs')).status, 403);
  assert.equal((await member.get('/api/hr/payroll/my-payslips')).status, 200);
  const hr = (await member.get('/api/analytics/dashboard')).data.data.sections.find((s) => s.module_key === 'hr');
  assert.ok(hr && !hr.kpis.some((k) => k.key === 'payroll'), 'no payroll cost in analytics');
});

test('access: record scope own on quotations', async () => {
  const customer = (await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Scope' } })).data.data.id;
  const q = await admin.post('/api/sales/quotations', { customer_id: customer, lines: [{ description: 'Jasa', quantity: 1, unit_price: 100 }] });
  assert.equal(q.status, 201, JSON.stringify(q.data));
  const mine = (await member.get('/api/sales/quotations')).data.data;
  assert.ok(!mine.some((x) => x.id === q.data.data.id), "another salesperson's quotation is not listed");
  assert.equal((await member.get(`/api/sales/quotations/${q.data.data.id}`)).status, 404);
});
