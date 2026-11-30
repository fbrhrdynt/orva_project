// Finance views: overview, chart of accounts, journal entries, reports,
// bank reconciliation and period closing.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, confirmDialog, busy, navigate, query, setQuery, $, $$, today, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, formFields, collect, validate, timeline, emptyState, errorState, loadingBlock } from '../components.js';
import { registerNav, can, state, actionAllowed } from '../shell.js';

const M = 'finance';
const crumbs = (...rest) => [{ label: 'Finance', href: '/finance' }, ...rest];
const money = (v, c = 'IDR') => fmt.money(v, c);
const TYPE = { asset: 'Aset', liability: 'Kewajiban', equity: 'Ekuitas', income: 'Pendapatan', expense: 'Beban' };
const SUBTYPE = {
  cash: 'Kas', bank: 'Bank', receivable: 'Piutang', inventory: 'Persediaan', tax_in: 'Pajak masukan', current_asset: 'Aset lancar', fixed_asset: 'Aset tetap',
  payable: 'Hutang usaha', tax_out: 'Pajak keluaran', current_liability: 'Kewajiban lancar', long_term_liability: 'Kewajiban jangka panjang', equity: 'Ekuitas',
  retained_earnings: 'Laba ditahan', revenue: 'Pendapatan usaha', other_income: 'Pendapatan lain', cogs: 'Harga pokok', expense: 'Beban operasional', other_expense: 'Beban lain', other: 'Lainnya',
};
const SOURCE = { invoice: 'Invoice', credit_note: 'Credit note', customer_payment: 'Penerimaan customer', bill: 'Tagihan supplier', debit_note: 'Debit note', supplier_payment: 'Pembayaran supplier', receipt: 'Penerimaan barang', delivery: 'Pengiriman barang', adjustment: 'Stock opname', expense_claim: 'Klaim biaya karyawan', expense_payment: 'Pembayaran klaim', payroll: 'Payroll', payroll_payment: 'Pembayaran gaji', asset_acquisition: 'Perolehan aset', depreciation: 'Penyusutan aset', asset_disposal: 'Pelepasan aset', maintenance: 'Pemeliharaan aset' };
const STATUS = { draft: ['Draft', ''], posted: ['Posted', 'green'], cancelled: ['Dibatalkan', ''] };
const entryBadge = (e) => (e.reversed_by ? badge('Dibalik', 'amber') : e.reversal_of ? badge('Pembalikan', 'violet') : badge(...STATUS[e.status]));
const rowLinks = (el) => el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr && !e.target.closest('a,button,input')) navigate(tr.dataset.href); });

registerNav(M, [
  { items: [{ label: 'Overview', href: '/finance', icon: 'home', match: /^\/finance\/?$/ }] },
  { label: 'Pembukuan', items: [{ label: 'Jurnal', href: '/finance/entries', icon: 'ledger' }, { label: 'Chart of Accounts', href: '/finance/accounts', icon: 'layers' }, { label: 'Rekonsiliasi Bank', href: '/finance/reconcile', icon: 'checkCircle' }] },
  { label: 'Laporan', items: [
    { label: 'Laba Rugi', href: '/finance/reports/profit-loss', icon: 'chart' }, { label: 'Neraca', href: '/finance/reports/balance-sheet', icon: 'bars' },
    { label: 'Neraca Saldo', href: '/finance/reports/trial-balance', icon: 'file' }, { label: 'Buku Besar', href: '/finance/reports/general-ledger', icon: 'note' },
    { label: 'Kas & Bank', href: '/finance/reports/cash', icon: 'money' }, { label: 'Saldo Customer/Supplier', href: '/finance/reports/partners', icon: 'users' },
  ] },
  { label: 'Konfigurasi', items: [{ label: 'Periode & Pengaturan', href: '/finance/settings', icon: 'lock' }] },
]);

function rangeBar(onChange, { single = false } = {}) {
  const q = query(); const t = today();
  const from = q.date_from || `${t.slice(0, 4)}-01-01`; const to = q.date_to || q.as_of || t;
  const presets = [['Bulan ini', `${t.slice(0, 7)}-01`, t], ['Bulan lalu', ...prevMonth(t)], ['Tahun ini', `${t.slice(0, 4)}-01-01`, t], ['Tahun lalu', `${Number(t.slice(0, 4)) - 1}-01-01`, `${Number(t.slice(0, 4)) - 1}-12-31`]];
  const bar = html`<div class="card" style="margin-bottom:16px"><div class="toolbar" style="border:0">
    ${single ? html`<label class="row small">Per tanggal <input class="input sm" type="date" data-r="as_of" value="${to}" style="width:auto"></label>`
      : html`<label class="row small">Dari <input class="input sm" type="date" data-r="date_from" value="${from}" style="width:auto"></label><label class="row small">sampai <input class="input sm" type="date" data-r="date_to" value="${to}" style="width:auto"></label>
        <div class="btn-group">${presets.map(([l, a, b]) => html`<button class="btn sm ${from === a && to === b ? 'on' : ''}" data-preset="${a}|${b}">${l}</button>`)}</div>`}
    <div class="grow"></div><button class="btn sm" data-print>${icon('printer', 'sm')} Cetak</button></div></div>`;
  const bind = (root) => {
    root.addEventListener('change', (e) => { const r = e.target.dataset.r; if (!r) return; setQuery({ [r]: e.target.value }); onChange(); });
    root.addEventListener('click', (e) => { const p = e.target.closest('[data-preset]'); if (p) { const [a, b] = p.dataset.preset.split('|'); setQuery({ date_from: a, date_to: b }); onChange(); } if (e.target.closest('[data-print]')) window.print(); });
  };
  return { bar, bind, from, to };
}
function prevMonth(t) { const d = new Date(t.slice(0, 7) + '-01T00:00:00Z'); d.setUTCDate(0); const end = d.toISOString().slice(0, 10); return [`${end.slice(0, 7)}-01`, end]; }

