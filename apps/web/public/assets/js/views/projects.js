// Projects views: overview, project list/form/detail (tasks board,
// milestones, members, timesheets, billing), task detail, my tasks,
// weekly timesheet, approvals, timesheet analysis and personnel rates.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, openModal, confirmDialog, busy, navigate, query, setQuery, $, $$, today, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, formFields, collect, validate, bindLookups, lookupFetcher, timeline, barList, emptyState, errorState, loadingBlock, tabs } from '../components.js';
import { registerNav, can, state } from '../shell.js';

const M = 'projects';
const crumbs = (...rest) => [{ label: 'Projects', href: '/projects' }, ...rest];
const isPmo = () => state.me.membership.is_admin || can(M, 'approve');
const STATUS = { planning: ['Perencanaan', 'blue'], active: ['Aktif', 'green'], on_hold: ['Ditunda', 'amber'], completed: ['Selesai', 'teal'], cancelled: ['Dibatalkan', ''] };
const BILLING = { non_billable: 'Internal (tidak ditagih)', time_material: 'Time & material (per jam)', fixed_price: 'Harga tetap (per milestone)' };
const STAGES = [['todo', 'To do'], ['in_progress', 'Dikerjakan'], ['review', 'Review'], ['done', 'Selesai']];
const STAGE = Object.fromEntries([...STAGES, ['cancelled', 'Dibatalkan']]);
const PRIORITY = { low: ['Rendah', ''], normal: ['Normal', 'blue'], high: ['Tinggi', 'amber'], urgent: ['Mendesak', 'red'] };
const TS_STATUS = { draft: ['Draft', ''], submitted: ['Diajukan', 'amber'], approved: ['Disetujui', 'green'] };
const DAY = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'];
const hours = (v) => `${fmt.number(v, Number(v) % 1 ? 2 : 0)} j`;
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mondayOf = (iso) => { const d = new Date(iso + 'T00:00:00Z'); return addDays(iso, -((d.getUTCDay() + 6) % 7)); };
const pct = (a, b) => (Number(b) > 0 ? Math.round((Number(a) / Number(b)) * 100) : 0);
const progress = (value, tone = 'var(--blue)') => html`<span class="bar-track" style="display:block;min-width:80px"><span class="bar-fill" style="display:block;width:${Math.min(100, value)}%;background:${value > 100 ? 'var(--red)' : tone}"></span></span>`;
const avatar = (name, size = 26) => html`<span class="avatar" title="${name || ''}" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.4)}px;background:var(--indigo)">${fmt.initials(name)}</span>`;
const errBox = (root, err) => { const b = $('[data-err]', root); if (!b) { toastError(err); return; } b.textContent = err.message; b.classList.remove('hidden'); };

registerNav(M, [
  { items: [{ label: 'Overview', href: '/projects', icon: 'home', match: /^\/projects\/?$/ }, { label: 'Tugas Saya', href: '/projects/my-tasks', icon: 'check' }] },
  { label: 'Proyek', items: [{ label: 'Daftar Proyek', href: '/projects/list', icon: 'kanban', match: /^\/projects\/(list|new|[0-9a-f-]{36}|tasks\/.+)/ }] },
  { label: 'Timesheet', items: [{ label: 'Catat Cepat', href: '/projects/timesheets/quick', icon: 'plus' }, { label: 'Timesheet Mingguan', href: '/projects/timesheets', icon: 'clock', match: /^\/projects\/timesheets\/?$/ }, { label: 'Persetujuan', href: '/projects/timesheets/approvals', icon: 'shield' }, { label: 'Analisis Jam', href: '/projects/timesheets/analysis', icon: 'chart' }] },
  { label: 'Konfigurasi', items: [{ label: 'Tarif Personel', href: '/projects/config/rates', icon: 'money' }] },
]);

