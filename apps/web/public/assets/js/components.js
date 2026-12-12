// Reusable Console components.
import { html, raw, render, icon, fmt, api, qs, debounce, query, setQuery, navigate, $, $$, esc } from './core.js';

// ------------------------------------------------------------- layout
export function pageHeader({ crumbs = [], title, description, actions }) {
  return html`
    ${crumbs.length ? html`<nav class="crumbs" aria-label="Breadcrumb">${crumbs.map((c, i) => html`${i ? html`<span class="sep">/</span>` : ''}${c.href ? html`<a href="${c.href}">${c.label}</a>` : html`<span>${c.label}</span>`}`)}</nav>` : ''}
    <div class="page-head"><div><h1>${title}</h1>${description ? html`<p>${description}</p>` : ''}</div>${actions ? html`<div class="actions">${actions}</div>` : ''}</div>`;
}

export function kpiCard({ label, value, hint, link, tone = '', icon: ic }) {
  const inner = html`<span class="label">${ic ? icon(ic, 'sm') : ''}${label}</span><span class="value">${value}</span>${hint ? html`<span class="hint">${hint}</span>` : ''}`;
  return link ? html`<a class="card kpi ${tone}" href="${link}">${inner}</a>` : html`<div class="card kpi ${tone}">${inner}</div>`;
}

export function formatKpi(k, currency) {
  if (k.format === 'currency' || k.format === 'money') return fmt.compact(k.value, currency);
  if (k.format === 'percent') return `${fmt.number(k.value, Number(k.value) % 1 ? 1 : 0)}%`;
  return fmt.number(k.value);
}

export function badge(label, tone = '') { return html`<span class="badge ${tone}">${label}</span>`; }

export const STATUS_TONES = {
  // CRM
  New: 'blue', Contacted: 'violet', Qualified: 'teal', Unqualified: '', Lost: 'red', Converted: 'green', Won: 'green',
  Planned: 'blue', Scheduled: 'violet', Completed: 'green', Cancelled: '', Yes: 'green', No: '',
  // Sales
  draft: '', pending_approval: 'amber', approved: 'teal', sent: 'blue', accepted: 'green', rejected: 'red', cancelled: '', superseded: '', expired: 'amber',
  confirmed: 'blue', done: 'green', posted: 'blue', not_paid: 'amber', partial: 'violet', paid: 'green', reversed: '',
  pending: 'amber', delivered: 'green', to_invoice: 'amber', invoiced: 'green', nothing: '',
};
export const statusBadge = (value, label) => badge(label || value || '—', STATUS_TONES[value] ?? '');

export function emptyState({ icon: ic = 'file', title, text, action }) {
  return html`<div class="state"><div class="state-icon">${icon(ic, 'lg')}</div><h4>${title}</h4>${text ? html`<p>${text}</p>` : ''}${action || ''}</div>`;
}
export function errorState(message, retry = true) {
  return html`<div class="state error"><div class="state-icon">${icon('alert', 'lg')}</div><h4>Data tidak dapat dimuat</h4><p>${message}</p>${retry ? html`<button class="btn" data-retry>${icon('refresh', 'sm')} Coba lagi</button>` : ''}</div>`;
}
export function skeletonRows(cols, rows = 6) {
  return html`${Array.from({ length: rows }, () => html`<tr>${Array.from({ length: cols }, (_, i) => html`<td><div class="skeleton" style="width:${[70, 50, 60, 40, 55][i % 5]}%"></div></td>`)}</tr>`)}`;
}
export function loadingBlock() { return html`<div class="card"><div class="card-body"><div class="skeleton" style="width:40%;height:18px;margin-bottom:14px"></div><div class="skeleton" style="width:90%;margin-bottom:10px"></div><div class="skeleton" style="width:75%;margin-bottom:10px"></div><div class="skeleton" style="width:60%"></div></div></div>`; }

// ---------------------------------------------------------- data table
/**
 * Server-paginated list with search, filters, sorting and pagination.
 * State lives in the URL query (refresh and deep links keep the view).
 */
