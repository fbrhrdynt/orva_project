// ORVA web service: one Node.js process serving the Console (SPA shell),
// the platform APIs and every implemented business module.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleIdentityApi } from '../platform/api/identity.mjs';
import { handleWorkspaceApi } from '../platform/api/workspaces.mjs';
import { handlePortalApi } from '../platform/api/portal.mjs';
import { handleLegalPage } from '../platform/api/legal.mjs';
import { handleConsoleApi } from '../platform/api/console.mjs';
import { handleCompanyApi } from '../platform/api/company.mjs';
import { implementedModules, initModules, manifests } from '../platform/modules.mjs';
import { syncRegistry, gateModule, handleRegistryApi } from '../platform/registry.mjs';
import { startOutboxWorker } from '../platform/lib/mailer.mjs';
import { getSession } from '../platform/lib/session.mjs';
import { sendJson } from '../platform/lib/http.mjs';
import { closePool } from '../platform/lib/db.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(root, 'public');
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3210);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT configuration');
if (!process.env.ORVA_AUTH_SECRET || process.env.ORVA_AUTH_SECRET.length < 32) throw new Error('ORVA_AUTH_SECRET must be set (min 32 chars)');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8', '.pdf': 'application/pdf',
};
const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
// The Console and login page load scripts from /assets only.
const APP_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'";

// Client-side routes rendered by the Console SPA (deep links and refresh work).
// Platform pages plus one route per module manifest (e.g. /crm, /fixed-assets).
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const APP_ROUTES = [/^\/$/, /^\/apps$/, /^\/notifications$/, /^\/settings(\/.*)?$/, ...manifests.map((m) => new RegExp(`^${escapeRe(m.route)}(\\/.*)?$`))];
const LEGACY_REDIRECTS = { '/dashboard': '/', '/index.html': '/', '/home': '/' };

function resolveInside(base, relative) {
  const target = path.resolve(base, relative);
  return target === base || target.startsWith(base + path.sep) ? target : null;
}

function sendFile(req, res, file, { csp = false, cache = 'no-cache' } = {}) {
  fs.stat(file, (error, stats) => {
    if (error || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...BASE_HEADERS });
      res.end('Not Found');
      return;
    }
    const headers = { 'Content-Type': CONTENT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': cache, ...BASE_HEADERS };
    if (csp) headers['Content-Security-Policy'] = APP_CSP;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  });
}

function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...BASE_HEADERS });
  res.end();
}

// Public API (/api/public/v1/*): callable from any origin, authenticated by API key, no cookies.
const PUBLIC_API_HEADERS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '600' };

async function handleApi(req, res, pathname) {
  if (pathname.startsWith('/api/public/')) {
    for (const [k, v] of Object.entries(PUBLIC_API_HEADERS)) res.setHeader(k, v);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return true; }
  }
  if (await handlePortalApi(req, res, pathname)) return true;
  if (await handleWorkspaceApi(req, res, pathname)) return true;
  if (pathname.startsWith('/api/auth/') || pathname.startsWith('/api/admin/')) return handleIdentityApi(req, res, pathname);
  if (pathname.startsWith('/api/console/')) return handleConsoleApi(req, res, pathname);
  if (await handleRegistryApi(req, res, pathname)) return true;
  // Module status gate (maintenance answers 503 except for the platform owner).
  const apiKey = pathname.split('/')[2];
  if (implementedModules.some((m) => m.key === apiKey) && await gateModule(req, res, apiKey, sendJson)) return true;
  if (await handleCompanyApi(req, res, pathname)) return true;
  for (const m of implementedModules) {
    if (await m.handleApi(req, res, pathname)) return true;
  }
  sendJson(res, 404, { error: 'Endpoint tidak ditemukan.' });
  return true;
}

const server = http.createServer(async (req, res) => {
  let url;
  let pathname;
  try {
    url = new URL(req.url, 'http://localhost');
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400); res.end('Bad Request'); return;
  }
  try {
    if (pathname.startsWith('/api/')) { await handleApi(req, res, pathname); return; }
    if (pathname === '/healthz') { await handleConsoleApi(req, res, '/api/console/health'); return; }
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end('Method Not Allowed'); return; }

    if (pathname === '/login') {
      if (await getSession(req)) return redirect(res, '/');
      return sendFile(req, res, path.join(publicDir, 'login.html'), { csp: true });
    }
    if (LEGACY_REDIRECTS[pathname]) return redirect(res, LEGACY_REDIRECTS[pathname]);

    if (pathname === '/admin' || pathname === '/settings') {
      const session = await getSession(req);
      if (!session) return redirect(res, '/login?next=' + encodeURIComponent(pathname));
      if (!session.user.is_platform_owner) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', ...BASE_HEADERS });
        res.end('Settings Center hanya untuk ORVA Owner.');
        return;
      }
      return sendFile(req, res, path.join(publicDir, 'admin.html'));
    }

    if (APP_ROUTES.some((re) => re.test(pathname))) {
      if (!(await getSession(req))) return redirect(res, '/login?next=' + encodeURIComponent(pathname + url.search));
      return sendFile(req, res, path.join(publicDir, 'app.html'), { csp: true });
    }

    // Company pages (/about, /privacy, /terms) for the Google consent screen and the login page.
    if (handleLegalPage(req, res, pathname)) return;

    // Public pages of modules (short links, document verification, shared snippets, unsubscribe).
    for (const m of implementedModules) {
      if (m.handlePublic && await m.handlePublic(req, res, pathname, url)) return;
    }

    // Static assets (file names carry no hash, so browsers revalidate them).
    if (pathname.startsWith('/assets/') || pathname === '/workspace.css') {
      const file = resolveInside(publicDir, pathname.replace(/^\/+/, ''));
      if (!file) { res.writeHead(403); res.end('Forbidden'); return; }
      return sendFile(req, res, file, { cache: pathname.startsWith('/assets/fonts/') ? 'public, max-age=31536000, immutable' : 'no-cache' });
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...BASE_HEADERS });
    res.end('Not Found');
  } catch (error) {
    console.error('ORVA request error:', error);
    if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Internal Server Error'); }
  }
});

initModules();
try {
  const changes = await syncRegistry(manifests);
  for (const c of changes) console.log(`ORVA module ${c}`);
} catch (error) {
  console.error('ORVA module registry sync failed:', error.message);
  process.exit(1);
}
startOutboxWorker();
for (const m of implementedModules) m.startBackground?.();
server.on('error', (error) => { console.error('ORVA web server error:', error); process.exit(1); });
server.listen(port, host, () => console.log(`ORVA web (${implementedModules.map((m) => `${m.key}@${m.manifest.version}`).join(', ')}) listening on ${host}:${port}`));

function shutdown(signal) {
  console.log(`ORVA received ${signal}, shutting down`);
  server.close(() => closePool().finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
