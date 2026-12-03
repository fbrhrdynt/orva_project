// Marketing tests (fake SMTP): rendering, contacts & import (CSV, CRM),
// consent rules, campaign send with personal emails, tracking (open, click,
// no open redirect), one-click unsubscribe, scheduling, analytics.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';
import { renderEmail, extractLinks, parseContactsCsv, runScheduled } from '../apps/module/mod-marketing/api/module.mjs';

let server; let fx; let admin; let member; let adminA; let smtp;
const ctx = {};
function fakeSmtp() {
  const messages = [];
  const srv = net.createServer((sock) => {
    sock.write('220 fake\r\n'); let buf = ''; let data = null;
    sock.on('data', (d) => {
      buf += d.toString('utf8'); let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data) { if (line === '.') { messages.push(data); data = null; sock.write('250 ok\r\n'); } else data.raw += line + '\r\n'; continue; }
        if (/^EHLO/i.test(line)) sock.write('250-fake\r\n250 8BITMIME\r\n');
        else if (/^RCPT/i.test(line)) { sock.rcpt = [...(sock.rcpt || []), line]; sock.write('250 ok\r\n'); }
        else if (/^DATA/i.test(line)) { data = { raw: '', rcpt: sock.rcpt }; sock.rcpt = []; sock.write('354 go\r\n'); }
        else if (/^QUIT/i.test(line)) { sock.write('221 bye\r\n'); sock.end(); } else sock.write('250 ok\r\n');
      }
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ port: srv.address().port, messages, close: () => srv.close() })));
}
const htmlOf = (raw) => { const parts = [...raw.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)\r\n(?:--|$)/g)]; return Buffer.from(parts[1][1].replace(/\r\n/g, ''), 'base64').toString('utf8'); };
async function waitFor(fn, ms = 10000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 150)); } throw new Error('timeout'); }

before(async () => {
  fx = await createFixture();
  smtp = await fakeSmtp();
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberB.email, fx.password);
  adminA = new Client(server.base); await adminA.login(fx.users.adminA.email, fx.password);
});
after(async () => { smtp?.close(); server?.stop(); await fx?.cleanup(); await closePool(); });

test('marketing: rendering and parsing', () => {
  const body = '# Halo {{first_name}}!\n\nPromo **akhir tahun** untuk {{company}}: [lihat katalog](https://contoh.id/katalog?a=1&b=2).\n\n- Diskon 20%\n- Gratis ongkir\n\n[[Belanja sekarang](https://contoh.id/shop)]\n\n<script>alert(1)</script>';
  assert.deepEqual(extractLinks(body), ['https://contoh.id/katalog?a=1&b=2', 'https://contoh.id/shop']);
  const r = renderEmail(body, { vars: { name: 'Budi <b>Santoso</b>', company: 'PT A&B' }, org: { name: 'PT Orva' }, link: (i) => `https://t/${i}`, unsubscribeUrl: 'https://u/x' });
  assert.match(r.html, /Halo Budi!/);
  assert.match(r.html, /PT A&amp;B/);
  assert.match(r.html, /<strong>akhir tahun<\/strong>/);
  assert.match(r.html, /href="https:\/\/t\/0"/); assert.match(r.html, /href="https:\/\/t\/1"/);
  assert.match(r.html, /<li[^>]*>Diskon 20%<\/li>/);
  assert.ok(!r.html.includes('<script>'), 'body HTML is escaped');
  assert.match(r.html, /Berhenti berlangganan/);
  assert.match(r.text, /lihat katalog \(https:\/\/t\/0\)/);
  assert.match(r.text, /Belanja sekarang: https:\/\/t\/1/);
  assert.deepEqual(parseContactsCsv('email,nama,perusahaan\na@x.id, Ani, PT X\n\nb@y.id;Budi'), [{ email: 'a@x.id', name: 'Ani', company: 'PT X' }, { email: 'b@y.id', name: 'Budi', company: '' }]);
});

