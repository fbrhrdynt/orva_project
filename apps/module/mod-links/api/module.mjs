// ORVA Short Links: short URLs at /s/<code> with custom alias, optional
// expiry, enable/disable, editable target, QR and daily click statistics.
// Codes are unique across ORVA (they share one public path). Links imported
// from short.febro.id keep their codes.
//
// Public:  GET /s/:code → 302 to the target (counts a click), 404/410 page otherwise.
// Contract for other modules: createShortLink(session, { url, alias, days, title }).
// Access: read = list/stats, create = new links, update = edit/disable,
// delete = remove. Record scope links.links = own limits a role to its links.
import { randomInt } from 'node:crypto';
import { pool, tx } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, text, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission, recordScope } from '../../../platform/lib/session.mjs';
import { audit } from '../../../platform/lib/audit.mjs';
import { messagePage, publicBaseUrl } from '../../../platform/lib/public-page.mjs';
import { renderQr, sendBinary } from '../../../platform/lib/qr.mjs';

export const key = 'links';
const M = key;
const CODE_RE = /^[A-Za-z0-9_-]{3,40}$/;
const RESERVED = new Set(['admin', 'api', 'login', 'logout', 'assets', 'new', 'edit', 'help', 'orva']);
const ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DAILY_LIMIT = 300;

