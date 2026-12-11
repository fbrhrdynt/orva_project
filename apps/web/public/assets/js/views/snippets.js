// Snippets views: searchable list, editor (new/edit) and read view with copy,
// download and public sharing.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, confirmDialog, busy, navigate, query, $, freshView } from '../core.js';
import { pageHeader, badge, DataTable, errorState, loadingBlock } from '../components.js';
import { registerNav, can } from '../shell.js';

const M = 'snippets';
const VIS = { private: ['Pribadi', ''], organization: ['Organisasi', 'blue'], public: ['Publik', 'green'] };
const VIS_HELP = { private: 'Hanya Anda.', organization: 'Semua anggota organisasi yang punya akses Snippets.', public: 'Siapa pun yang punya tautan. Jangan simpan password atau API key.' };
const EXT = { javascript: 'js', typescript: 'ts', python: 'py', sql: 'sql', bash: 'sh', json: 'json', yaml: 'yml', html: 'html', css: 'css', php: 'php', java: 'java', go: 'go', rust: 'rs', csharp: 'cs', cpp: 'cpp', c: 'c', kotlin: 'kt', swift: 'swift', ruby: 'rb', dart: 'dart', markdown: 'md', xml: 'xml', dockerfile: 'Dockerfile', nginx: 'conf', powershell: 'ps1' };
registerNav(M, [{ items: [{ label: 'Semua snippet', href: '/snippets', icon: 'note', match: /^\/snippets\/?$/ }, { label: 'Snippet saya', href: '/snippets?mine=1', icon: 'user', match: /^$/ }] }]);
const copy = async (t, msg = 'Disalin') => { try { await navigator.clipboard.writeText(t); toast(msg); } catch { toastError(new Error('Tidak dapat menyalin otomatis.')); } };
let LANGS = null;
const langs = async () => (LANGS ||= (await api('/api/snippets/languages')).data);

export async function list(el) {
  el = freshView(el);
  const mine = query().mine === '1';
  const L = await langs();
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Snippets' }], title: mine ? 'Snippet saya' : 'Snippets', description: 'Potongan kode, query dan catatan teknis tim.',
    actions: can(M, 'create') ? html`<a class="btn primary" href="/snippets/new">${icon('plus', 'sm')} Snippet baru</a>` : '' })}<div data-table></div></div>`);
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari judul, isi atau tag…',
    filters: [{ key: 'language', label: 'Bahasa', options: L.map((l) => ({ value: l, label: l })) }, { key: 'visibility', label: 'Visibilitas', options: Object.entries(VIS).map(([value, [label]]) => ({ value, label })) }],
    columns: [
      { label: 'Snippet', render: (x) => html`<a class="primary-text" href="/snippets/${x.id}">${x.title}</a><div class="secondary-text ellipsis" style="max-width:520px">${x.description || x.preview.split('\n')[0]}</div>` },
      { label: 'Bahasa', render: (x) => html`<span class="badge plain">${x.language}</span>` },
      { label: 'Tag', render: (x) => x.tags.map((t) => html`<span class="badge plain" style="margin-right:4px">#${t}</span>`) },
      { label: 'Visibilitas', render: (x) => badge(...VIS[x.visibility]) },
      { label: 'Oleh', render: (x) => html`${x.created_by_name || '—'}<div class="secondary-text">${fmt.ago(x.updated_at)}</div>` },
    ],
    fetch: (p, signal) => api('/api/snippets/snippets' + qs({ ...p, mine: mine ? '1' : '' }), { signal }),
    rowLink: (x) => `/snippets/${x.id}`,
    empty: { icon: 'note', title: 'Belum ada snippet', text: 'Simpan potongan kode yang sering dipakai supaya mudah dicari dan dibagikan.' },
  });
}

