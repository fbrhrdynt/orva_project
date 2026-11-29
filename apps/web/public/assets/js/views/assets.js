// Asset Management views: overview, asset register, asset form/detail
// (depreciation schedule, maintenance, history), depreciation posting,
// maintenance planner, categories and printable asset labels.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, openModal, confirmDialog, busy, navigate, query, setQuery, $, $$, today, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, formFields, collect, validate, bindLookups, lookupFetcher, timeline, barList, emptyState, errorState, loadingBlock, tabs } from '../components.js';
import { registerNav, can, state, actionAllowed } from '../shell.js';

const M = 'assets';
const crumbs = (...rest) => [{ label: 'Assets', href: '/fixed-assets' }, ...rest];
const STATUS = { draft: ['Draft', ''], running: ['Aktif', 'green'], fully_depreciated: ['Habis disusutkan', 'teal'], disposed: ['Dilepas', 'red'] };
const METHOD = { straight_line: 'Garis lurus', declining_balance: 'Saldo menurun', none: 'Tidak disusutkan' };
const POSTING = { bank: 'Dibayar dari bank', cash: 'Dibayar tunai', payable: 'Hutang lain-lain (belum dibayar)', opening: 'Saldo awal (aset sebelum memakai ORVA)', none: 'Tidak dijurnal (sudah dicatat di Finance)' };
const MTYPE = { preventive: 'Preventif', corrective: 'Perbaikan', inspection: 'Inspeksi' };
const ym = (d) => d.slice(0, 7);
const errBox = (root, err) => { const b = $('[data-err]', root); if (!b) { toastError(err); return; } b.textContent = err.message; b.classList.remove('hidden'); };
const cur = () => state.me.organization.currency || 'IDR';

registerNav(M, [
  { items: [{ label: 'Overview', href: '/fixed-assets', icon: 'home', match: /^\/fixed-assets\/?$/ }] },
  { label: 'Aset', items: [{ label: 'Daftar Aset', href: '/fixed-assets/list', icon: 'box', match: /^\/fixed-assets\/(list|new|[0-9a-f-]{36})/ }, { label: 'Penyusutan', href: '/fixed-assets/depreciation', icon: 'chart' }] },
  { label: 'Perawatan', items: [{ label: 'Jadwal & Work Order', href: '/fixed-assets/maintenance', icon: 'wrench' }] },
  { label: 'Konfigurasi', items: [{ label: 'Kategori Aset', href: '/fixed-assets/categories', icon: 'layers' }] },
]);