test('marketing: contacts, lists, import and consent', async () => {
  assert.equal((await adminA.get('/api/marketing/contacts')).status, 403, 'org A does not run Marketing');
  ctx.list = (await member.post('/api/marketing/lists', { name: 'Newsletter' })).data.data.id;
  ctx.vip = (await member.post('/api/marketing/lists', { name: 'VIP' })).data.data.id;
  assert.equal((await member.post('/api/marketing/contacts/import', { csv: 'a@x.id', list_ids: [ctx.list] })).status, 422, 'consent note required');
  const imp = await member.post('/api/marketing/contacts/import', { csv: 'email,nama,perusahaan\nani@pelanggan.test,Ani Wijaya,PT Satu\nBUDI@pelanggan.test,Budi,PT Dua\nbukan-email', list_ids: [ctx.list], consent_note: 'Formulir pameran 2026' });
  assert.equal(imp.status, 200, JSON.stringify(imp.data));
  assert.deepEqual(imp.data.data, { added: 2, updated: 0, skipped: 1 });
  await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Tiga', email: 'beli@tiga.test' } });
  await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Satu', email: 'ani@pelanggan.test' } });
  const crm = await member.post('/api/marketing/contacts/import', { source: 'crm', entities: ['customers'], list_ids: [ctx.vip], consent_note: 'Pelanggan aktif' });
  assert.deepEqual(crm.data.data, { added: 1, updated: 1, skipped: 0 }, 'existing email updated, not duplicated');
  assert.equal((await member.post('/api/marketing/contacts', { email: 'ani@pelanggan.test' })).status, 409);
  const ani = (await member.get('/api/marketing/contacts?q=ani')).data.data[0];
  assert.deepEqual(ani.lists.sort(), ['Newsletter', 'VIP']);
  assert.equal(ani.email, 'ani@pelanggan.test');
  const lists = (await member.get('/api/marketing/lists')).data.data;
  assert.equal(lists.find((l) => l.name === 'Newsletter').subscribed, 2);
});