// ---------------------------------------------------------------- overview
export async function overview(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Projects Overview', description: 'Proyek, tugas Anda dan timesheet minggu ini.',
    actions: html`<a class="btn" href="/projects/timesheets">${icon('clock', 'sm')} Isi timesheet</a>${can(M, 'create') ? html`<a class="btn primary" href="/projects/new">${icon('plus', 'sm')} Proyek baru</a>` : ''}` })}<div data-body>${loadingBlock()}</div></div>`);
  let o;
  try { o = (await api('/api/projects/overview')).data; } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  const tasks = (await api('/api/projects/tasks?assignee=me&stage=open')).data.slice(0, 8);
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Proyek aktif', value: fmt.number(o.active_projects), link: '/projects/list', icon: 'kanban' })}
      ${kpiCard({ label: 'Tugas saya terbuka', value: fmt.number(o.my_open_tasks), hint: `${o.my_overdue_tasks} lewat tenggat`, link: '/projects/my-tasks', tone: Number(o.my_overdue_tasks) ? 'warning' : '', icon: 'check' })}
      ${kpiCard({ label: 'Jam saya minggu ini', value: hours(o.my_week_hours), hint: `Minggu ${fmt.date(o.week_start)}`, link: '/projects/timesheets', icon: 'clock' })}
      ${kpiCard({ label: 'Timesheet menunggu', value: fmt.number(o.to_approve), hint: Number(o.to_invoice) ? `${fmt.compact(o.to_invoice, o.currency)} siap ditagih` : 'perlu persetujuan Anda', link: '/projects/timesheets/approvals', tone: Number(o.to_approve) ? 'warning' : '', icon: 'shield' })}
    </div>
    <div class="grid g-main"><div class="card"><div class="card-head"><h3>Tugas saya</h3><a class="btn sm ghost" href="/projects/my-tasks">Semua</a></div><div class="card-body flush">
      ${tasks.length ? html`<div class="table-wrap"><table class="data"><tbody>${tasks.map((t) => html`<tr class="clickable" data-href="/projects/tasks/${t.id}"><td><b>${t.title}</b><div class="secondary-text">${t.project_code}-${t.number} · ${t.project_name}</div></td><td>${badge(...PRIORITY[t.priority])}</td><td>${badge(STAGE[t.stage], t.stage === 'review' ? 'amber' : t.stage === 'in_progress' ? 'blue' : '')}</td><td class="nowrap" style="${t.due_date && t.due_date < today() ? 'color:var(--red);font-weight:650' : ''}">${t.due_date ? fmt.date(t.due_date) : '—'}</td></tr>`)}</tbody></table></div>`
        : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada tugas terbuka untuk Anda.</p>`}</div></div>
      <div class="card"><div class="card-head"><div><h3>Perlu perhatian</h3><p>Lewat target, jam > 90% anggaran, atau tugas terlambat</p></div></div><div class="card-body flush">
      ${o.at_risk.length ? html`<ul class="list-plain">${o.at_risk.map((p) => html`<li><a class="li-link" href="/projects/${p.id}"><span class="grow"><b>${p.name}</b><br><span class="muted small">${p.code}${Number(p.task_overdue) ? ` · ${p.task_overdue} tugas terlambat` : ''}${p.end_date && p.end_date < today() ? ` · target ${fmt.date(p.end_date)}` : ''}</span></span>${Number(p.budget_hours) ? html`<b style="color:${Number(p.hours_logged) > Number(p.budget_hours) ? 'var(--red)' : 'var(--amber)'}">${pct(p.hours_logged, p.budget_hours)}%</b>` : ''}</a></li>`)}</ul>`
        : html`<p class="muted small" style="padding:14px 18px;margin:0">Semua proyek sesuai rencana.</p>`}</div></div></div>`);
  el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr) navigate(tr.dataset.href); });
}

// ---------------------------------------------------------------- projects
export function list(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Daftar Proyek' }), title: 'Daftar Proyek', description: isPmo() ? 'Seluruh proyek organisasi.' : 'Proyek yang Anda kelola atau ikuti.',
    actions: can(M, 'create') ? html`<a class="btn primary" href="/projects/new">${icon('plus', 'sm')} Proyek baru</a>` : '' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari kode, nama proyek, customer…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'open', options: [{ value: 'open', label: 'Berjalan' }, { value: 'completed', label: 'Selesai' }, { value: 'cancelled', label: 'Dibatalkan' }, { value: 'all', label: 'Semua' }] }],
    columns: [
      { label: 'Proyek', render: (p) => html`<span class="primary-text">${p.name}</span><div class="secondary-text">${p.code}${p.customer_name ? ' · ' + p.customer_name : ''}</div>` },
      { label: 'Manajer', render: (p) => html`<span class="row">${avatar(p.manager_name)} ${p.manager_name}</span>` },
      { label: 'Progres tugas', render: (p) => html`<span class="row" style="min-width:150px">${progress(pct(p.task_done, p.task_total))}<span class="small muted nowrap">${p.task_done}/${p.task_total}</span></span>` },
      { label: 'Jam', align: 'num', render: (p) => html`${hours(p.hours_logged)}${Number(p.budget_hours) ? html`<div class="secondary-text" style="${Number(p.hours_logged) > Number(p.budget_hours) ? 'color:var(--red)' : ''}">dari ${hours(p.budget_hours)}</div>` : ''}` },
      { label: 'Target', render: (p) => html`<span style="${p.end_date && p.end_date < today() && ['active', 'on_hold', 'planning'].includes(p.status) ? 'color:var(--red);font-weight:650' : ''}">${fmt.date(p.end_date)}</span>` },
      { label: 'Status', render: (p) => badge(...STATUS[p.status]) },
    ],
    fetch: (p, signal) => api('/api/projects/projects' + qs(p), { signal }),
    rowLink: (p) => `/projects/${p.id}`,
    empty: { icon: 'kanban', title: 'Belum ada proyek', text: 'Buat proyek, tambahkan anggota, lalu catat tugas dan jam kerja.' },
  });
}

async function projectForm(el, existing = null) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const users = (await api('/api/projects/users')).data;
  const fields = [
    ...(existing ? [] : [{ name: 'code', label: 'Kode proyek', max: 30, placeholder: 'Otomatis bila kosong', help: 'Contoh: ERP-LSD' }]),
    { name: 'name', label: 'Nama proyek', required: true, max: 200 },
    { name: 'customer_id', label: 'Customer (CRM)', type: 'lookup', labelKey: 'customer_name', lookup: { fetch: lookupFetcher('/api/projects/customers', (c) => ({ id: c.id, label: c.name, hint: c.email })) }, help: 'Wajib untuk proyek yang ditagihkan.' },
    { name: 'manager_id', label: 'Manajer proyek', type: 'select', required: true, options: users.map((u) => ({ value: u.id, label: u.full_name })) },
    { name: 'status', label: 'Status', type: 'select', required: true, options: Object.entries(STATUS).map(([value, [label]]) => ({ value, label })) },
    { name: 'billing_type', label: 'Penagihan', type: 'select', required: true, options: Object.entries(BILLING).map(([value, label]) => ({ value, label })) },
    { name: 'open_to_all', label: 'Akses timesheet', type: 'checkbox', checkboxLabel: 'Terbuka untuk semua karyawan (proyek internal)', help: 'Cocok untuk aktivitas operasional, mis. Operasional Gudang: semua karyawan dapat mencatat jam tanpa ditambahkan sebagai anggota.' },
    { name: 'default_bill_rate', label: 'Tarif tagih per jam', type: 'number', min: 0, help: 'Dipakai untuk semua anggota kecuali diatur khusus per anggota.' },
    { name: 'budget_hours', label: 'Anggaran jam', type: 'number', min: 0 },
    { name: 'budget_amount', label: 'Anggaran biaya / nilai kontrak', type: 'number', min: 0 },
    { name: 'start_date', label: 'Mulai', type: 'date' }, { name: 'end_date', label: 'Target selesai', type: 'date' },
    { name: 'description', label: 'Deskripsi / ruang lingkup', type: 'textarea', rows: 4 },
  ];
  const values = existing || { manager_id: state.me.user.id, status: 'active', billing_type: 'non_billable', start_date: today() };
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Daftar Proyek', href: '/projects/list' }, { label: existing ? existing.code : 'Baru' }), title: existing ? `Ubah ${existing.name}` : 'Proyek baru',
    actions: html`<a class="btn" href="${existing ? `/projects/${existing.id}` : '/projects/list'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="card" style="margin-bottom:16px"><div class="card-body" data-form>${formFields(fields, values)}</div></div>
    ${existing ? '' : html`<div class="card"><div class="card-head"><div><h3>Anggota tim</h3><p>Hanya anggota yang dapat mengisi timesheet dan mengerjakan tugas proyek ini.</p></div></div><div class="card-body"><div class="grid g-3">${users.filter((u) => u.id !== state.me.user.id).map((u) => html`<label class="row small"><input type="checkbox" data-member value="${u.id}"> ${u.full_name}</label>`)}</div></div></div>`}</div>`);
  bindLookups($('[data-form]', el), fields);
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const f = $('[data-form]', el); const v = collect(f, fields); if (!validate(f, fields, v)) return;
    if (!existing) v.member_ids = $$('[data-member]:checked', el).map((x) => x.value);
    try { const r = await api(`/api/projects/projects${existing ? '/' + existing.id : ''}`, { method: existing ? 'PUT' : 'POST', body: v }); toast('Proyek disimpan'); navigate(`/projects/${existing ? existing.id : r.data.id}`, { replace: true }); }
    catch (err) { errBox(el, err); window.scrollTo({ top: 0 }); }
  }));
}
export const newProject = (el) => projectForm(el);
export async function editProject(el, id) { projectForm(el, (await api(`/api/projects/projects/${id}`)).data); }

export async function project(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let p;
  try { p = (await api(`/api/projects/projects/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const tab = query().tab || 'tasks';
  const st = p.stats;
  const items = [{ key: 'tasks', label: 'Tugas', count: STAGES.reduce((a, [k]) => a + st.tasks[k], 0) }, { key: 'summary', label: 'Ringkasan' }, { key: 'timesheets', label: 'Timesheet' }];
  if (p.can_manage && p.billing_type !== 'non_billable') items.push({ key: 'billing', label: 'Penagihan' });
  items.push({ key: 'history', label: 'Riwayat' });
  const totalTasks = STAGES.reduce((a, [k]) => a + st.tasks[k], 0);
  render(el, html`<div class="page wide">${pageHeader({ crumbs: crumbs({ label: 'Daftar Proyek', href: '/projects/list' }, { label: p.code }), title: p.name,
    description: html`${p.code}${p.customer_name ? ` · ${p.customer_name}` : ''} · Manajer ${p.manager_name} · ${BILLING[p.billing_type]}${p.open_to_all ? ' · terbuka untuk semua karyawan' : ''}`,
    actions: html`${badge(...STATUS[p.status])}${p.can_manage ? html`<a class="btn" href="/projects/${id}/edit">${icon('edit', 'sm')} Ubah</a>` : ''}<a class="btn primary" href="/projects/timesheets">${icon('clock', 'sm')} Isi timesheet</a>` })}
    <div class="grid g-4" style="margin-bottom:14px">
      ${kpiCard({ label: 'Progres tugas', value: `${pct(st.tasks.done, totalTasks)}%`, hint: `${st.tasks.done} dari ${totalTasks} tugas selesai` })}
      ${kpiCard({ label: 'Jam tercatat', value: hours(st.hours), hint: Number(p.budget_hours) ? `${pct(st.hours, p.budget_hours)}% dari anggaran ${hours(p.budget_hours)}` : `${hours(st.hours_approved)} disetujui`, tone: Number(p.budget_hours) && st.hours > Number(p.budget_hours) ? 'warning' : '' })}
      ${st.cost !== undefined ? kpiCard({ label: 'Biaya tenaga kerja', value: fmt.compact(st.cost, p.currency), hint: Number(p.budget_amount) ? `Anggaran ${fmt.compact(p.budget_amount, p.currency)}` : 'dari jam disetujui × tarif biaya' }) : kpiCard({ label: 'Jam menunggu persetujuan', value: hours(st.hours_submitted) })}
      ${st.to_invoice !== undefined && p.billing_type !== 'non_billable' ? kpiCard({ label: 'Siap ditagih', value: fmt.compact(st.to_invoice, p.currency), hint: `Sudah ditagih ${fmt.compact(st.invoiced, p.currency)}`, link: `/projects/${id}?tab=billing` }) : kpiCard({ label: 'Target selesai', value: p.end_date ? fmt.date(p.end_date) : '—', hint: p.start_date ? `Mulai ${fmt.date(p.start_date)}` : '' })}
    </div>
    ${tabs(items, tab)}<div data-tab-body style="margin-top:14px"></div></div>`);
  $$('[data-tab]', el).forEach((b) => b.addEventListener('click', () => { setQuery({ tab: b.dataset.tab }); project(el, id); }));
  const body = $('[data-tab-body]', el);
  const reload = () => project(el, id);
  if (tab === 'tasks') return board(body, p, reload);
  if (tab === 'summary') return summaryTab(body, p, reload);
  if (tab === 'timesheets') return entriesTable(body, { project_id: id }, p.can_manage);
  if (tab === 'billing') return billingTab(body, p, reload);
  render(body, html`<div class="card"><div class="card-body">${timeline(p.events)}</div></div>`);
}

