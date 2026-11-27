// End-to-end API tests: access control, tenant isolation, CRM and the Sales
// customer-to-cash flow. Run with a development database:
//   set -a; . ./dev.env; set +a; npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';

let server; let fx; let admin; let member; let crmOnly; let adminB; let anon;
const ctx = {};

before(async () => {
  fx = await createFixture();
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminA.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberA.email, fx.password);
  crmOnly = new Client(server.base); await crmOnly.login(fx.users.crmOnlyA.email, fx.password);
  adminB = new Client(server.base); await adminB.login(fx.users.adminB.email, fx.password);
  anon = new Client(server.base);
});

after(async () => {
  server?.stop();
  await fx?.cleanup();
  await closePool();
});

test('platform: health, auth and security basics', async () => {
  assert.equal((await anon.get('/healthz')).data.status, 'ok');
  assert.equal((await anon.get('/api/console/me')).status, 401);
  assert.equal((await anon.post('/api/auth/login', { email: fx.users.adminA.email, password: 'wrong-password' })).status, 401);
  const page = await anon.get('/crm/leads');
  assert.equal(page.status, 302, 'deep link without session redirects to login');
  // Cross-origin state change is rejected.
  const r = await admin.req('POST', '/api/crm/records', { entity: 'customers', data: { name: 'X' } }, { origin: 'https://evil.example' });
  assert.equal(r.status, 403);
});

test('console: profile, modules, favorites and dashboard', async () => {
  const me = (await member.get('/api/console/me')).data;
  assert.equal(me.organization.id, fx.orgs.A);
  const crm = me.modules.find((m) => m.module_key === 'crm');
  assert.ok(crm.accessible);
  assert.deepEqual(crm.permissions, ['read', 'create', 'update'], 'member without role: read/create/update only');
  assert.equal(me.modules.find((m) => m.module_key === 'finance').accessible, false);
  const fav = await member.put('/api/console/favorites', { modules: ['sales', 'crm'] });
  assert.deepEqual(fav.data.modules, ['sales', 'crm']);
  assert.deepEqual((await member.get('/api/console/me')).data.favorites, ['sales', 'crm']);
  const dash = (await admin.get('/api/console/dashboard')).data;
  assert.deepEqual(dash.sections.map((s) => s.module_key), ['crm', 'sales']);
  const crmOnlyMe = (await crmOnly.get('/api/console/me')).data;
  assert.equal(crmOnlyMe.modules.find((m) => m.module_key === 'sales').accessible, false);
});

test('access: module entitlement and permissions are enforced server-side', async () => {
  assert.equal((await crmOnly.get('/api/sales/quotations')).status, 403);
  assert.equal((await member.get('/api/crm/export?entity=customers')).status, 403, 'export needs export permission');
  assert.equal((await admin.get('/api/crm/export?entity=customers')).status, 200);
});

test('crm: customers, duplicates, archive and restore', async () => {
  const c = await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Uji Coba', email: 'buyer@ujicoba.co.id', city: 'Jakarta', unknown_key: 'dropped' } });
  assert.equal(c.status, 201);
  assert.equal(c.data.data.data.unknown_key, undefined, 'unknown keys are dropped');
  ctx.customerId = c.data.data.id;
  const dup = await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'pt uji coba' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.details.duplicate.id, ctx.customerId);
  const bad = await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'Bad Mail', email: 'not-an-email' } });
  assert.equal(bad.status, 422);
  const tmp = await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'Temp Customer' } });
  assert.equal((await member.del(`/api/crm/records/${tmp.data.data.id}`)).status, 403, 'member cannot archive');
  assert.equal((await admin.del(`/api/crm/records/${tmp.data.data.id}`)).status, 200);
  const list = await admin.get('/api/crm/records?entity=customers&q=Temp');
  assert.equal(list.data.data.length, 0, 'archived records are hidden');
  assert.equal((await admin.post(`/api/crm/records/${tmp.data.data.id}/restore`)).status, 200);
  assert.equal((await admin.get('/api/crm/records?entity=customers&q=Temp')).data.data.length, 1);
});

