// Payroll views (HR): payroll runs, run detail, payslip (printable),
// salary data per employee, salary components and BPJS/overtime settings.
import { html, raw, render, icon, api, fmt, toast, toastError, openDrawer, openModal, confirmDialog, busy, navigate, $, $$, today, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, formFields, collect, validate, timeline, emptyState, errorState, loadingBlock } from '../components.js';
import { can, state, fieldAccess, actionAllowed } from '../shell.js';
import { letterhead } from './settings.js';

const isHr = () => state.me.membership.is_admin || (can('hr', 'approve') && fieldAccess('hr.salary') !== 'hidden');
const crumbs = (...rest) => [{ label: 'HR', href: '/hr' }, { label: 'Payroll', href: '/hr/payroll' }, ...rest];
const STATUS = { draft: ['Draft', ''], confirmed: ['Dikonfirmasi', 'blue'], paid: ['Dibayar', 'green'], cancelled: ['Dibatalkan', 'red'] };
const PTKP = ['TK/0', 'TK/1', 'TK/2', 'TK/3', 'K/0', 'K/1', 'K/2', 'K/3'];
const period = (p) => new Date(`${p}-01T00:00:00`).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
const errBox = (root, err) => { const b = $('[data-err]', root); if (!b) { toastError(err); return; } b.textContent = err.message; b.classList.remove('hidden'); };
const locked = (el, title) => render(el, html`<div class="page">${pageHeader({ crumbs: crumbs(), title })}<div class="card">${emptyState({ icon: 'lock', title: 'Hanya untuk HR', text: 'Payroll hanya dapat diakses administrator atau pemegang izin approve HR.' })}</div></div>`);

// ------------------------------------------------------------------- runs
export async function runs(el) {
  if (!isHr()) return locked(el, 'Payroll');
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const r = await api('/api/hr/payroll/runs');
  const c = r.currency; const money = (v) => fmt.money(v, c);
  const last = r.data.find((x) => x.status !== 'cancelled');
  const next = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; })();
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs(), title: 'Payroll', description: 'Hitung gaji bulanan: prorata, tunjangan per kehadiran, lembur, BPJS dan PPh 21 (TER; tahunan di Desember/saat keluar).',
    actions: html`<a class="btn" href="/hr/payroll/salaries">${icon('users', 'sm')} Data gaji</a><button class="btn primary" data-new>${icon('plus', 'sm')} Proses payroll</button>` })}
    ${r.employees_without_profile ? html`<div class="callout amber" style="margin-bottom:14px">${icon('info', 'sm')} ${r.employees_without_profile} karyawan aktif belum memiliki data gaji dan tidak ikut payroll. <a href="/hr/payroll/salaries">Lengkapi data gaji</a>.</div>` : ''}
    ${last ? html`<div class="grid g-4" style="margin-bottom:16px">${kpiCard({ label: `Gaji bersih ${period(last.period)}`, value: fmt.compact(last.total_net, c), hint: `${last.employee_count} karyawan`, link: `/hr/payroll/${last.id}` })}
      ${kpiCard({ label: 'Total penghasilan', value: fmt.compact(last.total_earnings, c) })}${kpiCard({ label: 'PPh 21', value: fmt.compact(last.total_pph21, c) })}${kpiCard({ label: 'Biaya BPJS perusahaan', value: fmt.compact(last.total_employer, c) })}</div>` : ''}
    <div class="card">${r.data.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Periode</th><th>Nomor</th><th class="num">Karyawan</th><th class="num">Penghasilan</th><th class="num">PPh 21</th><th class="num">Gaji bersih</th><th>Status</th></tr></thead><tbody>
      ${r.data.map((x) => html`<tr class="clickable" data-href="/hr/payroll/${x.id}"><td><b>${period(x.period)}</b><div class="secondary-text">bayar ${fmt.date(x.pay_date)}</div></td><td>${x.number || '—'}</td><td class="num">${x.employee_count}</td><td class="num">${money(x.total_earnings)}</td><td class="num">${money(x.total_pph21)}</td><td class="num"><b>${money(x.total_net)}</b></td><td>${badge(...STATUS[x.status])}</td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'money', title: 'Belum ada payroll', text: 'Atur data gaji karyawan, lalu proses payroll bulanan.' })}</div></div>`);
  el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr) navigate(tr.dataset.href); });
  $('[data-new]', el).addEventListener('click', () => {
    const m = openModal({ title: 'Proses payroll', body: html`<div class="form-grid"><div class="field"><label>Periode</label><input class="input" type="month" name="period" value="${next}"></div><div class="field"><label>Tanggal bayar</label><input class="input" type="date" name="pay_date"></div></div>
      <p class="muted small">Gaji dihitung dari data gaji, absensi dan cuti periode tersebut. Hasil masih draft dan dapat disesuaikan (bonus, THR, potongan) sebelum dikonfirmasi.</p><div class="callout red hidden" data-err></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Hitung payroll</button>` });
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      try { const res = await api('/api/hr/payroll/runs', { method: 'POST', body: { period: $('[name=period]', m.el).value, pay_date: $('[name=pay_date]', m.el).value || null } }); m.close(); navigate(`/hr/payroll/${res.data.id}`); } catch (err) { errBox(m.el, err); }
    }));
  });
}

