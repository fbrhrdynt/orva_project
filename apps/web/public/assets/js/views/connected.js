// Connected Apps views: app list, app visitor dashboard, visitor history.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openModal, confirmDialog, busy, navigate, $, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, emptyState, errorState, loadingBlock, trendChart, barList } from '../components.js';
import { registerNav, can, state } from '../shell.js';

const M = 'connected';
const DEVICE = { mobile: 'HP', tablet: 'Tablet', desktop: 'Desktop', bot: 'Bot', lainnya: 'Lainnya' };
const KIND = { register: ['Pengunjung baru', 'green'], visit: ['Kunjungan', 'blue'], rename: ['Ganti nama', ''], action: ['Aksi', ''], signup: ['Daftar', 'green'], login: ['Login', 'blue'], logout: ['Logout', ''], login_failed: ['Login gagal', 'red'], active: ['Aktif', ''] };
const ICONS = ['link', 'calendar', 'truck', 'file', 'chart', 'building', 'users', 'grid', 'target', 'receipt', 'factory', 'kanban', 'layers', 'shield'];
registerNav(M, [{ items: [{ label: 'Aplikasi', href: '/connected', icon: 'link', match: /^\/connected/ }] }]);
const intFmt = (v) => (Number.isInteger(v) ? fmt.number(v) : '');

function keyModal(title, key) {
  const m = openModal({ title, body: html`<p>Kunci ini hanya ditampilkan <b>sekali</b>. Simpan di file environment server aplikasi (bukan di kode browser).</p><pre class="tool-pre" style="white-space:pre-wrap;word-break:break-all">${key}</pre>`,
    footer: html`<button class="btn primary" data-copy>${icon('copy', 'sm')} Salin kunci</button><button class="btn" data-close>Sudah disimpan</button>` });
  $('[data-copy]', m.el).addEventListener('click', async () => { try { await navigator.clipboard.writeText(key); toast('Kunci disalin'); } catch { toastError(new Error('Salin manual.')); } });
}
function appModal(a, done) {
  const m = openModal({ title: a ? `Ubah ${a.name}` : 'Hubungkan aplikasi', body: html`<div class="form-grid">
      <div class="field"><label>Nama<span class="req">*</span></label><input class="input" name="name" maxlength="120" value="${a?.name || ''}" placeholder="LS Receipt"></div>
      <div class="field"><label>Kode<span class="req">*</span></label><input class="input" name="slug" maxlength="40" value="${a?.slug || ''}" placeholder="receipt"></div>
      <div class="field full"><label>URL</label><input class="input" name="url" value="${a?.url || ''}" placeholder="https://receipt.febro.id"></div>
      <div class="field full"><label>Deskripsi</label><input class="input" name="description" maxlength="500" value="${a?.description || ''}"></div>
      <div class="field"><label>Jenis</label><select class="input" name="kind"><option value="visitors" ${a?.kind !== 'accounts' ? raw('selected') : ''}>Pengunjung (tanpa akun, isi nama)</option><option value="accounts" ${a?.kind === 'accounts' ? raw('selected') : ''}>Akun (daftar & login)</option></select></div>
      <div class="field"><label>Ikon</label><select class="input" name="icon">${ICONS.map((i) => html`<option ${i === (a?.icon || 'link') ? raw('selected') : ''}>${i}</option>`)}</select></div>
      <div class="field full"><label>Tampil di workspace</label><select class="input" name="workspace_key"><option value="">Sama dengan Connected Apps</option>${(state.me.workspaces || []).map((w) => html`<option value="${w.key}" ${a?.workspace_key === w.key ? raw('selected') : ''}>${w.name}</option>`)}</select></div>
      <div class="field full"><label class="row"><input type="checkbox" name="show_in_launcher" ${a?.show_in_launcher === false ? '' : raw('checked')}> Tampilkan di launcher & sidebar workspace</label></div>
      ${a ? html`<div class="field"><label>Status</label><select class="input" name="status"><option value="active" ${a.status === 'active' ? raw('selected') : ''}>Aktif (log dicatat)</option><option value="paused" ${a.status === 'paused' ? raw('selected') : ''}>Dijeda (log diabaikan)</option></select></div>` : ''}
    </div><div class="callout red hidden" data-err style="margin-top:10px"></div>`,
  footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
  const v = (n) => $(`[name=${n}]`, m.el)?.value;
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const body = { name: v('name'), slug: v('slug'), url: v('url'), description: v('description'), status: v('status'), kind: v('kind'), icon: v('icon'), show_in_launcher: $('[name=show_in_launcher]', m.el).checked, workspace_key: v('workspace_key') || null };
      const r = await api(`/api/connected/apps${a ? '/' + a.id : ''}`, { method: a ? 'PATCH' : 'POST', body });
      m.close(); done(r.data);
      if (!a) keyModal('Kunci log aplikasi', r.data.key);
    } catch (err) { const b = $('[data-err]', m.el); b.textContent = err.message; b.classList.remove('hidden'); }
  }));
}

