#!/usr/bin/env node
// ORVA module tooling for developers.
//
//   npm run module:list
//   npm run module:check
//   npm run module:new -- <key> "<Name>" [--route /path] [--category operations] [--icon grid] [--color blue]
//   npm run module:release -- <key> <version | --fix | --improve | --feature> "note" ["note" ...]
//
// Versions follow 0.F.I.X: F = feature release, I = improvement, X = fix.
// A release only edits the module's module.json (version + changelog entry);
// commit and deploy as usual — the platform records the release and the
// upgrade on start. A withdrawn version cannot be re-activated by deploying
// it again: release a newer version instead.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { todayIso } from '../apps/platform/lib/dates.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifests, validateManifest, compareVersions, VERSION_RE, KEY_RE, RESERVED_ROUTES } from '../apps/platform/registry.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rel = (...p) => path.join(root, ...p);
const today = () => todayIso();
const die = (msg) => { console.error(`✗ ${msg}`); process.exit(1); };
const [cmd, ...args] = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); if (i < 0) return def; const v = args[i + 1]; args.splice(i, 2); return v; };
const flag = (name) => { const i = args.indexOf(`--${name}`); if (i < 0) return false; args.splice(i, 1); return true; };

function list() {
  const ms = loadManifests();
  console.log('KEY'.padEnd(14) + 'VERSION'.padEnd(11) + 'ROUTE'.padEnd(18) + 'RELEASES  NAME');
  for (const m of ms) console.log(m.key.padEnd(14) + m.version.padEnd(11) + m.route.padEnd(18) + String(m.changelog.length).padEnd(10) + m.name);
}

function check() {
  const ms = loadManifests();   // throws on any invalid manifest
  const migrations = JSON.parse(readFileSync(rel('apps/platform/migrations.json'), 'utf8')).migrations;
  for (const m of ms) {
    const own = migrations.filter((x) => x.startsWith(`module/mod-${m.key}/`));
    if (!own.length) die(`${m.key}: tidak ada migration terdaftar di apps/platform/migrations.json`);
    for (const f of own) if (!existsSync(rel('apps', f))) die(`${m.key}: migration ${f} tidak ditemukan`);
    if (!existsSync(path.join(m.dir, m.entry))) die(`${m.key}: entry ${m.entry} tidak ditemukan`);
  }
  console.log(`✓ ${ms.length} manifest modul valid`);
}

function release() {
  // Read the bump flag first: flag() removes it from args, so it is never taken as a note.
  const bump = flag('fix') ? 3 : flag('improve') ? 2 : flag('feature') ? 1 : 0;
  const [key, ver, ...notes] = args;
  if (!key) die('pakai: module:release -- <key> <versi | --fix | --improve | --feature> "catatan" ...');
  const file = rel(`apps/module/mod-${key}/module.json`);
  if (!existsSync(file)) die(`modul ${key} tidak ditemukan`);
  const m = JSON.parse(readFileSync(file, 'utf8'));
  let version = ver; let noteList = notes;
  if (bump) { const p = m.version.split('.').map(Number); p[bump] += 1; for (let i = bump + 1; i < 4; i++) p[i] = 0; version = p.join('.'); noteList = [ver, ...notes].filter(Boolean); }
  if (!VERSION_RE.test(version || '')) die('versi harus berformat 0.x.x.x');
  if (compareVersions(version, m.version) <= 0) die(`versi ${version} harus lebih besar dari versi saat ini ${m.version}`);
  if (!noteList.length) die('minimal satu catatan rilis');
  m.version = version;
  m.changelog = [{ version, date: today(), notes: noteList }, ...m.changelog];
  const errs = validateManifest(m, `mod-${key}`);
  if (errs.length) die(errs.join('; '));
  writeFileSync(file, JSON.stringify(m, null, 2) + '\n');
  console.log(`✓ ${key} ${version} (${today()})\n  Commit, lalu deploy: platform mencatat rilis & upgrade saat start.`);
}

