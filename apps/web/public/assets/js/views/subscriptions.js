// Subscriptions & Rental views: overview, subscriptions (list, form, detail
// with billing history), plans, rental orders (list, form, detail), unit
// availability calendar and rental products.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, openModal, confirmDialog, busy, navigate, query, setQuery, $, $$, today, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, formFields, collect, validate, bindLookups, attachLookup, lookupFetcher, timeline, emptyState, errorState, loadingBlock, tabs } from '../components.js';
import { registerNav, can, state, actionAllowed } from '../shell.js';

const M = 'subscriptions';
const crumbs = (...rest) => [{ label: 'Subscriptions & Rental', href: '/subscriptions' }, ...rest];
const SUB = { draft: ['Draft', ''], active: ['Aktif', 'green'], paused: ['Dijeda', 'amber'], cancelled: ['Dihentikan', 'red'], expired: ['Berakhir', ''] };
const RNT = { draft: ['Draft', ''], reserved: ['Dipesan', 'blue'], picked_up: ['Disewa', 'amber'], returned: ['Dikembalikan', 'green'], cancelled: ['Dibatalkan', 'red'] };
const INTERVAL = { 1: 'Bulanan', 3: 'Per 3 bulan', 6: 'Per 6 bulan', 12: 'Tahunan' };
const PER = { 1: '/bln', 3: '/3 bln', 6: '/6 bln', 12: '/thn' };
const UNIT = { day: 'hari', week: 'minggu', month: 'bulan' };
const INV = { draft: ['Draft', ''], posted: ['Diposting', 'blue'], cancelled: ['Dibatalkan', 'red'] };
const PAY = { not_paid: ['Belum dibayar', 'amber'], partial: ['Sebagian', 'amber'], paid: ['Lunas', 'green'], reversed: ['Dikreditkan', ''] };
const cur = () => state.me.organization.currency || 'IDR';
const money = (v) => fmt.money(v, cur());
const errBox = (root, err) => { const b = $('[data-err]', root); if (!b) { toastError(err); return; } b.textContent = err.message; b.classList.remove('hidden'); };
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

registerNav(M, [
  { items: [{ label: 'Overview', href: '/subscriptions', icon: 'home', match: /^\/subscriptions\/?$/ }] },
  { label: 'Langganan', items: [{ label: 'Langganan', href: '/subscriptions/list', icon: 'repeat', match: /^\/subscriptions\/list/ }, { label: 'Paket', href: '/subscriptions/plans', icon: 'layers' }] },
  { label: 'Rental', items: [{ label: 'Order rental', href: '/subscriptions/rentals', icon: 'calendar', match: /^\/subscriptions\/rentals/ }, { label: 'Ketersediaan unit', href: '/subscriptions/availability', icon: 'chart' }, { label: 'Produk rental', href: '/subscriptions/rental-products', icon: 'box' }] },
]);

const invoiceCell = (b) => (b.invoice ? html`<a href="/sales/invoices/${b.invoice_id}">${b.invoice.number || 'Draft invoice'}</a> ${b.status === 'cancelled' || b.invoice.status === 'cancelled' ? badge('Dibatalkan', 'red') : b.invoice.status === 'draft' ? badge('Draft') : badge(...PAY[b.invoice.payment_state])}` : '—');

// ---------------------------------------------------------------- overview
export async function overview(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Subscriptions & Rental', description: 'Pendapatan berulang, langganan yang perlu ditagih dan barang sewaan.',
    actions: html`${can(M, 'approve') && actionAllowed('subscriptions.subscriptions.bill') ? html`<button class="btn" data-run>${icon('refresh', 'sm')} Jalankan penagihan</button>` : ''}${can(M, 'create') ? html`<a class="btn" href="/subscriptions/rentals/new">${icon('plus', 'sm')} Order rental</a><a class="btn primary" href="/subscriptions/list/new">${icon('plus', 'sm')} Langganan</a>` : ''}` })}<div data-body>${loadingBlock()}</div></div>`);
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-run]'); if (b) busy(b, async () => { try { const r = await api('/api/subscriptions/billing/run', { method: 'POST', body: {} }); toast(r.data.invoices ? `${r.data.invoices} invoice draft dibuat di Sales` : 'Tidak ada langganan yang jatuh tempo'); overview(el); } catch (err) { toastError(err); } }); });
  let o; let due; let rent;
  try { [o, due, rent] = await Promise.all([api('/api/subscriptions/overview').then((r) => r.data), api('/api/subscriptions/subscriptions?due=1&status=all&limit=8').then((r) => r.data), api('/api/subscriptions/rentals?status=today&limit=10').then((r) => r.data)]); }
  catch (err) { render($('[data-body]', el), errorState(err.message)); return; }
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'MRR', value: fmt.compact(o.mrr, o.currency), hint: `ARR ${fmt.compact(o.arr, o.currency)}`, link: '/subscriptions/list', icon: 'repeat' })}
      ${kpiCard({ label: 'Langganan aktif', value: fmt.number(o.active), hint: [o.paused ? `${o.paused} dijeda` : '', o.draft ? `${o.draft} draft` : '', o.ending_soon ? `${o.ending_soon} berakhir ≤ 30 hari` : ''].filter(Boolean).join(' · '), link: '/subscriptions/list' })}
      ${kpiCard({ label: 'Perlu ditagih', value: fmt.number(o.due), hint: 'periode sudah dimulai', tone: o.due ? 'warning' : '', link: '/subscriptions/list?due=1&status=all' })}
      ${kpiCard({ label: 'Barang disewa', value: fmt.number(o.rental.out), hint: o.rental.late ? `${o.rental.late} terlambat kembali` : `${o.rental.reserved} pemesanan`, tone: o.rental.late ? 'danger' : '', link: '/subscriptions/rentals', icon: 'calendar' })}
    </div>
    <div class="grid g-2">
      <div class="card"><div class="card-head"><h3>Langganan jatuh tempo</h3><a class="btn sm ghost" href="/subscriptions/list?due=1&status=all">Semua</a></div><div class="card-body flush">
        ${due.length ? html`<ul class="list-plain">${due.map((x) => html`<li><a class="li-link" href="/subscriptions/list/${x.id}"><span class="grow"><b>${x.customer_name}</b><br><span class="muted small">${x.number} · ${INTERVAL[x.interval_months]}</span></span><span style="text-align:right"><b>${money(x.recurring_amount)}</b><br><span class="muted small">sejak ${fmt.date(x.next_invoice_date)}</span></span></a></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Semua langganan sudah ditagih.</p>`}</div></div>
      <div class="card"><div class="card-head"><h3>Rental hari ini</h3><a class="btn sm ghost" href="/subscriptions/availability">Kalender</a></div><div class="card-body flush">
        ${rent.length ? html`<ul class="list-plain">${rent.map((r) => html`<li><a class="li-link" href="/subscriptions/rentals/${r.id}"><span class="grow"><b>${r.customer_name}</b><br><span class="muted small">${r.number} · ${r.items || ''}</span></span>${r.status === 'reserved' ? badge('Perlu diserahkan', 'blue') : r.late ? badge(`Terlambat ${days(r.end_date, today())} hari`, 'red') : badge('Kembali hari ini', 'amber')}</a></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada serah terima atau pengembalian hari ini.</p>`}</div></div>
    </div>`);
}

