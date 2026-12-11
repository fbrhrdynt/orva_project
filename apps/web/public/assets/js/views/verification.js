// Document Verification views: register, upload, QR placement editor with
// live preview, issue and revoke.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openModal, confirmDialog, busy, navigate, $, $$, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, errorState, loadingBlock } from '../components.js';
import { registerNav, can, actionAllowed } from '../shell.js';

const M = 'verification';
const STATE = { draft: ['Draft', ''], valid: ['Berlaku', 'green'], revoked: ['Dicabut', 'red'], expired: ['Kedaluwarsa', 'amber'] };
const MAX = 15 * 1024 * 1024;
registerNav(M, [{ items: [{ label: 'Dokumen', href: '/verification', icon: 'shield', match: /^\/verification(\/(?!new).*)?$/ }, { label: 'Unggah PDF', href: '/verification/new', icon: 'plus' }] }]);
const copy = async (t) => { try { await navigator.clipboard.writeText(t); toast('Tautan disalin'); } catch { toastError(new Error(t)); } };

export async function list(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Document Verification' }], title: 'Document Verification', description: 'PDF dengan QR yang membuka halaman cek keaslian publik.',
    actions: can(M, 'create') ? html`<a class="btn primary" href="/verification/new">${icon('plus', 'sm')} Unggah PDF</a>` : '' })}<div class="grid g-4" data-kpi style="margin-bottom:16px"></div><div data-table></div></div>`);
  api('/api/verification/overview').then(({ data: o }) => render($('[data-kpi]', el), html`${kpiCard({ label: 'Berlaku', value: fmt.number(o.valid), icon: 'shield' })}${kpiCard({ label: 'Draft', value: fmt.number(o.draft), hint: 'belum diterbitkan', icon: 'edit' })}${kpiCard({ label: 'Dicabut / kedaluwarsa', value: fmt.number(o.revoked + o.expired), icon: 'xCircle' })}${kpiCard({ label: 'Halaman verifikasi dibuka', value: fmt.number(o.views), icon: 'target' })}`)).catch(() => {});
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nomor, judul atau nama file…',
    filters: [{ key: 'status', label: 'Status', options: Object.entries(STATE).map(([value, [label]]) => ({ value, label })) }],
    columns: [
      { label: 'Nomor', render: (x) => html`<a class="primary-text" href="/verification/${x.id}">${x.number}</a>` },
      { label: 'Judul', render: (x) => html`${x.title}<div class="secondary-text">${x.original_name} · ${x.page_count} hlm</div>` },
      { label: 'Diterbitkan', render: (x) => (x.issued_at ? html`${fmt.date(x.issued_at)}<div class="secondary-text">${x.issuer_name || ''}</div>` : '—') },
      { label: 'Berlaku sampai', render: (x) => (x.valid_until ? fmt.date(x.valid_until) : '—') },
      { label: 'Dilihat', align: 'num', render: (x) => fmt.number(x.views) },
      { label: 'Status', render: (x) => badge(...STATE[x.state]) },
    ],
    fetch: (p, signal) => api('/api/verification/documents' + qs(p), { signal }),
    rowLink: (x) => `/verification/${x.id}`,
    empty: { icon: 'shield', title: 'Belum ada dokumen', text: 'Unggah PDF, tempatkan QR verifikasi, lalu terbitkan.' },
  });
}

export function upload(el) {
  el = freshView(el);
  let file = null;
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: [{ label: 'Document Verification', href: '/verification' }, { label: 'Unggah' }], title: 'Unggah PDF', description: 'Setelah diunggah Anda menempatkan QR, melihat pratinjau, lalu menerbitkan.' })}
    <div class="callout red hidden" data-err style="margin-bottom:12px"></div>
    <div class="card"><div class="card-body"><label class="pdf-drop" data-drop><input type="file" accept="application/pdf,.pdf" hidden data-file>${icon('download', 'sm')}<b data-label>Pilih atau seret PDF ke sini</b><span class="muted small">Maksimal 15 MB, tanpa password.</span></label>
      <div class="form-grid" style="margin-top:14px"><div class="field full"><label>Judul dokumen<span class="req">*</span></label><input class="input" name="title" maxlength="200" placeholder="mis. Sertifikat Pelatihan K3 — Budi Santoso"></div></div>
      <div class="row" style="justify-content:flex-end;margin-top:12px"><a class="btn" href="/verification">Batal</a><button class="btn primary" data-go>Unggah & atur QR</button></div></div></div></div>`);
  const err = (m) => { const b = $('[data-err]', el); b.textContent = m; b.classList.toggle('hidden', !m); };
  const pick = (f) => { if (!f) return; if (!/pdf$/i.test(f.type) && !/\.pdf$/i.test(f.name)) return err('File harus PDF.'); if (f.size > MAX) return err('Ukuran PDF maksimal 15 MB.'); err(''); file = f; $('[data-label]', el).textContent = `${f.name} · ${fmt.number(Math.round(f.size / 1024))} KB`; const t = $('[name=title]', el); if (!t.value) t.value = f.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' '); };
  $('[data-file]', el).addEventListener('change', (e) => pick(e.target.files[0]));
  const drop = $('[data-drop]', el);
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); pick(e.dataTransfer.files[0]); });
  $('[data-go]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    if (!file) return err('Pilih file PDF.');
    const res = await fetch(`/api/verification/documents?${new URLSearchParams({ title: $('[name=title]', el).value, name: file.name })}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/pdf' }, body: file });
    const d = await res.json().catch(() => null);
    if (!res.ok) return err(d?.error || `Unggah gagal (${res.status}).`);
    navigate(`/verification/${d.data.id}`, { replace: true });
  }));
}

const PRESETS = { tr: ['Kanan atas', (s, ar) => ({ x: 1 - s - 0.04, y: 0.03 })], tl: ['Kiri atas', () => ({ x: 0.04, y: 0.03 })], br: ['Kanan bawah', (s, ar) => ({ x: 1 - s - 0.04, y: 1 - (s * ar) - 0.06 })], bl: ['Kiri bawah', (s, ar) => ({ x: 0.04, y: 1 - (s * ar) - 0.06 })], bc: ['Tengah bawah', (s, ar) => ({ x: (1 - s) / 2, y: 1 - (s * ar) - 0.06 })] };

export async function detail(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let d;
  try { d = (await api(`/api/verification/documents/${id}`)).data; } catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  const reload = () => detail(el, id);
  const draft = d.status === 'draft';
  const st = { ...d.stamp };
  const A = [];
  if (!draft) A.push(html`<a class="btn" href="${d.verify_url}" target="_blank" rel="noopener">${icon('link', 'sm')} Halaman verifikasi</a><a class="btn primary" href="/api/verification/documents/${d.id}/files/output?download=1">${icon('download', 'sm')} PDF terverifikasi</a>`);
  if (d.status === 'valid' && can(M, 'update') && actionAllowed('verification.documents.revoke')) A.push(html`<button class="btn" data-revoke>Cabut</button>`);
  if (draft && can(M, 'delete')) A.push(html`<button class="btn ghost" data-del aria-label="Hapus draft">${icon('trash', 'sm')}</button>`);
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Document Verification', href: '/verification' }, { label: d.number }], title: d.title, description: `${d.number} · ${d.original_name} · ${d.page_count} halaman`, actions: html`${A}` })}
    <div class="row wrap" style="gap:8px;margin-bottom:14px">${badge(...STATE[d.state])}${d.source_system !== 'orva' ? html`<span class="badge plain">Dipindahkan dari ${d.source_system}</span>` : ''}${d.revoke_reason ? html`<span class="muted small">Alasan pencabutan: ${d.revoke_reason}</span>` : ''}</div>
    ${draft ? html`<div class="grid g-main"><div class="card"><div class="card-head"><div><h3>Posisi QR</h3><p>Geser kotak QR pada halaman, atau pilih posisi cepat. Klik Pratinjau untuk melihat hasil asli.</p></div></div><div class="card-body">
        <div class="row wrap" style="gap:6px;margin-bottom:12px">${Object.entries(PRESETS).map(([k, [l]]) => html`<button class="btn sm" data-preset="${k}">${l}</button>`)}</div>
        <div class="stamp-stage"><div class="stamp-page" data-page><div class="stamp-qr" data-qr tabindex="0" aria-label="Posisi QR, geser dengan mouse atau tombol panah"><span>QR</span></div></div></div>
        <div class="form-grid" style="margin-top:14px">
          <div class="field"><label>Halaman</label><select class="input" name="page">${d.page_sizes.map((p, i) => html`<option value="${i}" ${i === st.page ? raw('selected') : ''}>Halaman ${i + 1}${p.r ? ' (diputar, tidak didukung)' : ''}</option>`)}</select></div>
          <div class="field"><label>Ukuran QR: <b data-size-label></b></label><input type="range" name="size" min="0.06" max="0.4" step="0.01" value="${st.size}"></div>
          <div class="field full"><label class="row"><input type="checkbox" name="caption" ${st.caption !== false ? raw('checked') : ''}> Tulis "Verifikasi: ${d.number}" di bawah QR</label></div>
        </div></div></div>
      <div class="stack"><div class="card"><div class="card-head"><h3>Informasi</h3></div><div class="card-body"><div class="form-grid">
          <div class="field full"><label>Judul</label><input class="input" name="title" maxlength="200" value="${d.title}"></div>
          <div class="field full"><label>Berlaku sampai (opsional)</label><input class="input" type="date" name="valid_until" value="${d.valid_until || ''}"><span class="help">Setelah tanggal ini halaman verifikasi menampilkan "masa berlaku habis".</span></div>
          <div class="field full"><label>Catatan internal</label><textarea class="input" name="notes" rows="2" maxlength="1000">${d.notes}</textarea></div>
          <div class="field full"><label>Nama penerbit di halaman verifikasi</label><input class="input" name="issuer" maxlength="160" placeholder="nama Anda"></div></div>
          <div class="callout red hidden" data-err style="margin-top:10px"></div>
          <div class="row wrap" style="margin-top:14px;gap:8px"><button class="btn" data-save>Simpan draft</button><button class="btn" data-preview>${icon('file', 'sm')} Pratinjau</button>${actionAllowed('verification.documents.issue') && can(M, 'update') ? html`<button class="btn primary" data-issue>${icon('shield', 'sm')} Terbitkan</button>` : ''}</div></div></div>
        <div class="card"><div class="card-body small muted">Setelah terbit, file dan posisi QR tidak dapat diubah. QR membuka <b>${d.verify_url}</b>.</div></div></div></div>
      <div class="card hidden" data-preview-card style="margin-top:16px"><div class="card-head"><h3>Pratinjau</h3><button class="btn sm ghost" data-close-preview>${icon('x', 'sm')}</button></div><iframe class="pdf-frame" data-frame title="Pratinjau PDF"></iframe></div>`
    : html`<div class="grid g-main"><div class="card"><iframe class="pdf-frame" src="/api/verification/documents/${d.id}/files/output" title="PDF terverifikasi"></iframe></div>
      <div class="stack"><div class="card qr-preview" style="padding:18px"><img src="/api/verification/documents/${d.id}/qr" alt="QR verifikasi" width="160" height="160"><div class="row wrap" style="justify-content:center"><button class="btn sm" data-copy>${icon('copy', 'sm')} Salin tautan</button><a class="btn sm" href="/api/verification/documents/${d.id}/qr?download=1">${icon('download', 'sm')} QR</a></div></div>
        <div class="card"><div class="card-body"><dl class="kv"><dt>Penerbit</dt><dd>${d.issuer_name || '—'}${d.issuer_email ? html`<div class="secondary-text">${d.issuer_email}</div>` : ''}</dd><dt>Diterbitkan</dt><dd>${d.issued_at ? fmt.datetime(d.issued_at) : '—'}</dd>
          <dt>Berlaku sampai</dt><dd>${d.valid_until ? fmt.date(d.valid_until) : 'Tanpa batas'}</dd>${d.revoked_at ? html`<dt>Dicabut</dt><dd>${fmt.datetime(d.revoked_at)}</dd>` : ''}
          <dt>Dilihat</dt><dd>${fmt.number(d.views)} kali${d.last_viewed_at ? ` · terakhir ${fmt.ago(d.last_viewed_at)}` : ''}</dd><dt>Cek file</dt><dd>${fmt.number(d.checks.match?.count || 0)} cocok · ${fmt.number(d.checks.mismatch?.count || 0)} tidak cocok</dd>
          <dt>SHA-256</dt><dd><code style="word-break:break-all;font-size:11px">${d.output_sha256}</code></dd></dl>
          <div class="row wrap" style="margin-top:12px"><a class="btn sm" href="/api/verification/documents/${d.id}/files/source?download=1">${icon('download', 'sm')} File asli</a></div></div></div></div></div>`}</div>`);
  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-copy]')) copy(d.verify_url);
    if (e.target.closest('[data-revoke]')) {
      const r = await confirmDialog({ title: `Cabut ${d.number}?`, message: 'Halaman verifikasi akan menampilkan bahwa dokumen ini dicabut.', confirmLabel: 'Cabut dokumen', danger: true, reason: true, reasonLabel: 'Alasan pencabutan' });
      if (r) { try { await api(`/api/verification/documents/${d.id}/revoke`, { method: 'POST', body: { reason: r.reason } }); toast('Dokumen dicabut'); reload(); } catch (err) { toastError(err); } }
    }
    if (e.target.closest('[data-del]') && await confirmDialog({ title: 'Hapus draft?', message: 'Draft dan file yang diunggah akan dihapus.', confirmLabel: 'Hapus', danger: true })) {
      try { await api(`/api/verification/documents/${d.id}`, { method: 'DELETE' }); toast('Draft dihapus'); navigate('/verification'); } catch (err) { toastError(err); }
    }
  });
  if (!draft) return;

  // ---- placement editor (draft)
  const page = $('[data-page]', el); const qr = $('[data-qr]', el);
  const v = (n) => $(`[name=${n}]`, el);
  const dims = () => d.page_sizes[Number(v('page').value)] || d.page_sizes[0];
  const clamp = () => { const p = dims(); const ar = p.w / p.h; const capH = st.caption ? 12 / p.h : 0; st.x = Math.min(Math.max(0, st.x), 1 - st.size); st.y = Math.min(Math.max(0, st.y), 1 - st.size * ar - capH); };
  const paint = () => {
    const p = dims(); page.style.aspectRatio = `${p.w} / ${p.h}`;
    st.page = Number(v('page').value); st.size = Number(v('size').value); st.caption = v('caption').checked; clamp();
    qr.style.left = `${st.x * 100}%`; qr.style.top = `${st.y * 100}%`; qr.style.width = `${st.size * 100}%`;
    qr.classList.toggle('caption', st.caption);
    $('[data-size-label]', el).textContent = `${Math.round(st.size * 100)}% lebar halaman · ±${Math.round((st.size * p.w) / 72 * 2.54 * 10) / 10} cm`;
  };
  el.addEventListener('input', (e) => { if (['size', 'caption', 'page'].includes(e.target.name)) paint(); });
  el.addEventListener('change', (e) => { if (['caption', 'page'].includes(e.target.name)) paint(); });
  $$('[data-preset]', el).forEach((b) => b.addEventListener('click', () => { const p = dims(); Object.assign(st, PRESETS[b.dataset.preset][1](st.size, p.w / p.h)); paint(); }));
  let drag = null;
  qr.addEventListener('pointerdown', (e) => { const r = page.getBoundingClientRect(); drag = { dx: e.clientX - (r.left + st.x * r.width), dy: e.clientY - (r.top + st.y * r.height) }; qr.setPointerCapture(e.pointerId); e.preventDefault(); });
  qr.addEventListener('pointermove', (e) => { if (!drag) return; const r = page.getBoundingClientRect(); st.x = (e.clientX - drag.dx - r.left) / r.width; st.y = (e.clientY - drag.dy - r.top) / r.height; paint(); });
  qr.addEventListener('pointerup', () => { drag = null; });
  qr.addEventListener('keydown', (e) => { const k = { ArrowLeft: [-0.01, 0], ArrowRight: [0.01, 0], ArrowUp: [0, -0.01], ArrowDown: [0, 0.01] }[e.key]; if (!k) return; e.preventDefault(); st.x += k[0]; st.y += k[1]; paint(); });
  const err = (m) => { const b = $('[data-err]', el); b.textContent = m || ''; b.classList.toggle('hidden', !m); };
  const stampBody = () => ({ page: st.page, x: Math.round(st.x * 10000) / 10000, y: Math.round(st.y * 10000) / 10000, size: st.size, caption: st.caption });
  const save = () => api(`/api/verification/documents/${d.id}`, { method: 'PATCH', body: { title: v('title').value, notes: v('notes').value, valid_until: v('valid_until').value || null, stamp: stampBody() } });
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { err(''); await save(); toast('Draft disimpan'); } catch (x) { err(x.message); } }));
  $('[data-preview]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try { err(''); await save(); const c = $('[data-preview-card]', el); c.classList.remove('hidden'); $('[data-frame]', el).src = `/api/verification/documents/${d.id}/preview?${new URLSearchParams({ ...stampBody(), caption: st.caption ? '1' : '0', t: Date.now() })}`; c.scrollIntoView({ behavior: 'smooth' }); } catch (x) { err(x.message); }
  }));
  $('[data-close-preview]', el).addEventListener('click', () => $('[data-preview-card]', el).classList.add('hidden'));
  $('[data-issue]', el)?.addEventListener('click', async (e) => {
    if (!await confirmDialog({ title: `Terbitkan ${d.number}?`, message: 'QR akan ditempel permanen dan dokumen langsung bisa diverifikasi publik. File tidak dapat diubah setelah terbit.', confirmLabel: 'Terbitkan' })) return;
    busy(e.currentTarget, async () => { try { err(''); await save(); await api(`/api/verification/documents/${d.id}/issue`, { method: 'POST', body: { stamp: stampBody(), issuer_name: v('issuer').value || undefined } }); toast('Dokumen diterbitkan'); reload(); } catch (x) { err(x.message); } });
  });
  paint();
}

export function routes(route, guard) {
  route('/verification', guard(M, list));
  route('/verification/new', guard(M, upload, 'create'));
  route('/verification/:id', guard(M, (el, p) => detail(el, p.id)));
}
