// Inbound helpdesk email against a local fake IMAP server: replies join
// their ticket (subject number or thread headers), quoted history is
// stripped, new emails open tickets (customer matched from CRM), replies to
// closed tickets open a new one, loops / auto-replies / duplicates are
// skipped, messages are marked \Seen.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';

let server; let fx; let admin; let agent; let imap;
const ctx = {};

/** Fake IMAP server: one mailbox, messages added by tests. */
function fakeImap({ user, pass }) {
  const box = []; const logins = [];
  const srv = net.createServer((sock) => {
    sock.write('* OK fake IMAP ready\r\n');
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        const [tag, ...rest] = line.split(' ');
        const cmd = rest.join(' ');
        if (/^LOGIN /i.test(cmd)) {
          const [, u, p] = cmd.match(/^LOGIN "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"$/i) || [];
          logins.push(u);
          sock.write(u === user && p?.replace(/\\(.)/g, '$1') === pass ? `${tag} OK logged in\r\n` : `${tag} NO bad credentials\r\n`);
        } else if (/^SELECT/i.test(cmd)) sock.write(`* ${box.length} EXISTS\r\n${tag} OK [READ-WRITE] selected\r\n`);
        else if (/^UID SEARCH UNSEEN/i.test(cmd)) sock.write(`* SEARCH ${box.filter((m) => !m.seen).map((m) => m.uid).join(' ')}\r\n${tag} OK search done\r\n`);
        else if (/^UID FETCH (\d+)/i.test(cmd)) {
          const m = box.find((x) => x.uid === Number(cmd.match(/^UID FETCH (\d+)/i)[1]));
          if (m) { const bytes = Buffer.from(m.raw, 'latin1'); sock.write(`* ${m.uid} FETCH (UID ${m.uid} BODY[] {${bytes.length}}\r\n`); sock.write(bytes); sock.write(')\r\n'); }
          sock.write(`${tag} OK fetch done\r\n`);
        } else if (/^UID STORE (\d+)/i.test(cmd)) { const m = box.find((x) => x.uid === Number(cmd.match(/^UID STORE (\d+)/i)[1])); if (m) m.seen = true; sock.write(`${tag} OK stored\r\n`); }
        else if (/^LOGOUT/i.test(cmd)) { sock.write(`* BYE\r\n${tag} OK bye\r\n`); sock.end(); }
        else sock.write(`${tag} BAD unknown\r\n`);
      }
    });
  });
  let uid = 100;
  const add = (raw) => box.push({ uid: ++uid, raw, seen: false });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ port: srv.address().port, box, add, logins, close: () => srv.close() })));
}
const mail = ({ from, subject, body, inReplyTo, messageId, extra = '' }) => {
  const headers = [`From: ${from}`, 'To: support@uji.test', `Subject: ${subject}`, `Message-ID: ${messageId}`, ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []), ...(extra ? [extra] : []),
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: 8bit'];
  return `${headers.join('\r\n')}\r\n\r\n${Buffer.from(body, 'utf8').toString('latin1')}\r\n`;
};

before(async () => {
  fx = await createFixture();
  imap = await fakeImap({ user: 'support@uji.test', pass: 'imap"rahasia' });
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  agent = new Client(server.base); await agent.login(fx.users.memberB.email, fx.password);
});
after(async () => { imap?.close(); server?.stop(); await fx?.cleanup(); await closePool(); });

const sla = { low: { response: 24, resolution: 120 }, normal: { response: 8, resolution: 48 }, high: { response: 4, resolution: 24 }, urgent: { response: 1, resolution: 8 } };

