// Sales views: overview, quotations, orders, invoices, payments, products,
// configuration, settings, reports and printable documents.
import { letterhead } from './settings.js';
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, openModal, confirmDialog, busy, navigate, query, $, $$, today, esc } from '../core.js';
import {
  pageHeader, kpiCard, statusBadge, badge, DataTable, formFields, bindLookups, attachLookup, collect, validate, timeline, barList, columnChart,
  emptyState, errorState, loadingBlock, lookupFetcher,
} from '../components.js';
import { registerNav, can, canUse, state, actionAllowed, fieldAccess } from '../shell.js';

const M = 'sales';
const crumbs = (...rest) => [{ label: 'Sales', href: '/sales' }, ...rest];

export const Q_STATUS = { draft: 'Draft', pending_approval: 'Menunggu persetujuan', approved: 'Disetujui', sent: 'Terkirim', accepted: 'Diterima', rejected: 'Ditolak customer', cancelled: 'Dibatalkan', superseded: 'Direvisi', expired: 'Kedaluwarsa' };
const O_STATUS = { confirmed: 'Dikonfirmasi', done: 'Selesai', cancelled: 'Dibatalkan' };
const DELIVERY = { pending: 'Belum dikirim', partial: 'Dikirim sebagian', delivered: 'Terkirim', nothing: '—' };
const INVOICING = { to_invoice: 'Perlu ditagih', partial: 'Ditagih sebagian', invoiced: 'Tertagih', nothing: '—' };
const PAY = { not_paid: 'Belum dibayar', partial: 'Dibayar sebagian', paid: 'Lunas', reversed: 'Dibalik' };
const METHODS = { bank_transfer: 'Transfer bank', cash: 'Tunai', card: 'Kartu', giro: 'Giro / cek', other: 'Lainnya' };

registerNav(M, [
  { items: [{ label: 'Overview', href: '/sales', icon: 'home', match: /^\/sales\/?$/ }] },
  { label: 'Penjualan', items: [{ label: 'Quotations', href: '/sales/quotations', icon: 'file' }, { label: 'Sales Orders', href: '/sales/orders', icon: 'cart' }] },
  { label: 'Penagihan', items: [{ label: 'Invoices', href: '/sales/invoices', icon: 'receipt' }, { label: 'Payments', href: '/sales/payments', icon: 'money' }] },
  { label: 'Katalog', items: [{ label: 'Produk & Jasa', href: '/sales/products', icon: 'box' }] },
  { label: 'Analisis', items: [{ label: 'Laporan', href: '/sales/reports', icon: 'bars' }] },
  { label: 'Konfigurasi', items: [
    { label: 'Pajak', href: '/sales/config/taxes', icon: 'percent' }, { label: 'Payment Terms', href: '/sales/config/payment-terms', icon: 'clock' },
    { label: 'Kategori Produk', href: '/sales/config/categories', icon: 'tag' }, { label: 'Satuan', href: '/sales/config/uoms', icon: 'ruler' },
    { label: 'Pengaturan Sales', href: '/sales/settings', icon: 'settings' },
  ] },
]);

const money = (v, c = 'IDR') => fmt.money(v, c);
let catalogCache = null;
async function catalogs(force = false) {
  if (catalogCache && !force) return catalogCache;
  const [taxes, terms, uoms, cats] = await Promise.all(['taxes', 'payment-terms', 'uoms', 'categories'].map((c) => api(`/api/sales/catalog/${c}`)));
  catalogCache = { taxes: taxes.data, terms: terms.data, uoms: uoms.data, categories: cats.data };
  return catalogCache;
}
const customerLookup = { fetch: lookupFetcher('/api/sales/lookup/customers', (c) => ({ id: c.id, label: c.name, hint: [c.email, c.address].filter(Boolean).join(' · '), raw: c })) };
const productLookup = { fetch: lookupFetcher('/api/sales/products?limit=20', (p) => ({ id: p.id, label: `${p.sku} · ${p.name}`, hint: `${fmt.money(p.sale_price)}${p.uom_name ? ' / ' + p.uom_name : ''}`, raw: p })) };

// ---------------------------------------------------------------- overview
export async function overview(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Sales Overview', description: 'Dari quotation sampai pembayaran dalam satu alur.',
    actions: can(M, 'create') ? html`<a class="btn" href="/sales/orders/new">${icon('cart', 'sm')} Order langsung</a><a class="btn primary" href="/sales/quotations/new">${icon('plus', 'sm')} Quotation baru</a>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  let r;
  try { r = (await api('/api/sales/reports')).data; } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  const c = r.currency;
  const [pending, toDeliver, unpaid] = await Promise.all([
    api('/api/sales/quotations' + qs({ status: 'pending_approval', limit: 5 })),
    api('/api/sales/orders' + qs({ progress: 'to_deliver', limit: 5, sort: 'commitment_date', direction: 'asc' })),
    api('/api/sales/invoices' + qs({ status: 'unpaid', limit: 5, sort: 'due_date', direction: 'asc' })),
  ]);
  const flow = [
    { label: 'Quotation terbuka', value: r.quotations.open, href: '/sales/quotations?status=open', icon: 'file' },
    { label: 'Perlu dikirim', value: r.orders.to_deliver, href: '/sales/orders?progress=to_deliver', icon: 'truck' },
    { label: 'Perlu ditagih', value: r.orders.to_invoice, href: '/sales/orders?progress=to_invoice', icon: 'receipt' },
    { label: 'Invoice jatuh tempo', value: r.receivables.overdue_count, href: '/sales/invoices?status=overdue', icon: 'alert' },
  ];
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Penjualan bulan ini', value: fmt.compact(r.orders.month_orders, c), hint: 'Sales order dikonfirmasi', link: '/sales/orders', icon: 'cart' })}
      ${kpiCard({ label: 'Nilai quotation terbuka', value: fmt.compact(r.quotations.open_value, c), hint: `${r.quotations.open} quotation · konversi ${fmt.number(r.quotations.conversion_rate, 0)}%`, link: '/sales/quotations?status=open', icon: 'file' })}
      ${kpiCard({ label: 'Piutang', value: fmt.compact(r.receivables.total, c), hint: `${r.receivables.overdue_count} invoice lewat jatuh tempo`, link: '/sales/invoices?status=unpaid', tone: Number(r.receivables.overdue_count) ? 'warning' : '', icon: 'receipt' })}
      ${kpiCard({ label: 'Menunggu persetujuan', value: fmt.number(r.quotations.pending_approval), hint: 'Quotation', link: '/sales/quotations?status=pending_approval', tone: Number(r.quotations.pending_approval) ? 'warning' : '', icon: 'shield' })}
    </div>
    <div class="card" style="margin-bottom:16px"><div class="card-body"><div class="row wrap" style="gap:0">${flow.map((f, i) => html`
      <a href="${f.href}" class="row grow" style="padding:6px 14px;min-width:180px;color:inherit;${i ? 'border-left:1px solid var(--border)' : ''}">
        <span class="mod-icon c-${Number(f.value) && f.icon === 'alert' ? 'amber' : 'slate'}" style="width:36px;height:36px">${icon(f.icon)}</span>
        <span><b style="font-size:20px">${fmt.number(f.value)}</b><br><span class="muted small">${f.label}</span></span></a>`)}</div></div></div>
    <div class="grid g-main">
      <div class="stack">
        <div class="card"><div class="card-head"><div><h3>Tren 6 bulan</h3><p>Order, invoice dan pembayaran (${c})</p></div><a class="btn sm" href="/sales/reports">Laporan ${icon('arrow', 'sm')}</a></div>
          <div class="card-body">${columnChart(r.monthly.map((m) => ({ ...m, label: fmt.month(m.month) })), [{ key: 'ordered', label: 'Order', cls: 's1' }, { key: 'invoiced', label: 'Invoice', cls: 's2' }, { key: 'collected', label: 'Pembayaran', cls: 's3' }], { format: (v) => money(v, c) })}</div></div>
        ${worklist('Order yang perlu dikirim', toDeliver.data, (o) => html`<tr class="clickable" data-href="/sales/orders/${o.id}"><td><b>${o.number}</b><div class="secondary-text">${o.customer_name}</div></td><td>${statusBadge(o.delivery_status, DELIVERY[o.delivery_status])}</td><td>${o.commitment_date ? fmt.date(o.commitment_date) : '—'}</td><td class="num">${money(o.amount_total, o.currency)}</td></tr>`, 'Semua order sudah terkirim.')}
      </div>
      <div class="stack">
        ${worklist('Menunggu persetujuan', pending.data, (q) => html`<tr class="clickable" data-href="/sales/quotations/${q.id}"><td><b>${q.number}</b><div class="secondary-text">${q.customer_name}</div></td><td class="num">${money(q.amount_total, q.currency)}</td></tr>`, 'Tidak ada quotation yang menunggu.')}
        ${worklist('Invoice belum lunas', unpaid.data, (i) => html`<tr class="clickable" data-href="/sales/invoices/${i.id}"><td><b>${i.number}</b><div class="secondary-text">${i.customer_name}</div></td><td><span style="${i.overdue ? 'color:var(--red);font-weight:650' : ''}">${fmt.date(i.due_date)}</span></td><td class="num">${money(i.amount_residual, i.currency)}</td></tr>`, 'Semua invoice sudah lunas.')}
        <div class="card"><div class="card-head"><h3>Customer teratas (12 bulan)</h3></div><div class="card-body">${barList(r.top_customers.map((t) => ({ label: t.customer_name, value: Number(t.amount) })), { format: (v) => fmt.compact(v, c) })}</div></div>
      </div>
    </div>`);
  bindRowLinks(el);
}

function worklist(title, rows, row, emptyText) {
  return html`<div class="card"><div class="card-head"><h3>${title}</h3></div><div class="card-body flush">${rows.length ? html`<div class="table-wrap"><table class="data"><tbody>${rows.map(row)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">${emptyText}</p>`}</div></div>`;
}
function bindRowLinks(el) { el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr && !e.target.closest('a,button')) navigate(tr.dataset.href); }); }

// ------------------------------------------------------------------- lists
export function quotations(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Quotations' }), title: 'Quotations', description: 'Penawaran harga ke customer, lengkap dengan persetujuan dan revisi.',
    actions: can(M, 'create') ? html`<a class="btn primary" href="/sales/quotations/new">${icon('plus', 'sm')} Quotation baru</a>` : '' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, customer, opportunity…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: '', options: [{ value: '', label: 'Semua' }, { value: 'open', label: 'Terbuka' }, { value: 'draft', label: 'Draft' }, { value: 'pending_approval', label: 'Persetujuan' }, { value: 'sent', label: 'Terkirim' }, { value: 'accepted', label: 'Diterima' }, { value: 'expired', label: 'Kedaluwarsa' }] }],
    columns: [
      { label: 'Nomor', sort: 'number', render: (q) => html`<span class="primary-text">${q.number}</span>${q.approval_required && ['draft', 'pending_approval'].includes(q.status) ? html` ${icon('shield', 'sm')}` : ''}` },
      { label: 'Customer', sort: 'customer_name', render: (q) => html`${q.customer_name}<div class="secondary-text">${q.opportunity_name || ''}</div>` },
      { label: 'Tanggal', sort: 'quotation_date', render: (q) => fmt.date(q.quotation_date), nowrap: true },
      { label: 'Berlaku s.d.', sort: 'valid_until', render: (q) => fmt.date(q.valid_until), nowrap: true },
      { label: 'Sales', render: (q) => q.salesperson_name || '—' },
      { label: 'Status', sort: 'status', render: (q) => statusBadge(q.display_status, Q_STATUS[q.display_status]) },
      { label: 'Total', sort: 'amount_total', align: 'num', render: (q) => html`<b>${money(q.amount_total, q.currency)}</b>` },
    ],
    fetch: (p, signal) => api('/api/sales/quotations' + qs(p), { signal }),
    rowLink: (q) => `/sales/quotations/${q.id}`,
    empty: { icon: 'file', title: 'Belum ada quotation', text: 'Buat penawaran pertama untuk customer dari CRM.', action: can(M, 'create') ? html`<a class="btn primary" href="/sales/quotations/new">${icon('plus', 'sm')} Quotation baru</a>` : '' },
  });
}