export async function run(el, id) {
  el = freshView(el);
  if (!isHr()) return locked(el, 'Payroll');
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let r;
  try { r = (await api(`/api/hr/payroll/runs/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const money = (v) => fmt.money(v, r.currency);
  const A = [];
  if (r.status === 'draft') A.push(html`${actionAllowed('hr.payroll.cancel') ? html`<button class="btn" data-a="cancel">Batalkan</button>` : ''}<button class="btn" data-a="recalculate">${icon('refresh', 'sm')} Hitung ulang</button>${actionAllowed('hr.payroll.confirm') ? html`<button class="btn primary" data-a="confirm">${icon('check', 'sm')} Konfirmasi</button>` : ''}`);
  if (r.status === 'confirmed') A.push(html`${actionAllowed('hr.payroll.cancel') ? html`<button class="btn ghost" data-a="cancel">Batalkan</button>` : ''}<a class="btn" href="/api/hr/payroll/runs/${id}/export" download>${icon('download', 'sm')} Daftar transfer</a>${actionAllowed('hr.payroll.pay') ? html`<button class="btn primary" data-pay>${icon('money', 'sm')} Catat pembayaran</button>` : ''}`);
  if (r.status === 'paid') A.push(html`<a class="btn" href="/api/hr/payroll/runs/${id}/export" download>${icon('download', 'sm')} Daftar transfer</a>`);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: period(r.period) }), title: `Payroll ${period(r.period)}`, description: html`${r.number || 'Draft'} · ${fmt.date(r.date_from)} – ${fmt.date(r.date_to)} · bayar ${fmt.date(r.pay_date)}`, actions: html`${badge(...STATUS[r.status])}${A}` })}
    ${r.status === 'draft' ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Draft: periksa slip, tambahkan bonus/THR/potongan bila perlu, lalu konfirmasi. Konfirmasi mengunci slip, menerbitkan slip ke karyawan dan menjurnal ke Finance.</div>` : ''}
    ${r.status === 'cancelled' ? html`<div class="callout red" style="margin-bottom:14px">Dibatalkan: ${r.status_reason}</div>` : ''}
    <div class="grid g-4" style="margin-bottom:16px">${kpiCard({ label: 'Total penghasilan', value: fmt.compact(r.total_earnings, r.currency), hint: `${r.employee_count} karyawan` })}${kpiCard({ label: 'Potongan', value: fmt.compact(r.total_deductions, r.currency), hint: `PPh 21 ${fmt.compact(r.total_pph21, r.currency)} · BPJS ${fmt.compact(r.bpjs_employee, r.currency)}` })}
      ${kpiCard({ label: 'Gaji bersih ditransfer', value: fmt.compact(r.total_net, r.currency) })}${kpiCard({ label: 'Biaya BPJS perusahaan', value: fmt.compact(r.total_employer, r.currency), hint: `Total biaya ${fmt.compact(Number(r.total_earnings) + Number(r.total_employer), r.currency)}` })}</div>
    <div class="grid g-main"><div class="card"><div class="table-wrap"><table class="data"><thead><tr><th>Karyawan</th><th class="num">Hari</th><th class="num">Penghasilan</th><th class="num">BPJS</th><th class="num">PPh 21</th><th class="num">Lain-lain</th><th class="num">Bersih</th></tr></thead><tbody>
      ${r.payslips.map((p) => html`<tr class="clickable" data-href="/hr/payslips/${p.id}"><td><b>${p.employee_name}</b><div class="secondary-text">${p.employee_number}${p.department_name ? ' · ' + p.department_name : ''}${p.annualized ? ' · PPh tahunan' : ''}</div></td>
        <td class="num">${p.paid_days}/${p.working_days}<div class="secondary-text">hadir ${p.attendance_days}${Number(p.overtime_hours) ? ` · lembur ${fmt.number(p.overtime_hours, 1)}j` : ''}</div></td><td class="num">${money(p.gross)}</td><td class="num">${money(p.bpjs_employee)}</td>
        <td class="num" style="${Number(p.pph21) < 0 ? 'color:var(--green)' : ''}">${money(p.pph21)}</td><td class="num">${Number(p.other_deductions) ? money(p.other_deductions) : '—'}</td><td class="num"><b>${money(p.net)}</b></td></tr>`)}</tbody>
      <tfoot><tr><td>Total</td><td></td><td class="num">${money(r.total_earnings)}</td><td class="num">${money(r.bpjs_employee)}</td><td class="num">${money(r.total_pph21)}</td><td></td><td class="num">${money(r.total_net)}</td></tr></tfoot></table></div></div>
      <div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(r.events)}</div></div></div></div>`);
  el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr) navigate(tr.dataset.href); });
  const reload = () => run(el, id);
  $$('[data-a]', el).forEach((b) => b.addEventListener('click', async () => {
    const a = b.dataset.a; let body = {};
    if (a === 'confirm' && !(await confirmDialog({ title: `Konfirmasi payroll ${period(r.period)}?`, message: `${r.employee_count} slip gaji dikunci, diterbitkan ke karyawan dan dijurnal ke Finance (gaji bersih ${money(r.total_net)}).`, confirmLabel: 'Konfirmasi' }))) return;
    if (a === 'cancel') { const ok = await confirmDialog({ title: 'Batalkan payroll?', message: r.status === 'confirmed' ? 'Jurnal Finance dibalik dan slip ditarik.' : 'Draft payroll dibatalkan.', reason: r.status === 'confirmed', danger: true, confirmLabel: 'Batalkan' }); if (!ok) return; body = { reason: ok.reason || '' }; }
    busy(b, async () => { try { await api(`/api/hr/payroll/runs/${id}/actions/${a}`, { method: 'POST', body }); toast({ confirm: 'Payroll dikonfirmasi & dijurnal', recalculate: 'Payroll dihitung ulang', cancel: 'Payroll dibatalkan' }[a]); reload(); } catch (err) { toastError(err); } });
  }));
  $('[data-pay]', el)?.addEventListener('click', () => {
    const m = openModal({ title: 'Catat pembayaran gaji', body: html`<p style="margin-top:0">Total gaji bersih ${money(r.total_net)} kepada ${r.employee_count} karyawan.</p><div class="form-grid"><div class="field"><label>Metode</label><select class="input" name="method"><option value="bank_transfer">Transfer bank</option><option value="cash">Tunai</option></select></div><div class="field"><label>Tanggal bayar</label><input class="input" type="date" name="paid_date" value="${r.pay_date}"></div></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    $('[data-ok]', m.el).addEventListener('click', async () => { try { await api(`/api/hr/payroll/runs/${id}/actions/pay`, { method: 'POST', body: { method: $('[name=method]', m.el).value, paid_date: $('[name=paid_date]', m.el).value } }); m.close(); toast('Pembayaran gaji dicatat'); reload(); } catch (err) { toastError(err); } });
  });
}

