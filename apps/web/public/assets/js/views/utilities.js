// Utilities views: text & data tools (all in the browser), QR generator with
// saved library, PDF tools (merge, extract, rotate, images → PDF, text → PDF).
import { html, raw, render, icon, api, fmt, toast, toastError, openModal, confirmDialog, busy, navigate, query, setQuery, $, $$, freshView } from '../core.js';
import { pageHeader, emptyState, errorState, tabs } from '../components.js';
import { registerNav, can } from '../shell.js';

const M = 'utilities';
registerNav(M, [
  { items: [{ label: 'Tools teks & data', href: '/utilities', icon: 'grid', match: /^\/utilities\/?$/ }, { label: 'QR generator', href: '/utilities/qr', icon: 'target' }, { label: 'PDF tools', href: '/utilities/pdf', icon: 'file' }] },
]);
const crumbs = (label) => [{ label: 'Utilities', href: '/utilities' }, { label }];
const copy = async (text) => { try { await navigator.clipboard.writeText(text); toast('Disalin'); } catch { toastError(new Error('Tidak dapat menyalin otomatis; salin manual.')); } };
const area = (name, placeholder = '', rows = 8, value = '') => html`<textarea class="input mono" name="${name}" rows="${rows}" spellcheck="false" placeholder="${placeholder}">${value}</textarea>`;
const outBox = () => html`<div class="tool-out"><div class="row" style="justify-content:space-between;margin-bottom:6px"><span class="label">Hasil</span><button class="btn sm ghost" data-copy-out>${icon('copy', 'sm')} Salin</button></div><pre class="tool-pre" data-out></pre><div class="callout red hidden" data-terr></div></div>`;
const utf8ToB64 = (s) => { const b = new TextEncoder().encode(s); let bin = ''; for (const x of b) bin += String.fromCharCode(x); return btoa(bin); };
const b64ToUtf8 = (s) => { const bin = atob(s); return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))); };
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

// ----------------------------------------------------------- text & data
const TOOLS = [
  { key: 'json', label: 'JSON formatter', icon: 'file', hint: 'Format, minify dan validasi JSON' },
  { key: 'base64', label: 'Base64', icon: 'repeat', hint: 'Encode / decode teks UTF-8' },
  { key: 'url', label: 'URL encode & parser', icon: 'link', hint: 'Encode komponen URL dan uraikan parameter' },
  { key: 'hash', label: 'Hash', icon: 'shield', hint: 'SHA-1, SHA-256, SHA-384, SHA-512 teks atau file' },
  { key: 'uuid', label: 'UUID generator', icon: 'number', hint: 'UUID v4 acak' },
  { key: 'password', label: 'Password generator', icon: 'lock', hint: 'Password kuat dengan estimasi kekuatan' },
  { key: 'jwt', label: 'JWT decoder', icon: 'id', hint: 'Lihat header & payload token (tanpa verifikasi tanda tangan)' },
  { key: 'time', label: 'Timestamp', icon: 'clock', hint: 'Unix timestamp ↔ tanggal' },
  { key: 'case', label: 'Ubah huruf', icon: 'edit', hint: 'UPPER, lower, Title, camelCase, snake_case, kebab, slug' },
  { key: 'stats', label: 'Statistik teks', icon: 'bars', hint: 'Karakter, kata, baris, byte, waktu baca' },
];

