// ORVA Marketing: audience contacts and lists, email campaigns and tracking.
//
// Contacts are added by hand, pasted CSV or imported from CRM (customers,
// contacts, leads with an email). A contact is subscribed, unsubscribed or
// bounced; only subscribed contacts in the chosen lists receive a campaign.
// Campaign bodies use a small markup: "# heading", "## subheading", "- item",
// "**bold**", "[text](https://…)", a button line "[[Label](https://…)]" and the
// fields {{name}}, {{first_name}}, {{company}}, {{email}}. Each recipient gets
// a personal email through the organization's SMTP outbox with tracked links,
// an open pixel, an unsubscribe link in the footer and List-Unsubscribe
// (one-click) headers. Public endpoints (no login, token based):
//   GET  /api/marketing/t/o/:token          open pixel
//   GET  /api/marketing/t/c/:token/:link    click → redirect to the stored URL only
//   GET  /api/marketing/u/:token            unsubscribe page (confirm button)
//   POST /api/marketing/u/:token            unsubscribe (form or one-click)
// Access: read = view; create/update = contacts, lists, campaigns; approve =
// send or schedule campaigns; delete = delete contacts/lists/draft campaigns.
import { randomBytes } from 'node:crypto';
import { pool, tx } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, isUuid, text, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission, can } from '../../../platform/lib/session.mjs';
import { audit, nextNumber } from '../../../platform/lib/audit.mjs';
import { enqueueEmail, emailConfigured, isEmail } from '../../../platform/lib/mailer.mjs';
import { contract as crm } from '../../mod-crm/api/module.mjs';

