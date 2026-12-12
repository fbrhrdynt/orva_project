// ORVA Developer API: personal API keys and the public API /api/public/v1.
//
// Public API (CORS *, no cookies; see server.mjs):
//   GET  /api/public/v1/health
//   GET  /api/public/v1/uuid?count=1..50                 no key needed
//   GET  /api/public/v1/qr?text=…&format=png|svg&size=…  key with scope qr
//   POST /api/public/v1/links { url, alias?, days?, title? }   key with scope links (needs Short Links access)
//   GET  /api/public/v1/links                            key with scope links: the key owner's links
//   GET  /api/public/v1/verification/:id                 key with scope verification: document status
// A key acts as its owner inside its organization: the owner must still be an
// active member with access to the module behind the endpoint.
// Keys: "orva_" + 40 random characters; only a SHA-256 hash is stored.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { pool } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, text, HttpError, sendJson } from '../../../platform/lib/http.mjs';
import { requirePermission, requireSession, sessionFor, hasModule, can } from '../../../platform/lib/session.mjs';
import { audit } from '../../../platform/lib/audit.mjs';
import { qrOptions, renderQr, sendBinary } from '../../../platform/lib/qr.mjs';
import { publicBaseUrl, linkBaseUrl } from '../../../platform/lib/public-page.mjs';
import { createShortLink } from '../../mod-links/api/module.mjs';
import { publicStatus } from '../../mod-verification/api/module.mjs';

export const key = 'developer';
const M = key;
export const SCOPES = { qr: 'Buat QR code', links: 'Buat & lihat short link', verification: 'Cek status dokumen terverifikasi' };
const sha = (v) => createHash('sha256').update(v).digest('hex');

