// Quality views: overview, checks (list, record), alerts / NCR (list,
// detail with root cause & actions), control points.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, openModal, busy, navigate, $, $$, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, formFields, collect, validate, bindLookups, lookupFetcher, timeline, emptyState, errorState, loadingBlock } from '../components.js';
import { registerNav, can } from '../shell.js';

const M = 'quality';
const crumbs = (...rest) => [{ label: 'Quality', href: '/quality' }, ...rest];
const CHECK = { todo: ['Menunggu', 'amber'], pass: ['Lulus', 'green'], fail: ['Gagal', 'red'] };
const STAGE = { new: ['Baru', 'blue'], investigating: ['Investigasi', 'amber'], action: ['Tindakan', 'teal'], closed: ['Ditutup', 'green'], cancelled: ['Dibatalkan', ''] };
const PRIORITY = { low: ['Rendah', ''], normal: ['Normal', 'blue'], high: ['Tinggi', 'amber'], urgent: ['Mendesak', 'red'] };
const TRIGGER = { receipt: 'Penerimaan barang', production: 'Hasil produksi', manual: 'Manual' };
const TYPE = { pass_fail: 'Lulus / gagal', measure: 'Pengukuran', checklist: 'Checklist' };
const SOURCE = { inventory: 'Penerimaan', manufacturing: 'Produksi', quality: 'Manual' };
const errBox = (root, err) => { const b = $('[data-err]', root); if (!b) { toastError(err); return; } b.textContent = err.message; b.classList.remove('hidden'); };
const spec = (c) => (c.check_type === 'measure' ? `${c.min_value !== null ? fmt.qty(c.min_value) : '−∞'} – ${c.max_value !== null ? fmt.qty(c.max_value) : '∞'} ${c.measure_unit}` : TYPE[c.check_type]);

registerNav(M, [
  { items: [{ label: 'Overview', href: '/quality', icon: 'home', match: /^\/quality\/?$/ }] },
  { label: 'Pengendalian mutu', items: [{ label: 'Pemeriksaan', href: '/quality/checks', icon: 'checkCircle', match: /^\/quality\/checks/ }, { label: 'Peringatan Mutu (NCR)', href: '/quality/alerts', icon: 'alert', match: /^\/quality\/alerts/ }] },
  { label: 'Konfigurasi', items: [{ label: 'Titik Kontrol', href: '/quality/control-points', icon: 'shield' }] },
]);

