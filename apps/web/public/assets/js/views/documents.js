// Documents views: overview, document library with folder tree, document
// form & upload, document detail (preview, versions, approval, history),
// approval inbox and folder management.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, openModal, openMenu, confirmDialog, busy, navigate, query, setQuery, $, $$, today, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, formFields, collect, validate, bindLookups, attachLookup, lookupFetcher, timeline, emptyState, errorState, loadingBlock, tabs } from '../components.js';
import { registerNav, can, state, actionAllowed } from '../shell.js';

const M = 'documents';
const crumbs = (...rest) => [{ label: 'Documents', href: '/documents' }, ...rest];
const STATUS = { draft: ['Draft', ''], in_review: ['Menunggu persetujuan', 'amber'], approved: ['Disetujui', 'green'], rejected: ['Ditolak', 'red'], archived: ['Diarsipkan', ''] };
const TYPE = { contract: 'Kontrak / perjanjian', policy: 'Kebijakan', sop: 'SOP / prosedur', letter: 'Surat', certificate: 'Sertifikat / izin', report: 'Laporan', form: 'Formulir', other: 'Lainnya' };
const MODE = { all: 'Semua harus setuju', any: 'Cukup satu yang setuju', sequence: 'Berurutan (satu per satu)' };
const STEP = { waiting: ['Menunggu giliran', ''], pending: ['Menunggu', 'amber'], approved: ['Setuju', 'green'], rejected: ['Menolak', 'red'], skipped: ['Dilewati', ''] };
const MAX = 20 * 1024 * 1024;
const PREVIEW = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain']);
const size = (b) => (b >= 1048576 ? `${fmt.number(b / 1048576, 1)} MB` : `${fmt.number(Math.max(1, Math.round(b / 1024)))} KB`);
const errBox = (root, err) => { const b = $('[data-err]', root); if (!b) { toastError(err); return; } b.textContent = err.message; b.classList.remove('hidden'); };
const expiryBadge = (d) => { if (!d.expiry_date || d.status === 'archived') return ''; const left = Math.round((Date.parse(d.expiry_date) - Date.parse(today())) / 86400000); return left < 0 ? badge('Lewat masa berlaku', 'red') : left <= 30 ? badge(`Berakhir ${left} hari lagi`, 'amber') : ''; };

registerNav(M, [
  { items: [{ label: 'Overview', href: '/documents', icon: 'home', match: /^\/documents\/?$/ }] },
  { label: 'Dokumen', items: [{ label: 'Semua dokumen', href: '/documents/list', icon: 'file', match: /^\/documents\/(list|new|[0-9a-f-]{36})/ }, { label: 'Persetujuan saya', href: '/documents/approvals', icon: 'check' }] },
]);

/** Upload a file as a new version (raw body, name in the query). */
async function uploadFile(id, file, note = '') {
  if (file.size > MAX) throw new Error(`${file.name}: ukuran maksimal 20 MB.`);
  const res = await fetch(`/api/documents/documents/${id}/versions?name=${encodeURIComponent(file.name)}&note=${encodeURIComponent(note)}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Unggah gagal (${res.status}).`);
  return data.data;
}

