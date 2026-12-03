// Outbound email for every module, through the organization's SMTP servers
// configured in Settings Center (core.smtp_servers, tried by priority).
//
// Modules call enqueueEmail() inside their own transaction (the message is
// only sent if the business change commits). A background worker sends the
// outbox with retries and failover across the organization's active servers.
// No third-party dependency: a small SMTP client over node:net / node:tls
// (implicit TLS, STARTTLS, AUTH PLAIN/LOGIN, UTF-8 MIME).
import net from 'node:net';
import tls from 'node:tls';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { pool } from './db.mjs';

const MAX_ATTEMPTS = 6;
const BACKOFF_MIN = [1, 2, 5, 15, 60, 240];
const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
export const isEmail = (v) => typeof v === 'string' && v.length <= 254 && EMAIL_RE.test(v);

/** Decrypt a Settings Center secret (aes-256-gcm "iv.tag.data", base64). */
export function decryptSecret(cipher) {
  if (!cipher) return '';
  const secret = process.env.ORVA_SETTINGS_ENCRYPTION_KEY;
  if (!secret) throw new Error('ORVA_SETTINGS_ENCRYPTION_KEY belum dikonfigurasi di server.');
  const [iv, tag, data] = cipher.split('.').map((x) => Buffer.from(x, 'base64'));
  const d = createDecipheriv('aes-256-gcm', Buffer.from(secret).subarray(0, 32), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

/** Active SMTP servers of an organization, best first. */
export async function smtpServers(orgId, db = pool) {
  const { rows } = await db.query(`SELECT * FROM core.smtp_servers WHERE organization_id = $1 AND active ORDER BY priority, created_at`, [orgId]);
  return rows;
}
export async function emailConfigured(orgId, db = pool) {
  return (await smtpServers(orgId, db)).some((s) => isEmail(s.from_email));
}

// ------------------------------------------------------------------- MIME
const encWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
const addr = (email, name) => (name ? `${encWord(name.replace(/["\r\n]/g, ''))} <${email}>` : email);
const b64lines = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
const clean = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();

export function buildMessage({ from, fromName, to, cc = [], replyTo, subject, text, html, messageId, inReplyTo, references, listUnsubscribe }) {
  const boundary = `orva-${randomBytes(12).toString('hex')}`;
  const headers = [
    `From: ${addr(from, fromName)}`, `To: ${to.map((t) => addr(t)).join(', ')}`, ...(cc.length ? [`Cc: ${cc.join(', ')}`] : []),
    ...(replyTo ? [`Reply-To: ${replyTo}`] : []), `Subject: ${encWord(clean(subject))}`, `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${messageId}`, ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []), ...(references ? [`References: ${references}`] : []),
    // Bulk mail (marketing): RFC 8058 one-click unsubscribe, required by Gmail and Yahoo for bulk senders.
    ...(listUnsubscribe ? [`List-Unsubscribe: <${clean(listUnsubscribe)}>`, 'List-Unsubscribe-Post: List-Unsubscribe=One-Click', 'Precedence: bulk'] : []),
    'MIME-Version: 1.0', 'X-Mailer: ORVA', `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const parts = [`--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64lines(text || '')}`];
  if (html) parts.push(`--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64lines(html)}`);
  return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}\r\n--${boundary}--\r\n`;
}