// ---------------------------------------------------------------- overview
export async function overview(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Finance Overview', description: 'Posisi kas, piutang, hutang dan kinerja bulan ini. Jurnal dibuat otomatis dari Sales, Procurement dan Inventory.',
    actions: can(M, 'create') ? html`<a class="btn" href="/finance/reports/profit-loss">${icon('chart', 'sm')} Laba Rugi</a><a class="btn primary" href="/finance/entries/new">${icon('plus', 'sm')} Jurnal manual</a>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  const t = today(); const ms = `${t.slice(0, 7)}-01`;
  let pl; let cash; let entries; let accounts;
  try {
    [pl, cash, entries, accounts] = await Promise.all([api(`/api/finance/reports/profit-loss?date_from=${ms}&date_to=${t}`), api(`/api/finance/reports/cash?date_from=${ms}&date_to=${t}`), api('/api/finance/entries?limit=8'), api('/api/finance/accounts')]);
  } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  const c = accounts.currency; const bal = (st) => accounts.data.filter((a) => a.subtype === st).reduce((x, a) => x + a.balance, 0);
  const p = pl.data;
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Kas & bank', value: fmt.compact(bal('cash') + bal('bank'), c), hint: `${cash.data.accounts.length} akun`, link: '/finance/reports/cash', icon: 'money' })}
      ${kpiCard({ label: 'Piutang usaha', value: fmt.compact(bal('receivable'), c), hint: 'Saldo buku besar', link: '/finance/reports/partners?type=customer', icon: 'receipt' })}
      ${kpiCard({ label: 'Hutang usaha', value: fmt.compact(bal('payable'), c), hint: 'Saldo buku besar', link: '/finance/reports/partners?type=supplier', icon: 'file' })}
      ${kpiCard({ label: 'Laba bersih bulan ini', value: fmt.compact(p.net_profit, c), hint: `Pendapatan ${fmt.compact(p.revenue, c)}`, link: '/finance/reports/profit-loss', tone: p.net_profit < 0 ? 'danger' : 'good', icon: 'chart' })}
    </div>
    <div class="grid g-main">
      <div class="card"><div class="card-head"><div><h3>Jurnal terbaru</h3><p>Otomatis dan manual</p></div><a class="btn sm ghost" href="/finance/entries">Semua</a></div>
        <div class="card-body flush">${entries.data.length ? html`<div class="table-wrap"><table class="data"><tbody>${entries.data.map((e) => html`<tr class="clickable" data-href="/finance/entries/${e.id}"><td><b>${e.number || 'Draft'}</b><div class="secondary-text">${e.source_type ? SOURCE[e.source_type] || e.source_type : 'Jurnal manual'}</div></td><td>${e.reference || e.description}</td><td class="nowrap">${fmt.date(e.entry_date)}</td><td class="num">${money(e.amount, c)}</td></tr>`)}</tbody></table></div>`
          : emptyState({ icon: 'ledger', title: 'Belum ada jurnal', text: 'Jurnal otomatis muncul saat invoice, tagihan, pembayaran dan pergerakan stok diposting. Catat saldo awal lewat jurnal manual.' })}</div></div>
      <div class="stack">
        <div class="card"><div class="card-head"><h3>Laba rugi bulan ini</h3></div><div class="card-body"><dl class="kv">
          <dt>Pendapatan</dt><dd class="num">${money(p.revenue, c)}</dd><dt>Harga pokok</dt><dd class="num">− ${money(p.cogs, c)}</dd><dt><b>Laba kotor</b></dt><dd class="num"><b>${money(p.gross_profit, c)}</b></dd>
          <dt>Beban operasional</dt><dd class="num">− ${money(p.operating_expenses, c)}</dd><dt>Lain-lain (bersih)</dt><dd class="num">${money(p.other_income - p.other_expense, c)}</dd>
          <dt><b>Laba bersih</b></dt><dd class="num"><b style="color:${p.net_profit < 0 ? 'var(--red)' : 'var(--green)'}">${money(p.net_profit, c)}</b></dd></dl></div></div>
        <div class="card"><div class="card-head"><h3>Kas & bank</h3><a class="btn sm ghost" href="/finance/reconcile">Rekonsiliasi</a></div><div class="card-body flush"><ul class="list-plain">${cash.data.accounts.map((a) => html`<li><a class="li-link" href="/finance/reports/general-ledger?account_id=${a.id}"><span class="grow"><b>${a.name}</b><br><span class="muted small">${a.code} · masuk ${fmt.compact(a.inflow, c)} · keluar ${fmt.compact(a.outflow, c)}</span></span><b class="num">${money(a.closing, c)}</b></a></li>`)}</ul></div></div>
      </div>
    </div>`);
  rowLinks(el);
}