export async function overview(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Quality Overview', description: 'Pemeriksaan mutu penerimaan & produksi dan peringatan mutu 90 hari terakhir.',
    actions: can(M, 'create') ? html`<button class="btn" data-new-check>${icon('checkCircle', 'sm')} Pemeriksaan manual</button><button class="btn primary" data-new-alert>${icon('alert', 'sm')} Laporkan NCR</button>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  bindCreate(el);
  let o;
  try { o = (await api('/api/quality/overview')).data; } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  const rate = (r) => { const t = Number(r.pass) + Number(r.fail); return t ? Math.round((Number(r.pass) / t) * 100) : 0; };
  const table = (rows, label) => (rows.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>${label}</th><th class="num">Lulus</th><th class="num">Gagal</th><th class="num">Tingkat lulus</th></tr></thead><tbody>${rows.map((r) => html`<tr><td>${SOURCE[r.label] || r.label}</td><td class="num">${r.pass}</td><td class="num" style="${Number(r.fail) ? 'color:var(--red);font-weight:700' : ''}">${r.fail}</td><td class="num">${rate(r)}%</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada data.</p>`);
  render($('[data-body]', el), html`<div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Pemeriksaan menunggu', value: fmt.number(o.todo), link: '/quality/checks', tone: Number(o.todo) ? 'warning' : '', icon: 'checkCircle' })}
      ${kpiCard({ label: 'Tingkat lulus', value: o.pass_rate === null ? '—' : `${fmt.number(o.pass_rate, 1)}%`, hint: `${o.passed} lulus · ${o.failed} gagal`, icon: 'shield' })}
      ${kpiCard({ label: 'NCR terbuka', value: fmt.number(o.open_alerts), hint: Number(o.late_alerts) ? `${o.late_alerts} lewat tenggat` : '', tone: Number(o.late_alerts) ? 'warning' : '', link: '/quality/alerts', icon: 'alert' })}
      ${kpiCard({ label: 'Sumber pemeriksaan', value: o.by_source.map((x) => `${SOURCE[x.label] || x.label} ${Number(x.pass) + Number(x.fail)}`).join(' · ') || '—' })}</div>
    <div class="grid g-main"><div class="card"><div class="card-head"><h3>Per produk</h3></div>${table(o.by_product, 'Produk')}</div><div class="card"><div class="card-head"><h3>Per supplier (penerimaan)</h3></div>${table(o.by_supplier, 'Supplier')}</div></div>`);
}

function bindCreate(el) {
  $('[data-new-check]', el)?.addEventListener('click', async () => {
    const points = (await api('/api/quality/control-points')).data.filter((p) => p.active);
    const fields = [{ name: 'control_point_id', label: 'Titik kontrol', type: 'select', options: points.map((p) => ({ value: p.id, label: `${p.name} · ${TYPE[p.check_type]}` })), help: 'Kosongkan untuk pemeriksaan lulus/gagal biasa.' },
      { name: 'title', label: 'Judul', max: 200, placeholder: 'mis. Inspeksi stok gudang' }, { name: 'product_id', label: 'Produk', type: 'lookup', labelKey: 'product_name', lookup: { fetch: lookupFetcher('/api/quality/products', (p) => ({ id: p.id, label: p.name, hint: p.sku })) } },
      { name: 'quantity', label: 'Qty', type: 'number', min: 0 }, { name: 'source_reference', label: 'Referensi', max: 120 }];
    const d = openDrawer({ title: 'Pemeriksaan manual', body: html`<form data-form>${formFields(fields, {})}</form><div class="callout red hidden" data-err style="margin-top:10px"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Buat</button>` });
    bindLookups($('[data-form]', d.el), fields);
    $('[data-ok]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const v = collect($('[data-form]', d.el), fields); for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
      try { const r = await api('/api/quality/checks', { method: 'POST', body: v }); d.close(); navigate(`/quality/checks/${r.data.id}`); } catch (err) { errBox(d.el, err); } }));
  });
  $('[data-new-alert]', el)?.addEventListener('click', () => {
    const fields = [{ name: 'title', label: 'Judul temuan', required: true, max: 200, full: true }, { name: 'product_id', label: 'Produk', type: 'lookup', labelKey: 'product_name', lookup: { fetch: lookupFetcher('/api/quality/products', (p) => ({ id: p.id, label: p.name, hint: p.sku })) } },
      { name: 'priority', label: 'Prioritas', type: 'select', required: true, options: Object.entries(PRIORITY).map(([value, [label]]) => ({ value, label })) }, { name: 'partner_name', label: 'Supplier / customer', max: 200 },
      { name: 'source_reference', label: 'Referensi', max: 120 }, { name: 'deadline', label: 'Tenggat', type: 'date' }, { name: 'description', label: 'Deskripsi temuan', type: 'textarea', rows: 4 }];
    const d = openDrawer({ title: 'Laporkan peringatan mutu (NCR)', body: html`<form data-form>${formFields(fields, { priority: 'normal' })}</form><div class="callout red hidden" data-err style="margin-top:10px"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Laporkan</button>` });
    bindLookups($('[data-form]', d.el), fields);
    $('[data-ok]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const f = $('[data-form]', d.el); const v = collect(f, fields); if (!validate(f, fields, v)) return; for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
      try { const r = await api('/api/quality/alerts', { method: 'POST', body: v }); d.close(); navigate(`/quality/alerts/${r.data.id}`); } catch (err) { errBox(d.el, err); } }));
  });
}

// ------------------------------------------------------------------ checks
export function checks(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Pemeriksaan' }), title: 'Pemeriksaan Mutu', description: 'Dibuat otomatis dari penerimaan barang & hasil produksi sesuai titik kontrol.', actions: can(M, 'create') ? html`<button class="btn primary" data-new-check>${icon('plus', 'sm')} Pemeriksaan manual</button>` : '' })}<div data-table></div></div>`);
  bindCreate(el);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, produk, referensi…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'todo', options: [{ value: 'todo', label: 'Menunggu' }, { value: 'fail', label: 'Gagal' }, { value: 'pass', label: 'Lulus' }, { value: 'all', label: 'Semua' }] }],
    columns: [
      { label: 'Pemeriksaan', render: (c) => html`<span class="primary-text">${c.title}</span><div class="secondary-text">${c.number} · ${spec(c)}</div>` },
      { label: 'Produk', render: (c) => html`${c.product_name || '—'}${c.quantity !== null ? html`<div class="secondary-text">qty ${fmt.qty(c.quantity)}</div>` : ''}` },
      { label: 'Sumber', render: (c) => html`${SOURCE[c.source_module] || c.source_module}<div class="secondary-text">${c.source_reference}${c.partner_name ? ' · ' + c.partner_name : ''}</div>` },
      { label: 'Status', render: (c) => html`${badge(...CHECK[c.status])}${c.checked_by_name ? html`<div class="secondary-text">${c.checked_by_name}</div>` : ''}` },
      { label: 'Dibuat', render: (c) => html`<span class="small nowrap">${fmt.ago(c.created_at)}</span>` },
    ],
    fetch: (p, signal) => api('/api/quality/checks' + qs(p), { signal }),
    rowLink: (c) => `/quality/checks/${c.id}`,
    empty: { icon: 'checkCircle', title: 'Tidak ada pemeriksaan', text: 'Atur titik kontrol agar pemeriksaan dibuat otomatis saat barang diterima atau selesai diproduksi.' },
  });
}

