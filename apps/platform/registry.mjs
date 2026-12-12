// Module registry: manifests, versions, releases and runtime status.
//
// Every implemented module lives in apps/module/mod-<key>/ with a module.json
// manifest: key, name, version (0.x.x.x), changelog (newest first, one entry
// per version), route, entry (API file) and metadata. On start the platform:
//   - validates every manifest (bad manifests stop the start-up),
//   - upserts core.modules (new modules start in 'beta'),
//   - records every changelog entry in core.module_releases,
//   - logs install / upgrade / downgrade in core.module_upgrades,
//   - keeps a module in 'maintenance' while its running release is withdrawn.
// Module status gates every /api/<key>/ request (see gateModule).
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, tx } from './lib/db.mjs';
import { createRouter, dispatch, fail, readJson, text, oneOf } from './lib/http.mjs';
import { requireSession, getSession } from './lib/session.mjs';
import { audit } from './lib/audit.mjs';
import { validateAccess } from './lib/access.mjs';

export const PLATFORM_VERSION = '0.9.0.0';
const moduleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../module');
export const VERSION_RE = /^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
export const KEY_RE = /^[a-z][a-z0-9_]{1,30}$/;
// Paths the web server already uses; module routes may not take them.
export const RESERVED_ROUTES = ['/', '/api', '/assets', '/admin', '/login', '/apps', '/notifications', '/settings', '/fonts', '/healthz', '/app', '/workspace', '/s', '/v', '/share', '/about', '/privacy', '/terms'];
export const STATUSES = ['available', 'beta', 'maintenance', 'disabled', 'coming_soon'];