// ---------------------------------------------------------------- overview
export async function overview(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Asset Overview', description: 'Nilai aset, penyusutan dan perawatan yang perlu ditindaklanjuti.',
    actions: can(M, 'create') ? html`<a class="btn primary" href="/fixed-assets/new">${icon('plus', 'sm')} Aset baru</a>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  let o;
  try { o = (await api('/api/assets/overview')).data; } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  const m = (await api('/api/assets/maintenance?days=14')).data;
  const c = o.currency;
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Nilai buku', value: fmt.compact(o.book_value, c), hint: `Harga perolehan ${fmt.compact(o.total_cost, c)}`, link: '/fixed-assets/list', icon: 'box' })}
      ${kpiCard({ label: 'Aset aktif', value: fmt.number(o.active_count), hint: Number(o.draft_count) ? `${o.draft_count} draft belum dikonfirmasi` : '', link: '/fixed-assets/list' })}
      ${kpiCard({ label: 'Penyusutan bulan ini', value: fmt.compact(o.month_depreciation, c), hint: Number(o.unposted_lines) ? `${o.unposted_lines} baris belum diposting` : 'sudah diposting', tone: Number(o.unposted_lines) ? 'warning' : '', link: '/fixed-assets/depreciation', icon: 'chart' })}
      ${kpiCard({ label: 'Perawatan terlambat', value: fmt.number(o.maintenance_overdue), hint: `${o.open_work_orders} work order terbuka`, tone: Number(o.maintenance_overdue) ? 'warning' : '', link: '/fixed-assets/maintenance', icon: 'wrench' })}
    </div>
    <div class="grid g-main"><div class="card"><div class="card-head"><h3>Nilai perolehan per kategori</h3></div><div class="card-body">${o.by_category.length ? barList(o.by_category.map((x) => ({ label: `${x.name} (${x.n})`, value: Number(x.cost) })), { format: (v) => fmt.compact(v, c) }) : html`<p class="muted small" style="margin:0">Belum ada aset aktif.</p>`}</div></div>
      <div class="card"><div class="card-head"><div><h3>Perawatan 14 hari ke depan</h3><p>${Number(o.warranty_expiring) ? `${o.warranty_expiring} garansi berakhir ≤ 60 hari` : ''}</p></div><a class="btn sm ghost" href="/fixed-assets/maintenance">Semua</a></div><div class="card-body flush">
        ${m.plans.length ? html`<ul class="list-plain">${m.plans.slice(0, 8).map((p) => html`<li><a class="li-link" href="/fixed-assets/${p.asset_id}?tab=maintenance"><span class="grow"><b>${p.name}</b><br><span class="muted small">${p.code} · ${p.asset_name}</span></span><b style="color:${p.next_due < today() ? 'var(--red)' : 'var(--amber)'}">${fmt.date(p.next_due)}</b></a></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada perawatan terjadwal.</p>`}</div></div></div>`);
}

// -------------------------------------------------------------- asset list
export async function list(el) {
  const cats = (await api('/api/assets/categories')).data;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Daftar Aset' }), title: 'Daftar Aset',
    actions: html`${can(M, 'export') ? html`<a class="btn" href="/api/assets/export/assets" download>${icon('download', 'sm')} Export CSV</a>` : ''}${can(M, 'create') ? html`<a class="btn primary" href="/fixed-assets/new">${icon('plus', 'sm')} Aset baru</a>` : ''}` })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari kode, nama, nomor seri, lokasi, pemegang…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'active', options: [{ value: 'active', label: 'Aktif & draft' }, { value: 'draft', label: 'Draft' }, { value: 'disposed', label: 'Dilepas' }, { value: 'all', label: 'Semua' }] },
      { key: 'category_id', label: 'Kategori', options: cats.map((c) => ({ value: c.id, label: c.name })) }],
    columns: [
      { label: 'Aset', render: (a) => html`<span class="primary-text">${a.name}</span><div class="secondary-text">${a.code}${a.serial_number ? ' · SN ' + a.serial_number : ''}</div>` },
      { label: 'Kategori', render: (a) => a.category_name },
      { label: 'Lokasi / pemegang', render: (a) => html`${a.location || '—'}<div class="secondary-text">${a.custodian_name || ''}</div>` },
      { label: 'Perolehan', align: 'num', render: (a) => html`${fmt.money(a.cost, a.currency)}<div class="secondary-text">${fmt.date(a.acquisition_date)}</div>` },
      { label: 'Nilai buku', align: 'num', render: (a) => html`<b>${fmt.money(a.book_value, a.currency)}</b>` },
      { label: 'Status', render: (a) => badge(...STATUS[a.status]) },
    ],
    fetch: (p, signal) => api('/api/assets/assets' + qs(p), { signal }),
    rowLink: (a) => `/fixed-assets/${a.id}`,
    empty: { icon: 'box', title: 'Belum ada aset', text: 'Daftarkan aset tetap perusahaan: laptop, kendaraan, mesin, bangunan.' },
  });
}

// --------------------------------------------------------------- the form
async function assetForm(el, existing = null) {
  el = freshView(el);
  render(el, html`<div class="page narrow">${loadingBlock()}</div>`);
  const cats = (await api('/api/assets/categories')).data.filter((c) => c.active || c.id === existing?.category_id);
  const locked = existing && existing.status !== 'draft';
  const general = [
    ...(existing ? [] : [{ name: 'code', label: 'Kode aset', max: 40, placeholder: 'Otomatis bila kosong' }]),
    { name: 'name', label: 'Nama aset', required: true, max: 200 },
    ...(locked ? [] : [{ name: 'category_id', label: 'Kategori', type: 'select', required: true, options: cats.map((c) => ({ value: c.id, label: `${c.name} · ${METHOD[c.method]}${c.method === 'none' ? '' : ` ${c.useful_life_months} bln`}` })) }]),
    { name: 'serial_number', label: 'Nomor seri', max: 120 }, { name: 'location', label: 'Lokasi', max: 200 },
    { name: 'custodian_employee_id', label: 'Pemegang (karyawan)', type: 'lookup', labelKey: 'custodian_name', lookup: { fetch: lookupFetcher('/api/assets/employees', (e) => ({ id: e.id, label: e.full_name, hint: [e.employee_number, e.department_name].filter(Boolean).join(' · ') })) } },
    { name: 'supplier_name', label: 'Pemasok', max: 200 }, { name: 'purchase_reference', label: 'Referensi pembelian (PO/tagihan)', max: 120 },
    { name: 'warranty_until', label: 'Garansi s.d.', type: 'date' }, { name: 'notes', label: 'Catatan', type: 'textarea', rows: 2 },
  ];
  const value = [
    { name: 'acquisition_date', label: 'Tanggal perolehan', type: 'date', required: true }, { name: 'in_service_date', label: 'Mulai dipakai', type: 'date', help: 'Penyusutan dimulai bulan ini.' },
    { name: 'cost', label: 'Harga perolehan', type: 'number', min: 1, required: true }, { name: 'salvage_value', label: 'Nilai sisa', type: 'number', min: 0 },
    { name: 'method', label: 'Metode penyusutan', type: 'select', options: Object.entries(METHOD).map(([v, l]) => ({ value: v, label: l })), help: 'Kosongkan untuk mengikuti kategori.' },
    { name: 'useful_life_months', label: 'Masa manfaat (bulan)', type: 'number', min: 1, help: 'Kosongkan untuk mengikuti kategori.' },
    { name: 'acquisition_posting', label: 'Pencatatan perolehan di Finance', type: 'select', required: true, full: true, options: Object.entries(POSTING).map(([v, l]) => ({ value: v, label: l })) },
  ];
  const opening = [{ name: 'opening_accumulated', label: 'Akumulasi penyusutan s.d. go-live', type: 'number', min: 0 }, { name: 'depreciation_start', label: 'Bulan pertama disusutkan di ORVA', type: 'month', help: 'Biasanya bulan go-live ORVA.' }];
  const values = existing || { acquisition_date: today(), acquisition_posting: 'bank' };
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Daftar Aset', href: '/fixed-assets/list' }, { label: existing ? existing.code : 'Baru' }), title: existing ? `Ubah ${existing.name}` : 'Aset baru',
    actions: html`<a class="btn" href="${existing ? `/fixed-assets/${existing.id}` : '/fixed-assets/list'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><h3>Data aset</h3></div><div class="card-body" data-g>${formFields(general, values)}</div></div>
    ${locked ? html`<div class="callout">${icon('lock', 'sm')} Nilai perolehan dan penyusutan terkunci setelah aset dikonfirmasi.</div>` : html`
    <div class="card" style="margin-bottom:16px"><div class="card-head"><h3>Nilai & penyusutan</h3></div><div class="card-body" data-v>${formFields(value, values)}</div></div>
    <div class="card ${values.acquisition_posting === 'opening' ? '' : 'hidden'}" data-opening-card><div class="card-head"><div><h3>Saldo awal</h3><p>Untuk aset yang dibeli sebelum memakai ORVA: penyusutan dilanjutkan dari akumulasi ini atas sisa masa manfaat.</p></div></div><div class="card-body" data-o>${formFields(opening, values)}</div></div>`}</div>`);
  bindLookups($('[data-g]', el), general);
  $('[name=acquisition_posting]', el)?.addEventListener('change', (e) => $('[data-opening-card]', el).classList.toggle('hidden', e.target.value !== 'opening'));
  $('[data-save]', el).addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
    const g = $('[data-g]', el); const v = collect(g, general); if (!validate(g, general, v)) return;
    if (!locked) { const vv = $('[data-v]', el); const x = collect(vv, value); if (!validate(vv, value, x)) return; Object.assign(v, x); if (x.acquisition_posting === 'opening') Object.assign(v, collect($('[data-o]', el), opening)); }
    else v.category_id = existing.category_id;
    for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
    try { const r = await api(`/api/assets/assets${existing ? '/' + existing.id : ''}`, { method: existing ? 'PUT' : 'POST', body: v }); toast('Aset disimpan'); navigate(`/fixed-assets/${existing ? existing.id : r.data.id}`, { replace: true }); }
    catch (err) { errBox(el, err); window.scrollTo({ top: 0 }); }
  }));
}
export const newAsset = (el) => assetForm(el);
export async function editAsset(el, id) { assetForm(el, (await api(`/api/assets/assets/${id}`)).data); }

// ------------------------------------------------------------- the detail
export async function asset(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let a;
  try { a = (await api(`/api/assets/assets/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const money = (v) => fmt.money(v, a.currency);
  const tab = query().tab || 'info';
  const A = [];
  if (a.status !== 'disposed' && can(M, 'update')) A.push(html`<a class="btn" href="/fixed-assets/${id}/edit">${icon('edit', 'sm')} Ubah</a>`);
  A.push(html`<a class="btn" href="/fixed-assets/${id}/label" target="_blank">${icon('printer', 'sm')} Label</a>`);
  if (a.status === 'draft' && can(M, 'delete')) A.push(html`<button class="btn ghost" data-act="delete">Hapus draft</button>`);
  if (a.status === 'draft' && a.can_approve) A.push(html`<button class="btn primary" data-act="confirm">${icon('check', 'sm')} Konfirmasi</button>`);
  if (['running', 'fully_depreciated'].includes(a.status) && a.can_approve && actionAllowed('assets.assets.dispose')) A.push(html`<button class="btn" data-dispose>${icon('logout', 'sm')} Lepas aset</button>`);
  const posted = a.schedule.filter((l) => l.posted_at).length;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Daftar Aset', href: '/fixed-assets/list' }, { label: a.code }), title: a.name, description: `${a.code} · ${a.category_name}${a.location ? ' · ' + a.location : ''}${a.custodian_name ? ' · dipegang ' + a.custodian_name : ''}`, actions: html`${badge(...STATUS[a.status])}${A}` })}
    ${a.status === 'draft' ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Draft: periksa jadwal penyusutan lalu konfirmasi. Konfirmasi mencatat perolehan di Finance (${POSTING[a.acquisition_posting]}) dan mengunci nilai aset.</div>` : ''}
    ${a.status === 'disposed' ? html`<div class="callout red" style="margin-bottom:14px">${a.disposal_type === 'sale' ? 'Dijual' : 'Dihapuskan'} per ${fmt.date(a.disposal_date)}${Number(a.disposal_proceeds) ? ` senilai ${money(a.disposal_proceeds)}` : ''}: ${a.disposal_reason}</div>` : ''}
    <div class="grid g-4" style="margin-bottom:14px">${kpiCard({ label: 'Harga perolehan', value: money(a.cost), hint: fmt.date(a.acquisition_date) })}${kpiCard({ label: 'Akumulasi penyusutan', value: money(a.accumulated), hint: a.method === 'none' ? 'Tidak disusutkan' : `${posted}/${a.schedule.length} bulan diposting` })}
      ${kpiCard({ label: 'Nilai buku', value: money(a.book_value), hint: Number(a.salvage_value) ? `Nilai sisa ${money(a.salvage_value)}` : '' })}${kpiCard({ label: 'Biaya perawatan', value: money(a.maintenance_cost), hint: `${a.logs.filter((l) => l.status === 'done').length} pekerjaan selesai` })}</div>
    ${tabs([{ key: 'info', label: 'Ringkasan' }, { key: 'schedule', label: 'Jadwal penyusutan', count: a.schedule.length }, { key: 'maintenance', label: 'Perawatan', count: a.logs.length }, { key: 'history', label: 'Riwayat' }], tab)}<div data-tab style="margin-top:14px"></div></div>`);
  $$('[data-tab]', el).forEach((b) => b.dataset.tab && b.addEventListener('click', () => { setQuery({ tab: b.dataset.tab }); asset(el, id); }));
  const body = $('div[data-tab]', el);
  const reload = () => asset(el, id);
  if (tab === 'info') render(body, html`<div class="card"><div class="card-body"><div class="doc-meta">
      <dl class="kv"><dt>Kategori</dt><dd>${a.category_name}</dd><dt>Nomor seri</dt><dd>${a.serial_number || '—'}</dd><dt>Lokasi</dt><dd>${a.location || '—'}</dd><dt>Pemegang</dt><dd>${a.custodian_name || '—'}</dd><dt>Pemasok</dt><dd>${a.supplier_name || '—'}</dd><dt>Ref. pembelian</dt><dd>${a.purchase_reference || '—'}</dd></dl>
      <dl class="kv"><dt>Mulai dipakai</dt><dd>${fmt.date(a.in_service_date)}</dd><dt>Metode</dt><dd>${METHOD[a.method]}${a.method === 'none' ? '' : ` · ${a.useful_life_months} bulan`}</dd><dt>Mulai disusutkan</dt><dd>${fmt.month(a.depreciation_start)}</dd>
        ${Number(a.opening_accumulated) ? html`<dt>Akumulasi awal</dt><dd>${money(a.opening_accumulated)}</dd>` : ''}<dt>Pencatatan</dt><dd>${POSTING[a.acquisition_posting]}</dd><dt>Garansi</dt><dd style="${a.warranty_until && a.warranty_until < today() ? 'color:var(--muted)' : ''}">${a.warranty_until ? fmt.date(a.warranty_until) : '—'}</dd></dl></div>
      ${a.notes ? html`<p class="small" style="margin:12px 0 0;white-space:pre-wrap">${a.notes}</p>` : ''}</div></div>`);
  if (tab === 'schedule') render(body, html`<div class="card">${a.schedule.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Periode</th><th class="num">Penyusutan</th><th class="num">Akumulasi</th><th class="num">Nilai buku</th><th>Status</th></tr></thead><tbody>
      ${a.schedule.map((l) => html`<tr style="${l.period === ym(today()) ? 'background:var(--blue-50)' : ''}"><td>${fmt.month(l.period)}</td><td class="num">${money(l.amount)}</td><td class="num">${money(l.accumulated)}</td><td class="num">${money(l.book_value)}</td><td>${l.posted_at ? badge(`Diposting ${l.batch_number || ''}`, 'green') : a.status === 'draft' ? badge('Rencana') : l.period <= ym(today()) ? badge('Belum diposting', 'amber') : badge('Terjadwal')}</td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'chart', title: a.method === 'none' ? 'Aset ini tidak disusutkan' : 'Tidak ada sisa penyusutan' })}</div>`);
  if (tab === 'history') render(body, html`<div class="card"><div class="card-body">${timeline(a.events)}</div></div>`);
  if (tab === 'maintenance') {
    const open = a.status !== 'disposed';
    render(body, html`<div class="grid g-main"><div class="card"><div class="card-head"><h3>Work order</h3>${open && can(M, 'create') ? html`<button class="btn sm primary" data-wo>${icon('plus', 'sm')} Work order</button>` : ''}</div>
      ${a.logs.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Pekerjaan</th><th>Tanggal</th><th class="num">Biaya</th><th>Status</th><th></th></tr></thead><tbody>${a.logs.map((l) => html`<tr><td><b>${l.title}</b><div class="secondary-text">${MTYPE[l.maintenance_type]}${l.vendor ? ' · ' + l.vendor : ''}${Number(l.downtime_hours) ? ` · downtime ${fmt.number(l.downtime_hours, 1)} jam` : ''}</div></td>
        <td class="nowrap">${fmt.date(l.done_date || l.scheduled_date)}</td><td class="num">${Number(l.cost) ? money(l.cost) : '—'}</td><td>${l.status === 'open' ? badge('Terbuka', l.scheduled_date < today() ? 'red' : 'amber') : l.status === 'done' ? badge('Selesai', 'green') : badge('Batal')}</td>
        <td>${l.status === 'open' && can(M, 'update') ? html`<button class="btn sm" data-done="${l.id}">Selesai</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada riwayat perawatan.</p>`}</div>
      <div class="card"><div class="card-head"><h3>Rencana preventif</h3>${open && can(M, 'update') ? html`<button class="btn sm" data-plan>${icon('plus', 'sm')} Rencana</button>` : ''}</div><div class="card-body flush">
        ${a.plans.length ? html`<ul class="list-plain">${a.plans.map((p) => html`<li style="${p.active ? '' : 'opacity:.55'}"><span class="grow"><b>${p.name}</b><br><span class="muted small">setiap ${p.interval_days} hari · berikutnya ${fmt.date(p.next_due)}</span></span>${p.active && open && can(M, 'create') ? html`<button class="btn sm ghost" data-wo-plan="${p.id}">Buat WO</button>` : ''}</li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada rencana. Contoh: servis kendaraan setiap 90 hari.</p>`}</div></div></div>`);
    bindMaintenance(body, a, reload);
  }
  $$('[data-act]', el).forEach((b) => b.addEventListener('click', async () => {
    const act = b.dataset.act;
    if (act === 'confirm' && !(await confirmDialog({ title: `Konfirmasi ${a.code}?`, message: `Nilai aset dikunci, ${a.schedule.length} bulan penyusutan dijadwalkan, dan perolehan dicatat: ${POSTING[a.acquisition_posting]}.`, confirmLabel: 'Konfirmasi' }))) return;
    if (act === 'delete' && !(await confirmDialog({ title: 'Hapus draft aset?', message: 'Data aset draft dihapus permanen.', danger: true, confirmLabel: 'Hapus' }))) return;
    busy(b, async () => { try { await api(`/api/assets/assets/${id}/actions/${act}`, { method: 'POST', body: {} }); toast(act === 'confirm' ? 'Aset dikonfirmasi' : 'Draft dihapus'); if (act === 'delete') navigate('/fixed-assets/list'); else reload(); } catch (err) { toastError(err); } });
  }));
  $('[data-dispose]', el)?.addEventListener('click', () => {
    const m = openModal({ title: `Lepas aset ${a.code}`, body: html`<div class="form-grid"><div class="field"><label>Jenis</label><select class="input" name="type"><option value="sale">Dijual</option><option value="scrap">Dihapuskan / rusak</option></select></div><div class="field"><label>Tanggal</label><input class="input" type="date" name="date" value="${today()}"></div>
      <div class="field" data-sale><label>Harga jual</label><input class="input num" type="number" min="0" name="proceeds"></div><div class="field" data-sale><label>Diterima ke</label><select class="input" name="method"><option value="bank">Bank</option><option value="cash">Kas</option></select></div>
      <div class="field full"><label>Alasan<span class="req">*</span></label><input class="input" name="reason" maxlength="500"></div></div>
      <p class="muted small">Penyusutan sampai bulan pelepasan diposting dulu. Nilai buku saat ini ${money(a.book_value)}; selisih dengan harga jual dicatat sebagai laba/rugi pelepasan.</p><div class="callout red hidden" data-err></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn danger" data-ok>Lepas aset</button>` });
    $('[name=type]', m.el).addEventListener('change', (e) => $$('[data-sale]', m.el).forEach((x) => x.classList.toggle('hidden', e.target.value !== 'sale')));
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const v = (n) => $(`[name=${n}]`, m.el).value;
      try { const r = await api(`/api/assets/assets/${id}/actions/dispose`, { method: 'POST', body: { type: v('type'), date: v('date'), proceeds: v('type') === 'sale' ? Number(v('proceeds')) : 0, method: v('method'), reason: v('reason') } }); m.close();
        toast(r.data.gain_loss >= 0 ? `Aset dilepas · laba ${money(r.data.gain_loss)}` : `Aset dilepas · rugi ${money(-r.data.gain_loss)}`); reload(); } catch (err) { errBox(m.el, err); }
    }));
  });
}

