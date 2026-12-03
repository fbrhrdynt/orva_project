// Documents tests: folders & restricted visibility, versions (raw upload,
// hash, size limit, safe download), approval modes, new version resets
// approval, archive/delete rules, expiry reminders, search, analytics.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';
import { remindExpiring } from '../apps/module/mod-documents/api/module.mjs';
import { todayIso } from '../apps/platform/lib/dates.mjs';

let server; let fx; let admin; let member; let dev; let adminA;
const ctx = {};
const day = (n) => { const d = new Date(todayIso() + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
async function upload(client, id, body, name, type = 'application/pdf', note = '') {
  const res = await fetch(`${server.base}/api/documents/documents/${id}/versions?name=${encodeURIComponent(name)}&note=${encodeURIComponent(note)}`,
    { method: 'POST', headers: { cookie: client.cookie, origin: server.base, 'content-type': type }, body });
  return { status: res.status, data: await res.json().catch(() => null) };
}
before(async () => {
  fx = await createFixture();
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberB.email, fx.password);
  adminA = new Client(server.base); await adminA.login(fx.users.adminA.email, fx.password);
  // devB gets Documents access to act as an approver and an outsider.
  await pool.query(`INSERT INTO core.user_module_access(user_id, organization_id, module_key, can_access) VALUES ($1, $2, 'documents', true)`, [fx.users.devB.id, fx.orgs.B]);
  dev = new Client(server.base); await dev.login(fx.users.devB.email, fx.password);
});
after(async () => { server?.stop(); await fx?.cleanup(); await closePool(); });

test('documents: folders and restricted visibility', async () => {
  assert.equal((await adminA.get('/api/documents/documents')).status, 403, 'org A does not run Documents');
  assert.equal((await member.post('/api/documents/folders', { name: 'Legal' })).status, 403, 'folders need approve');
  ctx.legal = (await admin.post('/api/documents/folders', { name: 'Legal' })).data.data.id;
  const hr = await admin.post('/api/documents/folders', { name: 'Personalia', restricted: true, member_ids: [fx.users.memberB.id] });
  assert.equal(hr.status, 201, JSON.stringify(hr.data));
  ctx.hr = hr.data.data.id;
  ctx.hrSub = (await admin.post('/api/documents/folders', { name: 'Kontrak Kerja', parent_id: ctx.hr })).data.data.id;
  assert.equal((await admin.post('/api/documents/folders', { name: 'legal' })).status, 409, 'unique name per level');
  assert.equal((await admin.put(`/api/documents/folders/${ctx.hr}`, { name: 'Personalia', parent_id: ctx.hrSub, restricted: true, member_ids: [fx.users.memberB.id] })).status, 422, 'no cycles');
  const seen = (c) => c.get('/api/documents/folders').then((r) => r.data.data.map((f) => f.name).sort());
  assert.deepEqual(await seen(member), ['Kontrak Kerja', 'Legal', 'Personalia']);
  assert.deepEqual(await seen(dev), ['Legal'], 'restriction covers subfolders');
});

test('documents: create, upload versions, download safely', async () => {
  const r = await member.post('/api/documents/documents', { title: 'Perjanjian Kerja Sama PT Mitra', doc_type: 'contract', folder_id: ctx.legal, counterparty: 'PT Mitra', tags: 'NDA, Vendor', expiry_date: day(20) });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  ctx.doc = r.data.data.id;
  const u = await upload(member, ctx.doc, PDF, 'PKS Mitra v1.pdf', 'application/pdf', 'draft awal');
  assert.equal(u.status, 201, JSON.stringify(u.data));
  assert.equal(u.data.data.sha256, createHash('sha256').update(PDF).digest('hex'));
  assert.equal((await upload(member, ctx.doc, Buffer.alloc(21 * 1024 * 1024, 1), 'big.pdf')).status, 413, 'max 20 MB');
  assert.equal((await upload(member, ctx.doc, Buffer.alloc(0), 'empty.pdf')).status, 422);
  const d = (await member.get(`/api/documents/documents/${ctx.doc}`)).data.data;
  assert.deepEqual(d.tags, ['nda', 'vendor']);
  assert.equal(d.current_version, 1);
  const view = await fetch(`${server.base}/api/documents/documents/${ctx.doc}/versions/current/view`, { headers: { cookie: member.cookie } });
  assert.equal(view.status, 200);
  assert.equal(view.headers.get('content-type'), 'application/pdf');
  assert.equal(view.headers.get('content-security-policy'), "frame-ancestors 'self'", 'PDF viewers need an unsandboxed document');
  assert.match(view.headers.get('content-disposition'), /^inline/);
  assert.equal(Buffer.from(await view.arrayBuffer()).toString(), PDF.toString());
  // An HTML upload is never rendered: no preview, downloaded as octet-stream.
  const html = await member.post('/api/documents/documents', { title: 'Catatan HTML', folder_id: ctx.legal });
  await upload(member, html.data.data.id, Buffer.from('<script>alert(1)</script>'), 'x.html', 'text/html');
  assert.equal((await fetch(`${server.base}/api/documents/documents/${html.data.data.id}/versions/1/view`, { headers: { cookie: member.cookie } })).status, 415);
  const dl = await fetch(`${server.base}/api/documents/documents/${html.data.data.id}/versions/1/file`, { headers: { cookie: member.cookie } });
  assert.equal(dl.headers.get('content-type'), 'application/octet-stream');
  assert.match(dl.headers.get('content-disposition'), /^attachment; filename="x.html"/);
  assert.match(dl.headers.get('content-security-policy'), /sandbox/);
  // Restricted folder documents are invisible to outsiders.
  const secret = (await member.post('/api/documents/documents', { title: 'Kontrak kerja Budi', folder_id: ctx.hrSub })).data.data.id;
  assert.equal((await dev.get(`/api/documents/documents/${secret}`)).status, 404);
  assert.ok(!(await dev.get('/api/documents/documents?status=all')).data.data.some((x) => x.id === secret));
  assert.equal((await dev.post('/api/documents/documents', { title: 'x', folder_id: ctx.hr })).status, 422, 'cannot file into an invisible folder');
  const events = (await member.get(`/api/documents/documents/${ctx.doc}`)).data.data.events.map((e) => e.event_type);
  assert.ok(events.includes('viewed') && events.includes('version'));
});

test('documents: approval in sequence, rejection, re-approval after new version', async () => {
  assert.equal((await member.post(`/api/documents/documents/${ctx.doc}/approval`, { approver_ids: [] })).status, 422);
  const a = await member.post(`/api/documents/documents/${ctx.doc}/approval`, { approver_ids: [fx.users.devB.id, fx.users.adminB.id], mode: 'sequence', due_date: day(3), note: 'Mohon review' });
  assert.equal(a.status, 201, JSON.stringify(a.data));
  assert.equal((await upload(member, ctx.doc, PDF, 'v2.pdf')).status, 409, 'no new version while in review');
  // The approver sees the document (approvers always do) and the inbox item.
  assert.equal((await dev.get('/api/documents/approvals/mine')).data.data.length, 1);
  assert.equal((await admin.post(`/api/documents/documents/${ctx.doc}/approval/decision`, { decision: 'approve' })).status, 403, 'not yet the admin turn');
  assert.equal((await dev.post(`/api/documents/documents/${ctx.doc}/approval/decision`, { decision: 'reject' })).status, 422, 'rejection needs a comment');
  assert.equal((await dev.post(`/api/documents/documents/${ctx.doc}/approval/decision`, { decision: 'approve', comment: 'OK dari legal' })).data.data.outcome, 'pending');
  const notes = (await pool.query(`SELECT user_id FROM core.notifications WHERE organization_id = $1 AND module_key = 'documents'`, [fx.orgs.B])).rows.map((n) => n.user_id);
  assert.ok(notes.includes(fx.users.devB.id) && notes.includes(fx.users.adminB.id), 'each approver notified on their turn');
  const rej = await admin.post(`/api/documents/documents/${ctx.doc}/approval/decision`, { decision: 'reject', comment: 'Pasal 5 perlu revisi' });
  assert.equal(rej.data.data.outcome, 'rejected');
  let d = (await member.get(`/api/documents/documents/${ctx.doc}`)).data.data;
  assert.equal(d.status, 'rejected');
  assert.equal(d.approvals[0].steps[1].comment, 'Pasal 5 perlu revisi');
  // Fix, upload v2, approve with "any".
  assert.equal((await upload(member, ctx.doc, Buffer.concat([PDF, Buffer.from('rev')]), 'PKS Mitra v2.pdf')).status, 201);
  assert.equal((await member.get(`/api/documents/documents/${ctx.doc}`)).data.data.status, 'draft');
  await member.post(`/api/documents/documents/${ctx.doc}/approval`, { approver_ids: [fx.users.adminB.id, fx.users.devB.id], mode: 'any' });
  assert.equal((await admin.post(`/api/documents/documents/${ctx.doc}/approval/decision`, { decision: 'approve' })).data.data.outcome, 'approved');
  d = (await member.get(`/api/documents/documents/${ctx.doc}`)).data.data;
  assert.equal(d.status, 'approved'); assert.equal(d.approved_version, 2);
  assert.equal(d.approvals[0].steps.find((x) => x.approver_id === fx.users.devB.id).status, 'skipped');
  assert.equal((await dev.get('/api/documents/approvals/mine')).data.data.length, 0);
  // A new version of an approved document needs approval again.
  await upload(member, ctx.doc, Buffer.concat([PDF, Buffer.from('v3')]), 'v3.pdf');
  d = (await member.get(`/api/documents/documents/${ctx.doc}`)).data.data;
  assert.equal(d.status, 'draft'); assert.equal(d.approved_version, 2);
  // "all" mode and cancellation by the requester.
  await member.post(`/api/documents/documents/${ctx.doc}/approval`, { approver_ids: [fx.users.adminB.id, fx.users.devB.id], mode: 'all' });
  assert.equal((await admin.post(`/api/documents/documents/${ctx.doc}/approval/decision`, { decision: 'approve' })).data.data.outcome, 'pending');
  assert.equal((await dev.post(`/api/documents/documents/${ctx.doc}/approval/cancel`)).status, 403);
  assert.equal((await member.post(`/api/documents/documents/${ctx.doc}/approval/cancel`)).status, 200);
  assert.equal((await member.get(`/api/documents/documents/${ctx.doc}`)).data.data.status, 'draft');
});

test('documents: archive, delete, expiry reminders, search, analytics', async () => {
  assert.equal((await member.post(`/api/documents/documents/${ctx.doc}/actions/archive`)).status, 403, 'archive needs approve');
  assert.equal((await admin.post(`/api/documents/documents/${ctx.doc}/actions/delete`)).status, 409, 'documents approved once cannot be deleted');
  const o = (await member.get('/api/documents/overview')).data.data;
  assert.equal(o.expiring, 1);
  await remindExpiring();
  const n = (await pool.query(`SELECT user_id FROM core.notifications WHERE organization_id = $1 AND module_key = 'documents' AND title LIKE '%segera berakhir%'`, [fx.orgs.B])).rows.map((r) => r.user_id);
  assert.ok(n.includes(fx.users.memberB.id) && n.includes(fx.users.adminB.id), 'owner and admins reminded');
  assert.equal(await remindExpiring(), 0, 'once');
  assert.equal((await member.get('/api/documents/documents?q=mitra')).data.data.length, 1);
  assert.equal((await member.get('/api/documents/documents?tag=nda')).data.data.length, 1);
  assert.equal((await member.get('/api/documents/documents?q=v2.pdf')).data.data.length, 1, 'search by file name');
  assert.equal((await admin.post(`/api/documents/documents/${ctx.doc}/actions/archive`)).status, 200);
  assert.equal((await member.get('/api/documents/overview')).data.data.expiring, 0, 'archived documents are not flagged');
  assert.equal((await upload(member, ctx.doc, PDF, 'x.pdf')).status, 409);
  assert.equal((await admin.post(`/api/documents/documents/${ctx.doc}/actions/restore`)).status, 200);
  const draft = (await member.post('/api/documents/documents', { title: 'Draft hapus' })).data.data.id;
  assert.equal((await member.post(`/api/documents/documents/${draft}/actions/delete`)).status, 403);
  assert.equal((await admin.post(`/api/documents/documents/${draft}/actions/delete`)).status, 200);
  assert.equal((await admin.del(`/api/documents/folders/${ctx.legal}`)).status, 409, "folder not empty");
  const sec = (await admin.get('/api/analytics/dashboard')).data.data.sections.find((x) => x.module_key === 'documents');
  assert.ok(sec);
  assert.equal(sec.kpis.find((k) => k.key === 'approved').value, 1);
  const s = (await admin.get('/api/console/search?q=Mitra')).data;
  assert.ok(JSON.stringify(s).includes('DOC/'));
});
