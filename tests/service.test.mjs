// Service / Helpdesk API tests: tickets with SLA, assignment, conversation,
// resolution & closing, time pushed to the Projects timesheet, CRM timeline,
// permissions and reports.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';

let server; let fx; let admin; let agent; let adminA;
const ctx = {};
before(async () => {
  fx = await createFixture();
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  agent = new Client(server.base); await agent.login(fx.users.memberB.email, fx.password);
  adminA = new Client(server.base); await adminA.login(fx.users.adminA.email, fx.password);
});
after(async () => { server?.stop(); await fx?.cleanup(); await closePool(); });

test('service: create tickets with SLA targets', async () => {
  assert.equal((await adminA.get('/api/service/tickets')).status, 403, 'org A does not run Service');
  ctx.customer = (await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Pelanggan Setia', email: 'cs@setia.co.id' } })).data.data.id;
  const st = (await agent.get('/api/service/settings')).data.data;
  assert.equal(st.sla.urgent.response, 1);
  assert.equal((await agent.post('/api/service/tickets', { subject: 'Tanpa pelapor' })).status, 422);
  const t = await agent.post('/api/service/tickets', { subject: 'Barang datang rusak', customer_id: ctx.customer, priority: 'urgent', channel: 'whatsapp', category_id: st.categories[1].id, description: 'Kemasan sobek, 2 unit pecah.' });
  assert.equal(t.status, 201, JSON.stringify(t.data));
  assert.match(t.data.data.number, /^TCK\/\d{4}\/00001$/);
  ctx.ticket = t.data.data.id;
  const d = (await agent.get(`/api/service/tickets/${ctx.ticket}`)).data.data;
  assert.equal(d.status, 'new');
  assert.equal(d.contact_email, 'cs@setia.co.id', 'contact defaults from the CRM customer');
  const hours = (new Date(d.resolution_due) - new Date(d.created_at)) / 3600000;
  assert.equal(Math.round(hours), 8, 'urgent: 8h resolution');
  ctx.walkin = (await agent.post('/api/service/tickets', { subject: 'Tanya jam operasional', contact_name: 'Budi', priority: 'low' })).data.data.id;
  // The ticket shows on the CRM customer's timeline.
  const tl = await pool.query(`SELECT event_type FROM crm.activity_events WHERE record_id = $1`, [ctx.customer]);
  assert.ok(tl.rows.some((r) => r.event_type === 'service_ticket_created'));
});

test('service: assignment, conversation and SLA response', async () => {
  assert.equal((await agent.post(`/api/service/tickets/${ctx.ticket}/actions/assign`, { assignee_id: fx.users.adminA.id })).status, 422, 'agents must have Service access');
  await admin.post(`/api/service/tickets/${ctx.ticket}/actions/assign`, { assignee_id: fx.users.memberB.id });
  let d = (await agent.get(`/api/service/tickets/${ctx.ticket}`)).data.data;
  assert.equal(d.status, 'open');
  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/note`, { body: 'Cek stok pengganti di gudang.' });
  assert.equal((await agent.get(`/api/service/tickets/${ctx.ticket}`)).data.data.first_response_at, null, 'internal notes are not a response');
  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/reply`, { body: 'Mohon maaf, kami kirim pengganti besok.', wait_customer: true });
  d = (await agent.get(`/api/service/tickets/${ctx.ticket}`)).data.data;
  assert.equal(d.status, 'pending');
  assert.ok(d.first_response_at);
  assert.equal(d.response_breached, false);
  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/customer`, { body: 'Baik, ditunggu.' });
  assert.equal((await agent.get(`/api/service/tickets/${ctx.ticket}`)).data.data.status, 'open', 'customer message reopens the conversation');
  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/priority`, { priority: 'normal' });
  d = (await agent.get(`/api/service/tickets/${ctx.ticket}`)).data.data;
  assert.equal(Math.round((new Date(d.resolution_due) - new Date(d.created_at)) / 3600000), 48, 'SLA recalculated from creation');
  assert.equal(d.messages.length, 3);
});

test('service: time spent goes to the Projects timesheet', async () => {
  const proj = (await admin.post('/api/projects/projects', { code: 'SUP', name: 'Customer Support', open_to_all: true })).data.data.id;
  assert.equal((await agent.put('/api/service/settings', { sla: {}, service_project_id: proj })).status, 403, 'settings are supervisor only');
  const sla = { low: { response: 24, resolution: 120 }, normal: { response: 8, resolution: 48 }, high: { response: 4, resolution: 24 }, urgent: { response: 1, resolution: 8 } };
  assert.equal((await admin.put('/api/service/settings', { sla: { ...sla, low: { response: 10, resolution: 5 } }, service_project_id: proj })).status, 422);
  assert.equal((await admin.put('/api/service/settings', { sla, service_project_id: proj })).status, 200);
  const r = await agent.post(`/api/service/tickets/${ctx.ticket}/time`, { hours: 1.5, description: 'Koordinasi pengiriman pengganti' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.data.timesheet, true);
  await agent.post(`/api/service/tickets/${ctx.walkin}/time`, { hours: 0.5 });
  const ts = await pool.query(`SELECT hours, status, description FROM projects.timesheets WHERE project_id = $1 AND user_id = $2`, [proj, fx.users.memberB.id]);
  assert.equal(ts.rows.length, 1, 'same project & day accumulates');
  assert.equal(Number(ts.rows[0].hours), 2);
  assert.equal(ts.rows[0].status, 'draft');
  assert.match(ts.rows[0].description, /TCK\/\d{4}\/00001/);
  assert.equal(Number((await agent.get(`/api/service/tickets/${ctx.ticket}`)).data.data.hours), 1.5);
});

test('service: resolve, close, cancel and reports', async () => {
  assert.equal((await agent.post(`/api/service/tickets/${ctx.ticket}/actions/close`)).status, 409, 'resolve first');
  assert.equal((await agent.post(`/api/service/tickets/${ctx.ticket}/actions/resolve`, {})).status, 422, 'resolution note required');
  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/resolve`, { resolution_note: 'Pengganti 2 unit dikirim, resi JNE 123.' });
  let d = (await agent.get(`/api/service/tickets/${ctx.ticket}`)).data.data;
  assert.equal(d.status, 'resolved');
  assert.equal(d.resolution_breached, false);
  assert.equal((await agent.post(`/api/service/tickets/${ctx.ticket}/actions/close`, { satisfaction: 9 })).status, 422);
  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/close`, { satisfaction: 5 });
  d = (await agent.get(`/api/service/tickets/${ctx.ticket}`)).data.data;
  assert.equal(d.status, 'closed');
  assert.equal((await agent.post(`/api/service/tickets/${ctx.ticket}/actions/reply`, { body: 'x' })).status, 409, 'closed tickets are locked');
  assert.equal((await agent.post(`/api/service/tickets/${ctx.walkin}/actions/cancel`, { reason: 'Duplikat' })).status, 403, 'cancel is supervisor only');
  assert.equal((await admin.post(`/api/service/tickets/${ctx.walkin}/actions/cancel`, { reason: 'Duplikat' })).status, 200);
  const o = (await agent.get('/api/service/overview')).data.data;
  assert.equal(Number(o.resolved_period), 1);
  assert.equal(o.sla_rate, 100);
  assert.equal(o.satisfaction, 5);
  assert.equal((await agent.get('/api/service/tickets?view=done')).data.data.length, 2);
  assert.equal((await agent.get('/api/service/tickets?view=open')).data.data.length, 0);
});
