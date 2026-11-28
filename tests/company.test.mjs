// Company profile & logo tests: org admins edit their own company only,
// logos are validated by content and served per organization.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool } from './helpers.mjs';

let server; let fx; let admin; let member; let adminA;
before(async () => {
  fx = await createFixture();
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberB.email, fx.password);
  adminA = new Client(server.base); await adminA.login(fx.users.adminA.email, fx.password);
});
after(async () => { server?.stop(); await fx?.cleanup(); await closePool(); });

// 1x1 transparent PNG
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

test('company: profile editing by org admins', async () => {
  const c = (await member.get('/api/company')).data.data;
  assert.equal(c.can_edit, false);
  assert.equal((await member.put('/api/company', { name: 'X' })).status, 403);
  assert.equal((await admin.put('/api/company', { name: '', profile: {} })).status, 422);
  assert.equal((await admin.put('/api/company', { name: 'PT Uji', profile: { email: 'bukan-email' } })).status, 422);
  const r = await admin.put('/api/company', { name: 'PT Uji Branding', profile: { legal_name: 'PT Uji Branding Indonesia', tax_id: '01.234.567.8-901.000', bank_accounts: 'BCA 123', city: 'Jakarta' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const me = (await member.get('/api/console/me')).data;
  assert.equal(me.organization.name, 'PT Uji Branding');
  assert.equal(me.organization.profile.legal_name, 'PT Uji Branding Indonesia');
  assert.notEqual((await adminA.get('/api/console/me')).data.organization.name, 'PT Uji Branding', 'other organizations are untouched');
});

test('company: logo upload, validation and per-organization serving', async () => {
  assert.equal((await admin.put('/api/company/logo', { data_url: 'data:image/png;base64,' + Buffer.from('<svg onload=alert(1)>').toString('base64') })).status, 422, 'content must really be an image');
  assert.equal((await admin.put('/api/company/logo', { data_url: 'data:image/svg+xml;base64,PHN2Zz4=' })).status, 422, 'SVG is not accepted');
  assert.equal((await member.put('/api/company/logo', { data_url: PNG })).status, 403);
  const up = await admin.put('/api/company/logo', { data_url: PNG });
  assert.equal(up.status, 200, JSON.stringify(up.data));
  assert.match(up.data.data.logo_url, /^\/api\/company\/logo\?v=\d+$/);
  const res = await fetch(server.base + '/api/company/logo', { headers: { cookie: member.cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal((await adminA.get('/api/company/logo')).status, 404, 'each organization sees only its own logo');
  assert.equal((await fetch(server.base + '/api/company/logo')).status, 401);
  assert.equal((await admin.del('/api/company/logo')).status, 200);
  assert.equal((await member.get('/api/console/me')).data.organization.logo_url, null);
});
