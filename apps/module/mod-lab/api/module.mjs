// ORVA Lab & Docs: catalog of projects, experiments and documentation
// articles. Published items appear on the public catalog /share/lab/<org slug>
// (article pages /share/lab/<org slug>/<item slug>). Body text supports
// paragraphs, "## " headings, "- " lists and [label](https://…) links.
// Access: read = view, create/update/delete = manage the catalog.
import { pool } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, text, oneOf } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { audit } from '../../../platform/lib/audit.mjs';
import { sendPublic, messagePage, esc } from '../../../platform/lib/public-page.mjs';

export const key = 'lab';
const M = key;
const KINDS = ['project', 'experiment', 'article'];
const STATUSES = ['idea', 'in_progress', 'live', 'archived'];
export const STATUS_LABELS = { idea: 'Ide', in_progress: 'Dalam pengembangan', live: 'Live', archived: 'Arsip' };
const KIND_LABELS = { project: 'Project', experiment: 'Eksperimen', article: 'Dokumentasi' };
const slugify = (v) => String(v || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
const httpUrl = (v, label) => {
  const s = String(v || '').trim(); if (!s) return '';
  try { const u = new URL(s); if (!['http:', 'https:'].includes(u.protocol)) throw 0; return u.href.slice(0, 500); } catch { fail(422, `${label} harus URL http(s) yang valid.`); }
};

function fields(b, cur = {}) {
  const v = { ...cur, ...b };
  const tags = (Array.isArray(v.tags) ? v.tags : String(v.tags || '').split(',')).map((t) => String(t).trim().toLowerCase()).filter(Boolean);
  if (tags.length > 12) fail(422, 'Maksimal 12 tag.');
  const title = text(v.title, { label: 'Judul', max: 160, required: true });
  const slug = slugify(v.slug || title);
  if (!slug) fail(422, 'Slug tidak valid.');
  const body = String(v.body ?? ''); if (body.length > 50000) fail(422, 'Isi maksimal 50.000 karakter.');
  return {
    kind: oneOf(v.kind || 'project', KINDS, 'Jenis'), title, slug,
    category: text(v.category, { label: 'Kategori', max: 80 }), summary: text(v.summary, { label: 'Ringkasan', max: 400 }), body,
    url: httpUrl(v.url, 'Tautan'), repo_url: httpUrl(v.repo_url, 'Repository'),
    status: oneOf(v.status || 'in_progress', STATUSES, 'Status'), tags: [...new Set(tags)], published: v.published === true,
    sort_order: Number.isInteger(Number(v.sort_order)) ? Number(v.sort_order) : 100,
  };
}
async function list(req, url) {
  const s = await requirePermission(req, M, 'read');
  const values = [s.organization.id]; const where = ['organization_id = $1'];
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  if (q) { values.push(q); where.push(`(title ILIKE '%' || $2 || '%' OR summary ILIKE '%' || $2 || '%' OR body ILIKE '%' || $2 || '%' OR $2 = ANY(tags))`); }
  const kind = url.searchParams.get('kind'); if (KINDS.includes(kind)) { values.push(kind); where.push(`kind = $${values.length}`); }
  const { rows } = await pool.query(`SELECT id, kind, title, slug, category, summary, url, repo_url, status, tags, published, sort_order, updated_at, length(body) AS body_length FROM lab.items WHERE ${where.join(' AND ')} ORDER BY sort_order, title`, values);
  const org = (await pool.query(`SELECT slug FROM core.organizations WHERE id = $1`, [s.organization.id])).rows[0];
  return { data: rows, public_path: `/share/lab/${org.slug}` };
}
async function load(s, id) {
  const r = await pool.query(`SELECT * FROM lab.items WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Item'), s.organization.id]);
  if (!r.rowCount) fail(404, 'Item tidak ditemukan.');
  return r.rows[0];
}
async function get(req, url, { id }) { const s = await requirePermission(req, M, 'read'); return { data: await load(s, id) }; }
async function save(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req, 200000);
  const cur = id ? await load(s, id) : {};
  const v = fields(b, id ? cur : {});
  const cols = ['kind', 'title', 'slug', 'category', 'summary', 'body', 'url', 'repo_url', 'status', 'tags', 'published', 'sort_order'];
  try {
    if (id) {
      await pool.query(`UPDATE lab.items SET ${cols.map((c, i) => `${c} = $${i + 3}`).join(', ')}, updated_at = now() WHERE id = $1 AND organization_id = $2`, [id, s.organization.id, ...cols.map((c) => v[c])]);
    } else {
      id = (await pool.query(`INSERT INTO lab.items(organization_id, created_by, ${cols.join(', ')}) VALUES ($1, $2, ${cols.map((c, i) => `$${i + 3}`).join(', ')}) RETURNING id`, [s.organization.id, s.user.id, ...cols.map((c) => v[c])])).rows[0].id;
    }
  } catch (e) { if (e.code === '23505') fail(409, `Slug "${v.slug}" sudah dipakai item lain.`); throw e; }
  await audit(null, s, { action: cur.id ? 'UPDATE' : 'CREATE', resourceType: 'lab.item', resourceId: id, summary: `${cur.id ? 'Updated' : 'Created'} ${v.kind} ${v.title}`, moduleKey: M });
  return cur.id ? { data: { id } } : { status: 201, body: { data: { id } } };
}
async function remove(req, url, { id }) {
  const s = await requirePermission(req, M, 'delete');
  const x = await load(s, id);
  await pool.query(`DELETE FROM lab.items WHERE id = $1`, [x.id]);
  await audit(null, s, { action: 'DELETE', resourceType: 'lab.item', resourceId: x.id, summary: `Deleted ${x.kind} ${x.title}`, moduleKey: M });
  return { data: { id: x.id } };
}

const match = createRouter('/api/lab', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM lab.items LIMIT 1'); return { status: 'ok', module: key }; }],
  ['GET', '/items', list],
  ['POST', '/items', (req, url) => save(req, url, {})],
  ['GET', '/items/:id', get],
  ['PUT', '/items/:id', save],
  ['DELETE', '/items/:id', remove],
]);
export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/lab/')) return false;
  return dispatch(match, req, res, pathname, 'Lab & Docs');
}

// ------------------------------------------------------------- public
/** Render body text: paragraphs, ## headings, - lists, [label](url) links. */
export function renderBody(body) {
  const inline = (s) => esc(s).replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, l, u) => `<a href="${u}" rel="noopener noreferrer" target="_blank">${l}</a>`).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  return String(body || '').replace(/\r\n?/g, '\n').split(/\n{2,}/).map((b) => b.trim()).filter(Boolean).map((b) => {
    const lines = b.split('\n');
    if (/^##\s+/.test(b)) return `<h3 style="margin:18px 0 6px">${inline(b.replace(/^##\s+/, ''))}</h3>`;
    if (lines.every((l) => /^[-*]\s+/.test(l))) return `<ul>${lines.map((l) => `<li>${inline(l.replace(/^[-*]\s+/, ''))}</li>`).join('')}</ul>`;
    return `<p>${lines.map(inline).join('<br>')}</p>`;
  }).join('');
}
export async function handlePublic(req, res, pathname) {
  const m = pathname.match(/^\/share\/lab\/([a-z0-9-]+)(?:\/([a-z0-9-]+))?\/?$/);
  if (!m) return false;
  const org = (await pool.query(`SELECT o.id, o.name FROM core.organizations o JOIN core.organization_modules om ON om.organization_id = o.id AND om.module_key = 'lab' AND om.enabled WHERE o.slug = $1 AND o.status = 'active'`, [m[1]])).rows[0];
  if (!org) { messagePage(res, 404, { title: 'Katalog tidak ditemukan', message: 'Katalog ini tidak tersedia.', tone: 'warn' }); return true; }
  const link = (x) => [x.url ? `<a class="btn sm" href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">Buka</a>` : '', x.repo_url ? `<a class="btn sm ghost" href="${esc(x.repo_url)}" target="_blank" rel="noopener noreferrer">Repository</a>` : ''].join('');
  if (m[2]) {
    const x = (await pool.query(`SELECT * FROM lab.items WHERE organization_id = $1 AND slug = $2 AND published`, [org.id, m[2]])).rows[0];
    if (!x) { messagePage(res, 404, { title: 'Halaman tidak ditemukan', message: 'Item ini tidak ada atau belum dipublikasikan.', tone: 'warn' }); return true; }
    sendPublic(res, 200, { title: x.title, wide: true, robots: 'index', body: `<p class="small"><a href="/share/lab/${esc(m[1])}">← ${esc(org.name)}</a></p><div class="card"><div class="card-head"><div><h3 style="font-size:20px">${esc(x.title)}</h3><p>${esc(KIND_LABELS[x.kind])}${x.category ? ` · ${esc(x.category)}` : ''} · ${esc(STATUS_LABELS[x.status])}</p></div><div class="row">${link(x)}</div></div>
      <div class="card-body" style="line-height:1.7">${x.summary ? `<p><b>${esc(x.summary)}</b></p>` : ''}${renderBody(x.body)}</div></div>` });
    return true;
  }
  const { rows } = await pool.query(`SELECT * FROM lab.items WHERE organization_id = $1 AND published AND status <> 'archived' ORDER BY sort_order, title`, [org.id]);
  const card = (x) => `<div class="card" style="padding:16px 18px;display:flex;flex-direction:column;gap:6px"><span class="small muted">${esc(KIND_LABELS[x.kind])}${x.category ? ` · ${esc(x.category)}` : ''} · ${esc(STATUS_LABELS[x.status])}</span>
    <b style="font-size:15px">${x.body ? `<a href="/share/lab/${esc(m[1])}/${esc(x.slug)}">${esc(x.title)}</a>` : esc(x.title)}</b><span class="muted">${esc(x.summary)}</span><div class="row" style="margin-top:6px">${link(x)}</div></div>`;
  sendPublic(res, 200, { title: `Lab · ${org.name}`, wide: true, robots: 'index', body: `<h1 style="font-size:24px;margin:0 0 4px">Lab & Docs</h1><p class="muted" style="margin:0 0 18px">Project, eksperimen dan dokumentasi dari ${esc(org.name)}.</p>
    ${rows.length ? `<div class="grid g-2">${rows.map(card).join('')}</div>` : '<div class="card pub-card"><p class="muted">Belum ada item yang dipublikasikan.</p></div>'}` });
  return true;
}

export async function summary(s) {
  const r = (await pool.query(`SELECT count(*) AS n, count(*) FILTER (WHERE published) AS pub FROM lab.items WHERE organization_id = $1`, [s.organization.id])).rows[0];
  return { title: 'Lab & Docs', kpis: [{ key: 'lab', label: 'Item Lab & Docs', value: Number(r.n), format: 'number', hint: `${Number(r.pub)} dipublikasikan`, link: '/lab' }] };
}
export async function search(s, q) {
  const { rows } = await pool.query(`SELECT id, title, kind FROM lab.items WHERE organization_id = $1 AND (title ILIKE '%' || $2 || '%' OR summary ILIKE '%' || $2 || '%') ORDER BY sort_order LIMIT 5`, [s.organization.id, q]);
  return rows.map((r) => ({ module_key: M, type: KIND_LABELS[r.kind], label: r.title, link: `/lab/${r.id}` }));
}
