// ORVA Snippets: code snippets, queries and technical notes.
// Visibility: private (only its author), organization (every member with the
// module), public (anyone with the link /share/snippet/<id>; ?raw=1 = plain text).
// Access: read = view, create = new, update/delete = own snippets (admins: all
// non-private ones).
import { pool } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, isUuid, text, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { audit } from '../../../platform/lib/audit.mjs';
import { sendPublic, messagePage, esc, publicBaseUrl } from '../../../platform/lib/public-page.mjs';

export const key = 'snippets';
const M = key;
const VIS = ['private', 'organization', 'public'];
export const LANGUAGES = ['plaintext', 'javascript', 'typescript', 'python', 'sql', 'bash', 'json', 'yaml', 'html', 'css', 'php', 'java', 'go', 'rust', 'csharp', 'cpp', 'c', 'kotlin', 'swift', 'ruby', 'dart', 'markdown', 'xml', 'dockerfile', 'nginx', 'powershell', 'other'];

const visibleSql = (alias = 'x') => `(${alias}.visibility <> 'private' OR ${alias}.created_by = $2)`;

function body(b) {
  const content = String(b.content ?? '');
  if (!content.trim()) fail(422, 'Isi snippet wajib diisi.');
  if (content.length > 100000) fail(422, 'Isi snippet maksimal 100.000 karakter.');
  const tags = Array.isArray(b.tags) ? b.tags : String(b.tags || '').split(',');
  const clean = [...new Set(tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))];
  if (clean.length > 12 || clean.some((t) => t.length > 30)) fail(422, 'Maksimal 12 tag, masing-masing ≤ 30 karakter.');
  return {
    title: text(b.title, { label: 'Judul', max: 160, required: true }),
    language: oneOf(b.language || 'plaintext', LANGUAGES, 'Bahasa'),
    description: text(b.description, { label: 'Deskripsi', max: 1000 }),
    content, tags: clean,
    visibility: oneOf(b.visibility || 'private', VIS, 'Visibilitas'),
  };
}
const withUrl = (req, r) => ({ ...r, public_url: r.visibility === 'public' ? `${publicBaseUrl(req)}/share/snippet/${r.id}` : null });

