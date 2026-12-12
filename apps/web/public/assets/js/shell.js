// Console shell: top bar, module sidebar, app launcher, command palette,
// notifications, organization switcher and user menu.
import { html, raw, render, icon, api, fmt, toast, toastError, openMenu, navigate, debounce, $, $$, esc, downloadUserGuide } from './core.js';
import { moduleIcon, badge } from './components.js';

export const state = { me: null, unread: 0, navs: {}, workspace: null };

const WS_KEY = 'orva.workspace';
export async function loadMe() {
  state.me = await api('/api/console/me');
  const list = state.me.workspaces || [];
  const saved = localStorage.getItem(WS_KEY);
  state.workspace = list.find((w) => w.key === saved) || list[0] || null;
  return state.me;
}

// ---------------------------------------------------------- workspaces
/** Modules of the current workspace (all modules when the user has no workspace). */
/** External apps (Connected Apps) of the current workspace. */
export const externalApps = () => (state.me.external_apps || []).filter((x) => !state.workspace || x.workspace_key === state.workspace.key);
export const workspaceModules = () => state.workspace ? state.me.modules.filter((m) => m.workspace_key === state.workspace.key) : state.me.modules;
/** Switch the current workspace; repaints the shell and, unless told otherwise, opens its dashboard. */
export function setWorkspace(key, { open = true } = {}) {
  const w = (state.me.workspaces || []).find((x) => x.key === key);
  if (!w) return;
  const changed = state.workspace?.key !== w.key;
  state.workspace = w;
  localStorage.setItem(WS_KEY, w.key);
  paintWorkspace();
  if (open) go('/');
  else if (changed && !currentModuleKey) setModule(null);
}
/** Follow the module being opened: its workspace becomes the current one. */
function followModule(moduleKey) {
  const meta = moduleMeta(moduleKey);
  if (meta && meta.workspace_key !== state.workspace?.key && (state.me.workspaces || []).some((w) => w.key === meta.workspace_key)) {
    state.workspace = state.me.workspaces.find((w) => w.key === meta.workspace_key);
    localStorage.setItem(WS_KEY, state.workspace.key);
    paintWorkspace();
  }
}
function workspaceButton() {
  const w = state.workspace;
  if (!w) return '';
  return html`<button class="tb-ws" data-workspace aria-label="Ganti workspace" title="Workspace: ${w.name}"><span class="chip c-${w.color}">${icon(w.icon || 'layers', 'sm')}</span><span class="ws-name">${w.name}</span>${(state.me.workspaces || []).length > 1 || state.me.can_manage_settings ? html`<span class="ws-caret">${icon('down', 'sm')}</span>` : ''}</button>`;
}
function paintWorkspace() { const el = $('[data-ws-slot]'); if (el) render(el, workspaceButton()); }
function openWorkspaceMenu(anchor) {
  const list = state.me.workspaces || [];
  openMenu(anchor, [
    { heading: 'Workspace' },
    ...list.map((w) => ({ label: w.name, icon: w.icon || 'layers', on: w.key === state.workspace?.key, hint: `${w.module_count} project`, action: () => setWorkspace(w.key) })),
    ...(state.me.can_manage_settings ? [{ sep: true }, { label: 'Kelola workspace', icon: 'settings', action: () => { location.href = '/admin#workspaces'; } }] : []),
  ], { align: 'left' });
}
export const moduleMeta = (key) => state.me.modules.find((m) => m.module_key === key);
export const canUse = (key) => !!moduleMeta(key)?.accessible;
export const can = (key, action) => !!moduleMeta(key)?.permissions?.includes(action);
/** Role policy for a declared sensitive field: 'visible' | 'readonly' | 'hidden'. */
export const fieldAccess = (key) => state.me.restrictions?.fields?.[key] || 'visible';
/** False when the role blocks a declared action (e.g. 'sales.invoices.cancel'). */
export const actionAllowed = (key) => !state.me.restrictions?.denied_actions?.includes(key);

/** Register a module's sidebar navigation: [{ label, items:[{ label, href, icon, match }] }]. */
export function registerNav(moduleKey, nav) { state.navs[moduleKey] = nav; }