export function orders(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Sales Orders' }), title: 'Sales Orders', description: 'Pesanan terkonfirmasi beserta status pengiriman dan penagihan.',
    actions: can(M, 'create') ? html`<a class="btn" href="/sales/orders/new">${icon('plus', 'sm')} Order langsung</a>` : '' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, customer, PO customer…',
    filters: [
      { key: 'progress', label: 'Progres', type: 'chips', default: '', options: [{ value: '', label: 'Semua' }, { value: 'to_deliver', label: 'Perlu dikirim' }, { value: 'to_invoice', label: 'Perlu ditagih' }] },
      { key: 'status', label: 'Status', options: Object.entries(O_STATUS).map(([value, label]) => ({ value, label })) },
    ],
    columns: [
      { label: 'Nomor', sort: 'number', render: (o) => html`<span class="primary-text">${o.number}</span><div class="secondary-text">${o.quotation_number || 'Order langsung'}</div>` },
      { label: 'Customer', sort: 'customer_name', render: (o) => html`${o.customer_name}${o.customer_reference ? html`<div class="secondary-text">PO ${o.customer_reference}</div>` : ''}` },
      { label: 'Tanggal', sort: 'order_date', render: (o) => fmt.date(o.order_date), nowrap: true },
      { label: 'Pengiriman', render: (o) => statusBadge(o.delivery_status, DELIVERY[o.delivery_status]) },
      { label: 'Penagihan', render: (o) => statusBadge(o.invoice_status, INVOICING[o.invoice_status]) },
      { label: 'Status', render: (o) => statusBadge(o.status, O_STATUS[o.status]) },
      { label: 'Total', sort: 'amount_total', align: 'num', render: (o) => html`<b>${money(o.amount_total, o.currency)}</b>` },
    ],
    fetch: (p, signal) => api('/api/sales/orders' + qs(p), { signal }),
    rowLink: (o) => `/sales/orders/${o.id}`,
    empty: { icon: 'cart', title: 'Belum ada sales order', text: 'Sales order terbentuk saat quotation dikonfirmasi.' },
  });
}

export function invoices(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Invoices' }), title: 'Invoices', description: 'Tagihan ke customer dan credit note.' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor invoice, customer, SO…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: '', options: [{ value: '', label: 'Semua' }, { value: 'draft', label: 'Draft' }, { value: 'unpaid', label: 'Belum lunas' }, { value: 'overdue', label: 'Jatuh tempo' }, { value: 'paid', label: 'Lunas' }] },
      { key: 'move_type', label: 'Tipe', options: [{ value: 'invoice', label: 'Invoice' }, { value: 'credit_note', label: 'Credit note' }] }],
    columns: [
      { label: 'Nomor', sort: 'number', render: (i) => html`<span class="primary-text">${i.number || 'Draft'}</span><div class="secondary-text">${i.move_type === 'credit_note' ? 'Credit note' : i.order_number || ''}</div>` },
      { label: 'Customer', sort: 'customer_name', render: (i) => i.customer_name },
      { label: 'Tanggal', sort: 'invoice_date', render: (i) => fmt.date(i.invoice_date), nowrap: true },
      { label: 'Jatuh tempo', sort: 'due_date', render: (i) => html`<span style="${i.overdue ? 'color:var(--red);font-weight:650' : ''}">${fmt.date(i.due_date)}</span>`, nowrap: true },
      { label: 'Status', render: (i) => (i.status === 'posted' ? statusBadge(i.overdue ? 'expired' : i.payment_state, i.overdue ? 'Jatuh tempo' : PAY[i.payment_state]) : statusBadge(i.status, i.status === 'draft' ? 'Draft' : 'Dibatalkan')) },
      { label: 'Total', sort: 'amount_total', align: 'num', render: (i) => money(i.amount_total, i.currency) },
      { label: 'Sisa', sort: 'amount_residual', align: 'num', render: (i) => html`<b>${i.status === 'posted' ? money(i.amount_residual, i.currency) : '—'}</b>` },
    ],
    fetch: (p, signal) => api('/api/sales/invoices' + qs(p), { signal }),
    rowLink: (i) => `/sales/invoices/${i.id}`,
    empty: { icon: 'receipt', title: 'Belum ada invoice', text: 'Invoice dibuat dari Sales Order.' },
  });
}

export function payments(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Payments' }), title: 'Payments', description: 'Pembayaran customer yang dicatat pada invoice.' })}<div data-table></div></div>`);
  const t = new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, customer, invoice, referensi…',
    filters: [{ key: 'status', label: 'Status', options: [{ value: 'posted', label: 'Tercatat' }, { value: 'cancelled', label: 'Dibatalkan' }] }],
    columns: [
      { label: 'Nomor', render: (p) => html`<span class="primary-text">${p.number}</span>` },
      { label: 'Tanggal', render: (p) => fmt.date(p.payment_date), nowrap: true },
      { label: 'Customer', render: (p) => p.customer_name },
      { label: 'Invoice', render: (p) => html`<a href="/sales/invoices/${p.invoice_id}">${p.invoice_number}</a>` },
      { label: 'Metode', render: (p) => html`${METHODS[p.method]}${p.reference ? html`<div class="secondary-text">${p.reference}</div>` : ''}` },
      { label: 'Status', render: (p) => statusBadge(p.status === 'posted' ? 'paid' : 'cancelled', p.status === 'posted' ? 'Tercatat' : 'Dibatalkan') },
      { label: 'Jumlah', align: 'num', render: (p) => html`<b>${money(p.amount, p.currency)}</b>` },
      { label: '', render: (p) => (p.status === 'posted' && can(M, 'approve') && actionAllowed('sales.payments.cancel') ? html`<button class="btn sm ghost" data-cancel-pay="${p.id}" title="Batalkan pembayaran">${icon('xCircle', 'sm')}</button>` : '') },
    ],
    fetch: (p, signal) => api('/api/sales/payments' + qs(p), { signal }),
    empty: { icon: 'money', title: 'Belum ada pembayaran', text: 'Catat pembayaran dari halaman invoice.' },
  });
  el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-cancel-pay]'); if (!b) return;
    const ok = await confirmDialog({ title: 'Batalkan pembayaran?', message: 'Sisa tagihan invoice akan dikembalikan. Tindakan ini tercatat di audit trail.', reason: true, danger: true, confirmLabel: 'Batalkan pembayaran' });
    if (!ok) return;
    try { await api(`/api/sales/payments/${b.dataset.cancelPay}/cancel`, { method: 'POST', body: { reason: ok.reason } }); toast('Pembayaran dibatalkan'); t.reload(); } catch (err) { toastError(err); }
  });
}

// --------------------------------------------------------- document editor
function emptyLine() { return { product_id: '', product_label: '', description: '', quantity: 1, uom_name: '', unit_price: 0, discount_percent: 0, tax_id: '' }; }

function computeLine(l, taxes) {
  const gross = (Number(l.quantity) || 0) * (Number(l.unit_price) || 0);
  const disc = (gross * (Number(l.discount_percent) || 0)) / 100;
  const untaxed = Math.round((gross - disc) * 100) / 100;
  const rate = Number(taxes.find((t) => t.id === l.tax_id)?.rate || 0);
  const tax = Math.round(untaxed * rate) / 100;
  return { untaxed, tax, disc, total: untaxed + tax };
}

/**
 * Quotation (kind=quotation) or direct sales order (kind=order) editor.
 */
