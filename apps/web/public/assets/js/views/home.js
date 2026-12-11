// Console views: executive dashboard, applications, notifications.
import { html, render, icon, api, fmt, $, today, USER_GUIDE } from '../core.js';
import { pageHeader, kpiCard, formatKpi, barList, columnChart, statusBadge, emptyState, errorState, loadingBlock, moduleIcon } from '../components.js';
import { state, launcherContent, bindLauncher, moduleMeta, workspaceModules } from '../shell.js';

const DOC_PATHS = { quotation: 'quotations', order: 'orders', invoice: 'invoices' };
const DOC_LABELS = { quotation: 'Quotation', order: 'Sales Order', invoice: 'Invoice' };

function greeting() {
  const h = new Date().getHours();
  return h < 11 ? 'Selamat pagi' : h < 15 ? 'Selamat siang' : h < 19 ? 'Selamat sore' : 'Selamat malam';
}

export async function dashboard(el) {
  const me = state.me;
  const ws = state.workspace;
  const first = me.user.full_name.split(' ')[0];
  render(el, html`<div class="page">${pageHeader({
    crumbs: [{ label: ws ? ws.name : 'Console' }, { label: 'Dashboard' }],
    title: `${greeting()}, ${first}`,
    description: ws ? `${ws.name} · ${me.organization.name}${ws.description ? ` — ${ws.description}` : ''}` : `Ringkasan ${me.organization.name} dari modul yang dapat Anda akses.`,
    actions: html`<a class="btn" href="${USER_GUIDE.url}" download="${USER_GUIDE.file}" title="Unduh panduan pengguna (PDF)">${icon('download', 'sm')} Panduan pengguna</a>${workspaceModules().find((m) => m.module_key === 'crm')?.permissions.includes('create') ? html`<a class="btn" href="/crm/leads?new=1">${icon('plus', 'sm')} Lead baru</a>` : ''}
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
