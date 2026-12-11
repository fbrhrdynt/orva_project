// ORVA Document Verification: upload a PDF, place a QR code that opens the
// public verification page /v/<id>, preview, then issue. Anyone scanning the
// QR sees the status (valid / revoked / expired), issuer, dates and the
// SHA-256 of the issued file, and can check a file against it in the browser
// (the file never leaves their device).
// Documents imported from verify.febro.id keep their id, so their printed QR
// codes keep working once verify.febro.id/v/* redirects here.
//
// Upload: POST /documents?title=…&name=… with the PDF as the request body (max 15 MB).
// Access: read = list/view/download, create/update = upload, place QR, edit
// drafts; actions verification.documents.issue / .revoke guard issuing and
// revoking (both also need update); delete = delete drafts.
import { createHash } from 'node:crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { pool, tx } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, isUuid, text, dateValue, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { audit, nextNumber } from '../../../platform/lib/audit.mjs';
import { renderQr, sendBinary } from '../../../platform/lib/qr.mjs';
import { sendPublic, messagePage, esc, publicBaseUrl } from '../../../platform/lib/public-page.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';

export const key = 'verification';
const M = key;
const MAX_FILE = 15 * 1024 * 1024;
const sha = (b) => createHash('sha256').update(b).digest('hex');
const verifyUrl = (req, id) => `${publicBaseUrl(req)}/v/${id}`;
const LIST_COLS = `d.id, d.number, d.title, d.notes, d.original_name, d.page_count, d.page_sizes, d.source_sha256, d.output_sha256, d.status, d.stamp, to_char(d.valid_until, 'YYYY-MM-DD') AS valid_until,
  d.issuer_name, d.issuer_email, d.issued_at, d.revoked_at, d.revoke_reason, d.views, d.last_viewed_at, d.source_system, d.created_at, d.updated_at`;
const stateOf = (d) => (d.status === 'valid' && d.valid_until && d.valid_until < todayIso() ? 'expired' : d.status);

async function readRaw(req, limit) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > limit) fail(413, 'Ukuran PDF maksimal 15 MB.'); chunks.push(c); }
  if (!size) fail(422, 'File PDF kosong.');
  return Buffer.concat(chunks);
}
async function pdfMeta(buf) {
  let pdf;
  try { pdf = await PDFDocument.load(buf, { updateMetadata: false }); } catch (e) { fail(422, /encrypt/i.test(e.message) ? 'PDF terkunci password. Buka kuncinya dulu.' : 'File bukan PDF yang valid.'); }
  const pages = pdf.getPages().map((p) => ({ w: Math.round(p.getWidth()), h: Math.round(p.getHeight()), r: ((p.getRotation().angle % 360) + 360) % 360 }));
  if (!pages.length || pages.length > 500) fail(422, 'PDF harus 1–500 halaman.');
  return { pdf, pages };
}
/** Validate a QR placement: page (0-based), x/y = top-left corner as a fraction of the page, size = fraction of page width. */
function placement(b, pages) {
  const p = { page: Number(b.page ?? 0), x: Number(b.x), y: Number(b.y), size: Number(b.size ?? 0.16), caption: b.caption !== false };
  if (!Number.isInteger(p.page) || p.page < 0 || p.page >= pages.length) fail(422, 'Halaman QR tidak valid.');
  if (![p.x, p.y, p.size].every(Number.isFinite) || p.size < 0.06 || p.size > 0.4) fail(422, 'Ukuran QR 6–40% lebar halaman.');
  const pg = pages[p.page]; const hFrac = (p.size * pg.w + (p.caption ? 12 : 0)) / pg.h;
  if (p.x < 0 || p.y < 0 || p.x + p.size > 1.0001 || p.y + hFrac > 1.0001) fail(422, 'QR melewati batas halaman. Geser ke dalam halaman.');
  if (pg.r !== 0) fail(422, 'Halaman yang diputar belum didukung. Simpan ulang PDF tanpa rotasi halaman.');
  return p;
}
export async function stampPdf(source, { url, number, stamp }) {
  const { pdf } = await pdfMeta(source);
  const png = (await renderQr({ text: url, format: 'png', size: 720, level: 'H', margin: 1, dark: '#1a2334', light: '#ffffff' })).buffer;
  const img = await pdf.embedPng(png);
  const page = pdf.getPages()[stamp.page]; const w = page.getWidth(); const h = page.getHeight();
  const q = stamp.size * w; const x = stamp.x * w; const top = h - stamp.y * h;
  page.drawImage(img, { x, y: top - q, width: q, height: q });
  if (stamp.caption) {
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const label = `Verifikasi: ${number}`; let fs = Math.max(5, Math.min(8, q / 12));
    while (fs > 4 && font.widthOfTextAtSize(label, fs) > q + 40) fs -= 0.5;
    const tw = font.widthOfTextAtSize(label, fs);
    page.drawText(label, { x: x + (q - tw) / 2, y: top - q - fs - 2, size: fs, font, color: rgb(0.1, 0.14, 0.2) });
  }
  pdf.setProducer('ORVA Document Verification'); pdf.setSubject(`Verification ${number}`); pdf.setKeywords([`orva-verification:${number}`]);
  return Buffer.from(await pdf.save({ useObjectStreams: false }));
}

