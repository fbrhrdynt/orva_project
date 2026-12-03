// ORVA Console core: safe HTML templating, API client, formatting, icons,
// toasts, modals, drawers and the client router.

// ------------------------------------------------------------ templating
class Raw { constructor(html) { this.html = html; } toString() { return this.html; } }
export const raw = (s) => new Raw(String(s));
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);
function toHtml(v) {
  if (v instanceof Raw) return v.html;
  if (Array.isArray(v)) return v.map(toHtml).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
}
/** Tagged template: interpolations are HTML-escaped unless wrapped with raw()/html``. */
export function html(strings, ...values) {
  let out = '';
  strings.forEach((s, i) => { out += s; if (i < values.length) out += toHtml(values[i]); });
  return new Raw(out);
}
export function render(el, template) { el.innerHTML = toHtml(template); return el; }
/**
 * Views that re-render themselves in place call this first: the second and
 * later calls swap `el` for a clean node, so event listeners bound to `el`
 * by the previous render do not pile up (duplicate drawers, double requests).
 */
export function freshView(el) {
  if (!el.dataset.view) { el.dataset.view = '1'; return el; }
  const n = document.createElement('div'); n.dataset.view = '1';
  el.replaceWith(n);
  return n;
}
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ----------------------------------------------------------------- icons
const P = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  bell: '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1"/>',
  cart: '<circle cx="9" cy="20" r="1.4"/><circle cx="18" cy="20" r="1.4"/><path d="M2.5 3h2.6l2.3 11.2a2 2 0 0 0 2 1.6h8.1a2 2 0 0 0 2-1.5L21 7H6"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>', down: '<path d="m6 9 6 6 6-6"/>', left: '<path d="m15 18-6-6 6-6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>', x: '<path d="M18 6 6 18M6 6l12 12"/>', menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  home: '<path d="m3 10 9-7 9 7v10a2 2 0 0 1-2 2h-4v-7H9v7H5a2 2 0 0 1-2-2z"/>',
  kanban: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 7v7M12 7v4M16 7v9"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  building: '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M9 22v-4h6v4M8 6h.01M16 6h.01M12 6h.01M12 10h.01M12 14h.01M16 10h.01M16 14h.01M8 10h.01M8 14h.01"/>',
  contact: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="11" r="2.5"/><path d="M5.5 17c.6-1.8 2-2.8 3.5-2.8s2.9 1 3.5 2.8M15 9h3M15 13h3"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  chart: '<path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/>',
  bars: '<path d="M3 3v18h18"/><rect x="7" y="12" width="3" height="6" rx=".5"/><rect x="12" y="8" width="3" height="10" rx=".5"/><rect x="17" y="5" width="3" height="13" rx=".5"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>',
  receipt: '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1z"/><path d="M8 7h8M8 11h8M8 15h5"/>',
  card: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/>',
  box: '<path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="m3 8 9 5 9-5M12 13v8"/>',
  tag: '<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
  percent: '<path d="M19 5 5 19"/><circle cx="6.5" cy="6.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  check: '<path d="M20 6 9 17l-5-5"/>', checkCircle: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/>',
  archive: '<rect x="2" y="4" width="20" height="5" rx="1"/><path d="M4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9M10 13h4"/>',
  restore: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
  printer: '<path d="M6 9V2h12v7"/><rect x="6" y="14" width="12" height="8"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>',
  send: '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4z"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>',
  star: '<path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21l1.2-6.8-5-4.9 6.9-1z"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  filter: '<path d="M22 3H2l8 9.5V19l4 2v-8.5z"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  truck: '<path d="M1 3h15v13H1zM16 8h4l3 3v5h-7z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/>',
  ledger: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V2H6.5A2.5 2.5 0 0 0 4 4.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5M9 7h7M9 11h5"/>',
  lifebuoy: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="m4.9 4.9 4.3 4.3M14.8 14.8l4.3 4.3M14.8 9.2l4.3-4.3M4.9 19.1l4.3-4.3"/>',
  repeat: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  megaphone: '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
  factory: '<path d="M2 20a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8l-7 5V8l-7 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2z"/><path d="M17 18h1M12 18h1M7 18h1"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>',
  car: '<path d="M19 17h2v-5l-2-5H5L3 12v5h2"/><circle cx="7.5" cy="17.5" r="2"/><circle cx="16.5" cy="17.5" r="2"/><path d="M9.5 17.5h5M3 12h18"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z"/>',
  id: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M15 8h2M15 12h2M7 16h10"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  more: '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
  note: '<path d="M4 4h16v12l-4 4H4z"/><path d="M16 20v-4h4M8 8h8M8 12h5"/>',
  phone: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z"/>',
  mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  trophy: '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M17 5h3a3 3 0 0 1-3 4M7 5H4a3 3 0 0 0 3 4"/>',
  xCircle: '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/>',
  layers: '<path d="m12 2 10 6-10 6L2 8z"/><path d="m2 14 10 6 10-6"/>',
  money: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/>',
  ruler: '<path d="M21.3 15.3 8.7 2.7a1 1 0 0 0-1.4 0L2.7 7.3a1 1 0 0 0 0 1.4l12.6 12.6a1 1 0 0 0 1.4 0l4.6-4.6a1 1 0 0 0 0-1.4z"/><path d="m7.5 10.5 2-2M10.5 13.5l2-2M13.5 16.5l2-2"/>',
};
export function icon(name, cls = '') {
  return raw(`<svg class="i ${cls}" viewBox="0 0 24 24" aria-hidden="true">${P[name] || P.grid}</svg>`);
}

