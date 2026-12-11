// ORVA Utilities: QR generator (rendering + saved QR library) and PDF tools.
// The text & data tools (JSON, Base64, hashes, UUID, password, JWT, …) run in
// the browser and send nothing to the server.
//
// PDF tools take JSON { operation, files:[{ name, type, data: base64 }], … }
// (max 25 MB in total) and answer with the resulting PDF. Uploaded files are
// processed in memory only and never stored or logged.
// Access: read = generate QR / use the tools; create/update/delete = the
// saved QR library.
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import { pool } from '../../../platform/lib/db.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, text, oneOf } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { audit } from '../../../platform/lib/audit.mjs';
import { qrOptions, renderQr, sendBinary } from '../../../platform/lib/qr.mjs';

export const key = 'utilities';
const M = key;
const KINDS = ['url', 'text', 'wifi', 'vcard', 'email', 'phone', 'whatsapp'];
const MAX_PDF_BODY = 25 * 1024 * 1024;

// ------------------------------------------------------------------- QR
async function qrImage(req, url, params, res) {
  await requirePermission(req, M, 'read');
  const o = qrOptions(url.searchParams);
  const out = await renderQr(o);
  sendBinary(res, { ...out, filename: url.searchParams.get('download') === '1' ? `qr-orva.${out.ext}` : null, inline: false });
}

