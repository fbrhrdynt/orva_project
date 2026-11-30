// Fleet Management views: overview, vehicle register, vehicle form/detail
// (fuel & consumption, services & plans, documents, odometer, history),
// fuel log, service planner and expiring documents.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openModal, openMenu, confirmDialog, busy, navigate, query, setQuery, $, $$, today, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, formFields, collect, validate, bindLookups, lookupFetcher, timeline, emptyState, errorState, loadingBlock, tabs, trendChart } from '../components.js';
import { registerNav, can, state, actionAllowed } from '../shell.js';

const M = 'fleet';
const crumbs = (...rest) => [{ label: 'Fleet', href: '/fleet' }, ...rest];
const STATUS = { active: ['Aktif', 'green'], in_service: ['Di bengkel', 'amber'], inactive: ['Nonaktif', ''], retired: ['Dipensiunkan', 'red'] };
const TYPE = { car: 'Mobil', motorcycle: 'Motor', pickup: 'Pick-up', van: 'Van / minibus', truck: 'Truk', bus: 'Bus', heavy_equipment: 'Alat berat', other: 'Lainnya' };
const FUEL = { gasoline: 'Bensin', diesel: 'Solar / diesel', electric: 'Listrik', hybrid: 'Hybrid', lpg: 'LPG / CNG', other: 'Lainnya' };
const OWNERSHIP = { owned: 'Milik perusahaan', leased: 'Leasing', rented: 'Sewa', employee: 'Milik karyawan' };
const SERVICE = { routine: 'Servis berkala', repair: 'Perbaikan', tire: 'Ban', inspection: 'Inspeksi', accident: 'Kecelakaan', other: 'Lainnya' };
const DOC = { stnk: 'STNK', tax: 'Pajak kendaraan', kir: 'KIR / uji berkala', insurance: 'Asuransi', permit: 'Izin trayek / operasional', other: 'Dokumen lain' };
const DOC_STATE = { expired: ['Lewat masa berlaku', 'red'], expiring: ['Segera berakhir', 'amber'], valid: ['Berlaku', 'green'], renewed: ['Sudah diperpanjang', ''] };
const PLAN_STATE = { overdue: ['Terlambat', 'red'], soon: ['Segera', 'amber'], ok: ['Terjadwal', ''] };
const METHOD = { none: 'Tidak dijurnal', bank: 'Dibayar dari bank', cash: 'Dibayar tunai', payable: 'Hutang lain-lain' };
const km = (v) => (v === null || v === undefined ? '—' : `${fmt.number(v)} km`);
const cur = () => state.me.organization.currency || 'IDR';
const money = (v) => fmt.money(v, cur());
const errBox = (root, err) => { const b = $('[data-err]', root); if (!b) { toastError(err); return; } b.textContent = err.message; b.classList.remove('hidden'); };
const methodSelect = (name = 'payment_method') => html`<select class="input" name="${name}">${Object.entries(METHOD).filter(([k]) => k === 'none' || can(M, 'approve')).map(([k, l]) => html`<option value="${k}">${l}</option>`)}</select>`;
const field = (label, control, full = false) => html`<div class="field ${full ? 'full' : ''}"><label>${label}</label>${control}</div>`;

registerNav(M, [
  { items: [{ label: 'Overview', href: '/fleet', icon: 'home', match: /^\/fleet\/?$/ }] },
  { label: 'Armada', items: [{ label: 'Kendaraan', href: '/fleet/vehicles', icon: 'car', match: /^\/fleet\/vehicles/ }, { label: 'Pengisian BBM', href: '/fleet/fuel', icon: 'receipt' }] },
  { label: 'Perawatan', items: [{ label: 'Servis', href: '/fleet/services', icon: 'wrench' }, { label: 'Dokumen kendaraan', href: '/fleet/documents', icon: 'file' }] },
]);

async function vehicleOptions() {
  return (await api('/api/fleet/vehicles?status=active&limit=100')).data;
}

// ---------------------------------------------------------------- overview
export async function overview(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Fleet Overview', description: 'Armada, dokumen yang perlu diperpanjang dan servis yang jatuh tempo.',
    actions: html`${can(M, 'create') ? html`<button class="btn" data-fuel>${icon('receipt', 'sm')} Catat BBM</button>` : ''}${can(M, 'create') ? html`<a class="btn primary" href="/fleet/vehicles/new">${icon('plus', 'sm')} Kendaraan</a>` : ''}` })}<div data-body>${loadingBlock()}</div></div>`);
  el.addEventListener('click', (e) => { if (e.target.closest('[data-fuel]')) fuelModal(null, () => overview(el)); });
  let o; let docs; let sv;
  try { [o, docs, sv] = await Promise.all([api('/api/fleet/overview').then((r) => r.data), api('/api/fleet/documents?days=30').then((r) => r.data), api('/api/fleet/services').then((r) => r.data)]); }
  catch (err) { render($('[data-body]', el), errorState(err.message)); return; }
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Kendaraan aktif', value: fmt.number(o.active), hint: o.in_service ? `${o.in_service} di bengkel` : o.inactive ? `${o.inactive} nonaktif` : '', link: '/fleet/vehicles', icon: 'car' })}
      ${kpiCard({ label: 'Dokumen perlu perpanjang', value: fmt.number(o.documents_expired + o.documents_expiring), hint: o.documents_expired ? `${o.documents_expired} sudah lewat masa berlaku` : 'berakhir ≤ 30 hari', tone: o.documents_expired ? 'danger' : o.documents_expiring ? 'warning' : '', link: '/fleet/documents', icon: 'file' })}
      ${kpiCard({ label: 'Servis jatuh tempo', value: fmt.number(o.services_overdue), hint: `${o.services_soon} segera · ${o.open_services} order terbuka`, tone: o.services_overdue ? 'warning' : '', link: '/fleet/services', icon: 'wrench' })}
      ${kpiCard({ label: 'BBM bulan ini', value: fmt.compact(o.fuel_month, o.currency), hint: `${fmt.number(o.liters_month, 1)} liter · servis ${fmt.compact(o.service_month, o.currency)}`, link: '/fleet/fuel', icon: 'receipt' })}
    </div>
    <div class="grid g-2">
      <div class="card"><div class="card-head"><h3>Dokumen berakhir ≤ 30 hari</h3><a class="btn sm ghost" href="/fleet/documents">Semua</a></div><div class="card-body flush">
        ${docs.length ? html`<ul class="list-plain">${docs.slice(0, 8).map((d) => html`<li><a class="li-link" href="/fleet/vehicles/${d.vehicle_id}?tab=documents"><span class="grow"><b>${d.plate_number}</b> · ${d.name}<br><span class="muted small">${d.vehicle_name}${d.number ? ' · ' + d.number : ''}</span></span>
          <span style="text-align:right"><b style="color:${d.state === 'expired' ? 'var(--red)' : 'var(--amber)'}">${fmt.date(d.expiry_date)}</b><br><span class="muted small">${d.days_left < 0 ? `lewat ${-d.days_left} hari` : `${d.days_left} hari lagi`}</span></span></a></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Semua dokumen masih berlaku.</p>`}</div></div>
      <div class="card"><div class="card-head"><h3>Servis jatuh tempo</h3><a class="btn sm ghost" href="/fleet/services">Semua</a></div><div class="card-body flush">
        ${sv.plans.length ? html`<ul class="list-plain">${sv.plans.slice(0, 8).map((p) => html`<li><a class="li-link" href="/fleet/vehicles/${p.vehicle_id}?tab=services"><span class="grow"><b>${p.plate_number}</b> · ${p.name}<br><span class="muted small">${planDue(p)}</span></span>${badge(...PLAN_STATE[p.state])}</a></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada servis yang jatuh tempo.</p>`}</div></div>
    </div>`);
}

