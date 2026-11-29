// ORVA Projects module: projects, members, milestones, tasks (kanban),
// timesheets (weekly entry → submit → approve) and billing through Sales.
//
// Access:
//   read      see projects you manage or are a member of; log your own time
//   create    create projects (the creator manages them unless another manager is chosen)
//   approve   PMO: every project, every timesheet, personnel rates
//   project managers edit their projects, approve their projects' timesheets
//   (never their own, unless org admin) and bill them through Sales.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, isUuid, text, decimal, dateValue, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission, can } from '../../../platform/lib/session.mjs';
import { actionAllowed } from '../../../platform/lib/access.mjs';
import { audit, nextNumber, subscribe } from '../../../platform/lib/audit.mjs';
import { baseCurrency } from '../../../platform/lib/settings.mjs';
import { contract as crm } from '../../mod-crm/api/module.mjs';
import { contract as sales } from '../../mod-sales/api/contract.mjs';
import { contract as hr } from '../../mod-hr/api/module.mjs';

export const key = 'projects';
const M = key;
const STATUSES = ['planning', 'active', 'on_hold', 'completed', 'cancelled'];
const BILLING = ['non_billable', 'time_material', 'fixed_price'];
const STAGES = ['todo', 'in_progress', 'review', 'done', 'cancelled'];
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const STAGE_LABEL = { todo: 'To do', in_progress: 'Dikerjakan', review: 'Review', done: 'Selesai', cancelled: 'Dibatalkan' };
const NIL = '00000000-0000-0000-0000-000000000000';
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const today = () => todayIso();
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mondayOf = (iso) => { const d = new Date(iso + 'T00:00:00Z'); return addDays(iso, -((d.getUTCDay() + 6) % 7)); };

const isPmo = (s) => s.isOrgAdmin || can(s, M, 'approve');
const canManage = (s, p) => isPmo(s) || p.manager_id === s.user.id;
/** SQL condition: project `p` is visible to user $n. */
const visibleSql = (s, n) => (isPmo(s) ? `$${n}::uuid IS NOT NULL` : `(p.open_to_all OR p.manager_id = $${n} OR EXISTS (SELECT 1 FROM projects.members pm WHERE pm.project_id = p.id AND pm.user_id = $${n}))`);

async function logEvent(db, s, type, id, eventType, summary) {
  await db.query(`INSERT INTO projects.events(organization_id, document_type, document_id, event_type, summary, actor_id) VALUES ($1,$2,$3,$4,$5,$6)`,
    [s.organization.id, type, id, eventType, String(summary).slice(0, 500), s.user.id]);
}
async function events(orgId, type, id) {
  const { rows } = await pool.query(`SELECT e.id, e.event_type, e.summary, e.created_at, u.full_name AS actor_name FROM projects.events e LEFT JOIN core.users u ON u.id = e.actor_id
                                      WHERE e.organization_id = $1 AND e.document_type = $2 AND e.document_id = $3 ORDER BY e.created_at DESC LIMIT 60`, [orgId, type, id]);
  return rows;
}
async function notify(db, s, userId, title, body, link) {
  if (!userId || userId === s.user.id) return;
  await db.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1,$2,'projects',$3,$4,$5)`, [s.organization.id, userId, title, body, link]);
}
async function assertOrgUser(db, orgId, userId, label) {
  requireUuid(userId, label);
  const { rows } = await db.query(`SELECT 1 FROM core.memberships WHERE organization_id = $1 AND user_id = $2 AND status = 'active'`, [orgId, userId]);
  if (!rows.length) fail(422, `${label} bukan pengguna aktif di organisasi ini.`);
}

/** Load a project the session may see (404 otherwise). */
async function loadProject(db, s, id, { lock = false } = {}) {
  requireUuid(id, 'Proyek');
  const { rows } = await db.query(
    `SELECT p.*, u.full_name AS manager_name FROM projects.projects p JOIN core.users u ON u.id = p.manager_id
      WHERE p.id = $1 AND p.organization_id = $2 AND ${visibleSql(s, 3)} ${lock ? 'FOR UPDATE OF p' : ''}`, [id, s.organization.id, s.user.id]);
  if (!rows.length) fail(404, 'Proyek tidak ditemukan.');
  return rows[0];
}
async function isMember(db, projectId, userId) {
  const { rows } = await db.query(`SELECT 1 FROM projects.members WHERE project_id = $1 AND user_id = $2`, [projectId, userId]);
  return rows.length > 0;
}

// ---------------------------------------------------------------- projects
const PROJECT_STATS = `
  (SELECT count(*) FROM projects.tasks t WHERE t.project_id = p.id AND t.stage <> 'cancelled') AS task_total,
  (SELECT count(*) FROM projects.tasks t WHERE t.project_id = p.id AND t.stage = 'done') AS task_done,
  (SELECT count(*) FROM projects.tasks t WHERE t.project_id = p.id AND t.stage NOT IN ('done','cancelled') AND t.due_date < CURRENT_DATE) AS task_overdue,
  (SELECT COALESCE(sum(hours), 0) FROM projects.timesheets ts WHERE ts.project_id = p.id) AS hours_logged,
  (SELECT count(*) FROM projects.members m WHERE m.project_id = p.id) AS member_count`;

async function listProjects(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id, s.user.id];
  const where = ['p.organization_id = $1', visibleSql(s, 2)];
  const status = url.searchParams.get('status') || 'open';
  if (status === 'open') where.push(`p.status IN ('planning','active','on_hold')`);
  else if (STATUSES.includes(status)) { values.push(status); where.push(`p.status = $${values.length}`); }
  const q = (url.searchParams.get('q') || '').trim();
  if (q) { values.push(q); where.push(`(p.name ILIKE '%' || $${values.length} || '%' OR p.code ILIKE '%' || $${values.length} || '%' OR p.customer_name ILIKE '%' || $${values.length} || '%')`); }
  if (url.searchParams.get('mine') === '1') where.push(`(p.manager_id = $2 OR EXISTS (SELECT 1 FROM projects.members pm WHERE pm.project_id = p.id AND pm.user_id = $2))`);
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM projects.projects p WHERE ${w}`, values),
    pool.query(`SELECT p.id, p.code, p.name, p.customer_name, p.status, p.billing_type, p.open_to_all, p.budget_hours, p.start_date, p.end_date, p.manager_id, u.full_name AS manager_name, ${PROJECT_STATS}
                  FROM projects.projects p JOIN core.users u ON u.id = p.manager_id WHERE ${w}
                 ORDER BY CASE p.status WHEN 'active' THEN 0 WHEN 'planning' THEN 1 WHEN 'on_hold' THEN 2 ELSE 3 END, lower(p.name) LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, Number(count.rows[0].n)) };
}

async function projectFields(db, s, b, existing = null) {
  const v = {
    name: text(b.name, { label: 'Nama proyek', max: 200, required: true }),
    description: text(b.description, { label: 'Deskripsi', max: 10000 }),
    status: oneOf(b.status || existing?.status || 'active', STATUSES, 'Status'),
    billing_type: oneOf(b.billing_type || 'non_billable', BILLING, 'Tipe penagihan'),
    default_bill_rate: decimal(b.default_bill_rate, { label: 'Tarif tagih default', min: 0, max: 1e12, places: 2 }),
    budget_hours: decimal(b.budget_hours, { label: 'Anggaran jam', min: 0, max: 1e7, places: 2 }),
    budget_amount: decimal(b.budget_amount, { label: 'Anggaran biaya', min: 0, max: 1e14, places: 2 }),
    start_date: dateValue(b.start_date, { label: 'Tanggal mulai' }),
    end_date: dateValue(b.end_date, { label: 'Target selesai' }),
    manager_id: b.manager_id || existing?.manager_id || s.user.id,
    customer_id: null, customer_name: '',
    open_to_all: b.open_to_all === true,
  };
  if (v.start_date && v.end_date && v.end_date < v.start_date) fail(422, 'Target selesai tidak boleh sebelum tanggal mulai.');
  await assertOrgUser(db, s.organization.id, v.manager_id, 'Manajer proyek');
  if (b.customer_id) {
    const c = await crm.getCustomer(s.organization.id, b.customer_id, db);
    if (!c) fail(422, 'Customer tidak ditemukan di CRM.');
    v.customer_id = c.id; v.customer_name = c.name;
  }
  if (v.billing_type !== 'non_billable' && !v.customer_id) fail(422, 'Proyek yang ditagihkan wajib memiliki customer.');
  if (v.open_to_all && v.billing_type !== 'non_billable') fail(422, 'Hanya proyek internal (tidak ditagih) yang dapat dibuka untuk semua karyawan.');
  return v;
}

async function createProject(req) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const v = await projectFields(client, s, b);
    const code = text(b.code, { label: 'Kode proyek', max: 30 }).toUpperCase() || await nextNumber(client, s.organization.id, 'projects.project', { prefix: 'PRJ', padding: 4 });
    const { rows } = await client.query(
      `INSERT INTO projects.projects(organization_id, code, name, description, customer_id, customer_name, manager_id, status, billing_type, default_bill_rate, budget_hours, budget_amount, start_date, end_date, currency, created_by, open_to_all)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
      [s.organization.id, code, v.name, v.description, v.customer_id, v.customer_name, v.manager_id, v.status, v.billing_type, v.default_bill_rate, v.budget_hours, v.budget_amount, v.start_date, v.end_date,
        await baseCurrency(s.organization.id, client), s.user.id, v.open_to_all]);
    const id = rows[0].id;
    const members = new Set([v.manager_id, ...(Array.isArray(b.member_ids) ? b.member_ids : [])]);
    for (const u of members) {
      await assertOrgUser(client, s.organization.id, u, 'Anggota');
      await client.query(`INSERT INTO projects.members(organization_id, project_id, user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [s.organization.id, id, u]);
      await notify(client, s, u, `Anda ditambahkan ke proyek ${code}`, v.name, `/projects/${id}`);
    }
    await logEvent(client, s, 'project', id, 'created', `Proyek ${code} dibuat`);
    await audit(client, s, { action: 'CREATE', resourceType: 'projects.project', resourceId: id, summary: `Created project ${code}`, moduleKey: M });
    return { status: 201, body: { data: { id, code } } };
  });
}

async function updateProject(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req);
  return tx(async (client) => {
    const p = await loadProject(client, s, id, { lock: true });
    if (!canManage(s, p)) fail(403, 'Hanya manajer proyek atau PMO yang dapat mengubah proyek.');
    const v = await projectFields(client, s, b, p);
    if (v.manager_id !== p.manager_id && !isPmo(s)) fail(403, 'Hanya PMO yang dapat mengganti manajer proyek.');
    await client.query(
      `UPDATE projects.projects SET name=$2, description=$3, customer_id=$4, customer_name=$5, manager_id=$6, status=$7, billing_type=$8, default_bill_rate=$9,
              budget_hours=$10, budget_amount=$11, start_date=$12, end_date=$13, open_to_all=$14, updated_at=now() WHERE id=$1`,
      [id, v.name, v.description, v.customer_id, v.customer_name, v.manager_id, v.status, v.billing_type, v.default_bill_rate, v.budget_hours, v.budget_amount, v.start_date, v.end_date, v.open_to_all]);
    await client.query(`INSERT INTO projects.members(organization_id, project_id, user_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [s.organization.id, id, v.manager_id]);
    if (v.status !== p.status) await logEvent(client, s, 'project', id, 'status', `Status proyek: ${p.status} → ${v.status}`);
    if (v.manager_id !== p.manager_id) { await logEvent(client, s, 'project', id, 'manager', 'Manajer proyek diganti'); await notify(client, s, v.manager_id, `Anda menjadi manajer proyek ${p.code}`, v.name, `/projects/${id}`); }
    else await logEvent(client, s, 'project', id, 'updated', 'Data proyek diperbarui');
    return { data: { id } };
  });
}