const CONSOLE_NAV = () => [
  { label: 'Workspace', items: [
    { label: 'Dashboard', href: '/', icon: 'home', match: /^\/$/ },
    { label: 'Aplikasi', href: '/apps', icon: 'grid', match: /^\/apps/ },
    { label: 'Notifikasi', href: '/notifications', icon: 'bell', match: /^\/notifications/ },
  ] },
  { label: state.workspace ? state.workspace.name : 'Modul aktif', items: workspaceModules().filter((m) => m.accessible).map((m) => ({ label: m.name, href: m.route, icon: m.icon })) },
  ...(externalApps().length ? [{ label: 'Aplikasi eksternal', items: externalApps().map((x) => ({ label: x.name, href: x.url, icon: x.icon, external: true })) }] : []),
  { label: 'Pengaturan', when: () => !state.me.portal, items: [
    { label: 'Profil Perusahaan', href: '/settings/company', icon: 'building', match: /^\/settings\/company/ },
    ...(state.me.membership.is_admin ? [{ label: 'Log Email', href: '/settings/email', icon: 'mail', match: /^\/settings\/email/ }] : []),
    ...(state.me.can_manage_settings ? [{ label: 'Registry Modul', href: '/settings/modules', icon: 'layers', match: /^\/settings\/modules/ }, { label: 'Settings Center', href: '/admin', icon: 'settings', external: true }] : []),
  ] },
];

// ------------------------------------------------------------- frame
/** Top bar markup, shared by the Console and the Settings Center. */
export function topbarTemplate() {
  return html`<header class="topbar">
        <button class="tb-btn tb-mobile" data-sb-toggle aria-label="Menu navigasi">${icon('menu')}</button>
        <button class="tb-btn" data-launcher aria-label="Buka menu aplikasi" title="Aplikasi">${icon('grid')}</button>
        <a class="brand" href="/" aria-label="Main Dashboard">orva<b>.</b></a>
        <div class="tb-ws-slot" data-ws-slot>${workspaceButton()}</div>
        <div class="tb-module" data-tb-module></div>
        <button class="tb-search" data-palette aria-label="Cari aplikasi, menu dan data">${icon('search', 'sm')}<span>Cari aplikasi, menu, dokumen…</span><kbd>Ctrl K</kbd></button>
        <div class="tb-right">
          <a class="tb-btn" href="/" data-home title="Main Dashboard" aria-label="Main Dashboard">${icon('home')}</a>
          <button class="tb-btn" data-notifications aria-label="Notifikasi" title="Notifikasi">${icon('bell')}<span class="dot hidden" data-unread></span></button>
          ${state.me.can_manage_settings ? html`<a class="tb-btn" href="/admin" data-external title="Settings Center" aria-label="Settings Center">${icon('settings')}</a>` : ''}
          ${state.me.organization.logo_url ? html`<a class="tb-company" href="/settings/company" title="${state.me.organization.name}"><img src="${state.me.organization.logo_url}" alt="${state.me.organization.name}"></a>` : ''}
          <button class="tb-org" data-user-menu aria-label="Akun dan organisasi"><span class="avatar">${fmt.initials(state.me.user.full_name)}</span>
            <span class="who"><b>${state.me.user.full_name}</b><small>${state.me.organization.name}</small></span>${icon('down', 'sm')}</button>
        </div>
      </header>`;
}

/** Wire top bar actions. onToggleSidebar handles the mobile menu button. */
export function bindTopbar(root, { onToggleSidebar } = {}) {
  root.addEventListener('click', (e) => {
    if (e.target.closest('[data-sb-toggle]')) onToggleSidebar?.();
    if (e.target.closest('[data-launcher]')) openLauncher();
    if (e.target.closest('[data-workspace]')) openWorkspaceMenu(e.target.closest('[data-workspace]'));
    if (e.target.closest('[data-palette]')) openPalette();
    if (e.target.closest('[data-notifications]')) openNotifications(e.target.closest('[data-notifications]'));
    if (e.target.closest('[data-user-menu]')) openUserMenu(e.target.closest('[data-user-menu]'));
  });
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
  });
  refreshUnread();
  setInterval(refreshUnread, 60000);
}

/** Navigate inside the SPA when available, otherwise load the page (Settings Center). */
function go(link, external = false) {
  if (external || !document.getElementById('app')) location.href = link; else navigate(link);
}

export function mountFrame(root) {
  render(root, html`
    <div class="app" id="app">
      ${topbarTemplate()}
      <nav class="sidebar" data-sidebar aria-label="Navigasi modul"></nav>
      <div class="sb-backdrop" data-sb-close></div>
      <main class="main" id="main" tabindex="-1"></main>
    </div>`);
  const app = $('#app');
  app.addEventListener('click', (e) => {
    if (e.target.closest('[data-sb-close]') || e.target.closest('.sidebar a')) app.classList.remove('sb-open');
  });
  bindTopbar(app, { onToggleSidebar: () => app.classList.toggle('sb-open') });
}