async function docEditor(el, { kind, doc }) {
  const isQ = kind === 'quotation';
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let cat; let settings;
  try { [cat, settings] = await Promise.all([catalogs(true), api('/api/sales/settings')]); } catch (e) { render(el, html`<div class="page">${errorState(e.message)}</div>`); return; }
  const q = query();
  const st = {
    customer_id: doc?.customer_id || q.customer_id || '', customer_name: doc?.customer_name || '',
    opportunity_id: doc?.opportunity_id || q.opportunity_id || '',
    contact_name: doc?.contact_name || '', salesperson_id: doc?.salesperson_id || state.me.user.id,
    quotation_date: doc?.quotation_date || today(), valid_until: doc?.valid_until || '',
    order_date: today(), commitment_date: '', customer_reference: '', direct_reason: '',
    payment_term_id: doc?.payment_term_id || '', notes: doc?.notes || '', terms: doc?.terms ?? settings.data.default_terms ?? '',
    lines: doc?.lines?.length ? doc.lines.map((l) => ({ ...l, product_label: l.description, quantity: Number(l.quantity), unit_price: Number(l.unit_price), discount_percent: Number(l.discount_percent), tax_id: l.tax_id || '' })) : [emptyLine()],
  };
  if (!st.customer_name && st.customer_id) {
    try { const c = (await api('/api/sales/lookup/customers?q=')).data.find((x) => x.id === st.customer_id); if (c) st.customer_name = c.name; } catch { /* ignore */ }
    if (!st.customer_name) { try { st.customer_name = (await api(`/api/crm/records/${st.customer_id}`)).data.data.name; } catch { st.customer_id = ''; } }
  }
  const currency = settings.data.currency;
  const title = doc ? `Ubah ${doc.number}` : isQ ? 'Quotation baru' : 'Sales Order langsung';
  const salespeople = (await api('/api/sales/lookup/salespeople')).data;

  render(el, html`<div class="page">
    ${pageHeader({ crumbs: crumbs({ label: isQ ? 'Quotations' : 'Sales Orders', href: isQ ? '/sales/quotations' : '/sales/orders' }, { label: doc ? doc.number : 'Baru' }), title,
      description: isQ ? 'Harga, pajak dan total dihitung ulang oleh server saat disimpan.' : 'Gunakan hanya untuk pesanan tanpa quotation (mis. repeat order). Alasan wajib diisi.',
      actions: html`<a class="btn" href="${doc ? `/sales/quotations/${doc.id}` : isQ ? '/sales/quotations' : '/sales/orders'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} ${isQ ? 'Simpan draft' : 'Konfirmasi order'}</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="card" style="margin-bottom:16px"><div class="card-body"><div class="form-grid">
      <div class="field"><label>Customer<span class="req">*</span></label><div class="lookup" data-lookup="customer_id"><input type="hidden" name="customer_id" value="${st.customer_id}"><input class="input" data-lookup-input placeholder="Cari customer dari CRM…" value="${st.customer_name}"></div>
        <span class="help">Data customer dikelola di modul CRM. ${canUse('crm') && can('crm', 'create') ? html`<a href="/crm/customers?new=1" target="_blank">Tambah customer</a>` : ''}</span></div>
      ${isQ ? html`<div class="field"><label>Opportunity (CRM)</label><select class="input" name="opportunity_id"><option value="">— Tanpa opportunity —</option></select><span class="help">Saat dikonfirmasi, opportunity otomatis ditandai menang.</span></div>`
        : html`<div class="field"><label>Alasan order langsung<span class="req">*</span></label><input class="input" name="direct_reason" maxlength="500" placeholder="mis. Repeat order via telepon"></div>`}
      <div class="field"><label>Kontak di customer</label><input class="input" name="contact_name" value="${st.contact_name}" maxlength="200"></div>
      <div class="field"><label>Salesperson</label><select class="input" name="salesperson_id">${salespeople.map((u) => html`<option value="${u.id}" ${u.id === st.salesperson_id ? raw('selected') : ''}>${u.label}</option>`)}</select></div>
      ${isQ ? html`<div class="field"><label>Tanggal quotation</label><input class="input" type="date" name="quotation_date" value="${st.quotation_date}"></div>
        <div class="field"><label>Berlaku sampai</label><input class="input" type="date" name="valid_until" value="${st.valid_until}"><span class="help">Kosongkan untuk ${settings.data.quotation_validity_days} hari sesuai pengaturan.</span></div>`
        : html`<div class="field"><label>Tanggal order</label><input class="input" type="date" name="order_date" value="${st.order_date}"></div>
        <div class="field"><label>Tanggal komitmen kirim</label><input class="input" type="date" name="commitment_date"></div>
        <div class="field"><label>No. PO customer</label><input class="input" name="customer_reference" maxlength="120"></div>`}
      <div class="field"><label>Payment term</label><select class="input" name="payment_term_id"><option value="">—</option>${cat.terms.map((t) => html`<option value="${t.id}" ${t.id === st.payment_term_id ? raw('selected') : ''}>${t.name}</option>`)}</select></div>
    </div></div></div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><div><h3>Produk & jasa</h3><p>Pilih produk dari katalog atau ketik deskripsi bebas.</p></div><button class="btn sm" data-add-line>${icon('plus', 'sm')} Tambah baris</button></div>
      <div class="table-wrap"><table class="data lines-table"><thead><tr><th class="col-desc">Produk / deskripsi</th><th class="col-num num">Qty</th><th style="width:90px">Satuan</th><th class="col-num num">Harga</th><th style="width:84px" class="num">Disk %</th><th class="col-tax">Pajak</th><th class="num" style="width:140px">Subtotal</th><th class="col-x"></th></tr></thead><tbody data-lines></tbody></table></div>
      <dl class="totals" data-totals></dl></div>
    <div class="grid g-2">
      <div class="card"><div class="card-body"><div class="field"><label>Catatan untuk customer</label><textarea class="input" name="notes" maxlength="5000">${st.notes}</textarea></div></div></div>
      <div class="card"><div class="card-body"><div class="field"><label>Syarat & ketentuan</label><textarea class="input" name="terms" maxlength="5000">${st.terms}</textarea></div></div></div>
    </div>
    ${isQ && (Number(settings.data.quotation_approval_threshold) || Number(settings.data.max_discount_without_approval)) ? html`<div class="callout" style="margin-top:16px">${icon('shield', 'sm')} Quotation ≥ ${money(settings.data.quotation_approval_threshold, currency)}${Number(settings.data.max_discount_without_approval) ? ` atau diskon > ${settings.data.max_discount_without_approval}%` : ''} memerlukan persetujuan sebelum dikirim.</div>` : ''}
  </div>`);

  const linesBody = $('[data-lines]', el);
  const paintLines = () => {
    render(linesBody, st.lines.map((l, i) => html`<tr data-line="${i}">
      <td class="col-desc"><div class="lookup" data-lookup="product_${i}"><input type="hidden" name="product_${i}" value="${l.product_id || ''}"><input class="input sm" data-lookup-input placeholder="Cari produk / SKU…" value="${l.product_id ? l.product_label || l.description : ''}"></div>
        <input class="input sm" style="margin-top:4px" data-f="description" placeholder="Deskripsi" value="${l.description}" maxlength="1000"></td>
      <td><input class="input sm num" type="number" min="0" step="any" data-f="quantity" value="${l.quantity}"></td>
      <td><input class="input sm" data-f="uom_name" list="uom-list" value="${l.uom_name || ''}" maxlength="60"></td>
      <td><input class="input sm num" type="number" min="0" step="any" data-f="unit_price" value="${l.unit_price}"></td>
      <td><input class="input sm num" type="number" min="0" max="100" step="any" data-f="discount_percent" value="${l.discount_percent || 0}"></td>
      <td><select class="input sm" data-f="tax_id"><option value="">Tanpa pajak</option>${cat.taxes.map((t) => html`<option value="${t.id}" ${t.id === l.tax_id ? raw('selected') : ''}>${t.name}</option>`)}</select></td>
      <td class="num" data-sub>${money(computeLine(l, cat.taxes).untaxed, currency)}</td>
      <td><button class="btn ghost sm icon" data-remove="${i}" aria-label="Hapus baris" ${st.lines.length === 1 ? raw('disabled') : ''}>${icon('trash', 'sm')}</button></td></tr>`));
    st.lines.forEach((l, i) => attachLookup($(`[data-lookup="product_${i}"]`, linesBody), {
      lookup: productLookup,
      onSelect: (it) => {
        if (!it) { l.product_id = ''; return; }
        const p = it.raw;
        Object.assign(l, { product_id: p.id, product_label: it.label, description: p.name, unit_price: Number(p.sale_price), uom_name: p.uom_name || '', tax_id: p.tax_id || '' });
        paintLines();
      },
    }));
    paintTotals();
  };
  const paintTotals = () => {
    const t = st.lines.reduce((a, l) => { const c = computeLine(l, cat.taxes); a.untaxed += c.untaxed; a.tax += c.tax; a.disc += c.disc; return a; }, { untaxed: 0, tax: 0, disc: 0 });
    render($('[data-totals]', el), html`<dt>Subtotal</dt><dd>${money(t.untaxed + t.disc, currency)}</dd>${t.disc ? html`<dt>Diskon</dt><dd>− ${money(t.disc, currency)}</dd>` : ''}<dt>DPP</dt><dd>${money(t.untaxed, currency)}</dd><dt>Pajak</dt><dd>${money(t.tax, currency)}</dd><dt class="grand">Total</dt><dd class="grand">${money(t.untaxed + t.tax, currency)}</dd>`);
  };
  if (!$('#uom-list')) { const dl = document.createElement('datalist'); dl.id = 'uom-list'; dl.innerHTML = cat.uoms.map((u) => `<option value="${esc(u.name)}">`).join(''); document.body.appendChild(dl); }
  paintLines();

  linesBody.addEventListener('input', (e) => {
    const tr = e.target.closest('[data-line]'); const f = e.target.dataset.f; if (!tr || !f) return;
    const l = st.lines[Number(tr.dataset.line)];
    l[f] = ['quantity', 'unit_price', 'discount_percent'].includes(f) ? Number(e.target.value) : e.target.value;
    $('[data-sub]', tr).textContent = money(computeLine(l, cat.taxes).untaxed, currency);
    paintTotals();
  });
  linesBody.addEventListener('change', (e) => { if (e.target.dataset.f === 'tax_id') { st.lines[Number(e.target.closest('[data-line]').dataset.line)].tax_id = e.target.value; paintTotals(); } });
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-add-line]')) { st.lines.push(emptyLine()); paintLines(); $$('[data-line] [data-lookup-input]', el).at(-1)?.focus(); }
    const rm = e.target.closest('[data-remove]'); if (rm) { st.lines.splice(Number(rm.dataset.remove), 1); paintLines(); }
  });

  // Customer → opportunities.
  const oppSelect = $('[name=opportunity_id]', el);
  const loadOpps = async () => {
    if (!oppSelect) return;
    const id = $('[name=customer_id]', el).value;
    const list = id ? (await api('/api/sales/lookup/opportunities' + qs({ customer_id: id }))).data : [];
    render(oppSelect, html`<option value="">— Tanpa opportunity —</option>${list.map((o) => html`<option value="${o.id}" ${o.id === st.opportunity_id ? raw('selected') : ''}>${o.name} · ${o.stage}</option>`)}${st.opportunity_id && !list.find((o) => o.id === st.opportunity_id) && doc?.opportunity_name ? html`<option value="${st.opportunity_id}" selected>${doc.opportunity_name}</option>` : ''}`);
  };
  attachLookup($('[data-lookup=customer_id]', el), { lookup: customerLookup, onSelect: () => { st.opportunity_id = ''; loadOpps(); } });
  loadOpps();

  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const v = (n) => $(`[name=${n}]`, el)?.value?.trim() ?? '';
    const err = $('[data-err]', el);
    const lines = st.lines.filter((l) => l.description || l.product_id).map((l) => ({ product_id: l.product_id || undefined, description: l.description, quantity: l.quantity, uom_name: l.uom_name, unit_price: l.unit_price, discount_percent: l.discount_percent, tax_id: l.tax_id || undefined }));
    const problems = [];
    if (!v('customer_id')) problems.push('Pilih customer.');
    if (!lines.length) problems.push('Isi minimal satu baris produk/jasa.');
    if (!isQ && !v('direct_reason')) problems.push('Isi alasan order langsung.');
    if (problems.length) { err.textContent = problems.join(' '); err.classList.remove('hidden'); window.scrollTo({ top: 0 }); return; }
    const body = { customer_id: v('customer_id'), contact_name: v('contact_name'), salesperson_id: v('salesperson_id'), payment_term_id: v('payment_term_id') || undefined, notes: v('notes'), terms: v('terms'), lines };
    try {
      if (isQ) {
        Object.assign(body, { opportunity_id: v('opportunity_id') || undefined, quotation_date: v('quotation_date') || undefined, valid_until: v('valid_until') || undefined });
        const r = doc ? await api(`/api/sales/quotations/${doc.id}`, { method: 'PUT', body }) : await api('/api/sales/quotations', { method: 'POST', body });
        toast(doc ? 'Quotation diperbarui' : `Quotation ${r.data.number} dibuat`);
        navigate(`/sales/quotations/${r.data.id}`, { replace: true });
      } else {
        Object.assign(body, { direct_reason: v('direct_reason'), order_date: v('order_date') || undefined, commitment_date: v('commitment_date') || undefined, customer_reference: v('customer_reference') });
        const r = await api('/api/sales/orders', { method: 'POST', body });
        toast(`Sales Order ${r.data.number} dikonfirmasi`);
        navigate(`/sales/orders/${r.data.id}`, { replace: true });
      }
    } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); window.scrollTo({ top: 0 }); }
  }));
}

export const newQuotation = (el) => docEditor(el, { kind: 'quotation' });
export const newOrder = (el) => docEditor(el, { kind: 'order' });
export async function editQuotation(el, id) {
  try { const d = (await api(`/api/sales/quotations/${id}`)).data; if (d.status !== 'draft') { navigate(`/sales/quotations/${id}`, { replace: true }); return; } docEditor(el, { kind: 'quotation', doc: d }); }
  catch (e) { render(el, html`<div class="page">${errorState(e.message, false)}</div>`); }
}

// -------------------------------------------------------- document views
function steps(list, current) {
  const idx = list.findIndex((s) => s.key === current);
  return html`<div class="steps" aria-label="Status dokumen">${list.map((s, i) => html`<span class="step ${i < idx ? 'done' : i === idx ? 'current' : ''}">${s.label}</span>`)}</div>`;
}

function linesTable(lines, currency, { extra = [] } = {}) {
  return html`<div class="table-wrap"><table class="data"><thead><tr><th>Produk / deskripsi</th><th class="num">Qty</th>${extra.map((x) => html`<th class="num">${x.label}</th>`)}<th class="num">Harga</th><th class="num">Disk.</th><th>Pajak</th><th class="num">Subtotal</th></tr></thead>
    <tbody>${lines.map((l) => html`<tr><td><b>${l.description}</b></td><td class="num nowrap">${fmt.qty(l.quantity)} ${l.uom_name}</td>${extra.map((x) => html`<td class="num">${x.render(l)}</td>`)}<td class="num">${money(l.unit_price, currency)}</td><td class="num">${Number(l.discount_percent) ? `${fmt.number(l.discount_percent, 2)}%` : '—'}</td><td>${l.tax_name || '—'}</td><td class="num"><b>${money(l.amount_untaxed, currency)}</b></td></tr>`)}</tbody></table></div>`;
}
function totalsBlock(d) {
  return html`<dl class="totals"><dt>Subtotal</dt><dd>${money(Number(d.amount_untaxed) + Number(d.amount_discount), d.currency)}</dd>${Number(d.amount_discount) ? html`<dt>Diskon</dt><dd>− ${money(d.amount_discount, d.currency)}</dd>` : ''}<dt>DPP</dt><dd>${money(d.amount_untaxed, d.currency)}</dd><dt>Pajak</dt><dd>${money(d.amount_tax, d.currency)}</dd><dt class="grand">Total</dt><dd class="grand">${money(d.amount_total, d.currency)}</dd></dl>`;
}
function partyBlock(d, extra) {
  return html`<dl class="kv"><dt>Customer</dt><dd>${canUse('crm') ? html`<a href="/crm/customers/${d.customer_id}">${d.customer_name}</a>` : d.customer_name}</dd>
    ${d.contact_name ? html`<dt>Kontak</dt><dd>${d.contact_name}</dd>` : ''}${d.customer_email ? html`<dt>Email</dt><dd>${d.customer_email}</dd>` : ''}${d.customer_address ? html`<dt>Alamat</dt><dd>${d.customer_address}</dd>` : ''}${extra || ''}</dl>`;
}
async function act(url, body, msg) { const r = await api(url, { method: 'POST', body: body || {} }); toast(msg); return r; }

export async function quotationView(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/sales/quotations/${id}`)).data; } catch (e) { render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Quotations', href: '/sales/quotations' }), title: 'Quotation' })}<div class="card">${errorState(e.message, false)}</div></div>`); return; }
  const s = d.status; const ds = d.display_status;
  const A = [];
  const upd = can(M, 'update');
  if (s === 'draft' && upd) A.push(html`<a class="btn" href="/sales/quotations/${id}/edit">${icon('edit', 'sm')} Ubah</a>`);
  if (s === 'draft' && d.approval_required && upd) A.push(html`<button class="btn primary" data-a="request_approval">${icon('shield', 'sm')} Ajukan persetujuan</button>`);
  if (s === 'pending_approval' && can(M, 'approve') && actionAllowed('sales.quotations.approve')) A.push(html`<button class="btn" data-a="reject_approval">Kembalikan</button><button class="btn primary" data-a="approve">${icon('check', 'sm')} Setujui</button>`);
  if (['draft', 'approved', 'sent'].includes(s) && ds !== 'expired' && upd && (!d.approval_required || d.approved_at)) {
    if (s !== 'sent') A.push(html`<button class="btn" data-a="send">${icon('send', 'sm')} Tandai terkirim</button>`);
    A.push(html`<button class="btn primary" data-a="confirm">${icon('checkCircle', 'sm')} Konfirmasi jadi SO</button>`);
  }
  if (['sent', 'approved', 'rejected', 'pending_approval'].includes(s) && upd) A.push(html`<button class="btn" data-a="revise">${icon('edit', 'sm')} Revisi</button>`);
  A.push(html`<a class="btn" href="/sales/quotations/${id}/print" target="_blank">${icon('printer', 'sm')} Cetak / PDF</a>`);
  if (['draft', 'approved', 'sent'].includes(s) && can(M, 'update')) A.push(html`<button class="btn" data-email-doc="quotations" data-id="${id}">${icon('mail', 'sm')} Kirim email</button>`);
  const more = [];
  if (['sent', 'approved'].includes(s) && upd) more.push(['mark_rejected', 'Ditolak customer']);
  if (['draft', 'pending_approval', 'approved', 'sent'].includes(s) && upd) more.push(['cancel', 'Batalkan']);
  if (['cancelled', 'rejected'].includes(s) && upd) more.push(['reset_to_draft', 'Kembalikan ke draft']);
  if (can(M, 'create')) more.push(['duplicate', 'Duplikat']);

  const flow = [{ key: 'draft', label: 'Draft' }, ...(d.approval_required ? [{ key: 'pending_approval', label: 'Persetujuan' }, { key: 'approved', label: 'Disetujui' }] : []), { key: 'sent', label: 'Terkirim' }, { key: 'accepted', label: 'Sales Order' }];
  render(el, html`<div class="page">
    ${pageHeader({ crumbs: crumbs({ label: 'Quotations', href: '/sales/quotations' }, { label: d.number }), title: html`${d.number}`, description: `${d.customer_name} · ${money(d.amount_total, d.currency)}`, actions: html`${A}${more.length ? html`<button class="btn icon" data-more aria-label="Aksi lain">${icon('more')}</button>` : ''}` })}
    ${ds === 'expired' ? html`<div class="callout amber" style="margin-bottom:14px">${icon('clock', 'sm')} Quotation kedaluwarsa sejak ${fmt.date(d.valid_until)}. Buat revisi dengan masa berlaku baru.</div>` : ''}
    ${s === 'draft' && d.status_reason ? html`<div class="callout amber" style="margin-bottom:14px">${icon('info', 'sm')} Dikembalikan oleh approver: ${d.status_reason}</div>` : ''}
    ${['rejected', 'cancelled'].includes(s) && d.status_reason ? html`<div class="callout red" style="margin-bottom:14px">${icon('xCircle', 'sm')} ${Q_STATUS[s]}: ${d.status_reason}</div>` : ''}
    ${s === 'accepted' && d.order_id ? html`<div class="callout green" style="margin-bottom:14px">${icon('checkCircle', 'sm')} Dikonfirmasi menjadi <a href="/sales/orders/${d.order_id}">${d.order_number}</a>.</div>` : ''}
    ${s === 'superseded' ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Quotation ini sudah direvisi. ${d.revisions.filter((r) => r.revision > d.revision).map((r) => html`<a href="/sales/quotations/${r.id}">${r.number}</a> `)}</div>` : ''}
    ${s === 'draft' && d.approval_required ? html`<div class="callout" style="margin-bottom:14px">${icon('shield', 'sm')} Quotation ini memerlukan persetujuan (nilai atau diskon melebihi batas) sebelum dikirim atau dikonfirmasi.</div>` : ''}
    <div class="grid g-main">
      <div class="stack"><div class="card">
        <div class="doc-bar">${['cancelled', 'rejected', 'superseded', 'expired'].includes(ds) ? statusBadge(ds, Q_STATUS[ds]) : steps(flow, s)}<span class="muted small">Revisi ${d.revision}</span></div>
        <div class="card-body"><div class="doc-meta">${partyBlock(d, d.opportunity_id ? html`<dt>Opportunity</dt><dd>${canUse('crm') ? html`<a href="/crm/opportunities/${d.opportunity_id}">${d.opportunity_name}</a>` : d.opportunity_name}</dd>` : '')}
          <dl class="kv"><dt>Tanggal</dt><dd>${fmt.date(d.quotation_date)}</dd><dt>Berlaku sampai</dt><dd>${fmt.date(d.valid_until)}</dd><dt>Payment term</dt><dd>${d.payment_term_name || '—'}</dd><dt>Salesperson</dt><dd>${d.salesperson_name || '—'}</dd>${d.approved_at ? html`<dt>Disetujui</dt><dd>${d.approved_by_name} · ${fmt.date(d.approved_at)}</dd>` : ''}</dl></div></div>
        ${linesTable(d.lines, d.currency)}${totalsBlock(d)}
        ${d.notes || d.terms ? html`<div class="card-body" style="border-top:1px solid var(--border)">${d.notes ? html`<p class="section-title">Catatan</p><p style="white-space:pre-wrap;margin-top:0">${d.notes}</p>` : ''}${d.terms ? html`<p class="section-title">Syarat & ketentuan</p><p style="white-space:pre-wrap;margin:0" class="muted">${d.terms}</p>` : ''}</div>` : ''}
      </div></div>
      <div class="stack">
        ${d.revisions.length ? html`<div class="card"><div class="card-head"><h3>Riwayat revisi</h3></div><div class="card-body flush"><ul class="list-plain">${d.revisions.map((r) => html`<li><a class="li-link" href="/sales/quotations/${r.id}"><b>${r.number}</b><span class="grow"></span>${statusBadge(r.status, Q_STATUS[r.status])}</a></li>`)}</ul></div></div>` : ''}
        <div class="card"><div class="card-head"><h3>Riwayat dokumen</h3></div><div class="card-body">${timeline(d.events)}</div></div>
      </div>
    </div></div>`);

  const reload = () => quotationView(el, id);
  const run = async (action, button) => {
    const needReason = ['reject_approval', 'mark_rejected', 'cancel'].includes(action);
    let body = {};
    if (needReason) {
      const titles = { reject_approval: 'Kembalikan untuk perbaikan', mark_rejected: 'Ditolak customer', cancel: 'Batalkan quotation' };
      const ok = await confirmDialog({ title: titles[action], message: action === 'cancel' ? 'Quotation dibatalkan dan tidak dapat dikonfirmasi lagi (bisa dikembalikan ke draft).' : 'Alasan dicatat di riwayat dokumen.', reason: true, danger: action === 'cancel', confirmLabel: titles[action] });
      if (!ok) return; body = { reason: ok.reason };
    }
    if (action === 'confirm') {
      const m = await new Promise((resolve) => {
        let done = false;
        const dlg = openModal({ title: 'Konfirmasi menjadi Sales Order', body: html`<p style="margin-top:0">Quotation <b>${d.number}</b> (${money(d.amount_total, d.currency)}) akan menjadi Sales Order.${d.opportunity_id ? ' Opportunity terkait akan ditandai menang.' : ''}</p>
          <div class="form-grid"><div class="field"><label>No. PO customer</label><input class="input" name="customer_reference" maxlength="120"></div><div class="field"><label>Tanggal komitmen kirim</label><input class="input" type="date" name="commitment_date"></div></div>`,
        footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>${icon('checkCircle', 'sm')} Konfirmasi</button>`, onClose: () => { if (!done) resolve(null); } });
        $('[data-ok]', dlg.el).addEventListener('click', () => { done = true; const r = { customer_reference: $('[name=customer_reference]', dlg.el).value, commitment_date: $('[name=commitment_date]', dlg.el).value || undefined }; dlg.close(); resolve(r); });
      });
      if (!m) return; body = m;
    }
    if (action === 'send') body = { channel: 'manual' };
    await busy(button, async () => {
      const labels = { request_approval: 'Persetujuan diminta', approve: 'Quotation disetujui', reject_approval: 'Dikembalikan ke draft', send: 'Ditandai terkirim', confirm: 'Sales Order dibuat', mark_rejected: 'Ditandai ditolak', cancel: 'Quotation dibatalkan', reset_to_draft: 'Kembali ke draft', revise: 'Revisi dibuat', duplicate: 'Duplikat dibuat' };
      const r = await act(`/api/sales/quotations/${id}/actions/${action}`, body, labels[action]);
      if (action === 'confirm') navigate(`/sales/orders/${r.data.order_id}`);
      else if (['revise', 'duplicate'].includes(action)) navigate(`/sales/quotations/${r.data.id}/edit`);
      else reload();
    });
  };
  el.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', () => run(b.dataset.a, b)));
  $('[data-more]', el)?.addEventListener('click', async (e) => {
    const { openMenu } = await import('../core.js');
    openMenu(e.currentTarget, more.map(([a, label]) => ({ label, icon: a === 'cancel' ? 'xCircle' : a === 'duplicate' ? 'copy' : 'restore', action: () => run(a) })));
  });
}