function qrBody(b) {
  const o = qrOptions({ ...(b.options || {}), text: b.content, format: 'png' });
  return {
    name: text(b.name, { label: 'Nama QR', max: 120, required: true }),
    kind: oneOf(b.kind || 'text', KINDS, 'Jenis QR'),
    fields: b.fields && typeof b.fields === 'object' && !Array.isArray(b.fields) ? b.fields : {},
    content: o.text,
    options: { size: o.size, dark: o.dark, light: o.light, level: o.level, margin: o.margin },
  };
}
async function listQr(req, url) {
  const s = await requirePermission(req, M, 'read');
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  const { rows } = await pool.query(
    `SELECT q.*, u.full_name AS created_by_name FROM utilities.qr_codes q LEFT JOIN core.users u ON u.id = q.created_by
      WHERE q.organization_id = $1 AND ($2 = '' OR q.name ILIKE '%' || $2 || '%' OR q.content ILIKE '%' || $2 || '%')
      ORDER BY q.updated_at DESC LIMIT 200`, [s.organization.id, q]);
  return { data: rows };
}
async function saveQr(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const v = qrBody(await readJson(req));
  if (id) {
    const r = await pool.query(`UPDATE utilities.qr_codes SET name=$3, kind=$4, fields=$5, content=$6, options=$7, updated_at=now() WHERE id=$1 AND organization_id=$2 RETURNING id`,
      [requireUuid(id, 'QR'), s.organization.id, v.name, v.kind, v.fields, v.content, v.options]);
    if (!r.rowCount) fail(404, 'QR tidak ditemukan.');
    await audit(null, s, { action: 'UPDATE', resourceType: 'utilities.qr_code', resourceId: id, summary: `Updated QR ${v.name}`, moduleKey: M });
    return { data: { id } };
  }
  const r = await pool.query(`INSERT INTO utilities.qr_codes(organization_id, name, kind, fields, content, options, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [s.organization.id, v.name, v.kind, v.fields, v.content, v.options, s.user.id]);
  await audit(null, s, { action: 'CREATE', resourceType: 'utilities.qr_code', resourceId: r.rows[0].id, summary: `Saved QR ${v.name}`, moduleKey: M });
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}
async function deleteQr(req, url, { id }) {
  const s = await requirePermission(req, M, 'delete');
  const r = await pool.query(`DELETE FROM utilities.qr_codes WHERE id=$1 AND organization_id=$2 RETURNING name`, [requireUuid(id, 'QR'), s.organization.id]);
  if (!r.rowCount) fail(404, 'QR tidak ditemukan.');
  await audit(null, s, { action: 'DELETE', resourceType: 'utilities.qr_code', resourceId: id, summary: `Deleted QR ${r.rows[0].name}`, moduleKey: M });
  return { data: { id } };
}

// ------------------------------------------------------------- PDF tools
const decode = (f) => {
  if (!f || typeof f.data !== 'string') fail(422, 'File tidak valid.');
  return Buffer.from(f.data, 'base64');
};
async function loadPdf(buf, name) {
  try { return await PDFDocument.load(buf, { ignoreEncryption: false, updateMetadata: false }); }
  catch (e) { fail(422, /encrypt/i.test(e.message) ? `${name} terkunci password; buka kuncinya dulu.` : `${name} bukan PDF yang valid.`); }
}
/** "1-3,5,8-" → zero-based page indexes for a document of n pages. */
export function parsePages(spec, n) {
  const s = String(spec || '').replace(/\s+/g, '');
  if (!s) return [...Array(n).keys()];
  const out = [];
  for (const part of s.split(',')) {
    const m = part.match(/^(\d+)?(-)?(\d+)?$/);
    if (!m || (!m[1] && !m[3])) fail(422, `Format halaman "${part}" tidak valid. Contoh: 1-3,5,8-`);
    const a = m[1] ? Number(m[1]) : 1; const b = m[2] ? (m[3] ? Number(m[3]) : n) : a;
    if (a < 1 || b > n || a > b) fail(422, `Halaman ${part} di luar jangkauan (1–${n}).`);
    for (let i = a; i <= b; i++) out.push(i - 1);
  }
  if (out.length > 2000) fail(422, 'Terlalu banyak halaman.');
  return out;
}
function wrapLines(txt, font, size, width) {
  const lines = [];
  for (const para of String(txt).replace(/\r/g, '').replace(/\t/g, '    ').split('\n')) {
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      const next = line + word;
      if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
      if (line.trim()) lines.push(line.trimEnd());
      line = word.trimStart();
      while (font.widthOfTextAtSize(line, size) > width) { let cut = line.length; while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > width) cut--; lines.push(line.slice(0, cut)); line = line.slice(cut); }
    }
    lines.push(line.trimEnd());
  }
  return lines;
}
// Standard PDF fonts only cover WinAnsi; replace what they cannot draw.
const winAnsi = (s) => String(s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/[^\x09\x0a\x0d\x20-\x7e\xa0-\xff]/g, '?');

export async function runPdfTool(b) {
  const op = oneOf(b.operation, ['merge', 'extract', 'rotate', 'images', 'text'], 'Operasi');
  const files = Array.isArray(b.files) ? b.files : [];
  if (op !== 'text' && !files.length) fail(422, 'Pilih file terlebih dahulu.');
  if (files.length > 20) fail(422, 'Maksimal 20 file sekaligus.');
  const out = await PDFDocument.create();
  out.setProducer('ORVA PDF Tools'); out.setCreator('ORVA');
  let name = 'orva.pdf';
  if (op === 'merge') {
    if (files.length < 2) fail(422, 'Pilih minimal dua PDF untuk digabung.');
    for (const f of files) { const src = await loadPdf(decode(f), f.name || 'File'); for (const p of await out.copyPages(src, src.getPageIndices())) out.addPage(p); }
    name = 'gabungan.pdf';
  } else if (op === 'extract' || op === 'rotate') {
    if (files.length !== 1) fail(422, 'Pilih satu PDF.');
    const src = await loadPdf(decode(files[0]), files[0].name || 'File');
    const picked = parsePages(b.pages, src.getPageCount());
    if (op === 'extract') {
      for (const p of await out.copyPages(src, picked)) out.addPage(p);
      name = 'halaman-terpilih.pdf';
    } else {
      const angle = Number(b.angle);
      if (![90, 180, 270].includes(angle)) fail(422, 'Sudut putar 90, 180 atau 270 derajat.');
      const set = new Set(picked);
      for (const [i, p] of (await out.copyPages(src, src.getPageIndices())).entries()) {
        if (set.has(i)) p.setRotation(degrees((p.getRotation().angle + angle) % 360));
        out.addPage(p);
      }
      name = 'diputar.pdf';
    }
  } else if (op === 'images') {
    const fit = b.fit === 'image' ? 'image' : 'a4';
    for (const f of files) {
      const buf = decode(f); let img;
      try { img = buf[0] === 0x89 ? await out.embedPng(buf) : await out.embedJpg(buf); } catch { fail(422, `${f.name || 'Gambar'} harus PNG atau JPEG.`); }
      if (fit === 'image') { const p = out.addPage([img.width, img.height]); p.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height }); continue; }
      const landscape = img.width > img.height;
      const [W, H] = landscape ? [841.89, 595.28] : [595.28, 841.89];
      const margin = 28; const scale = Math.min((W - margin * 2) / img.width, (H - margin * 2) / img.height, 1);
      const w = img.width * scale; const h = img.height * scale;
      out.addPage([W, H]).drawImage(img, { x: (W - w) / 2, y: (H - h) / 2, width: w, height: h });
    }
    name = 'gambar.pdf';
  } else {
    const content = String(b.text ?? '');
    if (!content.trim()) fail(422, 'Isi teks terlebih dahulu.');
    if (content.length > 500000) fail(422, 'Teks maksimal 500.000 karakter.');
    const mono = b.font === 'mono';
    const font = await out.embedFont(mono ? StandardFonts.Courier : StandardFonts.Helvetica);
    const bold = await out.embedFont(StandardFonts.HelveticaBold);
    const size = mono ? 9.5 : 11; const lead = size * 1.45; const [W, H] = [595.28, 841.89]; const m = 56;
    const title = winAnsi(text(b.title, { label: 'Judul', max: 200 }));
    let page = out.addPage([W, H]); let y = H - m;
    if (title) { page.drawText(title, { x: m, y: y - 14, size: 16, font: bold, color: rgb(0.1, 0.14, 0.2) }); y -= 40; }
    for (const line of wrapLines(winAnsi(content), font, size, W - m * 2)) {
      if (y < m + lead) { page = out.addPage([W, H]); y = H - m; }
      page.drawText(line, { x: m, y: y - size, size, font, color: rgb(0.12, 0.15, 0.2) });
      y -= lead;
    }
    name = (b.title ? String(b.title).replace(/[^\w-]+/g, '-').slice(0, 60) : 'dokumen') + '.pdf';
  }
  if (out.getPageCount() > 3000) fail(422, 'Hasil terlalu besar (maks. 3.000 halaman).');
  return { buffer: Buffer.from(await out.save()), name, pages: out.getPageCount() };
}

async function pdfTool(req, url, params, res) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req, MAX_PDF_BODY);
  const r = await runPdfTool(b);
  await audit(null, s, { action: 'EXPORT', resourceType: 'utilities.pdf', summary: `PDF tools: ${b.operation} (${r.pages} halaman)`, moduleKey: M });
  res.setHeader('X-Page-Count', String(r.pages));
  sendBinary(res, { buffer: r.buffer, mime: 'application/pdf', filename: r.name, inline: false });
}

const match = createRouter('/api/utilities', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM utilities.qr_codes LIMIT 1'); return { status: 'ok', module: key }; }],
  ['GET', '/qr', qrImage],
  ['GET', '/qr-codes', listQr],
  ['POST', '/qr-codes', (req, url) => saveQr(req, url, {})],
  ['PUT', '/qr-codes/:id', saveQr],
  ['DELETE', '/qr-codes/:id', deleteQr],
  ['POST', '/pdf', pdfTool],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/utilities/')) return false;
  return dispatch(match, req, res, pathname, 'Utilities');
}

export async function summary(s) {
  const r = await pool.query(`SELECT count(*) AS n FROM utilities.qr_codes WHERE organization_id = $1`, [s.organization.id]);
  return { title: 'Utilities', kpis: [{ label: 'QR tersimpan', value: Number(r.rows[0].n), format: 'number', link: '/utilities/qr', hint: 'Utilities' }] };
}
