// Migration Center views: overview (what may be deleted), subdomain map,
// former users, announcement emails.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openModal, openDrawer, confirmDialog, busy, navigate, $, $$, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, emptyState, errorState, loadingBlock } from '../components.js';
import { registerNav, can, state } from '../shell.js';

const M = 'migration';
export const SITE = {
  running: ['Masih jalan', 'amber', 'Aplikasi lama masih melayani subdomain ini.'],
  redirect_ready: ['Siap dialihkan', 'blue', 'Fitur sudah ada di ORVA; subdomain boleh dialihkan ke ORVA.'],
  redirected: ['Sudah dialihkan', 'blue', 'Subdomain mengalihkan pengunjung ke ORVA.'],
  deletable: ['Boleh dihapus', 'green', 'Tidak ada lagi yang bergantung pada subdomain ini.'],
  deleted: ['Sudah dihapus', '', 'Subdomain sudah dihapus.'],
  keep: ['Harus tetap', 'red', 'Masih dibutuhkan; jangan dihapus.'],
};
const CONTACT = { active: ['Aktif', 'green'], unsubscribed: ['Berhenti', ''], bounced: ['Bounce', 'red'], excluded: ['Dikecualikan', ''] };
const DELIVERY = { sent: ['Terkirim', 'green'], queued: ['Antre', 'blue'], sending: ['Mengirim', 'blue'], retry: ['Dicoba ulang', 'amber'], failed: ['Gagal', 'red'], pending: ['Belum dikirim', ''], unknown: ['—', ''] };
registerNav(M, [{ items: [
  { label: 'Ringkasan', href: '/migration', icon: 'home', match: /^\/migration\/?$/ },
  { label: 'Subdomain', href: '/migration/sites', icon: 'link' },
  { label: 'Pengguna lama', href: '/migration/contacts', icon: 'users' },
  { label: 'Pengumuman email', href: '/migration/announcements', icon: 'mail' },
] }]);
const crumbs = (label) => [{ label: 'Migration Center', href: '/migration' }, { label }];

