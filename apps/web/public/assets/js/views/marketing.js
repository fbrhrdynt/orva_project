// Marketing views: overview, campaigns (editor with preview, test send, send
// or schedule; report with opens, clicks and recipients), audience contacts
// (add, CSV / CRM import, status) and lists.
import { html, raw, render, icon, api, fmt, qs, toast, toastError, openDrawer, openModal, openMenu, confirmDialog, busy, navigate, query, $, $$, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, DataTable, emptyState, errorState, loadingBlock, tabs } from '../components.js';
import { registerNav, can, actionAllowed } from '../shell.js';

const M = 'marketing';
const crumbs = (...rest) => [{ label: 'Marketing', href: '/marketing' }, ...rest];
const CSTATUS = { draft: ['Draft', ''], scheduled: ['Terjadwal', 'blue'], sending: ['Mengirim', 'amber'], sent: ['Terkirim', 'green'], cancelled: ['Dibatalkan', 'red'] };
const PSTATUS = { subscribed: ['Berlangganan', 'green'], unsubscribed: ['Berhenti', ''], bounced: ['Gagal kirim', 'red'] };
const SOURCE = { manual: 'Manual', import: 'Impor CSV', crm: 'CRM' };
const DELIVERY = { sent: ['Terkirim', 'green'], failed: ['Gagal', 'red'], queued: ['Antre', 'amber'], sending: ['Mengirim', 'amber'], retry: ['Diulang', 'amber'] };
const pct = (v) => `${fmt.number(v, 1)}%`;
const errBox = (root, err) => { const b = $('[data-err]', root); if (!b) { toastError(err); return; } b.textContent = err.message; b.classList.remove('hidden'); };
const smtpCallout = html`<div class="callout amber" style="margin-bottom:14px">${icon('alert', 'sm')} Server SMTP organisasi belum diatur. Kampanye dan email tes baru bisa dikirim setelah administrator menambahkan server SMTP di Settings Center.</div>`;

registerNav(M, [
  { items: [{ label: 'Overview', href: '/marketing', icon: 'home', match: /^\/marketing\/?$/ }] },
  { label: 'Email', items: [{ label: 'Kampanye', href: '/marketing/campaigns', icon: 'send', match: /^\/marketing\/campaigns/ }] },
  { label: 'Audiens', items: [{ label: 'Kontak', href: '/marketing/contacts', icon: 'users' }, { label: 'Daftar', href: '/marketing/lists', icon: 'layers' }] },
]);

// ---------------------------------------------------------------- overview
export async function overview(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Overview' }), title: 'Marketing', description: 'Audiens, kampanye email dan hasilnya.',
    actions: can(M, 'create') ? html`<a class="btn" href="/marketing/contacts">${icon('users', 'sm')} Audiens</a><button class="btn primary" data-new>${icon('plus', 'sm')} Kampanye</button>` : '' })}<div data-body>${loadingBlock()}</div></div>`);
  el.addEventListener('click', (e) => { if (e.target.closest('[data-new]')) newCampaign(); });
  let o; let recent;
  try { [o, recent] = await Promise.all([api('/api/marketing/overview').then((r) => r.data), api('/api/marketing/campaigns?limit=6').then((r) => r.data)]); }
  catch (err) { render($('[data-body]', el), errorState(err.message)); return; }
  render($('[data-body]', el), html`${o.email_configured ? '' : smtpCallout}
    <div class="grid g-4" style="margin-bottom:16px">
      ${kpiCard({ label: 'Audiens berlangganan', value: fmt.number(o.contacts.subscribed), hint: `+${o.contacts.new_30d} dalam 30 hari · ${o.contacts.unsubscribed} berhenti`, link: '/marketing/contacts', icon: 'users' })}
      ${kpiCard({ label: 'Email terkirim (90 hari)', value: fmt.number(o.last90.delivered), hint: `${o.campaigns.sent_30d} kampanye 30 hari terakhir${o.campaigns.scheduled ? ` · ${o.campaigns.scheduled} terjadwal` : ''}`, link: '/marketing/campaigns', icon: 'send' })}
      ${kpiCard({ label: 'Tingkat buka', value: pct(o.last90.open_rate), hint: 'dari email terkirim, 90 hari' })}
      ${kpiCard({ label: 'Tingkat klik', value: pct(o.last90.click_rate), hint: `${o.last90.unsubscribed} berhenti berlangganan` })}
    </div>
    <div class="card"><div class="card-head"><h3>Kampanye terbaru</h3><a class="btn sm ghost" href="/marketing/campaigns">Semua</a></div><div class="card-body flush">
      ${recent.length ? html`<ul class="list-plain">${recent.map((c) => html`<li><a class="li-link" href="/marketing/campaigns/${c.id}"><span class="grow"><b>${c.name}</b><br><span class="muted small">${c.subject || 'tanpa subjek'}${c.status === 'sent' ? ` · ${fmt.number(c.stats.recipients)} penerima · buka ${pct(c.stats.open_rate)} · klik ${pct(c.stats.click_rate)}` : c.status === 'scheduled' ? ` · ${fmt.datetime(c.scheduled_at)}` : ''}</span></span>${badge(...CSTATUS[c.status])}</a></li>`)}</ul>`
      : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada kampanye. Mulai dengan menambahkan audiens, lalu buat kampanye pertama.</p>`}</div></div>`);
}

