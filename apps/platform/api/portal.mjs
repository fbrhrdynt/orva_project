// ORVA portal: Google sign-in for everyone, and Corporate ERP demo requests.
//
// Google sign-in (env GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET; redirect URI
// <ORVA_PUBLIC_URL>/api/auth/google/callback):
//   GET /api/auth/google/status       { enabled }
//   GET /api/auth/google/start?next=  → Google (state, nonce, PKCE in a signed cookie)
//   GET /api/auth/google/callback     → session, redirect to next or /
// A Google account maps to an ORVA user through core.user_identities; an
// existing user with the same (Google-verified) email is linked. New people
// join the portal organization (platform setting portal_organization_id) as
// "guest" with the security role and access group "Pengguna Google": the
// tools of the LogiSource workspace (Utilities, Short Links, Snippets,
// Developer API, Lab & Docs) and the external apps. They never see Settings
// Center or Connected Apps.
//
// Demo requests (portal users ask to try Corporate ERP; the owner decides):
//   GET/POST /api/console/demo-request, POST /api/console/demo-request/cancel
//   GET  /api/admin/demo-requests?status=          (platform owner)
//   POST /api/admin/demo-requests/:id/approve      { organization_id?, days?, note? }
//   POST /api/admin/demo-requests/:id/reject       { note }
//   GET/PUT /api/admin/portal-settings             { portal_organization_id, demo_organization_id, demo_days }
// Approval grants a membership in the demo organization (default Orva
// Company) that ends after N days, with the role and access group "Demo ERP".
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { pool, tx } from '../lib/db.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, isUuid, text, oneOf, HttpError } from '../lib/http.mjs';
import { requireSession, issueToken, sessionClaims, getSession, SESSION_COOKIE, SESSION_TTL_SECONDS } from '../lib/session.mjs';
import { publicBaseUrl } from '../lib/public-page.mjs';

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const COOKIE = 'orva_google';
export const PORTAL_MODULES = ['utilities', 'links', 'snippets', 'developer', 'lab'];
const PORTAL_PERMS = ['utilities.read', 'links.read', 'links.create', 'links.update', 'links.delete', 'snippets.read', 'snippets.create', 'snippets.update', 'snippets.delete',
  'developer.read', 'developer.create', 'developer.update', 'lab.read'];
const DEMO_EXCLUDE = new Set(['connected', 'migration', 'developer']);
const DEMO_ACTIONS = ['read', 'create', 'update', 'export'];
export const googleEnabled = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const b64 = (buf) => Buffer.from(buf).toString('base64url');
const secret = () => process.env.ORVA_AUTH_SECRET;
const sign = (v) => createHmac('sha256', secret()).update(v).digest('base64url');