// ------------------------------------------------------------ line editor
function lineEditor(root, st, { rental = false, taxes = [] } = {}) {
  const lookup = { fetch: lookupFetcher(`/api/subscriptions/lookup/products${rental ? '?rental=1' : ''}`, (p) => ({ id: p.id, label: `${p.sku} · ${p.name}`, hint: rental ? `${p.rental.units} unit · ${[p.rental.price_day !== null ? `${money(p.rental.price_day)}/hari` : '', p.rental.price_week !== null ? `${money(p.rental.price_week)}/minggu` : '', p.rental.price_month !== null ? `${money(p.rental.price_month)}/bulan` : ''].filter(Boolean).join(' · ')}` : money(p.sale_price), raw: p })) };
  const body = $('[data-lines]', root);
  const paint = () => {
    render(body, st.lines.map((l, i) => html`<tr data-i="${i}"><td><div class="lookup" data-lookup="p${i}"><input type="hidden" value="${l.product_id || ''}"><input class="input sm" data-lookup-input placeholder="${rental ? 'Cari produk rental…' : 'Cari produk / jasa…'}" value="${l.label || ''}"></div>
        ${rental ? '' : html`<input class="input sm" data-f="description" value="${l.description || ''}" placeholder="Deskripsi" style="margin-top:4px">`}</td>
      <td><input class="input sm num" type="number" min="${rental ? 1 : 0}" step="${rental ? 1 : 'any'}" data-f="quantity" value="${l.quantity}"></td>
      ${rental ? html`<td><select class="input sm" data-f="rate_unit"><option value="">Otomatis</option>${Object.entries(UNIT).map(([k, v]) => html`<option value="${k}" ${l.rate_unit === k ? raw('selected') : ''}>per ${v}</option>`)}</select></td>`
        : html`<td><input class="input sm num" type="number" min="0" step="any" data-f="unit_price" value="${l.unit_price}"></td><td><select class="input sm" data-f="tax_id"><option value="">Tanpa pajak</option>${taxes.map((t) => html`<option value="${t.id}" ${l.tax_id === t.id ? raw('selected') : ''}>${t.name}</option>`)}</select></td>`}
      <td><button class="btn ghost sm icon" data-rm="${i}" aria-label="Hapus baris">${icon('trash', 'sm')}</button></td></tr>`));
    st.lines.forEach((l, i) => attachLookup($(`[data-lookup="p${i}"]`, body), { lookup, onSelect: (it) => {
      Object.assign(l, { product_id: it.id, label: it.label, description: it.raw.name });
      if (!rental) { l.unit_price = Number(it.raw.sale_price) || 0; l.tax_id = it.raw.tax_id || ''; }
      paint(); st.onChange?.();
    } }));
    st.onChange?.();
  };
  body.addEventListener('input', (e) => { const tr = e.target.closest('[data-i]'); const f = e.target.dataset.f; if (!tr || !f) return; const l = st.lines[Number(tr.dataset.i)]; l[f] = ['quantity', 'unit_price'].includes(f) ? Number(e.target.value) : e.target.value; st.onChange?.(); });
  body.addEventListener('change', (e) => { const tr = e.target.closest('[data-i]'); const f = e.target.dataset.f; if (tr && f && e.target.tagName === 'SELECT') { st.lines[Number(tr.dataset.i)][f] = e.target.value; st.onChange?.(); } });
  root.addEventListener('click', (e) => {
    if (e.target.closest('[data-add]')) { st.lines.push({ product_id: '', label: '', description: '', quantity: 1, unit_price: 0, tax_id: '' }); paint(); }
    const rm = e.target.closest('[data-rm]'); if (rm) { st.lines.splice(Number(rm.dataset.rm), 1); if (!st.lines.length) st.lines.push({ quantity: 1, unit_price: 0 }); paint(); }
  });
  paint();
  return { paint };
}
const customerField = { name: 'customer_id', label: 'Customer', type: 'lookup', required: true, labelKey: 'customer_name', lookup: { fetch: lookupFetcher('/api/subscriptions/lookup/customers', (c) => ({ id: c.id, label: c.name, hint: c.email || '' })) } };