async function newCampaign() {
  try { const r = await api('/api/marketing/campaigns', { method: 'POST', body: { name: `Kampanye ${new Date().toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })}` } }); navigate(`/marketing/campaigns/${r.data.id}`); } catch (err) { toastError(err); }
}

// --------------------------------------------------------------- campaigns
export function campaigns(el) {
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Kampanye' }), title: 'Kampanye Email', actions: can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Kampanye</button>` : '' })}<div data-table></div></div>`);
  el.addEventListener('click', (e) => { if (e.target.closest('[data-new]')) newCampaign(); });
  new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari nama atau subjek…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'all', options: [{ value: 'all', label: 'Semua' }, { value: 'draft', label: 'Draft' }, { value: 'scheduled', label: 'Terjadwal' }, { value: 'sent', label: 'Terkirim' }] }],
    columns: [
      { label: 'Kampanye', render: (c) => html`<span class="primary-text">${c.name}</span><div class="secondary-text">${c.number} · ${c.subject || 'tanpa subjek'}</div>` },
      { label: 'Dikirim', render: (c) => (c.sent_at ? fmt.datetime(c.sent_at) : c.scheduled_at ? html`<span class="muted">jadwal ${fmt.datetime(c.scheduled_at)}</span>` : '—') },
      { label: 'Penerima', align: 'num', render: (c) => (c.status === 'sent' ? fmt.number(c.stats.recipients) : '—') },
      { label: 'Dibuka', align: 'num', render: (c) => (c.status === 'sent' ? pct(c.stats.open_rate) : '—') },
      { label: 'Diklik', align: 'num', render: (c) => (c.status === 'sent' ? pct(c.stats.click_rate) : '—') },
      { label: 'Status', render: (c) => badge(...CSTATUS[c.status]) },
    ],
    fetch: (p, signal) => api('/api/marketing/campaigns' + qs(p), { signal }),
    rowLink: (c) => `/marketing/campaigns/${c.id}`,
    empty: { icon: 'send', title: 'Belum ada kampanye' },
  });
}

const HELP = html`<details class="small muted" style="margin-top:8px"><summary style="cursor:pointer">Format isi email</summary><div style="line-height:1.8;margin-top:6px">
  <code># Judul</code> · <code>## Subjudul</code> · <code>- poin</code> · <code>**tebal**</code> · <code>[teks](https://…)</code> · tombol: <code>[[Teks tombol](https://…)]</code><br>
  Personalisasi: <code>{{first_name}}</code> <code>{{name}}</code> <code>{{company}}</code> <code>{{email}}</code>. Pisahkan paragraf dengan baris kosong. Tautan berhenti berlangganan ditambahkan otomatis.</div></details>`;