// ---------------------------------------------------------------- overview
export async function overview(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Documents', description: 'Arsip dokumen perusahaan, persetujuan dan masa berlaku.',
    actions: can(M, 'create') ? html`<a class="btn primary" href="/documents/new">${icon('plus', 'sm')} Unggah dokumen</a>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  let o; let mine; let recent; let expiring;
  try { [o, mine, recent, expiring] = await Promise.all([api('/api/documents/overview'), api('/api/documents/approvals/mine'), api('/api/documents/documents?limit=8'), api('/api/documents/documents?status=expiring&limit=8')].map((p) => p.then((r) => r.data))); }
  catch (err) { render($('[data-body]', el), errorState(err.message)); return; }
  render($('[data-body]', el), html`
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Menunggu persetujuan Anda', value: fmt.number(o.my_approvals), tone: o.my_approvals ? 'warning' : '', link: '/documents/approvals', icon: 'check' })}
      ${kpiCard({ label: 'Dokumen aktif', value: fmt.number(o.total), hint: `${o.approved} disetujui · ${o.draft} draft`, link: '/documents/list', icon: 'file' })}
      ${kpiCard({ label: 'Dalam proses persetujuan', value: fmt.number(o.in_review), link: '/documents/list?status=in_review' })}
      ${kpiCard({ label: 'Akan / sudah berakhir', value: fmt.number(o.expired + o.expiring), hint: o.expired ? `${o.expired} lewat masa berlaku` : 'masa berlaku ≤ 30 hari', tone: o.expired ? 'danger' : o.expiring ? 'warning' : '', link: '/documents/list?status=expiring' })}
    </div>
    ${mine.length ? html`<div class="card" style="margin-bottom:16px"><div class="card-head"><h3>Perlu persetujuan Anda</h3></div><div class="card-body flush"><ul class="list-plain">${mine.map((x) => html`<li><a class="li-link" href="/documents/${x.id}"><span class="grow"><b>${x.title}</b><br><span class="muted small">${x.number} · versi ${x.version_no} · diajukan ${x.requested_by_name || ''} ${fmt.ago(x.requested_at)}</span></span>${x.due_date ? html`<span class="small" style="${x.due_date < today() ? 'color:var(--red)' : ''}">batas ${fmt.date(x.due_date)}</span>` : ''}</a></li>`)}</ul></div></div>` : ''}
    <div class="grid g-2">
      <div class="card"><div class="card-head"><h3>Baru diperbarui</h3><a class="btn sm ghost" href="/documents/list">Semua</a></div><div class="card-body flush">${recent.length ? html`<ul class="list-plain">${recent.map((d) => html`<li><a class="li-link" href="/documents/${d.id}"><span class="grow"><b>${d.title}</b><br><span class="muted small">${d.number}${d.folder_name ? ' · ' + d.folder_name : ''} · ${fmt.ago(d.updated_at)}</span></span>${badge(...STATUS[d.status])}</a></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada dokumen.</p>`}</div></div>
      <div class="card"><div class="card-head"><h3>Masa berlaku</h3></div><div class="card-body flush">${expiring.length ? html`<ul class="list-plain">${expiring.map((d) => html`<li><a class="li-link" href="/documents/${d.id}"><span class="grow"><b>${d.title}</b><br><span class="muted small">${d.counterparty || TYPE[d.doc_type]}</span></span><span style="text-align:right"><b>${fmt.date(d.expiry_date)}</b><br>${expiryBadge(d)}</span></a></li>`)}</ul>` : html`<p class="muted small" style="padding:14px 18px;margin:0">Tidak ada dokumen yang berakhir ≤ 30 hari.</p>`}</div></div>
    </div>`);
}

// ----------------------------------------------------------------- library
function folderTree(folders, active) {
  const children = (pid) => folders.filter((f) => (f.parent_id || null) === pid);
  const node = (f, depth) => html`<a class="sb-link ${active === f.id ? 'active' : ''}" href="/documents/list?folder_id=${f.id}" style="padding-left:${10 + depth * 14}px">${icon(f.restricted ? 'lock' : 'file', 'sm')}<span class="ellipsis grow">${f.name}</span><span class="muted small">${f.document_count}</span></a>${children(f.id).map((c) => node(c, depth + 1))}`;
  return html`<a class="sb-link ${!active ? 'active' : ''}" href="/documents/list">${icon('layers', 'sm')}<span class="grow">Semua dokumen</span></a><a class="sb-link ${active === 'none' ? 'active' : ''}" href="/documents/list?folder_id=none">${icon('file', 'sm')}<span class="grow">Tanpa folder</span></a>${children(null).map((f) => node(f, 0))}`;
}