export const key = 'marketing';
const M = key;
const MAX_RECIPIENTS = 10000;
const token = () => randomBytes(20).toString('hex');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const normEmail = (e) => String(e || '').trim().toLowerCase();
const URL_RE = /^https?:\/\/[^\s<>"']+$/i;

// ------------------------------------------------------------------ render
/** Links in a campaign body, in order (button and inline links). */
export function extractLinks(body) {
  const out = []; const re = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g; let m;
  while ((m = re.exec(String(body || '')))) out.push(m[2]);
  return out;
}

/**
 * Render a campaign body to { html, text } for one recipient.
 * opts: { vars, link(position, url) → href, org, unsubscribeUrl, pixelUrl, preheader, reason (footer text) }
 */
export function renderEmail(body, { vars = {}, link = (i, u) => u, org = {}, unsubscribeUrl = '#', pixelUrl = '', preheader = '', reason = '' } = {}) {
  // Without a person's name the greeting falls back to the polite form.
  const first = String(vars.name || '').trim().split(/\s+/)[0] || 'Bapak/Ibu';
  const fields = { name: String(vars.name || '').trim() || 'Bapak/Ibu', first_name: first, company: vars.company || '', email: vars.email || '' };
  const fill = (s, escape) => s.replace(/\{\{\s*(name|first_name|company|email)\s*\}\}/g, (_, k) => (escape ? esc(fields[k]) : fields[k]));
  let position = 0;
  const inlineHtml = (raw) => fill(esc(raw), true)
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => { const href = link(position++, url.replace(/&amp;/g, '&')); return `<a href="${esc(href)}" style="color:#4263D6">${label}</a>`; })
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  let tpos = 0;
  const inlineText = (raw) => fill(raw, false).replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => `${label} (${link(tpos++, url)})`).replace(/\*\*([^*\n]+)\*\*/g, '$1');
  const blocks = String(body || '').replace(/\r\n?/g, '\n').split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const html = []; const textOut = [];
  for (const b of blocks) {
    const lines = b.split('\n');
    const button = /^\[\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)\]$/.exec(b);
    if (button) {
      const href = link(position++, button[2]); tpos++;
      html.push(`<p style="margin:24px 0;text-align:center"><a href="${esc(href)}" style="display:inline-block;background:#4263D6;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:8px">${fill(esc(button[1]), true)}</a></p>`);
      textOut.push(`${fill(button[1], false)}: ${href}`);
    } else if (/^##\s+/.test(b)) { html.push(`<h2 style="font-size:18px;margin:22px 0 8px;color:#1A2334">${inlineHtml(b.replace(/^##\s+/, ''))}</h2>`); textOut.push(inlineText(b.replace(/^##\s+/, '')).toUpperCase()); }
    else if (/^#\s+/.test(b)) { html.push(`<h1 style="font-size:24px;margin:0 0 12px;color:#1A2334">${inlineHtml(b.replace(/^#\s+/, ''))}</h1>`); textOut.push(inlineText(b.replace(/^#\s+/, '')).toUpperCase()); }
    else if (lines.every((l) => /^[-*]\s+/.test(l))) {
      html.push(`<ul style="margin:0 0 16px;padding-left:22px">${lines.map((l) => `<li style="margin:4px 0">${inlineHtml(l.replace(/^[-*]\s+/, ''))}</li>`).join('')}</ul>`);
      textOut.push(lines.map((l) => `• ${inlineText(l.replace(/^[-*]\s+/, ''))}`).join('\n'));
    } else { html.push(`<p style="margin:0 0 16px">${lines.map(inlineHtml).join('<br>')}</p>`); textOut.push(lines.map(inlineText).join('\n')); }
  }
  const address = [org.address, org.city].filter(Boolean).join(', ');
  const footer = `${esc(org.name || '')}${address ? ` · ${esc(address)}` : ''}`;
  return {
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#F4F6FA;font-family:Manrope,Segoe UI,Arial,sans-serif;color:#1A2334">
<div style="display:none;max-height:0;overflow:hidden">${esc(fill(preheader, false))}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F6FA;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e4eaf1">
<tr><td style="background:#1A2334;padding:16px 24px;color:#ffffff;font-weight:800;font-size:16px">${esc(org.name || '')}</td></tr>
<tr><td style="padding:28px 24px;font-size:15px;line-height:1.6">${html.join('\n')}</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #e4eaf1;font-size:12px;color:#6b7a90;line-height:1.5">${footer}<br>${reason ? esc(reason) : `Anda menerima email ini karena terdaftar di daftar ${esc(org.name || 'kami')}.`} <a href="${esc(unsubscribeUrl)}" style="color:#6b7a90">Berhenti berlangganan</a></td></tr>
</table></td></tr></table>${pixelUrl ? `<img src="${esc(pixelUrl)}" width="1" height="1" alt="" style="display:block;border:0">` : ''}</body></html>`,
    text: `${textOut.join('\n\n')}\n\n--\n${org.name || ''}${address ? ` · ${address}` : ''}\nBerhenti berlangganan: ${unsubscribeUrl}\n`,
  };
}

async function orgInfo(orgId, db = pool) {
  const o = (await db.query(`SELECT name, profile FROM core.organizations WHERE id = $1`, [orgId])).rows[0];
  const p = o?.profile || {};
  return { name: p.legal_name || p.display_name || o?.name || '', address: p.address || '', city: p.city || '' };
}
function baseUrl(req) {
  if (process.env.ORVA_PUBLIC_URL) return process.env.ORVA_PUBLIC_URL.replace(/\/$/, '');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  if (!/^[a-z0-9.:-]+$/i.test(host)) fail(422, 'Alamat server tidak dikenali.');
  return `${proto === 'https' ? 'https' : 'http'}://${host}`;
}

// ---------------------------------------------------------------- contacts
async function listContacts(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url, { maxLimit: 200 });
  const values = [s.organization.id]; const where = ['c.organization_id = $1'];
  const add = (sql, v) => { values.push(v); where.push(sql.replaceAll('?', `$${values.length}`)); };
  const status = url.searchParams.get('status') || 'all';
  if (status !== 'all') add('c.status = ?', oneOf(status, ['subscribed', 'unsubscribed', 'bounced'], 'Status'));
  const list = url.searchParams.get('list_id'); if (list) add('EXISTS (SELECT 1 FROM marketing.list_members m WHERE m.contact_id = c.id AND m.list_id = ?)', requireUuid(list, 'Daftar'));
  const q = (url.searchParams.get('q') || '').trim(); if (q) add(`(c.email ILIKE '%' || ? || '%' OR c.name ILIKE '%' || ? || '%' OR c.company ILIKE '%' || ? || '%')`, q);
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM marketing.contacts c WHERE ${w}`, values),
    pool.query(`SELECT c.id, c.email, c.name, c.company, c.source, c.status, c.consent_note, c.unsubscribed_at, c.created_at,
                       COALESCE((SELECT array_agg(l.name ORDER BY l.name) FROM marketing.list_members m JOIN marketing.lists l ON l.id = m.list_id WHERE m.contact_id = c.id), '{}') AS lists
                  FROM marketing.contacts c WHERE ${w} ORDER BY c.created_at DESC LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, Number(count.rows[0].n)) };
}