export async function overview(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Migration Center' }], title: 'Migration Center', description: 'Pindahan aplikasi lama ke ORVA: siapa penggunanya, subdomain mana yang sudah bisa dihapus, dan pengumuman ke pengguna.',
    actions: can(M, 'create') ? html`<a class="btn primary" href="/migration/announcements/new">${icon('mail', 'sm')} Buat pengumuman</a>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  let o; let sites;
  try { [o, sites] = await Promise.all([api('/api/migration/overview').then((r) => r.data), api('/api/migration/sites').then((r) => r.data)]); } catch (err) { render($('[data-body]', el), errorState(err.message)); return; }
  const contacts = o.sources.reduce((a, s) => a + s.total, 0);
  const group = (st) => sites.filter((s) => st.includes(s.status));
  const siteList = (rows, empty) => (rows.length ? html`<ul class="list-plain">${rows.map((s) => html`<li><a class="li-link" href="/migration/sites"><span class="grow" style="min-width:0"><b>${s.host}</b><br><span class="muted small">${s.notes || s.purpose}</span></span>${s.new_url ? html`<span class="muted small nowrap">→ ${s.new_url}</span>` : ''}</a></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">${empty}</p>`);
  render($('[data-body]', el), html`
    ${o.email_configured ? '' : html`<div class="callout amber" style="margin-bottom:14px">${icon('mail', 'sm')} Email keluar organisasi ini belum diatur. Pengumuman baru bisa dikirim setelah SMTP diatur di Settings Center → Outgoing Mail.</div>`}
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Pengguna lama', value: fmt.number(contacts), hint: o.sources.map((s) => `${s.source_app}: ${s.total}`).join(' · ') || 'belum ada', link: '/migration/contacts', icon: 'users' })}
      ${kpiCard({ label: 'Subdomain boleh dihapus', value: fmt.number(o.sites.deletable || 0), tone: o.sites.deletable ? 'good' : '', link: '/migration/sites', icon: 'trash' })}
      ${kpiCard({ label: 'Siap / sudah dialihkan', value: fmt.number((o.sites.redirect_ready || 0) + (o.sites.redirected || 0)), link: '/migration/sites', icon: 'repeat' })}
      ${kpiCard({ label: 'Harus tetap', value: fmt.number(o.sites.keep || 0), tone: o.sites.keep ? 'warning' : '', link: '/migration/sites', icon: 'lock' })}
    </div>
    <div class="grid g-2">
      <div class="card"><div class="card-head"><div><h3>Boleh dihapus</h3><p>Hapus DNS record, server nginx dan sertifikatnya kapan saja.</p></div></div><div class="card-body flush">${siteList(group(['deletable']), 'Belum ada subdomain yang boleh dihapus.')}</div></div>
      <div class="card"><div class="card-head"><div><h3>Alihkan dulu, hapus nanti</h3><p>Dipakai di tautan/QR yang sudah tersebar. Alihkan ke ORVA, lalu hapus setelah pengumuman dan masa transisi.</p></div></div><div class="card-body flush">${siteList(group(['redirect_ready', 'redirected']), 'Tidak ada.')}</div></div>
      <div class="card"><div class="card-head"><div><h3>Harus tetap</h3><p>Masih dibutuhkan aplikasi lain.</p></div></div><div class="card-body flush">${siteList(group(['keep', 'running']), 'Tidak ada.')}</div></div>
      <div class="card"><div class="card-head"><div><h3>Pengumuman</h3><p>${o.announcements.sent ? `${o.announcements.sent} terkirim · terakhir ${fmt.ago(o.announcements.last_sent)}` : 'Belum ada pengumuman terkirim.'}</p></div><a class="btn sm" href="/migration/announcements">Kelola</a></div>
        <div class="card-body small muted">Kirim email ke pengguna lama bahwa layanan pindah ke ORVA, lengkap dengan alamat barunya. Setiap email berisi tautan berhenti berlangganan.</div></div>
    </div>`);
}

export async function sites(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs('Subdomain'), title: 'Peta subdomain', description: 'Subdomain lama, penggantinya di ORVA dan statusnya.',
    actions: can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Subdomain</button>` : '' })}<div class="card" data-body>${loadingBlock()}</div></div>`);
  const load = async () => {
    let rows;
    try { rows = (await api('/api/migration/sites')).data; } catch (err) { render($('[data-body]', el), errorState(err.message)); return; }
    render($('[data-body]', el), rows.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Subdomain</th><th>Fungsi</th><th>Di ORVA</th><th>Status</th><th>Catatan</th><th></th></tr></thead><tbody>
      ${rows.map((s) => html`<tr><td><b>${s.host}</b><div class="secondary-text">${s.source_app}</div></td><td>${s.purpose}</td><td>${s.new_url ? html`<a href="${s.new_url}">${s.new_url}</a>` : '—'}</td>
        <td>${can(M, 'update') ? html`<select class="input sm" data-status="${s.id}" aria-label="Status ${s.host}" style="min-width:150px">${Object.entries(SITE).map(([k, [l]]) => html`<option value="${k}" ${k === s.status ? raw('selected') : ''}>${l}</option>`)}</select>` : badge(SITE[s.status][0], SITE[s.status][1])}</td>
        <td class="small" style="max-width:340px;white-space:normal">${s.notes}</td><td>${can(M, 'update') ? html`<button class="btn sm ghost" data-edit="${s.id}">Ubah</button>` : ''}</td></tr>`)}</tbody></table></div>
      <div class="card-body small muted">${Object.entries(SITE).map(([, [l, t, h]]) => html`<span style="margin-right:14px">${badge(l, t)} ${h}</span>`)}</div>`
      : emptyState({ icon: 'link', title: 'Belum ada subdomain', text: 'Catat subdomain aplikasi lama yang dipindahkan ke ORVA.' }));
    $$('[data-status]', el).forEach((sel) => sel.addEventListener('change', async () => { try { await api(`/api/migration/sites/${sel.dataset.status}`, { method: 'PATCH', body: { status: sel.value } }); toast('Status disimpan'); } catch (err) { toastError(err); load(); } }));
    el.onclick = (e) => { const b = e.target.closest('[data-edit]'); if (b) siteDrawer(rows.find((r) => r.id === b.dataset.edit), load); if (e.target.closest('[data-new]')) siteDrawer(null, load); };
  };
  load();
}
function siteDrawer(s, done) {
  const d = openDrawer({ title: s ? s.host : 'Subdomain baru', body: html`<div class="form-grid">
      <div class="field full"><label>Subdomain<span class="req">*</span></label><input class="input" name="host" value="${s?.host || ''}" placeholder="tools.febro.id"></div>
      <div class="field full"><label>Aplikasi asal<span class="req">*</span></label><input class="input" name="source_app" value="${s?.source_app || ''}" placeholder="febro-ecosystem"></div>
      <div class="field full"><label>Fungsi</label><input class="input" name="purpose" maxlength="300" value="${s?.purpose || ''}"></div>
      <div class="field full"><label>Alamat di ORVA</label><input class="input" name="new_url" maxlength="500" value="${s?.new_url || ''}" placeholder="/utilities"></div>
      <div class="field full"><label>Status</label><select class="input" name="status">${Object.entries(SITE).map(([k, [l]]) => html`<option value="${k}" ${k === (s?.status || 'running') ? raw('selected') : ''}>${l}</option>`)}</select></div>
      <div class="field full"><label>Catatan</label><textarea class="input" name="notes" rows="4" maxlength="1000">${s?.notes || ''}</textarea></div></div><div class="callout red hidden" data-err style="margin-top:10px"></div>`,
  footer: html`${s && can(M, 'delete') ? html`<button class="btn ghost" data-del style="margin-right:auto">Hapus</button>` : ''}<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
  const v = (n) => $(`[name=${n}]`, d.el).value;
  $('[data-ok]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try { await api(`/api/migration/sites${s ? '/' + s.id : ''}`, { method: s ? 'PATCH' : 'POST', body: Object.fromEntries(['host', 'source_app', 'purpose', 'new_url', 'status', 'notes'].map((k) => [k, v(k)])) }); d.close(); toast('Disimpan'); done(); }
    catch (err) { const b = $('[data-err]', d.el); b.textContent = err.message; b.classList.remove('hidden'); }
  }));
  $('[data-del]', d.el)?.addEventListener('click', async () => { try { await api(`/api/migration/sites/${s.id}`, { method: 'DELETE' }); d.close(); done(); } catch (err) { toastError(err); } });
}