export function tools(el) {
  el = freshView(el);
  const cur = TOOLS.find((t) => t.key === query().tool) || TOOLS[0];
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs('Tools teks & data'), title: 'Tools teks & data', description: 'Semua proses berjalan di browser Anda; data tidak dikirim ke server.' })}
    <div class="tool-layout"><nav class="card tool-nav" aria-label="Daftar tools">${TOOLS.map((t) => html`<button class="tool-link ${t.key === cur.key ? 'on' : ''}" data-tool="${t.key}">${icon(t.icon, 'sm')}<span><b>${t.label}</b><small>${t.hint}</small></span></button>`)}</nav>
    <div class="card"><div class="card-head"><div><h3>${cur.label}</h3><p>${cur.hint}</p></div></div><div class="card-body" data-tool-body></div></div></div></div>`);
  $$('[data-tool]', el).forEach((b) => b.addEventListener('click', () => { setQuery({ tool: b.dataset.tool }); tools(el); }));
  const body = $('[data-tool-body]', el);
  TOOL_VIEWS[cur.key](body);
  body.addEventListener('click', (e) => { if (e.target.closest('[data-copy-out]')) copy($('[data-out]', body).textContent); });
}
function setOut(root, text, err = '') {
  $('[data-out]', root).textContent = text;
  const e = $('[data-terr]', root); e.textContent = err; e.classList.toggle('hidden', !err);
}
const TOOL_VIEWS = {
  json(root) {
    render(root, html`${area('in', '{"halo": "dunia"}', 10)}<div class="row wrap tool-actions"><button class="btn primary" data-a="format">Format</button><button class="btn" data-a="minify">Minify</button><button class="btn" data-a="validate">Validasi</button><button class="btn" data-a="sort">Urutkan key</button>
      <label class="row small">Indentasi <select class="input sm" name="indent"><option value="2">2 spasi</option><option value="4">4 spasi</option><option value="tab">Tab</option></select></label></div>${outBox()}`);
    const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
    root.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
      const src = $('[name=in]', root).value; const ind = $('[name=indent]', root).value; const indent = ind === 'tab' ? '\t' : Number(ind);
      try {
        const v = JSON.parse(src);
        if (a === 'minify') setOut(root, JSON.stringify(v));
        else if (a === 'validate') setOut(root, `✓ JSON valid · ${Array.isArray(v) ? `array ${v.length} item` : typeof v === 'object' && v ? `objek ${Object.keys(v).length} key` : typeof v} · ${fmt.number(new TextEncoder().encode(src).length)} byte`);
        else setOut(root, JSON.stringify(a === 'sort' ? sortKeys(v) : v, null, indent));
      } catch (err) {
        const m = /position (\d+)/.exec(err.message); let where = '';
        if (m) { const pos = Number(m[1]); const before = src.slice(0, pos); where = ` (baris ${before.split('\n').length}, kolom ${pos - before.lastIndexOf('\n')})`; }
        setOut(root, '', `JSON tidak valid${where}: ${err.message}`);
      }
    });
  },
  base64(root) {
    render(root, html`${area('in', 'Teks atau Base64', 7)}<div class="row wrap tool-actions"><button class="btn primary" data-a="enc">Encode</button><button class="btn" data-a="dec">Decode</button><label class="row small"><input type="checkbox" name="urlsafe"> URL-safe (- _ tanpa =)</label></div>${outBox()}`);
    root.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
      const src = $('[name=in]', root).value; const safe = $('[name=urlsafe]', root).checked;
      try {
        if (a === 'enc') { let r = utf8ToB64(src); if (safe) r = r.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); setOut(root, r); }
        else { let s = src.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, ''); while (s.length % 4) s += '='; setOut(root, b64ToUtf8(s)); }
      } catch { setOut(root, '', a === 'enc' ? 'Teks tidak dapat di-encode.' : 'Bukan Base64 yang valid, atau hasilnya bukan teks UTF-8.'); }
    });
  },
  url(root) {
    render(root, html`${area('in', 'https://contoh.com/cari?q=hello world&page=2', 5)}<div class="row wrap tool-actions"><button class="btn primary" data-a="enc">Encode komponen</button><button class="btn" data-a="dec">Decode</button><button class="btn" data-a="parse">Uraikan URL</button></div>${outBox()}`);
    root.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
      const src = $('[name=in]', root).value;
      try {
        if (a === 'enc') setOut(root, encodeURIComponent(src));
        else if (a === 'dec') setOut(root, decodeURIComponent(src.replace(/\+/g, ' ')));
        else {
          const u = new URL(src.trim());
          const lines = [`protocol : ${u.protocol}`, `host     : ${u.host}`, `path     : ${u.pathname}`, `hash     : ${u.hash || '—'}`, '', `parameter (${[...u.searchParams].length}):`, ...[...u.searchParams].map(([k, v]) => `  ${k} = ${v}`)];
          setOut(root, lines.join('\n'));
        }
      } catch { setOut(root, '', a === 'parse' ? 'URL tidak valid. Sertakan https://' : 'Teks tidak dapat di-decode (urutan % tidak valid).'); }
    });
  },
  hash(root) {
    render(root, html`${area('in', 'Teks yang akan di-hash', 6)}<div class="row wrap tool-actions"><button class="btn primary" data-a="text">Hash teks</button><label class="btn">${icon('file', 'sm')} Hash file<input type="file" data-file hidden></label></div>${outBox()}`);
    const run = async (buf, label) => {
      const rows = [];
      for (const alg of ['SHA-1', 'SHA-256', 'SHA-384', 'SHA-512']) rows.push(`${alg.padEnd(8)} ${hex(await crypto.subtle.digest(alg, buf))}`);
      setOut(root, `${label}\n\n${rows.join('\n')}`);
    };
    root.addEventListener('click', (e) => { if (e.target.closest('[data-a=text]')) run(new TextEncoder().encode($('[name=in]', root).value), 'Teks UTF-8'); });
    $('[data-file]', root).addEventListener('change', async (e) => { const f = e.target.files[0]; if (!f) return; if (f.size > 200 * 1024 * 1024) { setOut(root, '', 'File maksimal 200 MB.'); return; } run(await f.arrayBuffer(), `${f.name} · ${fmt.number(f.size)} byte`); });
  },
  uuid(root) {
    render(root, html`<div class="row wrap tool-actions" style="margin-top:0"><label class="row small">Jumlah <input class="input sm num" type="number" name="n" value="5" min="1" max="500" style="width:90px"></label><label class="row small"><input type="checkbox" name="upper"> Huruf besar</label><label class="row small"><input type="checkbox" name="nodash"> Tanpa tanda hubung</label><button class="btn primary" data-a="gen">Buat UUID</button></div>${outBox()}`);
    const gen = () => { const n = Math.min(500, Math.max(1, Number($('[name=n]', root).value) || 1)); const up = $('[name=upper]', root).checked; const nd = $('[name=nodash]', root).checked;
      setOut(root, Array.from({ length: n }, () => { let u = crypto.randomUUID(); if (nd) u = u.replace(/-/g, ''); return up ? u.toUpperCase() : u; }).join('\n')); };
    root.addEventListener('click', (e) => { if (e.target.closest('[data-a=gen]')) gen(); }); gen();
  },
  password(root) {
    render(root, html`<div class="form-grid"><div class="field"><label>Panjang: <b data-len>20</b></label><input type="range" name="len" min="8" max="128" value="20"></div><div class="field"><label>Jumlah</label><input class="input num" type="number" name="n" value="5" min="1" max="50"></div>
      <div class="field full"><div class="row wrap">${[['lower', 'a–z', true], ['upper', 'A–Z', true], ['digits', '0–9', true], ['symbols', '!@#…', true], ['ambiguous', 'Hindari karakter mirip (O0Il1)', false]].map(([k, l, on]) => html`<label class="row small" style="margin-right:14px"><input type="checkbox" name="${k}" ${on ? raw('checked') : ''}> ${l}</label>`)}</div></div></div>
      <div class="row wrap tool-actions"><button class="btn primary" data-a="gen">Buat password</button><span class="small muted" data-strength></span></div>${outBox()}`);
    const gen = () => {
      const len = Number($('[name=len]', root).value); $('[data-len]', root).textContent = len;
      const amb = $('[name=ambiguous]', root).checked;
      let sets = [['lower', 'abcdefghijkmnopqrstuvwxyz' + (amb ? '' : 'l')], ['upper', 'ABCDEFGHJKLMNPQRSTUVWXYZ' + (amb ? '' : 'IO')], ['digits', '23456789' + (amb ? '' : '01')], ['symbols', '!@#$%^&*()-_=+[]{};:,.?/~']].filter(([k]) => $(`[name=${k}]`, root).checked).map(([, v]) => v);
      if (!sets.length) { setOut(root, '', 'Pilih minimal satu jenis karakter.'); return; }
      const all = sets.join('');
      const pick = (s) => { const r = new Uint32Array(1); const lim = Math.floor(2 ** 32 / s.length) * s.length; do crypto.getRandomValues(r); while (r[0] >= lim); return s[r[0] % s.length]; };
      const one = () => { const chars = sets.map(pick); while (chars.length < len) chars.push(pick(all)); for (let i = chars.length - 1; i > 0; i--) { const r = new Uint32Array(1); crypto.getRandomValues(r); const j = r[0] % (i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; } return chars.join(''); };
      const n = Math.min(50, Math.max(1, Number($('[name=n]', root).value) || 1));
      setOut(root, Array.from({ length: n }, one).join('\n'));
      const bits = Math.round(len * Math.log2(all.length));
      $('[data-strength]', root).textContent = `Entropi ±${bits} bit · ${bits >= 100 ? 'sangat kuat' : bits >= 70 ? 'kuat' : bits >= 50 ? 'cukup' : 'lemah'}`;
    };
    root.addEventListener('click', (e) => { if (e.target.closest('[data-a=gen]')) gen(); });
    root.addEventListener('input', (e) => { if (e.target.name === 'len') gen(); }); gen();
  },
  jwt(root) {
    render(root, html`${area('in', 'eyJhbGciOi…', 5)}<div class="row wrap tool-actions"><button class="btn primary" data-a="dec">Decode</button></div>${outBox()}<p class="small muted" style="margin-top:8px">Token hanya diuraikan di browser. Tanda tangan tidak diverifikasi.</p>`);
    root.addEventListener('click', (e) => {
      if (!e.target.closest('[data-a=dec]')) return;
      const parts = $('[name=in]', root).value.trim().split('.');
      try {
        if (parts.length < 2) throw new Error();
        const dec = (p) => JSON.parse(b64ToUtf8(p.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(p.length / 4) * 4, '=')));
        const h = dec(parts[0]); const p = dec(parts[1]);
        const when = (k) => (p[k] ? `\n${k}: ${new Date(p[k] * 1000).toLocaleString('id-ID')}${k === 'exp' ? (p.exp * 1000 < Date.now() ? ' (KEDALUWARSA)' : ' (masih berlaku)') : ''}` : '');
        setOut(root, `HEADER\n${JSON.stringify(h, null, 2)}\n\nPAYLOAD\n${JSON.stringify(p, null, 2)}${['iat', 'nbf', 'exp'].map(when).join('')}`);
      } catch { setOut(root, '', 'Bukan JWT yang valid (format header.payload.signature).'); }
    });
  },
  time(root) {
    const now = () => Math.floor(Date.now() / 1000);
    render(root, html`<div class="form-grid"><div class="field"><label>Unix timestamp (detik atau milidetik)</label><input class="input mono" name="ts" value="${now()}"></div><div class="field"><label>Tanggal & jam (lokal)</label><input class="input" type="datetime-local" name="dt" step="1"></div></div>
      <div class="row wrap tool-actions"><button class="btn primary" data-a="from-ts">Timestamp → tanggal</button><button class="btn" data-a="from-dt">Tanggal → timestamp</button><button class="btn" data-a="now">Sekarang</button></div>${outBox()}`);
    const show = (d) => setOut(root, [`Lokal      : ${d.toLocaleString('id-ID', { dateStyle: 'full', timeStyle: 'long' })}`, `WIB        : ${d.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })}`, `ISO (UTC)  : ${d.toISOString()}`, `Unix (s)   : ${Math.floor(d.getTime() / 1000)}`, `Unix (ms)  : ${d.getTime()}`, `Relatif    : ${fmt.ago(d.toISOString())}`].join('\n'));
    root.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
      if (a === 'now') { $('[name=ts]', root).value = now(); show(new Date()); return; }
      if (a === 'from-ts') { const v = Number($('[name=ts]', root).value.trim()); if (!Number.isFinite(v)) { setOut(root, '', 'Timestamp tidak valid.'); return; } show(new Date(v > 1e11 ? v : v * 1000)); return; }
      const d = new Date($('[name=dt]', root).value); if (Number.isNaN(d.getTime())) { setOut(root, '', 'Pilih tanggal dan jam.'); return; } show(d);
    });
    show(new Date());
  },
  case(root) {
    render(root, html`${area('in', 'Nama pelanggan baru', 5)}<div class="row wrap tool-actions">${[['upper', 'UPPER'], ['lower', 'lower'], ['title', 'Title Case'], ['sentence', 'Sentence case'], ['camel', 'camelCase'], ['pascal', 'PascalCase'], ['snake', 'snake_case'], ['kebab', 'kebab-case'], ['constant', 'CONSTANT_CASE'], ['slug', 'slug-url']].map(([k, l]) => html`<button class="btn" data-a="${k}">${l}</button>`)}</div>${outBox()}`);
    const words = (s) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean);
    const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    root.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
      const s = $('[name=in]', root).value; const w = words(s);
      const r = { upper: s.toUpperCase(), lower: s.toLowerCase(), title: s.toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase()), sentence: s.toLowerCase().replace(/(^\s*\w|[.!?]\s+\w)/g, (c) => c.toUpperCase()),
        camel: w.map((x, i) => (i ? cap(x) : x.toLowerCase())).join(''), pascal: w.map(cap).join(''), snake: w.map((x) => x.toLowerCase()).join('_'), kebab: w.map((x) => x.toLowerCase()).join('-'), constant: w.map((x) => x.toUpperCase()).join('_'), slug: w.map((x) => x.toLowerCase()).join('-').slice(0, 80) }[a];
      setOut(root, r);
    });
  },
  stats(root) {
    render(root, html`${area('in', 'Tempel teks di sini…', 10)}<div class="grid g-4 tool-stats" data-stats></div>`);
    const upd = () => {
      const s = $('[name=in]', root).value; const words = (s.match(/\S+/g) || []).length;
      const items = [['Karakter', s.length], ['Tanpa spasi', s.replace(/\s/g, '').length], ['Kata', words], ['Baris', s ? s.split('\n').length : 0], ['Kalimat', (s.match(/[^.!?]+[.!?]+/g) || []).length], ['Paragraf', s.split(/\n\s*\n/).filter((p) => p.trim()).length], ['Byte (UTF-8)', new TextEncoder().encode(s).length], ['Waktu baca', `${Math.max(words ? 1 : 0, Math.round(words / 200))} menit`]];
      render($('[data-stats]', root), items.map(([l, v]) => html`<div class="stat-tile"><span class="label">${l}</span><b>${typeof v === 'number' ? fmt.number(v) : v}</b></div>`));
    };
    root.addEventListener('input', upd); upd();
  },
};

// ------------------------------------------------------------------- QR
const QR_KINDS = {
  url: { label: 'URL / tautan', fields: [['url', 'URL', 'https://orva.febro.id']], build: (f) => f.url },
  text: { label: 'Teks', fields: [['text', 'Teks', 'Teks bebas', 'textarea']], build: (f) => f.text },
  wifi: { label: 'Wi-Fi', fields: [['ssid', 'Nama jaringan (SSID)', ''], ['password', 'Password', ''], ['security', 'Keamanan', 'WPA', 'select:WPA|WEP|nopass'], ['hidden', 'Jaringan tersembunyi', '', 'checkbox']],
    build: (f) => { const e = (s) => String(s || '').replace(/([\\;,:"])/g, '\\$1'); return `WIFI:T:${f.security || 'WPA'};S:${e(f.ssid)};${f.security === 'nopass' ? '' : `P:${e(f.password)};`}${f.hidden ? 'H:true;' : ''};`; } },
  vcard: { label: 'Kartu nama (vCard)', fields: [['name', 'Nama lengkap', ''], ['org', 'Perusahaan', ''], ['title', 'Jabatan', ''], ['phone', 'Telepon', ''], ['email', 'Email', ''], ['website', 'Website', ''], ['address', 'Alamat', '']],
    build: (f) => ['BEGIN:VCARD', 'VERSION:3.0', `N:${(f.name || '').split(' ').slice(1).join(' ')};${(f.name || '').split(' ')[0] || ''};;;`, `FN:${f.name || ''}`, f.org && `ORG:${f.org}`, f.title && `TITLE:${f.title}`, f.phone && `TEL;TYPE=CELL:${f.phone}`, f.email && `EMAIL:${f.email}`, f.website && `URL:${f.website}`, f.address && `ADR:;;${f.address};;;;`, 'END:VCARD'].filter(Boolean).join('\n') },
  email: { label: 'Email', fields: [['to', 'Kepada', ''], ['subject', 'Subjek', ''], ['body', 'Isi', '', 'textarea']], build: (f) => `mailto:${f.to || ''}?${new URLSearchParams({ ...(f.subject ? { subject: f.subject } : {}), ...(f.body ? { body: f.body } : {}) }).toString().replace(/\+/g, '%20')}` },
  phone: { label: 'Telepon', fields: [['phone', 'Nomor', '+62…']], build: (f) => `tel:${String(f.phone || '').replace(/[^\d+]/g, '')}` },
  whatsapp: { label: 'WhatsApp', fields: [['phone', 'Nomor (format 62…)', '62812…'], ['message', 'Pesan', '', 'textarea']], build: (f) => `https://wa.me/${String(f.phone || '').replace(/\D/g, '').replace(/^0/, '62')}${f.message ? `?text=${encodeURIComponent(f.message)}` : ''}` },
};
const qrUrl = (content, o, extra = {}) => `/api/utilities/qr?${new URLSearchParams({ text: content, size: o.size, dark: o.dark, light: o.light, level: o.level, margin: o.margin, ...extra })}`;

