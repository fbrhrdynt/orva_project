// Settings Center tables.
//  - Audit Trail: server-side paging, search, filters (action, resource, dates).
//  - Every other table with more than PAGE rows gets a search box and paging
//    in the browser (the lists are small: users, companies, roles, rates…).
// Classic script: uses the Settings Center globals ($, api, toast, orgId).
(function () {
  const PAGE = 10;
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (d) => new Date(d).toLocaleString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const pager = (p, label = 'event') => `<div class="dt-pager"><span class="small">${p.total ? `${(p.page - 1) * p.limit + 1}–${Math.min(p.page * p.limit, p.total)} dari ${p.total.toLocaleString('id-ID')} ${label}` : `0 ${label}`}</span>
    <div class="row-actions"><button class="btn outline" data-pg="${p.page - 1}" ${p.page <= 1 ? 'disabled' : ''}>‹ Sebelumnya</button><span class="small dt-page">Hal. ${p.page} / ${p.total_pages}</span><button class="btn outline" data-pg="${p.page + 1}" ${p.page >= p.total_pages ? 'disabled' : ''}>Berikutnya ›</button></div></div>`;

  // ---------------------------------------------------------- audit trail
  const audit = { page: 1, limit: 25, q: '', action: '', resource_type: '', from: '', to: '', facets: null };
  let auditTimer;
  async function loadAudit() {
    const panel = document.querySelector('#page-audit .panel');
    if (!panel.dataset.dt) {
      panel.dataset.dt = '1';
      panel.querySelector('.panelhead').innerHTML = '<div><h2>Administration Audit Trail</h2><div class="small">Semua perubahan administrasi organisasi ini, terbaru di atas.</div></div>';
      const bar = document.createElement('div'); bar.className = 'dt-toolbar';
      bar.innerHTML = `<input type="search" data-a="q" placeholder="Cari ringkasan, pengguna, resource…" aria-label="Cari audit">
        <select data-a="action" aria-label="Aksi"><option value="">Semua aksi</option></select>
        <select data-a="resource_type" aria-label="Resource"><option value="">Semua resource</option></select>
        <input type="date" data-a="from" aria-label="Dari tanggal"><input type="date" data-a="to" aria-label="Sampai tanggal">
        <select data-a="limit" aria-label="Baris per halaman">${[25, 50, 100].map((n) => `<option value="${n}">${n} / hal</option>`).join('')}</select>`;
      panel.querySelector('.panelhead').after(bar);
      const foot = document.createElement('div'); foot.dataset.auditPager = '1'; panel.append(foot);
      bar.addEventListener('input', (e) => { const k = e.target.dataset.a; if (!k) return; audit[k] = k === 'limit' ? Number(e.target.value) : e.target.value; audit.page = 1; clearTimeout(auditTimer); auditTimer = setTimeout(loadAudit, k === 'q' ? 300 : 0); });
      foot.addEventListener('click', (e) => { const b = e.target.closest('[data-pg]'); if (b && !b.disabled) { audit.page = Number(b.dataset.pg); loadAudit(); } });
    }
    const qs = new URLSearchParams({ organization_id: orgId, page: audit.page, limit: audit.limit });
    for (const k of ['q', 'action', 'resource_type', 'from', 'to']) if (audit[k]) qs.set(k, audit[k]);
    const body = $('auditRows');
    body.innerHTML = '<tr><td colspan="5" class="empty">Memuat…</td></tr>';
    const d = await api('/api/admin/audit?' + qs);
    const fill = (k, list) => { const sel = panel.querySelector(`[data-a="${k}"]`); if (sel.options.length > 1 && audit.facets) return; sel.innerHTML = sel.options[0].outerHTML + list.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join(''); };
    fill('action', d.facets.actions); fill('resource_type', d.facets.resource_types); audit.facets = d.facets;
    body.innerHTML = d.data.length ? d.data.map((x) => `<tr><td class="nowrap">${fmt(x.created_at)}</td><td>${esc(x.actor_name || 'System')}${x.actor_email ? `<div class="small">${esc(x.actor_email)}</div>` : ''}</td>
      <td><span class="badge">${esc(x.action)}</span></td><td class="small">${esc(x.resource_type)}${x.module_key ? `<div>${esc(x.module_key)}</div>` : ''}</td><td>${esc(x.summary)}</td></tr>`).join('')
      : '<tr><td colspan="5" class="empty">Tidak ada event yang cocok.</td></tr>';
    panel.querySelector('[data-audit-pager]').innerHTML = pager(d.pagination);
  }
  window.loadAudit = loadAudit;

  // ------------------------------------------- client-side paging elsewhere
  function enhance(tbody) {
    if (tbody.id === 'auditRows') return;
    const table = tbody.closest('table'); const wrap = table.closest('.tablewrap') || table.parentElement;
    let st = tbody._dt;
    if (!st) {
      st = tbody._dt = { page: 1, q: '' };
      const bar = document.createElement('div'); bar.className = 'dt-toolbar dt-mini hidden';
      bar.innerHTML = '<input type="search" placeholder="Cari di tabel ini…" aria-label="Cari di tabel">';
      wrap.before(bar);
      const foot = document.createElement('div'); foot.className = 'hidden'; wrap.after(foot);
      st.bar = bar; st.foot = foot;
      bar.querySelector('input').addEventListener('input', (e) => { st.q = e.target.value.toLowerCase(); st.page = 1; paint(tbody); });
      foot.addEventListener('click', (e) => { const b = e.target.closest('[data-pg]'); if (b && !b.disabled) { st.page = Number(b.dataset.pg); paint(tbody); } });
    }
    paint(tbody);
  }
  function paint(tbody) {
    const st = tbody._dt;
    const rows = [...tbody.children].filter((r) => !r.querySelector('td[colspan]'));
    const big = rows.length > PAGE;
    st.bar.classList.toggle('hidden', !big); st.foot.classList.toggle('hidden', !big);
    if (!big) { rows.forEach((r) => { r.style.display = ''; }); return; }
    const match = rows.filter((r) => !st.q || r.textContent.toLowerCase().includes(st.q));
    const pages = Math.max(1, Math.ceil(match.length / PAGE)); st.page = Math.min(st.page, pages);
    rows.forEach((r) => { r.style.display = 'none'; });
    match.slice((st.page - 1) * PAGE, st.page * PAGE).forEach((r) => { r.style.display = ''; });
    st.foot.innerHTML = pager({ page: st.page, limit: PAGE, total: match.length, total_pages: pages }, 'baris');
  }
  const watch = (tbody) => {
    if (tbody._watched) return; tbody._watched = true;
    new MutationObserver(() => { if (!tbody._painting) { tbody._painting = true; enhance(tbody); tbody._painting = false; } }).observe(tbody, { childList: true });
    if (tbody.children.length) enhance(tbody);
  };
  const scan = () => document.querySelectorAll('.tablewrap table tbody, #wsHost table tbody, #groupHost table tbody, #demoHost table tbody').forEach(watch);
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
  scan();

  const css = document.createElement('style');
  css.textContent = `.dt-toolbar{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 12px}.dt-toolbar input,.dt-toolbar select{height:36px;border:1px solid #dce4ed;border-radius:8px;padding:0 10px;font:12px Manrope;background:#fff;color:#25354a}
    .dt-toolbar input[type=search]{flex:1;min-width:200px}.dt-mini input[type=search]{max-width:320px}
    .dt-pager{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;margin-top:12px}.dt-pager .btn[disabled]{opacity:.45;cursor:default}.dt-page{padding:0 6px;align-self:center}
    #page-audit td.nowrap{white-space:nowrap}`;
  document.head.append(css);
})();
