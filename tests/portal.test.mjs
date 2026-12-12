// Google sign-in (portal users), the portal home data and ERP demo requests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';
import { hashPassword, issueToken, sessionClaims } from '../apps/platform/lib/session.mjs';
import { exchangeGoogleCode, resolveGoogleUser } from '../apps/platform/api/portal.mjs';

let server; let fx; let owner; let ownerId; let savedPortal; let savedDemo;
const email = () => `g.${fx.tag}@gmail-test.example`;
const asUser = (r) => { const c = new Client(server.base); c.cookie = `orva_session=${encodeURIComponent(issueToken(sessionClaims(r.user, r.organizationId, r.role)))}`; return c; };
before(async () => {
  fx = await createFixture();
  savedPortal = (await pool.query(`SELECT value FROM core.platform_settings WHERE key = 'portal_organization_id'`)).rows[0]?.value;
  savedDemo = (await pool.query(`SELECT value FROM core.platform_settings WHERE key = 'demo_organization_id'`)).rows[0]?.value;
  await pool.query(`INSERT INTO core.platform_settings(key, value) VALUES ('portal_organization_id', $1::jsonb), ('demo_organization_id', $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(fx.orgs.B), JSON.stringify(fx.orgs.A)]);
  await pool.query(`INSERT INTO core.organization_workspaces(organization_id, workspace_key, enabled) VALUES ($1, 'logisource', true) ON CONFLICT DO NOTHING`, [fx.orgs.B]);
  for (const m of ['utilities', 'links', 'snippets', 'developer', 'lab', 'connected']) await pool.query(`INSERT INTO core.organization_modules(organization_id, module_key, enabled) VALUES ($1, $2, true)`, [fx.orgs.B, m]);
  await pool.query(`INSERT INTO connected.apps(organization_id, slug, name, url) VALUES ($1, 'receipt-${fx.tag}', 'Receipt', 'https://receipt.example')`, [fx.orgs.B]);
  server = await startServer();
  const oe = `owner.${fx.tag}@test.orva.local`;
  ownerId = (await pool.query(`INSERT INTO core.users(email, full_name, password_hash, is_platform_owner) VALUES ($1, 'Owner', $2, true) RETURNING id`, [oe, await hashPassword(fx.password)])).rows[0].id;
  await pool.query(`INSERT INTO core.memberships(user_id, organization_id, role) VALUES ($1, $2, 'admin')`, [ownerId, fx.orgs.B]);
  owner = new Client(server.base); await owner.login(oe, fx.password);
});
after(async () => {
  server?.stop();
  const restore = async (k, v) => (v === undefined ? pool.query(`DELETE FROM core.platform_settings WHERE key = $1`, [k]) : pool.query(`UPDATE core.platform_settings SET value = $2::jsonb WHERE key = $1`, [k, JSON.stringify(v)]));
  await restore('portal_organization_id', savedPortal); await restore('demo_organization_id', savedDemo);
  await pool.query(`DELETE FROM core.users WHERE email LIKE $1 OR id = $2`, [`%${fx.tag}%`, ownerId]);
  await fx?.cleanup();
  await closePool();
});

test('google: token claims are checked', async () => {
  process.env.GOOGLE_CLIENT_ID = 'client-test'; process.env.GOOGLE_CLIENT_SECRET = 'secret-test';
  const token = (claims) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`;
  const good = { iss: 'https://accounts.google.com', aud: 'client-test', exp: Math.floor(Date.now() / 1000) + 600, nonce: 'n1', email: 'A@Gmail.com', email_verified: true, sub: '123', name: 'Ani' };
  const fake = (claims) => async () => ({ ok: true, json: async () => ({ id_token: token(claims) }) });
  assert.deepEqual(await exchangeGoogleCode('c', { nonce: 'n1', verifier: 'v' }, 'r', fake(good)), { sub: '123', email: 'a@gmail.com', name: 'Ani' });
  for (const bad of [{ aud: 'other' }, { nonce: 'n2' }, { email_verified: false }, { iss: 'evil.com' }, { exp: 1 }]) {
    await assert.rejects(exchangeGoogleCode('c', { nonce: 'n1', verifier: 'v' }, 'r', fake({ ...good, ...bad })));
  }
  const st = await (await fetch(`${server.base}/api/auth/google/status`)).json();
  assert.equal(typeof st.enabled, 'boolean');
});

test('google: new people become portal users; existing users are linked', async () => {
  const r = await resolveGoogleUser({ sub: `sub-${fx.tag}`, email: email(), name: 'Gina Portal' });
  assert.equal(r.created, true); assert.equal(r.role, 'guest'); assert.equal(r.organizationId, fx.orgs.B);
  const again = await resolveGoogleUser({ sub: `sub-${fx.tag}`, email: email(), name: 'Gina Portal' });
  assert.equal(again.created, false); assert.equal(again.user.id, r.user.id);
  const linked = await resolveGoogleUser({ sub: `sub2-${fx.tag}`, email: fx.users.memberB.email, name: 'x' });
  assert.equal(linked.user.id, fx.users.memberB.id); assert.equal(linked.role, 'member', 'existing members keep their role');
  const c = asUser(r);
  const me = (await c.get('/api/console/me')).data;
  assert.equal(me.portal, true);
  assert.ok(me.external_apps.some((x) => x.url === 'https://receipt.example'));
  const ok = me.modules.filter((m) => m.accessible).map((m) => m.module_key).sort();
  assert.deepEqual(ok, ['developer', 'lab', 'links', 'snippets', 'utilities']);
  assert.equal((await c.get('/api/connected/apps')).status, 403);
  assert.equal((await c.get('/api/admin/workspaces')).status, 403);
  assert.equal((await c.post('/api/lab/items', { title: 'x' })).status, 403, 'lab is read-only');
  // Portal users only see their own short links.
  await owner.post('/api/links/links', { url: 'https://example.com/owner' });
  assert.equal((await c.post('/api/links/links', { url: 'https://example.com/mine' })).status, 201);
  assert.equal((await c.get('/api/links/links')).data.pagination.total, 1);
});

test('demo: request, approve, use, end', async () => {
  const r = await resolveGoogleUser({ sub: `sub-${fx.tag}`, email: email(), name: 'Gina Portal' });
  const c = asUser(r);
  assert.equal((await c.post('/api/console/demo-request', { company: '' })).status, 422);
  const req = await c.post('/api/console/demo-request', { company: 'PT Contoh Maju', company_size: '11-50', phone: '+62 812 1111 2222', needs: 'stok & penjualan' });
  assert.equal(req.status, 201);
  assert.equal((await c.post('/api/console/demo-request', { company: 'Lagi' })).status, 409);
  assert.equal((await c.get('/api/admin/demo-requests')).status, 403);
  const list = (await owner.get('/api/admin/demo-requests')).data;
  const item = list.data.find((x) => x.id === req.data.data.id);
  assert.equal(item.state, 'pending');
  const notif = (await owner.get('/api/console/notifications')).data.data;
  assert.ok(notif.some((n) => n.title.includes('PT Contoh Maju')));
  const ap = await owner.post(`/api/admin/demo-requests/${item.id}/approve`, { days: 7 });
  assert.equal(ap.status, 200, JSON.stringify(ap.data));
  assert.equal(ap.data.data.organization_id, fx.orgs.A);
  const me = (await c.get('/api/console/me')).data;
  assert.equal(me.demo_request.status, 'approved');
  assert.ok(me.organizations.some((o) => o.id === fx.orgs.A));
  const sw = await c.post('/api/auth/switch-organization', { organization_id: fx.orgs.A });
  assert.equal(sw.status, 200);
  const demoMe = (await c.get('/api/console/me')).data;
  assert.equal(demoMe.portal, false);
  assert.ok(demoMe.modules.find((m) => m.module_key === 'crm').accessible);
  assert.equal((await c.get('/api/crm/records/leads')).status === 403, false);
  assert.equal((await owner.post(`/api/admin/demo-requests/${item.id}/end`, {})).status, 200);
  assert.equal((await c.get('/api/console/me')).status, 401, 'session in the demo organization ends with the demo');
  const back = await resolveGoogleUser({ sub: `sub-${fx.tag}`, email: email(), name: 'Gina Portal' });
  assert.equal(back.organizationId, fx.orgs.B);
  assert.equal((await asUser(back).get('/api/console/me')).data.demo_request.status, 'expired');
});

test('company pages are public', async () => {
  for (const [p, txt] of [['/about', 'LogiSource Digital'], ['/privacy', 'Kebijakan Privasi'], ['/terms', 'Syarat Penggunaan']]) {
    const r = await fetch(server.base + p);
    assert.equal(r.status, 200, p); assert.match(await r.text(), new RegExp(txt));
  }
});

test('audit trail: server-side paging, search and filters', async () => {
  for (let i = 0; i < 30; i++) await pool.query(`INSERT INTO core.admin_audit_events(organization_id, actor_id, action, resource_type, summary) VALUES ($1,$2,$3,'test.thing',$4)`, [fx.orgs.B, ownerId, i % 3 ? 'UPDATE' : 'DELETE', `Auditrow${fx.tag} ${i}`]);
  const r = (await owner.get(`/api/admin/audit?organization_id=${fx.orgs.B}&limit=10&page=2&q=Auditrow${fx.tag}`)).data;
  assert.equal(r.data.length, 10); assert.equal(r.pagination.total, 30); assert.equal(r.pagination.total_pages, 3);
  assert.ok(r.facets.actions.includes('DELETE'));
  const del = (await owner.get(`/api/admin/audit?organization_id=${fx.orgs.B}&action=DELETE&q=Auditrow${fx.tag}`)).data;
  assert.equal(del.pagination.total, 10);
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
  assert.equal((await owner.get(`/api/admin/audit?organization_id=${fx.orgs.B}&q=Auditrow${fx.tag}&from=${today}&to=${today}`)).data.pagination.total, 30);
});
