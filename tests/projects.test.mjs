// Projects API tests: projects and visibility, tasks (kanban), weekly
// timesheets (submit, approve/reject, no self-approval), rates and billing
// through Sales draft invoices (cancel releases hours, credit note too).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool } from './helpers.mjs';

let server; let fx; let admin; let pm; let dev; let adminA;
const ctx = {};
before(async () => {
  fx = await createFixture();
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  pm = new Client(server.base); await pm.login(fx.users.memberB.email, fx.password);
  dev = new Client(server.base); await dev.login(fx.users.devB.email, fx.password);
  adminA = new Client(server.base); await adminA.login(fx.users.adminA.email, fx.password);
});
after(async () => { server?.stop(); await fx?.cleanup(); await closePool(); });

const monday = (weeksAgo = 1) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) - 7 * weeksAgo); return d.toISOString().slice(0, 10); };
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

test('projects: create, visibility and members', async () => {
  assert.equal((await adminA.get('/api/projects/projects')).status, 403, 'org A does not run Projects');
  ctx.customer = (await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Klien Proyek' } })).data.data.id;
  assert.equal((await pm.post('/api/projects/projects', { name: 'Implementasi ERP', billing_type: 'time_material' })).status, 422, 'billable project needs a customer');
  const p = await pm.post('/api/projects/projects', { name: 'Implementasi ERP', billing_type: 'time_material', customer_id: ctx.customer, default_bill_rate: 500000, budget_hours: 20, member_ids: [fx.users.devB.id] });
  assert.equal(p.status, 201, JSON.stringify(p.data));
  ctx.project = p.data.data.id;
  assert.match(p.data.data.code, /^PRJ\/\d{4}\/0001$/);
  ctx.internal = (await admin.post('/api/projects/projects', { code: 'int-01', name: 'Proyek Internal' })).data.data.id;

  const list = (await dev.get('/api/projects/projects')).data.data.map((x) => x.id);
  assert.ok(list.includes(ctx.project) && !list.includes(ctx.internal), 'members only see their projects');
  assert.equal((await dev.get(`/api/projects/projects/${ctx.internal}`)).status, 404);
  const asDev = (await dev.get(`/api/projects/projects/${ctx.project}`)).data.data;
  assert.equal(asDev.can_manage, false);
  assert.equal(asDev.stats.cost, undefined, 'members do not see money');
  assert.equal((await dev.put(`/api/projects/projects/${ctx.project}`, { name: 'X' })).status, 403);
  assert.equal((await pm.post(`/api/projects/projects/${ctx.project}/members`, { user_id: fx.users.adminA.id })).status, 422, 'only users of the organization');
  assert.equal((await pm.del(`/api/projects/projects/${ctx.project}/members/${fx.users.memberB.id}`)).status, 409, 'manager stays a member');
});

test('projects: tasks on the board', async () => {
  const t = await dev.post('/api/projects/tasks', { project_id: ctx.project, title: 'Setup master data', assignee_id: fx.users.devB.id, planned_hours: 8, priority: 'high' });
  assert.equal(t.status, 201, JSON.stringify(t.data));
  ctx.task = t.data.data.id;
  ctx.task2 = (await pm.post('/api/projects/tasks', { project_id: ctx.project, title: 'Training user' })).data.data.id;
  assert.equal((await dev.post('/api/projects/tasks', { project_id: ctx.project, title: 'X', assignee_id: fx.users.adminB.id })).status, 422, 'assignee must be a member');
  assert.equal((await dev.post('/api/projects/tasks', { project_id: ctx.internal, title: 'X' })).status, 404);
  const mv = await dev.post(`/api/projects/tasks/${ctx.task2}/move`, { stage: 'in_progress' }); assert.equal(mv.status, 200, JSON.stringify(mv.data));
  await dev.post(`/api/projects/tasks/${ctx.task}/move`, { stage: 'in_progress', before_id: ctx.task2 });
  const board = (await dev.get(`/api/projects/tasks?project_id=${ctx.project}`)).data.data.filter((x) => x.stage === 'in_progress').map((x) => x.id);
  assert.deepEqual(board, [ctx.task, ctx.task2], 'drag & drop order kept');
  assert.equal((await dev.post(`/api/projects/tasks/${ctx.task2}/move`, { stage: 'cancelled' })).status, 403, 'only manager/creator cancels');
  assert.equal((await dev.post(`/api/projects/tasks/${ctx.task}/comments`, { body: 'Data customer sudah diimpor' })).status, 201);
  const mine = (await dev.get('/api/projects/tasks?assignee=me&stage=open')).data.data;
  assert.equal(mine.length, 1);
  const detail = (await pm.get(`/api/projects/tasks/${ctx.task}`)).data.data;
  assert.equal(detail.comments.length, 1);
});

test('projects: weekly timesheet, submit and approvals', async () => {
  const wk = monday(1);
  ctx.week = wk;
  const week = (await dev.get(`/api/projects/timesheet/week?start=${wk}`)).data.data;
  assert.equal(week.days.length, 7);
  assert.ok(week.projects.some((p) => p.id === ctx.project));
  assert.equal((await dev.get(`/api/projects/timesheet/week?start=${addDays(wk, 1)}`)).status, 422, 'weeks start on Monday');
  assert.equal((await dev.put('/api/projects/timesheet/week', { week_start: wk, cells: [{ project_id: ctx.internal, work_date: wk, hours: 2 }] })).status, 403, 'not a member');
  assert.equal((await dev.put('/api/projects/timesheet/week', { week_start: wk, cells: [{ project_id: ctx.project, task_id: ctx.task, work_date: wk, hours: 20 }, { project_id: ctx.project, work_date: wk, hours: 6 }] })).status, 422, 'max 24h per day');
  const saved = await dev.put('/api/projects/timesheet/week', { week_start: wk, cells: [
    { project_id: ctx.project, task_id: ctx.task, work_date: wk, hours: 6, description: 'Import data' },
    { project_id: ctx.project, task_id: ctx.task, work_date: addDays(wk, 1), hours: 4 },
    { project_id: ctx.project, work_date: addDays(wk, 2), hours: 2, description: 'Meeting' },
  ] });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.data.changed, 3);
  // Edit and clear a cell.
  await dev.put('/api/projects/timesheet/week', { week_start: wk, cells: [{ project_id: ctx.project, work_date: addDays(wk, 2), hours: 0 }, { project_id: ctx.project, task_id: ctx.task, work_date: addDays(wk, 1), hours: 3 }] });
  let w = (await dev.get(`/api/projects/timesheet/week?start=${wk}`)).data.data;
  assert.equal(w.rows.length, 1);
  assert.equal(w.rows[0].cells[addDays(wk, 1)].hours, 3);
  assert.equal(w.state, 'draft');

  assert.equal((await dev.post('/api/projects/timesheet/week/submit', { week_start: wk })).data.data.hours, 9);
  assert.equal((await dev.put('/api/projects/timesheet/week', { week_start: wk, cells: [{ project_id: ctx.project, task_id: ctx.task, work_date: wk, hours: 1 }] })).status, 409, 'submitted entries are locked');

  // The project manager logs time too; nobody approves their own entries.
  await pm.put('/api/projects/timesheet/week', { week_start: wk, cells: [{ project_id: ctx.project, task_id: ctx.task2, work_date: wk, hours: 2 }] });
  await pm.post('/api/projects/timesheet/week/submit', { week_start: wk });
  const groups = (await pm.get('/api/projects/timesheet/approvals')).data.data;
  assert.equal(groups.length, 1, 'own entries are not in the approval list');
  assert.equal(groups[0].user_id, fx.users.devB.id);
  const devIds = groups[0].entries.map((e) => e.id);
  const pmEntry = (await admin.get('/api/projects/timesheet/approvals')).data.data.find((g) => g.user_id === fx.users.memberB.id).entries[0].id;
  assert.equal((await pm.post('/api/projects/timesheet/actions/approve', { ids: [pmEntry] })).status, 403, 'no self-approval');
  assert.equal((await dev.post('/api/projects/timesheet/actions/approve', { ids: devIds })).status, 403, 'members do not approve');

  // Reject one, the developer fixes and resubmits.
  assert.equal((await pm.post('/api/projects/timesheet/actions/reject', { ids: [devIds[1]] })).status, 422, 'reason required');
  await pm.post('/api/projects/timesheet/actions/reject', { ids: [devIds[1]], reason: 'Isi keterangan' });
  w = (await dev.get(`/api/projects/timesheet/week?start=${wk}`)).data.data;
  assert.equal(w.rejected, true);
  await dev.put('/api/projects/timesheet/week', { week_start: wk, cells: [{ project_id: ctx.project, task_id: ctx.task, work_date: addDays(wk, 1), hours: 3, description: 'Validasi data' }] });
  await dev.post('/api/projects/timesheet/week/submit', { week_start: wk });

  // PMO sets rates before approval: they are snapshotted on approve.
  assert.equal((await pm.get('/api/projects/rates')).status, 403, 'rates are PMO only');
  assert.equal((await admin.put(`/api/projects/rates/${fx.users.devB.id}`, { cost_rate: 150000, bill_rate: 400000 })).status, 200);
  const ids = (await pm.get('/api/projects/timesheet/approvals')).data.data[0].entries.map((e) => e.id);
  assert.equal((await pm.post('/api/projects/timesheet/actions/approve', { ids })).data.data.count, 2);
  await admin.post('/api/projects/timesheet/actions/approve', { ids: [pmEntry] });
  const stats = (await pm.get(`/api/projects/projects/${ctx.project}`)).data.data.stats;
  assert.equal(stats.hours_approved, 11);
  assert.equal(stats.cost, 9 * 150000, 'cost from the personnel rate (PM has no rate)');
  assert.equal(stats.to_invoice, 11 * 500000, 'project rate overrides the personal billing rate');
  const an = (await admin.get(`/api/projects/timesheet/analysis?group=user&date_from=${wk}`)).data;
  assert.equal(an.data.find((r) => r.label === 'Test devB').hours, 9);
  const devAn = (await dev.get('/api/projects/timesheet/analysis')).data;
  assert.equal(devAn.money, false);
  const devEntries = (await dev.get('/api/projects/timesheet/entries')).data;
  assert.equal(devEntries.totals.hours, 9, 'members see only their own entries');
});