// ---------------------------------------------------------------- accounts
const ACCOUNT_FIELDS = [
  { name: 'code', label: 'Kode', required: true, max: 20, placeholder: 'mis. 6-5000' }, { name: 'name', label: 'Nama akun', required: true },
  { name: 'account_type', label: 'Tipe', type: 'select', required: true, options: Object.entries(TYPE).map(([value, label]) => ({ value, label })) },
  { name: 'subtype', label: 'Subtipe (laporan)', type: 'select', required: true, options: Object.entries(SUBTYPE).map(([value, label]) => ({ value, label })) },
  { name: 'reconcile', label: 'Rekonsiliasi', type: 'checkbox', checkboxLabel: 'Dapat direkonsiliasi (bank/kas)' }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' },
  { name: 'description', label: 'Deskripsi', type: 'textarea', rows: 2 },
];
export async function accounts(el) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const r = await api('/api/finance/accounts?all=1'); const c = r.currency;
  const admin = state.me.membership.is_admin;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Chart of Accounts' }), title: 'Chart of Accounts', description: 'Daftar akun dan saldonya hari ini. Akun bertanda ⚙ dipakai jurnal otomatis.', actions: admin ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Akun baru</button>` : '' })}
    ${Object.entries(TYPE).map(([t, label]) => { const list = r.data.filter((a) => a.account_type === t); return html`<div class="card" style="margin-bottom:16px"><div class="card-head"><h3>${label}</h3><b class="num">${money(list.reduce((x, a) => x + a.balance, 0), c)}</b></div>
      <div class="table-wrap"><table class="data"><tbody>${list.map((a) => html`<tr class="clickable" data-href="/finance/reports/general-ledger?account_id=${a.id}" style="${a.active ? '' : 'opacity:.55'}">
        <td style="width:110px"><b>${a.code}</b></td><td>${a.name}${a.system_key ? html` <span title="Akun sistem untuk jurnal otomatis">⚙</span>` : ''}<div class="secondary-text">${SUBTYPE[a.subtype] || a.subtype}${a.reconcile ? ' · rekonsiliasi' : ''}${a.active ? '' : ' · nonaktif'}</div></td>
        <td class="num"><b>${money(a.balance, c)}</b></td><td style="width:60px">${admin ? html`<button class="btn ghost sm icon" data-edit="${a.id}" aria-label="Ubah">${icon('edit', 'sm')}</button>` : ''}</td></tr>`)}</tbody></table></div></div>`; })}</div>`);
  rowLinks(el);
  const edit = (a) => {
    const d = openDrawer({ title: a ? `Ubah ${a.code}` : 'Akun baru', body: html`${a?.system_key ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Akun sistem: dipakai jurnal otomatis. Kode dan nama boleh diubah, tipe tidak.</div>` : ''}<form data-form>${formFields(ACCOUNT_FIELDS, a || { account_type: 'expense', subtype: 'expense', active: true })}</form><div class="callout red hidden" data-err style="margin-top:12px"></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-save>Simpan</button>` });
    $('[data-save]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const form = $('[data-form]', d.el); const v = collect(form, ACCOUNT_FIELDS); if (!validate(form, ACCOUNT_FIELDS, v)) return;
      try { await api(`/api/finance/accounts${a ? '/' + a.id : ''}`, { method: a ? 'PUT' : 'POST', body: v }); toast('Akun disimpan'); d.close(); accounts(el); }
      catch (err) { const b = $('[data-err]', d.el); b.textContent = err.message; b.classList.remove('hidden'); }
    }));
  };
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-edit]'); if (b) { e.stopPropagation(); edit(r.data.find((a) => a.id === b.dataset.edit)); } if (e.target.closest('[data-new]')) edit(null); });
}

// ----------------------------------------------------------------- entries
export async function entries(el) {
  const journals = (await api('/api/finance/journals')).data;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Jurnal' }), title: 'Jurnal', description: 'Seluruh jurnal: otomatis dari dokumen modul lain dan jurnal manual (memorial).',
    actions: can(M, 'create') ? html`<a class="btn primary" href="/finance/entries/new">${icon('plus', 'sm')} Jurnal manual</a>` : '' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, referensi, keterangan…',
    filters: [
      { key: 'origin', label: 'Asal', type: 'chips', default: '', options: [{ value: '', label: 'Semua' }, { value: 'auto', label: 'Otomatis' }, { value: 'manual', label: 'Manual' }] },
      { key: 'journal_id', label: 'Jurnal', options: journals.map((j) => ({ value: j.id, label: `${j.code} · ${j.name}` })) },
      { key: 'status', label: 'Status', options: [{ value: 'draft', label: 'Draft' }, { value: 'posted', label: 'Posted' }, { value: 'cancelled', label: 'Dibatalkan' }] },
    ],
    columns: [
      { label: 'Nomor', render: (e) => html`<span class="primary-text">${e.number || 'Draft'}</span><div class="secondary-text">${e.journal_name}</div>` },
      { label: 'Tanggal', render: (e) => html`<span class="nowrap">${fmt.date(e.entry_date)}</span>` },
      { label: 'Referensi', render: (e) => html`${e.reference || '—'}<div class="secondary-text">${e.description}</div>` },
      { label: 'Sumber', render: (e) => (e.source_type ? html`${e.source_link ? html`<a href="${e.source_link}">${SOURCE[e.source_type] || e.source_type}</a>` : SOURCE[e.source_type]}` : 'Manual') },
      { label: 'Status', render: entryBadge },
      { label: 'Jumlah', align: 'num', render: (e) => html`<b>${money(e.amount)}</b>` },
    ],
    fetch: (p, signal) => api('/api/finance/entries' + qs(p), { signal }),
    rowLink: (e) => `/finance/entries/${e.id}`,
    empty: { icon: 'ledger', title: 'Belum ada jurnal', text: 'Jurnal otomatis dibuat saat dokumen di Sales, Procurement dan Inventory diposting.' },
  });
}

