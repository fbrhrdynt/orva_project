// Company profile & branding, managed by each organization's admins:
// display name, legal identity, contact data, bank accounts and document
// footer (stored in core.organizations.profile) and the company logo.
import { pool } from '../lib/db.mjs';
import { createRouter, dispatch, fail, readJson, text } from '../lib/http.mjs';
import { requireSession } from '../lib/session.mjs';
import { audit } from '../lib/audit.mjs';
import { retryEmail, smtpServers, isEmail } from '../lib/mailer.mjs';

const MAX_LOGO = 512 * 1024;
export const PROFILE_FIELDS = {
  legal_name: 200, tax_id: 40, address: 500, city: 120, postal_code: 12, phone: 40, email: 254, website: 200,
  bank_accounts: 1000, document_footer: 1000, signatory_name: 120, signatory_title: 120,
};

/** Logo URL (versioned for caching) or null. */
export async function logoUrl(orgId, db = pool) {
  const { rows } = await db.query(`SELECT version FROM core.organization_logos WHERE organization_id = $1`, [orgId]);
  return rows.length ? `/api/company/logo?v=${rows[0].version}` : null;
}

function requireAdmin(s) {
  if (!s.isOrgAdmin) fail(403, 'Hanya administrator organisasi yang dapat mengubah profil perusahaan.');
}

async function getCompany(req) {
  const s = await requireSession(req);
  const { rows } = await pool.query(`SELECT id, name, slug, profile FROM core.organizations WHERE id = $1`, [s.organization.id]);
  return { data: { ...rows[0], profile: rows[0].profile || {}, logo_url: await logoUrl(s.organization.id), can_edit: s.isOrgAdmin } };
}

async function saveCompany(req) {
  const s = await requireSession(req);
  requireAdmin(s);
  const b = await readJson(req);
  const name = text(b.name, { label: 'Nama perusahaan', max: 160, required: true });
  const current = (await pool.query(`SELECT profile FROM core.organizations WHERE id = $1`, [s.organization.id])).rows[0].profile || {};
  const profile = { ...current };
  const p = b.profile || {};
  for (const [k, max] of Object.entries(PROFILE_FIELDS)) if (p[k] !== undefined) profile[k] = text(p[k], { label: k, max });
  if (profile.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email)) fail(422, 'Email perusahaan tidak valid.');
  if (profile.website && !/^(https?:\/\/)?[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(profile.website)) fail(422, 'Website tidak valid.');
  await pool.query(`UPDATE core.organizations SET name = $2, profile = $3::jsonb, updated_at = now() WHERE id = $1`, [s.organization.id, name, JSON.stringify(profile)]);
  await audit(null, s, { action: 'UPDATE', resourceType: 'organization.profile', resourceId: s.organization.id, summary: 'Updated company profile' });
  return { data: { ok: true } };
}

function sniff(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

async function uploadLogo(req) {
  const s = await requireSession(req);
  requireAdmin(s);
  const b = await readJson(req, 800 * 1024);
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(b.data_url || ''));
  if (!m) fail(422, 'Logo harus berupa gambar PNG, JPG atau WebP.');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > MAX_LOGO) fail(422, 'Ukuran logo maksimal 512 KB.');
  const type = sniff(buf);
  if (!type) fail(422, 'Isi file bukan gambar PNG, JPG atau WebP yang valid.');
  await pool.query(
    `INSERT INTO core.organization_logos(organization_id, content_type, data, updated_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (organization_id) DO UPDATE SET content_type = EXCLUDED.content_type, data = EXCLUDED.data, version = core.organization_logos.version + 1, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [s.organization.id, type, buf, s.user.id]);
  await audit(null, s, { action: 'UPDATE', resourceType: 'organization.logo', resourceId: s.organization.id, summary: 'Uploaded company logo' });
  return { data: { logo_url: await logoUrl(s.organization.id) } };
}

async function deleteLogo(req) {
  const s = await requireSession(req);
  requireAdmin(s);
  await pool.query(`DELETE FROM core.organization_logos WHERE organization_id = $1`, [s.organization.id]);
  await audit(null, s, { action: 'DELETE', resourceType: 'organization.logo', resourceId: s.organization.id, summary: 'Removed company logo' });
  return { data: { ok: true } };
}

async function serveLogo(req, url, params, res) {
  const s = await requireSession(req);
  const { rows } = await pool.query(`SELECT content_type, data, version FROM core.organization_logos WHERE organization_id = $1`, [s.organization.id]);
  if (!rows.length) fail(404, 'Logo belum diatur.');
  res.writeHead(200, {
    'Content-Type': rows[0].content_type, 'Content-Length': rows[0].data.length, 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=86400', 'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  res.end(rows[0].data);
}

async function emailLog(req, url) {
  const s = await requireSession(req);
  requireAdmin(s);
  const status = url.searchParams.get('status');
  const values = [s.organization.id]; let extra = '';
  if (status) { values.push(status); extra = `AND e.status = $2`; }
  const [rows, servers] = await Promise.all([
    pool.query(`SELECT e.id, e.module_key, e.reference_type, e.reference_id, e.to_emails, e.subject, e.status, e.attempts, e.last_error, e.sent_at, e.created_at, e.next_attempt_at, u.full_name AS created_by_name, sv.description AS server_name
                  FROM core.email_outbox e LEFT JOIN core.users u ON u.id = e.created_by LEFT JOIN core.smtp_servers sv ON sv.id = e.smtp_server_id
                 WHERE e.organization_id = $1 ${extra} ORDER BY e.created_at DESC LIMIT 200`, values),
    smtpServers(s.organization.id),
  ]);
  return { data: rows.rows, servers: servers.map((x) => ({ id: x.id, description: x.description, host: x.host, port: x.port, encryption: x.encryption, from_email: x.from_email, priority: x.priority, ready: isEmail(x.from_email), last_test_status: x.last_test_status })) };
}
async function retry(req, url, { id }) {
  const s = await requireSession(req);
  requireAdmin(s);
  if (!(await retryEmail(s.organization.id, id))) fail(409, 'Email ini tidak dalam status gagal/antri ulang.');
  return { data: { ok: true } };
}

const match = createRouter('/api/company', [
  ['GET', '', getCompany],
  ['PUT', '', saveCompany],
  ['GET', '/logo', serveLogo],
  ['PUT', '/logo', uploadLogo],
  ['DELETE', '/logo', deleteLogo],
  ['GET', '/emails', emailLog],
  ['POST', '/emails/:id/retry', retry],
]);

export function handleCompanyApi(req, res, pathname) {
  if (pathname !== '/api/company' && !pathname.startsWith('/api/company/')) return false;
  return dispatch(match, req, res, pathname, 'Company');
}
