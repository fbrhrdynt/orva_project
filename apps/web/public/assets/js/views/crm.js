// CRM views: overview, pipeline board, entity lists, record pages,
// configuration and reporting.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, openModal, confirmDialog, busy, navigate, query, $, $$, today, freshView } from '../core.js';
import {
  pageHeader, kpiCard, statusBadge, badge, DataTable, formFields, bindLookups, collect, validate, timeline, barList, columnChart,
  emptyState, errorState, loadingBlock, lookupFetcher,
} from '../components.js';
import { registerNav, can, canUse } from '../shell.js';

const M = 'crm';
const users = { fetch: lookupFetcher('/api/crm/options?kind=users', (r) => ({ id: r.id, label: r.label, hint: r.hint })) };
const opts = (kind) => ({ fetch: lookupFetcher(`/api/crm/options?kind=${kind}`, (r) => ({ id: r.id, label: r.label, hint: r.hint, probability: r.probability })) });
const enumOpts = (list) => list.map((v) => ({ value: v, label: v }));
const ACTIVE = { name: 'active', label: 'Aktif', type: 'select', options: enumOpts(['Yes', 'No']), required: true, default: 'Yes' };

// Entity UI definitions mirror the server contract (apps/module/mod-crm/api/entities.mjs).
export const ENTITIES = {
  leads: {
    label: 'Leads', one: 'Lead', icon: 'target', title: 'name',
    description: 'Prospek baru sebelum dikualifikasi menjadi customer dan opportunity.',
    fields: [
      { name: 'name', label: 'Nama kontak', required: true, placeholder: 'mis. Andi Pratama' },
      { name: 'company', label: 'Perusahaan', placeholder: 'mis. PT Samudra Energi' },
      { name: 'email', label: 'Email', type: 'email' }, { name: 'phone', label: 'Telepon', type: 'tel' },
      { name: 'source_id', label: 'Sumber lead', type: 'lookup', labelKey: 'source', lookup: opts('lead_sources') },
      { name: 'status', label: 'Status', type: 'select', options: enumOpts(['New', 'Contacted', 'Qualified', 'Unqualified', 'Lost']), required: true, default: 'New' },
      { name: 'expected_value', label: 'Perkiraan nilai', type: 'number', min: 0, money: true },
      { name: 'owner_id', label: 'Pemilik (PIC)', type: 'lookup', labelKey: 'owner', lookup: users },
      { name: 'notes', label: 'Catatan', type: 'textarea' },
    ],
    columns: [
      { label: 'Lead', sort: 'name', render: (r) => html`<span class="primary-text">${r.data.name}</span><div class="secondary-text">${r.data.company || r.data.email || ''}</div>` },
      { label: 'Sumber', render: (r) => r.data.source || '—' },
      { label: 'Status', sort: 'status', render: (r) => statusBadge(r.data.status) },
      { label: 'Perkiraan nilai', sort: 'expected_value', align: 'num', render: (r) => (r.data.expected_value ? fmt.compact(r.data.expected_value, 'IDR') : '—') },
      { label: 'PIC', sort: 'owner', render: (r) => r.data.owner || html`<span class="subtle">Belum ditugaskan</span>` },
      { label: 'Diperbarui', sort: 'updated_at', render: (r) => html`<span class="muted small">${fmt.ago(r.updated_at)}</span>` },
    ],
    filters: [{ key: 'status', label: 'Status', options: enumOpts(['New', 'Contacted', 'Qualified', 'Unqualified', 'Lost', 'Converted']) }],
  },
  opportunities: {
    label: 'Opportunities', one: 'Opportunity', icon: 'trophy', title: 'name',
    description: 'Peluang penjualan yang sedang berjalan di pipeline.',
    fields: [
      { name: 'name', label: 'Nama opportunity', required: true, full: true },
      { name: 'customer_id', label: 'Customer', type: 'lookup', labelKey: 'customer', required: true, lookup: opts('customers') },
      { name: 'contact_id', label: 'Kontak', type: 'lookup', labelKey: 'contact', lookup: opts('contacts') },
      { name: 'value', label: 'Nilai', type: 'number', min: 0, money: true },
      { name: 'stage_id', label: 'Stage', type: 'lookup', labelKey: 'stage', lookup: opts('pipeline_stages') },
      { name: 'probability', label: 'Probabilitas (%)', type: 'number', min: 0, max: 100 },
      { name: 'expected_close', label: 'Perkiraan closing', type: 'date' },
      { name: 'owner_id', label: 'Pemilik (PIC)', type: 'lookup', labelKey: 'owner', lookup: users },
      { name: 'tags', label: 'Tag', placeholder: 'mis. Enterprise, VIP' },
      { name: 'notes', label: 'Catatan', type: 'textarea' },
    ],
    columns: [
      { label: 'Opportunity', sort: 'name', render: (r) => html`<span class="primary-text">${r.data.name}</span><div class="secondary-text">${r.data.customer || ''}</div>` },
      { label: 'Stage', sort: 'stage', render: (r) => statusBadge(r.data.stage, r.data.stage) },
      { label: 'Nilai', sort: 'value', align: 'num', render: (r) => fmt.money(r.data.value || 0, 'IDR') },
      { label: 'Prob.', sort: 'probability', align: 'num', render: (r) => `${fmt.number(r.data.probability || 0)}%` },
      { label: 'Closing', sort: 'expected_close', render: (r) => fmt.date(r.data.expected_close) },
      { label: 'PIC', sort: 'owner', render: (r) => r.data.owner || '—' },
    ],
    filters: [{ key: 'open', label: 'Status', type: 'chips', default: '1', options: [{ value: '1', label: 'Terbuka' }, { value: '', label: 'Semua' }] }],
  },
  customers: {
    label: 'Customers', one: 'Customer', icon: 'building', title: 'name',
    description: 'Perusahaan dan individu yang menjadi pelanggan.',
    fields: [
      { name: 'name', label: 'Nama customer', required: true },
      { name: 'type', label: 'Tipe', type: 'select', options: enumOpts(['Company', 'Individual']), required: true, default: 'Company' },
      { name: 'email', label: 'Email', type: 'email' }, { name: 'phone', label: 'Telepon', type: 'tel' },
      { name: 'website', label: 'Website', type: 'url' }, { name: 'tax_id', label: 'NPWP' },
      { name: 'category', label: 'Kategori / industri' }, { name: 'group', label: 'Grup customer' },
      { name: 'address', label: 'Alamat', type: 'textarea', rows: 2 },
      { name: 'city', label: 'Kota' }, { name: 'country', label: 'Negara' },
      { name: 'notes', label: 'Catatan', type: 'textarea' },
    ],
    columns: [
      { label: 'Customer', sort: 'name', render: (r) => html`<span class="primary-text">${r.data.name}</span><div class="secondary-text">${[r.data.category, r.data.city].filter(Boolean).join(' · ')}</div>` },
      { label: 'Tipe', sort: 'type', render: (r) => r.data.type || '—' },
      { label: 'Email', sort: 'email', render: (r) => r.data.email || '—' },
      { label: 'Telepon', render: (r) => r.data.phone || '—' },
      { label: 'Diperbarui', sort: 'updated_at', render: (r) => html`<span class="muted small">${fmt.ago(r.updated_at)}</span>` },
    ],
    filters: [{ key: 'type', label: 'Tipe', options: enumOpts(['Company', 'Individual']) }],
  },
  contacts: {
    label: 'Contacts', one: 'Contact', icon: 'contact', title: 'name',
    description: 'Orang yang Anda hubungi di setiap customer.',
    fields: [
      { name: 'name', label: 'Nama', required: true },
      { name: 'company_id', label: 'Customer', type: 'lookup', labelKey: 'company', lookup: opts('customers') },
      { name: 'job_title', label: 'Jabatan' }, { name: 'email', label: 'Email', type: 'email' }, { name: 'phone', label: 'Telepon', type: 'tel' },
      { name: 'owner_id', label: 'Pemilik (PIC)', type: 'lookup', labelKey: 'owner', lookup: users },
      { name: 'notes', label: 'Catatan', type: 'textarea' },
    ],
    columns: [
      { label: 'Nama', sort: 'name', render: (r) => html`<span class="primary-text">${r.data.name}</span><div class="secondary-text">${r.data.job_title || ''}</div>` },
      { label: 'Customer', sort: 'company', render: (r) => r.data.company || '—' },
      { label: 'Email', sort: 'email', render: (r) => r.data.email || '—' },
      { label: 'Telepon', render: (r) => r.data.phone || '—' },
      { label: 'PIC', sort: 'owner', render: (r) => r.data.owner || '—' },
    ],
  },
  activities: {
    label: 'Activities', one: 'Activity', icon: 'calendar', title: 'subject',
    description: 'Panggilan, meeting, email dan tugas follow-up.',
    fields: [
      { name: 'subject', label: 'Subjek', required: true, full: true },
      { name: 'type_id', label: 'Tipe aktivitas', type: 'lookup', labelKey: 'type', lookup: opts('activity_types') },
      { name: 'status', label: 'Status', type: 'select', options: enumOpts(['Planned', 'Scheduled', 'Completed', 'Cancelled']), required: true, default: 'Planned' },
      { name: 'related_to_type', label: 'Jenis record terkait', type: 'select', options: [{ value: 'leads', label: 'Lead' }, { value: 'customers', label: 'Customer' }, { value: 'contacts', label: 'Contact' }, { value: 'opportunities', label: 'Opportunity' }] },
      { name: 'related_to_id', label: 'Record terkait', type: 'lookup', labelKey: 'related_to', lookup: { fetch: async (q) => {
        const type = document.querySelector('[name=related_to_type]')?.value;
        return (await api(`/api/crm/options?kind=${type || 'related'}&q=${encodeURIComponent(q)}`)).data.map((r) => ({ id: r.id, label: r.label, hint: r.hint }));
      } } },
      { name: 'due_date', label: 'Jatuh tempo', type: 'date' }, { name: 'time', label: 'Jam', type: 'time' },
      { name: 'owner_id', label: 'Ditugaskan ke', type: 'lookup', labelKey: 'owner', lookup: users },
      { name: 'description', label: 'Deskripsi', type: 'textarea' },
    ],
    columns: [
      { label: 'Aktivitas', sort: 'subject', render: (r) => html`<span class="primary-text">${r.data.subject}</span><div class="secondary-text">${r.data.type || ''}${r.data.related_to ? ' · ' + r.data.related_to : ''}</div>` },
      { label: 'Jatuh tempo', sort: 'due_date', render: (r) => { const late = r.data.due_date && r.data.due_date < today() && !['Completed', 'Cancelled'].includes(r.data.status); return html`<span style="${late ? 'color:var(--red);font-weight:650' : ''}">${fmt.date(r.data.due_date)}${r.data.time ? ' ' + r.data.time : ''}</span>`; } },
      { label: 'Status', sort: 'status', render: (r) => statusBadge(r.data.status) },
      { label: 'Ditugaskan', sort: 'owner', render: (r) => r.data.owner || '—' },
      { label: '', render: (r) => (['Completed', 'Cancelled'].includes(r.data.status) ? '' : html`<button class="btn sm" data-complete="${r.id}">${icon('check', 'sm')} Selesai</button>`) },
    ],
    filters: [{ key: 'due', label: 'Jatuh tempo', type: 'chips', default: 'open', options: [{ value: 'open', label: 'Terbuka' }, { value: 'overdue', label: 'Terlambat' }, { value: 'today', label: 'Hari ini' }, { value: 'upcoming', label: 'Mendatang' }, { value: '', label: 'Semua' }] }],
    defaultSort: 'due_date', defaultDirection: 'asc',
  },
};