/** Insert contacts or fill in their empty name/company, and add them to lists. Unsubscribed contacts stay unsubscribed. */
async function upsertContacts(client, s, people, { source, listIds = [], consent = '' }) {
  let added = 0; let updated = 0; let skipped = 0;
  for (const p of people) {
    const email = normEmail(p.email);
    if (!isEmail(email)) { skipped++; continue; }
    const r = await client.query(
      `INSERT INTO marketing.contacts(organization_id, email, name, company, source, crm_record_id, consent_note, unsubscribe_token, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (organization_id, email) DO UPDATE SET name = COALESCE(NULLIF(marketing.contacts.name, ''), EXCLUDED.name), company = COALESCE(NULLIF(marketing.contacts.company, ''), EXCLUDED.company),
         crm_record_id = COALESCE(marketing.contacts.crm_record_id, EXCLUDED.crm_record_id), updated_at = now()
       RETURNING id, (xmax = 0) AS inserted`,
      [s.organization.id, email, String(p.name || '').slice(0, 200), String(p.company || '').slice(0, 200), source, isUuid(p.crm_record_id) ? p.crm_record_id : null, String(consent).slice(0, 300), token(), s.user.id]);
    if (r.rows[0].inserted) added++; else updated++;
    for (const l of listIds) await client.query(`INSERT INTO marketing.list_members(list_id, contact_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [l, r.rows[0].id]);
  }
  return { added, updated, skipped };
}
async function ownLists(db, s, ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))];
  if (list.some((x) => !isUuid(x))) fail(422, 'Daftar tidak valid.');
  if (!list.length) return [];
  const { rows } = await db.query(`SELECT id FROM marketing.lists WHERE organization_id = $1 AND id = ANY($2::uuid[])`, [s.organization.id, list]);
  if (rows.length !== list.length) fail(422, 'Sebagian daftar tidak ditemukan.');
  return list;
}

async function saveContact(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const lists = await ownLists(client, s, b.list_ids);
    if (id) {
      const status = oneOf(b.status || 'subscribed', ['subscribed', 'unsubscribed', 'bounced'], 'Status');
      const cur = (await client.query(`SELECT status FROM marketing.contacts WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [requireUuid(id, 'Kontak'), s.organization.id])).rows[0];
      if (!cur) fail(404, 'Kontak tidak ditemukan.');
      // Re-subscribing someone who unsubscribed needs their fresh consent, recorded in the note.
      if (cur.status === 'unsubscribed' && status === 'subscribed' && !text(b.consent_note, { label: 'Catatan persetujuan', max: 300 })) fail(422, 'Kontak ini pernah berhenti berlangganan. Isi catatan persetujuan baru untuk mendaftarkannya lagi.');
      await client.query(`UPDATE marketing.contacts SET name = $3, company = $4, status = $5, consent_note = COALESCE(NULLIF($6, ''), consent_note), unsubscribed_at = CASE WHEN $5::varchar = 'unsubscribed' THEN COALESCE(unsubscribed_at, now()) ELSE NULL END, updated_at = now() WHERE id = $1 AND organization_id = $2`,
        [id, s.organization.id, text(b.name, { label: 'Nama', max: 200 }), text(b.company, { label: 'Perusahaan', max: 200 }), status, text(b.consent_note, { label: 'Catatan persetujuan', max: 300 })]);
      await client.query(`DELETE FROM marketing.list_members WHERE contact_id = $1`, [id]);
      for (const l of lists) await client.query(`INSERT INTO marketing.list_members(list_id, contact_id) VALUES ($1,$2)`, [l, id]);
      return { data: { id } };
    }
    const email = normEmail(b.email);
    if (!isEmail(email)) fail(422, 'Email tidak valid.');
    if ((await client.query(`SELECT 1 FROM marketing.contacts WHERE organization_id = $1 AND email = $2`, [s.organization.id, email])).rowCount) fail(409, `${email} sudah ada di audiens.`);
    await upsertContacts(client, s, [{ email, name: b.name, company: b.company }], { source: 'manual', listIds: lists, consent: text(b.consent_note, { label: 'Catatan persetujuan', max: 300 }) });
    return { status: 201, body: { data: { email } } };
  });
}

/** Paste CSV: one contact per line "email, name, company" (header line optional). */
export function parseContactsCsv(raw) {
  const out = [];
  for (const line of String(raw || '').replace(/\r/g, '').split('\n')) {
    const cells = line.split(/[;,\t]/).map((c) => c.trim().replace(/^"|"$/g, ''));
    if (!cells[0] || /^e-?mail$/i.test(cells[0])) continue;
    out.push({ email: cells[0], name: cells[1] || '', company: cells[2] || '' });
  }
  return out;
}
async function importContacts(req) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req, 2 * 1024 * 1024);
  return tx(async (client) => {
    const lists = await ownLists(client, s, b.list_ids);
    const consent = text(b.consent_note, { label: 'Catatan persetujuan', max: 300, required: true });
    let people; let source;
    if (b.source === 'crm') {
      source = 'crm';
      const entities = Array.isArray(b.entities) && b.entities.length ? b.entities : ['customers', 'contacts'];
      people = (await crm.emailAudience(s.organization.id, entities, client)).map((r) => ({ email: r.email, name: r.name, company: r.company, crm_record_id: r.id }));
    } else {
      source = 'import';
      people = parseContactsCsv(b.csv);
      if (people.length > 20000) fail(422, 'Maksimal 20.000 baris per impor.');
    }
    if (!people.length) fail(422, 'Tidak ada kontak dengan email untuk diimpor.');
    const r = await upsertContacts(client, s, people, { source, listIds: lists, consent });
    await audit(client, s, { action: 'IMPORT', resourceType: 'marketing.contacts', summary: `Imported ${r.added} new, ${r.updated} existing contacts (${source})`, moduleKey: M });
    return { data: r };
  });
}
async function deleteContact(req, url, { id }) {
  const s = await requirePermission(req, M, 'delete');
  const r = await pool.query(`DELETE FROM marketing.contacts WHERE id = $1 AND organization_id = $2 RETURNING email`, [requireUuid(id, 'Kontak'), s.organization.id]);
  if (!r.rowCount) fail(404, 'Kontak tidak ditemukan.');
  await audit(null, s, { action: 'DELETE', resourceType: 'marketing.contact', resourceId: id, summary: `Deleted contact ${r.rows[0].email}`, moduleKey: M });
  return { data: { id } };
}

