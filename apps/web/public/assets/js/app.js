// ORVA Console entry point.
import { html, render, icon, route, matchRoute, setNavigateHandler, navigate, closeMenus, $ } from './core.js';
import { loadMe, mountFrame, setModule, highlightNav, closeLauncher, state, moduleMeta } from './shell.js';
import { errorState, autoTables } from './components.js';
import * as home from './views/home.js';
import * as crm from './views/crm.js';
import * as sales from './views/sales.js';
import * as inventory from './views/inventory.js';
import * as procurement from './views/procurement.js';
import * as finance from './views/finance.js';
import * as hr from './views/hr.js';
import * as projects from './views/projects.js';
import * as settings from './views/settings.js';
import * as payroll from './views/payroll.js';
import * as assets from './views/assets.js';
import * as service from './views/service.js';
import * as manufacturing from './views/manufacturing.js';
import * as quality from './views/quality.js';
import * as analytics from './views/analytics.js';
import * as fleet from './views/fleet.js';
import * as subscriptions from './views/subscriptions.js';
import * as documents from './views/documents.js';
import * as marketing from './views/marketing.js';
import * as utilities from './views/utilities.js';
import * as links from './views/links.js';
import * as snippets from './views/snippets.js';
import * as verification from './views/verification.js';
import * as developer from './views/developer.js';
import * as lab from './views/lab.js';
import * as migration from './views/migration.js';
import * as connected from './views/connected.js';
// @modules:imports (scripts/new-module.mjs adds module views above this line)

/** Wrap a module route: checks entitlement and permission before rendering (the API enforces it too). */
function guard(moduleKey, view, action = 'read') {
  const fn = (el, params) => {
    const m = moduleMeta(moduleKey);
    if (!m?.accessible || !m.permissions.includes(action)) {
      render(el, html`<div class="page"><div class="denied"><div class="state-icon">${icon('lock', 'lg')}</div>
        <h2 style="margin-bottom:6px">${!m?.accessible ? `Modul ${m?.name || moduleKey} belum aktif untuk Anda` : 'Akses tidak cukup'}</h2>
        <p class="muted">${!m?.accessible ? 'Minta administrator organisasi mengaktifkan modul ini untuk organisasi dan akun Anda.' : `Peran Anda tidak memiliki izin “${action}” pada modul ini.`}</p>
        <a class="btn primary" href="/">Kembali ke dashboard</a></div></div>`);
      return;
    }
    if (m.status === 'maintenance') {
      const note = html`<div class="callout amber" style="margin:16px 28px 0">${icon('wrench', 'sm')} <b>Modul dalam pemeliharaan.</b> ${m.status_message || ''}${state.me.user.is_platform_owner ? ' — Anda tetap dapat membukanya sebagai pemilik platform.' : ''}</div>`;
      if (!state.me.user.is_platform_owner) {
        render(el, html`<div class="page"><div class="denied"><div class="state-icon">${icon('wrench', 'lg')}</div><h2 style="margin-bottom:6px">${m.name} sedang dalam pemeliharaan</h2>
          <p class="muted">${m.status_message || 'Modul ini sementara tidak dapat digunakan. Data Anda aman; silakan coba beberapa saat lagi.'}</p><a class="btn primary" href="/">Kembali ke dashboard</a></div></div>`);
        return;
      }
      const top = document.createElement('div'); render(top, note);
      const body = document.createElement('div');
      el.replaceChildren(top, body);
      return view(body, params);
    }
    return view(el, params);
  };
  fn.moduleKey = moduleKey;
  return fn;
}
const consoleView = (view) => { const fn = (el, p) => view(el, p); fn.moduleKey = null; return fn; };

route('/', consoleView(home.dashboard));
route('/apps', consoleView(home.apps));
route('/notifications', consoleView(home.notifications));
route('/settings/company', consoleView(settings.company));
route('/settings/modules', consoleView(settings.modules));
route('/settings/email', consoleView(settings.emails));
crm.routes(route, guard);
sales.routes(route, guard);
inventory.routes(route, guard);
procurement.routes(route, guard);
finance.routes(route, guard);
hr.routes(route, guard);
projects.routes(route, guard);
payroll.routes(route, guard);
assets.routes(route, guard);
service.routes(route, guard);
manufacturing.routes(route, guard);
quality.routes(route, guard);
analytics.routes(route, guard);
fleet.routes(route, guard);
subscriptions.routes(route, guard);
documents.routes(route, guard);
marketing.routes(route, guard);
utilities.routes(route, guard);
links.routes(route, guard);
snippets.routes(route, guard);
verification.routes(route, guard);
developer.routes(route, guard);
lab.routes(route, guard);
migration.routes(route, guard);
connected.routes(route, guard);
// @modules:routes (scripts/new-module.mjs adds module routes above this line)

// Long static tables get search + paging (see autoTables); watch the main area for new ones.
let autoTimer = null;
const watchTables = () => {
  const main = document.getElementById('main');
  if (!main || main._autoWatch) return;
  main._autoWatch = true;
  new MutationObserver(() => { clearTimeout(autoTimer); autoTimer = setTimeout(() => autoTables(main), 120); }).observe(main, { childList: true, subtree: true });
};

let renderSeq = 0;
async function renderRoute() {
  const seq = ++renderSeq;
  closeLauncher(); closeMenus();
  document.querySelectorAll('.overlay, .drawer, .modal, .palette').forEach((n) => n.remove());
  const main = $('#main');
  const match = matchRoute(location.pathname);
  const moduleKey = match?.handler.moduleKey ?? (location.pathname.split('/')[1] || null);
  setModule(match ? match.handler.moduleKey : null);
  main.scrollTop = 0;
  const el = document.createElement('div');
  main.replaceChildren(el);
  if (!match) {
    render(el, html`<div class="page"><div class="denied"><div class="state-icon">${icon('alert', 'lg')}</div><h2>Halaman tidak ditemukan</h2><p class="muted">Alamat ${location.pathname} tidak tersedia.</p><a class="btn primary" href="/">Ke dashboard</a></div></div>`);
    return;
  }
  try {
    await match.handler(el, match.params);
  } catch (e) {
    if (seq !== renderSeq) return;
    console.error(e);
    render(el, html`<div class="page"><div class="card">${errorState(e.message || 'Terjadi kesalahan.', false)}</div></div>`);
  }
  if (seq === renderSeq) {
    highlightNav();
    const meta = moduleKey ? moduleMeta(moduleKey) : null;
    const h1 = el.querySelector('h1')?.textContent?.trim();
    document.title = [h1, meta?.name, 'ORVA'].filter(Boolean).join(' · ');
  }
}

// Intercept same-origin links so navigation stays inside the SPA.
document.addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest('a[href]');
  if (!a || a.target === '_blank' || a.hasAttribute('download') || a.dataset.external !== undefined) return;
  const url = new URL(a.href, location.href);
  if (url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname === '/admin' || url.pathname === '/login') return;
  if (!matchRoute(url.pathname)) return;
  e.preventDefault();
  navigate(url.pathname + url.search);
});
window.addEventListener('popstate', renderRoute);
setNavigateHandler(renderRoute);

(async function boot() {
  const root = $('#root');
  try {
    await loadMe();
  } catch (e) {
    if (e.status === 401) return;
    render(root, html`<div style="padding:40px">${errorState('ORVA tidak dapat dimuat: ' + e.message, false)}<p style="text-align:center"><a class="btn" href="/">Muat ulang</a></p></div>`);
    return;
  }
  mountFrame(root);
  watchTables();
  await renderRoute();
  void state;
})();