export const CONFIG = {
  pipeline_stages: { label: 'Pipeline Stages', one: 'Stage', icon: 'layers', fields: [{ name: 'name', label: 'Nama stage', required: true }, { name: 'probability', label: 'Probabilitas default (%)', type: 'number', min: 0, max: 100 }, { name: 'sequence', label: 'Urutan', type: 'number', min: 0 }, ACTIVE],
    columns: [{ label: 'Urutan', align: 'num', width: '90px', render: (r) => fmt.number(r.data.sequence) }, { label: 'Stage', render: (r) => html`<b>${r.data.name}</b>` }, { label: 'Probabilitas', align: 'num', render: (r) => `${fmt.number(r.data.probability || 0)}%` }, { label: 'Aktif', render: (r) => statusBadge(r.data.active) }] },
  lead_sources: { label: 'Lead Sources', one: 'Sumber lead', icon: 'link', fields: [{ name: 'name', label: 'Nama sumber', required: true }, { name: 'description', label: 'Deskripsi', full: true }, ACTIVE] },
  activity_types: { label: 'Activity Types', one: 'Tipe aktivitas', icon: 'calendar', fields: [{ name: 'name', label: 'Nama tipe', required: true }, { name: 'description', label: 'Deskripsi', full: true }, ACTIVE] },
  lost_reasons: { label: 'Lost Reasons', one: 'Alasan kalah', icon: 'xCircle', fields: [{ name: 'name', label: 'Alasan', required: true }, { name: 'description', label: 'Deskripsi', full: true }, ACTIVE] },
  sales_teams: { label: 'Sales Teams', one: 'Tim', icon: 'users', fields: [{ name: 'name', label: 'Nama tim', required: true }, { name: 'manager_id', label: 'Manajer', type: 'lookup', labelKey: 'manager', lookup: users }, { name: 'target', label: 'Target penjualan', type: 'number', min: 0 }, ACTIVE, { name: 'members', label: 'Anggota', type: 'textarea', rows: 2 }],
    columns: [{ label: 'Tim', render: (r) => html`<b>${r.data.name}</b>` }, { label: 'Manajer', render: (r) => r.data.manager || '—' }, { label: 'Target', align: 'num', render: (r) => fmt.money(r.data.target || 0, 'IDR') }, { label: 'Aktif', render: (r) => statusBadge(r.data.active) }] },
  opportunity_tags: { label: 'Opportunity Tags', one: 'Tag', icon: 'tag', fields: [{ name: 'name', label: 'Nama tag', required: true }, { name: 'color', label: 'Warna (hex)', placeholder: '#4263D6' }, { name: 'description', label: 'Deskripsi', full: true }, ACTIVE] },
  activity_plans: { label: 'Activity Plans', one: 'Activity plan', icon: 'repeat', description: 'SOP follow-up otomatis: aktivitas dibuat saat trigger terjadi.',
    fields: [{ name: 'name', label: 'Nama plan', required: true }, { name: 'trigger', label: 'Trigger', type: 'select', options: enumOpts(['Lead Created', 'Lead Qualified', 'Opportunity Created', 'Stage Changed']), required: true }, ACTIVE,
      { name: 'description', label: 'Deskripsi', full: true },
      { name: 'steps', label: 'Langkah follow-up (JSON)', type: 'textarea', rows: 6, help: 'Contoh: [{"subject":"Telepon customer","type":"Call","delay_days":1}] — type: Call, Meeting, Email, Task.' }],
    columns: [{ label: 'Plan', render: (r) => html`<b>${r.data.name}</b>` }, { label: 'Trigger', render: (r) => r.data.trigger || '—' }, { label: 'Langkah', align: 'num', render: (r) => fmt.number(Array.isArray(r.data.steps) ? r.data.steps.length : 0) }, { label: 'Aktif', render: (r) => statusBadge(r.data.active) }] },
};
const DEFAULT_CONFIG_COLUMNS = [{ label: 'Nama', render: (r) => html`<b>${r.data.name}</b>` }, { label: 'Deskripsi', render: (r) => r.data.description || '—' }, { label: 'Aktif', render: (r) => statusBadge(r.data.active) }];