export function normalizeTarget(value) {
  let u;
  try { u = new URL(String(value || '').trim()); } catch { fail(422, 'URL tujuan tidak valid. Awali dengan https://'); }
  if (!['http:', 'https:'].includes(u.protocol)) fail(422, 'URL tujuan harus http:// atau https://');
  if (u.username || u.password) fail(422, 'URL tujuan tidak boleh berisi username/password.');
  if (u.href.length > 2048) fail(422, 'URL tujuan maksimal 2.048 karakter.');
  if (/^\/s\//.test(u.pathname) && /(^|\.)orva\.febro\.id$/i.test(u.hostname)) fail(422, 'URL tujuan tidak boleh short link ORVA lain.');
  return u.href;
}
const newCode = () => Array.from({ length: 7 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
const shortUrl = (req, code) => `${publicBaseUrl(req)}/s/${code}`;
const scopeSql = (s, values) => {
  if (recordScope(s, 'links.links') !== 'own') return '';
  values.push(s.user.id); return ` AND l.created_by = $${values.length}`;
};

/** Contract: create a short link for the session's organization. */
export async function createShortLink(s, b, db = pool) {
  const url = normalizeTarget(b.url ?? b.target_url);
  const alias = b.alias ? String(b.alias).trim() : '';
  if (alias && (!CODE_RE.test(alias) || RESERVED.has(alias.toLowerCase()))) fail(422, 'Alias 3–40 karakter: huruf, angka, - dan _.');
  let expires = null;
  if (b.days !== undefined && b.days !== null && b.days !== '') {
    const d = Number(b.days);
    if (!Number.isInteger(d) || d < 1 || d > 3650) fail(422, 'Masa aktif 1–3.650 hari, atau kosongkan untuk tanpa batas.');
    expires = new Date(Date.now() + d * 86400000);
  }
  const today = (await db.query(`SELECT count(*) AS n FROM links.links WHERE organization_id = $1 AND created_at > now() - interval '1 day'`, [s.organization.id])).rows[0].n;
  if (Number(today) >= DAILY_LIMIT) fail(429, `Batas ${DAILY_LIMIT} link per hari per organisasi tercapai.`);
  const title = text(b.title, { label: 'Judul', max: 160 });
  for (let attempt = 0; attempt < 6; attempt++) {
    const code = alias || newCode();
    const r = await db.query(`INSERT INTO links.links(organization_id, code, target_url, title, expires_at, created_by) VALUES ($1,$2,$3,$4,$5,$6)
                              ON CONFLICT DO NOTHING RETURNING id, code, target_url, title, expires_at, created_at`, [s.organization.id, code, url, title, expires, s.user.id]);
    if (r.rowCount) {
      await audit(null, s, { action: 'CREATE', resourceType: 'links.link', resourceId: r.rows[0].id, summary: `Created short link /s/${code}`, moduleKey: M });
      return r.rows[0];
    }
    if (alias) fail(409, `Alias ${alias} sudah dipakai. Pilih alias lain.`);
  }
  fail(500, 'Kode link tidak dapat dibuat. Coba lagi.');
}

async function listLinks(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id]; const where = ['l.organization_id = $1'];
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  if (q) { values.push(q); where.push(`(l.code ILIKE '%' || $${values.length} || '%' OR l.target_url ILIKE '%' || $${values.length} || '%' OR l.title ILIKE '%' || $${values.length} || '%')`); }
  const st = url.searchParams.get('status') || 'all';
  if (st === 'active') where.push(`l.status = 'active' AND (l.expires_at IS NULL OR l.expires_at > now())`);
  else if (st === 'expired') where.push(`l.expires_at <= now()`);
  else if (st === 'disabled') where.push(`l.status = 'disabled'`);
  const cond = where.join(' AND ') + scopeSql(s, values);
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM links.links l WHERE ${cond}`, values),
    pool.query(`SELECT l.*, u.full_name AS created_by_name, CASE WHEN l.status = 'disabled' THEN 'disabled' WHEN l.expires_at <= now() THEN 'expired' ELSE 'active' END AS state
                  FROM links.links l LEFT JOIN core.users u ON u.id = l.created_by WHERE ${cond} ORDER BY l.created_at DESC LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  const base = publicBaseUrl(req);
  return { data: rows.rows.map((r) => ({ ...r, short_url: `${base}/s/${r.code}` })), pagination: pagination(page, limit, Number(count.rows[0].n)) };
}
async function loadLink(s, id, db = pool) {
  const values = [requireUuid(id, 'Link'), s.organization.id];
  const r = await db.query(`SELECT l.*, CASE WHEN l.status = 'disabled' THEN 'disabled' WHEN l.expires_at <= now() THEN 'expired' ELSE 'active' END AS state FROM links.links l WHERE l.id = $1 AND l.organization_id = $2${scopeSql(s, values)}`, values);
  if (!r.rowCount) fail(404, 'Link tidak ditemukan.');
  return r.rows[0];
}
async function getLink(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const l = await loadLink(s, id);
  const days = (await pool.query(`SELECT to_char(g.day, 'YYYY-MM-DD') AS day, COALESCE(c.clicks, 0) AS clicks FROM generate_series(current_date - 29, current_date, interval '1 day') AS g(day)
                                   LEFT JOIN links.daily_clicks c ON c.link_id = $1 AND c.day = g.day::date ORDER BY g.day`, [l.id])).rows;
  return { data: { ...l, short_url: shortUrl(req, l.code), daily: days.map((d) => ({ day: d.day, clicks: Number(d.clicks) })) } };
}
async function createLink(req) {
  const s = await requirePermission(req, M, 'create');
  const l = await createShortLink(s, await readJson(req));
  return { status: 201, body: { data: { ...l, short_url: shortUrl(req, l.code) } } };
}
async function updateLink(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  const l = await loadLink(s, id);
  const target = b.url !== undefined ? normalizeTarget(b.url) : l.target_url;
  const title = b.title !== undefined ? text(b.title, { label: 'Judul', max: 160 }) : l.title;
  const status = b.status !== undefined ? oneOf(b.status, ['active', 'disabled'], 'Status') : l.status;
  let expires = l.expires_at;
  if (b.expires_at !== undefined) {
    if (b.expires_at === null || b.expires_at === '') expires = null;
    else { const d = new Date(b.expires_at); if (Number.isNaN(d.getTime())) fail(422, 'Tanggal berakhir tidak valid.'); expires = d; }
  }
  await pool.query(`UPDATE links.links SET target_url=$3, title=$4, status=$5, expires_at=$6, updated_at=now() WHERE id=$1 AND organization_id=$2`, [l.id, s.organization.id, target, title, status, expires]);
  await audit(null, s, { action: 'UPDATE', resourceType: 'links.link', resourceId: l.id, summary: `Updated short link /s/${l.code}${status !== l.status ? ` (${status})` : ''}`, moduleKey: M });
  return { data: { id: l.id } };
}
async function deleteLink(req, url, { id }) {
  const s = await requirePermission(req, M, 'delete');
  const l = await loadLink(s, id);
  await pool.query(`DELETE FROM links.links WHERE id = $1`, [l.id]);
  await audit(null, s, { action: 'DELETE', resourceType: 'links.link', resourceId: l.id, summary: `Deleted short link /s/${l.code}`, moduleKey: M });
  return { data: { id: l.id } };
}
async function linkQr(req, url, { id }, res) {
  const s = await requirePermission(req, M, 'read');
  const l = await loadLink(s, id);
  const format = url.searchParams.get('format') === 'svg' ? 'svg' : 'png';
  const out = await renderQr({ text: shortUrl(req, l.code), format, size: 512, level: 'M', margin: 2 });
  sendBinary(res, { ...out, filename: url.searchParams.get('download') === '1' ? `qr-${l.code}.${out.ext}` : null, inline: false });
}
async function overview(req) {
  const s = await requirePermission(req, M, 'read');
  const values = [s.organization.id]; const cond = scopeSql(s, values);
  const r = (await pool.query(`SELECT count(*) AS total, count(*) FILTER (WHERE l.status = 'active' AND (l.expires_at IS NULL OR l.expires_at > now())) AS active,
                                      COALESCE(sum(l.clicks), 0) AS clicks,
                                      (SELECT COALESCE(sum(c.clicks), 0) FROM links.daily_clicks c JOIN links.links x ON x.id = c.link_id WHERE x.organization_id = $1 AND c.day > current_date - 7) AS clicks_week
                                 FROM links.links l WHERE l.organization_id = $1${cond}`, values)).rows[0];
  return { data: { total: Number(r.total), active: Number(r.active), clicks: Number(r.clicks), clicks_week: Number(r.clicks_week) } };
}

const match = createRouter('/api/links', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM links.links LIMIT 1'); return { status: 'ok', module: key }; }],
  ['GET', '/overview', overview],
  ['GET', '/links', listLinks],
  ['POST', '/links', createLink],
  ['GET', '/links/:id', getLink],
  ['PATCH', '/links/:id', updateLink],
  ['DELETE', '/links/:id', deleteLink],
  ['GET', '/links/:id/qr', linkQr],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/links/')) return false;
  return dispatch(match, req, res, pathname, 'Short Links');
}

// ------------------------------------------------------------- public
export async function handlePublic(req, res, pathname) {
  const m = pathname.match(/^\/s\/([^/]+)\/?$/);
  if (!m) return false;
  if (!CODE_RE.test(m[1])) { messagePage(res, 404, { title: 'Link tidak ditemukan', message: 'Periksa kembali alamat short link Anda.', tone: 'warn' }); return true; }
  const r = await tx(async (client) => {
    const l = (await client.query(`SELECT id, target_url, status, expires_at FROM links.links WHERE lower(code) = lower($1)`, [m[1]])).rows[0];
    if (!l) return { status: 404 };
    if (l.status !== 'active' || (l.expires_at && l.expires_at <= new Date())) return { status: 410 };
    if (req.method === 'GET') {
      await client.query(`UPDATE links.links SET clicks = clicks + 1, last_clicked_at = now() WHERE id = $1`, [l.id]);
      await client.query(`INSERT INTO links.daily_clicks(link_id, day, clicks) VALUES ($1, (now() AT TIME ZONE 'Asia/Jakarta')::date, 1)
                          ON CONFLICT (link_id, day) DO UPDATE SET clicks = links.daily_clicks.clicks + 1`, [l.id]);
    }
    return { status: 302, url: l.target_url };
  });
  if (r.status === 302) { res.writeHead(302, { Location: r.url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' }); res.end(); return true; }
  if (r.status === 410) messagePage(res, 410, { title: 'Link sudah tidak aktif', message: 'Short link ini telah dinonaktifkan atau masa aktifnya berakhir.', tone: 'warn' });
  else messagePage(res, 404, { title: 'Link tidak ditemukan', message: 'Periksa kembali alamat short link Anda.', tone: 'warn' });
  return true;
}

export async function summary(s) {
  const r = (await pool.query(`SELECT count(*) FILTER (WHERE status = 'active' AND (expires_at IS NULL OR expires_at > now())) AS active, COALESCE(sum(clicks), 0) AS clicks FROM links.links WHERE organization_id = $1`, [s.organization.id])).rows[0];
  return { title: 'Short Links', kpis: [{ key: 'links', label: 'Short link aktif', value: Number(r.active), format: 'number', hint: `${Number(r.clicks)} klik total`, link: '/links' }] };
}

export async function search(s, q) {
  const { rows } = await pool.query(`SELECT id, code, title, target_url FROM links.links WHERE organization_id = $1 AND (code ILIKE '%' || $2 || '%' OR title ILIKE '%' || $2 || '%' OR target_url ILIKE '%' || $2 || '%') ORDER BY created_at DESC LIMIT 5`, [s.organization.id, q]);
  return rows.map((r) => ({ module_key: M, type: 'Short link', label: `/s/${r.code}`, hint: r.title || r.target_url, link: `/links/${r.id}` }));
}