export async function list(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Connected Apps' }], title: 'Connected Apps', description: 'Aplikasi web di luar ORVA yang mengirim log pengunjung ke sini.',
    actions: can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Hubungkan aplikasi</button>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  $('[data-new]', el)?.addEventListener('click', () => appModal(null, () => list(el)));
  let rows;
  try { rows = (await api('/api/connected/apps')).data; } catch (err) { render($('[data-body]', el), errorState(err.message)); return; }
  render($('[data-body]', el), rows.length ? html`<div class="grid g-3">${rows.map((a) => html`<a class="card lab-card" href="/connected/${a.id}">
      <div class="row" style="justify-content:space-between"><b class="lab-title">${a.name}</b>${a.status === 'active' ? badge('Aktif', 'green') : badge('Dijeda', 'amber')}</div>
      <span class="muted small">${a.url || a.slug}</span>
      ${a.kind === 'accounts' ? html`<span class="small">${fmt.number(a.signups_week)} daftar · ${fmt.number(a.logins_week)} login (7 hari)</span>` : ''}<div class="grid g-3" style="gap:8px;margin-top:6px"><div><span class="label">Hari ini</span><b style="display:block;font-size:20px">${fmt.number(a.today)}</b></div><div><span class="label">7 hari</span><b style="display:block;font-size:20px">${fmt.number(a.week)}</b></div><div><span class="label">Total</span><b style="display:block;font-size:20px">${fmt.number(a.visitors)}</b></div></div>
      <span class="muted small" style="margin-top:auto">${a.last_event_at ? `Aktivitas terakhir ${fmt.ago(a.last_event_at)}` : 'Belum ada log'}</span></a>`)}</div>`
    : html`<div class="card">${emptyState({ icon: 'link', title: 'Belum ada aplikasi terhubung', text: 'Hubungkan aplikasi web untuk mencatat siapa yang berkunjung.' })}</div>`);
}