test('crm: lead conversion creates customer, contact and opportunity', async () => {
  const lead = await member.post('/api/crm/records', { entity: 'leads', data: { name: 'Rina Wijaya', company: 'CV Maju Bersama', email: 'rina@majubersama.id', expected_value: 25000000, owner_id: fx.users.memberA.id } });
  assert.equal(lead.status, 201);
  assert.equal(lead.data.data.data.owner, 'Test memberA', 'owner display name filled by server');
  const conv = await member.post(`/api/crm/leads/${lead.data.data.id}/convert`, {});
  assert.equal(conv.status, 200, JSON.stringify(conv.data));
  const { customer_id: customerId, contact_id: contactId, opportunity_id: oppId } = conv.data.data;
  assert.ok(customerId && contactId && oppId);
  const opp = (await member.get(`/api/crm/records/${oppId}`)).data.data;
  assert.equal(opp.data.customer_id, customerId);
  assert.equal(opp.data.stage, 'New');
  assert.equal(opp.data.value, 25000000);
  assert.equal((await member.post(`/api/crm/leads/${lead.data.data.id}/convert`, {})).status, 409, 'cannot convert twice');
  const lost = await member.patch(`/api/crm/records/${oppId}`, { data: { stage: 'Lost' } });
  assert.equal(lost.status, 422, 'lost needs a reason');
  ctx.oppCustomerId = customerId; ctx.oppId = oppId;
  const timeline = (await member.get(`/api/crm/records/${lead.data.data.id}/timeline`)).data.data;
  assert.ok(timeline.some((e) => e.event_type === 'converted'));
});

test('tenant isolation: another organization cannot see or reference records', async () => {
  assert.equal((await adminB.get(`/api/crm/records/${ctx.customerId}`)).status, 404);
  const list = await adminB.get('/api/crm/records?entity=customers');
  assert.ok(list.data.data.every((r) => r.id !== ctx.customerId));
  const q = await adminB.post('/api/sales/quotations', { customer_id: ctx.customerId, lines: [{ description: 'X', quantity: 1, unit_price: 1 }] });
  assert.equal(q.status, 422, 'cannot quote a customer of another organization');
});

test('sales: catalog and quotation pricing', async () => {
  const taxes = (await admin.get('/api/sales/catalog/taxes')).data.data;
  ctx.ppn11 = taxes.find((t) => Number(t.rate) === 11).id;
  const uoms = (await admin.get('/api/sales/catalog/uoms')).data.data;
  const p = await admin.post('/api/sales/products', { sku: 'pump-01', name: 'Industrial Pump', product_type: 'goods', sale_price: 1500000, tax_id: ctx.ppn11, uom_id: uoms[0].id });
  assert.equal(p.status, 201);
  ctx.productId = p.data.data.id;
  assert.equal((await admin.post('/api/sales/products', { sku: 'PUMP-01', name: 'Other' })).status, 409, 'SKU unique per organization (case-insensitive by normalization)');
  const svc = await admin.post('/api/sales/products', { sku: 'SVC-INSTALL', name: 'Installation', product_type: 'service', sale_price: 500000 });
  ctx.serviceId = svc.data.data.id;

  const q = await member.post('/api/sales/quotations', {
    customer_id: ctx.oppCustomerId, opportunity_id: ctx.oppId,
    lines: [
      { product_id: ctx.productId, quantity: 4, unit_price: 1500000, discount_percent: 10, tax_id: ctx.ppn11 },
      { product_id: ctx.serviceId, quantity: 1, unit_price: 500000 },
    ],
  });
  assert.equal(q.status, 201, JSON.stringify(q.data));
  assert.match(q.data.data.number, /^SQ\/\d{4}\/\d{5}$/);
  const doc = (await member.get(`/api/sales/quotations/${q.data.data.id}`)).data.data;
  // 4 × 1.5M = 6M − 10% = 5.4M; tax 11% = 594k; + service 500k (no tax)
  assert.equal(Number(doc.amount_untaxed), 5900000);
  assert.equal(Number(doc.amount_discount), 600000);
  assert.equal(Number(doc.amount_tax), 594000);
  assert.equal(Number(doc.amount_total), 6494000);
  assert.equal(doc.lines[0].description, 'Industrial Pump', 'description defaults to product name');
  assert.equal(doc.opportunity_name.includes('CV Maju Bersama'), true);
  ctx.quotationId = doc.id;
});