// ------------------------------------------------------------------- lists
async function listLists(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(`SELECT l.*, count(c.id) FILTER (WHERE c.status = 'subscribed') AS subscribed, count(c.id) AS total
                                       FROM marketing.lists l LEFT JOIN marketing.list_members m ON m.list_id = l.id LEFT JOIN marketing.contacts c ON c.id = m.contact_id
                                      WHERE l.organization_id = $1 GROUP BY l.id ORDER BY l.name`, [s.organization.id]);
  return { data: rows.map((r) => ({ ...r, subscribed: Number(r.subscribed), total: Number(r.total) })) };
}
async function saveList(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req);
  const v = [text(b.name, { label: 'Nama daftar', max: 120, required: true }), text(b.description, { label: 'Deskripsi', max: 500 })];
  if (id) {
    const r = await pool.query(`UPDATE marketing.lists SET name = $3, description = $4 WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Daftar'), s.organization.id, ...v]);
    if (!r.rowCount) fail(404, 'Daftar tidak ditemukan.');
    return { data: { id } };
  }
  const r = await pool.query(`INSERT INTO marketing.lists(organization_id, name, description, created_by) VALUES ($1,$2,$3,$4) RETURNING id`, [s.organization.id, ...v, s.user.id]);
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}
async function deleteList(req, url, { id }) {
  const s = await requirePermission(req, M, 'delete');
  const r = await pool.query(`DELETE FROM marketing.lists WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Daftar'), s.organization.id]);
  if (!r.rowCount) fail(404, 'Daftar tidak ditemukan.');
  return { data: { id } };
}

// --------------------------------------------------------------- campaigns
async function loadCampaign(db, s, id, lock = false) {
  const c = (await db.query(`SELECT * FROM marketing.campaigns WHERE id = $1 AND organization_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [requireUuid(id, 'Kampanye'), s.organization.id])).rows[0];
  if (!c) fail(404, 'Kampanye tidak ditemukan.');
  return c;
}
async function audienceCount(db, orgId, listIds) {
  if (!listIds.length) return 0;
  const { rows } = await db.query(`SELECT count(DISTINCT c.id) AS n FROM marketing.contacts c JOIN marketing.list_members m ON m.contact_id = c.id WHERE c.organization_id = $1 AND c.status = 'subscribed' AND m.list_id = ANY($2::uuid[])`, [orgId, listIds]);
  return Number(rows[0].n);
}
const STATS = `SELECT count(*) AS recipients, count(*) FILTER (WHERE o.status = 'sent') AS delivered, count(*) FILTER (WHERE o.status = 'failed') AS failed,
                      count(*) FILTER (WHERE o.status IN ('queued','sending','retry')) AS queued, count(r.opened_at) AS opened, count(r.clicked_at) AS clicked, count(r.unsubscribed_at) AS unsubscribed
                 FROM marketing.recipients r LEFT JOIN core.email_outbox o ON o.id = r.outbox_id`;
const statsOf = (row) => { const x = Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)])); const base = x.delivered || x.recipients; return { ...x, open_rate: base ? Math.round((x.opened / base) * 1000) / 10 : 0, click_rate: base ? Math.round((x.clicked / base) * 1000) / 10 : 0 }; };

async function listCampaigns(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id]; const where = ['c.organization_id = $1'];
  const status = url.searchParams.get('status'); if (status && status !== 'all') { values.push(oneOf(status, ['draft', 'scheduled', 'sending', 'sent', 'cancelled'], 'Status')); where.push(`c.status = $${values.length}`); }
  const q = (url.searchParams.get('q') || '').trim(); if (q) { values.push(q); where.push(`(c.name ILIKE '%' || $${values.length} || '%' OR c.subject ILIKE '%' || $${values.length} || '%')`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM marketing.campaigns c WHERE ${w}`, values),
    pool.query(`SELECT c.id, c.number, c.name, c.subject, c.status, c.scheduled_at, c.sent_at, c.recipient_count, c.created_at, c.updated_at, s.* FROM marketing.campaigns c
                  LEFT JOIN LATERAL (${STATS} WHERE r.campaign_id = c.id) s ON true WHERE ${w} ORDER BY COALESCE(c.sent_at, c.scheduled_at, c.updated_at) DESC LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows.map((r) => ({ id: r.id, number: r.number, name: r.name, subject: r.subject, status: r.status, scheduled_at: r.scheduled_at, sent_at: r.sent_at, recipient_count: r.recipient_count, created_at: r.created_at, updated_at: r.updated_at,
    stats: statsOf({ recipients: r.recipients, delivered: r.delivered, failed: r.failed, queued: r.queued, opened: r.opened, clicked: r.clicked, unsubscribed: r.unsubscribed }) })), pagination: pagination(page, limit, Number(count.rows[0].n)) };
}
async function getCampaign(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const c = await loadCampaign(pool, s, id);
  const [stats, links, lists, recipients] = await Promise.all([
    pool.query(`${STATS} WHERE r.campaign_id = $1`, [id]),
    pool.query(`SELECT l.position, l.url, count(k.id) AS clicks, count(DISTINCT k.recipient_id) AS unique_clicks FROM marketing.campaign_links l LEFT JOIN marketing.clicks k ON k.link_id = l.id WHERE l.campaign_id = $1 GROUP BY l.id ORDER BY l.position`, [id]),
    pool.query(`SELECT id, name FROM marketing.lists WHERE organization_id = $1 AND id = ANY($2::uuid[])`, [s.organization.id, c.list_ids]),
    pool.query(`SELECT r.email, r.opened_at, r.open_count, r.clicked_at, r.click_count, r.unsubscribed_at, o.status AS delivery, o.last_error, ct.name
                  FROM marketing.recipients r LEFT JOIN core.email_outbox o ON o.id = r.outbox_id LEFT JOIN marketing.contacts ct ON ct.id = r.contact_id
                 WHERE r.campaign_id = $1 ORDER BY r.clicked_at DESC NULLS LAST, r.opened_at DESC NULLS LAST, r.email LIMIT 500`, [id]),
  ]);
  return {
    data: {
      ...c, lists: lists.rows, stats: statsOf(stats.rows[0]), links: links.rows.map((l) => ({ ...l, clicks: Number(l.clicks), unique_clicks: Number(l.unique_clicks) })), recipients: recipients.rows,
      audience: c.status === 'draft' || c.status === 'scheduled' ? await audienceCount(pool, s.organization.id, c.list_ids) : c.recipient_count,
      can_send: can(s, M, 'approve'), email_configured: await emailConfigured(s.organization.id),
    },
  };
}
async function saveCampaign(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req, 512 * 1024);
  return tx(async (client) => {
    const v = {
      name: text(b.name, { label: 'Nama kampanye', max: 160, required: true }), subject: text(b.subject, { label: 'Subjek email', max: 200 }), preheader: text(b.preheader, { label: 'Teks pratinjau', max: 200 }),
      body: text(b.body, { label: 'Isi email', max: 100000 }), reply_to: normEmail(b.reply_to), list_ids: await ownLists(client, s, b.list_ids),
    };
    if (v.reply_to && !isEmail(v.reply_to)) fail(422, 'Email balasan tidak valid.');
    for (const u of extractLinks(v.body)) if (!URL_RE.test(u) || u.length > 2000) fail(422, `Tautan tidak valid: ${u.slice(0, 80)}`);
    const cols = Object.keys(v);
    if (id) {
      const c = await loadCampaign(client, s, id, true);
      if (c.status !== 'draft') fail(409, c.status === 'scheduled' ? 'Batalkan jadwal dulu untuk mengubah kampanye.' : 'Kampanye yang sudah dikirim tidak dapat diubah. Duplikat untuk kampanye baru.');
      await client.query(`UPDATE marketing.campaigns SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...cols.map((k) => v[k])]);
      return { data: { id } };
    }
    const number = await nextNumber(client, s.organization.id, 'marketing.campaign', { prefix: 'CMP' });
    const r = await client.query(`INSERT INTO marketing.campaigns(organization_id, number, created_by, ${cols.join(', ')}) VALUES ($1,$2,$3,${cols.map((_, i) => `$${i + 4}`).join(',')}) RETURNING id`, [s.organization.id, number, s.user.id, ...cols.map((k) => v[k])]);
    return { status: 201, body: { data: { id: r.rows[0].id, number } } };
  });
}
function assertReady(c) {
  if (!c.subject) fail(422, 'Isi subjek email.');
  if (!c.body.trim()) fail(422, 'Isi email masih kosong.');
  if (!c.list_ids.length) fail(422, 'Pilih minimal satu daftar penerima.');
}
async function preview(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const c = await loadCampaign(pool, s, id);
  const r = renderEmail(c.body, { vars: { name: 'Budi Santoso', company: 'PT Contoh', email: 'budi@contoh.co.id' }, org: await orgInfo(s.organization.id), preheader: c.preheader });
  return { data: { subject: c.subject.replace(/\{\{\s*(first_name|name)\s*\}\}/g, 'Budi'), html: r.html, text: r.text } };
}
async function testSend(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  const to = normEmail(b.email);
  if (!isEmail(to)) fail(422, 'Email tujuan tidak valid.');
  return tx(async (client) => {
    const c = await loadCampaign(client, s, id);
    if (!c.subject || !c.body.trim()) fail(422, 'Isi subjek dan isi email dulu.');
    if (!(await emailConfigured(s.organization.id, client))) fail(409, 'Server SMTP organisasi belum dikonfigurasi di Settings Center.');
    const r = renderEmail(c.body, { vars: { name: s.user.full_name || '', email: to }, org: await orgInfo(s.organization.id, client), preheader: c.preheader });
    await enqueueEmail(client, s, { module: M, refType: 'marketing.test', refId: c.id, to, subject: `[TES] ${c.subject}`, html: r.html, text: r.text, replyTo: c.reply_to || undefined });
    return { data: { to } };
  });
}

