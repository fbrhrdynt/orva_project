// Inventory views: overview, stock, product stock, operations (receipts,
// deliveries, transfers, stock counts), ledger, warehouses and locations.
import { letterhead } from './settings.js';
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, openModal, confirmDialog, busy, navigate, query, $, $$, today, freshView } from '../core.js';
import { pageHeader, kpiCard, statusBadge, badge, DataTable, formFields, collect, validate, timeline, barList, emptyState, errorState, loadingBlock, attachLookup, lookupFetcher } from '../components.js';
import { registerNav, can, canUse, state, actionAllowed, fieldAccess } from '../shell.js';
// Roles may hide cost & stock value (Settings Center → Roles → Data Sensitif).
const costShown = () => fieldAccess('inventory.cost') !== 'hidden';

const M = 'inventory';
const crumbs = (...rest) => [{ label: 'Inventory', href: '/inventory' }, ...rest];
const money = (v, c = 'IDR') => fmt.money(v, c);
const STATUS = { draft: 'Draft', ready: 'Siap diproses', done: 'Selesai', cancelled: 'Dibatalkan' };
const STATUS_TONE = { draft: '', ready: 'blue', done: 'green', cancelled: '' };
const TYPES = {
  receipt: { label: 'Penerimaan', plural: 'Penerimaan Barang', path: 'receipts', icon: 'download', partner: 'Supplier', desc: 'Barang masuk dari supplier ke gudang.' },
  delivery: { label: 'Pengiriman', plural: 'Delivery Orders', path: 'deliveries', icon: 'truck', partner: 'Customer', desc: 'Barang keluar ke customer. Dibuat otomatis dari Sales Order.' },
  internal: { label: 'Transfer', plural: 'Transfer Internal', path: 'transfers', icon: 'repeat', partner: 'Keterangan', desc: 'Pemindahan stok antar lokasi atau gudang.' },
  adjustment: { label: 'Stock opname', plural: 'Stock Opname', path: 'counts', icon: 'checkCircle', partner: 'Keterangan', desc: 'Hitung fisik stok; selisih dibukukan sebagai penyesuaian.' },
  production: { label: 'Produksi', plural: 'Produksi', path: 'production', icon: 'factory', partner: 'Keterangan', desc: 'Konsumsi bahan & hasil produksi dari Manufacturing.' },
};
const typeByPath = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v.path, k]));
const opBadge = (o) => statusBadge(o.status === 'ready' && o.scheduled_date < today() ? 'expired' : o.status, o.status === 'ready' && o.scheduled_date < today() ? 'Terlambat' : STATUS[o.status]);
const qty = (v, uom) => `${fmt.qty(v)}${uom ? ' ' + uom : ''}`;

registerNav(M, [
  { items: [{ label: 'Overview', href: '/inventory', icon: 'home', match: /^\/inventory\/?$/ }, { label: 'Stok', href: '/inventory/stock', icon: 'box' }] },
  { label: 'Operasi', items: Object.values(TYPES).map((t) => ({ label: t.plural, href: `/inventory/${t.path}`, icon: t.icon })) },
  { label: 'Laporan', items: [{ label: 'Pergerakan Stok', href: '/inventory/moves', icon: 'ledger' }] },
  { label: 'Konfigurasi', items: [{ label: 'Gudang', href: '/inventory/config/warehouses', icon: 'building' }, { label: 'Lokasi', href: '/inventory/config/locations', icon: 'layers' }] },
]);

