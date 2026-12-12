// Console views: executive dashboard, applications, notifications.
import { html, render, icon, api, fmt, $, today, USER_GUIDE, openModal, busy, toast, toastError } from '../core.js';
import { pageHeader, kpiCard, formatKpi, barList, columnChart, statusBadge, emptyState, errorState, loadingBlock, moduleIcon } from '../components.js';
import { state, launcherContent, bindLauncher, moduleMeta, workspaceModules } from '../shell.js';

const DOC_PATHS = { quotation: 'quotations', order: 'orders', invoice: 'invoices' };
const DOC_LABELS = { quotation: 'Quotation', order: 'Sales Order', invoice: 'Invoice' };

function greeting() {
  const h = new Date().getHours();
  return h < 11 ? 'Selamat pagi' : h < 15 ? 'Selamat siang' : h < 19 ? 'Selamat sore' : 'Selamat malam';
}

export async function dashboard(el) {
  if (state.me.portal) return portalHome(el);
  const me = state.me;
  const ws = state.workspace;
  const first = me.user.full_name.split(' ')[0];
  render(el, html`<div class="page">${pageHeader({
    crumbs: [{ label: ws ? ws.name : 'Console' }, { label: 'Dashboard' }],
    title: `${greeting()}, ${first}`,
    description: ws ? `${ws.name} · ${me.organization.name}${ws.description ? ` — ${ws.description}` : ''}` : `Ringkasan ${me.organization.name} dari modul yang dapat Anda akses.`,
    actions: html`${!ws || ws.key === 'corporate-erp' ? html`<a class="btn" href="${USER_GUIDE.url}" download="${USER_GUIDE.file}" title="Unduh panduan pengguna Corporate ERP (PDF)">${icon('download', 'sm')} Panduan pengguna</a>` : ''}${workspaceModules().find((m) => m.module_key === 'crm')?.permissions.includes('create') ? html`<a class="btn" href="/crm/leads?new=1">${icon('plus', 'sm')} Lead baru</a>` : ''}
      ${workspaceModules().find((m) => m.module_key === 'sales')?.permissions.includes('create') ? html`<a class="btn primary" href="/sales/quotations/new">${icon('plus', 'sm')} Quotation baru</a>` : ''}`,
  })}<div data-dash>${loadingBlock()}</div></div>`);
  const box = $('[data-dash]', el);
  let d;
  try { d = await api('/api/console/dashboard' + (ws ? `?workspace=${encodeURIComponent(ws.key)}` : '')); } catch (e) { render(box, errorState(e.message)); box.querySelector('[data-retry]')?.addEventListener('click', () => dashboard(el)); return; }

  const crm = d.sections.find((s) => s.module_key === 'crm' && !s.error);
  const sales = d.sections.find((s) => s.module_key === 'sales' && !s.error);
  const kpis = d.sections.filter((s) => !s.error).flatMap((s) => s.kpis.map((k) => ({ ...k, currency: s.currency, module: s.title })));
  const enabled = workspaceModules().filter((m) => m.accessible);

  if (ws && !workspaceModules().length) {
    render(box, html`<div class="card">${emptyState({ icon: ws.icon || 'layers', title: `${ws.name} belum berisi project`, text: me.can_manage_settings ? 'Workspace ini masih kosong. Tambahkan atau pindahkan project ke workspace ini lewat Settings Center → Workspaces.' : 'Hubungi ORVA Owner untuk menambahkan project ke workspace ini.', action: me.can_manage_settings ? html`<a class="btn primary" href="/admin#workspaces" data-external>${icon('settings', 'sm')} Kelola workspace</a>` : '' })}</div>`);
    return;
  }
  if (!d.sections.length) {
    render(box, html`<div class="card">${emptyState({ icon: 'grid', title: 'Belum ada modul aktif untuk akun Anda', text: 'Minta administrator organisasi mengaktifkan modul (mis. CRM atau Sales) untuk akun Anda melalui Settings Center.' })}${enabled.length ? html`<div class="row wrap" style="justify-content:center;padding:0 16px 18px">${enabled.map((m) => html`<a class="btn" href="${m.route}">${m.name}</a>`)}</div>` : ''}</div>`);
    return;
  }

  render(box, html`
    <div class="grid g-4" style="margin-bottom:16px">${kpis.map((k) => kpiCard({ label: k.label, value: formatKpi(k, k.currency), hint: k.hint || k.module, link: k.link, tone: k.tone === 'warning' && k.value ? 'warning' : '' }))}</div>
    <div class="grid g-main">
      <div class="stack">
        ${sales ? html`<div class="card"><div class="card-head"><div><h3>Penjualan 6 bulan terakhir</h3><p>Order dikonfirmasi, invoice diposting, dan pembayaran diterima (${sales.currency})</p></div><a class="btn sm" href="/sales/reports">Laporan ${icon('arrow', 'sm')}</a></div>
          <div class="card-body">${columnChart(sales.monthly.map((m) => ({ ...m, label: fmt.month(m.month) })), [
            { key: 'ordered', label: 'Order', cls: 's1' }, { key: 'invoiced', label: 'Invoice', cls: 's2' }, { key: 'collected', label: 'Pembayaran', cls: 's3' }],
          { format: (v) => fmt.money(v, sales.currency) })}</div></div>` : ''}
        ${crm ? html`<div class="card"><div class="card-head"><div><h3>Pipeline CRM per stage</h3><p>Nilai opportunity terbuka</p></div><a class="btn sm" href="/crm/pipeline">Pipeline ${icon('arrow', 'sm')}</a></div>
          <div class="card-body">${barList(crm.pipeline.map((p) => ({ label: p.stage, value: p.value, count: p.count })), { format: (v, i) => `${fmt.compact(v, crm.currency)} · ${i.count}` })}</div></div>` : ''}
        ${sales ? html`<div class="card"><div class="card-head"><div><h3>Dokumen penjualan terbaru</h3><p>Quotation, sales order, dan invoice yang terakhir berubah</p></div></div>
          <div class="card-body flush">${sales.recent.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Dokumen</th><th>Customer</th><th>Status</th><th class="num">Total</th></tr></thead><tbody>
            ${sales.recent.map((r) => { const [st, pay] = String(r.status).split(':'); return html`<tr class="clickable" data-href="/sales/${DOC_PATHS[r.kind]}/${r.id}"><td><span class="primary-text">${r.number}</span><div class="secondary-text">${DOC_LABELS[r.kind]}</div></td><td>${r.customer_name}</td><td>${statusBadge(pay && st === 'posted' ? pay : st, labelFor(r.kind, st, pay))}</td><td class="num">${fmt.money(r.amount_total, r.currency)}</td></tr>`; })}
          </tbody></table></div>` : emptyState({ icon: 'file', title: 'Belum ada dokumen penjualan', text: 'Buat quotation pertama dari menu Sales.', action: html`<a class="btn primary" href="/sales/quotations/new">${icon('plus', 'sm')} Quotation baru</a>` })}</div></div>` : ''}
      </div>
      <div class="stack">
        ${sales && sales.approvals ? html`<a class="card kpi warning" href="/sales/quotations?status=pending_approval"><span class="label">${icon('shield', 'sm')} Menunggu persetujuan</span><span class="value">${sales.approvals}</span><span class="hint">Quotation perlu ditinjau</span></a>` : ''}
        ${crm ? html`<div class="card"><div class="card-head"><div><h3>Aktivitas mendatang</h3><p>Follow-up CRM yang belum selesai</p></div><a class="btn sm ghost" href="/crm/activities?due=open">Semua</a></div>
          <div class="card-body flush">${crm.upcoming.length ? html`<ul class="list-plain">${crm.upcoming.map((a) => {
            const late = a.due_date && a.due_date < today();
            return html`<li><a class="li-link" href="/crm/activities/${a.id}"><span class="t-dot" style="width:30px;height:30px;border-radius:8px;display:flex;align-items:center;justify-content:center;background:var(--slate-bg);color:var(--muted)">${icon(a.type === 'Meeting' ? 'users' : a.type === 'Email' ? 'mail' : a.type === 'Call' ? 'phone' : 'calendar', 'sm')}</span>
              <span class="grow" style="min-width:0"><b class="ellipsis" style="display:block">${a.subject}</b><span class="muted small ellipsis" style="display:block">${a.related_to || '—'}</span></span>
              <span class="small nowrap" style="color:${late ? 'var(--red)' : 'var(--muted)'};font-weight:650">${a.due_date ? fmt.date(a.due_date) : 'Tanpa tanggal'}</span></a></li>`;
          })}</ul>` : emptyState({ icon: 'calendar', title: 'Tidak ada aktivitas terbuka' })}</div></div>` : ''}
        <div class="card"><div class="card-head"><div><h3>${ws ? ws.name : 'Workspace'}</h3><p>${me.organization.name}</p></div>${me.can_manage_settings ? html`<a class="btn sm" href="/admin">${icon('settings', 'sm')} Kelola</a>` : ''}</div>
          <div class="card-body"><dl class="kv"><dt>Peran Anda</dt><dd>${me.membership.is_admin ? 'Administrator' : 'Anggota'}</dd>
            <dt>Anggota aktif</dt><dd>${fmt.number(d.workspace.members)}</dd><dt>Modul aktif</dt><dd>${fmt.number(d.workspace.enabled_modules)}</dd><dt>Versi platform</dt><dd>ORVA ${me.platform_version}</dd></dl>
            <div class="row wrap" style="margin-top:14px">${enabled.map((m) => html`<a class="badge plain" href="${m.route}" style="height:28px">${m.name} · v${m.version}</a>`)}</div></div></div>
        <div class="card"><div class="card-head"><div><h3>Aktivitas terbaru</h3><p>Perubahan di modul yang dapat Anda akses</p></div></div>
          <div class="card-body">${d.activity.length ? html`<ul class="timeline">${d.activity.map((a) => html`<li><span class="t-dot">${icon(moduleMeta(a.module_key)?.icon || 'clock')}</span><div><div class="t-text">${a.summary}</div><div class="t-meta">${a.actor_name || 'Sistem'} · ${fmt.ago(a.created_at)}</div></div></li>`)}</ul>` : html`<p class="muted small">Belum ada aktivitas.</p>`}</div></div>
      </div>
    </div>
    <p class="subtle small" style="margin-top:16px">Data per ${fmt.datetime(d.generated_at)}.</p>`);
  box.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr) { history.pushState({}, '', tr.dataset.href); dispatchEvent(new PopStateEvent('popstate')); } });
}

function labelFor(kind, status, pay) {
  const L = {
    quotation: { draft: 'Draft', pending_approval: 'Menunggu persetujuan', approved: 'Disetujui', sent: 'Terkirim', accepted: 'Diterima', rejected: 'Ditolak', cancelled: 'Dibatalkan' },
    order: { confirmed: 'Dikonfirmasi', done: 'Selesai', cancelled: 'Dibatalkan' },
    invoice: { draft: 'Draft', cancelled: 'Dibatalkan', not_paid: 'Belum dibayar', partial: 'Sebagian', paid: 'Lunas', reversed: 'Dibalik' },
  };
  return (kind === 'invoice' && status === 'posted' ? L.invoice[pay] : L[kind][status]) || status;
}

export function apps(el) {
  const paint = () => {
    render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Console', href: '/' }, { label: 'Aplikasi' }], title: 'Aplikasi', description: 'Semua modul ORVA. Klik bintang untuk menyematkan aplikasi favorit.' })}<div data-launcher-inline>${launcherContent({ inline: true })}</div></div>`);
  };
  paint();
  bindLauncher(el, paint);
}

