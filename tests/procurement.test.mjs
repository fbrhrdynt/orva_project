// Procurement API tests: suppliers, requisition approval, RFQs and comparison,
// PO approval, Inventory receipts, service receipts, bills, payments,
// debit notes, reorder-based requisitions, PO revision and isolation.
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

test('procurement: suppliers and catalog', async () => {
  assert.equal((await adminA.get('/api/procurement/suppliers')).status, 403, 'org A does not run Procurement');
  const s1 = await member.post('/api/procurement/suppliers', { code: 'sup-a', name: 'PT Supplier Alpha', email: 'sales@alpha.co.id', payment_term_days: 30 });
  assert.equal(s1.status, 201);
  assert.equal((await member.post('/api/procurement/suppliers', { code: 'SUP-A', name: 'Duplikat' })).status, 409);
  ctx.alpha = s1.data.data.id;
  ctx.beta = (await member.post('/api/procurement/suppliers', { code: 'SUP-B', name: 'CV Beta Teknik', payment_term_days: 14 })).data.data.id;
  await admin.get('/api/sales/catalog/taxes'); // seeds default taxes
  ctx.tax = (await member.get('/api/procurement/lookup/taxes')).data.data.find((t) => Number(t.rate) === 11).id;
  ctx.bolt = (await admin.post('/api/sales/products', { sku: 'PRC-BOLT', name: 'Baut M12', product_type: 'goods', sale_price: 5000, cost_price: 2500 })).data.data.id;
  ctx.svc = (await admin.post('/api/sales/products', { sku: 'PRC-CAL', name: 'Jasa Kalibrasi', product_type: 'service', sale_price: 0, cost_price: 750000 })).data.data.id;
});