registerNav(M, [
  { items: [{ label: 'Overview', href: '/crm', icon: 'home', match: /^\/crm\/?$/ }, { label: 'Pipeline', href: '/crm/pipeline', icon: 'kanban' }] },
  { label: 'Penjualan', items: [
    { label: 'Leads', href: '/crm/leads', icon: 'target' }, { label: 'Opportunities', href: '/crm/opportunities', icon: 'trophy' },
    { label: 'Activities', href: '/crm/activities', icon: 'calendar' },
  ] },
  { label: 'Relasi', items: [{ label: 'Customers', href: '/crm/customers', icon: 'building' }, { label: 'Contacts', href: '/crm/contacts', icon: 'contact' }] },
  { label: 'Analisis', items: [{ label: 'Reporting', href: '/crm/reporting', icon: 'bars' }] },
  { label: 'Konfigurasi', items: Object.entries(CONFIG).map(([k, c]) => ({ label: c.label, href: `/crm/config/${k}`, icon: c.icon })) },
]);

const crumbs = (...rest) => [{ label: 'CRM', href: '/crm' }, ...rest];

// ------------------------------------------------------------- overview
export async function overview(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'CRM Overview', description: 'Pipeline, prospek dan follow-up tim penjualan.',
    actions: html`${can(M, 'create') ? html`<button class="btn" data-new="activities">${icon('calendar', 'sm')} Jadwalkan aktivitas</button><button class="btn primary" data-new="leads">${icon('plus', 'sm')} Lead baru</button>` : ''}` })}<div data-body>${loadingBlock()}</div></div>`);
  el.querySelectorAll('[data-new]').forEach((b) => b.addEventListener('click', () => recordDrawer(b.dataset.new, null, () => overview(el))));
  let r;
  try { r = (await api('/api/crm/reporting')).data; } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  const acts = await api('/api/crm/records' + qs({ entity: 'activities', due: 'open', sort: 'due_date', direction: 'asc', limit: 6 }));
  const t = r.totals; const c = r.currency;
  const leadStatuses = ['New', 'Contacted', 'Qualified', 'Converted', 'Unqualified', 'Lost'];
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Pipeline terbuka', value: fmt.compact(t.open_value, c), hint: `${t.open_count} opportunity`, link: '/crm/pipeline', icon: 'kanban' })}
      ${kpiCard({ label: 'Forecast tertimbang', value: fmt.compact(t.weighted_forecast, c), hint: 'Nilai × probabilitas', link: '/crm/reporting', icon: 'chart' })}
      ${kpiCard({ label: 'Win rate', value: `${fmt.number(t.win_rate, 1)}%`, hint: `${t.won_count} menang · ${t.lost_count} kalah`, tone: 'good', icon: 'trophy' })}
      ${kpiCard({ label: 'Aktivitas terlambat', value: fmt.number(r.activities.overdue), hint: `${r.activities.today} jatuh tempo hari ini`, link: '/crm/activities?due=overdue', tone: Number(r.activities.overdue) ? 'warning' : '', icon: 'clock' })}
    </div>
    <div class="grid g-main">
      <div class="stack">
        <div class="card"><div class="card-head"><div><h3>Pipeline per stage</h3><p>Nilai dan jumlah opportunity</p></div><a class="btn sm" href="/crm/pipeline">Buka board ${icon('arrow', 'sm')}</a></div>
          <div class="card-body">${barList(r.stages.map((s) => ({ label: s.stage, value: s.value, count: s.count })), { format: (v, i) => `${fmt.compact(v, c)} · ${i.count}` })}</div></div>
        <div class="card"><div class="card-head"><div><h3>Forecast closing per bulan</h3><p>Opportunity terbuka berdasarkan perkiraan tanggal closing</p></div></div>
          <div class="card-body">${r.forecast.length ? columnChart(r.forecast.map((f) => ({ ...f, label: fmt.month(f.month) })), [{ key: 'value', label: 'Nilai', cls: 's1' }, { key: 'weighted', label: 'Tertimbang', cls: 's2' }], { format: (v) => fmt.money(v, c) }) : html`<p class="muted small">Isi “Perkiraan closing” pada opportunity untuk melihat forecast.</p>`}</div></div>
      </div>
      <div class="stack">
        <div class="card"><div class="card-head"><div><h3>Funnel lead</h3><p>Jumlah lead per status</p></div><a class="btn sm ghost" href="/crm/leads">Semua</a></div>
          <div class="card-body">${barList(leadStatuses.map((s) => ({ label: s, value: Number(r.leads[s] || 0) })), { color: 'var(--teal)' })}</div></div>
        <div class="card"><div class="card-head"><div><h3>Follow-up berikutnya</h3></div><a class="btn sm ghost" href="/crm/activities">Semua</a></div>
          <div class="card-body flush">${acts.data.length ? html`<ul class="list-plain">${acts.data.map((a) => html`<li><a class="li-link" href="/crm/activities/${a.id}"><span class="grow" style="min-width:0"><b class="ellipsis" style="display:block">${a.data.subject}</b><span class="muted small">${a.data.related_to || a.data.type || ''}</span></span><span class="small nowrap" style="font-weight:650;color:${a.data.due_date && a.data.due_date < today() ? 'var(--red)' : 'var(--muted)'}">${fmt.date(a.data.due_date)}</span></a></li>`)}</ul>`
            : emptyState({ icon: 'calendar', title: 'Tidak ada follow-up terbuka' })}</div></div>
      </div>
    </div>`);
}

