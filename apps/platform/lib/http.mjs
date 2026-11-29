// HTTP helpers shared by the platform and every module API.

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    if (details) this.details = details;
  }
}

export const fail = (status, message, details) => { throw new HttpError(status, message, details); };

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

export function sendJson(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

export async function readJson(req, limit = 262144) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) fail(413, 'Payload terlalu besar.');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'Body harus berupa objek JSON.');
    return value;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    fail(400, 'JSON tidak valid.');
  }
}

/** Reject state-changing requests coming from another origin (CSRF defence with SameSite cookies). */
export function assertSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;
  let host;
  try { host = new URL(origin).host; } catch { fail(403, 'Origin tidak valid.'); }
  const expected = req.headers['x-forwarded-host'] || req.headers.host;
  if (host !== expected) fail(403, 'Cross-origin request ditolak.');
}

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    try { out[key] = decodeURIComponent(part.slice(index + 1).trim()); } catch { /* ignore malformed */ }
  }
  return out;
}

/**
 * Tiny router: routes are [method, pattern, handler]. Pattern segments starting
 * with ':' are captured into params. Handler receives (ctx) and returns the
 * JSON body (status 200) or { status, body }.
 */
export function createRouter(prefix, routes) {
  const compiled = routes.map(([method, pattern, handler, options = {}]) => {
    const names = [];
    const source = pattern.replace(/:([a-z_]+)/g, (_, name) => { names.push(name); return '([^/]+)'; });
    return { method, regex: new RegExp('^' + prefix + source + '$'), names, handler, options };
  });
  return function match(method, pathname) {
    let allowed = false;
    for (const route of compiled) {
      const m = pathname.match(route.regex);
      if (!m) continue;
      allowed = true;
      if (route.method !== method) continue;
      const params = {};
      route.names.forEach((name, i) => { params[name] = decodeURIComponent(m[i + 1]); });
      return { route, params };
    }
    return allowed ? { methodNotAllowed: true } : null;
  };
}

/**
 * Dispatch a request through a router created with createRouter. Handlers get
 * (req, url, params) and return a JSON body, or { status, body } for non-200.
 */
// Access-policy hook (platform/lib/access.mjs): may throw, returns properties to mask.
let policyHook = null;
let maskHook = null;
export function setPolicyHook(fn, mask) { policyHook = fn; maskHook = mask; }

export async function dispatch(match, req, res, pathname, label) {
  const found = match(req.method, pathname);
  if (!found) { sendJson(res, 404, { error: 'Endpoint tidak ditemukan.' }); return true; }
  if (found.methodNotAllowed) { sendJson(res, 405, { error: 'Metode tidak diizinkan.' }); return true; }
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') assertSameOrigin(req);
    const url = new URL(req.url, 'http://orva.local');
    const masked = policyHook ? await policyHook(req, pathname) : null;
    const result = await found.route.handler(req, url, found.params, res);
    if (result === undefined) return true; // handler wrote the response itself
    if (masked?.size && result && typeof result === 'object') maskHook(result.body !== undefined && result.status ? result.body : result, masked);
    if (result && result.status && result.body !== undefined) sendJson(res, result.status, result.body);
    else sendJson(res, 200, result);
  } catch (error) {
    if (error instanceof HttpError) sendJson(res, error.status, { error: error.message, ...(error.details ? { details: error.details } : {}) });
    else if (error?.code === '23505') sendJson(res, 409, { error: 'Data dengan kunci yang sama sudah ada.' });
    else if (error?.code === '23514' || error?.code === '22P02') sendJson(res, 422, { error: 'Data tidak memenuhi aturan validasi.' });
    else { console.error(`${label} API error:`, error); sendJson(res, 500, { error: 'Terjadi kesalahan pada server.' }); }
  }
  return true;
}

// ---------- validation helpers ----------
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function requireUuid(value, label = 'ID') {
  if (!isUuid(value)) fail(422, `${label} tidak valid.`);
  return value;
}

export function text(value, { label, max = 255, required = false } = {}) {
  const v = value === undefined || value === null ? '' : String(value).trim();
  if (required && !v) fail(422, `${label} wajib diisi.`);
  if (v.length > max) fail(422, `${label} maksimal ${max} karakter.`);
  return v;
}

export function decimal(value, { label, min = 0, max = 1e15, required = false, places = 4 } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) fail(422, `${label} wajib diisi.`);
    return 0;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) fail(422, `${label} harus berupa angka.`);
  if (n < min || n > max) fail(422, `${label} harus di antara ${min} dan ${max}.`);
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

export function dateValue(value, { label, required = false } = {}) {
  if (!value) {
    if (required) fail(422, `${label} wajib diisi.`);
    return null;
  }
  const v = String(value);
  if (!DATE_RE.test(v) || Number.isNaN(Date.parse(v + 'T00:00:00Z'))) fail(422, `${label} harus berformat YYYY-MM-DD.`);
  return v;
}

export function oneOf(value, allowed, label) {
  if (!allowed.includes(value)) fail(422, `${label} tidak valid.`);
  return value;
}

export function pageParams(url, { defaultLimit = 25, maxLimit = 100 } = {}) {
  const limit = Math.min(maxLimit, Math.max(1, Number.parseInt(url.searchParams.get('limit') || defaultLimit, 10) || defaultLimit));
  const page = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1);
  return { limit, page, offset: (page - 1) * limit };
}

export const pagination = (page, limit, total) => ({ page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) });
