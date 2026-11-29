// Procurement views: overview, requisitions, RFQ comparison, purchase orders,
// supplier bills and payments, suppliers, reports, settings and print.
import { letterhead } from './settings.js';
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, openModal, confirmDialog, busy, navigate, query, $, $$, today, esc } from '../core.js';
import { pageHeader, kpiCard, statusBadge, badge, DataTable, formFields, collect, validate, timeline, barList, columnChart, emptyState, errorState, loadingBlock, attachLookup, lookupFetcher } from '../components.js';
import { registerNav, can, canUse, state, actionAllowed } from '../shell.js';

const M = 'procurement';
const crumbs = (...rest) => [{ label: 'Procurement', href: '/procurement' }, ...rest];
const money = (v, c = 'IDR') => fmt.money(v, c);
const PR_STATUS = { draft: 'Draft', submitted: 'Menunggu persetujuan', approved: 'Disetujui', rejected: 'Ditolak', ordered: 'Dipesan', cancelled: 'Dibatalkan' };
const PR_TONE = { draft: '', submitted: 'amber', approved: 'teal', rejected: 'red', ordered: 'green', cancelled: '' };
const PO_STATUS = { draft: 'RFQ', sent: 'RFQ terkirim', pending_approval: 'Menunggu persetujuan', purchase: 'Purchase Order', done: 'Selesai', cancelled: 'Dibatalkan' };
const PO_TONE = { draft: '', sent: 'blue', pending_approval: 'amber', purchase: 'violet', done: 'green', cancelled: '' };
const RECEIPT = { pending: 'Belum diterima', partial: 'Diterima sebagian', received: 'Diterima' };
const BILLING = { to_bill: 'Belum ditagih', partial: 'Ditagih sebagian', billed: 'Tertagih' };
const PAY = { not_paid: 'Belum dibayar', partial: 'Dibayar sebagian', paid: 'Lunas', reversed: 'Dibalik' };
const METHODS = { bank_transfer: 'Transfer bank', cash: 'Tunai', card: 'Kartu', giro: 'Giro / cek', other: 'Lainnya' };
const PRIORITY = { low: 'Rendah', normal: 'Normal', high: 'Tinggi', urgent: 'Mendesak' };
const prBadge = (s) => badge(PR_STATUS[s], PR_TONE[s]);
const poBadge = (s) => badge(PO_STATUS[s], PO_TONE[s]);
const docNo = (o) => o.po_number || o.rfq_number;

registerNav(M, [
  { items: [{ label: 'Overview', href: '/procurement', icon: 'home', match: /^\/procurement\/?$/ }] },
  { label: 'Pembelian', items: [
    { label: 'Purchase Requisition', href: '/procurement/requisitions', icon: 'note' },
    { label: 'RFQ & Purchase Order', href: '/procurement/orders', icon: 'truck' },
  ] },
  { label: 'Hutang', items: [{ label: 'Tagihan Supplier', href: '/procurement/bills', icon: 'receipt' }, { label: 'Pembayaran', href: '/procurement/payments', icon: 'money' }] },
  { label: 'Master', items: [{ label: 'Supplier', href: '/procurement/suppliers', icon: 'building' }] },
  { label: 'Analisis', items: [{ label: 'Laporan', href: '/procurement/reports', icon: 'bars' }] },
  { label: 'Konfigurasi', items: [{ label: 'Pengaturan Pembelian', href: '/procurement/settings', icon: 'settings' }] },
]);

const rowLinks = (el) => el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr && !e.target.closest('a,button,input')) navigate(tr.dataset.href); });
const errBox = (root, msg) => { const b = $('[data-err]', root); b.textContent = msg; b.classList.remove('hidden'); window.scrollTo?.({ top: 0 }); };