export async function orderView(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/sales/orders/${id}`)).data; } catch (e) { render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Sales Orders', href: '/sales/orders' }), title: 'Sales Order' })}<div class="card">${errorState(e.message, false)}</div></div>`); return; }
  const upd = can(M, 'update');
  const toDeliver = d.lines.some((l) => l.qty_to_deliver > 0 && !l.delivered_by_inventory);
  const toInvoice = d.lines.some((l) => l.qty_to_invoice > 0);
  const A = [];
  if (d.status !== 'cancelled' && upd && toDeliver) A.push(html`<button class="btn" data-deliver>${icon('truck', 'sm')} Catat pengiriman</button>`);
  if (d.status !== 'cancelled' && upd && toInvoice) A.push(html`<button class="btn primary" data-invoice>${icon('receipt', 'sm')} Buat invoice</button>`);
  A.push(html`<a class="btn" href="/sales/orders/${id}/print" target="_blank">${icon('printer', 'sm')} Cetak</a>`);
  if (can(M, 'update')) A.push(html`<button class="btn" data-email-doc="orders" data-id="${id}">${icon('mail', 'sm')} Kirim email</button>`);
  if (d.status === 'confirmed' && upd && actionAllowed('sales.orders.cancel') && !d.deliveries.length && !d.invoices.some((i) => i.status === 'posted')) A.push(html`<button class="btn ghost" data-cancel>${icon('xCircle', 'sm')} Batalkan</button>`);
  render(el, html`<div class="page">
    ${pageHeader({ crumbs: crumbs({ label: 'Sales Orders', href: '/sales/orders' }, { label: d.number }), title: d.number, description: `${d.customer_name} · ${money(d.amount_total, d.currency)}`, actions: html`${A}` })}
    ${d.status === 'cancelled' ? html`<div class="callout red" style="margin-bottom:14px">${icon('xCircle', 'sm')} Dibatalkan: ${d.status_reason}</div>` : ''}
    ${d.direct_reason ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Order langsung tanpa quotation: ${d.direct_reason}</div>` : ''}
    <div class="grid g-main">
      <div class="stack"><div class="card">
        <div class="doc-bar"><div class="row wrap">${statusBadge(d.status, O_STATUS[d.status])}${statusBadge(d.delivery_status, DELIVERY[d.delivery_status])}${statusBadge(d.invoice_status, INVOICING[d.invoice_status])}</div>${d.quotation_id ? html`<a class="small" href="/sales/quotations/${d.quotation_id}">Dari ${d.quotation_number}</a>` : ''}</div>
        <div class="card-body"><div class="doc-meta">${partyBlock(d, d.customer_reference ? html`<dt>PO customer</dt><dd>${d.customer_reference}</dd>` : '')}
          <dl class="kv"><dt>Tanggal order</dt><dd>${fmt.date(d.order_date)}</dd><dt>Komitmen kirim</dt><dd>${fmt.date(d.commitment_date)}</dd><dt>Payment term</dt><dd>${d.payment_term_name || '—'}</dd><dt>Salesperson</dt><dd>${d.salesperson_name || '—'}</dd></dl></div></div>
        ${linesTable(d.lines, d.currency, { extra: [{ label: 'Terkirim', render: (l) => fmt.qty(l.qty_delivered) }, { label: 'Tertagih', render: (l) => fmt.qty(l.qty_invoiced) }] })}${totalsBlock(d)}
      </div>
      ${d.inventory_enabled && canUse('inventory') ? html`<div class="card"><div class="card-head"><div><h3>Delivery Order (Inventory)</h3><p>Barang stok dikirim dan divalidasi di modul Inventory</p></div></div><div class="card-body flush" data-dos><p class="muted small" style="padding:14px 18px;margin:0">Memuat…</p></div></div>` : ''}
      <div class="card"><div class="card-head"><h3>Pengiriman</h3></div><div class="card-body flush">${d.deliveries.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>No.</th><th>Tanggal</th><th>Referensi</th><th>Oleh</th></tr></thead><tbody>${d.deliveries.map((x) => html`<tr><td><b>${x.number}</b></td><td>${fmt.date(x.delivery_date)}</td><td>${x.reference || '—'}</td><td>${x.created_by_name || '—'}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada pengiriman.</p>`}</div></div>
      <div class="card"><div class="card-head"><h3>Invoice</h3></div><div class="card-body flush">${d.invoices.length ? html`<div class="table-wrap"><table class="data"><tbody>${d.invoices.map((i) => html`<tr class="clickable" data-href="/sales/invoices/${i.id}"><td><b>${i.number || 'Draft'}</b><div class="secondary-text">${i.move_type === 'credit_note' ? 'Credit note' : 'Invoice'}</div></td><td>${fmt.date(i.invoice_date)}</td><td>${i.status === 'posted' ? statusBadge(i.payment_state, PAY[i.payment_state]) : statusBadge(i.status, i.status === 'draft' ? 'Draft' : 'Dibatalkan')}</td><td class="num">${money(i.amount_total, d.currency)}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada invoice.</p>`}</div></div>
      </div>
      <div class="stack">
        ${d.status !== 'cancelled' && upd ? html`<div class="card"><div class="card-head"><h3>Info pengiriman</h3></div><div class="card-body"><form data-info class="stack" style="gap:12px">
          <div class="field"><label>No. PO customer</label><input class="input" name="customer_reference" value="${d.customer_reference}" maxlength="120"></div>
          <div class="field"><label>Komitmen kirim</label><input class="input" type="date" name="commitment_date" value="${d.commitment_date || ''}"></div>
          <div class="field"><label>Catatan</label><textarea class="input" name="notes">${d.notes}</textarea></div><button class="btn">Simpan</button></form></div></div>` : ''}
        <div class="card"><div class="card-head"><h3>Riwayat dokumen</h3></div><div class="card-body">${timeline(d.events)}</div></div>
      </div>
    </div></div>`);
  bindRowLinks(el);
  const dos = $('[data-dos]', el);
  if (dos) {
    api('/api/inventory/operations' + qs({ source_document_id: id, limit: 20 })).then((r) => render(dos, r.data.length ? html`<div class="table-wrap"><table class="data"><tbody>${r.data.map((o) => html`<tr class="clickable" data-href="/inventory/operations/${o.id}"><td><b>${o.number}</b>${o.backorder_of_number ? html`<div class="secondary-text">Backorder ${o.backorder_of_number}</div>` : ''}</td><td>${o.source_code} → ${o.destination_code}</td><td>${fmt.date(o.done_at || o.scheduled_date)}</td><td>${statusBadge(o.status === 'ready' ? 'sent' : o.status === 'done' ? 'done' : o.status, { draft: 'Draft', ready: 'Siap dikirim', done: 'Terkirim', cancelled: 'Dibatalkan' }[o.status])}</td></tr>`)}</tbody></table></div>`
      : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada barang stok pada order ini.</p>`)).catch(() => render(dos, html`<p class="muted small" style="padding:14px 18px;margin:0">Data Inventory tidak dapat dimuat.</p>`));
  }
  const reload = () => orderView(el, id);
  $('[data-info]', el)?.addEventListener('submit', async (e) => {
    e.preventDefault(); const f = e.currentTarget;
    try { await api(`/api/sales/orders/${id}`, { method: 'PUT', body: { customer_reference: f.customer_reference.value, commitment_date: f.commitment_date.value || undefined, notes: f.notes.value } }); toast('Info order disimpan'); reload(); } catch (err) { toastError(err); }
  });
  $('[data-invoice]', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => { const r = await act(`/api/sales/orders/${id}/actions/create_invoice`, {}, 'Invoice draft dibuat'); navigate(`/sales/invoices/${r.data.invoice_id}`); }));
  $('[data-cancel]', el)?.addEventListener('click', async () => {
    const ok = await confirmDialog({ title: 'Batalkan Sales Order?', message: 'Order yang belum dikirim/ditagih dapat dibatalkan. Invoice draft ikut dibatalkan.', reason: true, danger: true, confirmLabel: 'Batalkan order' });
    if (ok) { try { await act(`/api/sales/orders/${id}/actions/cancel`, { reason: ok.reason }, 'Sales Order dibatalkan'); reload(); } catch (err) { toastError(err); } }
  });
  $('[data-deliver]', el)?.addEventListener('click', () => {
    const lines = d.lines.filter((l) => l.qty_to_deliver > 0 && !l.delivered_by_inventory);
    const m = openModal({ title: 'Catat pengiriman', wide: true,
      body: html`<div class="form-grid" style="margin-bottom:14px"><div class="field"><label>Tanggal kirim</label><input class="input" type="date" name="delivery_date" value="${today()}"></div><div class="field"><label>Referensi (surat jalan / resi)</label><input class="input" name="reference" maxlength="120"></div></div>
        <div class="table-wrap"><table class="data"><thead><tr><th>Produk</th><th class="num">Dipesan</th><th class="num">Sisa</th><th class="num" style="width:140px">Dikirim sekarang</th></tr></thead><tbody>${lines.map((l) => html`<tr><td>${l.description}</td><td class="num">${fmt.qty(l.quantity)}</td><td class="num">${fmt.qty(l.qty_to_deliver)}</td><td><input class="input sm num" type="number" min="0" max="${l.qty_to_deliver}" step="any" data-line="${l.id}" value="${l.qty_to_deliver}"></td></tr>`)}</tbody></table></div>
        <div class="callout red hidden" data-err style="margin-top:12px"></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>${icon('truck', 'sm')} Simpan pengiriman</button>` });
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const body = { delivery_date: $('[name=delivery_date]', m.el).value, reference: $('[name=reference]', m.el).value, lines: $$('[data-line]', m.el).map((i) => ({ order_line_id: i.dataset.line, quantity: Number(i.value) || 0 })) };
      try { const r = await act(`/api/sales/orders/${id}/actions/register_delivery`, body, 'Pengiriman dicatat'); m.close(); toast(`${r.data.delivery_number} tersimpan`); reload(); }
      catch (err) { const b = $('[data-err]', m.el); b.textContent = err.message; b.classList.remove('hidden'); }
    }));
  });
}

export async function invoiceView(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/sales/invoices/${id}`)).data; } catch (e) { render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Invoices', href: '/sales/invoices' }), title: 'Invoice' })}<div class="card">${errorState(e.message, false)}</div></div>`); return; }
  const upd = can(M, 'update');
  const isCN = d.move_type === 'credit_note';
  const label = isCN ? 'Credit Note' : 'Invoice';
  const A = [];
  if (d.status === 'draft' && upd) A.push(html`${actionAllowed('sales.invoices.cancel') ? html`<button class="btn" data-cancel-draft>Batalkan draft</button>` : ''}${actionAllowed('sales.invoices.post') ? html`<button class="btn primary" data-post>${icon('check', 'sm')} Posting invoice</button>` : ''}`);
  if (d.status === 'posted' && !isCN && ['not_paid', 'partial'].includes(d.payment_state) && upd && actionAllowed('sales.payments.register')) A.push(html`<button class="btn primary" data-pay>${icon('money', 'sm')} Catat pembayaran</button>`);
  if (d.status !== 'draft') A.push(html`<a class="btn" href="/sales/invoices/${id}/print" target="_blank">${icon('printer', 'sm')} Cetak / PDF</a>`);
  if (d.status === 'posted' && can(M, 'update')) A.push(html`<button class="btn" data-email-doc="invoices" data-id="${id}">${icon('mail', 'sm')} Kirim email</button>`);
  if (d.status === 'posted' && !isCN && d.payment_state === 'not_paid' && can(M, 'approve') && actionAllowed('sales.invoices.credit_note')) A.push(html`<button class="btn ghost" data-credit>${icon('restore', 'sm')} Credit note</button>`);
  const stateBadge = d.status === 'posted' ? (d.overdue ? statusBadge('expired', 'Lewat jatuh tempo') : statusBadge(d.payment_state, PAY[d.payment_state])) : statusBadge(d.status, d.status === 'draft' ? 'Draft' : 'Dibatalkan');
  render(el, html`<div class="page">
    ${pageHeader({ crumbs: crumbs({ label: 'Invoices', href: '/sales/invoices' }, { label: d.number || 'Draft' }), title: d.number || `${label} draft`, description: `${d.customer_name} · ${money(d.amount_total, d.currency)}`, actions: html`${A}` })}
    ${d.status === 'draft' ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Invoice draft belum bernomor dan belum menjadi piutang. Setelah diposting, invoice tidak dapat diubah — koreksi dilakukan dengan credit note.</div>` : ''}
    ${d.payment_state === 'reversed' && d.credit_note ? html`<div class="callout amber" style="margin-bottom:14px">${icon('restore', 'sm')} Dibalik dengan <a href="/sales/invoices/${d.credit_note.id}">${d.credit_note.number}</a>: ${d.status_reason}</div>` : ''}
    ${isCN ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Credit note untuk <a href="/sales/invoices/${d.reversed_invoice_id}">${d.reversed_invoice_number}</a>: ${d.status_reason}</div>` : ''}
    <div class="grid g-main">
      <div class="stack"><div class="card">
        <div class="doc-bar"><div class="row">${stateBadge}<span class="badge plain">${label}</span></div>${d.order_id ? html`<a class="small" href="/sales/orders/${d.order_id}">Dari ${d.order_number}</a>` : ''}</div>
        <div class="card-body"><div class="doc-meta">${partyBlock(d)}
          <dl class="kv"><dt>Tanggal</dt><dd>${fmt.date(d.invoice_date)}</dd><dt>Jatuh tempo</dt><dd style="${d.overdue ? 'color:var(--red)' : ''}">${fmt.date(d.due_date)}</dd><dt>Payment term</dt><dd>${d.payment_term_name || '—'}</dd>${d.posted_at ? html`<dt>Diposting</dt><dd>${d.posted_by_name || ''} · ${fmt.date(d.posted_at)}</dd>` : ''}</dl></div>
          ${d.status === 'draft' && upd ? html`<form data-dates class="row wrap" style="margin-top:16px;align-items:flex-end"><div class="field"><label>Tanggal invoice</label><input class="input" type="date" name="invoice_date" value="${d.invoice_date}"></div><div class="field"><label>Jatuh tempo</label><input class="input" type="date" name="due_date" value="${d.due_date}"></div><button class="btn">Simpan tanggal</button></form>` : ''}</div>
        ${linesTable(d.lines, d.currency)}${totalsBlock(d)}
        ${d.status === 'posted' && !isCN ? html`<dl class="totals" style="padding-top:0"><dt>Dibayar</dt><dd>${money(d.amount_paid, d.currency)}</dd><dt class="grand">Sisa tagihan</dt><dd class="grand" style="color:${Number(d.amount_residual) ? 'var(--amber)' : 'var(--green)'}">${money(d.amount_residual, d.currency)}</dd></dl>` : ''}
        ${d.notes ? html`<div class="card-body" style="border-top:1px solid var(--border)"><p class="section-title">Catatan</p><p style="margin:0;white-space:pre-wrap">${d.notes}</p></div>` : ''}
      </div>
      ${!isCN && d.status === 'posted' ? html`<div class="card"><div class="card-head"><h3>Pembayaran</h3></div><div class="card-body flush">${d.payments.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>No.</th><th>Tanggal</th><th>Metode</th><th>Status</th><th class="num">Jumlah</th></tr></thead><tbody>${d.payments.map((p) => html`<tr><td><b>${p.number}</b><div class="secondary-text">${p.reference || ''}</div></td><td>${fmt.date(p.payment_date)}</td><td>${METHODS[p.method]}</td><td>${statusBadge(p.status === 'posted' ? 'paid' : 'cancelled', p.status === 'posted' ? 'Tercatat' : 'Dibatalkan')}</td><td class="num">${money(p.amount, d.currency)}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada pembayaran.</p>`}</div></div>` : ''}
      </div>
      <div class="card"><div class="card-head"><h3>Riwayat dokumen</h3></div><div class="card-body">${timeline(d.events)}</div></div>
    </div></div>`);
  const reload = () => invoiceView(el, id);
  $('[data-dates]', el)?.addEventListener('submit', async (e) => { e.preventDefault(); const f = e.currentTarget; try { await api(`/api/sales/invoices/${id}`, { method: 'PUT', body: { invoice_date: f.invoice_date.value, due_date: f.due_date.value, notes: d.notes } }); toast('Tanggal disimpan'); reload(); } catch (err) { toastError(err); } });
  $('[data-post]', el)?.addEventListener('click', async (e) => {
    const b = e.currentTarget;
    if (!(await confirmDialog({ title: 'Posting invoice?', message: `Invoice senilai ${money(d.amount_total, d.currency)} akan diberi nomor dan menjadi piutang. Setelah diposting tidak dapat diubah.`, confirmLabel: 'Posting' }))) return;
    busy(b, async () => { const r = await act(`/api/sales/invoices/${id}/actions/post`, {}, 'Invoice diposting'); toast(r.data.number); reload(); });
  });
  $('[data-cancel-draft]', el)?.addEventListener('click', async () => { if (await confirmDialog({ title: 'Batalkan invoice draft?', message: 'Kuantitas akan kembali dapat ditagihkan dari Sales Order.', danger: true, confirmLabel: 'Batalkan' })) { try { await act(`/api/sales/invoices/${id}/actions/cancel`, {}, 'Draft dibatalkan'); reload(); } catch (err) { toastError(err); } } });
  $('[data-credit]', el)?.addEventListener('click', async () => {
    const ok = await confirmDialog({ title: 'Buat credit note', message: `Invoice ${d.number} akan dibalik penuh dengan credit note. Kuantitas pada Sales Order kembali dapat ditagihkan.`, reason: true, reasonLabel: 'Alasan koreksi', confirmLabel: 'Buat credit note', danger: true });
    if (ok) { try { const r = await act(`/api/sales/invoices/${id}/actions/credit_note`, { reason: ok.reason }, 'Credit note dibuat'); navigate(`/sales/invoices/${r.data.credit_note_id}`); } catch (err) { toastError(err); } }
  });
  $('[data-pay]', el)?.addEventListener('click', () => {
    const m = openModal({ title: `Catat pembayaran · ${d.number}`,
      body: html`<div class="form-grid"><div class="field"><label>Jumlah<span class="req">*</span></label><input class="input num" type="number" min="0" step="any" name="amount" value="${Number(d.amount_residual)}"><span class="help">Sisa tagihan ${money(d.amount_residual, d.currency)}</span></div>
        <div class="field"><label>Tanggal bayar</label><input class="input" type="date" name="payment_date" value="${today()}"></div>
        <div class="field"><label>Metode</label><select class="input" name="method">${Object.entries(METHODS).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select></div>
        <div class="field"><label>Referensi</label><input class="input" name="reference" maxlength="120" placeholder="No. transaksi / mutasi"></div></div><div class="callout red hidden" data-err style="margin-top:12px"></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>${icon('money', 'sm')} Simpan pembayaran</button>` });
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const body = { amount: Number($('[name=amount]', m.el).value), payment_date: $('[name=payment_date]', m.el).value, method: $('[name=method]', m.el).value, reference: $('[name=reference]', m.el).value };
      try { await act(`/api/sales/invoices/${id}/actions/register_payment`, body, 'Pembayaran dicatat'); m.close(); reload(); } catch (err) { const b = $('[data-err]', m.el); b.textContent = err.message; b.classList.remove('hidden'); }
    }));
  });
}

// ---------------------------------------------------------------- printing
export async function printDoc(el, kind, id) {
  const url = { quotation: 'quotations', order: 'orders', invoice: 'invoices' }[kind];
  const d = (await api(`/api/sales/${url}/${id}`)).data;
  document.getElementById('app')?.classList.add('no-sidebar');
  const titles = { quotation: 'QUOTATION', order: 'SALES ORDER', invoice: d.move_type === 'credit_note' ? 'CREDIT NOTE' : 'INVOICE' };
  const org = state.me.organization; const p = org.profile || {};
  render(el, html`<div class="no-print" style="padding:14px 24px;display:flex;gap:8px;justify-content:center"><button class="btn primary" data-print>${icon('printer', 'sm')} Cetak / Simpan PDF</button><a class="btn" href="/sales/${url}/${id}">Kembali</a></div>
    <div class="print-doc card" style="margin-bottom:30px">
      <div class="print-head">${letterhead()}
        <div style="text-align:right"><h1>${titles[kind]}</h1><div style="font-weight:700;font-size:15px">${d.number || 'DRAFT'}</div></div></div>
      <div style="display:flex;justify-content:space-between;gap:24px;flex-wrap:wrap"><div><div class="section-title">Kepada</div><b>${d.customer_name}</b>${d.contact_name ? html`<div>Up. ${d.contact_name}</div>` : ''}<div class="muted" style="white-space:pre-wrap">${d.customer_address || ''}</div><div class="muted">${d.customer_email || ''}</div></div>
        <dl class="kv" style="grid-template-columns:130px auto">${kind === 'quotation' ? html`<dt>Tanggal</dt><dd>${fmt.date(d.quotation_date)}</dd><dt>Berlaku s.d.</dt><dd>${fmt.date(d.valid_until)}</dd>` : kind === 'order' ? html`<dt>Tanggal</dt><dd>${fmt.date(d.order_date)}</dd>${d.customer_reference ? html`<dt>PO customer</dt><dd>${d.customer_reference}</dd>` : ''}` : html`<dt>Tanggal</dt><dd>${fmt.date(d.invoice_date)}</dd><dt>Jatuh tempo</dt><dd>${fmt.date(d.due_date)}</dd>${d.order_number ? html`<dt>Sales order</dt><dd>${d.order_number}</dd>` : ''}`}
          ${d.payment_term_name ? html`<dt>Payment term</dt><dd>${d.payment_term_name}</dd>` : ''}${d.salesperson_name ? html`<dt>Sales</dt><dd>${d.salesperson_name}</dd>` : ''}</dl></div>
      <table><thead><tr><th>#</th><th>Deskripsi</th><th style="text-align:right">Qty</th><th style="text-align:right">Harga</th><th style="text-align:right">Disk.</th><th>Pajak</th><th style="text-align:right">Jumlah</th></tr></thead>
        <tbody>${d.lines.map((l, i) => html`<tr><td>${i + 1}</td><td>${l.description}</td><td style="text-align:right">${fmt.qty(l.quantity)} ${l.uom_name}</td><td style="text-align:right">${money(l.unit_price, d.currency)}</td><td style="text-align:right">${Number(l.discount_percent) ? fmt.number(l.discount_percent, 2) + '%' : ''}</td><td>${l.tax_name}</td><td style="text-align:right">${money(l.amount_untaxed, d.currency)}</td></tr>`)}</tbody></table>
      ${totalsBlock(d)}
      ${kind === 'invoice' && d.status === 'posted' && d.move_type === 'invoice' ? html`<dl class="totals" style="padding-top:0"><dt>Dibayar</dt><dd>${money(d.amount_paid, d.currency)}</dd><dt class="grand">Sisa tagihan</dt><dd class="grand">${money(d.amount_residual, d.currency)}</dd></dl>` : ''}
      ${d.notes ? html`<div class="section-title" style="margin-top:20px">Catatan</div><p style="white-space:pre-wrap">${d.notes}</p>` : ''}
      ${d.terms ? html`<div class="section-title" style="margin-top:14px">Syarat & ketentuan</div><p style="white-space:pre-wrap" class="small">${d.terms}</p>` : ''}
      ${kind === 'invoice' && p.bank_accounts ? html`<div class="section-title" style="margin-top:14px">Pembayaran ke</div><p style="white-space:pre-wrap" class="small">${p.bank_accounts}</p>` : ''}
      <div style="display:flex;justify-content:flex-end;margin-top:48px"><div style="text-align:center;min-width:200px"><div class="muted small">Hormat kami,</div><div style="height:64px"></div><div style="border-top:1px solid #999;padding-top:4px">${kind === 'invoice' && p.signatory_name ? p.signatory_name : d.salesperson_name || p.signatory_name || org.name}</div>${kind === 'invoice' && p.signatory_title ? html`<div class="muted small">${p.signatory_title}</div>` : ''}</div></div>
      ${p.document_footer ? html`<p class="muted small" style="margin-top:28px;border-top:1px solid #ddd;padding-top:8px;white-space:pre-wrap;text-align:center">${p.document_footer}</p>` : ''}
    </div>`);
  $('[data-print]', el).addEventListener('click', () => window.print());
}

// ---------------------------------------------------------------- products
const productFields = (cat) => [
  { name: 'sku', label: 'SKU / kode', required: true, placeholder: 'mis. PUMP-001' },
  { name: 'name', label: 'Nama produk / jasa', required: true },
  { name: 'product_type', label: 'Tipe', type: 'select', required: true, options: [{ value: 'goods', label: 'Barang' }, { value: 'service', label: 'Jasa' }], default: 'goods' },
  { name: 'category_id', label: 'Kategori', type: 'select', options: cat.categories.map((c) => ({ value: c.id, label: c.name })) },
  { name: 'sale_price', label: 'Harga jual', type: 'number', min: 0, required: true, money: true },
  // Hidden from the form when the role may not change cost (the server keeps the stored value).
  ...(fieldAccess('sales.cost_price') === 'visible' ? [{ name: 'cost_price', label: 'Harga pokok', type: 'number', min: 0, money: true }] : []),
  { name: 'uom_id', label: 'Satuan', type: 'select', options: cat.uoms.map((u) => ({ value: u.id, label: u.name })) },
  { name: 'tax_id', label: 'Pajak default', type: 'select', options: cat.taxes.map((t) => ({ value: t.id, label: t.name })) },
  { name: 'description', label: 'Deskripsi', type: 'textarea' },
];

export function products(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Produk & Jasa' }), title: 'Produk & Jasa', description: 'Katalog yang dipakai di quotation, order dan invoice.',
    actions: can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Produk baru</button>` : '' })}<div data-table></div></div>`);
  const t = new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nama atau SKU…', defaultSort: 'name', defaultDirection: 'asc',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'active', options: [{ value: 'active', label: 'Aktif' }, { value: 'archived', label: 'Diarsipkan' }, { value: 'all', label: 'Semua' }] },
      { key: 'type', label: 'Tipe', options: [{ value: 'goods', label: 'Barang' }, { value: 'service', label: 'Jasa' }] }],
    columns: [
      { label: 'SKU', sort: 'sku', render: (p) => html`<span class="primary-text">${p.sku}</span>` },
      { label: 'Nama', sort: 'name', render: (p) => html`${p.name}<div class="secondary-text">${p.category_name || ''}</div>` },
      { label: 'Tipe', render: (p) => badge(p.product_type === 'service' ? 'Jasa' : 'Barang', p.product_type === 'service' ? 'violet' : 'teal') },
      { label: 'Satuan', render: (p) => p.uom_name || '—' },
      { label: 'Pajak', render: (p) => p.tax_name || '—' },
      { label: 'Harga jual', sort: 'sale_price', align: 'num', render: (p) => html`<b>${money(p.sale_price)}</b>` },
      { label: 'Status', render: (p) => statusBadge(p.active ? 'Yes' : 'No', p.active ? 'Aktif' : 'Diarsipkan') },
    ],
    fetch: (p, signal) => api('/api/sales/products' + qs(p), { signal }),
    onRowClick: (p) => productDrawer(p.id, () => t.reload()),
    empty: { icon: 'box', title: 'Katalog masih kosong', text: 'Tambahkan produk atau jasa agar quotation lebih cepat dibuat.', action: can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Produk baru</button>` : '' },
  });
  el.addEventListener('click', (e) => { if (e.target.closest('[data-new]')) productDrawer(null, () => t.reload()); });
}

async function productDrawer(id, onSaved) {
  const cat = await catalogs(true);
  const fields = productFields(cat);
  const p = id ? (await api(`/api/sales/products/${id}`)).data : null;
  const editable = p ? can(M, 'update') : can(M, 'create');
  const d = openDrawer({
    title: p ? `${p.sku} · ${p.name}` : 'Produk baru',
    body: html`${p ? html`<div class="grid g-3" style="margin-bottom:16px">${kpiCard({ label: 'Quotation', value: fmt.number(p.usage.quotations) })}${kpiCard({ label: 'Sales order', value: fmt.number(p.usage.orders) })}${kpiCard({ label: 'Qty terjual', value: fmt.qty(p.usage.qty_sold) })}</div>` : ''}
      <form data-form>${formFields(fields, p || { product_type: 'goods' }, { readonly: !editable })}</form><div class="callout red hidden" data-err style="margin-top:14px"></div>
      ${p ? html`<p class="section-title" style="margin-top:20px">Riwayat</p>${timeline(p.events)}` : ''}`,
    footer: html`${p && can(M, 'delete') ? html`<button class="btn ${p.active ? 'danger' : ''}" data-toggle style="margin-right:auto">${p.active ? 'Arsipkan' : 'Aktifkan kembali'}</button>` : ''}<button class="btn" data-close>Tutup</button>${editable ? html`<button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` : ''}`,
  });
  const form = $('[data-form]', d.el);
  $('[data-save]', d.el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const v = collect(form, fields);
    if (!validate(form, fields, v)) return;
    for (const k of ['category_id', 'uom_id', 'tax_id']) if (!v[k]) v[k] = null;
    try { await api(p ? `/api/sales/products/${p.id}` : '/api/sales/products', { method: p ? 'PUT' : 'POST', body: v }); toast(p ? 'Produk disimpan' : 'Produk dibuat'); d.close(); onSaved(); }
    catch (err) { const b = $('[data-err]', d.el); b.textContent = err.message; b.classList.remove('hidden'); }
  }));
  $('[data-toggle]', d.el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api(`/api/sales/products/${p.id}/${p.active ? 'archive' : 'restore'}`, { method: 'POST', body: {} }); toast(p.active ? 'Produk diarsipkan' : 'Produk aktif kembali'); d.close(); onSaved(); }));
}

export async function productPage(el, id) { products(el); productDrawer(id, () => navigate('/sales/products')); }

// ------------------------------------------------------------ configuration
const CATALOGS = {
  taxes: { label: 'Pajak', one: 'Pajak', description: 'Tarif pajak penjualan (mis. PPN). Pajak disalin ke setiap baris dokumen saat disimpan.',
    fields: [{ name: 'name', label: 'Nama', required: true }, { name: 'rate', label: 'Tarif (%)', type: 'number', min: 0, max: 100, required: true }, { name: 'is_default', label: 'Default', type: 'checkbox', checkboxLabel: 'Jadikan default' }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }],
    columns: [{ label: 'Nama', render: (r) => html`<b>${r.name}</b>${r.is_default ? html` ${badge('Default', 'blue')}` : ''}` }, { label: 'Tarif', align: 'num', render: (r) => `${fmt.number(r.rate, 2)}%` }, { label: 'Status', render: (r) => statusBadge(r.active ? 'Yes' : 'No', r.active ? 'Aktif' : 'Nonaktif') }] },
  'payment-terms': { label: 'Payment Terms', one: 'Payment term', description: 'Jangka waktu pembayaran; menentukan jatuh tempo invoice.',
    fields: [{ name: 'name', label: 'Nama', required: true }, { name: 'days', label: 'Jumlah hari', type: 'number', min: 0, max: 365, required: true }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }],
    columns: [{ label: 'Nama', render: (r) => html`<b>${r.name}</b>` }, { label: 'Hari', align: 'num', render: (r) => fmt.number(r.days) }, { label: 'Status', render: (r) => statusBadge(r.active ? 'Yes' : 'No', r.active ? 'Aktif' : 'Nonaktif') }] },
  categories: { label: 'Kategori Produk', one: 'Kategori', fields: [{ name: 'name', label: 'Nama', required: true }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }],
    columns: [{ label: 'Nama', render: (r) => html`<b>${r.name}</b>` }, { label: 'Status', render: (r) => statusBadge(r.active ? 'Yes' : 'No', r.active ? 'Aktif' : 'Nonaktif') }] },
  uoms: { label: 'Satuan', one: 'Satuan', fields: [{ name: 'name', label: 'Nama', required: true }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }],
    columns: [{ label: 'Nama', render: (r) => html`<b>${r.name}</b>` }, { label: 'Status', render: (r) => statusBadge(r.active ? 'Yes' : 'No', r.active ? 'Aktif' : 'Nonaktif') }] },
};

export function catalogPage(el, key) {
  const c = CATALOGS[key];
  if (!c) { render(el, html`<div class="page">${emptyState({ title: 'Konfigurasi tidak ditemukan' })}</div>`); return; }
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Konfigurasi' }, { label: c.label }), title: c.label, description: c.description || '', actions: can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Tambah</button>` : '' })}<div data-table></div></div>`);
  const t = new DataTable($('[data-table]', el), { columns: c.columns, search: false, persist: false,
    fetch: async () => { const r = await api(`/api/sales/catalog/${key}?all=1`); return { data: r.data }; },
    onRowClick: can(M, 'update') ? (r) => edit(r) : null, empty: { title: `Belum ada ${c.label.toLowerCase()}` } });
  const edit = (row) => {
    const d = openDrawer({ title: row ? `Ubah ${c.one.toLowerCase()}` : `${c.one} baru`, body: html`<form data-form>${formFields(c.fields, row || { active: true })}</form><div class="callout red hidden" data-err style="margin-top:14px"></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-save>Simpan</button>` });
    $('[data-save]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const form = $('[data-form]', d.el); const v = collect(form, c.fields);
      if (!validate(form, c.fields, v)) return;
      try { await api(`/api/sales/catalog/${key}${row ? '/' + row.id : ''}`, { method: row ? 'PUT' : 'POST', body: v }); toast('Disimpan'); catalogCache = null; d.close(); t.reload(); }
      catch (err) { const b = $('[data-err]', d.el); b.textContent = err.message; b.classList.remove('hidden'); }
    }));
  };
  $('[data-new]', el)?.addEventListener('click', () => edit(null));
}

export async function settingsPage(el) {
  render(el, html`<div class="page narrow">${loadingBlock()}</div>`);
  const r = await api('/api/sales/settings');
  const s = r.data;
  const fields = [
    { name: 'quotation_validity_days', label: 'Masa berlaku quotation (hari)', type: 'number', min: 1, max: 365, required: true },
    { name: 'quotation_approval_threshold', label: `Batas nilai yang perlu persetujuan (${s.currency})`, type: 'number', min: 0, help: '0 = tidak ada persetujuan berbasis nilai.' },
    { name: 'max_discount_without_approval', label: 'Diskon maksimum tanpa persetujuan (%)', type: 'number', min: 0, max: 100, help: '0 = diskon tidak memicu persetujuan.' },
    { name: 'default_terms', label: 'Syarat & ketentuan default', type: 'textarea', rows: 5 },
  ];
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Konfigurasi' }, { label: 'Pengaturan Sales' }), title: 'Pengaturan Sales', description: `Berlaku untuk ${state.me.organization.name}. Mata uang dasar: ${s.currency} (diatur di Settings Center).`,
    actions: r.can_edit ? html`<button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` : '' })}
    ${r.can_edit ? '' : html`<div class="callout" style="margin-bottom:14px">${icon('lock', 'sm')} Hanya administrator organisasi yang dapat mengubah pengaturan ini.</div>`}
    <div class="card"><div class="card-body"><form data-form>${formFields(fields, s, { readonly: !r.can_edit })}</form></div></div></div>`);
  $('[data-save]', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => { const form = $('[data-form]', el); const v = collect(form, fields); if (!validate(form, fields, v)) return; await api('/api/sales/settings', { method: 'PUT', body: v }); toast('Pengaturan Sales disimpan'); }));
}