// ------------------------------------------------------------- SMTP client
/** Send one message through one server. Resolves on 250 after DATA, rejects with the server reply otherwise. */
export function smtpSend(server, { from, to, raw, timeoutMs = 20000 }) {
  return new Promise((resolve, reject) => {
    let socket; let buf = ''; let waiter = null; let done = false;
    const fail = (err) => { if (done) return; done = true; try { socket?.destroy(); } catch { /* ignore */ } reject(err instanceof Error ? err : new Error(String(err))); };
    const onData = (d) => {
      buf += d.toString('utf8');
      // A complete reply ends with a line "NNN text" (no dash after the code).
      const lines = buf.split('\r\n'); if (lines.length < 2) return;
      const last = lines[lines.length - 2];
      if (/^\d{3} /.test(last) && waiter) { const reply = buf; buf = ''; const w = waiter; waiter = null; w(reply); }
    };
    const read = () => new Promise((res) => { waiter = res; if (buf) onData(Buffer.alloc(0)); });
    const cmd = async (line, expect) => {
      if (line !== null) socket.write(line + '\r\n');
      const reply = await read();
      const code = Number(reply.slice(0, 3));
      if (!expect.includes(code)) throw new Error(`SMTP ${line === null ? 'greeting' : line.split(' ')[0]}: ${reply.trim().split('\r\n').pop()}`);
      return reply;
    };
    const attach = (s) => { socket = s; socket.setTimeout(timeoutMs, () => fail(new Error('SMTP timeout'))); socket.on('data', onData); socket.on('error', fail); };
    const run = async () => {
      await cmd(null, [220]);
      const host = 'orva.local';
      let ehlo = await cmd(`EHLO ${host}`, [250]);
      if (server.encryption === 'starttls') {
        if (!/STARTTLS/i.test(ehlo)) throw new Error('Server SMTP tidak mendukung STARTTLS');
        await cmd('STARTTLS', [220]);
        socket.removeListener('data', onData);
        await new Promise((res, rej) => { const t = tls.connect({ socket, servername: server.host }, res); t.once('error', rej); attach(t); });
        ehlo = await cmd(`EHLO ${host}`, [250]);
      }
      if (server.username) {
        const pass = decryptSecret(server.password_ciphertext);
        if (/AUTH[^\r\n]*PLAIN/i.test(ehlo)) await cmd(`AUTH PLAIN ${Buffer.from(`\0${server.username}\0${pass}`).toString('base64')}`, [235]);
        else { await cmd('AUTH LOGIN', [334]); await cmd(Buffer.from(server.username).toString('base64'), [334]); await cmd(Buffer.from(pass).toString('base64'), [235]); }
      }
      await cmd(`MAIL FROM:<${from}>`, [250]);
      for (const r of to) await cmd(`RCPT TO:<${r}>`, [250, 251]);
      await cmd('DATA', [354]);
      const body = raw.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
      socket.write(body.endsWith('\r\n') ? body : body + '\r\n');
      const reply = await cmd('.', [250]);
      try { socket.write('QUIT\r\n'); } catch { /* ignore */ }
      done = true; socket.end();
      resolve(reply.trim());
    };
    const start = () => run().catch(fail);
    if (server.encryption === 'ssl') { const s = tls.connect({ host: server.host, port: server.port, servername: server.host }, start); attach(s); }
    else { const s = net.connect({ host: server.host, port: server.port }, start); attach(s); }
  });
}

// ------------------------------------------------------------------ outbox
/**
 * Queue an email (inside the caller's transaction). Returns the outbox id.
 * opts: { module, refType, refId, to, cc, subject, text, html, replyTo, messageId, inReplyTo, references, listUnsubscribe }
 */
