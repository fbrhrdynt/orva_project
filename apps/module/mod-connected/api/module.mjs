// ORVA Connected Apps: external web apps (e.g. receipt.febro.id) report their
// visitors to ORVA. An app has an ingest key ("orvaapp_…", only its SHA-256 is
// stored); the app's own backend sends events server to server:
//
//   POST /api/connected/ingest   Authorization: Bearer orvaapp_…
//   { visitor_uid, kind: register|visit|rename|action, name?, path?, detail?,
//     user_agent?, ip?, referrer?, screen?, language?, timezone? }
//
// A visitor is identified by the random id the app keeps in the browser;
// "register" stores the name the visitor typed, "visit" counts a return.
// Access: read = view apps and visitors; create/update = manage apps and keys;
// delete = remove apps (with their logs) or visitors.
import { createHash, randomBytes } from 'node:crypto';
import { pool, tx } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, text, oneOf, pageParams, pagination, sendJson, HttpError } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { audit } from '../../../platform/lib/audit.mjs';

export const key = 'connected';
const M = key;
const sha = (v) => createHash('sha256').update(v).digest('hex');
const clip = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);

/** Browser, OS and device type from a user agent (good enough for a visitor log). */
export function parseAgent(ua = '') {
  const s = String(ua);
  const browser = /Edg\/(\d+)/.exec(s) ? `Edge ${RegExp.$1}` : /OPR\/(\d+)/.exec(s) ? `Opera ${RegExp.$1}` : /SamsungBrowser\/(\d+)/.exec(s) ? `Samsung Internet ${RegExp.$1}`
    : /Firefox\/(\d+)/.exec(s) ? `Firefox ${RegExp.$1}` : /CriOS\/(\d+)/.exec(s) ? `Chrome ${RegExp.$1}` : /Chrome\/(\d+)/.exec(s) ? `Chrome ${RegExp.$1}`
      : /Version\/(\d+)[\d.]* .*Safari/.exec(s) ? `Safari ${RegExp.$1}` : /bot|crawl|spider/i.test(s) ? 'Bot' : 'Lainnya';
  const os = /iPhone OS (\d+)/.exec(s) ? `iOS ${RegExp.$1}` : /iPad.*OS (\d+)/.exec(s) ? `iPadOS ${RegExp.$1}` : /Android (\d+)/.exec(s) ? `Android ${RegExp.$1}`
    : /Windows NT 10/.test(s) ? 'Windows 10/11' : /Windows NT/.test(s) ? 'Windows' : /Mac OS X (\d+)[._](\d+)/.exec(s) ? `macOS ${RegExp.$1}.${RegExp.$2}` : /CrOS/.test(s) ? 'ChromeOS' : /Linux/.test(s) ? 'Linux' : 'Lainnya';
  const device = /iPad|Tablet|Android(?!.*Mobile)/.test(s) ? 'tablet' : /Mobi|iPhone|Android/.test(s) ? 'mobile' : /bot|crawl|spider/i.test(s) ? 'bot' : 'desktop';
  return { browser, os, device_type: device };
}

