// Manufacturing views: overview, manufacturing orders (list, new, detail with
// components, work orders and production), shop-floor work queue, bills of
// materials (editor with components & routing), material requirements and
// work centers.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, openModal, confirmDialog, busy, navigate, query, $, $$, today, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, formFields, collect, validate, attachLookup, lookupFetcher, timeline, barList, emptyState, errorState, loadingBlock } from '../components.js';
import { registerNav, can, actionAllowed } from '../shell.js';

const M = 'manufacturing';
const crumbs = (...rest) => [{ label: 'Manufacturing', href: '/manufacturing' }, ...rest];
const STATUS = { draft: ['Draft', ''], confirmed: ['Siap produksi', 'blue'], in_progress: ['Berjalan', 'amber'], done: ['Selesai', 'green'], cancelled: ['Dibatalkan', 'red'] };
const WO = { pending: ['Menunggu', ''], running: ['Berjalan', 'amber'], paused: ['Jeda', 'blue'], done: ['Selesai', 'green'] };
const qty = (v, u = '') => `${fmt.qty(v)}${u ? ' ' + u : ''}`;
const mins = (m) => { const v = Math.round(Number(m) || 0); return v >= 60 ? `${Math.floor(v / 60)}j ${v % 60}m` : `${v}m`; };
const errBox = (root, err) => { const b = $('[data-err]', root); if (!b) { toastError(err); return; } b.textContent = err.message; b.classList.remove('hidden'); };

registerNav(M, [
  { items: [{ label: 'Overview', href: '/manufacturing', icon: 'home', match: /^\/manufacturing\/?$/ }] },
  { label: 'Produksi', items: [
    { label: 'Perintah Produksi', href: '/manufacturing/orders', icon: 'factory', match: /^\/manufacturing\/orders/ },
    { label: 'Antrian Work Order', href: '/manufacturing/work-queue', icon: 'clock' },
    { label: 'Kebutuhan Bahan', href: '/manufacturing/requirements', icon: 'box' },
  ] },
  { label: 'Data Produksi', items: [{ label: 'Bill of Materials', href: '/manufacturing/boms', icon: 'layers', match: /^\/manufacturing\/boms/ }, { label: 'Work Center', href: '/manufacturing/workcenters', icon: 'wrench' }] },
]);