// ------------------------------------------------------------ formatting
const locale = 'id-ID';
export const fmt = {
  number: (v, digits = 0) => (v === null || v === undefined || v === '' ? '—' : Number(v).toLocaleString(locale, { minimumFractionDigits: 0, maximumFractionDigits: digits })),
  qty: (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString(locale, { maximumFractionDigits: 4 })),
  money(v, currency = 'IDR') {
    if (v === null || v === undefined || v === '') return '—';
    const n = Number(v);
    try { return n.toLocaleString(locale, { style: 'currency', currency, minimumFractionDigits: currency === 'IDR' ? 0 : 2, maximumFractionDigits: 2 }); } catch { return `${currency} ${n.toLocaleString(locale)}`; }
  },
  compact(v, currency) {
    const n = Number(v) || 0;
    const abs = Math.abs(n);
    const unit = abs >= 1e12 ? ['T', 1e12] : abs >= 1e9 ? ['M', 1e9] : abs >= 1e6 ? ['jt', 1e6] : abs >= 1e3 ? ['rb', 1e3] : ['', 1];
    const s = (n / unit[1]).toLocaleString(locale, { maximumFractionDigits: unit[1] === 1 ? 0 : 1 }) + (unit[0] ? ' ' + unit[0] : '');
    return currency === 'IDR' ? 'Rp ' + s : currency ? `${currency} ${s}` : s;
  },
  date(v) {
    if (!v) return '—';
    const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(v + 'T00:00:00') : new Date(v);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(locale, { day: '2-digit', month: 'short', year: 'numeric' });
  },
  datetime(v) { if (!v) return '—'; const d = new Date(v); return d.toLocaleString(locale, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); },
  ago(v) {
    if (!v) return '';
    const s = Math.round((Date.now() - new Date(v).getTime()) / 1000);
    if (s < 60) return 'baru saja';
    if (s < 3600) return `${Math.floor(s / 60)} menit lalu`;
    if (s < 86400) return `${Math.floor(s / 3600)} jam lalu`;
    if (s < 86400 * 7) return `${Math.floor(s / 86400)} hari lalu`;
    return fmt.date(v);
  },
  month(v) { const [y, m] = String(v).split('-'); return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString(locale, { month: 'short', year: '2-digit' }); },
  initials(name) { return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase(); },
};
// Local calendar date (not UTC: between 00:00 and 07:00 WIB the UTC date is still yesterday).
/** The user guide (PDF, built from docs/user-guide with npm run guide:build). */
export const USER_GUIDE = { url: '/assets/docs/panduan-pengguna-orva.pdf', file: 'Panduan-Pengguna-ORVA.pdf' };
/** Download the user guide. */
export function downloadUserGuide() { const a = document.createElement('a'); a.href = USER_GUIDE.url; a.download = USER_GUIDE.file; document.body.appendChild(a); a.click(); a.remove(); }