// --------------------------------------------------------------- pipeline
export async function pipeline(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Pipeline' }), title: 'Pipeline', description: 'Seret kartu untuk memindahkan opportunity antar stage.',
    actions: html`<a class="btn" href="/crm/opportunities">${icon('menu', 'sm')} Tampilan list</a>${can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Opportunity</button>` : ''}` })}<div data-board>${loadingBlock()}</div></div>`);
  $('[data-new]', el)?.addEventListener('click', () => recordDrawer('opportunities', null, () => pipeline(el)));
  const load = async () => {
    const [stages, opps] = await Promise.all([
      api('/api/crm/records' + qs({ entity: 'pipeline_stages', limit: 100, active: 'Yes' })),
      api('/api/crm/records' + qs({ entity: 'opportunities', limit: 500, sort: 'value', direction: 'desc' })),
    ]);
    const cols = [...stages.data.map((s) => ({ id: s.id, name: s.data.name, probability: s.data.probability })), { id: '', name: 'Won' }];
    const byStage = (name) => opps.data.filter((o) => (o.data.stage || 'New') === name);
    const known = new Set(cols.map((c) => c.name));
    const orphans = opps.data.filter((o) => !known.has(o.data.stage || 'New') && o.data.stage !== 'Lost');
    if (orphans.length) cols.unshift({ id: '', name: 'Tanpa stage', orphan: true });
    render($('[data-board]', el), html`<div class="kanban">${cols.map((c) => {
      const items = c.orphan ? orphans : byStage(c.name);
      const total = items.reduce((s, o) => s + (Number(o.data.value) || 0), 0);
      return html`<section class="k-col" data-stage="${c.name}" data-stage-id="${c.id}" aria-label="${c.name}">
        <div class="k-col-head"><b>${c.name === 'Won' ? html`${icon('trophy', 'sm')} Won` : c.name}</b><small>${items.length} · ${fmt.compact(total, 'IDR')}</small></div>
        ${items.map((o) => html`<a class="k-card" href="/crm/opportunities/${o.id}" draggable="${can(M, 'update') ? 'true' : 'false'}" data-id="${o.id}">
          <b>${o.data.name}</b><span class="k-sub">${o.data.customer || '—'}</span>
          <span class="k-foot"><span class="k-val">${fmt.compact(o.data.value || 0, 'IDR')}</span><span class="muted">${o.data.expected_close ? fmt.date(o.data.expected_close) : `${fmt.number(o.data.probability || 0)}%`}</span></span></a>`)}
        ${!items.length ? html`<p class="muted small" style="padding:6px 4px">Kosong</p>` : ''}
      </section>`;
    })}</div>
    <p class="muted small" style="margin-top:10px">Opportunity yang kalah (Lost) disembunyikan dari board. Lihat di <a href="/crm/opportunities?open=">daftar opportunity</a>.</p>`);
  };
  try { await load(); } catch (e) { render($('[data-board]', el), errorState(e.message)); return; }
  let dragId = null;
  el.addEventListener('dragstart', (e) => { const c = e.target.closest('.k-card'); if (!c) return; dragId = c.dataset.id; c.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; });
  el.addEventListener('dragend', (e) => { e.target.closest('.k-card')?.classList.remove('dragging'); $$('.k-col', el).forEach((x) => x.classList.remove('drop')); });
  el.addEventListener('dragover', (e) => { const col = e.target.closest('.k-col'); if (!col || !dragId) return; e.preventDefault(); $$('.k-col', el).forEach((x) => x.classList.toggle('drop', x === col)); });
  el.addEventListener('drop', async (e) => {
    const col = e.target.closest('.k-col'); if (!col || !dragId) return;
    e.preventDefault();
    const id = dragId; dragId = null;
    const stage = col.dataset.stage;
    if (stage === 'Tanpa stage') return;
    try {
      await api(`/api/crm/records/${id}`, { method: 'PATCH', body: { data: stage === 'Won' ? { stage: 'Won' } : { stage, stage_id: col.dataset.stageId } } });
      toast(stage === 'Won' ? 'Opportunity ditandai menang 🎉' : `Dipindahkan ke ${stage}`);
      await load();
    } catch (err) { toastError(err); }
  });
}