// ---------------------------------------------------------------- overview
export async function overview(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Inventory Overview', description: 'Stok, penerimaan, pengiriman dan stock opname.',
    actions: can(M, 'create') ? html`<a class="btn" href="/inventory/counts/new">${icon('checkCircle', 'sm')} Stock opname</a><a class="btn" href="/inventory/transfers/new">${icon('repeat', 'sm')} Transfer</a><a class="btn primary" href="/inventory/receipts/new">${icon('plus', 'sm')} Penerimaan</a>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  let o;
  try { o = (await api('/api/inventory/overview')).data; } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  const [ready, low] = await Promise.all([
    api('/api/inventory/operations' + qs({ status: 'open', sort: 'scheduled_date', direction: 'asc', limit: 8 })),
    api('/api/inventory/stock' + qs({ low: 1, limit: 8 })),
  ]);
  const op = (t) => o.operations[t] || { open: 0, late: 0 };
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${costShown() ? kpiCard({ label: 'Nilai persediaan', value: fmt.compact(o.stock_value, o.currency), hint: `${o.stocked_products} produk berstok · rata-rata bergerak`, link: '/inventory/stock', icon: 'box' }) : kpiCard({ label: 'Produk berstok', value: fmt.number(o.stocked_products) })}
      ${kpiCard({ label: 'Pengiriman siap', value: fmt.number(op('delivery').open), hint: op('delivery').late ? `${op('delivery').late} terlambat` : 'Tidak ada yang terlambat', link: '/inventory/deliveries?status=open', tone: op('delivery').late ? 'warning' : '', icon: 'truck' })}
      ${kpiCard({ label: 'Penerimaan siap', value: fmt.number(op('receipt').open), hint: op('receipt').late ? `${op('receipt').late} terlambat` : 'Barang masuk', link: '/inventory/receipts?status=open', icon: 'download' })}
      ${kpiCard({ label: 'Di bawah minimum', value: fmt.number(o.low_stock), hint: 'Perlu dipesan ulang', link: '/inventory/stock?low=1', tone: o.low_stock ? 'warning' : '', icon: 'alert' })}
    </div>
    <div class="grid g-main">
      <div class="card"><div class="card-head"><div><h3>Siap diproses</h3><p>Operasi terbuka, urut tanggal rencana</p></div></div>
        <div class="card-body flush">${ready.data.length ? html`<div class="table-wrap"><table class="data"><tbody>${ready.data.map((x) => html`<tr class="clickable" data-href="/inventory/operations/${x.id}">
          <td><span class="primary-text">${x.number}</span><div class="secondary-text">${TYPES[x.operation_type].label}${x.origin ? ' · ' + x.origin : ''}</div></td><td>${x.partner_name || '—'}</td>
          <td class="nowrap">${fmt.date(x.scheduled_date)}</td><td>${opBadge(x)}</td></tr>`)}</tbody></table></div>`
          : emptyState({ icon: 'checkCircle', title: 'Semua operasi sudah diproses' })}</div></div>
      <div class="card"><div class="card-head"><div><h3>Perlu dipesan ulang</h3><p>Stok perkiraan di bawah minimum</p></div><div class="row">${low.data.length && canUse('procurement') && can('procurement', 'create') ? html`<button class="btn sm primary" data-reorder>${icon('plus', 'sm')} Buat PR</button>` : ''}<a class="btn sm ghost" href="/inventory/stock?low=1">Semua</a></div></div>
        <div class="card-body flush">${low.data.length ? html`<ul class="list-plain">${low.data.map((p) => html`<li><a class="li-link" href="/inventory/stock/${p.product_id}"><span class="grow" style="min-width:0"><b class="ellipsis" style="display:block">${p.name}</b><span class="muted small">${p.sku} · min ${fmt.qty(p.min_quantity)}</span></span>
          <span class="small nowrap" style="text-align:right"><b style="color:var(--amber)">${qty(p.forecast, p.uom_name)}</b><br><span class="muted">pesan ${fmt.qty(p.suggested_order)}</span></span></a></li>`)}</ul>`
          : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada produk di bawah minimum. Atur stok minimum di halaman stok produk.</p>`}</div></div>
    </div>`);
  el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr) navigate(tr.dataset.href); });
  $('[data-reorder]', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const r = await api('/api/procurement/requisitions/from-reorder', { method: 'POST', body: {} });
    toast(`${r.data.number} dibuat`); navigate(`/procurement/requisitions/${r.data.id}`);
  }));
}

// ------------------------------------------------------------------- stock
let warehouseCache = null;
async function warehouses() { warehouseCache ||= (await api('/api/inventory/warehouses')).data; return warehouseCache; }

export async function stock(el) {
  const whs = await warehouses();
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Stok' }), title: 'Stok', description: 'Stok di tangan, dipesan, akan masuk, dan nilai persediaan per produk.',
    actions: html`${can(M, 'export') ? html`<a class="btn" href="/api/inventory/export/stock" download>${icon('download', 'sm')} Export CSV</a>` : ''}${canUse('sales') && can('sales', 'create') ? html`<a class="btn" href="/sales/products">${icon('box', 'sm')} Katalog produk</a>` : ''}` })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nama atau SKU…',
    filters: [
      { key: 'low', label: 'Status', type: 'chips', default: '', options: [{ value: '', label: 'Semua' }, { value: '1', label: 'Di bawah minimum' }] },
      ...(whs.length > 1 ? [{ key: 'warehouse_id', label: 'Gudang', options: whs.map((w) => ({ value: w.id, label: `${w.code} · ${w.name}` })) }] : []),
    ],
    columns: [
      { label: 'Produk', render: (p) => html`<span class="primary-text">${p.name}</span><div class="secondary-text">${p.sku}${p.category_name ? ' · ' + p.category_name : ''}</div>` },
      { label: 'Di tangan', align: 'num', render: (p) => html`<b>${qty(p.on_hand, p.uom_name)}</b>` },
      { label: 'Dipesan', align: 'num', render: (p) => (p.reserved ? fmt.qty(p.reserved) : html`<span class="subtle">0</span>`) },
      { label: 'Akan masuk', align: 'num', render: (p) => (p.incoming ? fmt.qty(p.incoming) : html`<span class="subtle">0</span>`) },
      { label: 'Tersedia', align: 'num', render: (p) => html`<span style="${p.available < 0 ? 'color:var(--red);font-weight:700' : ''}">${fmt.qty(p.available)}</span>` },
      ...(costShown() ? [{ label: 'Harga pokok', align: 'num', render: (p) => money(p.average_cost) }, { label: 'Nilai', align: 'num', render: (p) => money(p.value) }] : []),
      { label: 'Status', render: (p) => (p.low ? badge('Pesan ulang', 'amber') : p.on_hand > 0 ? badge('Tersedia', 'green') : badge('Kosong')) },
    ],
    fetch: (p, signal) => api('/api/inventory/stock' + qs(p), { signal }),
    rowLink: (p) => `/inventory/stock/${p.product_id}`,
    empty: { icon: 'box', title: 'Belum ada produk barang', text: 'Tambahkan produk bertipe Barang di katalog Sales agar stoknya bisa dikelola.' },
  });
}

export async function productStock(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/inventory/stock/${id}`)).data; } catch (e) { render(el, html`<div class="page">${errorState(e.message, false)}</div>`); return; }
  const p = d.product; const l = d.levels; const c = d.currency;
  render(el, html`<div class="page">
    ${pageHeader({ crumbs: crumbs({ label: 'Stok', href: '/inventory/stock' }, { label: p.sku }), title: p.name, description: `${p.sku}${p.category_name ? ' · ' + p.category_name : ''} · satuan ${p.uom_name || '—'}`,
      actions: html`${can(M, 'create') ? html`<a class="btn" href="/inventory/receipts/new?product_id=${id}">${icon('download', 'sm')} Terima barang</a>` : ''}${canUse('sales') ? html`<a class="btn" href="/sales/products/${id}">${icon('box', 'sm')} Data produk</a>` : ''}` })}
    ${l.low ? html`<div class="callout amber" style="margin-bottom:14px">${icon('alert', 'sm')} Stok perkiraan (${fmt.qty(l.forecast)}) di bawah minimum ${fmt.qty(l.min_quantity)}. Saran pemesanan: <b>${fmt.qty(l.suggested_order)} ${p.uom_name}</b>.</div>` : ''}
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Di tangan', value: qty(l.on_hand, p.uom_name), hint: `Nilai ${money(l.value, c)}` })}
      ${kpiCard({ label: 'Dipesan (keluar)', value: fmt.qty(l.reserved), hint: 'Pengiriman siap proses' })}
      ${kpiCard({ label: 'Akan masuk', value: fmt.qty(l.incoming), hint: 'Penerimaan siap proses' })}
      ${kpiCard({ label: 'Tersedia', value: fmt.qty(l.available), hint: `Harga pokok rata-rata ${money(l.average_cost, c)}`, tone: l.available < 0 ? 'danger' : '' })}
    </div>
    <div class="grid g-main">
      <div class="stack">
        <div class="card"><div class="card-head"><h3>Riwayat pergerakan</h3><a class="btn sm ghost" href="/inventory/moves?product_id=${id}">Semua</a></div><div class="card-body flush">${movesTable(d.moves, c)}</div></div>
        <div class="card"><div class="card-head"><h3>Operasi terbuka</h3></div><div class="card-body flush">${d.open_operations.length ? html`<div class="table-wrap"><table class="data"><tbody>${d.open_operations.map((o) => html`<tr class="clickable" data-href="/inventory/operations/${o.id}"><td><b>${o.number}</b><div class="secondary-text">${TYPES[o.operation_type].label}${o.origin ? ' · ' + o.origin : ''}</div></td><td>${o.partner_name || '—'}</td><td>${fmt.date(o.scheduled_date)}</td><td class="num">${fmt.qty(o.quantity)}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada.</p>`}</div></div>
      </div>
      <div class="stack">
        <div class="card"><div class="card-head"><h3>Stok per lokasi</h3></div><div class="card-body">${barList(d.locations.map((x) => ({ label: x.code, value: Number(x.quantity) })), { format: (v) => fmt.qty(v), color: 'var(--teal)' })}</div></div>
        <div class="card"><div class="card-head"><div><h3>Aturan pemesanan ulang</h3><p>Peringatan saat stok perkiraan di bawah minimum</p></div></div><div class="card-body">
          <form data-rule class="stack" style="gap:12px"><div class="form-grid"><div class="field"><label>Stok minimum</label><input class="input num" type="number" min="0" step="any" name="min_quantity" value="${l.min_quantity}" ${can(M, 'update') ? '' : raw('readonly')}></div>
          <div class="field"><label>Stok maksimum (target)</label><input class="input num" type="number" min="0" step="any" name="max_quantity" value="${l.max_quantity}" ${can(M, 'update') ? '' : raw('readonly')}></div></div>
          ${can(M, 'update') ? html`<button class="btn">Simpan aturan</button>` : ''}</form></div></div>
      </div>
    </div></div>`);
  el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr) navigate(tr.dataset.href); });
  $('[data-rule]', el)?.addEventListener('submit', async (e) => {
    e.preventDefault(); const f = e.currentTarget;
    try { await api(`/api/inventory/stock/${id}/rule`, { method: 'PUT', body: { min_quantity: Number(f.min_quantity.value) || 0, max_quantity: Number(f.max_quantity.value) || 0 } }); toast('Aturan pemesanan ulang disimpan'); productStock(el, id); } catch (err) { toastError(err); }
  });
}

function moveDir(m) {
  if (m.to_type === 'internal' && m.from_type === 'internal') return ['repeat', 'Transfer', ''];
  if (m.to_type === 'internal') return ['plus', '+', 'var(--green)'];
  return ['arrow', '−', 'var(--red)'];
}
function movesTable(moves, currency, { withProduct = false } = {}) {
  if (!moves.length) return html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada pergerakan.</p>`;
  return html`<div class="table-wrap"><table class="data"><thead><tr><th>Tanggal</th>${withProduct ? html`<th>Produk</th>` : ''}<th>Referensi</th><th>Dari → Ke</th><th class="num">Qty</th><th class="num">Harga pokok</th><th class="num">Nilai</th></tr></thead>
    <tbody>${moves.map((m) => { const [, sign, color] = moveDir(m); return html`<tr ${m.operation_id ? raw(`class="clickable" data-href="/inventory/operations/${m.operation_id}"`) : ''}>
      <td class="nowrap">${fmt.datetime(m.done_at)}<div class="secondary-text">${m.actor_name || ''}</div></td>${withProduct ? html`<td><b>${m.name}</b><div class="secondary-text">${m.sku}</div></td>` : ''}
      <td>${m.reference}</td><td class="nowrap">${m.from_code} → ${m.to_code}</td>
      <td class="num"><b style="color:${color}">${sign === 'Transfer' ? '' : sign}${fmt.qty(m.quantity)}</b></td><td class="num">${money(m.unit_cost, currency)}</td><td class="num">${money(m.value, currency)}</td></tr>`; })}</tbody></table></div>`;
}

export function moves(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Pergerakan Stok' }), title: 'Pergerakan Stok', description: 'Buku besar stok: setiap barang masuk, keluar, transfer dan penyesuaian. Tidak dapat diubah.' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari produk, SKU atau referensi…', limit: 50,
    columns: [
      { label: 'Tanggal', render: (m) => html`<span class="nowrap">${fmt.datetime(m.done_at)}</span><div class="secondary-text">${m.actor_name || ''}</div>` },
      { label: 'Produk', render: (m) => html`<b>${m.name}</b><div class="secondary-text">${m.sku}</div>` },
      { label: 'Referensi', render: (m) => m.reference },
      { label: 'Dari → Ke', render: (m) => html`<span class="nowrap">${m.from_code} → ${m.to_code}</span>` },
      { label: 'Qty', align: 'num', render: (m) => { const [, sign, color] = moveDir(m); return html`<b style="color:${color}">${sign === 'Transfer' ? '' : sign}${fmt.qty(m.quantity)}</b>`; } },
      { label: 'Nilai', align: 'num', render: (m) => money(m.value) },
    ],
    filters: query().product_id ? [{ key: 'product_id', label: 'Produk', options: [{ value: query().product_id, label: 'Produk terpilih' }], default: query().product_id }] : [],
    fetch: (p, signal) => api('/api/inventory/moves' + qs(p), { signal }),
    rowLink: (m) => (m.operation_id ? `/inventory/operations/${m.operation_id}` : null),
    empty: { icon: 'ledger', title: 'Belum ada pergerakan stok', text: 'Pergerakan tercatat saat penerimaan, pengiriman, transfer atau stock opname divalidasi.' },
  });
}