async function projectStats(db, p, showMoney) {
  const { rows } = await db.query(
    `SELECT COALESCE(sum(hours), 0) AS hours,
            COALESCE(sum(hours) FILTER (WHERE status = 'approved'), 0) AS hours_approved,
            COALESCE(sum(hours) FILTER (WHERE status = 'submitted'), 0) AS hours_submitted,
            COALESCE(sum(hours) FILTER (WHERE billable), 0) AS hours_billable,
            COALESCE(sum(hours * cost_rate) FILTER (WHERE status = 'approved'), 0) AS cost,
            COALESCE(sum(hours * bill_rate) FILTER (WHERE status = 'approved' AND billable AND invoice_id IS NULL), 0) AS to_invoice,
            COALESCE(sum(hours) FILTER (WHERE status = 'approved' AND billable AND invoice_id IS NULL), 0) AS hours_to_invoice,
            COALESCE(sum(hours * bill_rate) FILTER (WHERE invoice_id IS NOT NULL), 0) AS invoiced_time
       FROM projects.timesheets WHERE project_id = $1`, [p.id]);
  const ms = await db.query(`SELECT COALESCE(sum(amount) FILTER (WHERE invoice_id IS NOT NULL), 0) AS invoiced, COALESCE(sum(amount) FILTER (WHERE reached_at IS NOT NULL AND invoice_id IS NULL AND amount > 0), 0) AS to_invoice FROM projects.milestones WHERE project_id = $1`, [p.id]);
  const tasks = await db.query(`SELECT stage, count(*) AS n FROM projects.tasks WHERE project_id = $1 GROUP BY stage`, [p.id]);
  const r = rows[0];
  const out = {
    hours: Number(r.hours), hours_approved: Number(r.hours_approved), hours_submitted: Number(r.hours_submitted), hours_billable: Number(r.hours_billable),
    hours_to_invoice: Number(r.hours_to_invoice), tasks: Object.fromEntries(STAGES.map((st) => [st, Number(tasks.rows.find((t) => t.stage === st)?.n || 0)])),
  };
  if (showMoney) Object.assign(out, { cost: round2(r.cost), to_invoice: round2(Number(r.to_invoice) + Number(ms.rows[0].to_invoice)), invoiced: round2(Number(r.invoiced_time) + Number(ms.rows[0].invoiced)) });
  return out;
}

async function getProject(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const p = await loadProject(pool, s, id);
  const manage = canManage(s, p);
  const [members, milestones] = await Promise.all([
    pool.query(`SELECT m.user_id, u.full_name, u.email, m.bill_rate, (m.user_id = $2) AS is_manager,
                       COALESCE((SELECT sum(hours) FROM projects.timesheets t WHERE t.project_id = m.project_id AND t.user_id = m.user_id), 0) AS hours
                  FROM projects.members m JOIN core.users u ON u.id = m.user_id WHERE m.project_id = $1 ORDER BY (m.user_id = $2) DESC, u.full_name`, [id, p.manager_id]),
    pool.query(`SELECT ms.*, (SELECT count(*) FROM projects.tasks t WHERE t.milestone_id = ms.id AND t.stage <> 'cancelled') AS task_total,
                       (SELECT count(*) FROM projects.tasks t WHERE t.milestone_id = ms.id AND t.stage = 'done') AS task_done
                  FROM projects.milestones ms WHERE ms.project_id = $1 ORDER BY ms.sequence, ms.due_date NULLS LAST, ms.created_at`, [id]),
  ]);
  return {
    data: {
      ...p, can_manage: manage, can_invoice: manage && p.billing_type !== 'non_billable' && can(s, 'sales', 'create') && actionAllowed(s, 'projects.billing.invoice'),
      members: members.rows.map((m) => (manage ? m : { ...m, bill_rate: undefined })), milestones: milestones.rows.map((m) => (manage || p.billing_type === 'non_billable' ? m : { ...m, amount: undefined })),
      stats: await projectStats(pool, p, manage), events: await events(s.organization.id, 'project', id),
    },
  };
}

async function addMember(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req);
  return tx(async (client) => {
    const p = await loadProject(client, s, id, { lock: true });
    if (!canManage(s, p)) fail(403, 'Hanya manajer proyek atau PMO yang dapat mengatur anggota.');
    await assertOrgUser(client, s.organization.id, b.user_id, 'Anggota');
    const rate = b.bill_rate === '' || b.bill_rate === null || b.bill_rate === undefined ? null : decimal(b.bill_rate, { label: 'Tarif tagih', min: 0, max: 1e12, places: 2 });
    const r = await client.query(`INSERT INTO projects.members(organization_id, project_id, user_id, bill_rate) VALUES ($1,$2,$3,$4)
                                  ON CONFLICT (project_id, user_id) DO UPDATE SET bill_rate = EXCLUDED.bill_rate RETURNING (xmax = 0) AS inserted`, [s.organization.id, id, b.user_id, rate]);
    if (r.rows[0].inserted) {
      const u = await client.query(`SELECT full_name FROM core.users WHERE id = $1`, [b.user_id]);
      await logEvent(client, s, 'project', id, 'member', `${u.rows[0].full_name} ditambahkan sebagai anggota`);
      await notify(client, s, b.user_id, `Anda ditambahkan ke proyek ${p.code}`, p.name, `/projects/${id}`);
    }
    return { data: { ok: true } };
  });
}
async function removeMember(req, url, { id, user_id: userId }) {
  const s = await requirePermission(req, M, 'read');
  return tx(async (client) => {
    const p = await loadProject(client, s, id, { lock: true });
    if (!canManage(s, p)) fail(403, 'Hanya manajer proyek atau PMO yang dapat mengatur anggota.');
    if (userId === p.manager_id) fail(409, 'Manajer proyek tidak dapat dikeluarkan dari proyek.');
    const r = await client.query(`DELETE FROM projects.members WHERE project_id = $1 AND user_id = $2 RETURNING user_id`, [id, requireUuid(userId, 'Anggota')]);
    if (!r.rowCount) fail(404, 'Anggota tidak ditemukan.');
    await client.query(`UPDATE projects.tasks SET assignee_id = NULL, updated_at = now() WHERE project_id = $1 AND assignee_id = $2 AND stage NOT IN ('done','cancelled')`, [id, userId]);
    await logEvent(client, s, 'project', id, 'member', 'Anggota dikeluarkan dari proyek; tugas terbukanya tidak lagi ditugaskan');
    return { data: { ok: true } };
  });
}

