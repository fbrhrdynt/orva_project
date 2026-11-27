// Finance API tests: automatic double-entry postings from Sales, Procurement
// and Inventory, manual journals, reversals, period lock and reports.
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

const acc = async (code) => (await admin.get('/api/finance/accounts')).data.data.find((a) => a.code === code);
const entryFor = async (reference) => {
  const list = (await admin.get(`/api/finance/entries?q=${encodeURIComponent(reference)}`)).data.data;
  const e = list.find((x) => x.reference === reference);
  return e ? (await admin.get(`/api/finance/entries/${e.id}`)).data.data : null;
};
const line = (e, code) => e.lines.filter((l) => l.account_code === code).reduce((a, l) => ({ debit: a.debit + Number(l.debit), credit: a.credit + Number(l.credit) }), { debit: 0, credit: 0 });

test('finance: chart of accounts and journals are seeded', async () => {
  assert.equal((await adminA.get('/api/finance/accounts')).status, 403, 'org A does not run Finance');
  const accounts = (await admin.get('/api/finance/accounts')).data.data;
  for (const code of ['1-1200', '1-1300', '1-1400', '2-1100', '2-1200', '2-1300', '4-1000', '5-1000']) assert.ok(accounts.some((a) => a.code === code), code);
  const journals = (await admin.get('/api/finance/journals')).data.data;
  assert.deepEqual(journals.map((j) => j.code).sort(), ['BANK', 'CASH', 'MISC', 'PURC', 'SALE', 'STK']);
  assert.equal((await member.post('/api/finance/accounts', { code: '6-5000', name: 'X', account_type: 'expense' })).status, 403, 'only admins edit the chart');
  assert.equal((await admin.post('/api/finance/accounts', { code: '6-5000', name: 'Beban Transport', account_type: 'expense', subtype: 'expense' })).status, 201);
});

test('finance: purchase → receipt → bill → payment are journalised', async () => {
  await admin.get('/api/sales/catalog/taxes');
  ctx.tax = (await admin.get('/api/procurement/lookup/taxes')).data.data.find((t) => Number(t.rate) === 11).id;
  ctx.item = (await admin.post('/api/sales/products', { sku: 'FIN-ITEM', name: 'Barang Uji Finance', product_type: 'goods', sale_price: 150000, cost_price: 100000, tax_id: ctx.tax })).data.data.id;
  ctx.svc = (await admin.post('/api/sales/products', { sku: 'FIN-SVC', name: 'Jasa Uji Finance', product_type: 'service', sale_price: 0, cost_price: 200000 })).data.data.id;
  const sup = (await admin.post('/api/procurement/suppliers', { code: 'FIN-S', name: 'PT Supplier Finance', payment_term_days: 30 })).data.data.id;
  const po = (await member.post('/api/procurement/orders', { supplier_id: sup, lines: [{ product_id: ctx.item, quantity: 10, unit_price: 100000, tax_id: ctx.tax }, { product_id: ctx.svc, quantity: 1, unit_price: 200000, tax_id: null }] })).data.data;
  const conf = await member.post(`/api/procurement/orders/${po.id}/actions/confirm`);
  assert.equal(conf.status, 200, JSON.stringify(conf.data));
  const rec = (await member.get(`/api/inventory/operations?source_document_id=${po.id}&status=open`)).data.data[0];
  assert.equal((await member.post(`/api/inventory/operations/${rec.id}/actions/validate`, {})).status, 200);
  const recEntry = await entryFor(rec.number);
  assert.ok(recEntry, 'receipt journal');
  assert.equal(line(recEntry, '1-1400').debit, 1000000, 'Dr inventory at PO price');
  assert.equal(line(recEntry, '2-1200').credit, 1000000, 'Cr goods received not invoiced');

  const order = (await member.get(`/api/procurement/orders/${po.id}`)).data.data;
  const svcLine = order.lines.find((l) => l.product_id === ctx.svc);
  await member.post(`/api/procurement/orders/${po.id}/actions/receive`, { lines: [{ order_line_id: svcLine.id, quantity: 1 }] });
  const bill = (await member.post(`/api/procurement/orders/${po.id}/actions/create_bill`)).data.data.bill_id;
  const bd = (await member.get(`/api/procurement/bills/${bill}`)).data.data;
  await member.put(`/api/procurement/bills/${bill}`, { bill_date: bd.bill_date, due_date: bd.due_date, supplier_invoice_number: 'FIN-INV-1' });
  const posted = await member.post(`/api/procurement/bills/${bill}/actions/post`);
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  const be = await entryFor(posted.data.data.number);
  assert.equal(line(be, '2-1200').debit, 1000000, 'Dr GRNI for goods');
  assert.equal(line(be, '6-4000').debit, 200000, 'Dr expense for services');
  assert.equal(line(be, '1-1500').debit, 110000, 'Dr VAT in (11% on goods only)');
  assert.equal(line(be, '2-1100').credit, 1310000, 'Cr payable');
  const pay = await member.post(`/api/procurement/bills/${bill}/actions/register_payment`, { amount: 500000, method: 'bank_transfer' });
  const pe = await entryFor(pay.data.data.number);
  assert.equal(line(pe, '2-1100').debit, 500000);
  assert.equal(line(pe, '1-1200').credit, 500000);
  ctx.supplierPayment = pay.data.data.payment_id;
  ctx.supplierPaymentNumber = pay.data.data.number;
});

