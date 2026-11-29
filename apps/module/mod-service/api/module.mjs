// ORVA Service / Helpdesk: tickets with SLA targets per priority, agent
// assignment, conversation (replies, customer messages, internal notes),
// resolution & satisfaction, and time spent (pushed to the Projects
// timesheet through the Projects contract when a service project is set).
//
// Access: read = see the queue; create = log tickets; update = work tickets
// (assign, reply, resolve, log time); approve = supervisor (cancel, SLA &
// category settings). Customers come from CRM through the CRM contract and
// tickets appear on the customer's CRM timeline (service.ticket.* events).
import { pool, tx } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, text, decimal, dateValue, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission, can } from '../../../platform/lib/session.mjs';
import { audit, publish, nextNumber } from '../../../platform/lib/audit.mjs';
import { getOrgSetting, saveOrgSetting } from '../../../platform/lib/settings.mjs';
import { contract as crm } from '../../mod-crm/api/module.mjs';
import { contract as projects } from '../../mod-projects/api/module.mjs';
import { enqueueEmail, emailStatuses, emailConfigured, isEmail, encryptSecret, decryptSecret, smtpServers } from '../../../platform/lib/mailer.mjs';
import { pollMailbox } from '../../../platform/lib/imap.mjs';
import { parseMessage, stripQuoted } from '../../../platform/lib/mime.mjs';

export const key = 'service';
const M = key;
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const CHANNELS = ['phone', 'email', 'whatsapp', 'web', 'walk_in', 'internal'];
const OPEN = ['new', 'open', 'pending'];
const DEFAULT_SLA = { low: { response: 24, resolution: 120 }, normal: { response: 8, resolution: 48 }, high: { response: 4, resolution: 24 }, urgent: { response: 1, resolution: 8 } };
const DEFAULT_CATEGORIES = ['Pertanyaan', 'Keluhan produk', 'Pengiriman', 'Tagihan & pembayaran', 'Permintaan layanan'];
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const today = () => todayIso();
const addHours = (d, h) => new Date(new Date(d).getTime() + h * 3600000);

async function settings(orgId, db = pool) {
  const st = await getOrgSetting(orgId, 'service', db);
  const sla = {};
  for (const p of PRIORITIES) sla[p] = { response: Number(st.sla?.[p]?.response) || DEFAULT_SLA[p].response, resolution: Number(st.sla?.[p]?.resolution) || DEFAULT_SLA[p].resolution };
  const email = { enabled: st.email?.enabled !== false, send_ack: st.email?.send_ack !== false, send_resolved: st.email?.send_resolved !== false, reply_to: st.email?.reply_to || '', signature: st.email?.signature || '' };
  const ib = st.inbound || {};
  const inbound = { enabled: ib.enabled === true, host: ib.host || '', port: Number(ib.port) || 993, encryption: ib.encryption === 'none' ? 'none' : 'ssl', username: ib.username || '', mailbox: ib.mailbox || 'INBOX', password_cipher: ib.password_cipher || '', create_tickets: ib.create_tickets !== false };
  return { sla, service_project_id: st.service_project_id || null, email, inbound };
}