// -------------------------------------------------------------- operations
export function operations(el, type) {
  const t = TYPES[type];
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: t.plural }), title: t.plural, description: t.desc,
    actions: can(M, 'create') && type !== 'production' ? html`<a class="btn primary" href="/inventory/${t.path}/new">${icon('plus', 'sm')} ${t.label} baru</a>` : '' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: `Cari nomor, ${t.partner.toLowerCase()}, dokumen sumber…`, defaultSort: 'created_at', defaultDirection: 'desc',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: type === 'adjustment' ? '' : 'open', options: [{ value: 'open', label: 'Terbuka' }, { value: 'late', label: 'Terlambat' }, { value: 'done', label: 'Selesai' }, { value: 'cancelled', label: 'Dibatalkan' }, { value: '', label: 'Semua' }] }],
    columns: [
      { label: 'Nomor', sort: 'number', render: (o) => html`<span class="primary-text">${o.number}</span>${o.backorder_of_number ? html`<div class="secondary-text">Backorder ${o.backorder_of_number}</div>` : ''}` },
      { label: t.partner, sort: 'partner_name', render: (o) => o.partner_name || '—' },
      { label: 'Dokumen sumber', render: (o) => o.origin || '—' },
      { label: type === 'adjustment' ? 'Lokasi' : 'Dari → Ke', render: (o) => html`<span class="nowrap">${type === 'adjustment' ? o.destination_code : `${o.source_code} → ${o.destination_code}`}</span>` },
      { label: 'Tanggal', sort: 'scheduled_date', render: (o) => html`<span class="nowrap">${fmt.date(o.done_at || o.scheduled_date)}</span>` },
      { label: 'Baris', align: 'num', render: (o) => fmt.number(o.line_count) },
      { label: 'Status', render: (o) => opBadge(o) },
    ],
    fetch: (p, signal) => api('/api/inventory/operations' + qs({ ...p, type }), { signal }),
    rowLink: (o) => `/inventory/operations/${o.id}`,
    empty: { icon: t.icon, title: `Belum ada ${t.plural.toLowerCase()}`, text: t.desc },
  });
}