test('procurement: requisition → approval → RFQs → comparison → PO', async () => {
  const pr = await member.post('/api/procurement/requisitions', { department: 'Maintenance', needed_by: '2027-01-15', reason: 'Stok baut habis', lines: [{ product_id: ctx.bolt, quantity: 1000 }, { product_id: ctx.svc, quantity: 2 }] });
  assert.equal(pr.status, 201, JSON.stringify(pr.data));
  assert.match(pr.data.data.number, /^PR\/\d{4}\/\d{5}$/);
  ctx.pr = pr.data.data.id;
  assert.equal((await member.post(`/api/procurement/requisitions/${ctx.pr}/actions/create_rfqs`, { supplier_ids: [ctx.alpha] })).status, 409, 'RFQ needs approval first');
  assert.equal((await member.post(`/api/procurement/requisitions/${ctx.pr}/actions/submit`)).status, 200);
  assert.equal((await member.post(`/api/procurement/requisitions/${ctx.pr}/actions/approve`)).status, 403, 'member cannot approve');
  assert.ok((await admin.get('/api/console/notifications')).data.data.some((n) => n.link === `/procurement/requisitions/${ctx.pr}`));
  assert.equal((await admin.post(`/api/procurement/requisitions/${ctx.pr}/actions/approve`)).status, 200);

  const rfqs = await member.post(`/api/procurement/requisitions/${ctx.pr}/actions/create_rfqs`, { supplier_ids: [ctx.alpha, ctx.beta] });
  assert.equal(rfqs.status, 200, JSON.stringify(rfqs.data));
  const [ra, rb] = rfqs.data.data.orders;
  assert.match(ra.number, /^RFQ\//);
  // Enter supplier prices: Alpha 2400/bolt, Beta 2200/bolt.
  for (const [rfq, bolt, cal] of [[ra, 2400, 800000], [rb, 2200, 900000]]) {
    const o = (await member.get(`/api/procurement/orders/${rfq.id}`)).data.data;
    const lines = o.lines.map((l) => ({ id: l.id, product_id: l.product_id, description: l.description, quantity: l.quantity, unit_price: l.product_id === ctx.bolt ? bolt : cal, tax_id: ctx.tax }));
    assert.equal((await member.put(`/api/procurement/orders/${rfq.id}`, { supplier_id: o.supplier_id, expected_date: '2026-12-01', lines })).status, 200);
    assert.equal((await member.post(`/api/procurement/orders/${rfq.id}/actions/send`)).status, 200);
  }
  const cmp = (await member.get(`/api/procurement/requisitions/${ctx.pr}/comparison`)).data.data;
  assert.equal(cmp.offers.length, 2);
  const boltLine = cmp.lines.find((l) => l.description === 'Baut M12');
  assert.equal(cmp.best_per_line[boltLine.id], rb.id, 'Beta is cheaper for bolts');
  assert.equal(cmp.cheapest_order_id, ra.id, 'Alpha is cheaper overall (calibration)');

  // Approval threshold: POs ≥ 3,000,000 need approval.
  assert.equal((await admin.put('/api/procurement/settings', { po_approval_threshold: 3000000 })).status, 200);
  const a = (await member.get(`/api/procurement/orders/${ra.id}`)).data.data;
  await member.put(`/api/procurement/orders/${ra.id}`, { supplier_id: a.supplier_id, expected_date: '2026-12-01', lines: a.lines.map((l) => ({ id: l.id, product_id: l.product_id, description: l.description, quantity: l.quantity, unit_price: l.unit_price, tax_id: l.tax_id })) });
  const c1 = await member.post(`/api/procurement/orders/${ra.id}/actions/confirm`);
  assert.equal(c1.data.data.status, 'pending_approval');
  assert.equal((await member.post(`/api/procurement/orders/${ra.id}/actions/approve`)).status, 403);
  const c2 = await admin.post(`/api/procurement/orders/${ra.id}/actions/approve`);
  assert.equal(c2.status, 200, JSON.stringify(c2.data));
  assert.match(c2.data.data.po_number, /^PO\/\d{4}\/\d{5}$/);
  ctx.po = ra.id;
  assert.equal((await member.get(`/api/procurement/orders/${rb.id}`)).data.data.status, 'cancelled', 'offer not chosen is closed');
  assert.equal((await member.get(`/api/procurement/requisitions/${ctx.pr}`)).data.data.status, 'ordered');
});

test('integration: PO → inventory receipt → received quantities; services; bills', async () => {
  const ops = (await member.get(`/api/inventory/operations?source_document_id=${ctx.po}`)).data.data;
  assert.equal(ops.length, 1, 'inventory receipt created from the PO');
  assert.equal(ops[0].operation_type, 'receipt');
  assert.equal(ops[0].status, 'ready');
  assert.equal(Number(ops[0].total_quantity), 1000, 'only goods lines go to inventory');
  const op = (await member.get(`/api/inventory/operations/${ops[0].id}`)).data.data;
  assert.equal(Number(op.lines[0].unit_cost), 2400, 'receipt valued at the PO price');
  assert.equal((await member.post(`/api/inventory/operations/${ops[0].id}/actions/cancel`, { reason: 'x' })).status, 409, 'PO receipts are cancelled through the PO');

  const po = (await member.get(`/api/procurement/orders/${ctx.po}`)).data.data;
  const boltLine = po.lines.find((l) => l.product_id === ctx.bolt);
  const calLine = po.lines.find((l) => l.product_id === ctx.svc);
  assert.equal((await member.post(`/api/procurement/orders/${ctx.po}/actions/receive`, { lines: [{ order_line_id: boltLine.id, quantity: 10 }] })).status, 409, 'goods are received in Inventory');
  assert.equal((await member.post(`/api/procurement/orders/${ctx.po}/actions/create_bill`)).status, 409, 'nothing received yet');

  // Receive 600 bolts in Inventory (backorder for 400) and confirm 2 calibration services.
  assert.equal((await member.post(`/api/inventory/operations/${ops[0].id}/actions/validate`, { lines: { [op.lines[0].id]: 600 } })).status, 200);
  assert.equal((await member.post(`/api/procurement/orders/${ctx.po}/actions/receive`, { lines: [{ order_line_id: calLine.id, quantity: 2 }] })).status, 200);
  let p = (await member.get(`/api/procurement/orders/${ctx.po}`)).data.data;
  assert.equal(Number(p.lines.find((l) => l.id === boltLine.id).qty_received), 600);
  assert.equal(p.receipt_status, 'partial');
  const stock = (await member.get(`/api/inventory/stock/${ctx.bolt}`)).data.data.levels;
  assert.equal(stock.on_hand, 600);
  assert.equal(stock.incoming, 400, 'backorder still incoming');
  assert.equal(stock.average_cost, 2400);

  // Bill what was received: 600 × 2400 + 2 × 800000 = 3,040,000 + 11% tax.
  const bill = await member.post(`/api/procurement/orders/${ctx.po}/actions/create_bill`);
  assert.equal(bill.status, 200);
  ctx.bill = bill.data.data.bill_id;
  const draft = (await member.get(`/api/procurement/bills/${ctx.bill}`)).data.data;
  assert.equal(Number(draft.amount_untaxed), 3040000);
  assert.equal(Number(draft.amount_total), 3374400);
  assert.equal((await member.post(`/api/procurement/bills/${ctx.bill}/actions/post`)).status, 422, 'supplier invoice number required');
  await member.put(`/api/procurement/bills/${ctx.bill}`, { bill_date: draft.bill_date, due_date: draft.due_date, supplier_invoice_number: 'INV-ALPHA-001' });
  const posted = await member.post(`/api/procurement/bills/${ctx.bill}/actions/post`);
  assert.equal(posted.status, 200);
  assert.match(posted.data.data.number, /^BILL\//);

  // Duplicate supplier invoice number is refused.
  await member.post(`/api/inventory/operations/${(await member.get(`/api/inventory/operations?source_document_id=${ctx.po}&status=open`)).data.data[0].id}/actions/validate`, {});
  const bill2 = (await member.post(`/api/procurement/orders/${ctx.po}/actions/create_bill`)).data.data.bill_id;
  const d2 = (await member.get(`/api/procurement/bills/${bill2}`)).data.data;
  await member.put(`/api/procurement/bills/${bill2}`, { bill_date: d2.bill_date, due_date: d2.due_date, supplier_invoice_number: 'inv-alpha-001' });
  assert.equal((await member.post(`/api/procurement/bills/${bill2}/actions/post`)).status, 409);
  await member.put(`/api/procurement/bills/${bill2}`, { bill_date: d2.bill_date, due_date: d2.due_date, supplier_invoice_number: 'INV-ALPHA-002' });
  assert.equal((await member.post(`/api/procurement/bills/${bill2}/actions/post`)).status, 200);
  p = (await member.get(`/api/procurement/orders/${ctx.po}`)).data.data;
  assert.equal(p.status, 'done', 'fully received and billed');

  // Payments and debit notes.
  assert.equal((await member.post(`/api/procurement/bills/${ctx.bill}/actions/register_payment`, { amount: 99999999 })).status, 422);
  assert.equal((await member.post(`/api/procurement/bills/${ctx.bill}/actions/register_payment`, { amount: 1000000, reference: 'TRF-1' })).status, 200);
  assert.equal((await member.get(`/api/procurement/bills/${ctx.bill}`)).data.data.payment_state, 'partial');
  assert.equal((await admin.post(`/api/procurement/bills/${ctx.bill}/actions/reverse`, { reason: 'salah' })).status, 409, 'paid bills are not reversed');
  assert.equal((await member.post(`/api/procurement/bills/${bill2}/actions/reverse`, { reason: 'Harga salah' })).status, 403, 'debit note needs approve');
  const dn = await admin.post(`/api/procurement/bills/${bill2}/actions/reverse`, { reason: 'Harga salah' });
  assert.equal(dn.status, 200);
  assert.match(dn.data.data.number, /^RBILL\//);
  assert.equal((await member.get(`/api/procurement/orders/${ctx.po}`)).data.data.status, 'purchase', 'reversed billing reopens the PO');
});

test('procurement: reorder requisition, PO revision, cancel, reports, isolation', async () => {
  assert.equal((await member.put(`/api/inventory/stock/${ctx.bolt}/rule`, { min_quantity: 2000, max_quantity: 3000 })).status, 200);
  const rr = await member.post('/api/procurement/requisitions/from-reorder');
  assert.equal(rr.status, 201, JSON.stringify(rr.data));
  const pr = (await member.get(`/api/procurement/requisitions/${rr.data.data.id}`)).data.data;
  assert.equal(pr.source, 'reorder');
  assert.equal(Number(pr.lines[0].quantity), 2000, 'max 3000 − forecast 1000');

  // Direct RFQ → PO (below threshold) → revise → receipt is cancelled and recreated on reconfirm.
  const o = (await member.post('/api/procurement/orders', { supplier_id: ctx.beta, lines: [{ product_id: ctx.bolt, quantity: 100, unit_price: 2300 }] })).data.data;
  assert.equal((await member.post(`/api/procurement/orders/${o.id}/actions/confirm`)).data.data.status, 'purchase');
  let ops = (await member.get(`/api/inventory/operations?source_document_id=${o.id}`)).data.data;
  assert.equal(ops.filter((x) => x.status === 'ready').length, 1);
  assert.equal((await member.post(`/api/procurement/orders/${o.id}/actions/revise`, { reason: 'Qty berubah' })).status, 200);
  ops = (await member.get(`/api/inventory/operations?source_document_id=${o.id}`)).data.data;
  assert.ok(ops.every((x) => x.status === 'cancelled'), 'receipt cancelled when the PO is revised');
  const rev = (await member.get(`/api/procurement/orders/${o.id}`)).data.data;
  assert.equal(rev.revision, 1);
  await member.put(`/api/procurement/orders/${o.id}`, { supplier_id: ctx.beta, lines: [{ product_id: ctx.bolt, quantity: 150, unit_price: 2300 }] });
  const re = await member.post(`/api/procurement/orders/${o.id}/actions/confirm`);
  assert.equal(re.data.data.po_number, rev.po_number, 'PO number is kept across revisions');
  ops = (await member.get(`/api/inventory/operations?source_document_id=${o.id}&status=open`)).data.data;
  assert.equal(Number(ops[0].total_quantity), 150);
  assert.equal((await member.post(`/api/procurement/orders/${o.id}/actions/cancel`, { reason: 'Tidak jadi' })).status, 200);
  ops = (await member.get(`/api/inventory/operations?source_document_id=${o.id}`)).data.data;
  assert.ok(ops.every((x) => x.status === 'cancelled'));

  const rep = (await member.get('/api/procurement/reports')).data.data;
  assert.ok(rep.suppliers.some((s) => s.supplier_id === ctx.alpha));
  assert.ok(Number(rep.payables.total) > 0);
  const search = (await member.get('/api/console/search?q=Alpha')).data.data;
  assert.ok(search.some((r) => r.type === 'Supplier'));
  assert.equal((await adminA.get(`/api/procurement/orders/${ctx.po}`)).status, 403);
});
