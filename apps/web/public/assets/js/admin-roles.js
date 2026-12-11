// Settings Center: security role editor. Four tabs, grouped per module:
//   Akses Modul    module × action permissions (read/create/update/delete/export/approve)
//   Data Sensitif  field policies declared by modules (visible / readonly / hidden)
//   Aksi Khusus    action guards declared by modules (allowed or not)
//   Cakupan Data   record scopes (whole organization or own records only)
// The catalog comes from the module manifests (GET /api/admin/access-catalog).
// Classic script: uses the Settings Center globals ($, api, toast, esc, orgId,
// titles, loadRoles).
(function () {
  const ACTION_LABELS = { read: 'Lihat', create: 'Buat', update: 'Ubah', delete: 'Hapus', export: 'Export', approve: 'Approve' };
  const FIELD_LABELS = { visible: 'Lihat & ubah', readonly: 'Hanya lihat', hidden: 'Disembunyikan' };
  const SCOPE_LABELS = { organization: 'Semua data perusahaan', own: 'Hanya data sendiri' };
  const TABS = [
    ['modules', 'Akses Modul', 'Pilih modul dan tindakan yang boleh dilakukan role ini. Tanpa “Lihat”, modul tidak muncul untuk pengguna.'],
    ['fields', 'Data Sensitif', 'Atur siapa yang boleh melihat atau mengubah data sensitif seperti harga pokok dan gaji. Data yang disembunyikan dikosongkan di layar, laporan, dan export.'],
    ['actions', 'Aksi Khusus', 'Batasi tombol penting seperti batalkan, posting, atau bayar tanpa mengubah kode. Aksi tetap membutuhkan izin modulnya (mis. Ubah atau Approve).'],
    ['scopes', 'Cakupan Data', 'Tentukan apakah role ini melihat semua data perusahaan atau hanya data yang menjadi miliknya (owner / salesperson).'],
  ];
  const state = { role: null, catalog: null, perms: new Set(), extraPerms: [], fields: new Map(), denied: new Set(), scopes: new Map(), extra: null, tab: 'modules', dirty: false };

  const h = (s) => esc(s);
  const el = (id) => document.getElementById(id);

  function codeFrom(name) { return String(name || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 80); }

  function show() {
    Object.keys(titles).forEach((k) => el('page-' + k).classList.add('hidden'));
    el('editorPage').classList.add('hidden');
    el('roleEditor').classList.remove('hidden');
    el('pageTitle').textContent = state.role ? 'Edit Role' : 'Role Baru';
    el('pageDesc').textContent = 'Atur akses modul, data sensitif, aksi khusus, dan cakupan data untuk role ini.';
    window.scrollTo({ top: 0 });
  }
  function close() {
    el('roleEditor').classList.add('hidden');
    el('page-security').classList.remove('hidden');
    el('pageTitle').textContent = titles.security[0];
    el('pageDesc').textContent = titles.security[1];
  }

  async function open(role) {
    try {
      const [cat, policy, ws] = await Promise.all([
        api('/api/admin/access-catalog?organization_id=' + encodeURIComponent(orgId)),
        role ? api('/api/admin/roles/' + role.id + '/policies') : Promise.resolve({ data: { record_scopes: [], field_policies: [], action_policies: [] } }),
        api('/api/admin/workspaces').catch(() => ({ data: [] })),
      ]);
      const catalog = cat.data;
      // Modules ordered by workspace, so the editor can show a heading per workspace.
      const wsOrder = ws.data.map((w) => w.key);
      catalog.workspaces = new Map(ws.data.map((w) => [w.key, w.name]));
      catalog.modules.sort((a, b) => (wsOrder.indexOf(a.workspace_key) + 1 || 999) - (wsOrder.indexOf(b.workspace_key) + 1 || 999));
      const known = new Set(catalog.modules.flatMap((m) => catalog.actions.map((a) => m.module_key + '.' + a)));
      const fieldKeys = new Set(catalog.modules.flatMap((m) => m.fields.map((f) => f.key)));
      const actionKeys = new Set(catalog.modules.flatMap((m) => m.actions.map((a) => a.key)));
      const scopeKeys = new Set(catalog.modules.flatMap((m) => m.scopes.map((s) => s.resource)));
      const keys = (role?.permissions || []).map((p) => p.permission_key);
      Object.assign(state, {
        role, catalog, tab: 'modules', dirty: false,
        perms: new Set(keys.filter((k) => known.has(k))),
        extraPerms: keys.filter((k) => !known.has(k)),           // kept as they are (e.g. "*" or legacy keys)
        fields: new Map(), denied: new Set(), scopes: new Map(),
        extra: { record_scopes: [], field_policies: [], action_policies: [] },
      });
      for (const f of policy.data.field_policies) {
        const k = f.resource_key + '.' + f.field_key;
        if (fieldKeys.has(k)) state.fields.set(k, f.policy === 'masked' ? 'hidden' : f.policy); else state.extra.field_policies.push(f);
      }
      for (const a of policy.data.action_policies) {
        const k = a.resource_key + '.' + a.action_key;
        if (actionKeys.has(k)) { if (!a.allowed) state.denied.add(k); } else state.extra.action_policies.push(a);
      }
      for (const s of policy.data.record_scopes) {
        if (scopeKeys.has(s.resource_key)) state.scopes.set(s.resource_key, s.scope_type === 'own' ? 'own' : 'organization'); else state.extra.record_scopes.push(s);
      }
      renderShell();
      show();
    } catch (e) { toast(e.message); }
  }

  function counts() {
    const fields = [...state.fields.values()].filter((p) => p !== 'visible').length;
    const scopes = [...state.scopes.values()].filter((p) => p === 'own').length;
    return { modules: state.perms.size, fields, actions: state.denied.size, scopes };
  }

  function renderShell() {
    const r = state.role; const sys = !!r?.is_system;
    el('roleEditor').innerHTML = `
      <div class="re-head">
        <button type="button" class="re-back" data-re="back">← Kembali</button>
        <span class="re-crumb">Roles &amp; Permissions</span>
      </div>
      ${sys ? '<div class="notice">Role sistem tidak dapat diubah. Buat role baru untuk mengatur hak akses khusus.</div>' : ''}
      <form class="re-card re-identity" id="reForm" autocomplete="off">
        <div class="re-grid">
          <label class="re-field"><span>Nama role</span><input name="name" required maxlength="120" placeholder="Supervisor Gudang" value="${h(r?.name || '')}" ${sys ? 'disabled' : ''}></label>
          <label class="re-field"><span>Kode unik</span><input name="code" required maxlength="80" pattern="[a-z0-9_]{2,80}" placeholder="supervisor_gudang" value="${h(r?.code || '')}" ${sys ? 'disabled' : ''}><small>Huruf kecil, angka, garis bawah.</small></label>
          <label class="re-field re-full"><span>Deskripsi</span><input name="description" maxlength="2000" placeholder="Tanggung jawab role ini" value="${h(r?.description || '')}" ${sys ? 'disabled' : ''}></label>
        </div>
      </form>
      <div class="re-card re-matrix">
        <div class="re-matrix-head"><div><h2>Matriks Hak Akses</h2><p>Atur keamanan berlapis per modul tanpa mengubah kode.</p></div></div>
        <div class="re-tabs" role="tablist" id="reTabs"></div>
        <div id="reBody"></div>
      </div>
      <div class="re-savebar">
        <span class="re-summary" id="reSummary"></span>
        <button type="button" class="btn secondary" data-re="back">Batal</button>
        <button type="button" class="btn" data-re="save" ${sys ? 'disabled' : ''}>${r ? 'Simpan perubahan' : 'Buat role'}</button>
      </div>`;
    const form = el('reForm');
    form.name.addEventListener('input', () => { state.dirty = true; if (!state.role && !form.code.dataset.touched) form.code.value = codeFrom(form.name.value); });
    form.code.addEventListener('input', () => { form.code.dataset.touched = '1'; state.dirty = true; });
    form.description.addEventListener('input', () => { state.dirty = true; });
    form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
    renderTabs(); renderBody();
  }

  function renderTabs() {
    const c = counts();
    el('reTabs').innerHTML = TABS.map(([k, label]) => `<button type="button" role="tab" aria-selected="${state.tab === k}" class="${state.tab === k ? 'on' : ''}" data-tab="${k}">${ICONS[k]}<span>${label}</span>${c[k] ? `<b>${c[k]}</b>` : ''}</button>`).join('');
    const parts = [`${c.modules} izin modul`];
    if (c.fields) parts.push(`${c.fields} data dibatasi`);
    if (c.actions) parts.push(`${c.actions} aksi diblokir`);
    if (c.scopes) parts.push(`${c.scopes} cakupan data sendiri`);
    el('reSummary').textContent = parts.join(' · ');
  }

  const ICONS = {
    modules: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
    fields: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    actions: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3v3M3 9h3M5 5l2 2M11 11l9 3-4 2-2 4z"/></svg>',
    scopes: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/></svg>',
  };

  const enabledNote = (m) => (m.enabled ? '' : '<span class="re-tag warn">Belum aktif di organisasi</span>');
  const group = (m, inner, extra = '') => `<section class="re-group"><header><span class="re-dot"></span><h3>${h(m.name)}</h3>${enabledNote(m)}${extra}</header><div class="re-items">${inner}</div></section>`;
  const empty = (text) => `<div class="re-empty">${text}</div>`;
  // Render module groups with a workspace heading whenever the workspace changes.
  const byWorkspace = (mods, fn) => {
    let last = null;
    return mods.map((m) => {
      const head = m.workspace_key !== last ? `<h4 class="re-ws">${h(state.catalog.workspaces?.get(m.workspace_key) || m.workspace_key || 'Workspace')}</h4>` : '';
      last = m.workspace_key;
      return head + fn(m);
    }).join('');
  };

  function renderBody() {
    const cat = state.catalog; const sys = !!state.role?.is_system; const dis = sys ? 'disabled' : '';
    const info = TABS.find(([k]) => k === state.tab)[2];
    let html = `<div class="re-info"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg><p>${info}</p></div>`;
    if (state.tab === 'modules') {
      html += `<div class="re-bulk"><button type="button" class="re-link" data-bulk="all" ${dis}>Pilih semua</button><button type="button" class="re-link" data-bulk="read" ${dis}>Hanya lihat semua</button><button type="button" class="re-link" data-bulk="none" ${dis}>Kosongkan</button></div>`;
      html += byWorkspace(cat.modules, (m) => {
        const n = cat.actions.filter((a) => state.perms.has(m.module_key + '.' + a)).length;
        const all = n === cat.actions.length;
        return group(m, `<div class="re-chips">${cat.actions.map((a) => {
          const k = m.module_key + '.' + a; const on = state.perms.has(k);
          return `<label class="re-chip ${on ? 'on' : ''}"><input type="checkbox" data-perm="${k}" ${on ? 'checked' : ''} ${dis}><span class="re-box"></span>${ACTION_LABELS[a]}</label>`;
        }).join('')}</div>`, `<span class="re-count">${n}/${cat.actions.length}</span><button type="button" class="re-link" data-allmod="${m.module_key}" ${dis}>${all ? 'Kosongkan' : 'Semua'}</button>`);
      });
    } else if (state.tab === 'fields') {
      const mods = cat.modules.filter((m) => m.fields.length);
      html += mods.length ? byWorkspace(mods, (m) => group(m, m.fields.map((f) => {
        const cur = state.fields.get(f.key) || 'visible';
        return `<div class="re-item"><div class="re-item-head"><strong>${h(f.label)}</strong><code>${h(f.key)}</code></div>${f.hint ? `<p>${h(f.hint)}</p>` : ''}
          <div class="re-seg" role="radiogroup" aria-label="${h(f.label)}">${f.policies.map((p) => `<button type="button" role="radio" aria-checked="${cur === p}" class="re-opt p-${p} ${cur === p ? 'on' : ''}" data-field="${h(f.key)}" data-policy="${p}" ${dis}><i></i>${FIELD_LABELS[p]}</button>`).join('')}</div></div>`;
      }).join(''))) : empty('Belum ada modul yang mendeklarasikan data sensitif.');
    } else if (state.tab === 'actions') {
      const mods = cat.modules.filter((m) => m.actions.length);
      html += mods.length ? byWorkspace(mods, (m) => group(m, m.actions.map((a) => {
        const ok = !state.denied.has(a.key);
        return `<label class="re-item re-action ${ok ? 'on' : 'off'}"><input type="checkbox" data-action="${h(a.key)}" ${ok ? 'checked' : ''} ${dis}><span class="re-box"></span>
          <span class="re-action-text"><span class="re-item-head"><strong>${h(a.label)}</strong><code>${h(a.key)}</code></span>${a.hint ? `<p>${h(a.hint)}</p>` : ''}<em>${ok ? 'Diizinkan' : 'Diblokir'}</em></span></label>`;
      }).join(''))) : empty('Belum ada modul yang mendeklarasikan aksi khusus.');
    } else {
      const mods = cat.modules.filter((m) => m.scopes.length);
      html += mods.length ? byWorkspace(mods, (m) => group(m, m.scopes.map((s) => {
        const cur = state.scopes.get(s.resource) || 'organization';
        return `<div class="re-item"><div class="re-item-head"><strong>${h(s.label)}</strong><code>${h(s.resource)}</code></div>${s.hint ? `<p>${h(s.hint)}</p>` : ''}
          <div class="re-seg" role="radiogroup" aria-label="${h(s.label)}">${['organization', 'own'].map((p) => `<button type="button" role="radio" aria-checked="${cur === p}" class="re-opt ${p === 'own' ? 'p-own' : 'p-visible'} ${cur === p ? 'on' : ''}" data-scope="${h(s.resource)}" data-value="${p}" ${dis}><i></i>${SCOPE_LABELS[p]}</button>`).join('')}</div></div>`;
      }).join(''))) : empty('Belum ada modul yang mendukung cakupan data.');
    }
    el('reBody').innerHTML = html;
  }

  function setPerm(k, on) {
    const [mod, act] = [k.slice(0, k.lastIndexOf('.')), k.slice(k.lastIndexOf('.') + 1)];
    if (on) { state.perms.add(k); if (act !== 'read') state.perms.add(mod + '.read'); }   // any action needs "Lihat"
    else if (act === 'read') state.catalog.actions.forEach((a) => state.perms.delete(mod + '.' + a));
    else state.perms.delete(k);
  }

  document.addEventListener('click', (e) => {
    const root = el('roleEditor'); if (!root || root.classList.contains('hidden') || !root.contains(e.target)) return;
    const t = e.target.closest('[data-re],[data-tab],[data-bulk],[data-allmod],[data-field],[data-scope]');
    if (!t || t.disabled) return;
    if (t.dataset.re === 'back') { if (!state.dirty || confirm('Buang perubahan yang belum disimpan?')) close(); return; }
    if (t.dataset.re === 'save') { save(); return; }
    if (t.dataset.tab) { state.tab = t.dataset.tab; renderTabs(); renderBody(); return; }
    const cat = state.catalog;
    if (t.dataset.bulk) {
      state.perms.clear();
      if (t.dataset.bulk !== 'none') cat.modules.forEach((m) => (t.dataset.bulk === 'all' ? cat.actions : ['read']).forEach((a) => state.perms.add(m.module_key + '.' + a)));
    } else if (t.dataset.allmod) {
      const m = t.dataset.allmod; const all = cat.actions.every((a) => state.perms.has(m + '.' + a));
      cat.actions.forEach((a) => (all ? state.perms.delete(m + '.' + a) : state.perms.add(m + '.' + a)));
    } else if (t.dataset.field) state.fields.set(t.dataset.field, t.dataset.policy);
    else if (t.dataset.scope) state.scopes.set(t.dataset.scope, t.dataset.value);
    state.dirty = true; renderTabs(); renderBody();
  });
  document.addEventListener('change', (e) => {
    const root = el('roleEditor'); if (!root || !root.contains(e.target)) return;
    const t = e.target;
    if (t.dataset.perm) setPerm(t.dataset.perm, t.checked);
    else if (t.dataset.action) { if (t.checked) state.denied.delete(t.dataset.action); else state.denied.add(t.dataset.action); }
    else return;
    state.dirty = true; renderTabs(); renderBody();
  });

  let saving = false;
  async function save() {
    if (saving || state.role?.is_system) return;
    const form = el('reForm');
    if (!form.reportValidity()) return;
    const name = form.name.value.trim(); const code = form.code.value.trim().toLowerCase(); const description = form.description.value.trim();
    const split = (k) => { const i = k.lastIndexOf('.'); return [k.slice(0, i), k.slice(i + 1)]; };
    const firstSplit = (k) => { const i = k.indexOf('.'); return [k.slice(0, i), k.slice(i + 1)]; };
    const permissions = [...state.perms, ...state.extraPerms];
    const policies = {
      record_scopes: [...state.extra.record_scopes, ...[...state.scopes].filter(([, v]) => v === 'own').map(([resource_key]) => ({ resource_key, scope_type: 'own' }))],
      field_policies: [...state.extra.field_policies, ...[...state.fields].filter(([, v]) => v !== 'visible').map(([k, policy]) => { const [resource_key, field_key] = firstSplit(k); return { resource_key, field_key, policy }; })],
      action_policies: [...state.extra.action_policies, ...[...state.denied].map((k) => { const [resource_key, action_key] = split(k); return { resource_key, action_key, allowed: false }; })],
    };
    saving = true;
    const btn = el('roleEditor').querySelector('[data-re="save"]'); btn.disabled = true; btn.textContent = 'Menyimpan…';
    try {
      let id = state.role?.id;
      if (id) await api('/api/admin/roles/' + id, { method: 'PATCH', body: JSON.stringify({ name, code, description, permissions }) });
      else id = (await api('/api/admin/roles', { method: 'POST', body: JSON.stringify({ organization_id: orgId, name, code, description, permissions }) })).data.id;
      await api('/api/admin/roles/' + id + '/policies', { method: 'PUT', body: JSON.stringify(policies) });
      state.dirty = false;
      toast(state.role ? 'Role diperbarui.' : 'Role dibuat.');
      close(); loadRoles().catch((e) => toast(e.message));
    } catch (e) {
      toast(e.message); btn.disabled = false; btn.textContent = state.role ? 'Simpan perubahan' : 'Buat role';
    } finally { saving = false; }
  }

  window.openRoleEditor = open;
  window.closeRoleEditor = close;
})();