export async function library(el) {
  el = freshView(el);
  const fr = await api('/api/documents/folders');
  const folders = fr.data; const active = query().folder_id || '';
  const current = folders.find((f) => f.id === active);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: current ? current.name : 'Semua dokumen' }), title: current ? current.name : 'Semua dokumen', description: current ? `${current.description || ''}${current.restricted ? ` Folder terbatas: ${current.members.map((m) => m.full_name).join(', ') || 'hanya administrator'}.` : ''}` : '',
    actions: html`${fr.can_manage ? html`<button class="btn" data-folder>${icon('plus', 'sm')} Folder</button>${current ? html`<button class="btn" data-edit-folder>${icon('edit', 'sm')} Folder</button>` : ''}` : ''}${can(M, 'create') ? html`<a class="btn primary" href="/documents/new${current ? `?folder_id=${current.id}` : ''}">${icon('plus', 'sm')} Unggah dokumen</a>` : ''}` })}
    <div class="grid" style="grid-template-columns:minmax(200px,240px) minmax(0,1fr);gap:16px;align-items:start" data-layout>
      <div class="card"><div class="card-head"><h3>Folder</h3></div><div class="card-body" style="padding:8px;display:flex;flex-direction:column;gap:2px">${folderTree(folders, active)}</div></div>
      <div data-table></div></div></div>`);
  if (window.matchMedia('(max-width: 760px)').matches) $('[data-layout]', el).style.gridTemplateColumns = '1fr';
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari judul, nomor, pihak terkait, tag, nama file…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'active', options: [{ value: 'active', label: 'Aktif' }, { value: 'in_review', label: 'Persetujuan' }, { value: 'approved', label: 'Disetujui' }, { value: 'expiring', label: 'Masa berlaku' }, { value: 'archived', label: 'Arsip' }] },
      { key: 'type', label: 'Jenis', options: Object.entries(TYPE).map(([value, label]) => ({ value, label })) }],
    columns: [
      { label: 'Dokumen', render: (d) => html`<span class="primary-text">${d.title}</span><div class="secondary-text">${d.number}${d.counterparty ? ' · ' + d.counterparty : ''}${d.tags?.length ? ' · ' + d.tags.map((t) => '#' + t).join(' ') : ''}</div>` },
      { label: 'Jenis / folder', render: (d) => html`${TYPE[d.doc_type]}<div class="secondary-text">${d.folder_name || 'Tanpa folder'}</div>` },
      { label: 'File', render: (d) => (d.file_name ? html`<span class="ellipsis small" style="max-width:200px;display:inline-block">${d.file_name}</span><div class="secondary-text">v${d.current_version} · ${size(d.size_bytes)}</div>` : html`<span class="muted small">belum ada file</span>`) },
      { label: 'Status', render: (d) => html`${badge(...STATUS[d.status])} ${expiryBadge(d)}` },
    ],
    fetch: (p, signal) => api('/api/documents/documents' + qs({ ...p, folder_id: active || undefined }), { signal }),
    rowLink: (d) => `/documents/${d.id}`,
    empty: { icon: 'file', title: 'Belum ada dokumen', text: 'Unggah kontrak, SOP, kebijakan, sertifikat atau surat perusahaan.' },
  });
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-folder]')) folderDrawer(null, folders, () => library(el));
    if (e.target.closest('[data-edit-folder]')) folderDrawer(current, folders, () => library(el));
  });
}

function userPicker(root, selected) {
  const box = $('[data-users]', root);
  const paint = () => render($('[data-chips]', box), selected.map((u, i) => html`<span class="badge plain" style="height:28px;gap:6px">${i + 1}. ${u.full_name}<button type="button" class="btn ghost sm icon" data-unpick="${u.id}" aria-label="Hapus" style="height:20px;width:20px">${icon('x', 'sm')}</button></span>`));
  attachLookup($('.lookup', box), { lookup: { fetch: lookupFetcher('/api/documents/users', (u) => ({ id: u.id, label: u.full_name, hint: u.email, raw: u })) }, onSelect: (it) => { if (!selected.some((x) => x.id === it.id)) selected.push(it.raw); $('[data-lookup-input]', box).value = ''; paint(); } });
  box.addEventListener('click', (e) => { const b = e.target.closest('[data-unpick]'); if (b) { selected.splice(selected.findIndex((x) => x.id === b.dataset.unpick), 1); paint(); } });
  paint();
}
const pickerHtml = (label, placeholder) => html`<div class="field full" data-users><label>${label}</label><div class="lookup"><input type="hidden"><input class="input" data-lookup-input placeholder="${placeholder}"></div><div class="row" data-chips style="flex-wrap:wrap;gap:6px;margin-top:8px"></div></div>`;

function folderDrawer(f, folders, done) {
  const members = f ? f.members.map((m) => ({ ...m })) : [];
  const options = folders.filter((x) => !f || x.id !== f.id);
  const d = openDrawer({ title: f ? `Ubah folder ${f.name}` : 'Folder baru', body: html`<div class="form-grid">
      <div class="field full"><label>Nama<span class="req">*</span></label><input class="input" name="name" maxlength="120" value="${f?.name || ''}"></div>
      <div class="field full"><label>Di dalam folder</label><select class="input" name="parent_id"><option value="">— (paling atas)</option>${options.map((x) => html`<option value="${x.id}" ${f?.parent_id === x.id ? raw('selected') : ''}>${x.name}</option>`)}</select></div>
      <div class="field full"><label>Deskripsi</label><input class="input" name="description" maxlength="500" value="${f?.description || ''}"></div>
      <div class="field full"><label class="row"><input type="checkbox" name="restricted" ${f?.restricted ? raw('checked') : ''}> <span>Folder terbatas: hanya anggota di bawah (dan administrator) yang dapat melihat isinya, termasuk subfolder</span></label></div>
      ${pickerHtml('Anggota folder terbatas', 'Cari pengguna…')}</div><div class="callout red hidden" data-err style="margin-top:10px"></div>`,
  footer: html`${f && !f.document_count ? html`<button class="btn ghost" data-del style="margin-right:auto">Hapus folder</button>` : ''}<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
  userPicker(d.el, members);
  const v = (n) => $(`[name=${n}]`, d.el);
  $('[data-ok]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try { await api(`/api/documents/folders${f ? '/' + f.id : ''}`, { method: f ? 'PUT' : 'POST', body: { name: v('name').value, parent_id: v('parent_id').value || null, description: v('description').value, restricted: v('restricted').checked, member_ids: members.map((m) => m.id) } }); d.close(); toast('Folder disimpan'); done(); } catch (err) { errBox(d.el, err); }
  }));
  $('[data-del]', d.el)?.addEventListener('click', async () => { try { await api(`/api/documents/folders/${f.id}`, { method: 'DELETE' }); d.close(); navigate('/documents/list'); } catch (err) { errBox(d.el, err); } });
}