// ------------------------------------------------------------ list pages
export function list(el, entity) {
  const def = ENTITIES[entity];
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: def.label }), title: def.label, description: def.description,
    actions: html`${can(M, 'export') ? html`<a class="btn" href="/api/crm/export?entity=${entity}" download>${icon('download', 'sm')} Export CSV</a>` : ''}
      ${can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} ${def.one} baru</button>` : ''}` })}<div data-table></div></div>`);
  const table = new DataTable($('[data-table]', el), {
    columns: def.columns, filters: def.filters, defaultSort: def.defaultSort, defaultDirection: def.defaultDirection,
    searchPlaceholder: `Cari ${def.label.toLowerCase()}…`,
    fetch: (p, signal) => api('/api/crm/records' + qs({ entity, ...p }), { signal }),
    rowLink: (r) => `/crm/${entity}/${r.id}`,
    empty: { icon: def.icon, title: `Belum ada ${def.label.toLowerCase()}`, text: def.description, action: can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} ${def.one} baru</button>` : '' },
  });
  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-new]')) recordDrawer(entity, null, (rec) => navigate(`/crm/${entity}/${rec.id}`));
    const done = e.target.closest('[data-complete]');
    if (done) await busy(done, async () => { await api(`/api/crm/records/${done.dataset.complete}`, { method: 'PATCH', body: { data: { status: 'Completed' } } }); toast('Aktivitas selesai'); table.reload(); });
  });
  if (query().new === '1' && can(M, 'create')) recordDrawer(entity, null, (rec) => navigate(`/crm/${entity}/${rec.id}`));
}

/** Create or edit a record in a drawer. */
export function recordDrawer(entity, record, onSaved, preset = {}) {
  const def = ENTITIES[entity] || CONFIG[entity];
  const values = record ? { ...record.data } : { ...Object.fromEntries(def.fields.filter((f) => f.default).map((f) => [f.name, f.default])), ...preset };
  if (entity === 'activity_plans' && values.steps && typeof values.steps !== 'string') values.steps = JSON.stringify(values.steps, null, 2);
  const d = openDrawer({
    title: record ? `Ubah ${def.one}` : `${def.one} baru`,
    body: html`<form data-form novalidate>${formFields(def.fields, values)}<div class="callout red hidden" data-form-error style="margin-top:14px"></div></form>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>`,
  });
  const form = $('[data-form]', d.el);
  bindLookups(form, def.fields);
  if (entity === 'opportunities') {
    // Picking a stage applies its default probability.
    const stageField = def.fields.find((f) => f.name === 'stage_id');
    form.querySelector('[name=stage_id]').addEventListener('change', async (e) => {
      if (!e.target.value) return;
      const s = (await api(`/api/crm/records/${e.target.value}`)).data;
      const p = form.querySelector('[name=probability]'); if (p && s.data.probability !== undefined) p.value = s.data.probability;
    });
    void stageField;
  }
  const save = async (force = false) => {
    const data = collect(form, def.fields);
    if (!validate(form, def.fields, data)) return;
    if (entity === 'activity_plans') { try { data.steps = data.steps ? JSON.parse(data.steps) : []; } catch { showError('Langkah follow-up harus berupa JSON yang valid.'); return; } }
    for (const k of Object.keys(data)) if (data[k] === '') delete data[k];
    try {
      const res = record
        ? await api(`/api/crm/records/${record.id}`, { method: 'PUT', body: { data, force } })
        : await api('/api/crm/records', { method: 'POST', body: { entity, data, force } });
      toast(record ? 'Perubahan disimpan' : `${def.one} dibuat`);
      d.close(); onSaved?.(res.data);
    } catch (e) {
      if (e.status === 409 && e.details?.duplicate) {
        const ok = await confirmDialog({ title: 'Kemungkinan duplikat', message: `${e.message} Tetap simpan sebagai record baru?`, confirmLabel: 'Tetap simpan' });
        if (ok) save(true);
        return;
      }
      showError(e.message);
    }
  };
  function showError(msg) { const box = $('[data-form-error]', d.el); box.textContent = msg; box.classList.remove('hidden'); }
  $('[data-save]', d.el).addEventListener('click', (e) => busy(e.currentTarget, () => save()));
  form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
}

// ----------------------------------------------------------- record page
export async function record(el, entity, id) {
  const def = ENTITIES[entity];
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let rec; let events;
  try {
    [rec, events] = await Promise.all([api(`/api/crm/records/${id}`), api(`/api/crm/records/${id}/timeline`)]);
    rec = rec.data; events = events.data;
  } catch (e) { render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: def.label, href: `/crm/${entity}` }), title: def.one })}<div class="card">${errorState(e.message, false)}</div></div>`); return; }
  const d = rec.data;
  const archived = !!rec.archived_at;
  const actions = [];
  if (!archived && can(M, 'update') && !(entity === 'leads' && d.status === 'Converted')) actions.push(html`<button class="btn" data-edit>${icon('edit', 'sm')} Ubah</button>`);
  if (entity === 'leads' && d.status !== 'Converted' && !archived && can(M, 'create')) actions.push(html`<button class="btn primary" data-convert>${icon('arrow', 'sm')} Konversi</button>`);
  if (entity === 'opportunities' && !archived && !['Won', 'Lost'].includes(d.stage) && can(M, 'update')) actions.push(html`<button class="btn" data-lost>${icon('xCircle', 'sm')} Tandai kalah</button><button class="btn" data-won>${icon('trophy', 'sm')} Tandai menang</button>`);
  if (['opportunities', 'customers'].includes(entity) && !archived && canUse('sales') && can('sales', 'create')) {
    const cust = entity === 'customers' ? id : d.customer_id;
    actions.push(html`<a class="btn primary" href="/sales/quotations/new${qs({ customer_id: cust, opportunity_id: entity === 'opportunities' ? id : '' })}">${icon('file', 'sm')} Buat quotation</a>`);
  }
  if (entity === 'activities' && !archived && !['Completed', 'Cancelled'].includes(d.status) && can(M, 'update')) actions.push(html`<button class="btn primary" data-complete>${icon('check', 'sm')} Tandai selesai</button>`);
  if (!['activities'].includes(entity) && !archived && can(M, 'create') && entity !== 'leads') actions.push(html`<button class="btn" data-log>${icon('calendar', 'sm')} Jadwalkan aktivitas</button>`);
  if (can(M, 'delete')) actions.push(archived ? html`<button class="btn" data-restore>${icon('restore', 'sm')} Pulihkan</button>` : html`<button class="btn ghost icon" data-archive title="Arsipkan" aria-label="Arsipkan">${icon('archive')}</button>`);

  const status = entity === 'leads' ? d.status : entity === 'opportunities' ? d.stage : entity === 'activities' ? d.status : null;
  const related = entity === 'customers' || entity === 'opportunities' || entity === 'contacts' ? await relatedPanels(entity, id, d) : '';
  render(el, html`<div class="page">
    ${pageHeader({ crumbs: crumbs({ label: def.label, href: `/crm/${entity}` }, { label: d[def.title] }), title: d[def.title], description: subtitle(entity, d), actions: html`${actions}` })}
    ${archived ? html`<div class="callout amber" style="margin-bottom:14px">${icon('archive', 'sm')} Record ini diarsipkan ${fmt.ago(rec.archived_at)} dan tidak tampil di daftar. Pulihkan untuk mengubahnya.</div>` : ''}
    ${entity === 'leads' && d.status === 'Converted' ? html`<div class="callout green" style="margin-bottom:14px">${icon('checkCircle', 'sm')} Lead dikonversi ${fmt.ago(d.converted_at)}. ${d.converted_customer_id ? html`<a href="/crm/customers/${d.converted_customer_id}">Customer</a>` : ''}${d.converted_opportunity_id ? html` · <a href="/crm/opportunities/${d.converted_opportunity_id}">Opportunity</a>` : ''}${d.converted_contact_id ? html` · <a href="/crm/contacts/${d.converted_contact_id}">Contact</a>` : ''}</div>` : ''}
    ${entity === 'opportunities' && d.won_by_order_number ? html`<div class="callout green" style="margin-bottom:14px">${icon('trophy', 'sm')} Dimenangkan lewat Sales Order <a href="/sales/orders/${d.won_by_order_id}">${d.won_by_order_number}</a>.</div>` : ''}
    <div class="grid g-main">
      <div class="stack">
        <div class="card"><div class="card-head"><h3>Detail ${def.one.toLowerCase()}</h3>${status ? statusBadge(status) : ''}</div>
          <div class="card-body">${formFields(def.fields, d, { readonly: true })}</div>
          <div class="card-body" style="border-top:1px solid var(--border);padding-top:12px"><span class="muted small">Dibuat ${fmt.datetime(rec.created_at)} oleh ${rec.created_by_name || 'Sistem'} · Diperbarui ${fmt.ago(rec.updated_at)}${rec.updated_by_name ? ' oleh ' + rec.updated_by_name : ''}</span></div></div>
        ${related}
      </div>
      <div class="card"><div class="card-head"><div><h3>Timeline</h3><p>Catatan, perubahan dan dokumen terkait</p></div></div>
        <div class="card-body">${can(M, 'update') && !archived ? html`<form class="composer" data-note><textarea class="input" placeholder="Tulis catatan…" maxlength="2000" aria-label="Catatan"></textarea><button class="btn primary">Kirim</button></form>` : ''}
          <div data-timeline>${timeline(events)}</div></div></div>
    </div></div>`);

  const reload = () => record(el, entity, id);
  $('[data-edit]', el)?.addEventListener('click', () => recordDrawer(entity, rec, reload));
  $('[data-convert]', el)?.addEventListener('click', () => convertLead(rec, (r) => navigate(r.opportunity_id ? `/crm/opportunities/${r.opportunity_id}` : `/crm/customers/${r.customer_id}`)));
  $('[data-log]', el)?.addEventListener('click', () => recordDrawer('activities', null, reload, { related_to_type: entity, related_to_id: id, related_to: d[def.title], status: 'Planned', due_date: today() }));
  $('[data-won]', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api(`/api/crm/records/${id}`, { method: 'PATCH', body: { data: { stage: 'Won' } } }); toast('Opportunity ditandai menang'); reload(); }));
  $('[data-lost]', el)?.addEventListener('click', () => markLost(id, reload));
  $('[data-complete]', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api(`/api/crm/records/${id}`, { method: 'PATCH', body: { data: { status: 'Completed' } } }); toast('Aktivitas selesai'); reload(); }));
  $('[data-archive]', el)?.addEventListener('click', async () => {
    if (!(await confirmDialog({ title: `Arsipkan ${def.one.toLowerCase()}?`, message: 'Record akan disembunyikan dari daftar namun riwayatnya tetap tersimpan dan dapat dipulihkan.', confirmLabel: 'Arsipkan', danger: true }))) return;
    try { await api(`/api/crm/records/${id}`, { method: 'DELETE' }); toast('Record diarsipkan'); navigate(`/crm/${entity}`); } catch (e) { toastError(e); }
  });
  $('[data-restore]', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api(`/api/crm/records/${id}/restore`, { method: 'POST', body: {} }); toast('Record dipulihkan'); reload(); }));
  $('[data-note]', el)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ta = $('textarea', e.currentTarget); const note = ta.value.trim(); if (!note) return;
    try { await api(`/api/crm/records/${id}/notes`, { method: 'POST', body: { note } }); ta.value = ''; render($('[data-timeline]', el), timeline((await api(`/api/crm/records/${id}/timeline`)).data)); } catch (err) { toastError(err); }
  });
}