// -------------------------------------------------------------- milestones
async function saveMilestone(req, url, { id, milestone_id: msId }) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req);
  return tx(async (client) => {
    let projectId = id;
    if (msId) {
      const ms = (await client.query(`SELECT * FROM projects.milestones WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [requireUuid(msId, 'Milestone'), s.organization.id])).rows[0];
      if (!ms) fail(404, 'Milestone tidak ditemukan.');
      projectId = ms.project_id;
      if (ms.invoice_id && b.amount !== undefined && Number(b.amount) !== Number(ms.amount)) fail(409, 'Nilai milestone yang sudah ditagihkan tidak dapat diubah.');
    }
    const p = await loadProject(client, s, projectId);
    if (!canManage(s, p)) fail(403, 'Hanya manajer proyek atau PMO yang dapat mengatur milestone.');
    const v = [text(b.name, { label: 'Nama milestone', max: 200, required: true }), dateValue(b.due_date, { label: 'Target' }), decimal(b.amount, { label: 'Nilai tagihan', min: 0, max: 1e14, places: 2 }), Number.parseInt(b.sequence, 10) || 10];
    if (msId) {
      await client.query(`UPDATE projects.milestones SET name=$2, due_date=$3, amount=$4, sequence=$5 WHERE id=$1`, [msId, ...v]);
      return { data: { id: msId } };
    }
    const { rows } = await client.query(`INSERT INTO projects.milestones(organization_id, project_id, name, due_date, amount, sequence) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [s.organization.id, projectId, ...v]);
    await logEvent(client, s, 'project', projectId, 'milestone', `Milestone "${v[0]}" ditambahkan`);
    return { status: 201, body: { data: { id: rows[0].id } } };
  });
}
async function milestoneAction(req, url, { milestone_id: msId, action }) {
  const s = await requirePermission(req, M, 'read');
  return tx(async (client) => {
    const ms = (await client.query(`SELECT * FROM projects.milestones WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [requireUuid(msId, 'Milestone'), s.organization.id])).rows[0];
    if (!ms) fail(404, 'Milestone tidak ditemukan.');
    const p = await loadProject(client, s, ms.project_id);
    if (!canManage(s, p)) fail(403, 'Hanya manajer proyek atau PMO yang dapat mengatur milestone.');
    if (ms.invoice_id) fail(409, 'Milestone sudah ditagihkan.');
    if (action === 'reach') { await client.query(`UPDATE projects.milestones SET reached_at = now() WHERE id = $1`, [msId]); await logEvent(client, s, 'project', p.id, 'milestone', `Milestone "${ms.name}" tercapai`); }
    else if (action === 'reopen') await client.query(`UPDATE projects.milestones SET reached_at = NULL WHERE id = $1`, [msId]);
    else if (action === 'delete') await client.query(`DELETE FROM projects.milestones WHERE id = $1`, [msId]);
    else fail(404, 'Aksi tidak dikenal.');
    return { data: { id: msId } };
  });
}

// ------------------------------------------------------------------- tasks
const TASK_SELECT = `SELECT t.*, p.code AS project_code, p.name AS project_name, p.manager_id, a.full_name AS assignee_name, ms.name AS milestone_name,
                            COALESCE((SELECT sum(hours) FROM projects.timesheets x WHERE x.task_id = t.id), 0) AS hours_logged,
                            (SELECT count(*) FROM projects.task_comments c WHERE c.task_id = t.id) AS comment_count
                       FROM projects.tasks t JOIN projects.projects p ON p.id = t.project_id LEFT JOIN core.users a ON a.id = t.assignee_id LEFT JOIN projects.milestones ms ON ms.id = t.milestone_id`;

async function listTasks(req, url) {
  const s = await requirePermission(req, M, 'read');
  const values = [s.organization.id, s.user.id];
  const where = ['t.organization_id = $1', visibleSql(s, 2)];
  const projectId = url.searchParams.get('project_id');
  if (projectId) { values.push(requireUuid(projectId, 'Proyek')); where.push(`t.project_id = $${values.length}`); }
  const assignee = url.searchParams.get('assignee');
  if (assignee === 'me') where.push('t.assignee_id = $2');
  else if (assignee) { values.push(requireUuid(assignee, 'Penanggung jawab')); where.push(`t.assignee_id = $${values.length}`); }
  const stage = url.searchParams.get('stage');
  if (stage === 'open') where.push(`t.stage NOT IN ('done','cancelled')`);
  else if (STAGES.includes(stage)) { values.push(stage); where.push(`t.stage = $${values.length}`); }
  else if (!projectId) where.push(`t.stage <> 'cancelled'`);
  if (!projectId) where.push(`p.status IN ('planning','active','on_hold')`);
  const q = (url.searchParams.get('q') || '').trim();
  if (q) { values.push(q); where.push(`t.title ILIKE '%' || $${values.length} || '%'`); }
  const { rows } = await pool.query(`${TASK_SELECT} WHERE ${where.join(' AND ')}
    ORDER BY ${projectId ? 't.sequence, t.number' : `CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, t.due_date NULLS LAST, t.number`} LIMIT 500`, values);
  return { data: rows };
}

async function loadTask(db, s, id, { lock = false } = {}) {
  requireUuid(id, 'Tugas');
  const { rows } = await db.query(`${TASK_SELECT} WHERE t.id = $1 AND t.organization_id = $2 AND ${visibleSql(s, 3)} ${lock ? 'FOR UPDATE OF t' : ''}`, [id, s.organization.id, s.user.id]);
  if (!rows.length) fail(404, 'Tugas tidak ditemukan.');
  return rows[0];
}

async function taskFields(db, s, p, b) {
  const v = {
    title: text(b.title, { label: 'Judul tugas', max: 250, required: true }),
    description: text(b.description, { label: 'Deskripsi', max: 20000 }),
    priority: oneOf(b.priority || 'normal', PRIORITIES, 'Prioritas'),
    assignee_id: b.assignee_id || null,
    milestone_id: b.milestone_id || null,
    due_date: dateValue(b.due_date, { label: 'Tenggat' }),
    planned_hours: decimal(b.planned_hours, { label: 'Estimasi jam', min: 0, max: 100000, places: 2 }),
  };
  if (v.assignee_id && !(await isMember(db, p.id, requireUuid(v.assignee_id, 'Penanggung jawab')))) fail(422, 'Penanggung jawab harus anggota proyek.');
  if (v.milestone_id) {
    const ms = await db.query(`SELECT 1 FROM projects.milestones WHERE id = $1 AND project_id = $2`, [requireUuid(v.milestone_id, 'Milestone'), p.id]);
    if (!ms.rowCount) fail(422, 'Milestone bukan milik proyek ini.');
  }
  return v;
}
function assertCanWork(s, p, member) {
  if (!member && !canManage(s, p)) fail(403, 'Hanya anggota proyek yang dapat mengelola tugas.');
  if (['completed', 'cancelled'].includes(p.status)) fail(409, 'Proyek sudah selesai/dibatalkan.');
}

async function createTask(req) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req);
  return tx(async (client) => {
    const p = await loadProject(client, s, b.project_id, { lock: true });
    assertCanWork(s, p, await isMember(client, p.id, s.user.id));
    const v = await taskFields(client, s, p, b);
    const stage = oneOf(b.stage || 'todo', STAGES.filter((x) => x !== 'cancelled'), 'Tahap');
    const num = (await client.query(`UPDATE projects.projects SET task_seq = task_seq + 1 WHERE id = $1 RETURNING task_seq`, [p.id])).rows[0].task_seq;
    const seq = (await client.query(`SELECT COALESCE(max(sequence), 0) + 10 AS n FROM projects.tasks WHERE project_id = $1 AND stage = $2`, [p.id, stage])).rows[0].n;
    const { rows } = await client.query(
      `INSERT INTO projects.tasks(organization_id, project_id, number, title, description, stage, priority, assignee_id, milestone_id, due_date, planned_hours, sequence, completed_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [s.organization.id, p.id, num, v.title, v.description, stage, v.priority, v.assignee_id, v.milestone_id, v.due_date, v.planned_hours, seq, stage === 'done' ? new Date() : null, s.user.id]);
    await logEvent(client, s, 'task', rows[0].id, 'created', `Tugas ${p.code}-${num} dibuat`);
    await notify(client, s, v.assignee_id, `Tugas baru: ${p.code}-${num}`, v.title, `/projects/tasks/${rows[0].id}`);
    return { status: 201, body: { data: { id: rows[0].id, number: num } } };
  });
}

async function getTask(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const t = await loadTask(pool, s, id);
  const [comments, timesheets] = await Promise.all([
    pool.query(`SELECT c.id, c.body, c.created_at, c.author_id, u.full_name AS author_name FROM projects.task_comments c LEFT JOIN core.users u ON u.id = c.author_id WHERE c.task_id = $1 ORDER BY c.created_at`, [id]),
    pool.query(`SELECT COALESCE(u.full_name, x.worker_name) AS full_name, sum(x.hours) AS hours FROM projects.timesheets x LEFT JOIN core.users u ON u.id = x.user_id WHERE x.task_id = $1 GROUP BY 1 ORDER BY 2 DESC`, [id]),
  ]);
  return { data: { ...t, comments: comments.rows, hours_by_person: timesheets.rows, events: await events(s.organization.id, 'task', id) } };
}

async function updateTask(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req);
  return tx(async (client) => {
    const t = await loadTask(client, s, id, { lock: true });
    const p = await loadProject(client, s, t.project_id);
    assertCanWork(s, p, await isMember(client, p.id, s.user.id));
    const v = await taskFields(client, s, p, b);
    await client.query(`UPDATE projects.tasks SET title=$2, description=$3, priority=$4, assignee_id=$5, milestone_id=$6, due_date=$7, planned_hours=$8, updated_at=now() WHERE id=$1`,
      [id, v.title, v.description, v.priority, v.assignee_id, v.milestone_id, v.due_date, v.planned_hours]);
    if (v.assignee_id !== t.assignee_id) {
      await logEvent(client, s, 'task', id, 'assigned', v.assignee_id ? 'Penanggung jawab diubah' : 'Penanggung jawab dikosongkan');
      await notify(client, s, v.assignee_id, `Tugas ditugaskan kepada Anda: ${t.project_code}-${t.number}`, v.title, `/projects/tasks/${id}`);
    } else await logEvent(client, s, 'task', id, 'updated', 'Tugas diperbarui');
    return { data: { id } };
  });
}

/** Move a task to a stage (and position): kanban drag & drop. */
async function moveTask(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req);
  return tx(async (client) => {
    const t = await loadTask(client, s, id, { lock: true });
    const p = await loadProject(client, s, t.project_id);
    assertCanWork(s, p, await isMember(client, p.id, s.user.id));
    const stage = oneOf(b.stage, STAGES, 'Tahap');
    if (stage === 'cancelled' && !canManage(s, p) && t.created_by !== s.user.id) fail(403, 'Hanya manajer proyek atau pembuat tugas yang dapat membatalkan tugas.');
    // Place before `before_id` (same stage) or at the end of the column.
    const ids = (await client.query(`SELECT id FROM projects.tasks WHERE project_id = $1 AND stage = $2 AND id <> $3 ORDER BY sequence, number`, [p.id, stage, id])).rows.map((r) => r.id);
    const at = b.before_id && ids.includes(b.before_id) ? ids.indexOf(b.before_id) : ids.length;
    ids.splice(at, 0, id);
    for (let i = 0; i < ids.length; i++) await client.query(`UPDATE projects.tasks SET sequence = $2 WHERE id = $1`, [ids[i], (i + 1) * 10]);
    if (stage !== t.stage) {
      await client.query(`UPDATE projects.tasks SET stage = $2::varchar, completed_at = CASE WHEN $2::varchar = 'done' THEN now() ELSE NULL END, updated_at = now() WHERE id = $1`, [id, stage]);
      await logEvent(client, s, 'task', id, 'stage', `Tahap: ${STAGE_LABEL[t.stage]} → ${STAGE_LABEL[stage]}`);
      if (stage === 'review' || stage === 'done') await notify(client, s, p.manager_id, `${t.project_code}-${t.number} → ${STAGE_LABEL[stage]}`, t.title, `/projects/tasks/${id}`);
    }
    return { data: { id, stage } };
  });
}

async function addComment(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req);
  return tx(async (client) => {
    const t = await loadTask(client, s, id);
    const p = await loadProject(client, s, t.project_id);
    if (!(await isMember(client, p.id, s.user.id)) && !canManage(s, p)) fail(403, 'Hanya anggota proyek yang dapat berkomentar.');
    const body = text(b.body, { label: 'Komentar', max: 4000, required: true });
    const { rows } = await client.query(`INSERT INTO projects.task_comments(organization_id, task_id, body, author_id) VALUES ($1,$2,$3,$4) RETURNING id`, [s.organization.id, id, body, s.user.id]);
    for (const u of new Set([t.assignee_id, t.created_by].filter(Boolean))) await notify(client, s, u, `Komentar baru di ${t.project_code}-${t.number}`, body.slice(0, 200), `/projects/tasks/${id}`);
    return { status: 201, body: { data: { id: rows[0].id } } };
  });
}

