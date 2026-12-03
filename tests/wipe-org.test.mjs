// wipeOrganization: business data goes, configuration and other organizations stay.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';
import { wipeOrganization } from '../scripts/seed-demo.mjs';

let server; let fx; let admin; let adminA;
before(async () => {
  fx = await createFixture(); server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  adminA = new Client(server.base); await adminA.login(fx.users.adminA.email, fx.password);
});
after(async () => { server?.stop(); await fx?.cleanup(); await closePool(); });

test('wipe organization keeps configuration', async () => {
  const cust = (await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Hapus' } })).data.data.id;
  const so = (await admin.post('/api/sales/orders', { customer_id: cust, direct_reason: 'uji', lines: [{ description: 'Jasa', quantity: 1, unit_price: 1000000 }] })).data.data.id;
  const inv = (await admin.post(`/api/sales/orders/${so}/actions/create_invoice`)).data.data.invoice_id;
  await admin.post(`/api/sales/invoices/${inv}/actions/post`);
  await admin.post(`/api/sales/invoices/${inv}/actions/register_payment`, {});
  await adminA.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Tetap' } });
  await wipeOrganization(fx.orgs.B);
  const n = async (sql) => Number((await pool.query(sql, [fx.orgs.B])).rows[0].n);
  assert.equal(await n(`SELECT count(*) AS n FROM crm.records WHERE organization_id = $1 AND record_type = 'customers'`), 0);
  assert.equal(await n(`SELECT count(*) AS n FROM sales.invoices WHERE organization_id = $1`), 0);
  assert.equal(await n(`SELECT count(*) AS n FROM finance.entries WHERE organization_id = $1`), 0);
  assert.equal(await n(`SELECT count(*) AS n FROM core.document_sequences WHERE organization_id = $1`), 0, 'numbering restarts');
  assert.ok(await n(`SELECT count(*) AS n FROM crm.records WHERE organization_id = $1 AND record_type = 'pipeline_stages'`) > 0, 'CRM stages kept');
  assert.ok(await n(`SELECT count(*) AS n FROM finance.accounts WHERE organization_id = $1`) > 0, 'chart of accounts kept');
  assert.ok(await n(`SELECT count(*) AS n FROM core.organization_modules WHERE organization_id = $1`) > 0, 'modules kept');
  assert.equal(await n(`SELECT count(*) AS n FROM core.memberships WHERE organization_id = $1`), 3, 'members kept');
  assert.equal((await adminA.get('/api/crm/records?entity=customers')).data.data.length, 1, 'other organizations untouched');
  // The organization works again right away.
  const again = await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Baru' } });
  assert.equal(again.status, 201);
  const so2 = await admin.post('/api/sales/orders', { customer_id: again.data.data.id, direct_reason: 'uji', lines: [{ description: 'Jasa', quantity: 1, unit_price: 1 }] });
  assert.equal(so2.status, 201, JSON.stringify(so2.data));
});