// ---------------------------------------------------------------- overview
export async function overview(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Procurement Overview', description: 'Dari permintaan pembelian sampai pembayaran supplier.',
    actions: can(M, 'create') ? html`${canUse('inventory') ? html`<button class="btn" data-reorder>${icon('refresh', 'sm')} PR dari stok minimum</button>` : ''}<a class="btn" href="/procurement/orders/new">${icon('truck', 'sm')} RFQ baru</a><a class="btn primary" href="/procurement/requisitions/new">${icon('plus', 'sm')} Purchase Requisition</a>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  $('[data-reorder]', el)?.addEventListener('click', (e) => fromReorder(e.currentTarget));
  let r;
  try { r = (await api('/api/procurement/reports')).data; } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  const [late, prs, bills] = await Promise.all([
    api('/api/procurement/orders' + qs({ status: 'to_receive', sort: 'expected_date', direction: 'asc', limit: 6 })),
    api('/api/procurement/requisitions' + qs({ status: 'open', limit: 6 })),
    api('/api/procurement/bills' + qs({ status: 'unpaid', sort: 'due_date', direction: 'asc', limit: 6 })),
  ]);
  const c = r.counts; const cur = r.currency;
  const flow = [
    { label: 'PR menunggu persetujuan', value: c.pr_pending, href: '/procurement/requisitions?status=submitted', icon: 'note' },
    { label: 'RFQ terbuka', value: c.rfq_open, href: '/procurement/orders?status=rfq', icon: 'send' },
    { label: 'PO menunggu barang', value: c.to_receive, href: '/procurement/orders?status=to_receive', icon: 'truck' },
    { label: 'Perlu ditagihkan', value: c.to_bill, href: '/procurement/orders?status=to_bill', icon: 'receipt' },
  ];
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Pembelian bulan ini', value: fmt.compact(c.month_ordered, cur), hint: 'Purchase Order dikonfirmasi', link: '/procurement/orders?status=purchase', icon: 'cart' })}
      ${kpiCard({ label: 'Menunggu persetujuan', value: fmt.number(Number(c.pr_pending) + Number(c.po_pending)), hint: `${c.pr_pending} PR · ${c.po_pending} PO`, link: '/procurement/requisitions?status=submitted', tone: Number(c.pr_pending) + Number(c.po_pending) ? 'warning' : '', icon: 'shield' })}
      ${kpiCard({ label: 'PO terlambat', value: fmt.number(c.late), hint: 'Lewat tanggal diharapkan', link: '/procurement/orders?status=to_receive', tone: Number(c.late) ? 'warning' : '', icon: 'clock' })}
      ${kpiCard({ label: 'Hutang supplier', value: fmt.compact(r.payables.total, cur), hint: `${r.payables.overdue_count} tagihan jatuh tempo`, link: '/procurement/bills?status=unpaid', tone: Number(r.payables.overdue_count) ? 'warning' : '', icon: 'receipt' })}
    </div>
    <div class="card" style="margin-bottom:16px"><div class="card-body"><div class="row wrap" style="gap:0">${flow.map((f, i) => html`
      <a href="${f.href}" class="row grow" style="padding:6px 14px;min-width:180px;color:inherit;${i ? 'border-left:1px solid var(--border)' : ''}"><span class="mod-icon c-slate" style="width:36px;height:36px">${icon(f.icon)}</span>
        <span><b style="font-size:20px">${fmt.number(f.value)}</b><br><span class="muted small">${f.label}</span></span></a>`)}</div></div></div>
    <div class="grid g-main">
      <div class="stack">
        <div class="card"><div class="card-head"><div><h3>Tren 6 bulan</h3><p>PO dikonfirmasi, tagihan diposting, pembayaran (${cur})</p></div><a class="btn sm" href="/procurement/reports">Laporan ${icon('arrow', 'sm')}</a></div>
          <div class="card-body">${columnChart(r.monthly.map((m) => ({ ...m, label: fmt.month(m.month) })), [{ key: 'ordered', label: 'PO', cls: 's1' }, { key: 'billed', label: 'Tagihan', cls: 's2' }, { key: 'paid', label: 'Dibayar', cls: 's3' }], { format: (v) => money(v, cur) })}</div></div>
        ${worklist('PO menunggu barang', late.data, (o) => html`<tr class="clickable" data-href="/procurement/orders/${o.id}"><td><b>${docNo(o)}</b><div class="secondary-text">${o.supplier_name}</div></td><td>${badge(RECEIPT[o.receipt_status], o.receipt_status === 'partial' ? 'violet' : 'amber')}</td><td class="nowrap" style="${o.expected_date && o.expected_date < today() ? 'color:var(--red);font-weight:650' : ''}">${o.expected_date ? fmt.date(o.expected_date) : '—'}</td><td class="num">${money(o.amount_total, o.currency)}</td></tr>`, 'Tidak ada PO yang menunggu barang.')}
      </div>
      <div class="stack">
        ${worklist('Permintaan terbuka', prs.data, (p) => html`<tr class="clickable" data-href="/procurement/requisitions/${p.id}"><td><b>${p.number}</b><div class="secondary-text">${p.department || p.requested_by_name || ''}</div></td><td>${prBadge(p.status)}</td></tr>`, 'Tidak ada permintaan terbuka.')}
        ${worklist('Tagihan belum dibayar', bills.data, (b) => html`<tr class="clickable" data-href="/procurement/bills/${b.id}"><td><b>${b.number}</b><div class="secondary-text">${b.supplier_name}</div></td><td class="nowrap" style="${b.overdue ? 'color:var(--red);font-weight:650' : ''}">${fmt.date(b.due_date)}</td><td class="num">${money(b.amount_residual, b.currency)}</td></tr>`, 'Semua tagihan sudah dibayar.')}
      </div>
    </div>`);
  rowLinks(el);
}
function worklist(title, rows, row, empty) {
  return html`<div class="card"><div class="card-head"><h3>${title}</h3></div><div class="card-body flush">${rows.length ? html`<div class="table-wrap"><table class="data"><tbody>${rows.map(row)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">${empty}</p>`}</div></div>`;
}
async function fromReorder(btn) {
  await busy(btn, async () => { const r = await api('/api/procurement/requisitions/from-reorder', { method: 'POST', body: {} }); toast(`${r.data.number} dibuat dari saran stok minimum`); navigate(`/procurement/requisitions/${r.data.id}`); });
}

// ------------------------------------------------------------ requisitions
export function requisitions(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Purchase Requisition' }), title: 'Purchase Requisition', description: 'Permintaan pembelian dari tim; disetujui sebelum menjadi RFQ / Purchase Order.',
    actions: can(M, 'create') ? html`${canUse('inventory') ? html`<button class="btn" data-reorder>${icon('refresh', 'sm')} Dari stok minimum</button>` : ''}<a class="btn primary" href="/procurement/requisitions/new">${icon('plus', 'sm')} Permintaan baru</a>` : '' })}<div data-table></div></div>`);
  $('[data-reorder]', el)?.addEventListener('click', (e) => fromReorder(e.currentTarget));
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, departemen, alasan…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'open', options: [{ value: 'open', label: 'Terbuka' }, { value: 'submitted', label: 'Persetujuan' }, { value: 'approved', label: 'Disetujui' }, { value: 'ordered', label: 'Dipesan' }, { value: '', label: 'Semua' }] }],
    columns: [
      { label: 'Nomor', render: (p) => html`<span class="primary-text">${p.number}</span>${p.source === 'reorder' ? html`<div class="secondary-text">Saran stok minimum</div>` : ''}` },
      { label: 'Diminta oleh', render: (p) => html`${p.requested_by_name || '—'}<div class="secondary-text">${p.department || ''}</div>` },
      { label: 'Dibutuhkan', render: (p) => html`<span class="nowrap">${fmt.date(p.needed_by)}</span>` },
      { label: 'Prioritas', render: (p) => badge(PRIORITY[p.priority], { urgent: 'red', high: 'amber', normal: '', low: '' }[p.priority]) },
      { label: 'Baris', align: 'num', render: (p) => fmt.number(p.line_count) },
      { label: 'Estimasi', align: 'num', render: (p) => money(p.estimated_total) },
      { label: 'Status', render: (p) => prBadge(p.status) },
    ],
    fetch: (p, signal) => api('/api/procurement/requisitions' + qs(p), { signal }),
    rowLink: (p) => `/procurement/requisitions/${p.id}`,
    empty: { icon: 'note', title: 'Belum ada permintaan pembelian', text: 'Tim mengajukan kebutuhan barang/jasa di sini sebelum dibeli.' },
  });
}

const productLookup = { fetch: lookupFetcher('/api/procurement/lookup/products', (p) => ({ id: p.id, label: `${p.sku} · ${p.name}`, hint: `${p.product_type === 'service' ? 'Jasa' : 'Barang'} · harga pokok ${fmt.money(p.cost_price)}`, raw: p })) };

async function requisitionEditor(el, existing = null) {
  const st = { lines: existing ? existing.lines.map((l) => ({ product_id: l.product_id || '', label: l.description, description: l.description, quantity: Number(l.quantity), uom_name: l.uom_name, estimated_price: Number(l.estimated_price) })) : [{ product_id: '', label: '', description: '', quantity: 1, uom_name: '', estimated_price: 0 }] };
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Purchase Requisition', href: '/procurement/requisitions' }, { label: existing ? existing.number : 'Baru' }), title: existing ? `Ubah ${existing.number}` : 'Permintaan pembelian baru', description: 'Ajukan kebutuhan; perkiraan harga membantu approver menilai.',
    actions: html`<a class="btn" href="${existing ? `/procurement/requisitions/${existing.id}` : '/procurement/requisitions'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan draft</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="card" style="margin-bottom:16px"><div class="card-body"><div class="form-grid">
      <div class="field"><label>Departemen / unit</label><input class="input" name="department" maxlength="120" value="${existing?.department || ''}"></div>
      <div class="field"><label>Dibutuhkan tanggal</label><input class="input" type="date" name="needed_by" value="${existing?.needed_by || ''}"></div>
      <div class="field"><label>Prioritas</label><select class="input" name="priority">${Object.entries(PRIORITY).map(([k, v]) => html`<option value="${k}" ${(existing?.priority || 'normal') === k ? raw('selected') : ''}>${v}</option>`)}</select></div>
      <div class="field full"><label>Alasan / kebutuhan</label><textarea class="input" name="reason" rows="2">${existing?.reason || ''}</textarea></div>
    </div></div></div>
    <div class="card"><div class="card-head"><div><h3>Barang / jasa</h3><p>Pilih dari katalog atau ketik deskripsi bebas.</p></div><button class="btn sm" data-add>${icon('plus', 'sm')} Tambah baris</button></div>
      <div class="table-wrap"><table class="data lines-table"><thead><tr><th class="col-desc">Produk / deskripsi</th><th class="num col-num">Qty</th><th style="width:100px">Satuan</th><th class="num col-num">Perkiraan harga</th><th class="num" style="width:140px">Subtotal</th><th class="col-x"></th></tr></thead><tbody data-lines></tbody></table></div>
      <dl class="totals" data-total></dl></div></div>`);
  const body = $('[data-lines]', el);
  const total = () => render($('[data-total]', el), html`<dt class="grand">Estimasi total</dt><dd class="grand">${money(st.lines.reduce((a, l) => a + (Number(l.quantity) || 0) * (Number(l.estimated_price) || 0), 0))}</dd>`);
  const paint = () => {
    render(body, st.lines.map((l, i) => html`<tr data-i="${i}"><td><div class="lookup" data-lookup="p${i}"><input type="hidden" value="${l.product_id}"><input class="input sm" data-lookup-input placeholder="Cari produk / SKU (opsional)…" value="${l.product_id ? l.label : ''}"></div>
        <input class="input sm" style="margin-top:4px" data-f="description" placeholder="Deskripsi" value="${l.description}"></td>
      <td><input class="input sm num" type="number" min="0" step="any" data-f="quantity" value="${l.quantity}"></td><td><input class="input sm" data-f="uom_name" value="${l.uom_name}"></td>
      <td><input class="input sm num" type="number" min="0" step="any" data-f="estimated_price" value="${l.estimated_price}"></td><td class="num" data-sub>${money(l.quantity * l.estimated_price)}</td>
      <td><button class="btn ghost sm icon" data-rm="${i}" aria-label="Hapus">${icon('trash', 'sm')}</button></td></tr>`));
    st.lines.forEach((l, i) => attachLookup($(`[data-lookup="p${i}"]`, body), { lookup: productLookup, onSelect: (it) => { if (!it) { l.product_id = ''; return; } Object.assign(l, { product_id: it.id, label: it.label, description: it.raw.name, uom_name: it.raw.uom_name, estimated_price: Number(it.raw.cost_price) || 0 }); paint(); } }));
    total();
  };
  paint();
  body.addEventListener('input', (e) => { const tr = e.target.closest('[data-i]'); const f = e.target.dataset.f; if (!tr || !f) return; const l = st.lines[Number(tr.dataset.i)]; l[f] = ['quantity', 'estimated_price'].includes(f) ? Number(e.target.value) : e.target.value; $('[data-sub]', tr).textContent = money(l.quantity * l.estimated_price); total(); });
  el.addEventListener('click', (e) => { if (e.target.closest('[data-add]')) { st.lines.push({ product_id: '', label: '', description: '', quantity: 1, uom_name: '', estimated_price: 0 }); paint(); } const rm = e.target.closest('[data-rm]'); if (rm && st.lines.length > 1) { st.lines.splice(Number(rm.dataset.rm), 1); paint(); } });
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const v = (n) => $(`[name=${n}]`, el).value.trim();
    const lines = st.lines.filter((l) => l.product_id || l.description).map((l) => ({ product_id: l.product_id || undefined, description: l.description, quantity: l.quantity, uom_name: l.uom_name, estimated_price: l.estimated_price }));
    if (!lines.length) { errBox(el, 'Isi minimal satu barang/jasa.'); return; }
    const body2 = { department: v('department'), needed_by: v('needed_by') || undefined, priority: v('priority'), reason: v('reason'), lines };
    try { const r = existing ? await api(`/api/procurement/requisitions/${existing.id}`, { method: 'PUT', body: body2 }) : await api('/api/procurement/requisitions', { method: 'POST', body: body2 }); toast(existing ? 'Permintaan diperbarui' : `${r.data.number} dibuat`); navigate(`/procurement/requisitions/${existing ? existing.id : r.data.id}`, { replace: true }); }
    catch (ex) { errBox(el, ex.message); }
  }));
}
export const newRequisition = (el) => requisitionEditor(el);
export async function editRequisition(el, id) { const d = (await api(`/api/procurement/requisitions/${id}`)).data; if (d.status !== 'draft') { navigate(`/procurement/requisitions/${id}`, { replace: true }); return; } requisitionEditor(el, d); }

async function pickSuppliers({ title, multiple }) {
  const all = (await api('/api/procurement/suppliers' + qs({ limit: 200 }))).data;
  if (!all.length) { toast('Tambahkan supplier terlebih dahulu di menu Supplier.', 'error'); return null; }
  return new Promise((resolve) => {
    let done = false;
    const m = openModal({ title, body: html`<p class="muted" style="margin-top:0">${multiple ? 'Pilih supplier yang akan dimintai penawaran. Satu RFQ dibuat per supplier.' : 'Pilih supplier untuk Purchase Order ini.'}</p>
      <div class="stack" style="gap:8px;max-height:46vh;overflow:auto">${all.map((s) => html`<label class="row" style="padding:10px 12px;border:1px solid var(--border);border-radius:10px;cursor:pointer"><input type="${multiple ? 'checkbox' : 'radio'}" name="sup" value="${s.id}"><span class="grow"><b>${s.name}</b><br><span class="muted small">${s.code}${s.category ? ' · ' + s.category : ''} · termin ${s.payment_term_days} hari</span></span></label>`)}</div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Lanjutkan</button>`, onClose: () => { if (!done) resolve(null); } });
    $('[data-ok]', m.el).addEventListener('click', () => { const ids = $$('[name=sup]:checked', m.el).map((x) => x.value); if (!ids.length) return; done = true; m.close(); resolve(ids); });
  });
}

export async function requisition(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/procurement/requisitions/${id}`)).data; } catch (e) { render(el, html`<div class="page">${errorState(e.message, false)}</div>`); return; }
  const A = [];
  if (d.status === 'draft' && can(M, 'update')) A.push(html`<a class="btn" href="/procurement/requisitions/${id}/edit">${icon('edit', 'sm')} Ubah</a><button class="btn primary" data-a="submit">${icon('send', 'sm')} Ajukan persetujuan</button>`);
  if (d.status === 'submitted' && can(M, 'approve')) A.push(html`<button class="btn" data-a="reject">Tolak</button><button class="btn primary" data-a="approve">${icon('check', 'sm')} Setujui</button>`);
  if (d.status === 'approved' && can(M, 'create')) A.push(html`<button class="btn" data-po>${icon('truck', 'sm')} Langsung buat PO</button><button class="btn primary" data-rfq>${icon('send', 'sm')} Minta penawaran (RFQ)</button>`);
  if (d.orders.length) A.push(html`<a class="btn" href="/procurement/requisitions/${id}/compare">${icon('bars', 'sm')} Bandingkan penawaran</a>`);
  if (['draft', 'submitted', 'approved'].includes(d.status) && can(M, 'update')) A.push(html`<button class="btn ghost" data-a="cancel">${icon('xCircle', 'sm')} Batalkan</button>`);
  if (['rejected', 'cancelled'].includes(d.status) && can(M, 'update')) A.push(html`<button class="btn" data-a="reset_to_draft">${icon('restore', 'sm')} Kembali ke draft</button>`);
  const flow = ['draft', 'submitted', 'approved', 'ordered'];
  const idx = flow.indexOf(d.status);
  render(el, html`<div class="page">
    ${pageHeader({ crumbs: crumbs({ label: 'Purchase Requisition', href: '/procurement/requisitions' }, { label: d.number }), title: d.number, description: `${d.department || 'Permintaan pembelian'} · estimasi ${money(d.estimated_total)}`, actions: html`${A}` })}
    ${d.status_reason && ['rejected', 'cancelled'].includes(d.status) ? html`<div class="callout red" style="margin-bottom:14px">${icon('xCircle', 'sm')} ${PR_STATUS[d.status]}: ${d.status_reason}</div>` : ''}
    ${d.status === 'approved' && !d.orders.length ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Disetujui. Minta penawaran ke beberapa supplier untuk dibandingkan, atau langsung buat PO ke satu supplier.</div>` : ''}
    <div class="grid g-main"><div class="stack"><div class="card">
      <div class="doc-bar">${idx < 0 ? prBadge(d.status) : html`<div class="steps">${['Draft', 'Persetujuan', 'Disetujui', 'Dipesan'].map((s, i) => html`<span class="step ${i < idx ? 'done' : i === idx ? 'current' : ''}">${s}</span>`)}</div>`}${badge(PRIORITY[d.priority], { urgent: 'red', high: 'amber' }[d.priority] || '')}</div>
      <div class="card-body"><div class="doc-meta"><dl class="kv"><dt>Diminta oleh</dt><dd>${d.requested_by_name || '—'}</dd><dt>Departemen</dt><dd>${d.department || '—'}</dd><dt>Dibutuhkan</dt><dd>${fmt.date(d.needed_by)}</dd></dl>
        <dl class="kv"><dt>Dibuat</dt><dd>${fmt.datetime(d.created_at)}</dd>${d.approved_at ? html`<dt>Disetujui</dt><dd>${d.approved_by_name} · ${fmt.date(d.approved_at)}</dd>` : ''}<dt>Sumber</dt><dd>${d.source === 'reorder' ? 'Saran stok minimum (Inventory)' : 'Manual'}</dd></dl></div>
        ${d.reason ? html`<p style="margin:16px 0 0;white-space:pre-wrap">${d.reason}</p>` : ''}</div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Barang / jasa</th><th class="num">Qty</th><th class="num">Perkiraan harga</th><th class="num">Subtotal</th></tr></thead>
        <tbody>${d.lines.map((l) => html`<tr><td><b>${l.description}</b></td><td class="num">${fmt.qty(l.quantity)} ${l.uom_name}</td><td class="num">${money(l.estimated_price)}</td><td class="num">${money(l.quantity * l.estimated_price)}</td></tr>`)}</tbody></table></div></div>
      ${d.orders.length ? html`<div class="card"><div class="card-head"><h3>RFQ / Purchase Order</h3><a class="btn sm" href="/procurement/requisitions/${id}/compare">Bandingkan</a></div><div class="card-body flush"><div class="table-wrap"><table class="data"><tbody>${d.orders.map((o) => html`<tr class="clickable" data-href="/procurement/orders/${o.id}"><td><b>${docNo(o)}</b></td><td>${o.supplier_name}</td><td>${poBadge(o.status)}</td><td class="num">${money(o.amount_total, o.currency)}</td></tr>`)}</tbody></table></div></div></div>` : ''}
    </div><div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(d.events)}</div></div></div></div>`);
  rowLinks(el);
  const reload = () => requisition(el, id);
  el.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', async () => {
    const a = b.dataset.a; let body = {};
    if (['reject', 'cancel'].includes(a)) { const ok = await confirmDialog({ title: a === 'reject' ? 'Tolak permintaan' : 'Batalkan permintaan', message: 'Alasan dicatat di riwayat dan dikirim ke peminta.', reason: true, danger: true, confirmLabel: a === 'reject' ? 'Tolak' : 'Batalkan' }); if (!ok) return; body = { reason: ok.reason }; }
    busy(b, async () => { await api(`/api/procurement/requisitions/${id}/actions/${a}`, { method: 'POST', body }); toast({ submit: 'Diajukan untuk persetujuan', approve: 'Permintaan disetujui', reject: 'Permintaan ditolak', cancel: 'Permintaan dibatalkan', reset_to_draft: 'Kembali ke draft' }[a]); reload(); });
  }));
  const makeRfqs = async (multiple, btn) => {
    const ids = await pickSuppliers({ title: multiple ? 'Minta penawaran ke supplier' : 'Buat Purchase Order', multiple });
    if (!ids) return;
    busy(btn, async () => { const r = await api(`/api/procurement/requisitions/${id}/actions/create_rfqs`, { method: 'POST', body: { supplier_ids: ids } }); toast(`${r.data.orders.length} RFQ dibuat`); navigate(r.data.orders.length === 1 ? `/procurement/orders/${r.data.orders[0].id}` : `/procurement/requisitions/${id}`); });
  };
  $('[data-rfq]', el)?.addEventListener('click', (e) => makeRfqs(true, e.currentTarget));
  $('[data-po]', el)?.addEventListener('click', (e) => makeRfqs(false, e.currentTarget));
}

export async function compare(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const d = (await api(`/api/procurement/requisitions/${id}/comparison`)).data;
  const offers = d.offers.filter((o) => o.status !== 'cancelled' || o.po_number);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Purchase Requisition', href: '/procurement/requisitions' }, { label: d.requisition.number, href: `/procurement/requisitions/${id}` }, { label: 'Perbandingan' }), title: `Perbandingan penawaran ${d.requisition.number}`, description: 'Harga terbaik per baris ditandai hijau. Konfirmasi satu penawaran; penawaran lain otomatis ditutup.' })}
    ${offers.length ? html`<div class="card"><div class="table-wrap"><table class="data"><thead><tr><th>Barang / jasa</th><th class="num">Qty</th>${offers.map((o) => html`<th class="num"><a href="/procurement/orders/${o.id}">${o.supplier_name}</a><div class="secondary-text" style="text-transform:none;letter-spacing:0">${docNo(o)} · ${PO_STATUS[o.status]}</div></th>`)}</tr></thead>
      <tbody>${d.lines.map((l) => html`<tr><td><b>${l.description}</b><div class="secondary-text">Perkiraan ${money(l.estimated_price)}</div></td><td class="num">${fmt.qty(l.quantity)} ${l.uom_name}</td>
        ${offers.map((o) => { const p = o.prices[l.id]; const best = d.best_per_line[l.id] === o.id; return html`<td class="num" style="${best ? 'background:var(--green-bg)' : ''}">${p ? html`<b style="${best ? 'color:var(--green)' : ''}">${money(p.unit_price)}</b><div class="secondary-text">${p.discount_percent ? `disk ${fmt.number(p.discount_percent, 2)}% · ` : ''}${money(p.amount)}</div>` : html`<span class="subtle">—</span>`}</td>`; })}</tr>`)}</tbody>
      <tfoot><tr><td>Total (sebelum pajak)</td><td></td>${offers.map((o) => html`<td class="num" style="${d.cheapest_order_id === o.id ? 'color:var(--green)' : ''}">${money(o.amount_untaxed, o.currency)}</td>`)}</tr>
        <tr><td>Total + pajak</td><td></td>${offers.map((o) => html`<td class="num">${money(o.amount_total, o.currency)}</td>`)}</tr>
        <tr><td>Tanggal diharapkan</td><td></td>${offers.map((o) => html`<td class="num">${fmt.date(o.expected_date)}</td>`)}</tr>
        <tr><td></td><td></td>${offers.map((o) => html`<td class="num">${['draft', 'sent'].includes(o.status) && can(M, 'update') ? html`<button class="btn sm primary" data-choose="${o.id}">Pilih penawaran ini</button>` : poBadge(o.status)}</td>`)}</tr></tfoot></table></div></div>`
      : html`<div class="card">${emptyState({ icon: 'bars', title: 'Belum ada penawaran', text: 'Buat RFQ dari permintaan yang sudah disetujui.' })}</div>`}</div>`);
  el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-choose]'); if (!b) return;
    const o = offers.find((x) => x.id === b.dataset.choose);
    if (!(await confirmDialog({ title: `Pilih ${o.supplier_name}?`, message: `${docNo(o)} akan dikonfirmasi menjadi Purchase Order (${money(o.amount_total, o.currency)}). Penawaran lain ditutup.`, confirmLabel: 'Konfirmasi PO' }))) return;
    busy(b, async () => { const r = await api(`/api/procurement/orders/${o.id}/actions/confirm`, { method: 'POST', body: {} }); toast(r.data.status === 'pending_approval' ? 'Menunggu persetujuan PO' : `${r.data.po_number} dikonfirmasi`); navigate(`/procurement/orders/${o.id}`); });
  });
}

