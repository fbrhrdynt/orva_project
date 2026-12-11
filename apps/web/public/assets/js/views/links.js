// Short Links views: list with status filter, create/edit, detail with QR and
// 30-day click chart.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openModal, confirmDialog, busy, navigate, $, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, errorState, loadingBlock, trendChart } from '../components.js';
import { registerNav, can } from '../shell.js';

const M = 'links';
const STATE = { active: ['Aktif', 'green'], expired: ['Kedaluwarsa', 'amber'], disabled: ['Nonaktif', ''] };
registerNav(M, [{ items: [{ label: 'Semua link', href: '/links', icon: 'link', match: /^\/links/ }] }]);
const copy = async (t) => { try { await navigator.clipboard.writeText(t); toast('Disalin'); } catch { toastError(new Error('Salin manual: ' + t)); } };
const dateInput = (d) => (d ? new Date(d).toLocaleDateString('en-CA') : '');

function linkModal(existing, done) {
  const m = openModal({ title: existing ? `Ubah /s/${existing.code}` : 'Short link baru', body: html`<div class="form-grid">
      <div class="field full"><label>URL tujuan<span class="req">*</span></label><input class="input" name="url" type="url" maxlength="2048" placeholder="https://…" value="${existing?.target_url || ''}"></div>
      ${existing ? '' : html`<div class="field"><label>Alias (opsional)</label><input class="input" name="alias" maxlength="40" placeholder="mis. promo-desember"><span class="help">Huruf, angka, - dan _. Kosong = kode acak.</span></div>`}
      <div class="field"><label>Judul / catatan</label><input class="input" name="title" maxlength="160" value="${existing?.title || ''}"></div>
      ${existing ? html`<div class="field"><label>Berlaku sampai</label><input class="input" type="date" name="expires" value="${dateInput(existing.expires_at)}"><span class="help">Kosong = tanpa batas.</span></div>`
      : html`<div class="field"><label>Masa aktif</label><select class="input" name="days"><option value="">Tanpa batas</option>${[7, 30, 90, 180, 365].map((d) => html`<option value="${d}" ${d === 365 ? raw('selected') : ''}>${d} hari</option>`)}</select></div>`}
    </div><div class="callout red hidden" data-err style="margin-top:10px"></div>`,
  footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>${existing ? 'Simpan' : 'Buat link'}</button>` });
  const v = (n) => $(`[name=${n}]`, m.el)?.value.trim();
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      let r;
      if (existing) r = await api(`/api/links/links/${existing.id}`, { method: 'PATCH', body: { url: v('url'), title: v('title'), expires_at: v('expires') ? `${v('expires')}T23:59:59+07:00` : null } });
      else r = await api('/api/links/links', { method: 'POST', body: { url: v('url'), alias: v('alias') || undefined, title: v('title'), days: v('days') || null } });
      m.close();
      if (!existing) { copy(r.data.short_url); toast(`Link dibuat & disalin: ${r.data.short_url}`); }
      else toast('Link disimpan');
      done(r.data);
    } catch (err) { const b = $('[data-err]', m.el); b.textContent = err.message; b.classList.remove('hidden'); }
  }));
}

export async function list(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Short Links' }], title: 'Short Links', description: 'URL pendek di orva.febro.id/s/… dengan QR dan statistik klik.',
    actions: can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Link baru</button>` : '' })}<div class="grid g-4" data-kpi style="margin-bottom:16px"></div><div data-table></div></div>`);
  api('/api/links/overview').then(({ data: o }) => render($('[data-kpi]', el), html`${kpiCard({ label: 'Link aktif', value: fmt.number(o.active), hint: `${fmt.number(o.total)} total`, icon: 'link' })}${kpiCard({ label: 'Total klik', value: fmt.number(o.clicks), icon: 'target' })}${kpiCard({ label: 'Klik 7 hari', value: fmt.number(o.clicks_week), icon: 'chart' })}`)).catch(() => {});
  const t = new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari kode, judul atau URL…',
    filters: [{ key: 'status', label: 'Status', options: [{ value: 'active', label: 'Aktif' }, { value: 'expired', label: 'Kedaluwarsa' }, { value: 'disabled', label: 'Nonaktif' }] }],
    columns: [
      { label: 'Short link', render: (x) => html`<a class="primary-text" href="/links/${x.id}">/s/${x.code}</a><div class="secondary-text">${x.title || ''}</div>` },
      { label: 'Tujuan', render: (x) => html`<span class="ellipsis" style="display:inline-block;max-width:360px" title="${x.target_url}">${x.target_url}</span>` },
      { label: 'Klik', align: 'num', render: (x) => fmt.number(x.clicks) },
      { label: 'Berlaku', render: (x) => (x.expires_at ? fmt.date(x.expires_at) : 'Tanpa batas') },
      { label: 'Status', render: (x) => badge(...STATE[x.state]) },
      { label: '', render: (x) => html`<button class="btn ghost sm icon" data-copy="${x.short_url}" aria-label="Salin ${x.short_url}">${icon('copy', 'sm')}</button>` },
    ],
    rowLink: (x) => `/links/${x.id}`,
    fetch: (p, signal) => api('/api/links/links' + qs(p), { signal }),
    empty: { icon: 'link', title: 'Belum ada short link', text: 'Buat link pendek untuk dibagikan, lengkap dengan QR dan statistik klik.' },
  });
  el.addEventListener('click', (e) => {
    const c = e.target.closest('[data-copy]'); if (c) { e.preventDefault(); copy(c.dataset.copy); }
    if (e.target.closest('[data-new]')) linkModal(null, (l) => { t.reload(); if (l?.id) navigate(`/links/${l.id}`); });
  });
}

export async function detail(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let l;
  try { l = (await api(`/api/links/links/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const reload = () => detail(el, id);
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Short Links', href: '/links' }, { label: `/s/${l.code}` }], title: l.title || `/s/${l.code}`, description: l.target_url,
    actions: html`<button class="btn" data-copy>${icon('copy', 'sm')} Salin link</button>${can(M, 'update') ? html`<button class="btn" data-toggle>${l.status === 'active' ? 'Nonaktifkan' : 'Aktifkan'}</button><button class="btn" data-edit>${icon('edit', 'sm')} Ubah</button>` : ''}${can(M, 'delete') ? html`<button class="btn ghost" data-del>${icon('trash', 'sm')}</button>` : ''}` })}
    <div class="grid g-main"><div class="stack">
      <div class="card"><div class="card-head"><div><h3>Klik 30 hari terakhir</h3><p>${fmt.number(l.clicks)} klik total${l.last_clicked_at ? ` · terakhir ${fmt.ago(l.last_clicked_at)}` : ''}</p></div></div><div class="card-body">${trendChart(l.daily.map((d) => ({ ...d, label: fmt.date(d.day).replace(/ \d{4}$/, '') })), [{ key: 'clicks', label: 'Klik' }], { kind: 'column', format: (v) => (Number.isInteger(v) ? fmt.number(v) : '') })}</div></div>
      <div class="card"><div class="card-body"><dl class="kv"><dt>Short link</dt><dd><a href="${l.short_url}" target="_blank" rel="noopener">${l.short_url}</a></dd><dt>Tujuan</dt><dd style="word-break:break-all">${l.target_url}</dd><dt>Status</dt><dd>${badge(...STATE[l.state])}</dd>
        <dt>Berlaku sampai</dt><dd>${l.expires_at ? fmt.datetime(l.expires_at) : 'Tanpa batas'}</dd><dt>Dibuat</dt><dd>${fmt.datetime(l.created_at)}${l.source !== 'orva' ? ` · dipindahkan dari ${l.source}` : ''}</dd></dl></div></div></div>
      <div class="card"><div class="card-head"><h3>QR code</h3></div><div class="card-body qr-preview"><img src="/api/links/links/${l.id}/qr" alt="QR untuk ${l.short_url}" width="220" height="220">
        <div class="row" style="justify-content:center"><a class="btn sm" href="/api/links/links/${l.id}/qr?download=1">${icon('download', 'sm')} PNG</a><a class="btn sm" href="/api/links/links/${l.id}/qr?format=svg&download=1">${icon('download', 'sm')} SVG</a></div></div></div></div></div>`);
  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-copy]')) copy(l.short_url);
    if (e.target.closest('[data-edit]')) linkModal(l, reload);
    if (e.target.closest('[data-toggle]')) { try { await api(`/api/links/links/${l.id}`, { method: 'PATCH', body: { status: l.status === 'active' ? 'disabled' : 'active' } }); toast('Status diperbarui'); reload(); } catch (err) { toastError(err); } }
    if (e.target.closest('[data-del]') && await confirmDialog({ title: `Hapus /s/${l.code}?`, message: 'Link yang sudah dibagikan tidak akan bisa dibuka lagi dan kodenya bisa dipakai orang lain. Lebih aman menonaktifkan.', confirmLabel: 'Hapus', danger: true })) {
      try { await api(`/api/links/links/${l.id}`, { method: 'DELETE' }); toast('Link dihapus'); navigate('/links'); } catch (err) { toastError(err); }
    }
  });
}

export function routes(route, guard) {
  route('/links', guard(M, list));
  route('/links/:id', guard(M, (el, p) => detail(el, p.id)));
}