function bindMaintenance(root, a, reload) {
  const woModal = (planId = null) => {
    if (planId) { api(`/api/assets/assets/${a.id}/work-orders`, { method: 'POST', body: { plan_id: planId } }).then(() => { toast('Work order dibuat'); reload(); }).catch(toastError); return; }
    const m = openModal({ title: 'Work order baru', body: html`<div class="form-grid"><div class="field"><label>Jenis</label><select class="input" name="maintenance_type">${Object.entries(MTYPE).map(([k, l]) => html`<option value="${k}" ${k === 'corrective' ? raw('selected') : ''}>${l}</option>`)}</select></div><div class="field"><label>Tanggal</label><input class="input" type="date" name="scheduled_date" value="${today()}"></div>
      <div class="field full"><label>Judul<span class="req">*</span></label><input class="input" name="title" maxlength="200" placeholder="mis. Ganti ban depan"></div><div class="field full"><label>Vendor</label><input class="input" name="vendor" maxlength="200"></div><div class="field full"><label>Deskripsi</label><textarea class="input" name="description" rows="2"></textarea></div></div><div class="callout red hidden" data-err></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Buat</button>` });
    $('[data-ok]', m.el).addEventListener('click', async () => { const v = (n) => $(`[name=${n}]`, m.el).value; try { await api(`/api/assets/assets/${a.id}/work-orders`, { method: 'POST', body: { maintenance_type: v('maintenance_type'), scheduled_date: v('scheduled_date'), title: v('title'), vendor: v('vendor'), description: v('description') } }); m.close(); reload(); } catch (err) { errBox(m.el, err); } });
  };
  root.addEventListener('click', (e) => {
    if (e.target.closest('[data-wo]')) woModal();
    const wp = e.target.closest('[data-wo-plan]'); if (wp) woModal(wp.dataset.woPlan);
    const d = e.target.closest('[data-done]'); if (d) completeWorkOrder(d.dataset.done, a.logs.find((l) => l.id === d.dataset.done), reload);
    if (e.target.closest('[data-plan]')) {
      const m = openModal({ title: 'Rencana perawatan preventif', body: html`<div class="form-grid"><div class="field full"><label>Nama</label><input class="input" name="name" maxlength="160" placeholder="mis. Servis berkala"></div><div class="field"><label>Setiap (hari)</label><input class="input num" type="number" min="1" name="interval_days" value="90"></div><div class="field"><label>Jatuh tempo pertama</label><input class="input" type="date" name="next_due" value="${today()}"></div></div><div class="callout red hidden" data-err></div>`,
        footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
      $('[data-ok]', m.el).addEventListener('click', async () => { const v = (n) => $(`[name=${n}]`, m.el).value; try { await api(`/api/assets/assets/${a.id}/plans`, { method: 'POST', body: { name: v('name'), interval_days: Number(v('interval_days')), next_due: v('next_due') } }); m.close(); reload(); } catch (err) { errBox(m.el, err); } });
    }
  });
}

function completeWorkOrder(id, log, done) {
  const approve = can(M, 'approve');
  const m = openModal({ title: `Selesaikan: ${log?.title || 'work order'}`, body: html`<div class="form-grid"><div class="field"><label>Tanggal selesai</label><input class="input" type="date" name="done_date" value="${today()}"></div><div class="field"><label>Downtime (jam)</label><input class="input num" type="number" min="0" name="downtime_hours"></div>
    <div class="field"><label>Biaya</label><input class="input num" type="number" min="0" name="cost"></div><div class="field"><label>Pencatatan biaya</label><select class="input" name="payment_method"><option value="none">Tidak dijurnal</option>${approve ? html`<option value="bank">Dibayar dari bank</option><option value="cash">Dibayar tunai</option><option value="payable">Hutang lain-lain</option>` : ''}</select></div>
    <div class="field"><label>Vendor</label><input class="input" name="vendor" value="${log?.vendor || ''}" maxlength="200"></div><div class="field"><label>Pelaksana</label><input class="input" name="performed_by" maxlength="160"></div>
    <div class="field full"><label>Catatan pekerjaan</label><textarea class="input" name="description" rows="2">${log?.description || ''}</textarea></div></div><div class="callout red hidden" data-err></div>`,
  footer: html`<button class="btn ghost" data-cancel style="margin-right:auto">Batalkan WO</button><button class="btn" data-close>Tutup</button><button class="btn primary" data-ok>Selesai</button>` });
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const v = (n) => $(`[name=${n}]`, m.el).value;
    try { await api(`/api/assets/work-orders/${id}/actions/done`, { method: 'POST', body: { done_date: v('done_date'), cost: Number(v('cost')) || 0, payment_method: v('payment_method'), vendor: v('vendor'), performed_by: v('performed_by'), downtime_hours: Number(v('downtime_hours')) || 0, description: v('description') } }); m.close(); toast('Work order selesai'); done(); } catch (err) { errBox(m.el, err); } }));
  $('[data-cancel]', m.el).addEventListener('click', async () => { try { await api(`/api/assets/work-orders/${id}/actions/cancel`, { method: 'POST', body: {} }); m.close(); done(); } catch (err) { errBox(m.el, err); } });
}

