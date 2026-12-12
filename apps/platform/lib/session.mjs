// Identity, session tokens and authorization for every ORVA request.
//
// Access model (server-side; hiding a menu is never enough):
//   1. The session token names a user and the *active* organization.
//   2. A module is usable only when it is available in the registry AND enabled
//      for the active organization (subscription entitlement).
//   3. Inside an enabled module:
//        - platform owner / organization admin: every action;
//        - members need a user_module_access grant or an access group that
//          includes the module (and its workspace enabled for the org), then
//          * with a security role: actions listed in its permissions
//            ("<module>.<action>" or "<module>.*");
//          * without a role: read, create and update only.
import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { pool } from './db.mjs';
import { fail, parseCookies } from './http.mjs';

const scrypt = promisify(scryptCb);
export const SESSION_COOKIE = 'orva_session';
export const SESSION_TTL_SECONDS = 8 * 60 * 60;
const ADMIN_ROLES = new Set(['admin', 'owner', 'platform_owner']);
const DEFAULT_MEMBER_ACTIONS = new Set(['read', 'create', 'update']);

function secret() {
  const value = process.env.ORVA_AUTH_SECRET;
  if (!value || value.length < 32) throw new Error('ORVA_AUTH_SECRET is not configured (min 32 chars)');
  return value;
}

// ---------- passwords ----------
export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const key = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$16384$8$1$${salt}$${Buffer.from(key).toString('hex')}`;
}

export async function verifyPassword(password, encoded) {
  const [kind, n, r, p, salt, hash] = String(encoded || '').split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const key = await scrypt(password, salt, 64, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------- tokens (HS256 JWT, compatible with the earlier ORVA format) ----------
export function issueToken(claims) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ ...claims, iat: now, exp: now + SESSION_TTL_SECONDS, iss: 'orva' })).toString('base64url');
  const signature = createHmac('sha256', secret()).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

export function verifyToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed token');
  const [h, p, s] = parts;
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  if (header.alg !== 'HS256' || header.typ !== 'JWT') throw new Error('Unsupported token');
  const expected = createHmac('sha256', secret()).update(`${h}.${p}`).digest();
  const actual = Buffer.from(s, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error('Bad signature');
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(claims.exp) || claims.exp <= now) throw new Error('Expired');
  if (typeof claims.sub !== 'string' || typeof claims.organization_id !== 'string') throw new Error('Incomplete claims');
  return claims;
}

export function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`);
}

export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
}

function tokenFrom(req) {
  const bearer = (req.headers.authorization || '').match(/^Bearer ([A-Za-z0-9._-]+)$/)?.[1];
  return bearer || parseCookies(req)[SESSION_COOKIE] || null;
}

// ---------- session context ----------
/**
 * Load the request's session context, or null when not signed in.
 * Cached on the request object so several handlers can call it cheaply.
 */
export async function getSession(req) {
  if (req._orvaSession !== undefined) return req._orvaSession;
  req._orvaSession = null;
  const token = tokenFrom(req);
  if (!token) return null;
  let claims;
  try { claims = verifyToken(token); } catch { return null; }
  req._orvaSession = await sessionFor(claims.sub, claims.organization_id, claims);
  return req._orvaSession;
}

/**
 * Session context for a user in an organization (active user, membership and
 * organization), as getSession builds it. Also used for API keys.
 */