export async function notifications(el) {
  render(el, html`<div class="page narrow">${pageHeader({ crumbs: [{ label: 'Console', href: '/' }, { label: 'Notifikasi' }], title: 'Notifikasi', description: 'Persetujuan, penugasan dan pembaruan yang ditujukan kepada Anda.', actions: html`<button class="btn" data-read-all>${icon('check', 'sm')} Tandai semua dibaca</button>` })}<div data-list>${loadingBlock()}</div></div>`);
  const load = async () => {
    const r = await api('/api/console/notifications');
    render($('[data-list]', el), html`<div class="card">${r.data.length ? html`<ul class="list-plain">${r.data.map((n) => html`<li><a class="li-link" href="${n.link || '#'}" data-nid="${n.id}">
      <span class="t-dot" style="width:32px;height:32px;border-radius:9px;display:flex;align-items:center;justify-content:center;background:${n.read_at ? 'var(--slate-bg)' : 'var(--blue-50)'};color:${n.read_at ? 'var(--muted)' : 'var(--blue)'}">${icon('bell', 'sm')}</span>
      <span class="grow" style="min-width:0"><b style="display:block;${n.read_at ? 'font-weight:600' : ''}">${n.title}</b><span class="muted small">${n.body}</span></span>
      <span class="muted small nowrap">${fmt.ago(n.created_at)}</span>${n.read_at ? '' : html`<span class="badge blue plain">Baru</span>`}</a></li>`)}</ul>`
      : emptyState({ icon: 'bell', title: 'Tidak ada notifikasi', text: 'Notifikasi persetujuan dan penugasan akan muncul di sini.' })}</div>`);
  };
  await load();
  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-read-all]')) { await api('/api/console/notifications/all/read', { method: 'POST', body: {} }); load(); }
    const a = e.target.closest('[data-nid]');
    if (a) api(`/api/console/notifications/${a.dataset.nid}/read`, { method: 'POST', body: {} }).catch(() => {});
  });
}