export async function detail(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let a; let events;
  try { [a, events] = await Promise.all([api(`/api/connected/apps/${id}`).then((r) => r.data), api(`/api/connected/apps/${id}/events`).then((r) => r.data)]); }
  catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const last7 = a.daily.slice(-7);
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Connected Apps', href: '/connected' }, { label: a.name }], title: a.name, description: a.url || a.description,
    actions: html`${a.url ? html`<a class="btn" href="${a.url}" target="_blank" rel="noopener">${icon('link', 'sm')} Buka</a>` : ''}${can(M, 'update') ? html`<button class="btn" data-edit>${icon('edit', 'sm')} Ubah</button><button class="btn" data-rotate>Ganti kunci</button>` : ''}${can(M, 'delete') ? html`<button class="btn ghost" data-del aria-label="Hapus">${icon('trash', 'sm')}</button>` : ''}` })}
    <div class="grid g-4" style="margin-bottom:16px">${kpiCard({ label: 'Pengunjung hari ini', value: fmt.number(a.daily.at(-1)?.visitors || 0), icon: 'users' })}${kpiCard({ label: 'Pengunjung 7 hari', value: fmt.number(a.week), hint: 'orang berbeda', icon: 'chart' })}
      ${kpiCard({ label: 'Pengunjung baru 7 hari', value: fmt.number(last7.reduce((n, d) => n + d.new, 0)), icon: 'plus' })}${kpiCard({ label: 'Total pengunjung', value: fmt.number(a.visitors), hint: `${fmt.number(a.visits)} kunjungan`, icon: 'id' })}</div>
    <div class="grid g-main" style="margin-bottom:16px"><div class="card"><div class="card-head"><h3>Pengunjung per hari (30 hari)</h3></div><div class="card-body">${trendChart(a.daily.map((d) => ({ ...d, label: d.day.slice(8) })), (a.kind === 'accounts' ? [{ key: 'visitors', label: 'Pengguna aktif' }, { key: 'new', label: 'Daftar' }, { key: 'logins', label: 'Login' }] : [{ key: 'visitors', label: 'Pengunjung' }, { key: 'new', label: 'Baru' }]), { kind: 'column', format: intFmt })}</div></div>
      <div class="card"><div class="card-head"><h3>Perangkat</h3></div><div class="card-body">${a.devices.length ? barList(a.devices.map((d) => ({ label: DEVICE[d.device_type] || d.device_type, value: d.count }))) : html`<p class="muted small">Belum ada data.</p>`}</div></div></div>
    <h3 style="margin:0 0 10px">Pengunjung</h3><div data-table style="margin-bottom:16px"></div>
    <div class="card"><div class="card-head"><h3>Log terbaru</h3></div><div class="card-body flush">${events.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Waktu</th><th>Pengunjung</th><th>Event</th><th>Halaman</th><th>Perangkat</th><th>IP</th></tr></thead><tbody>
      ${events.map((e) => html`<tr class="clickable" data-v="${e.visitor_id}"><td class="nowrap">${fmt.datetime(e.created_at)}</td><td><b>${e.name || e.email || '(tanpa nama)'}</b>${e.email && e.name ? html`<div class="secondary-text">${e.email}</div>` : ''}</td><td>${badge(...(KIND[e.kind] || [e.kind, '']))}${e.detail ? html`<div class="secondary-text">${e.detail}</div>` : ''}</td><td>${e.path || '—'}</td><td>${e.browser} · ${e.os}</td><td class="small">${e.ip}</td></tr>`)}</tbody></table></div>`
      : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada log. Pasang kunci log di server aplikasi.</p>`}</div></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nama, browser, OS atau IP…', limit: 25,
    filters: [{ key: 'device', label: 'Perangkat', options: ['mobile', 'tablet', 'desktop', 'bot'].map((k) => ({ value: k, label: DEVICE[k] })) }],
    columns: [
      { label: 'Nama', render: (v) => html`<b>${v.name || v.email || '(tanpa nama)'}</b><div class="secondary-text">${v.email || [v.language, v.timezone].filter(Boolean).join(' · ')}</div>` },
      { label: 'Perangkat', render: (v) => html`${DEVICE[v.device_type] || v.device_type || '—'}<div class="secondary-text">${v.browser} · ${v.os}${v.screen ? ` · ${v.screen}` : ''}</div>` },
      { label: 'Kunjungan', align: 'num', render: (v) => fmt.number(v.visits) },
      { label: 'Login', render: (v) => (v.logins ? html`${fmt.number(v.logins)}× <div class="secondary-text">${v.login_method || ''} · ${fmt.ago(v.last_login_at)}</div>` : '—') },
      { label: 'Pertama', render: (v) => fmt.datetime(v.first_seen) },
      { label: 'Terakhir', render: (v) => html`${fmt.ago(v.last_seen)}<div class="secondary-text">${v.last_ip}</div>` },
    ],
    fetch: (p, signal) => api(`/api/connected/apps/${id}/visitors` + qs(p), { signal }),
    rowLink: (v) => `/connected/${id}/visitors/${v.id}`,
    empty: { icon: 'users', title: 'Belum ada pengunjung' },
  });
  el.addEventListener('click', async (e) => {
    const tr = e.target.closest('tr[data-v]'); if (tr?.dataset.v) navigate(`/connected/${id}/visitors/${tr.dataset.v}`);
    if (e.target.closest('[data-edit]')) appModal(a, () => detail(el, id));
    if (e.target.closest('[data-rotate]') && await confirmDialog({ title: 'Ganti kunci log?', message: 'Kunci lama langsung tidak berlaku. Pasang kunci baru di server aplikasi supaya log tetap tercatat.', confirmLabel: 'Ganti kunci', danger: true })) {
      try { keyModal('Kunci log baru', (await api(`/api/connected/apps/${id}/rotate-key`, { method: 'POST', body: {} })).data.key); } catch (err) { toastError(err); }
    }
    if (e.target.closest('[data-del]') && await confirmDialog({ title: `Hapus ${a.name}?`, message: 'Semua log pengunjung aplikasi ini ikut terhapus.', confirmLabel: 'Hapus', danger: true })) {
      try { await api(`/api/connected/apps/${id}`, { method: 'DELETE' }); navigate('/connected'); } catch (err) { toastError(err); }
    }
  });
}