async function entryEditor(el, existing = null) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const [journals, accs] = await Promise.all([api('/api/finance/journals'), api('/api/finance/accounts')]);
  const misc = journals.data.find((j) => j.code === 'MISC');
  const st = { lines: existing ? existing.lines.map((l) => ({ account_id: l.account_id, description: l.description, debit: Number(l.debit) || '', credit: Number(l.credit) || '' })) : [{ account_id: '', description: '', debit: '', credit: '' }, { account_id: '', description: '', debit: '', credit: '' }] };
  const accOptions = (sel) => html`<option value="">Pilih akun…</option>${Object.entries(TYPE).map(([t, label]) => html`<optgroup label="${label}">${accs.data.filter((a) => a.account_type === t).map((a) => html`<option value="${a.id}" ${a.id === sel ? raw('selected') : ''}>${a.code} · ${a.name}</option>`)}</optgroup>`)}`;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Jurnal', href: '/finance/entries' }, { label: existing ? existing.number || 'Draft' : 'Baru' }), title: existing ? 'Ubah jurnal draft' : 'Jurnal manual', description: 'Untuk saldo awal, setoran modal, biaya, penyusutan, koreksi dan transaksi di luar modul lain. Total debit harus sama dengan total kredit.',
    actions: html`<a class="btn" href="${existing ? `/finance/entries/${existing.id}` : '/finance/entries'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan draft</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="card" style="margin-bottom:16px"><div class="card-body"><div class="form-grid">
      <div class="field"><label>Jurnal</label><select class="input" name="journal_id">${journals.data.map((j) => html`<option value="${j.id}" ${j.id === (existing?.journal_id || misc?.id) ? raw('selected') : ''}>${j.code} · ${j.name}</option>`)}</select></div>
      <div class="field"><label>Tanggal</label><input class="input" type="date" name="entry_date" value="${existing?.entry_date || today()}"></div>
      <div class="field"><label>Referensi</label><input class="input" name="reference" maxlength="160" value="${existing?.reference || ''}" placeholder="mis. Saldo awal 2026"></div>
      <div class="field"><label>Keterangan</label><input class="input" name="description" maxlength="500" value="${existing?.description || ''}"></div>
    </div></div></div>
    <div class="card"><div class="card-head"><h3>Baris jurnal</h3><button class="btn sm" data-add>${icon('plus', 'sm')} Tambah baris</button></div>
      <div class="table-wrap"><table class="data lines-table"><thead><tr><th style="min-width:260px">Akun</th><th>Keterangan</th><th class="num col-num">Debit</th><th class="num col-num">Kredit</th><th class="col-x"></th></tr></thead><tbody data-lines></tbody>
      <tfoot><tr><td colspan="2">Total <span data-balance></span></td><td class="num" data-td></td><td class="num" data-tc></td><td></td></tr></tfoot></table></div></div></div>`);
  const body = $('[data-lines]', el);
  const totals = () => { const d = st.lines.reduce((a, l) => a + (Number(l.debit) || 0), 0); const c = st.lines.reduce((a, l) => a + (Number(l.credit) || 0), 0);
    $('[data-td]', el).textContent = money(d); $('[data-tc]', el).textContent = money(c);
    render($('[data-balance]', el), Math.abs(d - c) < 0.005 && d > 0 ? badge('Seimbang', 'green') : badge(`Selisih ${money(Math.abs(d - c))}`, 'red')); };
  const paint = () => { render(body, st.lines.map((l, i) => html`<tr data-i="${i}"><td><select class="input sm" data-f="account_id">${accOptions(l.account_id)}</select></td><td><input class="input sm" data-f="description" value="${l.description}"></td>
    <td><input class="input sm num" type="number" min="0" step="any" data-f="debit" value="${l.debit}"></td><td><input class="input sm num" type="number" min="0" step="any" data-f="credit" value="${l.credit}"></td>
    <td><button class="btn ghost sm icon" data-rm="${i}" aria-label="Hapus">${icon('trash', 'sm')}</button></td></tr>`)); totals(); };
  paint();
  body.addEventListener('input', (e) => { const tr = e.target.closest('[data-i]'); const f = e.target.dataset.f; if (!tr || !f) return; const l = st.lines[Number(tr.dataset.i)]; l[f] = e.target.value;
    if (f === 'debit' && e.target.value) { l.credit = ''; $('[data-f=credit]', tr).value = ''; } if (f === 'credit' && e.target.value) { l.debit = ''; $('[data-f=debit]', tr).value = ''; } totals(); });
  body.addEventListener('change', (e) => { const tr = e.target.closest('[data-i]'); if (tr && e.target.dataset.f === 'account_id') st.lines[Number(tr.dataset.i)].account_id = e.target.value; });
  el.addEventListener('click', (e) => { if (e.target.closest('[data-add]')) { st.lines.push({ account_id: '', description: '', debit: '', credit: '' }); paint(); } const rm = e.target.closest('[data-rm]'); if (rm && st.lines.length > 2) { st.lines.splice(Number(rm.dataset.rm), 1); paint(); } });
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const v = (n) => $(`[name=${n}]`, el).value.trim();
    const lines = st.lines.filter((l) => l.account_id || l.debit || l.credit).map((l) => ({ account_id: l.account_id, description: l.description, debit: Number(l.debit) || 0, credit: Number(l.credit) || 0 }));
    const b2 = { journal_id: v('journal_id'), entry_date: v('entry_date'), reference: v('reference'), description: v('description'), lines };
    try { const r = existing ? await api(`/api/finance/entries/${existing.id}`, { method: 'PUT', body: b2 }) : await api('/api/finance/entries', { method: 'POST', body: b2 }); toast('Draft jurnal disimpan'); navigate(`/finance/entries/${existing ? existing.id : r.data.id}`, { replace: true }); }
    catch (ex) { const b = $('[data-err]', el); b.textContent = ex.message; b.classList.remove('hidden'); window.scrollTo({ top: 0 }); }
  }));
}
export const newEntry = (el) => entryEditor(el);
export async function editEntry(el, id) { const d = (await api(`/api/finance/entries/${id}`)).data; if (d.status !== 'draft') { navigate(`/finance/entries/${id}`, { replace: true }); return; } entryEditor(el, d); }