function subtitle(entity, d) {
  if (entity === 'leads') return [d.company, d.email, d.phone].filter(Boolean).join(' · ');
  if (entity === 'opportunities') return `${d.customer || ''} · ${fmt.money(d.value || 0, 'IDR')} · ${fmt.number(d.probability || 0)}%`;
  if (entity === 'customers') return [d.type, d.category, d.city].filter(Boolean).join(' · ');
  if (entity === 'contacts') return [d.job_title, d.company].filter(Boolean).join(' · ');
  if (entity === 'activities') return [d.type, d.related_to, d.due_date ? `jatuh tempo ${fmt.date(d.due_date)}` : ''].filter(Boolean).join(' · ');
  return '';
}

async function relatedPanels(entity, id, d) {
  const panels = [];
  if (entity === 'customers') {
    const [opps, contacts] = await Promise.all([
      api('/api/crm/records' + qs({ entity: 'opportunities', customer_id: id, limit: 10 })),
      api('/api/crm/records' + qs({ entity: 'contacts', company_id: id, limit: 10 })),
    ]);
    panels.push(miniTable('Opportunities', opps.data, (o) => html`<tr class="clickable" data-href="/crm/opportunities/${o.id}"><td><b>${o.data.name}</b></td><td>${statusBadge(o.data.stage)}</td><td class="num">${fmt.money(o.data.value || 0, 'IDR')}</td></tr>`, `/crm/opportunities?customer_id=${id}&open=`));
    panels.push(miniTable('Contacts', contacts.data, (c) => html`<tr class="clickable" data-href="/crm/contacts/${c.id}"><td><b>${c.data.name}</b></td><td>${c.data.job_title || '—'}</td><td>${c.data.email || '—'}</td></tr>`));
  }
  if (canUse('sales') && (entity === 'customers' || entity === 'opportunities')) {
    const p = entity === 'customers' ? { customer_id: id } : { opportunity_id: id };
    try {
      const qs1 = await api('/api/sales/quotations' + qs({ ...p, limit: 10, include_superseded: '1' }));
      panels.push(miniTable('Quotations', qs1.data, (q) => html`<tr class="clickable" data-href="/sales/quotations/${q.id}"><td><b>${q.number}</b></td><td>${statusBadge(q.display_status)}</td><td class="num">${fmt.money(q.amount_total, q.currency)}</td></tr>`));
    } catch { /* no sales read permission */ }
  }
  if (entity === 'contacts' && d.company_id) panels.push(html`<div class="card"><div class="card-body"><span class="muted small">Customer</span><div><a href="/crm/customers/${d.company_id}"><b>${d.company}</b></a></div></div></div>`);
  setTimeout(() => document.querySelectorAll('tr[data-href]').forEach((tr) => tr.addEventListener('click', () => navigate(tr.dataset.href))), 0);
  return html`${panels}`;
}