test('finance: sale → delivery (COGS) → invoice → payment → credit note', async () => {
  const customer = (await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Customer Finance' } })).data.data.id;
  const so = (await member.post('/api/sales/orders', { customer_id: customer, direct_reason: 'Tes finance', lines: [{ product_id: ctx.item, quantity: 4, unit_price: 150000, tax_id: ctx.tax }] })).data.data;
  const out = (await member.get(`/api/inventory/operations?source_document_id=${so.id}&status=open`)).data.data[0];
  await member.post(`/api/inventory/operations/${out.id}/actions/validate`, {});
  const de = await entryFor(out.number);
  assert.equal(line(de, '5-1000').debit, 400000, 'Dr COGS at average cost');
  assert.equal(line(de, '1-1400').credit, 400000);
  const inv = (await member.post(`/api/sales/orders/${so.id}/actions/create_invoice`)).data.data.invoice_id;
  const ip = await member.post(`/api/sales/invoices/${inv}/actions/post`);
  const ie = await entryFor(ip.data.data.number);
  assert.equal(line(ie, '1-1300').debit, 666000, 'Dr receivable');
  assert.equal(line(ie, '4-1000').credit, 600000, 'Cr sales');
  assert.equal(line(ie, '2-1300').credit, 66000, 'Cr VAT out');
  assert.equal(ie.lines.find((l) => l.account_code === '1-1300').partner_name, 'PT Customer Finance');
  const pay = await member.post(`/api/sales/invoices/${inv}/actions/register_payment`, { amount: 666000, method: 'cash' });
  const pe = await entryFor(pay.data.data.number);
  assert.equal(line(pe, '1-1100').debit, 666000, 'cash payment hits the cash account');

  // Second invoice reversed with a credit note.
  const so2 = (await member.post('/api/sales/orders', { customer_id: customer, direct_reason: 'Tes CN', lines: [{ product_id: ctx.svc, quantity: 1, unit_price: 300000 }] })).data.data;
  const inv2 = (await member.post(`/api/sales/orders/${so2.id}/actions/create_invoice`)).data.data.invoice_id;
  await member.post(`/api/sales/invoices/${inv2}/actions/post`);
  const cn = await admin.post(`/api/sales/invoices/${inv2}/actions/credit_note`, { reason: 'Batal' });
  const ce = await entryFor(cn.data.data.number);
  assert.equal(line(ce, '4-2000').debit, 300000, 'Dr sales returns');
  assert.equal(line(ce, '1-1300').credit, 300000, 'Cr receivable');
});

test('finance: stock count, cancelled payments, manual journals, reversal', async () => {
  const stock = (await member.get('/api/inventory/locations?type=internal')).data.data[0].id;
  const cnt = (await member.post('/api/inventory/operations', { operation_type: 'adjustment', destination_location_id: stock, lines: [{ product_id: ctx.item, quantity: 5 }] })).data.data;
  await admin.post(`/api/inventory/operations/${cnt.id}/actions/validate`, {});
  const ae = await entryFor(cnt.number);
  assert.equal(line(ae, '5-2000').debit, 100000, 'stock loss 1 unit at average cost');
  assert.equal(line(ae, '1-1400').credit, 100000);

  await admin.post(`/api/procurement/payments/${ctx.supplierPayment}/cancel`, { reason: 'Salah rekening' });
  const reversed = (await admin.get(`/api/finance/entries?q=${encodeURIComponent(ctx.supplierPaymentNumber)}`)).data.data;
  assert.ok(reversed.some((e) => e.reversed_by), 'cancelled payment reverses its journal');

  const journals = (await admin.get('/api/finance/journals')).data.data;
  const misc = journals.find((j) => j.code === 'MISC').id;
  const bank = (await acc('1-1200')).id; const equity = (await acc('3-1000')).id; const transport = (await acc('6-5000')).id;
  const today = new Date().toISOString().slice(0, 10);
  assert.equal((await member.post('/api/finance/entries', { journal_id: misc, entry_date: today, lines: [{ account_id: bank, debit: 100 }, { account_id: equity, credit: 90 }] })).status, 422, 'unbalanced entry is refused');
  const cap = await member.post('/api/finance/entries', { journal_id: misc, entry_date: today, reference: 'Setoran modal', lines: [{ account_id: bank, debit: 50000000 }, { account_id: equity, credit: 50000000 }] });
  assert.equal(cap.status, 201);
  const posted = await member.post(`/api/finance/entries/${cap.data.data.id}/actions/post`);
  assert.match(posted.data.data.number, /^MISC\/\d{4}\//);
  assert.equal((await member.put(`/api/finance/entries/${cap.data.data.id}`, { journal_id: misc, entry_date: today, lines: [] })).status, 409, 'posted entries are immutable');
  const exp = (await member.post('/api/finance/entries', { journal_id: misc, entry_date: today, reference: 'Ongkos kirim', lines: [{ account_id: transport, debit: 75000 }, { account_id: bank, credit: 75000 }] })).data.data;
  await member.post(`/api/finance/entries/${exp.id}/actions/post`);
  assert.equal((await member.post(`/api/finance/entries/${exp.id}/actions/reverse`, { reason: 'x' })).status, 403, 'reversal needs approve');
  const rev = await admin.post(`/api/finance/entries/${exp.id}/actions/reverse`, { reason: 'Salah akun' });
  assert.equal(rev.status, 200);
  assert.equal((await admin.post(`/api/finance/entries/${exp.id}/actions/reverse`, { reason: 'lagi' })).status, 409);
  const auto = (await admin.get('/api/finance/entries?origin=auto')).data.data[0];
  assert.equal((await admin.post(`/api/finance/entries/${auto.id}/actions/reverse`, { reason: 'x' })).status, 409, 'automatic entries are corrected at the source');
});

test('finance: reports balance and period lock', async () => {
  const tb = (await admin.get('/api/finance/reports/trial-balance')).data.data;
  assert.equal(tb.totals.debit, tb.totals.credit, 'trial balance debits = credits');
  assert.ok(tb.totals.balanced);
  const pl = (await admin.get('/api/finance/reports/profit-loss')).data.data;
  // Revenue 600,000 + 300,000 − 300,000 returns; COGS 400,000 + stock loss 100,000; expenses 200,000 (service) + 75,000 − 75,000 reversed.
  assert.equal(pl.revenue, 600000);
  assert.equal(pl.cogs, 500000);
  assert.equal(pl.operating_expenses, 200000);
  assert.equal(pl.net_profit, -100000);
  const bs = (await admin.get('/api/finance/reports/balance-sheet')).data.data;
  assert.ok(bs.balanced, `assets ${bs.total_assets} = liabilities ${bs.total_liabilities} + equity ${bs.total_equity}`);
  const inventory = bs.assets.find((a) => a.code === '1-1400');
  assert.equal(inventory.balance, 500000, 'inventory value 5 units × 100,000');
  const gl = (await admin.get(`/api/finance/reports/general-ledger?account_id=${(await acc('1-1400')).id}`)).data.data;
  assert.equal(gl.closing, 500000);
  const partners = (await admin.get('/api/finance/reports/partners?type=supplier')).data.data;
  assert.equal(partners[0].balance, 1310000, 'payable back to full after the payment was cancelled');

  // Close the period up to yesterday: back-dated postings are refused, including at the source document.
  const y = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  assert.equal((await member.put('/api/finance/settings', { lock_date: y })).status, 403);
  assert.equal((await admin.put('/api/finance/settings', { lock_date: y })).status, 200);
  const misc = (await admin.get('/api/finance/journals')).data.data.find((j) => j.code === 'MISC').id;
  const bank = (await acc('1-1200')).id; const equity = (await acc('3-1000')).id;
  const old = (await admin.post('/api/finance/entries', { journal_id: misc, entry_date: y, lines: [{ account_id: bank, debit: 1 }, { account_id: equity, credit: 1 }] })).data.data;
  assert.equal((await admin.post(`/api/finance/entries/${old.id}/actions/post`)).status, 409);
  const bills = (await admin.get('/api/procurement/bills?status=unpaid')).data.data;
  const backdated = await admin.post(`/api/procurement/bills/${bills[0].id}/actions/register_payment`, { amount: 1000, payment_date: y });
  assert.equal(backdated.status, 409, 'source document refused when its journal would fall in a closed period');
  assert.equal((await admin.post(`/api/finance/entries/${old.id}/actions/cancel`)).status, 200);
  assert.equal((await admin.put('/api/finance/settings', { lock_date: null })).status, 200);
});