async function locationsOf(type) { return (await api(`/api/inventory/locations?type=${type}`)).data; }

/** Create / edit a manual operation (receipt, transfer, stock count, manual delivery). */
async function opEditor(el, type, existing = null) {
  const t = TYPES[type];
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const internals = await locationsOf('internal');
  const st = {
    source: existing?.source_location_id || (type === 'internal' || type === 'delivery' ? internals[0]?.id : ''),
    destination: existing?.destination_location_id || (type === 'receipt' || type === 'adjustment' ? internals[0]?.id : internals[1]?.id || ''),
    lines: existing ? existing.lines.map((l) => ({ product_id: l.product_id, label: `${l.sku} · ${l.name}`, uom_name: l.uom_name, quantity: Number(l.quantity), unit_cost: Number(l.unit_cost), current: l.current_quantity })) : [],
  };
  const pre = query().product_id;
  if (!existing && pre) {
    const r = (await api(`/api/inventory/lookup/products?q=`)).data.find((p) => p.id === pre);
    if (r) st.lines.push({ product_id: r.id, label: `${r.sku} · ${r.name}`, uom_name: r.uom_name, quantity: 1, unit_cost: Number(r.cost_price) });
  }
  if (!st.lines.length) st.lines.push({ product_id: '', label: '', quantity: type === 'adjustment' ? 0 : 1, unit_cost: 0 });
  const locSelect = (name, value, label) => html`<div class="field"><label>${label}</label><select class="input" name="${name}">${internals.map((l) => html`<option value="${l.id}" ${l.id === value ? raw('selected') : ''}>${l.code} · ${l.name}</option>`)}</select></div>`;
  render(el, html`<div class="page">
    ${pageHeader({ crumbs: crumbs({ label: t.plural, href: `/inventory/${t.path}` }, { label: existing ? existing.number : 'Baru' }), title: existing ? `Ubah ${existing.number}` : `${t.label} baru`, description: t.desc,
      actions: html`<a class="btn" href="${existing ? `/inventory/operations/${existing.id}` : `/inventory/${t.path}`}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan draft</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="card" style="margin-bottom:16px"><div class="card-body"><div class="form-grid">
      ${type === 'receipt' ? locSelect('destination_location_id', st.destination, 'Diterima di lokasi') : ''}
      ${type === 'delivery' ? locSelect('source_location_id', st.source, 'Dikirim dari lokasi') : ''}
      ${type === 'internal' ? html`${locSelect('source_location_id', st.source, 'Dari lokasi')}${locSelect('destination_location_id', st.destination, 'Ke lokasi')}` : ''}
      ${type === 'adjustment' ? html`${locSelect('destination_location_id', st.destination, 'Lokasi yang dihitung')}<div class="field"><label>&nbsp;</label><button type="button" class="btn" data-template>${icon('refresh', 'sm')} Muat semua produk di lokasi ini</button></div>` : ''}
      ${type !== 'adjustment' ? html`<div class="field"><label>${t.partner}</label><input class="input" name="partner_name" maxlength="200" value="${existing?.partner_name || ''}"></div>` : ''}
      <div class="field"><label>Dokumen sumber / referensi</label><input class="input" name="origin" maxlength="120" value="${existing?.origin || ''}" placeholder="${type === 'receipt' ? 'mis. No. PO / surat jalan supplier' : ''}"></div>
      <div class="field"><label>Tanggal rencana</label><input class="input" type="date" name="scheduled_date" value="${existing?.scheduled_date || today()}"></div>
      <div class="field full"><label>Catatan</label><textarea class="input" name="notes" rows="2">${existing?.notes || ''}</textarea></div>
    </div></div></div>
    <div class="card"><div class="card-head"><div><h3>Produk</h3><p>${type === 'adjustment' ? 'Isi jumlah hasil hitung fisik. Selisih terhadap stok sistem dibukukan saat divalidasi.' : 'Hanya produk bertipe Barang yang memiliki stok.'}</p></div><button class="btn sm" data-add>${icon('plus', 'sm')} Tambah baris</button></div>
      <div class="table-wrap"><table class="data lines-table"><thead><tr><th class="col-desc">Produk</th>${type === 'adjustment' ? html`<th class="num" style="width:140px">Stok sistem</th>` : ''}<th class="num col-num">${type === 'adjustment' ? 'Hasil hitung' : 'Qty'}</th>${type === 'receipt' && costShown() ? html`<th class="num col-num">Harga pokok</th>` : ''}<th class="col-x"></th></tr></thead><tbody data-lines></tbody></table></div></div>
  </div>`);
  const body = $('[data-lines]', el);
  const productLookup = { fetch: lookupFetcher('/api/inventory/lookup/products', (p) => ({ id: p.id, label: `${p.sku} · ${p.name}`, hint: `Di tangan ${fmt.qty(p.on_hand)} ${p.uom_name}`, raw: p })) };
  const paint = () => {
    render(body, st.lines.map((l, i) => html`<tr data-i="${i}"><td><div class="lookup" data-lookup="p${i}"><input type="hidden" value="${l.product_id}"><input class="input sm" data-lookup-input placeholder="Cari produk / SKU…" value="${l.label}"></div></td>
      ${type === 'adjustment' ? html`<td class="num muted">${l.current === undefined || l.current === null ? '—' : fmt.qty(l.current)}</td>` : ''}
      <td><input class="input sm num" type="number" min="0" step="any" data-f="quantity" value="${l.quantity}"></td>
      ${type === 'receipt' && costShown() ? html`<td><input class="input sm num" type="number" min="0" step="any" data-f="unit_cost" value="${l.unit_cost}"></td>` : ''}
      <td><button class="btn ghost sm icon" data-rm="${i}" aria-label="Hapus baris">${icon('trash', 'sm')}</button></td></tr>`));
    st.lines.forEach((l, i) => attachLookup($(`[data-lookup="p${i}"]`, body), { lookup: productLookup, onSelect: (it) => {
      if (!it) { l.product_id = ''; return; }
      Object.assign(l, { product_id: it.id, label: it.label, uom_name: it.raw.uom_name, unit_cost: Number(it.raw.average_cost) || Number(it.raw.cost_price) || 0 });
      if (type === 'adjustment') l.current = undefined;
      paint();
    } }));
  };
  paint();
  body.addEventListener('input', (e) => { const tr = e.target.closest('[data-i]'); const f = e.target.dataset.f; if (tr && f) st.lines[Number(tr.dataset.i)][f] = Number(e.target.value); });
  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-add]')) { st.lines.push({ product_id: '', label: '', quantity: type === 'adjustment' ? 0 : 1, unit_cost: 0 }); paint(); }
    const rm = e.target.closest('[data-rm]'); if (rm) { st.lines.splice(Number(rm.dataset.rm), 1); if (!st.lines.length) st.lines.push({ product_id: '', label: '', quantity: 0, unit_cost: 0 }); paint(); }
    if (e.target.closest('[data-template]')) {
      const loc = $('[name=destination_location_id]', el).value;
      const rows = (await api(`/api/inventory/count-template?location_id=${loc}`)).data;
      if (!rows.length) { toast('Lokasi ini belum berisi stok. Tambahkan produk secara manual.', 'error'); return; }
      st.lines = rows.map((r) => ({ product_id: r.product_id, label: `${r.sku} · ${r.name}`, uom_name: r.uom_name, quantity: Number(r.quantity), current: Number(r.quantity) }));
      paint(); toast(`${rows.length} produk dimuat. Ubah kolom hasil hitung sesuai fisik.`);
    }
  });
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const v = (n) => $(`[name=${n}]`, el)?.value?.trim() || undefined;
    const lines = st.lines.filter((l) => l.product_id).map((l) => ({ product_id: l.product_id, quantity: l.quantity, unit_cost: type === 'receipt' ? l.unit_cost : undefined }));
    const err = $('[data-err]', el);
    if (!lines.length) { err.textContent = 'Pilih minimal satu produk.'; err.classList.remove('hidden'); return; }
    const body2 = { operation_type: type, source_location_id: v('source_location_id'), destination_location_id: v('destination_location_id'), partner_name: v('partner_name'), origin: v('origin'), scheduled_date: v('scheduled_date'), notes: v('notes'), lines };
    try {
      const r = existing ? await api(`/api/inventory/operations/${existing.id}`, { method: 'PUT', body: body2 }) : await api('/api/inventory/operations', { method: 'POST', body: body2 });
      toast(existing ? 'Operasi diperbarui' : `${r.data.number} dibuat`);
      navigate(`/inventory/operations/${existing ? existing.id : r.data.id}`, { replace: true });
    } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
  }));
}

export const newOperation = (el, path) => opEditor(el, typeByPath[path]);
export async function editOperation(el, id) {
  const d = (await api(`/api/inventory/operations/${id}`)).data;
  if (d.status !== 'draft' || d.source_module) { navigate(`/inventory/operations/${id}`, { replace: true }); return; }
  opEditor(el, d.operation_type, d);
}

export async function operation(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/inventory/operations/${id}`)).data; } catch (e) { render(el, html`<div class="page">${errorState(e.message, false)}</div>`); return; }
  const t = TYPES[d.operation_type];
  const isCount = d.operation_type === 'adjustment';
  const open = ['draft', 'ready'].includes(d.status);
  const canValidate = open && (isCount ? can(M, 'approve') : can(M, 'update')) && actionAllowed('inventory.operations.validate');
  const A = [];
  if (d.status === 'draft' && !d.source_module && can(M, 'update')) A.push(html`<a class="btn" href="/inventory/operations/${id}/edit">${icon('edit', 'sm')} Ubah</a>`);
  if (d.status === 'draft' && can(M, 'update') && !isCount) A.push(html`<button class="btn" data-confirm>${icon('check', 'sm')} Tandai siap</button>`);
  if (canValidate) A.push(html`<button class="btn primary" data-validate>${icon('checkCircle', 'sm')} Validasi</button>`);
  A.push(html`<a class="btn" href="/inventory/operations/${id}/print" target="_blank">${icon('printer', 'sm')} Cetak</a>`);
  if (open && !d.source_module && can(M, 'update') && actionAllowed('inventory.operations.cancel')) A.push(html`<button class="btn ghost" data-cancel>${icon('xCircle', 'sm')} Batalkan</button>`);
  const steps = [{ key: 'draft', label: 'Draft' }, { key: 'ready', label: 'Siap' }, { key: 'done', label: 'Selesai' }];
  const idx = steps.findIndex((s) => s.key === d.status);
  const sourceLink = d.source_module === 'sales' && canUse('sales') ? html`<a href="/sales/orders/${d.source_document_id}">${d.origin}</a>`
    : d.source_module === 'procurement' && canUse('procurement') ? html`<a href="/procurement/orders/${d.source_document_id}">${d.origin}</a>` : d.origin || '—';
  render(el, html`<div class="page">
    ${pageHeader({ crumbs: crumbs({ label: t.plural, href: `/inventory/${t.path}` }, { label: d.number }), title: d.number, description: `${t.label}${d.partner_name ? ' · ' + d.partner_name : ''}${d.origin ? ' · ' + d.origin : ''}`, actions: html`${A}` })}
    ${d.status === 'cancelled' ? html`<div class="callout red" style="margin-bottom:14px">${icon('xCircle', 'sm')} Dibatalkan: ${d.status_reason}</div>` : ''}
    ${d.source_module === 'procurement' && open ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Dibuat otomatis dari Purchase Order ${d.origin}, dinilai pada harga PO. Saat divalidasi, qty diterima di PO ikut diperbarui.</div>` : ''}
    ${d.source_module === 'sales' && open ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Dibuat otomatis dari Sales Order ${d.origin}. Saat divalidasi, qty terkirim di Sales Order ikut diperbarui.</div>` : ''}
    ${isCount && open && !can(M, 'approve') ? html`<div class="callout amber" style="margin-bottom:14px">${icon('lock', 'sm')} Stock opname mengubah nilai persediaan; validasi hanya oleh pengguna dengan izin persetujuan (approve).</div>` : ''}
    <div class="grid g-main">
      <div class="card">
        <div class="doc-bar">${d.status === 'cancelled' ? statusBadge('cancelled', 'Dibatalkan') : html`<div class="steps">${steps.map((s, i) => html`<span class="step ${i < idx ? 'done' : i === idx ? 'current' : ''}">${s.label}</span>`)}</div>`}<span class="badge plain">${t.label}</span></div>
        <div class="card-body"><div class="doc-meta">
          <dl class="kv"><dt>${isCount ? 'Lokasi' : 'Dari'}</dt><dd>${isCount ? d.destination_code : `${d.source_code} · ${d.source_name}`}</dd>${isCount ? '' : html`<dt>Ke</dt><dd>${d.destination_code} · ${d.destination_name}</dd>`}<dt>${t.partner}</dt><dd>${d.partner_name || '—'}</dd><dt>Dokumen sumber</dt><dd>${sourceLink}</dd></dl>
          <dl class="kv"><dt>Tanggal rencana</dt><dd>${fmt.date(d.scheduled_date)}</dd>${d.done_at ? html`<dt>Divalidasi</dt><dd>${d.done_by_name || ''} · ${fmt.datetime(d.done_at)}</dd>` : ''}<dt>Dibuat oleh</dt><dd>${d.created_by_name || 'Sistem'}</dd>
            ${d.backorder_of ? html`<dt>Backorder dari</dt><dd><a href="/inventory/operations/${d.backorder_of}">${d.backorder_of_number}</a></dd>` : ''}${d.backorders.length ? html`<dt>Backorder</dt><dd>${d.backorders.map((b) => html`<a href="/inventory/operations/${b.id}">${b.number}</a> `)}</dd>` : ''}</dl>
        </div></div>
        <div class="table-wrap"><table class="data"><thead><tr><th>Produk</th>
          ${isCount ? html`<th class="num">Stok sistem</th><th class="num">Hasil hitung</th><th class="num">Selisih</th>` : html`<th class="num">Permintaan</th>${d.source_type === 'internal' && open ? html`<th class="num">Tersedia di ${d.source_code}</th>` : ''}<th class="num" style="width:150px">${open ? 'Qty diproses' : 'Qty selesai'}</th>${d.operation_type === 'receipt' && costShown() ? html`<th class="num">Harga pokok</th>` : ''}`}
        </tr></thead><tbody>${d.lines.map((l) => {
          if (isCount) {
            const sys = d.status === 'done' ? Number(l.theoretical_quantity) : Number(l.current_quantity || 0);
            const diff = Number(l.quantity) - sys;
            return html`<tr><td><b>${l.name}</b><div class="secondary-text">${l.sku}</div></td><td class="num">${qty(sys, l.uom_name)}</td><td class="num"><b>${qty(l.quantity, l.uom_name)}</b></td><td class="num"><b style="color:${diff > 0 ? 'var(--green)' : diff < 0 ? 'var(--red)' : 'var(--muted)'}">${diff > 0 ? '+' : ''}${fmt.qty(diff)}</b></td></tr>`;
          }
          const short = d.source_type === 'internal' && open && Number(l.available_at_source) < Number(l.quantity);
          return html`<tr><td><b>${l.name}</b><div class="secondary-text">${l.sku}</div></td><td class="num">${qty(l.quantity, l.uom_name)}</td>
            ${d.source_type === 'internal' && open ? html`<td class="num"><span style="${short ? 'color:var(--red);font-weight:700' : ''}">${fmt.qty(l.available_at_source)}</span></td>` : ''}
            <td class="num">${canValidate ? html`<input class="input sm num" type="number" min="0" step="any" data-done="${l.id}" value="${short ? Math.max(0, Number(l.available_at_source)) : Number(l.quantity)}">` : html`<b>${fmt.qty(l.quantity_done)}</b>`}</td>
            ${d.operation_type === 'receipt' && costShown() ? html`<td class="num">${money(l.unit_cost, d.currency)}</td>` : ''}</tr>`;
        })}</tbody></table></div>
        ${d.notes ? html`<div class="card-body" style="border-top:1px solid var(--border)"><p class="section-title">Catatan</p><p style="margin:0;white-space:pre-wrap">${d.notes}</p></div>` : ''}
      </div>
      <div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(d.events)}</div></div>
    </div></div>`);
  const reload = () => operation(el, id);
  $('[data-confirm]', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api(`/api/inventory/operations/${id}/actions/confirm`, { method: 'POST', body: {} }); toast('Operasi siap diproses'); reload(); }));
  $('[data-cancel]', el)?.addEventListener('click', async () => {
    const ok = await confirmDialog({ title: `Batalkan ${d.number}?`, message: 'Operasi dibatalkan tanpa mengubah stok.', reason: true, danger: true, confirmLabel: 'Batalkan' });
    if (ok) { try { await api(`/api/inventory/operations/${id}/actions/cancel`, { method: 'POST', body: { reason: ok.reason } }); toast('Operasi dibatalkan'); reload(); } catch (err) { toastError(err); } }
  });
  $('[data-validate]', el)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const lines = Object.fromEntries($$('[data-done]', el).map((i) => [i.dataset.done, Number(i.value) || 0]));
    const partial = !isCount && d.lines.some((l) => (lines[l.id] ?? Number(l.quantity)) < Number(l.quantity));
    let backorder = true;
    if (isCount) {
      if (!(await confirmDialog({ title: 'Validasi stock opname?', message: 'Selisih antara hasil hitung dan stok sistem akan dibukukan sebagai penyesuaian stok dan nilai persediaan.', confirmLabel: 'Validasi' }))) return;
    } else if (partial) {
      const choice = await new Promise((resolve) => {
        let done = false;
        const m = openModal({ title: 'Qty diproses kurang dari permintaan', body: html`<p style="margin-top:0">Sebagian qty belum diproses. Buat <b>backorder</b> untuk sisanya agar bisa diproses nanti?</p>`,
          footer: html`<button class="btn" data-close>Batal</button><button class="btn" data-no>Tanpa backorder</button><button class="btn primary" data-yes>Buat backorder</button>`, onClose: () => { if (!done) resolve(null); } });
        $('[data-yes]', m.el).addEventListener('click', () => { done = true; m.close(); resolve(true); });
        $('[data-no]', m.el).addEventListener('click', () => { done = true; m.close(); resolve(false); });
      });
      if (choice === null) return;
      backorder = choice;
    }
    busy(btn, async () => {
      const r = await api(`/api/inventory/operations/${id}/actions/validate`, { method: 'POST', body: { lines, backorder } });
      toast(r.data.backorder_number ? `Divalidasi · backorder ${r.data.backorder_number}` : `${d.number} divalidasi`);
      reload();
    });
  });
}