export class DataTable {
  constructor(el, opts) {
    this.el = el; this.o = opts;
    const q = query();
    this.state = { q: q.q || '', page: Number(q.page) || 1, sort: q.sort || opts.defaultSort || '', direction: q.direction || opts.defaultDirection || '', limit: Number(q.limit) || opts.limit || 25 };
    this.filters = {};
    for (const f of opts.filters || []) this.filters[f.key] = q[f.key] ?? f.default ?? '';
    this.controller = null;
    this.renderShell();
    this.load();
  }

  renderShell() {
    const o = this.o;
    render(this.el, html`
      <div class="card">
        <div class="toolbar">
          ${o.search === false ? '' : html`<div class="search-input">${icon('search', 'sm')}<input class="input sm" type="search" data-search placeholder="${o.searchPlaceholder || 'Cari…'}" value="${this.state.q}" aria-label="Cari"></div>`}
          <div class="filters" data-filters>${this.filterControls()}</div>
          <div class="grow"></div>
          ${o.toolbarExtra || ''}
        </div>
        <div class="table-wrap"><table class="data"><thead><tr>${o.columns.map((c) => this.th(c))}</tr></thead><tbody data-body>${skeletonRows(o.columns.length)}</tbody></table></div>
        <div class="pager" data-pager></div>
      </div>`);
    const search = $('[data-search]', this.el);
    search?.addEventListener('input', debounce(() => { this.state.q = search.value.trim(); this.state.page = 1; this.load(); }, 300));
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('change', (e) => {
      const f = e.target.closest('[data-filter]');
      if (f) { this.filters[f.dataset.filter] = f.value; this.state.page = 1; this.load(); }
    });
  }

  filterControls() {
    return (this.o.filters || []).map((f) => {
      if (f.type === 'chips') {
        return html`<div class="btn-group" role="group" aria-label="${f.label}">${f.options.map((opt) => html`<button class="btn sm ${String(this.filters[f.key]) === String(opt.value) ? 'on' : ''}" data-chip="${f.key}" data-value="${opt.value}">${opt.label}</button>`)}</div>`;
      }
      return html`<select class="input sm" data-filter="${f.key}" aria-label="${f.label}" style="width:auto;min-width:140px">
        <option value="">${f.label}: Semua</option>
        ${f.options.map((opt) => html`<option value="${opt.value}" ${String(this.filters[f.key]) === String(opt.value) ? raw('selected') : ''}>${opt.label}</option>`)}
      </select>`;
    });
  }

  th(c) {
    const sorted = this.state.sort === c.sort;
    const arrow = sorted ? (this.state.direction === 'asc' ? '▲' : '▼') : '↕';
    return html`<th class="${c.align === 'num' ? 'num' : ''} ${c.sort ? 'sortable' : ''} ${sorted ? 'sorted' : ''}" ${c.sort ? raw(`data-sort="${esc(c.sort)}"`) : ''} ${c.width ? raw(`style="width:${esc(c.width)}"`) : ''}>${c.label}${c.sort ? html`<span class="arrow">${arrow}</span>` : ''}</th>`;
  }

  onClick(e) {
    const sortTh = e.target.closest('th[data-sort]');
    if (sortTh) {
      const key = sortTh.dataset.sort;
      this.state.direction = this.state.sort === key && this.state.direction === 'asc' ? 'desc' : 'asc';
      this.state.sort = key; this.state.page = 1;
      $('thead tr', this.el).innerHTML = this.o.columns.map((c) => this.th(c).html).join('');
      this.load(); return;
    }
    const chip = e.target.closest('[data-chip]');
    if (chip) {
      this.filters[chip.dataset.chip] = chip.dataset.value; this.state.page = 1;
      render($('[data-filters]', this.el), this.filterControls()); this.load(); return;
    }
    const pg = e.target.closest('[data-page]');
    if (pg) { this.state.page = Number(pg.dataset.page); this.load(); return; }
    if (e.target.closest('[data-retry]')) { this.load(); return; }
    if (e.target.closest('a, button, input, select, label')) return;
    const tr = e.target.closest('tr[data-row]');
    if (tr && this.o.rowLink) {
      const row = this.rows[Number(tr.dataset.row)];
      const link = this.o.rowLink(row);
      if (link) { if (e.metaKey || e.ctrlKey) window.open(link, '_blank'); else navigate(link); }
    } else if (tr && this.o.onRowClick) this.o.onRowClick(this.rows[Number(tr.dataset.row)]);
  }