// --------------------------------------------------------------- timesheets
/** Projects the user can log time on: member of an open project. */
async function loggableProjects(db, s) {
  const { rows } = await db.query(
    `SELECT p.id, p.code, p.name, p.billing_type, p.status, p.open_to_all FROM projects.projects p
      WHERE p.organization_id = $1 AND p.status IN ('planning','active','on_hold')
        AND (p.open_to_all OR EXISTS (SELECT 1 FROM projects.members m WHERE m.project_id = p.id AND m.user_id = $2)) ORDER BY lower(p.name)`, [s.organization.id, s.user.id]);
  const tasks = rows.length ? await db.query(
    `SELECT id, project_id, number, title, stage FROM projects.tasks WHERE project_id = ANY($1::uuid[]) AND stage NOT IN ('cancelled') ORDER BY number`, [rows.map((r) => r.id)]) : { rows: [] };
  return rows.map((p) => ({ ...p, tasks: tasks.rows.filter((t) => t.project_id === p.id) }));
}

function weekStart(value) {
  const start = dateValue(value || mondayOf(today()), { label: 'Minggu', required: true });
  if (mondayOf(start) !== start) fail(422, 'Awal minggu harus hari Senin.');
  return start;
}

async function getWeek(req, url) {
  const s = await requirePermission(req, M, 'read');
  const start = weekStart(url.searchParams.get('start'));
  const end = addDays(start, 6);
  const [entries, projectsRows, off] = await Promise.all([
    pool.query(`SELECT x.id, x.project_id, x.task_id, x.work_date, x.hours, x.description, x.billable, x.status, x.reject_reason, x.invoice_id IS NOT NULL AS invoiced,
                       p.code AS project_code, p.name AS project_name, t.number AS task_number, t.title AS task_title
                  FROM projects.timesheets x JOIN projects.projects p ON p.id = x.project_id LEFT JOIN projects.tasks t ON t.id = x.task_id
                 WHERE x.organization_id = $1 AND x.user_id = $2 AND x.work_date BETWEEN $3 AND $4 ORDER BY p.code, t.number NULLS FIRST`, [s.organization.id, s.user.id, start, end]),
    loggableProjects(pool, s),
    hr.leaveAndHolidays(s.organization.id, s.user.id, start, end),
  ]);
  const rowsByKey = new Map();
  for (const e of entries.rows) {
    const k = `${e.project_id}|${e.task_id || ''}`;
    if (!rowsByKey.has(k)) rowsByKey.set(k, { project_id: e.project_id, project_code: e.project_code, project_name: e.project_name, task_id: e.task_id, task_number: e.task_number, task_title: e.task_title, cells: {} });
    rowsByKey.get(k).cells[e.work_date] = { id: e.id, hours: Number(e.hours), description: e.description, status: e.status, reject_reason: e.reject_reason, invoiced: e.invoiced };
  }
  const days = [...Array(7)].map((_, i) => addDays(start, i));
  const off2 = days.map((d) => {
    const h = off.holidays.find((x) => x.holiday_date === d);
    const l = off.leave.find((x) => x.date_from <= d && x.date_to >= d);
    return { date: d, holiday: h?.name || null, leave: l ? `${l.leave_type_name}${l.status === 'submitted' ? ' (menunggu)' : ''}` : null };
  });
  const statuses = new Set(entries.rows.map((e) => e.status));
  return {
    data: {
      week_start: start, week_end: end, days: off2, rows: [...rowsByKey.values()], projects: projectsRows,
      state: !entries.rows.length ? 'empty' : statuses.has('draft') ? 'draft' : statuses.has('submitted') ? 'submitted' : 'approved',
      rejected: entries.rows.some((e) => e.status === 'draft' && e.reject_reason),
    },
  };
}

async function saveWeek(req) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req, 1048576);
  const start = weekStart(b.week_start);
  const end = addDays(start, 6);
  if (!Array.isArray(b.cells) || b.cells.length > 700) fail(422, 'Data timesheet tidak valid.');
  return tx(async (client) => {
    const projects = new Map((await loggableProjects(client, s)).map((p) => [p.id, p]));
    let changed = 0;
    for (const [i, c] of b.cells.entries()) {
      const label = `Baris ${i + 1}`;
      const date = dateValue(c.work_date, { label: `${label}: tanggal`, required: true });
      if (date < start || date > end) fail(422, `${label}: tanggal di luar minggu ini.`);
      const hours = decimal(c.hours, { label: `${label}: jam`, min: 0, max: 24, places: 2 });
      const description = text(c.description, { label: `${label}: keterangan`, max: 1000 });
      const taskId = c.task_id || null;
      const existing = (await client.query(
        `SELECT * FROM projects.timesheets WHERE user_id = $1 AND project_id = $2 AND COALESCE(task_id, '${NIL}'::uuid) = COALESCE($3::uuid, '${NIL}'::uuid) AND work_date = $4 FOR UPDATE`,
        [s.user.id, requireUuid(c.project_id, `${label}: proyek`), taskId && requireUuid(taskId, `${label}: tugas`), date])).rows[0];
      if (existing && existing.status !== 'draft') {
        if (Number(existing.hours) !== hours || existing.description !== description) fail(409, `Entri ${date} sudah diajukan/disetujui dan tidak dapat diubah.`);
        continue;
      }
      if (!hours) { if (existing) { await client.query(`DELETE FROM projects.timesheets WHERE id = $1`, [existing.id]); changed++; } continue; }
      if (existing) {
        if (Number(existing.hours) === hours && existing.description === description) continue;
        await client.query(`UPDATE projects.timesheets SET hours = $2, description = $3, updated_at = now() WHERE id = $1`, [existing.id, hours, description]);
        changed++; continue;
      }
      const p = projects.get(c.project_id);
      if (!p) fail(403, `${label}: Anda bukan anggota proyek ini atau proyek sudah ditutup.`);
      if (taskId && !p.tasks.some((t) => t.id === taskId)) fail(422, `${label}: tugas bukan milik proyek ini.`);
      await client.query(`INSERT INTO projects.timesheets(organization_id, user_id, project_id, task_id, work_date, hours, description, billable, worker_name, entered_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$2)`,
        [s.organization.id, s.user.id, p.id, taskId, date, hours, description, p.billing_type === 'time_material', s.user.full_name]);
      changed++;
    }
    const over = await client.query(`SELECT work_date, sum(hours) AS h FROM projects.timesheets WHERE user_id = $1 AND organization_id = $2 AND work_date BETWEEN $3 AND $4 GROUP BY work_date HAVING sum(hours) > 24`, [s.user.id, s.organization.id, start, end]);
    if (over.rowCount) fail(422, `Total jam pada ${over.rows[0].work_date} melebihi 24 jam.`);
    return { data: { changed } };
  });
}

async function submitWeek(req) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req);
  const start = weekStart(b.week_start);
  return tx(async (client) => {
    const { rows } = await client.query(
      `UPDATE projects.timesheets SET status = 'submitted', submitted_at = now(), reject_reason = '', updated_at = now()
        WHERE organization_id = $1 AND user_id = $2 AND status = 'draft' AND work_date BETWEEN $3 AND $4 RETURNING project_id, hours`, [s.organization.id, s.user.id, start, addDays(start, 6)]);
    if (!rows.length) fail(409, 'Tidak ada entri draft pada minggu ini.');
    const managers = await client.query(`SELECT DISTINCT manager_id FROM projects.projects WHERE id = ANY($1::uuid[])`, [[...new Set(rows.map((r) => r.project_id))]]);
    const total = round2(rows.reduce((a, r) => a + Number(r.hours), 0));
    for (const m of managers.rows) await notify(client, s, m.manager_id, `Timesheet menunggu persetujuan`, `${s.user.full_name || 'Anggota tim'} · minggu ${start} · ${total} jam`, '/projects/timesheets/approvals');
    return { data: { submitted: rows.length, hours: total } };
  });
}