async function editor(el, existing = null) {
  el = freshView(el);
  const L = await langs();
  const x = existing || { title: '', language: 'plaintext', description: '', content: '', tags: [], visibility: 'private' };
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Snippets', href: '/snippets' }, { label: existing ? existing.title : 'Baru' }], title: existing ? 'Ubah snippet' : 'Snippet baru',
    actions: html`<a class="btn" href="${existing ? `/snippets/${existing.id}` : '/snippets'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:12px"></div>
    <div class="card"><div class="card-body"><div class="form-grid">
      <div class="field full"><label>Judul<span class="req">*</span></label><input class="input" name="title" maxlength="160" value="${x.title}"></div>
      <div class="field"><label>Bahasa</label><select class="input" name="language">${L.map((l) => html`<option ${l === x.language ? raw('selected') : ''}>${l}</option>`)}</select></div>
      <div class="field"><label>Visibilitas</label><select class="input" name="visibility">${Object.entries(VIS).map(([k, [l]]) => html`<option value="${k}" ${k === x.visibility ? raw('selected') : ''}>${l}</option>`)}</select><span class="help" data-vis-help>${VIS_HELP[x.visibility]}</span></div>
      <div class="field"><label>Tag</label><input class="input" name="tags" value="${x.tags.join(', ')}" placeholder="pisahkan dengan koma"></div>
      <div class="field"><label>Deskripsi</label><input class="input" name="description" maxlength="1000" value="${x.description}"></div>
      <div class="field full"><label>Isi<span class="req">*</span> <span class="muted small" data-count></span></label><textarea class="input mono code-area" name="content" rows="20" spellcheck="false">${x.content}</textarea></div>
    </div></div></div></div>`);
  const v = (n) => $(`[name=${n}]`, el);
  const count = () => { $('[data-count]', el).textContent = `${fmt.number(v('content').value.length)} / 100.000 karakter`; };
  v('content').addEventListener('input', count); count();
  v('content').addEventListener('keydown', (e) => { if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); const t = e.target; const s = t.selectionStart; t.setRangeText('  ', s, t.selectionEnd, 'end'); } });
  v('visibility').addEventListener('change', () => { $('[data-vis-help]', el).textContent = VIS_HELP[v('visibility').value]; });
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const body = { title: v('title').value, language: v('language').value, visibility: v('visibility').value, tags: v('tags').value, description: v('description').value, content: v('content').value };
      const r = await api(`/api/snippets/snippets${existing ? '/' + existing.id : ''}`, { method: existing ? 'PUT' : 'POST', body });
      toast('Snippet disimpan'); navigate(`/snippets/${existing ? existing.id : r.data.id}`, { replace: true });
    } catch (err) { const b = $('[data-err]', el); b.textContent = err.message; b.classList.remove('hidden'); window.scrollTo({ top: 0 }); }
  }));
}

export async function view(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let x;
  try { x = (await api(`/api/snippets/snippets/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const lines = x.content.split('\n').length;
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Snippets', href: '/snippets' }, { label: x.title }], title: x.title, description: x.description,
    actions: html`<button class="btn" data-copy>${icon('copy', 'sm')} Salin isi</button><button class="btn" data-dl>${icon('download', 'sm')} Unduh</button>
      ${x.can_edit && can(M, 'update') ? html`<a class="btn" href="/snippets/${x.id}/edit">${icon('edit', 'sm')} Ubah</a>` : ''}${x.can_edit && can(M, 'delete') ? html`<button class="btn ghost" data-del aria-label="Hapus">${icon('trash', 'sm')}</button>` : ''}` })}
    <div class="row wrap" style="margin-bottom:12px;gap:8px">${badge(...VIS[x.visibility])}<span class="badge plain">${x.language}</span>${x.tags.map((t) => html`<span class="badge plain">#${t}</span>`)}<span class="muted small">${x.created_by_name || ''} · diperbarui ${fmt.ago(x.updated_at)} · ${fmt.number(lines)} baris</span></div>
    ${x.public_url ? html`<div class="callout" style="margin-bottom:12px">${icon('link', 'sm')} Dibagikan publik: <a href="${x.public_url}" target="_blank" rel="noopener">${x.public_url}</a> <button class="btn sm" data-copy-url>Salin tautan</button> <span class="muted small">· ${fmt.number(x.public_views)} kali dilihat</span></div>` : ''}
    <div class="card"><pre class="code-view"><code>${x.content.split('\n').map((l, i) => html`<span class="ln">${i + 1}</span>${l}\n`)}</code></pre></div></div>`);
  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-copy]')) copy(x.content, 'Isi snippet disalin');
    if (e.target.closest('[data-copy-url]')) copy(x.public_url, 'Tautan disalin');
    if (e.target.closest('[data-dl]')) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([x.content], { type: 'text/plain' })); const ext = EXT[x.language]; a.download = ext === 'Dockerfile' ? 'Dockerfile' : `${x.title.replace(/[^\w-]+/g, '-').slice(0, 60)}.${ext || 'txt'}`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 3000); }
    if (e.target.closest('[data-del]') && await confirmDialog({ title: 'Hapus snippet?', message: x.public_url ? 'Tautan publik juga akan berhenti berfungsi.' : 'Snippet akan dihapus permanen.', confirmLabel: 'Hapus', danger: true })) {
      try { await api(`/api/snippets/snippets/${x.id}`, { method: 'DELETE' }); toast('Snippet dihapus'); navigate('/snippets'); } catch (err) { toastError(err); }
    }
  });
}

export function routes(route, guard) {
  route('/snippets', guard(M, list));
  route('/snippets/new', guard(M, (el) => editor(el), 'create'));
  route('/snippets/:id', guard(M, (el, p) => view(el, p.id)));
  route('/snippets/:id/edit', guard(M, async (el, p) => editor(el, (await api(`/api/snippets/snippets/${p.id}`)).data), 'update'));
}