// ------------------------------------------------------------------ CRUD
async function list(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id]; const where = ['d.organization_id = $1'];
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  if (q) { values.push(q); where.push(`(d.title ILIKE '%' || $${values.length} || '%' OR d.number ILIKE '%' || $${values.length} || '%' OR d.original_name ILIKE '%' || $${values.length} || '%')`); }
  const st = url.searchParams.get('status');
  if (st === 'expired') where.push(`d.status = 'valid' AND d.valid_until < (now() AT TIME ZONE 'Asia/Jakarta')::date`);
  else if (['draft', 'valid', 'revoked'].includes(st)) { values.push(st); where.push(`d.status = $${values.length}`); }
  const cond = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM verification.documents d WHERE ${cond}`, values),
    pool.query(`SELECT ${LIST_COLS} FROM verification.documents d WHERE ${cond} ORDER BY d.created_at DESC LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows.map((d) => ({ ...d, state: stateOf(d), verify_url: verifyUrl(req, d.id) })), pagination: pagination(page, limit, Number(count.rows[0].n)) };
}
async function load(s, id, db = pool, cols = LIST_COLS) {
  const d = (await db.query(`SELECT ${cols} FROM verification.documents d WHERE d.id = $1 AND d.organization_id = $2`, [requireUuid(id, 'Dokumen'), s.organization.id])).rows[0];
  if (!d) fail(404, 'Dokumen tidak ditemukan.');
  return d;
}
async function get(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const d = await load(s, id);
  const checks = (await pool.query(`SELECT kind, count(*) AS n, max(checked_at) AS last FROM verification.checks WHERE document_id = $1 GROUP BY kind`, [d.id])).rows;
  return { data: { ...d, state: stateOf(d), verify_url: verifyUrl(req, d.id), checks: Object.fromEntries(checks.map((c) => [c.kind, { count: Number(c.n), last: c.last }])) } };
}
async function upload(req, url) {
  const s = await requirePermission(req, M, 'create');
  const title = text(url.searchParams.get('title'), { label: 'Judul dokumen', max: 200, required: true });
  const name = text(url.searchParams.get('name') || 'dokumen.pdf', { label: 'Nama file', max: 255 }) || 'dokumen.pdf';
  const buf = await readRaw(req, MAX_FILE);
  const { pages } = await pdfMeta(buf);
  const id = await tx(async (client) => {
    const number = await nextNumber(client, s.organization.id, 'verification.document', { prefix: 'VRF' });
    const r = await client.query(`INSERT INTO verification.documents(organization_id, number, title, original_name, page_count, page_sizes, source, source_sha256, stamp, created_by)
                                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [s.organization.id, number, title, name, pages.length, JSON.stringify(pages), buf, sha(buf), JSON.stringify({ page: 0, x: 0.78, y: 0.82, size: 0.16, caption: true }), s.user.id]);
    await audit(client, s, { action: 'CREATE', resourceType: 'verification.document', resourceId: r.rows[0].id, summary: `Uploaded ${number} ${title}`, moduleKey: M });
    return r.rows[0].id;
  });
  return { status: 201, body: { data: { id } } };
}
async function updateDraft(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const d = await load(s, id, client, `${LIST_COLS}`);
    if (d.status !== 'draft') fail(409, 'Hanya draft yang dapat diubah. Dokumen terbit bersifat tetap.');
    const title = b.title !== undefined ? text(b.title, { label: 'Judul dokumen', max: 200, required: true }) : d.title;
    const notes = b.notes !== undefined ? text(b.notes, { label: 'Catatan', max: 1000 }) : d.notes;
    const until = b.valid_until !== undefined ? dateValue(b.valid_until, { label: 'Berlaku sampai' }) : d.valid_until;
    const stamp = b.stamp ? placement(b.stamp, d.page_sizes) : d.stamp;
    await client.query(`UPDATE verification.documents SET title=$2, notes=$3, valid_until=$4, stamp=$5, updated_at=now() WHERE id=$1`, [d.id, title, notes, until || null, JSON.stringify(stamp)]);
    return { data: { id: d.id } };
  });
}
async function preview(req, url, { id }, res) {
  const s = await requirePermission(req, M, 'read');
  const d = await load(s, id, pool, `${LIST_COLS}, d.source`);
  const stamp = url.searchParams.has('x') ? placement(Object.fromEntries(url.searchParams), d.page_sizes) : placement(d.stamp, d.page_sizes);
  if (url.searchParams.has('caption')) stamp.caption = url.searchParams.get('caption') !== '0';
  const out = await stampPdf(d.source, { url: verifyUrl(req, d.id), number: d.number, stamp });
  sendBinary(res, { buffer: out, mime: 'application/pdf', filename: `pratinjau-${d.number.replace(/\//g, '-')}.pdf`, inline: true });
}
async function issue(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const d = await load(s, id, client, `${LIST_COLS}, d.source`);
    if (d.status !== 'draft') fail(409, 'Dokumen sudah diterbitkan atau dicabut.');
    const stamp = placement(b.stamp || d.stamp, d.page_sizes);
    const issuer = text(b.issuer_name || s.user.full_name, { label: 'Nama penerbit', max: 160, required: true });
    const out = await stampPdf(d.source, { url: verifyUrl(req, d.id), number: d.number, stamp });
    await client.query(`UPDATE verification.documents SET status='valid', stamp=$2, output=$3, output_sha256=$4, issuer_name=$5, issuer_email=$6, issued_by=$7, issued_at=now(), updated_at=now() WHERE id=$1`,
      [d.id, JSON.stringify(stamp), out, sha(out), issuer, s.user.email, s.user.id]);
    await audit(client, s, { action: 'APPROVE', resourceType: 'verification.document', resourceId: d.id, summary: `Issued ${d.number} ${d.title}`, moduleKey: M });
    return { data: { id: d.id, output_sha256: sha(out) } };
  });
}
async function revoke(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  const reason = text(b.reason, { label: 'Alasan pencabutan', max: 500, required: true });
  const d = await load(s, id);
  if (d.status !== 'valid') fail(409, 'Hanya dokumen yang berlaku yang dapat dicabut.');
  await pool.query(`UPDATE verification.documents SET status='revoked', revoked_at=now(), revoke_reason=$2, updated_at=now() WHERE id=$1`, [d.id, reason]);
  await audit(null, s, { action: 'UPDATE', resourceType: 'verification.document', resourceId: d.id, summary: `Revoked ${d.number}: ${reason}`, moduleKey: M });
  return { data: { id: d.id } };
}
async function file(req, url, { id, kind }, res) {
  const s = await requirePermission(req, M, 'read');
  if (!['source', 'output'].includes(kind)) fail(404, 'File tidak ditemukan.');
  const d = await load(s, id, pool, `d.number, d.original_name, d.${kind} AS data`);
  if (!d.data) fail(404, 'File terbit belum tersedia.');
  const name = kind === 'output' ? `${d.number.replace(/\//g, '-')}-terverifikasi.pdf` : d.original_name;
  sendBinary(res, { buffer: d.data, mime: 'application/pdf', filename: name, inline: url.searchParams.get('download') !== '1' });
}
async function remove(req, url, { id }) {
  const s = await requirePermission(req, M, 'delete');
  const d = await load(s, id);
  if (d.status !== 'draft') fail(409, 'Dokumen terbit tidak dapat dihapus; cabut dokumen bila tidak berlaku lagi.');
  await pool.query(`DELETE FROM verification.documents WHERE id = $1`, [d.id]);
  await audit(null, s, { action: 'DELETE', resourceType: 'verification.document', resourceId: d.id, summary: `Deleted draft ${d.number}`, moduleKey: M });
  return { data: { id: d.id } };
}
async function overview(req) {
  const s = await requirePermission(req, M, 'read');
  const r = (await pool.query(`SELECT count(*) FILTER (WHERE status='draft') AS draft, count(*) FILTER (WHERE status='valid' AND (valid_until IS NULL OR valid_until >= (now() AT TIME ZONE 'Asia/Jakarta')::date)) AS valid,
                                      count(*) FILTER (WHERE status='revoked') AS revoked, count(*) FILTER (WHERE status='valid' AND valid_until < (now() AT TIME ZONE 'Asia/Jakarta')::date) AS expired, COALESCE(sum(views),0) AS views
                                 FROM verification.documents WHERE organization_id = $1`, [s.organization.id])).rows[0];
  return { data: Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v)])) };
}