/** Entries the session may approve: PMO all; managers their projects' entries; never one's own unless org admin. */
function approverScope(s, values) {
  const parts = [];
  if (!isPmo(s)) parts.push(`p.manager_id = $${values.indexOf(s.user.id) + 1}`);
  if (!s.isOrgAdmin) parts.push(`x.user_id IS DISTINCT FROM $${values.indexOf(s.user.id) + 1}`);
  return parts.length ? parts.join(' AND ') : `$${values.indexOf(s.user.id) + 1}::uuid IS NOT NULL`;
}

const ENTRY_SELECT = `SELECT x.id, x.user_id, x.employee_id, COALESCE(x.user_id, x.employee_id) AS worker_key, COALESCE(u.full_name, x.worker_name) AS user_name, x.entered_by, x.project_id, p.code AS project_code, p.name AS project_name, x.task_id, t.number AS task_number, t.title AS task_title,
                             x.work_date, x.hours, x.description, x.billable, x.status, x.reject_reason, x.submitted_at, x.approved_at, ap.full_name AS approved_by_name,
                             x.cost_rate, x.bill_rate, x.invoice_id, x.invoice_number
                        FROM projects.timesheets x JOIN projects.projects p ON p.id = x.project_id LEFT JOIN core.users u ON u.id = x.user_id
                        LEFT JOIN projects.tasks t ON t.id = x.task_id LEFT JOIN core.users ap ON ap.id = x.approved_by`;

async function listApprovals(req, url) {
  const s = await requirePermission(req, M, 'read');
  const values = [s.organization.id, s.user.id];
  const status = url.searchParams.get('status') || 'submitted';
  values.push(oneOf(status, ['submitted', 'approved'], 'Status'));
  const where = [`x.organization_id = $1`, `x.status = $3`, approverScope(s, values)];
  if (status === 'approved') where.push(`x.approved_at > now() - interval '45 days'`);
  const { rows } = await pool.query(`${ENTRY_SELECT} WHERE ${where.join(' AND ')} ORDER BY COALESCE(u.full_name, x.worker_name), x.work_date, p.code LIMIT 1000`, values);
  // Group per person and week for the approval screen.
  const groups = new Map();
  for (const r of rows) {
    const wk = mondayOf(r.work_date);
    const k = `${r.worker_key}|${wk}`;
    if (!groups.has(k)) groups.set(k, { user_id: r.user_id, employee_id: r.employee_id, user_name: r.user_name, week_start: wk, hours: 0, billable_hours: 0, entries: [] });
    const g = groups.get(k);
    g.hours = round2(g.hours + Number(r.hours)); if (r.billable) g.billable_hours = round2(g.billable_hours + Number(r.hours));
    g.entries.push({ ...r, cost_rate: undefined });
  }
  return { data: [...groups.values()].sort((a, b) => a.week_start.localeCompare(b.week_start) || a.user_name.localeCompare(b.user_name)) };
}

async function approvalAction(req, url, { action }) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req, 1048576);
  oneOf(action, ['approve', 'reject', 'reopen'], 'Aksi');
  if (!Array.isArray(b.ids) || !b.ids.length || b.ids.length > 1000) fail(422, 'Pilih entri timesheet.');
  b.ids.forEach((id) => requireUuid(id, 'Entri'));
  const reason = action === 'reject' ? text(b.reason, { label: 'Alasan penolakan', max: 500, required: true }) : '';
  return tx(async (client) => {
    const values = [s.organization.id, s.user.id, b.ids];
    const { rows } = await client.query(
      `SELECT x.*, p.code AS project_code, p.default_bill_rate, m.bill_rate AS member_rate, r.cost_rate AS person_cost, r.bill_rate AS person_bill
         FROM projects.timesheets x JOIN projects.projects p ON p.id = x.project_id
         LEFT JOIN projects.members m ON m.project_id = x.project_id AND m.user_id = x.user_id
         LEFT JOIN projects.rates r ON r.organization_id = x.organization_id AND r.user_id = x.user_id
        WHERE x.organization_id = $1 AND x.id = ANY($3::uuid[]) AND ${approverScope(s, values)} FOR UPDATE OF x`, values);
    if (rows.length !== b.ids.length) fail(403, 'Sebagian entri tidak ditemukan atau bukan wewenang Anda (entri milik sendiri disetujui oleh PMO/manajer lain).');
    const notifyUsers = new Map();
    for (const x of rows) {
      if (action === 'approve') {
        if (x.status !== 'submitted') fail(409, 'Hanya entri yang diajukan yang dapat disetujui.');
        const billRate = x.member_rate !== null ? Number(x.member_rate) : Number(x.default_bill_rate) > 0 ? Number(x.default_bill_rate) : Number(x.person_bill || 0);
        await client.query(`UPDATE projects.timesheets SET status = 'approved', approved_by = $2, approved_at = now(), cost_rate = $3, bill_rate = $4, updated_at = now() WHERE id = $1`,
          [x.id, s.user.id, Number(x.person_cost || 0), billRate]);
      } else if (action === 'reject') {
        if (x.status !== 'submitted') fail(409, 'Hanya entri yang diajukan yang dapat ditolak.');
        await client.query(`UPDATE projects.timesheets SET status = 'draft', reject_reason = $2, submitted_at = NULL, updated_at = now() WHERE id = $1`, [x.id, reason]);
      } else {
        if (x.status !== 'approved') fail(409, 'Hanya entri yang disetujui yang dapat dibuka kembali.');
        if (x.invoice_id) fail(409, 'Entri yang sudah ditagihkan tidak dapat dibuka kembali.');
        await client.query(`UPDATE projects.timesheets SET status = 'draft', approved_by = NULL, approved_at = NULL, cost_rate = 0, bill_rate = 0, reject_reason = 'Dibuka kembali untuk koreksi', updated_at = now() WHERE id = $1`, [x.id]);
      }
      notifyUsers.set(x.user_id, round2((notifyUsers.get(x.user_id) || 0) + Number(x.hours)));
    }
    const title = { approve: 'Timesheet disetujui', reject: 'Timesheet ditolak', reopen: 'Timesheet dibuka kembali untuk koreksi' }[action];
    for (const [u, h] of notifyUsers) await notify(client, s, u, title, `${h} jam${reason ? ' · ' + reason : ''}`, '/projects/timesheets');
    await audit(client, s, { action: action.toUpperCase(), resourceType: 'projects.timesheet', summary: `${title}: ${rows.length} entries`, metadata: { count: rows.length }, moduleKey: M });
    return { data: { count: rows.length } };
  });
}

/** Timesheet entries and analysis. Scope: own entries; managers their projects; PMO all. */
function entryFilters(s, url) {
  const values = [s.organization.id, s.user.id];
  const where = ['x.organization_id = $1'];
  where.push(isPmo(s) ? '$2::uuid IS NOT NULL' : `(x.user_id = $2 OR x.entered_by = $2 OR p.manager_id = $2)`);
  const add = (v, sql) => { values.push(v); where.push(sql.replace('?', `$${values.length}`)); };
  const from = dateValue(url.searchParams.get('date_from'), { label: 'Dari' }); if (from) add(from, 'x.work_date >= ?');
  const to = dateValue(url.searchParams.get('date_to'), { label: 'Sampai' }); if (to) add(to, 'x.work_date <= ?');
  const pid = url.searchParams.get('project_id'); if (pid) add(requireUuid(pid, 'Proyek'), 'x.project_id = ?');
  const uid = url.searchParams.get('user_id'); if (uid === 'me') where.push('x.user_id = $2'); else if (uid) add(requireUuid(uid, 'Personel'), 'x.user_id = ?');
  const st = url.searchParams.get('status'); if (st) add(oneOf(st, ['draft', 'submitted', 'approved'], 'Status'), 'x.status = ?');
  const bill = url.searchParams.get('billable'); if (bill === '1') where.push('x.billable'); else if (bill === '0') where.push('NOT x.billable');
  if (url.searchParams.get('uninvoiced') === '1') where.push(`x.status = 'approved' AND x.billable AND x.invoice_id IS NULL`);
  return { values, where: where.join(' AND ') };
}
const moneyVisible = (s, row) => isPmo(s) || row.manager_id === s.user.id;

async function listEntries(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url, { defaultLimit: 50, maxLimit: 200 });
  const { values, where } = entryFilters(s, url);
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n, COALESCE(sum(x.hours), 0) AS hours, COALESCE(sum(x.hours) FILTER (WHERE x.billable), 0) AS billable FROM projects.timesheets x JOIN projects.projects p ON p.id = x.project_id WHERE ${where}`, values),
    pool.query(`${ENTRY_SELECT.replace('x.cost_rate,', 'x.cost_rate, p.manager_id,')} WHERE ${where} ORDER BY x.work_date DESC, COALESCE(u.full_name, x.worker_name), p.code LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  const c = count.rows[0];
  return {
    data: rows.rows.map((r) => (moneyVisible(s, r) ? r : { ...r, cost_rate: undefined, bill_rate: undefined })),
    totals: { hours: Number(c.hours), billable: Number(c.billable) }, pagination: pagination(page, limit, Number(c.n)),
  };
}

async function analysis(req, url) {
  const s = await requirePermission(req, M, 'read');
  const group = oneOf(url.searchParams.get('group') || 'project', ['project', 'user', 'week', 'task'], 'Pengelompokan');
  const { values, where } = entryFilters(s, url);
  const key = { project: `p.code || ' · ' || p.name`, user: 'COALESCE(u.full_name, x.worker_name)', week: `to_char(date_trunc('week', x.work_date), 'YYYY-MM-DD')`, task: `p.code || '-' || COALESCE(t.number::text, '—') || ' · ' || COALESCE(t.title, 'Tanpa tugas')` }[group];
  const money = isPmo(s);
  const { rows } = await pool.query(
    `SELECT ${key} AS label, sum(x.hours) AS hours, COALESCE(sum(x.hours) FILTER (WHERE x.billable), 0) AS billable_hours,
            COALESCE(sum(x.hours) FILTER (WHERE x.status = 'approved'), 0) AS approved_hours,
            COALESCE(sum(x.hours * x.cost_rate) FILTER (WHERE x.status = 'approved'), 0) AS cost,
            COALESCE(sum(x.hours * x.bill_rate) FILTER (WHERE x.status = 'approved' AND x.billable), 0) AS value
       FROM projects.timesheets x JOIN projects.projects p ON p.id = x.project_id LEFT JOIN core.users u ON u.id = x.user_id LEFT JOIN projects.tasks t ON t.id = x.task_id
      WHERE ${where} GROUP BY 1 ORDER BY ${group === 'week' ? '1' : '2 DESC'} LIMIT 300`, values);
  return { data: rows.map((r) => ({ label: r.label, hours: Number(r.hours), billable_hours: Number(r.billable_hours), approved_hours: Number(r.approved_hours), ...(money ? { cost: round2(r.cost), value: round2(r.value) } : {}) })), money, currency: await baseCurrency(s.organization.id) };
}