// ------------------------------------------------------------------ orders
export function orders(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'RFQ & Purchase Order' }), title: 'RFQ & Purchase Order', description: 'Permintaan penawaran ke supplier dan pesanan pembelian.',
    actions: can(M, 'create') ? html`<a class="btn primary" href="/procurement/orders/new">${icon('plus', 'sm')} RFQ baru</a>` : '' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, supplier, no. penawaran…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: '', options: [{ value: '', label: 'Semua' }, { value: 'rfq', label: 'RFQ' }, { value: 'pending_approval', label: 'Persetujuan' }, { value: 'purchase', label: 'PO aktif' }, { value: 'to_receive', label: 'Menunggu barang' }, { value: 'to_bill', label: 'Perlu ditagih' }, { value: 'done', label: 'Selesai' }] }],
    columns: [
      { label: 'Nomor', sort: 'number', render: (o) => html`<span class="primary-text">${docNo(o)}</span><div class="secondary-text">${o.po_number ? o.rfq_number : o.requisition_number || ''}${o.revision ? ` · rev ${o.revision}` : ''}</div>` },
      { label: 'Supplier', sort: 'supplier_name', render: (o) => o.supplier_name },
      { label: 'Diharapkan', sort: 'expected_date', render: (o) => html`<span class="nowrap">${fmt.date(o.expected_date)}</span>` },
      { label: 'Status', render: (o) => poBadge(o.status) },
      { label: 'Penerimaan', render: (o) => (['purchase', 'done'].includes(o.status) ? badge(RECEIPT[o.receipt_status], { pending: 'amber', partial: 'violet', received: 'green' }[o.receipt_status]) : '—') },
      { label: 'Penagihan', render: (o) => (['purchase', 'done'].includes(o.status) ? badge(BILLING[o.bill_status], { to_bill: '', partial: 'violet', billed: 'green' }[o.bill_status]) : '—') },
      { label: 'Total', sort: 'amount_total', align: 'num', render: (o) => html`<b>${money(o.amount_total, o.currency)}</b>` },
    ],
    fetch: (p, signal) => api('/api/procurement/orders' + qs(p), { signal }),
    rowLink: (o) => `/procurement/orders/${o.id}`,
    empty: { icon: 'truck', title: 'Belum ada RFQ / Purchase Order', text: 'Buat RFQ langsung atau dari Purchase Requisition yang disetujui.' },
  });
}

