// Lab & Docs views: catalog grid with filters, item editor and reader.
import { html, raw, render, icon, api, fmt, toast, toastError, confirmDialog, busy, navigate, query, setQuery, $, $$, freshView } from '../core.js';
import { pageHeader, badge, emptyState, errorState, loadingBlock, tabs } from '../components.js';
import { registerNav, can } from '../shell.js';

const M = 'lab';
const KIND = { project: 'Project', experiment: 'Eksperimen', article: 'Dokumentasi' };
const STATUS = { idea: ['Ide', ''], in_progress: ['Dalam pengembangan', 'blue'], live: ['Live', 'green'], archived: ['Arsip', ''] };
registerNav(M, [{ items: [{ label: 'Katalog', href: '/lab', icon: 'target', match: /^\/lab(\/(?!new).*)?$/ }, { label: 'Item baru', href: '/lab/new', icon: 'plus' }] }]);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Same light markup as the public page: paragraphs, ## headings, - lists, [label](url), **bold**. */
function renderBody(body) {
  const inline = (s) => esc(s).replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, l, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${l}</a>`).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  return String(body || '').replace(/\r\n?/g, '\n').split(/\n{2,}/).map((b) => b.trim()).filter(Boolean).map((b) => {
    const lines = b.split('\n');
    if (/^##\s+/.test(b)) return `<h3>${inline(b.replace(/^##\s+/, ''))}</h3>`;
    if (lines.every((l) => /^[-*]\s+/.test(l))) return `<ul>${lines.map((l) => `<li>${inline(l.replace(/^[-*]\s+/, ''))}</li>`).join('')}</ul>`;
    return `<p>${lines.map(inline).join('<br>')}</p>`;
  }).join('');
}

export async function catalog(el) {
  el = freshView(el);
  const kind = query().kind || 'all'; const q = query().q || '';
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Lab & Docs' }], title: 'Lab & Docs', description: 'Project, eksperimen dan dokumentasi. Item yang dipublikasikan tampil di katalog publik.',
    actions: html`<a class="btn" data-public target="_blank" rel="noopener" hidden>${icon('link', 'sm')} Katalog publik</a>${can(M, 'create') ? html`<a class="btn primary" href="/lab/new">${icon('plus', 'sm')} Item baru</a>` : ''}` })}
    <div class="card" style="margin-bottom:16px">${tabs([{ key: 'all', label: 'Semua' }, ...Object.entries(KIND).map(([key, label]) => ({ key, label }))], kind)}<div class="toolbar"><div class="search-input">${icon('search', 'sm')}<input class="input sm" type="search" data-q value="${q}" placeholder="Cari judul, isi atau tag…"></div></div></div>
    <div data-grid>${loadingBlock()}</div></div>`);
  $$('[data-tab]', el).forEach((b) => b.addEventListener('click', () => { setQuery({ kind: b.dataset.tab === 'all' ? '' : b.dataset.tab }); catalog(el); }));
  let t; $('[data-q]', el).addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { setQuery({ q: e.target.value }); load(); }, 300); });
  const load = async () => {
    let r;
    try { r = await api(`/api/lab/items?${new URLSearchParams({ kind: kind === 'all' ? '' : kind, q: $('[data-q]', el).value })}`); } catch (err) { render($('[data-grid]', el), errorState(err.message)); return; }
    const pub = $('[data-public]', el); pub.href = r.public_path; pub.hidden = !r.data.some((x) => x.published);
    render($('[data-grid]', el), r.data.length ? html`<div class="grid g-3">${r.data.map((x) => html`<a class="card lab-card" href="/lab/${x.id}"><div class="row" style="justify-content:space-between;gap:8px"><span class="small muted">${KIND[x.kind]}${x.category ? ` · ${x.category}` : ''}</span>${badge(...STATUS[x.status])}</div>
      <b class="lab-title">${x.title}</b><span class="muted small lab-sum">${x.summary || '—'}</span>
      <div class="row wrap" style="gap:4px;margin-top:auto">${x.published ? html`<span class="badge green">Publik</span>` : ''}${x.tags.slice(0, 4).map((g) => html`<span class="badge plain">#${g}</span>`)}</div></a>`)}</div>`
      : html`<div class="card">${emptyState({ icon: 'target', title: 'Belum ada item', text: 'Catat project, eksperimen atau dokumentasi teknis di sini.' })}</div>`);
  };
  load();
}

