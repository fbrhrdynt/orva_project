// Settings Center: mounts the shared Console top bar, launcher, search,
// notifications and user menu, and brings the sidebar in line with the
// Console navigation. The Settings Center page logic itself lives in admin.html.
import { html, render, icon, $, $$ } from './core.js';
import { loadMe, topbarTemplate, bindTopbar } from './shell.js';

const PAGE_ICONS = {
  overview: 'home', companies: 'building', organization: 'settings', users: 'users', security: 'shield',
  currencies: 'money', email: 'mail', automation: 'repeat', technical: 'layers', modules: 'grid', audit: 'clock',
  workspaces: 'layers', groups: 'users', demo: 'send',
};

(async function mount() {
  try { await loadMe(); } catch { return; }
  const host = $('#orva-topbar');
  render(host, topbarTemplate());
  render($('[data-tb-module]', host), html`<span class="chip c-slate">${icon('settings')}</span><span>Settings Center</span>`);
  bindTopbar(host, { onToggleSidebar: () => $('#toggleSidebar')?.click() });

  // Sidebar: Console-style header and a way back to the Main Dashboard.
  const sidebar = $('#sidebar');
  const head = document.createElement('div');
  render(head, html`<div class="sb-head"><span class="mod-icon c-slate">${icon('settings')}</span><div><b>Settings Center</b><small>Administrasi platform ORVA</small></div></div>
    <div class="sb-group"><a class="sb-link" href="/">${icon('home')}<span>Main Dashboard</span></a><a class="sb-link" href="/apps">${icon('grid')}<span>Aplikasi</span></a></div>`);
  sidebar.prepend(...head.childNodes);
  for (const b of $$('#nav button[data-page]')) {
    const ico = b.querySelector('.ico');
    if (ico) ico.outerHTML = icon(PAGE_ICONS[b.dataset.page] || 'file').html;
    b.classList.add('sb-link');
  }
})();