// -------------------------------------------------------------- settings
export async function getSetting(key, db = pool) {
  return (await db.query(`SELECT value FROM core.platform_settings WHERE key = $1`, [key])).rows[0]?.value ?? null;
}
async function setSetting(key, value, db = pool) {
  await db.query(`INSERT INTO core.platform_settings(key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(value)]);
}
async function portalOrgId(db = pool) {
  const id = await getSetting('portal_organization_id', db);
  if (isUuid(id) && (await db.query(`SELECT 1 FROM core.organizations WHERE id = $1 AND status = 'active'`, [id])).rowCount) return id;
  return null;
}

// --------------------------------------------------------- portal access
async function ensureRole(db, orgId, code, name, description, perms, scopes = {}) {
  let id = (await db.query(`SELECT id FROM core.security_roles WHERE organization_id = $1 AND code = $2`, [orgId, code])).rows[0]?.id;
  if (id) return id;
  id = (await db.query(`INSERT INTO core.security_roles(organization_id, name, code, description, is_system) VALUES ($1,$2,$3,$4,true) RETURNING id`, [orgId, name, code, description])).rows[0].id;
  for (const p of perms) await db.query(`INSERT INTO core.role_permissions(role_id, permission_key) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [id, p]);
  for (const [resource, scope] of Object.entries(scopes)) await db.query(`INSERT INTO core.role_record_scopes(role_id, resource_key, scope_type) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [id, resource, scope]);
  return id;
}
async function ensureGroup(db, orgId, name, description, modules) {
  let id = (await db.query(`SELECT id FROM core.access_groups WHERE organization_id = $1 AND name = $2`, [orgId, name])).rows[0]?.id;
  if (!id) {
    id = (await db.query(`INSERT INTO core.access_groups(organization_id, name, description) VALUES ($1,$2,$3) RETURNING id`, [orgId, name, description])).rows[0].id;
    for (const m of modules) await db.query(`INSERT INTO core.access_group_modules(group_id, module_key) SELECT $1, $2::varchar WHERE EXISTS (SELECT 1 FROM core.modules WHERE module_key = $2::varchar) ON CONFLICT DO NOTHING`, [id, m]);
  }
  return id;
}
/** Make a user a portal member ("guest") of the portal organization. */
export async function joinPortal(db, orgId, userId) {
  const roleId = await ensureRole(db, orgId, 'google_user', 'Pengguna Google', 'Pengguna yang masuk dengan Google: tools dan aplikasi eksternal workspace LogiSource. Dibuat otomatis.', PORTAL_PERMS, { 'links.links': 'own' });
  const groupId = await ensureGroup(db, orgId, 'Pengguna Google', 'Diberikan otomatis kepada setiap pengguna yang masuk dengan Google. Ubah daftar project di sini untuk semua pengguna Google sekaligus.', PORTAL_MODULES);
  await db.query(`INSERT INTO core.memberships(user_id, organization_id, role, role_id) VALUES ($1,$2,'guest',$3) ON CONFLICT (user_id, organization_id) DO NOTHING`, [userId, orgId, roleId]);
  await db.query(`INSERT INTO core.access_group_members(group_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [groupId, userId]);
}

// ---------------------------------------------------------- Google flow
function readFlow(req) {
  const raw = String(req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || '';
  const [data, sig] = raw.split('.');
  if (!data || !sig) return null;
  const a = Buffer.from(sign(data)); const b = Buffer.from(sig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try { const f = JSON.parse(Buffer.from(data, 'base64url').toString()); return f.exp > Date.now() ? f : null; } catch { return null; }
}
const flowCookie = (req, value, maxAge) => `${COOKIE}=${value}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${publicBaseUrl(req).startsWith('https') ? '; Secure' : ''}`;
const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)[^\s]*$/.test(n) && !n.startsWith('/login') ? n.slice(0, 300) : '/');
const redirect = (res, location, cookie) => { res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...(cookie ? { 'Set-Cookie': cookie } : {}) }); res.end(); };

function startGoogle(req, res, url) {
  if (!googleEnabled()) return redirect(res, '/login?error=google_disabled');
  const flow = { state: b64(randomBytes(24)), nonce: b64(randomBytes(24)), verifier: b64(randomBytes(48)), next: safeNext(url.searchParams.get('next')), exp: Date.now() + 10 * 60000 };
  const data = Buffer.from(JSON.stringify(flow)).toString('base64url');
  const q = new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: `${publicBaseUrl(req)}/api/auth/google/callback`, response_type: 'code', scope: 'openid email profile',
    state: flow.state, nonce: flow.nonce, code_challenge: createHash('sha256').update(flow.verifier).digest('base64url'), code_challenge_method: 'S256', prompt: 'select_account' });
  redirect(res, `${GOOGLE_AUTH}?${q}`, flowCookie(req, `${data}.${sign(data)}`, 600));
}

/** Verified Google identity for an authorization code (token endpoint over TLS + claim checks). */
export async function exchangeGoogleCode(code, flow, redirectUri, fetchImpl = fetch) {
  const r = await fetchImpl(GOOGLE_TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({ code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: flow.verifier }) });
  if (!r.ok) throw new Error(`token exchange ${r.status}`);
  const t = await r.json();
  const parts = String(t.id_token || '').split('.');
  if (parts.length !== 3) throw new Error('missing id_token');
  const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  // The ID token comes straight from Google's token endpoint over TLS (OIDC Core 3.1.3.7 #6), so its claims are checked, not its signature.
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(p.iss)) throw new Error('issuer');
  if (p.aud !== process.env.GOOGLE_CLIENT_ID || (p.azp && p.azp !== process.env.GOOGLE_CLIENT_ID)) throw new Error('audience');
  if (!p.exp || p.exp * 1000 < Date.now() - 60000) throw new Error('expired');
  if (p.nonce !== flow.nonce) throw new Error('nonce');
  if (p.email_verified !== true && p.email_verified !== 'true') throw new Error('email not verified');
  if (!p.sub || !p.email) throw new Error('claims');
  return { sub: String(p.sub), email: String(p.email).toLowerCase(), name: String(p.name || p.email.split('@')[0]).slice(0, 160) };
}