function summaryTab(body, p, reload) {
  const manage = p.can_manage; const money = (v) => fmt.money(v, p.currency);
  render(body, html`<div class="grid g-main"><div class="stack">
    <div class="card"><div class="card-head"><h3>Milestone</h3>${manage ? html`<button class="btn sm" data-ms-new>${icon('plus', 'sm')} Milestone</button>` : ''}</div>
      ${p.milestones.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Milestone</th><th>Target</th><th>Tugas</th>${p.billing_type !== 'non_billable' && manage ? html`<th class="num">Nilai</th>` : ''}<th>Status</th><th></th></tr></thead><tbody>
        ${p.milestones.map((m) => html`<tr><td><b>${m.name}</b></td><td class="nowrap" style="${!m.reached_at && m.due_date && m.due_date < today() ? 'color:var(--red)' : ''}">${fmt.date(m.due_date)}</td><td class="nowrap">${m.task_done}/${m.task_total}</td>
          ${p.billing_type !== 'non_billable' && manage ? html`<td class="num">${Number(m.amount) ? money(m.amount) : '—'}</td>` : ''}
          <td>${m.invoice_id ? badge(m.invoice_number ? `Ditagih ${m.invoice_number}` : 'Invoice draft', 'teal') : m.reached_at ? badge('Tercapai', 'green') : badge('Berjalan', 'blue')}</td>
          <td class="nowrap">${manage && !m.invoice_id ? html`${m.reached_at ? html`<button class="btn sm ghost" data-ms="${m.id}" data-a="reopen">Buka lagi</button>` : html`<button class="btn sm" data-ms="${m.id}" data-a="reach">${icon('check', 'sm')} Tercapai</button>`}<button class="btn sm ghost icon" data-ms-edit="${m.id}" aria-label="Ubah">${icon('edit', 'sm')}</button>` : ''}</td></tr>`)}</tbody></table></div>`
        : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada milestone. ${p.billing_type === 'fixed_price' ? 'Proyek harga tetap ditagih per milestone.' : ''}</p>`}</div>
    ${p.description ? html`<div class="card"><div class="card-head"><h3>Ruang lingkup</h3></div><div class="card-body" style="white-space:pre-wrap">${p.description}</div></div>` : ''}
  </div><div class="card"><div class="card-head"><h3>Anggota tim</h3>${manage ? html`<button class="btn sm" data-member-add>${icon('plus', 'sm')} Anggota</button>` : ''}</div><div class="card-body flush"><ul class="list-plain">
    ${p.members.map((m) => html`<li>${avatar(m.full_name, 30)}<span class="grow"><b>${m.full_name}</b>${m.is_manager ? html` ${badge('Manajer', 'blue')}` : ''}<br><span class="muted small">${hours(m.hours)}${manage && m.bill_rate !== null && m.bill_rate !== undefined ? ` · tarif ${money(m.bill_rate)}/jam` : ''}</span></span>
      ${manage && !m.is_manager ? html`<button class="btn sm ghost icon" data-member-rm="${m.user_id}" aria-label="Keluarkan">${icon('x', 'sm')}</button>` : ''}</li>`)}</ul></div></div></div>`);
  const msModal = (m = null) => {
    const md = openModal({ title: m ? 'Ubah milestone' : 'Milestone baru', body: html`<div class="form-grid"><div class="field full"><label>Nama<span class="req">*</span></label><input class="input" name="name" maxlength="200" value="${m?.name || ''}"></div>
      <div class="field"><label>Target</label><input class="input" type="date" name="due_date" value="${m?.due_date || ''}"></div>${p.billing_type !== 'non_billable' ? html`<div class="field"><label>Nilai tagihan</label><input class="input num" type="number" min="0" name="amount" value="${m?.amount ?? ''}"></div>` : ''}</div><div class="callout red hidden" data-err style="margin-top:10px"></div>`,
    footer: html`${m && !m.invoice_id ? html`<button class="btn ghost danger" data-del style="margin-right:auto">Hapus</button>` : ''}<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    $('[data-ok]', md.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const v = (n) => $(`[name=${n}]`, md.el)?.value;
      try { await api(m ? `/api/projects/milestones/${m.id}` : `/api/projects/projects/${p.id}/milestones`, { method: m ? 'PUT' : 'POST', body: { name: v('name'), due_date: v('due_date') || null, amount: v('amount') || 0 } }); md.close(); toast('Milestone disimpan'); reload(); } catch (err) { errBox(md.el, err); } }));
    $('[data-del]', md.el)?.addEventListener('click', async () => { try { await api(`/api/projects/milestones/${m.id}/actions/delete`, { method: 'POST', body: {} }); md.close(); reload(); } catch (err) { errBox(md.el, err); } });
  };
  body.addEventListener('click', async (e) => {
    if (e.target.closest('[data-ms-new]')) msModal();
    const ed = e.target.closest('[data-ms-edit]'); if (ed) msModal(p.milestones.find((m) => m.id === ed.dataset.msEdit));
    const a = e.target.closest('[data-ms]'); if (a) { try { await api(`/api/projects/milestones/${a.dataset.ms}/actions/${a.dataset.a}`, { method: 'POST', body: {} }); toast(a.dataset.a === 'reach' ? 'Milestone tercapai' : 'Milestone dibuka kembali'); reload(); } catch (err) { toastError(err); } }
    const rm = e.target.closest('[data-member-rm]');
    if (rm && await confirmDialog({ title: 'Keluarkan anggota?', message: 'Tugas terbuka miliknya menjadi tidak ditugaskan. Timesheet yang sudah tercatat tetap ada.', danger: true, confirmLabel: 'Keluarkan' })) { try { await api(`/api/projects/projects/${p.id}/members/${rm.dataset.memberRm}`, { method: 'DELETE' }); reload(); } catch (err) { toastError(err); } }
    if (e.target.closest('[data-member-add]')) {
      const users = (await api('/api/projects/users')).data.filter((u) => !p.members.some((m) => m.user_id === u.id));
      const md = openModal({ title: 'Tambah anggota', body: html`<div class="form-grid"><div class="field full"><label>Pengguna</label><select class="input" name="user_id">${users.map((u) => html`<option value="${u.id}">${u.full_name} · ${u.email}</option>`)}</select></div>
        ${p.billing_type !== 'non_billable' ? html`<div class="field full"><label>Tarif tagih khusus per jam</label><input class="input num" type="number" min="0" name="bill_rate" placeholder="Kosongkan untuk tarif proyek"></div>` : ''}</div><div class="callout red hidden" data-err style="margin-top:10px"></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Tambah</button>` });
      $('[data-ok]', md.el).addEventListener('click', async () => { try { await api(`/api/projects/projects/${p.id}/members`, { method: 'POST', body: { user_id: $('[name=user_id]', md.el).value, bill_rate: $('[name=bill_rate]', md.el)?.value ?? null } }); md.close(); toast('Anggota ditambahkan'); reload(); } catch (err) { errBox(md.el, err); } });
    }
  });
}

// ------------------------------------------------------------- task board
async function board(body, p, reload) {
  const st = { mine: false };
  const open = !['completed', 'cancelled'].includes(p.status);
  const load = async () => {
    const tasks = (await api(`/api/projects/tasks?project_id=${p.id}`)).data.filter((t) => t.stage !== 'cancelled' && (!st.mine || t.assignee_id === state.me.user.id));
    render($('[data-board]', body), html`<div class="kanban">${STAGES.map(([k, label]) => { const items = tasks.filter((t) => t.stage === k);
      return html`<section class="k-col" data-stage="${k}"><div class="k-col-head"><b>${label}</b><small>${items.length}</small></div>
        ${items.map((t) => html`<a class="k-card" href="/projects/tasks/${t.id}" draggable="${open ? 'true' : 'false'}" data-id="${t.id}">
          <b>${t.title}</b><span class="k-sub">${p.code}-${t.number}${t.milestone_name ? ` · ${t.milestone_name}` : ''}</span>
          <span class="k-foot"><span class="row" style="gap:6px">${t.priority !== 'normal' ? badge(...PRIORITY[t.priority]) : ''}${t.due_date ? html`<span class="small" style="${t.due_date < today() && k !== 'done' ? 'color:var(--red);font-weight:650' : 'color:var(--muted)'}">${icon('calendar', 'sm')} ${fmt.date(t.due_date)}</span>` : ''}</span>
          <span class="row" style="gap:6px">${Number(t.hours_logged) || Number(t.planned_hours) ? html`<span class="small muted">${fmt.number(t.hours_logged, 1)}${Number(t.planned_hours) ? `/${fmt.number(t.planned_hours, 1)}` : ''} j</span>` : ''}${Number(t.comment_count) ? html`<span class="small muted">💬 ${t.comment_count}</span>` : ''}${t.assignee_name ? avatar(t.assignee_name, 22) : ''}</span></span></a>`)}
        ${open ? html`<button class="btn ghost sm" data-quick="${k}" style="width:100%;justify-content:flex-start">${icon('plus', 'sm')} Tambah tugas</button>` : ''}</section>`; })}</div>`);
  };
  render(body, html`<div class="row" style="margin-bottom:10px;justify-content:space-between"><label class="row small"><input type="checkbox" data-mine> Hanya tugas saya</label>${open ? html`<button class="btn sm primary" data-new-task>${icon('plus', 'sm')} Tugas baru</button>` : ''}</div><div data-board>${loadingBlock()}</div>`);
  await load();
  $('[data-mine]', body).addEventListener('change', (e) => { st.mine = e.target.checked; load(); });
  body.addEventListener('click', (e) => {
    const q = e.target.closest('[data-quick]'); if (q || e.target.closest('[data-new-task]')) taskDrawer(p, null, q?.dataset.quick || 'todo', load);
  });
  let dragId = null;
  body.addEventListener('dragstart', (e) => { const c = e.target.closest('.k-card'); if (!c) return; dragId = c.dataset.id; c.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; });
  body.addEventListener('dragend', (e) => { e.target.closest('.k-card')?.classList.remove('dragging'); $$('.k-col', body).forEach((x) => x.classList.remove('drop')); });
  body.addEventListener('dragover', (e) => { const col = e.target.closest('.k-col'); if (!col || !dragId) return; e.preventDefault(); $$('.k-col', body).forEach((x) => x.classList.toggle('drop', x === col)); });
  body.addEventListener('drop', async (e) => {
    const col = e.target.closest('.k-col'); if (!col || !dragId) return; e.preventDefault();
    const before = [...col.querySelectorAll('.k-card')].find((c) => c.dataset.id !== dragId && e.clientY < c.getBoundingClientRect().top + c.offsetHeight / 2);
    const id = dragId; dragId = null;
    try { await api(`/api/projects/tasks/${id}/move`, { method: 'POST', body: { stage: col.dataset.stage, before_id: before?.dataset.id || null } }); await load(); } catch (err) { toastError(err); }
  });
}

async function taskFields(p) {
  const proj = p.members ? p : (await api(`/api/projects/projects/${p.id}`)).data;
  return [
    { name: 'title', label: 'Judul', required: true, max: 250, full: true },
    { name: 'assignee_id', label: 'Penanggung jawab', type: 'select', options: proj.members.map((m) => ({ value: m.user_id, label: m.full_name })) },
    { name: 'priority', label: 'Prioritas', type: 'select', required: true, options: Object.entries(PRIORITY).map(([value, [label]]) => ({ value, label })) },
    { name: 'due_date', label: 'Tenggat', type: 'date' }, { name: 'planned_hours', label: 'Estimasi jam', type: 'number', min: 0 },
    { name: 'milestone_id', label: 'Milestone', type: 'select', options: proj.milestones.map((m) => ({ value: m.id, label: m.name })) },
    { name: 'description', label: 'Deskripsi', type: 'textarea', rows: 5 },
  ];
}
async function taskDrawer(p, task, stage, done) {
  const fields = await taskFields(p);
  const d = openDrawer({ title: task ? `Ubah ${p.code}-${task.number}` : 'Tugas baru', body: html`<form data-form>${formFields(fields, task || { priority: 'normal', assignee_id: state.me.user.id })}</form><div class="callout red hidden" data-err style="margin-top:12px"></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-save>Simpan</button>` });
  $('[data-save]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const f = $('[data-form]', d.el); const v = collect(f, fields); if (!validate(f, fields, v)) return;
    for (const k of ['assignee_id', 'milestone_id', 'due_date']) if (v[k] === '') v[k] = null;
    try { if (task) await api(`/api/projects/tasks/${task.id}`, { method: 'PUT', body: v }); else await api('/api/projects/tasks', { method: 'POST', body: { ...v, project_id: p.id, stage } }); d.close(); toast('Tugas disimpan'); done(); }
    catch (err) { errBox(d.el, err); }
  }));
}

export async function task(el, id) {
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let t;
  try { t = (await api(`/api/projects/tasks/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const reload = () => task(el, id);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: t.project_code, href: `/projects/${t.project_id}` }, { label: `${t.project_code}-${t.number}` }), title: t.title, description: html`<a href="/projects/${t.project_id}">${t.project_name}</a> · ${t.project_code}-${t.number}`,
    actions: html`<select class="input sm" data-stage style="width:auto">${[...STAGES, ['cancelled', 'Dibatalkan']].map(([k, l]) => html`<option value="${k}" ${k === t.stage ? raw('selected') : ''}>${l}</option>`)}</select><button class="btn" data-edit>${icon('edit', 'sm')} Ubah</button>` })}
    <div class="grid g-main"><div class="stack">
      <div class="card"><div class="card-body">${t.description ? html`<div style="white-space:pre-wrap">${t.description}</div>` : html`<p class="muted" style="margin:0">Belum ada deskripsi.</p>`}</div></div>
      <div class="card"><div class="card-head"><h3>Diskusi</h3></div><div class="card-body">
        ${t.comments.length ? t.comments.map((c) => html`<div class="row" style="align-items:flex-start;margin-bottom:14px">${avatar(c.author_name, 30)}<div><b>${c.author_name}</b> <span class="muted small">${fmt.ago(c.created_at)}</span><div style="white-space:pre-wrap;margin-top:2px">${c.body}</div></div></div>`) : html`<p class="muted small" style="margin-top:0">Belum ada komentar.</p>`}
        <form class="composer" data-comment><textarea class="input" name="body" maxlength="4000" placeholder="Tulis komentar atau update…"></textarea><button class="btn primary">${icon('send', 'sm')}</button></form></div></div>
    </div><div class="stack">
      <div class="card"><div class="card-body"><dl class="kv"><dt>Tahap</dt><dd>${badge(STAGE[t.stage], t.stage === 'done' ? 'green' : t.stage === 'review' ? 'amber' : t.stage === 'in_progress' ? 'blue' : '')}</dd><dt>Penanggung jawab</dt><dd>${t.assignee_name || '—'}</dd><dt>Prioritas</dt><dd>${badge(...PRIORITY[t.priority])}</dd>
        <dt>Tenggat</dt><dd style="${t.due_date && t.due_date < today() && !['done', 'cancelled'].includes(t.stage) ? 'color:var(--red);font-weight:650' : ''}">${fmt.date(t.due_date)}</dd><dt>Milestone</dt><dd>${t.milestone_name || '—'}</dd>
        <dt>Jam</dt><dd>${hours(t.hours_logged)}${Number(t.planned_hours) ? ` dari estimasi ${hours(t.planned_hours)}` : ''}</dd>${t.completed_at ? html`<dt>Selesai</dt><dd>${fmt.datetime(t.completed_at)}</dd>` : ''}</dl>
        ${t.hours_by_person.length ? html`<div style="margin-top:12px">${barList(t.hours_by_person.map((h) => ({ label: h.full_name, value: Number(h.hours) })), { format: (v) => hours(v), color: 'var(--indigo)' })}</div>` : ''}</div></div>
      <div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(t.events)}</div></div>
    </div></div></div>`);
  $('[data-stage]', el).addEventListener('change', async (e) => { try { await api(`/api/projects/tasks/${id}/move`, { method: 'POST', body: { stage: e.target.value } }); toast(`Tahap: ${STAGE[e.target.value]}`); reload(); } catch (err) { toastError(err); reload(); } });
  $('[data-edit]', el).addEventListener('click', () => taskDrawer({ id: t.project_id, code: t.project_code }, t, t.stage, reload));
  $('[data-comment]', el).addEventListener('submit', async (e) => { e.preventDefault(); const b = e.currentTarget.body.value.trim(); if (!b) return; try { await api(`/api/projects/tasks/${id}/comments`, { method: 'POST', body: { body: b } }); reload(); } catch (err) { toastError(err); } });
}

export function myTasks(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Tugas Saya' }), title: 'Tugas Saya', description: 'Tugas yang ditugaskan kepada Anda di semua proyek berjalan.' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari judul tugas…',
    filters: [{ key: 'stage', label: 'Tahap', type: 'chips', default: 'open', options: [{ value: 'open', label: 'Terbuka' }, { value: 'review', label: 'Review' }, { value: 'done', label: 'Selesai' }] }],
    columns: [
      { label: 'Tugas', render: (t) => html`<span class="primary-text">${t.title}</span><div class="secondary-text">${t.project_code}-${t.number} · ${t.project_name}</div>` },
      { label: 'Prioritas', render: (t) => badge(...PRIORITY[t.priority]) }, { label: 'Tahap', render: (t) => STAGE[t.stage] },
      { label: 'Tenggat', render: (t) => html`<span style="${t.due_date && t.due_date < today() && t.stage !== 'done' ? 'color:var(--red);font-weight:650' : ''}">${fmt.date(t.due_date)}</span>` },
      { label: 'Jam', align: 'num', render: (t) => `${fmt.number(t.hours_logged, 1)}${Number(t.planned_hours) ? ' / ' + fmt.number(t.planned_hours, 1) : ''}` },
    ],
    fetch: async (prm, signal) => { const r = await api('/api/projects/tasks' + qs({ assignee: 'me', stage: prm.stage, q: prm.q }), { signal }); return { data: r.data, pagination: { page: 1, limit: r.data.length, total: r.data.length, total_pages: 1 } }; },
    rowLink: (t) => `/projects/tasks/${t.id}`,
    empty: { icon: 'check', title: 'Tidak ada tugas', text: 'Tugas yang ditugaskan kepada Anda muncul di sini.' },
  });
}

// ---------------------------------------------------------- weekly timesheet
export async function timesheet(el) {
  const start = mondayOf(query().week || today());
  render(el, html`<div class="page wide">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/projects/timesheet/week?start=${start}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message)}</div>`); return; }
  const rows = d.rows.map((r) => ({ ...r, cells: { ...r.cells } }));
  const dirty = new Set();
  const editable = (c) => !c || c.status === 'draft';
  const label = (r) => html`<b>${r.project_code}</b> · ${r.project_name}<div class="secondary-text">${r.task_id ? `${r.project_code}-${r.task_number} ${r.task_title}` : 'Tanpa tugas (umum)'}</div>`;
  const paint = () => {
    const dayTotals = d.days.map((x) => rows.reduce((a, r) => a + (Number(r.cells[x.date]?.hours) || 0), 0));
    const total = dayTotals.reduce((a, b) => a + b, 0);
    render($('[data-grid]', el), html`<div class="table-wrap"><table class="data ts-grid"><thead><tr><th style="min-width:220px">Proyek / tugas</th>
      ${d.days.map((x, i) => html`<th class="num" style="min-width:76px;${i >= 5 || x.holiday || x.leave ? 'background:#eef1f6' : ''}${x.date === today() ? ';color:var(--blue)' : ''}">${DAY[i]} ${Number(x.date.slice(8))}${x.holiday ? html`<div class="small" style="color:var(--red);font-weight:600;text-transform:none;letter-spacing:0" title="${x.holiday}">Libur</div>` : x.leave ? html`<div class="small" style="color:var(--indigo);font-weight:600;text-transform:none;letter-spacing:0" title="${x.leave}">Cuti</div>` : ''}</th>`)}
      <th class="num">Total</th></tr></thead><tbody>
      ${rows.length ? rows.map((r, ri) => html`<tr><td>${label(r)}</td>${d.days.map((x, i) => { const c = r.cells[x.date]; const ed = editable(c);
        return html`<td class="num" style="${i >= 5 || x.holiday || x.leave ? 'background:#f6f7fa' : ''}"><div class="row" style="gap:2px;justify-content:flex-end">
          <input class="input sm num" style="${c?.status === 'approved' ? 'border-color:var(--green);background:var(--green-bg)' : c?.status === 'submitted' ? 'border-color:var(--amber);background:var(--amber-bg)' : c?.reject_reason ? 'border-color:var(--red)' : ''}" type="number" min="0" max="24" step="0.25" data-r="${ri}" data-d="${x.date}" value="${c?.hours ?? ''}" ${ed ? '' : raw('disabled')} title="${c ? `${TS_STATUS[c.status][0]}${c.reject_reason ? ' · ditolak: ' + c.reject_reason : ''}${c.description ? ' · ' + c.description : ''}` : ''}">
          <button class="btn ghost sm icon" data-note="${ri}|${x.date}" aria-label="Keterangan" style="${c?.hours ? '' : 'visibility:hidden;'}${c?.description ? 'color:var(--blue)' : 'color:var(--subtle)'}">${icon('note', 'sm')}</button></div></td>`; })}
        <td class="num"><b data-rt="${ri}">${fmt.number(d.days.reduce((a, x) => a + (Number(r.cells[x.date]?.hours) || 0), 0), 2)}</b></td></tr>`)
      : html`<tr><td colspan="9">${emptyState({ icon: 'clock', title: 'Belum ada baris', text: d.projects.length ? 'Tambahkan baris proyek/tugas untuk mulai mencatat jam.' : 'Anda belum menjadi anggota proyek aktif.' })}</td></tr>`}
      </tbody><tfoot><tr><td>Total harian</td>${dayTotals.map((t, i) => html`<td class="num" data-dt="${i}" style="${t > 12 ? 'color:var(--red)' : ''}">${fmt.number(t, 2)}</td>`)}<td class="num" data-gt>${fmt.number(total, 2)}</td></tr></tfoot></table></div>`);
    $('[data-total]', el).textContent = `${fmt.number(total, 2)} jam`;
  };
  // Update totals in place while typing (re-rendering would steal focus).
  const totals = () => {
    const dayTotals = d.days.map((x) => rows.reduce((a, r) => a + (Number(r.cells[x.date]?.hours) || 0), 0));
    dayTotals.forEach((t, i) => { const c = $(`[data-dt="${i}"]`, el); if (c) { c.textContent = fmt.number(t, 2); c.style.color = t > 12 ? 'var(--red)' : ''; } });
    rows.forEach((r, ri) => { const c = $(`[data-rt="${ri}"]`, el); if (c) c.textContent = fmt.number(d.days.reduce((a, x) => a + (Number(r.cells[x.date]?.hours) || 0), 0), 2); });
    const total = dayTotals.reduce((a, b) => a + b, 0);
    const g = $('[data-gt]', el); if (g) g.textContent = fmt.number(total, 2);
    $('[data-total]', el).textContent = `${fmt.number(total, 2)} jam`;
  };
  const stateBadge = { empty: ['Kosong', ''], draft: ['Draft', ''], submitted: ['Diajukan', 'amber'], approved: ['Disetujui', 'green'] }[d.state];
  render(el, html`<div class="page wide">${pageHeader({ crumbs: crumbs({ label: 'Timesheet Saya' }), title: 'Timesheet Saya', description: `Minggu ${fmt.date(d.week_start)} – ${fmt.date(d.week_end)}`,
    actions: html`<a class="btn sm" href="/projects/timesheets?week=${addDays(start, -7)}" aria-label="Minggu sebelumnya">${icon('left', 'sm')}</a><a class="btn sm" href="/projects/timesheets">Minggu ini</a><a class="btn sm" href="/projects/timesheets?week=${addDays(start, 7)}" aria-label="Minggu berikutnya">${icon('chevron', 'sm')}</a>` })}
    ${d.rejected ? html`<div class="callout red" style="margin-bottom:12px">${icon('alert', 'sm')} Ada entri yang ditolak. Arahkan kursor ke sel bergaris merah untuk melihat alasannya, perbaiki lalu ajukan lagi.</div>` : ''}
    <div class="card"><div class="toolbar"><span class="row">${badge(...stateBadge)}<span class="muted small">Total</span> <b data-total></b></span><span class="grow"></span>
      ${d.projects.length ? html`<button class="btn sm" data-add>${icon('plus', 'sm')} Tambah baris</button>` : ''}<button class="btn sm" data-save>${icon('check', 'sm')} Simpan</button><button class="btn sm primary" data-submit>${icon('send', 'sm')} Simpan & ajukan</button></div>
      <div data-grid></div></div>
    <div class="legend" style="margin-top:10px"><span><i style="background:var(--surface);border:1px solid var(--border)"></i>Draft (dapat diubah)</span><span><i style="background:var(--amber-bg);border:1px solid var(--amber)"></i>Diajukan</span><span><i style="background:var(--green-bg);border:1px solid var(--green)"></i>Disetujui</span><span><i style="background:#eef1f6"></i>Akhir pekan / libur / cuti</span></div></div>`);
  paint();
  const grid = $('[data-grid]', el);
  grid.addEventListener('input', (e) => { const r = e.target.dataset.r; if (r === undefined) return; const row = rows[Number(r)]; const dt = e.target.dataset.d;
    row.cells[dt] = { ...(row.cells[dt] || { status: 'draft', description: '' }), hours: e.target.value === '' ? 0 : Number(e.target.value) }; dirty.add(`${r}|${dt}`);
    const note = $(`[data-note="${r}|${dt}"]`, el); if (note) note.style.visibility = row.cells[dt].hours ? '' : 'hidden';
    totals(); });
  grid.addEventListener('click', (e) => {
    const n = e.target.closest('[data-note]'); if (!n) return;
    const [ri, dt] = n.dataset.note.split('|'); const c = rows[Number(ri)].cells[dt];
    const md = openModal({ title: `Keterangan ${fmt.date(dt)}`, body: html`<textarea class="input" rows="3" maxlength="1000" name="d" ${editable(c) ? '' : raw('disabled')}>${c.description || ''}</textarea>${c.reject_reason ? html`<p class="small" style="color:var(--red)">Ditolak: ${c.reject_reason}</p>` : ''}`,
      footer: editable(c) ? html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>OK</button>` : html`<button class="btn" data-close>Tutup</button>` });
    $('[data-ok]', md.el)?.addEventListener('click', () => { c.description = $('[name=d]', md.el).value; dirty.add(n.dataset.note); md.close(); paint(); });
  });
  const save = async () => {
    const cells = [...dirty].map((k) => { const [ri, dt] = k.split('|'); const r = rows[Number(ri)]; const c = r.cells[dt]; return { project_id: r.project_id, task_id: r.task_id, work_date: dt, hours: c?.hours || 0, description: c?.description || '' }; });
    if (cells.length) await api('/api/projects/timesheet/week', { method: 'PUT', body: { week_start: start, cells } });
    dirty.clear(); return cells.length;
  };
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { const n = await save(); toast(n ? 'Timesheet disimpan' : 'Tidak ada perubahan'); timesheet(el); } catch (err) { toastError(err); } }));
  $('[data-submit]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try { await save(); const r = await api('/api/projects/timesheet/week/submit', { method: 'POST', body: { week_start: start } }); toast(`${fmt.number(r.data.hours, 2)} jam diajukan untuk persetujuan`); timesheet(el); } catch (err) { toastError(err); timesheet(el); }
  }));
  $('[data-add]', el)?.addEventListener('click', () => {
    const md = openModal({ title: 'Tambah baris', body: html`<div class="form-grid"><div class="field full"><label>Proyek</label><select class="input" name="p">${d.projects.map((p) => html`<option value="${p.id}">${p.code} · ${p.name}</option>`)}</select></div><div class="field full"><label>Tugas</label><select class="input" name="t"></select></div></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Tambah</button>` });
    const fill = () => { const p = d.projects.find((x) => x.id === $('[name=p]', md.el).value); render($('[name=t]', md.el), html`<option value="">Tanpa tugas (umum)</option>${p.tasks.filter((t) => t.stage !== 'done').map((t) => html`<option value="${t.id}">${p.code}-${t.number} ${t.title}</option>`)}`); };
    fill(); $('[name=p]', md.el).addEventListener('change', fill);
    $('[data-ok]', md.el).addEventListener('click', () => {
      const p = d.projects.find((x) => x.id === $('[name=p]', md.el).value); const tid = $('[name=t]', md.el).value || null;
      if (rows.some((r) => r.project_id === p.id && (r.task_id || null) === tid)) { toast('Baris ini sudah ada.', 'error'); return; }
      const t = p.tasks.find((x) => x.id === tid);
      rows.push({ project_id: p.id, project_code: p.code, project_name: p.name, task_id: tid, task_number: t?.number, task_title: t?.title, cells: {} });
      md.close(); paint();
    });
  });
}