  params() {
    const p = { ...this.filters, q: this.state.q, page: this.state.page, limit: this.state.limit };
    if (this.state.sort) { p.sort = this.state.sort; p.direction = this.state.direction || 'asc'; }
    return p;
  }

  async load() {
    const body = $('[data-body]', this.el);
    const params = this.params();
    if (this.o.persist !== false) setQuery({ ...params, limit: this.state.limit === (this.o.limit || 25) ? '' : this.state.limit, page: params.page > 1 ? params.page : '' });
    this.controller?.abort();
    this.controller = new AbortController();
    body.innerHTML = skeletonRows(this.o.columns.length, 5).html;
    try {
      const res = await this.o.fetch(params, this.controller.signal);
      this.rows = res.data;
      this.renderRows(res);
    } catch (e) {
      if (e.name === 'AbortError') return;
      render(body, html`<tr><td colspan="${this.o.columns.length}">${errorState(e.message)}</td></tr>`);
      $('[data-pager]', this.el).innerHTML = '';
    }
  }

  renderRows(res) {
    const body = $('[data-body]', this.el);
    const filtered = this.state.q || Object.values(this.filters).some((v) => v !== '' && v !== undefined);
    if (!res.data.length) {
      const empty = filtered
        ? emptyState({ icon: 'search', title: 'Tidak ada hasil', text: 'Ubah kata kunci atau filter untuk melihat data lain.' })
        : emptyState(this.o.empty || { title: 'Belum ada data' });
      render(body, html`<tr><td colspan="${this.o.columns.length}">${empty}</td></tr>`);
    } else {
      render(body, res.data.map((row, i) => html`<tr data-row="${i}" class="${this.o.rowLink || this.o.onRowClick ? 'clickable' : ''}">${this.o.columns.map((c) => html`<td class="${c.align === 'num' ? 'num' : ''} ${c.nowrap ? 'nowrap' : ''}">${c.render ? c.render(row) : row[c.key] ?? '—'}</td>`)}</tr>`));
    }
    const p = res.pagination;
    if (!p) { $('[data-pager]', this.el).innerHTML = ''; return; }
    const from = p.total ? (p.page - 1) * p.limit + 1 : 0;
    const to = Math.min(p.total, p.page * p.limit);
    render($('[data-pager]', this.el), html`<span>${fmt.number(from)}–${fmt.number(to)} dari ${fmt.number(p.total)}</span>
      <span class="row"><button class="btn sm" data-page="${p.page - 1}" ${p.page <= 1 ? raw('disabled') : ''}>${icon('left', 'sm')} Sebelumnya</button>
      <span>Hal. ${p.page} / ${p.total_pages}</span>
      <button class="btn sm" data-page="${p.page + 1}" ${p.page >= p.total_pages ? raw('disabled') : ''}>Berikutnya ${icon('chevron', 'sm')}</button></span>`);
  }

  reload() { this.load(); }
}

// --------------------------------------------------------------- forms
/**
 * Field spec: { name, label, type, required, options:[{value,label}], help, full,
 * placeholder, min, max, step, lookup: { fetch(q) → [{id,label,hint}] }, labelValue }
 */
export function formFields(fields, values = {}, { readonly = false } = {}) {
  return html`<div class="form-grid">${fields.map((f) => field(f, values, readonly))}</div>`;
}