/** Find, link or create the ORVA user for a Google identity; returns { user, organizationId, role, created }. */
export async function resolveGoogleUser(identity) {
  return tx(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [identity.email]);
    let user = (await client.query(`SELECT u.* FROM core.user_identities i JOIN core.users u ON u.id = i.user_id WHERE i.provider = 'google' AND i.subject = $1`, [identity.sub])).rows[0];
    let created = false;
    if (!user) {
      user = (await client.query(`SELECT * FROM core.users WHERE email = $1`, [identity.email])).rows[0];
      if (!user) {
        user = (await client.query(`INSERT INTO core.users(email, full_name, password_hash) VALUES ($1,$2,'!google') RETURNING *`, [identity.email, identity.name])).rows[0];
        created = true;
      }
      await client.query(`INSERT INTO core.user_identities(provider, subject, user_id, email) VALUES ('google',$1,$2,$3) ON CONFLICT (provider, subject) DO NOTHING`, [identity.sub, user.id, identity.email]);
    }
    if (user.status !== 'active') throw new HttpError(403, 'Akun ini dinonaktifkan.');
    await client.query(`UPDATE core.user_identities SET last_login_at = now(), email = $2 WHERE provider = 'google' AND subject = $1`, [identity.sub, identity.email]);
    const memberships = async () => (await client.query(
      `SELECT m.organization_id, m.role FROM core.memberships m JOIN core.organizations o ON o.id = m.organization_id AND o.status = 'active'
        WHERE m.user_id = $1 AND m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > now())
        ORDER BY (m.organization_id = $2) DESC NULLS LAST, m.created_at`, [user.id, user.last_organization_id])).rows;
    let ms = await memberships();
    if (!ms.length && user.is_platform_owner) {
      // An invited owner (scripts/owner-invite.mjs) signing up with Google joins the invite's organization as owner.
      const home = (await client.query(`SELECT organization_id FROM core.owner_invites WHERE email = $1`, [user.email])).rows[0]?.organization_id || (await portalOrgId(client));
      if (home) await client.query(`INSERT INTO core.memberships(user_id, organization_id, role) VALUES ($1,$2,'platform_owner') ON CONFLICT (user_id, organization_id) DO NOTHING`, [user.id, home]);
      ms = await memberships();
    }
    if (!ms.length) {
      const portal = await portalOrgId(client);
      if (!portal) throw new HttpError(503, 'Pendaftaran dengan Google belum dibuka.');
      await joinPortal(client, portal, user.id);
      ms = await memberships();
    }
    const m = ms[0];
    await client.query(`UPDATE core.users SET last_login_at = now(), last_organization_id = $2 WHERE id = $1`, [user.id, m.organization_id]);
    await client.query(`INSERT INTO core.admin_audit_events(organization_id, actor_id, action, resource_type, resource_id, summary, module_key) VALUES ($1,$2::uuid,'LOGIN','session',$2::uuid,$3,'console')`,
      [m.organization_id, user.id, created ? 'Signed up with Google' : 'Signed in with Google']);
    return { user, organizationId: m.organization_id, role: m.role, created };
  });
}

async function googleCallback(req, res, url) {
  const flow = readFlow(req);
  const clear = flowCookie(req, '', 0);
  try {
    if (!googleEnabled()) throw new Error('disabled');
    if (!flow || url.searchParams.get('state') !== flow.state || url.searchParams.get('error') || !url.searchParams.get('code')) throw new Error('state');
    const identity = await exchangeGoogleCode(url.searchParams.get('code'), flow, `${publicBaseUrl(req)}/api/auth/google/callback`);
    const r = await resolveGoogleUser(identity);
    const token = issueToken(sessionClaims(r.user, r.organizationId, r.role));
    res.writeHead(302, { Location: r.created ? '/?welcome=1' : flow.next, 'Cache-Control': 'no-store',
      'Set-Cookie': [clear, `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`] });
    res.end();
  } catch (e) {
    console.error('Google sign-in failed:', e.message);
    const code = e instanceof HttpError && e.status === 503 ? 'google_closed' : e instanceof HttpError && e.status === 403 ? 'google_disabled_account' : 'google';
    redirect(res, `/login?error=${code}`, clear);
  }
}

