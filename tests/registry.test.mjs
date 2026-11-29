// Module registry tests: manifest validation, version comparison, releases
// recorded on start, owner-only registry API, maintenance gate, withdrawing
// and restoring the running release.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';
import { compareVersions, validateManifest, loadManifests } from '../apps/platform/registry.mjs';

let server; let fx; let owner; let admin; let member;
const KEY = 'assets';
let original;
before(async () => {
  fx = await createFixture();
  await pool.query(`UPDATE core.users SET is_platform_owner = true WHERE id = $1`, [fx.users.adminA.id]);
  original = (await pool.query(`SELECT status, status_message FROM core.modules WHERE module_key = $1`, [KEY])).rows[0];
  server = await startServer();
  owner = new Client(server.base); await owner.login(fx.users.adminA.email, fx.password);
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberB.email, fx.password);
});
after(async () => {
  const m = loadManifests().find((x) => x.key === KEY);
  await pool.query(`UPDATE core.module_releases SET status = 'released', withdrawn_reason = '', withdrawn_at = NULL, withdrawn_by = NULL WHERE module_key = $1 AND version = $2`, [KEY, m.version]);
  await pool.query(`UPDATE core.modules SET status = $2, status_message = $3 WHERE module_key = $1`, [KEY, original.status, original.status_message]);
  server?.stop(); await fx?.cleanup(); await closePool();
});

test('registry: versions and manifest validation', () => {
  assert.ok(compareVersions('0.10.0.0', '0.9.9.9') > 0);
  assert.ok(compareVersions('0.1.0.1', '0.1.1.0') < 0);
  assert.equal(compareVersions('0.2.0.0', '0.2.0.0'), 0);
  const ok = { key: 'demo', name: 'Demo', route: '/demo', version: '0.2.0.0', changelog: [{ version: '0.2.0.0', notes: ['b'] }, { version: '0.1.0.0', notes: ['a'] }] };
  assert.deepEqual(validateManifest(ok), []);
  assert.ok(validateManifest({ ...ok, version: '1.0.0' }).length, 'only 0.x.x.x');
  assert.ok(validateManifest({ ...ok, route: '/assets' }).length, 'reserved route');
  assert.ok(validateManifest({ ...ok, changelog: [{ version: '0.1.0.0', notes: ['a'] }, { version: '0.2.0.0', notes: ['b'] }] }).length, 'changelog order');
  assert.ok(validateManifest({ ...ok, changelog: [{ version: '0.2.0.0', notes: [] }] }).length, 'notes required');
  const all = loadManifests();
  assert.ok(all.length >= 9);
  assert.equal(new Set(all.map((m) => m.route)).size, all.length, 'unique routes');
});

test('registry: releases recorded and owner-only API', async () => {
  const manifests = loadManifests();
  for (const m of manifests) {
    const r = await pool.query(`SELECT version FROM core.modules WHERE module_key = $1`, [m.key]);
    assert.equal(r.rows[0].version, m.version, `${m.key} version synced`);
    const rel = await pool.query(`SELECT count(*) AS n FROM core.module_releases WHERE module_key = $1`, [m.key]);
    assert.equal(Number(rel.rows[0].n), m.changelog.length, `${m.key} releases recorded`);
  }
  const h = (await (await fetch(server.base + '/healthz')).json());
  assert.equal(h.module_versions[KEY], manifests.find((m) => m.key === KEY).version);
  assert.equal((await admin.get('/api/platform/modules')).status, 403, 'org admins are not platform owners');
  const list = (await owner.get('/api/platform/modules')).data;
  assert.ok(list.data.find((m) => m.module_key === KEY).implemented);
  const planned = list.data.find((m) => !m.implemented);
  assert.ok(planned, 'catalog has a planned module');
  assert.equal((await owner.put(`/api/platform/modules/${planned.module_key}/status`, { status: 'available' })).status, 409, 'not implemented in this build');
});

test('registry: maintenance gate, withdraw and restore', async () => {
  assert.equal((await member.get('/api/assets/overview')).status, 200);
  assert.equal((await owner.put(`/api/platform/modules/${KEY}/status`, { status: 'maintenance', message: 'Perbaikan perhitungan penyusutan' })).status, 200);
  await new Promise((r) => setTimeout(r, 50));
  const blocked = await member.get('/api/assets/overview');
  assert.equal(blocked.status, 503);
  assert.equal(blocked.data.error, 'Perbaikan perhitungan penyusutan');
  const me = (await member.get('/api/console/me')).data.modules.find((m) => m.module_key === KEY);
  assert.equal(me.status, 'maintenance');
  assert.equal(me.accessible, true, 'still listed so the UI can explain');
  await owner.put(`/api/platform/modules/${KEY}/status`, { status: 'available' });
  assert.equal((await member.get('/api/assets/overview')).status, 200);

  const version = loadManifests().find((m) => m.key === KEY).version;
  assert.equal((await owner.post(`/api/platform/modules/${KEY}/releases/${version}/withdraw`, {})).status, 422, 'reason required');
  assert.equal((await owner.post(`/api/platform/modules/${KEY}/releases/${version}/withdraw`, { reason: 'Bug penyusutan saldo menurun' })).status, 200);
  assert.equal((await member.get('/api/assets/overview')).status, 503, 'withdrawing the running release puts the module in maintenance');
  assert.equal((await owner.put(`/api/platform/modules/${KEY}/status`, { status: 'available' })).status, 409, 'cannot re-enable a withdrawn release');
  const detail = (await owner.get(`/api/platform/modules/${KEY}`)).data.data;
  assert.equal(detail.releases.find((r) => r.version === version).status, 'withdrawn');
  assert.ok(detail.upgrades.length >= 1);
  assert.equal((await owner.post(`/api/platform/modules/${KEY}/releases/${version}/restore`, {})).status, 200);
  assert.equal((await member.get('/api/assets/overview')).status, 200, 'restoring makes it available again');
});
