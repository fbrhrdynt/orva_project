// ORVA Migration Center: moving former apps (e.g. the *.febro.id utility
// sites) into ORVA.
//   Contacts       users of a former app (name, email, source app, sign-up
//                  date), imported once, to be told about the move.
//   Sites          the former subdomains: what they did, where they live in
//                  ORVA now and whether the subdomain may be deleted.
//   Announcements  an email about the move to all contacts (or those of one
//                  app). Sent through the organization's outgoing mail (Settings
//                  Center → Outgoing Mail), one personal email each, with an
//                  unsubscribe link (/api/migration/u/<token>) and List-Unsubscribe.
// Access: read = view; create/update/delete = manage contacts, sites and
// drafts; approve = send an announcement.
import { randomBytes } from 'node:crypto';
import { pool, tx } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, text, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { audit } from '../../../platform/lib/audit.mjs';
import { enqueueEmail, emailConfigured, emailStatuses, isEmail } from '../../../platform/lib/mailer.mjs';
import { messagePage, esc, publicBaseUrl, sendPublic } from '../../../platform/lib/public-page.mjs';
import { renderEmail } from '../../mod-marketing/api/module.mjs';

export const key = 'migration';
const M = key;
export const SITE_STATUS = ['running', 'redirect_ready', 'redirected', 'deletable', 'deleted', 'keep'];
const CONTACT_STATUS = ['active', 'unsubscribed', 'bounced', 'excluded'];
const token = () => randomBytes(20).toString('hex');

async function orgInfo(orgId) {
  const o = (await pool.query(`SELECT name, profile FROM core.organizations WHERE id = $1`, [orgId])).rows[0];
  const p = o?.profile || {};
  return { name: p.display_name || o?.name || 'ORVA', address: p.address || '', city: p.city || '' };
}

// ------------------------------------------------------------- overview
async function overview(req) {
  const s = await requirePermission(req, M, 'read');
  const org = s.organization.id;
  const [c, sites, ann, mail] = await Promise.all([
    pool.query(`SELECT source_app, count(*) AS total, count(*) FILTER (WHERE status = 'active') AS active, count(*) FILTER (WHERE status = 'unsubscribed') AS unsubscribed FROM migration.contacts WHERE organization_id = $1 GROUP BY source_app ORDER BY source_app`, [org]),
    pool.query(`SELECT status, count(*) AS n FROM migration.sites WHERE organization_id = $1 GROUP BY status`, [org]),
    pool.query(`SELECT count(*) FILTER (WHERE status = 'draft') AS drafts, count(*) FILTER (WHERE status = 'sent') AS sent, max(sent_at) AS last_sent FROM migration.announcements WHERE organization_id = $1`, [org]),
    emailConfigured(org),
  ]);
  return { data: {
    sources: c.rows.map((r) => ({ source_app: r.source_app, total: Number(r.total), active: Number(r.active), unsubscribed: Number(r.unsubscribed) })),
    sites: Object.fromEntries(sites.rows.map((r) => [r.status, Number(r.n)])),
    announcements: { drafts: Number(ann.rows[0].drafts), sent: Number(ann.rows[0].sent), last_sent: ann.rows[0].last_sent },
    email_configured: !!mail,
  } };
}

