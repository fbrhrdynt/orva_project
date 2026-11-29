// Service / Helpdesk views: overview, ticket queue, new ticket, ticket
// workspace (conversation, SLA, assignment, time, resolution) and settings.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openModal, confirmDialog, busy, navigate, query, setQuery, $, $$, today, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, formFields, collect, validate, bindLookups, lookupFetcher, timeline, barList, emptyState, errorState, loadingBlock } from '../components.js';
import { registerNav, can } from '../shell.js';

const M = 'service';
const crumbs = (...rest) => [{ label: 'Service', href: '/service' }, ...rest];
const STATUS = { new: ['Baru', 'blue'], open: ['Dikerjakan', 'teal'], pending: ['Menunggu pelanggan', 'amber'], resolved: ['Selesai', 'green'], closed: ['Ditutup', ''], cancelled: ['Dibatalkan', 'red'] };
const PRIORITY = { low: ['Rendah', ''], normal: ['Normal', 'blue'], high: ['Tinggi', 'amber'], urgent: ['Mendesak', 'red'] };
const CHANNEL = { phone: 'Telepon', email: 'Email', whatsapp: 'WhatsApp', web: 'Web', walk_in: 'Datang langsung', internal: 'Internal' };
const OPEN = ['new', 'open', 'pending'];
const errBox = (root, err) => { const b = $('[data-err]', root); if (!b) { toastError(err); return; } b.textContent = err.message; b.classList.remove('hidden'); };

/** Remaining time until a due date, e.g. "2j 15m lagi" / "lewat 3j". */
function dueLabel(due, done = null) {
  if (done) return html`<span class="muted">tercapai ${fmt.datetime(done)}</span>`;
  const ms = new Date(due) - Date.now(); const abs = Math.abs(ms);
  const h = Math.floor(abs / 3600000); const m = Math.floor((abs % 3600000) / 60000);
  const t = h >= 48 ? `${Math.floor(h / 24)} hari` : `${h}j ${m}m`;
  return ms < 0 ? html`<b style="color:var(--red)">lewat ${t}</b>` : html`<span style="color:${ms < 3600000 ? 'var(--amber)' : 'var(--text)'}">${t} lagi</span>`;
}

registerNav(M, [
  { items: [{ label: 'Overview', href: '/service', icon: 'home', match: /^\/service\/?$/ }] },
  { label: 'Tiket', items: [
    { label: 'Antrian tiket', href: '/service/tickets', icon: 'lifebuoy', match: /^\/service\/tickets(\/[0-9a-f-]{36})?$/ },
    { label: 'Tiket baru', href: '/service/tickets/new', icon: 'plus' },
  ] },
  { label: 'Konfigurasi', items: [{ label: 'SLA & Kategori', href: '/service/settings', icon: 'settings' }] },
]);