export async function campaign(el, id) {
  el = freshView(el);
  render(el, html`<div class="page">${loadingBlock()}</div>`);
  let c; let lists;
  try { [c, lists] = await Promise.all([api(`/api/marketing/campaigns/${id}`).then((r) => r.data), api('/api/marketing/lists').then((r) => r.data)]); }
  catch (err) { render(el, html`<div class="page">${errorState(err.message, false)}</div>`); return; }
  if (c.status === 'draft' && can(M, 'update')) editor(el, c, lists); else report(el, c);
}

function editor(el, c, lists) {
  const reload = () => campaign(el, c.id);
  const send = c.can_send && actionAllowed('marketing.campaigns.send');
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Kampanye', href: '/marketing/campaigns' }, { label: c.number }), title: c.name, description: 'Draft · simpan untuk memperbarui pratinjau.',
    actions: html`${badge(...CSTATUS[c.status])}<button class="btn" data-save>${icon('check', 'sm')} Simpan</button><button class="btn" data-test>Kirim tes</button>${send ? html`<button class="btn" data-schedule>Jadwalkan</button><button class="btn primary" data-send>${icon('send', 'sm')} Kirim sekarang</button>` : ''}<button class="btn ghost icon" data-more aria-label="Aksi lain">${icon('more', 'sm')}</button>` })}
    ${c.email_configured ? '' : smtpCallout}<div class="callout red hidden" data-err style="margin-bottom:14px"></div>
    <div class="grid g-2" style="align-items:start">
      <div class="card"><div class="card-body"><div class="form-grid">
        <div class="field full"><label>Nama kampanye<span class="req">*</span></label><input class="input" name="name" maxlength="160" value="${c.name}"></div>
        <div class="field full"><label>Subjek email<span class="req">*</span></label><input class="input" name="subject" maxlength="200" value="${c.subject}" placeholder="mis. {{first_name}}, promo akhir tahun untuk Anda"></div>
        <div class="field full"><label>Teks pratinjau (preheader)</label><input class="input" name="preheader" maxlength="200" value="${c.preheader}" placeholder="Kalimat singkat yang tampil setelah subjek di kotak masuk"></div>
        <div class="field"><label>Balasan ke (opsional)</label><input class="input" type="email" name="reply_to" maxlength="254" value="${c.reply_to}"></div>
        <div class="field"><label>Penerima</label><div data-audience class="readonly-value" title="Diperbarui setelah disimpan">${fmt.number(c.audience)} kontak berlangganan</div></div>
        <div class="field full"><label>Daftar penerima<span class="req">*</span></label><div class="row" style="flex-wrap:wrap;gap:10px">${lists.length ? lists.map((l) => html`<label class="row small" style="gap:6px"><input type="checkbox" data-list value="${l.id}" ${c.list_ids.includes(l.id) ? raw('checked') : ''}> ${l.name} <span class="muted">(${l.subscribed})</span></label>`) : html`<span class="muted small">Belum ada daftar. <a href="/marketing/lists">Buat daftar</a> dulu.</span>`}</div></div>
        <div class="field full"><label>Isi email</label><textarea class="input" name="body" rows="16" style="font-family:ui-monospace,Menlo,monospace;font-size:13px" placeholder="# Halo {{first_name}}&#10;&#10;Tulis pesan Anda di sini.&#10;&#10;[[Lihat penawaran](https://…)]">${c.body}</textarea>${HELP}</div>
      </div></div></div>
      <div class="card" style="position:sticky;top:76px"><div class="card-head"><h3>Pratinjau</h3><span class="muted small" data-psubject></span></div><iframe data-preview title="Pratinjau email" sandbox="" style="width:100%;height:640px;border:0;border-radius:0 0 12px 12px;background:#F4F6FA"></iframe></div>
    </div></div>`);
  const v = (n) => $(`[name=${n}]`, el).value;
  const body = () => ({ name: v('name'), subject: v('subject'), preheader: v('preheader'), reply_to: v('reply_to'), body: v('body'), list_ids: $$('[data-list]:checked', el).map((x) => x.value) });
  const refresh = async () => {
    try {
      const [p, fresh] = await Promise.all([api(`/api/marketing/campaigns/${c.id}/preview`), api(`/api/marketing/campaigns/${c.id}`)]);
      $('[data-preview]', el).srcdoc = p.data.html; $('[data-psubject]', el).textContent = p.data.subject;
      $('[data-audience]', el).textContent = `${fmt.number(fresh.data.audience)} kontak berlangganan`;
    } catch { /* preview is best effort */ }
  };
  const save = async () => { $('[data-err]', el).classList.add('hidden'); await api(`/api/marketing/campaigns/${c.id}`, { method: 'PUT', body: body() }); await refresh(); };
  refresh();
  $('[data-save]', el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { await save(); toast('Disimpan'); } catch (err) { errBox(el, err); } }));
  $('[data-test]', el).addEventListener('click', () => {
    const m = openModal({ title: 'Kirim email tes', body: html`<div class="field"><label>Kirim ke</label><input class="input" type="email" name="email" placeholder="email@perusahaan.com"></div><p class="muted small">Email tes memakai nama Anda untuk personalisasi dan tidak dilacak.</p><div class="callout red hidden" data-err></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Kirim tes</button>` });
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { await save(); await api(`/api/marketing/campaigns/${c.id}/test`, { method: 'POST', body: { email: $('[name=email]', m.el).value } }); m.close(); toast('Email tes dikirim'); } catch (err) { errBox(m.el, err); } }));
  });
  $('[data-send]', el)?.addEventListener('click', async (e) => {
    const b = e.currentTarget;
    try { await save(); } catch (err) { errBox(el, err); return; }
    const fresh = (await api(`/api/marketing/campaigns/${c.id}`)).data;
    if (!(await confirmDialog({ title: `Kirim ke ${fmt.number(fresh.audience)} kontak sekarang?`, message: 'Setiap kontak yang berlangganan di daftar terpilih menerima email pribadi. Kampanye tidak dapat diubah setelah dikirim.', confirmLabel: 'Kirim sekarang' }))) return;
    busy(b, async () => { try { const r = await api(`/api/marketing/campaigns/${c.id}/actions/send`, { method: 'POST', body: {} }); toast(`Dikirim ke ${fmt.number(r.data.recipients)} penerima`); reload(); } catch (err) { errBox(el, err); } });
  });
  $('[data-schedule]', el)?.addEventListener('click', async () => {
    try { await save(); } catch (err) { errBox(el, err); return; }
    const def = new Date(Date.now() + 3600000); def.setMinutes(0, 0, 0);
    const local = new Date(def.getTime() - def.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    const m = openModal({ title: 'Jadwalkan kampanye', body: html`<div class="field"><label>Kirim pada</label><input class="input" type="datetime-local" name="at" value="${local}"></div><p class="muted small">Waktu sesuai jam perangkat Anda. Batalkan jadwal kapan saja sebelum terkirim.</p><div class="callout red hidden" data-err></div>`, footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Jadwalkan</button>` });
    $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { await api(`/api/marketing/campaigns/${c.id}/actions/schedule`, { method: 'POST', body: { at: new Date($('[name=at]', m.el).value).toISOString() } }); m.close(); toast('Kampanye dijadwalkan'); reload(); } catch (err) { errBox(m.el, err); } }));
  });
  $('[data-more]', el).addEventListener('click', (e) => openMenu(e.currentTarget, [
    { label: 'Duplikat', icon: 'copy', action: () => api(`/api/marketing/campaigns/${c.id}/actions/duplicate`, { method: 'POST', body: {} }).then((r) => navigate(`/marketing/campaigns/${r.data.id}`)).catch(toastError) },
    ...(can(M, 'delete') ? [{ label: 'Hapus draft', icon: 'trash', action: async () => { if (await confirmDialog({ title: 'Hapus draft kampanye?', message: c.name, danger: true, confirmLabel: 'Hapus' })) api(`/api/marketing/campaigns/${c.id}/actions/delete`, { method: 'POST', body: {} }).then(() => navigate('/marketing/campaigns')).catch(toastError); } }] : []),
  ]));
}