export async function printOperation(el, id) {
  const d = (await api(`/api/inventory/operations/${id}`)).data;
  document.getElementById('app')?.classList.add('no-sidebar');
  const org = state.me.organization; const p = org.profile || {};
  const title = { receipt: 'BUKTI PENERIMAAN BARANG', delivery: 'SURAT JALAN', internal: 'TRANSFER STOK', adjustment: 'BERITA ACARA STOCK OPNAME' }[d.operation_type];
  render(el, html`<div class="no-print" style="padding:14px 24px;display:flex;gap:8px;justify-content:center"><button class="btn primary" data-print>${icon('printer', 'sm')} Cetak / Simpan PDF</button><a class="btn" href="/inventory/operations/${id}">Kembali</a></div>
    <div class="print-doc card" style="margin-bottom:30px">
      <div class="print-head">${letterhead()}
        <div style="text-align:right"><h1 style="font-size:20px">${title}</h1><div style="font-weight:700;font-size:15px">${d.number}</div><div class="muted small">${STATUS[d.status]}</div></div></div>
      <dl class="kv" style="grid-template-columns:150px auto"><dt>${TYPES[d.operation_type].partner}</dt><dd>${d.partner_name || '—'}</dd><dt>Dokumen sumber</dt><dd>${d.origin || '—'}</dd>
        <dt>Dari</dt><dd>${d.source_code}</dd><dt>Ke</dt><dd>${d.destination_code}</dd><dt>Tanggal</dt><dd>${fmt.date(d.done_at || d.scheduled_date)}</dd></dl>
      <table><thead><tr><th>#</th><th>SKU</th><th>Produk</th><th style="text-align:right">${d.operation_type === 'adjustment' ? 'Hasil hitung' : 'Qty'}</th><th>Satuan</th></tr></thead>
        <tbody>${d.lines.map((l, i) => html`<tr><td>${i + 1}</td><td>${l.sku}</td><td>${l.name}</td><td style="text-align:right">${fmt.qty(d.status === 'done' && d.operation_type !== 'adjustment' ? l.quantity_done : l.quantity)}</td><td>${l.uom_name}</td></tr>`)}</tbody></table>
      ${d.notes ? html`<p class="small" style="margin-top:16px;white-space:pre-wrap">${d.notes}</p>` : ''}
      <div style="display:flex;justify-content:space-between;margin-top:56px;gap:24px">${['Diserahkan oleh', 'Diterima oleh', 'Mengetahui'].map((s) => html`<div style="text-align:center;flex:1"><div class="muted small">${s}</div><div style="height:64px"></div><div style="border-top:1px solid #999;padding-top:4px">&nbsp;</div></div>`)}</div>
    </div>`);
  $('[data-print]', el).addEventListener('click', () => window.print());
}