export const today = () => new Date().toLocaleDateString('en-CA');

// ------------------------------------------------------------ API client
export class ApiError extends Error { constructor(status, message, details) { super(message); this.status = status; this.details = details; } }
export async function api(path, { method = 'GET', body, signal } = {}) {
  const res = await fetch(path, {
    method, signal, credentials: 'same-origin',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
    throw new ApiError(401, 'Sesi berakhir.');
  }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw new ApiError(res.status, data?.error || `Permintaan gagal (${res.status}).`, data?.details);
  return data;
}
export const qs = (params) => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.set(k, v);
  const s = u.toString();
  return s ? `?${s}` : '';
};

// ------------------------------------------------------------- feedback
let toastHost;
export function toast(message, type = 'success') {
  toastHost ||= document.body.appendChild(Object.assign(document.createElement('div'), { className: 'toasts', role: 'status' }));
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  render(el, html`${icon(type === 'error' ? 'alert' : 'checkCircle')}<span>${message}</span>`);
  toastHost.appendChild(el);
  setTimeout(() => el.remove(), type === 'error' ? 6000 : 3200);
}
export const toastError = (e) => toast(e?.message || String(e), 'error');

function trapEscape(close) {
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  return () => document.removeEventListener('keydown', onKey);
}

/** Generic modal. `body` is a template; returns { el, close }. */
export function openModal({ title, body, footer, wide = false, onClose }) {
  const overlay = document.createElement('div'); overlay.className = 'overlay';
  const modal = document.createElement('div'); modal.className = `modal${wide ? ' wide' : ''}`; modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true');
  render(modal, html`<div class="modal-head"><h3>${title}</h3><button class="btn ghost icon sm" data-close aria-label="Tutup">${icon('x')}</button></div>
    <div class="modal-body">${body}</div>${footer ? html`<div class="modal-foot">${footer}</div>` : ''}`);
  let untrap;
  const close = () => { untrap?.(); overlay.remove(); modal.remove(); onClose?.(); };
  untrap = trapEscape(close);
  overlay.addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) close(); });
  document.body.append(overlay, modal);
  setTimeout(() => { if (!modal.contains(document.activeElement)) modal.querySelector('input:not([type=hidden]), select, textarea, .btn.primary')?.focus(); }, 30);
  return { el: modal, close };
}

export function openDrawer({ title, body, footer, onClose }) {
  const overlay = document.createElement('div'); overlay.className = 'overlay';
  const drawer = document.createElement('aside'); drawer.className = 'drawer'; drawer.setAttribute('role', 'dialog'); drawer.setAttribute('aria-modal', 'true');
  render(drawer, html`<div class="drawer-head"><h3>${title}</h3><button class="btn ghost icon sm" data-close aria-label="Tutup">${icon('x')}</button></div>
    <div class="drawer-body">${body}</div>${footer ? html`<div class="drawer-foot">${footer}</div>` : ''}`);
  let untrap;
  const close = () => { untrap?.(); overlay.remove(); drawer.remove(); onClose?.(); };
  untrap = trapEscape(close);
  overlay.addEventListener('click', close);
  drawer.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) close(); });
  document.body.append(overlay, drawer);
  setTimeout(() => { if (!drawer.contains(document.activeElement)) drawer.querySelector('input:not([type=hidden]), select, textarea')?.focus(); }, 30);
  return { el: drawer, close };
}