// ----------------------------------------------------------- subscriptions
export function subscriptionList(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Langganan' }), title: 'Langganan', actions: can(M, 'create') ? html`<a class="btn primary" href="/subscriptions/list/new">${icon('plus', 'sm')} Langganan</a>` : '' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, customer, referensi…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'running', options: [{ value: 'running', label: 'Berjalan' }, { value: 'draft', label: 'Draft' }, { value: 'cancelled', label: 'Dihentikan' }, { value: 'expired', label: 'Berakhir' }, { value: 'all', label: 'Semua' }] },
      { key: 'due', label: 'Tagihan', options: [{ value: '1', label: 'Perlu ditagih' }] }],
    columns: [
      { label: 'Langganan', render: (x) => html`<span class="primary-text">${x.customer_name}</span><div class="secondary-text">${x.number}${x.plan_name ? ' · ' + x.plan_name : ''}${x.reference ? ' · ' + x.reference : ''}</div>` },
      { label: 'Periode', render: (x) => html`${INTERVAL[x.interval_months]}<div class="secondary-text">mulai ${fmt.date(x.start_date)}${x.end_date ? ` s.d. ${fmt.date(x.end_date)}` : ''}</div>` },
      { label: 'Nilai', align: 'num', render: (x) => html`<b>${money(x.recurring_amount)}</b><div class="secondary-text">MRR ${money(x.mrr)}</div>` },
      { label: 'Tagihan berikutnya', render: (x) => (x.status === 'active' && x.next_invoice_date ? html`<span style="${x.next_invoice_date <= today() ? 'color:var(--red);font-weight:650' : ''}">${fmt.date(x.next_invoice_date)}</span>` : '—') },
      { label: 'Status', render: (x) => badge(...SUB[x.status]) },
    ],
    fetch: (p, signal) => api('/api/subscriptions/subscriptions' + qs(p), { signal }),
    rowLink: (x) => `/subscriptions/list/${x.id}`,
    empty: { icon: 'repeat', title: 'Belum ada langganan', text: 'Buat langganan untuk layanan yang ditagih rutin: hosting, maintenance, sewa bulanan, retainer.' },
  });
}