/** Create recipients and queue one personal email each. */
export async function dispatchCampaign(client, s, c, base) {
  const audience = (await client.query(
    `SELECT DISTINCT ON (c.email) c.id, c.email, c.name, c.company FROM marketing.contacts c JOIN marketing.list_members m ON m.contact_id = c.id
      WHERE c.organization_id = $1 AND c.status = 'subscribed' AND m.list_id = ANY($2::uuid[]) ORDER BY c.email`, [s.organization.id, c.list_ids])).rows;
  if (!audience.length) fail(422, 'Daftar penerima tidak berisi kontak yang berlangganan.');
  if (audience.length > MAX_RECIPIENTS) fail(422, `Maksimal ${MAX_RECIPIENTS.toLocaleString('id-ID')} penerima per kampanye.`);
  const org = await orgInfo(s.organization.id, client);
  const urls = extractLinks(c.body);
  await client.query(`DELETE FROM marketing.campaign_links WHERE campaign_id = $1`, [c.id]);
  for (const [i, u] of urls.entries()) await client.query(`INSERT INTO marketing.campaign_links(campaign_id, position, url) VALUES ($1,$2,$3)`, [c.id, i, u]);
  for (const p of audience) {
    const t = token();
    const r = renderEmail(c.body, {
      vars: p, org, preheader: c.preheader, link: (i) => `${base}/api/marketing/t/c/${t}/${i}`,
      unsubscribeUrl: `${base}/api/marketing/u/${t}`, pixelUrl: `${base}/api/marketing/t/o/${t}`,
    });
    const subject = c.subject.replace(/\{\{\s*first_name\s*\}\}/g, String(p.name || '').trim().split(/\s+/)[0] || 'Bapak/Ibu').replace(/\{\{\s*name\s*\}\}/g, String(p.name || '').trim() || 'Bapak/Ibu').replace(/\{\{\s*company\s*\}\}/g, p.company || '');
    const outbox = await enqueueEmail(client, s, { module: M, refType: 'marketing.campaign', refId: c.id, to: p.email, subject, html: r.html, text: r.text, replyTo: c.reply_to || undefined, listUnsubscribe: `${base}/api/marketing/u/${t}` });
    await client.query(`INSERT INTO marketing.recipients(campaign_id, contact_id, email, token, outbox_id) VALUES ($1,$2,$3,$4,$5)`, [c.id, p.id, p.email, t, outbox]);
  }
  await client.query(`UPDATE marketing.campaigns SET status = 'sent', sent_at = now(), recipient_count = $2, base_url = $3, updated_at = now() WHERE id = $1`, [c.id, audience.length, base]);
  return audience.length;
}