const supplierLookup = { fetch: lookupFetcher('/api/procurement/suppliers?limit=20', (s) => ({ id: s.id, label: s.name, hint: `${s.code} · termin ${s.payment_term_days} hari`, raw: s })) };

async function orderEditor(el, existing = null) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const [taxes, settings] = await Promise.all([api('/api/procurement/lookup/taxes'), api('/api/procurement/settings')]);
  const T = taxes.data;
  const st = { lines: existing ? existing.lines.map((l) => ({ id: l.id, product_id: l.product_id || '', label: l.description, description: l.description, quantity: Number(l.quantity), uom_name: l.uom_name, unit_price: Number(l.unit_price), discount_percent: Number(l.discount_percent), tax_id: l.tax_id || '' })) : [{ product_id: '', label: '', description: '', quantity: 1, uom_name: '', unit_price: 0, discount_percent: 0, tax_id: '' }] };
  const cur = settings.data.currency;
  if (!existing && query().supplier_id) {
    try { const sp = (await api(`/api/procurement/suppliers/${query().supplier_id}`)).data; existing = null; st.presetSupplier = { id: sp.id, name: sp.name }; } catch { /* ignore */ }
  }
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'RFQ & Purchase Order', href: '/procurement/orders' }, { label: existing ? docNo(existing) : 'Baru' }), title: existing ? `Ubah ${docNo(existing)}` : 'RFQ baru', description: 'Isi harga sesuai penawaran supplier. Pajak dan total dihitung ulang oleh server.',
    actions: html`<a class="btn" href="${existing ? `/procurement/orders/${existing.id}` : '/procurement/orders'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="card" style="margin-bottom:16px"><div class="card-body"><div class="form-grid">
      <div class="field"><label>Supplier<span class="req">*</span></label><div class="lookup" data-lookup="supplier"><input type="hidden" name="supplier_id" value="${existing?.supplier_id || st.presetSupplier?.id || ''}"><input class="input" data-lookup-input placeholder="Cari supplier…" value="${existing?.supplier_name || st.presetSupplier?.name || ''}"></div><span class="help"><a href="/procurement/suppliers?new=1" target="_blank">Tambah supplier</a></span></div>
      <div class="field"><label>No. penawaran supplier</label><input class="input" name="supplier_reference" maxlength="120" value="${existing?.supplier_reference || ''}"></div>
      <div class="field"><label>Tanggal</label><input class="input" type="date" name="order_date" value="${existing?.order_date || today()}"></div>
      <div class="field"><label>Tanggal barang diharapkan</label><input class="input" type="date" name="expected_date" value="${existing?.expected_date || ''}"></div>
    </div></div></div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><div><h3>Barang / jasa</h3></div><button class="btn sm" data-add>${icon('plus', 'sm')} Tambah baris</button></div>
      <div class="table-wrap"><table class="data lines-table"><thead><tr><th class="col-desc">Produk / deskripsi</th><th class="num col-num">Qty</th><th style="width:90px">Satuan</th><th class="num col-num">Harga</th><th class="num" style="width:84px">Disk %</th><th class="col-tax">Pajak</th><th class="num" style="width:140px">Subtotal</th><th class="col-x"></th></tr></thead><tbody data-lines></tbody></table></div>
      <dl class="totals" data-totals></dl></div>
    <div class="grid g-2"><div class="card"><div class="card-body"><div class="field"><label>Catatan untuk supplier</label><textarea class="input" name="notes">${existing?.notes || ''}</textarea></div></div></div>
      <div class="card"><div class="card-body"><div class="field"><label>Syarat & ketentuan</label><textarea class="input" name="terms">${existing?.terms ?? settings.data.default_terms ?? ''}</textarea></div></div></div></div>
    ${Number(settings.data.po_approval_threshold) ? html`<div class="callout" style="margin-top:16px">${icon('shield', 'sm')} PO ≥ ${money(settings.data.po_approval_threshold, cur)} memerlukan persetujuan sebelum dikonfirmasi.</div>` : ''}</div>`);
  const body = $('[data-lines]', el);
  const calc = (l) => { const g = (Number(l.quantity) || 0) * (Number(l.unit_price) || 0); const d2 = g * (Number(l.discount_percent) || 0) / 100; const u = Math.round((g - d2) * 100) / 100; const r = Number(T.find((t) => t.id === l.tax_id)?.rate || 0); return { u, t: Math.round(u * r) / 100, d: d2 }; };
  const totals = () => { const t = st.lines.reduce((a, l) => { const c = calc(l); a.u += c.u; a.t += c.t; a.d += c.d; return a; }, { u: 0, t: 0, d: 0 }); render($('[data-totals]', el), html`${t.d ? html`<dt>Diskon</dt><dd>− ${money(t.d, cur)}</dd>` : ''}<dt>DPP</dt><dd>${money(t.u, cur)}</dd><dt>Pajak</dt><dd>${money(t.t, cur)}</dd><dt class="grand">Total</dt><dd class="grand">${money(t.u + t.t, cur)}</dd>`); };
  const paint = () => {
    render(body, st.lines.map((l, i) => html`<tr data-i="${i}"><td class="col-desc"><div class="lookup" data-lookup="p${i}"><input type="hidden" value="${l.product_id}"><input class="input sm" data-lookup-input placeholder="Cari produk / SKU…" value="${l.product_id ? l.label : ''}"></div><input class="input sm" style="margin-top:4px" data-f="description" placeholder="Deskripsi" value="${l.description}"></td>
      <td><input class="input sm num" type="number" min="0" step="any" data-f="quantity" value="${l.quantity}"></td><td><input class="input sm" data-f="uom_name" value="${l.uom_name}"></td>
      <td><input class="input sm num" type="number" min="0" step="any" data-f="unit_price" value="${l.unit_price}"></td><td><input class="input sm num" type="number" min="0" max="100" step="any" data-f="discount_percent" value="${l.discount_percent}"></td>
      <td><select class="input sm" data-f="tax_id"><option value="">Tanpa pajak</option>${T.map((t) => html`<option value="${t.id}" ${t.id === l.tax_id ? raw('selected') : ''}>${t.name}</option>`)}</select></td>
      <td class="num" data-sub>${money(calc(l).u, cur)}</td><td><button class="btn ghost sm icon" data-rm="${i}" aria-label="Hapus">${icon('trash', 'sm')}</button></td></tr>`));
    st.lines.forEach((l, i) => attachLookup($(`[data-lookup="p${i}"]`, body), { lookup: productLookup, onSelect: (it) => { if (!it) { l.product_id = ''; return; } Object.assign(l, { product_id: it.id, label: it.label, description: it.raw.name, uom_name: it.raw.uom_name, unit_price: Number(it.raw.cost_price) || 0, tax_id: it.raw.tax_id || '' }); paint(); } }));
    totals();
  };
  paint();
  attachLookup($('[data-lookup=supplier]', el), { lookup: supplierLookup });
  body.addEventListener('input', (e) => { const tr = e.target.closest('[data-i]'); const f = e.target.dataset.f; if (!tr || !f) return; const l = st.lines[Number(tr.dataset.i)]; l[f] = ['quantity', 'unit_price', 'discount_percent'].includes(f) ? Number(e.target.value) : e.target.value; $('[data-sub]', tr).textContent = money(calc(l).u, cur); totals(); });
  body.addEventListener('change', (e) => { if (e.target.dataset.f === 'tax_id') { st.lines[Number(e.target.closest('[data-i]').dataset.i)].tax_id = e.target.value; totals(); } });
  el.addEventListener('click', (e) => { if (e.target.closest('[data-add]')) { st.lines.push({ product_id: '', label: '', description: '', quantity: 1, uom_name: '', unit_price: 0, discount_percent: 0, tax_id: '' }); paint(); } const rm = e.target.closest('[data-rm]'); if (rm && st.lines.length > 1) { st.lines.splice(Number(rm.dataset.rm), 1); paint(); } });
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const v = (n) => $(`[name=${n}]`, el).value.trim();
    if (!v('supplier_id')) { errBox(el, 'Pilih supplier.'); return; }
    const lines = st.lines.filter((l) => l.product_id || l.description).map((l) => ({ id: l.id, product_id: l.product_id || undefined, description: l.description, quantity: l.quantity, uom_name: l.uom_name, unit_price: l.unit_price, discount_percent: l.discount_percent, tax_id: l.tax_id || null }));
    if (!lines.length) { errBox(el, 'Isi minimal satu baris.'); return; }
    const b2 = { supplier_id: v('supplier_id'), supplier_reference: v('supplier_reference'), order_date: v('order_date') || undefined, expected_date: v('expected_date') || undefined, notes: v('notes'), terms: v('terms'), lines };
    try { const r = existing ? await api(`/api/procurement/orders/${existing.id}`, { method: 'PUT', body: b2 }) : await api('/api/procurement/orders', { method: 'POST', body: b2 }); toast(existing ? 'Disimpan' : `${r.data.number} dibuat`); navigate(`/procurement/orders/${existing ? existing.id : r.data.id}`, { replace: true }); }
    catch (ex) { errBox(el, ex.message); }
  }));
}
export const newOrder = (el) => orderEditor(el);
export async function editOrder(el, id) { const d = (await api(`/api/procurement/orders/${id}`)).data; if (!['draft', 'sent'].includes(d.status)) { navigate(`/procurement/orders/${id}`, { replace: true }); return; } orderEditor(el, d); }

