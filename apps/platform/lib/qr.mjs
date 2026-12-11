// QR code rendering (PNG or SVG) shared by Utilities, Short Links,
// Document Verification and the public API.
import QRCode from 'qrcode';
import { fail } from './http.mjs';

const HEX = /^#[0-9a-f]{6}$/i;
export const QR_LEVELS = ['L', 'M', 'Q', 'H'];

/** Validate options from a query string or JSON body. */
export function qrOptions(src) {
  const get = (k) => (src instanceof URLSearchParams ? src.get(k) : src?.[k]);
  const text = String(get('text') ?? '');
  if (!text || text.length > 1600) fail(422, 'Isi QR wajib diisi (maks. 1.600 karakter).');
  const format = String(get('format') || 'png').toLowerCase();
  if (!['png', 'svg'].includes(format)) fail(422, 'Format QR harus png atau svg.');
  const size = Math.round(Number(get('size') || 360));
  if (!Number.isFinite(size) || size < 96 || size > 2048) fail(422, 'Ukuran QR 96–2048 px.');
  const dark = String(get('dark') || '#1a2334'); const light = String(get('light') || '#ffffff');
  if (!HEX.test(dark) || !HEX.test(light)) fail(422, 'Warna QR harus kode hex, mis. #1a2334.');
  const level = String(get('level') || 'M').toUpperCase();
  if (!QR_LEVELS.includes(level)) fail(422, 'Tingkat koreksi QR: L, M, Q atau H.');
  const margin = Math.round(Number(get('margin') ?? 2));
  if (!Number.isFinite(margin) || margin < 0 || margin > 10) fail(422, 'Margin QR 0–10.');
  return { text, format, size, dark, light, level, margin };
}

export async function renderQr(o) {
  const opts = { errorCorrectionLevel: o.level || 'M', margin: o.margin ?? 2, width: o.size || 360, color: { dark: (o.dark || '#1a2334') + 'ff', light: (o.light || '#ffffff') + 'ff' } };
  try {
    if (o.format === 'svg') return { buffer: Buffer.from(await QRCode.toString(o.text, { ...opts, type: 'svg' })), mime: 'image/svg+xml', ext: 'svg' };
    return { buffer: await QRCode.toBuffer(o.text, { ...opts, type: 'png' }), mime: 'image/png', ext: 'png' };
  } catch (e) {
    fail(422, /too big|amount of data/i.test(e.message) ? 'Isi terlalu panjang untuk QR dengan tingkat koreksi ini.' : 'QR tidak dapat dibuat.');
  }
}

/** Write a rendered QR (or any binary) as the response. */
export function sendBinary(res, { buffer, mime, filename = null, inline = true, cache = 'no-store', cors = false }) {
  res.writeHead(200, {
    'Content-Type': mime, 'Content-Length': buffer.length, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff',
    // Inline PDFs need the browser's viewer (a sandbox CSP blocks it); everything else is sandboxed.
    'Content-Security-Policy': mime === 'application/pdf' && inline ? "frame-ancestors 'self'" : "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    ...(filename ? { 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${filename.replace(/[^\w.-]+/g, '_')}"` } : {}),
    ...(cors ? { 'Access-Control-Allow-Origin': '*' } : {}),
  });
  res.end(buffer);
}