test('sales: approval workflow, revision and confirmation wins the opportunity', async () => {
  const settings = await admin.put('/api/sales/settings', { quotation_validity_days: 30, quotation_approval_threshold: 5000000, max_discount_without_approval: 0 });
  assert.equal(settings.status, 200);
  assert.equal((await member.put('/api/sales/settings', { quotation_validity_days: 10 })).status, 403, 'only org admin edits settings');
  // Re-save so approval_required is recomputed with the new threshold.
  const doc = (await member.get(`/api/sales/quotations/${ctx.quotationId}`)).data.data;
  const lines = doc.lines.map((l) => ({ product_id: l.product_id, description: l.description, quantity: l.quantity, unit_price: l.unit_price, discount_percent: l.discount_percent, tax_id: l.tax_id }));
  assert.equal((await member.put(`/api/sales/quotations/${ctx.quotationId}`, { customer_id: doc.customer_id, opportunity_id: doc.opportunity_id, lines })).status, 200);
  assert.equal((await member.post(`/api/sales/quotations/${ctx.quotationId}/actions/send`)).status, 409, 'needs approval before sending');
  assert.equal((await member.post(`/api/sales/quotations/${ctx.quotationId}/actions/confirm`)).status, 409, 'needs approval before confirming');
  assert.equal((await member.post(`/api/sales/quotations/${ctx.quotationId}/actions/request_approval`)).status, 200);
  const notes = (await admin.get('/api/console/notifications')).data;
  assert.ok(notes.data.some((n) => n.link === `/sales/quotations/${ctx.quotationId}`), 'approver is notified');
  assert.equal((await member.post(`/api/sales/quotations/${ctx.quotationId}/actions/approve`)).status, 403, 'member cannot approve');
  assert.equal((await admin.post(`/api/sales/quotations/${ctx.quotationId}/actions/approve`)).status, 200);
  assert.equal((await member.post(`/api/sales/quotations/${ctx.quotationId}/actions/send`, { channel: 'email' })).status, 200);
  assert.equal((await member.put(`/api/sales/quotations/${ctx.quotationId}`, { customer_id: doc.customer_id, lines })).status, 409, 'sent quotation is read-only');

  // Revision keeps history: the original becomes superseded.
  const rev = await member.post(`/api/sales/quotations/${ctx.quotationId}/actions/revise`);
  assert.equal(rev.status, 200);
  assert.match(rev.data.data.number, /-R1$/);
  assert.equal((await member.get(`/api/sales/quotations/${ctx.quotationId}`)).data.data.status, 'superseded');
  ctx.revisionId = rev.data.data.id;
  // Revision is a fresh draft that again needs approval (amount ≥ threshold).
  assert.equal((await member.post(`/api/sales/quotations/${ctx.revisionId}/actions/request_approval`)).status, 200);
  assert.equal((await admin.post(`/api/sales/quotations/${ctx.revisionId}/actions/approve`)).status, 200);
  const confirm = await member.post(`/api/sales/quotations/${ctx.revisionId}/actions/confirm`, { customer_reference: 'PO-778' });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.data));
  assert.match(confirm.data.data.order_number, /^SO\/\d{4}\/\d{5}$/);
  ctx.orderId = confirm.data.data.order_id;
  const opp = (await member.get(`/api/crm/records/${ctx.oppId}`)).data.data;
  assert.equal(opp.data.stage, 'Won', 'confirmed order wins the CRM opportunity (event)');
  assert.equal(opp.data.probability, 100);
  const custTimeline = (await member.get(`/api/crm/records/${ctx.oppCustomerId}/timeline`)).data.data;
  assert.ok(custTimeline.some((e) => e.event_type === 'sales_order_confirmed'));
});