function report(el, c) {
  const tab = query().tab || 'summary';
  const s = c.stats;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Kampanye', href: '/marketing/campaigns' }, { label: c.number }), title: c.name,
    description: `${c.subject} · ${c.sent_at ? `dikirim ${fmt.datetime(c.sent_at)}` : c.scheduled_at ? `dijadwalkan ${fmt.datetime(c.scheduled_at)}` : ''} · daftar ${c.lists.map((l) => l.name).join(', ') || '—'}`,
    actions: html`${badge(...CSTATUS[c.status])}${c.status === 'scheduled' && c.can_send ? html`<button class="btn" data-unschedule>Batalkan jadwal</button>` : ''}${can(M, 'create') ? html`<button class="btn" data-dup>${icon('copy', 'sm')} Duplikat</button>` : ''}` })}
    ${c.status === 'scheduled' ? html`<div class="callout" style="margin-bottom:14px">${icon('clock', 'sm')} Akan dikirim ${fmt.datetime(c.scheduled_at)} ke sekitar ${fmt.number(c.audience)} kontak yang berlangganan.</div>` : html`
    <div class="grid g-4" style="margin-bottom:14px">
      ${kpiCard({ label: 'Penerima', value: fmt.number(s.recipients), hint: `${fmt.number(s.delivered)} terkirim${s.failed ? ` · ${s.failed} gagal` : ''}${s.queued ? ` · ${s.queued} antre` : ''}`, tone: s.failed ? 'warning' : '' })}
      ${kpiCard({ label: 'Dibuka', value: pct(s.open_rate), hint: `${fmt.number(s.opened)} penerima` })}
      ${kpiCard({ label: 'Diklik', value: pct(s.click_rate), hint: `${fmt.number(s.clicked)} penerima` })}
      ${kpiCard({ label: 'Berhenti berlangganan', value: fmt.number(s.unsubscribed), hint: s.recipients ? pct((s.unsubscribed / s.recipients) * 100) : '' })}
    </div>
    <p class="muted small" style="margin:-4px 0 12px">Angka buka bersifat perkiraan: sebagian aplikasi email memblokir gambar pelacak, sebagian lain memuatnya otomatis.</p>
    ${tabs([{ key: 'summary', label: 'Tautan' }, { key: 'recipients', label: 'Penerima', count: c.recipients.length }, { key: 'content', label: 'Isi email' }], tab)}<div data-body style="margin-top:14px"></div>`}</div>`);
  $$('.tabs [data-tab]', el).forEach((b) => b.addEventListener('click', () => { history.replaceState(null, '', `?tab=${b.dataset.tab}`); report(el, c); }));
  $('[data-dup]', el)?.addEventListener('click', () => api(`/api/marketing/campaigns/${c.id}/actions/duplicate`, { method: 'POST', body: {} }).then((r) => navigate(`/marketing/campaigns/${r.data.id}`)).catch(toastError));
  $('[data-unschedule]', el)?.addEventListener('click', () => api(`/api/marketing/campaigns/${c.id}/actions/unschedule`, { method: 'POST', body: {} }).then(() => { toast('Jadwal dibatalkan'); campaign(el, c.id); }).catch(toastError));
  const body = $('[data-body]', el); if (!body) return;
  if (tab === 'summary') render(body, html`<div class="card">${c.links.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Tautan</th><th class="num">Klik</th><th class="num">Penerima unik</th></tr></thead><tbody>${c.links.map((l) => html`<tr><td><a href="${l.url}" target="_blank" rel="noopener noreferrer" class="ellipsis" style="max-width:520px;display:inline-block">${l.url}</a></td><td class="num">${fmt.number(l.clicks)}</td><td class="num">${fmt.number(l.unique_clicks)}</td></tr>`)}</tbody></table></div>` : emptyState({ icon: 'link', title: 'Kampanye ini tidak berisi tautan' })}</div>`);
  if (tab === 'recipients') render(body, html`<div class="card"><div class="table-wrap"><table class="data"><thead><tr><th>Penerima</th><th>Pengiriman</th><th>Dibuka</th><th>Diklik</th></tr></thead><tbody>${c.recipients.map((r) => html`<tr><td>${r.name || ''}<div class="secondary-text">${r.email ?? '••••'}</div></td>
    <td>${badge(...(DELIVERY[r.delivery] || ['—', '']))}${r.last_error ? html`<div class="secondary-text" title="${r.last_error}">${r.last_error.slice(0, 60)}</div>` : ''}${r.unsubscribed_at ? html` ${badge('Berhenti', '')}` : ''}</td>
    <td>${r.opened_at ? html`${fmt.datetime(r.opened_at)}<div class="secondary-text">${r.open_count}×</div>` : '—'}</td><td>${r.clicked_at ? html`${fmt.datetime(r.clicked_at)}<div class="secondary-text">${r.click_count}×</div>` : '—'}</td></tr>`)}</tbody></table></div>${c.recipient_count > c.recipients.length ? html`<p class="muted small" style="padding:10px 16px;margin:0">Menampilkan 500 penerima teratas.</p>` : ''}</div>`);
  if (tab === 'content') {
    render(body, html`<div class="card"><iframe data-preview title="Isi email" sandbox="" style="width:100%;height:680px;border:0;border-radius:12px;background:#F4F6FA"></iframe></div>`);
    api(`/api/marketing/campaigns/${c.id}/preview`).then((p) => { $('[data-preview]', body).srcdoc = p.data.html; }).catch(() => {});
  }
}