// ---------------------------------------------------------------- overview
export async function overview(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Manufacturing Overview', description: 'Perintah produksi, kekurangan bahan dan hasil produksi.',
    actions: can(M, 'create') ? html`<a class="btn" href="/manufacturing/boms/new">${icon('layers', 'sm')} BOM baru</a><a class="btn primary" href="/manufacturing/orders/new">${icon('plus', 'sm')} Perintah produksi</a>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  let o;
  try { o = (await api('/api/manufacturing/overview')).data; } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'MO berjalan', value: fmt.number(o.in_progress), hint: `${o.confirmed} siap · ${o.draft} draft`, link: '/manufacturing/orders', icon: 'factory' })}
      ${kpiCard({ label: 'MO terlambat', value: fmt.number(o.late), tone: Number(o.late) ? 'warning' : '', link: '/manufacturing/orders', icon: 'clock' })}
      ${kpiCard({ label: 'Selesai bulan ini', value: fmt.number(o.done_month), hint: `Biaya produksi ${fmt.compact(o.cost_month, o.currency)}`, link: '/manufacturing/orders?status=done', icon: 'checkCircle' })}
      ${kpiCard({ label: 'Bahan kurang', value: fmt.number(o.shortages.length), hint: 'setelah stok & penerimaan masuk', tone: o.shortages.length ? 'warning' : '', link: '/manufacturing/requirements', icon: 'box' })}
    </div>
    <div class="grid g-main"><div class="card"><div class="card-head"><h3>Kekurangan bahan</h3><a class="btn sm ghost" href="/manufacturing/requirements">Semua</a></div>
      ${o.shortages.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Bahan</th><th class="num">Dibutuhkan</th><th class="num">Tersedia</th><th class="num">Kurang</th></tr></thead><tbody>${o.shortages.slice(0, 8).map((r) => html`<tr><td><b>${r.name}</b><div class="secondary-text">${r.sku} · ${r.order_numbers}</div></td><td class="num">${qty(r.needed, r.uom_name)}</td><td class="num">${qty(r.available)}</td><td class="num" style="color:var(--red);font-weight:700">${qty(r.shortage)}</td></tr>`)}</tbody></table></div>`
        : html`<p class="muted small" style="padding:14px 18px;margin:0">Semua bahan untuk MO terbuka tersedia.</p>`}</div>
      <div class="card"><div class="card-head"><h3>Hasil produksi 30 hari</h3></div><div class="card-body">${o.top_products.length ? barList(o.top_products.map((p) => ({ label: p.product_name, value: Number(p.qty) })), { format: (v) => fmt.qty(v), color: 'var(--amber)' }) : html`<p class="muted small" style="margin:0">Belum ada produksi.</p>`}</div></div></div>`);
}

// ------------------------------------------------------------------ orders
export function orders(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Perintah Produksi' }), title: 'Perintah Produksi', actions: can(M, 'create') ? html`<a class="btn primary" href="/manufacturing/orders/new">${icon('plus', 'sm')} Perintah produksi</a>` : '' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, produk, referensi…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: query().status || 'open', options: [{ value: 'open', label: 'Terbuka' }, { value: 'in_progress', label: 'Berjalan' }, { value: 'done', label: 'Selesai' }, { value: 'all', label: 'Semua' }] }],
    columns: [
      { label: 'MO', render: (o) => html`<span class="primary-text">${o.product_name}</span><div class="secondary-text">${o.number}${o.origin ? ' · ' + o.origin : ''}</div>` },
      { label: 'Qty', align: 'num', render: (o) => html`${qty(o.quantity, o.uom_name)}${o.status === 'done' ? html`<div class="secondary-text">hasil ${qty(o.quantity_produced)}</div>` : ''}` },
      { label: 'Work order', render: (o) => (Number(o.wo_total) ? `${o.wo_done}/${o.wo_total}` : '—') },
      { label: 'Jadwal', render: (o) => html`<span class="nowrap">${fmt.date(o.planned_start)}</span>${o.deadline ? html`<div class="secondary-text" style="${o.deadline < today() && !['done', 'cancelled'].includes(o.status) ? 'color:var(--red);font-weight:650' : ''}">tenggat ${fmt.date(o.deadline)}</div>` : ''}` },
      { label: 'Status', render: (o) => badge(...STATUS[o.status]) },
    ],
    fetch: (p, signal) => api('/api/manufacturing/orders' + qs(p), { signal }),
    rowLink: (o) => `/manufacturing/orders/${o.id}`,
    empty: { icon: 'factory', title: 'Belum ada perintah produksi', text: 'Buat BOM untuk produk jadi, lalu buat perintah produksi.' },
  });
}

export async function newOrder(el) {
  render(el, html`<div class="page narrow">${loadingBlock()}</div>`);
  const [boms, locs] = await Promise.all([api('/api/manufacturing/boms'), api('/api/manufacturing/workcenters')]);
  if (!boms.data.length) { render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Perintah baru' }), title: 'Perintah produksi baru' })}<div class="card">${emptyState({ icon: 'layers', title: 'Belum ada BOM', text: 'Buat Bill of Materials dulu untuk produk yang akan diproduksi.', action: html`<a class="btn primary" href="/manufacturing/boms/new">BOM baru</a>` })}</div></div>`); return; }
  void locs;
  const fields = [
    { name: 'bom_id', label: 'Produk (BOM)', type: 'select', required: true, full: true, options: boms.data.map((b) => ({ value: b.id, label: `${b.product_name} · ${b.code} (per ${fmt.qty(b.quantity)} ${b.uom_name})` })) },
    { name: 'quantity', label: 'Qty produksi', type: 'number', min: 0.0001, required: true }, { name: 'origin', label: 'Referensi', max: 120, placeholder: 'mis. SO/2026/00012 atau stok' },
    { name: 'planned_start', label: 'Mulai', type: 'date', required: true }, { name: 'deadline', label: 'Tenggat', type: 'date' },
    { name: 'notes', label: 'Catatan', type: 'textarea', rows: 2 },
  ];
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Perintah Produksi', href: '/manufacturing/orders' }, { label: 'Baru' }), title: 'Perintah produksi baru', actions: html`<a class="btn" href="/manufacturing/orders">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Buat</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div><div class="card"><div class="card-body" data-form>${formFields(fields, { quantity: 1, planned_start: today() })}</div></div>
    <p class="muted small">Kebutuhan bahan dan work order dihitung dari BOM sesuai qty.</p></div>`);
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const f = $('[data-form]', el); const v = collect(f, fields); if (!validate(f, fields, v)) return;
    for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
    try { const r = await api('/api/manufacturing/orders', { method: 'POST', body: v }); toast(`${r.data.number} dibuat`); navigate(`/manufacturing/orders/${r.data.id}`, { replace: true }); } catch (err) { errBox(el, err); }
  }));
}

export async function order(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let o;
  try { o = (await api(`/api/manufacturing/orders/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const money = (v) => fmt.money(v, o.currency);
  const open = ['confirmed', 'in_progress'].includes(o.status);
  const A = [];
  if (o.status === 'draft' && can(M, 'update')) A.push(html`<button class="btn primary" data-a="confirm">${icon('check', 'sm')} Konfirmasi</button>`);
  if (o.status === 'confirmed' && can(M, 'update')) A.push(html`<button class="btn" data-a="start">${icon('clock', 'sm')} Mulai produksi</button>`);
  if (open && can(M, 'update')) A.push(html`<button class="btn primary" data-produce>${icon('checkCircle', 'sm')} Selesaikan produksi</button>`);
  if (['draft', 'confirmed', 'in_progress'].includes(o.status) && o.can_supervise && actionAllowed('manufacturing.orders.cancel')) A.push(html`<button class="btn ghost" data-cancel>Batalkan</button>`);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Perintah Produksi', href: '/manufacturing/orders' }, { label: o.number }), title: `${o.product_name}`, description: html`${o.number} · ${qty(o.quantity, o.uom_name)}${o.origin ? ' · ' + o.origin : ''} · mulai ${fmt.date(o.planned_start)}${o.deadline ? ' · tenggat ' + fmt.date(o.deadline) : ''}`, actions: html`${badge(...STATUS[o.status])}${A}` })}
    ${o.status === 'done' ? html`<div class="callout green" style="margin-bottom:14px">${icon('checkCircle', 'sm')} Dihasilkan ${qty(o.quantity_produced, o.uom_name)} pada ${fmt.datetime(o.done_at)}. Stok dicatat di Inventory: ${o.inventory_reference}.</div>` : ''}
    ${o.status === 'cancelled' ? html`<div class="callout red" style="margin-bottom:14px">Dibatalkan: ${o.status_reason}</div>` : ''}
    ${open && !o.ready ? html`<div class="callout amber" style="margin-bottom:14px">${icon('alert', 'sm')} Sebagian bahan belum cukup di gudang. Lihat kolom "Kurang" atau <a href="/manufacturing/requirements">Kebutuhan Bahan</a>.</div>` : ''}
    <div class="grid g-4" style="margin-bottom:14px">${kpiCard({ label: 'Biaya bahan', value: money(Math.round(o.status === 'done' ? o.component_cost : o.est_material)), hint: o.status === 'done' ? 'aktual (rata-rata persediaan)' : 'estimasi' })}
      ${kpiCard({ label: 'Biaya tenaga kerja', value: money(o.status === 'done' ? o.labor_cost : o.est_labor), hint: o.status === 'done' ? 'aktual dari work order' : 'estimasi dari routing' })}
      ${kpiCard({ label: 'Biaya per unit', value: money(Math.round((Number(o.status === 'done' ? o.component_cost : o.est_material) + Number(o.status === 'done' ? o.labor_cost : o.est_labor)) / Number(o.status === 'done' ? o.quantity_produced || 1 : o.quantity))), hint: 'bahan + tenaga kerja' })}
      ${kpiCard({ label: 'Work order', value: `${o.wo_done}/${o.wo_total}`, hint: o.responsible_name ? `PIC ${o.responsible_name}` : '' })}</div>
    <div class="grid g-main"><div class="stack">
      <div class="card"><div class="card-head"><h3>Bahan / komponen</h3></div><div class="table-wrap"><table class="data"><thead><tr><th>Bahan</th><th class="num">Dibutuhkan</th><th class="num">${o.status === 'done' ? 'Terpakai' : 'Tersedia'}</th><th class="num">Kurang</th></tr></thead><tbody>
        ${o.components.map((c) => html`<tr><td><b>${c.name}</b><div class="secondary-text">${c.sku}</div></td><td class="num">${qty(c.quantity_required, c.uom_name)}</td><td class="num">${o.status === 'done' ? qty(c.quantity_consumed) : qty(c.available)}</td><td class="num" style="${c.shortage > 0 ? 'color:var(--red);font-weight:700' : ''}">${c.shortage > 0 ? qty(c.shortage) : '—'}</td></tr>`)}</tbody></table></div></div>
      <div class="card"><div class="card-head"><h3>Work order</h3></div>${o.work_orders.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Operasi</th><th>Work center</th><th class="num">Rencana</th><th class="num">Aktual</th><th>Status</th><th></th></tr></thead><tbody>
        ${o.work_orders.map((w) => html`<tr><td><b>${w.name}</b>${w.operator_name ? html`<div class="secondary-text">${w.operator_name}</div>` : ''}</td><td>${w.workcenter_name}</td><td class="num">${mins(w.planned_minutes)}</td><td class="num" style="${Number(w.live_minutes) > Number(w.planned_minutes) * 1.1 ? 'color:var(--red)' : ''}">${mins(w.live_minutes)}</td><td>${badge(...WO[w.status])}</td>
          <td class="nowrap">${open && can(M, 'update') && w.status !== 'done' ? html`${w.status === 'running' ? html`<button class="btn sm" data-wo="${w.id}" data-act="pause">Jeda</button>` : html`<button class="btn sm" data-wo="${w.id}" data-act="start">Mulai</button>`}<button class="btn sm primary" data-wo="${w.id}" data-act="finish">Selesai</button>` : ''}</td></tr>`)}</tbody></table></div>`
        : html`<p class="muted small" style="padding:14px 18px;margin:0">BOM tidak memiliki routing; produksi dicatat langsung.</p>`}</div>
    </div><div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(o.events)}</div></div></div></div>`);
  const reload = () => order(el, id);
  $$('[data-a]', el).forEach((b) => b.addEventListener('click', () => busy(b, async () => { try { await api(`/api/manufacturing/orders/${id}/actions/${b.dataset.a}`, { method: 'POST', body: {} }); toast(b.dataset.a === 'confirm' ? 'MO dikonfirmasi' : 'Produksi dimulai'); reload(); } catch (err) { toastError(err); } })));
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-wo]'); if (b) busy(b, async () => { try { await api(`/api/manufacturing/work-orders/${b.dataset.wo}/${b.dataset.act}`, { method: 'POST', body: {} }); reload(); } catch (err) { toastError(err); } }); });
  $('[data-cancel]', el)?.addEventListener('click', async () => { const ok = await confirmDialog({ title: `Batalkan ${o.number}?`, message: 'Perintah produksi dibatalkan; belum ada stok yang bergerak.', reason: true, danger: true, confirmLabel: 'Batalkan' }); if (ok) { try { await api(`/api/manufacturing/orders/${id}/actions/cancel`, { method: 'POST', body: { reason: ok.reason } }); reload(); } catch (err) { toastError(err); } } });
  $('[data-produce]', el)?.addEventListener('click', () => {
    const m = openModal({ title: `Selesaikan ${o.number}`, wide: true, body: html`<div class="form-grid"><div class="field"><label>Qty dihasilkan (${o.uom_name})</label><input class="input num" type="number" min="0" step="any" name="qty" value="${o.quantity}"></div></div>
      <div class="section-title" style="margin:14px 0 6px">Bahan terpakai</div><table class="data"><tbody>${o.components.map((c) => html`<tr><td>${c.name}<div class="secondary-text">tersedia ${qty(c.available, c.uom_name)}</div></td><td class="num" style="width:160px"><input class="input sm num" type="number" min="0" step="any" data-comp="${c.id}" data-req="${c.quantity_required}" value="${c.quantity_required}"></td></tr>`)}</tbody></table>
      <p class="muted small">Bahan dikeluarkan dari gudang dan barang jadi masuk ke gudang (operasi Produksi di Inventory). Work order yang masih berjalan ditutup otomatis.</p><div class="callout red hidden" data-err></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Selesaikan produksi</button>` });
    $('[name=qty]', m.el).addEventListener('input', (e) => { const f = Number(e.target.value) / Number(o.quantity); $$('[data-comp]', m.el).forEach((i) => { i.value = Math.round(Number(i.dataset.req) * f * 10000) / 10000; }); });
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const consumed = Object.fromEntries($$('[data-comp]', m.el).map((i) => [i.dataset.comp, Number(i.value) || 0]));
      try { const r = await api(`/api/manufacturing/orders/${id}/actions/produce`, { method: 'POST', body: { quantity: Number($('[name=qty]', m.el).value), consumed } }); m.close(); toast(`Produksi selesai · stok ${r.data.output_number}`); reload(); } catch (err) { errBox(m.el, err); }
    }));
  });
}