export async function sessionFor(userId, organizationId, claims = null) {
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.full_name, u.is_platform_owner, u.status AS user_status,
            m.id AS membership_id, m.role, m.role_id, m.status AS membership_status, m.expires_at AS membership_expires_at,
            o.id AS organization_id, o.name AS organization_name, o.slug AS organization_slug,
            o.status AS organization_status, o.profile AS organization_profile
       FROM core.users u
       JOIN core.memberships m ON m.user_id = u.id
       JOIN core.organizations o ON o.id = m.organization_id
      WHERE u.id = $1 AND m.organization_id = $2`,
    [userId, organizationId],
  );
  const row = rows[0];
  if (!row || row.user_status !== 'active' || row.membership_status !== 'active' || row.organization_status !== 'active') return null;
  if (row.membership_expires_at && new Date(row.membership_expires_at) <= new Date()) return null;   // e.g. an ended ERP demo

  const isOwner = row.is_platform_owner === true;
  const isOrgAdmin = isOwner || ADMIN_ROLES.has(row.role);

  const modulesResult = await pool.query(
    `SELECT x.module_key
       FROM core.modules x
       JOIN core.organization_modules om ON om.module_key = x.module_key AND om.organization_id = $1 AND om.enabled = true
       JOIN core.workspaces w ON w.key = x.workspace_key AND w.status = 'active'
       JOIN core.organization_workspaces ow ON ow.workspace_key = w.key AND ow.organization_id = $1 AND ow.enabled = true
       LEFT JOIN core.user_module_access a ON a.module_key = x.module_key AND a.organization_id = $1 AND a.user_id = $2
      WHERE x.status IN ('available','beta','maintenance')
        AND ($3::boolean OR COALESCE(a.can_access, false)
             OR EXISTS (SELECT 1 FROM core.access_group_members gm JOIN core.access_groups g ON g.id = gm.group_id AND g.organization_id = $1
                          JOIN core.access_group_modules gx ON gx.group_id = g.id AND gx.module_key = x.module_key
                         WHERE gm.user_id = $2))`,
    [row.organization_id, row.id, isOrgAdmin],
  );

  let rolePermissions = null;
  const recordScopes = new Map();
  const deniedActions = new Set();
  const fieldPolicies = new Map();
  if (!isOrgAdmin && row.role_id) {
    const [perms, scopes, actions, fields] = await Promise.all([
      pool.query(`SELECT permission_key, effect FROM core.role_permissions WHERE role_id = $1`, [row.role_id]),
      pool.query(`SELECT resource_key, scope_type FROM core.role_record_scopes WHERE role_id = $1`, [row.role_id]),
      pool.query(`SELECT resource_key, action_key FROM core.role_action_policies WHERE role_id = $1 AND allowed = false`, [row.role_id]),
      pool.query(`SELECT resource_key, field_key, policy FROM core.role_field_policies WHERE role_id = $1 AND policy <> 'visible'`, [row.role_id]),
    ]);
    rolePermissions = { allow: new Set(), deny: new Set() };
    for (const p of perms.rows) rolePermissions[p.effect === 'deny' ? 'deny' : 'allow'].add(p.permission_key);
    for (const s of scopes.rows) recordScopes.set(s.resource_key, s.scope_type);
    for (const a of actions.rows) deniedActions.add(`${a.resource_key}.${a.action_key}`);
    // 'masked' (older policy value) behaves as hidden.
    for (const f of fields.rows) fieldPolicies.set(`${f.resource_key}.${f.field_key}`, f.policy === 'masked' ? 'hidden' : f.policy);
  }

  return {
    claims,
    user: { id: row.id, email: row.email, full_name: row.full_name, is_platform_owner: isOwner },
    organization: { id: row.organization_id, name: row.organization_name, slug: row.organization_slug, profile: row.organization_profile || {} },
    membership: { id: row.membership_id, role: row.role, role_id: row.role_id },
    isOrgAdmin,
    modules: new Set(modulesResult.rows.map((r) => r.module_key)),
    rolePermissions,
    recordScopes,
    deniedActions,
    fieldPolicies,
  };
}

/**
 * Record scope for a resource ('crm.leads' falls back to 'crm'):
 * 'own' limits lists to records owned by the user; everything else means the
 * whole organization. Organization admins always see the whole organization.
 */
export function recordScope(session, resourceKey) {
  if (session.isOrgAdmin) return 'organization';
  const scopes = session.recordScopes;
  const scope = scopes.get(resourceKey) || scopes.get(resourceKey.split('.')[0]) || 'organization';
  return scope === 'own' ? 'own' : 'organization';
}

export function hasModule(session, moduleKey) {
  return !!session && session.modules.has(moduleKey);
}

export function can(session, moduleKey, action) {
  if (!hasModule(session, moduleKey)) return false;
  if (session.isOrgAdmin) return true;
  const rp = session.rolePermissions;
  if (!rp) return DEFAULT_MEMBER_ACTIONS.has(action);
  const key = `${moduleKey}.${action}`;
  if (rp.deny.has(key) || rp.deny.has(`${moduleKey}.*`)) return false;
  return rp.allow.has(key) || rp.allow.has(`${moduleKey}.*`) || rp.allow.has('*');
}

/** Effective permission list for one module, for the UI to hide unusable buttons. */
export function modulePermissions(session, moduleKey) {
  return ['read', 'create', 'update', 'delete', 'export', 'approve'].filter((a) => can(session, moduleKey, a));
}

export async function requireSession(req) {
  const session = await getSession(req);
  if (!session) fail(401, 'Sesi tidak valid atau sudah berakhir. Silakan masuk kembali.');
  return session;
}

export async function requirePermission(req, moduleKey, action) {
  const session = await requireSession(req);
  if (!hasModule(session, moduleKey)) fail(403, `Modul ${moduleKey} tidak tersedia untuk akun atau organisasi ini.`);
  if (!can(session, moduleKey, action)) fail(403, `Anda tidak memiliki izin ${action} pada modul ${moduleKey}.`);
  return session;
}

/** Claims embedded in a fresh token for a user in a given organization. */
export function sessionClaims(user, organizationId, role) {
  return {
    sub: user.id,
    organization_id: organizationId,
    role,
    is_platform_owner: user.is_platform_owner === true,
    permissions: user.is_platform_owner ? ['orva:owner', '*'] : ['workspace:read'],
  };
}