async function campaignAction(req, url, { id, action }) {
  const s = await requirePermission(req, M, ['send', 'schedule'].includes(action) ? 'approve' : 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const c = await loadCampaign(client, s, id, true);
    switch (action) {
      case 'send': case 'schedule': {
        if (c.status !== 'draft') fail(409, 'Hanya kampanye draft yang dapat dikirim atau dijadwalkan.');
        assertReady(c);
        if (!(await emailConfigured(s.organization.id, client))) fail(409, 'Server SMTP organisasi belum dikonfigurasi di Settings Center.');
        const base = baseUrl(req);
        if (action === 'schedule') {
          const at = new Date(String(b.at || ''));
          if (Number.isNaN(at.getTime()) || at.getTime() < Date.now() + 60000) fail(422, 'Waktu kirim harus minimal 1 menit dari sekarang.');
          if (at.getTime() > Date.now() + 90 * 86400000) fail(422, 'Jadwal maksimal 90 hari ke depan.');
          if (!(await audienceCount(client, s.organization.id, c.list_ids))) fail(422, 'Daftar penerima tidak berisi kontak yang berlangganan.');
          await client.query(`UPDATE marketing.campaigns SET status = 'scheduled', scheduled_at = $2, base_url = $3, updated_at = now() WHERE id = $1`, [id, at.toISOString(), base]);
          await audit(client, s, { action: 'SCHEDULE', resourceType: 'marketing.campaign', resourceId: id, summary: `Scheduled ${c.number} at ${at.toISOString()}`, moduleKey: M });
          return { data: { id, scheduled_at: at.toISOString() } };
        }
        const n = await dispatchCampaign(client, s, c, base);
        await audit(client, s, { action: 'SEND', resourceType: 'marketing.campaign', resourceId: id, summary: `Sent ${c.number} to ${n} recipients`, moduleKey: M });
        return { data: { id, recipients: n } };
      }
      case 'unschedule':
        if (c.status !== 'scheduled') fail(409, 'Kampanye tidak sedang dijadwalkan.');
        await client.query(`UPDATE marketing.campaigns SET status = 'draft', scheduled_at = NULL, updated_at = now() WHERE id = $1`, [id]);
        return { data: { id } };
      case 'duplicate': {
        const number = await nextNumber(client, s.organization.id, 'marketing.campaign', { prefix: 'CMP' });
        const r = await client.query(`INSERT INTO marketing.campaigns(organization_id, number, name, subject, preheader, body, reply_to, list_ids, created_by) SELECT organization_id, $2, left(name || ' (salinan)', 160), subject, preheader, body, reply_to, list_ids, $3 FROM marketing.campaigns WHERE id = $1 RETURNING id`, [id, number, s.user.id]);
        return { data: { id: r.rows[0].id } };
      }
      case 'delete':
        if (!can(s, M, 'delete')) fail(403, 'Anda tidak memiliki izin delete pada modul marketing.');
        if (c.status !== 'draft') fail(409, 'Hanya draft yang dapat dihapus.');
        await client.query(`DELETE FROM marketing.campaigns WHERE id = $1`, [id]);
        return { data: { id } };
      default: fail(404, 'Aksi tidak dikenal.');
    }
    return null;
  });
}