// ---------------------------------------------------------------- payslip
export async function payslip(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let p;
  try { p = (await api(`/api/hr/payroll/payslips/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const money = (v) => fmt.money(v, p.currency);
  const group = (kind) => p.lines.filter((l) => l.kind === kind);
  const sum = (kind) => group(kind).reduce((a, l) => a + Number(l.amount), 0);
  const table = (kind, title) => html`<div><div class="section-title" style="margin-top:14px">${title}</div><table><tbody>${group(kind).map((l) => html`<tr><td>${l.name}${l.manual ? html` <span class="badge plain">penyesuaian</span>` : ''}${p.can_edit && l.manual ? html` <button class="btn ghost sm icon no-print" data-del="${l.id}" aria-label="Hapus">${icon('x', 'sm')}</button>` : ''}</td><td style="text-align:right">${money(l.amount)}</td></tr>`)}
    <tr><td><b>Total</b></td><td style="text-align:right"><b>${money(sum(kind))}</b></td></tr></tbody></table></div>`;
  document.getElementById('app')?.classList.toggle('no-sidebar', !isHr());
  render(el, html`<div class="no-print" style="padding:14px 24px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap">
      <button class="btn primary" data-print>${icon('printer', 'sm')} Cetak / Simpan PDF</button>${p.can_edit ? html`<button class="btn" data-adj>${icon('plus', 'sm')} Bonus / THR / potongan</button>` : ''}
      <a class="btn" href="${isHr() ? `/hr/payroll/${p.run_id}` : '/hr/me'}">Kembali</a></div>
    <div class="print-doc card" style="margin-bottom:30px"><div class="print-head">${letterhead()}<div style="text-align:right"><h1>SLIP GAJI</h1><div style="font-weight:700;font-size:15px">${period(p.period)}</div>${p.run_status === 'draft' ? html`<div class="badge amber">DRAFT</div>` : ''}</div></div>
      <div style="display:flex;justify-content:space-between;gap:24px;flex-wrap:wrap"><dl class="kv" style="grid-template-columns:130px auto"><dt>Nama</dt><dd><b>${p.employee_name}</b></dd><dt>Nomor induk</dt><dd>${p.employee_number}</dd><dt>Jabatan</dt><dd>${[p.position_name, p.department_name].filter(Boolean).join(' · ') || '—'}</dd><dt>NPWP</dt><dd>${p.tax_id || '—'}</dd></dl>
        <dl class="kv" style="grid-template-columns:150px auto"><dt>Hari kerja dibayar</dt><dd>${p.paid_days} / ${p.working_days}</dd><dt>Kehadiran</dt><dd>${p.attendance_days} hari</dd>${Number(p.overtime_hours) ? html`<dt>Lembur</dt><dd>${fmt.number(p.overtime_hours, 2)} jam</dd>` : ''}<dt>Status PTKP</dt><dd>${p.ptkp_status}</dd><dt>Rekening</dt><dd>${p.bank_account || '—'}</dd></dl></div>
      <div class="grid g-2" style="gap:28px;align-items:start">${table('earning', 'Penghasilan')}${table('deduction', 'Potongan')}</div>
      <dl class="totals"><dt class="grand">Gaji bersih</dt><dd class="grand">${money(p.net)}</dd></dl>
      ${group('employer').length ? html`<div class="section-title" style="margin-top:18px">Ditanggung perusahaan (tidak dipotong)</div><p class="small muted">${group('employer').map((l) => `${l.name}: ${money(l.amount)}`).join(' · ')}</p>` : ''}
      <p class="small muted">Penghasilan bruto PPh 21: ${money(p.tax_base)}${p.annualized ? ' · perhitungan PPh 21 tahunan (Pasal 17)' : p.ter_rate !== null ? ` · TER kategori ${p.ter_category} ${fmt.number(p.ter_rate, 2)}%` : ''}</p>
      ${state.me.organization.profile?.document_footer ? html`<p class="muted small" style="margin-top:20px;border-top:1px solid #ddd;padding-top:8px;text-align:center">${state.me.organization.profile.document_footer}</p>` : ''}</div>`);
  $('[data-print]', el).addEventListener('click', () => window.print());
  el.addEventListener('click', async (e) => { const b = e.target.closest('[data-del]'); if (b) { try { await api(`/api/hr/payroll/lines/${b.dataset.del}`, { method: 'DELETE' }); payslip(el, id); } catch (err) { toastError(err); } } });
  $('[data-adj]', el)?.addEventListener('click', () => {
    const m = openModal({ title: `Penyesuaian · ${p.employee_name}`, body: html`<div class="form-grid"><div class="field"><label>Jenis</label><select class="input" name="kind"><option value="earning">Tambahan penghasilan</option><option value="deduction">Potongan</option></select></div><div class="field"><label>Jumlah</label><input class="input num" type="number" min="1" name="amount"></div>
      <div class="field full"><label>Keterangan</label><input class="input" name="name" maxlength="160" placeholder="mis. THR Idul Fitri, Bonus kinerja, Cicilan kasbon"></div><div class="field full"><label class="row small"><input type="checkbox" name="taxable" checked> Kena PPh 21 (untuk tambahan penghasilan)</label></div></div><div class="callout red hidden" data-err></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Tambahkan</button>` });
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      try { await api(`/api/hr/payroll/payslips/${id}/lines`, { method: 'POST', body: { kind: $('[name=kind]', m.el).value, name: $('[name=name]', m.el).value, amount: Number($('[name=amount]', m.el).value), taxable: $('[name=taxable]', m.el).checked } }); m.close(); toast('Penyesuaian ditambahkan; PPh 21 dihitung ulang'); payslip(el, id); } catch (err) { errBox(m.el, err); }
    }));
  });
}

// ------------------------------------------------------------ salary data
export async function salaries(el) {
  el = freshView(el);
  if (!isHr()) return locked(el, 'Data Gaji Karyawan');
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const r = await api('/api/hr/payroll/profiles');
  const money = (v) => fmt.money(v, r.currency);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Data Gaji Karyawan' }), title: 'Data Gaji Karyawan', description: 'Gaji pokok, status PTKP, kepesertaan BPJS, lembur dan tunjangan tetap per karyawan. Rahasia: hanya HR.' })}
    <div class="card"><div class="table-wrap"><table class="data"><thead><tr><th>Karyawan</th><th class="num">Gaji pokok</th><th>PTKP</th><th>BPJS</th><th>Komponen</th><th></th></tr></thead><tbody>
      ${r.data.map((e) => html`<tr class="clickable" data-emp="${e.id}"><td><b>${e.full_name}</b><div class="secondary-text">${e.employee_number}${e.department_name ? ' · ' + e.department_name : ''}</div></td>
        <td class="num">${e.basic_salary !== null ? money(e.basic_salary) : html`<span class="badge amber">Belum diatur</span>`}</td><td>${e.ptkp_status || '—'}</td>
        <td class="small">${e.basic_salary === null ? '—' : [e.bpjs_kesehatan && 'Kes', e.bpjs_ketenagakerjaan && 'TK', e.bpjs_pensiun && 'JP'].filter(Boolean).join(' · ') || 'Tidak ikut'}${e.overtime_eligible ? html`<div class="secondary-text">berhak lembur</div>` : ''}</td>
        <td class="small">${e.components.length ? e.components.map((c) => r.components.find((x) => x.id === c.component_id)?.name).join(', ') : '—'}</td><td>${e.payroll_active === false ? badge('Tidak ikut payroll') : ''}</td></tr>`)}</tbody></table></div></div></div>`);
  el.addEventListener('click', (ev) => {
    const tr = ev.target.closest('[data-emp]'); if (!tr) return;
    const e = r.data.find((x) => x.id === tr.dataset.emp);
    const fields = [
      { name: 'basic_salary', label: 'Gaji pokok per bulan', type: 'number', min: 0, required: true },
      { name: 'ptkp_status', label: 'Status PTKP', type: 'select', required: true, options: PTKP.map((p) => ({ value: p, label: p })), help: 'TK = tidak kawin, K = kawin; angka = jumlah tanggungan (maks. 3).' },
      { name: 'bpjs_kesehatan', label: 'BPJS Kesehatan', type: 'checkbox', checkboxLabel: 'Ikut' }, { name: 'bpjs_ketenagakerjaan', label: 'BPJS TK (JHT, JKK, JKM)', type: 'checkbox', checkboxLabel: 'Ikut' },
      { name: 'bpjs_pensiun', label: 'Jaminan Pensiun', type: 'checkbox', checkboxLabel: 'Ikut' }, { name: 'overtime_eligible', label: 'Lembur', type: 'checkbox', checkboxLabel: 'Berhak upah lembur' },
      { name: 'active', label: 'Payroll', type: 'checkbox', checkboxLabel: 'Ikut payroll' },
    ];
    const values = e.basic_salary === null ? { ptkp_status: 'TK/0', bpjs_kesehatan: true, bpjs_ketenagakerjaan: true, bpjs_pensiun: true, active: true } : { ...e, active: e.payroll_active };
    const comp = (c) => Number(e.components.find((x) => x.component_id === c.id)?.amount || 0) || '';
    const d = openDrawer({ title: `Data gaji · ${e.full_name}`, body: html`<form data-form>${formFields(fields, values)}</form>
      <div class="section-title" style="margin:16px 0 8px">Tunjangan & potongan tetap</div>
      ${r.components.filter((c) => c.active).map((c) => html`<div class="row" style="margin-bottom:8px"><span class="grow small"><b>${c.name}</b><br><span class="muted">${c.kind === 'earning' ? 'Penghasilan' : 'Potongan'} · ${c.calc === 'per_day' ? 'per hari hadir' : 'per bulan'}</span></span><input class="input sm num" type="number" min="0" data-comp="${c.id}" value="${comp(c)}" style="width:140px"></div>`)}
      <div class="callout red hidden" data-err style="margin-top:10px"></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-save>Simpan</button>` });
    $('[data-save]', d.el).addEventListener('click', (x) => busy(x.currentTarget, async () => {
      const f = $('[data-form]', d.el); const v = collect(f, fields); if (!validate(f, fields, v)) return;
      v.components = $$('[data-comp]', d.el).map((i) => ({ component_id: i.dataset.comp, amount: Number(i.value) || 0 }));
      try { await api(`/api/hr/payroll/profiles/${e.id}`, { method: 'PUT', body: v }); d.close(); toast('Data gaji disimpan'); salaries(el); } catch (err) { errBox(d.el, err); }
    }));
  });
}

// ----------------------------------------------- components & settings
export async function settings(el) {
  el = freshView(el);
  if (!isHr()) return locked(el, 'Komponen & Pengaturan');
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const [prof, st] = await Promise.all([api('/api/hr/payroll/profiles'), api('/api/hr/payroll/settings')]);
  const comps = prof.components; const s = st.data;
  const sfields = [
    { name: 'bpjs_kes_employee', label: 'BPJS Kesehatan karyawan (%)', type: 'number', min: 0 }, { name: 'bpjs_kes_employer', label: 'BPJS Kesehatan perusahaan (%)', type: 'number', min: 0 },
    { name: 'bpjs_kes_cap', label: 'Batas upah BPJS Kesehatan', type: 'number', min: 0 }, { name: 'jht_employee', label: 'JHT karyawan (%)', type: 'number', min: 0 },
    { name: 'jht_employer', label: 'JHT perusahaan (%)', type: 'number', min: 0 }, { name: 'jkk_rate', label: 'JKK (%) — sesuai tingkat risiko', type: 'number', min: 0 },
    { name: 'jkm_rate', label: 'JKM (%)', type: 'number', min: 0 }, { name: 'jp_employee', label: 'Jaminan Pensiun karyawan (%)', type: 'number', min: 0 },
    { name: 'jp_employer', label: 'Jaminan Pensiun perusahaan (%)', type: 'number', min: 0 }, { name: 'jp_cap', label: 'Batas upah Jaminan Pensiun', type: 'number', min: 0, help: 'Disesuaikan BPJS setiap Maret.' },
    { name: 'daily_hours', label: 'Jam kerja normal per hari', type: 'number', min: 1 }, { name: 'overtime_divisor', label: 'Pembagi upah lembur per jam', type: 'number', min: 1, help: 'Kepmenaker 102/2004: 1/173 upah sebulan.' },
  ];
  const cfields = [{ name: 'code', label: 'Kode', required: true, max: 20 }, { name: 'name', label: 'Nama', required: true, max: 120 },
    { name: 'kind', label: 'Jenis', type: 'select', required: true, options: [{ value: 'earning', label: 'Penghasilan / tunjangan' }, { value: 'deduction', label: 'Potongan' }] },
    { name: 'calc', label: 'Perhitungan', type: 'select', required: true, options: [{ value: 'fixed', label: 'Tetap per bulan (prorata)' }, { value: 'per_day', label: 'Per hari hadir' }] },
    { name: 'fixed_allowance', label: 'Tunjangan tetap', type: 'checkbox', checkboxLabel: 'Termasuk upah tetap (dasar BPJS & lembur)' }, { name: 'taxable', label: 'Pajak', type: 'checkbox', checkboxLabel: 'Kena PPh 21' },
    { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }];
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Komponen & Pengaturan' }), title: 'Komponen & Pengaturan Payroll' })}
    <div class="grid g-main"><div class="card"><div class="card-head"><h3>Komponen gaji</h3><button class="btn sm primary" data-new>${icon('plus', 'sm')} Komponen</button></div><div class="table-wrap"><table class="data"><tbody>
      ${comps.map((c) => html`<tr class="clickable" data-c="${c.id}" style="${c.active ? '' : 'opacity:.55'}"><td><b>${c.name}</b><div class="secondary-text">${c.code}</div></td><td>${c.kind === 'earning' ? badge('Penghasilan', 'green') : badge('Potongan', 'red')}</td><td class="small">${c.calc === 'per_day' ? 'Per hari hadir' : 'Per bulan'}${c.fixed_allowance ? ' · upah tetap' : ''}${c.kind === 'earning' && !c.taxable ? ' · tidak kena pajak' : ''}</td></tr>`)}</tbody></table></div></div>
    <div class="card"><div class="card-head"><div><h3>BPJS & lembur</h3><p>Periksa tarif dan batas upah terbaru dari BPJS.</p></div><button class="btn sm primary" data-save>Simpan</button></div><div class="card-body" data-sf>${formFields(sfields, s)}</div></div></div>
    <div class="callout" style="margin-top:14px">${icon('info', 'sm')} PPh 21 memakai tarif efektif rata-rata (TER, PP 58/2023) setiap bulan, dan perhitungan tahunan Pasal 17 di bulan Desember atau saat karyawan keluar (biaya jabatan 5% maks. Rp500.000/bulan, iuran JHT & JP karyawan sebagai pengurang). Metode: gross (pajak ditanggung karyawan).</div></div>`);
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const f = $('[data-sf]', el); try { await api('/api/hr/payroll/settings', { method: 'PUT', body: collect(f, sfields) }); toast('Pengaturan payroll disimpan'); } catch (err) { toastError(err); } }));
  const edit = (c) => {
    const d = openDrawer({ title: c ? `Ubah ${c.name}` : 'Komponen baru', body: html`<form data-form>${formFields(cfields, c || { kind: 'earning', calc: 'fixed', taxable: true, active: true })}</form><div class="callout red hidden" data-err style="margin-top:10px"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    $('[data-ok]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const f = $('[data-form]', d.el); const v = collect(f, cfields); if (!validate(f, cfields, v)) return;
      try { await api(`/api/hr/payroll/components${c ? '/' + c.id : ''}`, { method: c ? 'PUT' : 'POST', body: v }); d.close(); toast('Komponen disimpan'); settings(el); } catch (err) { errBox(d.el, err); } }));
  };
  el.addEventListener('click', (e) => { if (e.target.closest('[data-new]')) edit(null); const r = e.target.closest('[data-c]'); if (r) edit(comps.find((x) => x.id === r.dataset.c)); });
}

export function routes(route, guard) {
  route('/hr/payroll', guard('hr', runs));
  route('/hr/payroll/salaries', guard('hr', salaries));
  route('/hr/payroll/settings', guard('hr', settings));
  route('/hr/payroll/:id', guard('hr', (el, p) => run(el, p.id)));
  route('/hr/payslips/:id', guard('hr', (el, p) => payslip(el, p.id)));
}