function csvCell(v) { if (v === null || v === undefined) return ''; let x = String(v); if (/^[=+\-@\t\r]/.test(x)) x = `'${x}`; return /[",\n\r]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; }
async function exportEntries(req, url, params, res) {
  const s = await requirePermission(req, M, 'export');
  const { values, where } = entryFilters(s, url);
  const { rows } = await pool.query(`${ENTRY_SELECT.replace('x.cost_rate,', 'x.cost_rate, p.manager_id,')} WHERE ${where} ORDER BY x.work_date, COALESCE(u.full_name, x.worker_name) LIMIT 50000`, values);
  const cols = ['work_date', 'user_name', 'project_code', 'project_name', 'task_number', 'task_title', 'hours', 'billable', 'status', 'description', 'bill_rate', 'invoice_number'];
  const lines = [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(c === 'bill_rate' && !moneyVisible(s, r) ? '' : r[c])).join(','))];
  await audit(null, s, { action: 'EXPORT', resourceType: 'projects.timesheet', summary: `Exported ${rows.length} timesheet entries`, moduleKey: M });
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `attachment; filename="orva-timesheet-${today()}.csv"` });
  res.end('﻿' + lines.join('\r\n'));
}

// ------------------------------------------------------------------ billing
async function billingPreview(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const p = await loadProject(pool, s, id);
  if (!canManage(s, p)) fail(403, 'Hanya manajer proyek atau PMO yang dapat melihat penagihan.');
  const [time, milestones, invoices] = await Promise.all([
    pool.query(`SELECT t.id AS task_id, COALESCE(p2.code || '-' || t.number || ' · ' || t.title, 'Tanpa tugas') AS label, COALESCE(u.full_name, x.worker_name) AS user_name, x.bill_rate,
                       sum(x.hours) AS hours, min(x.work_date) AS date_from, max(x.work_date) AS date_to
                  FROM projects.timesheets x LEFT JOIN core.users u ON u.id = x.user_id LEFT JOIN projects.tasks t ON t.id = x.task_id LEFT JOIN projects.projects p2 ON p2.id = t.project_id
                 WHERE x.project_id = $1 AND x.status = 'approved' AND x.billable AND x.invoice_id IS NULL GROUP BY 1, 2, 3, 4 ORDER BY 2, 3`, [id]),
    pool.query(`SELECT id, name, amount, reached_at, due_date FROM projects.milestones WHERE project_id = $1 AND invoice_id IS NULL AND amount > 0 ORDER BY sequence, due_date NULLS LAST`, [id]),
    pool.query(`SELECT invoice_id, max(invoice_number) AS invoice_number, sum(amount) AS amount, max(kind) AS kind FROM (
                  SELECT invoice_id, invoice_number, hours * bill_rate AS amount, 'Timesheet' AS kind FROM projects.timesheets WHERE project_id = $1 AND invoice_id IS NOT NULL
                  UNION ALL SELECT invoice_id, invoice_number, amount, 'Milestone' FROM projects.milestones WHERE project_id = $1 AND invoice_id IS NOT NULL) z GROUP BY invoice_id`, [id]),
  ]);
  return {
    data: {
      time: time.rows.map((r) => ({ ...r, hours: Number(r.hours), bill_rate: Number(r.bill_rate), amount: round2(Number(r.hours) * Number(r.bill_rate)) })),
      milestones: milestones.rows, invoices: invoices.rows.map((r) => ({ ...r, amount: round2(r.amount), link: `/sales/invoices/${r.invoice_id}` })),
      can_invoice: p.billing_type !== 'non_billable' && can(s, 'sales', 'create') && actionAllowed(s, 'projects.billing.invoice'), currency: p.currency,
      taxes: can(s, 'sales', 'read') ? (await sales.getTaxes(s.organization.id)).filter((t) => t.active) : [],
    },
  };
}

async function createInvoice(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  if (!can(s, 'sales', 'create')) fail(403, 'Membuat invoice memerlukan akses create pada modul Sales.');
  const b = await readJson(req);
  const mode = oneOf(b.mode, ['timesheet', 'milestone'], 'Jenis tagihan');
  return tx(async (client) => {
    const p = await loadProject(client, s, id, { lock: true });
    if (!canManage(s, p)) fail(403, 'Hanya manajer proyek atau PMO yang dapat menagih proyek.');
    if (p.billing_type === 'non_billable' || !p.customer_id) fail(409, 'Proyek ini tidak ditagihkan ke customer.');
    const taxId = b.tax_id || null;
    let lines; let mark;
    if (mode === 'timesheet') {
      const to = dateValue(b.date_to, { label: 'Tagih sampai tanggal' }) || today();
      const group = oneOf(b.group_by || 'task', ['task', 'user', 'project'], 'Rincian per');
      const { rows } = await client.query(
        `SELECT x.id, x.hours, x.bill_rate, x.work_date, COALESCE(u.full_name, x.worker_name) AS user_name, t.number AS task_number, t.title AS task_title
           FROM projects.timesheets x LEFT JOIN core.users u ON u.id = x.user_id LEFT JOIN projects.tasks t ON t.id = x.task_id
          WHERE x.project_id = $1 AND x.status = 'approved' AND x.billable AND x.invoice_id IS NULL AND x.work_date <= $2 ORDER BY x.work_date FOR UPDATE OF x`, [id, to]);
      if (!rows.length) fail(409, 'Tidak ada jam kerja disetujui yang belum ditagihkan sampai tanggal tersebut.');
      const zero = rows.find((r) => Number(r.bill_rate) <= 0);
      if (zero) fail(422, `Tarif tagih untuk ${zero.user_name} belum diatur (0). Atur tarif anggota/proyek, buka kembali dan setujui ulang entri tersebut.`);
      const dmy = (iso) => iso.split('-').reverse().join('/');
      const period = `${dmy(rows[0].work_date)} s.d. ${dmy(rows[rows.length - 1].work_date)}`;
      const groups = new Map();
      for (const r of rows) {
        const label = group === 'user' ? r.user_name : group === 'project' ? p.name : r.task_number ? `${p.code}-${r.task_number} ${r.task_title}` : `${p.name} (umum)`;
        const k = `${label}|${r.bill_rate}`;
        if (!groups.has(k)) groups.set(k, { description: `${label} — jasa ${period}`, quantity: 0, uom_name: 'Jam', unit_price: Number(r.bill_rate), tax_id: taxId });
        groups.get(k).quantity = round2(groups.get(k).quantity + Number(r.hours));
      }
      lines = [...groups.values()];
      mark = async (inv) => client.query(`UPDATE projects.timesheets SET invoice_id = $2, updated_at = now() WHERE id = ANY($1::uuid[])`, [rows.map((r) => r.id), inv.id]);
    } else {
      if (!Array.isArray(b.milestone_ids) || !b.milestone_ids.length) fail(422, 'Pilih milestone yang ditagihkan.');
      const { rows } = await client.query(`SELECT * FROM projects.milestones WHERE project_id = $1 AND id = ANY($2::uuid[]) FOR UPDATE`, [id, b.milestone_ids.map((m) => requireUuid(m, 'Milestone'))]);
      if (rows.length !== b.milestone_ids.length) fail(404, 'Milestone tidak ditemukan.');
      for (const m of rows) {
        if (m.invoice_id) fail(409, `Milestone "${m.name}" sudah ditagihkan.`);
        if (!m.reached_at) fail(409, `Milestone "${m.name}" belum tercapai.`);
        if (Number(m.amount) <= 0) fail(422, `Milestone "${m.name}" tidak memiliki nilai tagihan.`);
      }
      lines = rows.map((m) => ({ description: `${p.code} · ${p.name} — Milestone: ${m.name}`, quantity: 1, uom_name: 'Lot', unit_price: Number(m.amount), tax_id: taxId }));
      mark = async (inv) => client.query(`UPDATE projects.milestones SET invoice_id = $2 WHERE id = ANY($1::uuid[])`, [rows.map((m) => m.id), inv.id]);
    }
    const inv = await sales.createDraftInvoice(client, s, { customer_id: p.customer_id, lines, notes: `Proyek ${p.code} · ${p.name}`, source_label: `proyek ${p.code}` });
    await mark(inv);
    await logEvent(client, s, 'project', id, 'invoiced', `Invoice draft dibuat (${mode === 'timesheet' ? 'timesheet' : 'milestone'}) senilai ${inv.amount_total.toLocaleString('id-ID')} ${inv.currency}`);
    return { status: 201, body: { data: inv } };
  });
}