export async function check(el, id) {
  el = freshView(el);
  render(el, html`<div class="page narrow">${loadingBlock()}</div>`);
  let c;
  try { c = (await api(`/api/quality/checks/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const todo = c.status === 'todo' && can(M, 'update');
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Pemeriksaan', href: '/quality/checks' }, { label: c.number }), title: c.title, description: html`${c.number}${c.product_name ? ' · ' + c.product_name : ''}${c.quantity !== null ? ` · qty ${fmt.qty(c.quantity)}` : ''}`, actions: badge(...CHECK[c.status]) })}
    ${c.alert_id ? html`<div class="callout red" style="margin-bottom:14px">${icon('alert', 'sm')} Pemeriksaan gagal — <a href="/quality/alerts/${c.alert_id}">lihat peringatan mutu (NCR)</a>.</div>` : ''}
    <div class="card" style="margin-bottom:14px"><div class="card-body"><dl class="kv"><dt>Jenis</dt><dd>${TYPE[c.check_type]}</dd>${c.check_type === 'measure' ? html`<dt>Spesifikasi</dt><dd><b>${spec(c)}</b></dd>` : ''}
      <dt>Sumber</dt><dd>${SOURCE[c.source_module] || c.source_module} ${c.source_link ? html`<a href="${c.source_link}">${c.source_reference}</a>` : c.source_reference}</dd>${c.partner_name ? html`<dt>Supplier</dt><dd>${c.partner_name}</dd>` : ''}
      ${c.checked_at ? html`<dt>Diperiksa</dt><dd>${c.checked_by_name} · ${fmt.datetime(c.checked_at)}</dd>` : ''}${c.measured_value !== null ? html`<dt>Hasil ukur</dt><dd><b style="color:${c.status === 'pass' ? 'var(--green)' : 'var(--red)'}">${fmt.qty(c.measured_value)} ${c.measure_unit}</b></dd>` : ''}</dl>
      ${c.instructions ? html`<div class="section-title" style="margin-top:12px">Instruksi</div><p style="white-space:pre-wrap;margin:4px 0 0">${c.instructions}</p>` : ''}
      ${c.status !== 'todo' && c.checklist_result.length ? html`<div class="section-title" style="margin-top:12px">Checklist</div><ul class="list-plain small">${c.checklist_result.map((x) => html`<li>${x.ok ? badge('OK', 'green') : badge('Tidak', 'red')}<span class="grow">${x.label}</span></li>`)}</ul>` : ''}
      ${c.notes ? html`<div class="section-title" style="margin-top:12px">Catatan</div><p style="white-space:pre-wrap;margin:4px 0 0">${c.notes}</p>` : ''}</div></div>
    ${todo ? html`<div class="card"><div class="card-head"><h3>Catat hasil</h3></div><div class="card-body">
      ${c.check_type === 'measure' ? html`<div class="field"><label>Hasil ukur (${c.measure_unit || 'nilai'})</label><input class="input num" type="number" step="any" name="measured_value" style="max-width:220px"></div>` : ''}
      ${c.check_type === 'checklist' ? html`<div class="stack" style="gap:8px">${c.checklist.map((item, i) => html`<label class="row"><input type="checkbox" data-item="${i}"> ${item}</label>`)}</div>` : ''}
      <div class="field" style="margin-top:12px"><label>Catatan / temuan</label><textarea class="input" name="notes" rows="3" placeholder="Wajib diisi bila gagal"></textarea></div>
      <div class="row" style="margin-top:12px">${c.check_type === 'pass_fail' ? html`<button class="btn danger" data-result="fail">${icon('x', 'sm')} Gagal</button><button class="btn primary" data-result="pass">${icon('check', 'sm')} Lulus</button>` : html`<button class="btn primary" data-result="auto">${icon('check', 'sm')} Simpan hasil</button>`}</div>
      <p class="muted small">Pemeriksaan gagal otomatis membuat peringatan mutu (NCR).</p><div class="callout red hidden" data-err></div></div></div>` : ''}
    <div class="card" style="margin-top:14px"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(c.events)}</div></div></div>`);
  $$('[data-result]', el).forEach((b) => b.addEventListener('click', () => busy(b, async () => {
    const body = { notes: $('[name=notes]', el).value };
    if (b.dataset.result !== 'auto') body.result = b.dataset.result;
    if (c.check_type === 'measure') body.measured_value = $('[name=measured_value]', el).value;
    if (c.check_type === 'checklist') body.checklist_result = $$('[data-item]', el).map((i) => i.checked);
    try { const r = (await api(`/api/quality/checks/${id}/record`, { method: 'POST', body })).data; toast(r.status === 'pass' ? 'Lulus' : 'Gagal — NCR dibuat', r.status === 'pass' ? 'success' : 'error'); check(el, id); } catch (err) { errBox(el, err); }
  })));
}

// ------------------------------------------------------------------ alerts
export function alerts(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Peringatan Mutu' }), title: 'Peringatan Mutu (NCR)', actions: can(M, 'create') ? html`<button class="btn primary" data-new-alert>${icon('plus', 'sm')} Laporkan NCR</button>` : '' })}<div data-table></div></div>`);
  bindCreate(el);
  new DataTable($('[data-table]', el), {
    search: false,
    filters: [{ key: 'stage', label: 'Tahap', type: 'chips', default: 'open', options: [{ value: 'open', label: 'Terbuka' }, { value: 'closed', label: 'Ditutup' }, { value: 'all', label: 'Semua' }] }],
    columns: [
      { label: 'NCR', render: (a) => html`<span class="primary-text">${a.title}</span><div class="secondary-text">${a.number}${a.check_number ? ' · dari ' + a.check_number : ''}</div>` },
      { label: 'Produk / mitra', render: (a) => html`${a.product_name || '—'}<div class="secondary-text">${a.partner_name || ''}</div>` },
      { label: 'Prioritas', render: (a) => badge(...PRIORITY[a.priority]) }, { label: 'Tahap', render: (a) => badge(...STAGE[a.stage]) },
      { label: 'PIC', render: (a) => html`${a.assignee_name || '—'}${a.deadline ? html`<div class="secondary-text" style="${a.deadline < new Date().toISOString().slice(0, 10) && !['closed', 'cancelled'].includes(a.stage) ? 'color:var(--red)' : ''}">tenggat ${fmt.date(a.deadline)}</div>` : ''}` },
    ],
    fetch: (p, signal) => api('/api/quality/alerts' + qs(p), { signal }),
    rowLink: (a) => `/quality/alerts/${a.id}`,
    empty: { icon: 'shield', title: 'Tidak ada peringatan mutu' },
  });
}

export async function alert(el, id) {
  el = freshView(el);
  render(el, html`<div class="page narrow">${loadingBlock()}</div>`);
  let a;
  try { a = (await api(`/api/quality/alerts/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const open = !['closed', 'cancelled'].includes(a.stage) && can(M, 'update');
  const dis = open ? '' : raw('disabled');
  const next = { new: 'investigating', investigating: 'action', action: 'closed' }[a.stage];
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Peringatan Mutu', href: '/quality/alerts' }, { label: a.number }), title: a.title, description: html`${a.number}${a.product_name ? ' · ' + a.product_name : ''}${a.partner_name ? ' · ' + a.partner_name : ''}${a.check_number ? html` · dari <a href="/quality/checks/${a.check_id}">${a.check_number}</a>` : ''}`, actions: html`${badge(...PRIORITY[a.priority])}${badge(...STAGE[a.stage])}` })}
    ${a.description ? html`<div class="card" style="margin-bottom:14px"><div class="card-head"><h3>Temuan</h3></div><div class="card-body" style="white-space:pre-wrap">${a.description}</div></div>` : ''}
    <div class="card" style="margin-bottom:14px"><div class="card-body"><div class="form-grid">
      <div class="field"><label>PIC</label><select class="input" name="assignee_id" ${dis}><option value="">—</option>${a.users.map((u) => html`<option value="${u.id}" ${u.id === a.assignee_id ? raw('selected') : ''}>${u.full_name}</option>`)}</select></div>
      <div class="field"><label>Tenggat</label><input class="input" type="date" name="deadline" value="${a.deadline || ''}" ${dis}></div>
      <div class="field full"><label>Akar masalah</label><textarea class="input" name="root_cause" rows="3" ${dis}>${a.root_cause}</textarea></div>
      <div class="field full"><label>Tindakan korektif</label><textarea class="input" name="corrective_action" rows="3" ${dis}>${a.corrective_action}</textarea></div>
      <div class="field full"><label>Tindakan pencegahan</label><textarea class="input" name="preventive_action" rows="3" ${dis}>${a.preventive_action}</textarea></div></div>
      ${open ? html`<div class="row" style="margin-top:12px;flex-wrap:wrap"><button class="btn" data-save>${icon('check', 'sm')} Simpan</button>${next && (next !== 'closed' || a.can_close) ? html`<button class="btn primary" data-stage="${next}">${{ investigating: 'Mulai investigasi', action: 'Lanjut ke tindakan', closed: 'Tutup NCR' }[next]}</button>` : ''}${a.can_close ? html`<button class="btn ghost" data-stage="cancelled">Batalkan</button>` : ''}</div><div class="callout red hidden" data-err style="margin-top:10px"></div>` : ''}</div></div>
    <div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(a.events)}</div></div></div>`);
  const save = async (stage) => {
    const v = (n) => $(`[name=${n}]`, el).value;
    try { await api(`/api/quality/alerts/${id}`, { method: 'PUT', body: { stage, assignee_id: v('assignee_id') || null, deadline: v('deadline') || null, root_cause: v('root_cause'), corrective_action: v('corrective_action'), preventive_action: v('preventive_action') } }); toast(stage === a.stage ? 'Disimpan' : `Tahap: ${STAGE[stage][0]}`); alert(el, id); } catch (err) { errBox(el, err); }
  };
  $('[data-save]', el)?.addEventListener('click', (e) => busy(e.currentTarget, () => save(a.stage)));
  $$('[data-stage]', el).forEach((b) => b.addEventListener('click', () => busy(b, () => save(b.dataset.stage))));
}

// ---------------------------------------------------------- control points
export async function controlPoints(el) {
  el = freshView(el);
  const rows = (await api('/api/quality/control-points')).data;
  const manage = can(M, 'approve');
  const fields = [
    { name: 'name', label: 'Nama', required: true, max: 160, full: true }, { name: 'trigger', label: 'Dipicu oleh', type: 'select', required: true, options: Object.entries(TRIGGER).map(([value, label]) => ({ value, label })) },
    { name: 'product_id', label: 'Produk', type: 'lookup', labelKey: 'product_name', lookup: { fetch: lookupFetcher('/api/quality/products', (p) => ({ id: p.id, label: p.name, hint: p.sku })) }, help: 'Kosongkan untuk semua produk.' },
    { name: 'check_type', label: 'Jenis', type: 'select', required: true, options: Object.entries(TYPE).map(([value, label]) => ({ value, label })) }, { name: 'measure_unit', label: 'Satuan ukur', max: 30, placeholder: 'mm, kg, °C' },
    { name: 'min_value', label: 'Minimum', type: 'number' }, { name: 'max_value', label: 'Maksimum', type: 'number' },
    { name: 'checklist', label: 'Butir checklist (satu per baris)', type: 'textarea', rows: 4 }, { name: 'instructions', label: 'Instruksi pemeriksaan', type: 'textarea', rows: 3 },
    { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' },
  ];
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Titik Kontrol' }), title: 'Titik Kontrol', description: 'Apa yang diperiksa dan kapan. Pemeriksaan dibuat otomatis untuk setiap produk yang cocok.', actions: manage ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Titik kontrol</button>` : '' })}
    <div class="card">${rows.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Titik kontrol</th><th>Pemicu</th><th>Produk</th><th>Pemeriksaan</th><th class="num">Gagal</th></tr></thead><tbody>
      ${rows.map((p) => html`<tr class="${manage ? 'clickable' : ''}" data-p="${p.id}" style="${p.active ? '' : 'opacity:.55'}"><td><b>${p.name}</b><div class="secondary-text">${spec(p)}</div></td><td>${TRIGGER[p.trigger]}</td><td>${p.product_name || html`<span class="muted">Semua produk</span>`}</td><td class="num">${p.check_count}</td><td class="num">${p.fail_count}</td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'shield', title: 'Belum ada titik kontrol', text: 'Contoh: "Cek kemasan & jumlah" untuk semua penerimaan, atau "Ukur diameter pipa 49–51 mm" untuk produk tertentu.' })}</div></div>`);
  const edit = (p) => {
    const d = openDrawer({ title: p ? `Ubah ${p.name}` : 'Titik kontrol baru', body: html`<form data-form>${formFields(fields, p ? { ...p, checklist: (p.checklist || []).join('\n') } : { trigger: 'receipt', check_type: 'pass_fail', active: true })}</form><div class="callout red hidden" data-err style="margin-top:10px"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    bindLookups($('[data-form]', d.el), fields);
    $('[data-ok]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const f = $('[data-form]', d.el); const v = collect(f, fields); if (!validate(f, fields, v)) return; if (v.product_id === '') v.product_id = null;
      try { await api(`/api/quality/control-points${p ? '/' + p.id : ''}`, { method: p ? 'PUT' : 'POST', body: v }); d.close(); toast('Titik kontrol disimpan'); controlPoints(el); } catch (err) { errBox(d.el, err); } }));
  };
  el.addEventListener('click', (e) => { if (!manage) return; if (e.target.closest('[data-new]')) edit(null); const r = e.target.closest('[data-p]'); if (r) edit(rows.find((x) => x.id === r.dataset.p)); });
}

export function routes(route, guard) {
  route('/quality', guard(M, overview));
  route('/quality/checks', guard(M, checks));
  route('/quality/checks/:id', guard(M, (el, p) => check(el, p.id)));
  route('/quality/alerts', guard(M, alerts));
  route('/quality/alerts/:id', guard(M, (el, p) => alert(el, p.id)));
  route('/quality/control-points', guard(M, controlPoints));
}