export async function entry(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/finance/entries/${id}`)).data; } catch (e) { render(el, html`<div class="page">${errorState(e.message, false)}</div>`); return; }
  const A = [];
  if (d.status === 'draft' && can(M, 'update')) A.push(html`<a class="btn" href="/finance/entries/${id}/edit">${icon('edit', 'sm')} Ubah</a><button class="btn" data-a="cancel">Batalkan</button>${actionAllowed('finance.entries.post') ? html`<button class="btn primary" data-a="post">${icon('check', 'sm')} Posting</button>` : ''}`);
  if (d.status === 'posted' && !d.reversed_by && !d.source_module && !d.reversal_of && can(M, 'approve') && actionAllowed('finance.entries.reverse')) A.push(html`<button class="btn" data-a="reverse">${icon('restore', 'sm')} Balik jurnal</button>`);
  A.push(html`<button class="btn" data-print>${icon('printer', 'sm')} Cetak</button>`);
  const td = d.lines.reduce((a, l) => a + Number(l.debit), 0); const tc = d.lines.reduce((a, l) => a + Number(l.credit), 0);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Jurnal', href: '/finance/entries' }, { label: d.number || 'Draft' }), title: d.number || 'Jurnal draft', description: `${d.journal_name} · ${fmt.date(d.entry_date)}${d.reference ? ' · ' + d.reference : ''}`, actions: html`${A}` })}
    ${d.source_module ? html`<div class="callout" style="margin-bottom:14px">${icon('link', 'sm')} Jurnal otomatis dari ${SOURCE[d.source_type] || d.source_type}${d.source_link ? html` · <a href="${d.source_link}">buka dokumen sumber</a>` : ''}. Koreksi dilakukan di dokumen sumber (credit note, debit note, batal pembayaran).</div>` : ''}
    ${d.reversed_by ? html`<div class="callout amber" style="margin-bottom:14px">${icon('restore', 'sm')} Dibalik oleh <a href="/finance/entries/${d.reversed_by}">${d.reversed_by_number}</a>.</div>` : ''}
    ${d.reversal_of ? html`<div class="callout" style="margin-bottom:14px">${icon('restore', 'sm')} Pembalikan dari <a href="/finance/entries/${d.reversal_of}">${d.reversal_of_number}</a>.</div>` : ''}
    <div class="grid g-main"><div class="card"><div class="doc-bar">${entryBadge(d)}<span class="muted small">Dibuat ${d.created_by_name || 'Sistem'} · ${fmt.datetime(d.created_at)}${d.posted_at ? ` · diposting ${fmt.datetime(d.posted_at)}` : ''}</span></div>
      ${d.description ? html`<div class="card-body" style="padding-bottom:0"><p style="margin:0">${d.description}</p></div>` : ''}
      <div class="table-wrap" style="margin-top:12px"><table class="data"><thead><tr><th>Akun</th><th>Mitra</th><th>Keterangan</th><th class="num">Debit</th><th class="num">Kredit</th></tr></thead>
        <tbody>${d.lines.map((l) => html`<tr class="clickable" data-href="/finance/reports/general-ledger?account_id=${l.account_id}"><td><b>${l.account_code}</b> ${l.account_name}</td><td>${l.partner_name || '—'}</td><td>${l.description}</td><td class="num">${Number(l.debit) ? money(l.debit, d.currency) : ''}</td><td class="num">${Number(l.credit) ? money(l.credit, d.currency) : ''}</td></tr>`)}</tbody>
        <tfoot><tr><td colspan="3">Total</td><td class="num">${money(td, d.currency)}</td><td class="num">${money(tc, d.currency)}</td></tr></tfoot></table></div></div>
      <div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(d.events)}</div></div></div></div>`);
  rowLinks(el);
  $('[data-print]', el)?.addEventListener('click', () => window.print());
  el.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', async () => {
    const a = b.dataset.a; let body = {};
    if (a === 'reverse') { const ok = await confirmDialog({ title: `Balik ${d.number}?`, message: 'Jurnal pembalikan (debit ↔ kredit) diposting hari ini.', reason: true, danger: true, confirmLabel: 'Balik jurnal' }); if (!ok) return; body = { reason: ok.reason }; }
    if (a === 'cancel' && !(await confirmDialog({ title: 'Batalkan draft?', message: 'Draft jurnal dibatalkan.', danger: true, confirmLabel: 'Batalkan' }))) return;
    busy(b, async () => { const r = await api(`/api/finance/entries/${id}/actions/${a}`, { method: 'POST', body }); toast(a === 'post' ? `Diposting ${r.data.number}` : a === 'reverse' ? `Dibalik dengan ${r.data.number}` : 'Draft dibatalkan'); entry(el, id); });
  }));
}

// ----------------------------------------------------------------- reports
const amountRows = (rows, c) => rows.map((r) => html`<tr class="clickable" data-href="/finance/reports/general-ledger?account_id=${r.id}"><td style="padding-left:28px">${r.code} ${r.name}</td><td class="num">${money(r.movement ?? r.balance, c)}</td></tr>`);

export async function profitLoss(el) {
  const draw = async () => {
    const rb = rangeBar(draw);
    render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Laba Rugi' }), title: 'Laporan Laba Rugi', description: `Periode ${fmt.date(rb.from)} – ${fmt.date(rb.to)}` })}${rb.bar}<div data-body>${loadingBlock()}</div></div>`);
    rb.bind(el);
    const d = (await api(`/api/finance/reports/profit-loss?date_from=${rb.from}&date_to=${rb.to}`)).data; const c = d.currency;
    const grp = (pred) => d.rows.filter(pred);
    const head = (l, v, strong) => html`<tr style="background:var(--surface-2)"><td>${strong ? html`<b>${l}</b>` : l}</td><td class="num">${strong ? html`<b>${money(v, c)}</b>` : money(v, c)}</td></tr>`;
    render($('[data-body]', el), html`<div class="card"><div class="table-wrap"><table class="data"><tbody>
      ${head('Pendapatan usaha', d.revenue, true)}${amountRows(grp((r) => r.account_type === 'income' && r.subtype === 'revenue'), c)}
      ${head('Harga pokok penjualan', -d.cogs, true)}${amountRows(grp((r) => r.subtype === 'cogs'), c)}
      ${head('Laba kotor', d.gross_profit, true)}
      ${head('Beban operasional', -d.operating_expenses, true)}${amountRows(grp((r) => r.account_type === 'expense' && !['cogs', 'other_expense'].includes(r.subtype)), c)}
      ${head('Laba usaha', d.operating_profit, true)}
      ${head('Pendapatan lain-lain', d.other_income)}${amountRows(grp((r) => r.account_type === 'income' && r.subtype !== 'revenue'), c)}
      ${head('Beban lain-lain', -d.other_expense)}${amountRows(grp((r) => r.subtype === 'other_expense'), c)}
      <tr><td><b style="font-size:16px">Laba (rugi) bersih</b></td><td class="num"><b style="font-size:16px;color:${d.net_profit < 0 ? 'var(--red)' : 'var(--green)'}">${money(d.net_profit, c)}</b></td></tr>
    </tbody></table></div></div>`);
    rowLinks(el);
  };
  draw();
}