// ----------------------------------------------------------------- reports
export async function reports(el) {
  const months = Number(query().months) || 12;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Laporan' }), title: 'Laporan Penjualan', description: 'Tren penjualan, konversi quotation, produk dan customer teratas, serta umur piutang.',
    actions: html`<div class="btn-group">${[6, 12, 24].map((m) => html`<a class="btn sm ${m === months ? 'on' : ''}" href="/sales/reports?months=${m}">${m} bln</a>`)}</div>` })}<div data-body>${loadingBlock()}</div></div>`);
  let r;
  try { r = (await api(`/api/sales/reports?months=${months}`)).data; } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  const c = r.currency; const a = r.receivables;
  const sum = (k) => r.monthly.reduce((x, m) => x + Number(m[k]), 0);
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: `Order (${months} bln)`, value: fmt.compact(sum('ordered'), c) })}
      ${kpiCard({ label: `Invoice (${months} bln)`, value: fmt.compact(sum('invoiced'), c) })}
      ${kpiCard({ label: `Pembayaran (${months} bln)`, value: fmt.compact(sum('collected'), c), tone: 'good' })}
      ${kpiCard({ label: 'Konversi quotation', value: `${fmt.number(r.quotations.conversion_rate, 1)}%`, hint: `${r.quotations.accepted} diterima · ${r.quotations.lost} gagal (12 bln)` })}
    </div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><h3>Tren bulanan</h3></div><div class="card-body">${columnChart(r.monthly.map((m) => ({ ...m, label: fmt.month(m.month) })), [{ key: 'ordered', label: 'Order', cls: 's1' }, { key: 'invoiced', label: 'Invoice', cls: 's2' }, { key: 'collected', label: 'Pembayaran', cls: 's3' }], { format: (v) => money(v, c) })}</div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Bulan</th><th class="num">Order</th><th class="num">Invoice</th><th class="num">Pembayaran</th></tr></thead><tbody>${r.monthly.map((m) => html`<tr><td>${fmt.month(m.month)}</td><td class="num">${money(m.ordered, c)}</td><td class="num">${money(m.invoiced, c)}</td><td class="num">${money(m.collected, c)}</td></tr>`)}</tbody>
      <tfoot><tr><td>Total</td><td class="num">${money(sum('ordered'), c)}</td><td class="num">${money(sum('invoiced'), c)}</td><td class="num">${money(sum('collected'), c)}</td></tr></tfoot></table></div></div>
    <div class="grid g-3">
      <div class="card"><div class="card-head"><h3>Umur piutang</h3></div><div class="card-body">${barList([
        { label: 'Belum jatuh tempo', value: Number(a.not_due) }, { label: '1–30 hari', value: Number(a.d1_30) }, { label: '31–60 hari', value: Number(a.d31_60) },
        { label: '61–90 hari', value: Number(a.d61_90) }, { label: '> 90 hari', value: Number(a.d90_plus) }], { format: (v) => fmt.compact(v, c), color: 'var(--amber)' })}
        <p class="small" style="margin:14px 0 0"><b>Total piutang:</b> ${money(a.total, c)}</p></div></div>
      <div class="card"><div class="card-head"><h3>Customer teratas</h3></div><div class="card-body">${barList(r.top_customers.map((t) => ({ label: t.customer_name, value: Number(t.amount) })), { format: (v) => fmt.compact(v, c) })}</div></div>
      <div class="card"><div class="card-head"><h3>Produk teratas</h3></div><div class="card-body">${barList(r.top_products.map((t) => ({ label: t.name, value: Number(t.amount) })), { format: (v) => fmt.compact(v, c), color: 'var(--teal)' })}</div></div>
    </div>`);
}