test('projects: billing through Sales draft invoices', async () => {
  const prev = (await pm.get(`/api/projects/projects/${ctx.project}/billing`)).data.data;
  assert.equal(prev.time.reduce((a, r) => a + r.hours, 0), 11);
  assert.equal((await dev.post(`/api/projects/projects/${ctx.project}/invoice`, { mode: 'timesheet' })).status, 403);
  const inv = await pm.post(`/api/projects/projects/${ctx.project}/invoice`, { mode: 'timesheet', group_by: 'task' });
  assert.equal(inv.status, 201, JSON.stringify(inv.data));
  assert.equal(inv.data.data.amount_total, 11 * 500000);
  const sInv = (await pm.get(`/api/sales/invoices/${inv.data.data.id}`)).data.data;
  assert.equal(sInv.status, 'draft');
  assert.equal(sInv.lines.length, 2);
  assert.equal(sInv.lines[0].uom_name, 'Jam');
  assert.equal((await pm.post(`/api/projects/projects/${ctx.project}/invoice`, { mode: 'timesheet' })).status, 409, 'nothing left to bill');
  // Cancelling the draft in Sales releases the hours.
  const cancel = await pm.post(`/api/sales/invoices/${inv.data.data.id}/actions/cancel`, { reason: 'Salah periode' });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.data));
  assert.equal((await pm.get(`/api/projects/projects/${ctx.project}`)).data.data.stats.to_invoice, 11 * 500000);
  const inv2 = (await pm.post(`/api/projects/projects/${ctx.project}/invoice`, { mode: 'timesheet', group_by: 'project' })).data.data;
  const posted = await pm.post(`/api/sales/invoices/${inv2.id}/actions/post`);
  assert.equal(posted.status, 200, JSON.stringify(posted.data));
  const bill = (await pm.get(`/api/projects/projects/${ctx.project}/billing`)).data.data;
  assert.equal(bill.invoices[0].invoice_number, posted.data.data.number);
  const e = (await pm.get(`/api/projects/timesheet/entries?project_id=${ctx.project}`)).data.data;
  assert.ok(e.every((x) => x.invoice_number === posted.data.data.number));
  assert.equal((await pm.post('/api/projects/timesheet/actions/reopen', { ids: [e[0].id] })).status, 409, 'invoiced entries stay locked');

  // Milestones: must be reached before billing.
  const ms = (await pm.post(`/api/projects/projects/${ctx.project}/milestones`, { name: 'Go-live', amount: 10000000 })).data.data.id;
  assert.equal((await pm.post(`/api/projects/projects/${ctx.project}/invoice`, { mode: 'milestone', milestone_ids: [ms] })).status, 409);
  await pm.post(`/api/projects/milestones/${ms}/actions/reach`);
  const mInv = await pm.post(`/api/projects/projects/${ctx.project}/invoice`, { mode: 'milestone', milestone_ids: [ms] });
  assert.equal(mInv.data.data.amount_total, 10000000);
  assert.equal((await pm.post(`/api/projects/milestones/${ms}/actions/reopen`)).status, 409, 'billed milestone locked');

  // A credit note on the posted invoice makes the hours billable again.
  const cn = await admin.post(`/api/sales/invoices/${inv2.id}/actions/credit_note`, { reason: 'Koreksi tarif' });
  assert.equal(cn.status, 200, JSON.stringify(cn.data));
  assert.equal((await pm.get(`/api/projects/projects/${ctx.project}`)).data.data.stats.to_invoice, 11 * 500000);
});

