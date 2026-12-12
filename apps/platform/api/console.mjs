// ORVA Console API: the workspace shell (profile, organizations, launcher,
// favorites, cross-module dashboard, global search, notifications, health).
import { pool } from '../lib/db.mjs';
import { createRouter, fail, isUuid, readJson, assertSameOrigin, sendJson, HttpError } from '../lib/http.mjs';
import { requireSession, modulePermissions, hasModule } from '../lib/session.mjs';
import { implementedModules } from '../modules.mjs';
import { PLATFORM_VERSION } from '../registry.mjs';
import { logoUrl } from './company.mjs';
import { demoRequestFor, googleEnabled } from './portal.mjs';

export { PLATFORM_VERSION };

const CATEGORY_LABELS = {
  sales_customers: 'Sales & Customers',
  finance: 'Finance',
  supply_chain: 'Supply Chain',
  operations: 'Operations & Assets',
  people: 'People',
  projects: 'Projects & Productivity',
  tools: 'Tools & Layanan',
  utilities: 'Utilities',
  sharing: 'Links & Sharing',
  developer: 'Developer',
  platform: 'Platform',
};

async function me(req) {
  const s = await requireSession(req);
  const [orgs, modules, prefs, workspaces] = await Promise.all([
    pool.query(
      `SELECT o.id, o.name, m.role FROM core.memberships m JOIN core.organizations o ON o.id = m.organization_id
        WHERE m.user_id = $1 AND m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > now()) AND o.status = 'active' ORDER BY o.name`, [s.user.id]),
    pool.query(`SELECT module_key, name, description, route, status, status_message, category, icon, color, sort_order, version, implemented, workspace_key FROM core.modules ORDER BY sort_order, name`),
    pool.query(`SELECT preference_key, preference_value FROM core.user_preferences WHERE user_id = $1`, [s.user.id]),
    pool.query(`SELECT w.key, w.name, w.description, w.icon, w.color, w.is_system FROM core.workspaces w
                  JOIN core.organization_workspaces ow ON ow.workspace_key = w.key AND ow.organization_id = $1 AND ow.enabled
                 WHERE w.status = 'active' ORDER BY w.sort_order, w.name`, [s.organization.id]),
  ]);
  // Workspaces shown in the switcher: the owner sees every workspace enabled for the
  // organization (also empty ones, to fill them); others only those holding a module they can open.
  // External apps (modules exporting launcherLinks, e.g. Connected Apps) appear in their module's workspace.
  const externalApps = [];
  // External apps are links for every member of an organization that runs the module (portal users included).
  const orgModules = new Set((await pool.query(`SELECT module_key FROM core.organization_modules WHERE organization_id = $1 AND enabled`, [s.organization.id])).rows.map((r) => r.module_key));
  for (const m of implementedModules) {
    if (!m.launcherLinks || !orgModules.has(m.key)) continue;
    const ws = modules.rows.find((x) => x.module_key === m.key)?.workspace_key;
    try { for (const l of await m.launcherLinks(s)) externalApps.push({ ...l, workspace_key: l.workspace_key || ws, module_key: m.key }); } catch (error) { console.error(`Launcher links failed for ${m.key}:`, error); }
  }
  const reachable = new Set(modules.rows.filter((m) => hasModule(s, m.module_key)).map((m) => m.workspace_key));
  for (const x of externalApps) reachable.add(x.workspace_key);
  const workspaceList = workspaces.rows
    .filter((w) => s.user.is_platform_owner || reachable.has(w.key))
    .map((w) => ({ ...w, module_count: modules.rows.filter((m) => m.workspace_key === w.key && hasModule(s, m.module_key)).length }));
  const preferences = Object.fromEntries(prefs.rows.map((r) => [r.preference_key, r.preference_value]));
  return {
    user: s.user,
    organization: { id: s.organization.id, name: s.organization.name, profile: s.organization.profile, logo_url: await logoUrl(s.organization.id) },
    membership: { role: s.membership.role, is_admin: s.isOrgAdmin },
    // Portal users signed up with Google: tools and external apps only, with an ERP demo request.
    portal: s.membership.role === 'guest' && !s.user.is_platform_owner,
    demo_request: await demoRequestFor(s.user.id),
    google_login: googleEnabled(),
    // Role restrictions (Settings Center → Roles): field policies other than visible and blocked actions.
    restrictions: { fields: Object.fromEntries(s.fieldPolicies || []), denied_actions: [...(s.deniedActions || [])] },
    organizations: orgs.rows,
    workspaces: workspaceList,
    external_apps: externalApps,
    modules: modules.rows.map((m) => ({
      ...m,
      category_label: CATEGORY_LABELS[m.category] || m.category,
      accessible: hasModule(s, m.module_key),
      permissions: hasModule(s, m.module_key) ? modulePermissions(s, m.module_key) : [],
    })),
    favorites: Array.isArray(preferences.favorite_apps?.modules) ? preferences.favorite_apps.modules : [],
    can_manage_settings: s.user.is_platform_owner,
    platform_version: PLATFORM_VERSION,
  };
}

async function saveFavorites(req) {
  assertSameOrigin(req);
  const s = await requireSession(req);
  const body = await readJson(req);
  if (!Array.isArray(body.modules) || body.modules.length > 30 || body.modules.some((k) => typeof k !== 'string' || !/^[a-z0-9_-]{2,80}$/.test(k))) {
    fail(422, 'Daftar aplikasi favorit tidak valid.');
  }
  const modules = [...new Set(body.modules)];
  await pool.query(
    `INSERT INTO core.user_preferences(user_id, preference_key, preference_value) VALUES ($1, 'favorite_apps', $2::jsonb)
     ON CONFLICT (user_id, preference_key) DO UPDATE SET preference_value = EXCLUDED.preference_value, updated_at = now()`,
    [s.user.id, JSON.stringify({ modules })],
  );
  return { modules };
}