export async function enqueueEmail(client, session, opts) {
  const to = [].concat(opts.to).filter(Boolean);
  if (!to.length || to.some((t) => !isEmail(t))) throw Object.assign(new Error('Alamat email penerima tidak valid.'), { status: 422 });
  const messageId = opts.messageId || `<${randomBytes(12).toString('hex')}.${Date.now()}@orva>`;
  const { rows } = await client.query(
    `INSERT INTO core.email_outbox(organization_id, module_key, reference_type, reference_id, to_emails, cc_emails, reply_to, subject, text_body, html_body, message_id, in_reply_to, ref_headers, created_by, list_unsubscribe)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [session.organization.id, opts.module, opts.refType || '', opts.refId || null, to, (opts.cc || []).filter(isEmail), opts.replyTo || '', String(opts.subject).slice(0, 300), opts.text || '', opts.html || '', messageId, opts.inReplyTo || '', opts.references || '', session.user.id, opts.listUnsubscribe || '']);
  setTimeout(kickOutbox, 200).unref?.();
  return rows[0].id;
}

/** Status of queued emails by id (for module UIs). */
export async function emailStatuses(ids, db = pool) {
  if (!ids.length) return new Map();
  const { rows } = await db.query(`SELECT id, status, attempts, last_error, sent_at, to_emails FROM core.email_outbox WHERE id = ANY($1::uuid[])`, [ids]);
  return new Map(rows.map((r) => [r.id, r]));
}

let running = false;
/** Send due outbox emails (one worker per process). */
export async function kickOutbox() {
  if (running) return; running = true;
  try {
    for (;;) {
      const { rows } = await pool.query(
        `UPDATE core.email_outbox SET status = 'sending', attempts = attempts + 1, updated_at = now()
          WHERE id = (SELECT id FROM core.email_outbox WHERE status IN ('queued','retry') AND next_attempt_at <= now() ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
          RETURNING *`);
      const m = rows[0]; if (!m) break;
      try {
        const servers = (await smtpServers(m.organization_id)).filter((x) => isEmail(x.from_email));
        if (!servers.length) throw new Error('Belum ada server SMTP aktif (dengan alamat pengirim) untuk organisasi ini di Settings Center.');
        const org = (await pool.query(`SELECT name, profile FROM core.organizations WHERE id = $1`, [m.organization_id])).rows[0];
        let lastErr;
        for (const srv of servers) {
          try {
            const raw = buildMessage({ from: srv.from_email, fromName: org.name, to: m.to_emails, cc: m.cc_emails, replyTo: m.reply_to || undefined, subject: m.subject, text: m.text_body, html: m.html_body, messageId: m.message_id, inReplyTo: m.in_reply_to || undefined, references: m.ref_headers || undefined, listUnsubscribe: m.list_unsubscribe || undefined });
            const reply = await smtpSend(srv, { from: srv.from_email, to: [...m.to_emails, ...m.cc_emails], raw });
            await pool.query(`UPDATE core.email_outbox SET status = 'sent', sent_at = now(), smtp_server_id = $2, last_error = '', server_reply = $3, updated_at = now() WHERE id = $1`, [m.id, srv.id, reply.slice(0, 500)]);
            lastErr = null; break;
          } catch (e) { lastErr = e; }
        }
        if (lastErr) throw lastErr;
      } catch (e) {
        const final = m.attempts >= MAX_ATTEMPTS;
        await pool.query(`UPDATE core.email_outbox SET status = $2, last_error = $3, next_attempt_at = now() + make_interval(mins => $4), updated_at = now() WHERE id = $1`,
          [m.id, final ? 'failed' : 'retry', String(e.message).slice(0, 500), BACKOFF_MIN[Math.min(m.attempts, BACKOFF_MIN.length) - 1] || 240]);
      }
    }
  } catch (e) {
    console.error('ORVA email outbox error:', e.message);
  } finally { running = false; }
}

/** Start the background worker (server only). */
export function startOutboxWorker(intervalMs = 30000) {
  // Emails stuck in 'sending' after a crash are retried.
  pool.query(`UPDATE core.email_outbox SET status = 'retry' WHERE status = 'sending' AND updated_at < now() - interval '5 minutes'`).catch(() => {});
  setInterval(kickOutbox, intervalMs).unref();
  setTimeout(kickOutbox, 2000).unref();
}

/** Retry a failed email now (org admins). */
export async function retryEmail(orgId, id) {
  const r = await pool.query(`UPDATE core.email_outbox SET status = 'retry', next_attempt_at = now(), attempts = LEAST(attempts, $3), updated_at = now() WHERE id = $1 AND organization_id = $2 AND status IN ('failed','retry') RETURNING id`, [id, orgId, MAX_ATTEMPTS - 1]);
  setTimeout(kickOutbox, 50).unref?.();
  return r.rowCount > 0;
}

/** Encrypt a secret with ORVA_SETTINGS_ENCRYPTION_KEY (same format as Settings Center). */
export function encryptSecret(plain) {
  const secret = process.env.ORVA_SETTINGS_ENCRYPTION_KEY;
  if (!secret || Buffer.from(secret).length < 32) throw Object.assign(new Error('ORVA_SETTINGS_ENCRYPTION_KEY (min. 32 byte) belum dikonfigurasi di server; password tidak dapat disimpan.'), { status: 503 });
  const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', Buffer.from(secret).subarray(0, 32), iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return [iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}