async function subscriptionForm(el, existing = null) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const [plans, taxes] = await Promise.all([api('/api/subscriptions/plans').then((r) => r.data.filter((p) => p.active || p.id === existing?.plan_id)), api('/api/subscriptions/lookup/taxes').then((r) => r.data)]);
  const draft = !existing || existing.status === 'draft';
  const head = [
    ...(draft ? [customerField, { name: 'plan_id', label: 'Paket', type: 'select', options: plans.map((p) => ({ value: p.id, label: `${p.name} · ${INTERVAL[p.interval_months]} ${money(p.price)}` })), help: 'Mengisi periode dan baris dari paket.' },
      { name: 'interval_months', label: 'Periode tagihan', type: 'select', required: true, options: Object.entries(INTERVAL).map(([value, label]) => ({ value, label })) },
      { name: 'start_date', label: 'Mulai', type: 'date', required: true, help: 'Tanggal ini menjadi tanggal tagihan setiap periode.' },
      { name: 'end_date', label: 'Berakhir (opsional)', type: 'date', help: 'Kosongkan bila berjalan sampai dihentikan.' }] : []),
    { name: 'due_days', label: 'Jatuh tempo invoice (hari)', type: 'number', min: 0, max: 365 },
    { name: 'reference', label: 'Referensi / no. kontrak', max: 120 },
    { name: 'auto_invoice', label: 'Penagihan', type: 'checkbox', checkboxLabel: 'Buat invoice otomatis setiap awal periode' },
    { name: 'notes', label: 'Catatan', type: 'textarea', rows: 2 },
  ];
  const values = existing || { interval_months: '1', start_date: today(), due_days: 14, auto_invoice: true };
  const st = { lines: existing?.lines?.length ? existing.lines.map((l) => ({ ...l, label: l.description, quantity: Number(l.quantity), unit_price: Number(l.unit_price), tax_id: l.tax_id || '' })) : [{ quantity: 1, unit_price: 0, tax_id: '' }] };
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Langganan', href: '/subscriptions/list' }, { label: existing ? existing.number : 'Baru' }), title: existing ? `Ubah ${existing.number}` : 'Langganan baru',
    actions: html`<a class="btn" href="${existing ? `/subscriptions/list/${existing.id}` : '/subscriptions/list'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    ${!draft ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Perubahan baris berlaku mulai periode yang belum ditagih. Customer, periode dan tanggal mulai terkunci setelah aktif.</div>` : ''}
    <div class="card" style="margin-bottom:16px"><div class="card-body" data-h>${formFields(head, values)}</div></div>
    <div class="card"><div class="card-head"><div><h3>Baris tagihan per periode</h3><p data-total></p></div><button class="btn sm" data-add>${icon('plus', 'sm')} Tambah baris</button></div>
      <div class="table-wrap"><table class="data lines-table"><thead><tr><th class="col-desc">Produk / jasa</th><th class="num col-num">Qty</th><th class="num col-num">Harga</th><th style="width:150px">Pajak</th><th class="col-x"></th></tr></thead><tbody data-lines></tbody></table></div></div></div>`);
  bindLookups($('[data-h]', el), head);
  st.onChange = () => { const t = st.lines.reduce((a, l) => a + (Number(l.quantity) || 0) * (Number(l.unit_price) || 0), 0); const iv = Number($('[name=interval_months]', el)?.value || existing?.interval_months || 1); $('[data-total]', el).textContent = `Total ${money(t)} per periode (sebelum pajak) · MRR ${money(t / iv)}`; };
  const editor = lineEditor(el, st, { taxes });
  $('[name=interval_months]', el)?.addEventListener('change', st.onChange);
  $('[name=plan_id]', el)?.addEventListener('change', (e) => {
    const p = plans.find((x) => x.id === e.target.value); if (!p) return;
    $('[name=interval_months]', el).value = String(p.interval_months);
    if (p.product_id && !st.lines.some((l) => l.product_id)) { st.lines = [{ product_id: p.product_id, label: p.name, description: p.name, quantity: 1, unit_price: Number(p.price), tax_id: p.tax_id || '' }]; editor.paint(); }
    st.onChange();
  });
  $('[data-save]', el).addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
    const h = $('[data-h]', el); const v = collect(h, head); if (!validate(h, head, v)) return;
    for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
    v.lines = st.lines.filter((l) => l.product_id || l.description).map((l) => ({ product_id: l.product_id || null, description: l.description || l.label, quantity: l.quantity, unit_price: l.unit_price, tax_id: l.tax_id || null }));
    if (!draft) Object.assign(v, { customer_id: existing.customer_id });
    try { const r = await api(`/api/subscriptions/subscriptions${existing ? '/' + existing.id : ''}`, { method: existing ? 'PUT' : 'POST', body: v }); toast('Langganan disimpan'); navigate(`/subscriptions/list/${existing ? existing.id : r.data.id}`, { replace: true }); }
    catch (err) { errBox(el, err); window.scrollTo({ top: 0 }); }
  }));
}
export const newSubscription = (el) => subscriptionForm(el);
export async function editSubscription(el, id) { subscriptionForm(el, (await api(`/api/subscriptions/subscriptions/${id}`)).data); }

export async function subscription(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/subscriptions/subscriptions/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const tab = query().tab || 'billing';
  const reload = () => subscription(el, id);
  const A = [];
  const running = ['draft', 'active', 'paused'].includes(d.status);
  if (running && can(M, 'update')) A.push(html`<a class="btn" href="/subscriptions/list/${id}/edit">${icon('edit', 'sm')} Ubah</a>`);
  if (d.status === 'draft' && can(M, 'update')) A.push(html`<button class="btn primary" data-act="activate">${icon('check', 'sm')} Aktifkan</button>`);
  if (d.status === 'active' && can(M, 'update') && actionAllowed('subscriptions.subscriptions.bill') && d.next_period) A.push(html`<button class="btn primary" data-act="bill">${icon('receipt', 'sm')} Tagih sekarang</button>`);
  if (d.status === 'active' && can(M, 'update')) A.push(html`<button class="btn" data-act="pause">Jeda</button>`);
  if (d.status === 'paused' && can(M, 'update')) A.push(html`<button class="btn primary" data-act="resume">Lanjutkan</button>`);
  if (running && d.can_approve && actionAllowed('subscriptions.subscriptions.cancel')) A.push(html`<button class="btn ghost" data-act="cancel">Hentikan</button>`);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Langganan', href: '/subscriptions/list' }, { label: d.number }), title: d.customer_name, description: `${d.number} · ${INTERVAL[d.interval_months]}${d.plan ? ' · ' + d.plan.name : ''}${d.reference ? ' · ref. ' + d.reference : ''}`, actions: html`${badge(...SUB[d.status])}${A}` })}
    ${d.status === 'cancelled' ? html`<div class="callout red" style="margin-bottom:14px">Dihentikan, layanan berakhir ${fmt.date(d.cancel_date)}: ${d.cancel_reason}</div>` : ''}
    ${d.status === 'paused' ? html`<div class="callout amber" style="margin-bottom:14px">Dijeda sejak ${fmt.date(d.paused_at)}. Tidak ada tagihan selama dijeda; saat dilanjutkan, tagihan berikutnya mengikuti tanggal periode berikutnya.</div>` : ''}
    <div class="grid g-4" style="margin-bottom:14px">
      ${kpiCard({ label: 'Nilai per periode', value: money(d.recurring_amount), hint: `${INTERVAL[d.interval_months]} · sebelum pajak` })}
      ${kpiCard({ label: 'MRR', value: money(d.mrr), hint: d.status === 'active' ? 'dihitung dalam MRR' : 'tidak dihitung (tidak aktif)' })}
      ${kpiCard({ label: 'Tagihan berikutnya', value: d.next_period ? fmt.date(d.next_period.start) : '—', hint: d.next_period ? `${fmt.date(d.next_period.start)} – ${fmt.date(d.next_period.end)} · ${money(d.next_period.amount)}${d.next_period.factor < 1 ? ' (prorata)' : ''}` : d.status === 'draft' ? 'aktifkan untuk mulai menagih' : '' })}
      ${kpiCard({ label: 'Kontrak', value: d.end_date ? `s.d. ${fmt.date(d.end_date)}` : 'Berjalan terus', hint: `mulai ${fmt.date(d.start_date)} · jatuh tempo ${d.due_days} hari${d.auto_invoice ? ' · otomatis' : ''}` })}
    </div>
    ${tabs([{ key: 'billing', label: 'Tagihan', count: d.billings.length }, { key: 'lines', label: 'Baris', count: d.lines.length }, { key: 'history', label: 'Riwayat' }], tab)}<div data-body style="margin-top:14px"></div></div>`);
  $$('.tabs [data-tab]', el).forEach((b) => b.addEventListener('click', () => { setQuery({ tab: b.dataset.tab }); subscription(el, id); }));
  const body = $('[data-body]', el);
  if (tab === 'billing') render(body, html`<div class="card">${d.billings.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Periode</th><th>Invoice</th><th>Jatuh tempo</th><th class="num">Jumlah</th></tr></thead><tbody>
      ${d.billings.map((b) => html`<tr style="${b.status === 'cancelled' ? 'opacity:.55' : ''}"><td class="nowrap">${fmt.date(b.period_start)} – ${fmt.date(b.period_end)}</td><td>${invoiceCell(b)}</td><td class="nowrap">${b.invoice?.due_date ? fmt.date(b.invoice.due_date) : '—'}</td><td class="num"><b>${money(b.amount)}</b>${b.invoice && Number(b.invoice.amount_residual) && b.invoice.status === 'posted' ? html`<div class="secondary-text">sisa ${money(b.invoice.amount_residual)}</div>` : ''}</td></tr>`)}</tbody></table></div>`
    : emptyState({ icon: 'receipt', title: 'Belum ada tagihan', text: d.status === 'draft' ? 'Aktifkan langganan untuk membuat invoice periode pertama.' : 'Invoice dibuat di awal setiap periode.' })}</div>`);
  if (tab === 'lines') render(body, html`<div class="card"><div class="table-wrap"><table class="data"><thead><tr><th>Produk / jasa</th><th class="num">Qty</th><th class="num">Harga</th><th class="num">Subtotal</th></tr></thead><tbody>${d.lines.map((l) => html`<tr><td>${l.description}</td><td class="num">${fmt.qty(l.quantity)}</td><td class="num">${money(l.unit_price)}</td><td class="num">${money(Number(l.quantity) * Number(l.unit_price))}</td></tr>`)}</tbody></table></div>${d.notes ? html`<div class="card-body small" style="white-space:pre-wrap">${d.notes}</div>` : ''}</div>`);
  if (tab === 'history') render(body, html`<div class="card"><div class="card-body">${timeline(d.events)}</div></div>`);
  $$('[data-act]', el).forEach((b) => b.addEventListener('click', async () => {
    const a = b.dataset.act; let payload = {};
    if (a === 'activate' && !(await confirmDialog({ title: `Aktifkan ${d.number}?`, message: d.auto_invoice ? `Periode yang sudah dimulai (sejak ${fmt.date(d.start_date)}) langsung dibuatkan invoice draft di Sales.` : 'Langganan mulai berjalan. Invoice dibuat dengan tombol Tagih sekarang.', confirmLabel: 'Aktifkan' }))) return;
    if (a === 'bill' && !(await confirmDialog({ title: 'Tagih sekarang?', message: `Invoice draft periode ${fmt.date(d.next_period.start)} – ${fmt.date(d.next_period.end)} (${money(d.next_period.amount)}) dibuat di Sales.`, confirmLabel: 'Buat invoice' }))) return;
    if (a === 'cancel') {
      const billedUntil = d.billings.filter((x) => x.status === 'invoiced').map((x) => x.period_end).sort().at(-1);
      const m = openModal({ title: `Hentikan ${d.number}`, body: html`<div class="form-grid"><div class="field"><label>Layanan berakhir</label><input class="input" type="date" name="date" value="${billedUntil || today()}" ${billedUntil ? raw(`max="${billedUntil}"`) : ''}></div><div class="field full"><label>Alasan<span class="req">*</span></label><input class="input" name="reason" maxlength="500"></div></div>
        <p class="muted small">${billedUntil ? `Sudah ditagih sampai ${fmt.date(billedUntil)}. Bila berakhir lebih awal, buat credit note di Sales untuk sisa periode.` : 'Belum ada tagihan.'}</p><div class="callout red hidden" data-err></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn danger" data-ok>Hentikan</button>` });
      $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { await api(`/api/subscriptions/subscriptions/${id}/actions/cancel`, { method: 'POST', body: { date: $('[name=date]', m.el).value, reason: $('[name=reason]', m.el).value } }); m.close(); toast('Langganan dihentikan'); reload(); } catch (err) { errBox(m.el, err); } }));
      return;
    }
    if (a === 'pause') { const r = await confirmDialog({ title: 'Jeda langganan?', message: 'Tagihan berhenti sampai dilanjutkan.', reason: true, reasonRequired: false, confirmLabel: 'Jeda' }); if (!r) return; payload = { reason: r.reason }; }
    busy(b, async () => { try { const r = await api(`/api/subscriptions/subscriptions/${id}/actions/${a}`, { method: 'POST', body: payload }); toast(a === 'bill' ? `${r.data.invoices.length} invoice draft dibuat` : a === 'activate' ? `Aktif · ${r.data.invoices} invoice draft dibuat` : 'Disimpan'); reload(); } catch (err) { toastError(err); } });
  }));
}