function miniTable(title, rows, row, more) {
  return html`<div class="card"><div class="card-head"><h3>${title} <span class="muted">(${rows.length})</span></h3>${more ? html`<a class="btn sm ghost" href="${more}">Lihat semua</a>` : ''}</div>
    <div class="card-body flush">${rows.length ? html`<div class="table-wrap"><table class="data"><tbody>${rows.map(row)}</tbody></table></div>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada.</p>`}</div></div>`;
}

function convertLead(rec, onDone) {
  const d = rec.data;
  const m = openModal({
    title: 'Konversi lead',
    body: html`<p class="muted" style="margin-top:0">Lead <b>${d.name}</b> akan menjadi customer${d.company && d.name ? ' dan contact' : ''}, serta opportunity baru di stage pertama pipeline.</p>
      <div class="form-grid">
        <div class="field full"><label>Customer</label><select class="input" name="mode"><option value="new">Buat customer baru: ${d.company || d.name}</option><option value="existing">Hubungkan ke customer yang sudah ada</option></select></div>
        <div class="field full hidden" data-existing><label>Customer yang sudah ada</label><div class="lookup" data-lookup="customer_id"><input type="hidden" name="customer_id"><input class="input" data-lookup-input placeholder="Cari customer…"></div></div>
        <div class="field full"><label class="row"><input type="checkbox" name="create_opportunity" checked> Buat opportunity</label></div>
        <div class="field"><label>Nama opportunity</label><input class="input" name="opportunity_name" value="${(d.company || d.name) + ' — ' + d.name}"></div>
        <div class="field"><label>Perkiraan nilai</label><input class="input num" type="number" min="0" name="expected_value" value="${d.expected_value || ''}"></div>
      </div><div class="callout red hidden" data-err style="margin-top:12px"></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>${icon('arrow', 'sm')} Konversi</button>`,
  });
  bindLookups(m.el, [{ name: 'customer_id', type: 'lookup', lookup: opts('customers') }]);
  $('[name=mode]', m.el).addEventListener('change', (e) => $('[data-existing]', m.el).classList.toggle('hidden', e.target.value !== 'existing'));
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const body = { create_opportunity: $('[name=create_opportunity]', m.el).checked, opportunity_name: $('[name=opportunity_name]', m.el).value, expected_value: $('[name=expected_value]', m.el).value || undefined };
    if ($('[name=mode]', m.el).value === 'existing') body.customer_id = $('[name=customer_id]', m.el).value;
    try { const r = await api(`/api/crm/leads/${rec.id}/convert`, { method: 'POST', body }); toast('Lead berhasil dikonversi'); m.close(); onDone(r.data); }
    catch (err) { const box = $('[data-err]', m.el); box.textContent = err.message; box.classList.remove('hidden'); if (err.details?.duplicate) { $('[name=mode]', m.el).value = 'existing'; $('[data-existing]', m.el).classList.remove('hidden'); } }
  }));
}

