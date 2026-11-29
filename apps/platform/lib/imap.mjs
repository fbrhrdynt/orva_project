// Minimal IMAP4rev1 client (no dependency) for polling a support mailbox:
// LOGIN, SELECT, UID SEARCH UNSEEN, UID FETCH BODY.PEEK[], UID STORE \Seen.
// Implicit TLS (port 993) or plain TCP; literals are read byte-exactly.
import net from 'node:net';
import tls from 'node:tls';

const quote = (s) => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;

export class ImapClient {
  constructor({ host, port, encryption = 'ssl', timeoutMs = 20000 }) { Object.assign(this, { host, port, encryption, timeoutMs }); this.tag = 0; this.buf = Buffer.alloc(0); this.waiters = []; }

  connect() {
    return new Promise((resolve, reject) => {
      const onConnect = () => { this.readLine().then((l) => (/^\* (OK|PREAUTH)/i.test(l) ? resolve() : reject(new Error(`IMAP greeting: ${l}`))), reject); };
      this.sock = this.encryption === 'ssl' ? tls.connect({ host: this.host, port: this.port, servername: this.host }, onConnect) : net.connect({ host: this.host, port: this.port }, onConnect);
      this.sock.setTimeout(this.timeoutMs, () => { this.fail(new Error('IMAP timeout')); });
      this.sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
      this.sock.on('error', (e) => { this.fail(e); reject(e); });
      this.sock.on('close', () => this.fail(new Error('IMAP connection closed')));
    });
  }
  fail(err) { this.error = err; for (const w of this.waiters.splice(0)) w.reject(err); }
  pump() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      if (w.bytes !== undefined) { if (this.buf.length < w.bytes) return; const out = this.buf.subarray(0, w.bytes); this.buf = this.buf.subarray(w.bytes); this.waiters.shift(); w.resolve(out); continue; }
      const i = this.buf.indexOf('\r\n'); if (i < 0) return;
      const line = this.buf.subarray(0, i).toString('latin1'); this.buf = this.buf.subarray(i + 2); this.waiters.shift(); w.resolve(line);
    }
  }
  readLine() { if (this.error) return Promise.reject(this.error); return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject }); this.pump(); }); }
  readBytes(n) { if (this.error) return Promise.reject(this.error); return new Promise((resolve, reject) => { this.waiters.push({ bytes: n, resolve, reject }); this.pump(); }); }

  /** Send a command; returns { untagged: [{ line, literals: [Buffer] }], status } and throws on NO/BAD. */
  async command(cmd, { secret = false } = {}) {
    const tag = `A${++this.tag}`;
    this.sock.write(`${tag} ${cmd}\r\n`);
    const untagged = [];
    for (;;) {
      let line = await this.readLine();
      if (line.startsWith(`${tag} `)) {
        const status = line.slice(tag.length + 1);
        if (!/^OK/i.test(status)) throw new Error(`IMAP ${secret ? 'LOGIN' : cmd.split(' ').slice(0, 2).join(' ')}: ${status}`);
        return { untagged, status };
      }
      const entry = { line, literals: [] };
      // A line ending in {n} is followed by n bytes of literal data, then the rest of the line.
      let m;
      while ((m = line.match(/\{(\d+)\}$/))) {
        entry.literals.push(await this.readBytes(Number(m[1])));
        line = await this.readLine();
        entry.line += ` ${line}`;
      }
      untagged.push(entry);
    }
  }
  login(user, pass) { return this.command(`LOGIN ${quote(user)} ${quote(pass)}`, { secret: true }); }
  async select(box = 'INBOX') { return this.command(`SELECT ${quote(box)}`); }
  async searchUnseen() {
    const r = await this.command('UID SEARCH UNSEEN');
    const line = r.untagged.find((u) => /^\* SEARCH/i.test(u.line));
    return line ? line.line.replace(/^\* SEARCH/i, '').trim().split(/\s+/).filter(Boolean).map(Number) : [];
  }
  async fetchRaw(uid) {
    const r = await this.command(`UID FETCH ${uid} (BODY.PEEK[])`);
    const hit = r.untagged.find((u) => u.literals.length);
    return hit ? hit.literals[0].toString('latin1') : null;
  }
  markSeen(uid) { return this.command(`UID STORE ${uid} +FLAGS (\\Seen)`); }
  async logout() { try { await this.command('LOGOUT'); } catch { /* ignore */ } try { this.sock.end(); } catch { /* ignore */ } }
}

/**
 * Fetch unseen messages: calls handle(raw, uid) for each, marks it \Seen when
 * handle resolves. Returns { fetched, handled, errors }.
 */
export async function pollMailbox(cfg, handle, { max = 50 } = {}) {
  const c = new ImapClient(cfg);
  await c.connect();
  const result = { fetched: 0, handled: 0, errors: [] };
  try {
    await c.login(cfg.username, cfg.password);
    await c.select(cfg.mailbox || 'INBOX');
    const uids = (await c.searchUnseen()).slice(0, max);
    for (const uid of uids) {
      const raw = await c.fetchRaw(uid);
      if (!raw) continue;
      result.fetched++;
      try { await handle(raw, uid); await c.markSeen(uid); result.handled++; } catch (e) { result.errors.push(`${uid}: ${e.message}`); }
    }
  } finally { await c.logout(); }
  return result;
}