function field(f, values, readonly) {
  const v = values[f.name];
  const id = `f-${f.name}`;
  const cls = f.full || f.type === 'textarea' ? 'field full' : 'field';
  const label = html`<label for="${id}">${f.label}${f.required && !readonly ? html`<span class="req">*</span>` : ''}</label>`;
  if (readonly) {
    let shown = v;
    if (f.type === 'lookup') shown = values[f.labelKey || f.name.replace(/_id$/, '')] || '';
    else if (f.type === 'select') shown = f.options.find((o) => String(o.value) === String(v))?.label ?? v;
    else if (f.type === 'date') shown = v ? fmt.date(v) : '';
    else if (f.type === 'number' && f.money) shown = v !== undefined && v !== '' ? fmt.money(v, f.currency) : '';
    else if (f.type === 'number') shown = v !== undefined && v !== '' ? fmt.number(v, 2) : '';
    else if (f.type === 'checkbox') shown = v ? 'Ya' : 'Tidak';
    const empty = shown === undefined || shown === null || shown === '';
    return html`<div class="${cls}"><span class="label">${f.label}</span><div class="readonly-value ${empty ? 'empty' : ''}">${empty ? '—' : f.type === 'url' ? html`<a href="${/^https?:/i.test(shown) ? shown : 'https://' + shown}" target="_blank" rel="noopener noreferrer">${shown}</a>` : f.type === 'email' ? html`<a href="mailto:${shown}">${shown}</a>` : shown}</div></div>`;
  }
  const common = raw(`id="${esc(id)}" name="${esc(f.name)}" ${f.required ? 'required' : ''} ${f.placeholder ? `placeholder="${esc(f.placeholder)}"` : ''}`);
  let control;
  switch (f.type) {
    case 'textarea': control = html`<textarea class="input" ${common} rows="${f.rows || 3}" maxlength="${f.max || 5000}">${v ?? ''}</textarea>`; break;
    case 'select': control = html`<select class="input" ${common}>${f.required ? '' : html`<option value="">—</option>`}${f.options.map((o) => html`<option value="${o.value}" ${String(o.value) === String(v ?? f.default ?? '') ? raw('selected') : ''}>${o.label}</option>`)}</select>`; break;
    case 'checkbox': control = html`<label class="row" style="height:38px"><input type="checkbox" ${common} ${v ? raw('checked') : ''}> <span>${f.checkboxLabel || 'Aktif'}</span></label>`; break;
    case 'lookup': control = html`<div class="lookup" data-lookup="${f.name}"><input type="hidden" name="${f.name}" value="${v ?? ''}"><input class="input" id="${id}" autocomplete="off" data-lookup-input placeholder="${f.placeholder || 'Ketik untuk mencari…'}" value="${values[f.labelKey || f.name.replace(/_id$/, '')] ?? ''}" ${f.required ? raw('required') : ''}>${v ? html`<button type="button" class="btn ghost sm icon clear" data-lookup-clear aria-label="Kosongkan">${icon('x', 'sm')}</button>` : ''}</div>`; break;
    case 'number': control = html`<input class="input num" type="number" ${common} value="${v ?? ''}" step="${f.step ?? 'any'}" ${f.min !== undefined ? raw(`min="${f.min}"`) : ''} ${f.max !== undefined ? raw(`max="${f.max}"`) : ''}>`; break;
    default: control = html`<input class="input" type="${f.type || 'text'}" ${common} value="${v ?? ''}" maxlength="${f.max || 255}">`;
  }
  return html`<div class="${cls}">${label}${control}${f.help ? html`<span class="help">${f.help}</span>` : ''}<span class="err hidden" data-err="${f.name}"></span></div>`;
}

/** Wire lookup fields inside `root` using their specs. */
export function bindLookups(root, fields) {
  for (const f of fields.filter((x) => x.type === 'lookup')) {
    const box = $(`[data-lookup="${f.name}"]`, root);
    if (box) attachLookup(box, f);
  }
}