export async function contacts(el) {
  el = freshView(el);
  let sources = [];
  try { sources = (await api('/api/migration/overview')).data.sources.map((s) => s.source_app); } catch { /* filters stay empty */ }
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs('Pengguna lama'), title: 'Pengguna aplikasi lama', description: 'Nama dan email pengguna yang terdaftar di aplikasi lama. Password dan data login tidak dipindahkan.',
    actions: can(M, 'create') ? html`<button class="btn" data-new>${icon('plus', 'sm')} Tambah</button>` : '' })}<div data-table></div></div>`);
  const t = new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nama atau email…', limit: 50,
    filters: [{ key: 'source', label: 'Aplikasi', options: sources.map((s) => ({ value: s, label: s })) }, { key: 'status', label: 'Status', options: Object.entries(CONTACT).map(([value, [label]]) => ({ value, label })) }],
    columns: [
      { label: 'Nama', render: (x) => html`<b>${x.name || '—'}</b><div class="secondary-text">${x.email}</div>` },
      { label: 'Aplikasi', render: (x) => html`<span class="badge plain">${x.source_app}</span>` },
      { label: 'Terdaftar', render: (x) => (x.registered_at ? fmt.date(x.registered_at) : '—') },
      { label: 'Login', render: (x) => html`${x.login_method || '—'}${x.email_verified ? html`<div class="secondary-text">email terverifikasi</div>` : ''}` },
      { label: 'Akun ORVA', render: (x) => (x.has_orva_account ? badge('Sudah ada', 'green') : html`<span class="muted small">belum</span>`) },
      { label: 'Diumumkan', render: (x) => (x.last_announced_at ? fmt.date(x.last_announced_at) : '—') },
      { label: 'Status', render: (x) => badge(...CONTACT[x.status]) },
    ],
    fetch: (p, signal) => api('/api/migration/contacts' + qs(p), { signal }),
    onRowClick: (x) => can(M, 'update') && contactModal(x, () => t.reload()),
    empty: { icon: 'users', title: 'Belum ada pengguna lama', text: 'Pengguna aplikasi lama diimpor oleh pengelola server, atau ditambah manual.' },
  });
  $('[data-new]', el)?.addEventListener('click', () => contactModal(null, () => t.reload()));
}
function contactModal(c, done) {
  const m = openModal({ title: c ? c.email : 'Tambah pengguna lama', body: html`<div class="form-grid">
      ${c ? '' : html`<div class="field full"><label>Email<span class="req">*</span></label><input class="input" name="email" type="email"></div><div class="field full"><label>Aplikasi asal<span class="req">*</span></label><input class="input" name="source_app" value="febro-ecosystem"></div>`}
      <div class="field full"><label>Nama</label><input class="input" name="name" maxlength="160" value="${c?.name || ''}"></div>
      ${c ? html`<div class="field full"><label>Status</label><select class="input" name="status">${Object.entries(CONTACT).map(([k, [l]]) => html`<option value="${k}" ${k === c.status ? raw('selected') : ''}>${l}</option>`)}</select><span class="help">"Dikecualikan" = tidak dikirimi pengumuman (mis. akun uji coba).</span></div>` : ''}
      <div class="field full"><label>Catatan</label><input class="input" name="notes" maxlength="500" value="${c?.notes || ''}"></div></div><div class="callout red hidden" data-err style="margin-top:10px"></div>`,
  footer: html`${c && can(M, 'delete') ? html`<button class="btn ghost" data-del style="margin-right:auto">Hapus</button>` : ''}<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
  const v = (n) => $(`[name=${n}]`, m.el)?.value;
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      if (c) await api(`/api/migration/contacts/${c.id}`, { method: 'PATCH', body: { name: v('name'), status: v('status'), notes: v('notes') } });
      else await api('/api/migration/contacts', { method: 'POST', body: { email: v('email'), source_app: v('source_app'), name: v('name'), notes: v('notes') } });
      m.close(); toast('Disimpan'); done();
    } catch (err) { const b = $('[data-err]', m.el); b.textContent = err.message; b.classList.remove('hidden'); }
  }));
  $('[data-del]', m.el)?.addEventListener('click', async () => { try { await api(`/api/migration/contacts/${c.id}`, { method: 'DELETE' }); m.close(); done(); } catch (err) { toastError(err); } });
}