// ---------------------------------------------------------------- contacts
export async function contacts(el) {
  el = freshView(el);
  const lists = (await api('/api/marketing/lists')).data;
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs({ label: 'Kontak' }), title: 'Audiens', description: 'Kirim kampanye hanya ke orang yang sudah memberi izin; catat asal persetujuannya saat menambah atau mengimpor.',
    actions: html`${can(M, 'create') && actionAllowed('marketing.contacts.import') ? html`<button class="btn" data-import>${icon('download', 'sm')} Impor</button>` : ''}${can(M, 'create') ? html`<button class="btn primary" data-add>${icon('plus', 'sm')} Kontak</button>` : ''}` })}<div data-table></div></div>`);
  const t = new DataTable($('[data-table]', el), {
    searchPlaceholder: 'Cari email, nama, perusahaan…',
    filters: [{ key: 'status', label: 'Status', type: 'chips', default: 'all', options: [{ value: 'all', label: 'Semua' }, { value: 'subscribed', label: 'Berlangganan' }, { value: 'unsubscribed', label: 'Berhenti' }, { value: 'bounced', label: 'Gagal kirim' }] },
      { key: 'list_id', label: 'Daftar', options: lists.map((l) => ({ value: l.id, label: l.name })) }],
    columns: [
      { label: 'Kontak', render: (p) => html`<span class="primary-text">${p.name || p.email || '••••'}</span><div class="secondary-text">${p.name ? (p.email ?? '••••') : ''}${p.company ? ` · ${p.company}` : ''}</div>` },
      { label: 'Daftar', render: (p) => html`<span class="small">${p.lists.join(', ') || '—'}</span>` },
      { label: 'Sumber', render: (p) => html`${SOURCE[p.source]}<div class="secondary-text" title="${p.consent_note}">${p.consent_note.slice(0, 40)}</div>` },
      { label: 'Status', render: (p) => badge(...PSTATUS[p.status]) },
    ],
    fetch: (p, signal) => api('/api/marketing/contacts' + qs(p), { signal }),
    onRowClick: (p) => can(M, 'update') && contactDrawer(p, lists, () => t.reload()),
    empty: { icon: 'users', title: 'Belum ada audiens', text: 'Impor pelanggan dari CRM atau tempel daftar email (CSV).' },
  });
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-add]')) contactDrawer(null, lists, () => t.reload());
    if (e.target.closest('[data-import]')) importModal(lists, () => t.reload());
  });
}

const listChecks = (lists, selected = []) => html`<div class="row" style="flex-wrap:wrap;gap:10px">${lists.length ? lists.map((l) => html`<label class="row small" style="gap:6px"><input type="checkbox" data-list value="${l.id}" ${selected.includes(l.id) ? raw('checked') : ''}> ${l.name}</label>`) : html`<span class="muted small">Belum ada daftar.</span>`}</div>`;
function contactDrawer(p, lists, done) {
  const selected = p ? lists.filter((l) => p.lists.includes(l.name)).map((l) => l.id) : [];
  const d = openDrawer({ title: p ? (p.name || p.email) : 'Kontak baru', body: html`<div class="form-grid">
      <div class="field full"><label>Email<span class="req">*</span></label><input class="input" type="email" name="email" value="${p?.email || ''}" ${p ? raw('disabled') : ''}></div>
      <div class="field"><label>Nama</label><input class="input" name="name" maxlength="200" value="${p?.name || ''}"></div><div class="field"><label>Perusahaan</label><input class="input" name="company" maxlength="200" value="${p?.company || ''}"></div>
      ${p ? html`<div class="field full"><label>Status</label><select class="input" name="status">${Object.entries(PSTATUS).map(([k, [l]]) => html`<option value="${k}" ${p.status === k ? raw('selected') : ''}>${l}</option>`)}</select></div>` : ''}
      <div class="field full"><label>Asal persetujuan</label><input class="input" name="consent_note" maxlength="300" placeholder="mis. daftar di website, formulir pameran, pelanggan aktif" value=""><span class="help">${p?.consent_note ? `Tercatat: ${p.consent_note}` : 'Wajib bila mendaftarkan kembali kontak yang pernah berhenti berlangganan.'}</span></div>
      <div class="field full"><label>Daftar</label>${listChecks(lists, selected)}</div></div><div class="callout red hidden" data-err style="margin-top:10px"></div>`,
  footer: html`${p && can(M, 'delete') ? html`<button class="btn ghost" data-del style="margin-right:auto">Hapus</button>` : ''}<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
  const v = (n) => $(`[name=${n}]`, d.el)?.value;
  $('[data-ok]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const body = { email: v('email'), name: v('name'), company: v('company'), status: v('status'), consent_note: v('consent_note'), list_ids: $$('[data-list]:checked', d.el).map((x) => x.value) };
    try { await api(`/api/marketing/contacts${p ? '/' + p.id : ''}`, { method: p ? 'PUT' : 'POST', body }); d.close(); toast('Kontak disimpan'); done(); } catch (err) { errBox(d.el, err); }
  }));
  $('[data-del]', d.el)?.addEventListener('click', async () => { if (!(await confirmDialog({ title: 'Hapus kontak?', message: `${p.email} dihapus dari audiens beserta riwayat daftarnya.`, danger: true, confirmLabel: 'Hapus' }))) return; try { await api(`/api/marketing/contacts/${p.id}`, { method: 'DELETE' }); d.close(); done(); } catch (err) { errBox(d.el, err); } });
}