test('projects: console summary and search', async () => {
  const s = await pm.get('/api/console/dashboard');
  if (s.status === 200) assert.ok(JSON.stringify(s.data).includes('Proyek aktif'));
  const r = await pm.get('/api/console/search?q=Implementasi');
  if (r.status === 200) assert.ok(JSON.stringify(r.data).includes('Implementasi ERP'));
});

test('projects: open internal projects, quick log and crew entry', async () => {
  assert.equal((await admin.post('/api/projects/projects', { name: 'Gudang', billing_type: 'time_material', customer_id: ctx.customer, open_to_all: true })).status, 422, 'only internal projects can be open to all');
  const ops = (await admin.post('/api/projects/projects', { code: 'OPS', name: 'Operasional Gudang', open_to_all: true })).data.data.id;
  const loading = (await admin.post('/api/projects/tasks', { project_id: ops, title: 'Bongkar muat' })).data.data.id;
  const today = new Date().toISOString().slice(0, 10);
  // devB is not a member but may log on an open project.
  const q = await dev.post('/api/projects/timesheet/log', { work_date: today, project_id: ops, task_id: loading, hours: 3, description: 'Kontainer 1' });
  assert.equal(q.status, 201, JSON.stringify(q.data));
  await dev.post('/api/projects/timesheet/log', { work_date: today, project_id: ops, task_id: loading, hours: 2, description: 'Kontainer 2' });
  let day = (await dev.get(`/api/projects/timesheet/day?date=${today}`)).data.data;
  assert.equal(day.entries.length, 1, 'same activity and day accumulates');
  assert.equal(Number(day.entries[0].hours), 5);
  assert.equal(day.entries[0].status, 'draft');
  assert.equal((await dev.post('/api/projects/timesheet/log', { work_date: '2099-01-01', project_id: ops, hours: 1 })).status, 422, 'no future dates');

  // Crew: an HR employee without an ORVA login reports to memberB (the supervisor).
  const sup = (await admin.post('/api/hr/employees', { employee_number: 'S-01', full_name: 'Mandor Gudang', user_id: fx.users.memberB.id, hire_date: '2024-01-01' })).data.data.id;
  const op = (await admin.post('/api/hr/employees', { employee_number: 'O-01', full_name: 'Operator Forklift', manager_id: sup, hire_date: '2024-01-01' })).data.data.id;
  const crew = (await pm.get('/api/projects/timesheet/crew')).data.data;
  assert.ok(crew.some((c) => c.id === op));
  assert.equal((await dev.post('/api/projects/timesheet/log', { worker: op, work_date: today, project_id: ops, hours: 8 })).status, 403, 'only supervisors log for crew');
  const c = await pm.post('/api/projects/timesheet/log', { worker: op, work_date: today, project_id: ops, task_id: loading, hours: 8, description: 'Shift pagi' });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  day = (await pm.get(`/api/projects/timesheet/day?date=${today}&worker=${op}`)).data.data;
  assert.equal(day.entries[0].status, 'submitted', 'crew entries go straight to approval');
  assert.equal(day.entries[0].user_name, 'Operator Forklift');
  const groups = (await admin.get('/api/projects/timesheet/approvals')).data.data;
  const g = groups.find((x) => x.employee_id === op);
  assert.ok(g && g.user_id === null, 'crew without login appears in approvals');
  assert.equal((await admin.post('/api/projects/timesheet/actions/approve', { ids: g.entries.map((e) => e.id) })).status, 200);
  const an = (await admin.get(`/api/projects/timesheet/analysis?group=user&project_id=${ops}`)).data.data;
  assert.ok(an.some((r) => r.label === 'Operator Forklift' && r.hours === 8));
});