// -------------------------------------------------------------------- form
async function documentForm(el, existing = null) {
  el = freshView(el);
  const folders = (await api('/api/documents/folders')).data;
  const fields = [
    { name: 'title', label: 'Judul', required: true, max: 200, full: true },
    { name: 'doc_type', label: 'Jenis', type: 'select', required: true, options: Object.entries(TYPE).map(([value, label]) => ({ value, label })) },
    { name: 'folder_id', label: 'Folder', type: 'select', options: folders.map((f) => ({ value: f.id, label: f.restricted ? `${f.name} (terbatas)` : f.name })) },
    { name: 'counterparty', label: 'Pihak terkait', max: 200, placeholder: 'mis. PT Mitra Sejahtera' },
    { name: 'tags', label: 'Tag', max: 400, placeholder: 'pisahkan dengan koma, mis. nda, vendor' },
    { name: 'effective_date', label: 'Berlaku mulai', type: 'date' }, { name: 'expiry_date', label: 'Berlaku sampai', type: 'date', help: 'Pemilik dan administrator diingatkan 30 hari sebelumnya.' },
    { name: 'description', label: 'Deskripsi', type: 'textarea', rows: 3 },
  ];
  const values = existing ? { ...existing, tags: (existing.tags || []).join(', ') } : { doc_type: 'other', folder_id: query().folder_id || '' };
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Semua dokumen', href: '/documents/list' }, { label: existing ? existing.number : 'Baru' }), title: existing ? `Ubah ${existing.title}` : 'Unggah dokumen',
    actions: html`<a class="btn" href="${existing ? `/documents/${existing.id}` : '/documents/list'}">Batal</a><button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    ${existing ? '' : html`<div class="card" style="margin-bottom:16px"><div class="card-body"><label class="dropzone" data-drop style="display:flex;flex-direction:column;align-items:center;gap:6px;padding:26px;border:2px dashed var(--line,#dce4ed);border-radius:12px;cursor:pointer;text-align:center">
      ${icon('download', 'sm')}<b data-file-label>Pilih atau seret file ke sini</b><span class="muted small">PDF, Word, Excel, gambar, dll. Maksimal 20 MB.</span><input type="file" data-file hidden></label></div></div>`}
    <div class="card"><div class="card-body" data-f>${formFields(fields, values)}</div></div></div>`);
  let file = null;
  const pick = (f) => { if (!f) return; if (f.size > MAX) { errBox(el, new Error(`${f.name}: ukuran maksimal 20 MB.`)); return; } file = f; $('[data-file-label]', el).textContent = `${f.name} · ${size(f.size)}`; const t = $('[name=title]', el); if (!t.value) t.value = f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '); };
  $('[data-file]', el)?.addEventListener('change', (e) => pick(e.target.files[0]));
  const drop = $('[data-drop]', el);
  drop?.addEventListener('dragover', (e) => { e.preventDefault(); drop.style.borderColor = 'var(--blue)'; });
  drop?.addEventListener('dragleave', () => { drop.style.borderColor = ''; });
  drop?.addEventListener('drop', (e) => { e.preventDefault(); drop.style.borderColor = ''; pick(e.dataTransfer.files[0]); });
  $('[data-save]', el).addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
    const f = $('[data-f]', el); const v = collect(f, fields); if (!validate(f, fields, v)) return;
    for (const k of Object.keys(v)) if (v[k] === '') v[k] = null;
    try {
      const r = await api(`/api/documents/documents${existing ? '/' + existing.id : ''}`, { method: existing ? 'PUT' : 'POST', body: v });
      const id = existing ? existing.id : r.data.id;
      if (file) await uploadFile(id, file);
      toast(existing ? 'Dokumen disimpan' : 'Dokumen diunggah'); navigate(`/documents/${id}`, { replace: true });
    } catch (err) { errBox(el, err); window.scrollTo({ top: 0 }); }
  }));
}
export const newDocument = (el) => documentForm(el);
export async function editDocument(el, id) { documentForm(el, (await api(`/api/documents/documents/${id}`)).data); }