/** Update top bar module label and sidebar for the current route. */
let currentModuleKey = null;
export function setModule(moduleKey) {
  currentModuleKey = moduleKey || null;
  if (moduleKey) followModule(moduleKey);
  const app = $('#app');
  const tb = $('[data-tb-module]');
  const sidebar = $('[data-sidebar]');
  const meta = moduleKey ? moduleMeta(moduleKey) : null;
  if (meta) render(tb, html`<span class="chip c-${meta.color}">${icon(meta.icon)}</span><span>${meta.name}</span>`);
  else render(tb, html`<span>Console</span>`);
  const nav = moduleKey ? state.navs[moduleKey] : CONSOLE_NAV();
  if (!nav) { app.classList.add('no-sidebar'); return; }
  app.classList.remove('no-sidebar');
  render(sidebar, html`
    ${meta ? html`<div class="sb-head">${moduleIcon(meta, 'sm')}<div><b>${meta.name}</b><small>${meta.description}</small></div></div>`
      : html`<div class="sb-head">${state.me.organization.logo_url ? html`<span class="company-logo"><img src="${state.me.organization.logo_url}" alt=""></span>` : html`<span class="mod-icon c-blue">${icon('building')}</span>`}<div><b>${state.me.organization.name}</b><small>${state.workspace ? state.workspace.name : 'ORVA'}</small></div></div>`}
    ${meta ? html`<div class="sb-group"><a class="sb-link" href="/" data-match="^/$">${icon('home')}<span>Main Dashboard</span></a></div>` : ''}
    ${nav.filter((g) => !g.when || g.when()).map((g) => html`<div class="sb-group">${g.label ? html`<div class="sb-label">${g.label}</div>` : ''}
      ${g.items.filter((it) => !it.when || it.when()).map((it) => html`<a class="sb-link" href="${it.href}" ${it.external ? raw('data-external') : ''} ${/^https?:/.test(it.href) ? raw('target="_blank" rel="noopener"') : ''} data-match="${it.match ? it.match.source : ''}">${icon(it.icon || 'file')}<span>${it.label}</span>${it.count ? html`<span class="count">${it.count}</span>` : ''}</a>`)}</div>`)}`);
  highlightNav();
}

export function highlightNav() {
  const path = location.pathname;
  let best = null; let bestLen = -1;
  for (const a of $$('.sb-link')) {
    const href = a.getAttribute('href');
    const re = a.dataset.match ? new RegExp(a.dataset.match) : null;
    const hit = re ? re.test(path) : path === href || path.startsWith(href + '/');
    if (hit && href.length > bestLen) { best = a; bestLen = href.length; }
  }
  $$('.sb-link').forEach((a) => a.classList.toggle('active', a === best));
}

