// Helpdesk email tests against a local fake SMTP server: acknowledgement,
// replies (threading, UTF-8), resolution notice, AUTH with the encrypted
// Settings Center password, failover across servers, failures and retry.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createCipheriv, randomBytes } from 'node:crypto';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';

let server; let fx; let admin; let agent; let smtp;
const ctx = {};

/** Minimal SMTP server that records messages (EHLO, AUTH PLAIN/LOGIN, MAIL, RCPT, DATA). */
function fakeSmtp({ user, pass }) {
  const messages = []; const auths = [];
  const srv = net.createServer((sock) => {
    let data = null; let mode = null; let login = [];
    sock.write('220 fake ESMTP\r\n');
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data !== null) {
          if (line === '.') { messages.push(data.cur); data = null; sock.write('250 OK queued\r\n'); } else data.cur.raw += (line.startsWith('..') ? line.slice(1) : line) + '\r\n';
          continue;
        }
        if (mode === 'login') { login.push(Buffer.from(line, 'base64').toString()); if (login.length === 1) sock.write('334 UGFzc3dvcmQ6\r\n'); else { mode = null; auths.push(login.join(':')); sock.write(login[0] === user && login[1] === pass ? '235 ok\r\n' : '535 bad\r\n'); } continue; }
        const [verb] = line.split(' ');
        if (/^EHLO/i.test(verb)) sock.write('250-fake\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n');
        else if (/^AUTH/i.test(verb)) {
          const parts = line.split(' ');
          if (parts[1] === 'PLAIN') { const [, u, p] = Buffer.from(parts[2], 'base64').toString().split('\0'); auths.push(`${u}:${p}`); sock.write(u === user && p === pass ? '235 ok\r\n' : '535 bad\r\n'); }
          else { mode = 'login'; login = []; sock.write('334 VXNlcm5hbWU6\r\n'); }
        } else if (/^MAIL/i.test(verb)) { sock.cur = { from: line, to: [], raw: '' }; sock.write('250 ok\r\n'); }
        else if (/^RCPT/i.test(verb)) { sock.cur.to.push(line); sock.write('250 ok\r\n'); }
        else if (/^DATA/i.test(verb)) { data = { cur: sock.cur }; sock.write('354 go\r\n'); }
        else if (/^QUIT/i.test(verb)) { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('250 ok\r\n');
      }
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ port: srv.address().port, messages, auths, close: () => srv.close() })));
}
function seal(password) {
  const key = Buffer.from(process.env.ORVA_SETTINGS_ENCRYPTION_KEY).subarray(0, 32); const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv); const data = Buffer.concat([c.update(password, 'utf8'), c.final()]);
  return [iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}
const decode = (raw) => {
  const parts = [...raw.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)\r\n(?:--|$)/g)].map((m) => Buffer.from(m[1].replace(/\r\n/g, ''), 'base64').toString('utf8'));
  return { text: parts[0] || '', html: parts[1] || '', header: (h) => (raw.match(new RegExp(`^${h}: (.*)$`, 'mi')) || [])[1] };
};
const subjectOf = (raw) => { const s = decode(raw).header('Subject') || ''; const m = s.match(/^=\?UTF-8\?B\?(.+)\?=$/); return m ? Buffer.from(m[1], 'base64').toString('utf8') : s; };
async function waitFor(fn, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 150)); } throw new Error('timeout'); }

before(async () => {
  fx = await createFixture();
  smtp = await fakeSmtp({ user: 'helpdesk@uji.test', pass: 'rahasia-ü' });
  // A broken server first (closed port) to prove failover, then the working one.
  const closed = await new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  await pool.query(`INSERT INTO core.smtp_servers(organization_id, description, priority, host, port, encryption, username, password_ciphertext, from_email) VALUES
    ($1, 'Rusak', 1, '127.0.0.1', $2, 'none', '', '', 'noreply@uji.test'), ($1, 'Utama', 5, '127.0.0.1', $3, 'none', 'helpdesk@uji.test', $4, 'helpdesk@uji.test')`,
  [fx.orgs.B, closed, smtp.port, seal('rahasia-ü')]);
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  agent = new Client(server.base); await agent.login(fx.users.memberB.email, fx.password);
});
after(async () => { smtp?.close(); server?.stop(); await fx?.cleanup(); await closePool(); });