function totalsBlock(d) {
  return html`<dl class="totals">${Number(d.amount_discount) ? html`<dt>Diskon</dt><dd>− ${money(d.amount_discount, d.currency)}</dd>` : ''}<dt>DPP</dt><dd>${money(d.amount_untaxed, d.currency)}</dd><dt>Pajak</dt><dd>${money(d.amount_tax, d.currency)}</dd><dt class="grand">Total</dt><dd class="grand">${money(d.amount_total, d.currency)}</dd></dl>`;
}

export async function order(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/procurement/orders/${id}`)).data; } catch (e) { render(el, html`<div class="page">${errorState(e.message, false)}</div>`); return; }
  const upd = can(M, 'update');
  const isPO = ['purchase', 'done'].includes(d.status);
  const manualReceive = d.status === 'purchase' && d.lines.some((l) => l.qty_to_receive > 0 && !l.received_by_inventory);
  const toBill = isPO && d.lines.some((l) => l.qty_to_bill > 0);
  const A = [];
  if (['draft', 'sent'].includes(d.status) && upd) A.push(html`<a class="btn" href="/procurement/orders/${id}/edit">${icon('edit', 'sm')} Ubah</a>${d.status === 'draft' ? html`<button class="btn" data-a="send">${icon('send', 'sm')} Tandai terkirim</button>` : ''}<button class="btn primary" data-a="confirm">${icon('checkCircle', 'sm')} Konfirmasi PO</button>`);
  if (d.status === 'pending_approval' && can(M, 'approve') && actionAllowed('procurement.orders.approve')) A.push(html`<button class="btn" data-a="reject_approval">Kembalikan</button><button class="btn primary" data-a="approve">${icon('check', 'sm')} Setujui PO</button>`);
  if (manualReceive && upd) A.push(html`<button class="btn" data-receive>${icon('check', 'sm')} Terima jasa${d.inventory_enabled ? '' : ' / barang'}</button>`);
  if (toBill && can(M, 'create')) A.push(html`<button class="btn primary" data-a="create_bill">${icon('receipt', 'sm')} Buat tagihan</button>`);
  A.push(html`<a class="btn" href="/procurement/orders/${id}/print" target="_blank">${icon('printer', 'sm')} Cetak</a>`);
  const more = [];
  if (d.status === 'purchase' && upd) more.push(['revise', 'Revisi PO', 'edit']);
  if (['draft', 'sent', 'pending_approval', 'purchase'].includes(d.status) && upd && actionAllowed('procurement.orders.cancel')) more.push(['cancel', 'Batalkan', 'xCircle']);
  if (d.status === 'cancelled' && upd) more.push(['reset_to_draft', 'Kembali ke draft', 'restore']);
  const flow = ['draft', 'sent', ...(d.approval_required ? ['pending_approval'] : []), 'purchase', 'done'];
  const labels = { draft: 'RFQ', sent: 'Terkirim', pending_approval: 'Persetujuan', purchase: 'PO', done: 'Selesai' };
  const idx = flow.indexOf(d.status);
  render(el, html`<div class="page">
    ${pageHeader({ crumbs: crumbs({ label: 'RFQ & Purchase Order', href: '/procurement/orders' }, { label: docNo(d) }), title: docNo(d), description: `${d.supplier_name} · ${money(d.amount_total, d.currency)}${d.revision ? ` · revisi ${d.revision}` : ''}`, actions: html`${A}${more.length ? html`<button class="btn icon" data-more aria-label="Aksi lain">${icon('more')}</button>` : ''}` })}
    ${d.status_reason && ['draft', 'cancelled'].includes(d.status) ? html`<div class="callout ${d.status === 'cancelled' ? 'red' : 'amber'}" style="margin-bottom:14px">${icon('info', 'sm')} ${d.status_reason}</div>` : ''}
    ${d.status === 'purchase' && d.inventory_enabled && d.lines.some((l) => l.received_by_inventory && l.qty_to_receive > 0) ? html`<div class="callout" style="margin-bottom:14px">${icon('truck', 'sm')} Barang stok diterima lewat Penerimaan di modul Inventory${canUse('inventory') ? html` · <a href="/inventory/receipts?q=${encodeURIComponent(d.po_number || '')}&status=">lihat penerimaan</a>` : ''}.</div>` : ''}
    <div class="grid g-main"><div class="stack"><div class="card">
      <div class="doc-bar">${d.status === 'cancelled' ? poBadge('cancelled') : html`<div class="steps">${flow.map((s, i) => html`<span class="step ${i < idx ? 'done' : i === idx ? 'current' : ''}">${labels[s]}</span>`)}</div>`}
        <div class="row">${isPO ? html`${badge(RECEIPT[d.receipt_status], { pending: 'amber', partial: 'violet', received: 'green' }[d.receipt_status])}${badge(BILLING[d.bill_status], { partial: 'violet', billed: 'green' }[d.bill_status] || '')}` : ''}</div></div>
      <div class="card-body"><div class="doc-meta"><dl class="kv"><dt>Supplier</dt><dd><a href="/procurement/suppliers/${d.supplier_id}">${d.supplier_name}</a></dd>${d.supplier_email ? html`<dt>Email</dt><dd>${d.supplier_email}</dd>` : ''}${d.supplier_reference ? html`<dt>No. penawaran</dt><dd>${d.supplier_reference}</dd>` : ''}${d.requisition_id ? html`<dt>Permintaan</dt><dd><a href="/procurement/requisitions/${d.requisition_id}">${d.requisition_number}</a></dd>` : ''}</dl>
        <dl class="kv"><dt>Tanggal</dt><dd>${fmt.date(d.order_date)}</dd><dt>Diharapkan</dt><dd style="${d.status === 'purchase' && d.expected_date && d.expected_date < today() && d.receipt_status !== 'received' ? 'color:var(--red)' : ''}">${fmt.date(d.expected_date)}</dd><dt>Termin</dt><dd>${d.payment_term_days} hari</dd><dt>Pembeli</dt><dd>${d.buyer_name || '—'}</dd>${d.approved_at ? html`<dt>Disetujui</dt><dd>${d.approved_by_name} · ${fmt.date(d.approved_at)}</dd>` : ''}${d.po_number ? html`<dt>No. RFQ</dt><dd>${d.rfq_number}</dd>` : ''}</dl></div></div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Barang / jasa</th><th class="num">Qty</th>${isPO ? html`<th class="num">Diterima</th><th class="num">Ditagih</th>` : ''}<th class="num">Harga</th><th class="num">Disk.</th><th>Pajak</th><th class="num">Subtotal</th></tr></thead>
        <tbody>${d.lines.map((l) => html`<tr><td><b>${l.description}</b><div class="secondary-text">${l.product_type === 'service' ? 'Jasa' : 'Barang'}${l.received_by_inventory ? ' · via Inventory' : ''}</div></td><td class="num nowrap">${fmt.qty(l.quantity)} ${l.uom_name}</td>
          ${isPO ? html`<td class="num">${fmt.qty(l.qty_received)}</td><td class="num">${fmt.qty(l.qty_billed)}</td>` : ''}<td class="num">${money(l.unit_price, d.currency)}</td><td class="num">${Number(l.discount_percent) ? fmt.number(l.discount_percent, 2) + '%' : '—'}</td><td>${l.tax_name || '—'}</td><td class="num"><b>${money(l.amount_untaxed, d.currency)}</b></td></tr>`)}</tbody></table></div>
      ${totalsBlock(d)}</div>
      ${isPO ? html`<div class="card"><div class="card-head"><h3>Penerimaan</h3></div><div class="card-body flush">${d.receipts.length ? html`<div class="table-wrap"><table class="data"><tbody>${d.receipts.map((r) => html`<tr><td class="nowrap">${fmt.datetime(r.received_at)}</td><td>${r.description}</td><td>${r.source === 'inventory' ? html`${r.reference}${canUse('inventory') && r.inventory_operation_id ? html` · <a href="/inventory/operations/${r.inventory_operation_id}">buka</a>` : ''}` : r.source === 'service' ? 'Konfirmasi jasa' : 'Manual'}</td><td class="num"><b>${fmt.qty(r.quantity)}</b></td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada penerimaan.</p>`}</div></div>
      <div class="card"><div class="card-head"><h3>Tagihan supplier</h3></div><div class="card-body flush">${d.bills.length ? html`<div class="table-wrap"><table class="data"><tbody>${d.bills.map((b) => html`<tr class="clickable" data-href="/procurement/bills/${b.id}"><td><b>${b.number || 'Draft'}</b><div class="secondary-text">${b.move_type === 'debit_note' ? 'Debit note' : b.supplier_invoice_number || ''}</div></td><td>${fmt.date(b.bill_date)}</td><td>${b.status === 'posted' ? badge(PAY[b.payment_state], { paid: 'green', partial: 'violet', not_paid: 'amber' }[b.payment_state] || '') : badge(b.status === 'draft' ? 'Draft' : 'Dibatalkan')}</td><td class="num">${money(b.amount_total, d.currency)}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada tagihan. Tagihan dibuat dari qty yang sudah diterima.</p>`}</div></div>` : ''}
    </div><div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(d.events)}</div></div></div></div>`);
  rowLinks(el);
  const reload = () => order(el, id);
  const run = async (a, btn) => {
    let body = {};
    if (['reject_approval', 'cancel', 'revise'].includes(a)) {
      const t = { reject_approval: 'Kembalikan untuk perbaikan', cancel: 'Batalkan dokumen', revise: 'Revisi Purchase Order' }[a];
      const ok = await confirmDialog({ title: t, message: a === 'revise' ? 'PO kembali ke draft (revisi baru). Penerimaan di Inventory yang masih terbuka dibatalkan dan dibuat ulang saat PO dikonfirmasi lagi.' : 'Alasan dicatat di riwayat dokumen.', reason: true, danger: a === 'cancel', confirmLabel: t });
      if (!ok) return; body = { reason: ok.reason };
    }
    await busy(btn, async () => {
      const r = await api(`/api/procurement/orders/${id}/actions/${a}`, { method: 'POST', body });
      if (a === 'create_bill') { toast('Tagihan draft dibuat'); navigate(`/procurement/bills/${r.data.bill_id}`); return; }
      toast({ send: 'Ditandai terkirim', confirm: r.data.status === 'pending_approval' ? 'Menunggu persetujuan' : `${r.data.po_number} dikonfirmasi`, approve: `${r.data.po_number} disetujui`, reject_approval: 'Dikembalikan ke draft', cancel: 'Dibatalkan', revise: 'PO kembali ke draft untuk direvisi', reset_to_draft: 'Kembali ke draft' }[a]);
      reload();
    });
  };
  el.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', () => run(b.dataset.a, b)));
  $('[data-more]', el)?.addEventListener('click', async (e) => { const { openMenu } = await import('../core.js'); openMenu(e.currentTarget, more.map(([a, label, ic]) => ({ label, icon: ic, action: () => run(a) }))); });
  $('[data-receive]', el)?.addEventListener('click', () => {
    const lines = d.lines.filter((l) => l.qty_to_receive > 0 && !l.received_by_inventory);
    const m = openModal({ title: 'Catat penerimaan', wide: true, body: html`<div class="field" style="margin-bottom:12px"><label>Referensi (BAST / surat jalan)</label><input class="input" name="reference" maxlength="120"></div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Barang / jasa</th><th class="num">Dipesan</th><th class="num">Sisa</th><th class="num" style="width:140px">Diterima</th></tr></thead><tbody>${lines.map((l) => html`<tr><td>${l.description}</td><td class="num">${fmt.qty(l.quantity)}</td><td class="num">${fmt.qty(l.qty_to_receive)}</td><td><input class="input sm num" type="number" min="0" step="any" data-line="${l.id}" value="${l.qty_to_receive}"></td></tr>`)}</tbody></table></div><div class="callout red hidden" data-err style="margin-top:12px"></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan penerimaan</button>` });
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      try { await api(`/api/procurement/orders/${id}/actions/receive`, { method: 'POST', body: { reference: $('[name=reference]', m.el).value, lines: $$('[data-line]', m.el).map((i) => ({ order_line_id: i.dataset.line, quantity: Number(i.value) || 0 })) } }); toast('Penerimaan dicatat'); m.close(); reload(); }
      catch (err) { const b = $('[data-err]', m.el); b.textContent = err.message; b.classList.remove('hidden'); }
    }));
  });
}

// ------------------------------------------------------------------- bills
export function bills(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Tagihan Supplier' }), title: 'Tagihan Supplier', description: 'Invoice dari supplier yang dicocokkan dengan PO dan barang/jasa yang diterima.' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, supplier, no. invoice supplier, PO…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: '', options: [{ value: '', label: 'Semua' }, { value: 'draft', label: 'Draft' }, { value: 'unpaid', label: 'Belum lunas' }, { value: 'overdue', label: 'Jatuh tempo' }, { value: 'paid', label: 'Lunas' }] }],
    columns: [
      { label: 'Nomor', render: (b) => html`<span class="primary-text">${b.number || 'Draft'}</span><div class="secondary-text">${b.move_type === 'debit_note' ? 'Debit note' : b.po_number || ''}</div>` },
      { label: 'Supplier', render: (b) => html`${b.supplier_name}<div class="secondary-text">${b.supplier_invoice_number || ''}</div>` },
      { label: 'Tanggal', sort: 'bill_date', render: (b) => html`<span class="nowrap">${fmt.date(b.bill_date)}</span>` },
      { label: 'Jatuh tempo', sort: 'due_date', render: (b) => html`<span class="nowrap" style="${b.overdue ? 'color:var(--red);font-weight:650' : ''}">${fmt.date(b.due_date)}</span>` },
      { label: 'Status', render: (b) => (b.status === 'posted' ? badge(b.overdue ? 'Jatuh tempo' : PAY[b.payment_state], b.overdue ? 'amber' : { paid: 'green', partial: 'violet', not_paid: 'amber' }[b.payment_state] || '') : badge(b.status === 'draft' ? 'Draft' : 'Dibatalkan')) },
      { label: 'Total', sort: 'amount_total', align: 'num', render: (b) => money(b.amount_total, b.currency) },
      { label: 'Sisa', sort: 'amount_residual', align: 'num', render: (b) => html`<b>${b.status === 'posted' ? money(b.amount_residual, b.currency) : '—'}</b>` },
    ],
    fetch: (p, signal) => api('/api/procurement/bills' + qs(p), { signal }),
    rowLink: (b) => `/procurement/bills/${b.id}`,
    empty: { icon: 'receipt', title: 'Belum ada tagihan supplier', text: 'Tagihan dibuat dari Purchase Order setelah barang/jasa diterima.' },
  });
}

export async function bill(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/procurement/bills/${id}`)).data; } catch (e) { render(el, html`<div class="page">${errorState(e.message, false)}</div>`); return; }
  const isDN = d.move_type === 'debit_note';
  const upd = can(M, 'update');
  const A = [];
  if (d.status === 'draft' && upd) A.push(html`<button class="btn" data-cancel>Batalkan draft</button>${actionAllowed('procurement.bills.post') ? html`<button class="btn primary" data-post>${icon('check', 'sm')} Posting tagihan</button>` : ''}`);
  if (d.status === 'posted' && !isDN && ['not_paid', 'partial'].includes(d.payment_state) && upd && actionAllowed('procurement.payments.register')) A.push(html`<button class="btn primary" data-pay>${icon('money', 'sm')} Catat pembayaran</button>`);
  if (d.status === 'posted' && !isDN && d.payment_state === 'not_paid' && can(M, 'approve') && actionAllowed('procurement.bills.reverse')) A.push(html`<button class="btn ghost" data-reverse>${icon('restore', 'sm')} Debit note</button>`);
  render(el, html`<div class="page">
    ${pageHeader({ crumbs: crumbs({ label: 'Tagihan Supplier', href: '/procurement/bills' }, { label: d.number || 'Draft' }), title: d.number || 'Tagihan draft', description: `${d.supplier_name} · ${money(d.amount_total, d.currency)}`, actions: html`${A}` })}
    ${d.status === 'draft' ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Cocokkan dengan invoice fisik supplier dan isi nomornya sebelum diposting. Tagihan posted tidak dapat diubah; koreksi dengan debit note.</div>` : ''}
    ${d.payment_state === 'reversed' && d.debit_note ? html`<div class="callout amber" style="margin-bottom:14px">${icon('restore', 'sm')} Dibalik dengan <a href="/procurement/bills/${d.debit_note.id}">${d.debit_note.number}</a>: ${d.status_reason}</div>` : ''}
    ${isDN ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Debit note untuk <a href="/procurement/bills/${d.reversed_bill_id}">${d.reversed_bill_number}</a>: ${d.status_reason}</div>` : ''}
    <div class="grid g-main"><div class="stack"><div class="card">
      <div class="doc-bar"><div class="row">${d.status === 'posted' ? badge(d.overdue ? 'Jatuh tempo' : PAY[d.payment_state], d.overdue ? 'amber' : { paid: 'green', partial: 'violet', not_paid: 'amber' }[d.payment_state] || '') : badge(d.status === 'draft' ? 'Draft' : 'Dibatalkan')}<span class="badge plain">${isDN ? 'Debit note' : 'Tagihan'}</span></div>${d.order_id ? html`<a class="small" href="/procurement/orders/${d.order_id}">Dari ${d.po_number}</a>` : ''}</div>
      <div class="card-body">${d.status === 'draft' && upd ? html`<form data-form class="form-grid">
          <div class="field"><label>No. invoice supplier<span class="req">*</span></label><input class="input" name="supplier_invoice_number" maxlength="120" value="${d.supplier_invoice_number}"></div>
          <div class="field"><label>Tanggal tagihan</label><input class="input" type="date" name="bill_date" value="${d.bill_date}"></div>
          <div class="field"><label>Jatuh tempo</label><input class="input" type="date" name="due_date" value="${d.due_date}"></div>
          <div class="field"><label>&nbsp;</label><button class="btn">Simpan</button></div></form>`
        : html`<div class="doc-meta"><dl class="kv"><dt>Supplier</dt><dd><a href="/procurement/suppliers/${d.supplier_id}">${d.supplier_name}</a></dd><dt>No. invoice supplier</dt><dd>${d.supplier_invoice_number || '—'}</dd></dl>
          <dl class="kv"><dt>Tanggal</dt><dd>${fmt.date(d.bill_date)}</dd><dt>Jatuh tempo</dt><dd style="${d.overdue ? 'color:var(--red)' : ''}">${fmt.date(d.due_date)}</dd>${d.posted_at ? html`<dt>Diposting</dt><dd>${d.posted_by_name || ''} · ${fmt.date(d.posted_at)}</dd>` : ''}</dl></div>`}</div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Barang / jasa</th><th class="num">Qty</th><th class="num">Harga</th><th>Pajak</th><th class="num">Subtotal</th></tr></thead><tbody>${d.lines.map((l) => html`<tr><td><b>${l.description}</b></td><td class="num">${fmt.qty(l.quantity)} ${l.uom_name}</td><td class="num">${money(l.unit_price, d.currency)}</td><td>${l.tax_name || '—'}</td><td class="num"><b>${money(l.amount_untaxed, d.currency)}</b></td></tr>`)}</tbody></table></div>
      ${totalsBlock(d)}${d.status === 'posted' && !isDN ? html`<dl class="totals" style="padding-top:0"><dt>Dibayar</dt><dd>${money(d.amount_paid, d.currency)}</dd><dt class="grand">Sisa</dt><dd class="grand" style="color:${Number(d.amount_residual) ? 'var(--amber)' : 'var(--green)'}">${money(d.amount_residual, d.currency)}</dd></dl>` : ''}</div>
      ${!isDN && d.status === 'posted' ? html`<div class="card"><div class="card-head"><h3>Pembayaran</h3></div><div class="card-body flush">${d.payments.length ? html`<div class="table-wrap"><table class="data"><tbody>${d.payments.map((p) => html`<tr><td><b>${p.number}</b><div class="secondary-text">${p.reference || ''}</div></td><td>${fmt.date(p.payment_date)}</td><td>${METHODS[p.method]}</td><td>${badge(p.status === 'posted' ? 'Tercatat' : 'Dibatalkan', p.status === 'posted' ? 'green' : '')}</td><td class="num">${money(p.amount, d.currency)}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada pembayaran.</p>`}</div></div>` : ''}
    </div><div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(d.events)}</div></div></div></div>`);
  const reload = () => bill(el, id);
  $('[data-form]', el)?.addEventListener('submit', async (e) => { e.preventDefault(); const f = e.currentTarget; try { await api(`/api/procurement/bills/${id}`, { method: 'PUT', body: { supplier_invoice_number: f.supplier_invoice_number.value, bill_date: f.bill_date.value, due_date: f.due_date.value, notes: d.notes } }); toast('Disimpan'); reload(); } catch (err) { toastError(err); } });
  $('[data-post]', el)?.addEventListener('click', async (e) => {
    const b = e.currentTarget; const f = $('[data-form]', el);
    try { await api(`/api/procurement/bills/${id}`, { method: 'PUT', body: { supplier_invoice_number: f.supplier_invoice_number.value, bill_date: f.bill_date.value, due_date: f.due_date.value, notes: d.notes } }); } catch (err) { toastError(err); return; }
    if (!(await confirmDialog({ title: 'Posting tagihan?', message: `Tagihan ${money(d.amount_total, d.currency)} menjadi hutang ke ${d.supplier_name} dan tidak dapat diubah lagi.`, confirmLabel: 'Posting' }))) return;
    busy(b, async () => { const r = await api(`/api/procurement/bills/${id}/actions/post`, { method: 'POST', body: {} }); toast(`${r.data.number} diposting`); reload(); });
  });
  $('[data-cancel]', el)?.addEventListener('click', async () => { if (await confirmDialog({ title: 'Batalkan tagihan draft?', message: 'Qty diterima kembali dapat ditagihkan.', danger: true, confirmLabel: 'Batalkan' })) { await api(`/api/procurement/bills/${id}/actions/cancel`, { method: 'POST', body: {} }).catch(toastError); reload(); } });
  $('[data-reverse]', el)?.addEventListener('click', async () => { const ok = await confirmDialog({ title: 'Buat debit note', message: `Tagihan ${d.number} dibalik penuh.`, reason: true, reasonLabel: 'Alasan koreksi', danger: true, confirmLabel: 'Buat debit note' }); if (ok) { try { const r = await api(`/api/procurement/bills/${id}/actions/reverse`, { method: 'POST', body: { reason: ok.reason } }); navigate(`/procurement/bills/${r.data.debit_note_id}`); } catch (err) { toastError(err); } } });
  $('[data-pay]', el)?.addEventListener('click', () => {
    const m = openModal({ title: `Bayar ${d.number}`, body: html`<div class="form-grid"><div class="field"><label>Jumlah</label><input class="input num" type="number" min="0" step="any" name="amount" value="${Number(d.amount_residual)}"><span class="help">Sisa ${money(d.amount_residual, d.currency)}</span></div>
      <div class="field"><label>Tanggal bayar</label><input class="input" type="date" name="payment_date" value="${today()}"></div><div class="field"><label>Metode</label><select class="input" name="method">${Object.entries(METHODS).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select></div>
      <div class="field"><label>Referensi</label><input class="input" name="reference" maxlength="120"></div></div><div class="callout red hidden" data-err style="margin-top:12px"></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan pembayaran</button>` });
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      try { await api(`/api/procurement/bills/${id}/actions/register_payment`, { method: 'POST', body: { amount: Number($('[name=amount]', m.el).value), payment_date: $('[name=payment_date]', m.el).value, method: $('[name=method]', m.el).value, reference: $('[name=reference]', m.el).value } }); toast('Pembayaran dicatat'); m.close(); reload(); }
      catch (err) { const b = $('[data-err]', m.el); b.textContent = err.message; b.classList.remove('hidden'); }
    }));
  });
}

export function payments(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Pembayaran' }), title: 'Pembayaran Supplier', description: 'Pembayaran yang dicatat pada tagihan supplier.' })}<div data-table></div></div>`);
  const t = new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, supplier, tagihan, referensi…',
    columns: [
      { label: 'Nomor', render: (p) => html`<span class="primary-text">${p.number}</span>` }, { label: 'Tanggal', render: (p) => fmt.date(p.payment_date) },
      { label: 'Supplier', render: (p) => p.supplier_name }, { label: 'Tagihan', render: (p) => html`<a href="/procurement/bills/${p.bill_id}">${p.bill_number}</a>` },
      { label: 'Metode', render: (p) => html`${METHODS[p.method]}<div class="secondary-text">${p.reference || ''}</div>` },
      { label: 'Status', render: (p) => badge(p.status === 'posted' ? 'Tercatat' : 'Dibatalkan', p.status === 'posted' ? 'green' : '') },
      { label: 'Jumlah', align: 'num', render: (p) => html`<b>${money(p.amount, p.currency)}</b>` },
      { label: '', render: (p) => (p.status === 'posted' && can(M, 'approve') && actionAllowed('procurement.payments.cancel') ? html`<button class="btn sm ghost" data-cancel-pay="${p.id}" title="Batalkan">${icon('xCircle', 'sm')}</button>` : '') },
    ],
    fetch: (p, signal) => api('/api/procurement/payments' + qs(p), { signal }),
    empty: { icon: 'money', title: 'Belum ada pembayaran supplier' },
  });
  el.addEventListener('click', async (e) => { const b = e.target.closest('[data-cancel-pay]'); if (!b) return; const ok = await confirmDialog({ title: 'Batalkan pembayaran?', message: 'Sisa tagihan dikembalikan.', reason: true, danger: true, confirmLabel: 'Batalkan' }); if (ok) { try { await api(`/api/procurement/payments/${b.dataset.cancelPay}/cancel`, { method: 'POST', body: { reason: ok.reason } }); toast('Pembayaran dibatalkan'); t.reload(); } catch (err) { toastError(err); } } });
}