/** Compare 0.x.x.x versions: negative if a < b, 0 if equal, positive if a > b. */
export function compareVersions(a, b) {
  const pa = a.split('.').map(Number); const pb = b.split('.').map(Number);
  for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** Validate a manifest object; returns a list of problems (empty when valid). */
export function validateManifest(m, dirName = `mod-${m?.key}`) {
  const errs = [];
  if (!m || typeof m !== 'object') return ['manifest bukan objek JSON'];
  if (!KEY_RE.test(m.key || '')) errs.push('key harus huruf kecil/angka/underscore, 2–31 karakter, diawali huruf');
  if (dirName !== `mod-${m.key}`) errs.push(`folder harus bernama mod-${m.key}`);
  if (!m.name || String(m.name).length > 120) errs.push('name wajib (maks. 120 karakter)');
  if (!VERSION_RE.test(m.version || '')) errs.push('version harus berformat 0.x.x.x');
  if (!/^\/[a-z0-9-]+$/.test(m.route || '') || RESERVED_ROUTES.includes(m.route)) errs.push(`route harus /nama-unik dan tidak boleh ${RESERVED_ROUTES.join(', ')}`);
  if (!Array.isArray(m.changelog) || !m.changelog.length) errs.push('changelog wajib berisi minimal satu versi');
  else {
    if (m.changelog[0].version !== m.version) errs.push('entri changelog pertama harus versi saat ini');
    m.changelog.forEach((c, i) => {
      if (!VERSION_RE.test(c.version || '')) errs.push(`changelog[${i}].version tidak valid`);
      if (c.date && !/^\d{4}-\d{2}-\d{2}$/.test(c.date)) errs.push(`changelog[${i}].date harus YYYY-MM-DD`);
      if (!Array.isArray(c.notes) || !c.notes.length) errs.push(`changelog[${i}].notes wajib diisi`);
      if (i > 0 && VERSION_RE.test(c.version || '') && VERSION_RE.test(m.changelog[i - 1].version || '') && compareVersions(m.changelog[i - 1].version, c.version) <= 0) errs.push('changelog harus urut dari versi terbaru ke terlama tanpa duplikat');
    });
  }
  if (m.workspace !== undefined && !/^[a-z][a-z0-9-]{1,39}$/.test(m.workspace)) errs.push('workspace harus kode workspace (huruf kecil, angka, tanda hubung)');
  if (m.requires && (!Array.isArray(m.requires) || m.requires.some((r) => !KEY_RE.test(r)))) errs.push('requires harus daftar key modul');
  errs.push(...validateAccess(m));
  return errs;
}

/** Read and validate every apps/module/mod-* /module.json. Throws on any invalid manifest. */
export function loadManifests() {
  const out = [];
  for (const dir of readdirSync(moduleRoot).filter((d) => d.startsWith('mod-')).sort()) {
    const file = path.join(moduleRoot, dir, 'module.json');
    if (!existsSync(file)) continue;   // not (yet) a registered module
    let m;
    try { m = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${dir}/module.json: JSON tidak valid (${e.message})`); }
    const errs = validateManifest(m, dir);
    if (errs.length) throw new Error(`${dir}/module.json: ${errs.join('; ')}`);
    m.dir = path.join(moduleRoot, dir);
    m.entry = m.entry || 'api/module.mjs';
    out.push(m);
  }
  const keys = new Set(out.map((m) => m.key));
  const routes = new Map();
  for (const m of out) {
    for (const r of m.requires || []) if (!keys.has(r)) throw new Error(`${m.key}: membutuhkan modul "${r}" yang tidak ada`);
    if (routes.has(m.route)) throw new Error(`${m.key}: route ${m.route} sudah dipakai ${routes.get(m.route)}`);
    routes.set(m.route, m.key);
  }
  return out.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.key.localeCompare(b.key));
}

// ---------------------------------------------------------- status cache
let statusCache = new Map(); let cacheAt = 0;
async function statuses() {
  if (Date.now() - cacheAt > 10000) {
    const { rows } = await pool.query(`SELECT module_key, status, status_message FROM core.modules`);
    statusCache = new Map(rows.map((r) => [r.module_key, r]));
    cacheAt = Date.now();
  }
  return statusCache;
}
export const invalidateStatusCache = () => { cacheAt = 0; };

/**
 * Gate /api/<key>/ requests by module status. Maintenance answers 503 for
 * everyone except the platform owner (who can verify a fix); beta and
 * available pass. Disabled / coming-soon modules are already excluded from
 * sessions. Returns true when the request was answered here.
 */
export async function gateModule(req, res, moduleKey, sendJson) {
  const st = (await statuses()).get(moduleKey);
  if (!st || st.status !== 'maintenance') return false;
  const s = await getSession(req);
  if (s?.user.is_platform_owner) return false;
  sendJson(res, 503, { error: st.status_message || 'Modul sedang dalam pemeliharaan. Silakan coba beberapa saat lagi.', maintenance: true });
  return true;
}

// ----------------------------------------------------------------- sync
/** Bring core.modules / module_releases / module_upgrades in line with the manifests. */
export async function syncRegistry(manifests) {
  const changes = [];
  await tx(async (client) => {
    for (const m of manifests) {
      const cur = (await client.query(`SELECT * FROM core.modules WHERE module_key = $1 FOR UPDATE`, [m.key])).rows[0];
      // A manifest may pin its workspace; otherwise the module stays where the owner put it (new ones start in Corporate ERP).
      if (m.workspace) await client.query(`INSERT INTO core.workspaces(key, name) VALUES ($1, $1) ON CONFLICT (key) DO NOTHING`, [m.workspace]);
      if (!cur) {
        await client.query(`INSERT INTO core.modules(module_key, name, description, route, status, category, icon, color, sort_order, version, implemented, workspace_key)
                            VALUES ($1,$2,$3,$4,'beta',$5,$6,$7,$8,$9,true,$10)`, [m.key, m.name, m.description || '', m.route, m.category || 'platform', m.icon || 'grid', m.color || 'blue', m.order ?? 100, m.version, m.workspace || 'corporate-erp']);
      } else {
        const status = cur.status === 'coming_soon' ? 'beta' : cur.status;
        await client.query(`UPDATE core.modules SET name=$2, description=$3, route=$4, category=$5, icon=$6, color=$7, sort_order=$8, version=$9, implemented=true, status=$10, workspace_key=$11, updated_at=now() WHERE module_key=$1`,
          [m.key, m.name, m.description || '', m.route, m.category || cur.category, m.icon || cur.icon, m.color || cur.color, m.order ?? cur.sort_order, m.version, status, m.workspace || cur.workspace_key]);
      }
      for (const c of m.changelog) {
        await client.query(`INSERT INTO core.module_releases(module_key, version, released_on, notes) VALUES ($1,$2,$3,$4::jsonb)
                            ON CONFLICT (module_key, version) DO UPDATE SET notes = EXCLUDED.notes, released_on = EXCLUDED.released_on`, [m.key, c.version, c.date || null, JSON.stringify(c.notes)]);
      }
      const last = (await client.query(`SELECT to_version FROM core.module_upgrades WHERE module_key = $1 ORDER BY applied_at DESC, id DESC LIMIT 1`, [m.key])).rows[0];
      const from = last ? last.to_version : (cur && cur.version !== '0.0.0.0' && cur.version !== m.version ? cur.version : null);
      if (!last || last.to_version !== m.version) {
        const kind = !from ? 'install' : compareVersions(m.version, from) >= 0 ? 'upgrade' : 'downgrade';
        await client.query(`INSERT INTO core.module_upgrades(module_key, from_version, to_version, kind, platform_version) VALUES ($1,$2,$3,$4,$5)`, [m.key, from, m.version, kind, PLATFORM_VERSION]);
        await client.query(`UPDATE core.module_releases SET installed_at = COALESCE(installed_at, now()) WHERE module_key = $1 AND version = $2`, [m.key, m.version]);
        changes.push(`${m.key} ${from || '—'} → ${m.version} (${kind})`);
      }
      // A withdrawn running release keeps the module in maintenance.
      const rel = (await client.query(`SELECT status, withdrawn_reason FROM core.module_releases WHERE module_key = $1 AND version = $2`, [m.key, m.version])).rows[0];
      if (rel?.status === 'withdrawn') {
        await client.query(`UPDATE core.modules SET status = 'maintenance', status_message = $2 WHERE module_key = $1 AND status <> 'disabled'`,
          [m.key, `Versi ${m.version} ditarik: ${rel.withdrawn_reason}`.slice(0, 300)]);
      }
    }
    // Modules in the database without a manifest are not implemented in this build.
    await client.query(`UPDATE core.modules SET implemented = false WHERE NOT (module_key = ANY($1::text[]))`, [manifests.map((m) => m.key)]);
  });
  invalidateStatusCache();
  return changes;
}

// ------------------------------------------------------- owner endpoints
async function requireOwner(req) {
  const s = await requireSession(req);
  if (!s.user.is_platform_owner) fail(403, 'Registry modul hanya untuk pemilik platform.');
  return s;
}

async function listModules(req) {
  await requireOwner(req);
  const { rows } = await pool.query(
    `SELECT m.module_key, m.name, m.description, m.route, m.status, m.status_message, m.version, m.implemented, m.category, m.icon, m.color, m.updated_at,
            (SELECT count(*) FROM core.organization_modules om WHERE om.module_key = m.module_key AND om.enabled) AS org_count,
            (SELECT count(*) FROM core.module_releases r WHERE r.module_key = m.module_key) AS release_count,
            (SELECT status FROM core.module_releases r WHERE r.module_key = m.module_key AND r.version = m.version) AS release_status,
            (SELECT max(applied_at) FROM core.module_upgrades u WHERE u.module_key = m.module_key) AS last_upgrade
       FROM core.modules m ORDER BY m.implemented DESC, m.sort_order, m.name`);
  return { data: rows, platform_version: PLATFORM_VERSION };
}

async function getModule(req, url, { key }) {
  await requireOwner(req);
  const m = (await pool.query(`SELECT * FROM core.modules WHERE module_key = $1`, [key])).rows[0];
  if (!m) fail(404, 'Modul tidak ditemukan.');
  const [releases, upgrades, orgs] = await Promise.all([
    pool.query(`SELECT r.*, u.full_name AS withdrawn_by_name FROM core.module_releases r LEFT JOIN core.users u ON u.id = r.withdrawn_by WHERE r.module_key = $1 ORDER BY string_to_array(r.version, '.')::int[] DESC`, [key]),
    pool.query(`SELECT * FROM core.module_upgrades WHERE module_key = $1 ORDER BY applied_at DESC, id DESC LIMIT 50`, [key]),
    pool.query(`SELECT o.name, om.enabled FROM core.organization_modules om JOIN core.organizations o ON o.id = om.organization_id WHERE om.module_key = $1 ORDER BY o.name`, [key]),
  ]);
  return { data: { ...m, releases: releases.rows, upgrades: upgrades.rows, organizations: orgs.rows } };
}

async function setStatus(req, url, { key }) {
  const s = await requireOwner(req);
  const b = await readJson(req);
  const status = oneOf(b.status, STATUSES, 'Status');
  const message = text(b.message, { label: 'Pesan', max: 300 });
  return tx(async (client) => {
    const m = (await client.query(`SELECT * FROM core.modules WHERE module_key = $1 FOR UPDATE`, [key])).rows[0];
    if (!m) fail(404, 'Modul tidak ditemukan.');
    if (['available', 'beta', 'maintenance'].includes(status) && !m.implemented) fail(409, 'Modul ini belum diimplementasikan di build yang berjalan.');
    if (['available', 'beta'].includes(status)) {
      const rel = (await client.query(`SELECT status FROM core.module_releases WHERE module_key = $1 AND version = $2`, [key, m.version])).rows[0];
      if (rel?.status === 'withdrawn') fail(409, `Versi ${m.version} sedang ditarik. Pulihkan versi tersebut atau deploy versi yang lebih baru.`);
    }
    if (status === 'coming_soon' && m.implemented) fail(409, 'Modul yang sudah diimplementasikan tidak dapat dijadikan "segera hadir". Gunakan nonaktif.');
    await client.query(`UPDATE core.modules SET status = $2, status_message = $3, updated_at = now() WHERE module_key = $1`, [key, status, status === 'maintenance' ? message : '']);
    await audit(client, s, { action: 'UPDATE', resourceType: 'core.module', resourceId: null, summary: `Module ${key}: ${m.status} → ${status}`, metadata: { module: key, message } });
    invalidateStatusCache();
    return { data: { key, status } };
  });
}

async function releaseAction(req, url, { key, version, action }) {
  const s = await requireOwner(req);
  const b = await readJson(req);
  oneOf(action, ['withdraw', 'restore'], 'Aksi');
  return tx(async (client) => {
    const m = (await client.query(`SELECT * FROM core.modules WHERE module_key = $1 FOR UPDATE`, [key])).rows[0];
    if (!m) fail(404, 'Modul tidak ditemukan.');
    const rel = (await client.query(`SELECT * FROM core.module_releases WHERE module_key = $1 AND version = $2 FOR UPDATE`, [key, version])).rows[0];
    if (!rel) fail(404, 'Versi tidak ditemukan.');
    const current = m.version === version;
    if (action === 'withdraw') {
      if (rel.status === 'withdrawn') fail(409, 'Versi ini sudah ditarik.');
      const reason = text(b.reason, { label: 'Alasan', max: 500, required: true });
      await client.query(`UPDATE core.module_releases SET status = 'withdrawn', withdrawn_reason = $3, withdrawn_at = now(), withdrawn_by = $4 WHERE module_key = $1 AND version = $2`, [key, version, reason, s.user.id]);
      if (current && m.status !== 'disabled') await client.query(`UPDATE core.modules SET status = 'maintenance', status_message = $2, updated_at = now() WHERE module_key = $1`, [key, `Versi ${version} ditarik: ${reason}`.slice(0, 300)]);
    } else {
      if (rel.status !== 'withdrawn') fail(409, 'Versi ini tidak sedang ditarik.');
      await client.query(`UPDATE core.module_releases SET status = 'released', withdrawn_reason = '', withdrawn_at = NULL, withdrawn_by = NULL WHERE module_key = $1 AND version = $2`, [key, version]);
      if (current && m.status === 'maintenance' && m.status_message.startsWith(`Versi ${version} ditarik`)) await client.query(`UPDATE core.modules SET status = 'available', status_message = '', updated_at = now() WHERE module_key = $1`, [key]);
    }
    await audit(client, s, { action: action === 'withdraw' ? 'WITHDRAW' : 'RESTORE', resourceType: 'core.module_release', summary: `Module ${key} ${version} ${action}`, metadata: { module: key, version, current } });
    invalidateStatusCache();
    return { data: { key, version, action, current } };
  });
}

const match = createRouter('/api/platform', [
  ['GET', '/modules', listModules],
  ['GET', '/modules/:key', getModule],
  ['PUT', '/modules/:key/status', setStatus],
  ['POST', '/modules/:key/releases/:version/:action', releaseAction],
]);
export function handleRegistryApi(req, res, pathname) {
  if (!pathname.startsWith('/api/platform/')) return false;
  return dispatch(match, req, res, pathname, 'Registry');
}
