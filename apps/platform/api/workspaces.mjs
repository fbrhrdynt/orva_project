// Workspaces, access groups and owner sign-up.
//
// Settings Center (platform owner only):
//   GET/POST          /api/admin/workspaces            list / create
//   PATCH/DELETE      /api/admin/workspaces/:key       edit, enable/disable / delete an empty one
//   GET/PUT           /api/admin/organizations/:id/workspaces
//   GET/POST          /api/admin/access-groups?organization_id=
//   PATCH/DELETE      /api/admin/access-groups/:id
//   PUT               /api/admin/users/:id/groups      { organization_id, group_ids }
//   PUT               /api/admin/modules/:key/workspace { workspace_key }
// Public:
//   POST              /api/auth/owner-signup           { email, full_name, password, code }
//     Creates the account of an invited owner email (core.owner_invites, see
//     scripts/owner-invite.mjs). The code is checked against its scrypt hash;
//     the database trigger makes the account a platform owner.
import { pool, tx } from '../lib/db.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, isUuid, text, oneOf } from '../lib/http.mjs';
import { requireSession, hashPassword, verifyPassword, issueToken, sessionClaims, setSessionCookie } from '../lib/session.mjs';

const KEY_RE = /^[a-z][a-z0-9-]{1,39}$/;
const COLORS = ['blue', 'teal', 'violet', 'amber', 'green', 'indigo', 'slate'];
const ICONS = ['layers', 'building', 'kanban', 'truck', 'box', 'users', 'chart', 'grid', 'target', 'receipt', 'factory', 'megaphone', 'clock', 'file', 'shield'];
const slug = (v) => String(v || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

async function requireOwner(req) {
  const s = await requireSession(req);
  if (!s.user.is_platform_owner) fail(403, 'Hanya ORVA Owner yang dapat mengelola workspace.');
  return s;
}
async function auditOwner(s, orgId, action, type, id, summary) {
  await pool.query(`INSERT INTO core.admin_audit_events(organization_id, actor_id, action, resource_type, resource_id, summary) VALUES ($1,$2,$3,$4,$5,$6)`,
    [orgId || s.organization.id, s.user.id, action, type, isUuid(id) ? id : null, String(summary).slice(0, 500)]);
}

// ------------------------------------------------------------- workspaces
async function listWorkspaces(req) {
  await requireOwner(req);
  const { rows } = await pool.query(
    `SELECT w.*, (SELECT count(*) FROM core.modules m WHERE m.workspace_key = w.key AND m.implemented) AS module_count,
            (SELECT count(*) FROM core.organization_workspaces ow WHERE ow.workspace_key = w.key AND ow.enabled) AS organization_count,
            COALESCE((SELECT json_agg(json_build_object('module_key', m.module_key, 'name', m.name, 'status', m.status) ORDER BY m.sort_order, m.name) FROM core.modules m WHERE m.workspace_key = w.key AND m.implemented), '[]') AS modules
       FROM core.workspaces w ORDER BY w.sort_order, w.name`);
  return { data: rows.map((r) => ({ ...r, module_count: Number(r.module_count), organization_count: Number(r.organization_count) })) };
}
function workspaceFields(b, current = null) {
  const v = {
    name: text(b.name ?? current?.name, { label: 'Nama workspace', max: 80, required: true }),
    description: text(b.description ?? current?.description, { label: 'Deskripsi', max: 500 }),
    icon: text(b.icon ?? current?.icon ?? 'layers', { label: 'Ikon', max: 40 }) || 'layers',
    color: oneOf(b.color ?? current?.color ?? 'blue', COLORS, 'Warna'),
    sort_order: Number.isInteger(Number(b.sort_order ?? current?.sort_order ?? 100)) ? Number(b.sort_order ?? current?.sort_order ?? 100) : 100,
  };
  if (!ICONS.includes(v.icon)) fail(422, 'Ikon tidak valid.');
  return v;
}
async function createWorkspace(req) {
  const s = await requireOwner(req);
  const b = await readJson(req);
  const v = workspaceFields(b);
  const key = b.key ? String(b.key).trim().toLowerCase() : slug(v.name);
  if (!KEY_RE.test(key)) fail(422, 'Kode workspace: huruf kecil, angka dan tanda hubung, 2–40 karakter, diawali huruf.');
  if ((await pool.query(`SELECT 1 FROM core.workspaces WHERE key = $1`, [key])).rowCount) fail(409, `Kode workspace ${key} sudah dipakai.`);
  await pool.query(`INSERT INTO core.workspaces(key, name, description, icon, color, sort_order, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [key, v.name, v.description, v.icon, v.color, v.sort_order, s.user.id]);
  await auditOwner(s, null, 'CREATE', 'workspace', null, `Created workspace ${v.name} (${key})`);
  return { status: 201, body: { data: { key } } };
}
async function loadWorkspace(key) {
  const w = (await pool.query(`SELECT * FROM core.workspaces WHERE key = $1`, [String(key)])).rows[0];
  if (!w) fail(404, 'Workspace tidak ditemukan.');
  return w;
}
async function updateWorkspace(req, url, { key }) {
  const s = await requireOwner(req);
  const w = await loadWorkspace(key);
  const b = await readJson(req);
  const v = workspaceFields(b, w);
  const status = b.status === undefined ? w.status : oneOf(b.status, ['active', 'disabled'], 'Status');
  if (w.is_system && status !== 'active') fail(422, `${w.name} adalah workspace utama dan tidak dapat dinonaktifkan.`);
  await pool.query(`UPDATE core.workspaces SET name = $2, description = $3, icon = $4, color = $5, sort_order = $6, status = $7, updated_at = now() WHERE key = $1`, [w.key, v.name, v.description, v.icon, v.color, v.sort_order, status]);
  await auditOwner(s, null, 'UPDATE', 'workspace', null, `Updated workspace ${v.name}${status !== w.status ? ` (${status})` : ''}`);
  return { data: { key: w.key } };
}
async function deleteWorkspace(req, url, { key }) {
  const s = await requireOwner(req);
  const w = await loadWorkspace(key);
  if (w.is_system) fail(422, `${w.name} adalah workspace utama dan tidak dapat dihapus.`);
  if ((await pool.query(`SELECT 1 FROM core.modules WHERE workspace_key = $1 AND implemented`, [w.key])).rowCount) fail(409, 'Workspace masih berisi project. Pindahkan atau hapus project-nya dulu.');
  await pool.query(`DELETE FROM core.workspaces WHERE key = $1`, [w.key]);
  await auditOwner(s, null, 'DELETE', 'workspace', null, `Deleted workspace ${w.name}`);
  return { data: { key: w.key } };
}

async function moveModule(req, url, { key }) {
  const s = await requireOwner(req);
  const b = await readJson(req);
  const w = await loadWorkspace(b.workspace_key);
  const r = await pool.query(`UPDATE core.modules SET workspace_key = $2, updated_at = now() WHERE module_key = $1 RETURNING name`, [String(key), w.key]);
  if (!r.rowCount) fail(404, 'Project tidak ditemukan.');
  await auditOwner(s, null, 'UPDATE', 'module', null, `Moved ${r.rows[0].name} to workspace ${w.name}`);
  return { data: { module_key: key, workspace_key: w.key } };
}

// ---------------------------------------- organization ↔ workspace access
async function orgWorkspaces(req, url, { id }) {
  await requireOwner(req);
  requireUuid(id, 'Organisasi');
  const { rows } = await pool.query(
    `SELECT w.key, w.name, w.description, w.icon, w.color, w.status, w.is_system, COALESCE(ow.enabled, false) AS enabled,
            (SELECT count(*) FROM core.modules m WHERE m.workspace_key = w.key AND m.implemented) AS module_count
       FROM core.workspaces w LEFT JOIN core.organization_workspaces ow ON ow.workspace_key = w.key AND ow.organization_id = $1
      ORDER BY w.sort_order, w.name`, [id]);
  return { data: rows.map((r) => ({ ...r, module_count: Number(r.module_count) })) };
}
async function saveOrgWorkspaces(req, url, { id }) {
  const s = await requireOwner(req);
  requireUuid(id, 'Organisasi');
  const b = await readJson(req);
  if (!Array.isArray(b.workspaces) || b.workspaces.length > 100) fail(422, 'Data workspace tidak valid.');
  await tx(async (client) => {
    if (!(await client.query(`SELECT 1 FROM core.organizations WHERE id = $1`, [id])).rowCount) fail(404, 'Organisasi tidak ditemukan.');
    for (const x of b.workspaces) {
      if (typeof x.workspace_key !== 'string' || typeof x.enabled !== 'boolean') fail(422, 'Data workspace tidak valid.');
      const r = await client.query(`INSERT INTO core.organization_workspaces(organization_id, workspace_key, enabled, granted_by) SELECT $1, key, $3, $4 FROM core.workspaces WHERE key = $2
                                    ON CONFLICT (organization_id, workspace_key) DO UPDATE SET enabled = EXCLUDED.enabled, granted_by = EXCLUDED.granted_by`, [id, x.workspace_key, x.enabled, s.user.id]);
      if (!r.rowCount) fail(422, `Workspace ${x.workspace_key} tidak ditemukan.`);
    }
  });
  await auditOwner(s, id, 'UPDATE', 'organization_workspaces', id, 'Updated organization workspaces');
  return { data: { ok: true } };
}

// ---------------------------------------------------------- access groups
async function orgMember(db, orgId, userIds) {
  if (!userIds.length) return;
  if (userIds.some((u) => !isUuid(u))) fail(422, 'User tidak valid.');
  const { rows } = await db.query(`SELECT user_id FROM core.memberships WHERE organization_id = $1 AND user_id = ANY($2::uuid[])`, [orgId, userIds]);
  if (rows.length !== new Set(userIds).size) fail(422, 'Sebagian user bukan anggota organisasi ini.');
}
async function listGroups(req, url) {
  await requireOwner(req);
  const org = requireUuid(url.searchParams.get('organization_id'), 'Organisasi');
  const { rows } = await pool.query(
    `SELECT g.*, COALESCE((SELECT json_agg(gm.module_key ORDER BY gm.module_key) FROM core.access_group_modules gm WHERE gm.group_id = g.id), '[]') AS modules,
            COALESCE((SELECT json_agg(json_build_object('id', u.id, 'full_name', u.full_name, 'email', u.email) ORDER BY u.full_name) FROM core.access_group_members x JOIN core.users u ON u.id = x.user_id WHERE x.group_id = g.id), '[]') AS members
       FROM core.access_groups g WHERE g.organization_id = $1 ORDER BY g.name`, [org]);
  return { data: rows };
}
async function saveGroup(req, url, { id }) {
  const s = await requireOwner(req);
  const b = await readJson(req);
  return tx(async (client) => {
    let org; let gid = id;
    if (id) {
      const g = (await client.query(`SELECT * FROM core.access_groups WHERE id = $1 FOR UPDATE`, [requireUuid(id, 'Grup')])).rows[0];
      if (!g) fail(404, 'Grup akses tidak ditemukan.');
      org = g.organization_id;
    } else org = requireUuid(b.organization_id, 'Organisasi');
    const name = text(b.name, { label: 'Nama grup', max: 120, required: true });
    const description = text(b.description, { label: 'Deskripsi', max: 500 });
    const modules = Array.isArray(b.modules) ? [...new Set(b.modules.map(String))] : [];
    const members = Array.isArray(b.member_ids) ? [...new Set(b.member_ids.map(String))] : [];
    if (modules.length) {
      const ok = await client.query(`SELECT module_key FROM core.organization_modules WHERE organization_id = $1 AND enabled AND module_key = ANY($2::text[])`, [org, modules]);
      if (ok.rowCount !== modules.length) fail(422, 'Sebagian project belum aktif untuk organisasi ini.');
    }
    await orgMember(client, org, members);
    if (id) await client.query(`UPDATE core.access_groups SET name = $2, description = $3 WHERE id = $1`, [id, name, description]);
    else gid = (await client.query(`INSERT INTO core.access_groups(organization_id, name, description, created_by) VALUES ($1,$2,$3,$4) RETURNING id`, [org, name, description, s.user.id])).rows[0].id;
    await client.query(`DELETE FROM core.access_group_modules WHERE group_id = $1`, [gid]);
    await client.query(`DELETE FROM core.access_group_members WHERE group_id = $1`, [gid]);
    for (const m of modules) await client.query(`INSERT INTO core.access_group_modules(group_id, module_key) VALUES ($1,$2)`, [gid, m]);
    for (const u of members) await client.query(`INSERT INTO core.access_group_members(group_id, user_id) VALUES ($1,$2)`, [gid, u]);
    await auditOwner(s, org, id ? 'UPDATE' : 'CREATE', 'access_group', gid, `${id ? 'Updated' : 'Created'} access group ${name}: ${modules.length} project, ${members.length} member`);
    return id ? { data: { id } } : { status: 201, body: { data: { id: gid } } };
  });
}
async function deleteGroup(req, url, { id }) {
  const s = await requireOwner(req);
  const r = await pool.query(`DELETE FROM core.access_groups WHERE id = $1 RETURNING organization_id, name`, [requireUuid(id, 'Grup')]);
  if (!r.rowCount) fail(404, 'Grup akses tidak ditemukan.');
  await auditOwner(s, r.rows[0].organization_id, 'DELETE', 'access_group', id, `Deleted access group ${r.rows[0].name}`);
  return { data: { id } };
}
async function saveUserGroups(req, url, { id }) {
  const s = await requireOwner(req);
  requireUuid(id, 'User');
  const b = await readJson(req);
  const org = requireUuid(b.organization_id, 'Organisasi');
  const groups = Array.isArray(b.group_ids) ? [...new Set(b.group_ids.map(String))] : [];
  await tx(async (client) => {
    await orgMember(client, org, [id]);
    if (groups.length && (await client.query(`SELECT count(*) AS n FROM core.access_groups WHERE organization_id = $1 AND id = ANY($2::uuid[])`, [org, groups])).rows[0].n != groups.length) fail(422, 'Sebagian grup tidak ditemukan.');
    await client.query(`DELETE FROM core.access_group_members x USING core.access_groups g WHERE g.id = x.group_id AND g.organization_id = $1 AND x.user_id = $2`, [org, id]);
    for (const g of groups) await client.query(`INSERT INTO core.access_group_members(group_id, user_id) VALUES ($1,$2)`, [g, id]);
  });
  await auditOwner(s, org, 'UPDATE', 'access_group_members', id, `Set ${groups.length} access group(s) for a user`);
  return { data: { ok: true } };
}

// ---------------------------------------------------------- owner sign-up
const attempts = new Map();
function limited(req) {
  const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress || 'x');
  const now = Date.now(); const list = (attempts.get(ip) || []).filter((t) => now - t < 15 * 60000);
  list.push(now); attempts.set(ip, list);
  return list.length > 5;
}
async function ownerSignup(req, url, params, res) {
  if (limited(req)) fail(429, 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.');
  const b = await readJson(req);
  const email = String(b.email || '').trim().toLowerCase();
  const name = text(b.full_name, { label: 'Nama', max: 160, required: true });
  const password = String(b.password || '');
  if (password.length < 14 || password.length > 1024) fail(422, 'Password minimal 14 karakter.');
  const invite = (await pool.query(`SELECT * FROM core.owner_invites WHERE email = $1`, [email])).rows[0];
  // One answer for every failure, so the endpoint does not reveal which emails are invited.
  const denied = () => fail(403, 'Email atau kode aktivasi tidak valid.');
  if (!invite || invite.used_at || !invite.code_hash || !(await verifyPassword(String(b.code || '').trim(), invite.code_hash))) denied();
  if ((await pool.query(`SELECT 1 FROM core.users WHERE email = $1`, [email])).rowCount) denied();
  const org = invite.organization_id || (await pool.query(`SELECT m.organization_id FROM core.memberships m JOIN core.users u ON u.id = m.user_id WHERE u.is_platform_owner ORDER BY m.created_at LIMIT 1`)).rows[0]?.organization_id;
  if (!org) fail(409, 'Organisasi utama owner belum ditentukan.');
  const user = await tx(async (client) => {
    const u = (await client.query(`INSERT INTO core.users(email, full_name, password_hash) VALUES ($1,$2,$3) RETURNING id, email, full_name, is_platform_owner`, [email, name, await hashPassword(password)])).rows[0];
    if (!u.is_platform_owner) fail(409, 'Undangan owner tidak berlaku.');
    await client.query(`INSERT INTO core.memberships(user_id, organization_id, role) VALUES ($1,$2,'platform_owner')`, [u.id, org]);
    await client.query(`INSERT INTO core.admin_audit_events(organization_id, actor_id, action, resource_type, resource_id, summary) VALUES ($1,$2::uuid,'CREATE','user',$2::uuid,$3)`, [org, u.id, `Owner account activated: ${email}`]);
    return u;
  });
  setSessionCookie(res, issueToken(sessionClaims(user, org, 'platform_owner')));
  return { status: 201, body: { data: { id: user.id, email: user.email, is_platform_owner: true } } };
}

const adminRoutes = createRouter('/api/admin', [
  ['GET', '/workspaces', listWorkspaces],
  ['POST', '/workspaces', createWorkspace],
  ['PATCH', '/workspaces/:key', updateWorkspace],
  ['DELETE', '/workspaces/:key', deleteWorkspace],
  ['GET', '/organizations/:id/workspaces', orgWorkspaces],
  ['PUT', '/organizations/:id/workspaces', saveOrgWorkspaces],
  ['GET', '/access-groups', listGroups],
  ['POST', '/access-groups', (req, url) => saveGroup(req, url, {})],
  ['PATCH', '/access-groups/:id', saveGroup],
  ['DELETE', '/access-groups/:id', deleteGroup],
  ['PUT', '/users/:id/groups', saveUserGroups],
  ['PUT', '/modules/:key/workspace', moveModule],
]);
const authRoutes = createRouter('/api/auth', [['POST', '/owner-signup', ownerSignup]]);
const ADMIN_RE = /^\/api\/admin\/(workspaces(\/[^/]+)?|organizations\/[^/]+\/workspaces|access-groups(\/[^/]+)?|users\/[^/]+\/groups|modules\/[^/]+\/workspace)$/;

export function handleWorkspaceApi(req, res, pathname) {
  if (ADMIN_RE.test(pathname)) return dispatch(adminRoutes, req, res, pathname, 'Workspaces');
  if (pathname === '/api/auth/owner-signup') return dispatch(authRoutes, req, res, pathname, 'Owner sign-up');
  return false;
}