// ----------------------------------------------------------- launcher
export function launcherContent({ inline = false } = {}) {
  const me = state.me;
  const mods = workspaceModules();
  const favs = me.favorites.map((k) => moduleMeta(k)).filter((m) => m && m.accessible && mods.includes(m));
  const cats = [];
  for (const m of mods) {
    // Only the ORVA Owner sees modules that are planned or not active for the account (to turn them on).
    if (!m.accessible && !me.can_manage_settings) continue;
    let c = cats.find((x) => x.key === m.category);
    if (!c) { c = { key: m.category, label: m.category_label, color: m.color, items: [] }; cats.push(c); }
    c.items.push(m);
  }
  const tile = (m) => {
    const fav = me.favorites.includes(m.module_key);
    const planned = !['available', 'beta', 'maintenance'].includes(m.status);
    const flag = m.status === 'beta' ? html` ${badge('Beta', 'blue')}` : m.status === 'maintenance' ? html` ${badge('Pemeliharaan', 'amber')}` : '';
    const inner = html`${moduleIcon(m)}<div><b>${m.name}</b>${flag}<br><small>${m.description}</small></div>
      ${planned ? html`<span class="tag">${badge('Planned')}</span>` : !m.accessible ? html`<span class="tag">${badge('Tidak aktif', 'amber')}</span>`
      : html`<button class="fav ${fav ? 'on' : ''}" data-fav="${m.module_key}" title="${fav ? 'Lepas dari favorit' : 'Sematkan ke favorit'}" aria-label="Favorit ${m.name}">${icon('star', 'sm')}</button>`}`;
    return m.accessible ? html`<a class="app-tile" href="${m.route}" data-app="${m.module_key}" data-name="${(m.name + ' ' + m.description).toLowerCase()}">${inner}</a>`
      : html`<div class="app-tile locked" data-name="${(m.name + ' ' + m.description).toLowerCase()}" title="${planned ? 'Modul ini masih dalam roadmap ORVA' : 'Modul belum diaktifkan untuk organisasi atau akun Anda'}">${inner}</div>`;
  };
  const ORDER = ['sales_customers', 'finance', 'supply_chain', 'operations', 'people', 'projects', 'tools', 'utilities', 'sharing', 'developer', 'platform'];
  cats.sort((a, b) => (ORDER.indexOf(a.key) + 1 || 99) - (ORDER.indexOf(b.key) + 1 || 99));
  for (const c of cats) c.items.sort((a, b) => Number(b.accessible) - Number(a.accessible) || a.sort_order - b.sort_order);
  return html`
    <div class="launcher-search">${icon('search')}<input class="input" data-app-filter placeholder="Cari aplikasi…" aria-label="Cari aplikasi" ${inline ? '' : raw('autofocus')}></div>
    ${(me.workspaces || []).length > 1 ? html`<div class="ws-tabs" role="tablist" aria-label="Workspace">${me.workspaces.map((w) => html`<button class="ws-tab ${w.key === state.workspace?.key ? 'on' : ''}" role="tab" aria-selected="${w.key === state.workspace?.key ? 'true' : 'false'}" data-ws-tab="${w.key}"><span class="chip c-${w.color}">${icon(w.icon || 'layers', 'sm')}</span>${w.name}<small>${w.module_count}</small></button>`)}</div>` : ''}
    <div data-section><h3 class="cat-title"><i class="c-${state.workspace?.color || 'blue'}"></i>${state.workspace ? state.workspace.name : 'Workspace'}</h3><div class="app-grid">
      <a class="app-tile" href="/" data-name="main dashboard beranda home ringkasan"><span class="mod-icon c-blue">${icon('home')}</span><div><b>Main Dashboard</b><br><small>Ringkasan ${state.workspace ? state.workspace.name : 'seluruh modul'} · ${me.organization.name}</small></div></a>
      ${me.can_manage_settings ? html`<a class="app-tile" href="/admin" data-external data-name="settings center pengaturan admin users roles"><span class="mod-icon c-slate">${icon('settings')}</span><div><b>Settings Center</b><br><small>Organisasi, user, role, modul & audit</small></div></a>` : ''}
    </div></div>
    ${favs.length ? html`<div data-section><h3 class="cat-title">${icon('star', 'sm')} Favorit</h3><div class="app-grid">${favs.map(tile)}</div></div>` : ''}
    ${cats.map((c) => html`<div data-section><h3 class="cat-title"><i class="c-${c.color}"></i>${c.label}</h3><div class="app-grid">${c.items.map(tile)}</div></div>`)}
    ${externalApps().length ? html`<div data-section><h3 class="cat-title"><i class="c-teal"></i>Aplikasi eksternal</h3><div class="app-grid">${externalApps().map((x) => html`<a class="app-tile" href="${x.url}" target="_blank" rel="noopener" data-external data-name="${(x.name + ' ' + x.description).toLowerCase()}"><span class="mod-icon c-teal">${icon(x.icon || 'link')}</span><div><b>${x.name}</b> ${badge('Eksternal')}<br><small>${x.description}</small></div></a>`)}</div></div>` : ''}
    ${!mods.length && !externalApps().length ? html`<div class="card ws-empty"><span class="mod-icon c-${state.workspace?.color || 'slate'}">${icon(state.workspace?.icon || 'layers')}</span><div><b>Belum ada project di workspace ini</b><p class="muted small">${me.can_manage_settings ? 'Tambahkan project ke workspace ini lewat Settings Center → Workspaces.' : 'Hubungi ORVA Owner untuk menambahkan project.'}</p></div></div>` : ''}
    ${me.can_manage_settings ? html`<p class="muted small">Modul bertanda <b>Planned</b> ada di roadmap ORVA dan belum dapat digunakan; <b>Tidak aktif</b> berarti belum diaktifkan untuk organisasi atau akun ini. Hanya ORVA Owner yang melihat keduanya.</p>` : ''}`;
}