export async function visitor(el, id, vid) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let v;
  try { v = (await api(`/api/connected/apps/${id}/visitors/${vid}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: [{ label: 'Connected Apps', href: '/connected' }, { label: 'Aplikasi', href: `/connected/${id}` }, { label: v.name || 'Pengunjung' }], title: v.name || '(tanpa nama)', description: `${fmt.number(v.visits)} kunjungan · pertama ${fmt.datetime(v.first_seen)} · terakhir ${fmt.ago(v.last_seen)}`,
    actions: can(M, 'delete') ? html`<button class="btn ghost" data-del>${icon('trash', 'sm')} Hapus pengunjung</button>` : '' })}
    <div class="grid g-2"><div class="card"><div class="card-head"><h3>Perangkat</h3></div><div class="card-body"><dl class="kv">${v.email ? html`<dt>Email</dt><dd>${v.email}</dd>` : ''}${v.account_ref ? html`<dt>ID akun</dt><dd class="small">${v.account_ref}</dd>` : ''}${v.logins ? html`<dt>Login</dt><dd>${fmt.number(v.logins)}× · terakhir ${fmt.datetime(v.last_login_at)}${v.login_method ? ` · ${v.login_method}` : ''}</dd>` : ''}<dt>Jenis</dt><dd>${DEVICE[v.device_type] || '—'}</dd><dt>Browser</dt><dd>${v.browser}</dd><dt>Sistem operasi</dt><dd>${v.os}</dd><dt>Layar</dt><dd>${v.screen || '—'}</dd>
      <dt>Bahasa</dt><dd>${v.language || '—'}</dd><dt>Zona waktu</dt><dd>${v.timezone || '—'}</dd><dt>IP pertama</dt><dd>${v.first_ip || '—'}</dd><dt>IP terakhir</dt><dd>${v.last_ip || '—'}</dd><dt>User agent</dt><dd class="small" style="word-break:break-all">${v.user_agent}</dd></dl></div></div>
    <div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body flush"><ul class="list-plain">${v.events.map((e) => html`<li style="padding:10px 18px;display:flex;gap:10px;align-items:flex-start"><span style="min-width:150px" class="small muted">${fmt.datetime(e.created_at)}</span><span class="grow">${badge(...(KIND[e.kind] || [e.kind, '']))} ${e.path || ''}${e.detail ? html`<div class="secondary-text">${e.detail}</div>` : ''}${e.referrer ? html`<div class="secondary-text">dari ${e.referrer}</div>` : ''}</span><span class="small muted">${e.ip}</span></li>`)}</ul></div></div></div></div>`);
  $('[data-del]', el)?.addEventListener('click', async () => {
    if (!await confirmDialog({ title: 'Hapus pengunjung ini?', message: 'Nama, perangkat dan riwayatnya dihapus. Bila ia berkunjung lagi dari perangkat yang sama, ia tercatat sebagai pengunjung tanpa nama.', confirmLabel: 'Hapus', danger: true })) return;
    try { await api(`/api/connected/apps/${id}/visitors/${vid}`, { method: 'DELETE' }); navigate(`/connected/${id}`); } catch (err) { toastError(err); }
  });
}

export function routes(route, guard) {
  route('/connected', guard(M, list));
  route('/connected/:id', guard(M, (el, p) => detail(el, p.id)));
  route('/connected/:id/visitors/:vid', guard(M, (el, p) => visitor(el, p.id, p.vid)));
}