const planDue = (p) => [p.next_date ? `tgl ${fmt.date(p.next_date)}` : '', p.next_km !== null ? `${km(p.next_km)}${p.km_left !== null ? ` (${p.km_left >= 0 ? `sisa ${fmt.number(p.km_left)}` : `lewat ${fmt.number(-p.km_left)}`} km)` : ''}` : ''].filter(Boolean).join(' · ');

// ---------------------------------------------------------------- vehicles
export function vehicles(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Kendaraan' }), title: 'Kendaraan',
    actions: html`${can(M, 'export') ? html`<a class="btn" href="/api/fleet/export/costs" download>${icon('download', 'sm')} Export biaya</a>` : ''}${can(M, 'create') ? html`<a class="btn primary" href="/fleet/vehicles/new">${icon('plus', 'sm')} Kendaraan</a>` : ''}` })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor polisi, nama, pengemudi, pool…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'active', options: [{ value: 'active', label: 'Beroperasi' }, { value: 'inactive', label: 'Nonaktif' }, { value: 'retired', label: 'Dipensiunkan' }, { value: 'all', label: 'Semua' }] },
      { key: 'type', label: 'Jenis', options: Object.entries(TYPE).map(([value, label]) => ({ value, label })) }],
    columns: [
      { label: 'Kendaraan', render: (v) => html`<span class="primary-text">${v.plate_number}</span><div class="secondary-text">${v.name}${v.year ? ' · ' + v.year : ''}</div>` },
      { label: 'Jenis', render: (v) => html`${TYPE[v.vehicle_type]}<div class="secondary-text">${FUEL[v.fuel_type]}</div>` },
      { label: 'Pengemudi / pool', render: (v) => html`${v.driver_name || '—'}<div class="secondary-text">${v.location || ''}</div>` },
      { label: 'Odometer', align: 'num', render: (v) => km(v.odometer) },
      { label: 'Perhatian', render: (v) => html`${Number(v.documents_due) ? badge(`${v.documents_due} dokumen`, 'amber') : ''} ${v.services_due ? badge(`${v.services_due} servis`, 'amber') : ''}` },
      { label: 'Status', render: (v) => badge(...STATUS[v.status]) },
    ],
    fetch: (p, signal) => api('/api/fleet/vehicles' + qs(p), { signal }),
    rowLink: (v) => `/fleet/vehicles/${v.id}`,
    empty: { icon: 'car', title: 'Belum ada kendaraan', text: 'Daftarkan mobil, motor atau truk operasional beserta pengemudinya.' },
  });
}

async function vehicleForm(el, existing = null) {
  el = freshView(el);
  const fields = [
    { name: 'plate_number', label: 'Nomor polisi', required: true, max: 20, placeholder: 'B 1234 XYZ' },
    { name: 'name', label: 'Nama kendaraan', required: true, max: 160, placeholder: 'mis. Toyota Avanza 1.3 G' },
    { name: 'vehicle_type', label: 'Jenis', type: 'select', required: true, options: Object.entries(TYPE).map(([value, label]) => ({ value, label })) },
    { name: 'fuel_type', label: 'Bahan bakar', type: 'select', required: true, options: Object.entries(FUEL).map(([value, label]) => ({ value, label })) },
    { name: 'brand', label: 'Merek', max: 80 }, { name: 'model', label: 'Model / tipe', max: 80 },
    { name: 'year', label: 'Tahun', type: 'number', min: 1950, max: 2100, step: 1 }, { name: 'color', label: 'Warna', max: 40 },
    { name: 'chassis_number', label: 'Nomor rangka', max: 60 }, { name: 'engine_number', label: 'Nomor mesin', max: 60 },
    { name: 'tank_capacity', label: 'Kapasitas tangki (liter)', type: 'number', min: 0 },
    ...(existing ? [] : [{ name: 'initial_odometer', label: 'Odometer saat didaftarkan (km)', type: 'number', min: 0 }]),
    { name: 'driver_employee_id', label: 'Pengemudi (karyawan)', type: 'lookup', labelKey: 'driver_name', help: 'Pengemudi yang memiliki akun ORVA dapat mencatat BBM kendaraannya sendiri.', lookup: { fetch: lookupFetcher('/api/fleet/employees', (e) => ({ id: e.id, label: e.full_name, hint: [e.employee_number, e.department_name].filter(Boolean).join(' · ') })) } },
    { name: 'location', label: 'Pool / lokasi', max: 200 },
    { name: 'ownership', label: 'Kepemilikan', type: 'select', required: true, options: Object.entries(OWNERSHIP).map(([value, label]) => ({ value, label })) },
    { name: 'asset_code', label: 'Kode aset tetap', max: 40, help: 'Bila kendaraan tercatat di modul Assets.' },
    { name: 'notes', label: 'Catatan', type: 'textarea', rows: 2 },
  ];
  const values = existing || { vehicle_type: 'car', fuel_type: 'gasoline', ownership: 'owned' };
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Kendaraan', href: '/fleet/vehicles' }, { label: existing ? existing.plate_number : 'Baru' }), title: existing ? `Ubah ${existing.plate_number}` : 'Kendaraan baru',
    actions: html`<a class="btn" href="${existing ? `/fleet/vehicles/${existing.id}` : '/fleet/vehicles'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="card"><div class="card-body" data-f>${formFields(fields, values)}</div></div></div>`);
  bindLookups($('[data-f]', el), fields);
  $('[data-save]', el).addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
    const f = $('[data-f]', el); const v = collect(f, fields); if (!validate(f, fields, v)) return;
    for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
    try { const r = await api(`/api/fleet/vehicles${existing ? '/' + existing.id : ''}`, { method: existing ? 'PUT' : 'POST', body: v }); toast('Kendaraan disimpan'); navigate(`/fleet/vehicles/${existing ? existing.id : r.data.id}`, { replace: true }); }
    catch (err) { errBox(el, err); window.scrollTo({ top: 0 }); }
  }));
}
export const newVehicle = (el) => vehicleForm(el);
export async function editVehicle(el, id) { vehicleForm(el, (await api(`/api/fleet/vehicles/${id}`)).data); }