test('inbound: mailbox settings are validated and the password is never returned', async () => {
  assert.equal((await admin.put('/api/service/settings', { sla, inbound: { enabled: true, host: '127.0.0.1', port: imap.port, encryption: 'none', username: 'support@uji.test' } })).status, 422, 'password required to enable');
  assert.equal((await agent.put('/api/service/settings', { sla, inbound: { enabled: true } })).status, 403);
  const r = await admin.put('/api/service/settings', { sla, email: { reply_to: 'support@uji.test' }, inbound: { enabled: true, host: '127.0.0.1', port: imap.port, encryption: 'none', username: 'support@uji.test', password: 'imap"rahasia', create_tickets: true } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const st = (await agent.get('/api/service/settings')).data.data.inbound;
  assert.equal(st.has_password, true);
  assert.equal(st.password_cipher, undefined);
  assert.equal(st.password, undefined);
});

test('inbound: new email opens a ticket, replies join it, history is stripped', async () => {
  ctx.customer = (await admin.post('/api/crm/records', { entity: 'customers', data: { name: 'PT Mitra Kopi', email: 'rina@mitrakopi.test' } })).data.data.id;
  imap.add(mail({ from: 'Rina Wulan <Rina@MitraKopi.test>', subject: 'Mesin espresso tidak panas', body: 'Selamat pagi,\r\nmesin espresso di outlet Kemang tidak panas sejak kemarin.', messageId: '<m1@mitrakopi.test>' }));
  const r1 = (await admin.post('/api/service/inbound/check')).data.data;
  assert.equal(r1.ticket, 1, JSON.stringify(r1));
  assert.deepEqual(imap.logins, ['support@uji.test']);
  const list = (await agent.get('/api/service/tickets?view=open')).data.data;
  const t = list.find((x) => x.subject === 'Mesin espresso tidak panas');
  assert.ok(t);
  ctx.ticket = t.id; ctx.number = t.number;
  const d = (await agent.get(`/api/service/tickets/${t.id}`)).data.data;
  assert.equal(d.customer_id, ctx.customer, 'customer recognized from the CRM email');
  assert.equal(d.channel, 'email');
  assert.equal(d.contact_name, 'Rina Wulan');
  assert.ok(d.description.includes('outlet Kemang'));

  // Agent answers; the customer replies by email with quoted history.
  await agent.post(`/api/service/tickets/${t.id}/actions/reply`, { body: 'Teknisi kami datang jam 13.00.', wait_customer: true, send_email: false });
  imap.add(mail({ from: 'Rina Wulan <rina@mitrakopi.test>', subject: `Re: [${ctx.number}] Mesin espresso tidak panas`, messageId: '<m2@mitrakopi.test>',
    body: 'Baik, kami tunggu jam 13.00.\r\n\r\nPada Sen, 30 Nov 2026 09.00 Tim Support <support@uji.test> menulis:\r\n> Teknisi kami datang jam 13.00.' }));
  // A reply found only through the thread header (subject edited by the customer).
  imap.add(mail({ from: 'rina@mitrakopi.test', subject: 'satu lagi', messageId: '<m3@mitrakopi.test>', inReplyTo: `<ticket-${t.id}@orva>`, body: 'Mohon bawa filter cadangan juga.' }));
  const r2 = (await admin.post('/api/service/inbound/check')).data.data;
  assert.equal(r2.reply, 2, JSON.stringify(r2));
  const d2 = (await agent.get(`/api/service/tickets/${t.id}`)).data.data;
  const customer = d2.messages.filter((x) => x.kind === 'customer');
  assert.equal(customer.length, 2);
  assert.equal(customer[0].body, 'Baik, kami tunggu jam 13.00.', 'quoted history removed');
  assert.equal(d2.status, 'open', 'pending ticket goes back to the assigned agent');
  assert.ok(imap.box.every((m) => m.seen), 'imported messages are marked seen');
});

test('inbound: duplicates, loops, auto-replies and closed tickets', async () => {
  // The same Message-ID again (e.g. moved back to unseen) is ignored.
  imap.add(mail({ from: 'rina@mitrakopi.test', subject: `Re: [${ctx.number}] x`, messageId: '<m2@mitrakopi.test>', body: 'duplikat' }));
  imap.add(mail({ from: 'support@uji.test', subject: 'Loop', messageId: '<loop@uji.test>', body: 'kiriman sendiri' }));
  imap.add(mail({ from: 'robot@mitrakopi.test', subject: 'Out of office', messageId: '<ooo@mitrakopi.test>', body: 'Saya cuti', extra: 'Auto-Submitted: auto-replied' }));
  const r = (await admin.post('/api/service/inbound/check')).data.data;
  assert.equal(r.skipped, 3, JSON.stringify(r));
  assert.equal(r.ticket + r.reply, 0);

  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/resolve`, { resolution_note: 'Heater diganti.', send_email: false });
  await agent.post(`/api/service/tickets/${ctx.ticket}/actions/close`, { satisfaction: 5 });
  imap.add(mail({ from: 'rina@mitrakopi.test', subject: `Re: [${ctx.number}] Mesin espresso tidak panas`, messageId: '<m9@mitrakopi.test>', body: 'Mesinnya rusak lagi.' }));
  const r3 = (await admin.post('/api/service/inbound/check')).data.data;
  assert.equal(r3.ticket, 1, 'reply to a closed ticket opens a new one');
  const status = (await pool.query(`SELECT fetched_total, tickets_created, replies_added, last_error FROM service.inbound_status WHERE organization_id = $1`, [fx.orgs.B])).rows[0];
  assert.equal(status.tickets_created, 2);
  assert.equal(status.replies_added, 2);
  // Wrong password is reported, not thrown.
  await admin.put('/api/service/settings', { sla, inbound: { enabled: true, password: 'salah' } });
  const bad = (await admin.post('/api/service/inbound/check')).data.data;
  assert.ok(bad.errors[0].includes('bad credentials'), JSON.stringify(bad));
  assert.ok((await agent.get('/api/service/settings')).data.data.inbound.status.last_error.includes('bad credentials'));
});
