// Toolkit workspace: Utilities (QR, PDF tools), Short Links, Snippets,
// Document Verification, Developer API (keys + public API), Lab & Docs and
// the Migration Center, including their public pages.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';

const MODS = ['utilities', 'links', 'snippets', 'verification', 'developer', 'lab', 'migration'];
let server; let fx; let admin; let member; let anon;
before(async () => {
  fx = await createFixture();
  server = await startServer();
  await pool.query(`INSERT INTO core.organization_workspaces(organization_id, workspace_key, enabled) VALUES ($1, 'logisource', true) ON CONFLICT DO NOTHING`, [fx.orgs.B]);
  for (const m of MODS) await pool.query(`INSERT INTO core.organization_modules(organization_id, module_key, enabled) VALUES ($1, $2, true)`, [fx.orgs.B, m]);
  await pool.query(`INSERT INTO core.user_module_access(user_id, organization_id, module_key, can_access) VALUES ($1, $2, 'snippets', true), ($1, $2, 'links', true)`, [fx.users.devB.id, fx.orgs.B]);
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.devB.email, fx.password);
  anon = new Client(server.base);
});
after(async () => {
  server?.stop();
  await pool.query(`DELETE FROM links.links WHERE organization_id = ANY($1)`, [Object.values(fx.orgs)]).catch(() => {});
  await fx?.cleanup();
  await closePool();
});

const pdfBytes = async (pages = 2) => { const d = await PDFDocument.create(); for (let i = 0; i < pages; i++) d.addPage([595, 842]).drawText(`Halaman ${i + 1}`, { x: 50, y: 780, size: 20 }); return Buffer.from(await d.save()); };
const raw = (path, opts = {}) => fetch(server.base + path, { redirect: 'manual', ...opts });

test('toolkit: modules live in the Toolkit workspace', async () => {
  const me = (await admin.get('/api/console/me')).data;
  assert.ok(me.workspaces.some((w) => w.key === 'logisource'));
  for (const k of MODS) assert.equal(me.modules.find((m) => m.module_key === k).workspace_key, 'logisource', k);
  assert.equal((await member.get('/api/utilities/qr-codes')).status, 403, 'member without Utilities access');
});