export function attachLookup(box, f) {
  const hidden = box.querySelector('input[type=hidden]');
  const input = box.querySelector('[data-lookup-input]');
  let menu = null; let items = []; let active = -1;
  const close = () => { menu?.remove(); menu = null; active = -1; };
  const choose = (item) => {
    hidden.value = item.id; input.value = item.label; close();
    hidden.dispatchEvent(new Event('change', { bubbles: true }));
    f.onSelect?.(item);
  };
  const show = async () => {
    const q = input.value.trim();
    let result = [];
    try { result = await f.lookup.fetch(q); } catch { result = []; }
    items = result;
    if (!menu) { menu = document.createElement('div'); menu.className = 'lookup-menu'; box.appendChild(menu); }
    render(menu, items.length ? items.map((it, i) => html`<div class="lookup-item ${i === active ? 'active' : ''}" data-i="${i}"><span>${it.label}</span>${it.hint ? html`<small>${it.hint}</small>` : ''}</div>`)
      : html`<div class="lookup-empty">${q ? 'Tidak ditemukan.' : 'Ketik untuk mencari.'}</div>`);
    if (f.lookup.create && q) {
      const add = document.createElement('div'); add.className = 'lookup-item'; add.dataset.create = '1';
      render(add, html`<span>${icon('plus', 'sm')} Buat “${q}”</span>`);
      menu.appendChild(add);
    }
  };
  const search = debounce(show, 220);
  input.addEventListener('focus', show);
  input.addEventListener('input', () => { hidden.value = ''; search(); });
  input.addEventListener('keydown', (e) => {
    if (!menu) return;
    if (e.key === 'ArrowDown') { active = Math.min(items.length - 1, active + 1); e.preventDefault(); $$('.lookup-item', menu).forEach((x, i) => x.classList.toggle('active', i === active)); }
    else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); e.preventDefault(); $$('.lookup-item', menu).forEach((x, i) => x.classList.toggle('active', i === active)); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(items[active]); }
    else if (e.key === 'Escape') { e.stopPropagation(); close(); }
  });
  box.addEventListener('mousedown', async (e) => {
    const it = e.target.closest('.lookup-item');
    if (!it) return;
    e.preventDefault();
    if (it.dataset.create) { const created = await f.lookup.create(input.value.trim()); if (created) choose(created); return; }
    choose(items[Number(it.dataset.i)]);
  });
  box.addEventListener('click', (e) => { if (e.target.closest('[data-lookup-clear]')) { hidden.value = ''; input.value = ''; hidden.dispatchEvent(new Event('change', { bubbles: true })); f.onSelect?.(null); input.focus(); } });
  input.addEventListener('blur', () => setTimeout(() => { close(); if (!hidden.value) input.value = ''; }, 150));
}

/** Collect values from a form root according to field specs. */
export function collect(root, fields) {
  const out = {};
  for (const f of fields) {
    const el = root.querySelector(`[name="${f.name}"]`);
    if (!el) continue;
    if (f.type === 'checkbox') out[f.name] = el.checked;
    else if (f.type === 'number') out[f.name] = el.value === '' ? '' : Number(el.value);
    else out[f.name] = el.value.trim();
  }
  return out;
}

export function validate(root, fields, values) {
  let ok = true;
  for (const f of fields) {
    const err = root.querySelector(`[data-err="${f.name}"]`);
    if (!err) continue;
    const missing = f.required && (values[f.name] === '' || values[f.name] === undefined || values[f.name] === null);
    err.textContent = missing ? `${f.label} wajib diisi.` : '';
    err.classList.toggle('hidden', !missing);
    if (missing) ok = false;
  }
  if (!ok) root.querySelector('.err:not(.hidden)')?.closest('.field')?.querySelector('input, select, textarea')?.focus();
  return ok;
}

// ---------------------------------------------------------- timeline
const EVENT_ICONS = {
  note: ['note', 'note'], created: ['plus', 'blue'], converted: ['arrow', 'good'], won: ['trophy', 'good'], archived: ['archive', ''], restored: ['restore', ''],
  posted: ['check', 'blue'], payment: ['money', 'good'], confirmed: ['checkCircle', 'good'], sent: ['send', 'blue'], approved: ['shield', 'good'],
  cancelled: ['xCircle', ''], delivered: ['truck', 'blue'], done: ['checkCircle', 'good'],
};
export function timeline(events) {
  if (!events?.length) return html`<p class="muted small" style="margin:6px 0">Belum ada riwayat.</p>`;
  return html`<ul class="timeline">${events.map((e) => {
    const key = Object.keys(EVENT_ICONS).find((k) => e.event_type === k || e.event_type.startsWith(k) || e.event_type.endsWith(k)) || '';
    const [ic, tone] = EVENT_ICONS[key] || ['clock', ''];
    return html`<li><span class="t-dot ${tone}">${icon(ic)}</span><div><div class="t-text">${e.summary}</div>
      <div class="t-meta">${e.actor_name || 'Sistem'} · <span title="${fmt.datetime(e.created_at)}">${fmt.ago(e.created_at)}</span>${e.payload?.link ? html` · <a href="${e.payload.link}">Buka</a>` : ''}</div></div></li>`;
  })}</ul>`;
}