test('sales: delivery, invoicing, payments and credit notes', async () => {
  const order = (await member.get(`/api/sales/orders/${ctx.orderId}`)).data.data;
  assert.equal(order.customer_reference, 'PO-778');
  assert.equal(order.delivery_status, 'pending');
  const pump = order.lines.find((l) => l.product_id === ctx.productId);
  const svc = order.lines.find((l) => l.product_id === ctx.serviceId);
  const over = await member.post(`/api/sales/orders/${ctx.orderId}/actions/register_delivery`, { lines: [{ order_line_id: pump.id, quantity: 5 }] });
  assert.equal(over.status, 422, 'cannot deliver more than ordered');
  const d1 = await member.post(`/api/sales/orders/${ctx.orderId}/actions/register_delivery`, { lines: [{ order_line_id: pump.id, quantity: 2 }] });
  assert.equal(d1.status, 200);
  assert.match(d1.data.data.delivery_number, /^DO\//);
  assert.equal((await member.get(`/api/sales/orders/${ctx.orderId}`)).data.data.delivery_status, 'partial');
  assert.equal((await member.post(`/api/sales/orders/${ctx.orderId}/actions/cancel`, { reason: 'test' })).status, 409, 'cannot cancel after delivery');

  const inv = await member.post(`/api/sales/orders/${ctx.orderId}/actions/create_invoice`);
  assert.equal(inv.status, 200);
  ctx.invoiceId = inv.data.data.invoice_id;
  assert.equal((await member.post(`/api/sales/orders/${ctx.orderId}/actions/create_invoice`)).status, 409, 'everything already in a draft invoice');
  const draft = (await member.get(`/api/sales/invoices/${ctx.invoiceId}`)).data.data;
  assert.equal(draft.number, null);
  assert.equal(Number(draft.amount_total), 6494000);
  const posted = await member.post(`/api/sales/invoices/${ctx.invoiceId}/actions/post`);
  assert.equal(posted.status, 200);
  assert.match(posted.data.data.number, /^INV\/\d{4}\/\d{5}$/);
  assert.equal((await member.put(`/api/sales/invoices/${ctx.invoiceId}`, { invoice_date: '2026-01-01', due_date: '2026-01-31' })).status, 409, 'posted invoice is immutable');

  assert.equal((await member.post(`/api/sales/invoices/${ctx.invoiceId}/actions/register_payment`, { amount: 9999999 })).status, 422, 'no overpayment');
  const p1 = await member.post(`/api/sales/invoices/${ctx.invoiceId}/actions/register_payment`, { amount: 3000000, method: 'bank_transfer', reference: 'TRX-1' });
  assert.equal(p1.status, 200);
  let i = (await member.get(`/api/sales/invoices/${ctx.invoiceId}`)).data.data;
  assert.equal(i.payment_state, 'partial');
  assert.equal(Number(i.amount_residual), 3494000);
  assert.equal((await admin.post(`/api/sales/invoices/${ctx.invoiceId}/actions/credit_note`, { reason: 'x' })).status, 409, 'credit note blocked while paid amounts exist');
  assert.equal((await member.post(`/api/sales/payments/${p1.data.data.payment_id}/cancel`, { reason: 'salah input' })).status, 403, 'cancelling payments needs approve');
  assert.equal((await admin.post(`/api/sales/payments/${p1.data.data.payment_id}/cancel`, { reason: 'salah input' })).status, 200);
  i = (await member.get(`/api/sales/invoices/${ctx.invoiceId}`)).data.data;
  assert.equal(i.payment_state, 'not_paid');
  const p2 = await member.post(`/api/sales/invoices/${ctx.invoiceId}/actions/register_payment`, {});
  assert.equal(p2.status, 200, 'default amount is the residual');
  i = (await member.get(`/api/sales/invoices/${ctx.invoiceId}`)).data.data;
  assert.equal(i.payment_state, 'paid');

  // Finish delivery → order done (fully delivered and invoiced).
  await member.post(`/api/sales/orders/${ctx.orderId}/actions/register_delivery`, { lines: [{ order_line_id: pump.id, quantity: 2 }, { order_line_id: svc.id, quantity: 1 }] });
  assert.equal((await member.get(`/api/sales/orders/${ctx.orderId}`)).data.data.status, 'done');

  // Credit note on a fresh unpaid invoice from a direct order.
  const direct = await admin.post('/api/sales/orders', { customer_id: ctx.customerId, lines: [{ description: 'Konsultasi', quantity: 2, unit_price: 750000 }] });
  assert.equal(direct.status, 422, 'direct order needs a reason');
  const direct2 = await admin.post('/api/sales/orders', { customer_id: ctx.customerId, direct_reason: 'Repeat order via telepon', lines: [{ description: 'Konsultasi', quantity: 2, unit_price: 750000 }] });
  assert.equal(direct2.status, 201);
  const inv2 = await admin.post(`/api/sales/orders/${direct2.data.data.id}/actions/create_invoice`);
  await admin.post(`/api/sales/invoices/${inv2.data.data.invoice_id}/actions/post`);
  const cn = await admin.post(`/api/sales/invoices/${inv2.data.data.invoice_id}/actions/credit_note`, { reason: 'Salah harga' });
  assert.equal(cn.status, 200);
  assert.match(cn.data.data.number, /^RINV\//);
  const reversed = (await admin.get(`/api/sales/invoices/${inv2.data.data.invoice_id}`)).data.data;
  assert.equal(reversed.payment_state, 'reversed');
  const order2 = (await admin.get(`/api/sales/orders/${direct2.data.data.id}`)).data.data;
  assert.equal(order2.invoice_status, 'to_invoice', 'credit note releases invoiced quantity');
});

test('sales: reports, search and audit trail', async () => {
  const rep = (await admin.get('/api/sales/reports')).data.data;
  assert.equal(rep.currency, 'IDR');
  assert.ok(Number(rep.quotations.accepted) >= 1);
  const search = (await admin.get('/api/console/search?q=SQ/')).data.data;
  assert.ok(search.some((r) => r.type === 'Quotation'));
  const audit = await pool.query(`SELECT action FROM core.admin_audit_events WHERE organization_id = $1 AND module_key = 'sales'`, [fx.orgs.A]);
  const actions = new Set(audit.rows.map((r) => r.action));
  for (const a of ['CREATE', 'CONFIRM', 'POST', 'PAYMENT', 'REVERSE']) assert.ok(actions.has(a), `audit has ${a}`);
});