/** Send scheduled campaigns that are due (background job). */
export async function runScheduled(now = new Date()) {
  const { rows } = await pool.query(`SELECT c.id, c.organization_id, c.created_by, c.base_url FROM marketing.campaigns c
    JOIN core.organization_modules om ON om.organization_id = c.organization_id AND om.module_key = 'marketing' AND om.enabled
    WHERE c.status = 'scheduled' AND c.scheduled_at <= $1 ORDER BY c.scheduled_at LIMIT 20`, [now]);
  let sent = 0;
  for (const r of rows) {
    const s = { organization: { id: r.organization_id }, user: { id: r.created_by }, isOrgAdmin: true, rolePermissions: null, recordScopes: new Map() };
    try { await tx(async (client) => { const c = await loadCampaign(client, s, r.id, true); if (c.status === 'scheduled') { await dispatchCampaign(client, s, c, c.base_url); sent++; } }); }
    catch (e) {
      console.error('Marketing schedule', r.id, e.message);
      await pool.query(`UPDATE marketing.campaigns SET status = 'draft', scheduled_at = NULL, updated_at = now() WHERE id = $1`, [r.id]);
      await pool.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1,$2,'marketing',$3,$4,$5)`, [r.organization_id, r.created_by, 'Kampanye terjadwal gagal dikirim', String(e.message).slice(0, 500), `/marketing/campaigns/${r.id}`]);
    }
  }
  return sent;
}

// --------------------------------------------------- public (token) routes
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
async function trackOpen(req, url, { token: t }, res) {
  if (/^[a-f0-9]{40}$/.test(t)) await pool.query(`UPDATE marketing.recipients SET opened_at = COALESCE(opened_at, now()), open_count = open_count + 1 WHERE token = $1`, [t]).catch(() => {});
  res.writeHead(200, { 'Content-Type': 'image/gif', 'Content-Length': GIF.length, 'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff' });
  res.end(GIF);
}
async function trackClick(req, url, { token: t, link }, res) {
  const pos = Number.parseInt(link, 10);
  const row = /^[a-f0-9]{40}$/.test(t) && Number.isInteger(pos) ? (await pool.query(
    `SELECT r.id AS recipient_id, l.id AS link_id, l.url FROM marketing.recipients r JOIN marketing.campaign_links l ON l.campaign_id = r.campaign_id AND l.position = $2 WHERE r.token = $1`, [t, pos])).rows[0] : null;
  if (!row) { publicPage(res, 404, 'Tautan tidak ditemukan', 'Tautan ini tidak berlaku lagi.'); return; }
  await pool.query(`UPDATE marketing.recipients SET clicked_at = COALESCE(clicked_at, now()), click_count = click_count + 1, opened_at = COALESCE(opened_at, now()) WHERE id = $1`, [row.recipient_id]);
  await pool.query(`INSERT INTO marketing.clicks(recipient_id, link_id) VALUES ($1,$2)`, [row.recipient_id, row.link_id]);
  // Only URLs stored with the campaign are reachable: no open redirect.
  res.writeHead(302, { Location: row.url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.end();
}
function publicPage(res, status, title, message, form = '') {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',   // no-referrer would make browsers send Origin: null on the confirm form
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
  res.end(`<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;background:#F4F6FA;font-family:Manrope,Segoe UI,Arial,sans-serif;color:#1A2334"><div style="max-width:460px;margin:12vh auto;background:#fff;border:1px solid #e4eaf1;border-radius:14px;padding:28px">
<h1 style="font-size:20px;margin:0 0 10px">${esc(title)}</h1><p style="margin:0 0 18px;line-height:1.6;color:#44546a">${message}</p>${form}</div></body></html>`);
}
async function recipientByToken(t) {
  if (!/^[a-f0-9]{40}$/.test(t)) return null;
  return (await pool.query(`SELECT r.id, r.email, r.contact_id, r.unsubscribed_at, c.organization_id, o.name AS org_name, ct.status
                              FROM marketing.recipients r JOIN marketing.campaigns c ON c.id = r.campaign_id JOIN core.organizations o ON o.id = c.organization_id
                              LEFT JOIN marketing.contacts ct ON ct.id = r.contact_id WHERE r.token = $1`, [t])).rows[0] || null;
}
async function unsubscribePage(req, url, { token: t }, res) {
  const r = await recipientByToken(t);
  if (!r) { publicPage(res, 404, 'Tautan tidak berlaku', 'Tautan berhenti berlangganan ini tidak ditemukan.'); return; }
  if (r.status === 'unsubscribed') { publicPage(res, 200, 'Sudah berhenti berlangganan', `${esc(r.email)} tidak akan menerima email pemasaran dari ${esc(r.org_name)} lagi.`); return; }
  publicPage(res, 200, 'Berhenti berlangganan?', `${esc(r.email)} tidak akan menerima email pemasaran dari ${esc(r.org_name)} lagi.`,
    `<form method="post" action="/api/marketing/u/${esc(t)}"><button type="submit" style="background:#4263D6;color:#fff;border:0;border-radius:8px;padding:11px 18px;font:700 14px inherit;cursor:pointer">Ya, berhenti berlangganan</button></form>`);
}
async function unsubscribe(req, url, { token: t }, res) {
  const r = await recipientByToken(t);
  if (!r) { publicPage(res, 404, 'Tautan tidak berlaku', 'Tautan berhenti berlangganan ini tidak ditemukan.'); return; }
  await tx(async (client) => {
    await client.query(`UPDATE marketing.recipients SET unsubscribed_at = COALESCE(unsubscribed_at, now()) WHERE id = $1`, [r.id]);
    if (r.contact_id) await client.query(`UPDATE marketing.contacts SET status = 'unsubscribed', unsubscribed_at = COALESCE(unsubscribed_at, now()), updated_at = now() WHERE id = $1 AND status <> 'unsubscribed'`, [r.contact_id]);
  });
  publicPage(res, 200, 'Berhasil berhenti berlangganan', `${esc(r.email)} tidak akan menerima email pemasaran dari ${esc(r.org_name)} lagi.`);
}

// ---------------------------------------------------------------- overview
async function computeOverview(s) {
  const org = s.organization.id;
  const [c, camp, last] = await Promise.all([
    pool.query(`SELECT count(*) FILTER (WHERE status = 'subscribed') AS subscribed, count(*) FILTER (WHERE status = 'unsubscribed') AS unsubscribed, count(*) FILTER (WHERE status = 'bounced') AS bounced,
                       count(*) FILTER (WHERE status = 'subscribed' AND created_at >= now() - interval '30 days') AS new_30d FROM marketing.contacts WHERE organization_id = $1`, [org]),
    pool.query(`SELECT count(*) FILTER (WHERE status = 'scheduled') AS scheduled, count(*) FILTER (WHERE status = 'draft') AS drafts, count(*) FILTER (WHERE status = 'sent' AND sent_at >= now() - interval '30 days') AS sent_30d FROM marketing.campaigns WHERE organization_id = $1`, [org]),
    pool.query(`${STATS} JOIN marketing.campaigns c ON c.id = r.campaign_id WHERE c.organization_id = $1 AND c.sent_at >= now() - interval '90 days'`, [org]),
  ]);
  const n = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)]));
  return { contacts: n(c.rows[0]), campaigns: n(camp.rows[0]), last90: statsOf(last.rows[0]), email_configured: await emailConfigured(org) };
}
async function overview(req) {
  const s = await requirePermission(req, M, 'read');
  return { data: await computeOverview(s) };
}

const match = createRouter('/api/marketing', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM marketing.contacts LIMIT 1'); return { status: 'ok', module: 'marketing' }; }],
  ['GET', '/overview', overview],
  ['GET', '/contacts', listContacts],
  ['POST', '/contacts', (req, url) => saveContact(req, url, {})],
  ['PUT', '/contacts/:id', saveContact],
  ['DELETE', '/contacts/:id', deleteContact],
  ['POST', '/contacts/import', importContacts],
  ['GET', '/lists', listLists],
  ['POST', '/lists', (req, url) => saveList(req, url, {})],
  ['PUT', '/lists/:id', saveList],
  ['DELETE', '/lists/:id', deleteList],
  ['GET', '/campaigns', listCampaigns],
  ['POST', '/campaigns', (req, url) => saveCampaign(req, url, {})],
  ['GET', '/campaigns/:id', getCampaign],
  ['PUT', '/campaigns/:id', saveCampaign],
  ['GET', '/campaigns/:id/preview', preview],
  ['POST', '/campaigns/:id/test', testSend],
  ['POST', '/campaigns/:id/actions/:action', campaignAction],
  ['GET', '/t/o/:token', trackOpen],
  ['GET', '/t/c/:token/:link', trackClick],
  ['GET', '/u/:token', unsubscribePage],
  ['POST', '/u/:token', unsubscribe],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/marketing/')) return false;
  return dispatch(match, req, res, pathname, 'Marketing');
}

export async function summary(session) {
  const o = await computeOverview(session);
  return {
    title: 'Marketing',
    kpis: [
      { key: 'subscribed', label: 'Audiens berlangganan', value: o.contacts.subscribed, format: 'number', hint: `+${o.contacts.new_30d} dalam 30 hari`, link: '/marketing/contacts' },
      { key: 'open', label: 'Tingkat buka (90 hari)', value: o.last90.open_rate, format: 'percent', hint: `klik ${o.last90.click_rate}% · ${o.last90.delivered} email terkirim`, link: '/marketing/campaigns' },
    ],
  };
}

export async function search(session, q) {
  const { rows } = await pool.query(`SELECT id, number, name, status FROM marketing.campaigns WHERE organization_id = $1 AND (name ILIKE '%' || $2 || '%' OR subject ILIKE '%' || $2 || '%' OR number ILIKE '%' || $2 || '%') ORDER BY updated_at DESC LIMIT 6`, [session.organization.id, q]);
  return rows.map((r) => ({ module_key: key, type: 'Kampanye', label: `${r.number} · ${r.name}`, hint: r.status, link: `/marketing/campaigns/${r.id}` }));
}

export function startBackground(intervalMs = Number(process.env.ORVA_CAMPAIGN_INTERVAL_MS) || 60000) {
  setInterval(() => runScheduled().catch((e) => console.error('Marketing scheduler:', e.message)), intervalMs).unref();
}

export { analytics } from './analytics.mjs';
