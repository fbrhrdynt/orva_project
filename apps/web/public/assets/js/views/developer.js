// Developer API views: API keys with usage, and the API reference.
import { html, raw, render, icon, api, fmt, toast, toastError, openModal, confirmDialog, busy, $, $$, freshView } from '../core.js';
import { pageHeader, kpiCard, badge, errorState, loadingBlock, trendChart, tabs } from '../components.js';
import { registerNav, can, state } from '../shell.js';

const M = 'developer';
registerNav(M, [{ items: [{ label: 'API key', href: '/developer', icon: 'lock', match: /^\/developer\/?$/ }, { label: 'Referensi API', href: '/developer/docs', icon: 'file' }] }]);
const STATE = { active: ['Aktif', 'green'], expired: ['Kedaluwarsa', 'amber'], revoked: ['Dicabut', ''] };
const copy = async (t, m = 'Disalin') => { try { await navigator.clipboard.writeText(t); toast(m); } catch { toastError(new Error('Salin manual.')); } };

export async function keys(el) {
  el = freshView(el);
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Developer API' }], title: 'API key', description: 'Key untuk memanggil API publik ORVA dari aplikasi atau skrip Anda.',
    actions: html`<a class="btn" href="/developer/docs">${icon('file', 'sm')} Referensi API</a>${can(M, 'create') ? html`<button class="btn primary" data-new>${icon('plus', 'sm')} API key baru</button>` : ''}` })}<div data-body>${loadingBlock()}</div></div>`);
  let k; let u;
  try { [k, u] = await Promise.all([api('/api/developer/keys'), api('/api/developer/usage')]); } catch (err) { render($('[data-body]', el), errorState(err.message)); return; }
  const active = k.data.filter((x) => x.state === 'active');
  render($('[data-body]', el), html`<div class="grid g-4" style="margin-bottom:16px">${kpiCard({ label: 'Key aktif', value: fmt.number(active.length), icon: 'lock' })}${kpiCard({ label: 'Request 30 hari', value: fmt.number(u.data.reduce((a, d) => a + d.requests, 0)), icon: 'chart' })}</div>
    <div class="grid g-main"><div class="card"><div class="card-head"><h3>API key</h3></div><div class="card-body flush">${k.data.length ? html`<div class="table-wrap"><table class="data"><thead><tr><th>Nama</th><th>Cakupan</th><th>Terakhir dipakai</th><th class="num">Request 30 hr</th><th>Status</th><th></th></tr></thead><tbody>
      ${k.data.map((x) => html`<tr><td><b>${x.name}</b><div class="secondary-text"><code>${x.prefix}…</code>${x.mine ? '' : ` · ${x.owner_name}`}</div></td><td>${x.scopes.map((s) => html`<span class="badge plain" style="margin-right:4px">${s}</span>`)}</td>
        <td>${x.last_used_at ? fmt.ago(x.last_used_at) : 'Belum pernah'}${x.expires_at ? html`<div class="secondary-text">berlaku s.d. ${fmt.date(x.expires_at)}</div>` : ''}</td><td class="num">${fmt.number(x.requests_30d)}</td><td>${badge(...STATE[x.state])}</td>
        <td>${x.state === 'active' && can(M, 'update') ? html`<button class="btn sm ghost" data-revoke="${x.id}">Cabut</button>` : ''}</td></tr>`)}</tbody></table></div>`
      : html`<p class="muted small" style="padding:16px 18px;margin:0">Belum ada API key. Buat key, lalu panggil API dengan header <code>Authorization: Bearer orva_…</code></p>`}</div></div>
      <div class="card"><div class="card-head"><h3>Pemakaian 30 hari</h3></div><div class="card-body">${trendChart(u.data.map((d) => ({ ...d, label: d.day.slice(8) })), [{ key: 'requests', label: 'Request' }], { kind: 'column', height: 180, format: (v) => (Number.isInteger(v) ? fmt.number(v) : '') })}</div></div></div>`);
  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-new]')) newKey(k.scopes, () => keys(el));
    const r = e.target.closest('[data-revoke]');
    if (r && await confirmDialog({ title: 'Cabut API key?', message: 'Aplikasi yang memakai key ini langsung tidak bisa memanggil API.', confirmLabel: 'Cabut', danger: true })) {
      try { await api(`/api/developer/keys/${r.dataset.revoke}/revoke`, { method: 'POST', body: {} }); toast('API key dicabut'); keys(el); } catch (err) { toastError(err); }
    }
  });
}
function newKey(scopes, done) {
  const m = openModal({ title: 'API key baru', body: html`<div class="form-grid"><div class="field full"><label>Nama<span class="req">*</span></label><input class="input" name="name" maxlength="80" placeholder="mis. Integrasi website"></div>
      <div class="field full"><label>Cakupan</label>${Object.entries(scopes).map(([k, l]) => html`<label class="row small" style="margin:4px 0"><input type="checkbox" name="scope" value="${k}" ${k !== 'verification' ? raw('checked') : ''}> <b>${k}</b> — ${l}</label>`)}</div>
      <div class="field"><label>Masa berlaku</label><select class="input" name="days"><option value="">Tanpa batas</option><option value="30">30 hari</option><option value="90">90 hari</option><option value="365" selected>1 tahun</option></select></div></div><div class="callout red hidden" data-err style="margin-top:10px"></div>`,
    footer: html`<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Buat key</button>` });
  $('[data-ok]', m.el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const r = await api('/api/developer/keys', { method: 'POST', body: { name: $('[name=name]', m.el).value, scopes: $$('[name=scope]:checked', m.el).map((x) => x.value), days: $('[name=days]', m.el).value || null } });
      m.close(); done();
      const s = openModal({ title: 'Simpan API key Anda', body: html`<p>Token ini hanya ditampilkan <b>sekali</b>. Simpan di tempat aman (mis. variabel lingkungan), jangan di kode yang dipublikasikan.</p><pre class="tool-pre" style="white-space:pre-wrap;word-break:break-all">${r.data.token}</pre>`,
        footer: html`<button class="btn primary" data-copy-token>${icon('copy', 'sm')} Salin token</button><button class="btn" data-close>Sudah disimpan</button>` });
      $('[data-copy-token]', s.el).addEventListener('click', () => copy(r.data.token, 'Token disalin'));
    } catch (err) { const b = $('[data-err]', m.el); b.textContent = err.message; b.classList.remove('hidden'); }
  }));
}

export function docs(el) {
  el = freshView(el);
  const base = location.origin;
  const ex = {
    uuid: `curl ${base}/api/public/v1/uuid?count=3`,
    qr: `curl -H "Authorization: Bearer $ORVA_KEY" \\\n  "${base}/api/public/v1/qr?text=https://orva.febro.id&size=512&format=png" -o qr.png`,
    links: `curl -X POST ${base}/api/public/v1/links \\\n  -H "Authorization: Bearer $ORVA_KEY" -H "Content-Type: application/json" \\\n  -d '{"url":"https://contoh.com/promo","alias":"promo-des","days":30}'`,
    js: `const res = await fetch('${base}/api/public/v1/links', {\n  method: 'POST',\n  headers: { Authorization: 'Bearer ' + process.env.ORVA_KEY, 'Content-Type': 'application/json' },\n  body: JSON.stringify({ url: 'https://contoh.com/promo', days: 30 }),\n});\nconst { data } = await res.json();\nconsole.log(data.short_url);`,
    verify: `curl -H "Authorization: Bearer $ORVA_KEY" ${base}/api/public/v1/verification/<id-dokumen>`,
  };
  const ep = (method, path, auth, desc, body, example) => html`<div class="api-ep"><div class="row wrap" style="gap:8px"><span class="badge ${method === 'GET' ? 'blue' : 'green'}">${method}</span><code><b>/api/public/v1${path}</b></code>${auth ? html`<span class="badge plain">key: ${auth}</span>` : html`<span class="badge plain">tanpa key</span>`}</div>
    <p style="margin:8px 0">${desc}</p>${body ? html`<p class="small muted" style="margin:0 0 6px">${raw(body)}</p>` : ''}<div class="code-wrap"><button class="btn sm ghost" data-copy-code>${icon('copy', 'sm')}</button><pre class="tool-pre">${example}</pre></div></div>`;
  render(el, html`<div class="page">${pageHeader({ crumbs: [{ label: 'Developer API', href: '/developer' }, { label: 'Referensi API' }], title: 'Referensi API', description: `Base URL: ${base}/api/public/v1 · JSON · CORS terbuka · batas 120 request/menit per key.`,
    actions: html`<a class="btn" href="/api/developer/openapi.json" download="orva-openapi.json">${icon('download', 'sm')} OpenAPI 3</a><a class="btn primary" href="/developer">${icon('lock', 'sm')} Kelola API key</a>` })}
    <div class="card"><div class="card-body">
      <h3 style="margin-top:0">Autentikasi</h3><p>Kirim header <code>Authorization: Bearer orva_…</code>. Key bertindak sebagai pemiliknya: bila pemilik dinonaktifkan atau kehilangan akses modul, key ikut berhenti bekerja. Error dikembalikan sebagai <code>{"error": "…"}</code> dengan kode HTTP 4xx/5xx.</p>
      ${ep('GET', '/uuid', null, 'UUID v4 acak.', 'Parameter: <code>count</code> 1–50.', ex.uuid)}
      ${ep('GET', '/qr', 'qr', 'Gambar QR PNG atau SVG.', 'Parameter: <code>text</code> (wajib, ≤1.600), <code>format</code> png|svg, <code>size</code> 96–2048, <code>dark</code>/<code>light</code> hex, <code>level</code> L|M|Q|H, <code>margin</code> 0–10.', ex.qr)}
      ${ep('POST', '/links', 'links', 'Buat short link atas nama pemilik key.', 'Body: <code>url</code> (wajib), <code>alias</code>, <code>days</code> (kosong = tanpa batas), <code>title</code>. Respons 201: <code>{ data: { code, short_url, target_url, expires_at } }</code>.', ex.links)}
      ${ep('GET', '/links', 'links', 'Daftar short link milik pemilik key (maks. 200 terbaru).', '', `curl -H "Authorization: Bearer $ORVA_KEY" ${base}/api/public/v1/links`)}
      ${ep('GET', '/verification/{id}', 'verification', 'Status dokumen terverifikasi organisasi Anda: valid, revoked, expired.', '', ex.verify)}
      <h3>Contoh JavaScript</h3><div class="code-wrap"><button class="btn sm ghost" data-copy-code>${icon('copy', 'sm')}</button><pre class="tool-pre">${ex.js}</pre></div>
    </div></div></div>`);
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-copy-code]'); if (b) copy(b.nextElementSibling.textContent); });
}

export function routes(route, guard) {
  route('/developer', guard(M, keys));
  route('/developer/docs', guard(M, docs));
}