// -------------------------------------------------------------------- rates
async function listRates(req) {
  const s = await requirePermission(req, M, 'read');
  if (!isPmo(s)) fail(403, 'Tarif personel hanya dapat dilihat PMO.');
  const { rows } = await pool.query(
    `SELECT u.id AS user_id, u.full_name, u.email, COALESCE(r.cost_rate, 0) AS cost_rate, COALESCE(r.bill_rate, 0) AS bill_rate, r.updated_at
       FROM core.users u JOIN core.memberships m ON m.user_id = u.id LEFT JOIN projects.rates r ON r.organization_id = m.organization_id AND r.user_id = u.id
      WHERE m.organization_id = $1 AND m.status = 'active' ORDER BY u.full_name`, [s.organization.id]);
  return { data: rows, currency: await baseCurrency(s.organization.id) };
}
async function saveRate(req, url, { user_id: userId }) {
  const s = await requirePermission(req, M, 'read');
  if (!isPmo(s)) fail(403, 'Tarif personel hanya dapat diubah PMO.');
  const b = await readJson(req);
  await assertOrgUser(pool, s.organization.id, userId, 'Personel');
  const cost = decimal(b.cost_rate, { label: 'Biaya per jam', min: 0, max: 1e12, places: 2 });
  const bill = decimal(b.bill_rate, { label: 'Tarif tagih per jam', min: 0, max: 1e12, places: 2 });
  await pool.query(`INSERT INTO projects.rates(organization_id, user_id, cost_rate, bill_rate, updated_by) VALUES ($1,$2,$3,$4,$5)
                    ON CONFLICT (organization_id, user_id) DO UPDATE SET cost_rate = EXCLUDED.cost_rate, bill_rate = EXCLUDED.bill_rate, updated_by = EXCLUDED.updated_by, updated_at = now()`,
  [s.organization.id, userId, cost, bill, s.user.id]);
  await audit(null, s, { action: 'UPDATE', resourceType: 'projects.rate', resourceId: userId, summary: 'Updated personnel hourly rates', moduleKey: M });
  return { data: { ok: true } };
}

// ----------------------------------------------------------- misc & overview
async function users(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(`SELECT u.id, u.full_name, u.email FROM core.users u JOIN core.memberships m ON m.user_id = u.id WHERE m.organization_id = $1 AND m.status = 'active' ORDER BY u.full_name`, [s.organization.id]);
  return { data: rows };
}
async function customers(req, url) {
  const s = await requirePermission(req, M, 'read');
  return { data: await crm.searchCustomers(s.organization.id, (url.searchParams.get('q') || '').trim(), 20) };
}

async function computeOverview(s) {
  const org = s.organization.id; const u = s.user.id; const week = mondayOf(today());
  const values = [org, u];
  const vis = visibleSql(s, 2);
  const { rows } = await pool.query(
    `SELECT (SELECT count(*) FROM projects.projects p WHERE p.organization_id = $1 AND p.status = 'active' AND ${vis}) AS active_projects,
            (SELECT count(*) FROM projects.tasks t JOIN projects.projects p ON p.id = t.project_id WHERE t.organization_id = $1 AND t.assignee_id = $2 AND t.stage NOT IN ('done','cancelled') AND p.status IN ('planning','active','on_hold')) AS my_open_tasks,
            (SELECT count(*) FROM projects.tasks t JOIN projects.projects p ON p.id = t.project_id WHERE t.organization_id = $1 AND t.assignee_id = $2 AND t.stage NOT IN ('done','cancelled') AND t.due_date < CURRENT_DATE AND p.status IN ('planning','active','on_hold')) AS my_overdue_tasks,
            (SELECT COALESCE(sum(hours), 0) FROM projects.timesheets WHERE organization_id = $1 AND user_id = $2 AND work_date BETWEEN '${week}' AND '${addDays(week, 6)}') AS my_week_hours,
            (SELECT count(*) FROM projects.timesheets x JOIN projects.projects p ON p.id = x.project_id WHERE x.organization_id = $1 AND x.status = 'submitted' AND ${approverScope(s, values)}) AS to_approve,
            (SELECT COALESCE(sum(x.hours * x.bill_rate), 0) FROM projects.timesheets x JOIN projects.projects p ON p.id = x.project_id WHERE x.organization_id = $1 AND x.status = 'approved' AND x.billable AND x.invoice_id IS NULL AND ${isPmo(s) ? 'true' : 'p.manager_id = $2'}) AS to_invoice`, values);
  const risk = await pool.query(
    `SELECT p.id, p.code, p.name, p.end_date, p.budget_hours, ${PROJECT_STATS} FROM projects.projects p
      WHERE p.organization_id = $1 AND p.status IN ('active','on_hold') AND ${vis}
        AND ((p.end_date IS NOT NULL AND p.end_date < CURRENT_DATE) OR (p.budget_hours > 0 AND (SELECT COALESCE(sum(hours), 0) FROM projects.timesheets ts WHERE ts.project_id = p.id) > p.budget_hours * 0.9)
             OR EXISTS (SELECT 1 FROM projects.tasks t WHERE t.project_id = p.id AND t.stage NOT IN ('done','cancelled') AND t.due_date < CURRENT_DATE))
      ORDER BY p.end_date NULLS LAST LIMIT 8`, values);
  return { ...rows[0], at_risk: risk.rows, week_start: week, currency: await baseCurrency(org), is_pmo: isPmo(s) };
}
async function overview(req) {
  const s = await requirePermission(req, M, 'read');
  return { data: await computeOverview(s) };
}


// ------------------------------------------------------ contract for modules
/** Projects contract for other modules (e.g. Service ticket time). */
export const contract = {
  /** Open projects the signed-in user may log time on. */
  async loggableProjects(session, db = pool) {
    return (await loggableProjects(db, session)).map((p) => ({ id: p.id, code: p.code, name: p.name, billing_type: p.billing_type }));
  },
  /**
   * Add hours to the user's own draft timesheet cell (project, no task, day).
   * Returns the timesheet entry id. Throws 422/409 when the user cannot log there.
   */
  async logTime(client, session, { project_id, work_date, hours, description = '' }) {
    const p = (await loggableProjects(client, session)).find((x) => x.id === project_id);
    if (!p) fail(422, 'Anda bukan anggota proyek layanan yang diatur untuk timesheet, atau proyek sudah ditutup.');
    const h = decimal(hours, { label: 'Jam', min: 0.25, max: 24, places: 2, required: true });
    const desc = text(description, { label: 'Keterangan', max: 1000 });
    const ex = (await client.query(
      `SELECT * FROM projects.timesheets WHERE user_id = $1 AND project_id = $2 AND task_id IS NULL AND work_date = $3 FOR UPDATE`, [session.user.id, p.id, work_date])).rows[0];
    let id;
    if (ex) {
      if (ex.status !== 'draft') fail(409, 'Timesheet pada proyek & tanggal ini sudah diajukan/disetujui.');
      await client.query(`UPDATE projects.timesheets SET hours = hours + $2, description = left(concat_ws('; ', NULLIF(description, ''), NULLIF($3, '')), 1000), updated_at = now() WHERE id = $1`, [ex.id, h, desc]);
      id = ex.id;
    } else {
      id = (await client.query(`INSERT INTO projects.timesheets(organization_id, user_id, project_id, work_date, hours, description, billable, worker_name, entered_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$2) RETURNING id`,
        [session.organization.id, session.user.id, p.id, work_date, h, desc, p.billing_type === 'time_material', session.user.full_name])).rows[0].id;
    }
    const day = await client.query(`SELECT sum(hours) AS h FROM projects.timesheets WHERE organization_id = $1 AND user_id = $2 AND work_date = $3`, [session.organization.id, session.user.id, work_date]);
    if (Number(day.rows[0].h) > 24) fail(422, `Total jam Anda pada ${work_date} melebihi 24 jam.`);
    return id;
  },
};

// ------------------------------------------------- quick log & crew entry
/** Resolve the worker an entry is for: 'me' or an HR employee of the session's crew. */
async function resolveWorker(db, s, worker) {
  if (!worker || worker === 'me') return { user_id: s.user.id, employee_id: null, name: s.user.full_name, self: true, key: s.user.id };
  requireUuid(worker, 'Karyawan');
  const crew = await hr.crewFor(s, db);
  const e = crew.find((c) => c.id === worker);
  if (!e) fail(403, 'Karyawan ini bukan anggota tim Anda. Mandor hanya dapat mencatat jam untuk bawahannya (struktur atasan di HR).');
  if (e.user_id === s.user.id) return { user_id: s.user.id, employee_id: e.id, name: s.user.full_name, self: true, key: s.user.id };
  return { user_id: e.user_id || null, employee_id: e.id, name: e.full_name, self: false, key: e.user_id || e.id };
}

async function crew(req) {
  const s = await requirePermission(req, M, 'read');
  return { data: await hr.crewFor(s) };
}

async function getDay(req, url) {
  const s = await requirePermission(req, M, 'read');
  const date = dateValue(url.searchParams.get('date'), { label: 'Tanggal' }) || today();
  const w = await resolveWorker(pool, s, url.searchParams.get('worker'));
  const week = mondayOf(date);
  const [entries, weekTotal, projectsRows, crewRows, off] = await Promise.all([
    pool.query(`${ENTRY_SELECT} WHERE x.organization_id = $1 AND COALESCE(x.user_id, x.employee_id) = $2 AND x.work_date = $3 ORDER BY x.created_at`, [s.organization.id, w.key, date]),
    pool.query(`SELECT COALESCE(sum(hours), 0) AS h, count(*) FILTER (WHERE status = 'draft') AS drafts FROM projects.timesheets WHERE organization_id = $1 AND COALESCE(user_id, employee_id) = $2 AND work_date BETWEEN $3 AND $4`, [s.organization.id, w.key, week, addDays(week, 6)]),
    loggableProjects(pool, s),
    hr.crewFor(s),
    w.user_id ? hr.leaveAndHolidays(s.organization.id, w.user_id, date, date) : hr.leaveAndHolidays(s.organization.id, NIL, date, date),
  ]);
  return {
    data: {
      date, week_start: week, worker: { id: w.employee_id, name: w.name, self: w.self },
      entries: entries.rows.map((e) => ({ ...e, cost_rate: undefined, bill_rate: undefined, can_delete: e.status === 'draft' || (e.status === 'submitted' && !w.self && e.entered_by === s.user.id) })),
      week_hours: Number(weekTotal.rows[0].h), week_drafts: Number(weekTotal.rows[0].drafts),
      projects: projectsRows, crew: crewRows.filter((c) => c.user_id !== s.user.id),
      holiday: off.holidays[0]?.name || null, leave: off.leave[0] ? off.leave[0].leave_type_name : null,
    },
  };
}