export function bindLauncher(root, onChange) {
  root.addEventListener('input', (e) => {
    if (!e.target.matches('[data-app-filter]')) return;
    const q = e.target.value.trim().toLowerCase();
    $$('[data-name]', root).forEach((t) => t.classList.toggle('hidden', !!q && !t.dataset.name.includes(q)));
    $$('[data-section]', root).forEach((s) => s.classList.toggle('hidden', !$$('[data-name]:not(.hidden)', s).length));
  });
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches('[data-app-filter]')) { const first = $('a.app-tile:not(.hidden)', root); if (first) { e.preventDefault(); first.click(); } }
  });
  root.addEventListener('click', async (e) => {
    const tab = e.target.closest('[data-ws-tab]');
    if (tab) { setWorkspace(tab.dataset.wsTab, { open: false }); onChange?.(); return; }
    const fav = e.target.closest('[data-fav]');
    if (!fav) return;
    e.preventDefault(); e.stopPropagation();
    const key = fav.dataset.fav;
    const next = state.me.favorites.includes(key) ? state.me.favorites.filter((k) => k !== key) : [...state.me.favorites, key];
    try { const r = await api('/api/console/favorites', { method: 'PUT', body: { modules: next } }); state.me.favorites = r.modules; onChange?.(); } catch (err) { toastError(err); }
  });
}

export function openLauncher() {
  closeLauncher();
  const el = document.createElement('div'); el.className = 'launcher'; el.id = 'launcher'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Menu aplikasi');
  const paint = () => {
    render(el, html`<div class="launcher-inner"><div class="launcher-head"><div class="row"><span class="mod-icon c-blue">${icon('grid')}</span><div><h2>Aplikasi</h2><span class="muted small">${state.me.organization.name}</span></div></div>
      <button class="btn" data-close-launcher>${icon('x', 'sm')} Tutup <kbd style="margin-left:4px">Esc</kbd></button></div>${launcherContent()}</div>`);
    $('[data-app-filter]', el)?.focus();
  };
  paint();
  bindLauncher(el, paint);
  el.addEventListener('click', (e) => { if (e.target.closest('[data-close-launcher]') || e.target.closest('a.app-tile')) closeLauncher(); });
  const onKey = (e) => { if (e.key === 'Escape') closeLauncher(); };
  el._onKey = onKey; document.addEventListener('keydown', onKey);
  document.body.appendChild(el);
}
export function closeLauncher() { const el = $('#launcher'); if (el) { document.removeEventListener('keydown', el._onKey); el.remove(); } }

// ------------------------------------------------------ command palette
function menuEntries() {
  const out = [];
  for (const m of state.me.modules.filter((x) => x.accessible)) {
    out.push({ group: 'Aplikasi', label: m.name, hint: m.description, link: m.route, icon: m.icon });
    for (const g of state.navs[m.module_key] || []) for (const it of g.items) out.push({ group: 'Menu', label: `${m.name} › ${it.label}`, link: it.href, icon: it.icon });
  }
  out.unshift({ group: 'Menu', label: 'Main Dashboard', hint: 'Ringkasan seluruh modul', link: '/', icon: 'home' });
  if (state.me.can_manage_settings) out.push({ group: 'Menu', label: 'Settings Center', link: '/admin', icon: 'settings', external: true });
  return out;
}