async function editor(el, existing = null) {
  el = freshView(el);
  const x = existing || { kind: 'project', title: '', slug: '', category: '', summary: '', body: '', url: '', repo_url: '', status: 'in_progress', tags: [], published: false, sort_order: 100 };
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Lab & Docs', href: '/lab' }, { label: existing ? existing.title : 'Baru' }], title: existing ? 'Ubah item' : 'Item baru',
    actions: html`<a class="btn" href="${existing ? `/lab/${existing.id}` : '/lab'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:12px"></div>
    <div class="grid g-main"><div class="card"><div class="card-body"><div class="form-grid">
      <div class="field full"><label>Judul<span class="req">*</span></label><input class="input" name="title" maxlength="160" value="${x.title}"></div>
      <div class="field full"><label>Ringkasan</label><input class="input" name="summary" maxlength="400" value="${x.summary}"></div>
      <div class="field full"><label>Isi / dokumentasi</label><textarea class="input" name="body" rows="16" maxlength="50000">${x.body}</textarea><span class="help">Paragraf dipisah baris kosong · <code>## Judul bagian</code> · <code>- butir</code> · <code>[teks](https://…)</code> · <code>**tebal**</code></span></div>
    </div></div></div>
    <div class="card"><div class="card-body"><div class="form-grid">
      <div class="field full"><label>Jenis</label><select class="input" name="kind">${Object.entries(KIND).map(([k, l]) => html`<option value="${k}" ${k === x.kind ? raw('selected') : ''}>${l}</option>`)}</select></div>
      <div class="field full"><label>Status</label><select class="input" name="status">${Object.entries(STATUS).map(([k, [l]]) => html`<option value="${k}" ${k === x.status ? raw('selected') : ''}>${l}</option>`)}</select></div>
      <div class="field full"><label>Kategori</label><input class="input" name="category" maxlength="80" value="${x.category}" placeholder="mis. IoT, Operations"></div>
      <div class="field full"><label>Tautan demo / website</label><input class="input" name="url" type="url" value="${x.url}"></div>
      <div class="field full"><label>Repository</label><input class="input" name="repo_url" type="url" value="${x.repo_url}"></div>
      <div class="field full"><label>Tag</label><input class="input" name="tags" value="${x.tags.join(', ')}"></div>
      <div class="field"><label>Slug URL</label><input class="input" name="slug" maxlength="80" value="${x.slug}" placeholder="otomatis"></div>
      <div class="field"><label>Urutan</label><input class="input num" type="number" name="sort_order" value="${x.sort_order}"></div>
      <div class="field full"><label class="row"><input type="checkbox" name="published" ${x.published ? raw('checked') : ''}> Tampilkan di katalog publik</label></div>
    </div></div></div></div></div>`);
  const v = (n) => $(`[name=${n}]`, el);
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const body = Object.fromEntries(['title', 'summary', 'body', 'kind', 'status', 'category', 'url', 'repo_url', 'tags', 'slug'].map((k) => [k, v(k).value]));
      body.sort_order = Number(v('sort_order').value || 100); body.published = v('published').checked;
      const r = await api(`/api/lab/items${existing ? '/' + existing.id : ''}`, { method: existing ? 'PUT' : 'POST', body });
      toast('Tersimpan'); navigate(`/lab/${existing ? existing.id : r.data.id}`, { replace: true });
    } catch (err) { const b = $('[data-err]', el); b.textContent = err.message; b.classList.remove('hidden'); window.scrollTo({ top: 0 }); }
  }));
}

export async function item(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let x;
  try { x = (await api(`/api/lab/items/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: [{ label: 'Lab & Docs', href: '/lab' }, { label: x.title }], title: x.title, description: x.summary,
    actions: html`${x.url ? html`<a class="btn" href="${x.url}" target="_blank" rel="noopener">${icon('link', 'sm')} Buka</a>` : ''}${x.repo_url ? html`<a class="btn" href="${x.repo_url}" target="_blank" rel="noopener">Repository</a>` : ''}${can(M, 'update') ? html`<a class="btn" href="/lab/${x.id}/edit">${icon('edit', 'sm')} Ubah</a>` : ''}${can(M, 'delete') ? html`<button class="btn ghost" data-del aria-label="Hapus">${icon('trash', 'sm')}</button>` : ''}` })}
    <div class="row wrap" style="gap:6px;margin-bottom:12px"><span class="badge plain">${KIND[x.kind]}</span>${badge(...STATUS[x.status])}${x.published ? html`<span class="badge green">Publik</span>` : ''}${x.category ? html`<span class="badge plain">${x.category}</span>` : ''}${x.tags.map((g) => html`<span class="badge plain">#${g}</span>`)}<span class="muted small">diperbarui ${fmt.ago(x.updated_at)}</span></div>
    <div class="card"><div class="card-body lab-body">${x.body ? raw(renderBody(x.body)) : html`<p class="muted">Belum ada isi.</p>`}</div></div></div>`);
  $('[data-del]', el)?.addEventListener('click', async () => {
    if (!await confirmDialog({ title: `Hapus ${x.title}?`, message: 'Item akan dihapus dari katalog (juga katalog publik).', confirmLabel: 'Hapus', danger: true })) return;
    try { await api(`/api/lab/items/${x.id}`, { method: 'DELETE' }); toast('Dihapus'); navigate('/lab'); } catch (err) { toastError(err); }
  });
}

export function routes(route, guard) {
  route('/lab', guard(M, catalog));
  route('/lab/new', guard(M, (el) => editor(el), 'create'));
  route('/lab/:id', guard(M, (el, p) => item(el, p.id)));
  route('/lab/:id/edit', guard(M, async (el, p) => editor(el, (await api(`/api/lab/items/${p.id}`)).data), 'update'));
}