async function quickLog(req) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req);
  return tx(async (client) => {
    const w = await resolveWorker(client, s, b.worker);
    const date = dateValue(b.work_date, { label: 'Tanggal', required: true });
    if (date > addDays(today(), 1)) fail(422, 'Jam kerja tidak dapat dicatat untuk tanggal yang akan datang.');
    const hours = decimal(b.hours, { label: 'Jam', min: 0.25, max: 24, places: 2, required: true });
    const description = text(b.description, { label: 'Keterangan', max: 1000 });
    const p = (await loggableProjects(client, s)).find((x) => x.id === b.project_id);
    if (!p) fail(403, 'Proyek tidak ditemukan atau Anda tidak dapat mencatat jam di proyek ini.');
    if (!w.self && !p.open_to_all && w.user_id && !(await isMember(client, p.id, w.user_id))) fail(422, `${w.name} bukan anggota proyek ini.`);
    const taskId = b.task_id || null;
    if (taskId && !p.tasks.some((t) => t.id === requireUuid(taskId, 'Tugas'))) fail(422, 'Tugas bukan milik proyek ini.');
    const existing = (await client.query(
      `SELECT * FROM projects.timesheets WHERE COALESCE(user_id, employee_id) = $1 AND project_id = $2 AND COALESCE(task_id, '${NIL}'::uuid) = COALESCE($3::uuid, '${NIL}'::uuid) AND work_date = $4 FOR UPDATE`,
      [w.key, p.id, taskId, date])).rows[0];
    let id;
    if (existing) {
      const crewAppend = !w.self && existing.status === 'submitted' && existing.entered_by === s.user.id;
      if (existing.status !== 'draft' && !crewAppend) fail(409, 'Jam pada aktivitas & tanggal ini sudah diajukan/disetujui. Hubungi manajer untuk koreksi.');
      const total = round2(Number(existing.hours) + hours);
      if (total > 24) fail(422, 'Total jam untuk aktivitas ini melebihi 24 jam.');
      await client.query(`UPDATE projects.timesheets SET hours = $2, description = $3, reject_reason = '', updated_at = now() WHERE id = $1`,
        [existing.id, total, [existing.description, description].filter(Boolean).join('; ').slice(0, 1000)]);
      id = existing.id;
    } else {
      const { rows } = await client.query(
        `INSERT INTO projects.timesheets(organization_id, user_id, employee_id, worker_name, entered_by, project_id, task_id, work_date, hours, description, billable, status, submitted_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
        [s.organization.id, w.user_id, w.user_id ? null : w.employee_id, w.name, s.user.id, p.id, taskId, date, hours, description, p.billing_type === 'time_material', w.self ? 'draft' : 'submitted', w.self ? null : new Date()]);
      id = rows[0].id;
    }
    const day = await client.query(`SELECT sum(hours) AS h FROM projects.timesheets WHERE organization_id = $1 AND COALESCE(user_id, employee_id) = $2 AND work_date = $3`, [s.organization.id, w.key, date]);
    if (Number(day.rows[0].h) > 24) fail(422, `Total jam ${w.name} pada ${date} melebihi 24 jam.`);
    if (!w.self) {
      const mgr = await client.query(`SELECT manager_id FROM projects.projects WHERE id = $1`, [p.id]);
      await notify(client, s, mgr.rows[0].manager_id, 'Timesheet kru menunggu persetujuan', `${w.name} · ${date} · ${hours} jam (dicatat ${s.user.full_name})`, '/projects/timesheets/approvals');
      if (w.user_id) await notify(client, s, w.user_id, 'Jam kerja Anda dicatat oleh atasan', `${p.code} · ${date} · ${hours} jam`, '/projects/timesheets/quick');
    }
    return { status: 201, body: { data: { id } } };
  });
}

async function deleteEntry(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(`SELECT * FROM projects.timesheets WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Entri'), s.organization.id]);
  const e = rows[0];
  if (!e || (e.user_id !== s.user.id && e.entered_by !== s.user.id)) fail(404, 'Entri tidak ditemukan.');
  const own = e.user_id === s.user.id;
  if (!(e.status === 'draft' || (e.status === 'submitted' && !own && e.entered_by === s.user.id))) fail(409, 'Entri yang sudah diajukan/disetujui tidak dapat dihapus.');
  await pool.query(`DELETE FROM projects.timesheets WHERE id = $1`, [id]);
  return { data: { ok: true } };
}

const match = createRouter('/api/projects', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM projects.projects LIMIT 1'); return { status: 'ok', module: 'projects' }; }],
  ['GET', '/overview', overview],
  ['GET', '/users', users],
  ['GET', '/customers', customers],
  ['GET', '/projects', listProjects],
  ['POST', '/projects', createProject],
  ['GET', '/projects/:id', getProject],
  ['PUT', '/projects/:id', updateProject],
  ['POST', '/projects/:id/members', addMember],
  ['DELETE', '/projects/:id/members/:user_id', removeMember],
  ['POST', '/projects/:id/milestones', saveMilestone],
  ['PUT', '/milestones/:milestone_id', saveMilestone],
  ['POST', '/milestones/:milestone_id/actions/:action', milestoneAction],
  ['GET', '/projects/:id/billing', billingPreview],
  ['POST', '/projects/:id/invoice', createInvoice],
  ['GET', '/tasks', listTasks],
  ['POST', '/tasks', createTask],
  ['GET', '/tasks/:id', getTask],
  ['PUT', '/tasks/:id', updateTask],
  ['POST', '/tasks/:id/move', moveTask],
  ['POST', '/tasks/:id/comments', addComment],
  ['GET', '/timesheet/week', getWeek],
  ['GET', '/timesheet/day', getDay],
  ['GET', '/timesheet/crew', crew],
  ['POST', '/timesheet/log', quickLog],
  ['DELETE', '/timesheet/entries/:id', deleteEntry],
  ['PUT', '/timesheet/week', saveWeek],
  ['POST', '/timesheet/week/submit', submitWeek],
  ['GET', '/timesheet/approvals', listApprovals],
  ['POST', '/timesheet/actions/:action', approvalAction],
  ['GET', '/timesheet/entries', listEntries],
  ['GET', '/timesheet/analysis', analysis],
  ['GET', '/export/timesheets', exportEntries],
  ['GET', '/rates', listRates],
  ['PUT', '/rates/:user_id', saveRate],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/projects/')) return false;
  return dispatch(match, req, res, pathname, 'Projects');
}

export async function summary(session) {
  const o = await computeOverview(session);
  return {
    title: 'Projects', currency: o.currency,
    kpis: [
      { key: 'active', label: 'Proyek aktif', value: Number(o.active_projects), format: 'number', link: '/projects/list' },
      { key: 'tasks', label: 'Tugas saya terbuka', value: Number(o.my_open_tasks), format: 'number', hint: `${o.my_overdue_tasks} lewat tenggat`, tone: Number(o.my_overdue_tasks) ? 'warning' : 'neutral', link: '/projects/my-tasks' },
      { key: 'hours', label: 'Jam saya minggu ini', value: Number(o.my_week_hours), format: 'number', link: '/projects/timesheets' },
      { key: 'approve', label: 'Timesheet menunggu', value: Number(o.to_approve), format: 'number', tone: Number(o.to_approve) ? 'warning' : 'neutral', link: '/projects/timesheets/approvals' },
    ],
  };
}

export async function search(session, q) {
  const values = [session.organization.id, session.user.id, q];
  const { rows } = await pool.query(
    `SELECT p.id, p.code, p.name, p.customer_name FROM projects.projects p WHERE p.organization_id = $1 AND ${visibleSql(session, 2)}
        AND (p.name ILIKE '%' || $3 || '%' OR p.code ILIKE '%' || $3 || '%') ORDER BY lower(p.name) LIMIT 6`, values);
  return rows.map((r) => ({ module_key: key, type: 'Proyek', label: `${r.code} · ${r.name}`, hint: r.customer_name || '', link: `/projects/${r.id}` }));
}

// ------------------------------------------------------- event subscribers
export function init() {
  const release = async (client, orgId, invoiceId, s, why) => {
    const t = await client.query(`UPDATE projects.timesheets SET invoice_id = NULL, invoice_number = '', updated_at = now() WHERE organization_id = $1 AND invoice_id = $2 RETURNING project_id`, [orgId, invoiceId]);
    const m = await client.query(`UPDATE projects.milestones SET invoice_id = NULL, invoice_number = '' WHERE organization_id = $1 AND invoice_id = $2 RETURNING project_id`, [orgId, invoiceId]);
    for (const pid of new Set([...t.rows, ...m.rows].map((r) => r.project_id))) await logEvent(client, s, 'project', pid, 'invoice_released', `${why}; jam/milestone dapat ditagihkan ulang`);
  };
  subscribe('sales.invoice.cancelled', async (client, s, event) => release(client, s.organization.id, event.payload.invoice_id, s, 'Invoice draft dibatalkan di Sales'));
  subscribe('sales.invoice.posted', async (client, s, event) => {
    const p = event.payload;
    if (p.move_type === 'credit_note' && p.reversed_invoice_id) return release(client, s.organization.id, p.reversed_invoice_id, s, `Invoice dibalik dengan credit note ${p.number}`);
    await client.query(`UPDATE projects.timesheets SET invoice_number = $3 WHERE organization_id = $1 AND invoice_id = $2`, [s.organization.id, p.invoice_id, p.number]);
    await client.query(`UPDATE projects.milestones SET invoice_number = $3 WHERE organization_id = $1 AND invoice_id = $2`, [s.organization.id, p.invoice_id, p.number]);
  });
}

export { isUuid };

export { analytics } from './analytics.mjs';