// ------------------------------------------------------------ vehicle detail
export async function vehicle(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let v;
  try { v = (await api(`/api/fleet/vehicles/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const tab = query().tab || 'info';
  const open = v.status !== 'retired';
  const reload = () => vehicle(el, id);
  const A = [];
  if (open && can(M, 'create')) A.push(html`<button class="btn primary" data-fuel>${icon('receipt', 'sm')} Catat BBM</button><button class="btn" data-odo>Catat odometer</button>`);
  if (open && can(M, 'update')) A.push(html`<a class="btn" href="/fleet/vehicles/${id}/edit">${icon('edit', 'sm')} Ubah</a>`);
  const docsDue = v.documents.filter((d) => ['expired', 'expiring'].includes(d.state));
  const plansDue = v.plans.filter((p) => p.state !== 'ok');
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Kendaraan', href: '/fleet/vehicles' }, { label: v.plate_number }), title: `${v.plate_number} · ${v.name}`,
    description: [TYPE[v.vehicle_type], v.year, v.color, v.driver_name ? `pengemudi ${v.driver_name}` : '', v.location].filter(Boolean).join(' · '), actions: html`${badge(...STATUS[v.status])}${A}${open && can(M, 'update') ? html`<button class="btn ghost icon" data-more aria-label="Aksi lain">${icon('more', 'sm')}</button>` : ''}` })}
    ${v.status === 'retired' ? html`<div class="callout red" style="margin-bottom:14px">Dipensiunkan per ${fmt.date(v.retired_at)}: ${v.retire_reason}</div>` : ''}
    ${docsDue.length || plansDue.length ? html`<div class="callout amber" style="margin-bottom:14px">${icon('alert', 'sm')} ${[docsDue.length ? `${docsDue.length} dokumen perlu diperpanjang (${docsDue.map((d) => d.name).join(', ')})` : '', plansDue.length ? `${plansDue.length} servis jatuh tempo (${plansDue.map((p) => p.name).join(', ')})` : ''].filter(Boolean).join(' · ')}</div>` : ''}
    <div class="grid g-4" style="margin-bottom:14px">
      ${kpiCard({ label: 'Odometer', value: km(v.odometer), hint: v.odometer_date ? `dicatat ${fmt.date(v.odometer_date)}` : 'odometer awal' })}
      ${kpiCard({ label: 'Konsumsi rata-rata', value: v.consumption.average ? `${fmt.number(v.consumption.average, 1)} km/l` : '—', hint: v.consumption.segments.length ? `${fmt.number(v.consumption.km)} km dari ${fmt.number(v.consumption.liters, 1)} liter` : 'butuh 2 kali isi penuh dengan odometer' })}
      ${kpiCard({ label: 'Biaya tahun ini', value: money(v.cost_ytd.total), hint: `BBM ${fmt.compact(v.cost_ytd.fuel, v.currency)} · servis ${fmt.compact(v.cost_ytd.service, v.currency)} · dokumen ${fmt.compact(v.cost_ytd.documents, v.currency)}` })}
      ${kpiCard({ label: 'Biaya per km', value: v.consumption.km && v.cost_ytd.fuel ? money(Math.round(v.cost_ytd.fuel / v.consumption.km)) : '—', hint: 'BBM per km tempuh' })}
    </div>
    ${tabs([{ key: 'info', label: 'Ringkasan' }, { key: 'fuel', label: 'BBM', count: v.fuel.length }, { key: 'services', label: 'Servis', count: v.services.length }, { key: 'documents', label: 'Dokumen', count: v.documents.filter((d) => !d.replaced_by).length }, { key: 'odometer', label: 'Odometer' }, { key: 'history', label: 'Riwayat' }], tab)}
    <div data-body style="margin-top:14px"></div></div>`);
  $$('.tabs [data-tab]', el).forEach((b) => b.addEventListener('click', () => { setQuery({ tab: b.dataset.tab }); vehicle(el, id); }));
  $('[data-fuel]', el)?.addEventListener('click', () => fuelModal(v, reload));
  $('[data-odo]', el)?.addEventListener('click', () => odometerModal(v, reload));
  $('[data-more]', el)?.addEventListener('click', (e) => {
    const items = [];
    if (v.status === 'active') items.push({ label: 'Nonaktifkan sementara', icon: 'lock', action: () => statusAction('inactivate') });
    if (['inactive', 'in_service'].includes(v.status)) items.push({ label: 'Aktifkan', icon: 'check', action: () => statusAction('activate') });
    if (v.can_approve && actionAllowed('fleet.vehicles.retire')) items.push({ label: 'Pensiunkan kendaraan', icon: 'logout', action: retire });
    if (items.length) openMenu(e.currentTarget, items);
  });
  const statusAction = (a) => api(`/api/fleet/vehicles/${id}/actions/${a}`, { method: 'POST', body: {} }).then(() => { toast('Status diperbarui'); reload(); }).catch(toastError);
  const retire = async () => {
    const r = await confirmDialog({ title: `Pensiunkan ${v.plate_number}?`, message: 'Kendaraan tidak bisa dipakai lagi dan rencana servisnya dihentikan. Data & riwayat tetap tersimpan.', danger: true, reason: true, confirmLabel: 'Pensiunkan' });
    if (!r) return;
    api(`/api/fleet/vehicles/${id}/actions/retire`, { method: 'POST', body: { reason: r.reason ?? r } }).then(() => { toast('Kendaraan dipensiunkan'); reload(); }).catch(toastError);
  };
  const body = $('[data-body]', el);
  if (tab === 'info') render(body, html`<div class="card"><div class="card-body"><div class="doc-meta">
      <dl class="kv"><dt>Nomor polisi</dt><dd>${v.plate_number}</dd><dt>Jenis</dt><dd>${TYPE[v.vehicle_type]}</dd><dt>Merek / model</dt><dd>${[v.brand, v.model].filter(Boolean).join(' ') || '—'}</dd><dt>Tahun / warna</dt><dd>${[v.year, v.color].filter(Boolean).join(' · ') || '—'}</dd><dt>Nomor rangka</dt><dd>${v.chassis_number || '—'}</dd><dt>Nomor mesin</dt><dd>${v.engine_number || '—'}</dd></dl>
      <dl class="kv"><dt>Bahan bakar</dt><dd>${FUEL[v.fuel_type]}${v.tank_capacity ? ` · tangki ${fmt.number(v.tank_capacity)} L` : ''}</dd><dt>Pengemudi</dt><dd>${v.driver_name || '—'}</dd><dt>Pool / lokasi</dt><dd>${v.location || '—'}</dd><dt>Kepemilikan</dt><dd>${OWNERSHIP[v.ownership]}</dd><dt>Kode aset</dt><dd>${v.asset_code || '—'}</dd><dt>Odometer awal</dt><dd>${km(v.initial_odometer)}</dd></dl></div>
      ${v.notes ? html`<p class="small" style="margin:12px 0 0;white-space:pre-wrap">${v.notes}</p>` : ''}</div></div>`);
  if (tab === 'history') render(body, html`<div class="card"><div class="card-body">${timeline(v.events)}</div></div>`);
  if (tab === 'odometer') render(body, html`<div class="card">${v.readings.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Tanggal</th><th class="num">Odometer</th><th>Sumber</th><th>Catatan</th><th>Oleh</th></tr></thead><tbody>
      ${v.readings.map((r) => html`<tr><td class="nowrap">${fmt.date(r.reading_date)}</td><td class="num">${km(r.odometer)}</td><td>${{ manual: 'Manual', fuel: 'Pengisian BBM', service: 'Servis' }[r.source]}</td><td>${r.note || '—'}</td><td>${r.created_by_name || '—'}</td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'chart', title: 'Belum ada pencatatan odometer', text: 'Odometer tercatat otomatis dari pengisian BBM dan servis.' })}</div>`);
  if (tab === 'fuel') {
    const seg = v.consumption.segments;
    render(body, html`${seg.length > 1 ? html`<div class="card" style="margin-bottom:14px"><div class="card-head"><div><h3>Konsumsi BBM</h3><p>km per liter antar pengisian penuh</p></div></div><div class="card-body">${trendChart(seg.map((x) => ({ label: x.date, kml: x.km_per_liter })), [{ key: 'kml', label: 'km/l' }], { kind: 'line', format: (x) => `${fmt.number(x, 1)} km/l`, label: (r) => fmt.date(r.label), height: 180 })}</div></div>` : ''}
      <div class="card">${v.fuel.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Tanggal</th><th class="num">Odometer</th><th class="num">Liter</th><th class="num">Harga/l</th><th class="num">Total</th><th>SPBU / pengemudi</th><th class="num">km/l</th><th></th></tr></thead><tbody>
        ${v.fuel.map((f) => { const s = seg.find((x) => x.to_log === f.id); return html`<tr style="${f.status === 'cancelled' ? 'opacity:.5;text-decoration:line-through' : ''}"><td class="nowrap">${fmt.date(f.fill_date)}${f.full_tank ? '' : html`<div class="secondary-text">tidak penuh</div>`}</td><td class="num">${km(f.odometer)}</td><td class="num">${fmt.number(f.liters, 2)}</td><td class="num">${money(f.price_per_liter)}</td><td class="num"><b>${money(f.total)}</b></td>
          <td>${f.station || '—'}<div class="secondary-text">${f.driver_name || ''}${f.payment_method !== 'none' ? ' · ' + METHOD[f.payment_method] : ''}</div></td><td class="num">${s ? fmt.number(s.km_per_liter, 1) : ''}</td>
          <td>${f.status === 'posted' && v.can_approve && actionAllowed('fleet.fuel.cancel') ? html`<button class="btn sm ghost" data-cancel-fuel="${f.id}" title="Batalkan">${icon('xCircle', 'sm')}</button>` : ''}</td></tr>`; })}</tbody></table></div>`
        : emptyState({ icon: 'receipt', title: 'Belum ada pengisian BBM' })}</div>`);
    body.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-cancel-fuel]'); if (!b) return;
      const r = await confirmDialog({ title: 'Batalkan pengisian BBM?', message: 'Odometer dari pengisian ini dihapus dan jurnal biayanya dibalik.', danger: true, reason: true, confirmLabel: 'Batalkan' });
      if (!r) return;
      api(`/api/fleet/fuel/${b.dataset.cancelFuel}/cancel`, { method: 'POST', body: { reason: r.reason ?? r } }).then(() => { toast('Pengisian dibatalkan'); reload(); }).catch(toastError);
    });
  }
  if (tab === 'services') {
    render(body, html`<div class="grid g-main"><div class="card"><div class="card-head"><h3>Order servis</h3>${open && can(M, 'create') ? html`<button class="btn sm primary" data-new-service>${icon('plus', 'sm')} Order servis</button>` : ''}</div>
      ${v.services.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Pekerjaan</th><th>Tanggal</th><th class="num">Odometer</th><th class="num">Biaya</th><th>Status</th><th></th></tr></thead><tbody>${v.services.map((x) => html`<tr><td><b>${x.title}</b><div class="secondary-text">${x.number} · ${SERVICE[x.service_type]}${x.vendor ? ' · ' + x.vendor : ''}</div></td>
        <td class="nowrap">${fmt.date(x.done_date || x.scheduled_date)}</td><td class="num">${km(x.odometer)}</td><td class="num">${Number(x.cost) ? money(x.cost) : '—'}</td><td>${x.status === 'open' ? badge('Terbuka', x.scheduled_date < today() ? 'red' : 'amber') : x.status === 'done' ? badge('Selesai', 'green') : badge('Batal')}</td>
        <td>${x.status === 'open' && can(M, 'update') ? html`<button class="btn sm" data-done="${x.id}">Selesai</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada riwayat servis.</p>`}</div>
      <div class="card"><div class="card-head"><h3>Rencana servis</h3>${open && can(M, 'update') ? html`<button class="btn sm" data-plan>${icon('plus', 'sm')} Rencana</button>` : ''}</div><div class="card-body flush">
        ${v.plans.length ? html`<ul class="list-plain">${v.plans.map((p) => html`<li><span class="grow"><b>${p.name}</b> ${badge(...PLAN_STATE[p.state])}<br><span class="muted small">setiap ${[p.interval_km ? km(p.interval_km) : '', p.interval_days ? `${p.interval_days} hari` : ''].filter(Boolean).join(' / ')} · berikutnya ${planDue(p)}</span></span>
          ${p.open_service_id ? badge('Order terbuka', 'blue') : open && can(M, 'create') ? html`<button class="btn sm ghost" data-plan-service="${p.id}">Buat order</button>` : ''}</li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada rencana. Contoh: ganti oli setiap 5.000 km atau 6 bulan.</p>`}</div></div></div>`);
    body.addEventListener('click', (e) => {
      if (e.target.closest('[data-new-service]')) serviceModal(v, reload);
      const ps = e.target.closest('[data-plan-service]'); if (ps) busy(ps, async () => { try { await api(`/api/fleet/vehicles/${id}/services`, { method: 'POST', body: { plan_id: ps.dataset.planService } }); toast('Order servis dibuat'); reload(); } catch (err) { toastError(err); } });
      const d = e.target.closest('[data-done]'); if (d) completeService(v.services.find((x) => x.id === d.dataset.done), v, reload);
      if (e.target.closest('[data-plan]')) planModal(v, reload);
    });
  }
  if (tab === 'documents') {
    const cur = v.documents.filter((d) => !d.replaced_by); const old = v.documents.filter((d) => d.replaced_by);
    render(body, html`<div class="card"><div class="card-head"><h3>Dokumen berlaku</h3>${open && can(M, 'update') ? html`<button class="btn sm primary" data-new-doc>${icon('plus', 'sm')} Dokumen</button>` : ''}</div>
      ${cur.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Dokumen</th><th>Nomor / penerbit</th><th>Berlaku s.d.</th><th>Status</th><th></th></tr></thead><tbody>${cur.map((d) => html`<tr><td><b>${d.name}</b><div class="secondary-text">${DOC[d.doc_type]}</div></td><td>${d.number || '—'}<div class="secondary-text">${d.issuer || ''}</div></td>
        <td class="nowrap">${fmt.date(d.expiry_date)}<div class="secondary-text">${d.days_left < 0 ? `lewat ${-d.days_left} hari` : `${d.days_left} hari lagi`}</div></td><td>${badge(...DOC_STATE[d.state])}</td>
        <td class="nowrap">${open && can(M, 'update') ? html`<button class="btn sm" data-renew="${d.id}">Perpanjang</button><button class="btn sm ghost icon" data-edit-doc="${d.id}" aria-label="Ubah">${icon('edit', 'sm')}</button>` : ''}</td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'file', title: 'Belum ada dokumen', text: 'Catat STNK, pajak tahunan, KIR dan asuransi agar ORVA mengingatkan sebelum berakhir.' })}</div>
      ${old.length ? html`<div class="card" style="margin-top:14px"><div class="card-head"><h3>Riwayat dokumen</h3></div><div class="table-wrap"><table class="data"><tbody>${old.map((d) => html`<tr style="opacity:.7"><td>${d.name}</td><td>${d.number || '—'}</td><td>s.d. ${fmt.date(d.expiry_date)}</td><td class="num">${Number(d.cost) ? money(d.cost) : ''}</td></tr>`)}</tbody></table></div></div>` : ''}`);
    body.addEventListener('click', (e) => {
      if (e.target.closest('[data-new-doc]')) documentModal(v, null, 'new', reload);
      const r = e.target.closest('[data-renew]'); if (r) documentModal(v, cur.find((d) => d.id === r.dataset.renew), 'renew', reload);
      const ed = e.target.closest('[data-edit-doc]'); if (ed) documentModal(v, cur.find((d) => d.id === ed.dataset.editDoc), 'edit', reload);
    });
  }
}

// ------------------------------------------------------------------ modals
async function fuelModal(vehicleRow, done) {
  const list = vehicleRow ? [vehicleRow] : await vehicleOptions().catch(() => []);
  if (!list.length) { toast('Belum ada kendaraan aktif.', 'error'); return; }
  const m = openModal({ title: vehicleRow ? `Catat BBM · ${vehicleRow.plate_number}` : 'Catat pengisian BBM', body: html`<div class="form-grid">
      ${vehicleRow ? '' : field('Kendaraan', html`<select class="input" name="vehicle_id">${list.map((v) => html`<option value="${v.id}">${v.plate_number} · ${v.name}</option>`)}</select>`, true)}
      ${field('Tanggal', html`<input class="input" type="date" name="fill_date" value="${today()}" max="${today()}">`)}
      ${field('Odometer (km)', html`<input class="input num" type="number" min="0" step="any" name="odometer" placeholder="${vehicleRow ? `terakhir ${fmt.number(vehicleRow.odometer)}` : ''}">`)}
      ${field('Liter', html`<input class="input num" type="number" min="0" step="0.01" name="liters">`)}
      ${field('Harga per liter', html`<input class="input num" type="number" min="0" step="any" name="price_per_liter">`)}
      ${field('Total dibayar', html`<input class="input num" type="number" min="0" step="any" name="total" placeholder="otomatis dari liter × harga">`)}
      ${field('SPBU', html`<input class="input" name="station" maxlength="160" placeholder="mis. SPBU 34.123.45">`)}
      ${field('Nomor struk', html`<input class="input" name="receipt_number" maxlength="60">`)}
      ${field('Pencatatan biaya', methodSelect())}
      <div class="field full"><label class="row"><input type="checkbox" name="full_tank" checked> <span>Isi penuh (dipakai untuk menghitung konsumsi km/l)</span></label></div></div>
    <div class="callout red hidden" data-err></div>`,
  footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
  const val = (n) => $(`[name=${n}]`, m.el);
  const syncTotal = () => { const l = Number(val('liters').value); const p = Number(val('price_per_liter').value); if (l && p) val('total').placeholder = fmt.number(Math.round(l * p)); };
  val('liters').addEventListener('input', syncTotal); val('price_per_liter').addEventListener('input', syncTotal);
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const body = { vehicle_id: vehicleRow ? vehicleRow.id : val('vehicle_id').value, fill_date: val('fill_date').value, odometer: val('odometer').value || null, liters: val('liters').value, price_per_liter: val('price_per_liter').value || 0,
      total: val('total').value || null, station: val('station').value, receipt_number: val('receipt_number').value, payment_method: val('payment_method').value, full_tank: val('full_tank').checked };
    try { const r = await api('/api/fleet/fuel', { method: 'POST', body }); m.close(); toast(`BBM dicatat · ${money(r.data.total)}`); done(); } catch (err) { errBox(m.el, err); }
  }));
}

function odometerModal(v, done) {
  const m = openModal({ title: `Odometer · ${v.plate_number}`, body: html`<div class="form-grid">${field('Tanggal', html`<input class="input" type="date" name="date" value="${today()}" max="${today()}">`)}${field('Odometer (km)', html`<input class="input num" type="number" min="${v.odometer}" step="any" name="odometer" placeholder="terakhir ${fmt.number(v.odometer)}">`)}
    ${field('Catatan', html`<input class="input" name="note" maxlength="300">`, true)}</div><div class="callout red hidden" data-err></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const val = (n) => $(`[name=${n}]`, m.el).value;
    try { await api(`/api/fleet/vehicles/${v.id}/odometer`, { method: 'POST', body: { date: val('date'), odometer: val('odometer'), note: val('note') } }); m.close(); toast('Odometer dicatat'); done(); } catch (err) { errBox(m.el, err); } }));
}