// ------------------------------------------------- quick log (mobile-first)
export async function quick(el) {
  el = freshView(el);
  const q = query(); const date = q.date || today(); const worker = q.worker || 'me';
  render(el, html`<div class="page narrow">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/projects/timesheet/day${qs({ date, worker })}`)).data; } catch (err) { setQuery({ worker: '' }); render(el, html`<div class="page">${errorState(err.message)}</div>`); return; }
  const total = d.entries.reduce((a, x) => a + Number(x.hours), 0);
  const go = (patch) => { setQuery({ date, worker, ...patch }); quick(el); };
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Catat Cepat' }), title: 'Catat Cepat', description: d.worker.self ? 'Catat jam kerja harian Anda per aktivitas. Ajukan di akhir minggu.' : `Mencatat untuk ${d.worker.name} — langsung diajukan ke manajer proyek.` })}
    <div class="card" style="margin-bottom:14px"><div class="card-body"><div class="form-grid">
      ${d.crew.length ? html`<div class="field full"><label>Dicatat untuk</label><select class="input" data-worker><option value="me">Saya sendiri (${state.me.user.full_name})</option>${d.crew.map((c) => html`<option value="${c.id}" ${c.id === d.worker.id && !d.worker.self ? raw('selected') : ''}>${c.full_name} · ${c.employee_number}${c.user_id ? '' : ' (tanpa akun)'}</option>`)}</select><span class="help">Mandor/atasan dapat mencatat jam untuk tim di bawahnya (sesuai struktur atasan di HR).</span></div>` : ''}
      <div class="field full"><label>Tanggal</label><div class="row"><button class="btn icon" data-day="-1" aria-label="Hari sebelumnya">${icon('left', 'sm')}</button><input class="input" type="date" data-date value="${date}" max="${today()}" style="flex:1"><button class="btn icon" data-day="1" aria-label="Hari berikutnya" ${date >= today() ? raw('disabled') : ''}>${icon('chevron', 'sm')}</button></div>
        ${d.holiday ? html`<span class="help" style="color:var(--red)">Hari libur: ${d.holiday}</span>` : d.leave ? html`<span class="help" style="color:var(--indigo)">Sedang cuti: ${d.leave}</span>` : ''}</div>
      ${d.projects.length ? html`
      <div class="field full"><label>Proyek / pekerjaan</label><select class="input" name="project_id">${d.projects.map((p) => html`<option value="${p.id}">${p.code} · ${p.name}</option>`)}</select></div>
      <div class="field full"><label>Aktivitas / tugas</label><select class="input" name="task_id"></select></div>
      <div class="field full"><label>Jam</label><div class="row" style="flex-wrap:wrap">${[1, 2, 4, 8].map((h) => html`<button class="btn" data-h="${h}">${h} jam</button>`)}<input class="input num" type="number" name="hours" min="0.25" max="24" step="0.25" placeholder="Jam" style="width:110px"></div></div>
      <div class="field full"><label>Keterangan</label><input class="input" name="description" maxlength="1000" placeholder="mis. Bongkar muat 2 kontainer"></div>
      <div class="field full"><button class="btn primary" data-log style="width:100%;justify-content:center;height:44px">${icon('plus', 'sm')} Simpan jam</button></div>`
      : html`<div class="field full">${emptyState({ icon: 'kanban', title: 'Belum ada proyek untuk dicatat', text: 'Minta manajer menambahkan Anda sebagai anggota proyek, atau membuat proyek internal yang terbuka untuk semua karyawan.' })}</div>`}
    </div></div></div>
    <div class="card"><div class="card-head"><div><h3>${fmt.date(date)} · ${fmt.number(total, 2)} jam</h3><p>Minggu ini ${fmt.number(d.week_hours, 2)} jam${d.worker.self && d.week_drafts ? ` · ${d.week_drafts} entri belum diajukan` : ''}</p></div>
      ${d.worker.self && d.week_drafts ? html`<button class="btn sm primary" data-submit>${icon('send', 'sm')} Ajukan minggu ini</button>` : ''}</div>
      ${d.entries.length ? html`<ul class="list-plain">${d.entries.map((x) => html`<li><span class="grow"><b>${x.project_code}</b> ${x.task_id ? `${x.project_code}-${x.task_number} ${x.task_title}` : x.project_name}<br><span class="muted small">${x.description || 'Tanpa keterangan'}${x.reject_reason && x.status === 'draft' ? html` · <span style="color:var(--red)">ditolak: ${x.reject_reason}</span>` : ''}</span></span>
        ${badge(...TS_STATUS[x.status])}<b class="nowrap">${fmt.number(x.hours, 2)} j</b>${x.can_delete ? html`<button class="btn ghost sm icon" data-del="${x.id}" aria-label="Hapus">${icon('trash', 'sm')}</button>` : ''}</li>`)}</ul>`
      : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada jam tercatat pada tanggal ini.</p>`}</div></div>`);
  const pSel = $('[name=project_id]', el);
  const fillTasks = () => { const p = d.projects.find((x) => x.id === pSel.value); render($('[name=task_id]', el), html`<option value="">${p.open_to_all ? 'Umum' : 'Tanpa tugas (umum)'}</option>${p.tasks.filter((t) => t.stage !== 'done').map((t) => html`<option value="${t.id}">${t.title}</option>`)}`); };
  if (pSel) { const last = localStorage.getItem('orva.quick.project'); if (last && d.projects.some((p) => p.id === last)) pSel.value = last; fillTasks(); pSel.addEventListener('change', fillTasks); }
  $('[data-worker]', el)?.addEventListener('change', (e) => go({ worker: e.target.value }));
  $('[data-date]', el).addEventListener('change', (e) => e.target.value && go({ date: e.target.value }));
  el.querySelectorAll('[data-day]').forEach((b) => b.addEventListener('click', () => go({ date: addDays(date, Number(b.dataset.day)) })));
  el.querySelectorAll('[data-h]').forEach((b) => b.addEventListener('click', () => { $('[name=hours]', el).value = b.dataset.h; }));
  $('[data-log]', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const v = (n) => $(`[name=${n}]`, el).value;
    if (!Number(v('hours'))) { toast('Isi jumlah jam.', 'error'); return; }
    try { await api('/api/projects/timesheet/log', { method: 'POST', body: { worker, work_date: date, project_id: v('project_id'), task_id: v('task_id') || null, hours: Number(v('hours')), description: v('description') } });
      localStorage.setItem('orva.quick.project', v('project_id')); toast(`${v('hours')} jam dicatat`); quick(el); } catch (err) { toastError(err); }
  }));
  $('[data-submit]', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => { try { const r = await api('/api/projects/timesheet/week/submit', { method: 'POST', body: { week_start: d.week_start } }); toast(`${fmt.number(r.data.hours, 2)} jam diajukan`); quick(el); } catch (err) { toastError(err); } }));
  el.addEventListener('click', async (e) => { const b = e.target.closest('[data-del]'); if (!b) return; try { await api(`/api/projects/timesheet/entries/${b.dataset.del}`, { method: 'DELETE' }); quick(el); } catch (err) { toastError(err); } });
}