// --------------------------------------------------------------- suppliers
const SUPPLIER_FIELDS = [
  { name: 'code', label: 'Kode', required: true, max: 30, placeholder: 'mis. SUP-001' }, { name: 'name', label: 'Nama supplier', required: true },
  { name: 'category', label: 'Kategori' }, { name: 'contact_name', label: 'Nama kontak' }, { name: 'email', label: 'Email', type: 'email' }, { name: 'phone', label: 'Telepon', type: 'tel' },
  { name: 'tax_id', label: 'NPWP' }, { name: 'payment_term_days', label: 'Termin pembayaran (hari)', type: 'number', min: 0, max: 365, required: true },
  { name: 'bank_account', label: 'Rekening bank', full: true, placeholder: 'Bank · No. rekening · a.n.' }, { name: 'address', label: 'Alamat', type: 'textarea', rows: 2 },
  { name: 'notes', label: 'Catatan', type: 'textarea', rows: 2 }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' },
];
function supplierDrawer(s, onSaved) {
  const d = openDrawer({ title: s ? `Ubah ${s.name}` : 'Supplier baru', body: html`<form data-form>${formFields(SUPPLIER_FIELDS, s || { payment_term_days: 30, active: true })}</form><div class="callout red hidden" data-err style="margin-top:12px"></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-save>Simpan</button>` });
  $('[data-save]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const form = $('[data-form]', d.el); const v = collect(form, SUPPLIER_FIELDS); if (!validate(form, SUPPLIER_FIELDS, v)) return;
    try { const r = await api(`/api/procurement/suppliers${s ? '/' + s.id : ''}`, { method: s ? 'PUT' : 'POST', body: v }); toast('Supplier disimpan'); d.close(); onSaved(r.data.id); }
    catch (err) { const b = $('[data-err]', d.el); b.textContent = err.message; b.classList.remove('hidden'); }
  }));
}