function serviceModal(v, done) {
  const m = openModal({ title: `Order servis · ${v.plate_number}`, body: html`<div class="form-grid">
      ${field('Jenis', html`<select class="input" name="service_type">${Object.entries(SERVICE).map(([k, l]) => html`<option value="${k}" ${k === 'repair' ? raw('selected') : ''}>${l}</option>`)}</select>`)}
      ${field('Tanggal', html`<input class="input" type="date" name="scheduled_date" value="${today()}">`)}
      <div class="field full"><label>Pekerjaan<span class="req">*</span></label><input class="input" name="title" maxlength="200" placeholder="mis. Ganti kampas rem depan"></div>
      ${field('Bengkel', html`<input class="input" name="vendor" maxlength="200">`, true)}${field('Keluhan / deskripsi', html`<textarea class="input" name="description" rows="2"></textarea>`, true)}
      <div class="field full"><label class="row"><input type="checkbox" name="send_to_workshop"> <span>Kendaraan masuk bengkel sekarang (status "Di bengkel")</span></label></div></div><div class="callout red hidden" data-err></div>`,
  footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Buat order</button>` });
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const val = (n) => $(`[name=${n}]`, m.el);
    try { await api(`/api/fleet/vehicles/${v.id}/services`, { method: 'POST', body: { service_type: val('service_type').value, scheduled_date: val('scheduled_date').value, title: val('title').value, vendor: val('vendor').value, description: val('description').value, send_to_workshop: val('send_to_workshop').checked } }); m.close(); toast('Order servis dibuat'); done(); } catch (err) { errBox(m.el, err); } }));
}

function completeService(sv, v, done) {
  const m = openModal({ title: `Selesaikan ${sv.number}: ${sv.title}`, body: html`<div class="form-grid">
      ${field('Tanggal selesai', html`<input class="input" type="date" name="done_date" value="${today()}" max="${today()}">`)}${field('Odometer (km)', html`<input class="input num" type="number" min="0" step="any" name="odometer" placeholder="${v ? `terakhir ${fmt.number(v.odometer ?? 0)}` : ''}">`)}
      ${field('Biaya', html`<input class="input num" type="number" min="0" step="any" name="cost">`)}${field('Pencatatan biaya', methodSelect())}
      ${field('Bengkel', html`<input class="input" name="vendor" maxlength="200" value="${sv.vendor || ''}">`)}${field('Hari tidak beroperasi', html`<input class="input num" type="number" min="0" step="0.5" name="downtime_days">`)}
      ${field('Catatan pekerjaan', html`<textarea class="input" name="description" rows="2">${sv.description || ''}</textarea>`, true)}</div><div class="callout red hidden" data-err></div>`,
  footer: html`<button class="btn ghost" data-cancel style="margin-right:auto">Batalkan order</button><button class="btn" data-close>Tutup</button><button class="btn primary" data-ok>Selesai</button>` });
  const val = (n) => $(`[name=${n}]`, m.el).value;
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try { await api(`/api/fleet/services/${sv.id}/actions/done`, { method: 'POST', body: { done_date: val('done_date'), odometer: val('odometer') || null, cost: Number(val('cost')) || 0, payment_method: val('payment_method'), vendor: val('vendor'), downtime_days: Number(val('downtime_days')) || 0, description: val('description') } }); m.close(); toast('Servis selesai'); done(); } catch (err) { errBox(m.el, err); } }));
  $('[data-cancel]', m.el).addEventListener('click', async () => { try { await api(`/api/fleet/services/${sv.id}/actions/cancel`, { method: 'POST', body: {} }); m.close(); done(); } catch (err) { errBox(m.el, err); } });
}

function planModal(v, done) {
  const m = openModal({ title: `Rencana servis · ${v.plate_number}`, body: html`<div class="form-grid">
      ${field('Nama servis', html`<input class="input" name="name" maxlength="160" placeholder="mis. Ganti oli mesin">`, true)}
      ${field('Setiap (km)', html`<input class="input num" type="number" min="1" step="any" name="interval_km" placeholder="mis. 5000">`)}${field('dan/atau setiap (hari)', html`<input class="input num" type="number" min="1" name="interval_days" placeholder="mis. 180">`)}
      ${field('Terakhir dilakukan', html`<input class="input" type="date" name="last_date" value="${today()}">`)}${field('Odometer saat itu (km)', html`<input class="input num" type="number" min="0" step="any" name="last_odometer" value="${v.odometer}">`)}</div>
    <p class="muted small">Jatuh tempo mana yang lebih dulu tercapai: kilometer atau tanggal.</p><div class="callout red hidden" data-err></div>`,
  footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const val = (n) => $(`[name=${n}]`, m.el).value;
    try { await api(`/api/fleet/vehicles/${v.id}/plans`, { method: 'POST', body: { name: val('name'), interval_km: val('interval_km') || null, interval_days: val('interval_days') || null, last_date: val('last_date'), last_odometer: val('last_odometer') } }); m.close(); toast('Rencana disimpan'); done(); } catch (err) { errBox(m.el, err); } }));
}

function documentModal(v, doc, mode, done) {
  const d = mode === 'new' ? { doc_type: 'stnk' } : doc;
  const title = mode === 'renew' ? `Perpanjang ${doc.name}` : mode === 'edit' ? `Ubah ${doc.name}` : `Dokumen baru · ${v.plate_number}`;
  const m = openModal({ title, body: html`<div class="form-grid">
      ${mode === 'renew' ? '' : field('Jenis', html`<select class="input" name="doc_type">${Object.entries(DOC).map(([k, l]) => html`<option value="${k}" ${k === d.doc_type ? raw('selected') : ''}>${l}</option>`)}</select>`)}
      ${mode === 'renew' ? '' : field('Nama', html`<input class="input" name="name" maxlength="160" value="${mode === 'edit' ? d.name : ''}" placeholder="otomatis dari jenis">`)}
      ${field('Nomor', html`<input class="input" name="number" maxlength="80" value="${mode === 'edit' ? d.number : ''}" placeholder="nomor polis / dokumen">`)}
      ${field('Penerbit / asuradur', html`<input class="input" name="issuer" maxlength="160" value="${d.issuer || ''}">`)}
      ${field('Tanggal terbit / bayar', html`<input class="input" type="date" name="issued_date" value="${mode === 'edit' ? (d.issued_date || '').slice(0, 10) : today()}">`)}
      ${field('Berlaku sampai', html`<input class="input" type="date" name="expiry_date" value="${mode === 'edit' ? String(d.expiry_date).slice(0, 10) : ''}">`)}
      ${mode === 'edit' ? '' : html`${field('Biaya', html`<input class="input num" type="number" min="0" step="any" name="cost">`)}${field('Pencatatan biaya', methodSelect())}`}
      ${field('Catatan', html`<input class="input" name="notes" maxlength="500" value="${mode === 'edit' ? d.notes : ''}">`, true)}</div><div class="callout red hidden" data-err></div>`,
  footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const val = (n) => $(`[name=${n}]`, m.el)?.value;
    const body = { doc_type: val('doc_type') || d.doc_type, name: val('name') ?? d.name, number: val('number'), issuer: val('issuer'), issued_date: val('issued_date') || null, expiry_date: val('expiry_date'), cost: Number(val('cost')) || 0, payment_method: val('payment_method') || 'none', notes: val('notes') };
    const url = mode === 'renew' ? `/api/fleet/documents/${doc.id}/renew` : mode === 'edit' ? `/api/fleet/documents/${doc.id}` : `/api/fleet/vehicles/${v.id}/documents`;
    try { await api(url, { method: mode === 'edit' ? 'PUT' : 'POST', body }); m.close(); toast(mode === 'renew' ? 'Dokumen diperpanjang' : 'Dokumen disimpan'); done(); } catch (err) { errBox(m.el, err); }
  }));
}

// -------------------------------------------------------------- fuel log
export function fuel(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Pengisian BBM' }), title: 'Pengisian BBM', description: 'Semua pengisian bahan bakar armada.',
    actions: can(M, 'create') ? html`<button class="btn primary" data-fuel>${icon('plus', 'sm')} Catat BBM</button>` : '' })}<div class="muted small" data-totals style="margin-bottom:8px"></div><div data-table></div></div>`);
  const t = new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor polisi, SPBU, pengemudi, struk…',
    filters: [{ key: 'period', label: 'Periode', type: 'chips', default: 'month', options: [{ value: 'month', label: 'Bulan ini' }, { value: 'quarter', label: '3 bulan' }, { value: 'year', label: 'Tahun ini' }, { value: 'all', label: 'Semua' }] }],
    columns: [
      { label: 'Tanggal', render: (f) => html`<span class="nowrap">${fmt.date(f.fill_date)}</span>` },
      { label: 'Kendaraan', render: (f) => html`<span class="primary-text">${f.plate_number}</span><div class="secondary-text">${f.vehicle_name}</div>` },
      { label: 'Odometer', align: 'num', render: (f) => km(f.odometer) },
      { label: 'Liter', align: 'num', render: (f) => fmt.number(f.liters, 2) },
      { label: 'Total', align: 'num', render: (f) => html`<b>${money(f.total)}</b><div class="secondary-text">${money(f.price_per_liter)}/l</div>` },
      { label: 'SPBU / pengemudi', render: (f) => html`${f.station || '—'}<div class="secondary-text">${f.driver_name}</div>` },
      { label: 'Status', render: (f) => (f.status === 'cancelled' ? badge('Dibatalkan', 'red') : f.payment_method === 'none' ? badge('Tidak dijurnal') : badge('Dijurnal', 'green')) },
    ],
    fetch: async (p, signal) => { const r = await api('/api/fleet/fuel' + qs(p), { signal }); $('[data-totals]', el).textContent = `${fmt.number(r.totals.liters, 1)} liter · ${money(r.totals.total)} (sesuai filter)`; return r; },
    rowLink: (f) => `/fleet/vehicles/${f.vehicle_id}?tab=fuel`,
    empty: { icon: 'receipt', title: 'Belum ada pengisian BBM' },
  });
  el.addEventListener('click', (e) => { if (e.target.closest('[data-fuel]')) fuelModal(null, () => t.reload()); });
}