const match = createRouter('/api/verification', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM verification.documents LIMIT 1'); return { status: 'ok', module: key }; }],
  ['GET', '/overview', overview],
  ['GET', '/documents', list],
  ['POST', '/documents', upload],
  ['GET', '/documents/:id', get],
  ['PATCH', '/documents/:id', updateDraft],
  ['DELETE', '/documents/:id', remove],
  ['GET', '/documents/:id/preview', preview],
  ['GET', '/documents/:id/files/:kind', file],
  ['GET', '/documents/:id/qr', async (req, url, { id }, res) => { const s = await requirePermission(req, M, 'read'); const d = await load(s, id); const out = await renderQr({ text: verifyUrl(req, d.id), format: url.searchParams.get('format') === 'svg' ? 'svg' : 'png', size: 512, level: 'H', margin: 2 }); sendBinary(res, { ...out, filename: url.searchParams.get('download') === '1' ? `qr-${d.number.replace(/\//g, '-')}.${out.ext}` : null, inline: false }); }],
  ['POST', '/documents/:id/issue', issue],
  ['POST', '/documents/:id/revoke', revoke],
]);

export function handleApi(req, res, pathname) {
  if (pathname.startsWith('/api/verification/public/')) return publicApi(req, res, pathname);
  if (!pathname.startsWith('/api/verification/')) return false;
  return dispatch(match, req, res, pathname, 'Document Verification');
}