// ---------------------------------------------------------- demo requests
async function latestRequest(userId) {
  const r = (await pool.query(`SELECT d.*, o.name AS demo_organization FROM core.demo_requests d LEFT JOIN core.organizations o ON o.id = d.demo_organization_id WHERE d.user_id = $1 ORDER BY d.created_at DESC LIMIT 1`, [userId])).rows[0];
  if (r && r.status === 'approved' && r.expires_at && r.expires_at < new Date()) r.status = 'expired';
  return r || null;
}
export async function demoRequestFor(userId) { return latestRequest(userId); }
async function getDemoRequest(req) { const s = await requireSession(req); return { data: await latestRequest(s.user.id) }; }
async function createDemoRequest(req) {
  const s = await requireSession(req);
  const b = await readJson(req, 8000);
  const v = {
    company: text(b.company, { label: 'Nama perusahaan', max: 160, required: true }), job_title: text(b.job_title, { label: 'Jabatan', max: 120 }),
    phone: text(b.phone, { label: 'Nomor WhatsApp/telepon', max: 40 }), company_size: oneOf(b.company_size || '', ['', '1-10', '11-50', '51-200', '201-1000', '1000+'], 'Ukuran perusahaan'),
    needs: text(b.needs, { label: 'Kebutuhan', max: 2000 }),
  };
  if (v.phone && !/^[+\d][\d\s-]{6,39}$/.test(v.phone)) fail(422, 'Nomor telepon tidak valid.');
  const cur = await latestRequest(s.user.id);
  if (cur?.status === 'pending') fail(409, 'Permintaan demo Anda masih menunggu persetujuan.');
  if (cur?.status === 'approved') fail(409, 'Demo Anda masih aktif.');
  const id = await tx(async (client) => {
    const r = await client.query(`INSERT INTO core.demo_requests(user_id, company, job_title, phone, company_size, needs) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [s.user.id, v.company, v.job_title, v.phone, v.company_size, v.needs]);
    // Tell every platform owner (in their current organization).
    const owners = (await client.query(`SELECT u.id, COALESCE(u.last_organization_id, (SELECT organization_id FROM core.memberships WHERE user_id = u.id ORDER BY created_at LIMIT 1)) AS org FROM core.users u WHERE u.is_platform_owner AND u.status = 'active'`)).rows;
    for (const o of owners.filter((x) => x.org)) {
      await client.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1,$2,'console',$3,$4,'/admin#demo')`,
        [o.org, o.id, `Permintaan demo ERP: ${v.company}`, `${s.user.full_name} (${s.user.email}) meminta demo Corporate ERP.${v.needs ? ` Kebutuhan: ${v.needs.slice(0, 300)}` : ''}`]);
    }
    return r.rows[0].id;
  });
  return { status: 201, body: { data: { id } } };
}
async function cancelDemoRequest(req) {
  const s = await requireSession(req);
  const r = await pool.query(`UPDATE core.demo_requests SET status = 'cancelled', decided_at = now() WHERE user_id = $1 AND status = 'pending' RETURNING id`, [s.user.id]);
  if (!r.rowCount) fail(404, 'Tidak ada permintaan yang menunggu.');
  return { data: { id: r.rows[0].id } };
}