// ------------------------------------------------------------- keys UI
async function listKeys(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(
    `SELECT k.id, k.name, k.prefix, k.scopes, k.expires_at, k.last_used_at, k.revoked_at, k.created_at, u.full_name AS owner_name, k.user_id = $2 AS mine,
            COALESCE((SELECT sum(d.requests) FROM developer.daily_usage d WHERE d.key_id = k.id AND d.day > current_date - 30), 0) AS requests_30d
       FROM developer.api_keys k JOIN core.users u ON u.id = k.user_id
      WHERE k.organization_id = $1 AND ($3::boolean OR k.user_id = $2) ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC`, [s.organization.id, s.user.id, s.isOrgAdmin]);
  return { data: rows.map((r) => ({ ...r, requests_30d: Number(r.requests_30d), state: r.revoked_at ? 'revoked' : r.expires_at && r.expires_at < new Date() ? 'expired' : 'active' })), scopes: SCOPES };
}
async function createKey(req) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req);
  const name = text(b.name, { label: 'Nama API key', max: 80, required: true });
  const scopes = [...new Set(Array.isArray(b.scopes) ? b.scopes : [])];
  if (!scopes.length || scopes.some((x) => !SCOPES[x])) fail(422, 'Pilih minimal satu cakupan yang valid.');
  let expires = null;
  if (b.days) { const d = Number(b.days); if (!Number.isInteger(d) || d < 1 || d > 730) fail(422, 'Masa berlaku 1–730 hari.'); expires = new Date(Date.now() + d * 86400000); }
  const active = (await pool.query(`SELECT count(*) AS n FROM developer.api_keys WHERE user_id = $1 AND organization_id = $2 AND revoked_at IS NULL`, [s.user.id, s.organization.id])).rows[0].n;
  if (Number(active) >= 10) fail(422, 'Maksimal 10 API key aktif per pengguna. Cabut key yang tidak dipakai.');
  const token = `orva_${randomBytes(30).toString('base64url')}`;
  const r = await pool.query(`INSERT INTO developer.api_keys(organization_id, user_id, name, prefix, token_hash, scopes, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [s.organization.id, s.user.id, name, token.slice(0, 12), sha(token), scopes, expires]);
  await audit(null, s, { action: 'CREATE', resourceType: 'developer.api_key', resourceId: r.rows[0].id, summary: `Created API key ${name} (${scopes.join(', ')})`, moduleKey: M });
  return { status: 201, body: { data: { id: r.rows[0].id, token, notice: 'Simpan token ini sekarang. Token tidak ditampilkan lagi.' } } };
}
async function revokeKey(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const r = await pool.query(`UPDATE developer.api_keys SET revoked_at = now() WHERE id = $1 AND organization_id = $2 AND revoked_at IS NULL AND ($4::boolean OR user_id = $3) RETURNING name`,
    [requireUuid(id, 'API key'), s.organization.id, s.user.id, s.isOrgAdmin]);
  if (!r.rowCount) fail(404, 'API key tidak ditemukan atau sudah dicabut.');
  await audit(null, s, { action: 'UPDATE', resourceType: 'developer.api_key', resourceId: id, summary: `Revoked API key ${r.rows[0].name}`, moduleKey: M });
  return { data: { id } };
}
async function usage(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(`SELECT to_char(g.day, 'YYYY-MM-DD') AS day, COALESCE(sum(d.requests), 0) AS requests FROM generate_series(current_date - 29, current_date, interval '1 day') g(day)
                                       LEFT JOIN developer.daily_usage d ON d.day = g.day::date AND d.key_id IN (SELECT id FROM developer.api_keys WHERE organization_id = $1 AND ($3::boolean OR user_id = $2))
                                      GROUP BY g.day ORDER BY g.day`, [s.organization.id, s.user.id, s.isOrgAdmin]);
  return { data: rows.map((r) => ({ day: r.day, requests: Number(r.requests) })) };
}
function openapi(base) {
  const key = { ApiKey: [] };
  return {
    openapi: '3.0.3',
    info: { title: 'ORVA Public API', version: '1.0.0', description: 'API publik ORVA. Kirim API key sebagai header Authorization: Bearer orva_…' },
    servers: [{ url: `${base}/api/public/v1` }],
    components: { securitySchemes: { ApiKey: { type: 'http', scheme: 'bearer' } } },
    paths: {
      '/uuid': { get: { summary: 'UUID v4 acak', parameters: [{ name: 'count', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50 } }], responses: { 200: { description: '{ uuids: string[] }' } } } },
      '/qr': { get: { summary: 'Gambar QR (PNG/SVG)', security: [key], parameters: ['text', 'format', 'size', 'dark', 'light', 'level', 'margin'].map((n) => ({ name: n, in: 'query', required: n === 'text', schema: { type: 'string' } })), responses: { 200: { description: 'image/png atau image/svg+xml' } } } },
      '/links': {
        get: { summary: 'Short link milik pemilik key', security: [key], responses: { 200: { description: '{ data: Link[] }' } } },
        post: { summary: 'Buat short link', security: [key], requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['url'], properties: { url: { type: 'string' }, alias: { type: 'string' }, days: { type: 'integer' }, title: { type: 'string' } } } } } }, responses: { 201: { description: '{ data: { code, short_url, target_url, expires_at } }' } } },
      },
      '/verification/{id}': { get: { summary: 'Status dokumen terverifikasi', security: [key], parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { 200: { description: '{ data: { number, title, status, issued_at, valid_until, sha256 } }' } } } },
    },
  };
}

const match = createRouter('/api/developer', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM developer.api_keys LIMIT 1'); return { status: 'ok', module: key }; }],
  ['GET', '/keys', listKeys],
  ['POST', '/keys', createKey],
  ['POST', '/keys/:id/revoke', revokeKey],
  ['GET', '/usage', usage],
  ['GET', '/openapi.json', async (req) => { await requireSession(req); return openapi(publicBaseUrl(req)); }],
]);

// ------------------------------------------------------------ public API
const hits = new Map();
function rateLimit(id, limit, windowMs = 60000) {
  const now = Date.now(); const list = (hits.get(id) || []).filter((t) => now - t < windowMs);
  if (list.length >= limit) fail(429, 'Terlalu banyak permintaan. Coba lagi sebentar lagi.');
  list.push(now); hits.set(id, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
}
const ip = (req) => String(req.headers['x-real-ip'] || req.socket.remoteAddress || '');
/** Authenticate the Bearer key; returns { key, session } with the owner's current access. */
async function keyAuth(req, scope, moduleKey) {
  const m = /^Bearer\s+(orva_[A-Za-z0-9_-]{30,80})$/.exec(String(req.headers.authorization || ''));
  if (!m) fail(401, 'API key diperlukan: Authorization: Bearer orva_…');
  const k = (await pool.query(`SELECT * FROM developer.api_keys WHERE token_hash = $1`, [sha(m[1])])).rows[0];
  if (!k || k.revoked_at || (k.expires_at && k.expires_at < new Date())) fail(401, 'API key tidak valid, dicabut atau kedaluwarsa.');
  if (!k.scopes.includes(scope)) fail(403, `API key ini tidak memiliki cakupan "${scope}".`);
  rateLimit(`key:${k.id}`, 120);
  const s = await sessionFor(k.user_id, k.organization_id);
  if (!s) fail(403, 'Pemilik API key tidak lagi aktif di organisasi ini.');
  if (!hasModule(s, M) || (moduleKey && !hasModule(s, moduleKey))) fail(403, 'Pemilik API key tidak punya akses ke modul ini.');
  await pool.query(`UPDATE developer.api_keys SET last_used_at = now() WHERE id = $1`, [k.id]);
  await pool.query(`INSERT INTO developer.daily_usage(key_id, day, requests) VALUES ($1, current_date, 1) ON CONFLICT (key_id, day) DO UPDATE SET requests = developer.daily_usage.requests + 1`, [k.id]);
  return { key: k, session: s };
}
async function publicApi(req, res, pathname, url) {
  const p = pathname.slice('/api/public/v1'.length) || '/';
  if (req.method === 'GET' && p === '/health') return sendJson(res, 200, { status: 'ok', api: 'orva-public', version: 1 });
  if (req.method === 'GET' && p === '/uuid') {
    rateLimit(`ip:${ip(req)}:uuid`, 120);
    const n = Math.min(50, Math.max(1, Number(url.searchParams.get('count') || 1) || 1));
    return sendJson(res, 200, { uuids: Array.from({ length: n }, () => randomUUID()) });
  }
  if (req.method === 'GET' && p === '/qr') {
    await keyAuth(req, 'qr', null);
    const out = await renderQr(qrOptions(url.searchParams));
    return sendBinary(res, { ...out, cors: true });
  }
  if (p === '/links' && req.method === 'POST') {
    const { session } = await keyAuth(req, 'links', 'links');
    if (!can(session, 'links', 'create')) fail(403, 'Pemilik API key tidak boleh membuat short link.');
    const l = await createShortLink(session, await readJson(req, 8000));
    return sendJson(res, 201, { data: { code: l.code, short_url: `${linkBaseUrl(req)}/s/${l.code}`, target_url: l.target_url, title: l.title, expires_at: l.expires_at } });
  }
  if (p === '/links' && req.method === 'GET') {
    const { session } = await keyAuth(req, 'links', 'links');
    const { rows } = await pool.query(`SELECT code, target_url, title, status, expires_at, clicks, created_at FROM links.links WHERE organization_id = $1 AND created_by = $2 ORDER BY created_at DESC LIMIT 200`, [session.organization.id, session.user.id]);
    const base = linkBaseUrl(req);
    return sendJson(res, 200, { data: rows.map((r) => ({ ...r, short_url: `${base}/s/${r.code}` })) });
  }
  const v = p.match(/^\/verification\/([^/]+)$/);
  if (v && req.method === 'GET') {
    const { session } = await keyAuth(req, 'verification', 'verification');
    const d = await publicStatus(v[1], session.organization.id);
    if (!d) fail(404, 'Dokumen tidak ditemukan.');
    return sendJson(res, 200, { data: d });
  }
  fail(404, 'Endpoint API tidak ditemukan. Lihat dokumentasi di menu Developer API.');
}

export async function handleApi(req, res, pathname) {
  if (pathname.startsWith('/api/public/v1')) {
    try { await publicApi(req, res, pathname, new URL(req.url, 'http://orva.local')); }
    catch (e) {
      if (e instanceof HttpError) sendJson(res, e.status, { error: e.message });
      else { console.error('Public API error:', e); sendJson(res, 500, { error: 'Terjadi kesalahan pada server.' }); }
    }
    return true;
  }
  if (!pathname.startsWith('/api/developer/')) return false;
  return dispatch(match, req, res, pathname, 'Developer API');
}

export async function summary(s) {
  const r = (await pool.query(`SELECT count(*) FILTER (WHERE revoked_at IS NULL) AS active, COALESCE((SELECT sum(d.requests) FROM developer.daily_usage d JOIN developer.api_keys k ON k.id = d.key_id WHERE k.organization_id = $1 AND d.day > current_date - 7), 0) AS week
                                 FROM developer.api_keys WHERE organization_id = $1`, [s.organization.id])).rows[0];
  return { title: 'Developer API', kpis: [{ key: 'keys', label: 'API key aktif', value: Number(r.active), format: 'number', hint: `${Number(r.week)} request 7 hari`, link: '/developer' }] };
}