export async function announcements(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs('Pengumuman email'), title: 'Pengumuman email', description: 'Email ke pengguna lama tentang perpindahan ke ORVA.',
    actions: can(M, 'create') ? html`<a class="btn primary" href="/migration/announcements/new">${icon('plus', 'sm')} Pengumuman baru</a>` : '' })}<div class="card" data-body>${loadingBlock()}</div></div>`);
  let rows;
  try { rows = (await api('/api/migration/announcements')).data; } catch (err) { render($('[data-body]', el), errorState(err.message)); return; }
  render($('[data-body]', el), rows.length ? html`<ul class="list-plain">${rows.map((a) => html`<li><a class="li-link" href="/migration/announcements/${a.id}"><span class="grow"><b>${a.subject}</b><br><span class="muted small">${a.audience === 'all' ? 'Semua aplikasi' : a.audience} · ${a.status === 'sent' ? `terkirim ${fmt.datetime(a.sent_at)} ke ${a.recipient_count} orang` : `draft · ${fmt.ago(a.updated_at)}`}</span></span>${a.status === 'sent' ? badge('Terkirim', 'green') : badge('Draft')}</a></li>`)}</ul>`
    : emptyState({ icon: 'mail', title: 'Belum ada pengumuman', text: 'Buat pengumuman dari template; daftar alamat baru diisi otomatis dari peta subdomain.', action: can(M, 'create') ? html`<a class="btn primary" href="/migration/announcements/new">Buat pengumuman</a>` : '' }));
}

export async function announcement(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let a; let sources = [];
  try {
    sources = (await api('/api/migration/overview')).data.sources;
    if (id) a = (await api(`/api/migration/announcements/${id}`)).data;
    else { const t = (await api('/api/migration/template?audience=all')).data; a = { subject: t.subject, body: t.body, audience: 'all', status: 'draft', recipients: [] }; }
  } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const draft = a.status === 'draft';
  const total = (aud) => sources.filter((s) => aud === 'all' || s.source_app === aud).reduce((n, s) => n + s.active, 0);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs(id ? a.subject : 'Pengumuman baru'), title: id ? a.subject : 'Pengumuman baru', description: draft ? 'Tulis, kirim email uji ke diri sendiri, lalu kirim ke semua penerima.' : `Terkirim ${fmt.datetime(a.sent_at)} ke ${a.recipient_count} orang.`,
    actions: draft ? html`${id && can(M, 'delete') ? html`<button class="btn ghost" data-del>${icon('trash', 'sm')}</button>` : ''}<button class="btn" data-save>Simpan draft</button>${id ? html`<button class="btn" data-test>${icon('send', 'sm')} Kirim uji</button>` : ''}${id && can(M, 'approve') ? html`<button class="btn primary" data-send>${icon('send', 'sm')} Kirim ke semua</button>` : ''}` : '' })}
    <div class="callout red hidden" data-err style="margin-bottom:12px"></div>
    <div class="grid g-2">${draft ? html`<div class="card"><div class="card-body"><div class="form-grid">
        <div class="field full"><label>Penerima</label><select class="input" name="audience"><option value="all">Semua aplikasi (${total('all')} orang)</option>${sources.map((s) => html`<option value="${s.source_app}" ${s.source_app === a.audience ? raw('selected') : ''}>${s.source_app} (${s.active} orang)</option>`)}</select><span class="help">Hanya kontak berstatus Aktif; tiap email dikirim sekali walau terdaftar di beberapa aplikasi.</span></div>
        <div class="field full"><label>Subjek</label><input class="input" name="subject" maxlength="200" value="${a.subject}"></div>
        <div class="field full"><label>Isi email</label><textarea class="input" name="body" rows="20" maxlength="20000">${a.body}</textarea>
          <span class="help">Variabel: <code>{{name}}</code> <code>{{first_name}}</code> <code>{{email}}</code> <code>{{company}}</code> · <code>## Judul</code> · <code>- butir</code> · <code>[teks](https://…)</code> · tombol: <code>[[Teks tombol](https://…)]</code> · <code>**tebal**</code>. ${!id ? '' : html`<button class="btn sm ghost" data-template type="button">Isi ulang dari template</button>`}</span></div></div></div></div>` : ''}
      <div class="card"><div class="card-head"><h3>Pratinjau</h3>${draft ? html`<span class="muted small">disimpan → diperbarui</span>` : ''}</div>${a.preview_html ? html`<iframe class="mail-frame" sandbox="" srcdoc="${a.preview_html}" title="Pratinjau email"></iframe>` : html`<div class="card-body muted small">Simpan draft untuk melihat pratinjau.</div>`}</div>
      <div class="card ${draft ? '' : 'span-2'}"><div class="card-head"><h3>Penerima (${a.recipients.length})</h3></div><div class="card-body flush">${a.recipients.length ? html`<div class="table-wrap" style="max-height:420px;overflow:auto"><table class="data"><thead><tr><th>Nama</th><th>Email</th><th>Status</th></tr></thead><tbody>${a.recipients.map((r) => html`<tr><td>${r.name || '—'}</td><td>${r.email}</td><td>${badge(...(DELIVERY[r.delivery] || DELIVERY.unknown))}${r.last_error ? html`<div class="secondary-text">${r.last_error}</div>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">${id ? 'Tidak ada penerima aktif.' : 'Simpan draft untuk melihat daftar penerima.'}</p>`}</div></div></div></div>`);
  if (!draft) return;
  const v = (n) => $(`[name=${n}]`, el);
  const err = (m) => { const b = $('[data-err]', el); b.textContent = m || ''; b.classList.toggle('hidden', !m); };
  const save = async () => {
    const body = { subject: v('subject').value, body: v('body').value, audience: v('audience').value };
    const r = await api(`/api/migration/announcements${id ? '/' + id : ''}`, { method: id ? 'PUT' : 'POST', body });
    return id || r.data.id;
  };
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { err(''); const nid = await save(); toast('Draft disimpan'); if (!id) navigate(`/migration/announcements/${nid}`, { replace: true }); else announcement(el, id); } catch (x) { err(x.message); } }));
  $('[data-template]', el)?.addEventListener('click', async () => { try { const t = (await api(`/api/migration/template?audience=${encodeURIComponent(v('audience').value)}`)).data; v('body').value = t.body; } catch (x) { err(x.message); } });
  $('[data-test]', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => { try { err(''); await save(); const r = await api(`/api/migration/announcements/${id}/test`, { method: 'POST', body: { to: state.me.user.email } }); toast(`Email uji dikirim ke ${r.data.to}`); } catch (x) { err(x.message); } }));
  $('[data-send]', el)?.addEventListener('click', async (e) => {
    try { await save(); } catch (x) { err(x.message); return; }
    const n = total(v('audience').value);
    if (!await confirmDialog({ title: `Kirim ke ${n} orang?`, message: 'Pengumuman dikirim satu per satu lewat email keluar organisasi. Setelah dikirim, pengumuman tidak dapat diubah.', confirmLabel: 'Kirim sekarang' })) return;
    busy(e.currentTarget, async () => { try { const r = await api(`/api/migration/announcements/${id}/send`, { method: 'POST', body: {} }); toast(`Pengumuman diantrekan untuk ${r.data.recipients} orang`); announcement(el, id); } catch (x) { err(x.message); } });
  });
  $('[data-del]', el)?.addEventListener('click', async () => { if (!await confirmDialog({ title: 'Hapus draft?', message: 'Draft pengumuman akan dihapus.', confirmLabel: 'Hapus', danger: true })) return; try { await api(`/api/migration/announcements/${id}`, { method: 'DELETE' }); navigate('/migration/announcements'); } catch (x) { err(x.message); } });
}

export function routes(route, guard) {
  route('/migration', guard(M, overview));
  route('/migration/sites', guard(M, sites));
  route('/migration/contacts', guard(M, contacts));
  route('/migration/announcements', guard(M, announcements));
  route('/migration/announcements/new', guard(M, (el) => announcement(el, null), 'create'));
  route('/migration/announcements/:id', guard(M, (el, p) => announcement(el, p.id)));
}