test('utilities: QR rendering, library and PDF tools', async () => {
  const png = await fetch(`${server.base}/api/utilities/qr?text=hello&size=200`, { headers: { cookie: admin.cookie } });
  assert.equal(png.status, 200); assert.equal(png.headers.get('content-type'), 'image/png');
  const svg = await fetch(`${server.base}/api/utilities/qr?text=hello&format=svg`, { headers: { cookie: admin.cookie } });
  assert.match(await svg.text(), /<svg/);
  assert.equal((await admin.get('/api/utilities/qr?text=x&dark=red')).status, 422);
  const saved = await admin.post('/api/utilities/qr-codes', { name: 'Wi-Fi kantor', kind: 'wifi', fields: { ssid: 'Kantor' }, content: 'WIFI:T:WPA;S:Kantor;P:rahasia;;', options: { size: 512, level: 'H' } });
  assert.equal(saved.status, 201);
  assert.equal((await admin.get('/api/utilities/qr-codes?q=kantor')).data.data.length, 1);
  assert.equal((await admin.del(`/api/utilities/qr-codes/${saved.data.data.id}`)).status, 200);

  const a = await pdfBytes(2); const b = await pdfBytes(3);
  const call = (body) => fetch(`${server.base}/api/utilities/pdf`, { method: 'POST', headers: { cookie: admin.cookie, origin: server.base, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const merged = await call({ operation: 'merge', files: [{ name: 'a.pdf', data: a.toString('base64') }, { name: 'b.pdf', data: b.toString('base64') }] });
  assert.equal(merged.status, 200); assert.equal(merged.headers.get('x-page-count'), '5');
  assert.equal((await PDFDocument.load(Buffer.from(await merged.arrayBuffer()))).getPageCount(), 5);
  const ex = await call({ operation: 'extract', pages: '1,3-', files: [{ name: 'b.pdf', data: b.toString('base64') }] });
  assert.equal(ex.headers.get('x-page-count'), '2');
  assert.equal((await call({ operation: 'extract', pages: '9', files: [{ name: 'b.pdf', data: b.toString('base64') }] })).status, 422);
  const rot = await call({ operation: 'rotate', angle: 90, pages: '1', files: [{ name: 'a.pdf', data: a.toString('base64') }] });
  assert.equal((await PDFDocument.load(Buffer.from(await rot.arrayBuffer()))).getPage(0).getRotation().angle, 90);
  const txt = await call({ operation: 'text', title: 'Catatan', text: 'Baris satu\n\n' + 'kata '.repeat(3000) });
  assert.equal(txt.status, 200); assert.ok(Number(txt.headers.get('x-page-count')) >= 2);
  assert.equal((await call({ operation: 'merge', files: [{ name: 'x.pdf', data: Buffer.from('bukan pdf').toString('base64') }, { name: 'y.pdf', data: a.toString('base64') }] })).status, 422);
});

test('links: create, alias, redirect, stats, disable, own scope', async () => {
  const bad = await admin.post('/api/links/links', { url: 'javascript:alert(1)' });
  assert.equal(bad.status, 422);
  const r = await admin.post('/api/links/links', { url: 'https://example.com/a?x=1', alias: `t-${fx.tag}`, days: 30, title: 'Contoh' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.match(r.data.data.short_url, new RegExp(`/s/t-${fx.tag}$`));
  assert.equal((await admin.post('/api/links/links', { url: 'https://example.com', alias: `T-${fx.tag}` })).status, 409, 'aliases are case-insensitive');
  const go = await raw(`/s/t-${fx.tag}`);
  assert.equal(go.status, 302); assert.equal(go.headers.get('location'), 'https://example.com/a?x=1');
  const id = r.data.data.id;
  const d = (await admin.get(`/api/links/links/${id}`)).data.data;
  assert.equal(d.clicks, 1); assert.equal(d.daily.length, 30); assert.equal(d.daily.at(-1).clicks, 1);
  const qr = await fetch(`${server.base}/api/links/links/${id}/qr`, { headers: { cookie: admin.cookie } });
  assert.equal(qr.headers.get('content-type'), 'image/png');
  assert.equal((await admin.patch(`/api/links/links/${id}`, { status: 'disabled' })).status, 200);
  assert.equal((await raw(`/s/t-${fx.tag}`)).status, 410);
  assert.equal((await raw('/s/tidak-ada-kode')).status, 404);
  // A member sees only links in scope; here the member sees the organization's links (no role scope).
  const mine = await member.post('/api/links/links', { url: 'https://example.org' });
  assert.equal(mine.status, 201);
  assert.equal((await member.get('/api/links/links')).data.pagination.total, 2);
  assert.equal((await admin.get('/api/links/overview')).data.data.total, 2);
});

test('snippets: visibility and public sharing', async () => {
  const priv = await member.post('/api/snippets/snippets', { title: 'Query rahasia', language: 'sql', content: 'SELECT 1;', visibility: 'private', tags: 'db, ops' });
  assert.equal(priv.status, 201);
  assert.equal((await admin.get(`/api/snippets/snippets/${priv.data.data.id}`)).status, 404, 'private snippets stay with their author');
  const pub = await admin.post('/api/snippets/snippets', { title: 'Nginx redirect', language: 'nginx', content: 'return 301 https://orva.febro.id$request_uri;', visibility: 'public' });
  const id = pub.data.data.id;
  assert.equal((await member.put(`/api/snippets/snippets/${id}`, { title: 'Hack' })).status, 403);
  const page = await raw(`/share/snippet/${id}`);
  assert.equal(page.status, 200); assert.match(await page.text(), /return 301 https:\/\/orva\.febro\.id\$request_uri;/);
  assert.equal(await (await raw(`/share/snippet/${id}?raw=1`)).text(), 'return 301 https://orva.febro.id$request_uri;');
  assert.equal((await raw(`/share/snippet/${priv.data.data.id}`)).status, 404);
  assert.equal((await admin.get('/api/snippets/snippets?q=db')).data.pagination.total, 0);
  assert.equal((await member.get('/api/snippets/snippets?q=db')).data.pagination.total, 1);
  await admin.put(`/api/snippets/snippets/${id}`, { visibility: 'organization' });
  assert.equal((await raw(`/share/snippet/${id}`)).status, 404, 'unshared snippets are no longer public');
});

test('verification: upload, place QR, preview, issue, public check, revoke', async () => {
  const src = await pdfBytes(2);
  const up = await fetch(`${server.base}/api/verification/documents?title=Sertifikat%20K3&name=k3.pdf`, { method: 'POST', headers: { cookie: admin.cookie, origin: server.base, 'content-type': 'application/pdf' }, body: src });
  assert.equal(up.status, 201);
  const id = (await up.json()).data.id;
  const d = (await admin.get(`/api/verification/documents/${id}`)).data.data;
  assert.equal(d.status, 'draft'); assert.equal(d.page_count, 2); assert.match(d.number, /^VRF\/\d{4}\/\d{5}$/);
  assert.equal((await raw(`/v/${id}`)).status, 404, 'drafts are not public');
  assert.equal((await admin.patch(`/api/verification/documents/${id}`, { stamp: { page: 1, x: 0.95, y: 0.1, size: 0.2 } })).status, 422, 'QR outside the page');
  assert.equal((await admin.patch(`/api/verification/documents/${id}`, { stamp: { page: 1, x: 0.7, y: 0.05, size: 0.2 }, valid_until: '2099-12-31' })).status, 200);
  const prev = await fetch(`${server.base}/api/verification/documents/${id}/preview`, { headers: { cookie: admin.cookie } });
  assert.equal(prev.status, 200); assert.equal(prev.headers.get('content-type'), 'application/pdf');
  const iss = await admin.post(`/api/verification/documents/${id}/issue`, { issuer_name: 'HSE Manager' });
  assert.equal(iss.status, 200);
  assert.equal((await admin.post(`/api/verification/documents/${id}/issue`, {})).status, 409);
  const out = Buffer.from(await (await fetch(`${server.base}/api/verification/documents/${id}/files/output`, { headers: { cookie: admin.cookie } })).arrayBuffer());
  assert.equal(createHash('sha256').update(out).digest('hex'), iss.data.data.output_sha256);
  const page = await (await raw(`/v/${id}`)).text();
  assert.match(page, /Dokumen terverifikasi/); assert.match(page, /HSE Manager/);
  const check = (h) => fetch(`${server.base}/api/verification/public/${id}/check`, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.base }, body: JSON.stringify({ sha256: h }) }).then((r) => r.json());
  assert.equal((await check(iss.data.data.output_sha256)).match, true);
  assert.equal((await check(createHash('sha256').update(src).digest('hex'))).match, false);
  assert.equal((await admin.post(`/api/verification/documents/${id}/revoke`, { reason: '' })).status, 422);
  assert.equal((await admin.post(`/api/verification/documents/${id}/revoke`, { reason: 'Data peserta salah' })).status, 200);
  assert.match(await (await raw(`/v/${id}`)).text(), /Dokumen telah dicabut/);
  assert.equal((await admin.del(`/api/verification/documents/${id}`)).status, 409, 'issued documents are kept');
  const det = (await admin.get(`/api/verification/documents/${id}`)).data.data;
  assert.equal(det.checks.match.count, 1); assert.equal(det.checks.mismatch.count, 1); assert.ok(det.views >= 2);
});

test('developer: API keys and the public API', async () => {
  const uuid = await raw('/api/public/v1/uuid?count=3');
  assert.equal(uuid.headers.get('access-control-allow-origin'), '*');
  assert.equal((await uuid.json()).uuids.length, 3);
  assert.equal((await raw('/api/public/v1/links', { method: 'OPTIONS' })).status, 204);
  assert.equal((await raw('/api/public/v1/qr?text=x')).status, 401);
  const k = await admin.post('/api/developer/keys', { name: 'Integrasi', scopes: ['qr', 'links'] });
  assert.equal(k.status, 201);
  const token = k.data.data.token; assert.match(token, /^orva_/);
  const auth = { authorization: `Bearer ${token}` };
  assert.equal((await raw('/api/public/v1/qr?text=hello', { headers: auth })).headers.get('content-type'), 'image/png');
  const made = await raw('/api/public/v1/links', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://example.net/api', days: 7 }) });
  assert.equal(made.status, 201);
  const code = (await made.json()).data.code;
  assert.equal((await raw(`/s/${code}`)).headers.get('location'), 'https://example.net/api');
  assert.ok((await (await raw('/api/public/v1/links', { headers: auth })).json()).data.some((l) => l.code === code));
  assert.equal((await raw('/api/public/v1/verification/00000000-0000-4000-8000-000000000000', { headers: auth })).status, 403, 'scope verification missing');
  const keys = (await admin.get('/api/developer/keys')).data.data;
  assert.equal(keys[0].requests_30d, 3);
  assert.ok(!JSON.stringify(keys).includes(token), 'token is never listed');
  assert.equal((await admin.post(`/api/developer/keys/${keys[0].id}/revoke`, {})).status, 200);
  assert.equal((await raw('/api/public/v1/qr?text=hello', { headers: auth })).status, 401);
  assert.equal((await admin.get('/api/developer/openapi.json')).data.openapi, '3.0.3');
});

test('lab: catalog and public page', async () => {
  const r = await admin.post('/api/lab/items', { title: 'LS Inventory Central', kind: 'project', summary: 'Aset QR/NFC', body: '## Modul\n\n- assets\n- audit log\n\n[Repo](https://github.com/x/y)', status: 'live', tags: 'iot, inventory', published: true });
  assert.equal(r.status, 201);
  assert.equal((await admin.post('/api/lab/items', { title: 'LS Inventory Central' })).status, 409, 'slug taken');
  await admin.post('/api/lab/items', { title: 'Draft rahasia', published: false });
  const slug = (await pool.query(`SELECT slug FROM core.organizations WHERE id = $1`, [fx.orgs.B])).rows[0].slug;
  const cat = await (await raw(`/share/lab/${slug}`)).text();
  assert.match(cat, /LS Inventory Central/); assert.doesNotMatch(cat, /Draft rahasia/);
  const art = await (await raw(`/share/lab/${slug}/ls-inventory-central`)).text();
  assert.match(art, /<li>audit log<\/li>/); assert.match(art, /href="https:\/\/github.com\/x\/y"/);
  assert.equal((await admin.get('/api/lab/items?q=nfc')).data.data.length, 1);
});

test('migration: contacts, sites, announcement and unsubscribe', async () => {
  await pool.query(`INSERT INTO migration.contacts(organization_id, email, name, source_app, unsubscribe_token, status) VALUES
    ($1, 'a.${fx.tag}@example.com', 'Ani Lestari', 'old-app', md5(random()::text) || substr(md5(random()::text), 1, 8), 'active'),
    ($1, 'b.${fx.tag}@example.com', 'Bima', 'old-app', md5(random()::text) || substr(md5(random()::text), 1, 8), 'active'),
    ($1, 'c.${fx.tag}@example.com', 'Uji coba', 'old-app', md5(random()::text) || substr(md5(random()::text), 1, 8), 'excluded')`, [fx.orgs.B]);
  assert.equal((await admin.post('/api/migration/contacts', { email: `a.${fx.tag}@example.com`, source_app: 'old-app' })).status, 409);
  assert.equal((await admin.post('/api/migration/sites', { host: 'tools.example.com', source_app: 'old-app', purpose: 'Tools', new_url: '/utilities', status: 'redirect_ready' })).status, 201);
  const t = (await admin.get('/api/migration/template?audience=old-app')).data.data;
  assert.match(t.body, /tools\.example\.com → http:\/\/localhost:\d+\/utilities/);
  const a = await admin.post('/api/migration/announcements', { subject: 'Kami pindah ke ORVA', body: t.body, audience: 'old-app' });
  assert.equal(a.status, 201);
  const det = (await admin.get(`/api/migration/announcements/${a.data.data.id}`)).data.data;
  assert.equal(det.recipients.length, 2, 'excluded contacts get no email');
  assert.match(det.preview_html, /Halo Ani/);
  // Without outgoing mail the send is refused; with it, one email per contact is queued.
  const noMail = await admin.post(`/api/migration/announcements/${a.data.data.id}/send`, {});
  if (noMail.status === 409) {
    assert.match(noMail.data.error, /Outgoing Mail/);
    // Unreachable local port: the outbox worker fails fast and nothing leaves the machine.
    await pool.query(`INSERT INTO core.smtp_servers(organization_id, description, host, port, encryption, from_email) VALUES ($1, 'Test', '127.0.0.1', 1, 'none', 'noreply@example.com')`, [fx.orgs.B]);
  }
  const sent = await admin.post(`/api/migration/announcements/${a.data.data.id}/send`, {});
  if (sent.status === 200) {
    assert.equal(sent.data.data.recipients, 2);
    assert.equal((await admin.put(`/api/migration/announcements/${a.data.data.id}`, { subject: 'x' })).status, 409);
    const outbox = await pool.query(`SELECT list_unsubscribe FROM core.email_outbox WHERE organization_id = $1 AND module_key = 'migration'`, [fx.orgs.B]);
    assert.equal(outbox.rowCount, 2);
    const unsub = outbox.rows[0].list_unsubscribe.replace(/^https?:\/\/[^/]+/, '');
    assert.equal((await raw(unsub)).status, 200);
    const done = await raw(unsub, { method: 'POST', headers: { origin: server.base, 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
    assert.match(await done.text(), /Berhasil berhenti/);
    assert.equal((await pool.query(`SELECT count(*) AS n FROM migration.contacts WHERE organization_id = $1 AND status = 'unsubscribed'`, [fx.orgs.B])).rows[0].n, 1);
  } else assert.fail(`send failed: ${JSON.stringify(sent.data)}`);
  await pool.query(`DELETE FROM core.email_outbox WHERE organization_id = $1`, [fx.orgs.B]);
  await pool.query(`DELETE FROM core.smtp_servers WHERE organization_id = $1`, [fx.orgs.B]).catch(() => {});
  const o = (await admin.get('/api/migration/overview')).data.data;
  assert.equal(o.sources[0].total, 3); assert.equal(o.sites.redirect_ready, 1);
});
