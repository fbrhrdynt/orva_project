// Analytics: cross-module executive dashboard (sections from every module
// the user can read), period filter in one row, trend charts, top lists, CSV.
import { html, render, icon, api, fmt, qs, query, setQuery, $, $$, freshView } from '../core.js';
import { pageHeader, kpiCard, barList, trendChart, errorState, loadingBlock, emptyState } from '../components.js';
import { registerNav, can } from '../shell.js';

const M = 'analytics';
registerNav(M, [{ items: [{ label: 'Dashboard eksekutif', href: '/analytics', icon: 'chart', match: /^\/analytics\/?$/ }] }]);
const PERIODS = [['12m', '12 bulan terakhir'], ['ytd', 'Tahun berjalan'], ['last_year', 'Tahun lalu'], ['custom', 'Rentang…']];
const monthLabel = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('id-ID', { month: 'short', year: '2-digit', timeZone: 'UTC' });

export async function dashboard(el) {
  el = freshView(el);
  const q = query(); const period = q.period || '12m';
  const params = { period, ...(period === 'custom' ? { from: q.from || '', to: q.to || '' } : {}) };
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Analytics' }], title: 'Dashboard Eksekutif', description: 'Kinerja perusahaan dari semua modul yang dapat Anda akses.',
    actions: can(M, 'export') ? html`<a class="btn" href="/api/analytics/export${qs(params)}" download>${icon('download', 'sm')} Export CSV</a>` : '' })}
    <div class="card" style="margin-bottom:16px"><div class="toolbar" style="border:0;flex-wrap:wrap"><div class="btn-group">${PERIODS.map(([k, l]) => html`<button class="btn sm ${period === k ? 'on' : ''}" data-period="${k}">${l}</button>`)}</div>
      <span class="row ${period === 'custom' ? '' : 'hidden'}" data-custom><input class="input sm" type="date" data-from value="${q.from || ''}" style="width:auto"> <span class="muted small">s.d.</span> <input class="input sm" type="date" data-to value="${q.to || ''}" style="width:auto"><button class="btn sm primary" data-apply>Terapkan</button></span>
      <span class="grow"></span><span class="muted small" data-range></span></div></div>
    <div data-body>${loadingBlock()}</div></div>`);
  el.addEventListener('click', (e) => {
    const p = e.target.closest('[data-period]');
    if (p) { if (p.dataset.period === 'custom') { $$('[data-period]', el).forEach((b) => b.classList.toggle('on', b === p)); $('[data-custom]', el).classList.remove('hidden'); return; } setQuery({ period: p.dataset.period, from: '', to: '' }); dashboard(el); }
    if (e.target.closest('[data-apply]')) { setQuery({ period: 'custom', from: $('[data-from]', el).value, to: $('[data-to]', el).value }); dashboard(el); }
  });
  if (period === 'custom' && (!params.from || !params.to)) { render($('[data-body]', el), html`<div class="card">${emptyState({ icon: 'calendar', title: 'Pilih rentang tanggal', text: 'Maksimal 36 bulan.' })}</div>`); return; }
  let d;
  try { d = (await api('/api/analytics/dashboard' + qs(params))).data; } catch (err) { render($('[data-body]', el), errorState(err.message)); return; }
  $('[data-range]', el).textContent = `${fmt.date(d.range.from)} – ${fmt.date(d.range.to)}`;
  const c = d.currency;
  const val = (k) => (k.format === 'money' ? fmt.compact(k.value, c) : k.format === 'percent' ? `${fmt.number(k.value, k.value % 1 ? 1 : 0)}%` : fmt.number(k.value, k.value % 1 ? 1 : 0));
  const fmtFor = (f) => (f === 'money' ? (v) => fmt.compact(v, c) : f === 'percent' ? (v) => `${fmt.number(v, 1)}%` : (v) => fmt.number(v, Math.abs(v) % 1 ? 1 : 0));
  if (!d.sections.length) { render($('[data-body]', el), html`<div class="card">${emptyState({ icon: 'chart', title: 'Belum ada modul untuk dianalisis', text: 'Analytics menampilkan data dari modul yang aktif untuk Anda.' })}</div>`); return; }
  render($('[data-body]', el), html`
    ${d.executive.length ? html`<div class="grid g-4" style="margin-bottom:22px">${d.executive.map((k) => kpiCard({ label: k.label, value: val(k), hint: k.hint || k.section }))}</div>` : ''}
    <div class="row" style="flex-wrap:wrap;gap:6px;margin-bottom:14px">${d.sections.map((s) => html`<a class="badge plain" href="#sec-${s.module_key}" style="height:28px">${s.section}</a>`)}</div>
    ${d.sections.map((s) => html`<section id="sec-${s.module_key}" style="margin-bottom:28px;scroll-margin-top:70px">
      <div class="row" style="justify-content:space-between;margin-bottom:10px"><h2 style="font-size:18px;margin:0">${s.section}</h2><a class="btn sm ghost" href="${s.route}">Buka ${s.module_name} ${icon('chevron', 'sm')}</a></div>
      ${s.error ? html`<div class="callout amber">${s.error}</div>` : html`
      ${s.kpis.length ? html`<div class="grid g-4" style="margin-bottom:12px">${s.kpis.map((k) => kpiCard({ label: k.label, value: val(k), hint: k.hint || '' }))}</div>` : ''}
      <div class="grid g-2" style="align-items:start">
        ${s.charts.map((ch) => html`<div class="card"><div class="card-head"><h3>${ch.title}</h3></div><div class="card-body">${trendChart(ch.rows, ch.series, { kind: ch.kind, format: fmtFor(ch.format), label: (r) => monthLabel(r.label) })}</div></div>`)}
        ${s.tops.filter((t) => t.rows.length).map((t) => html`<div class="card"><div class="card-head"><h3>${t.title}</h3></div><div class="card-body">${barList(t.rows, { format: fmtFor(t.format), color: '#4263D6' })}</div></div>`)}
      </div>`}</section>`)}`);
}

export function routes(route, guard) {
  route('/analytics', guard(M, dashboard));
}