// ---------------------------------------------------------- configuration
export function warehousesPage(el) {
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Konfigurasi' }, { label: 'Gudang' }), title: 'Gudang', description: 'Setiap gudang memiliki lokasi stok utama. Hanya admin organisasi yang dapat mengubah.',
    actions: state.me.membership.is_admin ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Gudang baru</button>` : '' })}<div data-table></div></div>`);
  const fields = [{ name: 'code', label: 'Kode', required: true, max: 10, placeholder: 'mis. JKT' }, { name: 'name', label: 'Nama gudang', required: true }, { name: 'address', label: 'Alamat', type: 'textarea', rows: 2 }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }];
  const t = new DataTable($('[data-table]', el), { search: false, persist: false,
    columns: [{ label: 'Kode', render: (w) => html`<b>${w.code}</b>` }, { label: 'Nama', render: (w) => html`${w.name}<div class="secondary-text">${w.address || ''}</div>` }, { label: 'Lokasi', align: 'num', render: (w) => fmt.number(w.location_count) }, { label: 'Nilai stok', align: 'num', render: (w) => money(w.stock_value) }, { label: 'Status', render: (w) => statusBadge(w.active ? 'Yes' : 'No', w.active ? 'Aktif' : 'Nonaktif') }],
    fetch: async () => { warehouseCache = null; return { data: await warehouses() }; },
    onRowClick: state.me.membership.is_admin ? (w) => edit(w) : null });
  const edit = (w) => {
    const d = openDrawer({ title: w ? `Ubah ${w.code}` : 'Gudang baru', body: html`<form data-form>${formFields(fields, w || { active: true })}</form>${w ? '' : html`<p class="muted small">Lokasi <b>KODE/Stock</b> dibuat otomatis.</p>`}<div class="callout red hidden" data-err style="margin-top:12px"></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-save>Simpan</button>` });
    $('[data-save]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const form = $('[data-form]', d.el); const v = collect(form, fields); if (!validate(form, fields, v)) return;
      try { await api(`/api/inventory/warehouses${w ? '/' + w.id : ''}`, { method: w ? 'PUT' : 'POST', body: v }); toast('Gudang disimpan'); d.close(); t.reload(); }
      catch (err) { const b = $('[data-err]', d.el); b.textContent = err.message; b.classList.remove('hidden'); }
    }));
  };
  $('[data-new]', el)?.addEventListener('click', () => edit(null));
}