// ------------------------------------------------------------------ email
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rootId = (t) => `<ticket-${t.id}@orva>`;
/** Can this ticket be answered by email? Returns { ok, reason }. */
async function emailReady(db, s, t, cfg) {
  if (!cfg.email.enabled) return { ok: false, reason: 'Email helpdesk dinonaktifkan di SLA & Kategori.' };
  if (!isEmail(t.contact_email)) return { ok: false, reason: 'Tiket tidak memiliki email pelanggan.' };
  if (!(await emailConfigured(s.organization.id, db))) return { ok: false, reason: 'Belum ada server SMTP aktif di Settings Center.' };
  return { ok: true };
}
/** Queue an email about the ticket; returns the outbox id. */
async function queueTicketEmail(db, s, t, cfg, { kind, body }) {
  const org = (await db.query(`SELECT name FROM core.organizations WHERE id = $1`, [s.organization.id])).rows[0].name;
  const greeting = `Yth. ${t.contact_name || t.customer_name || 'Pelanggan'},`;
  const sign = cfg.email.signature || `${s.user.full_name}\n${org}`;
  const footer = `Nomor tiket: ${t.number}. Mohon sertakan nomor tiket ini (biarkan [${t.number}] di subjek) bila membalas.`;
  const subject = kind === 'ack' ? `[${t.number}] Tiket diterima: ${t.subject}` : kind === 'resolved' ? `[${t.number}] Selesai: ${t.subject}` : `Re: [${t.number}] ${t.subject}`;
  const text = `${greeting}\n\n${body}\n\n${sign}\n\n--\n${footer}`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1A2334;line-height:1.55;max-width:640px">
    <p>${escHtml(greeting)}</p><div style="white-space:pre-wrap">${escHtml(body)}</div><p style="white-space:pre-wrap;margin-top:22px">${escHtml(sign)}</p>
    <hr style="border:0;border-top:1px solid #e2e6ee;margin:22px 0 10px"><p style="font-size:12px;color:#6b7385">${escHtml(footer)}</p></div>`;
  return enqueueEmail(db, s, {
    module: M, refType: 'service.ticket', refId: t.id, to: t.contact_email, subject, text, html, replyTo: isEmail(cfg.email.reply_to) ? cfg.email.reply_to : undefined,
    messageId: kind === 'ack' ? rootId(t) : undefined, inReplyTo: kind === 'ack' ? undefined : rootId(t), references: kind === 'ack' ? undefined : rootId(t),
  });
}
async function ensureDefaults(db, orgId) {
  const has = await db.query(`SELECT 1 FROM service.categories WHERE organization_id = $1 LIMIT 1`, [orgId]);
  if (has.rowCount) return;
  for (const n of DEFAULT_CATEGORIES) await db.query(`INSERT INTO service.categories(organization_id, name) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [orgId, n]);
}
async function logEvent(db, s, ticketId, type, summary) {
  await db.query(`INSERT INTO service.events(ticket_id, event_type, summary, actor_id) VALUES ($1,$2,$3,$4)`, [ticketId, type, String(summary).slice(0, 500), s.user.id]);
}
async function notify(db, s, userId, title, body, link) {
  if (!userId || userId === s.user.id) return;
  await db.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1,$2,'service',$3,$4,$5)`, [s.organization.id, userId, title, String(body).slice(0, 300), link]);
}
/** Agents: active members of the organization with Service access. */
async function agents(db, orgId) {
  const { rows } = await db.query(
    `SELECT u.id, u.full_name, u.email FROM core.users u JOIN core.memberships m ON m.user_id = u.id AND m.organization_id = $1 AND m.status = 'active'
      WHERE m.role IN ('owner','admin','platform_owner') OR u.is_platform_owner OR EXISTS (SELECT 1 FROM core.user_module_access a WHERE a.user_id = u.id AND a.organization_id = $1 AND a.module_key = 'service' AND a.can_access)
      ORDER BY u.full_name`, [orgId]);
  return rows;
}
const ticketLink = (id) => `/service/tickets/${id}`;
const eventPayload = (t, extra = {}) => ({ ticket_id: t.id, number: t.number, subject: t.subject, customer_id: t.customer_id, document_label: 'Tiket', link: ticketLink(t.id), ...extra });

// ------------------------------------------------------------------- list
const TICKET_SELECT = `SELECT t.*, c.name AS category_name, a.full_name AS assignee_name,
    (t.status IN ('new','open','pending') AND t.resolution_due < now()) AS overdue,
    (t.first_response_at IS NULL AND t.status IN ('new','open','pending') AND t.response_due < now()) AS response_overdue,
    COALESCE((SELECT sum(hours) FROM service.time_entries x WHERE x.ticket_id = t.id), 0) AS hours
  FROM service.tickets t LEFT JOIN service.categories c ON c.id = t.category_id LEFT JOIN core.users a ON a.id = t.assignee_id`;

async function listTickets(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url, { defaultLimit: 25, maxLimit: 100 });
  const values = [s.organization.id, s.user.id]; const where = ['t.organization_id = $1', '$2::uuid IS NOT NULL'];
  const view = url.searchParams.get('view') || 'open';
  if (view === 'mine') where.push(`t.assignee_id = $2 AND t.status IN ('new','open','pending')`);
  else if (view === 'unassigned') where.push(`t.assignee_id IS NULL AND t.status IN ('new','open','pending')`);
  else if (view === 'overdue') where.push(`t.status IN ('new','open','pending') AND (t.resolution_due < now() OR (t.first_response_at IS NULL AND t.response_due < now()))`);
  else if (view === 'open') where.push(`t.status IN ('new','open','pending')`);
  else if (view === 'done') where.push(`t.status IN ('resolved','closed','cancelled')`);
  const add = (v, sql) => { values.push(v); where.push(sql.replace('?', `$${values.length}`)); };
  const st = url.searchParams.get('status'); if (st) add(oneOf(st, [...OPEN, 'resolved', 'closed', 'cancelled'], 'Status'), 't.status = ?');
  const pr = url.searchParams.get('priority'); if (pr) add(oneOf(pr, PRIORITIES, 'Prioritas'), 't.priority = ?');
  const cat = url.searchParams.get('category_id'); if (cat) add(requireUuid(cat, 'Kategori'), 't.category_id = ?');
  const cust = url.searchParams.get('customer_id'); if (cust) add(requireUuid(cust, 'Customer'), 't.customer_id = ?');
  const q = (url.searchParams.get('q') || '').trim();
  if (q) { values.push(q); where.push(`(t.subject ILIKE '%' || $${values.length} || '%' OR t.number ILIKE '%' || $${values.length} || '%' OR t.customer_name ILIKE '%' || $${values.length} || '%' OR t.contact_name ILIKE '%' || $${values.length} || '%')`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM service.tickets t WHERE ${w}`, values),
    pool.query(`${TICKET_SELECT} WHERE ${w} ORDER BY ${view === 'done' ? 'COALESCE(t.resolved_at, t.updated_at) DESC' : `CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, t.resolution_due`} LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, Number(count.rows[0].n)) };
}

async function loadTicket(db, s, id, lock = false) {
  const { rows } = await db.query(`${TICKET_SELECT} WHERE t.id = $1 AND t.organization_id = $2 ${lock ? 'FOR UPDATE OF t' : ''}`, [requireUuid(id, 'Tiket'), s.organization.id]);
  if (!rows.length) fail(404, 'Tiket tidak ditemukan.');
  return rows[0];
}

async function getTicket(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const t = await loadTicket(pool, s, id);
  const [messages, time, events, history] = await Promise.all([
    pool.query(`SELECT m.*, u.full_name AS author_name FROM service.messages m LEFT JOIN core.users u ON u.id = m.author_id WHERE m.ticket_id = $1 ORDER BY m.created_at`, [id]),
    pool.query(`SELECT x.*, u.full_name AS user_name FROM service.time_entries x JOIN core.users u ON u.id = x.user_id WHERE x.ticket_id = $1 ORDER BY x.work_date DESC, x.created_at DESC`, [id]),
    pool.query(`SELECT e.id, e.event_type, e.summary, e.created_at, u.full_name AS actor_name FROM service.events e LEFT JOIN core.users u ON u.id = e.actor_id WHERE e.ticket_id = $1 ORDER BY e.created_at DESC`, [id]),
    t.customer_id ? pool.query(`SELECT id, number, subject, status, created_at FROM service.tickets WHERE organization_id = $1 AND customer_id = $2 AND id <> $3 ORDER BY created_at DESC LIMIT 8`, [s.organization.id, t.customer_id, id]) : { rows: [] },
  ]);
  const statuses = await emailStatuses(messages.rows.map((m) => m.email_id).filter(Boolean));
  for (const m of messages.rows) if (m.email_id) { const e = statuses.get(m.email_id); m.email_status = e?.status || 'unknown'; m.email_error = e?.last_error || ''; m.email_sent_at = e?.sent_at || null; }
  const cfg = await settings(s.organization.id);
  const ready = await emailReady(pool, s, t, cfg);
  return { data: { ...t, email_ready: ready.ok, email_reason: ready.reason || '', messages: messages.rows, time: time.rows, events: events.rows, customer_history: history.rows, can_update: can(s, M, 'update'), can_supervise: can(s, M, 'approve') } };
}

// ---------------------------------------------------------------- create
async function ticketFields(db, s, b) {
  const v = {
    subject: text(b.subject, { label: 'Subjek', max: 250, required: true }), description: text(b.description, { label: 'Deskripsi', max: 20000 }),
    contact_name: text(b.contact_name, { label: 'Nama kontak', max: 160 }), contact_email: text(b.contact_email, { label: 'Email kontak', max: 254 }), contact_phone: text(b.contact_phone, { label: 'Telepon kontak', max: 40 }),
    channel: oneOf(b.channel || 'phone', CHANNELS, 'Kanal'), priority: oneOf(b.priority || 'normal', PRIORITIES, 'Prioritas'),
    category_id: b.category_id || null, customer_id: null, customer_name: text(b.customer_name, { label: 'Nama pelanggan', max: 200 }),
  };
  if (v.contact_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.contact_email)) fail(422, 'Email kontak tidak valid.');
  if (b.customer_id) {
    const c = await crm.getCustomer(s.organization.id, b.customer_id, db);
    if (!c) fail(422, 'Customer tidak ditemukan di CRM.');
    v.customer_id = c.id; v.customer_name = c.name;
    if (!v.contact_email) v.contact_email = c.email || ''; if (!v.contact_phone) v.contact_phone = c.phone || '';
  }
  if (!v.customer_name && !v.contact_name) fail(422, 'Isi customer (CRM) atau nama kontak pelapor.');
  if (v.category_id) {
    const ok = await db.query(`SELECT 1 FROM service.categories WHERE id = $1 AND organization_id = $2`, [requireUuid(v.category_id, 'Kategori'), s.organization.id]);
    if (!ok.rowCount) fail(422, 'Kategori tidak ditemukan.');
  }
  return v;
}

async function createTicket(req) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    await ensureDefaults(client, s.organization.id);
    const v = await ticketFields(client, s, b);
    const cfg = await settings(s.organization.id, client);
    const now = new Date();
    let assignee = null;
    if (b.assignee_id) {
      if (!(await agents(client, s.organization.id)).some((a) => a.id === b.assignee_id)) fail(422, 'Agen harus pengguna dengan akses modul Service.');
      assignee = b.assignee_id;
    }
    const number = await nextNumber(client, s.organization.id, 'service.ticket', { prefix: 'TCK' });
    const { rows } = await client.query(
      `INSERT INTO service.tickets(organization_id, number, subject, description, customer_id, customer_name, contact_name, contact_email, contact_phone, channel, category_id, priority, status, assignee_id, response_due, resolution_due, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
      [s.organization.id, number, v.subject, v.description, v.customer_id, v.customer_name, v.contact_name, v.contact_email, v.contact_phone, v.channel, v.category_id, v.priority, assignee ? 'open' : 'new', assignee,
        addHours(now, cfg.sla[v.priority].response), addHours(now, cfg.sla[v.priority].resolution), s.user.id]);
    const t = rows[0];
    await logEvent(client, s, t.id, 'created', `Tiket ${number} dibuat (${v.channel})`);
    if (cfg.email.send_ack && b.send_ack !== false && (await emailReady(client, s, t, cfg)).ok) {
      const ackBody = `Terima kasih, laporan Anda sudah kami terima dengan nomor ${number}.\n\nPerihal: ${t.subject}\nTarget respons kami: ${cfg.sla[t.priority].response} jam.`;
      const emailId = await queueTicketEmail(client, s, t, cfg, { kind: 'ack', body: ackBody });
      await client.query(`INSERT INTO service.messages(ticket_id, kind, body, author_id, email_id, email_to) VALUES ($1,'system',$2,$3,$4,$5)`, [t.id, `Email konfirmasi tiket dikirim ke pelanggan.\n\n${ackBody}`, s.user.id, emailId, t.contact_email]);
    }
    await notify(client, s, assignee, `Tiket baru: ${number}`, v.subject, ticketLink(t.id));
    await publish(client, s, 'service.ticket.created', eventPayload(t, { status_label: 'dibuat' }));
    return { status: 201, body: { data: { id: t.id, number } } };
  });
}

