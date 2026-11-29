// HR views: self-service, overview, employees, org chart, leave, calendar,
// attendance, expense claims and configuration.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, openModal, confirmDialog, busy, navigate, query, setQuery, $, $$, today, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, formFields, collect, validate, timeline, barList, emptyState, errorState, loadingBlock } from '../components.js';
import { registerNav, can, state, fieldAccess } from '../shell.js';

const M = 'hr';
const crumbs = (...rest) => [{ label: 'HR', href: '/hr' }, ...rest];
const money = (v, c = 'IDR') => fmt.money(v, c);
const TYPES = { permanent: 'Tetap', contract: 'Kontrak', probation: 'Probation', intern: 'Magang', freelance: 'Freelance' };
const EMP_STATUS = { active: ['Aktif', 'green'], resigned: ['Mengundurkan diri', ''], terminated: ['Diberhentikan', 'red'] };
const LEAVE_STATUS = { submitted: ['Menunggu', 'amber'], approved: ['Disetujui', 'green'], rejected: ['Ditolak', 'red'], cancelled: ['Dibatalkan', ''] };
const CLAIM_STATUS = { draft: ['Draft', ''], submitted: ['Menunggu', 'amber'], approved: ['Disetujui', 'teal'], rejected: ['Dikembalikan', 'red'], paid: ['Dibayar', 'green'], cancelled: ['Dibatalkan', ''] };
const CATEGORIES = { transport: 'Transport lokal', travel: 'Perjalanan dinas', meals: 'Makan & minum', accommodation: 'Akomodasi', communication: 'Komunikasi', office: 'Perlengkapan kantor', other: 'Lainnya' };
const isHr = () => state.me.membership.is_admin || can(M, 'approve');
const rowLinks = (el) => el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr && !e.target.closest('a,button,input')) navigate(tr.dataset.href); });
const time = (v) => (v ? new Date(v).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) : '—');

registerNav(M, [
  { items: [{ label: 'Saya', href: '/hr/me', icon: 'user' }, { label: 'Overview', href: '/hr', icon: 'home', match: /^\/hr\/?$/ }] },
  { label: 'Karyawan', items: [{ label: 'Direktori Karyawan', href: '/hr/employees', icon: 'users' }, { label: 'Struktur Organisasi', href: '/hr/org-chart', icon: 'layers' }] },
  { label: 'Kehadiran', items: [{ label: 'Cuti & Izin', href: '/hr/leave', icon: 'calendar' }, { label: 'Kalender Cuti', href: '/hr/leave-calendar', icon: 'clock' }, { label: 'Absensi', href: '/hr/attendance', icon: 'checkCircle' }] },
  { label: 'Keuangan', items: [{ label: 'Klaim Biaya', href: '/hr/expenses', icon: 'receipt' }] },
  { label: 'Payroll', when: () => isHr() && fieldAccess('hr.salary') !== 'hidden', items: [{ label: 'Proses Payroll', href: '/hr/payroll', icon: 'money', match: /^\/hr\/(payroll\/?$|payroll\/[0-9a-f-]{36}|payslips)/ }, { label: 'Data Gaji Karyawan', href: '/hr/payroll/salaries', icon: 'users' }, { label: 'Komponen & Pengaturan', href: '/hr/payroll/settings', icon: 'settings' }] },
  { label: 'Konfigurasi', items: [{ label: 'Departemen & Jabatan', href: '/hr/config/structure', icon: 'building' }, { label: 'Jenis Cuti & Jatah', href: '/hr/config/leave', icon: 'percent' }, { label: 'Hari Libur', href: '/hr/config/holidays', icon: 'calendar' }] },
]);