export function openPalette() {
  if ($('.palette')) return;
  const overlay = document.createElement('div'); overlay.className = 'overlay';
  const el = document.createElement('div'); el.className = 'palette'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Pencarian global');
  render(el, html`<div class="palette-input">${icon('search')}<input placeholder="Cari aplikasi, menu, customer, dokumen…" aria-label="Kata kunci"><kbd>Esc</kbd></div>
    <div class="palette-results" role="listbox"></div>
    <div class="palette-foot"><span>↑↓ pilih</span><span>Enter buka</span><span>Hasil data mengikuti hak akses Anda</span></div>`);
  document.body.append(overlay, el);
  const input = $('input', el); const box = $('.palette-results', el);
  let results = []; let active = 0; let seq = 0;
  const close = () => { overlay.remove(); el.remove(); document.removeEventListener('keydown', onKey); };
  const paint = () => {
    if (!results.length) { render(box, html`<div class="lookup-empty" style="padding:18px">${input.value.trim().length < 2 ? 'Ketik minimal 2 huruf untuk mencari data.' : 'Tidak ada hasil.'}</div>`); return; }
    let last = '';
    render(box, results.map((r, i) => { const head = r.group !== last ? html`<div class="palette-group">${r.group}</div>` : ''; last = r.group;
      return html`${head}<div class="palette-item ${i === active ? 'active' : ''}" data-i="${i}" role="option"><span class="pi-icon">${icon(r.icon || 'file', 'sm')}</span><span class="ellipsis"><b>${r.label}</b>${r.hint ? html` <span class="muted small">· ${r.hint}</span>` : ''}</span><span class="pi-type">${r.type || ''}</span></div>`; }));
    $('.palette-item.active', box)?.scrollIntoView({ block: 'nearest' });
  };
  const go2 = (r) => { close(); go(r.link, r.external); };
  const searchNow = async () => {
    const q = input.value.trim().toLowerCase();
    const id = ++seq;
    const local = menuEntries().filter((m) => !q || m.label.toLowerCase().includes(q) || (m.hint || '').toLowerCase().includes(q)).slice(0, q ? 8 : 10);
    results = local; active = 0; paint();
    if (q.length < 2) return;
    try {
      const r = await api('/api/console/search?q=' + encodeURIComponent(q));
      if (id !== seq) return;
      results = [...local, ...r.data.map((d) => ({ group: 'Data', label: d.label, hint: d.hint, link: d.link, type: d.type, icon: d.module_key === 'crm' ? 'users' : 'file' }))];
      paint();
    } catch { /* keep local results */ }
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowDown') { active = Math.min(results.length - 1, active + 1); paint(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); paint(); e.preventDefault(); }
    else if (e.key === 'Enter' && results[active]) { e.preventDefault(); go2(results[active]); }
  };
  document.addEventListener('keydown', onKey);
  input.addEventListener('input', debounce(searchNow, 180));
  overlay.addEventListener('click', close);
  box.addEventListener('click', (e) => { const it = e.target.closest('[data-i]'); if (it) go2(results[Number(it.dataset.i)]); });
  searchNow();
  input.focus();
}

// -------------------------------------------------------- notifications
async function refreshUnread() {
  try {
    const r = await api('/api/console/notifications');
    state.unread = r.unread;
    const dot = $('[data-unread]');
    if (dot) { dot.textContent = r.unread > 9 ? '9+' : String(r.unread); dot.classList.toggle('hidden', !r.unread); }
    return r;
  } catch { return null; }
}

async function openNotifications(anchor) {
  const r = await refreshUnread();
  if (!r) return;
  const items = r.data.slice(0, 8).map((n) => ({ label: n.title, hint: fmt.ago(n.created_at), icon: n.read_at ? 'bell' : 'info', on: !n.read_at,
    action: async () => { await api(`/api/console/notifications/${n.id}/read`, { method: 'POST', body: {} }).catch(() => {}); refreshUnread(); if (n.link) go(n.link); } }));
  openMenu(anchor, [{ heading: `Notifikasi${r.unread ? ` · ${r.unread} belum dibaca` : ''}` },
    ...(items.length ? items : [{ label: 'Tidak ada notifikasi', icon: 'checkCircle' }]),
    { sep: true }, { label: 'Lihat semua notifikasi', icon: 'arrow', action: () => go('/notifications') }]);
}

// ---------------------------------------------------- user & org menu
function openUserMenu(anchor) {
  const me = state.me;
  const orgItems = me.organizations.map((o) => ({ label: o.name, icon: 'building', on: o.id === me.organization.id, hint: o.id === me.organization.id ? 'aktif' : '',
    action: async () => {
      if (o.id === me.organization.id) return;
      try { await api('/api/auth/switch-organization', { method: 'POST', body: { organization_id: o.id } }); toast(`Beralih ke ${o.name}`); location.href = '/'; } catch (e) { toastError(e); }
    } }));
  openMenu(anchor, [
    { heading: me.user.email },
    { heading: 'Organisasi' }, ...orgItems,
    { sep: true },
    ...(me.portal ? [] : [{ label: 'Profil Perusahaan', icon: 'building', action: () => go('/settings/company') }]),
    ...(!me.portal && (!state.workspace || state.workspace.key === 'corporate-erp') ? [{ label: 'Panduan Pengguna ERP (PDF)', icon: 'download', action: downloadUserGuide }] : []),
    ...(me.can_manage_settings ? [{ label: 'Settings Center', icon: 'settings', action: () => { location.href = '/admin'; } }] : []),
    { label: 'Keluar', icon: 'logout', action: async () => { await api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {}); location.href = '/login'; } },
  ]);
}

export { esc };