// ------------------------------------------------------------------ detail
export async function documentView(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/documents/documents/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const tab = query().tab || 'preview';
  const reload = () => documentView(el, id);
  const cur = d.versions[0];
  const open = d.approvals.find((a) => a.status === 'pending');
  const A = [];
  if (d.my_step) A.push(html`<button class="btn" data-decide="reject">Tolak</button><button class="btn primary" data-decide="approve">${icon('check', 'sm')} Setujui</button>`);
  if (cur && actionAllowed('documents.documents.download')) A.push(html`<a class="btn" href="/api/documents/documents/${id}/versions/current/file" download>${icon('download', 'sm')} Unduh</a>`);
  if (d.can_edit && d.status !== 'in_review') A.push(html`<label class="btn">${icon('plus', 'sm')} Versi baru<input type="file" data-new-version hidden></label>`);
  if (d.can_edit && ['draft', 'rejected'].includes(d.status) && cur) A.push(html`<button class="btn primary" data-request>${icon('send', 'sm')} Ajukan persetujuan</button>`);
  const more = [];
  if (d.can_edit) more.push({ label: 'Ubah informasi', icon: 'edit', action: () => navigate(`/documents/${id}/edit`) });
  if (d.can_cancel_approval) more.push({ label: 'Batalkan pengajuan', icon: 'xCircle', action: () => api(`/api/documents/documents/${id}/approval/cancel`, { method: 'POST', body: {} }).then(() => { toast('Pengajuan dibatalkan'); reload(); }).catch(toastError) });
  if (d.can_approve && actionAllowed('documents.documents.archive') && d.status !== 'in_review') more.push(d.status === 'archived' ? { label: 'Pulihkan dari arsip', icon: 'restore', action: () => act('restore') } : { label: 'Arsipkan', icon: 'archive', action: () => act('archive') });
  if (d.can_delete && !d.approved_version) more.push({ label: 'Hapus dokumen', icon: 'trash', action: async () => { if (await confirmDialog({ title: `Hapus ${d.title}?`, message: 'Dokumen draft dan semua versinya dihapus permanen.', danger: true, confirmLabel: 'Hapus' })) act('delete'); } });
  const act = (a) => api(`/api/documents/documents/${id}/actions/${a}`, { method: 'POST', body: {} }).then(() => { toast(a === 'delete' ? 'Dokumen dihapus' : 'Disimpan'); if (a === 'delete') navigate('/documents/list'); else reload(); }).catch(toastError);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: d.folder ? d.folder.name : 'Semua dokumen', href: d.folder ? `/documents/list?folder_id=${d.folder.id}` : '/documents/list' }, { label: d.number }), title: d.title,
    description: [d.number, TYPE[d.doc_type], d.counterparty, d.owner ? `pemilik ${d.owner.full_name}` : ''].filter(Boolean).join(' · '), actions: html`${badge(...STATUS[d.status])}${A}${more.length ? html`<button class="btn ghost icon" data-more aria-label="Aksi lain">${icon('more', 'sm')}</button>` : ''}` })}
    ${d.my_step ? html`<div class="callout amber" style="margin-bottom:14px">${icon('alert', 'sm')} Dokumen ini menunggu persetujuan Anda (versi ${open.version_no}${open.due_date ? `, batas ${fmt.date(open.due_date)}` : ''}).${open.note ? html` Catatan pengaju: “${open.note}”` : ''}</div>` : ''}
    ${d.status === 'draft' && d.approved_version ? html`<div class="callout" style="margin-bottom:14px">${icon('info', 'sm')} Versi ${d.current_version} belum disetujui. Versi terakhir yang disetujui: ${d.approved_version}.</div>` : ''}
    <div class="grid g-4" style="margin-bottom:14px">
      ${kpiCard({ label: 'Versi saat ini', value: cur ? `v${d.current_version}` : '—', hint: cur ? `${cur.file_name} · ${size(cur.size_bytes)}` : 'belum ada file' })}
      ${kpiCard({ label: 'Disetujui', value: d.approved_version ? `v${d.approved_version}` : '—', hint: d.approved_version === d.current_version ? 'versi terbaru' : d.approved_version ? 'versi lama' : 'belum pernah disetujui' })}
      ${kpiCard({ label: 'Masa berlaku', value: d.expiry_date ? fmt.date(d.expiry_date) : 'Tidak dibatasi', hint: d.effective_date ? `mulai ${fmt.date(d.effective_date)}` : '' })}
      ${kpiCard({ label: 'Tag', value: d.tags.length ? d.tags.map((t) => '#' + t).join(' ') : '—', hint: d.folder ? `folder ${d.folder.name}` : 'tanpa folder' })}
    </div>
    ${tabs([{ key: 'preview', label: 'Pratinjau' }, { key: 'versions', label: 'Versi', count: d.versions.length }, { key: 'approvals', label: 'Persetujuan', count: d.approvals.length }, { key: 'history', label: 'Riwayat' }], tab)}<div data-body style="margin-top:14px"></div></div>`);
  $$('.tabs [data-tab]', el).forEach((b) => b.addEventListener('click', () => { setQuery({ tab: b.dataset.tab }); documentView(el, id); }));
  $('[data-more]', el)?.addEventListener('click', (e) => openMenu(e.currentTarget, more));
  const body = $('[data-body]', el);
  const viewUrl = (no) => `/api/documents/documents/${id}/versions/${no}/view`;
  if (tab === 'preview') {
    render(body, html`<div class="card">${!cur ? emptyState({ icon: 'file', title: 'Belum ada file', text: 'Unggah versi pertama dokumen ini.' })
      : !PREVIEW.has(cur.content_type) ? emptyState({ icon: 'file', title: cur.file_name, text: 'Pratinjau tersedia untuk PDF, gambar dan teks. Unduh file untuk membukanya.' })
      : cur.content_type.startsWith('image/') ? html`<div class="card-body" style="text-align:center"><img src="${viewUrl(cur.version_no)}" alt="${cur.file_name}" style="max-width:100%;max-height:75vh;border-radius:8px"></div>`
      : html`<iframe src="${viewUrl(cur.version_no)}" title="${cur.file_name}" style="width:100%;height:78vh;border:0;border-radius:12px;background:#fff"></iframe>`}
      ${d.description ? html`<div class="card-body small" style="white-space:pre-wrap;border-top:1px solid var(--line)">${d.description}</div>` : ''}</div>`);
  }
  if (tab === 'versions') render(body, html`<div class="card"><div class="table-wrap"><table class="data"><thead><tr><th>Versi</th><th>File</th><th>Diunggah</th><th>SHA-256</th><th></th></tr></thead><tbody>
    ${d.versions.map((v) => html`<tr><td><b>v${v.version_no}</b> ${v.version_no === d.approved_version ? badge('Disetujui', 'green') : ''}</td><td>${v.file_name}<div class="secondary-text">${size(v.size_bytes)}${v.note ? ' · ' + v.note : ''}</div></td><td class="nowrap">${fmt.datetime(v.created_at)}<div class="secondary-text">${v.uploaded_by_name || ''}</div></td>
      <td><code class="small" title="${v.sha256}">${v.sha256.slice(0, 12)}…</code></td><td class="nowrap">${PREVIEW.has(v.content_type) ? html`<a class="btn sm ghost" href="${viewUrl(v.version_no)}" target="_blank" rel="noopener">Lihat</a>` : ''}${actionAllowed('documents.documents.download') ? html`<a class="btn sm ghost" href="/api/documents/documents/${id}/versions/${v.version_no}/file" download>Unduh</a>` : ''}</td></tr>`)}</tbody></table></div></div>`);
  if (tab === 'approvals') render(body, d.approvals.length ? html`<div class="stack" style="gap:14px">${d.approvals.map((a) => html`<div class="card"><div class="card-head"><div><h3>Versi ${a.version_no} · ${MODE[a.mode]}</h3><p>Diajukan ${a.requested_by_name || ''} ${fmt.datetime(a.requested_at)}${a.due_date ? ` · batas ${fmt.date(a.due_date)}` : ''}${a.note ? ` · “${a.note}”` : ''}</p></div>${badge(...({ pending: ['Berjalan', 'amber'], approved: ['Disetujui', 'green'], rejected: ['Ditolak', 'red'], cancelled: ['Dibatalkan', ''] })[a.status])}</div>
      <div class="card-body flush"><ul class="list-plain">${a.steps.map((st) => html`<li><span class="grow">${a.mode === 'sequence' ? `${st.sequence}. ` : ''}<b>${st.approver_name}</b>${st.comment ? html`<br><span class="small">“${st.comment}”</span>` : ''}</span><span style="text-align:right">${badge(...STEP[st.status])}${st.acted_at ? html`<br><span class="muted small">${fmt.datetime(st.acted_at)}</span>` : ''}</span></li>`)}</ul></div></div>`)}</div>`
    : html`<div class="card">${emptyState({ icon: 'check', title: 'Belum pernah diajukan', text: 'Ajukan persetujuan untuk mengesahkan versi dokumen ini.' })}</div>`);
  if (tab === 'history') render(body, html`<div class="card"><div class="card-body">${timeline(d.events)}</div></div>`);
  $('[data-new-version]', el)?.addEventListener('change', async (e) => {
    const f = e.target.files[0]; if (!f) return;
    const r = await confirmDialog({ title: `Unggah ${f.name} sebagai versi ${d.current_version + 1}?`, message: d.status === 'approved' ? 'Dokumen kembali menjadi draft dan perlu disetujui ulang.' : `Ukuran ${size(f.size)}.`, reason: true, reasonRequired: false, reasonLabel: 'Catatan perubahan', confirmLabel: 'Unggah' });
    if (!r) return;
    try { await uploadFile(id, f, r.reason); toast('Versi baru diunggah'); reload(); } catch (err) { toastError(err); }
  });
  $('[data-request]', el)?.addEventListener('click', () => {
    const picked = [];
    const m = openModal({ title: `Ajukan persetujuan · v${d.current_version}`, body: html`<div class="form-grid">${pickerHtml('Penyetuju', 'Cari pengguna…')}
        <div class="field"><label>Mode</label><select class="input" name="mode">${Object.entries(MODE).map(([k, l]) => html`<option value="${k}">${l}</option>`)}</select></div><div class="field"><label>Batas waktu</label><input class="input" type="date" name="due_date" min="${today()}"></div>
        <div class="field full"><label>Catatan untuk penyetuju</label><textarea class="input" name="note" rows="2" maxlength="1000"></textarea></div></div><p class="muted small">Penyetuju mendapat notifikasi. Pada mode berurutan, urutan sesuai daftar di atas.</p><div class="callout red hidden" data-err></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Ajukan</button>` });
    userPicker(m.el, picked);
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { const v = (n) => $(`[name=${n}]`, m.el).value;
      try { await api(`/api/documents/documents/${id}/approval`, { method: 'POST', body: { approver_ids: picked.map((u) => u.id), mode: v('mode'), due_date: v('due_date') || null, note: v('note') } }); m.close(); toast('Diajukan untuk persetujuan'); reload(); } catch (err) { errBox(m.el, err); } }));
  });
  $$('[data-decide]', el).forEach((b) => b.addEventListener('click', async () => {
    const approve = b.dataset.decide === 'approve';
    const r = await confirmDialog({ title: approve ? `Setujui ${d.title} v${open.version_no}?` : `Tolak ${d.title}?`, message: approve ? 'Persetujuan Anda dicatat beserta waktunya.' : 'Pengaju dan pemilik dokumen diberi tahu alasannya.', reason: true, reasonRequired: !approve, reasonLabel: approve ? 'Komentar (opsional)' : 'Alasan penolakan', danger: !approve, confirmLabel: approve ? 'Setujui' : 'Tolak' });
    if (!r) return;
    busy(b, async () => { try { const x = await api(`/api/documents/documents/${id}/approval/decision`, { method: 'POST', body: { decision: b.dataset.decide, comment: r.reason } }); toast(x.data.outcome === 'approved' ? 'Dokumen disetujui' : x.data.outcome === 'rejected' ? 'Dokumen ditolak' : 'Persetujuan Anda dicatat'); reload(); } catch (err) { toastError(err); } });
  }));
}

// ------------------------------------------------------------------- inbox
export async function approvals(el) {
  el = freshView(el);
  const rows = (await api('/api/documents/approvals/mine')).data;
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Persetujuan saya' }), title: 'Persetujuan Saya', description: 'Dokumen yang menunggu keputusan Anda.' })}
    <div class="card">${rows.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Dokumen</th><th>Diajukan</th><th>Batas</th></tr></thead><tbody>${rows.map((x) => html`<tr class="clickable" data-href="/documents/${x.id}"><td><b>${x.title}</b><div class="secondary-text">${x.number} · v${x.version_no} · ${MODE[x.mode]}</div></td><td>${x.requested_by_name || '—'}<div class="secondary-text">${fmt.ago(x.requested_at)}</div></td><td style="${x.due_date && x.due_date < today() ? 'color:var(--red)' : ''}">${x.due_date ? fmt.date(x.due_date) : '—'}</td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'checkCircle', title: 'Tidak ada yang menunggu Anda' })}</div></div>`);
  el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr) navigate(tr.dataset.href); });
}

export function routes(route, guard) {
  route('/documents', guard(M, overview));
  route('/documents/list', guard(M, library));
  route('/documents/approvals', guard(M, approvals));
  route('/documents/new', guard(M, newDocument, 'create'));
  route('/documents/:id', guard(M, (el, p) => documentView(el, p.id)));
  route('/documents/:id/edit', guard(M, (el, p) => editDocument(el, p.id), 'update'));
}