// ----------------------------------------------------------- self-service
export async function me(el) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const d = (await api('/api/hr/me')).data;
  if (!d.employee) {
    render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Saya' }), title: 'Saya' })}<div class="card">${emptyState({ icon: 'user', title: 'Akun Anda belum terhubung ke data karyawan', text: d.is_hr ? 'Hubungkan user ORVA ke data karyawan di Direktori Karyawan (field "User ORVA").' : 'Minta HR menghubungkan akun ORVA Anda ke data karyawan untuk memakai layanan mandiri.', action: d.is_hr ? html`<a class="btn primary" href="/hr/employees">Direktori Karyawan</a>` : '' })}</div></div>`);
    return;
  }
  const e = d.employee; const t = d.today;
  const [leave, claims] = await Promise.all([api('/api/hr/leave?scope=mine&limit=6'), api('/api/hr/expenses?scope=mine&limit=6')]);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Saya' }), title: `Halo, ${e.full_name.split(' ')[0]}`, description: `${e.position_name || 'Karyawan'}${e.department_name ? ' · ' + e.department_name : ''} · ${e.employee_number}`,
    actions: html`<button class="btn" data-claim>${icon('receipt', 'sm')} Klaim biaya</button><button class="btn primary" data-leave>${icon('calendar', 'sm')} Ajukan cuti</button>` })}
    <div class="grid g-4" style="margin-bottom:16px">
      <div class="card kpi"><span class="label">${icon('clock', 'sm')} Absensi hari ini</span><span class="value" style="font-size:20px">${t?.check_in ? `${time(t.check_in)} – ${time(t.check_out)}` : 'Belum check-in'}</span>
        <span>${!t?.check_in ? html`<button class="btn sm primary" data-att="check-in">${icon('check', 'sm')} Check-in</button>` : !t.check_out ? html`<button class="btn sm" data-att="check-out">${icon('logout', 'sm')} Check-out</button>` : html`<span class="hint">Selesai untuk hari ini</span>`}</span></div>
      ${d.balances.filter((b) => b.requires_allocation).slice(0, 2).map((b) => kpiCard({ label: b.name, value: `${fmt.number(b.remaining, 1)} hari`, hint: `Jatah ${fmt.number(b.allocated, 1)} · terpakai ${fmt.number(b.taken, 1)}${b.pending ? ` · menunggu ${fmt.number(b.pending, 1)}` : ''}` }))}
      ${Number(d.team.reports) ? kpiCard({ label: 'Persetujuan tim', value: fmt.number(Number(d.team.leave) + Number(d.team.claims)), hint: `${d.team.leave} cuti · ${d.team.claims} klaim · ${d.team.reports} bawahan`, link: '/hr/leave?scope=team&status=submitted', tone: Number(d.team.leave) + Number(d.team.claims) ? 'warning' : '' }) : ''}
    </div>
    <div class="grid g-main"><div class="stack">
      <div class="card"><div class="card-head"><h3>Pengajuan cuti saya</h3><a class="btn sm ghost" href="/hr/leave?scope=mine">Semua</a></div><div class="card-body flush">${leave.data.length ? html`<div class="table-wrap"><table class="data"><tbody>${leave.data.map((r) => html`<tr><td><b>${r.leave_type_name}</b><div class="secondary-text">${r.number}</div></td><td class="nowrap">${fmt.date(r.date_from)} – ${fmt.date(r.date_to)}</td><td class="num">${fmt.number(r.days, 1)} hari</td><td>${badge(...LEAVE_STATUS[r.status])}</td><td>${['submitted', 'approved'].includes(r.status) && r.date_from > today() ? html`<button class="btn sm ghost" data-cancel-leave="${r.id}">Batalkan</button>` : ''}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada pengajuan.</p>`}</div></div>
      <div class="card"><div class="card-head"><h3>Klaim biaya saya</h3><a class="btn sm ghost" href="/hr/expenses?scope=mine">Semua</a></div><div class="card-body flush">${claims.data.length ? html`<div class="table-wrap"><table class="data"><tbody>${claims.data.map((c) => html`<tr class="clickable" data-href="/hr/expenses/${c.id}"><td><b>${c.title}</b><div class="secondary-text">${c.number}</div></td><td>${badge(...CLAIM_STATUS[c.status])}</td><td class="num">${money(c.total, c.currency)}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada klaim.</p>`}</div></div>
    </div><div class="stack">
      <div class="card" data-payslips><div class="card-head"><h3>Slip gaji saya</h3></div><div class="card-body flush"><p class="muted small" style="padding:14px 18px;margin:0">Memuat…</p></div></div>
      <div class="card"><div class="card-head"><h3>Saldo cuti ${today().slice(0, 4)}</h3></div><div class="card-body flush"><ul class="list-plain">${d.balances.map((b) => html`<li><span class="grow"><b>${b.name}</b><br><span class="muted small">${b.requires_allocation ? `terpakai ${fmt.number(b.taken, 1)} dari ${fmt.number(b.allocated, 1)}` : `tanpa jatah · terpakai ${fmt.number(b.taken, 1)} hari`}</span></span>${b.requires_allocation ? html`<b>${fmt.number(b.remaining, 1)}</b>` : ''}</li>`)}</ul></div></div>
      <div class="card"><div class="card-head"><h3>Data saya</h3></div><div class="card-body"><dl class="kv"><dt>Atasan</dt><dd>${e.manager_name || '—'}</dd><dt>Tipe</dt><dd>${TYPES[e.employment_type]}</dd><dt>Mulai bekerja</dt><dd>${fmt.date(e.hire_date)}</dd>${e.contract_end_date ? html`<dt>Akhir kontrak</dt><dd>${fmt.date(e.contract_end_date)}</dd>` : ''}<dt>Email kantor</dt><dd>${e.work_email || '—'}</dd><dt>Rekening</dt><dd>${e.bank_account || '—'}</dd></dl><p class="muted small" style="margin:12px 0 0">Perubahan data pribadi dilakukan oleh HR.</p></div></div>
    </div></div></div>`);
  rowLinks(el);
  api('/api/hr/payroll/my-payslips').then((r) => render($('[data-payslips] .card-body', el), r.data.length ? html`<ul class="list-plain">${r.data.map((p) => html`<li><a class="li-link" href="/hr/payslips/${p.id}"><span class="grow"><b>${fmt.month(p.period)}</b><br><span class="muted small">${p.status === 'paid' ? 'Dibayar' : 'Dikonfirmasi'} · ${fmt.date(p.pay_date)}</span></span><b>${money(p.net, p.currency)}</b></a></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada slip gaji.</p>`)).catch(() => {});
  el.querySelectorAll('[data-att]').forEach((b) => b.addEventListener('click', () => busy(b, async () => { await api(`/api/hr/me/${b.dataset.att}`, { method: 'POST', body: {} }); toast(b.dataset.att === 'check-in' ? 'Check-in tercatat' : 'Check-out tercatat'); me(el); })));
  $('[data-leave]', el).addEventListener('click', () => leaveModal(d.balances, () => me(el)));
  $('[data-claim]', el).addEventListener('click', () => navigate('/hr/expenses/new'));
  el.addEventListener('click', async (ev) => { const b = ev.target.closest('[data-cancel-leave]'); if (!b) return; if (await confirmDialog({ title: 'Batalkan pengajuan cuti?', message: 'Saldo cuti dikembalikan.', danger: true, confirmLabel: 'Batalkan' })) { try { await api(`/api/hr/leave/${b.dataset.cancelLeave}/actions/cancel`, { method: 'POST', body: {} }); toast('Pengajuan dibatalkan'); me(el); } catch (err) { toastError(err); } } });
}

async function leaveModal(balances, done, employeeId = null) {
  const types = balances || (await api('/api/hr/leave-types')).data.filter((t) => t.active).map((t) => ({ leave_type_id: t.id, name: t.name, requires_allocation: t.requires_allocation, remaining: null }));
  const m = openModal({ title: 'Ajukan cuti / izin', body: html`<div class="form-grid">
    <div class="field full"><label>Jenis</label><select class="input" name="leave_type_id">${types.map((t) => html`<option value="${t.leave_type_id}">${t.name}${t.requires_allocation && t.remaining !== null ? ` (sisa ${fmt.number(t.remaining, 1)} hari)` : ''}</option>`)}</select></div>
    <div class="field"><label>Mulai</label><input class="input" type="date" name="date_from" min="${today()}"></div><div class="field"><label>Selesai</label><input class="input" type="date" name="date_to" min="${today()}"></div>
    <div class="field full"><label>Alasan</label><textarea class="input" name="reason" rows="2" maxlength="1000"></textarea><span class="help">Hari kerja dihitung otomatis (tanpa Sabtu, Minggu dan hari libur).</span></div></div><div class="callout red hidden" data-err style="margin-top:12px"></div>`,
  footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Ajukan</button>` });
  $('[name=date_from]', m.el).addEventListener('change', (e) => { const t = $('[name=date_to]', m.el); if (!t.value || t.value < e.target.value) t.value = e.target.value; });
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const v = (n) => $(`[name=${n}]`, m.el).value;
    try { const r = await api('/api/hr/leave', { method: 'POST', body: { employee_id: employeeId || undefined, leave_type_id: v('leave_type_id'), date_from: v('date_from'), date_to: v('date_to'), reason: v('reason') } }); toast(`Diajukan: ${r.data.days} hari kerja`); m.close(); done(); }
    catch (err) { const b = $('[data-err]', m.el); b.textContent = err.message; b.classList.remove('hidden'); }
  }));
}

// ---------------------------------------------------------------- overview
export async function overview(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'HR Overview', description: 'Tenaga kerja, kehadiran, cuti dan klaim yang perlu ditindaklanjuti.',
    actions: can(M, 'create') ? html`<a class="btn" href="/hr/me">${icon('user', 'sm')} Saya</a><a class="btn primary" href="/hr/employees/new">${icon('plus', 'sm')} Karyawan baru</a>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  let o;
  try { o = (await api('/api/hr/overview')).data; } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  const [ending, pending] = await Promise.all([api('/api/hr/employees?contract_ending=1&limit=6'), isHr() ? api('/api/hr/leave?scope=all&status=submitted&limit=6') : Promise.resolve({ data: [] })]);
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Karyawan aktif', value: fmt.number(o.headcount), hint: `${o.joined_month} bergabung bulan ini`, link: '/hr/employees', icon: 'users' })}
      ${kpiCard({ label: 'Hadir hari ini', value: fmt.number(o.present_today), hint: `${o.on_leave_today} sedang cuti`, link: '/hr/attendance', icon: 'checkCircle' })}
      ${kpiCard({ label: 'Menunggu persetujuan', value: fmt.number(Number(o.leave_pending) + Number(o.claims_pending)), hint: `${o.leave_pending} cuti · ${o.claims_pending} klaim`, link: '/hr/leave?scope=all&status=submitted', tone: Number(o.leave_pending) + Number(o.claims_pending) ? 'warning' : '', icon: 'shield' })}
      ${kpiCard({ label: 'Klaim siap dibayar', value: fmt.compact(o.claims_to_pay_amount, o.currency), hint: `${o.claims_to_pay} klaim disetujui`, link: '/hr/expenses?scope=all&status=approved', icon: 'receipt' })}
    </div>
    <div class="grid g-main"><div class="stack">
      <div class="card"><div class="card-head"><h3>Karyawan per departemen</h3><a class="btn sm ghost" href="/hr/org-chart">Struktur</a></div><div class="card-body">${barList(o.by_department.map((d) => ({ label: d.name, value: Number(d.n) })), { color: 'var(--indigo)' })}</div></div>
      ${isHr() ? html`<div class="card"><div class="card-head"><h3>Cuti menunggu persetujuan</h3><a class="btn sm ghost" href="/hr/leave?scope=all&status=submitted">Semua</a></div><div class="card-body flush">${pending.data.length ? html`<div class="table-wrap"><table class="data"><tbody>${pending.data.map((r) => html`<tr><td><b>${r.employee_name}</b><div class="secondary-text">${r.leave_type_name}</div></td><td class="nowrap">${fmt.date(r.date_from)} – ${fmt.date(r.date_to)}</td><td class="num">${fmt.number(r.days, 1)} hari</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada.</p>`}</div></div>` : ''}
    </div><div class="card"><div class="card-head"><div><h3>Kontrak segera berakhir</h3><p>≤ 45 hari ke depan</p></div></div><div class="card-body flush">${ending.data.length ? html`<ul class="list-plain">${ending.data.map((e) => html`<li><a class="li-link" href="/hr/employees/${e.id}"><span class="grow"><b>${e.full_name}</b><br><span class="muted small">${TYPES[e.employment_type]} · ${e.department_name || '—'}</span></span><b style="color:${e.contract_end_date < today() ? 'var(--red)' : 'var(--amber)'}">${fmt.date(e.contract_end_date)}</b></a></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada kontrak yang segera berakhir.</p>`}</div></div></div>`);
}

// --------------------------------------------------------------- employees
export async function employees(el) {
  const deps = (await api('/api/hr/structure/departments')).data;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Direktori Karyawan' }), title: 'Direktori Karyawan', description: 'Data kerja karyawan. Data pribadi hanya terlihat oleh HR dan karyawan yang bersangkutan.',
    actions: html`${can(M, 'export') ? html`<a class="btn" href="/api/hr/export/employees" download>${icon('download', 'sm')} Export CSV</a>` : ''}${can(M, 'create') ? html`<a class="btn primary" href="/hr/employees/new">${icon('plus', 'sm')} Karyawan baru</a>` : ''}` })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nama, nomor induk, email…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'active', options: [{ value: 'active', label: 'Aktif' }, { value: 'resigned', label: 'Keluar' }, { value: 'all', label: 'Semua' }] },
      { key: 'department_id', label: 'Departemen', options: deps.map((d) => ({ value: d.id, label: d.name })) }, { key: 'employment_type', label: 'Tipe', options: Object.entries(TYPES).map(([value, label]) => ({ value, label })) }],
    columns: [
      { label: 'Karyawan', render: (e) => html`<span class="row"><span class="avatar" style="width:32px;height:32px;background:var(--indigo)">${fmt.initials(e.full_name)}</span><span><span class="primary-text">${e.full_name}</span><div class="secondary-text">${e.employee_number}${e.user_email ? ' · ' + e.user_email : ''}</div></span></span>` },
      { label: 'Jabatan', render: (e) => html`${e.position_name || '—'}<div class="secondary-text">${e.department_name || ''}</div>` },
      { label: 'Atasan', render: (e) => e.manager_name || '—' },
      { label: 'Tipe', render: (e) => html`${TYPES[e.employment_type]}${e.contract_end_date ? html`<div class="secondary-text" style="${e.contract_end_date <= addDays(today(), 45) ? 'color:var(--amber);font-weight:650' : ''}">s.d. ${fmt.date(e.contract_end_date)}</div>` : ''}` },
      { label: 'Masuk', render: (e) => fmt.date(e.hire_date) },
      { label: 'Status', render: (e) => badge(...EMP_STATUS[e.status]) },
    ],
    fetch: (p, signal) => api('/api/hr/employees' + qs(p), { signal }),
    rowLink: (e) => `/hr/employees/${e.id}`,
    empty: { icon: 'users', title: 'Belum ada karyawan', text: 'Tambahkan karyawan dan hubungkan ke user ORVA agar mereka dapat memakai layanan mandiri.' },
  });
}
function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

async function employeeForm(el, existing = null) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const [deps, pos, emps, users] = await Promise.all([api('/api/hr/structure/departments'), api('/api/hr/structure/positions'), api('/api/hr/employees?limit=500'), api('/api/hr/users')]);
  const hr = isHr();
  const work = [
    { name: 'employee_number', label: 'Nomor induk', required: true, max: 30 }, { name: 'full_name', label: 'Nama lengkap', required: true },
    { name: 'work_email', label: 'Email kantor', type: 'email' }, { name: 'work_phone', label: 'Telepon kantor', type: 'tel' },
    { name: 'department_id', label: 'Departemen', type: 'select', options: deps.data.map((d) => ({ value: d.id, label: d.name })) },
    { name: 'position_id', label: 'Jabatan', type: 'select', options: pos.data.map((p) => ({ value: p.id, label: p.name })) },
    { name: 'manager_id', label: 'Atasan langsung', type: 'select', options: emps.data.filter((e) => e.id !== existing?.id).map((e) => ({ value: e.id, label: `${e.full_name} (${e.employee_number})` })) },
    { name: 'user_id', label: 'User ORVA (layanan mandiri)', type: 'select', options: users.data.filter((u) => !u.linked_employee || u.id === existing?.user_id).map((u) => ({ value: u.id, label: `${u.full_name} · ${u.email}` })), help: 'Menghubungkan akun login agar karyawan bisa check-in, cuti dan klaim sendiri.' },
    { name: 'employment_type', label: 'Tipe karyawan', type: 'select', required: true, options: Object.entries(TYPES).map(([value, label]) => ({ value, label })) },
    { name: 'hire_date', label: 'Tanggal masuk', type: 'date', required: true }, { name: 'contract_end_date', label: 'Akhir kontrak', type: 'date', help: 'Wajib untuk kontrak, probation dan magang.' },
  ];
  const personal = [
    { name: 'birth_date', label: 'Tanggal lahir', type: 'date' }, { name: 'gender', label: 'Jenis kelamin', type: 'select', options: [{ value: 'male', label: 'Laki-laki' }, { value: 'female', label: 'Perempuan' }] },
    { name: 'national_id', label: 'NIK' }, { name: 'tax_id', label: 'NPWP' }, { name: 'personal_email', label: 'Email pribadi', type: 'email' }, { name: 'personal_phone', label: 'Telepon pribadi', type: 'tel' },
    { name: 'bank_account', label: 'Rekening gaji', full: true, placeholder: 'Bank · No. rekening · a.n.' }, { name: 'address', label: 'Alamat', type: 'textarea', rows: 2 },
    { name: 'emergency_contact', label: 'Kontak darurat', full: true }, { name: 'notes', label: 'Catatan HR (rahasia)', type: 'textarea', rows: 2 },
  ];
  const values = existing || { employment_type: 'permanent', hire_date: today() };
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Direktori Karyawan', href: '/hr/employees' }, { label: existing ? existing.full_name : 'Baru' }), title: existing ? `Ubah ${existing.full_name}` : 'Karyawan baru',
    actions: html`<a class="btn" href="${existing ? `/hr/employees/${existing.id}` : '/hr/employees'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><h3>Data kerja</h3></div><div class="card-body" data-work>${formFields(work, values)}</div></div>
    ${hr ? html`<div class="card"><div class="card-head"><div><h3>Data pribadi</h3><p>Hanya terlihat oleh HR dan karyawan yang bersangkutan.</p></div>${icon('lock')}</div><div class="card-body" data-personal>${formFields(personal, values)}</div></div>` : html`<div class="callout">${icon('lock', 'sm')} Data pribadi hanya dapat diisi oleh HR.</div>`}</div>`);
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const w = $('[data-work]', el); const v = collect(w, work); if (!validate(w, work, v)) return;
    const p = $('[data-personal]', el); if (p) Object.assign(v, collect(p, personal));
    for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
    try { const r = await api(`/api/hr/employees${existing ? '/' + existing.id : ''}`, { method: existing ? 'PUT' : 'POST', body: v }); toast('Data karyawan disimpan'); navigate(`/hr/employees/${existing ? existing.id : r.data.id}`, { replace: true }); }
    catch (err) { const b = $('[data-err]', el); b.textContent = err.message; b.classList.remove('hidden'); window.scrollTo({ top: 0 }); }
  }));
}
export const newEmployee = (el) => employeeForm(el);
export async function editEmployee(el, id) { employeeForm(el, (await api(`/api/hr/employees/${id}`)).data); }

export async function employee(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let e;
  try { e = (await api(`/api/hr/employees/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const A = [];
  if (e.can_manage) A.push(html`<a class="btn" href="/hr/employees/${id}/edit">${icon('edit', 'sm')} Ubah</a>`);
  if (isHr() && e.status === 'active') A.push(html`<button class="btn" data-leave>${icon('calendar', 'sm')} Catat cuti</button>`);
  if (e.can_manage) A.push(e.status === 'active' ? html`<button class="btn ghost" data-exit>${icon('logout', 'sm')} Proses keluar</button>` : html`<button class="btn" data-reactivate>${icon('restore', 'sm')} Aktifkan kembali</button>`);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Direktori Karyawan', href: '/hr/employees' }, { label: e.full_name }), title: e.full_name, description: `${e.position_name || 'Karyawan'}${e.department_name ? ' · ' + e.department_name : ''} · ${e.employee_number}`, actions: html`${A}` })}
    ${e.status !== 'active' ? html`<div class="callout amber" style="margin-bottom:14px">${icon('logout', 'sm')} ${EMP_STATUS[e.status][0]} per ${fmt.date(e.exit_date)}: ${e.exit_reason}</div>` : ''}
    <div class="grid g-main"><div class="stack">
      <div class="card"><div class="card-head"><h3>Data kerja</h3>${badge(...EMP_STATUS[e.status])}</div><div class="card-body"><div class="doc-meta">
        <dl class="kv"><dt>Nomor induk</dt><dd>${e.employee_number}</dd><dt>Email kantor</dt><dd>${e.work_email || '—'}</dd><dt>Telepon</dt><dd>${e.work_phone || '—'}</dd><dt>User ORVA</dt><dd>${e.user_email || html`<span class="subtle">Belum terhubung</span>`}</dd></dl>
        <dl class="kv"><dt>Atasan</dt><dd>${e.manager_id ? html`<a href="/hr/employees/${e.manager_id}">${e.manager_name}</a>` : '—'}</dd><dt>Tipe</dt><dd>${TYPES[e.employment_type]}</dd><dt>Mulai</dt><dd>${fmt.date(e.hire_date)}</dd>${e.contract_end_date ? html`<dt>Akhir kontrak</dt><dd>${fmt.date(e.contract_end_date)}</dd>` : ''}</dl></div></div></div>
      ${e.personal_visible ? html`<div class="card"><div class="card-head"><h3>Data pribadi</h3>${icon('lock')}</div><div class="card-body"><div class="doc-meta"><dl class="kv"><dt>Tanggal lahir</dt><dd>${fmt.date(e.birth_date)}</dd><dt>Jenis kelamin</dt><dd>${{ male: 'Laki-laki', female: 'Perempuan' }[e.gender] || '—'}</dd><dt>NIK</dt><dd>${e.national_id || '—'}</dd><dt>NPWP</dt><dd>${e.tax_id || '—'}</dd></dl>
        <dl class="kv"><dt>Email pribadi</dt><dd>${e.personal_email || '—'}</dd><dt>Telepon</dt><dd>${e.personal_phone || '—'}</dd><dt>Rekening</dt><dd>${e.bank_account || '—'}</dd><dt>Kontak darurat</dt><dd>${e.emergency_contact || '—'}</dd></dl></div>${e.address ? html`<p style="margin:12px 0 0" class="small"><b>Alamat:</b> ${e.address}</p>` : ''}${e.notes ? html`<p style="margin:8px 0 0" class="small"><b>Catatan HR:</b> ${e.notes}</p>` : ''}</div></div>` : ''}
      ${e.balances ? html`<div class="card"><div class="card-head"><h3>Saldo cuti ${today().slice(0, 4)}</h3></div><div class="table-wrap"><table class="data"><thead><tr><th>Jenis</th><th class="num">Jatah</th><th class="num">Terpakai</th><th class="num">Menunggu</th><th class="num">Sisa</th>${isHr() ? html`<th></th>` : ''}</tr></thead><tbody>${e.balances.map((b) => html`<tr><td>${b.name}</td><td class="num">${b.requires_allocation ? fmt.number(b.allocated, 1) : '—'}</td><td class="num">${fmt.number(b.taken, 1)}</td><td class="num">${fmt.number(b.pending, 1)}</td><td class="num"><b>${b.requires_allocation ? fmt.number(b.remaining, 1) : '—'}</b></td>${isHr() ? html`<td>${b.requires_allocation ? html`<button class="btn sm ghost" data-alloc="${b.leave_type_id}" data-days="${b.allocated}">Atur</button>` : ''}</td>` : ''}</tr>`)}</tbody></table></div></div>` : ''}
    </div><div class="stack">
      <div class="card"><div class="card-head"><h3>Bawahan langsung</h3></div><div class="card-body flush">${e.direct_reports.length ? html`<ul class="list-plain">${e.direct_reports.map((r) => html`<li><a class="li-link" href="/hr/employees/${r.id}"><span class="avatar" style="width:30px;height:30px;background:var(--indigo)">${fmt.initials(r.full_name)}</span><span class="grow">${r.full_name}<br><span class="muted small">${r.employee_number}</span></span></a></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada.</p>`}</div></div>
      ${e.events.length ? html`<div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(e.events)}</div></div>` : ''}
    </div></div></div>`);
  const reload = () => employee(el, id);
  $('[data-leave]', el)?.addEventListener('click', () => leaveModal(null, reload, id));
  $('[data-reactivate]', el)?.addEventListener('click', (ev) => busy(ev.currentTarget, async () => { await api(`/api/hr/employees/${id}/status`, { method: 'POST', body: { status: 'active' } }); toast('Karyawan aktif kembali'); reload(); }));
  $('[data-exit]', el)?.addEventListener('click', () => {
    const m = openModal({ title: `Proses keluar · ${e.full_name}`, body: html`<div class="form-grid"><div class="field"><label>Jenis</label><select class="input" name="status"><option value="resigned">Mengundurkan diri</option><option value="terminated">Diberhentikan</option></select></div><div class="field"><label>Tanggal keluar</label><input class="input" type="date" name="exit_date" value="${today()}"></div><div class="field full"><label>Alasan<span class="req">*</span></label><textarea class="input" name="reason" rows="2"></textarea></div></div><p class="muted small">Bawahan dipindahkan ke atasan karyawan ini; pengajuan cuti yang menunggu dibatalkan.</p><div class="callout red hidden" data-err></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn danger" data-ok>Proses keluar</button>` });
    $('[data-ok]', m.el).addEventListener('click', (ev) => busy(ev.currentTarget, async () => { try { await api(`/api/hr/employees/${id}/status`, { method: 'POST', body: { status: $('[name=status]', m.el).value, exit_date: $('[name=exit_date]', m.el).value, reason: $('[name=reason]', m.el).value } }); toast('Status karyawan diperbarui'); m.close(); reload(); } catch (err) { const b = $('[data-err]', m.el); b.textContent = err.message; b.classList.remove('hidden'); } }));
  });
  el.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-alloc]'); if (!b) return;
    const m = openModal({ title: 'Atur jatah cuti', body: html`<div class="field"><label>Jumlah hari tahun ${today().slice(0, 4)}</label><input class="input num" type="number" min="0" step="0.5" name="days" value="${b.dataset.days}"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    $('[data-ok]', m.el).addEventListener('click', async () => { try { await api('/api/hr/allocations', { method: 'POST', body: { employee_id: id, leave_type_id: b.dataset.alloc, year: Number(today().slice(0, 4)), days: Number($('[name=days]', m.el).value) } }); toast('Jatah cuti disimpan'); m.close(); reload(); } catch (err) { toastError(err); } });
  });
}

export async function orgChart(el) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const rows = (await api('/api/hr/org-chart')).data;
  const ids = new Set(rows.map((r) => r.id));
  const kids = (pid) => rows.filter((r) => (pid ? r.manager_id === pid : !r.manager_id || !ids.has(r.manager_id)));
  const node = (r, depth) => html`<div style="margin-left:${depth ? 26 : 0}px;border-left:${depth ? '2px solid var(--border)' : '0'};padding-left:${depth ? 14 : 0}px">
    <a class="card" href="/hr/employees/${r.id}" style="display:flex;align-items:center;gap:12px;padding:10px 14px;margin:8px 0;max-width:460px;color:inherit"><span class="avatar" style="background:var(--indigo)">${fmt.initials(r.full_name)}</span><span><b>${r.full_name}</b><br><span class="muted small">${r.position_name || 'Karyawan'}${r.department_name ? ' · ' + r.department_name : ''}</span></span><span class="grow"></span>${kids(r.id).length ? badge(`${kids(r.id).length} bawahan`, 'blue') : ''}</a>
    ${kids(r.id).map((k) => node(k, depth + 1))}</div>`;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Struktur Organisasi' }), title: 'Struktur Organisasi', description: 'Berdasarkan atasan langsung setiap karyawan aktif.' })}
    ${rows.length ? html`<div>${kids(null).map((r) => node(r, 0))}</div>` : html`<div class="card">${emptyState({ icon: 'layers', title: 'Belum ada karyawan' })}</div>`}</div>`);
}

// ------------------------------------------------------------------- leave
export function leave(el) {
  const scope = query().scope || (isHr() ? 'all' : 'mine');
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Cuti & Izin' }), title: 'Cuti & Izin', description: 'Pengajuan diproses oleh atasan langsung atau HR.',
    actions: html`<div class="btn-group">${[['mine', 'Saya'], ['team', 'Tim saya'], ...(isHr() ? [['all', 'Semua']] : [])].map(([k, l]) => html`<a class="btn sm ${scope === k ? 'on' : ''}" href="/hr/leave?scope=${k}">${l}</a>`)}</div><button class="btn primary" data-new>${icon('plus', 'sm')} Ajukan cuti</button>` })}<div data-table></div></div>`);
  const t = new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nama atau nomor…', search: scope !== 'mine',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: scope === 'mine' ? '' : 'submitted', options: [{ value: 'submitted', label: 'Menunggu' }, { value: 'approved', label: 'Disetujui' }, { value: 'rejected', label: 'Ditolak' }, { value: '', label: 'Semua' }] }],
    columns: [
      { label: 'Karyawan', render: (r) => html`<span class="primary-text">${r.employee_name}</span><div class="secondary-text">${r.number}</div>` },
      { label: 'Jenis', render: (r) => r.leave_type_name },
      { label: 'Tanggal', render: (r) => html`<span class="nowrap">${fmt.date(r.date_from)} – ${fmt.date(r.date_to)}</span>${r.reason ? html`<div class="secondary-text">${r.reason}</div>` : ''}` },
      { label: 'Hari kerja', align: 'num', render: (r) => fmt.number(r.days, 1) },
      { label: 'Status', render: (r) => html`${badge(...LEAVE_STATUS[r.status])}${r.status_reason ? html`<div class="secondary-text">${r.status_reason}</div>` : ''}` },
      { label: '', render: (r) => (r.status === 'submitted' && scope !== 'mine' ? html`<span class="row"><button class="btn sm" data-reject="${r.id}">Tolak</button><button class="btn sm primary" data-approve="${r.id}">Setujui</button></span>` : r.status !== 'cancelled' && r.status !== 'rejected' && scope === 'mine' && r.date_from > today() ? html`<button class="btn sm ghost" data-cancel="${r.id}">Batalkan</button>` : '') },
    ],
    fetch: (p, signal) => api('/api/hr/leave' + qs({ ...p, scope }), { signal }),
    empty: { icon: 'calendar', title: scope === 'team' ? 'Tidak ada pengajuan dari tim Anda' : 'Belum ada pengajuan cuti' },
  });
  $('[data-new]', el).addEventListener('click', async () => { const d = (await api('/api/hr/me')).data; if (!d.employee) { toast('Akun Anda belum terhubung ke data karyawan.', 'error'); return; } leaveModal(d.balances, () => t.reload()); });
  el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-approve]'); const r = e.target.closest('[data-reject]'); const c = e.target.closest('[data-cancel]');
    try {
      if (a) await busy(a, async () => { await api(`/api/hr/leave/${a.dataset.approve}/actions/approve`, { method: 'POST', body: {} }); toast('Cuti disetujui'); t.reload(); });
      if (r) { const ok = await confirmDialog({ title: 'Tolak pengajuan cuti', message: 'Alasan dikirim ke karyawan.', reason: true, danger: true, confirmLabel: 'Tolak' }); if (ok) { await api(`/api/hr/leave/${r.dataset.reject}/actions/reject`, { method: 'POST', body: { reason: ok.reason } }); toast('Cuti ditolak'); t.reload(); } }
      if (c && await confirmDialog({ title: 'Batalkan pengajuan?', message: 'Saldo cuti dikembalikan.', danger: true, confirmLabel: 'Batalkan' })) { await api(`/api/hr/leave/${c.dataset.cancel}/actions/cancel`, { method: 'POST', body: {} }); toast('Dibatalkan'); t.reload(); }
    } catch (err) { toastError(err); }
  });
}

export async function leaveCalendar(el) {
  const month = query().month || today().slice(0, 7);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const d = (await api(`/api/hr/leave-calendar?month=${month}`)).data;
  const [y, m] = month.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1)); const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const pad = (first.getUTCDay() + 6) % 7;
  const shift = (n) => { const x = new Date(Date.UTC(y, m - 1 + n, 1)); return x.toISOString().slice(0, 7); };
  const cells = [];
  for (let i = 0; i < pad; i++) cells.push(null);
  for (let i = 1; i <= days; i++) cells.push(`${month}-${String(i).padStart(2, '0')}`);
  const hol = new Map(d.holidays.map((h) => [h.holiday_date, h.name]));
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Kalender Cuti' }), title: 'Kalender Cuti', description: 'Cuti disetujui dan yang menunggu persetujuan, beserta hari libur.',
    actions: html`<a class="btn sm" href="/hr/leave-calendar?month=${shift(-1)}">${icon('left', 'sm')}</a><b style="min-width:140px;text-align:center">${first.toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' })}</b><a class="btn sm" href="/hr/leave-calendar?month=${shift(1)}">${icon('chevron', 'sm')}</a>` })}
    <div class="card"><div style="display:grid;grid-template-columns:repeat(7,1fr);border-bottom:1px solid var(--border)">${['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'].map((n) => html`<div class="small muted" style="padding:8px 10px;font-weight:700">${n}</div>`)}</div>
      <div style="display:grid;grid-template-columns:repeat(7,1fr)">${cells.map((c, i) => { if (!c) return html`<div style="min-height:96px;border-right:1px solid var(--border);border-bottom:1px solid var(--border);background:var(--surface-2)"></div>`;
        const weekend = i % 7 >= 5; const off = weekend || hol.has(c); const people = off ? [] : d.leaves.filter((l) => l.date_from <= c && l.date_to >= c);
        return html`<div style="min-height:96px;padding:6px;border-right:1px solid var(--border);border-bottom:1px solid var(--border);${off ? 'background:#eef1f6' : ''}">
          <div class="small" style="font-weight:700;${c === today() ? 'color:var(--blue)' : ''}">${Number(c.slice(8))}</div>${hol.has(c) ? html`<div class="small" style="color:var(--red)">${hol.get(c)}</div>` : ''}
          ${people.slice(0, 4).map((p) => html`<div class="small ellipsis" title="${p.employee_name} · ${p.leave_type_name}" style="margin-top:2px;padding:1px 6px;border-radius:5px;background:${p.status === 'approved' ? 'var(--indigo-bg)' : 'var(--amber-bg)'};color:${p.status === 'approved' ? 'var(--indigo)' : 'var(--amber)'}">${p.employee_name}</div>`)}${people.length > 4 ? html`<div class="small muted">+${people.length - 4}</div>` : ''}</div>`; })}</div></div>
    <div class="legend" style="margin-top:10px"><span><i style="background:var(--indigo)"></i>Disetujui</span><span><i style="background:var(--amber)"></i>Menunggu</span><span><i style="background:#eef1f6"></i>Libur / akhir pekan</span></div></div>`);
}

// -------------------------------------------------------------- attendance
export async function attendance(el) {
  el = freshView(el);
  const q = query(); const from = q.date_from || `${today().slice(0, 7)}-01`; const to = q.date_to || today();
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Absensi' }), title: 'Absensi', description: can(M, 'update') ? 'Check-in/out karyawan; HR dapat mengoreksi.' : 'Riwayat kehadiran Anda.',
    actions: html`<a class="btn" href="/hr/me">${icon('clock', 'sm')} Check-in / out</a>${can(M, 'update') ? html`<button class="btn primary" data-new>${icon('edit', 'sm')} Koreksi absensi</button>` : ''}` })}
    <div class="card" style="margin-bottom:12px"><div class="toolbar" style="border:0"><label class="row small">Dari <input class="input sm" type="date" data-r="date_from" value="${from}" style="width:auto"></label><label class="row small">sampai <input class="input sm" type="date" data-r="date_to" value="${to}" style="width:auto"></label></div></div><div data-body>${loadingBlock()}</div></div>`);
  el.addEventListener('change', (e) => { if (e.target.dataset.r) { setQuery({ [e.target.dataset.r]: e.target.value }); attendance(el); } });
  const rows = (await api(`/api/hr/attendance?date_from=${from}&date_to=${to}`)).data;
  render($('[data-body]', el), html`<div class="card">${rows.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Tanggal</th><th>Karyawan</th><th>Masuk</th><th>Pulang</th><th class="num">Jam kerja</th><th>Sumber</th></tr></thead>
    <tbody>${rows.map((a) => html`<tr><td class="nowrap">${fmt.date(a.work_date)}</td><td><b>${a.employee_name}</b><div class="secondary-text">${a.employee_number}</div></td><td>${time(a.check_in)}</td><td>${time(a.check_out)}</td><td class="num">${a.hours === null ? '—' : fmt.number(a.hours, 2)}</td><td>${a.source === 'manual' ? badge('Koreksi HR', 'amber') : badge('Mandiri')}${a.notes ? html`<div class="secondary-text">${a.notes}</div>` : ''}</td></tr>`)}</tbody></table></div>` : emptyState({ icon: 'clock', title: 'Belum ada absensi pada periode ini' })}</div>`);
  $('[data-new]', el)?.addEventListener('click', async () => {
    const emps = (await api('/api/hr/employees?limit=500')).data;
    const m = openModal({ title: 'Koreksi absensi', body: html`<div class="form-grid"><div class="field full"><label>Karyawan</label><select class="input" name="employee_id">${emps.map((x) => html`<option value="${x.id}">${x.full_name} (${x.employee_number})</option>`)}</select></div>
      <div class="field"><label>Tanggal</label><input class="input" type="date" name="work_date" value="${today()}"></div><div class="field"></div><div class="field"><label>Jam masuk</label><input class="input" type="time" name="check_in" value="08:00"></div><div class="field"><label>Jam pulang</label><input class="input" type="time" name="check_out" value="17:00"></div>
      <div class="field full"><label>Catatan</label><input class="input" name="notes" maxlength="500" placeholder="mis. Lupa check-in, dinas luar"></div></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    $('[data-ok]', m.el).addEventListener('click', async () => { const v = (n) => $(`[name=${n}]`, m.el).value; try { await api('/api/hr/attendance', { method: 'POST', body: { employee_id: v('employee_id'), work_date: v('work_date'), check_in: v('check_in'), check_out: v('check_out'), notes: v('notes') } }); toast('Absensi disimpan'); m.close(); attendance(el); } catch (err) { toastError(err); } });
  });
}

