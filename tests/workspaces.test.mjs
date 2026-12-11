// Workspaces (product groups of modules), organization workspace enablement,
// access groups and the owner invite / owner sign-up flow.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';
import { hashPassword } from '../apps/platform/lib/session.mjs';

let server; let fx; let owner; let member; let dev; let ownerId; let ws;
const inviteEmail = () => `invited.${fx.tag}@test.orva.local`;
before(async () => {
  fx = await createFixture();
  server = await startServer();
  ws = `ws-${fx.tag}`;
  const email = `owner.${fx.tag}@test.orva.local`;
  ownerId = (await pool.query(`INSERT INTO core.users(email, full_name, password_hash, is_platform_owner) VALUES ($1, 'Test Owner', $2, true) RETURNING id`, [email, await hashPassword(fx.password)])).rows[0].id;
  await pool.query(`INSERT INTO core.memberships(user_id, organization_id, role) VALUES ($1, $2, 'admin')`, [ownerId, fx.orgs.B]);
  owner = new Client(server.base); await owner.login(email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberB.email, fx.password);
  dev = new Client(server.base); await dev.login(fx.users.devB.email, fx.password);
});
after(async () => {
  server?.stop();
  await pool.query(`UPDATE core.modules SET workspace_key = 'corporate-erp' WHERE workspace_key = $1`, [ws]).catch(() => {});
  await pool.query(`DELETE FROM core.workspaces WHERE key = $1`, [ws]).catch(() => {});
  await pool.query(`DELETE FROM core.owner_invites WHERE email LIKE $1`, [`%${fx.tag}%`]).catch(() => {});
  await fx?.cleanup();
  await pool.query(`DELETE FROM core.users WHERE id = $1 OR email LIKE $2`, [ownerId, `%.${fx.tag}@test.orva.local`]);
  await closePool();
});

const accessible = async (client, key) => (await client.get('/api/console/me')).data.modules.find((m) => m.module_key === key).accessible;

test('workspaces: Corporate ERP holds the existing modules and is protected', async () => {
  assert.equal((await member.get('/api/admin/workspaces')).status, 403);
  const list = (await owner.get('/api/admin/workspaces')).data.data;
  const erp = list.find((w) => w.key === 'corporate-erp');
  assert.ok(erp.is_system && erp.modules.some((m) => m.module_key === 'crm'));
  assert.equal((await owner.patch('/api/admin/workspaces/corporate-erp', { status: 'disabled' })).status, 422);
  assert.equal((await owner.del('/api/admin/workspaces/corporate-erp')).status, 422);
  const me = (await member.get('/api/console/me')).data;
  assert.deepEqual(me.workspaces.map((w) => w.key), ['corporate-erp']);
  assert.equal(me.modules.find((m) => m.module_key === 'crm').workspace_key, 'corporate-erp');
});

test('workspaces: a module moved to a workspace the organization lacks is closed', async () => {
  assert.equal((await owner.post('/api/admin/workspaces', { key: ws, name: `Test WS ${fx.tag}`, color: 'teal' })).status, 201);
  assert.equal((await owner.post('/api/admin/workspaces', { key: ws, name: 'Again' })).status, 409);
  assert.equal((await owner.post('/api/admin/workspaces', { key: '9bad', name: 'Bad' })).status, 422);
  // The owner sees the new (empty) workspace only once it is enabled for the organization.
  assert.ok(!(await owner.get('/api/console/me')).data.workspaces.some((w) => w.key === ws));
  assert.equal((await owner.put(`/api/admin/organizations/${fx.orgs.B}/workspaces`, { workspaces: [{ workspace_key: ws, enabled: true }] })).status, 200);
  const ownerMe = (await owner.get('/api/console/me')).data;
  assert.equal(ownerMe.workspaces.find((w) => w.key === ws).module_count, 0);
  assert.ok(!(await member.get('/api/console/me')).data.workspaces.some((w) => w.key === ws), 'members do not see empty workspaces');

  assert.equal(await accessible(member, 'fleet'), true);
  assert.equal((await owner.put(`/api/admin/organizations/${fx.orgs.B}/workspaces`, { workspaces: [{ workspace_key: ws, enabled: false }] })).status, 200);
  assert.equal((await owner.put('/api/admin/modules/fleet/workspace', { workspace_key: ws })).status, 200);
  assert.equal(await accessible(member, 'fleet'), false);
  assert.equal((await member.get('/api/fleet/vehicles')).status, 403);
  await owner.put(`/api/admin/organizations/${fx.orgs.B}/workspaces`, { workspaces: [{ workspace_key: ws, enabled: true }] });
  const me = (await member.get('/api/console/me')).data;
  assert.equal(me.modules.find((m) => m.module_key === 'fleet').accessible, true);
  assert.equal(me.workspaces.find((w) => w.key === ws).module_count, 1);
  // Dashboard filtered by workspace only carries that workspace's modules.
  const dash = (await member.get(`/api/console/dashboard?workspace=${ws}`)).data;
  assert.ok(dash.sections.every((x) => x.module_key === 'fleet'));
  // A workspace with projects cannot be deleted; a disabled workspace closes its modules.
  assert.equal((await owner.del(`/api/admin/workspaces/${ws}`)).status, 409);
  assert.equal((await owner.patch(`/api/admin/workspaces/${ws}`, { status: 'disabled' })).status, 200);
  assert.equal(await accessible(member, 'fleet'), false);
  await owner.patch(`/api/admin/workspaces/${ws}`, { status: 'active' });
  assert.equal((await owner.put('/api/admin/modules/fleet/workspace', { workspace_key: 'corporate-erp' })).status, 200);
  assert.equal(await accessible(member, 'fleet'), true);
});