// ------------------------------------------------------------ depreciation
export async function depreciation(el) {
  el = freshView(el);
  const upTo = query().up_to || ym(today());
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const d = (await api(`/api/assets/depreciation?up_to=${upTo}`)).data;
  const money = (v) => fmt.money(v, d.currency);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Penyusutan' }), title: 'Penyusutan Aset', description: 'Posting penyusutan bulanan ke Finance: satu jurnal per bulan (Beban Penyusutan / Akumulasi Penyusutan).' })}
    <div class="card" style="margin-bottom:14px"><div class="toolbar" style="border:0"><label class="row small">Posting sampai bulan <input class="input sm" type="month" data-up value="${upTo}" max="${ym(today())}" style="width:auto"></label><span class="grow"></span>
      <b>${money(d.total)}</b>${d.pending.length && can(M, 'approve') && actionAllowed('assets.depreciation.run') ? html`<button class="btn primary" data-run>${icon('check', 'sm')} Posting penyusutan</button>` : ''}</div></div>
    <div class="grid g-main"><div class="card"><div class="card-head"><h3>Belum diposting s.d. ${fmt.month(upTo)}</h3></div>${d.pending.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Aset</th><th>Periode</th><th class="num">Bulan</th><th class="num">Jumlah</th></tr></thead><tbody>
      ${d.pending.map((r) => html`<tr class="clickable" data-href="/fixed-assets/${r.id}?tab=schedule"><td><b>${r.name}</b><div class="secondary-text">${r.code} · ${r.category_name}</div></td><td class="nowrap">${fmt.month(r.from_period)}${r.from_period !== r.to_period ? ` – ${fmt.month(r.to_period)}` : ''}</td><td class="num">${r.months}</td><td class="num">${money(r.amount)}</td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'checkCircle', title: 'Semua penyusutan sudah diposting' })}</div>
      <div class="card"><div class="card-head"><h3>Riwayat posting</h3></div><div class="card-body flush">${d.batches.length ? html`<ul class="list-plain">${d.batches.map((b) => html`<li><span class="grow"><b>${b.number}</b><br><span class="muted small">${fmt.month(b.up_to)} · ${b.line_count} aset · ${b.created_by_name || ''}</span></span><b>${money(b.total)}</b></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada posting.</p>`}</div></div></div></div>`);
  el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr) navigate(tr.dataset.href); });
  $('[data-up]', el).addEventListener('change', (e) => { if (e.target.value) { setQuery({ up_to: e.target.value }); depreciation(el); } });
  $('[data-run]', el)?.addEventListener('click', async (e) => {
    const b = e.currentTarget;
    if (!(await confirmDialog({ title: `Posting penyusutan s.d. ${fmt.month(upTo)}?`, message: `${money(d.total)} untuk ${d.pending.length} aset dijurnal ke Finance, satu jurnal per bulan.`, confirmLabel: 'Posting' }))) return;
    busy(b, async () => { try { const r = await api('/api/assets/depreciation/run', { method: 'POST', body: { up_to: upTo } }); toast(`${r.data.batches.length} jurnal penyusutan diposting`); depreciation(el); } catch (err) { toastError(err); } });
  });
}

// ------------------------------------------------------------- maintenance
export async function maintenance(el) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const d = (await api('/api/assets/maintenance?days=30')).data;
  const open = d.logs.filter((l) => l.status === 'open'); const recent = d.logs.filter((l) => l.status !== 'open');
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Jadwal & Work Order' }), title: 'Perawatan Aset', description: 'Rencana preventif yang jatuh tempo ≤ 30 hari, work order terbuka dan pekerjaan 90 hari terakhir.' })}
    <div class="grid g-2" style="margin-bottom:16px"><div class="card"><div class="card-head"><h3>Jatuh tempo</h3></div>${d.plans.length ? html`<div class="table-wrap"><table class="data"><tbody>${d.plans.map((p) => html`<tr><td><b>${p.name}</b><div class="secondary-text"><a href="/fixed-assets/${p.asset_id}?tab=maintenance">${p.code} · ${p.asset_name}</a>${p.location ? ' · ' + p.location : ''}</div></td>
        <td class="nowrap" style="color:${p.next_due < d.today ? 'var(--red)' : 'var(--amber)'};font-weight:650">${fmt.date(p.next_due)}</td><td>${p.open_log_id ? badge('WO terbuka', 'blue') : can(M, 'create') ? html`<button class="btn sm" data-plan="${p.id}" data-asset="${p.asset_id}">Buat WO</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada yang jatuh tempo.</p>`}</div>
    <div class="card"><div class="card-head"><h3>Work order terbuka</h3></div>${open.length ? html`<div class="table-wrap"><table class="data"><tbody>${open.map((l) => html`<tr><td><b>${l.title}</b><div class="secondary-text"><a href="/fixed-assets/${l.asset_id}?tab=maintenance">${l.code} · ${l.asset_name}</a> · ${MTYPE[l.maintenance_type]}</div></td><td class="nowrap" style="${l.scheduled_date < d.today ? 'color:var(--red)' : ''}">${fmt.date(l.scheduled_date)}</td><td>${can(M, 'update') ? html`<button class="btn sm primary" data-done="${l.id}">Selesai</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada work order terbuka.</p>`}</div></div>
    <div class="card"><div class="card-head"><h3>Selesai 90 hari terakhir</h3></div>${recent.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Pekerjaan</th><th>Aset</th><th>Tanggal</th><th>Vendor</th><th class="num">Downtime</th><th class="num">Biaya</th></tr></thead><tbody>${recent.map((l) => html`<tr><td>${l.title}<div class="secondary-text">${MTYPE[l.maintenance_type]}${l.status === 'cancelled' ? ' · dibatalkan' : ''}</div></td><td>${l.code}</td><td class="nowrap">${fmt.date(l.done_date || l.scheduled_date)}</td><td>${l.vendor || '—'}</td><td class="num">${Number(l.downtime_hours) ? fmt.number(l.downtime_hours, 1) + ' j' : '—'}</td><td class="num">${Number(l.cost) ? fmt.money(l.cost) : '—'}</td></tr>`)}</tbody></table></div>` : emptyState({ icon: 'wrench', title: 'Belum ada pekerjaan perawatan' })}</div></div>`);
  el.addEventListener('click', (e) => {
    const p = e.target.closest('[data-plan]'); if (p) busy(p, async () => { try { await api(`/api/assets/assets/${p.dataset.asset}/work-orders`, { method: 'POST', body: { plan_id: p.dataset.plan } }); toast('Work order dibuat'); maintenance(el); } catch (err) { toastError(err); } });
    const dn = e.target.closest('[data-done]'); if (dn) completeWorkOrder(dn.dataset.done, open.find((l) => l.id === dn.dataset.done), () => maintenance(el));
  });
}

// -------------------------------------------------------------- categories
export async function categories(el) {
  el = freshView(el);
  const rows = (await api('/api/assets/categories')).data;
  const fields = [{ name: 'code', label: 'Kode', required: true, max: 20 }, { name: 'name', label: 'Nama', required: true, max: 120 },
    { name: 'method', label: 'Metode penyusutan', type: 'select', required: true, options: Object.entries(METHOD).map(([v, l]) => ({ value: v, label: l })) },
    { name: 'useful_life_months', label: 'Masa manfaat (bulan)', type: 'number', min: 1, required: true }, { name: 'tax_group', label: 'Kelompok fiskal', max: 30, help: 'Kelompok 1: 4 th · Kelompok 2: 8 th · Kelompok 3: 16 th · Kelompok 4: 20 th · Bangunan permanen: 20 th · non-permanen: 10 th.' },
    { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }];
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Kategori Aset' }), title: 'Kategori Aset', description: 'Aturan penyusutan default untuk aset baru.', actions: can(M, 'approve') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Kategori</button>` : '' })}
    <div class="card"><div class="table-wrap"><table class="data"><thead><tr><th>Kode</th><th>Nama</th><th>Metode</th><th class="num">Masa manfaat</th><th>Kelompok</th><th class="num">Aset</th></tr></thead><tbody>
      ${rows.map((c) => html`<tr class="${can(M, 'approve') ? 'clickable' : ''}" data-c="${c.id}" style="${c.active ? '' : 'opacity:.55'}"><td><b>${c.code}</b></td><td>${c.name}</td><td>${METHOD[c.method]}</td><td class="num">${c.method === 'none' ? '—' : `${c.useful_life_months} bln`}</td><td>${c.tax_group || '—'}</td><td class="num">${c.asset_count}</td></tr>`)}</tbody></table></div></div></div>`);
  const edit = (c) => {
    const d = openDrawer({ title: c ? `Ubah ${c.name}` : 'Kategori baru', body: html`<form data-form>${formFields(fields, c || { method: 'straight_line', useful_life_months: 48, active: true })}</form><div class="callout red hidden" data-err style="margin-top:10px"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    $('[data-ok]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const f = $('[data-form]', d.el); const v = collect(f, fields); if (!validate(f, fields, v)) return;
      try { await api(`/api/assets/categories${c ? '/' + c.id : ''}`, { method: c ? 'PUT' : 'POST', body: v }); d.close(); toast('Kategori disimpan'); categories(el); } catch (err) { errBox(d.el, err); } }));
  };
  el.addEventListener('click', (e) => { if (!can(M, 'approve')) return; if (e.target.closest('[data-new]')) edit(null); const r = e.target.closest('[data-c]'); if (r) edit(rows.find((x) => x.id === r.dataset.c)); });
}

// ------------------------------------------------------------------ label
export async function label(el, id) {
  const a = (await api(`/api/assets/assets/${id}`)).data;
  document.getElementById('app')?.classList.add('no-sidebar');
  const org = state.me.organization;
  render(el, html`<div class="no-print" style="padding:14px 24px;display:flex;gap:8px;justify-content:center"><button class="btn primary" data-print>${icon('printer', 'sm')} Cetak label</button><a class="btn" href="/fixed-assets/${id}">Kembali</a></div>
    <div style="display:flex;justify-content:center;padding:20px"><div style="width:85mm;min-height:50mm;border:1.5px solid #1A2334;border-radius:8px;padding:10px 12px;background:#fff;display:flex;flex-direction:column;gap:4px;font-family:Manrope,sans-serif">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">${org.logo_url ? html`<img src="${org.logo_url}" alt="" style="max-height:22px;max-width:120px;object-fit:contain">` : html`<b style="font-size:12px">${org.name}</b>`}<span style="font-size:9px;color:#555">ASET PERUSAHAAN</span></div>
      <div style="font-size:26px;font-weight:800;letter-spacing:.04em;margin-top:6px;font-variant-numeric:tabular-nums">${a.code}</div>
      <div style="font-size:12px;font-weight:700">${a.name}</div>
      <div style="font-size:10px;color:#444">${[a.category_name, a.serial_number ? 'SN ' + a.serial_number : '', a.location].filter(Boolean).join(' · ')}</div>
      <div style="font-size:9px;color:#666;margin-top:auto">Perolehan ${fmt.date(a.acquisition_date)} · Jangan dilepas. Hubungi ${org.name} bila ditemukan.</div></div></div>`);
  $('[data-print]', el).addEventListener('click', () => window.print());
}

export function routes(route, guard) {
  route('/fixed-assets', guard(M, overview));
  route('/fixed-assets/list', guard(M, list));
  route('/fixed-assets/new', guard(M, newAsset, 'create'));
  route('/fixed-assets/depreciation', guard(M, depreciation));
  route('/fixed-assets/maintenance', guard(M, maintenance));
  route('/fixed-assets/categories', guard(M, categories));
  route('/fixed-assets/:id', guard(M, (el, p) => asset(el, p.id)));
  route('/fixed-assets/:id/edit', guard(M, (el, p) => editAsset(el, p.id), 'update'));
  route('/fixed-assets/:id/label', guard(M, (el, p) => label(el, p.id)));
}