async function list(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id, s.user.id]; const where = ['x.organization_id = $1', visibleSql()];
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  if (q) { values.push(q); const p = `$${values.length}`; where.push(`(x.title ILIKE '%' || ${p} || '%' OR x.description ILIKE '%' || ${p} || '%' OR x.content ILIKE '%' || ${p} || '%' OR ${p} = ANY(x.tags))`); }
  const lang = url.searchParams.get('language'); if (lang) { values.push(lang); where.push(`x.language = $${values.length}`); }
  const vis = url.searchParams.get('visibility'); if (vis && VIS.includes(vis)) { values.push(vis); where.push(`x.visibility = $${values.length}`); }
  if (url.searchParams.get('mine') === '1') where.push('x.created_by = $2');
  const cond = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM snippets.snippets x WHERE ${cond}`, values),
    pool.query(`SELECT x.id, x.title, x.language, x.description, x.tags, x.visibility, x.public_views, x.created_by, x.created_at, x.updated_at, length(x.content) AS size, left(x.content, 240) AS preview, u.full_name AS created_by_name
                  FROM snippets.snippets x LEFT JOIN core.users u ON u.id = x.created_by WHERE ${cond} ORDER BY x.updated_at DESC LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows.map((r) => withUrl(req, r)), pagination: pagination(page, limit, Number(count.rows[0].n)) };
}
async function load(s, id) {
  const r = await pool.query(`SELECT x.*, u.full_name AS created_by_name FROM snippets.snippets x LEFT JOIN core.users u ON u.id = x.created_by WHERE x.id = $3 AND x.organization_id = $1 AND ${visibleSql()}`, [s.organization.id, s.user.id, requireUuid(id, 'Snippet')]);
  if (!r.rowCount) fail(404, 'Snippet tidak ditemukan.');
  return r.rows[0];
}
const canEdit = (s, x) => x.created_by === s.user.id || s.isOrgAdmin;
async function get(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const x = await load(s, id);
  return { data: { ...withUrl(req, x), can_edit: canEdit(s, x) } };
}
async function create(req) {
  const s = await requirePermission(req, M, 'create');
  const v = body(await readJson(req, 300000));
  const r = await pool.query(`INSERT INTO snippets.snippets(organization_id, title, language, description, content, tags, visibility, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [s.organization.id, v.title, v.language, v.description, v.content, v.tags, v.visibility, s.user.id]);
  await audit(null, s, { action: 'CREATE', resourceType: 'snippets.snippet', resourceId: r.rows[0].id, summary: `Created snippet ${v.title} (${v.visibility})`, moduleKey: M });
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}
async function update(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const x = await load(s, id);
  if (!canEdit(s, x)) fail(403, 'Hanya pembuat snippet yang dapat mengubahnya.');
  const v = body({ ...x, ...(await readJson(req, 300000)) });
  await pool.query(`UPDATE snippets.snippets SET title=$2, language=$3, description=$4, content=$5, tags=$6, visibility=$7, updated_at=now() WHERE id=$1`, [x.id, v.title, v.language, v.description, v.content, v.tags, v.visibility]);
  await audit(null, s, { action: 'UPDATE', resourceType: 'snippets.snippet', resourceId: x.id, summary: `Updated snippet ${v.title}${v.visibility !== x.visibility ? ` (${v.visibility})` : ''}`, moduleKey: M });
  return { data: { id: x.id } };
}
async function remove(req, url, { id }) {
  const s = await requirePermission(req, M, 'delete');
  const x = await load(s, id);
  if (!canEdit(s, x)) fail(403, 'Hanya pembuat snippet yang dapat menghapusnya.');
  await pool.query(`DELETE FROM snippets.snippets WHERE id = $1`, [x.id]);
  await audit(null, s, { action: 'DELETE', resourceType: 'snippets.snippet', resourceId: x.id, summary: `Deleted snippet ${x.title}`, moduleKey: M });
  return { data: { id: x.id } };
}

const match = createRouter('/api/snippets', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM snippets.snippets LIMIT 1'); return { status: 'ok', module: key }; }],
  ['GET', '/languages', async (req) => { await requirePermission(req, M, 'read'); return { data: LANGUAGES }; }],
  ['GET', '/snippets', list],
  ['POST', '/snippets', create],
  ['GET', '/snippets/:id', get],
  ['PUT', '/snippets/:id', update],
  ['DELETE', '/snippets/:id', remove],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/snippets/')) return false;
  return dispatch(match, req, res, pathname, 'Snippets');
}

// ------------------------------------------------------------- public
export async function handlePublic(req, res, pathname, url) {
  const m = pathname.match(/^\/share\/snippet\/([^/]+)\/?$/);
  if (!m) return false;
  const x = isUuid(m[1]) ? (await pool.query(`UPDATE snippets.snippets SET public_views = public_views + 1 WHERE id = $1 AND visibility = 'public'
                                                RETURNING id, title, language, description, content, tags, updated_at, (SELECT name FROM core.organizations o WHERE o.id = organization_id) AS org`, [m[1]])).rows[0] : null;
  if (!x) { messagePage(res, 404, { title: 'Snippet tidak ditemukan', message: 'Snippet ini tidak ada atau tidak lagi dibagikan secara publik.', tone: 'warn' }); return true; }
  if (url.searchParams.get('raw') === '1') {
    const buf = Buffer.from(x.content);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': buf.length, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    res.end(buf); return true;
  }
  sendPublic(res, 200, {
    title: x.title, wide: true, script: '/assets/js/public/snippet.js',
    body: `<div class="card"><div class="card-head"><div><h3>${esc(x.title)}</h3><p>${esc(x.language)} · ${esc(x.org || '')} · diperbarui ${esc(new Date(x.updated_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }))}</p></div>
      <div class="row"><button class="btn sm" data-copy type="button">Salin</button><a class="btn sm" href="?raw=1">Raw</a></div></div>
      ${x.description ? `<div class="card-body" style="border-bottom:1px solid var(--border)">${esc(x.description)}</div>` : ''}
      <pre class="pub-code" data-code>${esc(x.content)}</pre></div>`,
  });
  return true;
}

export async function summary(s) {
  const r = (await pool.query(`SELECT count(*) AS n, count(*) FILTER (WHERE visibility = 'public') AS pub FROM snippets.snippets WHERE organization_id = $1 AND (visibility <> 'private' OR created_by = $2)`, [s.organization.id, s.user.id])).rows[0];
  return { title: 'Snippets', kpis: [{ key: 'snippets', label: 'Snippet', value: Number(r.n), format: 'number', hint: `${Number(r.pub)} dibagikan publik`, link: '/snippets' }] };
}
export async function search(s, q) {
  const { rows } = await pool.query(`SELECT id, title, language FROM snippets.snippets x WHERE organization_id = $1 AND ${visibleSql()} AND (title ILIKE '%' || $3 || '%' OR $3 = ANY(tags)) ORDER BY updated_at DESC LIMIT 5`, [s.organization.id, s.user.id, q]);
  return rows.map((r) => ({ module_key: M, type: 'Snippet', label: r.title, hint: r.language, link: `/snippets/${r.id}` }));
}