export async function balanceSheet(el) {
  const draw = async () => {
    const rb = rangeBar(draw, { single: true });
    render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Neraca' }), title: 'Neraca', description: `Posisi keuangan per ${fmt.date(rb.to)}` })}${rb.bar}<div data-body>${loadingBlock()}</div></div>`);
    rb.bind(el);
    const d = (await api(`/api/finance/reports/balance-sheet?as_of=${rb.to}`)).data; const c = d.currency;
    const section = (title, list, total) => html`<div class="card"><div class="card-head"><h3>${title}</h3><b class="num">${money(total, c)}</b></div><div class="table-wrap"><table class="data"><tbody>${list.length ? list.map((r) => html`<tr ${r.id ? raw(`class="clickable" data-href="/finance/reports/general-ledger?account_id=${r.id}"`) : ''}><td>${r.code ? html`<b>${r.code}</b> ` : ''}${r.name}</td><td class="num">${money(r.balance, c)}</td></tr>`) : html`<tr><td class="muted">Tidak ada saldo.</td><td></td></tr>`}</tbody></table></div></div>`;
    render($('[data-body]', el), html`${d.balanced ? '' : html`<div class="callout red" style="margin-bottom:14px">${icon('alert', 'sm')} Neraca tidak seimbang. Periksa jurnal.</div>`}
      <div class="grid g-2"><div class="stack">${section('Aset', d.assets, d.total_assets)}</div><div class="stack">${section('Kewajiban', d.liabilities, d.total_liabilities)}${section('Ekuitas', d.equity, d.total_equity)}
        <div class="card"><div class="card-body row between"><b>Total kewajiban + ekuitas</b><b class="num">${money(d.total_liabilities + d.total_equity, c)}</b></div></div></div></div>`);
    rowLinks(el);
  };
  draw();
}

export async function trialBalance(el) {
  const draw = async () => {
    const rb = rangeBar(draw);
    render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Neraca Saldo' }), title: 'Neraca Saldo', description: `Periode ${fmt.date(rb.from)} – ${fmt.date(rb.to)}` })}${rb.bar}<div data-body>${loadingBlock()}</div></div>`);
    rb.bind(el);
    const d = (await api(`/api/finance/reports/trial-balance?date_from=${rb.from}&date_to=${rb.to}`)).data; const c = d.currency;
    render($('[data-body]', el), html`<div class="card"><div class="table-wrap"><table class="data"><thead><tr><th>Akun</th><th class="num">Saldo awal</th><th class="num">Debit</th><th class="num">Kredit</th><th class="num">Saldo akhir</th></tr></thead>
      <tbody>${d.rows.map((r) => html`<tr class="clickable" data-href="/finance/reports/general-ledger?account_id=${r.id}"><td><b>${r.code}</b> ${r.name}<div class="secondary-text">${TYPE[r.account_type]}</div></td><td class="num">${money(r.opening, c)}</td><td class="num">${money(r.debit, c)}</td><td class="num">${money(r.credit, c)}</td><td class="num"><b>${money(r.closing, c)}</b></td></tr>`)}</tbody>
      <tfoot><tr><td>Total mutasi ${d.totals.balanced ? badge('Seimbang', 'green') : badge('Tidak seimbang', 'red')}</td><td></td><td class="num">${money(d.totals.debit, c)}</td><td class="num">${money(d.totals.credit, c)}</td><td></td></tr></tfoot></table></div></div>`);
    rowLinks(el);
  };
  draw();
}

export async function generalLedger(el) {
  const accs = (await api('/api/finance/accounts')).data;
  const draw = async () => {
    const accountId = query().account_id || accs.find((a) => a.subtype === 'bank')?.id || accs[0]?.id;
    const rb = rangeBar(draw);
    render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Buku Besar' }), title: 'Buku Besar', description: 'Mutasi per akun dengan saldo berjalan.' })}
      <div class="card" style="margin-bottom:12px"><div class="toolbar" style="border:0"><select class="input sm" data-acc style="max-width:360px">${accs.map((a) => html`<option value="${a.id}" ${a.id === accountId ? raw('selected') : ''}>${a.code} · ${a.name}</option>`)}</select></div></div>${rb.bar}<div data-body>${loadingBlock()}</div></div>`);
    rb.bind(el);
    $('[data-acc]', el).addEventListener('change', (e) => { setQuery({ account_id: e.target.value }); draw(); });
    const d = (await api(`/api/finance/reports/general-ledger?account_id=${accountId}&date_from=${rb.from}&date_to=${rb.to}`)).data; const c = d.currency;
    render($('[data-body]', el), html`<div class="card"><div class="card-head"><div><h3>${d.account.code} · ${d.account.name}</h3><p>${TYPE[d.account.account_type]} · ${SUBTYPE[d.account.subtype] || ''}</p></div><b class="num">Saldo akhir ${money(d.closing, c)}</b></div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Tanggal</th><th>Jurnal</th><th>Keterangan</th><th>Mitra</th><th class="num">Debit</th><th class="num">Kredit</th><th class="num">Saldo</th></tr></thead>
      <tbody><tr style="background:var(--surface-2)"><td colspan="6"><b>Saldo awal</b></td><td class="num"><b>${money(d.opening, c)}</b></td></tr>
        ${d.lines.map((l) => html`<tr class="clickable" data-href="/finance/entries/${l.entry_id}"><td class="nowrap">${fmt.date(l.entry_date)}</td><td><b>${l.number}</b></td><td>${l.description || l.reference}</td><td>${l.partner_name || ''}</td><td class="num">${Number(l.debit) ? money(l.debit, c) : ''}</td><td class="num">${Number(l.credit) ? money(l.credit, c) : ''}</td><td class="num">${money(l.balance, c)}</td></tr>`)}
        ${d.lines.length ? '' : html`<tr><td colspan="7" class="muted">Tidak ada mutasi pada periode ini.</td></tr>`}</tbody></table></div></div>`);
    rowLinks(el);
  };
  draw();
}

export async function cashReport(el) {
  const draw = async () => {
    const rb = rangeBar(draw);
    render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Kas & Bank' }), title: 'Kas & Bank', description: `Mutasi kas dan bank ${fmt.date(rb.from)} – ${fmt.date(rb.to)}` })}${rb.bar}<div data-body>${loadingBlock()}</div></div>`);
    rb.bind(el);
    const d = (await api(`/api/finance/reports/cash?date_from=${rb.from}&date_to=${rb.to}`)).data; const c = d.currency;
    const t = d.accounts.reduce((a, x) => ({ o: a.o + x.opening, i: a.i + x.inflow, out: a.out + x.outflow, cl: a.cl + x.closing }), { o: 0, i: 0, out: 0, cl: 0 });
    const cat = d.by_category;
    render($('[data-body]', el), html`<div class="grid g-3" style="margin-bottom:16px">${kpiCard({ label: 'Dari customer', value: money(cat.customers || 0, c), tone: 'good' })}${kpiCard({ label: 'Ke supplier', value: money(-(cat.suppliers || 0), c) })}${kpiCard({ label: 'Lain-lain (bersih)', value: money(cat.other || 0, c) })}</div>
      <div class="card"><div class="table-wrap"><table class="data"><thead><tr><th>Akun</th><th class="num">Saldo awal</th><th class="num">Masuk</th><th class="num">Keluar</th><th class="num">Saldo akhir</th></tr></thead>
      <tbody>${d.accounts.map((a) => html`<tr class="clickable" data-href="/finance/reports/general-ledger?account_id=${a.id}"><td><b>${a.code}</b> ${a.name}</td><td class="num">${money(a.opening, c)}</td><td class="num" style="color:var(--green)">${money(a.inflow, c)}</td><td class="num" style="color:var(--red)">${money(a.outflow, c)}</td><td class="num"><b>${money(a.closing, c)}</b></td></tr>`)}</tbody>
      <tfoot><tr><td>Total</td><td class="num">${money(t.o, c)}</td><td class="num">${money(t.i, c)}</td><td class="num">${money(t.out, c)}</td><td class="num">${money(t.cl, c)}</td></tr></tfoot></table></div></div>`);
    rowLinks(el);
  };
  draw();
}