test('marketing: campaign send, tracking, unsubscribe', async () => {
  const c = await member.post('/api/marketing/campaigns', { name: 'Promo Desember', subject: 'Halo {{first_name}}, promo akhir tahun', preheader: 'Diskon 20%', list_ids: [ctx.list, ctx.vip],
    body: '# Halo {{first_name}}\n\nDiskon untuk {{company}}. [Katalog](https://contoh.id/katalog)\n\n[[Belanja](https://contoh.id/shop)]' });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  ctx.c = c.data.data.id;
  assert.equal((await member.put(`/api/marketing/campaigns/${ctx.c}`, { name: 'x', body: '[a](javascript:alert(1))', list_ids: [] })).status, 200, 'non-http links are plain text, not links');
  await member.put(`/api/marketing/campaigns/${ctx.c}`, { name: 'Promo Desember', subject: 'Halo {{first_name}}, promo akhir tahun', preheader: 'Diskon 20%', list_ids: [ctx.list, ctx.vip],
    body: '# Halo {{first_name}}\n\nDiskon untuk {{company}}. [Katalog](https://contoh.id/katalog)\n\n[[Belanja](https://contoh.id/shop)]' });
  const pv = (await member.get(`/api/marketing/campaigns/${ctx.c}/preview`)).data.data;
  assert.equal(pv.subject, 'Halo Budi, promo akhir tahun');
  assert.equal((await member.post(`/api/marketing/campaigns/${ctx.c}/actions/send`)).status, 403, 'sending needs approve');
  assert.equal((await admin.post(`/api/marketing/campaigns/${ctx.c}/actions/send`)).status, 409, 'SMTP not configured');
  await pool.query(`INSERT INTO core.smtp_servers(organization_id, description, priority, host, port, encryption, from_email) VALUES ($1,'Uji',5,'127.0.0.1',$2,'none','promo@uji.test')`, [fx.orgs.B, smtp.port]);
  assert.equal((await member.post(`/api/marketing/campaigns/${ctx.c}/test`, { email: 'saya@uji.test' })).status, 200);
  const d = (await member.get(`/api/marketing/campaigns/${ctx.c}`)).data.data;
  assert.equal(d.audience, 3, 'deduplicated across lists');
  const sent = await admin.post(`/api/marketing/campaigns/${ctx.c}/actions/send`);
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.data.recipients, 3);
  await waitFor(() => smtp.messages.length >= 4);
  const msg = smtp.messages.find((m) => m.rcpt.some((r) => r.includes('ani@pelanggan.test')));
  assert.match(msg.raw, /^List-Unsubscribe: <http:\/\/localhost:\d+\/api\/marketing\/u\/[a-f0-9]{40}>$/m);
  assert.match(msg.raw, /^List-Unsubscribe-Post: List-Unsubscribe=One-Click$/m);
  const html = htmlOf(msg.raw);
  assert.match(html, /Halo Ani/);
  assert.match(html, /Diskon untuk PT Satu/);
  const tokenAni = html.match(/\/api\/marketing\/t\/o\/([a-f0-9]{40})/)[1];
  // Open pixel, click redirect (only stored URLs), unsubscribe.
  const px = await fetch(`${server.base}/api/marketing/t/o/${tokenAni}`);
  assert.equal(px.headers.get('content-type'), 'image/gif');
  const click = await fetch(`${server.base}/api/marketing/t/c/${tokenAni}/1`, { redirect: 'manual' });
  assert.equal(click.status, 302);
  assert.equal(click.headers.get('location'), 'https://contoh.id/shop');
  assert.equal((await fetch(`${server.base}/api/marketing/t/c/${tokenAni}/7`, { redirect: 'manual' })).status, 404);
  assert.equal((await fetch(`${server.base}/api/marketing/t/c/${'0'.repeat(40)}/0`, { redirect: 'manual' })).status, 404);
  const page = await fetch(`${server.base}/api/marketing/u/${tokenAni}`);
  assert.match(await page.text(), /Ya, berhenti berlangganan/);
  assert.equal((await member.get('/api/marketing/contacts?q=ani')).data.data[0].status, 'subscribed', 'viewing the page does not unsubscribe');
  const one = await fetch(`${server.base}/api/marketing/u/${tokenAni}`, { method: 'POST', body: 'List-Unsubscribe=One-Click', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(one.status, 200);
  assert.equal((await member.get('/api/marketing/contacts?q=ani')).data.data[0].status, 'unsubscribed');
  const st = (await member.get(`/api/marketing/campaigns/${ctx.c}`)).data.data;
  assert.equal(st.status, 'sent');
  assert.equal(st.stats.delivered, 3);
  assert.equal(st.stats.opened, 1); assert.equal(st.stats.clicked, 1); assert.equal(st.stats.unsubscribed, 1);
  assert.equal(st.links.find((l) => l.position === 1).clicks, 1);
  assert.equal((await member.put(`/api/marketing/campaigns/${ctx.c}`, { name: 'x' })).status, 409, 'sent campaigns are locked');
  // Re-subscribing needs fresh consent.
  const aniId = (await member.get('/api/marketing/contacts?q=ani')).data.data[0].id;
  assert.equal((await member.put(`/api/marketing/contacts/${aniId}`, { status: 'subscribed', list_ids: [ctx.list] })).status, 422);
});

test('marketing: schedule, duplicate, analytics', async () => {
  const dup = (await member.post(`/api/marketing/campaigns/${ctx.c}/actions/duplicate`)).data.data.id;
  assert.equal((await admin.post(`/api/marketing/campaigns/${dup}/actions/schedule`, { at: new Date(Date.now() + 10000).toISOString() })).status, 422, 'at least 1 minute ahead');
  const at = new Date(Date.now() + 120000).toISOString();
  assert.equal((await admin.post(`/api/marketing/campaigns/${dup}/actions/schedule`, { at })).status, 200);
  assert.equal(await runScheduled(new Date()), 0, 'not due yet');
  const before = smtp.messages.length;
  assert.equal(await runScheduled(new Date(Date.now() + 180000)), 1);
  const d = (await member.get(`/api/marketing/campaigns/${dup}`)).data.data;
  assert.equal(d.status, 'sent');
  assert.equal(d.recipient_count, 2, 'the unsubscribed contact is skipped');
  await waitFor(() => smtp.messages.length >= before + 2);
  const sec = (await admin.get('/api/analytics/dashboard')).data.data.sections.find((x) => x.module_key === 'marketing');
  assert.ok(sec);
  assert.equal(sec.kpis.find((k) => k.key === 'sent').value, 5);
  assert.equal(sec.kpis.find((k) => k.key === 'subscribed').value, 2);
});