// ---------------------------------------------------------------- expenses
export function expenses(el) {
  const scope = query().scope || (isHr() ? 'all' : 'mine');
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Klaim Biaya' }), title: 'Klaim Biaya', description: 'Penggantian biaya karyawan; disetujui atasan/HR lalu dibayar dan otomatis dijurnal ke Finance.',
    actions: html`<div class="btn-group">${[['mine', 'Saya'], ['team', 'Tim saya'], ...(isHr() ? [['all', 'Semua']] : [])].map(([k, l]) => html`<a class="btn sm ${scope === k ? 'on' : ''}" href="/hr/expenses?scope=${k}">${l}</a>`)}</div><a class="btn primary" href="/hr/expenses/new">${icon('plus', 'sm')} Klaim baru</a>` })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    search: false,
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: '', options: [{ value: '', label: 'Semua' }, { value: 'draft', label: 'Draft' }, { value: 'submitted', label: 'Menunggu' }, { value: 'approved', label: 'Siap dibayar' }, { value: 'paid', label: 'Dibayar' }] }],
    columns: [
      { label: 'Klaim', render: (c) => html`<span class="primary-text">${c.title}</span><div class="secondary-text">${c.number}</div>` },
      { label: 'Karyawan', render: (c) => c.employee_name }, { label: 'Dibuat', render: (c) => fmt.date(c.created_at) },
      { label: 'Status', render: (c) => html`${badge(...CLAIM_STATUS[c.status])}${c.status === 'draft' && c.status_reason ? html`<div class="secondary-text" style="color:var(--red)">${c.status_reason}</div>` : ''}` },
      { label: 'Total', align: 'num', render: (c) => html`<b>${money(c.total, c.currency)}</b>` },
    ],
    fetch: (p, signal) => api('/api/hr/expenses' + qs({ ...p, scope }), { signal }),
    rowLink: (c) => `/hr/expenses/${c.id}`,
    empty: { icon: 'receipt', title: 'Belum ada klaim biaya' },
  });
}