// ---------------------------------------------------------------- overview
export async function overview(el) {
  el = freshView(el);
  const days = Number(query().days) || 30;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Service Overview', description: `Kinerja helpdesk ${days} hari terakhir.`,
    actions: html`<div class="btn-group">${[7, 30, 90].map((d) => html`<button class="btn sm ${d === days ? 'on' : ''}" data-days="${d}">${d} hari</button>`)}</div>${can(M, 'create') ? html`<a class="btn primary" href="/service/tickets/new">${icon('plus', 'sm')} Tiket baru</a>` : ''}` })}<div data-body>${loadingBlock()}</div></div>`);
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-days]'); if (b) { setQuery({ days: b.dataset.days }); overview(el); } });
  let o;
  try { o = (await api(`/api/service/overview?days=${days}`)).data; } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Tiket terbuka', value: fmt.number(o.open), hint: `${o.new} baru · ${o.pending} menunggu pelanggan`, link: '/service/tickets', icon: 'lifebuoy' })}
      ${kpiCard({ label: 'Melewati SLA', value: fmt.number(o.overdue), hint: `${o.unassigned} belum ditugaskan`, tone: Number(o.overdue) ? 'warning' : '', link: '/service/tickets?view=overdue', icon: 'clock' })}
      ${kpiCard({ label: 'Selesai sesuai SLA', value: o.sla_rate === null ? '—' : `${o.sla_rate}%`, hint: `${o.resolved_period} diselesaikan · ${o.created_period} masuk`, icon: 'checkCircle' })}
      ${kpiCard({ label: 'Kepuasan pelanggan', value: o.satisfaction === null ? '—' : `${fmt.number(o.satisfaction, 1)} / 5`, hint: `Respons rata-rata ${o.avg_response_h === null ? '—' : fmt.number(o.avg_response_h, 1) + ' jam'} · selesai ${o.avg_resolution_h === null ? '—' : fmt.number(o.avg_resolution_h, 1) + ' jam'}`, icon: 'star' })}
    </div>
    <div class="grid g-main"><div class="card"><div class="card-head"><h3>Beban kerja agen</h3></div>${o.by_agent.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Agen</th><th class="num">Terbuka</th><th class="num">Diselesaikan</th><th class="num">Jam penanganan</th></tr></thead><tbody>
        ${o.by_agent.map((a) => html`<tr><td>${a.label}</td><td class="num">${a.open}</td><td class="num">${a.resolved}</td><td class="num">${fmt.number(a.hours, 1)}</td></tr>`)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada tiket.</p>`}</div>
      <div class="stack"><div class="card"><div class="card-head"><h3>Per kategori</h3></div><div class="card-body">${o.by_category.length ? barList(o.by_category.map((x) => ({ label: x.label, value: Number(x.n) }))) : html`<p class="muted small" style="margin:0">—</p>`}</div></div>
        <div class="card"><div class="card-head"><h3>Per kanal</h3></div><div class="card-body">${o.by_channel.length ? barList(o.by_channel.map((x) => ({ label: CHANNEL[x.label] || x.label, value: Number(x.n) })), { color: 'var(--indigo)' }) : html`<p class="muted small" style="margin:0">—</p>`}</div></div></div></div>`);
}

// ------------------------------------------------------------------- queue
export function tickets(el) {
  const view = query().view || 'open';
  const views = [['mine', 'Tiket saya'], ['unassigned', 'Belum ditugaskan'], ['open', 'Semua terbuka'], ['overdue', 'Melewati SLA'], ['done', 'Selesai']];
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Antrian tiket' }), title: 'Antrian Tiket',
    actions: html`<div class="btn-group">${views.map(([k, l]) => html`<a class="btn sm ${view === k ? 'on' : ''}" href="/service/tickets?view=${k}">${l}</a>`)}</div>${can(M, 'create') ? html`<a class="btn primary" href="/service/tickets/new">${icon('plus', 'sm')} Tiket baru</a>` : ''}` })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, subjek, pelanggan…',
    filters: [{ key: 'priority', label: 'Prioritas', options: Object.entries(PRIORITY).map(([value, [label]]) => ({ value, label })) }],
    columns: [
      { label: 'Tiket', render: (t) => html`<span class="primary-text">${t.subject}</span><div class="secondary-text">${t.number} · ${t.customer_name || t.contact_name} · ${CHANNEL[t.channel]}</div>` },
      { label: 'Prioritas', render: (t) => badge(...PRIORITY[t.priority]) },
      { label: 'Status', render: (t) => badge(...STATUS[t.status]) },
      { label: 'Agen', render: (t) => t.assignee_name || html`<span class="muted">—</span>` },
      { label: 'SLA', render: (t) => (OPEN.includes(t.status) ? html`<span class="small nowrap">${t.response_overdue ? html`<b style="color:var(--red)">respons terlambat</b>` : dueLabel(t.resolution_due)}</span>` : html`<span class="small">${t.resolution_breached ? badge('lewat SLA', 'red') : badge('sesuai SLA', 'green')}</span>`) },
      { label: 'Dibuat', render: (t) => html`<span class="small nowrap">${fmt.ago(t.created_at)}</span>` },
    ],
    fetch: (p, signal) => api('/api/service/tickets' + qs({ ...p, view }), { signal }),
    rowLink: (t) => `/service/tickets/${t.id}`,
    empty: { icon: 'lifebuoy', title: view === 'mine' ? 'Tidak ada tiket untuk Anda' : 'Tidak ada tiket', text: 'Catat keluhan pelanggan dari telepon, WhatsApp, email atau kunjungan.' },
  });
}

// --------------------------------------------------------------- new form
export async function newTicket(el) {
  render(el, html`<div class="page narrow">${loadingBlock()}</div>`);
  const st = (await api('/api/service/settings')).data;
  const fields = [
    { name: 'subject', label: 'Subjek', required: true, max: 250, full: true },
    { name: 'customer_id', label: 'Customer (CRM)', type: 'lookup', labelKey: 'customer_name', lookup: { fetch: lookupFetcher('/api/service/customers', (c) => ({ id: c.id, label: c.name, hint: [c.email, c.phone].filter(Boolean).join(' · ') })) }, help: 'Kosongkan bila pelapor belum terdaftar sebagai customer.' },
    { name: 'contact_name', label: 'Nama pelapor', max: 160 }, { name: 'contact_phone', label: 'Telepon / WhatsApp', max: 40 }, { name: 'contact_email', label: 'Email', type: 'email', max: 254 },
    { name: 'channel', label: 'Kanal', type: 'select', required: true, options: Object.entries(CHANNEL).map(([value, label]) => ({ value, label })) },
    { name: 'category_id', label: 'Kategori', type: 'select', options: st.categories.filter((c) => c.active).map((c) => ({ value: c.id, label: c.name })) },
    { name: 'priority', label: 'Prioritas', type: 'select', required: true, options: Object.entries(PRIORITY).map(([value, [label]]) => ({ value, label: `${label} · respons ${st.sla[value].response} j, selesai ${st.sla[value].resolution} j` })) },
    { name: 'assignee_id', label: 'Agen', type: 'select', options: st.agents.map((a) => ({ value: a.id, label: a.full_name })) },
    { name: 'description', label: 'Deskripsi keluhan', type: 'textarea', rows: 5 },
  ];
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Tiket baru' }), title: 'Tiket baru', actions: html`<a class="btn" href="/service/tickets">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Buat tiket</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div><div class="card"><div class="card-body" data-form>${formFields(fields, { channel: 'phone', priority: 'normal' })}</div></div></div>`);
  bindLookups($('[data-form]', el), fields);
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const f = $('[data-form]', el); const v = collect(f, fields); if (!validate(f, fields, v)) return;
    for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
    try { const r = await api('/api/service/tickets', { method: 'POST', body: v }); toast(`Tiket ${r.data.number} dibuat`); navigate(`/service/tickets/${r.data.id}`, { replace: true }); } catch (err) { errBox(el, err); }
  }));
}

// ------------------------------------------------------------ workspace
export async function ticket(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let t; let st;
  try { [t, st] = await Promise.all([api(`/api/service/tickets/${id}`).then((r) => r.data), api('/api/service/settings').then((r) => r.data)]); } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const open = OPEN.includes(t.status); const upd = t.can_update;
  const A = [];
  if (open && upd) A.push(html`<button class="btn primary" data-resolve>${icon('check', 'sm')} Selesaikan</button>`);
  if (t.status === 'resolved' && upd) A.push(html`<button class="btn" data-a="reopen">Buka kembali</button><button class="btn primary" data-close-t>${icon('check', 'sm')} Tutup tiket</button>`);
  if (open && t.can_supervise) A.push(html`<button class="btn ghost" data-a="cancel">Batalkan</button>`);
  const KIND = { reply: ['Balasan ke pelanggan', 'var(--blue-50)', 'var(--blue)'], customer: ['Pesan pelanggan', 'var(--surface-2)', 'var(--muted)'], note: ['Catatan internal', 'var(--amber-bg)', 'var(--amber)'], system: ['Email otomatis', 'var(--surface-2)', 'var(--border)'] };
  const EMAIL = { queued: ['Email antri', 'blue'], sending: ['Mengirim email', 'blue'], retry: ['Email dicoba ulang', 'amber'], sent: ['Email terkirim', 'green'], failed: ['Email gagal', 'red'], unknown: ['Email', ''] };
  const emailBadge = (m) => (m.email_id ? html` ${badge(...EMAIL[m.email_status || 'unknown'])}${m.email_to ? html` <span class="muted">ke ${m.email_to}</span>` : ''}${m.email_error && m.email_status !== 'sent' ? html`<div class="small" style="color:var(--red)">${m.email_error}</div>` : ''}` : '');
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Antrian tiket', href: '/service/tickets' }, { label: t.number }), title: t.subject,
    description: html`${t.number} · ${t.customer_name || t.contact_name} · ${CHANNEL[t.channel]} · dibuat ${fmt.datetime(t.created_at)}`, actions: html`${badge(...STATUS[t.status])}${A}` })}
    ${t.status === 'resolved' || t.status === 'closed' ? html`<div class="callout green" style="margin-bottom:14px">${icon('checkCircle', 'sm')} <b>Penyelesaian:</b> ${t.resolution_note}${t.satisfaction ? html` · kepuasan ${'★'.repeat(t.satisfaction)}${'☆'.repeat(5 - t.satisfaction)}` : ''}</div>` : ''}
    ${t.status === 'cancelled' ? html`<div class="callout red" style="margin-bottom:14px">Dibatalkan: ${t.status_reason}</div>` : ''}
    <div class="grid g-main"><div class="stack">
      <div class="card"><div class="card-head"><h3>Percakapan</h3></div><div class="card-body">
        ${t.description ? html`<div style="padding:10px 12px;border-radius:10px;background:var(--surface-2);margin-bottom:12px"><div class="small muted" style="margin-bottom:4px">Keluhan awal · ${t.contact_name || t.customer_name}</div><div style="white-space:pre-wrap">${t.description}</div></div>` : ''}
        ${t.messages.map((m) => html`<div style="padding:10px 12px;border-radius:10px;background:${KIND[m.kind][1]};border-left:3px solid ${KIND[m.kind][2]};margin-bottom:10px">
          <div class="small" style="margin-bottom:4px"><b>${m.kind === 'customer' ? (t.contact_name || t.customer_name || 'Pelanggan') : m.kind === 'system' ? 'ORVA' : m.author_name}</b> <span class="muted">· ${KIND[m.kind][0]} · ${fmt.datetime(m.created_at)}</span>${emailBadge(m)}</div><div style="white-space:pre-wrap">${m.body}</div></div>`)}
        ${!['closed', 'cancelled'].includes(t.status) && upd ? html`<div style="margin-top:12px"><div class="btn-group" style="margin-bottom:8px">${[['reply', 'Balas pelanggan'], ['customer', 'Catat pesan pelanggan'], ['note', 'Catatan internal']].map(([k, l], i) => html`<button class="btn sm ${i === 0 ? 'on' : ''}" data-kind="${k}">${l}</button>`)}</div>
          <textarea class="input" rows="3" data-body placeholder="Tulis balasan…"></textarea>
          <div class="row" style="justify-content:space-between;margin-top:8px;flex-wrap:wrap"><span class="row" data-reply-opts style="flex-wrap:wrap"><label class="row small" ${t.email_ready ? '' : raw('title="' + t.email_reason + '"')}><input type="checkbox" data-email ${t.email_ready ? raw('checked') : raw('disabled')}> Kirim email${t.contact_email ? ` ke ${t.contact_email}` : ''}</label><label class="row small"><input type="checkbox" data-wait> Tunggu tanggapan pelanggan</label></span><button class="btn primary" data-send>${icon('send', 'sm')} Kirim</button></div>
          <p class="muted small" style="margin:6px 0 0" data-reply-hint>${t.email_ready ? 'Balasan dikirim ke email pelanggan melalui SMTP organisasi dan dicatat di tiket.' : `Email tidak aktif: ${t.email_reason} Balasan hanya dicatat; sampaikan lewat telepon/WhatsApp.`}</p></div>` : ''}</div></div>
      <div class="card"><div class="card-head"><div><h3>Jam penanganan</h3><p>${fmt.number(t.hours, 2)} jam${st.service_project_id ? ' · otomatis masuk timesheet Projects' : ''}</p></div>${upd && t.status !== 'cancelled' ? html`<button class="btn sm" data-time>${icon('clock', 'sm')} Catat jam</button>` : ''}</div>
        ${t.time.length ? html`<div class="table-wrap"><table class="data"><tbody>${t.time.map((x) => html`<tr><td class="nowrap">${fmt.date(x.work_date)}</td><td>${x.user_name}<div class="secondary-text">${x.description}</div></td><td>${x.timesheet_id ? badge('timesheet', 'green') : ''}</td><td class="num">${fmt.number(x.hours, 2)} j</td></tr>`)}</tbody></table></div>` : ''}</div>
    </div><div class="stack">
      <div class="card"><div class="card-body"><dl class="kv">
        <dt>Prioritas</dt><dd>${open && upd ? html`<select class="input sm" data-priority style="width:auto">${Object.entries(PRIORITY).map(([k, [l]]) => html`<option value="${k}" ${k === t.priority ? raw('selected') : ''}>${l}</option>`)}</select>` : badge(...PRIORITY[t.priority])}</dd>
        <dt>Agen</dt><dd>${open && upd ? html`<select class="input sm" data-assignee style="width:auto"><option value="">— Belum ditugaskan —</option>${st.agents.map((a) => html`<option value="${a.id}" ${a.id === t.assignee_id ? raw('selected') : ''}>${a.full_name}</option>`)}</select>` : t.assignee_name || '—'}</dd>
        <dt>Kategori</dt><dd>${t.category_name || '—'}</dd>
        <dt>Respons</dt><dd>${dueLabel(t.response_due, t.first_response_at)}${t.response_breached ? html` ${badge('terlambat', 'red')}` : ''}</dd>
        <dt>Penyelesaian</dt><dd>${t.resolved_at ? html`${dueLabel(t.resolution_due, t.resolved_at)}${t.resolution_breached ? html` ${badge('terlambat', 'red')}` : ''}` : OPEN.includes(t.status) ? dueLabel(t.resolution_due) : '—'}</dd>
        <dt>Target</dt><dd class="small">${fmt.datetime(t.resolution_due)}</dd></dl></div></div>
      <div class="card"><div class="card-head"><h3>Pelanggan</h3></div><div class="card-body"><dl class="kv"><dt>Customer</dt><dd>${t.customer_id ? html`<a href="/crm/customers/${t.customer_id}">${t.customer_name}</a>` : t.customer_name || '—'}</dd><dt>Pelapor</dt><dd>${t.contact_name || '—'}</dd><dt>Telepon</dt><dd>${t.contact_phone || '—'}</dd><dt>Email</dt><dd>${t.contact_email || '—'}</dd></dl>
        ${t.customer_history.length ? html`<div class="section-title" style="margin-top:12px">Tiket lain pelanggan ini</div><ul class="list-plain small">${t.customer_history.map((h) => html`<li><a class="li-link" href="/service/tickets/${h.id}"><span class="grow">${h.number} · ${h.subject}</span>${badge(...STATUS[h.status])}</a></li>`)}</ul>` : ''}</div></div>
      <div class="card"><div class="card-head"><h3>Riwayat</h3></div><div class="card-body">${timeline(t.events)}</div></div>
    </div></div></div>`);
  const reload = () => ticket(el, id);
  const act = async (action, body = {}, msg = 'Disimpan') => { try { await api(`/api/service/tickets/${id}/actions/${action}`, { method: 'POST', body }); toast(msg); reload(); } catch (err) { toastError(err); } };
  let kind = 'reply';
  $$('[data-kind]', el).forEach((b) => b.addEventListener('click', () => { kind = b.dataset.kind; $$('[data-kind]', el).forEach((x) => x.classList.toggle('on', x === b)); $('[data-reply-opts]', el).classList.toggle('hidden', kind !== 'reply'); $('[data-reply-hint]', el).classList.toggle('hidden', kind !== 'reply'); $('[data-body]', el).placeholder = { reply: 'Tulis balasan…', customer: 'Salin pesan dari pelanggan…', note: 'Catatan untuk tim (tidak untuk pelanggan)…' }[kind]; }));
  $('[data-send]', el)?.addEventListener('click', (e) => { const body = $('[data-body]', el).value.trim(); if (!body) return; busy(e.currentTarget, () => act(kind, { body, wait_customer: $('[data-wait]', el)?.checked, send_email: kind === 'reply' ? !!$('[data-email]', el)?.checked : undefined }, { reply: $('[data-email]', el)?.checked ? 'Balasan dikirim ke email pelanggan' : 'Balasan dicatat', customer: 'Pesan pelanggan dicatat', note: 'Catatan ditambahkan' }[kind])); });
  $('[data-priority]', el)?.addEventListener('change', (e) => act('priority', { priority: e.target.value }, 'Prioritas & target SLA diperbarui'));
  $('[data-assignee]', el)?.addEventListener('change', (e) => act('assign', { assignee_id: e.target.value || null }, 'Agen diperbarui'));
  $$('[data-a]', el).forEach((b) => b.addEventListener('click', async () => {
    const a = b.dataset.a;
    const ok = await confirmDialog({ title: a === 'cancel' ? 'Batalkan tiket?' : 'Buka kembali tiket?', message: a === 'cancel' ? 'Tiket dibatalkan (mis. duplikat atau salah input).' : 'Tiket kembali ke antrian kerja.', reason: true, danger: a === 'cancel', confirmLabel: a === 'cancel' ? 'Batalkan' : 'Buka kembali' });
    if (ok) act(a, { reason: ok.reason }, a === 'cancel' ? 'Tiket dibatalkan' : 'Tiket dibuka kembali');
  }));
  $('[data-resolve]', el)?.addEventListener('click', () => {
    const m = openModal({ title: `Selesaikan ${t.number}`, body: html`<div class="field"><label>Catatan penyelesaian<span class="req">*</span></label><textarea class="input" name="note" rows="4" placeholder="Apa yang dilakukan untuk menyelesaikan keluhan?"></textarea></div><div class="callout red hidden" data-err style="margin-top:10px"></div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Selesaikan</button>` });
    $('[data-ok]', m.el).addEventListener('click', async () => { try { await api(`/api/service/tickets/${id}/actions/resolve`, { method: 'POST', body: { resolution_note: $('[name=note]', m.el).value } }); m.close(); toast('Tiket diselesaikan'); reload(); } catch (err) { errBox(m.el, err); } });
  });
  $('[data-close-t]', el)?.addEventListener('click', () => {
    const m = openModal({ title: `Tutup ${t.number}`, body: html`<p style="margin-top:0">Kepuasan pelanggan (opsional, mis. dari konfirmasi via telepon/WhatsApp):</p><div class="row" data-stars>${[1, 2, 3, 4, 5].map((n) => html`<button class="btn sm" data-star="${n}">${n} ★</button>`)}</div>`,
      footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Tutup tiket</button>` });
    let sat = null;
    $$('[data-star]', m.el).forEach((b) => b.addEventListener('click', () => { sat = Number(b.dataset.star); $$('[data-star]', m.el).forEach((x) => x.classList.toggle('on', Number(x.dataset.star) <= sat)); }));
    $('[data-ok]', m.el).addEventListener('click', async () => { try { await api(`/api/service/tickets/${id}/actions/close`, { method: 'POST', body: { satisfaction: sat } }); m.close(); toast('Tiket ditutup'); reload(); } catch (err) { toastError(err); } });
  });
  $('[data-time]', el)?.addEventListener('click', () => {
    const m = openModal({ title: 'Catat jam penanganan', body: html`<div class="form-grid"><div class="field"><label>Tanggal</label><input class="input" type="date" name="work_date" value="${today()}" max="${today()}"></div><div class="field"><label>Jam</label><input class="input num" type="number" name="hours" min="0.25" max="24" step="0.25" value="0.5"></div>
      <div class="field full"><label>Keterangan</label><input class="input" name="description" maxlength="500" placeholder="mis. Investigasi & koordinasi gudang"></div></div>
      <p class="muted small">${st.service_project_id ? 'Jam juga ditambahkan ke timesheet Anda di proyek layanan (draft).' : 'Proyek layanan belum diatur di SLA & Kategori, jam hanya tercatat di tiket.'}</p><div class="callout red hidden" data-err></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const v = (n) => $(`[name=${n}]`, m.el).value;
      try { const r = await api(`/api/service/tickets/${id}/time`, { method: 'POST', body: { work_date: v('work_date'), hours: Number(v('hours')), description: v('description') } }); m.close(); toast(r.data.warning || (r.data.timesheet ? 'Jam dicatat & masuk timesheet' : 'Jam dicatat'), r.data.warning ? 'error' : 'success'); reload(); } catch (err) { errBox(m.el, err); } }));
  });
}

