// Organization settings available to each company's admins: company
// profile (name, legal identity, contacts, bank accounts, document footer)
// and logo. Used by the shell (topbar/sidebar) and printed documents.
import { html, raw, render, icon, api, fmt, toast, toastError, busy, $, confirmDialog, openDrawer, freshView } from '../core.js';
import { pageHeader, formFields, collect, validate, loadingBlock, badge } from '../components.js';
import { state } from '../shell.js';

const FIELDS = [
  { name: 'name', label: 'Nama tampilan perusahaan', required: true, max: 160, help: 'Tampil di topbar, pemilih organisasi dan dokumen.' },
  { name: 'legal_name', label: 'Nama badan hukum', max: 200, placeholder: 'PT Contoh Sejahtera' },
  { name: 'tax_id', label: 'NPWP', max: 40 }, { name: 'phone', label: 'Telepon', type: 'tel', max: 40 },
  { name: 'email', label: 'Email', type: 'email', max: 254 }, { name: 'website', label: 'Website', max: 200, placeholder: 'www.contoh.co.id' },
  { name: 'address', label: 'Alamat', type: 'textarea', rows: 2, max: 500 },
  { name: 'city', label: 'Kota', max: 120 }, { name: 'postal_code', label: 'Kode pos', max: 12 },
];
const DOC_FIELDS = [
  { name: 'bank_accounts', label: 'Rekening pembayaran', type: 'textarea', rows: 3, max: 1000, placeholder: 'BCA 123-456-7890 a.n. PT Contoh Sejahtera', help: 'Dicetak pada invoice.' },
  { name: 'document_footer', label: 'Catatan kaki dokumen', type: 'textarea', rows: 2, max: 1000 },
  { name: 'signatory_name', label: 'Nama penandatangan', max: 120 }, { name: 'signatory_title', label: 'Jabatan penandatangan', max: 120, placeholder: 'Direktur' },
];