export { moduleIcon };

// ------------------------------------------------------------ portal home
// People who signed in with Google: their apps, the tools they can use, and
// a Corporate ERP demo they can request (the ORVA owner approves it).
const SIZES = ['1-10', '11-50', '51-200', '201-1000', '1000+'];
function demoCard(me) {
  const d = me.demo_request;
  const demoOrg = d && me.organizations.find((o) => o.id === d.demo_organization_id);
  const body = !d || ['rejected', 'cancelled', 'expired'].includes(d.status)
    ? html`<p class="muted" style="margin-top:0">Coba ERP lengkap ORVA: CRM, penjualan, gudang, pembelian, keuangan, SDM & payroll, proyek, aset, armada dan analitik, dengan data contoh perusahaan.</p>
      ${d?.status === 'rejected' ? html`<div class="callout amber" style="margin-bottom:12px"><span>Permintaan sebelumnya belum disetujui${d.decision_note ? `: ${d.decision_note}` : '.'}</span></div>` : ''}
      ${d?.status === 'expired' ? html`<div class="callout" style="margin-bottom:12px"><span>Masa demo Anda sudah berakhir. Anda dapat meminta demo lagi.</span></div>` : ''}
      <button class="btn primary" data-demo>${icon('send', 'sm')} Minta demo Corporate ERP</button>`
    : d.status === 'pending'
      ? html`<div class="callout blue" style="margin:0 0 12px">${icon('clock', 'sm')}<span>Permintaan demo untuk <b>${d.company}</b> dikirim ${fmt.ago(d.created_at)} dan sedang ditinjau. Anda akan mendapat notifikasi setelah disetujui.</span></div><button class="btn ghost sm" data-demo-cancel>Batalkan permintaan</button>`
      : html`<div class="callout green" style="margin:0 0 12px">${icon('checkCircle', 'sm')}<span>Demo Anda aktif sampai <b>${fmt.date(d.expires_at)}</b>${d.demo_organization ? ` di ${d.demo_organization}` : ''}.</span></div>
        ${demoOrg ? html`<button class="btn primary" data-open-demo="${demoOrg.id}">${icon('arrow', 'sm')} Buka demo ERP</button>` : ''}`;
  return html`<div class="card portal-demo"><div class="card-head"><div><h3>Corporate ERP</h3><p>Demo dengan persetujuan tim ORVA</p></div><span class="mod-icon c-blue">${icon('building')}</span></div><div class="card-body">${body}</div></div>`;
}
function demoModal(done) {
  const m = openModal({ title: 'Minta demo Corporate ERP', body: html`<p class="muted" style="margin-top:0">Ceritakan sedikit tentang perusahaan Anda. Tim ORVA akan meninjau dan mengaktifkan demo.</p><div class="form-grid">
      <div class="field full"><label>Nama perusahaan<span class="req">*</span></label><input class="input" name="company" maxlength="160"></div>
      <div class="field"><label>Jabatan Anda</label><input class="input" name="job_title" maxlength="120"></div>
      <div class="field"><label>Jumlah karyawan</label><select class="input" name="company_size"><option value="">—</option>${SIZES.map((x) => html`<option>${x}</option>`)}</select></div>
      <div class="field full"><label>Nomor WhatsApp</label><input class="input" name="phone" maxlength="40" placeholder="+62…"></div>
      <div class="field full"><label>Apa yang ingin dicoba?</label><textarea class="input" name="needs" rows="3" maxlength="2000" placeholder="mis. penjualan & stok gudang, payroll"></textarea></div></div>
      <div class="callout red hidden" data-err style="margin-top:10px"></div>`,
  footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Kirim permintaan</button>` });
  const v = (n) => $(`[name=${n}]`, m.el).value;
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try { await api('/api/console/demo-request', { method: 'POST', body: { company: v('company'), job_title: v('job_title'), company_size: v('company_size'), phone: v('phone'), needs: v('needs') } }); m.close(); toast('Permintaan demo terkirim'); done(); }
    catch (err) { const b = $('[data-err]', m.el); b.textContent = err.message; b.classList.remove('hidden'); }
  }));
}
export async function portalHome(el) {
  const me = state.me;
  const first = me.user.full_name.split(' ')[0];
  const welcome = new URLSearchParams(location.search).get('welcome') === '1' || !localStorage.getItem('orva.portal.welcomed');
  const apps = me.external_apps || [];
  const tools = me.modules.filter((m) => m.accessible);
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: state.workspace?.name || 'ORVA' }, { label: 'Beranda' }], title: `${greeting()}, ${first}`, description: 'Semua aplikasi dan tools Anda dalam satu akun.' })}
    ${welcome ? html`<div class="card portal-welcome" style="margin-bottom:16px"><div class="card-body"><div class="row" style="align-items:flex-start;gap:14px"><span class="mod-icon c-blue">${icon('star')}</span>
      <div class="grow"><h3 style="margin:0 0 4px">Selamat datang di ORVA</h3><p class="muted" style="margin:0">Akun Google Anda sudah terhubung. Dari sini Anda bisa membuka aplikasi seperti Receipt, Lamariva, VoltLab dan Itinerary, memakai tools (QR, PDF, short link, snippet), dan meminta demo ERP untuk perusahaan Anda.</p></div>
      <button class="btn ghost sm" data-dismiss-welcome aria-label="Tutup">${icon('x', 'sm')}</button></div></div></div>` : ''}
    <div class="grid g-main"><div class="stack">
      <div class="card"><div class="card-head"><div><h3>Aplikasi</h3><p>Dibuka di tab baru; masuk dengan akun Google yang sama</p></div></div><div class="card-body">
        ${apps.length ? html`<div class="app-grid">${apps.map((x) => html`<a class="app-tile" href="${x.url}" target="_blank" rel="noopener"><span class="mod-icon c-teal">${icon(x.icon || 'link')}</span><div><b>${x.name}</b><br><small>${x.description}</small></div></a>`)}</div>` : html`<p class="muted small">Belum ada aplikasi.</p>`}</div></div>
      <div class="card"><div class="card-head"><div><h3>Tools</h3><p>Bisa dipakai langsung di ORVA</p></div></div><div class="card-body">
        ${tools.length ? html`<div class="app-grid">${tools.map((m) => html`<a class="app-tile" href="${m.route}">${moduleIcon(m)}<div><b>${m.name}</b><br><small>${m.description}</small></div></a>`)}</div>` : html`<p class="muted small">Belum ada tools untuk akun Anda.</p>`}</div></div>
    </div><div class="stack">${demoCard(me)}
      <div class="card"><div class="card-head"><h3>Akun</h3></div><div class="card-body"><dl class="kv"><dt>Nama</dt><dd>${me.user.full_name}</dd><dt>Email</dt><dd>${me.user.email}</dd><dt>Masuk dengan</dt><dd>Google</dd></dl></div></div>
    </div></div></div>`);
  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-dismiss-welcome]')) { localStorage.setItem('orva.portal.welcomed', '1'); e.target.closest('.portal-welcome').remove(); history.replaceState(null, '', '/'); }
    if (e.target.closest('[data-demo]')) demoModal(async () => { state.me.demo_request = (await api('/api/console/demo-request')).data; portalHome(el); });
    if (e.target.closest('[data-demo-cancel]')) { try { await api('/api/console/demo-request/cancel', { method: 'POST', body: {} }); state.me.demo_request = (await api('/api/console/demo-request')).data; portalHome(el); } catch (err) { toastError(err); } }
    const o = e.target.closest('[data-open-demo]');
    if (o) { try { await api('/api/auth/switch-organization', { method: 'POST', body: { organization_id: o.dataset.openDemo } }); localStorage.setItem('orva.workspace', 'corporate-erp'); location.href = '/'; } catch (err) { toastError(err); } }
  });
  if (welcome) localStorage.setItem('orva.portal.welcomed', '1');
}
