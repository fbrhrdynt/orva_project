// Organization settings available to each company's admins: company
// profile (name, legal identity, contacts, bank accounts, document footer)
// and logo. Used by the shell (topbar/sidebar) and printed documents.
import { html, render, icon, api, toast, toastError, busy, $, confirmDialog } from '../core.js';
import { pageHeader, formFields, collect, validate, loadingBlock } from '../components.js';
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