// ---------------------------------------------------------------- actions
async function ticketAction(req, url, { id, action }) {
  const actionPerm = { cancel: 'approve' }[action] || 'update';
  const s = await requirePermission(req, M, actionPerm);
  const b = await readJson(req);
  return tx(async (client) => {
    const t = await loadTicket(client, s, id, true);
    const link = ticketLink(id);
    const now = new Date();
    const set = async (fields, summary, type = action) => {
      const cols = Object.keys(fields);
      await client.query(`UPDATE service.tickets SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...cols.map((c) => fields[c])]);
      if (summary) await logEvent(client, s, id, type, summary);
    };
    switch (action) {
      case 'assign': {
        if (!OPEN.includes(t.status)) fail(409, 'Tiket sudah selesai.');
        const to = b.assignee_id || null;
        if (to && !(await agents(client, s.organization.id)).some((a) => a.id === to)) fail(422, 'Agen harus pengguna dengan akses modul Service.');
        const name = to ? (await client.query(`SELECT full_name FROM core.users WHERE id = $1`, [to])).rows[0].full_name : null;
        await set({ assignee_id: to, status: t.status === 'new' && to ? 'open' : t.status }, to ? `Ditugaskan ke ${name}` : 'Penugasan dikosongkan');
        await notify(client, s, to, `Tiket ditugaskan: ${t.number}`, t.subject, link);
        return { data: { id } };
      }
      case 'reply': case 'customer': case 'note': {
        const body = text(b.body, { label: 'Pesan', max: 20000, required: true });
        if (['closed', 'cancelled'].includes(t.status)) fail(409, 'Tiket sudah ditutup.');
        let emailId = null;
        if (action === 'reply' && b.send_email !== false) {
          const cfg = await settings(s.organization.id, client);
          const ready = await emailReady(client, s, t, cfg);
          if (!ready.ok && b.send_email === true) fail(422, `Balasan tidak dapat dikirim lewat email: ${ready.reason}`);
          if (ready.ok) emailId = await queueTicketEmail(client, s, t, cfg, { kind: 'reply', body });
        }
        await client.query(`INSERT INTO service.messages(ticket_id, kind, body, author_id, email_id, email_to) VALUES ($1,$2,$3,$4,$5,$6)`, [id, action, body, s.user.id, emailId, emailId ? t.contact_email : '']);
        if (action === 'reply') {
          const f = { status: b.wait_customer ? 'pending' : t.status === 'resolved' ? t.status : 'open' };
          if (!t.first_response_at) { f.first_response_at = now; f.response_breached = now > new Date(t.response_due); }
          if (!t.assignee_id) f.assignee_id = s.user.id;
          await set(f, `${b.wait_customer ? 'Dibalas; menunggu pelanggan' : 'Dibalas ke pelanggan'}${emailId ? ` (email ke ${t.contact_email})` : ''}`);
        } else if (action === 'customer') {
          await set({ status: ['pending', 'resolved'].includes(t.status) || t.status === 'new' ? (t.assignee_id ? 'open' : 'new') : t.status, resolved_at: t.status === 'resolved' ? null : t.resolved_at }, t.status === 'resolved' ? 'Pelanggan menanggapi; tiket dibuka kembali' : 'Pesan pelanggan dicatat');
          await notify(client, s, t.assignee_id, `Tanggapan pelanggan: ${t.number}`, body.slice(0, 200), link);
        } else await logEvent(client, s, id, 'note', 'Catatan internal ditambahkan');
        return { data: { id } };
      }
      case 'priority': {
        if (!OPEN.includes(t.status)) fail(409, 'Tiket sudah selesai.');
        const p = oneOf(b.priority, PRIORITIES, 'Prioritas');
        const cfg = await settings(s.organization.id, client);
        await set({ priority: p, response_due: addHours(t.created_at, cfg.sla[p].response), resolution_due: addHours(t.created_at, cfg.sla[p].resolution) }, `Prioritas: ${t.priority} → ${p} (target SLA dihitung ulang)`);
        return { data: { id } };
      }
      case 'resolve': {
        if (!OPEN.includes(t.status)) fail(409, 'Hanya tiket terbuka yang dapat diselesaikan.');
        const note = text(b.resolution_note, { label: 'Catatan penyelesaian', max: 20000, required: true });
        const f = { status: 'resolved', resolved_at: now, resolution_note: note, resolution_breached: now > new Date(t.resolution_due) };
        if (!t.first_response_at) { f.first_response_at = now; f.response_breached = now > new Date(t.response_due); }
        if (!t.assignee_id) f.assignee_id = s.user.id;
        await set(f, `Diselesaikan${f.resolution_breached ? ' (melewati SLA)' : ''}`);
        const cfgR = await settings(s.organization.id, client);
        if (cfgR.email.send_resolved && b.send_email !== false && (await emailReady(client, s, t, cfgR)).ok) {
          const resBody = `Laporan Anda telah kami selesaikan.\n\n${note}\n\nBila masih ada kendala, cukup balas email ini.`;
          const emailId = await queueTicketEmail(client, s, t, cfgR, { kind: 'resolved', body: resBody });
          await client.query(`INSERT INTO service.messages(ticket_id, kind, body, author_id, email_id, email_to) VALUES ($1,'system',$2,$3,$4,$5)`, [id, `Email penyelesaian dikirim ke pelanggan.\n\n${resBody}`, s.user.id, emailId, t.contact_email]);
        }
        await publish(client, s, 'service.ticket.resolved', eventPayload(t, { status_label: 'diselesaikan' }));
        if (t.created_by !== s.user.id) await notify(client, s, t.created_by, `Tiket diselesaikan: ${t.number}`, note.slice(0, 200), link);
        return { data: { id } };
      }
      case 'reopen': {
        if (t.status !== 'resolved') fail(409, 'Hanya tiket terselesaikan yang dapat dibuka kembali.');
        await set({ status: 'open', resolved_at: null, resolution_breached: false }, `Dibuka kembali${b.reason ? ': ' + text(b.reason, { label: 'Alasan', max: 500 }) : ''}`);
        return { data: { id } };
      }
      case 'close': {
        if (t.status !== 'resolved') fail(409, 'Tiket harus diselesaikan sebelum ditutup.');
        const sat = b.satisfaction ? Number.parseInt(b.satisfaction, 10) : null;
        if (sat !== null && !(sat >= 1 && sat <= 5)) fail(422, 'Kepuasan harus 1–5.');
        await set({ status: 'closed', closed_at: now, satisfaction: sat }, `Ditutup${sat ? ` · kepuasan ${sat}/5` : ''}`);
        return { data: { id } };
      }
      case 'cancel': {
        if (!OPEN.includes(t.status)) fail(409, 'Tiket sudah selesai.');
        await set({ status: 'cancelled', status_reason: text(b.reason, { label: 'Alasan', max: 500, required: true }), closed_at: now }, `Dibatalkan: ${b.reason}`);
        return { data: { id } };
      }
      default: fail(404, 'Aksi tidak dikenal.');
    }
  });
}

async function updateTicket(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const t = await loadTicket(client, s, id, true);
    if (!OPEN.includes(t.status)) fail(409, 'Tiket yang sudah selesai tidak dapat diubah.');
    const v = await ticketFields(client, s, { ...b, priority: t.priority });
    await client.query(`UPDATE service.tickets SET subject=$2, description=$3, customer_id=$4, customer_name=$5, contact_name=$6, contact_email=$7, contact_phone=$8, channel=$9, category_id=$10, updated_at=now() WHERE id=$1`,
      [id, v.subject, v.description, v.customer_id, v.customer_name, v.contact_name, v.contact_email, v.contact_phone, v.channel, v.category_id]);
    await logEvent(client, s, id, 'updated', 'Data tiket diperbarui');
    return { data: { id } };
  });
}

async function logTime(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const t = await loadTicket(client, s, id);
    if (t.status === 'cancelled') fail(409, 'Tiket dibatalkan.');
    const date = dateValue(b.work_date, { label: 'Tanggal' }) || today();
    if (date > today()) fail(422, 'Tanggal tidak boleh di masa depan.');
    const hours = decimal(b.hours, { label: 'Jam', min: 0.25, max: 24, places: 2, required: true });
    const description = text(b.description, { label: 'Keterangan', max: 500 }) || `${t.number} ${t.subject}`.slice(0, 500);
    const cfg = await settings(s.organization.id, client);
    let timesheetId = null; let warning = null;
    if (cfg.service_project_id) {
      await client.query('SAVEPOINT ts');
      try {
        timesheetId = await projects.logTime(client, s, { project_id: cfg.service_project_id, work_date: date, hours, description: `${t.number}: ${description}` });
        await client.query('RELEASE SAVEPOINT ts');
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT ts');
        warning = `Jam tersimpan di tiket, tetapi tidak masuk timesheet: ${err.message}`;
      }
    }
    await client.query(`INSERT INTO service.time_entries(ticket_id, user_id, work_date, hours, description, timesheet_id) VALUES ($1,$2,$3,$4,$5,$6)`, [id, s.user.id, date, hours, description, timesheetId]);
    await logEvent(client, s, id, 'time', `${hours} jam penanganan dicatat${timesheetId ? ' (masuk timesheet)' : ''}`);
    return { status: 201, body: { data: { timesheet: !!timesheetId, warning } } };
  });
}

// --------------------------------------------------- settings & categories
async function getSettings(req) {
  const s = await requirePermission(req, M, 'read');
  await ensureDefaults(pool, s.organization.id);
  const [cfg, cats, ag] = await Promise.all([settings(s.organization.id), pool.query(`SELECT * FROM service.categories WHERE organization_id = $1 ORDER BY active DESC, name`, [s.organization.id]), agents(pool, s.organization.id)]);
  let projectsList = [];
  try { projectsList = await projects.loggableProjects(s); } catch { projectsList = []; }
  const { password_cipher: pw, ...inbound } = cfg.inbound;
  const status = (await pool.query(`SELECT * FROM service.inbound_status WHERE organization_id = $1`, [s.organization.id])).rows[0] || null;
  return { data: { ...cfg, inbound: { ...inbound, has_password: !!pw, status }, categories: cats.rows, agents: ag, projects: projectsList, can_edit: can(s, M, 'approve'), smtp_ready: await emailConfigured(s.organization.id) } };
}
async function putSettings(req) {
  const s = await requirePermission(req, M, 'approve');
  const b = await readJson(req);
  const sla = {};
  for (const p of PRIORITIES) {
    const r = decimal(b.sla?.[p]?.response, { label: `Respons ${p}`, min: 0.25, max: 2000, places: 2, required: true });
    const z = decimal(b.sla?.[p]?.resolution, { label: `Penyelesaian ${p}`, min: 0.25, max: 5000, places: 2, required: true });
    if (z < r) fail(422, `Target penyelesaian ${p} tidak boleh lebih cepat dari target respons.`);
    sla[p] = { response: r, resolution: z };
  }
  let projectId = b.service_project_id || null;
  if (projectId) {
    const ok = await pool.query(`SELECT 1 FROM projects.projects WHERE id = $1 AND organization_id = $2 AND status IN ('planning','active','on_hold')`, [requireUuid(projectId, 'Proyek'), s.organization.id]);
    if (!ok.rowCount) fail(422, 'Proyek layanan tidak ditemukan atau sudah ditutup.');
  }
  const e = b.email || {};
  const email = { enabled: e.enabled !== false, send_ack: e.send_ack !== false, send_resolved: e.send_resolved !== false, reply_to: text(e.reply_to, { label: 'Alamat balasan', max: 254 }), signature: text(e.signature, { label: 'Tanda tangan', max: 1000 }) };
  if (email.reply_to && !isEmail(email.reply_to)) fail(422, 'Alamat balasan (Reply-To) tidak valid.');
  const cur = (await settings(s.organization.id)).inbound;
  const ib = b.inbound || {};
  const inbound = {
    enabled: ib.enabled === true, host: text(ib.host ?? cur.host, { label: 'Host IMAP', max: 255 }), port: Number.parseInt(ib.port ?? cur.port, 10) || 993,
    encryption: ib.encryption ? (ib.encryption === 'none' ? 'none' : 'ssl') : cur.encryption, username: text(ib.username ?? cur.username, { label: 'User IMAP', max: 254 }), mailbox: text(ib.mailbox ?? cur.mailbox, { label: 'Folder', max: 120 }) || 'INBOX',
    password_cipher: ib.password ? encryptSecret(String(ib.password).slice(0, 2048)) : cur.password_cipher, create_tickets: ib.create_tickets === undefined ? cur.create_tickets : ib.create_tickets !== false,
  };
  if (inbound.port < 1 || inbound.port > 65535) fail(422, 'Port IMAP tidak valid.');
  if (inbound.enabled && (!inbound.host || !inbound.username || !inbound.password_cipher)) fail(422, 'Lengkapi host, user dan password IMAP untuk mengaktifkan email masuk.');
  await saveOrgSetting(s.organization.id, 'service', { sla, service_project_id: projectId, email, inbound }, s.user.id);
  await audit(null, s, { action: 'UPDATE', resourceType: 'service.settings', summary: 'Updated service SLA settings', moduleKey: M });
  return { data: { ok: true } };
}
async function saveCategory(req, url, { id }) {
  const s = await requirePermission(req, M, 'approve');
  const b = await readJson(req);
  const name = text(b.name, { label: 'Nama kategori', max: 120, required: true });
  if (id) {
    const r = await pool.query(`UPDATE service.categories SET name = $3, active = $4 WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Kategori'), s.organization.id, name, b.active !== false]);
    if (!r.rowCount) fail(404, 'Kategori tidak ditemukan.');
    return { data: { id } };
  }
  const r = await pool.query(`INSERT INTO service.categories(organization_id, name) VALUES ($1,$2) RETURNING id`, [s.organization.id, name]);
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}

// ----------------------------------------------------------- inbound email
const systemSession = (orgId) => ({ organization: { id: orgId }, user: { id: null, full_name: 'Tim Support' }, isOrgAdmin: true });
const TICKET_REF = /\[(TCK\/\d{4}\/\d+)\]/;

/** Import one raw email into the helpdesk. Returns 'reply' | 'ticket' | 'skipped:<why>'. */
export async function processInbound(client, orgId, raw) {
  const s = systemSession(orgId);
  const m = parseMessage(raw);
  const cfg = await settings(orgId, client);
  if (!isEmail(m.from.email)) return 'skipped:pengirim tidak valid';
  if (m.autoSubmitted) return 'skipped:auto-reply';
  // Loop guard: never import mail sent by our own SMTP senders / support mailbox.
  const own = new Set([cfg.email.reply_to, cfg.inbound.username, ...(await smtpServers(orgId, client)).map((x) => x.from_email)].filter(Boolean).map((x) => x.toLowerCase()));
  if (own.has(m.from.email)) return 'skipped:email sendiri';
  const extId = (m.messageId || `<${Buffer.from(raw.slice(0, 2000)).toString('base64').slice(0, 60)}@orva-import>`).slice(0, 250);
  const dup = await client.query(`SELECT 1 FROM service.messages WHERE external_id = $1 UNION ALL SELECT 1 FROM service.tickets WHERE organization_id = $2 AND email_message_id = $1`, [extId, orgId]);
  if (dup.rowCount) return 'skipped:sudah diimpor';
  const body = (stripQuoted(m.text) || m.text || '').slice(0, 20000) + (m.attachments.length ? `\n\n[${m.attachments.length} lampiran tidak diimpor: ${m.attachments.map((a) => a.filename || a.type).join(', ')}]` : '');

  let t = null;
  const ref = m.subject.match(TICKET_REF);
  if (ref) t = (await client.query(`SELECT * FROM service.tickets WHERE organization_id = $1 AND number = $2 FOR UPDATE`, [orgId, ref[1]])).rows[0];
  if (!t) {
    const ids = `${m.inReplyTo} ${m.references}`.match(/<ticket-([0-9a-f-]{36})@orva>/i);
    if (ids) t = (await client.query(`SELECT * FROM service.tickets WHERE organization_id = $1 AND id = $2 FOR UPDATE`, [orgId, ids[1]])).rows[0];
  }
  if (t && !['closed', 'cancelled'].includes(t.status)) {
    await client.query(`INSERT INTO service.messages(ticket_id, kind, body, author_id, external_id, email_to) VALUES ($1,'customer',$2,NULL,$3,$4)`, [t.id, body || '(email kosong)', extId, m.from.email]);
    const status = t.status === 'resolved' || t.status === 'pending' ? (t.assignee_id ? 'open' : 'new') : t.status;
    await client.query(`UPDATE service.tickets SET status = $2::varchar, resolved_at = CASE WHEN $2::varchar = 'resolved' THEN resolved_at ELSE NULL END, updated_at = now() WHERE id = $1`, [t.id, status]);
    await logEvent(client, s, t.id, 'email_in', `Email pelanggan diterima dari ${m.from.email}${t.status === 'resolved' ? '; tiket dibuka kembali' : ''}`);
    if (t.assignee_id) await client.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1,$2,'service',$3,$4,$5)`, [orgId, t.assignee_id, `Balasan email: ${t.number}`, body.slice(0, 200), ticketLink(t.id)]);
    return 'reply';
  }
  if (!cfg.inbound.create_tickets) return 'skipped:pembuatan tiket dari email dinonaktifkan';
  // New ticket (also for replies to closed tickets).
  await ensureDefaults(client, orgId);
  const customers = await crm.searchCustomers(orgId, m.from.email, 5);
  const c = customers.find((x) => (x.email || '').toLowerCase() === m.from.email) || null;
  const now = new Date();
  const number = await nextNumber(client, orgId, 'service.ticket', { prefix: 'TCK' });
  const subject = (m.subject.replace(TICKET_REF, '').replace(/^\s*((re|fw|fwd|aw|bls)\s*:\s*)+/i, '').trim() || '(tanpa subjek)').slice(0, 250);
  const nt = (await client.query(
    `INSERT INTO service.tickets(organization_id, number, subject, description, customer_id, customer_name, contact_name, contact_email, channel, priority, status, response_due, resolution_due, email_message_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'email','normal','new',$9,$10,$11) RETURNING *`,
    [orgId, number, subject, body, c?.id || null, c?.name || '', m.from.name || '', m.from.email, addHours(now, cfg.sla.normal.response), addHours(now, cfg.sla.normal.resolution), extId])).rows[0];
  await logEvent(client, s, nt.id, 'created', `Tiket ${number} dibuat dari email ${m.from.email}${t ? ` (balasan untuk tiket tertutup ${t.number})` : ''}`);
  if (cfg.email.send_ack && (await emailReady(client, s, nt, cfg)).ok) {
    const ackBody = `Terima kasih, email Anda sudah kami terima dengan nomor ${number}.\n\nPerihal: ${subject}\nTarget respons kami: ${cfg.sla.normal.response} jam.`;
    const emailId = await queueTicketEmail(client, s, nt, cfg, { kind: 'ack', body: ackBody });
    await client.query(`INSERT INTO service.messages(ticket_id, kind, body, author_id, email_id, email_to) VALUES ($1,'system',$2,NULL,$3,$4)`, [nt.id, `Email konfirmasi tiket dikirim ke pelanggan.\n\n${ackBody}`, emailId, nt.contact_email]);
  }
  await publish(client, s, 'service.ticket.created', eventPayload(nt, { status_label: 'dibuat dari email' }));
  return 'ticket';
}

/** Poll one organization's support mailbox. */
export async function checkMailbox(orgId) {
  const cfg = (await settings(orgId)).inbound;
  const stats = { fetched: 0, reply: 0, ticket: 0, skipped: 0, errors: [] };
  try {
    if (!cfg.host || !cfg.username || !cfg.password_cipher) throw new Error('Mailbox IMAP belum lengkap.');
    const r = await pollMailbox({ host: cfg.host, port: cfg.port, encryption: cfg.encryption, username: cfg.username, password: decryptSecret(cfg.password_cipher), mailbox: cfg.mailbox }, async (raw) => {
      const outcome = await tx((client) => processInbound(client, orgId, raw));
      if (outcome === 'reply' || outcome === 'ticket') stats[outcome]++; else stats.skipped++;
    });
    stats.fetched = r.fetched; stats.errors = r.errors;
    await pool.query(`INSERT INTO service.inbound_status(organization_id, last_checked_at, last_success_at, last_error, fetched_total, tickets_created, replies_added) VALUES ($1, now(), now(), $2, $3, $4, $5)
                      ON CONFLICT (organization_id) DO UPDATE SET last_checked_at = now(), last_success_at = now(), last_error = EXCLUDED.last_error, fetched_total = service.inbound_status.fetched_total + EXCLUDED.fetched_total,
                        tickets_created = service.inbound_status.tickets_created + EXCLUDED.tickets_created, replies_added = service.inbound_status.replies_added + EXCLUDED.replies_added`,
    [orgId, stats.errors.join('; ').slice(0, 500), stats.fetched, stats.ticket, stats.reply]);
  } catch (e) {
    stats.errors.push(e.message);
    await pool.query(`INSERT INTO service.inbound_status(organization_id, last_checked_at, last_error) VALUES ($1, now(), $2) ON CONFLICT (organization_id) DO UPDATE SET last_checked_at = now(), last_error = EXCLUDED.last_error`, [orgId, String(e.message).slice(0, 500)]);
  }
  return stats;
}

async function checkNow(req) {
  const s = await requirePermission(req, M, 'approve');
  return { data: await checkMailbox(s.organization.id) };
}

let polling = false;
async function pollAll() {
  if (polling) return; polling = true;
  try {
    const { rows } = await pool.query(
      `SELECT s.organization_id FROM core.organization_settings s JOIN core.organization_modules om ON om.organization_id = s.organization_id AND om.module_key = 'service' AND om.enabled
        JOIN core.modules m ON m.module_key = 'service' AND m.status IN ('available','beta')
       WHERE s.setting_key = 'service' AND s.setting_value->'inbound'->>'enabled' = 'true'`);
    for (const r of rows) await checkMailbox(r.organization_id);
  } catch (e) { console.error('ORVA service inbound poll:', e.message); } finally { polling = false; }
}
export function startInboundPolling(intervalMs = Number(process.env.ORVA_INBOUND_POLL_MS) || 60000) {
  setInterval(pollAll, intervalMs).unref();
}

// ---------------------------------------------------------------- reports
async function computeOverview(s, days = 30) {
  const org = s.organization.id;
  const { rows } = await pool.query(
    `SELECT count(*) FILTER (WHERE status IN ('new','open','pending')) AS open,
            count(*) FILTER (WHERE status = 'new') AS new,
            count(*) FILTER (WHERE status = 'pending') AS pending,
            count(*) FILTER (WHERE status IN ('new','open','pending') AND assignee_id IS NULL) AS unassigned,
            count(*) FILTER (WHERE status IN ('new','open','pending') AND assignee_id = $2) AS mine,
            count(*) FILTER (WHERE status IN ('new','open','pending') AND (resolution_due < now() OR (first_response_at IS NULL AND response_due < now()))) AS overdue,
            count(*) FILTER (WHERE created_at >= now() - make_interval(days => $3)) AS created_period,
            count(*) FILTER (WHERE resolved_at >= now() - make_interval(days => $3)) AS resolved_period,
            avg(EXTRACT(EPOCH FROM (first_response_at - created_at)) / 3600) FILTER (WHERE first_response_at >= now() - make_interval(days => $3)) AS avg_response_h,
            avg(EXTRACT(EPOCH FROM (resolved_at - created_at)) / 3600) FILTER (WHERE resolved_at >= now() - make_interval(days => $3)) AS avg_resolution_h,
            count(*) FILTER (WHERE resolved_at >= now() - make_interval(days => $3) AND NOT resolution_breached) AS resolved_in_sla,
            avg(satisfaction) FILTER (WHERE closed_at >= now() - make_interval(days => $3)) AS satisfaction
       FROM service.tickets WHERE organization_id = $1`, [org, s.user.id, days]);
  const [byCat, byAgent, byChannel] = await Promise.all([
    pool.query(`SELECT COALESCE(c.name, 'Tanpa kategori') AS label, count(*) AS n FROM service.tickets t LEFT JOIN service.categories c ON c.id = t.category_id WHERE t.organization_id = $1 AND t.created_at >= now() - make_interval(days => $2) GROUP BY 1 ORDER BY 2 DESC`, [org, days]),
    pool.query(`SELECT COALESCE(u.full_name, 'Belum ditugaskan') AS label, count(*) FILTER (WHERE t.status IN ('new','open','pending')) AS open, count(*) FILTER (WHERE t.resolved_at >= now() - make_interval(days => $2)) AS resolved,
                       COALESCE((SELECT sum(x.hours) FROM service.time_entries x JOIN service.tickets y ON y.id = x.ticket_id WHERE y.organization_id = $1 AND x.user_id = t.assignee_id AND x.work_date >= CURRENT_DATE - $2), 0) AS hours
                  FROM service.tickets t LEFT JOIN core.users u ON u.id = t.assignee_id WHERE t.organization_id = $1 GROUP BY u.full_name, t.assignee_id HAVING count(*) FILTER (WHERE t.status IN ('new','open','pending')) > 0 OR count(*) FILTER (WHERE t.resolved_at >= now() - make_interval(days => $2)) > 0 ORDER BY 2 DESC`, [org, days]),
    pool.query(`SELECT channel AS label, count(*) AS n FROM service.tickets WHERE organization_id = $1 AND created_at >= now() - make_interval(days => $2) GROUP BY 1 ORDER BY 2 DESC`, [org, days]),
  ]);
  const r = rows[0];
  return {
    ...r, days, avg_response_h: r.avg_response_h === null ? null : round2(r.avg_response_h), avg_resolution_h: r.avg_resolution_h === null ? null : round2(r.avg_resolution_h),
    sla_rate: Number(r.resolved_period) ? Math.round((Number(r.resolved_in_sla) / Number(r.resolved_period)) * 100) : null,
    satisfaction: r.satisfaction === null ? null : round2(r.satisfaction), by_category: byCat.rows, by_agent: byAgent.rows, by_channel: byChannel.rows,
  };
}
async function overview(req, url) {
  const s = await requirePermission(req, M, 'read');
  const days = Math.min(365, Math.max(7, Number.parseInt(url.searchParams.get('days') || '30', 10) || 30));
  return { data: await computeOverview(s, days) };
}
async function lookupCustomers(req, url) {
  const s = await requirePermission(req, M, 'read');
  return { data: await crm.searchCustomers(s.organization.id, (url.searchParams.get('q') || '').trim(), 20) };
}

const match = createRouter('/api/service', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM service.tickets LIMIT 1'); return { status: 'ok', module: 'service' }; }],
  ['GET', '/overview', overview],
  ['GET', '/customers', lookupCustomers],
  ['GET', '/settings', getSettings],
  ['POST', '/inbound/check', checkNow],
  ['PUT', '/settings', putSettings],
  ['POST', '/categories', (req, url) => saveCategory(req, url, {})],
  ['PUT', '/categories/:id', saveCategory],
  ['GET', '/tickets', listTickets],
  ['POST', '/tickets', createTicket],
  ['GET', '/tickets/:id', getTicket],
  ['PUT', '/tickets/:id', updateTicket],
  ['POST', '/tickets/:id/actions/:action', ticketAction],
  ['POST', '/tickets/:id/time', logTime],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/service/')) return false;
  return dispatch(match, req, res, pathname, 'Service');
}

export async function summary(session) {
  const o = await computeOverview(session);
  return {
    title: 'Service',
    kpis: [
      { key: 'open', label: 'Tiket terbuka', value: Number(o.open), format: 'number', hint: `${o.unassigned} belum ditugaskan`, link: '/service/tickets' },
      { key: 'overdue', label: 'Melewati SLA', value: Number(o.overdue), format: 'number', tone: Number(o.overdue) ? 'warning' : 'neutral', link: '/service/tickets?view=overdue' },
      { key: 'mine', label: 'Tiket saya', value: Number(o.mine), format: 'number', link: '/service/tickets?view=mine' },
    ],
  };
}

export async function search(session, q) {
  const { rows } = await pool.query(`SELECT id, number, subject, customer_name, status FROM service.tickets WHERE organization_id = $1 AND (subject ILIKE '%' || $2 || '%' OR number ILIKE '%' || $2 || '%' OR customer_name ILIKE '%' || $2 || '%') ORDER BY created_at DESC LIMIT 6`, [session.organization.id, q]);
  return rows.map((r) => ({ module_key: key, type: 'Tiket', label: `${r.number} · ${r.subject}`, hint: r.customer_name, link: ticketLink(r.id) }));
}

/** Read-only contract: ticket counts for a CRM customer. */
export const contract = {
  async customerTickets(orgId, customerId) {
    const { rows } = await pool.query(`SELECT count(*) FILTER (WHERE status IN ('new','open','pending')) AS open, count(*) AS total FROM service.tickets WHERE organization_id = $1 AND customer_id = $2`, [orgId, customerId]);
    return { open: Number(rows[0].open), total: Number(rows[0].total) };
  },
};

/** Background jobs started by the web server. */
export function startBackground() { startInboundPolling(); }

export { analytics } from './analytics.mjs';