export function locationsPage(el) {
  const TYPE_LABEL = { internal: 'Gudang', supplier: 'Virtual · Supplier', customer: 'Virtual · Customer', adjustment: 'Virtual · Penyesuaian' };
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Konfigurasi' }, { label: 'Lokasi' }), title: 'Lokasi', description: 'Lokasi penyimpanan (rak, area) di dalam gudang. Lokasi virtual mewakili supplier, customer dan penyesuaian.',
    actions: state.me.membership.is_admin ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Lokasi baru</button>` : '' })}<div data-table></div></div>`);
  const t = new DataTable($('[data-table]', el), { search: false, persist: false,
    columns: [{ label: 'Kode', render: (l) => html`<b>${l.code}</b>` }, { label: 'Nama', render: (l) => l.name }, { label: 'Tipe', render: (l) => badge(TYPE_LABEL[l.location_type], l.location_type === 'internal' ? 'teal' : '') }, { label: 'Gudang', render: (l) => l.warehouse_name || '—' }, { label: 'Qty tersimpan', align: 'num', render: (l) => (l.location_type === 'internal' ? fmt.qty(l.total_quantity) : '—') }, { label: 'Status', render: (l) => statusBadge(l.active ? 'Yes' : 'No', l.active ? 'Aktif' : 'Nonaktif') }],
    fetch: async () => ({ data: (await api('/api/inventory/locations?all=1')).data }),
    onRowClick: state.me.membership.is_admin ? (l) => (l.location_type === 'internal' ? edit(l) : toast('Lokasi virtual dikelola sistem.', 'error')) : null });
  const edit = async (l) => {
    const whs = await warehouses();
    const fields = l ? [{ name: 'name', label: 'Nama lokasi', required: true }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }]
      : [{ name: 'warehouse_id', label: 'Gudang', type: 'select', required: true, options: whs.map((w) => ({ value: w.id, label: `${w.code} · ${w.name}` })) }, { name: 'code', label: 'Kode lokasi', required: true, placeholder: 'mis. RAK-A1', help: 'Kode lengkap menjadi GUDANG/KODE.' }, { name: 'name', label: 'Nama lokasi', required: true }];
    const d = openDrawer({ title: l ? `Ubah ${l.code}` : 'Lokasi baru', body: html`<form data-form>${formFields(fields, l || {})}</form><div class="callout red hidden" data-err style="margin-top:12px"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-save>Simpan</button>` });
    $('[data-save]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const form = $('[data-form]', d.el); const v = collect(form, fields); if (!validate(form, fields, v)) return;
      try { await api(`/api/inventory/locations${l ? '/' + l.id : ''}`, { method: l ? 'PUT' : 'POST', body: v }); toast('Lokasi disimpan'); d.close(); t.reload(); }
      catch (err) { const b = $('[data-err]', d.el); b.textContent = err.message; b.classList.remove('hidden'); }
    }));
  };
  $('[data-new]', el)?.addEventListener('click', () => edit(null));
}

export function routes(route, guard) {
  route('/inventory', guard(M, overview));
  route('/inventory/stock', guard(M, stock));
  route('/inventory/stock/:id', guard(M, (el, p) => productStock(el, p.id)));
  route('/inventory/moves', guard(M, moves));
  route('/inventory/config/warehouses', guard(M, warehousesPage));
  route('/inventory/config/locations', guard(M, locationsPage));
  for (const [type, t] of Object.entries(TYPES)) {
    route(`/inventory/${t.path}`, guard(M, (el) => operations(el, type)));
    if (type !== 'production') route(`/inventory/${t.path}/new`, guard(M, (el) => newOperation(el, t.path), 'create'));
  }
  route('/inventory/operations/:id', guard(M, (el, p) => operation(el, p.id)));
  route('/inventory/operations/:id/edit', guard(M, (el, p) => editOperation(el, p.id), 'update'));
  route('/inventory/operations/:id/print', guard(M, (el, p) => printOperation(el, p.id)));
}