export function suppliers(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Supplier' }), title: 'Supplier', description: 'Master vendor beserta termin pembayaran dan kinerja pengiriman.',
    actions: can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Supplier baru</button>` : '' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nama, kode, email, kategori…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'active', options: [{ value: 'active', label: 'Aktif' }, { value: 'archived', label: 'Nonaktif' }, { value: 'all', label: 'Semua' }] }],
    columns: [
      { label: 'Supplier', render: (s) => html`<span class="primary-text">${s.name}</span><div class="secondary-text">${s.code}${s.category ? ' · ' + s.category : ''}</div>` },
      { label: 'Kontak', render: (s) => html`${s.contact_name || '—'}<div class="secondary-text">${s.email || s.phone || ''}</div>` },
      { label: 'Termin', align: 'num', render: (s) => `${s.payment_term_days} hari` },
      { label: 'PO', align: 'num', render: (s) => fmt.number(s.po_count) },
      { label: 'Total pembelian', align: 'num', render: (s) => money(s.po_total) },
      { label: 'Status', render: (s) => statusBadge(s.active ? 'Yes' : 'No', s.active ? 'Aktif' : 'Nonaktif') },
    ],
    fetch: (p, signal) => api('/api/procurement/suppliers' + qs(p), { signal }),
    rowLink: (s) => `/procurement/suppliers/${s.id}`,
    empty: { icon: 'building', title: 'Belum ada supplier', text: 'Tambahkan vendor sebelum membuat RFQ atau Purchase Order.' },
  });
  const open = () => supplierDrawer(null, (id) => navigate(`/procurement/suppliers/${id}`));
  el.addEventListener('click', (e) => { if (e.target.closest('[data-new]')) open(); });
  if (query().new === '1' && can(M, 'create')) open();
}

export async function supplier(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let s;
  try { s = (await api(`/api/procurement/suppliers/${id}`)).data; } catch (e) { render(el, html`<div class="page">${errorState(e.message, false)}</div>`); return; }
  const p = s.performance;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Supplier', href: '/procurement/suppliers' }, { label: s.code }), title: s.name, description: [s.code, s.category, s.email].filter(Boolean).join(' · '),
    actions: html`${can(M, 'update') ? html`<button class="btn" data-edit>${icon('edit', 'sm')} Ubah</button>` : ''}${can(M, 'create') && s.active ? html`<a class="btn primary" href="/procurement/orders/new?supplier_id=${id}">${icon('plus', 'sm')} RFQ baru</a>` : ''}` })}
    ${s.active ? '' : html`<div class="callout amber" style="margin-bottom:14px">${icon('archive', 'sm')} Supplier nonaktif: tidak dapat dipilih pada RFQ baru.</div>`}
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Purchase Order', value: fmt.number(p?.orders || 0), hint: money(p?.amount || 0) })}
      ${kpiCard({ label: 'Tepat waktu', value: p?.on_time_rate === null || p?.on_time_rate === undefined ? '—' : `${fmt.number(p.on_time_rate, 0)}%`, hint: `${p?.on_time || 0} dari ${p?.with_expected || 0} PO selesai`, tone: p && p.on_time_rate !== null && p.on_time_rate < 80 ? 'warning' : 'good' })}
      ${kpiCard({ label: 'Rata-rata lead time', value: p?.avg_lead_days === null || p?.avg_lead_days === undefined ? '—' : `${fmt.number(p.avg_lead_days, 1)} hari`, hint: 'Konfirmasi PO → barang lengkap' })}
      ${kpiCard({ label: 'Hutang terbuka', value: money(s.payable), link: `/procurement/bills?status=unpaid&q=${encodeURIComponent(s.name)}`, tone: s.payable ? 'warning' : '' })}
    </div>
    <div class="grid g-main"><div class="card"><div class="card-head"><h3>Purchase Order terbaru</h3></div><div class="card-body flush">${s.orders.length ? html`<div class="table-wrap"><table class="data"><tbody>${s.orders.map((o) => html`<tr class="clickable" data-href="/procurement/orders/${o.id}"><td><b>${docNo(o)}</b></td><td>${fmt.date(o.order_date)}</td><td>${poBadge(o.status)}</td><td class="num">${money(o.amount_total, o.currency)}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada.</p>`}</div></div>
      <div class="card"><div class="card-head"><h3>Data supplier</h3></div><div class="card-body">${formFields(SUPPLIER_FIELDS.filter((f) => f.name !== 'active'), s, { readonly: true })}</div></div></div></div>`);
  rowLinks(el);
  $('[data-edit]', el)?.addEventListener('click', () => supplierDrawer(s, () => supplier(el, id)));
}

// ---------------------------------------------------------- reports/settings
export async function reports(el) {
  const months = Number(query().months) || 12;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Laporan' }), title: 'Laporan Pembelian', description: 'Tren pembelian, kinerja supplier dan umur hutang.', actions: html`<div class="btn-group">${[6, 12, 24].map((m) => html`<a class="btn sm ${m === months ? 'on' : ''}" href="/procurement/reports?months=${m}">${m} bln</a>`)}</div>` })}<div data-body>${loadingBlock()}</div></div>`);
  const r = (await api(`/api/procurement/reports?months=${months}`)).data; const c = r.currency; const a = r.payables;
  const sum = (k) => r.monthly.reduce((x, m) => x + Number(m[k]), 0);
  render($('[data-body]', el), html`
    <div class="grid g-3" style="margin-bottom:16px">${kpiCard({ label: `PO (${months} bln)`, value: fmt.compact(sum('ordered'), c) })}${kpiCard({ label: `Tagihan (${months} bln)`, value: fmt.compact(sum('billed'), c) })}${kpiCard({ label: `Dibayar (${months} bln)`, value: fmt.compact(sum('paid'), c), tone: 'good' })}</div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><h3>Tren bulanan</h3></div><div class="card-body">${columnChart(r.monthly.map((m) => ({ ...m, label: fmt.month(m.month) })), [{ key: 'ordered', label: 'PO', cls: 's1' }, { key: 'billed', label: 'Tagihan', cls: 's2' }, { key: 'paid', label: 'Dibayar', cls: 's3' }], { format: (v) => money(v, c) })}</div></div>
    <div class="grid g-main">
      <div class="card"><div class="card-head"><div><h3>Kinerja supplier</h3><p>Tepat waktu = barang lengkap diterima ≤ tanggal diharapkan</p></div></div><div class="card-body flush">${r.suppliers.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Supplier</th><th class="num">PO</th><th class="num">Nilai</th><th class="num">Tepat waktu</th><th class="num">Lead time</th></tr></thead><tbody>${r.suppliers.map((s) => html`<tr class="clickable" data-href="/procurement/suppliers/${s.supplier_id}"><td><b>${s.supplier_name}</b></td><td class="num">${s.orders}</td><td class="num">${money(s.amount, c)}</td><td class="num">${s.on_time_rate === null ? '—' : `${fmt.number(s.on_time_rate, 0)}%`}</td><td class="num">${s.avg_lead_days === null ? '—' : `${fmt.number(s.avg_lead_days, 1)} hr`}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada PO.</p>`}</div></div>
      <div class="card"><div class="card-head"><h3>Umur hutang</h3></div><div class="card-body">${barList([{ label: 'Belum jatuh tempo', value: Number(a.not_due) }, { label: '1–30 hari', value: Number(a.d1_30) }, { label: '31–60 hari', value: Number(a.d31_60) }, { label: '> 60 hari', value: Number(a.d60_plus) }], { format: (v) => fmt.compact(v, c), color: 'var(--amber)' })}<p class="small" style="margin:14px 0 0"><b>Total hutang:</b> ${money(a.total, c)}</p></div></div>
    </div>`);
  rowLinks(el);
}