// --------------------------------------------------------------- work queue
export async function workQueue(el) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const rows = (await api('/api/manufacturing/work-queue')).data;
  const groups = [...new Set(rows.map((r) => r.workcenter_name))];
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Antrian Work Order' }), title: 'Antrian Work Order', description: 'Layar lantai produksi: operator memulai, menjeda dan menyelesaikan operasi.', actions: html`<button class="btn" data-refresh>${icon('refresh', 'sm')} Muat ulang</button>` })}
    ${groups.length ? groups.map((g) => html`<div class="card" style="margin-bottom:14px"><div class="card-head"><h3>${g}</h3></div><div class="table-wrap"><table class="data"><tbody>
      ${rows.filter((r) => r.workcenter_name === g).map((w) => html`<tr><td><b>${w.name}</b><div class="secondary-text"><a href="/manufacturing/orders/${w.order_id}">${w.number}</a> · ${w.product_name} · ${qty(w.quantity, w.uom_name)}</div></td>
        <td class="num nowrap">${mins(w.live_minutes)} / ${mins(w.planned_minutes)}</td><td>${badge(...WO[w.status])}${w.operator_name ? html`<div class="secondary-text">${w.operator_name}</div>` : ''}</td>
        <td class="nowrap">${can(M, 'update') ? html`${w.status === 'running' ? html`<button class="btn" data-wo="${w.id}" data-act="pause">Jeda</button>` : html`<button class="btn" data-wo="${w.id}" data-act="start">${icon('clock', 'sm')} Mulai</button>`}<button class="btn primary" data-wo="${w.id}" data-act="finish">${icon('check', 'sm')} Selesai</button>` : ''}</td></tr>`)}</tbody></table></div></div>`)
      : html`<div class="card">${emptyState({ icon: 'clock', title: 'Tidak ada work order', text: 'Work order muncul setelah perintah produksi dikonfirmasi.' })}</div>`}</div>`);
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-refresh]')) workQueue(el);
    const b = e.target.closest('[data-wo]'); if (b) busy(b, async () => { try { await api(`/api/manufacturing/work-orders/${b.dataset.wo}/${b.dataset.act}`, { method: 'POST', body: {} }); workQueue(el); } catch (err) { toastError(err); } });
  });
}

// ------------------------------------------------------------- requirements
export async function requirements(el) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const rows = (await api('/api/manufacturing/requirements')).data;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Kebutuhan Bahan' }), title: 'Kebutuhan Bahan', description: 'Total bahan untuk semua perintah produksi terbuka dibanding stok tersedia dan penerimaan yang akan masuk.',
    actions: html`<a class="btn" href="/procurement">${icon('truck', 'sm')} Ke Procurement</a>` })}
    <div class="card">${rows.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Bahan</th><th>Untuk MO</th><th>Dibutuhkan mulai</th><th class="num">Dibutuhkan</th><th class="num">Tersedia</th><th class="num">Akan masuk</th><th class="num">Kurang</th></tr></thead><tbody>
      ${rows.map((r) => html`<tr><td><b>${r.name}</b><div class="secondary-text">${r.sku}</div></td><td class="small">${r.order_numbers}</td><td class="nowrap">${fmt.date(r.first_needed)}</td><td class="num">${qty(r.needed, r.uom_name)}</td><td class="num">${qty(r.available)}</td><td class="num">${qty(r.incoming)}</td><td class="num" style="${r.shortage > 0 ? 'color:var(--red);font-weight:700' : 'color:var(--green)'}">${r.shortage > 0 ? qty(r.shortage) : 'cukup'}</td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'box', title: 'Tidak ada kebutuhan bahan', text: 'Belum ada perintah produksi terbuka.' })}</div></div>`);
}

// -------------------------------------------------------------------- BOMs
export function boms(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Bill of Materials' }), title: 'Bill of Materials', actions: can(M, 'create') ? html`<a class="btn primary" href="/manufacturing/boms/new">${icon('plus', 'sm')} BOM baru</a>` : '' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari produk atau kode BOM…',
    filters: [{ key: 'active', label: 'Status', type: 'chips', default: '', options: [{ value: '', label: 'Aktif' }, { value: 'all', label: 'Semua' }] }],
    columns: [
      { label: 'Produk jadi', render: (b) => html`<span class="primary-text">${b.product_name}</span><div class="secondary-text">${b.code} · ${b.product_sku}</div>` },
      { label: 'Hasil per BOM', align: 'num', render: (b) => qty(b.quantity, b.uom_name) },
      { label: 'Komponen', align: 'num', render: (b) => b.component_count },
      { label: 'Waktu', align: 'num', render: (b) => (Number(b.minutes) ? mins(b.minutes) : '—') },
      { label: '', render: (b) => html`${b.make_to_order ? badge('Make-to-order', 'blue') : ''}${b.active ? '' : badge('Nonaktif')}` },
    ],
    fetch: async (p, signal) => { const r = await api('/api/manufacturing/boms' + qs({ q: p.q, active: p.active }), { signal }); return { data: r.data, pagination: { page: 1, limit: r.data.length, total: r.data.length, total_pages: 1 } }; },
    rowLink: (b) => `/manufacturing/boms/${b.id}`,
    empty: { icon: 'layers', title: 'Belum ada BOM', text: 'BOM menjelaskan bahan dan langkah kerja untuk membuat satu produk.' },
  });
}

export async function bomEditor(el, id = null) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const [bom, wcs] = await Promise.all([id ? api(`/api/manufacturing/boms/${id}`).then((r) => r.data) : null, api('/api/manufacturing/workcenters').then((r) => r.data.filter((w) => w.active))]);
  const st = { product: bom ? { id: bom.product_id, label: bom.product_name } : null, lines: bom ? bom.lines.map((l) => ({ product_id: l.product_id, label: l.name, quantity: Number(l.quantity), scrap_percent: Number(l.scrap_percent) })) : [{ product_id: '', label: '', quantity: 1, scrap_percent: 0 }],
    ops: bom ? bom.operations.map((o) => ({ name: o.name, workcenter_id: o.workcenter_id, minutes: Number(o.minutes) })) : [] };
  const fetchProducts = lookupFetcher('/api/manufacturing/products', (p) => ({ id: p.id, label: p.name, hint: `${p.sku} · ${p.uom_name || ''}` }));
  const lookupBox = (name, value, label) => html`<div class="lookup" data-lookup="${name}"><input type="hidden" name="${name}" value="${value || ''}"><input class="input sm" autocomplete="off" data-lookup-input placeholder="Cari produk…" value="${label || ''}"></div>`;
  const money = (v) => fmt.money(v, bom?.currency || 'IDR');
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Bill of Materials', href: '/manufacturing/boms' }, { label: bom ? bom.code : 'Baru' }), title: bom ? `BOM ${bom.product_name}` : 'BOM baru',
    actions: html`<a class="btn" href="/manufacturing/boms">Kembali</a>${can(M, bom ? 'update' : 'create') ? html`<button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` : ''}` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    ${bom ? html`<div class="grid g-4" style="margin-bottom:14px">${kpiCard({ label: 'Biaya bahan', value: money(bom.cost.material), hint: `per ${fmt.qty(bom.quantity)} ${bom.uom_name}` })}${kpiCard({ label: 'Biaya tenaga kerja', value: money(bom.cost.labor) })}${kpiCard({ label: 'Biaya per unit', value: money(bom.cost.unit), hint: 'estimasi dari rata-rata persediaan' })}${kpiCard({ label: 'Waktu kerja', value: mins(bom.operations.reduce((t, o) => t + Number(o.minutes), 0)) })}</div>` : ''}
    <div class="card" style="margin-bottom:16px"><div class="card-body"><div class="form-grid">
      <div class="field full"><label>Produk jadi<span class="req">*</span></label>${lookupBox('product_id', st.product?.id, st.product?.label)}</div>
      <div class="field"><label>Kode BOM</label><input class="input" name="code" maxlength="40" value="${bom?.code || ''}" placeholder="Otomatis: BOM-SKU"></div>
      <div class="field"><label>Qty hasil per BOM</label><input class="input num" type="number" min="0.0001" step="any" name="quantity" value="${bom?.quantity || 1}"></div>
      <label class="row small field"><input type="checkbox" name="make_to_order" ${bom?.make_to_order ? raw('checked') : ''}> Make-to-order: buat MO otomatis dari Sales Order</label>
      <label class="row small field"><input type="checkbox" name="active" ${!bom || bom.active ? raw('checked') : ''}> Aktif</label>
      <div class="field full"><label>Catatan</label><textarea class="input" name="notes" rows="2">${bom?.notes || ''}</textarea></div></div></div></div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><h3>Komponen</h3><button class="btn sm" data-add-line>${icon('plus', 'sm')} Komponen</button></div><div class="table-wrap"><table class="data lines-table"><thead><tr><th>Bahan</th><th class="num" style="width:140px">Qty</th><th class="num" style="width:120px" title="Tambahan bahan untuk susut/sisa potong">Susut %</th><th class="col-x"></th></tr></thead><tbody data-lines></tbody></table></div></div>
    <div class="card"><div class="card-head"><div><h3>Routing (operasi)</h3><p>Opsional: langkah kerja per work center, durasi untuk qty hasil BOM.</p></div><button class="btn sm" data-add-op ${wcs.length ? '' : raw('disabled title="Buat work center dulu"')}>${icon('plus', 'sm')} Operasi</button></div><div class="table-wrap"><table class="data lines-table"><thead><tr><th>Operasi</th><th style="width:240px">Work center</th><th class="num" style="width:140px">Menit</th><th class="col-x"></th></tr></thead><tbody data-ops></tbody></table></div></div></div>`);
  const prodBox = $('[data-lookup="product_id"]', el);
  attachLookup(prodBox, { lookup: { fetch: fetchProducts } });
  const paintLines = () => {
    render($('[data-lines]', el), st.lines.map((l, i) => html`<tr data-i="${i}"><td>${lookupBox(`line_${i}`, l.product_id, l.label)}</td><td><input class="input sm num" type="number" min="0.0001" step="any" data-f="quantity" value="${l.quantity}"></td><td><input class="input sm num" type="number" min="0" max="99" step="any" data-f="scrap_percent" value="${l.scrap_percent}"></td><td><button class="btn ghost sm icon" data-rm-line="${i}" aria-label="Hapus">${icon('trash', 'sm')}</button></td></tr>`));
    st.lines.forEach((l, i) => attachLookup($(`[data-lookup="line_${i}"]`, el), { lookup: { fetch: fetchProducts }, onSelect: (it) => { l.product_id = it?.id || ''; l.label = it?.label || ''; } }));
  };
  const paintOps = () => render($('[data-ops]', el), st.ops.map((o, i) => html`<tr data-o="${i}"><td><input class="input sm" data-of="name" value="${o.name}" placeholder="mis. Potong, Rakit, QC"></td><td><select class="input sm" data-of="workcenter_id">${wcs.map((w) => html`<option value="${w.id}" ${w.id === o.workcenter_id ? raw('selected') : ''}>${w.name}</option>`)}</select></td><td><input class="input sm num" type="number" min="0.1" step="any" data-of="minutes" value="${o.minutes}"></td><td><button class="btn ghost sm icon" data-rm-op="${i}" aria-label="Hapus">${icon('trash', 'sm')}</button></td></tr>`));
  paintLines(); paintOps();
  el.addEventListener('input', (e) => {
    const tr = e.target.closest('[data-i]'); if (tr && e.target.dataset.f) st.lines[Number(tr.dataset.i)][e.target.dataset.f] = e.target.value;
    const to = e.target.closest('[data-o]'); if (to && e.target.dataset.of) st.ops[Number(to.dataset.o)][e.target.dataset.of] = e.target.value;
  });
  el.addEventListener('change', (e) => { const to = e.target.closest('[data-o]'); if (to && e.target.dataset.of) st.ops[Number(to.dataset.o)][e.target.dataset.of] = e.target.value; });
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-add-line]')) { st.lines.push({ product_id: '', label: '', quantity: 1, scrap_percent: 0 }); paintLines(); }
    if (e.target.closest('[data-add-op]')) { st.ops.push({ name: '', workcenter_id: wcs[0]?.id, minutes: 30 }); paintOps(); }
    const rl = e.target.closest('[data-rm-line]'); if (rl) { st.lines.splice(Number(rl.dataset.rmLine), 1); paintLines(); }
    const ro = e.target.closest('[data-rm-op]'); if (ro) { st.ops.splice(Number(ro.dataset.rmOp), 1); paintOps(); }
  });
  $('[data-save]', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const v = (n) => $(`[name=${n}]`, el);
    const body = { product_id: v('product_id').value, code: v('code').value, quantity: Number(v('quantity').value), make_to_order: v('make_to_order').checked, active: v('active').checked, notes: v('notes').value,
      lines: st.lines.filter((l) => l.product_id).map((l) => ({ product_id: l.product_id, quantity: Number(l.quantity), scrap_percent: Number(l.scrap_percent) || 0 })),
      operations: st.ops.map((o) => ({ name: o.name, workcenter_id: o.workcenter_id, minutes: Number(o.minutes) })) };
    if (!body.product_id) { errBox(el, new Error('Pilih produk jadi.')); return; }
    try { const r = await api(`/api/manufacturing/boms${id ? '/' + id : ''}`, { method: id ? 'PUT' : 'POST', body }); toast('BOM disimpan'); if (id) bomEditor(el, id); else navigate(`/manufacturing/boms/${r.data.id}`, { replace: true }); } catch (err) { errBox(el, err); window.scrollTo({ top: 0 }); }
  }));
}