// ------------------------------------------------------------- public
const fmtDate = (d) => (d ? new Date(d).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' WIB' : '—');
async function publicDoc(id) {
  if (!isUuid(id)) return null;
  return (await pool.query(`SELECT d.id, d.number, d.title, d.status, to_char(d.valid_until, 'YYYY-MM-DD') AS valid_until, d.issuer_name, d.issued_at, d.revoked_at, d.revoke_reason, d.output_sha256, o.name AS organization
                               FROM verification.documents d JOIN core.organizations o ON o.id = d.organization_id WHERE d.id = $1 AND d.status <> 'draft'`, [id])).rows[0] || null;
}
// POST /api/verification/public/:id/check { sha256 } → match / mismatch (counts the check). No session.
async function publicApi(req, res, pathname) {
  const m = pathname.match(/^\/api\/verification\/public\/([^/]+)\/check$/);
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  if (!m || req.method !== 'POST') { send(404, { error: 'Endpoint tidak ditemukan.' }); return true; }
  try {
    const b = await readJson(req, 2000);
    const d = await publicDoc(m[1]);
    if (!d) { send(404, { error: 'Dokumen tidak ditemukan.' }); return true; }
    const hash = String(b.sha256 || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) { send(422, { error: 'Hash tidak valid.' }); return true; }
    const ok = hash === d.output_sha256;
    await pool.query(`INSERT INTO verification.checks(document_id, kind) VALUES ($1, $2)`, [d.id, ok ? 'match' : 'mismatch']);
    send(200, { match: ok });
  } catch (e) { send(e.status || 500, { error: e.status ? e.message : 'Terjadi kesalahan.' }); }
  return true;
}
export async function handlePublic(req, res, pathname) {
  const m = pathname.match(/^\/v\/([^/]+)\/?$/);
  if (!m) return false;
  const d = await publicDoc(m[1]);
  if (!d) { messagePage(res, 404, { title: 'Dokumen tidak terdaftar', message: 'Nomor verifikasi ini tidak ditemukan di registri ORVA. Dokumen tersebut tidak dapat dipastikan keasliannya.', tone: 'bad' }); return true; }
  await pool.query(`UPDATE verification.documents SET views = views + 1, last_viewed_at = now() WHERE id = $1`, [d.id]);
  await pool.query(`INSERT INTO verification.checks(document_id, kind) VALUES ($1, 'view')`, [d.id]);
  const st = stateOf(d);
  const head = { valid: ['good', 'Dokumen terverifikasi', 'Dokumen ini diterbitkan dan tercatat di registri ORVA.'], revoked: ['bad', 'Dokumen telah dicabut', 'Penerbit telah mencabut dokumen ini; dokumen tidak berlaku lagi.'], expired: ['warn', 'Masa berlaku telah habis', 'Dokumen ini tercatat, tetapi masa berlakunya sudah berakhir.'] }[st];
  sendPublic(res, 200, {
    title: `Verifikasi ${d.number}`, script: '/assets/js/public/verify.js',
    body: `<div class="card pub-card" data-doc="${esc(d.id)}" data-hash="${esc(d.output_sha256 || '')}"><div class="pub-icon ${head[0]}"></div><h1>${esc(head[1])}</h1><p class="muted">${esc(head[2])}</p>
      <dl class="pub-kv"><dt>Nomor dokumen</dt><dd>${esc(d.number)}</dd><dt>Judul</dt><dd>${esc(d.title)}</dd><dt>Penerbit</dt><dd>${esc(d.organization)}${d.issuer_name ? ` · ${esc(d.issuer_name)}` : ''}</dd>
      <dt>Diterbitkan</dt><dd>${esc(fmtDate(d.issued_at))}</dd>${d.valid_until ? `<dt>Berlaku sampai</dt><dd>${esc(new Date(d.valid_until + 'T00:00:00').toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' }))}</dd>` : ''}
      ${d.revoked_at ? `<dt>Dicabut</dt><dd>${esc(fmtDate(d.revoked_at))}${d.revoke_reason ? ` — ${esc(d.revoke_reason)}` : ''}</dd>` : ''}<dt>SHA-256 file</dt><dd><code>${esc(d.output_sha256 || '—')}</code></dd></dl>
      ${d.output_sha256 ? `<label class="pub-drop" data-drop><input type="file" accept="application/pdf,.pdf" hidden data-file><b>Cek file PDF Anda</b><br><span class="small">Pilih atau seret file ke sini. File diperiksa di perangkat Anda dan tidak diunggah.</span></label><div class="pub-result" data-result></div>` : ''}</div>`,
  });
  return true;
}

/** Contract: status of an issued document of an organization (public API). */
export async function publicStatus(id, organizationId) {
  if (!isUuid(id)) return null;
  const d = (await pool.query(`SELECT d.id, d.number, d.title, d.status, to_char(d.valid_until, 'YYYY-MM-DD') AS valid_until, d.issuer_name, d.issued_at, d.revoked_at, d.output_sha256
                                 FROM verification.documents d WHERE d.id = $1 AND d.organization_id = $2 AND d.status <> 'draft'`, [id, organizationId])).rows[0];
  if (!d) return null;
  return { id: d.id, number: d.number, title: d.title, status: stateOf(d), issuer: d.issuer_name, issued_at: d.issued_at, valid_until: d.valid_until, revoked_at: d.revoked_at, sha256: d.output_sha256 };
}

export async function summary(s) {
  const r = (await pool.query(`SELECT count(*) FILTER (WHERE status='valid') AS valid, count(*) FILTER (WHERE status='draft') AS draft FROM verification.documents WHERE organization_id = $1`, [s.organization.id])).rows[0];
  return { title: 'Document Verification', kpis: [{ key: 'verified', label: 'Dokumen terverifikasi', value: Number(r.valid), format: 'number', hint: Number(r.draft) ? `${Number(r.draft)} draft belum terbit` : 'diterbitkan dengan QR', link: '/verification' }] };
}
export async function search(s, q) {
  const { rows } = await pool.query(`SELECT id, number, title FROM verification.documents WHERE organization_id = $1 AND (title ILIKE '%' || $2 || '%' OR number ILIKE '%' || $2 || '%') ORDER BY created_at DESC LIMIT 5`, [s.organization.id, q]);
  return rows.map((r) => ({ module_key: M, type: 'Verifikasi', label: `${r.number} · ${r.title}`, link: `/verification/${r.id}` }));
}