export async function partners(el) {
  const type = query().type === 'supplier' ? 'supplier' : 'customer';
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Saldo Customer/Supplier' }), title: type === 'customer' ? 'Saldo Piutang per Customer' : 'Saldo Hutang per Supplier', description: 'Dari buku besar piutang / hutang usaha.',
    actions: html`<div class="btn-group"><a class="btn sm ${type === 'customer' ? 'on' : ''}" href="/finance/reports/partners?type=customer">Customer</a><a class="btn sm ${type === 'supplier' ? 'on' : ''}" href="/finance/reports/partners?type=supplier">Supplier</a></div>` })}<div data-body>${loadingBlock()}</div></div>`);
  const r = await api(`/api/finance/reports/partners?type=${type}`); const c = r.currency;
  render($('[data-body]', el), html`<div class="card">${r.data.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>${type === 'customer' ? 'Customer' : 'Supplier'}</th><th class="num">Debit</th><th class="num">Kredit</th><th class="num">Saldo</th></tr></thead>
    <tbody>${r.data.map((p) => html`<tr ${p.partner_id ? raw(`class="clickable" data-href="${type === 'customer' ? '/crm/customers/' : '/procurement/suppliers/'}${p.partner_id}"`) : ''}><td><b>${p.partner_name}</b></td><td class="num">${money(p.debit, c)}</td><td class="num">${money(p.credit, c)}</td><td class="num"><b>${money(p.balance, c)}</b></td></tr>`)}</tbody>
    <tfoot><tr><td>Total</td><td></td><td></td><td class="num">${money(r.data.reduce((a, p) => a + p.balance, 0), c)}</td></tr></tfoot></table></div>` : emptyState({ icon: 'users', title: 'Tidak ada saldo terbuka' })}</div>`);
  rowLinks(el);
}