async function claimEditor(el, existing = null) {
  const st = { emps: !existing && isHr() ? (await api('/api/hr/employees?limit=500')).data : [], lines: existing ? existing.lines.map((l) => ({ ...l, amount: Number(l.amount) })) : [{ expense_date: today(), category: 'transport', description: '', amount: '' }] };
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Klaim Biaya', href: '/hr/expenses' }, { label: existing ? existing.number : 'Baru' }), title: existing ? `Ubah ${existing.number}` : 'Klaim biaya baru', description: 'Simpan bukti/nota fisik untuk diserahkan saat diminta HR.',
    actions: html`<a class="btn" href="${existing ? `/hr/expenses/${existing.id}` : '/hr/expenses'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan draft</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="card" style="margin-bottom:16px"><div class="card-body">${!existing && isHr() ? html`<div class="field" style="margin-bottom:12px"><label>Karyawan</label><select class="input" name="employee_id"><option value="">Saya sendiri</option>${st.emps.map((x) => html`<option value="${x.id}">${x.full_name} (${x.employee_number})</option>`)}</select><span class="help">HR dapat mencatat klaim atas nama karyawan lain.</span></div>` : ''}<div class="field"><label>Judul / keperluan<span class="req">*</span></label><input class="input" name="title" maxlength="200" value="${existing?.title || ''}" placeholder="mis. Kunjungan customer Surabaya 20–21 Nov"></div></div></div>
    <div class="card"><div class="card-head"><h3>Rincian biaya</h3><button class="btn sm" data-add>${icon('plus', 'sm')} Tambah</button></div>
      <div class="table-wrap"><table class="data lines-table"><thead><tr><th style="width:150px">Tanggal</th><th style="width:190px">Kategori</th><th>Keterangan</th><th class="num col-num">Jumlah</th><th class="col-x"></th></tr></thead><tbody data-lines></tbody><tfoot><tr><td colspan="3">Total</td><td class="num" data-total></td><td></td></tr></tfoot></table></div></div></div>`);
  const body = $('[data-lines]', el);
  const total = () => { $('[data-total]', el).textContent = money(st.lines.reduce((a, l) => a + (Number(l.amount) || 0), 0)); };
  const paint = () => { render(body, st.lines.map((l, i) => html`<tr data-i="${i}"><td><input class="input sm" type="date" data-f="expense_date" value="${l.expense_date}"></td><td><select class="input sm" data-f="category">${Object.entries(CATEGORIES).map(([k, v]) => html`<option value="${k}" ${k === l.category ? raw('selected') : ''}>${v}</option>`)}</select></td>
    <td><input class="input sm" data-f="description" value="${l.description}" maxlength="500"></td><td><input class="input sm num" type="number" min="0" step="any" data-f="amount" value="${l.amount}"></td><td><button class="btn ghost sm icon" data-rm="${i}" aria-label="Hapus">${icon('trash', 'sm')}</button></td></tr>`)); total(); };
  paint();
  body.addEventListener('input', (e) => { const tr = e.target.closest('[data-i]'); const f = e.target.dataset.f; if (tr && f) { st.lines[Number(tr.dataset.i)][f] = e.target.value; total(); } });
  body.addEventListener('change', (e) => { const tr = e.target.closest('[data-i]'); const f = e.target.dataset.f; if (tr && f) st.lines[Number(tr.dataset.i)][f] = e.target.value; });
  el.addEventListener('click', (e) => { if (e.target.closest('[data-add]')) { st.lines.push({ expense_date: today(), category: 'other', description: '', amount: '' }); paint(); } const rm = e.target.closest('[data-rm]'); if (rm && st.lines.length > 1) { st.lines.splice(Number(rm.dataset.rm), 1); paint(); } });
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const b2 = { employee_id: $('[name=employee_id]', el)?.value || undefined, title: $('[name=title]', el).value, lines: st.lines.map((l) => ({ expense_date: l.expense_date, category: l.category, description: l.description, amount: Number(l.amount) })) };
    try { const r = existing ? await api(`/api/hr/expenses/${existing.id}`, { method: 'PUT', body: b2 }) : await api('/api/hr/expenses', { method: 'POST', body: b2 }); toast('Klaim disimpan'); navigate(`/hr/expenses/${existing ? existing.id : r.data.id}`, { replace: true }); }
    catch (err) { const b = $('[data-err]', el); b.textContent = err.message; b.classList.remove('hidden'); }
  }));
}
export const newClaim = (el) => claimEditor(el);
export async function editClaim(el, id) { const d = (await api(`/api/hr/expenses/${id}`)).data; if (d.status !== 'draft') { navigate(`/hr/expenses/${id}`, { replace: true }); return; } claimEditor(el, d); }