function markLost(id, done) {
  const m = openModal({
    title: 'Tandai opportunity kalah',
    body: html`<div class="field"><label>Alasan kalah<span class="req">*</span></label><div class="lookup" data-lookup="lost_reason_id"><input type="hidden" name="lost_reason_id"><input class="input" data-lookup-input placeholder="Pilih alasan…"></div><span class="help">Kelola daftar alasan di Konfigurasi › Lost Reasons.</span></div><div class="callout red hidden" data-err style="margin-top:12px"></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn danger" data-ok>Tandai kalah</button>`,
  });
  bindLookups(m.el, [{ name: 'lost_reason_id', type: 'lookup', lookup: opts('lost_reasons') }]);
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const reason = $('[name=lost_reason_id]', m.el).value;
    if (!reason) { const b = $('[data-err]', m.el); b.textContent = 'Pilih alasan kalah.'; b.classList.remove('hidden'); return; }
    await api(`/api/crm/records/${id}`, { method: 'PATCH', body: { data: { stage: 'Lost', lost_reason_id: reason } } });
    toast('Opportunity ditandai kalah'); m.close(); done();
  }));
}

// ---------------------------------------------------------- configuration
export function config(el, entity) {
  const def = CONFIG[entity];
  if (!def) { render(el, html`<div class="page">${emptyState({ title: 'Konfigurasi tidak ditemukan' })}</div>`); return; }
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Konfigurasi' }, { label: def.label }), title: def.label, description: def.description || 'Data master yang dipakai di formulir CRM.',
    actions: can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Tambah</button>` : '' })}<div data-table></div></div>`);
  const table = new DataTable($('[data-table]', el), {
    columns: def.columns || DEFAULT_CONFIG_COLUMNS, persist: false,
    fetch: (p, signal) => api('/api/crm/records' + qs({ entity, ...p, limit: 100 }), { signal }),
    onRowClick: can(M, 'update') ? (r) => recordDrawer(entity, r, () => table.reload()) : null,
    empty: { icon: def.icon, title: `Belum ada ${def.label.toLowerCase()}` },
  });
  $('[data-new]', el)?.addEventListener('click', () => recordDrawer(entity, null, () => table.reload()));
}

// -------------------------------------------------------------- reporting
export async function reporting(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Reporting' }), title: 'CRM Reporting', description: 'Kinerja pipeline, konversi dan forecast.',
    actions: can(M, 'export') ? html`<a class="btn" href="/api/crm/export?entity=opportunities">${icon('download', 'sm')} Export opportunities</a><a class="btn" href="/api/crm/export?entity=leads">${icon('download', 'sm')} Export leads</a>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  let r;
  try { r = (await api('/api/crm/reporting')).data; } catch (e) { render($('[data-body]', el), errorState(e.message)); return; }
  const t = r.totals; const c = r.currency;
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Opportunity', value: fmt.number(t.opportunities), hint: `${t.open_count} terbuka` })}
      ${kpiCard({ label: 'Menang (total)', value: fmt.compact(t.won_value, c), hint: `${t.won_count} opportunity`, tone: 'good' })}
      ${kpiCard({ label: 'Menang bulan ini', value: fmt.compact(t.won_this_month, c) })}
      ${kpiCard({ label: 'Kalah', value: fmt.compact(t.lost_value, c), hint: `${t.lost_count} opportunity` })}
    </div>
    <div class="grid g-2">
      <div class="card"><div class="card-head"><h3>Ringkasan per stage</h3></div><div class="card-body flush"><div class="table-wrap"><table class="data">
        <thead><tr><th>Stage</th><th class="num">Jumlah</th><th class="num">Nilai</th></tr></thead>
        <tbody>${r.stages.map((s) => html`<tr><td>${statusBadge(s.stage)}</td><td class="num">${fmt.number(s.count)}</td><td class="num">${fmt.money(s.value, c)}</td></tr>`)}</tbody>
        <tfoot><tr><td>Total</td><td class="num">${fmt.number(t.opportunities)}</td><td class="num">${fmt.money(r.stages.reduce((a, s) => a + s.value, 0), c)}</td></tr></tfoot></table></div></div></div>
      <div class="card"><div class="card-head"><h3>Forecast per bulan</h3></div><div class="card-body flush"><div class="table-wrap"><table class="data">
        <thead><tr><th>Bulan</th><th class="num">Opportunity</th><th class="num">Nilai</th><th class="num">Tertimbang</th></tr></thead>
        <tbody>${r.forecast.length ? r.forecast.map((f) => html`<tr><td>${fmt.month(f.month)}</td><td class="num">${f.count}</td><td class="num">${fmt.money(f.value, c)}</td><td class="num">${fmt.money(f.weighted, c)}</td></tr>`) : html`<tr><td colspan="4" class="muted">Belum ada tanggal closing.</td></tr>`}</tbody></table></div></div></div>
    </div>`);
}

export function routes(route, guard) {
  route('/crm', guard(M, overview));
  route('/crm/pipeline', guard(M, pipeline));
  route('/crm/reporting', guard(M, reporting));
  route('/crm/config/:entity', guard(M, (el, p) => config(el, p.entity)));
  for (const e of Object.keys(ENTITIES)) {
    route(`/crm/${e}`, guard(M, (el) => list(el, e)));
    route(`/crm/${e}/:id`, guard(M, (el, p) => record(el, e, p.id)));
  }
}

export { raw, badge };