export async function company(el) {
  render(el, html`<div class="page narrow">${loadingBlock()}</div>`);
  const c = (await api('/api/company')).data;
  const values = { name: c.name, ...c.profile };
  const ro = !c.can_edit;
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: [{ label: 'Pengaturan' }, { label: 'Profil Perusahaan' }], title: 'Profil Perusahaan',
    description: ro ? 'Hanya administrator organisasi yang dapat mengubah profil perusahaan.' : 'Identitas perusahaan yang tampil di aplikasi dan semua dokumen cetak (quotation, invoice, PO, slip gaji).',
    actions: ro ? '' : html`<button class="btn primary" data-save>${icon('check', 'sm')} Simpan</button>` })}
    <div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><div><h3>Logo</h3><p>PNG, JPG atau WebP, maksimal 512 KB. Disarankan latar transparan, rasio melebar.</p></div></div>
      <div class="card-body"><div class="logo-drop"><div class="logo-preview" data-preview>${c.logo_url ? html`<img src="${c.logo_url}" alt="Logo">` : html`<span class="muted small">Belum ada logo</span>`}</div>
        ${ro ? '' : html`<div class="row"><label class="btn">${icon('download', 'sm')} Pilih gambar<input type="file" accept="image/png,image/jpeg,image/webp" data-file hidden></label>${c.logo_url ? html`<button class="btn ghost" data-remove>Hapus logo</button>` : ''}</div>`}</div></div></div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><h3>Identitas & kontak</h3></div><div class="card-body" data-a>${formFields(FIELDS, values, { readonly: ro })}</div></div>
    <div class="card"><div class="card-head"><h3>Dokumen</h3></div><div class="card-body" data-b>${formFields(DOC_FIELDS, values, { readonly: ro })}</div></div></div>`);
  if (ro) return;
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const a = $('[data-a]', el); const va = collect(a, FIELDS); if (!validate(a, FIELDS, va)) return;
    const vb = collect($('[data-b]', el), DOC_FIELDS);
    const { name, ...profile } = { ...va, ...vb };
    try { await api('/api/company', { method: 'PUT', body: { name, profile } }); toast('Profil perusahaan disimpan'); setTimeout(() => location.reload(), 500); }
    catch (err) { const b = $('[data-err]', el); b.textContent = err.message; b.classList.remove('hidden'); window.scrollTo({ top: 0 }); }
  }));
  $('[data-file]', el).addEventListener('change', (e) => {
    const f = e.target.files[0]; if (!f) return;
    if (f.size > 512 * 1024) { toast('Ukuran logo maksimal 512 KB.', 'error'); return; }
    const r = new FileReader();
    r.onload = async () => { try { await api('/api/company/logo', { method: 'PUT', body: { data_url: r.result } }); toast('Logo diperbarui'); setTimeout(() => location.reload(), 400); } catch (err) { toastError(err); } };
    r.readAsDataURL(f);
  });
  $('[data-remove]', el)?.addEventListener('click', async () => {
    if (!(await confirmDialog({ title: 'Hapus logo?', message: 'Dokumen dan aplikasi kembali tanpa logo.', danger: true, confirmLabel: 'Hapus' }))) return;
    try { await api('/api/company/logo', { method: 'DELETE' }); location.reload(); } catch (err) { toastError(err); }
  });
}

/** Company letterhead for printed documents (logo + identity). */
export function letterhead() {
  const org = state.me.organization; const p = org.profile || {};
  return html`<div>${org.logo_url ? html`<img class="print-logo" src="${org.logo_url}" alt="">` : ''}<div style="font-weight:800;font-size:20px">${p.legal_name || org.name}</div>
    <div class="muted small" style="white-space:pre-wrap">${[[p.address, [p.city, p.postal_code].filter(Boolean).join(' ')].filter(Boolean).join(', '), [p.phone, p.email, p.website].filter(Boolean).join(' · '), p.tax_id ? 'NPWP ' + p.tax_id : ''].filter(Boolean).join('\n')}</div></div>`;
}

// ---------------------------------------------------- module registry (owner)
const MOD_STATUS = { available: ['Tersedia', 'green'], beta: ['Beta', 'blue'], maintenance: ['Pemeliharaan', 'amber'], disabled: ['Nonaktif', 'red'], coming_soon: ['Segera hadir', ''] };
const UPG = { install: ['Instal', 'blue'], upgrade: ['Upgrade', 'green'], downgrade: ['Downgrade', 'red'] };

export async function modules(el) {
  el = freshView(el);
  if (!state.me.can_manage_settings) { render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Pengaturan' }, { label: 'Registry Modul' }], title: 'Registry Modul' })}<div class="callout">${icon('lock', 'sm')} Hanya pemilik platform.</div></div>`); return; }
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const r = await api('/api/platform/modules');
  const impl = r.data.filter((m) => m.implemented); const planned = r.data.filter((m) => !m.implemented);
  const row = (m) => html`<tr class="clickable" data-key="${m.module_key}"><td><b>${m.name}</b><div class="secondary-text">${m.module_key} · ${m.route}</div></td>
    <td><span class="badge plain">v${m.version}</span>${m.release_status === 'withdrawn' ? html` ${badge('ditarik', 'red')}` : ''}</td><td>${badge(...MOD_STATUS[m.status])}${m.status_message ? html`<div class="secondary-text">${m.status_message}</div>` : ''}</td>
    <td class="num">${m.org_count}</td><td class="num">${m.release_count}</td><td class="nowrap small">${m.last_upgrade ? fmt.datetime(m.last_upgrade) : '—'}</td></tr>`;
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Pengaturan' }, { label: 'Registry Modul' }], title: 'Registry Modul', description: html`Platform v${r.platform_version}. Setiap modul punya versi & changelog sendiri (module.json); dicatat otomatis saat deploy.` })}
    <div class="callout" style="margin-bottom:14px">${icon('info', 'sm')}<div><b>Untuk developer</b> (panduan lengkap: docs/MODULES.md)<br>Modul baru: <code>npm run module:new -- &lt;key&gt; "Nama"</code><br>Rilis versi: <code>npm run module:release -- &lt;key&gt; --fix|--improve|--feature "catatan"</code><br>Daftar & validasi: <code>npm run module:list</code> · <code>npm run module:check</code></div></div>
    <div class="card" style="margin-bottom:16px"><div class="card-head"><h3>Modul terpasang (${impl.length})</h3></div><div class="table-wrap"><table class="data"><thead><tr><th>Modul</th><th>Versi</th><th>Status</th><th class="num">Organisasi</th><th class="num">Rilis</th><th>Update terakhir</th></tr></thead><tbody>${impl.map(row)}</tbody></table></div></div>
    <div class="card"><div class="card-head"><div><h3>Roadmap (${planned.length})</h3><p>Terdaftar di katalog tetapi belum ada kodenya di build ini.</p></div></div><div class="table-wrap"><table class="data"><tbody>${planned.map((m) => html`<tr><td><b>${m.name}</b><div class="secondary-text">${m.module_key}</div></td><td class="small">${m.description}</td><td>${badge(...MOD_STATUS[m.status])}</td></tr>`)}</tbody></table></div></div></div>`);
  el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-key]'); if (tr) moduleDrawer(tr.dataset.key, () => modules(el)); });
}

async function moduleDrawer(key, done) {
  const m = (await api(`/api/platform/modules/${key}`)).data;
  const d = openDrawer({ title: `${m.name} · v${m.version}`, body: html`
    <div class="section-title">Status modul</div>
    <div class="form-grid"><div class="field"><select class="input" name="status">${Object.entries(MOD_STATUS).filter(([k]) => k !== 'coming_soon').map(([k, [l]]) => html`<option value="${k}" ${k === m.status ? raw('selected') : ''}>${l}</option>`)}</select></div>
      <div class="field"><button class="btn primary" data-status>Simpan status</button></div>
      <div class="field full"><input class="input" name="message" maxlength="300" placeholder="Pesan pemeliharaan untuk pengguna" value="${m.status_message || ''}"><span class="help">Beta: tampil berlabel Beta. Pemeliharaan: API & halaman ditutup (kecuali pemilik platform), data aman. Nonaktif: hilang dari semua organisasi.</span></div></div>
    <div class="section-title" style="margin-top:18px">Rilis</div>
    ${m.releases.map((r) => html`<div class="card" style="margin-bottom:10px;padding:12px 14px;${r.version === m.version ? 'border-color:var(--blue)' : ''}">
      <div class="row" style="justify-content:space-between"><b>v${r.version}${r.version === m.version ? html` ${badge('berjalan', 'blue')}` : ''}</b><span class="row">${r.status === 'withdrawn' ? badge('ditarik', 'red') : ''}<span class="muted small">${r.released_on ? fmt.date(r.released_on) : ''}</span></span></div>
      <ul class="small" style="margin:6px 0 6px 18px;padding:0">${(r.notes || []).map((n) => html`<li>${n}</li>`)}</ul>
      ${r.status === 'withdrawn' ? html`<p class="small" style="color:var(--red);margin:4px 0">Ditarik ${fmt.datetime(r.withdrawn_at)}${r.withdrawn_by_name ? ' oleh ' + r.withdrawn_by_name : ''}: ${r.withdrawn_reason}</p><button class="btn sm" data-rel="${r.version}" data-a="restore">Pulihkan versi</button>`
        : html`<button class="btn sm ghost" data-rel="${r.version}" data-a="withdraw">Tarik versi</button>`}</div>`)}
    <div class="section-title" style="margin-top:18px">Riwayat instal / upgrade</div>
    <ul class="list-plain small">${m.upgrades.map((u) => html`<li>${badge(...UPG[u.kind])}<span class="grow">${u.from_version ? `v${u.from_version} → ` : ''}v${u.to_version}</span><span class="muted">${fmt.datetime(u.applied_at)}</span></li>`)}</ul>
    <div class="section-title" style="margin-top:18px">Organisasi</div>
    <p class="small">${m.organizations.length ? m.organizations.map((o) => `${o.name}${o.enabled ? '' : ' (nonaktif)'}`).join(', ') : 'Belum ada organisasi yang mengaktifkan.'}</p>`,
  footer: html`<button class="btn" data-close>Tutup</button>` });
  $('[data-status]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try { await api(`/api/platform/modules/${key}/status`, { method: 'PUT', body: { status: $('[name=status]', d.el).value, message: $('[name=message]', d.el).value } }); toast('Status modul disimpan'); d.close(); done(); } catch (err) { toastError(err); }
  }));
  d.el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-rel]'); if (!b) return;
    const withdraw = b.dataset.a === 'withdraw';
    const current = b.dataset.rel === m.version;
    const ok = await confirmDialog({ title: withdraw ? `Tarik v${b.dataset.rel}?` : `Pulihkan v${b.dataset.rel}?`, message: withdraw ? (current ? 'Ini versi yang sedang berjalan: modul langsung masuk mode pemeliharaan sampai versi dipulihkan atau versi baru di-deploy.' : 'Versi lama ditandai bermasalah dan tidak dapat diaktifkan kembali dengan deploy ulang.') : 'Versi ditandai layak pakai kembali.', reason: withdraw, danger: withdraw, confirmLabel: withdraw ? 'Tarik versi' : 'Pulihkan' });
    if (!ok) return;
    try { await api(`/api/platform/modules/${key}/releases/${b.dataset.rel}/${b.dataset.a}`, { method: 'POST', body: { reason: ok.reason || '' } }); toast(withdraw ? 'Versi ditarik' : 'Versi dipulihkan'); d.close(); done(); } catch (err) { toastError(err); }
  });
}


// ---------------------------------------------------------- email log (admin)
const MAIL = { queued: ['Antri', 'blue'], sending: ['Mengirim', 'blue'], retry: ['Dicoba ulang', 'amber'], sent: ['Terkirim', 'green'], failed: ['Gagal', 'red'] };
export async function emails(el) {
  el = freshView(el);
  if (!state.me.membership.is_admin) { render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Pengaturan' }, { label: 'Log Email' }], title: 'Log Email' })}<div class="callout">${icon('lock', 'sm')} Hanya administrator organisasi.</div></div>`); return; }
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  const r = await api('/api/company/emails');
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Pengaturan' }, { label: 'Log Email' }], title: 'Log Email', description: 'Email yang dikirim ORVA (balasan helpdesk, notifikasi) melalui server SMTP organisasi. Gagal kirim dicoba ulang otomatis hingga 6 kali.' })}
    <div class="card" style="margin-bottom:16px"><div class="card-head"><div><h3>Server SMTP</h3><p>Dikelola di Settings Center; dipakai berurutan menurut prioritas (failover).</p></div>${state.me.can_manage_settings ? html`<a class="btn sm" href="/admin" data-external>Settings Center</a>` : ''}</div>
      ${r.servers.length ? html`<div class="table-wrap"><table class="data"><tbody>${r.servers.map((x) => html`<tr><td><b>${x.description}</b><div class="secondary-text">${x.host}:${x.port} · ${x.encryption.toUpperCase()}</div></td><td>${x.from_email || html`<span style="color:var(--red)">alamat pengirim kosong</span>`}</td><td class="num">prioritas ${x.priority}</td><td>${x.ready ? badge('Siap', 'green') : badge('Belum lengkap', 'amber')}${x.last_test_status ? html` ${badge('tes: ' + x.last_test_status)}` : ''}</td></tr>`)}</tbody></table></div>`
        : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada server SMTP aktif. Email tidak dapat dikirim sampai server ditambahkan di Settings Center → SMTP.</p>`}</div>
    <div class="card">${r.data.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Waktu</th><th>Kepada</th><th>Subjek</th><th>Modul</th><th>Status</th><th></th></tr></thead><tbody>
      ${r.data.map((e) => html`<tr><td class="nowrap small">${fmt.datetime(e.created_at)}</td><td class="small">${e.to_emails.join(', ')}</td><td>${e.subject}${e.last_error && e.status !== 'sent' ? html`<div class="secondary-text" style="color:var(--red)">${e.last_error}</div>` : ''}</td><td class="small">${e.module_key}</td>
        <td>${badge(...MAIL[e.status])}<div class="secondary-text">${e.status === 'sent' ? `${fmt.datetime(e.sent_at)}${e.server_name ? ' · ' + e.server_name : ''}` : `${e.attempts} percobaan`}</div></td><td>${['failed', 'retry'].includes(e.status) ? html`<button class="btn sm" data-retry="${e.id}">Kirim ulang</button>` : ''}</td></tr>`)}</tbody></table></div>`
      : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada email.</p>`}</div></div>`);
  el.addEventListener('click', async (e) => { const b = e.target.closest('[data-retry]'); if (!b) return; try { await api(`/api/company/emails/${b.dataset.retry}/retry`, { method: 'POST', body: {} }); toast('Dijadwalkan kirim ulang'); setTimeout(() => emails(el), 1500); } catch (err) { toastError(err); } });
}