// ------------------------------------------------------------------- plans
export async function plans(el) {
  el = freshView(el);
  const [rows, taxes] = await Promise.all([api('/api/subscriptions/plans').then((r) => r.data), api('/api/subscriptions/lookup/taxes').then((r) => r.data)]);
  const fields = [{ name: 'code', label: 'Kode', required: true, max: 30 }, { name: 'name', label: 'Nama paket', required: true, max: 160 },
    { name: 'interval_months', label: 'Periode tagihan', type: 'select', required: true, options: Object.entries(INTERVAL).map(([value, label]) => ({ value, label })) },
    { name: 'price', label: 'Harga per periode', type: 'number', min: 0, required: true },
    { name: 'product_id', label: 'Produk / jasa (Sales)', type: 'lookup', labelKey: 'product_name', lookup: { fetch: lookupFetcher('/api/subscriptions/lookup/products', (p) => ({ id: p.id, label: `${p.sku} · ${p.name}` })) } },
    { name: 'tax_id', label: 'Pajak', type: 'select', options: taxes.map((t) => ({ value: t.id, label: t.name })) },
    { name: 'description', label: 'Deskripsi', type: 'textarea', rows: 2 }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }];
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Paket' }), title: 'Paket Langganan', description: 'Template harga dan periode untuk langganan baru.', actions: can(M, 'approve') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Paket</button>` : '' })}
    <div class="card">${rows.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Paket</th><th>Periode</th><th class="num">Harga</th><th class="num">Langganan aktif</th></tr></thead><tbody>
      ${rows.map((p) => html`<tr class="${can(M, 'approve') ? 'clickable' : ''}" data-p="${p.id}" style="${p.active ? '' : 'opacity:.55'}"><td><b>${p.name}</b><div class="secondary-text">${p.code}</div></td><td>${INTERVAL[p.interval_months]}</td><td class="num">${money(p.price)}${PER[p.interval_months]}</td><td class="num">${p.active_count}</td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'layers', title: 'Belum ada paket', text: 'Contoh: Hosting Bisnis bulanan Rp300.000, Maintenance tahunan.' })}</div></div>`);
  const edit = (p) => {
    const d = openDrawer({ title: p ? `Ubah ${p.name}` : 'Paket baru', body: html`<form data-form>${formFields(fields, p ? { ...p, interval_months: String(p.interval_months) } : { interval_months: '1', active: true })}</form><div class="callout red hidden" data-err style="margin-top:10px"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    bindLookups($('[data-form]', d.el), fields);
    $('[data-ok]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const f = $('[data-form]', d.el); const v = collect(f, fields); if (!validate(f, fields, v)) return; for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
      try { await api(`/api/subscriptions/plans${p ? '/' + p.id : ''}`, { method: p ? 'PUT' : 'POST', body: v }); d.close(); toast('Paket disimpan'); plans(el); } catch (err) { errBox(d.el, err); } }));
  };
  el.addEventListener('click', (e) => { if (!can(M, 'approve')) return; if (e.target.closest('[data-new]')) edit(null); const r = e.target.closest('[data-p]'); if (r) edit(rows.find((x) => x.id === r.dataset.p)); });
}

// ------------------------------------------------------------------ rental
export function rentalList(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Order rental' }), title: 'Order Rental', actions: html`<a class="btn" href="/subscriptions/availability">${icon('chart', 'sm')} Ketersediaan</a>${can(M, 'create') ? html`<a class="btn primary" href="/subscriptions/rentals/new">${icon('plus', 'sm')} Order rental</a>` : ''}` })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, customer, referensi…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'open', options: [{ value: 'open', label: 'Berjalan' }, { value: 'today', label: 'Perlu tindakan' }, { value: 'late', label: 'Terlambat' }, { value: 'returned', label: 'Selesai' }, { value: 'all', label: 'Semua' }] }],
    columns: [
      { label: 'Order', render: (r) => html`<span class="primary-text">${r.customer_name}</span><div class="secondary-text">${r.number}${r.reference ? ' · ' + r.reference : ''}</div>` },
      { label: 'Barang', render: (r) => html`<span class="small">${r.items || '—'}</span>` },
      { label: 'Masa sewa', render: (r) => html`<span class="nowrap">${fmt.date(r.start_date)} – ${fmt.date(r.end_date)}</span>${r.late ? html`<div class="secondary-text" style="color:var(--red)">terlambat ${days(r.end_date, today())} hari</div>` : ''}` },
      { label: 'Nilai', align: 'num', render: (r) => html`<b>${money(Number(r.amount) + Number(r.late_fee))}</b>${Number(r.deposit) ? html`<div class="secondary-text">deposit ${money(r.deposit)}</div>` : ''}` },
      { label: 'Status', render: (r) => (r.late ? badge('Terlambat', 'red') : badge(...RNT[r.status])) },
    ],
    fetch: (p, signal) => api('/api/subscriptions/rentals' + qs(p), { signal }),
    rowLink: (r) => `/subscriptions/rentals/${r.id}`,
    empty: { icon: 'calendar', title: 'Belum ada order rental', text: 'Atur dulu produk rental (jumlah unit & tarif), lalu buat order sewa.' },
  });
}

async function rentalForm(el, existing = null) {
  el = freshView(el);
  const head = [customerField, { name: 'start_date', label: 'Mulai sewa', type: 'date', required: true }, { name: 'end_date', label: 'Selesai sewa', type: 'date', required: true },
    { name: 'deposit', label: 'Deposit', type: 'number', min: 0, help: 'Kosongkan untuk mengikuti deposit produk.' }, { name: 'due_days', label: 'Jatuh tempo invoice (hari)', type: 'number', min: 0 },
    { name: 'reference', label: 'Referensi', max: 120 }, { name: 'notes', label: 'Catatan', type: 'textarea', rows: 2 }];
  const values = existing ? { ...existing, deposit: Number(existing.deposit) } : { start_date: today(), end_date: today(), due_days: 0 };
  const st = { lines: existing?.lines?.length ? existing.lines.map((l) => ({ product_id: l.product_id, label: l.description, description: l.description, quantity: l.quantity, rate_unit: l.rate_unit })) : [{ quantity: 1 }] };
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Order rental', href: '/subscriptions/rentals' }, { label: existing ? existing.number : 'Baru' }), title: existing ? `Ubah ${existing.number}` : 'Order rental baru',
    actions: html`<a class="btn" href="${existing ? `/subscriptions/rentals/${existing.id}` : '/subscriptions/rentals'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="card" style="margin-bottom:16px"><div class="card-body" data-h>${formFields(head, values)}</div></div>
    <div class="card"><div class="card-head"><div><h3>Barang yang disewa</h3><p data-total>Tarif dipilih otomatis dari masa sewa (bulanan ≥ 30 hari, mingguan ≥ 7 hari, selain itu harian).</p></div><button class="btn sm" data-add>${icon('plus', 'sm')} Tambah baris</button></div>
      <div class="table-wrap"><table class="data lines-table"><thead><tr><th class="col-desc">Produk rental</th><th class="num col-num">Unit</th><th style="width:150px">Tarif</th><th class="col-x"></th></tr></thead><tbody data-lines></tbody></table></div></div></div>`);
  bindLookups($('[data-h]', el), head);
  lineEditor(el, st, { rental: true });
  $('[data-save]', el).addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
    const h = $('[data-h]', el); const v = collect(h, head); if (!validate(h, head, v)) return;
    for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
    v.lines = st.lines.filter((l) => l.product_id).map((l) => ({ product_id: l.product_id, description: l.description, quantity: l.quantity, rate_unit: l.rate_unit || undefined }));
    try { const r = await api(`/api/subscriptions/rentals${existing ? '/' + existing.id : ''}`, { method: existing ? 'PUT' : 'POST', body: v }); toast(`Order disimpan · ${money(r.data.amount)}`); navigate(`/subscriptions/rentals/${existing ? existing.id : r.data.id}`, { replace: true }); }
    catch (err) { errBox(el, err); window.scrollTo({ top: 0 }); }
  }));
}
export const newRental = (el) => rentalForm(el);
export async function editRental(el, id) { rentalForm(el, (await api(`/api/subscriptions/rentals/${id}`)).data); }

export async function rental(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let r;
  try { r = (await api(`/api/subscriptions/rentals/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const reload = () => rental(el, id);
  const A = [];
  if (r.status === 'draft' && can(M, 'update')) A.push(html`<a class="btn" href="/subscriptions/rentals/${id}/edit">${icon('edit', 'sm')} Ubah</a><button class="btn primary" data-act="confirm">${icon('check', 'sm')} Konfirmasi & tagih</button>`);
  if (r.status === 'reserved' && can(M, 'update')) A.push(html`<button class="btn primary" data-act="pickup">Serahkan ke customer</button>`);
  if (r.status === 'picked_up' && can(M, 'update')) A.push(html`<button class="btn primary" data-act="return">Catat pengembalian</button>`);
  if (['draft', 'reserved'].includes(r.status) && r.can_approve && actionAllowed('subscriptions.rentals.cancel')) A.push(html`<button class="btn ghost" data-act="cancel">Batalkan</button>`);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Order rental', href: '/subscriptions/rentals' }, { label: r.number }), title: r.customer_name, description: `${r.number} · ${fmt.date(r.start_date)} – ${fmt.date(r.end_date)} (${r.days} hari)${r.reference ? ' · ref. ' + r.reference : ''}`, actions: html`${r.late_days && r.status === 'picked_up' ? badge(`Terlambat ${r.late_days} hari`, 'red') : badge(...RNT[r.status])}${A}` })}
    ${r.status === 'cancelled' ? html`<div class="callout red" style="margin-bottom:14px">Dibatalkan: ${r.cancel_reason}${r.billings.some((b) => b.status === 'invoiced' && b.invoice?.status !== 'cancelled') ? ' · Invoice sewa masih ada di Sales: batalkan draftnya atau buat credit note.' : ''}</div>` : ''}
    <div class="grid g-4" style="margin-bottom:14px">
      ${kpiCard({ label: 'Nilai sewa', value: money(r.amount), hint: `${r.days} hari` })}
      ${kpiCard({ label: 'Deposit', value: money(r.deposit), hint: r.status === 'returned' ? (r.deposit_returned ? 'sudah dikembalikan' : 'belum dikembalikan') : 'dicatat terpisah dari invoice' })}
      ${kpiCard({ label: 'Serah terima', value: r.picked_up_at ? fmt.date(r.picked_up_at) : '—', hint: r.returned_at ? `kembali ${fmt.date(r.returned_at)}` : `jadwal kembali ${fmt.date(r.end_date)}` })}
      ${kpiCard({ label: 'Denda keterlambatan', value: money(r.late_fee), hint: r.late_days ? `${r.late_days} hari terlambat` : 'tepat waktu', tone: r.late_days ? 'warning' : '' })}
    </div>
    <div class="grid g-main"><div class="card"><div class="card-head"><h3>Barang</h3></div><div class="table-wrap"><table class="data"><thead><tr><th>Produk</th><th class="num">Unit</th><th class="num">Tarif</th><th class="num">Durasi</th><th class="num">Jumlah</th></tr></thead><tbody>
      ${r.lines.map((l) => html`<tr><td>${l.description}</td><td class="num">${l.quantity}</td><td class="num">${money(l.rate)}/${UNIT[l.rate_unit]}</td><td class="num">${l.periods} ${UNIT[l.rate_unit]}</td><td class="num"><b>${money(l.amount)}</b></td></tr>`)}</tbody></table></div>
      ${r.notes || r.return_notes ? html`<div class="card-body small" style="white-space:pre-wrap">${r.notes}${r.return_notes ? html`<br><b>Pengembalian:</b> ${r.return_notes}` : ''}</div>` : ''}</div>
      <div class="stack" style="gap:14px"><div class="card"><div class="card-head"><h3>Invoice</h3></div><div class="card-body flush">${r.billings.length ? html`<ul class="list-plain">${r.billings.map((b) => html`<li><span class="grow">${b.kind === 'late_fee' ? 'Denda keterlambatan' : 'Sewa'}<br><span class="small">${invoiceCell(b)}</span></span><b>${money(b.amount)}</b></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Invoice dibuat saat order dikonfirmasi.</p>`}</div></div>
      <div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(r.events)}</div></div></div></div></div>`);
  $$('[data-act]', el).forEach((b) => b.addEventListener('click', async () => {
    const a = b.dataset.act; let payload = {};
    if (a === 'confirm' && !(await confirmDialog({ title: `Konfirmasi ${r.number}?`, message: `Ketersediaan unit dicek, unit dipesan untuk ${fmt.date(r.start_date)} – ${fmt.date(r.end_date)} dan invoice draft ${money(r.amount)} dibuat di Sales.`, confirmLabel: 'Konfirmasi' }))) return;
    if (a === 'pickup') { const m = openModal({ title: 'Serahkan barang', body: html`<div class="field"><label>Tanggal serah terima</label><input class="input" type="date" name="date" value="${today()}"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Serahkan</button>` });
      $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { await api(`/api/subscriptions/rentals/${id}/actions/pickup`, { method: 'POST', body: { date: $('[name=date]', m.el).value } }); m.close(); reload(); } catch (err) { toastError(err); } })); return; }
    if (a === 'return') {
      const m = openModal({ title: 'Catat pengembalian', body: html`<div class="form-grid"><div class="field"><label>Tanggal kembali</label><input class="input" type="date" name="date" value="${today()}"></div><div class="field"><label>Jadwal kembali</label><div class="readonly-value">${fmt.date(r.end_date)}</div></div>
        <div class="field full"><label class="row"><input type="checkbox" name="charge_late" checked> <span>Tagih denda bila terlambat (tarif harian × hari terlambat)</span></label></div>
        <div class="field full"><label class="row"><input type="checkbox" name="deposit_returned"> <span>Deposit ${money(r.deposit)} sudah dikembalikan</span></label></div>
        <div class="field full"><label>Kondisi / catatan</label><textarea class="input" name="notes" rows="2" maxlength="1000"></textarea></div></div><div class="callout red hidden" data-err></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
      $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { const x = await api(`/api/subscriptions/rentals/${id}/actions/return`, { method: 'POST', body: { date: $('[name=date]', m.el).value, charge_late: $('[name=charge_late]', m.el).checked, deposit_returned: $('[name=deposit_returned]', m.el).checked, notes: $('[name=notes]', m.el).value } }); m.close(); toast(x.data.late_fee ? `Dikembalikan · denda ${money(x.data.late_fee)} ditagihkan` : 'Barang dikembalikan'); reload(); } catch (err) { errBox(m.el, err); } }));
      return;
    }
    if (a === 'cancel') { const c = await confirmDialog({ title: `Batalkan ${r.number}?`, message: 'Unit yang dipesan dilepas. Invoice yang sudah dibuat perlu dibatalkan atau dikreditkan di Sales.', danger: true, reason: true, confirmLabel: 'Batalkan' }); if (!c) return; payload = { reason: c.reason }; }
    busy(b, async () => { try { await api(`/api/subscriptions/rentals/${id}/actions/${a}`, { method: 'POST', body: payload }); toast(a === 'confirm' ? 'Dikonfirmasi · invoice draft dibuat' : 'Disimpan'); reload(); } catch (err) { toastError(err); } });
  }));
}

export async function availabilityView(el) {
  el = freshView(el);
  const from = query().from || today();
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const d = (await api(`/api/subscriptions/availability?from=${from}&days=14`)).data;
  const dayLabel = (x) => new Date(x + 'T00:00:00Z').toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Ketersediaan unit' }), title: 'Ketersediaan Unit Rental', description: 'Unit tersedia per hari (dipesan atau sedang disewa dihitung terpakai; barang yang belum kembali tetap terpakai).' })}
    <div class="card" style="margin-bottom:12px"><div class="toolbar" style="border:0"><label class="row small">Mulai <input class="input sm" type="date" data-from value="${from}" style="width:auto"></label><span class="grow"></span><span class="muted small">${fmt.date(d.from)} – ${fmt.date(d.to)}</span></div></div>
    <div class="card">${d.products.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Produk</th>${d.dates.map((x) => html`<th class="num" style="${x === today() ? 'color:var(--blue)' : ''}">${dayLabel(x)}</th>`)}</tr></thead><tbody>
      ${d.products.map((p) => html`<tr><td><b>${p.name}</b><div class="secondary-text">${p.units} unit</div></td>${p.booked.map((q) => { const free = p.units - q; return html`<td class="num" style="font-weight:650;color:${free <= 0 ? 'var(--red)' : free < p.units ? 'var(--amber)' : 'var(--green)'}" title="${q} terpakai">${free}</td>`; })}</tr>
        ${p.rentals.map((r) => html`<tr class="clickable" data-href="/subscriptions/rentals/${r.id}"><td class="small" style="padding-left:24px">${r.number} · ${r.customer_name} (${r.quantity})</td>${d.dates.map((x) => html`<td style="padding:4px 2px">${r.start_date <= x && r.end_date >= x ? html`<div style="height:8px;border-radius:4px;background:${r.status === 'picked_up' ? 'var(--amber)' : 'var(--blue)'}"></div>` : ''}</td>`)}</tr>`)}`)}</tbody></table></div>
      <div class="card-body legend small"><span><i style="background:var(--blue)"></i>Dipesan</span> <span><i style="background:var(--amber)"></i>Sedang disewa</span> · angka = unit tersedia</div>`
      : emptyState({ icon: 'box', title: 'Belum ada produk rental', text: 'Atur produk rental terlebih dahulu.' })}</div></div>`);
  $('[data-from]', el).addEventListener('change', (e) => { if (e.target.value) { setQuery({ from: e.target.value }); availabilityView(el); } });
  el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr) navigate(tr.dataset.href); });
}

export async function rentalProducts(el) {
  el = freshView(el);
  const rows = (await api('/api/subscriptions/rental-products')).data;
  const fields = (isNew) => [
    ...(isNew ? [{ name: 'product_id', label: 'Produk (Sales)', type: 'lookup', required: true, labelKey: 'product_name', lookup: { fetch: lookupFetcher('/api/subscriptions/lookup/products', (p) => ({ id: p.id, label: `${p.sku} · ${p.name}` })) } }] : []),
    { name: 'units', label: 'Jumlah unit', type: 'number', min: 1, step: 1, required: true },
    { name: 'price_day', label: 'Tarif harian', type: 'number', min: 0 }, { name: 'price_week', label: 'Tarif mingguan', type: 'number', min: 0 }, { name: 'price_month', label: 'Tarif bulanan', type: 'number', min: 0 },
    { name: 'deposit', label: 'Deposit per unit', type: 'number', min: 0 }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Dapat disewa' }];
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Produk rental' }), title: 'Produk Rental', description: 'Produk dari katalog Sales yang dapat disewakan, jumlah unit dan tarifnya.', actions: can(M, 'approve') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Produk rental</button>` : '' })}
    <div class="card">${rows.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Produk</th><th class="num">Unit</th><th class="num">Harian</th><th class="num">Mingguan</th><th class="num">Bulanan</th><th class="num">Deposit</th><th class="num">Disewa kini</th></tr></thead><tbody>
      ${rows.map((p) => html`<tr class="${can(M, 'approve') ? 'clickable' : ''}" data-p="${p.id}" style="${p.active ? '' : 'opacity:.55'}"><td><b>${p.product_name}</b><div class="secondary-text">${p.sku}</div></td><td class="num">${p.units}</td><td class="num">${p.price_day === null ? '—' : money(p.price_day)}</td><td class="num">${p.price_week === null ? '—' : money(p.price_week)}</td><td class="num">${p.price_month === null ? '—' : money(p.price_month)}</td><td class="num">${money(p.deposit)}</td><td class="num">${p.out_now}/${p.units}</td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'box', title: 'Belum ada produk rental', text: 'Tambahkan produk dari katalog Sales, misalnya genset, proyektor, scaffolding atau kendaraan.' })}</div></div>`);
  const edit = (p) => {
    const f = fields(!p);
    const d = openDrawer({ title: p ? `Ubah ${p.product_name}` : 'Produk rental baru', body: html`<form data-form>${formFields(f, p ? { ...p } : { units: 1, active: true })}</form><div class="callout red hidden" data-err style="margin-top:10px"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    bindLookups($('[data-form]', d.el), f);
    $('[data-ok]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const form = $('[data-form]', d.el); const v = collect(form, f); if (!validate(form, f, v)) return; for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
      try { await api(`/api/subscriptions/rental-products${p ? '/' + p.id : ''}`, { method: p ? 'PUT' : 'POST', body: v }); d.close(); toast('Produk rental disimpan'); rentalProducts(el); } catch (err) { errBox(d.el, err); } }));
  };
  el.addEventListener('click', (e) => { if (!can(M, 'approve')) return; if (e.target.closest('[data-new]')) edit(null); const r = e.target.closest('[data-p]'); if (r) edit(rows.find((x) => x.id === r.dataset.p)); });
}

export function routes(route, guard) {
  route('/subscriptions', guard(M, overview));
  route('/subscriptions/list', guard(M, subscriptionList));
  route('/subscriptions/list/new', guard(M, newSubscription, 'create'));
  route('/subscriptions/list/:id', guard(M, (el, p) => subscription(el, p.id)));
  route('/subscriptions/list/:id/edit', guard(M, (el, p) => editSubscription(el, p.id), 'update'));
  route('/subscriptions/plans', guard(M, plans));
  route('/subscriptions/rentals', guard(M, rentalList));
  route('/subscriptions/rentals/new', guard(M, newRental, 'create'));
  route('/subscriptions/rentals/:id', guard(M, (el, p) => rental(el, p.id)));
  route('/subscriptions/rentals/:id/edit', guard(M, (el, p) => editRental(el, p.id), 'update'));
  route('/subscriptions/availability', guard(M, availabilityView));
  route('/subscriptions/rental-products', guard(M, rentalProducts));
}