async function requireOwner(req) {
  const s = await requireSession(req);
  if (!s.user.is_platform_owner) fail(403, 'Hanya ORVA Owner.');
  return s;
}
async function listDemoRequests(req, url) {
  await requireOwner(req);
  const st = url.searchParams.get('status');
  const { rows } = await pool.query(
    `SELECT d.*, u.full_name, u.email, o.name AS demo_organization, du.full_name AS decided_by_name,
            CASE WHEN d.status = 'approved' AND d.expires_at < now() THEN 'expired' ELSE d.status END AS state
       FROM core.demo_requests d JOIN core.users u ON u.id = d.user_id LEFT JOIN core.organizations o ON o.id = d.demo_organization_id LEFT JOIN core.users du ON du.id = d.decided_by
      WHERE ($1::text IS NULL OR $1 = '' OR d.status = $1) ORDER BY (d.status = 'pending') DESC, d.created_at DESC LIMIT 300`, [st || null]);
  const orgs = (await pool.query(`SELECT id, name, slug FROM core.organizations WHERE status = 'active' ORDER BY name`)).rows;
  return { data: rows, organizations: orgs, settings: await portalSettingsValue() };
}
async function portalSettingsValue() {
  return { portal_organization_id: await getSetting('portal_organization_id'), demo_organization_id: await getSetting('demo_organization_id'), demo_days: Number(await getSetting('demo_days')) || 14, google_enabled: googleEnabled() };
}
async function approveDemo(req, url, { id }) {
  const s = await requireOwner(req);
  const b = await readJson(req);
  const days = Number(b.days || (await getSetting('demo_days')) || 14);
  if (!Number.isInteger(days) || days < 1 || days > 365) fail(422, 'Lama demo 1–365 hari.');
  return tx(async (client) => {
    const d = (await client.query(`SELECT * FROM core.demo_requests WHERE id = $1 FOR UPDATE`, [requireUuid(id, 'Permintaan')])).rows[0];
    if (!d) fail(404, 'Permintaan tidak ditemukan.');
    if (d.status !== 'pending') fail(409, 'Permintaan ini sudah diputuskan.');
    let org = b.organization_id || (await getSetting('demo_organization_id', client));
    if (!isUuid(org)) org = (await client.query(`SELECT id FROM core.organizations WHERE slug = 'orva-company'`)).rows[0]?.id;
    if (!isUuid(org) || !(await client.query(`SELECT 1 FROM core.organizations WHERE id = $1 AND status = 'active'`, [org])).rowCount) fail(422, 'Pilih organisasi demo.');
    const mods = (await client.query(`SELECT om.module_key FROM core.organization_modules om JOIN core.modules m ON m.module_key = om.module_key WHERE om.organization_id = $1 AND om.enabled AND m.workspace_key = 'corporate-erp'`, [org])).rows.map((r) => r.module_key).filter((k) => !DEMO_EXCLUDE.has(k));
    const roleId = await ensureRole(client, org, 'demo_erp', 'Demo ERP', 'Akses coba Corporate ERP untuk calon pengguna (lihat, buat, ubah, export). Dibuat otomatis.', mods.flatMap((m) => DEMO_ACTIONS.map((a) => `${m}.${a}`)));
    const groupId = await ensureGroup(client, org, 'Demo ERP', 'Diberikan otomatis kepada pengguna demo yang disetujui.', mods);
    const expires = new Date(Date.now() + days * 86400000);
    const existing = (await client.query(`SELECT role FROM core.memberships WHERE user_id = $1 AND organization_id = $2`, [d.user_id, org])).rows[0];
    if (existing && existing.role !== 'member') fail(409, 'Pengguna ini sudah anggota organisasi tersebut dengan peran lain.');
    await client.query(`INSERT INTO core.memberships(user_id, organization_id, role, role_id, expires_at) VALUES ($1,$2,'member',$3,$4)
                        ON CONFLICT (user_id, organization_id) DO UPDATE SET role_id = EXCLUDED.role_id, expires_at = EXCLUDED.expires_at, status = 'active'`, [d.user_id, org, roleId, expires]);
    await client.query(`INSERT INTO core.access_group_members(group_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [groupId, d.user_id]);
    await client.query(`UPDATE core.demo_requests SET status = 'approved', demo_organization_id = $2, expires_at = $3, decided_by = $4, decided_at = now(), decision_note = $5 WHERE id = $1`,
      [d.id, org, expires, s.user.id, text(b.note, { label: 'Catatan', max: 500 })]);
    const home = (await client.query(`SELECT organization_id FROM core.memberships WHERE user_id = $1 AND organization_id <> $2 ORDER BY created_at LIMIT 1`, [d.user_id, org])).rows[0]?.organization_id || org;
    await client.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1,$2,'console',$3,$4,'/')`,
      [home, d.user_id, 'Demo Corporate ERP disetujui', `Demo Anda aktif sampai ${expires.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })}. Buka dari Main Dashboard atau menu profil → Organisasi.`]);
    await client.query(`INSERT INTO core.admin_audit_events(organization_id, actor_id, action, resource_type, resource_id, summary) VALUES ($1,$2,'APPROVE','demo_request',$3,$4)`, [org, s.user.id, d.id, `Approved ERP demo for ${d.company} (${days} days)`]);
    return { data: { id: d.id, organization_id: org, expires_at: expires } };
  });
}
async function rejectDemo(req, url, { id }) {
  const s = await requireOwner(req);
  const b = await readJson(req);
  const note = text(b.note, { label: 'Alasan', max: 500 });
  return tx(async (client) => {
    const d = (await client.query(`UPDATE core.demo_requests SET status = 'rejected', decided_by = $2, decided_at = now(), decision_note = $3 WHERE id = $1 AND status = 'pending' RETURNING *`, [requireUuid(id, 'Permintaan'), s.user.id, note])).rows[0];
    if (!d) fail(409, 'Permintaan tidak ditemukan atau sudah diputuskan.');
    const home = (await client.query(`SELECT organization_id FROM core.memberships WHERE user_id = $1 ORDER BY created_at LIMIT 1`, [d.user_id])).rows[0]?.organization_id;
    if (home) await client.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1,$2,'console','Permintaan demo ERP belum disetujui',$3,'/')`, [home, d.user_id, note || 'Hubungi kami untuk informasi lebih lanjut.']);
    return { data: { id: d.id } };
  });
}
async function endDemo(req, url, { id }) {
  await requireOwner(req);
  return tx(async (client) => {
    const d = (await client.query(`SELECT * FROM core.demo_requests WHERE id = $1 AND status = 'approved' FOR UPDATE`, [requireUuid(id, 'Permintaan')])).rows[0];
    if (!d) fail(404, 'Demo aktif tidak ditemukan.');
    await client.query(`UPDATE core.memberships SET expires_at = now() WHERE user_id = $1 AND organization_id = $2 AND role = 'member'`, [d.user_id, d.demo_organization_id]);
    await client.query(`UPDATE core.demo_requests SET expires_at = now() WHERE id = $1`, [d.id]);
    return { data: { id: d.id } };
  });
}
async function getPortalSettings(req) { await requireOwner(req); return { data: await portalSettingsValue() }; }
async function savePortalSettings(req) {
  await requireOwner(req);
  const b = await readJson(req);
  for (const k of ['portal_organization_id', 'demo_organization_id']) {
    if (b[k] === undefined) continue;
    if (b[k] !== null && (!isUuid(b[k]) || !(await pool.query(`SELECT 1 FROM core.organizations WHERE id = $1`, [b[k]])).rowCount)) fail(422, 'Organisasi tidak valid.');
    await setSetting(k, b[k]);
  }
  if (b.demo_days !== undefined) { const n = Number(b.demo_days); if (!Number.isInteger(n) || n < 1 || n > 365) fail(422, 'Lama demo 1–365 hari.'); await setSetting('demo_days', n); }
  return { data: await portalSettingsValue() };
}

const consoleRoutes = createRouter('/api/console', [
  ['GET', '/demo-request', getDemoRequest],
  ['POST', '/demo-request', createDemoRequest],
  ['POST', '/demo-request/cancel', cancelDemoRequest],
]);
const adminRoutes = createRouter('/api/admin', [
  ['GET', '/demo-requests', listDemoRequests],
  ['POST', '/demo-requests/:id/approve', approveDemo],
  ['POST', '/demo-requests/:id/reject', rejectDemo],
  ['POST', '/demo-requests/:id/end', endDemo],
  ['GET', '/portal-settings', getPortalSettings],
  ['PUT', '/portal-settings', savePortalSettings],
]);

export async function handlePortalApi(req, res, pathname) {
  if (pathname.startsWith('/api/auth/google/')) {
    const url = new URL(req.url, 'http://orva.local');
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return true; }
    if (pathname === '/api/auth/google/status') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ enabled: googleEnabled() })); return true; }
    if (pathname === '/api/auth/google/start') { startGoogle(req, res, url); return true; }
    if (pathname === '/api/auth/google/callback') { await googleCallback(req, res, url); return true; }
    return false;
  }
  if (/^\/api\/console\/demo-request(\/cancel)?$/.test(pathname)) return dispatch(consoleRoutes, req, res, pathname, 'Demo request');
  if (/^\/api\/admin\/(demo-requests(\/[^/]+\/(approve|reject|end))?|portal-settings)$/.test(pathname)) return dispatch(adminRoutes, req, res, pathname, 'Portal admin');
  return false;
}
export { getSession };