// ------------------------------------------------------------------ apps
async function listApps(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(
    `SELECT a.id, a.slug, a.name, a.url, a.description, a.key_prefix, a.status, a.kind, a.show_in_launcher, a.icon, a.workspace_key, a.last_event_at, a.created_at,
            (SELECT count(*) FROM connected.events e WHERE e.app_id = a.id AND e.kind = 'signup' AND e.created_at > now() - interval '7 days') AS signups_week,
            (SELECT count(*) FROM connected.events e WHERE e.app_id = a.id AND e.kind = 'login' AND e.created_at > now() - interval '7 days') AS logins_week,
            (SELECT count(*) FROM connected.visitors v WHERE v.app_id = a.id) AS visitors,
            (SELECT count(DISTINCT e.visitor_id) FROM connected.events e WHERE e.app_id = a.id AND e.created_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Jakarta') AT TIME ZONE 'Asia/Jakarta') AS today,
            (SELECT count(DISTINCT e.visitor_id) FROM connected.events e WHERE e.app_id = a.id AND e.created_at > now() - interval '7 days') AS week,
            (SELECT count(*) FROM connected.visitors v WHERE v.app_id = a.id AND v.first_seen > now() - interval '7 days') AS new_week
       FROM connected.apps a WHERE a.organization_id = $1 ORDER BY a.name`, [s.organization.id]);
  return { data: rows.map((r) => ({ ...r, visitors: Number(r.visitors), today: Number(r.today), week: Number(r.week), new_week: Number(r.new_week), signups_week: Number(r.signups_week), logins_week: Number(r.logins_week) })) };
}
async function loadApp(s, id) {
  const a = (await pool.query(`SELECT id, slug, name, url, description, key_prefix, status, kind, show_in_launcher, icon, workspace_key, last_event_at, created_at FROM connected.apps WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Aplikasi'), s.organization.id])).rows[0];
  if (!a) fail(404, 'Aplikasi tidak ditemukan.');
  return a;
}
const newKey = () => { const token = `orvaapp_${randomBytes(30).toString('base64url')}`; return { token, prefix: token.slice(0, 14), hash: sha(token) }; };
function appFields(b, cur = {}) {
  const v = { ...cur, ...b };
  const slug = String(v.slug || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{1,39}$/.test(slug)) fail(422, 'Kode aplikasi: huruf kecil, angka dan tanda hubung, diawali huruf.');
  const url = clip(v.url, 300);
  if (url && !/^https?:\/\/[^\s]+$/.test(url)) fail(422, 'URL aplikasi harus http(s)://…');
  const icon = String(v.icon || 'link'); if (!/^[a-zA-Z]{2,30}$/.test(icon)) fail(422, 'Ikon tidak valid.');
  return { slug, name: text(v.name, { label: 'Nama aplikasi', max: 120, required: true }), url, description: text(v.description, { label: 'Deskripsi', max: 500 }), status: oneOf(v.status || 'active', ['active', 'paused'], 'Status'),
    kind: oneOf(v.kind || 'visitors', ['visitors', 'accounts'], 'Jenis'), show_in_launcher: v.show_in_launcher !== false, icon,
    workspace_key: v.workspace_key ? String(v.workspace_key).slice(0, 40) : null };
}
async function createApp(req) {
  const s = await requirePermission(req, M, 'create');
  const v = appFields(await readJson(req));
  const k = newKey();
  try {
    const r = await pool.query(`INSERT INTO connected.apps(organization_id, slug, name, url, description, status, key_prefix, key_hash, created_by, kind, show_in_launcher, icon, workspace_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [s.organization.id, v.slug, v.name, v.url, v.description, v.status, k.prefix, k.hash, s.user.id, v.kind, v.show_in_launcher, v.icon, v.workspace_key]);
    await audit(null, s, { action: 'CREATE', resourceType: 'connected.app', resourceId: r.rows[0].id, summary: `Connected app ${v.name}`, moduleKey: M });
    return { status: 201, body: { data: { id: r.rows[0].id, key: k.token } } };
  } catch (e) { if (e.code === '23505') fail(409, `Kode ${v.slug} sudah dipakai.`); if (e.code === '23503') fail(422, 'Workspace tidak ditemukan.'); throw e; }
}
async function updateApp(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const a = await loadApp(s, id);
  const v = appFields(await readJson(req), a);
  await pool.query(`UPDATE connected.apps SET slug=$2, name=$3, url=$4, description=$5, status=$6, kind=$7, show_in_launcher=$8, icon=$9, workspace_key=$10, updated_at=now() WHERE id=$1`, [a.id, v.slug, v.name, v.url, v.description, v.status, v.kind, v.show_in_launcher, v.icon, v.workspace_key]);
  await audit(null, s, { action: 'UPDATE', resourceType: 'connected.app', resourceId: a.id, summary: `Updated app ${v.name}${v.status !== a.status ? ` (${v.status})` : ''}`, moduleKey: M });
  return { data: { id: a.id } };
}
async function rotateKey(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const a = await loadApp(s, id);
  const k = newKey();
  await pool.query(`UPDATE connected.apps SET key_prefix=$2, key_hash=$3, updated_at=now() WHERE id=$1`, [a.id, k.prefix, k.hash]);
  await audit(null, s, { action: 'UPDATE', resourceType: 'connected.app', resourceId: a.id, summary: `Rotated ingest key of ${a.name}`, moduleKey: M });
  return { data: { key: k.token } };
}
async function deleteApp(req, url, { id }) {
  const s = await requirePermission(req, M, 'delete');
  const a = await loadApp(s, id);
  await pool.query(`DELETE FROM connected.apps WHERE id = $1`, [a.id]);
  await audit(null, s, { action: 'DELETE', resourceType: 'connected.app', resourceId: a.id, summary: `Removed app ${a.name} and its visitor log`, moduleKey: M });
  return { data: { id: a.id } };
}
async function appDetail(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const a = await loadApp(s, id);
  const [daily, devices, totals] = await Promise.all([
    pool.query(`SELECT to_char(g.day, 'YYYY-MM-DD') AS day, COALESCE(x.visitors, 0) AS visitors, COALESCE(x.new, 0) AS new, COALESCE(x.logins, 0) AS logins
                  FROM generate_series((now() AT TIME ZONE 'Asia/Jakarta')::date - 29, (now() AT TIME ZONE 'Asia/Jakarta')::date, interval '1 day') g(day)
                  LEFT JOIN (SELECT (e.created_at AT TIME ZONE 'Asia/Jakarta')::date AS day, count(DISTINCT e.visitor_id) FILTER (WHERE e.kind <> 'login_failed') AS visitors, count(*) FILTER (WHERE e.kind IN ('register','signup')) AS new, count(*) FILTER (WHERE e.kind = 'login') AS logins
                               FROM connected.events e WHERE e.app_id = $1 AND e.created_at > now() - interval '31 days' GROUP BY 1) x ON x.day = g.day::date ORDER BY g.day`, [a.id]),
    pool.query(`SELECT device_type, count(*) AS n FROM connected.visitors WHERE app_id = $1 GROUP BY device_type ORDER BY n DESC`, [a.id]),
    pool.query(`SELECT count(*) AS visitors, COALESCE(sum(visits), 0) AS visits, (SELECT count(DISTINCT visitor_id) FROM connected.events WHERE app_id = $1 AND created_at > now() - interval '7 days') AS week FROM connected.visitors WHERE app_id = $1`, [a.id]),
  ]);
  return { data: { ...a, daily: daily.rows.map((r) => ({ day: r.day, visitors: Number(r.visitors), new: Number(r.new), logins: Number(r.logins) })), devices: devices.rows.map((r) => ({ device_type: r.device_type || 'lainnya', count: Number(r.n) })),
    visitors: Number(totals.rows[0].visitors), visits: Number(totals.rows[0].visits), week: Number(totals.rows[0].week) } };
}

// -------------------------------------------------------------- visitors
async function listVisitors(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const a = await loadApp(s, id);
  const { limit, page, offset } = pageParams(url, { defaultLimit: 50, maxLimit: 200 });
  const values = [a.id]; const where = ['v.app_id = $1'];
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) { values.push(q); where.push(`(v.name ILIKE '%' || $2 || '%' OR v.email ILIKE '%' || $2 || '%' OR v.browser ILIKE '%' || $2 || '%' OR v.os ILIKE '%' || $2 || '%' OR v.last_ip ILIKE '%' || $2 || '%')`); }
  const dt = url.searchParams.get('device'); if (['mobile', 'tablet', 'desktop', 'bot'].includes(dt)) { values.push(dt); where.push(`v.device_type = $${values.length}`); }
  const cond = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM connected.visitors v WHERE ${cond}`, values),
    pool.query(`SELECT v.id, v.name, v.email, v.account_ref, v.browser, v.os, v.device_type, v.screen, v.language, v.timezone, v.first_ip, v.last_ip, v.visits, v.logins, v.last_login_at, v.login_method, v.first_seen, v.last_seen FROM connected.visitors v WHERE ${cond} ORDER BY v.last_seen DESC LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, Number(count.rows[0].n)) };
}
async function visitorDetail(req, url, { id, visitor }) {
  const s = await requirePermission(req, M, 'read');
  const a = await loadApp(s, id);
  const v = (await pool.query(`SELECT * FROM connected.visitors WHERE id = $1 AND app_id = $2`, [requireUuid(visitor, 'Pengunjung'), a.id])).rows[0];
  if (!v) fail(404, 'Pengunjung tidak ditemukan.');
  const events = (await pool.query(`SELECT kind, path, detail, ip, referrer, created_at FROM connected.events WHERE visitor_id = $1 ORDER BY created_at DESC LIMIT 200`, [v.id])).rows;
  return { data: { ...v, events } };
}
async function deleteVisitor(req, url, { id, visitor }) {
  const s = await requirePermission(req, M, 'delete');
  const a = await loadApp(s, id);
  const r = await pool.query(`DELETE FROM connected.visitors WHERE id = $1 AND app_id = $2 RETURNING name`, [requireUuid(visitor, 'Pengunjung'), a.id]);
  if (!r.rowCount) fail(404, 'Pengunjung tidak ditemukan.');
  await audit(null, s, { action: 'DELETE', resourceType: 'connected.visitor', resourceId: visitor, summary: `Deleted visitor ${r.rows[0].name || '(tanpa nama)'} of ${a.name}`, moduleKey: M });
  return { data: { id: visitor } };
}
async function recentEvents(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const a = await loadApp(s, id);
  const { rows } = await pool.query(`SELECT e.kind, e.path, e.detail, e.ip, e.created_at, v.id AS visitor_id, v.name, v.email, v.browser, v.os, v.device_type
                                       FROM connected.events e LEFT JOIN connected.visitors v ON v.id = e.visitor_id WHERE e.app_id = $1 ORDER BY e.created_at DESC LIMIT 100`, [a.id]);
  return { data: rows };
}