// ------------------------------------------------------------- work centers
export async function workcenters(el) {
  el = freshView(el);
  const rows = (await api('/api/manufacturing/workcenters')).data;
  const fields = [{ name: 'code', label: 'Kode', required: true, max: 20 }, { name: 'name', label: 'Nama', required: true, max: 120 }, { name: 'cost_per_hour', label: 'Biaya per jam', type: 'number', min: 0, help: 'Upah operator + biaya mesin per jam, untuk biaya produksi.' }, { name: 'hours_per_day', label: 'Jam kerja per hari', type: 'number', min: 0.5 }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }];
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Work Center' }), title: 'Work Center', description: 'Mesin, lini atau stasiun kerja tempat operasi produksi dilakukan.', actions: can(M, 'approve') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Work center</button>` : '' })}
    <div class="card">${rows.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Work center</th><th class="num">Biaya/jam</th><th class="num">Antrian</th><th class="num">Beban</th></tr></thead><tbody>
      ${rows.map((w) => html`<tr class="${can(M, 'approve') ? 'clickable' : ''}" data-w="${w.id}" style="${w.active ? '' : 'opacity:.55'}"><td><b>${w.name}</b><div class="secondary-text">${w.code} · ${fmt.number(w.hours_per_day, 1)} jam/hari</div></td><td class="num">${fmt.money(w.cost_per_hour)}</td><td class="num">${w.queue}</td><td class="num">${mins(w.load_minutes)}<div class="secondary-text">${fmt.number(Number(w.load_minutes) / 60 / Number(w.hours_per_day), 1)} hari</div></td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'wrench', title: 'Belum ada work center', text: 'Contoh: Mesin Potong, Lini Perakitan, Area QC.' })}</div></div>`);
  const edit = (w) => {
    const d = openDrawer({ title: w ? `Ubah ${w.name}` : 'Work center baru', body: html`<form data-form>${formFields(fields, w || { hours_per_day: 8, active: true })}</form><div class="callout red hidden" data-err style="margin-top:10px"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    $('[data-ok]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const f = $('[data-form]', d.el); const v = collect(f, fields); if (!validate(f, fields, v)) return;
      try { await api(`/api/manufacturing/workcenters${w ? '/' + w.id : ''}`, { method: w ? 'PUT' : 'POST', body: v }); d.close(); toast('Work center disimpan'); workcenters(el); } catch (err) { errBox(d.el, err); } }));
  };
  el.addEventListener('click', (e) => { if (!can(M, 'approve')) return; if (e.target.closest('[data-new]')) edit(null); const r = e.target.closest('[data-w]'); if (r) edit(rows.find((x) => x.id === r.dataset.w)); });
}

export function routes(route, guard) {
  route('/manufacturing', guard(M, overview));
  route('/manufacturing/orders', guard(M, orders));
  route('/manufacturing/orders/new', guard(M, newOrder, 'create'));
  route('/manufacturing/orders/:id', guard(M, (el, p) => order(el, p.id)));
  route('/manufacturing/work-queue', guard(M, workQueue));
  route('/manufacturing/requirements', guard(M, requirements));
  route('/manufacturing/boms', guard(M, boms));
  route('/manufacturing/boms/new', guard(M, (el) => bomEditor(el), 'create'));
  route('/manufacturing/boms/:id', guard(M, (el, p) => bomEditor(el, p.id)));
  route('/manufacturing/workcenters', guard(M, workcenters));
}