export function routes(route, guard) {
  route('/sales', guard(M, overview));
  route('/sales/quotations', guard(M, quotations));
  route('/sales/quotations/new', guard(M, newQuotation, 'create'));
  route('/sales/quotations/:id', guard(M, (el, p) => quotationView(el, p.id)));
  route('/sales/quotations/:id/edit', guard(M, (el, p) => editQuotation(el, p.id), 'update'));
  route('/sales/quotations/:id/print', guard(M, (el, p) => printDoc(el, 'quotation', p.id)));
  route('/sales/orders', guard(M, orders));
  route('/sales/orders/new', guard(M, newOrder, 'create'));
  route('/sales/orders/:id', guard(M, (el, p) => orderView(el, p.id)));
  route('/sales/orders/:id/print', guard(M, (el, p) => printDoc(el, 'order', p.id)));
  route('/sales/invoices', guard(M, invoices));
  route('/sales/invoices/:id', guard(M, (el, p) => invoiceView(el, p.id)));
  route('/sales/invoices/:id/print', guard(M, (el, p) => printDoc(el, 'invoice', p.id)));
  route('/sales/payments', guard(M, payments));
  route('/sales/products', guard(M, products));
  route('/sales/products/:id', guard(M, (el, p) => productPage(el, p.id)));
  route('/sales/config/:catalog', guard(M, (el, p) => catalogPage(el, p.catalog)));
  route('/sales/settings', guard(M, settingsPage));
  route('/sales/reports', guard(M, reports));
}


