// Public (signed-out) pages served by modules: short-link errors, document
// verification, shared snippets, unsubscribe confirmations. Same look as the
// Console (app.css), the app CSP (scripts only from /assets) and no tracking.
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/** Full HTML document. `body` is trusted HTML (escape values with esc()); `script` is a path under /assets/js/public/. */
export function publicHtml({ title, body, script = '', wide = false, robots = 'noindex' }) {
  return `<!DOCTYPE html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="${robots}"><meta name="theme-color" content="#1a2334"><title>${esc(title)} · ORVA</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/assets/app.css"><link rel="stylesheet" href="/assets/public.css">
${script ? `<script type="module" src="${esc(script)}"></script>` : ''}</head>
<body class="pub"><header class="pub-top"><a class="brand" href="/">orva<b>.</b></a></header>
<main class="pub-main${wide ? ' wide' : ''}">${body}</main>
<footer class="pub-foot">ORVA · orva.febro.id</footer></body></html>`;
}

export function sendPublic(res, status, page, extra = {}) {
  const buf = Buffer.from(typeof page === 'string' ? page : publicHtml(page));
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store',
    'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer', ...extra,
  });
  res.end(buf);
}

/** A simple message page (not found, expired, done). */
export function messagePage(res, status, { title, message, tone = '' }) {
  sendPublic(res, status, { title, body: `<div class="card pub-card"><div class="pub-icon ${tone}"></div><h1>${esc(title)}</h1><p class="muted">${esc(message)}</p></div>` });
}

/** Base URL for links people share or print (short links, verification QR): ORVA_LINK_BASE_URL (e.g. https://febro.id), else this ORVA. */
export function linkBaseUrl(req) {
  return (process.env.ORVA_LINK_BASE_URL || '').replace(/\/$/, '') || publicBaseUrl(req);
}

/** Absolute base URL of this ORVA (ORVA_PUBLIC_URL, else the request host), for links in emails and QR codes. */
export function publicBaseUrl(req) {
  if (process.env.ORVA_PUBLIC_URL) return process.env.ORVA_PUBLIC_URL.replace(/\/$/, '');
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
  const proto = String(req?.headers?.['x-forwarded-proto'] || 'http').split(',')[0].trim();
  if (!/^[a-z0-9.:-]+$/i.test(host)) return 'https://orva.febro.id';
  return `${proto === 'https' ? 'https' : 'http'}://${host}`;
}