// ------------------------------------------------------------- contacts
async function listContacts(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url, { defaultLimit: 50, maxLimit: 200 });
  const values = [s.organization.id]; const where = ['c.organization_id = $1'];
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  if (q) { values.push(q); where.push(`(c.email ILIKE '%' || $${values.length} || '%' OR c.name ILIKE '%' || $${values.length} || '%')`); }
  const src = url.searchParams.get('source'); if (src) { values.push(src); where.push(`c.source_app = $${values.length}`); }
  const st = url.searchParams.get('status'); if (CONTACT_STATUS.includes(st)) { values.push(st); where.push(`c.status = $${values.length}`); }
  const cond = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM migration.contacts c WHERE ${cond}`, values),
    pool.query(`SELECT c.id, c.email, c.name, c.source_app, c.registered_at, c.email_verified, c.login_method, c.notes, c.status, c.unsubscribed_at, c.created_at,
                       EXISTS (SELECT 1 FROM core.users u JOIN core.memberships m ON m.user_id = u.id AND m.organization_id = c.organization_id WHERE u.email = c.email) AS has_orva_account,
                       (SELECT max(r.created_at) FROM migration.recipients r WHERE r.contact_id = c.id) AS last_announced_at
                  FROM migration.contacts c WHERE ${cond} ORDER BY c.registered_at NULLS LAST, c.email LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, Number(count.rows[0].n)) };
}
/** Contract (import script, other modules): insert contacts, keeping existing ones (fills an empty name). Returns { added, kept }. */
export async function upsertContacts(client, organizationId, contacts) {
  let added = 0; let kept = 0;
  for (const c of contacts) {
    const email = String(c.email || '').trim().toLowerCase();
    if (!isEmail(email)) continue;
    const r = await client.query(`INSERT INTO migration.contacts(organization_id, email, name, source_app, source_ref, registered_at, email_verified, login_method, notes, unsubscribe_token)
                                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
                                  ON CONFLICT (organization_id, email, source_app) DO UPDATE SET name = CASE WHEN migration.contacts.name = '' THEN EXCLUDED.name ELSE migration.contacts.name END, updated_at = now()
                                  RETURNING (xmax = 0) AS inserted`,
      [organizationId, email, String(c.name || '').slice(0, 160), String(c.source_app).slice(0, 60), String(c.source_ref || '').slice(0, 80), c.registered_at || null, !!c.email_verified, String(c.login_method || '').slice(0, 40), String(c.notes || '').slice(0, 500), token()]);
    if (r.rows[0].inserted) added++; else kept++;
  }
  return { added, kept };
}
async function addContact(req) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req);
  const email = String(b.email || '').trim().toLowerCase();
  if (!isEmail(email)) fail(422, 'Email tidak valid.');
  const source = text(b.source_app, { label: 'Aplikasi asal', max: 60, required: true });
  const r = await tx((client) => upsertContacts(client, s.organization.id, [{ email, name: text(b.name, { label: 'Nama', max: 160 }), source_app: source, notes: text(b.notes, { label: 'Catatan', max: 500 }), login_method: 'manual' }]));
  if (!r.added) fail(409, 'Kontak dengan email dan aplikasi asal ini sudah ada.');
  await audit(null, s, { action: 'CREATE', resourceType: 'migration.contact', summary: `Added contact ${email} (${source})`, moduleKey: M });
  return { status: 201, body: { data: r } };
}
async function updateContact(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  const c = (await pool.query(`SELECT * FROM migration.contacts WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Kontak'), s.organization.id])).rows[0];
  if (!c) fail(404, 'Kontak tidak ditemukan.');
  const status = b.status !== undefined ? oneOf(b.status, CONTACT_STATUS, 'Status') : c.status;
  // Someone who unsubscribed is only re-activated with a note on their renewed consent.
  if (c.status === 'unsubscribed' && status === 'active' && !text(b.notes, { label: 'Catatan', max: 500 })) fail(422, 'Kontak ini berhenti berlangganan. Isi catatan persetujuan baru untuk mengaktifkannya lagi.');
  await pool.query(`UPDATE migration.contacts SET name = $3, notes = $4, status = $5, unsubscribed_at = CASE WHEN $5::varchar = 'unsubscribed' THEN COALESCE(unsubscribed_at, now()) ELSE NULL END, updated_at = now() WHERE id = $1 AND organization_id = $2`,
    [c.id, s.organization.id, b.name !== undefined ? text(b.name, { label: 'Nama', max: 160 }) : c.name, b.notes !== undefined ? text(b.notes, { label: 'Catatan', max: 500 }) : c.notes, status]);
  await audit(null, s, { action: 'UPDATE', resourceType: 'migration.contact', resourceId: c.id, summary: `Updated contact ${c.email}${status !== c.status ? ` (${status})` : ''}`, moduleKey: M });
  return { data: { id: c.id } };
}
async function deleteContact(req, url, { id }) {
  const s = await requirePermission(req, M, 'delete');
  const r = await pool.query(`DELETE FROM migration.contacts WHERE id = $1 AND organization_id = $2 RETURNING email`, [requireUuid(id, 'Kontak'), s.organization.id]);
  if (!r.rowCount) fail(404, 'Kontak tidak ditemukan.');
  await audit(null, s, { action: 'DELETE', resourceType: 'migration.contact', resourceId: id, summary: `Deleted contact ${r.rows[0].email}`, moduleKey: M });
  return { data: { id } };
}

// ---------------------------------------------------------------- sites
async function listSites(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(`SELECT * FROM migration.sites WHERE organization_id = $1 ORDER BY source_app, sort_order, host`, [s.organization.id]);
  return { data: rows };
}
function siteFields(b, cur = {}) {
  const v = { ...cur, ...b };
  const host = String(v.host || '').trim().toLowerCase();
  if (!/^[a-z0-9.-]{3,253}$/.test(host) || !host.includes('.')) fail(422, 'Host tidak valid, mis. tools.febro.id');
  return {
    host, source_app: text(v.source_app, { label: 'Aplikasi asal', max: 60, required: true }),
    purpose: text(v.purpose, { label: 'Fungsi', max: 300 }), new_url: text(v.new_url, { label: 'Alamat baru', max: 500 }),
    status: oneOf(v.status || 'running', SITE_STATUS, 'Status'), notes: text(v.notes, { label: 'Catatan', max: 1000 }),
    sort_order: Number.isInteger(Number(v.sort_order)) ? Number(v.sort_order) : 100,
  };
}
/** Contract (import script): insert or update sites by host. */
export async function upsertSites(client, organizationId, sites) {
  for (const x of sites) {
    const v = siteFields(x);
    await client.query(`INSERT INTO migration.sites(organization_id, host, source_app, purpose, new_url, status, notes, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
                        ON CONFLICT (organization_id, host) DO UPDATE SET source_app = EXCLUDED.source_app, purpose = EXCLUDED.purpose, new_url = EXCLUDED.new_url, status = EXCLUDED.status, notes = EXCLUDED.notes, sort_order = EXCLUDED.sort_order, updated_at = now()`,
      [organizationId, v.host, v.source_app, v.purpose, v.new_url, v.status, v.notes, v.sort_order]);
  }
}
async function saveSite(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req);
  if (id) {
    const cur = (await pool.query(`SELECT * FROM migration.sites WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Subdomain'), s.organization.id])).rows[0];
    if (!cur) fail(404, 'Subdomain tidak ditemukan.');
    const v = siteFields(b, cur);
    await pool.query(`UPDATE migration.sites SET host=$3, source_app=$4, purpose=$5, new_url=$6, status=$7, notes=$8, sort_order=$9, updated_at=now() WHERE id=$1 AND organization_id=$2`, [id, s.organization.id, v.host, v.source_app, v.purpose, v.new_url, v.status, v.notes, v.sort_order]);
    await audit(null, s, { action: 'UPDATE', resourceType: 'migration.site', resourceId: id, summary: `Updated ${v.host}: ${v.status}`, moduleKey: M });
    return { data: { id } };
  }
  const v = siteFields(b);
  const r = await pool.query(`INSERT INTO migration.sites(organization_id, host, source_app, purpose, new_url, status, notes, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [s.organization.id, v.host, v.source_app, v.purpose, v.new_url, v.status, v.notes, v.sort_order]);
  await audit(null, s, { action: 'CREATE', resourceType: 'migration.site', resourceId: r.rows[0].id, summary: `Added ${v.host}`, moduleKey: M });
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}
async function deleteSite(req, url, { id }) {
  const s = await requirePermission(req, M, 'delete');
  const r = await pool.query(`DELETE FROM migration.sites WHERE id = $1 AND organization_id = $2 RETURNING host`, [requireUuid(id, 'Subdomain'), s.organization.id]);
  if (!r.rowCount) fail(404, 'Subdomain tidak ditemukan.');
  await audit(null, s, { action: 'DELETE', resourceType: 'migration.site', resourceId: id, summary: `Removed ${r.rows[0].host}`, moduleKey: M });
  return { data: { id } };
}

// -------------------------------------------------------- announcements
/** Default announcement text for an audience (all or one source app), listing the sites' new addresses. */
async function template(req, url) {
  const s = await requirePermission(req, M, 'read');
  const audience = url.searchParams.get('audience') || 'all';
  const sites = (await pool.query(`SELECT host, purpose, new_url FROM migration.sites WHERE organization_id = $1 AND ($2 = 'all' OR source_app = $2) AND status <> 'keep' AND new_url <> '' ORDER BY sort_order, host`, [s.organization.id, audience])).rows;
  const base = publicBaseUrl(req);
  const abs = (u) => (/^https?:\/\//.test(u) ? u : `${base}${u.startsWith('/') ? '' : '/'}${u}`);
  const body = [
    'Halo {{first_name}},',
    'Terima kasih sudah memakai layanan kami. Kami sedang menyatukan semua layanan ke **ORVA**, satu alamat untuk semua fitur. Fitur yang biasa Anda pakai tetap ada, dengan tampilan dan kemampuan yang lebih lengkap.',
    '## Alamat baru',
    sites.length ? sites.map((x) => `- ${x.host} → ${abs(x.new_url)}${x.purpose ? ` (${x.purpose})` : ''}`).join('\n') : `- Semua layanan → ${base}`,
    'Tautan lama akan dialihkan otomatis untuk sementara waktu, lalu dinonaktifkan. Short link dan QR verifikasi dokumen yang sudah dibagikan tetap berfungsi.',
    `[[Buka ORVA](${base})]`,
    'Bila ada pertanyaan, cukup balas email ini.',
    'Salam,\n{{company}}',
  ].join('\n\n');
  return { data: { subject: 'Layanan kami pindah ke ORVA', body } };
}
function annFields(b, cur = {}) {
  const v = { ...cur, ...b };
  const body = String(v.body ?? ''); if (!body.trim()) fail(422, 'Isi email wajib diisi.'); if (body.length > 20000) fail(422, 'Isi email maksimal 20.000 karakter.');
  return { subject: text(v.subject, { label: 'Subjek', max: 200, required: true }), body, audience: text(v.audience || 'all', { label: 'Penerima', max: 60 }) || 'all' };
}
async function audienceOf(db, orgId, audience) {
  const { rows } = await db.query(`SELECT DISTINCT ON (email) id, email, name FROM migration.contacts WHERE organization_id = $1 AND status = 'active' AND ($2 = 'all' OR source_app = $2) ORDER BY email, created_at`, [orgId, audience]);
  return rows;
}
async function listAnnouncements(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(`SELECT a.*, u.full_name AS created_by_name FROM migration.announcements a LEFT JOIN core.users u ON u.id = a.created_by WHERE a.organization_id = $1 ORDER BY a.created_at DESC`, [s.organization.id]);
  return { data: rows };
}
async function loadAnn(db, s, id, lock = false) {
  const a = (await db.query(`SELECT * FROM migration.announcements WHERE id = $1 AND organization_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [requireUuid(id, 'Pengumuman'), s.organization.id])).rows[0];
  if (!a) fail(404, 'Pengumuman tidak ditemukan.');
  return a;
}
async function getAnnouncement(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const a = await loadAnn(pool, s, id);
  let recipients = [];
  if (a.status === 'sent') {
    const r = (await pool.query(`SELECT r.email, r.outbox_id, c.name, c.status AS contact_status FROM migration.recipients r LEFT JOIN migration.contacts c ON c.id = r.contact_id WHERE r.announcement_id = $1 ORDER BY r.email`, [a.id])).rows;
    const st = await emailStatuses(r.map((x) => x.outbox_id).filter(Boolean));
    recipients = r.map((x) => ({ ...x, delivery: st.get(x.outbox_id)?.status || 'unknown', last_error: st.get(x.outbox_id)?.last_error || '', sent_at: st.get(x.outbox_id)?.sent_at || null }));
  } else {
    recipients = (await audienceOf(pool, s.organization.id, a.audience)).map((c) => ({ email: c.email, name: c.name, delivery: 'pending' }));
  }
  const org = await orgInfo(s.organization.id);
  const preview = renderEmail(a.body, { vars: { name: recipients[0]?.name || 'Budi Santoso', company: org.name, email: recipients[0]?.email || '' }, org, unsubscribeUrl: '#', reason: reasonText(org) });
  return { data: { ...a, recipients, preview_html: preview.html } };
}
async function saveAnnouncement(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req, 60000);
  if (id) {
    const a = await loadAnn(pool, s, id);
    if (a.status !== 'draft') fail(409, 'Pengumuman yang sudah terkirim tidak dapat diubah.');
    const v = annFields(b, a);
    await pool.query(`UPDATE migration.announcements SET subject=$2, body=$3, audience=$4, updated_at=now() WHERE id=$1`, [a.id, v.subject, v.body, v.audience]);
    return { data: { id: a.id } };
  }
  const v = annFields(b);
  const r = await pool.query(`INSERT INTO migration.announcements(organization_id, subject, body, audience, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [s.organization.id, v.subject, v.body, v.audience, s.user.id]);
  await audit(null, s, { action: 'CREATE', resourceType: 'migration.announcement', resourceId: r.rows[0].id, summary: `Drafted announcement ${v.subject}`, moduleKey: M });
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}
async function deleteAnnouncement(req, url, { id }) {
  const s = await requirePermission(req, M, 'delete');
  const a = await loadAnn(pool, s, id);
  if (a.status !== 'draft') fail(409, 'Pengumuman yang sudah terkirim tidak dapat dihapus.');
  await pool.query(`DELETE FROM migration.announcements WHERE id = $1`, [a.id]);
  return { data: { id: a.id } };
}
const reasonText = (org) => `Anda menerima email ini karena pernah mendaftar di layanan ${org.name}. Email ini berisi informasi perpindahan layanan.`;
async function testAnnouncement(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  const to = String(b.to || s.user.email).trim().toLowerCase();
  if (!isEmail(to)) fail(422, 'Email tujuan tidak valid.');
  if (!(await emailConfigured(s.organization.id))) fail(409, 'Email keluar belum diatur. Atur di Settings Center → Outgoing Mail.');
  const a = await loadAnn(pool, s, id);
  const org = await orgInfo(s.organization.id);
  const r = renderEmail(a.body, { vars: { name: s.user.full_name, company: org.name, email: to }, org, unsubscribeUrl: `${publicBaseUrl(req)}/`, reason: reasonText(org) });
  await tx((client) => enqueueEmail(client, s, { module: M, refType: 'migration.test', refId: a.id, to, subject: `[TES] ${a.subject}`, html: r.html, text: r.text }));
  return { data: { to } };
}
async function sendAnnouncement(req, url, { id }) {
  const s = await requirePermission(req, M, 'approve');
  if (!(await emailConfigured(s.organization.id))) fail(409, 'Email keluar belum diatur. Atur di Settings Center → Outgoing Mail.');
  const base = publicBaseUrl(req);
  const org = await orgInfo(s.organization.id);
  const count = await tx(async (client) => {
    const a = await loadAnn(client, s, id, true);
    if (a.status !== 'draft') fail(409, 'Pengumuman ini sudah dikirim.');
    const people = await audienceOf(client, s.organization.id, a.audience);
    if (!people.length) fail(422, 'Tidak ada penerima aktif untuk pengumuman ini.');
    if (people.length > 5000) fail(422, 'Maksimal 5.000 penerima per pengumuman.');
    for (const p of people) {
      const t = (await client.query(`SELECT unsubscribe_token FROM migration.contacts WHERE id = $1`, [p.id])).rows[0].unsubscribe_token;
      const unsub = `${base}/api/migration/u/${t}`;
      const r = renderEmail(a.body, { vars: { name: p.name, company: org.name, email: p.email }, org, unsubscribeUrl: unsub, reason: reasonText(org) });
      const outbox = await enqueueEmail(client, s, { module: M, refType: 'migration.announcement', refId: a.id, to: p.email, subject: a.subject, html: r.html, text: r.text, listUnsubscribe: unsub });
      await client.query(`INSERT INTO migration.recipients(announcement_id, contact_id, email, outbox_id) VALUES ($1,$2,$3,$4)`, [a.id, p.id, p.email, outbox]);
    }
    await client.query(`UPDATE migration.announcements SET status = 'sent', sent_at = now(), recipient_count = $2, updated_at = now() WHERE id = $1`, [a.id, people.length]);
    await audit(client, s, { action: 'APPROVE', resourceType: 'migration.announcement', resourceId: a.id, summary: `Sent announcement "${a.subject}" to ${people.length} contact(s)`, moduleKey: M });
    return people.length;
  });
  return { data: { recipients: count } };
}

// ------------------------------------------------------------- unsubscribe
function unsubPage(res, status, title, message, form = '') {
  sendPublic(res, status, { title, body: `<div class="card pub-card"><h1>${esc(title)}</h1><p class="muted">${message}</p>${form}</div>` }, { 'Referrer-Policy': 'same-origin' });
}
async function byToken(t) {
  if (!/^[a-f0-9]{40}$/.test(t)) return null;
  return (await pool.query(`SELECT c.id, c.email, c.status, o.name AS org FROM migration.contacts c JOIN core.organizations o ON o.id = c.organization_id WHERE c.unsubscribe_token = $1`, [t])).rows[0] || null;
}
async function unsubscribeGet(req, url, { token: t }, res) {
  const c = await byToken(t);
  if (!c) return unsubPage(res, 404, 'Tautan tidak berlaku', 'Tautan berhenti berlangganan ini tidak ditemukan.');
  if (c.status === 'unsubscribed') return unsubPage(res, 200, 'Sudah berhenti berlangganan', `${esc(c.email)} tidak akan menerima email pengumuman dari ${esc(c.org)} lagi.`);
  unsubPage(res, 200, 'Berhenti menerima pengumuman?', `${esc(c.email)} tidak akan menerima email pengumuman dari ${esc(c.org)} lagi.`, `<form method="post" action="/api/migration/u/${esc(t)}"><button class="btn primary" type="submit">Ya, berhenti</button></form>`);
}
async function unsubscribePost(req, url, { token: t }, res) {
  const c = await byToken(t);
  if (!c) return unsubPage(res, 404, 'Tautan tidak berlaku', 'Tautan berhenti berlangganan ini tidak ditemukan.');
  await pool.query(`UPDATE migration.contacts SET status = 'unsubscribed', unsubscribed_at = COALESCE(unsubscribed_at, now()), updated_at = now() WHERE id = $1`, [c.id]);
  unsubPage(res, 200, 'Berhasil berhenti', `${esc(c.email)} tidak akan menerima email pengumuman dari ${esc(c.org)} lagi.`);
}

const match = createRouter('/api/migration', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM migration.contacts LIMIT 1'); return { status: 'ok', module: key }; }],
  ['GET', '/overview', overview],
  ['GET', '/contacts', listContacts],
  ['POST', '/contacts', addContact],
  ['PATCH', '/contacts/:id', updateContact],
  ['DELETE', '/contacts/:id', deleteContact],
  ['GET', '/sites', listSites],
  ['POST', '/sites', (req, url) => saveSite(req, url, {})],
  ['PATCH', '/sites/:id', saveSite],
  ['DELETE', '/sites/:id', deleteSite],
  ['GET', '/template', template],
  ['GET', '/announcements', listAnnouncements],
  ['POST', '/announcements', (req, url) => saveAnnouncement(req, url, {})],
  ['GET', '/announcements/:id', getAnnouncement],
  ['PUT', '/announcements/:id', saveAnnouncement],
  ['DELETE', '/announcements/:id', deleteAnnouncement],
  ['POST', '/announcements/:id/test', testAnnouncement],
  ['POST', '/announcements/:id/send', sendAnnouncement],
]);
const unsubRoutes = createRouter('/api/migration', [['GET', '/u/:token', unsubscribeGet], ['POST', '/u/:token', unsubscribePost]]);

export async function handleApi(req, res, pathname) {
  if (/^\/api\/migration\/u\/[^/]+$/.test(pathname)) {
    // One-click unsubscribe (RFC 8058) posts from mail providers without an Origin header.
    if (req.method === 'POST' && !req.headers.origin) { const t = pathname.split('/').pop(); const c = await byToken(t); if (c) await pool.query(`UPDATE migration.contacts SET status = 'unsubscribed', unsubscribed_at = COALESCE(unsubscribed_at, now()) WHERE id = $1`, [c.id]); res.writeHead(c ? 200 : 404); res.end(); return true; }
    return dispatch(unsubRoutes, req, res, pathname, 'Migration unsubscribe');
  }
  if (!pathname.startsWith('/api/migration/')) return false;
  return dispatch(match, req, res, pathname, 'Migration Center');
}

export async function summary(s) {
  const r = (await pool.query(`SELECT (SELECT count(*) FROM migration.contacts WHERE organization_id = $1) AS contacts, (SELECT count(*) FROM migration.sites WHERE organization_id = $1 AND status = 'deletable') AS deletable,
                                      (SELECT count(*) FROM migration.sites WHERE organization_id = $1 AND status IN ('running','redirect_ready','redirected')) AS pending`, [s.organization.id])).rows[0];
  return { title: 'Migration Center', kpis: [{ key: 'migration', label: 'Pengguna aplikasi lama', value: Number(r.contacts), format: 'number', hint: `${Number(r.deletable)} subdomain boleh dihapus · ${Number(r.pending)} perlu dialihkan`, link: '/migration' }] };
}