// ---------------------------------------------------------------- ingest
const hits = new Map();
function limit(k, n) {
  const now = Date.now(); const list = (hits.get(k) || []).filter((t) => now - t < 60000);
  if (list.length >= n) fail(429, 'Terlalu banyak event.');
  list.push(now); hits.set(k, list);
  if (hits.size > 5000) for (const [x, v] of hits) if (!v.some((t) => now - t < 60000)) hits.delete(x);
}
/** Record one event from an app. Exported for tests and other modules. */
const KINDS = ['register', 'visit', 'rename', 'action', 'signup', 'login', 'logout', 'login_failed', 'active'];
export async function ingest(app, b) {
  const kind = oneOf(b.kind || 'visit', KINDS, 'kind');
  const email = clip(b.email, 254).toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(422, 'email tidak valid.');
  // A failed login has no account yet: it is logged against the typed email (or anonymously).
  let uid = clip(b.visitor_uid || b.account_ref, 64);
  if (!uid && kind === 'login_failed') uid = `failed-${createHash('sha256').update(email || clip(b.ip, 64) || 'unknown').digest('hex').slice(0, 24)}`;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(uid)) fail(422, 'visitor_uid tidak valid.');
  const name = clip(b.name, 120);
  if ((kind === 'register' || kind === 'rename') && name.length < 2) fail(422, 'Nama pengunjung minimal 2 karakter.');
  const ua = clip(b.user_agent, 500); const ip = clip(b.ip, 64); const ag = parseAgent(ua);
  const method = clip(b.method, 40);
  limit(`app:${app.id}`, 600); limit(`v:${app.id}:${uid}`, 30);
  return tx(async (client) => {
    const v = (await client.query(
      `INSERT INTO connected.visitors(app_id, visitor_uid, name, email, account_ref, browser, os, device_type, screen, language, timezone, user_agent, first_ip, last_ip, visits, logins, last_login_at, login_method)
       VALUES ($1,$2,$3,$13,$14,$4,$5,$6,$7,$8,$9,$10,$11,$11, CASE WHEN $12 IN ('register','visit','signup') THEN 1 ELSE 0 END,
               CASE WHEN $12 = 'login' THEN 1 ELSE 0 END, CASE WHEN $12 = 'login' THEN now() END, $15)
       ON CONFLICT (app_id, visitor_uid) DO UPDATE SET
         name = CASE WHEN EXCLUDED.name <> '' AND ($12 IN ('register','rename','signup','login','active') OR connected.visitors.name = '') THEN EXCLUDED.name ELSE connected.visitors.name END,
         email = COALESCE(NULLIF(EXCLUDED.email, ''), connected.visitors.email),
         account_ref = COALESCE(NULLIF(EXCLUDED.account_ref, ''), connected.visitors.account_ref),
         browser = CASE WHEN EXCLUDED.user_agent <> '' THEN EXCLUDED.browser ELSE connected.visitors.browser END,
         os = CASE WHEN EXCLUDED.user_agent <> '' THEN EXCLUDED.os ELSE connected.visitors.os END,
         device_type = CASE WHEN EXCLUDED.user_agent <> '' THEN EXCLUDED.device_type ELSE connected.visitors.device_type END,
         screen = COALESCE(NULLIF(EXCLUDED.screen, ''), connected.visitors.screen), language = COALESCE(NULLIF(EXCLUDED.language, ''), connected.visitors.language),
         timezone = COALESCE(NULLIF(EXCLUDED.timezone, ''), connected.visitors.timezone), user_agent = COALESCE(NULLIF(EXCLUDED.user_agent, ''), connected.visitors.user_agent), last_ip = COALESCE(NULLIF(EXCLUDED.last_ip, ''), connected.visitors.last_ip),
         visits = connected.visitors.visits + CASE WHEN $12 IN ('visit','active') THEN 1 ELSE 0 END,
         logins = connected.visitors.logins + CASE WHEN $12 = 'login' THEN 1 ELSE 0 END,
         last_login_at = CASE WHEN $12 = 'login' THEN now() ELSE connected.visitors.last_login_at END,
         login_method = CASE WHEN $12 IN ('login','signup') AND EXCLUDED.login_method <> '' THEN EXCLUDED.login_method ELSE connected.visitors.login_method END,
         last_seen = now()
       RETURNING id`,
      [app.id, uid, name, ag.browser, ag.os, ag.device_type, clip(b.screen, 20), clip(b.language, 20), clip(b.timezone, 60), ua, ip, kind, email, clip(b.account_ref, 80), method])).rows[0];
    await client.query(`INSERT INTO connected.events(app_id, visitor_id, kind, path, detail, ip, referrer) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [app.id, v.id, kind, clip(b.path, 300), clip(kind === 'rename' ? name : [method, b.detail].filter(Boolean).join(' · '), 300), ip, clip(b.referrer, 300)]);
    await client.query(`UPDATE connected.apps SET last_event_at = now() WHERE id = $1`, [app.id]);
    return { visitor_id: v.id };
  });
}
async function ingestApi(req, res) {
  try {
    if (req.method !== 'POST') fail(405, 'Gunakan POST.');
    const m = /^Bearer\s+(orvaapp_[A-Za-z0-9_-]{30,80})$/.exec(String(req.headers.authorization || ''));
    if (!m) fail(401, 'Kunci aplikasi diperlukan.');
    const app = (await pool.query(`SELECT a.id, a.status FROM connected.apps a JOIN core.organization_modules om ON om.organization_id = a.organization_id AND om.module_key = 'connected' AND om.enabled WHERE a.key_hash = $1`, [sha(m[1])])).rows[0];
    if (!app) fail(401, 'Kunci aplikasi tidak valid.');
    if (app.status !== 'active') { sendJson(res, 202, { ignored: 'paused' }); return; }
    sendJson(res, 201, { data: await ingest(app, await readJson(req, 8000)) });
  } catch (e) {
    if (e instanceof HttpError) sendJson(res, e.status, { error: e.message });
    else { console.error('Connected ingest error:', e); sendJson(res, 500, { error: 'Terjadi kesalahan pada server.' }); }
  }
}

const match = createRouter('/api/connected', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM connected.apps LIMIT 1'); return { status: 'ok', module: key }; }],
  ['GET', '/apps', listApps],
  ['POST', '/apps', createApp],
  ['GET', '/apps/:id', appDetail],
  ['PATCH', '/apps/:id', updateApp],
  ['DELETE', '/apps/:id', deleteApp],
  ['POST', '/apps/:id/rotate-key', rotateKey],
  ['GET', '/apps/:id/visitors', listVisitors],
  ['GET', '/apps/:id/events', recentEvents],
  ['GET', '/apps/:id/visitors/:visitor', visitorDetail],
  ['DELETE', '/apps/:id/visitors/:visitor', deleteVisitor],
]);

export async function handleApi(req, res, pathname) {
  if (pathname === '/api/connected/ingest') { await ingestApi(req, res); return true; }
  if (!pathname.startsWith('/api/connected/')) return false;
  return dispatch(match, req, res, pathname, 'Connected Apps');
}

/** Contract for the Console launcher: external apps of the organization shown as tiles. */
export async function launcherLinks(s) {
  const { rows } = await pool.query(`SELECT id, name, url, description, icon, kind, workspace_key FROM connected.apps WHERE organization_id = $1 AND show_in_launcher AND status = 'active' AND url <> '' ORDER BY name`, [s.organization.id]);
  return rows.map((r) => ({ key: `connected:${r.id}`, name: r.name, url: r.url, description: r.description || r.url.replace(/^https?:\/\//, ''), icon: r.icon || 'link', workspace_key: r.workspace_key || undefined, stats_link: `/connected/${r.id}` }));
}

export async function summary(s) {
  const r = (await pool.query(`SELECT (SELECT count(DISTINCT e.visitor_id) FROM connected.events e JOIN connected.apps a ON a.id = e.app_id WHERE a.organization_id = $1 AND e.created_at > now() - interval '7 days') AS week,
                                      (SELECT count(*) FROM connected.visitors v JOIN connected.apps a ON a.id = v.app_id WHERE a.organization_id = $1) AS total`, [s.organization.id])).rows[0];
  return { title: 'Connected Apps', kpis: [{ key: 'visitors', label: 'Pengunjung 7 hari', value: Number(r.week), format: 'number', hint: `${Number(r.total)} pengunjung tercatat`, link: '/connected' }] };
}
export async function search(s, q) {
  const { rows } = await pool.query(`SELECT v.id, v.name, a.id AS app_id, a.name AS app FROM connected.visitors v JOIN connected.apps a ON a.id = v.app_id WHERE a.organization_id = $1 AND (v.name ILIKE '%' || $2 || '%' OR v.email ILIKE '%' || $2 || '%') ORDER BY v.last_seen DESC LIMIT 5`, [s.organization.id, q]);
  return rows.map((r) => ({ module_key: M, type: 'Pengunjung', label: r.name, hint: r.app, link: `/connected/${r.app_id}/visitors/${r.id}` }));
}