// ------------------------------------------------------------- charts
export function barList(items, { value = 'value', label = 'label', format = (v) => fmt.number(v), color } = {}) {
  if (!items.length) return html`<p class="muted small">Belum ada data.</p>`;
  const max = Math.max(...items.map((i) => Number(i[value]) || 0), 1);
  return html`<div class="bars">${items.map((i) => html`<div class="bar-row"><span class="ellipsis" title="${i[label]}">${i[label]}</span>
    <div class="bar-track"><div class="bar-fill" style="width:${Math.max(2, ((Number(i[value]) || 0) / max) * 100)}%;${color ? `background:${color}` : ''}"></div></div>
    <span class="num nowrap">${format(i[value], i)}</span></div>`)}</div>`;
}

export function columnChart(rows, series, { label = (r) => r.label, format = (v) => fmt.number(v) } = {}) {
  const max = Math.max(1, ...rows.flatMap((r) => series.map((s) => Number(r[s.key]) || 0)));
  return html`<div class="colchart" role="img" aria-label="Grafik kolom">${rows.map((r) => html`<div class="cc-group"><div class="cc-bars">${series.map((s) => html`<div class="cc-bar ${s.cls}" style="height:${((Number(r[s.key]) || 0) / max) * 100}%" title="${s.label}: ${format(r[s.key])}"></div>`)}</div><span class="cc-label">${label(r)}</span></div>`)}</div>
    <div class="legend" style="margin-top:10px">${series.map((s) => html`<span><i class="${s.cls}"></i>${s.label}</span>`)}</div>`;
}

// ------------------------------------------------------ module helpers
export function moduleIcon(m, size = '') {
  return html`<span class="mod-icon c-${m.color || 'blue'} ${size}">${icon(m.icon || 'grid')}</span>`;
}

export function lookupFetcher(url, map = (r) => r) {
  return async (q) => (await api(url + (url.includes('?') ? '&' : '?') + 'q=' + encodeURIComponent(q))).data.map(map);
}

export function tabs(items, active) {
  return html`<div class="tabs" role="tablist">${items.map((t) => html`<button class="tab ${t.key === active ? 'on' : ''}" role="tab" data-tab="${t.key}" aria-selected="${t.key === active}">${t.label}${t.count !== undefined ? html` <span class="badge plain" style="margin-left:4px">${t.count}</span>` : ''}</button>`)}</div>`;
}

export { qs };

// ------------------------------------------------------------ trend chart
// Validated categorical order (ORVA blue, orange, teal): light surface, CVD-safe.
export const CHART_COLORS = ['#4263D6', '#D0632A', '#0E8C7E'];
const niceStep = (span) => { const raw = span / 4; const mag = 10 ** Math.floor(Math.log10(raw || 1)); return [1, 2, 2.5, 5, 10].map((f) => f * mag).find((s) => s >= raw) || raw; };

/**
 * Monthly trend chart (SVG): grouped columns (<=24px, rounded data-end,
 * zero baseline, negatives grow down) or a 2px line. Hover shows a tooltip;
 * a legend appears for 2+ series; the same data is available as a table.
 * rows: [{ label, <seriesKey>: number }], series: [{ key, label }]
 */