export async function qr(el) {
  el = freshView(el);
  const state = { kind: 'url', fields: {}, options: { size: 360, dark: '#1a2334', light: '#ffffff', level: 'M', margin: 2 }, editing: null };
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs('QR generator'), title: 'QR generator', description: 'Buat QR untuk tautan, Wi-Fi, kartu nama, WhatsApp dan lainnya. Unduh PNG atau SVG, atau simpan ke pustaka.' })}
    <div class="grid g-main"><div class="card"><div class="card-head"><h3>Isi QR</h3><span class="badge plain" data-editing></span></div><div class="card-body">
      <div class="seg" role="radiogroup" data-kinds>${Object.entries(QR_KINDS).map(([k, v]) => html`<button class="seg-btn" data-kind="${k}">${v.label}</button>`)}</div>
      <div class="form-grid" data-fields style="margin-top:14px"></div>
      <h4 class="tool-sub">Tampilan</h4>
      <div class="form-grid"><div class="field"><label>Warna QR</label><input class="input" type="color" name="dark" value="#1a2334"></div><div class="field"><label>Latar</label><input class="input" type="color" name="light" value="#ffffff"></div>
        <div class="field"><label>Ukuran (px)</label><select class="input" name="size">${[240, 360, 512, 768, 1024, 2048].map((n) => html`<option value="${n}" ${n === 360 ? raw('selected') : ''}>${n}</option>`)}</select></div>
        <div class="field"><label>Koreksi error</label><select class="input" name="level"><option value="L">L · 7%</option><option value="M" selected>M · 15%</option><option value="Q">Q · 25%</option><option value="H">H · 30% (untuk dicetak/logo)</option></select></div>
        <div class="field"><label>Margin</label><input class="input num" type="number" name="margin" min="0" max="10" value="2"></div></div>
    </div></div>
    <div class="stack"><div class="card"><div class="card-body qr-preview"><img data-qr alt="Pratinjau QR" hidden><div class="muted small" data-qr-empty>Isi data untuk melihat QR.</div><div class="callout red hidden" data-qerr></div>
      <code class="qr-content" data-content></code>
      <div class="row wrap" style="justify-content:center"><a class="btn" data-dl="png">${icon('download', 'sm')} PNG</a><a class="btn" data-dl="svg">${icon('download', 'sm')} SVG</a>${can(M, 'create') ? html`<button class="btn primary" data-save>${icon('star', 'sm')} Simpan</button>` : ''}</div></div></div>
      <div class="card"><div class="card-head"><h3>Pustaka QR</h3><input class="input sm" type="search" placeholder="Cari…" data-lib-q style="max-width:160px"></div><div class="card-body flush" data-lib></div></div></div></div></div>`);
  const fieldsBox = $('[data-fields]', el);
  const paintFields = () => {
    $$('[data-kind]', el).forEach((b) => b.classList.toggle('on', b.dataset.kind === state.kind));
    render(fieldsBox, QR_KINDS[state.kind].fields.map(([k, l, ph, type = 'text']) => {
      const v = state.fields[k] ?? (type.startsWith('select:') ? type.slice(7).split('|')[0] : '');
      if (type === 'textarea') return html`<div class="field full"><label>${l}</label><textarea class="input" name="f_${k}" rows="3" placeholder="${ph}">${v}</textarea></div>`;
      if (type === 'checkbox') return html`<div class="field"><label class="row" style="height:38px"><input type="checkbox" name="f_${k}" ${v ? raw('checked') : ''}> ${l}</label></div>`;
      if (type.startsWith('select:')) return html`<div class="field"><label>${l}</label><select class="input" name="f_${k}">${type.slice(7).split('|').map((o) => html`<option ${o === v ? raw('selected') : ''}>${o}</option>`)}</select></div>`;
      return html`<div class="field ${QR_KINDS[state.kind].fields.length === 1 ? 'full' : ''}"><label>${l}</label><input class="input" name="f_${k}" placeholder="${ph}" value="${v}"></div>`;
    }));
  };
  const read = () => {
    for (const [k, , , type = 'text'] of QR_KINDS[state.kind].fields) { const i = $(`[name=f_${k}]`, el); if (i) state.fields[k] = type === 'checkbox' ? i.checked : i.value; }
    for (const k of ['dark', 'light', 'size', 'level', 'margin']) state.options[k] = $(`[name=${k}]`, el).value;
  };
  let timer;
  const preview = () => {
    read();
    const content = QR_KINDS[state.kind].build(state.fields) || '';
    const has = content && !/^(mailto:\?|tel:$|https:\/\/wa\.me\/$)/.test(content) && Object.values(state.fields).some((v) => v && v !== 'WPA' && v !== 'WEP' && v !== 'nopass');
    $('[data-content]', el).textContent = has ? content : '';
    const img = $('[data-qr]', el); const err = $('[data-qerr]', el);
    $('[data-qr-empty]', el).hidden = !!has; img.hidden = !has; err.classList.add('hidden');
    for (const f of ['png', 'svg']) { const a = $(`[data-dl=${f}]`, el); a.toggleAttribute('aria-disabled', !has); a.href = has ? qrUrl(content, state.options, { format: f, download: '1' }) : '#'; }
    if (!has) return;
    if (content.length > 1600) { img.hidden = true; err.textContent = 'Isi terlalu panjang (maks. 1.600 karakter).'; err.classList.remove('hidden'); return; }
    img.src = qrUrl(content, { ...state.options, size: 360 }, { format: 'png' });
    img.onerror = () => { img.hidden = true; err.textContent = 'QR tidak dapat dibuat untuk isi ini. Coba kurangi isi atau turunkan tingkat koreksi.'; err.classList.remove('hidden'); };
  };
  el.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(preview, 250); });
  el.addEventListener('change', preview);
  $('[data-kinds]', el).addEventListener('click', (e) => { const b = e.target.closest('[data-kind]'); if (!b) return; read(); state.kind = b.dataset.kind; paintFields(); preview(); });
  $('[data-save]', el)?.addEventListener('click', () => {
    read(); const content = QR_KINDS[state.kind].build(state.fields);
    if (!$('[data-content]', el).textContent) { toastError(new Error('Isi QR terlebih dahulu.')); return; }
    const m = openModal({ title: state.editing ? 'Perbarui QR tersimpan' : 'Simpan ke pustaka', body: html`<div class="field"><label>Nama</label><input class="input" name="qname" maxlength="120" value="${state.editing?.name || ''}" placeholder="mis. Wi-Fi kantor lantai 2"></div>`,
      footer: html`${state.editing ? html`<button class="btn ghost" data-as-new style="margin-right:auto">Simpan sebagai baru</button>` : ''}<button class="btn" data-close>Batal</button><button class="btn primary" data-ok>Simpan</button>` });
    const save = (asNew) => (e) => busy(e.currentTarget, async () => {
      try {
        const body = { name: $('[name=qname]', m.el).value, kind: state.kind, fields: state.fields, content, options: state.options };
        const r = state.editing && !asNew ? await api(`/api/utilities/qr-codes/${state.editing.id}`, { method: 'PUT', body }) : await api('/api/utilities/qr-codes', { method: 'POST', body });
        state.editing = { id: r.data.id, name: body.name }; $('[data-editing]', el).textContent = `Mengubah: ${body.name}`; m.close(); toast('QR disimpan'); loadLib();
      } catch (err) { toastError(err); }
    });
    $('[data-ok]', m.el).addEventListener('click', save(false));
    $('[data-as-new]', m.el)?.addEventListener('click', save(true));
  });
  const loadLib = async () => {
    const box = $('[data-lib]', el);
    try {
      const rows = (await api('/api/utilities/qr-codes?q=' + encodeURIComponent($('[data-lib-q]', el).value))).data;
      render(box, rows.length ? html`<ul class="list-plain">${rows.map((r) => html`<li><button class="li-link" data-open="${r.id}" style="width:100%;border:0;background:none;text-align:left"><img src="${qrUrl(r.content, { ...r.options, size: 96 }, { format: 'png' })}" alt="" width="40" height="40" style="border-radius:6px;border:1px solid var(--border)">
        <span class="grow" style="min-width:0"><b class="ellipsis" style="display:block">${r.name}</b><span class="muted small">${QR_KINDS[r.kind]?.label || r.kind} · ${fmt.ago(r.updated_at)}</span></span></button>${can(M, 'delete') ? html`<button class="btn ghost sm icon" data-del="${r.id}" aria-label="Hapus ${r.name}">${icon('trash', 'sm')}</button>` : ''}</li>`)}</ul>`
        : html`<p class="muted small" style="padding:14px 18px;margin:0">Belum ada QR tersimpan.</p>`);
      box.onclick = async (e) => {
        const o = e.target.closest('[data-open]'); const d = e.target.closest('[data-del]');
        if (o) { const r = rows.find((x) => x.id === o.dataset.open); Object.assign(state, { kind: r.kind, fields: { ...r.fields }, editing: { id: r.id, name: r.name } }); Object.assign(state.options, r.options);
          for (const k of ['dark', 'light', 'size', 'level', 'margin']) $(`[name=${k}]`, el).value = r.options[k]; $('[data-editing]', el).textContent = `Mengubah: ${r.name}`; paintFields(); preview(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
        if (d && await confirmDialog({ title: 'Hapus QR tersimpan?', message: 'QR yang sudah dicetak tetap berfungsi; hanya entri pustaka yang dihapus.', confirmLabel: 'Hapus', danger: true })) {
          try { await api(`/api/utilities/qr-codes/${d.dataset.del}`, { method: 'DELETE' }); if (state.editing?.id === d.dataset.del) { state.editing = null; $('[data-editing]', el).textContent = ''; } loadLib(); } catch (err) { toastError(err); }
        }
      };
    } catch (err) { render(box, errorState(err.message, false)); }
  };
  $('[data-lib-q]', el).addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(loadLib, 300); });
  paintFields(); preview(); loadLib();
}

// -------------------------------------------------------------- PDF tools
const PDF_OPS = {
  merge: { label: 'Gabung PDF', hint: 'Gabungkan 2–20 PDF sesuai urutan. Seret untuk mengubah urutan.', accept: 'application/pdf,.pdf', multiple: true },
  extract: { label: 'Ambil halaman', hint: 'Buat PDF baru dari halaman tertentu, mis. 1-3,5,8-', accept: 'application/pdf,.pdf' },
  rotate: { label: 'Putar halaman', hint: 'Putar semua halaman atau halaman tertentu.', accept: 'application/pdf,.pdf' },
  images: { label: 'Gambar ke PDF', hint: 'PNG/JPEG menjadi PDF, satu gambar per halaman.', accept: 'image/png,image/jpeg', multiple: true },
  text: { label: 'Teks ke PDF', hint: 'Teks biasa menjadi PDF A4 yang rapi.' },
};
const MAX_TOTAL = 17 * 1024 * 1024;
const toB64 = (file) => new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1]); r.onerror = () => reject(new Error(`${file.name} tidak dapat dibaca.`)); r.readAsDataURL(file); });

export function pdf(el) {
  el = freshView(el);
  const op = PDF_OPS[query().op] ? query().op : 'merge';
  const o = PDF_OPS[op];
  let files = [];
  render(el, html`<div class="page">${pageHeader({ crumbs: crumbs('PDF tools'), title: 'PDF tools', description: 'File diproses di memori server lalu langsung dikembalikan; tidak ada file yang disimpan.' })}
    <div class="card">${tabs(Object.entries(PDF_OPS).map(([key, v]) => ({ key, label: v.label })), op)}<div class="card-body">
      <p class="muted" style="margin-top:0">${o.hint}</p>
      ${op === 'text' ? html`<div class="form-grid"><div class="field full"><label>Judul (opsional)</label><input class="input" name="title" maxlength="200"></div><div class="field full"><label>Teks</label><textarea class="input" name="text" rows="14"></textarea></div>
        <div class="field"><label>Huruf</label><select class="input" name="font"><option value="sans">Sans (Helvetica)</option><option value="mono">Monospace (Courier)</option></select></div></div>`
      : html`<label class="pdf-drop" data-drop><input type="file" accept="${o.accept}" ${o.multiple ? raw('multiple') : ''} hidden data-file>${icon('download', 'sm')}<b>Pilih atau seret file ke sini</b><span class="muted small">${o.multiple ? 'Bisa beberapa file sekaligus.' : 'Satu file.'} Total maks. 17 MB.</span></label><ul class="pdf-files" data-files></ul>`}
      ${op === 'extract' || op === 'rotate' ? html`<div class="form-grid" style="margin-top:12px"><div class="field"><label>Halaman</label><input class="input" name="pages" placeholder="${op === 'rotate' ? 'kosong = semua' : 'mis. 1-3,5'}"></div>${op === 'rotate' ? html`<div class="field"><label>Putar</label><select class="input" name="angle"><option value="90">90° searah jarum jam</option><option value="180">180°</option><option value="270">90° berlawanan</option></select></div>` : ''}</div>` : ''}
      ${op === 'images' ? html`<div class="form-grid" style="margin-top:12px"><div class="field"><label>Ukuran halaman</label><select class="input" name="fit"><option value="a4">A4 (gambar diskalakan, berorientasi otomatis)</option><option value="image">Sesuai ukuran gambar</option></select></div></div>` : ''}
      <div class="callout red hidden" data-perr style="margin-top:12px"></div>
      <div class="row" style="margin-top:14px;justify-content:flex-end"><button class="btn primary" data-run>${icon('download', 'sm')} Proses & unduh</button></div>
    </div></div></div>`);
  $$('[data-tab]', el).forEach((b) => b.addEventListener('click', () => { setQuery({ op: b.dataset.tab }); pdf(el); }));
  const err = (m) => { const b = $('[data-perr]', el); b.textContent = m || ''; b.classList.toggle('hidden', !m); };
  const paint = () => {
    const box = $('[data-files]', el); if (!box) return;
    render(box, files.map((f, i) => html`<li draggable="true" data-i="${i}">${icon(f.type.startsWith('image') ? 'file' : 'file', 'sm')}<span class="grow ellipsis">${f.name}</span><span class="muted small">${fmt.number(Math.round(f.size / 1024))} KB</span>
      ${files.length > 1 ? html`<button class="btn ghost sm icon" data-up="${i}" aria-label="Naikkan">↑</button>` : ''}<button class="btn ghost sm icon" data-rm="${i}" aria-label="Hapus ${f.name}">${icon('x', 'sm')}</button></li>`));
  };
  const add = (list) => { err(''); const arr = [...list]; files = o.multiple ? [...files, ...arr].slice(0, 20) : arr.slice(0, 1); paint(); };
  $('[data-file]', el)?.addEventListener('change', (e) => { add(e.target.files); e.target.value = ''; });
  const drop = $('[data-drop]', el);
  drop?.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop?.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop?.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); add(e.dataTransfer.files); });
  let dragFrom = null;
  el.addEventListener('dragstart', (e) => { const li = e.target.closest('[data-files] li'); if (li) dragFrom = Number(li.dataset.i); });
  el.addEventListener('dragover', (e) => { if (dragFrom !== null && e.target.closest('[data-files] li')) e.preventDefault(); });
  el.addEventListener('drop', (e) => { const li = e.target.closest('[data-files] li'); if (dragFrom === null || !li) return; e.preventDefault(); const to = Number(li.dataset.i); const [x] = files.splice(dragFrom, 1); files.splice(to, 0, x); dragFrom = null; paint(); });
  el.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-rm]'); const up = e.target.closest('[data-up]');
    if (rm) { e.preventDefault(); files.splice(Number(rm.dataset.rm), 1); paint(); }
    if (up) { e.preventDefault(); const i = Number(up.dataset.up); if (i > 0) { [files[i - 1], files[i]] = [files[i], files[i - 1]]; paint(); } }
  });
  $('[data-run]', el).addEventListener('click', (ev) => busy(ev.currentTarget, async () => {
    err('');
    try {
      const v = (n) => $(`[name=${n}]`, el)?.value;
      if (op !== 'text') {
        if (!files.length) throw new Error('Pilih file terlebih dahulu.');
        if (files.reduce((a, f) => a + f.size, 0) > MAX_TOTAL) throw new Error('Total ukuran file maksimal 17 MB.');
      }
      const body = { operation: op, pages: v('pages'), angle: Number(v('angle')), fit: v('fit'), title: v('title'), text: v('text'), font: v('font'), files: await Promise.all(files.map(async (f) => ({ name: f.name, type: f.type, data: await toB64(f) }))) };
      const res = await fetch('/api/utilities/pdf', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) { const d = await res.json().catch(() => null); throw new Error(d?.error || `Proses gagal (${res.status}).`); }
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || 'orva.pdf';
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast(`${name} siap · ${res.headers.get('x-page-count') || '?'} halaman`);
    } catch (e) { err(e.message); }
  }));
}

export function routes(route, guard) {
  route('/utilities', guard(M, tools));
  route('/utilities/qr', guard(M, qr));
  route('/utilities/pdf', guard(M, pdf));
}