/** Confirmation dialog, optionally asking for a reason. Resolves to false or { reason }. */
export function confirmDialog({ title, message, confirmLabel = 'Lanjutkan', danger = false, reason = false, reasonLabel = 'Alasan', reasonRequired = true }) {
  return new Promise((resolve) => {
    let done = false;
    const m = openModal({
      title,
      body: html`<p style="margin:0 0 ${reason ? '14px' : '0'}">${message}</p>
        ${reason ? html`<div class="field"><label for="cd-reason">${reasonLabel}${reasonRequired ? html`<span class="req">*</span>` : ''}</label><textarea id="cd-reason" class="input" maxlength="500"></textarea><span class="err hidden" id="cd-err">Wajib diisi.</span></div>` : ''}`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn ${danger ? 'danger' : 'primary'}" data-ok>${confirmLabel}</button>`,
      onClose: () => { if (!done) resolve(false); },
    });
    m.el.querySelector('[data-ok]').addEventListener('click', () => {
      const value = reason ? m.el.querySelector('#cd-reason').value.trim() : '';
      if (reason && reasonRequired && !value) { m.el.querySelector('#cd-err').classList.remove('hidden'); return; }
      done = true; m.close(); resolve({ reason: value });
    });
  });
}

/** Run an async action on a button with a busy state and error toast. */
export async function busy(button, fn) {
  if (button?.dataset.busy) return undefined;
  const label = button?.innerHTML;
  if (button) { button.dataset.busy = '1'; button.setAttribute('aria-disabled', 'true'); button.innerHTML = '<span class="spin"></span>' + label; }
  try { return await fn(); } catch (e) { toastError(e); return undefined; } finally {
    if (button && button.isConnected) { delete button.dataset.busy; button.removeAttribute('aria-disabled'); button.innerHTML = label; }
  }
}

/** Floating menu anchored to an element. items: [{label, icon, on, action}] | {sep:true} | {heading}. */
export function openMenu(anchor, items, { align = 'right' } = {}) {
  closeMenus();
  const menu = document.createElement('div'); menu.className = 'menu'; menu.dataset.menu = '1';
  render(menu, items.map((it, i) => it.sep ? html`<hr>` : it.heading ? html`<div class="menu-label">${it.heading}</div>`
    : html`<button class="menu-item ${it.on ? 'on' : ''}" data-i="${i}">${it.icon ? icon(it.icon, 'sm') : ''}<span class="grow">${it.label}</span>${it.hint ? html`<small class="subtle">${it.hint}</small>` : ''}</button>`));
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.top = `${r.bottom + 6 + window.scrollY}px`;
  if (align === 'right') menu.style.right = `${Math.max(8, document.documentElement.clientWidth - r.right)}px`; else menu.style.left = `${r.left}px`;
  menu.addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (!b) return; closeMenus(); items[Number(b.dataset.i)].action?.(); });
  setTimeout(() => document.addEventListener('click', closeMenus, { once: true }), 0);
}
export function closeMenus() { $$('[data-menu]').forEach((m) => m.remove()); }

export function debounce(fn, ms = 250) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

// -------------------------------------------------------------- router
const routes = [];
export function route(pattern, handler) {
  const names = [];
  const re = new RegExp('^' + pattern.replace(/:([a-z_]+)/g, (_, n) => { names.push(n); return '([^/]+)'; }) + '/?$');
  routes.push({ re, names, handler });
}
export function matchRoute(pathname) {
  for (const r of routes) {
    const m = pathname.match(r.re);
    if (m) return { handler: r.handler, params: Object.fromEntries(r.names.map((n, i) => [n, decodeURIComponent(m[i + 1])])) };
  }
  return null;
}
let onNavigate = () => {};
export function setNavigateHandler(fn) { onNavigate = fn; }
export function navigate(to, { replace = false } = {}) {
  if (to === location.pathname + location.search) { onNavigate(); return; }
  history[replace ? 'replaceState' : 'pushState']({}, '', to);
  onNavigate();
}
/** Update the query string without re-rendering (list filters keep state on refresh). */
export function setQuery(params) {
  const url = new URL(location.href);
  for (const [k, v] of Object.entries(params)) { if (v === undefined || v === null || v === '') url.searchParams.delete(k); else url.searchParams.set(k, v); }
  history.replaceState({}, '', url.pathname + url.search);
}
export const query = () => Object.fromEntries(new URLSearchParams(location.search));
