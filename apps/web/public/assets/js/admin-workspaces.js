// Settings Center: Workspaces and Access Groups pages.
//   Workspaces     create / edit / enable workspaces, choose the workspaces of
//                  the selected organization, and place projects in a workspace.
//   Access Groups  named sets of projects granted to several users at once.
// Classic script: uses the Settings Center globals ($, api, toast, orgId,
// openEditor, showPage).
(function () {
  const COLORS = ['blue', 'teal', 'violet', 'amber', 'green', 'indigo', 'slate'];
  const ICONS = ['layers', 'building', 'kanban', 'truck', 'box', 'users', 'chart', 'grid', 'target', 'receipt', 'factory', 'megaphone', 'clock', 'file', 'shield'];
  const SWATCH = { blue: '#4263d6', teal: '#13807a', violet: '#6a4fc9', amber: '#b8620f', green: '#217a4f', indigo: '#3e55b8', slate: '#4a5a73' };
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const post = (url, method, body) => api(url, { method, body: JSON.stringify(body) });
  const dot = (w) => `<span class="ws-dot" style="background:${SWATCH[w.color] || SWATCH.blue}"></span>`;

  // ------------------------------------------------------------ workspaces
  async function loadWorkspaces() {
    const [ws, orgWs, mods] = await Promise.all([
      api('/api/admin/workspaces'),
      api('/api/admin/organizations/' + orgId + '/workspaces'),
      api('/api/admin/modules'),
    ]);
    const host = $('wsHost');
    const all = ws.data;
    const implemented = mods.data.filter((m) => all.some((w) => w.modules.some((x) => x.module_key === m.module_key)));
    host.innerHTML = `
      <div class="panel"><div class="panelhead"><div><h2>Workspaces</h2><div class="small">A workspace groups projects (Corporate ERP, LogiSource, …). Users get access per project, across workspaces.</div></div><button class="btn" data-ws="new">+ New Workspace</button></div>
        <div class="tablewrap"><table><thead><tr><th>Workspace</th><th>Key</th><th>Projects</th><th>Organizations</th><th>Status</th><th>Actions</th></tr></thead><tbody>
        ${all.map((w) => `<tr><td>${dot(w)}<b>${esc(w.name)}</b>${w.is_system ? ' <span class="badge">Main</span>' : ''}<div class="small">${esc(w.description)}</div></td><td><code>${esc(w.key)}</code></td>
          <td class="ws-projects"><b>${w.modules.length}</b>${w.modules.length ? ` · <span class="small">${esc(w.modules.map((m) => m.name).join(', '))}</span>` : ' <span class="small">· empty</span>'}</td><td>${w.organization_count}</td>
          <td><span class="badge${w.status === 'active' ? '' : ' off'}">${w.status}</span></td>
          <td><div class="row-actions"><button class="btn outline" data-ws="edit" data-key="${esc(w.key)}">Edit</button>
            ${w.is_system ? '' : `<button class="btn ${w.status === 'active' ? 'danger-outline' : 'outline'}" data-ws="toggle" data-key="${esc(w.key)}">${w.status === 'active' ? 'Disable' : 'Activate'}</button>`}
            ${!w.is_system && !w.modules.length ? `<button class="btn danger-outline" data-ws="delete" data-key="${esc(w.key)}">Delete</button>` : ''}</div></td></tr>`).join('')}
        </tbody></table></div></div>
      <div class="panel"><div class="panelhead"><div><h2>Workspaces for this organization</h2><div class="small">Projects of a workspace open only for organizations that use it. Members still need project access (Users or Access Groups).</div></div></div>
        <div class="ws-toggles">${orgWs.data.map((w) => `<label class="ws-toggle${w.status === 'active' ? '' : ' off'}"><input type="checkbox" data-org-ws="${esc(w.key)}" ${w.enabled ? 'checked' : ''}>${dot(w)}<span><b>${esc(w.name)}</b><small>${w.module_count} project${w.status === 'active' ? '' : ' · disabled'}</small></span></label>`).join('')}</div>
        <div class="form-actions"><button class="btn" data-ws="save-org">Save Organization Workspaces</button></div></div>
      <div class="panel"><div class="panelhead"><div><h2>Project placement</h2><div class="small">Move a project to another workspace. It stays the same project with the same data; only its grouping changes.</div></div></div>
        <div class="tablewrap"><table><thead><tr><th>Project</th><th>Key</th><th>Status</th><th>Workspace</th></tr></thead><tbody>
        ${implemented.map((m) => { const cur = all.find((w) => w.modules.some((x) => x.module_key === m.module_key)); return `<tr><td>${esc(m.name)}</td><td><code>${esc(m.module_key)}</code></td><td>${esc(m.status)}</td>
          <td><select data-move="${esc(m.module_key)}" aria-label="Workspace for ${esc(m.name)}">${all.map((w) => `<option value="${esc(w.key)}" ${cur?.key === w.key ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select></td></tr>`; }).join('')}
        </tbody></table></div></div>`;

    host.onclick = async (e) => {
      const b = e.target.closest('[data-ws]'); if (!b) return;
      const w = all.find((x) => x.key === b.dataset.key);
      try {
        if (b.dataset.ws === 'new') editWorkspace(null);
        else if (b.dataset.ws === 'edit') editWorkspace(w);
        else if (b.dataset.ws === 'toggle') {
          const next = w.status === 'active' ? 'disabled' : 'active';
          if (next === 'disabled' && !confirm(`Disable ${w.name}? Its projects close for every organization until it is activated again.`)) return;
          await post('/api/admin/workspaces/' + w.key, 'PATCH', { status: next }); toast(`Workspace ${next === 'active' ? 'activated' : 'disabled'}`); await loadWorkspaces();
        } else if (b.dataset.ws === 'delete') {
          if (!confirm(`Delete workspace ${w.name}?`)) return;
          await api('/api/admin/workspaces/' + w.key, { method: 'DELETE' }); toast('Workspace deleted'); await loadWorkspaces();
        } else if (b.dataset.ws === 'save-org') {
          const values = [...host.querySelectorAll('[data-org-ws]')].map((i) => ({ workspace_key: i.dataset.orgWs, enabled: i.checked }));
          await post('/api/admin/organizations/' + orgId + '/workspaces', 'PUT', { workspaces: values }); toast('Organization workspaces updated'); await loadWorkspaces();
        }
      } catch (err) { toast(err.message); }
    };
    host.onchange = async (e) => {
      const sel = e.target.closest('[data-move]'); if (!sel) return;
      try { await post('/api/admin/modules/' + sel.dataset.move + '/workspace', 'PUT', { workspace_key: sel.value }); toast('Project moved'); await loadWorkspaces(); } catch (err) { toast(err.message); }
    };
  }

  function editWorkspace(w) {
    openEditor({
      page: 'workspaces', context: 'Workspaces',
      title: w ? 'Edit Workspace' : 'New Workspace',
      description: w ? 'Update the name, description and look of this workspace.' : 'A new workspace starts empty. Enable it for an organization, then move or add projects into it.',
      fields: [
        { key: 'name', label: 'Workspace Name', required: true, placeholder: 'LogiSource' },
        ...(w ? [] : [{ key: 'key', label: 'Key', placeholder: 'logisource', help: 'Lowercase letters, numbers and hyphens. Left empty, it is made from the name. Cannot be changed later.' }]),
        { key: 'description', label: 'Description', type: 'textarea', full: true },
        { key: 'icon', label: 'Icon', type: 'select', options: ICONS.map((v) => ({ value: v, label: v })) },
        { key: 'color', label: 'Color', type: 'select', options: COLORS.map((v) => ({ value: v, label: v })) },
        { key: 'sort_order', label: 'Sort Order', type: 'number', min: 0, step: 1 },
        ...(w ? [] : [{ key: 'enable', label: 'Enable for this organization', type: 'checks', full: true, options: [{ value: 'yes', label: 'Use this workspace in the selected organization right away' }] }]),
      ],
      values: w ? { name: w.name, description: w.description, icon: w.icon, color: w.color, sort_order: w.sort_order } : { icon: 'layers', color: 'teal', sort_order: 100, enable: ['yes'] },
      save: async (d) => {
        const body = { name: d.name, description: d.description, icon: d.icon, color: d.color, sort_order: Number(d.sort_order || 100) };
        if (w) { await post('/api/admin/workspaces/' + w.key, 'PATCH', body); return; }
        const r = await post('/api/admin/workspaces', 'POST', { ...body, ...(d.key ? { key: d.key.trim() } : {}) });
        if ((d.enable || []).includes('yes')) await post('/api/admin/organizations/' + orgId + '/workspaces', 'PUT', { workspaces: [{ workspace_key: r.data.key, enabled: true }] });
      },
    });
  }

  // --------------------------------------------------------- access groups
  async function loadGroups() {
    const g = await api('/api/admin/access-groups?organization_id=' + encodeURIComponent(orgId));
    const host = $('groupHost');
    host.innerHTML = `<div class="panel"><div class="panelhead"><div><h2>Access Groups</h2><div class="small">A group grants its projects to every member. Use it for teams (e.g. “Tim LogiSource Ops”), instead of ticking projects user by user.</div></div><button class="btn" data-g="new">+ New Group</button></div>
      <div class="tablewrap"><table><thead><tr><th>Group</th><th>Projects</th><th>Members</th><th>Actions</th></tr></thead><tbody>
      ${g.data.length ? g.data.map((x) => `<tr><td><b>${esc(x.name)}</b><div class="small">${esc(x.description)}</div></td><td>${x.modules.length ? esc(x.modules.join(', ')) : '<span class="small">None</span>'}</td>
        <td>${x.members.length ? esc(x.members.map((m) => m.full_name).join(', ')) : '<span class="small">None</span>'}</td>
        <td><div class="row-actions"><button class="btn outline" data-g="edit" data-id="${x.id}">Edit</button><button class="btn danger-outline" data-g="delete" data-id="${x.id}">Delete</button></div></td></tr>`).join('')
        : '<tr><td colspan="4" class="empty">No access groups yet.</td></tr>'}
      </tbody></table></div></div>`;
    host.onclick = async (e) => {
      const b = e.target.closest('[data-g]'); if (!b) return;
      const x = g.data.find((y) => y.id === b.dataset.id);
      try {
        if (b.dataset.g === 'delete') {
          if (!confirm(`Delete access group ${x.name}? Members lose the projects granted only through it.`)) return;
          await api('/api/admin/access-groups/' + x.id, { method: 'DELETE' }); toast('Access group deleted'); await loadGroups();
        } else await editGroup(b.dataset.g === 'edit' ? x : null);
      } catch (err) { toast(err.message); }
    };
  }

  async function editGroup(group) {
    const [mods, ws, users] = await Promise.all([
      api('/api/admin/organizations/' + orgId + '/modules'),
      api('/api/admin/workspaces'),
      api('/api/admin/users?organization_id=' + encodeURIComponent(orgId)),
    ]);
    const order = ws.data.map((w) => w.key); const names = new Map(ws.data.map((w) => [w.key, w.name]));
    const enabled = mods.data.filter((m) => m.status === 'available' && m.enabled)
      .sort((a, b) => (order.indexOf(a.workspace_key) - order.indexOf(b.workspace_key)) || a.name.localeCompare(b.name));
    openEditor({
      page: 'groups', context: 'Access Groups',
      title: group ? 'Edit Access Group' : 'New Access Group',
      description: 'Members get every project in this group, in addition to the projects granted to them directly.',
      fields: [
        { key: 'name', label: 'Group Name', required: true },
        { key: 'description', label: 'Description' },
        { key: 'modules', label: 'Projects', type: 'checks', full: true, options: enabled.map((m) => ({ value: m.module_key, label: m.name, group: names.get(m.workspace_key) || m.workspace_key })) },
        { key: 'members', label: 'Members', type: 'checks', full: true, options: users.data.filter((u) => !u.is_platform_owner).map((u) => ({ value: u.id, label: `${u.full_name} · ${u.email}` })) },
      ],
      values: group ? { name: group.name, description: group.description, modules: group.modules, members: group.members.map((m) => m.id) } : { modules: [], members: [] },
      save: async (d) => {
        const body = { name: d.name, description: d.description, modules: d.modules || [], member_ids: d.members || [] };
        if (group) await post('/api/admin/access-groups/' + group.id, 'PATCH', body);
        else await post('/api/admin/access-groups', 'POST', { ...body, organization_id: orgId });
      },
    });
  }

  // ----------------------------------------------------------- demo requests
  const STATE = { pending: ['Menunggu', 'off'], approved: ['Aktif', ''], rejected: ['Ditolak', 'off'], expired: ['Berakhir', 'off'], cancelled: ['Dibatalkan', 'off'] };
  const fmtDate = (d) => (d ? new Date(d).toLocaleString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
  async function loadDemo() {
    const d = await api('/api/admin/demo-requests');
    const st = d.settings; const orgs = d.organizations;
    const orgSel = (name, value, empty) => `<select data-set="${name}">${empty ? `<option value="">${empty}</option>` : ''}${orgs.map((o) => `<option value="${o.id}" ${o.id === value ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select>`;
    const host = $('demoHost');
    const pending = d.data.filter((x) => x.state === 'pending');
    host.innerHTML = `
      <div class="panel"><div class="panelhead"><div><h2>Google sign-in</h2><div class="small">${st.google_enabled ? 'Aktif: tombol "Masuk dengan Google" tampil di halaman login.' : 'Belum aktif: isi GOOGLE_CLIENT_ID dan GOOGLE_CLIENT_SECRET di environment ORVA.'}</div></div><span class="badge${st.google_enabled ? '' : ' off'}">${st.google_enabled ? 'on' : 'off'}</span></div>
        <div class="grid three"><div class="field"><label>Organisasi untuk pengguna Google baru</label>${orgSel('portal_organization_id', st.portal_organization_id, '— pendaftaran ditutup —')}</div>
          <div class="field"><label>Organisasi demo ERP</label>${orgSel('demo_organization_id', st.demo_organization_id, 'Orva Company (bawaan)')}</div>
          <div class="field"><label>Lama demo (hari)</label><input type="number" min="1" max="365" data-set="demo_days" value="${st.demo_days}"></div></div>
        <div class="notice">Pengguna Google baru masuk ke organisasi di atas dengan peran "Pengguna Google": tools workspace LogiSource dan aplikasi eksternal, tanpa Settings Center dan Connected Apps. Daftar tools diatur di Access Groups → "Pengguna Google".</div>
        <div class="form-actions"><button class="btn" data-demo="save-settings">Simpan pengaturan</button></div></div>
      <div class="panel"><div class="panelhead"><div><h2>Permintaan demo</h2><div class="small">${pending.length ? `${pending.length} menunggu persetujuan` : 'Tidak ada yang menunggu'}</div></div></div>
        <div class="tablewrap"><table><thead><tr><th>Pemohon</th><th>Perusahaan</th><th>Kebutuhan</th><th>Diminta</th><th>Status</th><th>Aksi</th></tr></thead><tbody>
        ${d.data.length ? d.data.map((x) => `<tr><td><b>${esc(x.full_name)}</b><div class="small">${esc(x.email)}${x.phone ? ` · ${esc(x.phone)}` : ''}</div></td>
          <td>${esc(x.company)}<div class="small">${esc([x.job_title, x.company_size && `${x.company_size} karyawan`].filter(Boolean).join(' · '))}</div></td>
          <td class="ws-projects small">${esc(x.needs || '—')}</td><td class="small">${fmtDate(x.created_at)}</td>
          <td><span class="badge ${STATE[x.state][1]}">${STATE[x.state][0]}</span><div class="small">${x.state === 'approved' ? `s.d. ${fmtDate(x.expires_at)}${x.demo_organization ? ` · ${esc(x.demo_organization)}` : ''}` : x.decision_note ? esc(x.decision_note) : ''}</div></td>
          <td><div class="row-actions">${x.state === 'pending' ? `<button class="btn" data-demo="approve" data-id="${x.id}">Setujui</button><button class="btn danger-outline" data-demo="reject" data-id="${x.id}">Tolak</button>` : x.state === 'approved' ? `<button class="btn danger-outline" data-demo="end" data-id="${x.id}">Akhiri demo</button>` : ''}</div></td></tr>`).join('')
          : '<tr><td colspan="6" class="empty">Belum ada permintaan demo.</td></tr>'}
        </tbody></table></div></div>`;
    host.onclick = async (e) => {
      const b = e.target.closest('[data-demo]'); if (!b) return;
      try {
        if (b.dataset.demo === 'save-settings') {
          const val = (n) => host.querySelector(`[data-set="${n}"]`).value;
          await post('/api/admin/portal-settings', 'PUT', { portal_organization_id: val('portal_organization_id') || null, demo_organization_id: val('demo_organization_id') || null, demo_days: Number(val('demo_days')) });
          toast('Pengaturan disimpan');
        } else if (b.dataset.demo === 'approve') {
          const days = prompt('Lama demo (hari):', String(st.demo_days)); if (!days) return;
          await post(`/api/admin/demo-requests/${b.dataset.id}/approve`, 'POST', { days: Number(days) }); toast('Demo disetujui');
        } else if (b.dataset.demo === 'reject') {
          const note = prompt('Alasan (dikirim ke pemohon, boleh kosong):', ''); if (note === null) return;
          await post(`/api/admin/demo-requests/${b.dataset.id}/reject`, 'POST', { note }); toast('Permintaan ditolak');
        } else if (b.dataset.demo === 'end') {
          if (!confirm('Akhiri demo sekarang? Akses pemohon ke organisasi demo langsung berhenti.')) return;
          await post(`/api/admin/demo-requests/${b.dataset.id}/end`, 'POST', {}); toast('Demo diakhiri');
        }
        await loadDemo();
      } catch (err) { toast(err.message); }
    };
  }

  window.OrvaWorkspaces = { loadWorkspaces, loadGroups, loadDemo };
  // Deep links such as /admin#workspaces also work while the page is open.
  window.addEventListener('hashchange', () => { const p = location.hash.slice(1); if (titles[p]) showPage(p); });
  const css = document.createElement('style');
  css.textContent = `.ws-dot{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:8px;vertical-align:middle}
    .ws-toggles{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px}
    .ws-toggle{display:flex;align-items:center;gap:10px;padding:12px;border:1px solid var(--line);border-radius:10px;background:#fff;cursor:pointer}
    .ws-toggle span{display:flex;flex-direction:column}.ws-toggle small{color:var(--muted);font-size:11px}.ws-toggle.off{opacity:.6}
    .ws-projects{white-space:normal;min-width:260px;max-width:460px;line-height:1.5}`;
  document.head.append(css);
})();