// ------------------------------------------------------- bank reconciliation
export async function reconcilePage(el) {
  const accs = (await api('/api/finance/accounts')).data.filter((a) => a.reconcile);
  const draw = async () => {
    const accountId = query().account_id || accs.find((a) => a.subtype === 'bank')?.id || accs[0]?.id;
    const show = query().show || 'open';
    render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Rekonsiliasi Bank' }), title: 'Rekonsiliasi Bank', description: 'Cocokkan mutasi buku dengan rekening koran. Centang baris yang sudah muncul di rekening koran.' })}
      <div class="card" style="margin-bottom:12px"><div class="toolbar" style="border:0"><select class="input sm" data-acc style="max-width:320px">${accs.map((a) => html`<option value="${a.id}" ${a.id === accountId ? raw('selected') : ''}>${a.code} · ${a.name}</option>`)}</select>
        <div class="btn-group"><button class="btn sm ${show === 'open' ? 'on' : ''}" data-show="open">Belum cocok</button><button class="btn sm ${show === 'all' ? 'on' : ''}" data-show="all">Semua</button></div></div></div><div data-body>${loadingBlock()}</div></div>`);
    $('[data-acc]', el).addEventListener('change', (e) => { setQuery({ account_id: e.target.value }); draw(); });
    if (!accountId) { render($('[data-body]', el), html`<div class="card">${emptyState({ title: 'Belum ada akun yang dapat direkonsiliasi' })}</div>`); return; }
    const d = (await api(`/api/finance/reconcile/${accountId}?show=${show}`)).data; const c = d.currency;
    render($('[data-body]', el), html`<div class="grid g-3" style="margin-bottom:16px">${kpiCard({ label: 'Saldo buku', value: money(d.book_balance, c) })}${kpiCard({ label: 'Sudah cocok dengan rekening koran', value: money(d.reconciled_balance, c), tone: 'good' })}${kpiCard({ label: 'Belum dicocokkan', value: money(d.book_balance - d.reconciled_balance, c), tone: Math.abs(d.book_balance - d.reconciled_balance) > 0.005 ? 'warning' : '' })}</div>
      <div class="card"><div class="toolbar"><input class="input sm" data-ref placeholder="Referensi rekening koran (mis. RK Nov 2026)" style="max-width:300px">${can(M, 'update') && actionAllowed('finance.reconcile') ? html`<button class="btn sm primary" data-on>${icon('check', 'sm')} Tandai cocok</button><button class="btn sm" data-off>Batalkan cocok</button>` : ''}<span class="muted small" data-sel></span></div>
      <div class="table-wrap"><table class="data"><thead><tr><th style="width:36px"><input type="checkbox" data-all aria-label="Pilih semua"></th><th>Tanggal</th><th>Jurnal</th><th>Keterangan</th><th class="num">Masuk</th><th class="num">Keluar</th><th>Status</th></tr></thead>
      <tbody>${d.lines.length ? d.lines.map((l) => html`<tr><td><input type="checkbox" data-line="${l.id}"></td><td class="nowrap">${fmt.date(l.entry_date)}</td><td><a href="/finance/entries/${l.entry_id}">${l.number}</a></td><td>${l.description || l.reference}<div class="secondary-text">${l.partner_name || ''}</div></td>
        <td class="num">${Number(l.debit) ? money(l.debit, c) : ''}</td><td class="num">${Number(l.credit) ? money(l.credit, c) : ''}</td><td>${l.reconciled_at ? badge(l.statement_ref || 'Cocok', 'green') : badge('Belum', 'amber')}</td></tr>`) : html`<tr><td colspan="7">${emptyState({ icon: 'checkCircle', title: 'Semua mutasi sudah dicocokkan' })}</td></tr>`}</tbody></table></div></div>`);
    const selected = () => $$('[data-line]:checked', el).map((x) => x.dataset.line);
    el.querySelector('[data-all]')?.addEventListener('change', (e) => { $$('[data-line]', el).forEach((x) => { x.checked = e.target.checked; }); $('[data-sel]', el).textContent = `${selected().length} dipilih`; });
    $('[data-body]', el).addEventListener('change', (e) => { if (e.target.dataset.line) $('[data-sel]', el).textContent = `${selected().length} dipilih`; });
    const act = (on) => async (e) => { const ids = selected(); if (!ids.length) { toast('Pilih baris terlebih dahulu.', 'error'); return; } busy(e.currentTarget, async () => { const r = await api(`/api/finance/reconcile/${accountId}`, { method: 'POST', body: { line_ids: ids, reconciled: on, statement_ref: $('[data-ref]', el).value } }); toast(`${r.data.count} baris ${on ? 'dicocokkan' : 'dibatalkan'}`); draw(); }); };
    $('[data-on]', el)?.addEventListener('click', act(true)); $('[data-off]', el)?.addEventListener('click', act(false));
  };
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-show]'); if (b) { setQuery({ show: b.dataset.show }); draw(); } });
  draw();
}

// ---------------------------------------------------------------- settings
export async function settingsPage(el) {
  const [r, journals] = await Promise.all([api('/api/finance/settings'), api('/api/finance/journals')]);
  const s = r.data;
  const months = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Periode & Pengaturan' }), title: 'Periode & Pengaturan', description: `Berlaku untuk ${state.me.organization.name}.` })}
    <div class="card" style="margin-bottom:16px"><div class="card-head"><div><h3>Tutup periode akuntansi</h3><p>Setelah ditutup, tidak ada jurnal (termasuk dari dokumen modul lain) yang dapat diposting pada atau sebelum tanggal ini.</p></div>${s.lock_date ? badge(`Ditutup s.d. ${fmt.date(s.lock_date)}`, 'amber') : badge('Semua periode terbuka', 'green')}</div>
      <div class="card-body">${r.can_edit && can(M, 'approve') ? html`<form data-form class="form-grid"><div class="field"><label>Tutup sampai tanggal</label><input class="input" type="date" name="lock_date" value="${s.lock_date || ''}" max="${new Date(Date.now() - 86400000).toLocaleDateString('en-CA')}"><span class="help">Kosongkan untuk membuka kembali semua periode.</span></div>
        <div class="field"><label>Awal tahun fiskal</label><select class="input" name="fiscal_year_start_month">${months.map((m, i) => html`<option value="${i + 1}" ${s.fiscal_year_start_month === i + 1 ? raw('selected') : ''}>${m}</option>`)}</select></div>
        <div class="field full"><button class="btn primary" style="width:max-content">${icon('lock', 'sm')} Simpan</button></div></form>`
        : html`<p class="muted" style="margin:0">${icon('lock', 'sm')} Hanya administrator organisasi dengan izin persetujuan yang dapat menutup periode.</p>`}</div></div>
    <div class="card"><div class="card-head"><h3>Jurnal (buku)</h3></div><div class="table-wrap"><table class="data"><tbody>${journals.data.map((j) => html`<tr><td><b>${j.code}</b></td><td>${j.name}</td><td>${j.account_code ? `${j.account_code} · ${j.account_name}` : '—'}</td><td class="num">${fmt.number(j.entry_count)} jurnal</td></tr>`)}</tbody></table></div></div></div>`);
  $('[data-form]', el)?.addEventListener('submit', async (e) => {
    e.preventDefault(); const f = e.currentTarget; const lock = f.lock_date.value || null;
    if (lock && !(await confirmDialog({ title: `Tutup periode s.d. ${fmt.date(lock)}?`, message: 'Invoice, tagihan, pembayaran dan pergerakan stok bertanggal pada/sebelum tanggal ini akan ditolak sampai periode dibuka kembali.', confirmLabel: 'Tutup periode' }))) return;
    try { await api('/api/finance/settings', { method: 'PUT', body: { lock_date: lock, fiscal_year_start_month: Number(f.fiscal_year_start_month.value) } }); toast(lock ? 'Periode ditutup' : 'Semua periode dibuka'); settingsPage(el); } catch (err) { toastError(err); }
  });
}

export function routes(route, guard) {
  route('/finance', guard(M, overview));
  route('/finance/accounts', guard(M, accounts));
  route('/finance/entries', guard(M, entries));
  route('/finance/entries/new', guard(M, newEntry, 'create'));
  route('/finance/entries/:id', guard(M, (el, p) => entry(el, p.id)));
  route('/finance/entries/:id/edit', guard(M, (el, p) => editEntry(el, p.id), 'update'));
  route('/finance/reconcile', guard(M, reconcilePage));
  route('/finance/reports/profit-loss', guard(M, profitLoss));
  route('/finance/reports/balance-sheet', guard(M, balanceSheet));
  route('/finance/reports/trial-balance', guard(M, trialBalance));
  route('/finance/reports/general-ledger', guard(M, generalLedger));
  route('/finance/reports/cash', guard(M, cashReport));
  route('/finance/reports/partners', guard(M, partners));
  route('/finance/settings', guard(M, settingsPage));
}