test('access groups: grant modules to members in bulk', async () => {
  assert.equal(await accessible(dev, 'service'), false);
  const bad = await owner.post('/api/admin/access-groups', { organization_id: fx.orgs.A, name: 'X', modules: ['service'] });
  assert.equal(bad.status, 422, 'service is not enabled for org A');
  const foreign = await owner.post('/api/admin/access-groups', { organization_id: fx.orgs.B, name: 'X', modules: ['service'], member_ids: [fx.users.memberA.id] });
  assert.equal(foreign.status, 422, 'members must belong to the organization');
  const r = await owner.post('/api/admin/access-groups', { organization_id: fx.orgs.B, name: 'Helpdesk', modules: ['service', 'documents'], member_ids: [fx.users.devB.id] });
  assert.equal(r.status, 201);
  assert.equal(await accessible(dev, 'service'), true);
  assert.equal((await dev.get('/api/service/tickets')).status, 200);
  const list = (await owner.get(`/api/admin/access-groups?organization_id=${fx.orgs.B}`)).data.data;
  assert.deepEqual(list[0].modules, ['documents', 'service']);
  assert.equal(list[0].members[0].id, fx.users.devB.id);
  assert.equal((await owner.put(`/api/admin/users/${fx.users.devB.id}/groups`, { organization_id: fx.orgs.B, group_ids: [] })).status, 200);
  assert.equal(await accessible(dev, 'service'), false);
  assert.equal((await owner.put(`/api/admin/users/${fx.users.devB.id}/groups`, { organization_id: fx.orgs.B, group_ids: [r.data.data.id] })).status, 200);
  assert.equal(await accessible(dev, 'documents'), true);
  assert.equal((await member.patch(`/api/admin/access-groups/${r.data.data.id}`, { name: 'Hack' })).status, 403);
  assert.equal((await owner.del(`/api/admin/access-groups/${r.data.data.id}`)).status, 200);
  assert.equal(await accessible(dev, 'documents'), false);
});

test('owner invite: invited email becomes platform owner', async () => {
  // Any account created for an invited email is an owner (here: created directly).
  const direct = `direct.${fx.tag}@test.orva.local`;
  await pool.query(`INSERT INTO core.owner_invites(email) VALUES ($1)`, [direct]);
  const u = (await pool.query(`INSERT INTO core.users(email, full_name, password_hash) VALUES ($1, 'D', 'x') RETURNING id, is_platform_owner`, [direct])).rows[0];
  assert.equal(u.is_platform_owner, true);
  assert.ok((await pool.query(`SELECT used_at FROM core.owner_invites WHERE email = $1`, [direct])).rows[0].used_at);

  // Self sign-up needs the activation code.
  const code = `code-${fx.tag}-secret`;
  await pool.query(`INSERT INTO core.owner_invites(email, code_hash, organization_id) VALUES ($1, $2, $3)`, [inviteEmail(), await hashPassword(code), fx.orgs.B]);
  const anon = new Client(server.base);
  const body = { email: inviteEmail(), full_name: 'Invited Owner', password: 'a-long-enough-password' };
  assert.equal((await anon.post('/api/auth/owner-signup', { ...body, code: 'wrong' })).status, 403);
  assert.equal((await anon.post('/api/auth/owner-signup', { ...body, email: `nobody.${fx.tag}@test.orva.local`, code })).status, 403);
  const ok = await anon.post('/api/auth/owner-signup', { ...body, code });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  const me = (await anon.get('/api/console/me')).data;
  assert.equal(me.user.is_platform_owner, true);
  assert.equal(me.organization.id, fx.orgs.B);
  assert.equal((await anon.get('/api/admin/workspaces')).status, 200);
  assert.equal((await new Client(server.base).post('/api/auth/owner-signup', { ...body, code })).status, 403, 'an invite works once');
});