function scaffold() {
  const [key, name] = args.filter((a) => !a.startsWith('--'));
  const route = opt('route', `/${(key || '').replace(/_/g, '-')}`);
  const category = opt('category', 'operations'); const icon = opt('icon', 'grid'); const color = opt('color', 'blue');
  if (!KEY_RE.test(key || '') || !name) die('pakai: module:new -- <key> "<Nama>" [--route /path] [--category ...] [--icon ...] [--color ...]');
  const dir = rel(`apps/module/mod-${key}`);
  if (existsSync(dir)) die(`folder apps/module/mod-${key} sudah ada`);
  const existing = loadManifests();
  if (existing.some((m) => m.key === key)) die(`key ${key} sudah dipakai`);
  if (RESERVED_ROUTES.includes(route) || existing.some((m) => m.route === route)) die(`route ${route} sudah dipakai`);
  const manifest = { key, name, description: `${name} (modul baru)`, route, category, icon, color, order: 200, requires: [], entry: 'api/module.mjs', version: '0.1.0.0', changelog: [{ version: '0.1.0.0', date: today(), notes: ['Kerangka modul baru.'] }] };
  const errs = validateManifest(manifest, `mod-${key}`);
  if (errs.length) die(errs.join('; '));
  mkdirSync(path.join(dir, 'api'), { recursive: true });
  mkdirSync(path.join(dir, 'migrations'), { recursive: true });
  writeFileSync(path.join(dir, 'module.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(path.join(dir, 'migrations', `100_${key}_foundation.sql`), `-- ${name}: foundation schema. The module registry row (core.modules) is created
-- automatically from module.json on start (status 'beta'); enable it per
-- organization in Settings Center.
BEGIN;
CREATE SCHEMA IF NOT EXISTS ${key};
CREATE TABLE IF NOT EXISTS ${key}.items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  name varchar(200) NOT NULL,
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ${key}_items_org_idx ON ${key}.items(organization_id, created_at DESC);
COMMIT;
`);
  writeFileSync(path.join(dir, 'api', 'module.mjs'), `// ORVA ${name} module. Integrate with other modules through their exported
// contracts and domain events (publish/subscribe), never their tables.
import { pool } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch, readJson, text, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { audit } from '../../../platform/lib/audit.mjs';

export const key = '${key}';
const M = key;

async function listItems(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const [count, rows] = await Promise.all([
    pool.query(\`SELECT count(*) AS n FROM ${key}.items WHERE organization_id = $1\`, [s.organization.id]),
    pool.query(\`SELECT * FROM ${key}.items WHERE organization_id = $1 ORDER BY created_at DESC LIMIT \${limit} OFFSET \${offset}\`, [s.organization.id]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, Number(count.rows[0].n)) };
}

async function createItem(req) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req);
  const { rows } = await pool.query(\`INSERT INTO ${key}.items(organization_id, name, notes, created_by) VALUES ($1,$2,$3,$4) RETURNING id\`,
    [s.organization.id, text(b.name, { label: 'Nama', max: 200, required: true }), text(b.notes, { label: 'Catatan', max: 5000 }), s.user.id]);
  await audit(null, s, { action: 'CREATE', resourceType: '${key}.item', resourceId: rows[0].id, summary: 'Created item', moduleKey: M });
  return { status: 201, body: { data: { id: rows[0].id } } };
}

const match = createRouter('/api/${key}', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM ${key}.items LIMIT 1'); return { status: 'ok', module: key }; }],
  ['GET', '/items', listItems],
  ['POST', '/items', createItem],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/${key}/')) return false;
  return dispatch(match, req, res, pathname, '${name}');
}
`);
  writeFileSync(rel(`apps/web/public/assets/js/views/${key}.js`), `// ${name} views.
import { html, render, icon, api, qs, toast, toastError, openModal, busy, $ } from '../core.js';
import { pageHeader, DataTable } from '../components.js';
import { registerNav, can } from '../shell.js';

const M = '${key}';
registerNav(M, [{ items: [{ label: 'Daftar', href: '${route}', icon: '${icon}', match: /^${route.replace(/\//g, '\\/')}\\/?$/ }] }]);

export function list(el) {
  render(el, html\`<div class="page">\${pageHeader({ crumbs: [{ label: '${name}' }], title: '${name}', actions: can(M, 'create') ? html\`<button class="btn primary" data-new>\${icon('plus', 'sm')} Baru</button>\` : '' })}<div data-table></div></div>\`);
  const t = new DataTable($('[data-table]', el), {
    search: false,
    columns: [{ label: 'Nama', render: (x) => x.name }, { label: 'Catatan', render: (x) => x.notes || '—' }],
    fetch: (p, signal) => api('/api/${key}/items' + qs(p), { signal }),
    empty: { icon: '${icon}', title: 'Belum ada data' },
  });
  $('[data-new]', el)?.addEventListener('click', () => {
    const m = openModal({ title: 'Baru', body: html\`<div class="field"><label>Nama</label><input class="input" name="name"></div>\`, footer: html\`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>\` });
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { await api('/api/${key}/items', { method: 'POST', body: { name: $('[name=name]', m.el).value } }); m.close(); toast('Disimpan'); t.reload(); } catch (err) { toastError(err); } }));
  });
}

export function routes(route, guard) {
  route('${route}', guard(M, list));
}
`);
  writeFileSync(rel(`tests/${key}.test.mjs`), `// ${name} API tests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';

let server; let fx; let admin;
before(async () => {
  fx = await createFixture();
  server = await startServer();   // registers the module from module.json
  await pool.query(\`INSERT INTO core.organization_modules(organization_id, module_key, enabled) VALUES ($1, '${key}', true)\`, [fx.orgs.B]);
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
});
after(async () => { server?.stop(); await fx?.cleanup(); await closePool(); });

test('${key}: create and list', async () => {
  assert.equal((await admin.post('/api/${key}/items', { name: 'Contoh' })).status, 201);
  assert.equal((await admin.get('/api/${key}/items')).data.data.length, 1);
});
`);
  // Register the migration and the view.
  const migFile = rel('apps/platform/migrations.json');
  const mig = JSON.parse(readFileSync(migFile, 'utf8'));
  mig.migrations.push(`module/mod-${key}/migrations/100_${key}_foundation.sql`);
  writeFileSync(migFile, JSON.stringify(mig, null, 2) + '\n');
  const appFile = rel('apps/web/public/assets/js/app.js');
  let app = readFileSync(appFile, 'utf8');
  if (!app.includes('// @modules:imports') || !app.includes('// @modules:routes')) die('penanda @modules di app.js tidak ditemukan');
  app = app.replace('// @modules:imports', `import * as ${key} from './views/${key}.js';\n// @modules:imports`).replace('// @modules:routes', `${key}.routes(route, guard);\n// @modules:routes`);
  writeFileSync(appFile, app);
  console.log(`✓ Modul ${key} dibuat:
  apps/module/mod-${key}/module.json            manifest (versi 0.1.0.0)
  apps/module/mod-${key}/api/module.mjs         API /api/${key}/*
  apps/module/mod-${key}/migrations/100_...sql  skema ${key}
  apps/web/public/assets/js/views/${key}.js     halaman ${route}
  tests/${key}.test.mjs                         tes
Langkah berikut: npm run migrate → jalankan server (modul tercatat sebagai Beta) → aktifkan per organisasi di Settings Center.`);
}

const cmds = { list, check, release, new: scaffold };
if (!cmds[cmd]) die('perintah: list | check | new | release');
cmds[cmd]();
await (await import('../apps/platform/lib/db.mjs')).closePool?.().catch(() => {});