function importModal(lists, done) {
  const m = openModal({ title: 'Impor kontak', wide: true, body: html`<div class="btn-group" style="margin-bottom:12px"><button class="btn sm on" data-src="csv">Tempel CSV</button><button class="btn sm" data-src="crm">Dari CRM</button></div>
    <div data-csv><div class="field"><label>Satu kontak per baris: email, nama, perusahaan</label><textarea class="input" name="csv" rows="8" placeholder="email,nama,perusahaan&#10;ani@contoh.co.id,Ani Wijaya,PT Satu"></textarea></div></div>
    <div data-crm class="hidden"><div class="row" style="gap:14px"><label class="row small" style="gap:6px"><input type="checkbox" data-entity value="customers" checked> Customer</label><label class="row small" style="gap:6px"><input type="checkbox" data-entity value="contacts" checked> Kontak</label><label class="row small" style="gap:6px"><input type="checkbox" data-entity value="leads"> Leads</label></div><p class="muted small">Hanya data CRM yang memiliki email. Kontak yang sudah ada tidak diduplikasi, dan yang pernah berhenti berlangganan tetap berhenti.</p></div>
    <div class="form-grid" style="margin-top:10px"><div class="field full"><label>Masukkan ke daftar</label>${listChecks(lists)}</div>
      <div class="field full"><label>Asal persetujuan<span class="req">*</span></label><input class="input" name="consent_note" maxlength="300" placeholder="mis. pelanggan aktif yang setuju menerima info promo"></div></div><div class="callout red hidden" data-err></div>`,
  footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Impor</button>` });
  let src = 'csv';
  m.el.addEventListener('click', (e) => { const b = e.target.closest('[data-src]'); if (!b) return; src = b.dataset.src; $$('[data-src]', m.el).forEach((x) => x.classList.toggle('on', x === b)); $('[data-csv]', m.el).classList.toggle('hidden', src !== 'csv'); $('[data-crm]', m.el).classList.toggle('hidden', src !== 'crm'); });
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const body = { source: src, csv: $('[name=csv]', m.el).value, entities: $$('[data-entity]:checked', m.el).map((x) => x.value), list_ids: $$('[data-list]:checked', m.el).map((x) => x.value), consent_note: $('[name=consent_note]', m.el).value };
    try { const r = await api('/api/marketing/contacts/import', { method: 'POST', body }); m.close(); toast(`${r.data.added} kontak baru, ${r.data.updated} sudah ada${r.data.skipped ? `, ${r.data.skipped} email tidak valid dilewati` : ''}`); done(); } catch (err) { errBox(m.el, err); }
  }));
}

// ------------------------------------------------------------------- lists
export async function listsView(el) {
  el = freshView(el);
  const rows = (await api('/api/marketing/lists')).data;
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: crumbs({ label: 'Daftar' }), title: 'Daftar Audiens', description: 'Kelompokkan kontak, misalnya Newsletter, Pelanggan VIP, Peserta webinar.', actions: can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} Daftar</button>` : '' })}
    <div class="card">${rows.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Daftar</th><th class="num">Berlangganan</th><th class="num">Total</th></tr></thead><tbody>${rows.map((l) => html`<tr class="${can(M, 'update') ? 'clickable' : ''}" data-l="${l.id}"><td><b>${l.name}</b><div class="secondary-text">${l.description || ''}</div></td><td class="num">${fmt.number(l.subscribed)}</td><td class="num"><a href="/marketing/contacts?list_id=${l.id}">${fmt.number(l.total)}</a></td></tr>`)}</tbody></table></div>`
      : emptyState({ icon: 'layers', title: 'Belum ada daftar' })}</div></div>`);
  const edit = (l) => {
    const d = openDrawer({ title: l ? `Ubah ${l.name}` : 'Daftar baru', body: html`<div class="form-grid"><div class="field full"><label>Nama<span class="req">*</span></label><input class="input" name="name" maxlength="120" value="${l?.name || ''}"></div><div class="field full"><label>Deskripsi</label><input class="input" name="description" maxlength="500" value="${l?.description || ''}"></div></div><div class="callout red hidden" data-err style="margin-top:10px"></div>`,
      footer: html`${l && can(M, 'delete') ? html`<button class="btn ghost" data-del style="margin-right:auto">Hapus</button>` : ''}<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    $('[data-ok]', d.el).addEventListener('click', (e) => busy(e.currentTarget, async () => { try { await api(`/api/marketing/lists${l ? '/' + l.id : ''}`, { method: l ? 'PUT' : 'POST', body: { name: $('[name=name]', d.el).value, description: $('[name=description]', d.el).value } }); d.close(); listsView(el); } catch (err) { errBox(d.el, err); } }));
    $('[data-del]', d.el)?.addEventListener('click', async () => { if (!(await confirmDialog({ title: `Hapus daftar ${l.name}?`, message: 'Kontaknya tetap ada di audiens.', danger: true, confirmLabel: 'Hapus' }))) return; try { await api(`/api/marketing/lists/${l.id}`, { method: 'DELETE' }); d.close(); listsView(el); } catch (err) { errBox(d.el, err); } });
  };
  el.addEventListener('click', (e) => { if (e.target.closest('[data-new]')) edit(null); const r = e.target.closest('[data-l]'); if (r && can(M, 'update') && !e.target.closest('a')) edit(rows.find((x) => x.id === r.dataset.l)); });
}

export function routes(route, guard) {
  route('/marketing', guard(M, overview));
  route('/marketing/campaigns', guard(M, campaigns));
  route('/marketing/campaigns/:id', guard(M, (el, p) => campaign(el, p.id)));
  route('/marketing/contacts', guard(M, contacts));
  route('/marketing/lists', guard(M, listsView));
}