test('email: acknowledgement on a new ticket, with SMTP auth and failover', async () => {
  const sla = { low: { response: 24, resolution: 120 }, normal: { response: 8, resolution: 48 }, high: { response: 4, resolution: 24 }, urgent: { response: 1, resolution: 8 } };
  assert.equal((await admin.put('/api/service/settings', { sla, email: { reply_to: 'bukan-email' } })).status, 422);
  await admin.put('/api/service/settings', { sla, email: { enabled: true, send_ack: true, send_resolved: true, reply_to: 'support@uji.test', signature: 'Tim Support PT Uji' } });
  const t = await agent.post('/api/service/tickets', { subject: 'Mesin kopi bocor – unit #12', contact_name: 'Bu Sinta', contact_email: 'sinta@pelanggan.test', priority: 'high' });
  assert.equal(t.status, 201);
  ctx.ticket = t.data.data.id; ctx.number = t.data.data.number;
  const ack = await waitFor(() => smtp.messages.find((m) => subjectOf(m.raw).includes('Tiket diterima')));
  assert.ok(smtp.auths.includes('helpdesk@uji.test:rahasia-ü'), 'authenticated with the decrypted password');
  assert.match(ack.to[0], /sinta@pelanggan\.test/);
  assert.equal(decode(ack.raw).header('Reply-To'), 'support@uji.test');
  assert.equal(decode(ack.raw).header('Message-ID'), `<ticket-${ctx.ticket}@orva>`);
  const row = await waitFor(async () => (await pool.query(`SELECT status, smtp_server_id FROM core.email_outbox WHERE reference_id = $1 AND status = 'sent'`, [ctx.ticket])).rows[0]);
  const used = (await pool.query(`SELECT description FROM core.smtp_servers WHERE id = $1`, [row.smtp_server_id])).rows[0].description;
  assert.equal(used, 'Utama', 'fell over to the working server');
});

test('email: replies are threaded and status is shown on the ticket', async () => {
  const r = await agent.post(`/api/service/tickets/${ctx.ticket}/actions/reply`, { body: 'Teknisi kami datang besok pukul 09.00. Mohon pastikan unit dimatikan.' });
  assert.equal(r.status, 200);
  const reply = await waitFor(() => smtp.messages.find((m) => subjectOf(m.raw).startsWith('Re: [')));
  const d = decode(reply.raw);
  assert.equal(subjectOf(reply.raw), `Re: [${ctx.number}] Mesin kopi bocor – unit #12`);
  assert.equal(d.header('In-Reply-To'), `<ticket-${ctx.ticket}@orva>`);
  assert.ok(d.text.includes('Teknisi kami datang besok pukul 09.00'));
  assert.ok(d.text.includes('Tim Support PT Uji'));
  assert.ok(d.html.includes('Yth. Bu Sinta'));
  const tk = await waitFor(async () => { const x = (await agent.get(`/api/service/tickets/${ctx.ticket}`)).data.data; return x.messages.find((m) => m.kind === 'reply' && m.email_status === 'sent') ? x : null; });
  assert.equal(tk.email_ready, true);
  // Internal notes never leave the building.
  const before = smtp.messages.length;
  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/note`, { body: 'Catatan internal' });
  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/reply`, { body: 'Hanya dicatat', send_email: false });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(smtp.messages.length, before);
  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/resolve`, { resolution_note: 'Seal pompa diganti.' });
  await waitFor(() => smtp.messages.find((m) => subjectOf(m.raw).includes('Selesai')));
});

test('email: tickets without email, failures, retry and the log', async () => {
  const t = (await agent.post('/api/service/tickets', { subject: 'Telepon saja', contact_name: 'Pak Andi' })).data.data.id;
  const r = await agent.post(`/api/service/tickets/${t}/actions/reply`, { body: 'x', send_email: true });
  assert.equal(r.status, 422, 'explicit email without an address is refused');
  assert.equal((await agent.post(`/api/service/tickets/${t}/actions/reply`, { body: 'Dicatat saja' })).status, 200, 'default: record only');

  // Break every server: the email is retried, then can be retried by an admin.
  await pool.query(`UPDATE core.smtp_servers SET port = 1 WHERE organization_id = $1`, [fx.orgs.B]);
  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/reopen`, {});
  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/reply`, { body: 'Pesan saat SMTP mati' });
  const failed = await waitFor(async () => (await pool.query(`SELECT id, status, last_error FROM core.email_outbox WHERE reference_id = $1 AND status = 'retry'`, [ctx.ticket])).rows[0]);
  assert.ok(failed.last_error.length > 0);
  assert.equal((await agent.get('/api/company/emails')).status, 403, 'email log is for org admins');
  const log = (await admin.get('/api/company/emails')).data;
  assert.ok(log.data.some((e) => e.id === failed.id && e.status === 'retry'));
  assert.equal(log.servers.length, 2);
  await pool.query(`UPDATE core.smtp_servers SET port = $2 WHERE organization_id = $1 AND description = 'Utama'`, [fx.orgs.B, smtp.port]);
  assert.equal((await admin.post(`/api/company/emails/${failed.id}/retry`)).status, 200);
  await waitFor(async () => (await pool.query(`SELECT 1 FROM core.email_outbox WHERE id = $1 AND status = 'sent'`, [failed.id])).rowCount);
  await pool.query(`DELETE FROM core.email_outbox WHERE organization_id = $1`, [fx.orgs.B]);
});