// ------------------------------------------------------- email to customer
const MAIL_STATUS = { queued: ['Antri', 'blue'], sending: ['Mengirim', 'blue'], retry: ['Dicoba ulang', 'amber'], sent: ['Terkirim', 'green'], failed: ['Gagal', 'red'] };
async function emailModal(kind, id) {
  let d;
  try { d = (await api(`/api/sales/${kind}/${id}/email`)).data; } catch (err) { toastError(err); return; }
  const m = openModal({ title: 'Kirim ke customer via email', wide: true, body: html`
    ${d.smtp_ready ? '' : html`<div class="callout amber" style="margin-bottom:12px">${icon('info', 'sm')} Belum ada server SMTP aktif. Tambahkan di Settings Center → SMTP.</div>`}
    <div class="form-grid"><div class="field"><label>Kepada<span class="req">*</span></label><input class="input" name="to" value="${d.to}" placeholder="email@customer.co.id"></div><div class="field"><label>CC</label><input class="input" name="cc" placeholder="pisahkan dengan koma"></div>
    <div class="field full"><label>Subjek</label><input class="input" name="subject" value="${d.subject}" maxlength="250"></div>
    <div class="field full"><label>Pesan</label><textarea class="input" name="message" rows="8">${d.message}</textarea><span class="help">Rincian dokumen (baris, total, syarat${kind === 'invoices' ? ', rekening pembayaran' : ''}) ditambahkan otomatis di bawah pesan. Balasan customer masuk ke email Anda.</span></div></div>
    ${d.history.length ? html`<div class="section-title" style="margin-top:14px">Riwayat email</div><ul class="list-plain small">${d.history.map((h) => html`<li><span class="grow">${h.to_emails.join(', ')}<br><span class="muted">${fmt.datetime(h.created_at)}${h.last_error && h.status !== 'sent' ? ' · ' + h.last_error : ''}</span></span>${badge(...MAIL_STATUS[h.status])}</li>`)}</ul>` : ''}
    <div class="callout red hidden" data-err style="margin-top:10px"></div>`,
  footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok ${d.smtp_ready && d.sendable ? '' : raw('disabled')}>${icon('send', 'sm')} Kirim</button>` });
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const v = (n) => $(`[name=${n}]`, m.el).value;
    try { await api(`/api/sales/${kind}/${id}/email`, { method: 'POST', body: { to: v('to'), cc: v('cc'), subject: v('subject'), message: v('message') } }); m.close(); toast('Email dikirim ke antrian pengiriman'); navigate(location.pathname, { replace: true }); }
    catch (err) { const b = $('[data-err]', m.el); b.textContent = err.message; b.classList.remove('hidden'); }
  }));
}
document.addEventListener('click', (e) => { const b = e.target.closest('[data-email-doc]'); if (b) emailModal(b.dataset.emailDoc, b.dataset.id); });