export async function claim(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let c;
  try { c = (await api(`/api/hr/expenses/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const mine = c.employee_user_id === state.me.user.id;
  const A = [];
  if (c.status === 'draft' && (mine || isHr())) A.push(html`<a class="btn" href="/hr/expenses/${id}/edit">${icon('edit', 'sm')} Ubah</a><button class="btn" data-a="cancel">Batalkan</button><button class="btn primary" data-a="submit">${icon('send', 'sm')} Ajukan</button>`);
  if (c.status === 'submitted' && c.can_approve) A.push(html`<button class="btn" data-a="reject">Kembalikan</button><button class="btn primary" data-a="approve">${icon('check', 'sm')} Setujui</button>`);
  if (c.status === 'approved' && c.can_pay) A.push(html`<button class="btn primary" data-pay>${icon('money', 'sm')} Catat pembayaran</button>`);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Klaim Biaya', href: '/hr/expenses' }, { label: c.number }), title: c.title, description: `${c.number} · ${c.employee_name}`, actions: html`${A}` })}
    ${c.status === 'draft' && c.status_reason ? html`<div class="callout amber" style="margin-bottom:14px">${icon('info', 'sm')} Dikembalikan: ${c.status_reason}</div>` : ''}
    ${c.status === 'submitted' && mine ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Menunggu persetujuan atasan langsung atau HR lain — klaim sendiri tidak dapat disetujui sendiri.</div>` : ''}
    ${c.status === 'paid' ? html`<div class="callout green" style="margin-bottom:14px">${icon('checkCircle', 'sm')} Dibayar ${fmt.datetime(c.paid_at)} (${c.payment_method === 'cash' ? 'tunai' : 'transfer'}${c.payment_reference ? ' · ' + c.payment_reference : ''}).</div>` : ''}
    <div class="grid g-main"><div class="card"><div class="doc-bar">${badge(...CLAIM_STATUS[c.status])}${c.approved_at ? html`<span class="muted small">Disetujui ${c.approved_by_name} · ${fmt.date(c.approved_at)}</span>` : ''}</div>
      <div class="table-wrap"><table class="data"><thead><tr><th>Tanggal</th><th>Kategori</th><th>Keterangan</th><th class="num">Jumlah</th></tr></thead><tbody>${c.lines.map((l) => html`<tr><td class="nowrap">${fmt.date(l.expense_date)}</td><td>${CATEGORIES[l.category]}</td><td>${l.description}</td><td class="num">${money(l.amount, c.currency)}</td></tr>`)}</tbody>
      <tfoot><tr><td colspan="3">Total</td><td class="num">${money(c.total, c.currency)}</td></tr></tfoot></table></div></div>
      <div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(c.events)}</div></div></div></div>`);
  const reload = () => claim(el, id);
  el.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', async () => {
    const a = b.dataset.a; let body = {};
    if (a === 'reject') { const ok = await confirmDialog({ title: 'Kembalikan klaim', message: 'Klaim kembali ke draft untuk diperbaiki karyawan.', reason: true, confirmLabel: 'Kembalikan' }); if (!ok) return; body = { reason: ok.reason }; }
    if (a === 'cancel' && !(await confirmDialog({ title: 'Batalkan klaim?', message: 'Klaim dibatalkan.', danger: true, confirmLabel: 'Batalkan' }))) return;
    busy(b, async () => { await api(`/api/hr/expenses/${id}/actions/${a}`, { method: 'POST', body }); toast({ submit: 'Klaim diajukan', approve: 'Klaim disetujui (dijurnal ke Finance)', reject: 'Klaim dikembalikan', cancel: 'Klaim dibatalkan' }[a]); reload(); });
  }));
  $('[data-pay]', el)?.addEventListener('click', () => {
    const m = openModal({ title: `Bayar ${c.number}`, body: html`<p style="margin-top:0">Penggantian ${money(c.total, c.currency)} kepada ${c.employee_name}.</p><div class="form-grid"><div class="field"><label>Metode</label><select class="input" name="method"><option value="bank_transfer">Transfer bank</option><option value="cash">Tunai</option></select></div><div class="field"><label>Referensi</label><input class="input" name="reference" maxlength="120"></div></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan pembayaran</button>` });
    $('[data-ok]', m.el).addEventListener('click', async () => { try { await api(`/api/hr/expenses/${id}/actions/pay`, { method: 'POST', body: { method: $('[name=method]', m.el).value, reference: $('[name=reference]', m.el).value } }); toast('Pembayaran klaim dicatat'); m.close(); reload(); } catch (err) { toastError(err); } });
  });
}

// ----------------------------------------------------------- configuration
export async function configStructure(el) {
  el = freshView(el);
  const [deps, pos] = await Promise.all([api('/api/hr/structure/departments?all=1'), api('/api/hr/structure/positions?all=1')]);
  const canEdit = can(M, 'update');
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Konfigurasi' }, { label: 'Departemen & Jabatan' }), title: 'Departemen & Jabatan' })}
    <div class="grid g-2"><div class="card"><div class="card-head"><h3>Departemen</h3>${can(M, 'create') ? html`<button class="btn sm primary" data-new="departments">${icon('plus', 'sm')} Tambah</button>` : ''}</div><div class="table-wrap"><table class="data"><tbody>${deps.data.map((d) => html`<tr class="${canEdit ? 'clickable' : ''}" data-edit-dep="${d.id}" style="${d.active ? '' : 'opacity:.55'}"><td><b>${d.code}</b></td><td>${d.name}<div class="secondary-text">${d.parent_name ? 'di bawah ' + d.parent_name : ''}</div></td><td class="num">${d.employee_count} orang</td></tr>`)}</tbody></table></div></div>
      <div class="card"><div class="card-head"><h3>Jabatan</h3>${can(M, 'create') ? html`<button class="btn sm primary" data-new="positions">${icon('plus', 'sm')} Tambah</button>` : ''}</div><div class="table-wrap"><table class="data"><tbody>${pos.data.map((p) => html`<tr class="${canEdit ? 'clickable' : ''}" data-edit-pos="${p.id}" style="${p.active ? '' : 'opacity:.55'}"><td><b>${p.name}</b><div class="secondary-text">${p.department_name || ''}</div></td><td class="num">${p.employee_count} orang</td></tr>`)}</tbody></table></div></div></div></div>`);
  const forms = {
    departments: [{ name: 'code', label: 'Kode', required: true, max: 20 }, { name: 'name', label: 'Nama', required: true }, { name: 'parent_id', label: 'Induk', type: 'select', options: deps.data.map((d) => ({ value: d.id, label: d.name })) }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }],
    positions: [{ name: 'name', label: 'Nama jabatan', required: true }, { name: 'department_id', label: 'Departemen', type: 'select', options: deps.data.map((d) => ({ value: d.id, label: d.name })) }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }],
  };
  const edit = (kind, row) => {
    const d = openDrawer({ title: row ? 'Ubah' : 'Tambah', body: html`<form data-form>${formFields(forms[kind], row || { active: true })}</form><div class="callout red hidden" data-err style="margin-top:12px"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-save>Simpan</button>` });
    $('[data-save]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const f = $('[data-form]', d.el); const v = collect(f, forms[kind]); if (!validate(f, forms[kind], v)) return; for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
      try { await api(`/api/hr/structure/${kind}${row ? '/' + row.id : ''}`, { method: row ? 'PUT' : 'POST', body: v }); toast('Disimpan'); d.close(); configStructure(el); } catch (err) { const b = $('[data-err]', d.el); b.textContent = err.message; b.classList.remove('hidden'); } }));
  };
  el.addEventListener('click', (e) => { const n = e.target.closest('[data-new]'); if (n) edit(n.dataset.new, null); const dp = e.target.closest('[data-edit-dep]'); if (dp && canEdit) edit('departments', deps.data.find((x) => x.id === dp.dataset.editDep)); const ps = e.target.closest('[data-edit-pos]'); if (ps && canEdit) edit('positions', pos.data.find((x) => x.id === ps.dataset.editPos)); });
}