export function trendChart(rows, series, { kind = 'column', format = (v) => fmt.number(v), label = (r) => r.label, height = 220 } = {}) {
  if (!rows.length) return html`<p class="muted small">Belum ada data.</p>`;
  const W = 640; const H = height; const pad = { l: 64, r: 12, t: 12, b: 28 };
  const vals = rows.flatMap((r) => series.map((s) => Number(r[s.key]) || 0));
  let lo = Math.min(0, ...vals); let hi = Math.max(0, ...vals);
  if (hi === lo) hi = lo + 1;
  const step = niceStep(hi - lo); lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - (v - lo) / (hi - lo));
  const band = (W - pad.l - pad.r) / rows.length;
  const ticks = []; for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  const colW = Math.min(24, Math.max(4, (band - 8) / series.length - 2));
  const groupW = colW * series.length + 2 * (series.length - 1);
  const col = (r, i) => series.map((s, j) => {
    const v = Number(r[s.key]) || 0; if (!v) return '';
    const x = pad.l + band * i + (band - groupW) / 2 + j * (colW + 2);
    const y0 = y(0); const y1 = y(v); const top = Math.min(y0, y1); const h = Math.max(1, Math.abs(y1 - y0));
    const rr = Math.min(4, h, colW / 2);
    // Rounded at the data end only (top for positives, bottom for negatives).
    const d = v >= 0
      ? `M${x},${y0} V${top + rr} Q${x},${top} ${x + rr},${top} H${x + colW - rr} Q${x + colW},${top} ${x + colW},${top + rr} V${y0} Z`
      : `M${x},${y0} V${top + h - rr} Q${x},${top + h} ${x + rr},${top + h} H${x + colW - rr} Q${x + colW},${top + h} ${x + colW},${top + h - rr} V${y0} Z`;
    return `<path d="${d}" fill="${CHART_COLORS[j % 3]}"/>`;
  }).join('');
  const line = series.map((s, j) => {
    const pts = rows.map((r, i) => `${pad.l + band * i + band / 2},${y(Number(r[s.key]) || 0)}`);
    return `<polyline points="${pts.join(' ')}" fill="none" stroke="${CHART_COLORS[j % 3]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`
      + `<circle cx="${pad.l + band * (rows.length - 1) + band / 2}" cy="${y(Number(rows.at(-1)[s.key]) || 0)}" r="4" fill="${CHART_COLORS[j % 3]}" stroke="#fff" stroke-width="2"/>`;
  }).join('');
  const every = Math.ceil(rows.length / 12);
  const svg = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="width:100%;height:${H}px;display:block" role="img" aria-label="Grafik">
    ${ticks.map((t) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(t)}" y2="${y(t)}" stroke="${t === 0 ? '#9aa3b5' : '#e8ebf1'}" stroke-width="1" vector-effect="non-scaling-stroke"/>`).join('')}
    ${kind === 'line' ? line : rows.map(col).join('')}
    ${rows.map((r, i) => `<rect x="${pad.l + band * i}" y="${pad.t}" width="${band}" height="${H - pad.t - pad.b}" fill="transparent" data-tip="${i}"/>`).join('')}
  </svg>`;
  const tipData = rows.map((r) => ({ t: label(r), v: series.map((s) => [s.label, format(Number(r[s.key]) || 0), CHART_COLORS[series.indexOf(s) % 3]]) }));
  return html`<div class="tchart" data-tips="${JSON.stringify(tipData)}">
    <div class="tchart-plot"><div class="tchart-y">${ticks.slice().reverse().map((t) => html`<span style="top:${(y(t) / H) * 100}%">${format(t)}</span>`)}</div>${raw(svg)}<div class="tchart-tip hidden"></div></div>
    <div class="tchart-x">${rows.map((r, i) => html`<span style="left:${((pad.l + band * i + band / 2) / W) * 100}%">${i % every === 0 ? label(r) : ''}</span>`)}</div>
    ${series.length > 1 ? html`<div class="legend" style="margin-top:6px">${series.map((s, j) => html`<span><i style="background:${CHART_COLORS[j % 3]}"></i>${s.label}</span>`)}</div>` : ''}
    <details class="tchart-table"><summary class="small muted">Lihat tabel</summary><table class="data"><thead><tr><th>Periode</th>${series.map((s) => html`<th class="num">${s.label}</th>`)}</tr></thead><tbody>${rows.map((r) => html`<tr><td>${label(r)}</td>${series.map((s) => html`<td class="num">${format(Number(r[s.key]) || 0)}</td>`)}</tr>`)}</tbody></table></details></div>`;
}

// One delegated hover handler for every trend chart.
if (typeof document !== 'undefined' && !window.__orvaChartTips) {
  window.__orvaChartTips = true;
  document.addEventListener('mousemove', (e) => {
    const box = e.target.closest?.('.tchart');
    document.querySelectorAll('.tchart-tip:not(.hidden)').forEach((t) => { if (!box || !box.contains(t)) t.classList.add('hidden'); });
    const hit = e.target.closest?.('[data-tip]'); if (!box || !hit) { box?.querySelector('.tchart-tip')?.classList.add('hidden'); return; }
    const tips = JSON.parse(box.dataset.tips); const d = tips[Number(hit.dataset.tip)]; const tip = box.querySelector('.tchart-tip');
    tip.innerHTML = `<b>${esc(d.t)}</b>${d.v.map(([l, v, c]) => `<div><i style="background:${c}"></i>${esc(l)}: <b>${esc(v)}</b></div>`).join('')}`;
    const plot = box.querySelector('.tchart-plot').getBoundingClientRect();
    tip.style.left = `${Math.min(e.clientX - plot.left + 12, plot.width - 180)}px`; tip.style.top = `${Math.max(0, e.clientY - plot.top - 10)}px`;
    tip.classList.remove('hidden');
  });
}

// ------------------------------------------------------- auto paging
// Static tables (detail lists, reports) with more than AUTO_PAGE rows get a
// search box and paging in the browser. Server lists use DataTable instead.
// Skipped: DataTable bodies, editable rows (inputs), and [data-no-dt] tables.
const AUTO_PAGE = 15;
function autoPaint(t) {
  const st = t._dt; const rows = [...t.tBodies[0].rows].filter((r) => !r.querySelector('td[colspan]'));
  const big = rows.length > AUTO_PAGE;
  st.bar.classList.toggle('hidden', !big); st.foot.classList.toggle('hidden', !big);
  if (!big) { rows.forEach((r) => { r.hidden = false; }); return; }
  const match = rows.filter((r) => !st.q || r.textContent.toLowerCase().includes(st.q));
  const pages = Math.max(1, Math.ceil(match.length / AUTO_PAGE)); st.page = Math.min(st.page, pages);
  rows.forEach((r) => { r.hidden = true; });
  match.slice((st.page - 1) * AUTO_PAGE, st.page * AUTO_PAGE).forEach((r) => { r.hidden = false; });
  render(st.foot, html`<span>${match.length ? `${(st.page - 1) * AUTO_PAGE + 1}–${Math.min(st.page * AUTO_PAGE, match.length)} dari ${fmt.number(match.length)}` : 'Tidak ada yang cocok'}</span>
    <div class="row"><button class="btn sm" data-auto-pg="${st.page - 1}" ${st.page <= 1 ? raw('disabled') : ''}>${icon('chevron', 'sm')} Sebelumnya</button><span class="muted small">Hal. ${st.page} / ${pages}</span><button class="btn sm" data-auto-pg="${st.page + 1}" ${st.page >= pages ? raw('disabled') : ''}>Berikutnya</button></div>`);
}
export function autoTables(root) {
  for (const t of root.querySelectorAll('table.data')) {
    const body = t.tBodies[0];
    if (!body || body.hasAttribute('data-body') || t.closest('[data-no-dt]') || body.querySelector('input, select, textarea')) continue;
    if (!t._dt) {
      const wrap = t.closest('.table-wrap') || t;
      const bar = document.createElement('div'); bar.className = 'auto-dt-bar hidden';
      render(bar, html`<div class="search-input">${icon('search', 'sm')}<input class="input sm" type="search" placeholder="Cari di tabel…" aria-label="Cari di tabel"></div>`);
      const foot = document.createElement('div'); foot.className = 'pager auto-dt-pager hidden';
      wrap.before(bar); wrap.after(foot);
      t._dt = { page: 1, q: '', bar, foot };
      bar.querySelector('input').addEventListener('input', (e) => { t._dt.q = e.target.value.toLowerCase(); t._dt.page = 1; autoPaint(t); });
      foot.addEventListener('click', (e) => { const b = e.target.closest('[data-auto-pg]'); if (b && !b.disabled) { t._dt.page = Number(b.dataset.autoPg); autoPaint(t); } });
      new MutationObserver(() => autoPaint(t)).observe(body, { childList: true });
    }
    autoPaint(t);
  }
}
