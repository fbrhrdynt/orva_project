// Connected Apps: app registration, ingest key, visitor log.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';
import { parseAgent } from '../apps/module/mod-connected/api/module.mjs';

let server; let fx; let admin; let member;
before(async () => {
  fx = await createFixture();
  server = await startServer();
  await pool.query(`INSERT INTO core.organization_workspaces(organization_id, workspace_key, enabled) VALUES ($1, 'logisource', true) ON CONFLICT DO NOTHING`, [fx.orgs.B]);
  await pool.query(`INSERT INTO core.organization_modules(organization_id, module_key, enabled) VALUES ($1, 'connected', true)`, [fx.orgs.B]);
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.devB.email, fx.password);
});
after(async () => { server?.stop(); await fx?.cleanup(); await closePool(); });

const send = (key, body) => fetch(`${server.base}/api/connected/ingest`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';

test('connected: user agent parsing', () => {
  assert.deepEqual(parseAgent(IPHONE), { browser: 'Safari 17', os: 'iOS 17', device_type: 'mobile' });
  assert.deepEqual(parseAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), { browser: 'Chrome 131', os: 'Windows 10/11', device_type: 'desktop' });
});

test('connected: register, visits, rename and access', async () => {
  assert.equal((await member.get('/api/connected/apps')).status, 403);
  const c = await admin.post('/api/connected/apps', { name: 'LS Receipt', slug: 'receipt', url: 'https://receipt.febro.id' });
  assert.equal(c.status, 201); const { id, key } = c.data.data; assert.match(key, /^orvaapp_/);
  assert.equal((await send('orvaapp_' + 'x'.repeat(40), { visitor_uid: 'abcdefgh12', kind: 'visit' })).status, 401);
  assert.equal((await send(key, { visitor_uid: 'abcdefgh12', kind: 'register', name: 'B' })).status, 422);
  assert.equal((await send(key, { visitor_uid: 'abcdefgh12', kind: 'register', name: 'Budi Santoso', user_agent: IPHONE, ip: '203.0.113.5', screen: '390x844', language: 'id-ID', timezone: 'Asia/Jakarta', path: '/' })).status, 201);
  await send(key, { visitor_uid: 'abcdefgh12', kind: 'visit', user_agent: IPHONE, ip: '203.0.113.9', path: '/generator' });
  await send(key, { visitor_uid: 'abcdefgh12', kind: 'rename', name: 'Budi S.', user_agent: IPHONE });
  const list = (await admin.get(`/api/connected/apps/${id}/visitors`)).data.data;
  assert.equal(list.length, 1);
  const v = list[0];
  assert.equal(v.name, 'Budi S.'); assert.equal(v.visits, 2); assert.equal(v.device_type, 'mobile'); assert.equal(v.first_ip, '203.0.113.5'); assert.equal(v.last_ip, '203.0.113.9');
  const det = (await admin.get(`/api/connected/apps/${id}/visitors/${v.id}`)).data.data;
  assert.deepEqual(det.events.map((e) => e.kind), ['rename', 'visit', 'register']);
  const app = (await admin.get(`/api/connected/apps/${id}`)).data.data;
  assert.equal(app.daily.at(-1).visitors, 1); assert.equal(app.daily.at(-1).new, 1); assert.equal(app.week, 1);
  const r = await admin.post(`/api/connected/apps/${id}/rotate-key`, {});
  assert.equal((await send(key, { visitor_uid: 'abcdefgh12', kind: 'visit' })).status, 401, 'old key stops working');
  await admin.patch(`/api/connected/apps/${id}`, { status: 'paused' });
  assert.equal((await send(r.data.data.key, { visitor_uid: 'abcdefgh12', kind: 'visit' })).status, 202);
  assert.equal((await admin.get(`/api/connected/apps/${id}/visitors`)).data.data[0].visits, 2);
});

test('connected: account apps track sign-up, login and failures', async () => {
  const c = await admin.post('/api/connected/apps', { name: 'Lamariva', slug: 'lamariva', url: 'https://cv.febro.id', kind: 'accounts', icon: 'file' });
  const { id, key } = c.data.data;
  const ref = '0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8';
  assert.equal((await send(key, { kind: 'signup', account_ref: ref, visitor_uid: ref, email: 'Rina@Example.com', name: 'Rina', method: 'google', user_agent: IPHONE, ip: '203.0.113.1' })).status, 201);
  await send(key, { kind: 'login', visitor_uid: ref, account_ref: ref, email: 'rina@example.com', name: 'Rina', method: 'google', user_agent: IPHONE, ip: '203.0.113.2' });
  await send(key, { kind: 'login', visitor_uid: ref, method: 'email', ip: '203.0.113.3' });
  await send(key, { kind: 'logout', visitor_uid: ref });
  assert.equal((await send(key, { kind: 'login_failed', email: 'ghost@example.com', ip: '198.51.100.1', detail: 'wrong password' })).status, 201);
  const rows = (await admin.get(`/api/connected/apps/${id}/visitors?q=example.com`)).data.data;
  const rina = rows.find((r) => r.email === 'rina@example.com');
  assert.equal(rina.logins, 2); assert.equal(rina.login_method, 'email'); assert.equal(rina.name, 'Rina'); assert.equal(rina.account_ref, ref);
  assert.ok(rows.some((r) => r.email === 'ghost@example.com' && r.logins === 0));
  const list = (await admin.get('/api/connected/apps')).data.data.find((a) => a.id === id);
  assert.equal(list.signups_week, 1); assert.equal(list.logins_week, 2); assert.equal(list.kind, 'accounts');
  const me = (await admin.get('/api/console/me')).data;
  assert.ok(me.external_apps.some((x) => x.url === 'https://cv.febro.id' && x.workspace_key === 'logisource'));
});

test('connected: an app can be shown in another workspace', async () => {
  await pool.query(`INSERT INTO core.organization_workspaces(organization_id, workspace_key, enabled) VALUES ($1, 'toolkit', true) ON CONFLICT DO NOTHING`, [fx.orgs.B]);
  const c = await admin.post('/api/connected/apps', { name: 'Itinerary', slug: 'itinerary', url: 'https://itinerary.febro.id', kind: 'accounts', icon: 'calendar', workspace_key: 'toolkit' });
  assert.equal(c.status, 201);
  assert.equal((await admin.post('/api/connected/apps', { name: 'X', slug: 'xx', workspace_key: 'nope-ws' })).status, 422);
  const me = (await admin.get('/api/console/me')).data;
  assert.equal(me.external_apps.find((x) => x.name === 'Itinerary').workspace_key, 'toolkit');
  assert.ok(me.workspaces.some((w) => w.key === 'toolkit'), 'a workspace with only an external app is reachable');
});