// ---------------------------------------------------------------- services
export async function services(el) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const d = (await api('/api/fleet/services')).data;
  const open = d.services.filter((x) => x.status === 'open'); const recent = d.services.filter((x) => x.status !== 'open');
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Servis' }), title: 'Servis Kendaraan', description: 'Rencana servis yang jatuh tempo (kilometer atau tanggal), order terbuka dan servis 90 hari terakhir.' })}
    <div class="grid g-2" style="margin-bottom:16px"><div class="card"><div class="card-head"><h3>Jatuh tempo</h3></div>${d.plans.length ? html`<div class="table-wrap"><table class="data"><tbody>${d.plans.map((p) => html`<tr><td><b>${p.name}</b><div class="secondary-text"><a href="/fleet/vehicles/${p.vehicle_id}?tab=services">${p.plate_number} · ${p.vehicle_name}</a></div></td>
        <td><span class="small">${planDue(p)}</span></td><td>${badge(...PLAN_STATE[p.state])}</td><td>${p.open_service_id ? badge('Order terbuka', 'blue') : can(M, 'create') ? html`<button class="btn sm" data-plan="${p.id}" data-vehicle="${p.vehicle_id}">Buat order</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada yang jatuh tempo.</p>`}</div>
    <div class="card"><div class="card-head"><h3>Order terbuka</h3></div>${open.length ? html`<div class="table-wrap"><table class="data"><tbody>${open.map((x) => html`<tr><td><b>${x.title}</b><div class="secondary-text"><a href="/fleet/vehicles/${x.vehicle_id}?tab=services">${x.plate_number}</a> · ${x.number} · ${SERVICE[x.service_type]}</div></td><td class="nowrap" style="${x.scheduled_date < d.today ? 'color:var(--red)' : ''}">${fmt.date(x.scheduled_date)}</td><td>${can(M, 'update') ? html`<button class="btn sm primary" data-done="${x.id}">Selesai</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada order terbuka.</p>`}</div></div>
    <div class="card"><div class="card-head"><h3>Selesai 90 hari terakhir</h3></div>${recent.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Pekerjaan</th><th>Kendaraan</th><th>Tanggal</th><th>Bengkel</th><th class="num">Odometer</th><th class="num">Biaya</th></tr></thead><tbody>${recent.map((x) => html`<tr><td>${x.title}<div class="secondary-text">${x.number} · ${SERVICE[x.service_type]}${x.status === 'cancelled' ? ' · dibatalkan' : ''}</div></td><td>${x.plate_number}</td><td class="nowrap">${fmt.date(x.done_date || x.scheduled_date)}</td><td>${x.vendor || '—'}</td><td class="num">${km(x.odometer)}</td><td class="num">${Number(x.cost) ? money(x.cost) : '—'}</td></tr>`)}</tbody></table></div>` : emptyState({ icon: 'wrench', title: 'Belum ada servis' })}</div></div>`);
  el.addEventListener('click', (e) => {
    const p = e.target.closest('[data-plan]'); if (p) busy(p, async () => { try { await api(`/api/fleet/vehicles/${p.dataset.vehicle}/services`, { method: 'POST', body: { plan_id: p.dataset.plan } }); toast('Order servis dibuat'); services(el); } catch (err) { toastError(err); } });
    const dn = e.target.closest('[data-done]'); if (dn) completeService(open.find((x) => x.id === dn.dataset.done), null, () => services(el));
  });
}

// --------------------------------------------------------------- documents
export async function documents(el) {
  el = freshView(el);
  const days = Number(query().days || 60);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const d = (await api(`/api/fleet/documents?days=${days}`)).data;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Dokumen kendaraan' }), title: 'Dokumen Kendaraan', description: 'STNK, pajak, KIR, asuransi dan izin yang sudah lewat atau akan berakhir. Admin dan pengemudi mendapat notifikasi 30 hari sebelumnya.' })}
    <div class="card" style="margin-bottom:12px"><div class="toolbar" style="border:0"><div class="btn-group">${[[30, '30 hari'], [60, '60 hari'], [90, '90 hari'], [365, '1 tahun']].map(([n, l]) => html`<button class="btn sm ${days === n ? 'on' : ''}" data-days="${n}">${l}</button>`)}</div></div></div>
    <div class="card">${d.data.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Kendaraan</th><th>Dokumen</th><th>Nomor / penerbit</th><th>Berlaku s.d.</th><th>Status</th></tr></thead><tbody>
      ${d.data.map((x) => html`<tr class="clickable" data-href="/fleet/vehicles/${x.vehicle_id}?tab=documents"><td><b>${x.plate_number}</b><div class="secondary-text">${x.vehicle_name}${x.driver_name ? ' · ' + x.driver_name : ''}</div></td><td>${x.name}</td><td>${x.number || '—'}<div class="secondary-text">${x.issuer || ''}</div></td>
        <td class="nowrap">${fmt.date(x.expiry_date)}<div class="secondary-text">${x.days_left < 0 ? `lewat ${-x.days_left} hari` : `${x.days_left} hari lagi`}</div></td><td>${badge(...DOC_STATE[x.state])}</td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'checkCircle', title: `Tidak ada dokumen berakhir dalam ${days} hari` })}</div></div>`);
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-days]'); if (b) { setQuery({ days: b.dataset.days }); documents(el); return; }
    const tr = e.target.closest('tr[data-href]'); if (tr) navigate(tr.dataset.href);
  });
}

export function routes(route, guard) {
  route('/fleet', guard(M, overview));
  route('/fleet/vehicles', guard(M, vehicles));
  route('/fleet/vehicles/new', guard(M, newVehicle, 'create'));
  route('/fleet/vehicles/:id', guard(M, (el, p) => vehicle(el, p.id)));
  route('/fleet/vehicles/:id/edit', guard(M, (el, p) => editVehicle(el, p.id), 'update'));
  route('/fleet/fuel', guard(M, fuel));
  route('/fleet/services', guard(M, services));
  route('/fleet/documents', guard(M, documents));
}