async function dashboard(req, url) {
  const s = await requireSession(req);
  const sections = [];
  // ?workspace=<key> limits the summaries to that workspace's modules.
  const ws = url.searchParams.get('workspace');
  const inWorkspace = ws ? new Set((await pool.query(`SELECT module_key FROM core.modules WHERE workspace_key = $1`, [ws])).rows.map((r) => r.module_key)) : null;
  const visible = [...s.modules].filter((k) => !inWorkspace || inWorkspace.has(k));
  for (const m of implementedModules) {
    if (!m.summary || !hasModule(s, m.key) || (inWorkspace && !inWorkspace.has(m.key)) || !modulePermissions(s, m.key).includes('read')) continue;
    try {
      sections.push({ module_key: m.key, ...(await m.summary(s)) });
    } catch (error) {
      console.error(`Dashboard summary failed for ${m.key}:`, error);
      sections.push({ module_key: m.key, error: 'Ringkasan modul tidak dapat dimuat.' });
    }
  }
  const activity = await pool.query(
    `SELECT e.action, e.resource_type, e.summary, e.module_key, e.created_at, u.full_name AS actor_name
       FROM core.admin_audit_events e LEFT JOIN core.users u ON u.id = e.actor_id
      WHERE e.organization_id = $1 AND e.module_key = ANY($2::text[])
      ORDER BY e.created_at DESC LIMIT 12`,
    [s.organization.id, visible],
  );
  const counts = await pool.query(
    `SELECT (SELECT count(*) FROM core.memberships WHERE organization_id = $1 AND status = 'active') AS members,
            (SELECT count(*) FROM core.organization_modules om JOIN core.modules x USING (module_key)
              WHERE om.organization_id = $1 AND om.enabled AND x.status = 'available') AS enabled_modules`,
    [s.organization.id],
  );
  return {
    generated_at: new Date().toISOString(),
    organization: { id: s.organization.id, name: s.organization.name },
    sections,
    activity: activity.rows,
    workspace: counts.rows[0],
  };
}

async function search(req, url) {
  const s = await requireSession(req);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q.length < 2) return { data: [] };
  const results = [];
  for (const m of implementedModules) {
    if (!m.search || !hasModule(s, m.key) || !modulePermissions(s, m.key).includes('read')) continue;
    try { results.push(...(await m.search(s, q))); } catch (error) { console.error(`Search failed for ${m.key}:`, error); }
  }
  return { data: results.slice(0, 30) };
}

async function notifications(req) {
  const s = await requireSession(req);
  const { rows } = await pool.query(
    `SELECT id, module_key, title, body, link, read_at, created_at FROM core.notifications
      WHERE user_id = $1 AND organization_id = $2 ORDER BY created_at DESC LIMIT 30`,
    [s.user.id, s.organization.id],
  );
  return { data: rows, unread: rows.filter((r) => !r.read_at).length };
}

async function readNotification(req, params) {
  assertSameOrigin(req);
  const s = await requireSession(req);
  if (params.id === 'all') {
    await pool.query(`UPDATE core.notifications SET read_at = now() WHERE user_id = $1 AND organization_id = $2 AND read_at IS NULL`, [s.user.id, s.organization.id]);
    return { ok: true };
  }
  if (!isUuid(params.id)) fail(422, 'Notifikasi tidak valid.');
  await pool.query(`UPDATE core.notifications SET read_at = now() WHERE id = $1 AND user_id = $2 AND read_at IS NULL`, [params.id, s.user.id]);
  return { ok: true };
}

async function health() {
  const started = Date.now();
  await pool.query('SELECT 1');
  const migrations = await pool.query(`SELECT count(*) AS applied FROM core.schema_migrations`).catch(() => ({ rows: [{ applied: null }] }));
  return { status: 'ok', version: PLATFORM_VERSION, database: 'connected', db_latency_ms: Date.now() - started, migrations_applied: migrations.rows[0].applied, modules: implementedModules.map((m) => m.key), module_versions: Object.fromEntries(implementedModules.map((m) => [m.key, m.manifest.version])) };
}

const match = createRouter('/api/console', [
  ['GET', '/me', (req) => me(req)],
  ['PUT', '/favorites', (req) => saveFavorites(req)],
  ['GET', '/dashboard', (req, url) => dashboard(req, url)],
  ['GET', '/search', (req, url) => search(req, url)],
  ['GET', '/notifications', (req) => notifications(req)],
  ['POST', '/notifications/:id/read', (req, url, params) => readNotification(req, params)],
  ['GET', '/health', () => health()],
]);

export async function handleConsoleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/console/')) return false;
  const found = match(req.method, pathname);
  if (!found) { sendJson(res, 404, { error: 'Endpoint tidak ditemukan.' }); return true; }
  if (found.methodNotAllowed) { sendJson(res, 405, { error: 'Metode tidak diizinkan.' }); return true; }
  try {
    const url = new URL(req.url, 'http://orva.local');
    sendJson(res, 200, await found.route.handler(req, url, found.params));
  } catch (error) {
    if (error instanceof HttpError) sendJson(res, error.status, { error: error.message, ...(error.details ? { details: error.details } : {}) });
    else if (pathname === '/api/console/health') sendJson(res, 503, { status: 'error', database: 'unavailable' });
    else { console.error('Console API error:', error); sendJson(res, 500, { error: 'Terjadi kesalahan pada server.' }); }
  }
  return true;
}
