// Sales documents by email (fake SMTP): quotation email marks it sent,
// invoice email only when posted, document content in the email, history.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';

let server; let fx; let admin; let member; let smtp;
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
const html = (raw) => { const parts = [...raw.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)\r\n(?:--|$)/g)]; return Buffer.from(parts[1][1].replace(/\r\n/g, ''), 'base64').toString('utf8'); };
const subject = (raw) => { const s = (raw.match(/^Subject: (.*)$/m) || [])[1] || ''; const m = s.match(/^=\?UTF-8\?B\?(.+)\?=$/); return m ? Buffer.from(m[1], 'base64').toString('utf8') : s; };
async function waitFor(fn, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 150)); } throw new Error('timeout'); }

before(async () => {
  fx = await createFixture();
  smtp = await fakeSmtp();
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberB.email, fx.password);
  ctx.customer = (await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Pelanggan Email', email: 'buyer@pelanggan.test' } })).data.data.id;
});
after(async () => { smtp?.close(); server?.stop(); await fx?.cleanup(); await closePool(); });

test('sales email: quotation is emailed and marked sent', async () => {
  const q = (await member.post('/api/sales/quotations', { customer_id: ctx.customer, lines: [{ description: 'Instalasi CCTV 8 kamera', quantity: 1, unit_price: 12500000 }], terms: 'DP 50%' })).data.data.id;
  const draft = (await member.get(`/api/sales/quotations/${q}/email`)).data.data;
  assert.equal(draft.to, 'buyer@pelanggan.test');
  assert.equal(draft.smtp_ready, false);
  assert.equal((await member.post(`/api/sales/quotations/${q}/email`, { to: 'buyer@pelanggan.test', subject: 'x' })).status, 409, 'needs an SMTP server');
  await pool.query(`INSERT INTO core.smtp_servers(organization_id, description, priority, host, port, encryption, from_email) VALUES ($1,'Uji',5,'127.0.0.1',$2,'none','sales@uji.test')`, [fx.orgs.B, smtp.port]);
  assert.equal((await member.post(`/api/sales/quotations/${q}/email`, { to: 'bukan-email', subject: 'x' })).status, 422);
  const d2 = (await member.get(`/api/sales/quotations/${q}/email`)).data.data;
  const r = await member.post(`/api/sales/quotations/${q}/email`, { to: d2.to, cc: 'boss@pelanggan.test', subject: d2.subject, message: d2.message });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const msg = await waitFor(() => smtp.messages.find((m) => subject(m.raw).startsWith('Penawaran Harga')));
  assert.equal(msg.rcpt.length, 2, 'to + cc');
  const body = html(msg.raw);
  assert.ok(body.includes('Instalasi CCTV 8 kamera'));
  assert.ok(body.includes('DP 50%'));
  assert.ok(body.includes('PENAWARAN HARGA'));
  const qd = (await member.get(`/api/sales/quotations/${q}`)).data.data;
  assert.equal(qd.status, 'sent');
  assert.ok(qd.events.some((e) => e.event_type === 'emailed'));
  const hist = await waitFor(async () => { const h = (await member.get(`/api/sales/quotations/${q}/email`)).data.data.history; return h[0]?.status === 'sent' ? h : null; });
  assert.equal(hist.length, 1);
});

test('sales email: invoices only after posting', async () => {
  const so = (await admin.post('/api/sales/orders', { customer_id: ctx.customer, direct_reason: 'Order telepon', lines: [{ description: 'Maintenance bulanan', quantity: 1, unit_price: 3000000 }] })).data.data.id;
  const inv = (await admin.post(`/api/sales/orders/${so}/actions/create_invoice`)).data.data.invoice_id;
  assert.equal((await member.post(`/api/sales/invoices/${inv}/email`, { to: 'buyer@pelanggan.test', subject: 'x' })).status, 409, 'draft invoices are not sent');
  await pool.query(`UPDATE core.organizations SET profile = profile || '{"bank_accounts":"BCA 123-456 a.n. PT Uji"}'::jsonb WHERE id = $1`, [fx.orgs.B]);
  await admin.post(`/api/sales/invoices/${inv}/actions/post`);
  const d = (await member.get(`/api/sales/invoices/${inv}/email`)).data.data;
  assert.match(d.subject, /^Invoice INV\//);
  assert.equal((await member.post(`/api/sales/invoices/${inv}/email`, { to: d.to, subject: d.subject, message: d.message })).status, 200);
  const msg = await waitFor(() => smtp.messages.find((m) => subject(m.raw).startsWith('Invoice INV/')));
  const body = html(msg.raw);
  assert.ok(body.includes('BCA 123-456 a.n. PT Uji'), 'bank accounts on invoices');
  assert.ok(body.includes('Maintenance bulanan'));
  assert.equal((await member.post(`/api/sales/orders/${so}/email`, { to: 'buyer@pelanggan.test', subject: 'Konfirmasi', message: 'Terima kasih' })).status, 200);
});