export async function settingsPage(el) {
  const r = await api('/api/procurement/settings');
  const fields = [{ name: 'po_approval_threshold', label: `Batas nilai PO yang perlu persetujuan (${r.data.currency})`, type: 'number', min: 0, help: '0 = PO tidak memerlukan persetujuan berbasis nilai. Purchase Requisition selalu melalui persetujuan.' }, { name: 'default_terms', label: 'Syarat & ketentuan default PO', type: 'textarea', rows: 5 }];
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Konfigurasi' }, { label: 'Pengaturan Pembelian' }), title: 'Pengaturan Pembelian', description: `Berlaku untuk ${state.me.organization.name}.`, actions: r.can_edit ? html`<button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` : '' })}
    ${r.can_edit ? '' : html`<div class="callout" style="margin-bottom:14px">${icon('lock', 'sm')} Hanya administrator organisasi yang dapat mengubah pengaturan ini.</div>`}
    <div class="card"><div class="card-body"><form data-form>${formFields(fields, r.data, { readonly: !r.can_edit })}</form></div></div></div>`);
  $('[data-save]', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => { const f = $('[data-form]', el); await api('/api/procurement/settings', { method: 'PUT', body: collect(f, fields) }); toast('Pengaturan disimpan'); }));
}

export async function printOrder(el, id) {
  const d = (await api(`/api/procurement/orders/${id}`)).data;
  document.getElementById('app')?.classList.add('no-sidebar');
  const org = state.me.organization; const p = org.profile || {};
  const isPO = !!d.po_number && d.status !== 'cancelled';
  render(el, html`<div class="no-print" style="padding:14px 24px;display:flex;gap:8px;justify-content:center"><button class="btn primary" data-print>${icon('printer', 'sm')} Cetak / Simpan PDF</button><a class="btn" href="/procurement/orders/${id}">Kembali</a></div>
    <div class="print-doc card" style="margin-bottom:30px"><div class="print-head">${letterhead()}
      <div style="text-align:right"><h1>${isPO ? 'PURCHASE ORDER' : 'PERMINTAAN PENAWARAN'}</h1><div style="font-weight:700;font-size:15px">${docNo(d)}${d.revision ? ` · Rev ${d.revision}` : ''}</div></div></div>
      <div style="display:flex;justify-content:space-between;gap:24px;flex-wrap:wrap"><div><div class="section-title">Kepada</div><b>${d.supplier_name}</b><div class="muted" style="white-space:pre-wrap">${d.supplier_address || ''}</div><div class="muted">${d.supplier_email || ''}</div></div>
        <dl class="kv" style="grid-template-columns:140px auto"><dt>Tanggal</dt><dd>${fmt.date(d.order_date)}</dd><dt>Barang diharapkan</dt><dd>${fmt.date(d.expected_date)}</dd><dt>Termin</dt><dd>${d.payment_term_days} hari</dd>${d.supplier_reference ? html`<dt>Ref. penawaran</dt><dd>${d.supplier_reference}</dd>` : ''}</dl></div>
      <table><thead><tr><th>#</th><th>Deskripsi</th><th style="text-align:right">Qty</th><th style="text-align:right">Harga</th><th>Pajak</th><th style="text-align:right">Jumlah</th></tr></thead>
        <tbody>${d.lines.map((l, i) => html`<tr><td>${i + 1}</td><td>${l.description}</td><td style="text-align:right">${fmt.qty(l.quantity)} ${l.uom_name}</td><td style="text-align:right">${money(l.unit_price, d.currency)}</td><td>${l.tax_name}</td><td style="text-align:right">${money(l.amount_untaxed, d.currency)}</td></tr>`)}</tbody></table>
      ${totalsBlock(d)}${d.notes ? html`<div class="section-title" style="margin-top:20px">Catatan</div><p style="white-space:pre-wrap">${d.notes}</p>` : ''}${d.terms ? html`<div class="section-title">Syarat & ketentuan</div><p class="small" style="white-space:pre-wrap">${d.terms}</p>` : ''}
      <div style="display:flex;justify-content:flex-end;margin-top:48px"><div style="text-align:center;min-width:200px"><div class="muted small">Disetujui,</div><div style="height:64px"></div><div style="border-top:1px solid #999;padding-top:4px">${d.approved_by_name || d.buyer_name || org.name}</div></div></div></div>`);
  $('[data-print]', el).addEventListener('click', () => window.print());
}

export function routes(route, guard) {
  route('/procurement', guard(M, overview));
  route('/procurement/requisitions', guard(M, requisitions));
  route('/procurement/requisitions/new', guard(M, newRequisition, 'create'));
  route('/procurement/requisitions/:id', guard(M, (el, p) => requisition(el, p.id)));
  route('/procurement/requisitions/:id/edit', guard(M, (el, p) => editRequisition(el, p.id), 'update'));
  route('/procurement/requisitions/:id/compare', guard(M, (el, p) => compare(el, p.id)));
  route('/procurement/orders', guard(M, orders));
  route('/procurement/orders/new', guard(M, newOrder, 'create'));
  route('/procurement/orders/:id', guard(M, (el, p) => order(el, p.id)));
  route('/procurement/orders/:id/edit', guard(M, (el, p) => editOrder(el, p.id), 'update'));
  route('/procurement/orders/:id/print', guard(M, (el, p) => printOrder(el, p.id)));
  route('/procurement/bills', guard(M, bills));
  route('/procurement/bills/:id', guard(M, (el, p) => bill(el, p.id)));
  route('/procurement/payments', guard(M, payments));
  route('/procurement/suppliers', guard(M, suppliers));
  route('/procurement/suppliers/:id', guard(M, (el, p) => supplier(el, p.id)));
  route('/procurement/reports', guard(M, reports));
  route('/procurement/settings', guard(M, settingsPage));
}

export { esc };