// ---------------------------------------------------------------- settings
export async function settings(el) {
  el = freshView(el);
  render(el, html`<div class="page narrow">${loadingBlock()}</div>`);
  const st = (await api('/api/service/settings')).data;
  const edit = st.can_edit;
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'SLA & Kategori' }), title: 'SLA & Kategori', description: edit ? 'Target waktu layanan per prioritas (jam kalender sejak tiket dibuat) dan proyek untuk jam penanganan.' : 'Hanya supervisor (izin approve Service) yang dapat mengubah.',
    actions: edit ? html`<button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` : '' })}
    <div class="card" style="margin-bottom:16px"><div class="card-head"><h3>Target SLA</h3></div><div class="table-wrap"><table class="data"><thead><tr><th>Prioritas</th><th class="num">Respons pertama (jam)</th><th class="num">Penyelesaian (jam)</th></tr></thead><tbody>
      ${Object.entries(PRIORITY).map(([k, [l, tone]]) => html`<tr><td>${badge(l, tone)}</td><td class="num"><input class="input sm num" type="number" min="0.25" step="0.25" data-sla="${k}.response" value="${st.sla[k].response}" style="width:110px" ${edit ? '' : raw('disabled')}></td><td class="num"><input class="input sm num" type="number" min="0.25" step="0.25" data-sla="${k}.resolution" value="${st.sla[k].resolution}" style="width:110px" ${edit ? '' : raw('disabled')}></td></tr>`)}</tbody></table></div></div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><div><h3>Timesheet</h3><p>Jam penanganan tiket ditambahkan ke timesheet agen di proyek ini (mis. proyek internal "Customer Support" yang terbuka untuk semua karyawan).</p></div></div><div class="card-body">
      <select class="input" data-project ${edit ? '' : raw('disabled')}><option value="">— Tidak dikirim ke timesheet —</option>${st.projects.map((p) => html`<option value="${p.id}" ${p.id === st.service_project_id ? raw('selected') : ''}>${p.code} · ${p.name}</option>`)}</select></div></div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><div><h3>Email pelanggan</h3><p>Dikirim melalui server SMTP organisasi di Settings Center.</p></div>${st.smtp_ready ? badge('SMTP siap', 'green') : badge('SMTP belum diatur', 'amber')}</div><div class="card-body">
      ${st.smtp_ready ? '' : html`<div class="callout amber" style="margin-bottom:12px">${icon('info', 'sm')} Tambahkan server SMTP (host, port, enkripsi, user, password & alamat pengirim) untuk organisasi ini di Settings Center → SMTP. Selama belum ada, balasan hanya dicatat di tiket.</div>`}
      <div class="form-grid"><label class="row small field full"><input type="checkbox" data-em="enabled" ${st.email.enabled ? raw('checked') : ''} ${edit ? '' : raw('disabled')}> Kirim balasan tiket ke email pelanggan</label>
      <label class="row small field full"><input type="checkbox" data-em="send_ack" ${st.email.send_ack ? raw('checked') : ''} ${edit ? '' : raw('disabled')}> Kirim email konfirmasi saat tiket dibuat</label>
      <label class="row small field full"><input type="checkbox" data-em="send_resolved" ${st.email.send_resolved ? raw('checked') : ''} ${edit ? '' : raw('disabled')}> Kirim email saat tiket diselesaikan</label>
      <div class="field full"><label>Alamat balasan (Reply-To)</label><input class="input" data-em-text="reply_to" value="${st.email.reply_to}" placeholder="support@perusahaan.co.id" ${edit ? '' : raw('disabled')}><span class="help">Kotak masuk tim support; balasan pelanggan masuk ke sana.</span></div>
      <div class="field full"><label>Tanda tangan email</label><textarea class="input" rows="3" data-em-text="signature" placeholder="Tim Customer Support&#10;PT Contoh · 021-555-0123" ${edit ? '' : raw('disabled')}>${st.email.signature}</textarea><span class="help">Kosongkan untuk memakai nama agen dan nama perusahaan.</span></div></div></div></div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><div><h3>Email masuk (kotak masuk support)</h3><p>ORVA membaca kotak masuk ini lewat IMAP setiap menit: balasan pelanggan masuk ke tiketnya, email baru menjadi tiket.</p></div>${st.inbound.enabled ? badge('Aktif', 'green') : badge('Nonaktif')}</div><div class="card-body">
      ${st.inbound.status ? html`<div class="callout ${st.inbound.status.last_error ? 'amber' : ''}" style="margin-bottom:12px">${icon('mail', 'sm')}<div>Terakhir dicek ${fmt.datetime(st.inbound.status.last_checked_at)}${st.inbound.status.last_error ? html` · <b style="color:var(--red)">${st.inbound.status.last_error}</b>` : ''}<br><span class="small muted">Total diimpor: ${st.inbound.status.tickets_created} tiket baru, ${st.inbound.status.replies_added} balasan</span></div></div>` : ''}
      <div class="form-grid"><label class="row small field full"><input type="checkbox" data-in="enabled" ${st.inbound.enabled ? raw('checked') : ''} ${edit ? '' : raw('disabled')}> Aktifkan email masuk</label>
      <div class="field"><label>Host IMAP</label><input class="input" data-in-text="host" value="${st.inbound.host}" placeholder="imap.gmail.com" ${edit ? '' : raw('disabled')}></div>
      <div class="field"><label>Port & keamanan</label><div class="row"><input class="input num" type="number" data-in-text="port" value="${st.inbound.port}" style="width:100px" ${edit ? '' : raw('disabled')}><select class="input" data-in-text="encryption" ${edit ? '' : raw('disabled')}><option value="ssl" ${st.inbound.encryption === 'ssl' ? raw('selected') : ''}>SSL/TLS (993)</option><option value="none" ${st.inbound.encryption === 'none' ? raw('selected') : ''}>Tanpa enkripsi (143)</option></select></div></div>
      <div class="field"><label>User / email</label><input class="input" data-in-text="username" value="${st.inbound.username}" placeholder="support@perusahaan.co.id" ${edit ? '' : raw('disabled')}></div>
      <div class="field"><label>Password${st.inbound.has_password ? ' (tersimpan)' : ''}</label><input class="input" type="password" data-in-text="password" placeholder="${st.inbound.has_password ? 'Kosongkan bila tidak diganti' : 'App password'}" autocomplete="new-password" ${edit ? '' : raw('disabled')}></div>
      <div class="field"><label>Folder</label><input class="input" data-in-text="mailbox" value="${st.inbound.mailbox}" ${edit ? '' : raw('disabled')}></div>
      <label class="row small field"><input type="checkbox" data-in="create_tickets" ${st.inbound.create_tickets ? raw('checked') : ''} ${edit ? '' : raw('disabled')}> Email baru (tanpa nomor tiket) membuat tiket</label></div>
      <p class="muted small" style="margin:8px 0 0">Gunakan app password (Gmail/Microsoft 365). Password disimpan terenkripsi dan tidak pernah ditampilkan. Email dari alamat ORVA sendiri dan auto-reply diabaikan.</p>
      ${edit ? html`<button class="btn sm" data-check style="margin-top:10px">${icon('refresh', 'sm')} Cek kotak masuk sekarang</button>` : ''}</div></div>
    <div class="card"><div class="card-head"><h3>Kategori tiket</h3>${edit ? html`<button class="btn sm" data-cat-new>${icon('plus', 'sm')} Kategori</button>` : ''}</div><div class="card-body flush"><ul class="list-plain">${st.categories.map((c) => html`<li style="${c.active ? '' : 'opacity:.55'}"><span class="grow">${c.name}</span>${edit ? html`<button class="btn sm ghost" data-cat="${c.id}" data-name="${c.name}" data-active="${c.active}">${c.active ? 'Nonaktifkan' : 'Aktifkan'}</button>` : ''}</li>`)}</ul></div></div></div>`);
  if (!edit) return;
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const sla = {}; $$('[data-sla]', el).forEach((i) => { const [p, f] = i.dataset.sla.split('.'); (sla[p] ||= {})[f] = Number(i.value); });
    const email = {}; $$('[data-em]', el).forEach((i) => { email[i.dataset.em] = i.checked; }); $$('[data-em-text]', el).forEach((i) => { email[i.dataset.emText] = i.value.trim(); });
    const inbound = {}; $$('[data-in]', el).forEach((i) => { inbound[i.dataset.in] = i.checked; }); $$('[data-in-text]', el).forEach((i) => { if (i.value.trim() || i.dataset.inText !== 'password') inbound[i.dataset.inText] = i.value.trim(); });
    try { await api('/api/service/settings', { method: 'PUT', body: { sla, service_project_id: $('[data-project]', el).value || null, email, inbound } }); setTimeout(() => settings(el), 400); toast('Pengaturan Service disimpan'); } catch (err) { toastError(err); }
  }));
  el.addEventListener('click', async (e) => {
    const ck = e.target.closest('[data-check]');
    if (ck) { busy(ck, async () => { try { const r = (await api('/api/service/inbound/check', { method: 'POST', body: {} })).data; toast(r.errors.length ? `Gagal: ${r.errors[0]}` : `${r.fetched} email dibaca: ${r.ticket} tiket baru, ${r.reply} balasan, ${r.skipped} dilewati`, r.errors.length ? 'error' : 'success'); settings(el); } catch (err) { toastError(err); } }); return; }
    if (e.target.closest('[data-cat-new]')) {
      const m = openModal({ title: 'Kategori baru', body: html`<div class="field"><label>Nama</label><input class="input" name="name" maxlength="120"></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
      $('[data-ok]', m.el).addEventListener('click', async () => { try { await api('/api/service/categories', { method: 'POST', body: { name: $('[name=name]', m.el).value } }); m.close(); settings(el); } catch (err) { toastError(err); } });
    }
    const c = e.target.closest('[data-cat]');
    if (c) { try { await api(`/api/service/categories/${c.dataset.cat}`, { method: 'PUT', body: { name: c.dataset.name, active: c.dataset.active !== 'true' } }); settings(el); } catch (err) { toastError(err); } }
  });
}

export function routes(route, guard) {
  route('/service', guard(M, overview));
  route('/service/tickets', guard(M, tickets));
  route('/service/tickets/new', guard(M, newTicket, 'create'));
  route('/service/tickets/:id', guard(M, (el, p) => ticket(el, p.id)));
  route('/service/settings', guard(M, settings));
}