// ---------------------------------------------------------------- approvals
export async function approvals(el) {
  el = freshView(el);
  const status = query().status || 'submitted';
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Persetujuan Timesheet' }), title: 'Persetujuan Timesheet', description: 'Manajer menyetujui jam proyeknya; PMO menyetujui semua. Entri milik sendiri disetujui orang lain.',
    actions: html`<div class="btn-group"><a class="btn sm ${status === 'submitted' ? 'on' : ''}" href="/projects/timesheets/approvals">Menunggu</a><a class="btn sm ${status === 'approved' ? 'on' : ''}" href="/projects/timesheets/approvals?status=approved">Disetujui (45 hari)</a></div>` })}<div data-body>${loadingBlock()}</div></div>`);
  const groups = (await api(`/api/projects/timesheet/approvals?status=${status}`)).data;
  if (!groups.length) { render($('[data-body]', el), html`<div class="card">${emptyState({ icon: 'shield', title: status === 'submitted' ? 'Tidak ada timesheet yang menunggu' : 'Belum ada timesheet disetujui' })}</div>`); return; }
  render($('[data-body]', el), html`<div class="stack">${groups.map((g, gi) => html`<div class="card" data-g="${gi}"><div class="card-head"><div class="row">${avatar(g.user_name, 34)}<div><h3>${g.user_name}${g.user_id ? '' : html` <span class="badge">tanpa akun</span>`}</h3><p>Minggu ${fmt.date(g.week_start)} · ${hours(g.hours)} · ${hours(g.billable_hours)} ditagihkan</p></div></div>
      <div class="row">${status === 'submitted' ? html`<button class="btn sm" data-reject="${gi}">Tolak terpilih</button><button class="btn sm primary" data-approve="${gi}">${icon('check', 'sm')} Setujui terpilih</button>` : html`<button class="btn sm ghost" data-reopen="${gi}">Buka kembali terpilih</button>`}</div></div>
    <div class="table-wrap"><table class="data"><thead><tr><th style="width:34px"><input type="checkbox" data-all="${gi}" checked></th><th>Tanggal</th><th>Proyek / tugas</th><th>Keterangan</th><th>Tagih</th><th class="num">Jam</th></tr></thead><tbody>
      ${g.entries.map((x) => html`<tr><td><input type="checkbox" data-id="${x.id}" ${x.invoice_id ? raw('disabled') : raw('checked')}></td><td class="nowrap">${fmt.date(x.work_date)}</td><td><b>${x.project_code}</b> ${x.project_name}<div class="secondary-text">${x.task_id ? `${x.project_code}-${x.task_number} ${x.task_title}` : 'Umum'}</div></td><td>${x.description || html`<span class="subtle">—</span>`}</td><td>${x.billable ? badge('Ya', 'blue') : badge('Tidak')}</td><td class="num">${fmt.number(x.hours, 2)}</td></tr>`)}</tbody></table></div></div>`)}</div>`);
  const ids = (gi) => $$(`[data-g="${gi}"] input[data-id]:checked`, el).map((x) => x.dataset.id);
  el.addEventListener('change', (e) => { const a = e.target.closest('[data-all]'); if (a) $$(`[data-g="${a.dataset.all}"] input[data-id]:not(:disabled)`, el).forEach((x) => { x.checked = a.checked; }); });
  el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-approve]'); const r = e.target.closest('[data-reject]'); const o = e.target.closest('[data-reopen]');
    const b = a || r || o; if (!b) return;
    const sel = ids(b.dataset.approve ?? b.dataset.reject ?? b.dataset.reopen); if (!sel.length) { toast('Pilih entri terlebih dahulu.', 'error'); return; }
    let body = { ids: sel };
    if (r) { const ok = await confirmDialog({ title: 'Tolak entri timesheet', message: 'Entri kembali ke draft untuk diperbaiki.', reason: true, danger: true, confirmLabel: 'Tolak' }); if (!ok) return; body.reason = ok.reason; }
    try { await api(`/api/projects/timesheet/actions/${a ? 'approve' : r ? 'reject' : 'reopen'}`, { method: 'POST', body }); toast(a ? `${sel.length} entri disetujui` : r ? 'Entri ditolak' : 'Entri dibuka kembali'); approvals(el); } catch (err) { toastError(err); }
  });
}

// -------------------------------------------------------- entries & analysis
function entriesTable(root, fixed = {}, showMoney = isPmo()) {
  render(root, html`<div data-table></div>`);
  return new DataTable($('[data-table]', root), {
    search: false,
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: '', options: [{ value: '', label: 'Semua' }, { value: 'draft', label: 'Draft' }, { value: 'submitted', label: 'Diajukan' }, { value: 'approved', label: 'Disetujui' }] }],
    columns: [
      { label: 'Tanggal', render: (x) => html`<span class="nowrap">${fmt.date(x.work_date)}</span>` },
      { label: 'Personel', render: (x) => x.user_name },
      ...(fixed.project_id ? [] : [{ label: 'Proyek', render: (x) => html`<b>${x.project_code}</b><div class="secondary-text">${x.project_name}</div>` }]),
      { label: 'Tugas / keterangan', render: (x) => html`${x.task_id ? `${x.project_code}-${x.task_number} ${x.task_title}` : html`<span class="muted">Umum</span>`}${x.description ? html`<div class="secondary-text">${x.description}</div>` : ''}` },
      { label: 'Status', render: (x) => html`${badge(...TS_STATUS[x.status])}${x.invoice_id ? html`<div class="secondary-text">${x.invoice_number || 'invoice draft'}</div>` : ''}` },
      ...(showMoney ? [{ label: 'Tarif', align: 'num', render: (x) => (x.bill_rate !== undefined && x.status === 'approved' && x.billable ? fmt.money(x.bill_rate) : '—') }] : []),
      { label: 'Jam', align: 'num', render: (x) => html`<b>${fmt.number(x.hours, 2)}</b>${x.billable ? '' : html`<div class="secondary-text">internal</div>`}` },
    ],
    fetch: (p, signal) => api('/api/projects/timesheet/entries' + qs({ ...p, ...fixed }), { signal }),
    empty: { icon: 'clock', title: 'Belum ada jam tercatat' },
  });
}

export async function analysis(el) {
  el = freshView(el);
  const q = query(); const from = q.date_from || `${today().slice(0, 7)}-01`; const to = q.date_to || today(); const group = q.group || 'project';
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Analisis Jam' }), title: 'Analisis Jam', description: isPmo() ? 'Seluruh timesheet organisasi.' : 'Jam Anda dan proyek yang Anda kelola.',
    actions: can(M, 'export') ? html`<a class="btn" href="/api/projects/export/timesheets${qs({ date_from: from, date_to: to })}" download>${icon('download', 'sm')} Export CSV</a>` : '' })}
    <div class="card" style="margin-bottom:12px"><div class="toolbar" style="border:0"><label class="row small">Dari <input class="input sm" type="date" data-r="date_from" value="${from}" style="width:auto"></label><label class="row small">sampai <input class="input sm" type="date" data-r="date_to" value="${to}" style="width:auto"></label>
      <span class="grow"></span><div class="btn-group">${[['project', 'Per proyek'], ['user', 'Per personel'], ['task', 'Per tugas'], ['week', 'Per minggu']].map(([k, l]) => html`<button class="btn sm ${group === k ? 'on' : ''}" data-group="${k}">${l}</button>`)}</div></div></div>
    <div data-body>${loadingBlock()}</div><h3 style="margin:22px 0 10px">Rincian entri</h3><div data-entries></div></div>`);
  el.addEventListener('change', (e) => { if (e.target.dataset.r) { setQuery({ [e.target.dataset.r]: e.target.value }); analysis(el); } });
  el.addEventListener('click', (e) => { const g = e.target.closest('[data-group]'); if (g) { setQuery({ group: g.dataset.group }); analysis(el); } });
  const r = await api(`/api/projects/timesheet/analysis${qs({ date_from: from, date_to: to, group })}`);
  const rows = r.data; const tot = rows.reduce((a, x) => ({ h: a.h + x.hours, b: a.b + x.billable_hours, c: a.c + (x.cost || 0), v: a.v + (x.value || 0) }), { h: 0, b: 0, c: 0, v: 0 });
  render($('[data-body]', el), html`<div class="grid g-4" style="margin-bottom:14px">${kpiCard({ label: 'Total jam', value: fmt.number(tot.h, 1) })}${kpiCard({ label: 'Jam ditagihkan', value: fmt.number(tot.b, 1), hint: `${pct(tot.b, tot.h)}% utilisasi tagih` })}
      ${r.money ? kpiCard({ label: 'Biaya (disetujui)', value: fmt.compact(tot.c, r.currency) }) : ''}${r.money ? kpiCard({ label: 'Nilai tagih (disetujui)', value: fmt.compact(tot.v, r.currency), hint: tot.c ? `Margin ${fmt.compact(tot.v - tot.c, r.currency)}` : '' }) : ''}</div>
    <div class="card">${rows.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>${{ project: 'Proyek', user: 'Personel', task: 'Tugas', week: 'Minggu mulai' }[group]}</th><th style="width:30%"></th><th class="num">Jam</th><th class="num">Ditagihkan</th><th class="num">Disetujui</th>${r.money ? html`<th class="num">Biaya</th><th class="num">Nilai tagih</th>` : ''}</tr></thead><tbody>
      ${rows.map((x) => html`<tr><td><b>${group === 'week' ? fmt.date(x.label) : x.label}</b></td><td>${progress(pct(x.hours, Math.max(...rows.map((y) => y.hours))), 'var(--indigo)')}</td><td class="num">${fmt.number(x.hours, 2)}</td><td class="num">${fmt.number(x.billable_hours, 2)}</td><td class="num">${fmt.number(x.approved_hours, 2)}</td>${r.money ? html`<td class="num">${fmt.money(x.cost, r.currency)}</td><td class="num">${fmt.money(x.value, r.currency)}</td>` : ''}</tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'chart', title: 'Belum ada jam pada periode ini' })}</div>`);
  entriesTable($('[data-entries]', el), { date_from: from, date_to: to });
}

// ------------------------------------------------------------------ billing
async function billingTab(body, p, reload) {
  render(body, loadingBlock());
  const b = (await api(`/api/projects/projects/${p.id}/billing`)).data;
  const money = (v) => fmt.money(v, b.currency);
  const timeTotal = b.time.reduce((a, r) => a + r.amount, 0);
  const reached = b.milestones.filter((m) => m.reached_at);
  render(body, html`${!b.can_invoice ? html`<div class="callout amber" style="margin-bottom:12px">${icon('lock', 'sm')} Membuat invoice memerlukan akses create pada modul Sales.</div>` : ''}
    <div class="grid g-main"><div class="stack">
    <div class="card"><div class="card-head"><div><h3>Jam disetujui belum ditagih</h3><p>${fmt.number(b.time.reduce((a, r) => a + r.hours, 0), 2)} jam · ${money(timeTotal)}</p></div>${b.can_invoice && b.time.length ? html`<button class="btn primary sm" data-inv-time>${icon('receipt', 'sm')} Buat invoice</button>` : ''}</div>
      ${b.time.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Tugas</th><th>Personel</th><th>Periode</th><th class="num">Jam</th><th class="num">Tarif</th><th class="num">Jumlah</th></tr></thead><tbody>
        ${b.time.map((r) => html`<tr><td>${r.label}</td><td>${r.user_name}</td><td class="nowrap small">${fmt.date(r.date_from)} – ${fmt.date(r.date_to)}</td><td class="num">${fmt.number(r.hours, 2)}</td><td class="num" style="${r.bill_rate ? '' : 'color:var(--red)'}">${money(r.bill_rate)}</td><td class="num"><b>${money(r.amount)}</b></td></tr>`)}</tbody></table></div>`
        : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada jam yang siap ditagih. Jam harus disetujui dan bertanda tagih.</p>`}</div>
    <div class="card"><div class="card-head"><div><h3>Milestone belum ditagih</h3><p>Hanya milestone tercapai yang dapat ditagih.</p></div>${b.can_invoice && reached.length ? html`<button class="btn primary sm" data-inv-ms>${icon('receipt', 'sm')} Tagih milestone</button>` : ''}</div>
      ${b.milestones.length ? html`<div class="table-wrap"><table class="data"><tbody>${b.milestones.map((m) => html`<tr><td>${m.reached_at ? html`<input type="checkbox" data-ms="${m.id}" checked>` : ''}</td><td><b>${m.name}</b></td><td>${m.reached_at ? badge('Tercapai', 'green') : badge('Belum tercapai')}</td><td class="num">${money(m.amount)}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada milestone bernilai yang belum ditagih.</p>`}</div>
    </div><div class="card"><div class="card-head"><h3>Invoice proyek</h3></div><div class="card-body flush">${b.invoices.length ? html`<ul class="list-plain">${b.invoices.map((i) => html`<li><a class="li-link" href="${i.link}"><span class="grow"><b>${i.invoice_number || 'Draft'}</b><br><span class="muted small">${i.kind}</span></span><b>${money(i.amount)}</b></a></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada invoice.</p>`}
      <p class="muted small" style="padding:10px 18px;margin:0;border-top:1px solid var(--border)">Invoice dibuat sebagai draft di Sales untuk direview lalu diposting. Membatalkan draft atau membuat credit note mengembalikan jam/milestone menjadi belum ditagih.</p></div></div></div>`);
  const taxSel = () => html`<div class="field"><label>Pajak</label><select class="input" name="tax_id"><option value="">Tanpa pajak</option>${b.taxes.map((t) => html`<option value="${t.id}" ${t.is_default ? raw('selected') : ''}>${t.name}</option>`)}</select></div>`;
  const done = (r) => { toast('Invoice draft dibuat di Sales'); navigate(r.data.link); };
  $('[data-inv-time]', body)?.addEventListener('click', () => {
    const md = openModal({ title: 'Invoice dari timesheet', body: html`<div class="form-grid"><div class="field"><label>Tagih jam sampai</label><input class="input" type="date" name="date_to" value="${today()}"></div>
      <div class="field"><label>Rincian baris per</label><select class="input" name="group_by"><option value="task">Tugas</option><option value="user">Personel</option><option value="project">Satu baris proyek</option></select></div>${taxSel()}</div><div class="callout red hidden" data-err style="margin-top:10px"></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Buat invoice draft</button>` });
    $('[data-ok]', md.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { const v = (n) => $(`[name=${n}]`, md.el).value; const r = await api(`/api/projects/projects/${p.id}/invoice`, { method: 'POST', body: { mode: 'timesheet', date_to: v('date_to'), group_by: v('group_by'), tax_id: v('tax_id') || null } }); md.close(); done(r); } catch (err) { errBox(md.el, err); } }));
  });
  $('[data-inv-ms]', body)?.addEventListener('click', () => {
    const ids = $$('[data-ms]:checked', body).map((x) => x.dataset.ms); if (!ids.length) { toast('Pilih milestone.', 'error'); return; }
    const md = openModal({ title: `Tagih ${ids.length} milestone`, body: html`<div class="form-grid">${taxSel()}</div><div class="callout red hidden" data-err style="margin-top:10px"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Buat invoice draft</button>` });
    $('[data-ok]', md.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { const r = await api(`/api/projects/projects/${p.id}/invoice`, { method: 'POST', body: { mode: 'milestone', milestone_ids: ids, tax_id: $('[name=tax_id]', md.el).value || null } }); md.close(); done(r); } catch (err) { errBox(md.el, err); } }));
  });
}

// ------------------------------------------------------------------- rates
export async function rates(el) {
  if (!isPmo()) { render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Tarif Personel' }), title: 'Tarif Personel' })}<div class="card">${emptyState({ icon: 'lock', title: 'Hanya untuk PMO', text: 'Tarif biaya dan tagih per jam hanya dapat dilihat oleh administrator atau pemegang izin approve Projects.' })}</div></div>`); return; }
  const r = await api('/api/projects/rates');
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Tarif Personel' }), title: 'Tarif Personel', description: 'Biaya per jam (internal) dan tarif tagih default per orang. Tarif dicatat pada timesheet saat disetujui.' })}
    <div class="callout" style="margin-bottom:12px">${icon('info', 'sm')} Urutan tarif tagih: tarif khusus anggota di proyek → tarif default proyek → tarif personel di halaman ini.</div>
    <div class="card"><div class="table-wrap"><table class="data"><thead><tr><th>Personel</th><th class="num">Biaya / jam</th><th class="num">Tarif tagih / jam</th><th></th></tr></thead><tbody>
      ${r.data.map((u) => html`<tr data-u="${u.user_id}"><td><b>${u.full_name}</b><div class="secondary-text">${u.email}</div></td><td class="num"><input class="input sm num" type="number" min="0" name="cost_rate" value="${Number(u.cost_rate) || ''}" style="width:140px"></td><td class="num"><input class="input sm num" type="number" min="0" name="bill_rate" value="${Number(u.bill_rate) || ''}" style="width:140px"></td><td><button class="btn sm" data-save>Simpan</button></td></tr>`)}</tbody></table></div></div></div>`);
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-save]'); if (!b) return; const tr = b.closest('tr');
    busy(b, async () => { try { await api(`/api/projects/rates/${tr.dataset.u}`, { method: 'PUT', body: { cost_rate: $('[name=cost_rate]', tr).value || 0, bill_rate: $('[name=bill_rate]', tr).value || 0 } }); toast('Tarif disimpan'); } catch (err) { toastError(err); } }); });
}

export function routes(route, guard) {
  route('/projects', guard(M, overview));
  route('/projects/list', guard(M, list));
  route('/projects/new', guard(M, newProject, 'create'));
  route('/projects/my-tasks', guard(M, myTasks));
  route('/projects/timesheets', guard(M, timesheet));
  route('/projects/timesheets/quick', guard(M, quick));
  route('/projects/timesheets/approvals', guard(M, approvals));
  route('/projects/timesheets/analysis', guard(M, analysis));
  route('/projects/config/rates', guard(M, rates));
  route('/projects/tasks/:id', guard(M, (el, p) => task(el, p.id)));
  route('/projects/:id', guard(M, (el, p) => project(el, p.id)));
  route('/projects/:id/edit', guard(M, (el, p) => editProject(el, p.id)));
}