export async function configLeave(el) {
  el = freshView(el);
  const types = (await api('/api/hr/leave-types')).data;
  const fields = [{ name: 'code', label: 'Kode', required: true, max: 20 }, { name: 'name', label: 'Nama', required: true }, { name: 'days_per_year', label: 'Jatah per tahun (hari)', type: 'number', min: 0 }, { name: 'requires_allocation', label: 'Jatah', type: 'checkbox', checkboxLabel: 'Dibatasi jatah tahunan' }, { name: 'paid', label: 'Dibayar', type: 'checkbox', checkboxLabel: 'Cuti dibayar' }, { name: 'active', label: 'Status', type: 'checkbox', checkboxLabel: 'Aktif' }];
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Konfigurasi' }, { label: 'Jenis Cuti & Jatah' }), title: 'Jenis Cuti & Jatah',
    actions: html`${can(M, 'update') ? html`<button class="btn" data-alloc>${icon('refresh', 'sm')} Bagikan jatah tahun ${Number(today().slice(0, 4)) + (today().slice(5, 7) === '12' ? 1 : 0)}</button>` : ''}${can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Jenis cuti</button>` : ''}` })}
    <div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Jatah dibagikan otomatis untuk karyawan baru (proporsional bulan masuk). Gunakan tombol bagikan jatah setiap awal tahun; jatah yang sudah ada tidak ditimpa.</div>
    <div class="card"><div class="table-wrap"><table class="data"><thead><tr><th>Kode</th><th>Nama</th><th class="num">Jatah/tahun</th><th>Aturan</th></tr></thead><tbody>${types.map((t) => html`<tr class="clickable" data-edit="${t.id}" style="${t.active ? '' : 'opacity:.55'}"><td><b>${t.code}</b></td><td>${t.name}</td><td class="num">${t.requires_allocation ? fmt.number(t.days_per_year, 1) : '—'}</td><td>${t.requires_allocation ? badge('Berjatah', 'blue') : badge('Tanpa jatah')} ${t.paid ? '' : badge('Tidak dibayar', 'amber')}</td></tr>`)}</tbody></table></div></div></div>`);
  const edit = (row) => { const d = openDrawer({ title: row ? `Ubah ${row.name}` : 'Jenis cuti baru', body: html`<form data-form>${formFields(fields, row || { requires_allocation: true, paid: true, active: true })}</form>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-save>Simpan</button>` });
    $('[data-save]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const f = $('[data-form]', d.el); const v = collect(f, fields); if (!validate(f, fields, v)) return; await api(`/api/hr/leave-types${row ? '/' + row.id : ''}`, { method: row ? 'PUT' : 'POST', body: v }); toast('Disimpan'); d.close(); configLeave(el); })); };
  el.addEventListener('click', async (e) => {
    const r = e.target.closest('[data-edit]'); if (r && can(M, 'update')) edit(types.find((t) => t.id === r.dataset.edit));
    if (e.target.closest('[data-new]')) edit(null);
    const a = e.target.closest('[data-alloc]');
    if (a) { const year = Number(today().slice(0, 4)) + (today().slice(5, 7) === '12' ? 1 : 0); if (await confirmDialog({ title: `Bagikan jatah cuti ${year}?`, message: 'Semua karyawan aktif mendapat jatah sesuai jenis cuti berjatah.', confirmLabel: 'Bagikan' })) busy(a, async () => { const r2 = await api('/api/hr/allocations', { method: 'POST', body: { year } }); toast(`${r2.data.count} jatah baru dibuat`); }); }
  });
}

export async function configHolidays(el) {
  el = freshView(el);
  const year = Number(query().year) || Number(today().slice(0, 4));
  const rows = (await api(`/api/hr/holidays?year=${year}`)).data;
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Konfigurasi' }, { label: 'Hari Libur' }), title: `Hari Libur ${year}`, description: 'Tidak dihitung sebagai hari kerja pada pengajuan cuti.',
    actions: html`<a class="btn sm" href="/hr/config/holidays?year=${year - 1}">${icon('left', 'sm')} ${year - 1}</a><a class="btn sm" href="/hr/config/holidays?year=${year + 1}">${year + 1} ${icon('chevron', 'sm')}</a>` })}
    ${can(M, 'update') ? html`<div class="card" style="margin-bottom:12px"><form class="toolbar" style="border:0" data-form><input class="input sm" type="date" name="holiday_date" required style="width:auto"><input class="input sm" name="name" placeholder="Nama hari libur" required maxlength="160" style="max-width:320px"><button class="btn sm primary">${icon('plus', 'sm')} Tambah</button></form></div>` : ''}
    <div class="card">${rows.length ? html`<div class="table-wrap"><table class="data"><tbody>${rows.map((h) => html`<tr><td class="nowrap"><b>${fmt.date(h.holiday_date)}</b></td><td>${new Date(h.holiday_date + 'T00:00:00Z').toLocaleDateString('id-ID', { weekday: 'long', timeZone: 'UTC' })}</td><td>${h.name}</td><td>${can(M, 'update') ? html`<button class="btn ghost sm icon" data-del="${h.id}" aria-label="Hapus">${icon('trash', 'sm')}</button>` : ''}</td></tr>`)}</tbody></table></div>` : emptyState({ icon: 'calendar', title: 'Belum ada hari libur', text: 'Tambahkan libur nasional dan cuti bersama.' })}</div></div>`);
  $('[data-form]', el)?.addEventListener('submit', async (e) => { e.preventDefault(); const f = e.currentTarget; try { await api('/api/hr/holidays', { method: 'POST', body: { holiday_date: f.holiday_date.value, name: f.name.value } }); toast('Hari libur ditambahkan'); configHolidays(el); } catch (err) { toastError(err); } });
  el.addEventListener('click', async (e) => { const b = e.target.closest('[data-del]'); if (b) { await api(`/api/hr/holidays/${b.dataset.del}`, { method: 'DELETE' }).catch(toastError); configHolidays(el); } });
}

export function routes(route, guard) {
  route('/hr', guard(M, overview));
  route('/hr/me', guard(M, me));
  route('/hr/employees', guard(M, employees));
  route('/hr/employees/new', guard(M, newEmployee, 'create'));
  route('/hr/employees/:id', guard(M, (el, p) => employee(el, p.id)));
  route('/hr/employees/:id/edit', guard(M, (el, p) => editEmployee(el, p.id), 'update'));
  route('/hr/org-chart', guard(M, orgChart));
  route('/hr/leave', guard(M, leave));
  route('/hr/leave-calendar', guard(M, leaveCalendar));
  route('/hr/attendance', guard(M, attendance));
  route('/hr/expenses', guard(M, expenses));
  route('/hr/expenses/new', guard(M, newClaim));
  route('/hr/expenses/:id', guard(M, (el, p) => claim(el, p.id)));
  route('/hr/expenses/:id/edit', guard(M, (el, p) => editClaim(el, p.id)));
  route('/hr/config/structure', guard(M, configStructure));
  route('/hr/config/leave', guard(M, configLeave));
  route('/hr/config/holidays', guard(M, configHolidays));
}
