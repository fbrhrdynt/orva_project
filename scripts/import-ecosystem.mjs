// Move the data of the former Febro Ecosystem (*.febro.id utility sites) into
// the Space workspace (key toolkit) of an ORVA organization. Two steps, because the
// ecosystem database is only readable by its own user:
//
//   1. node scripts/import-ecosystem.mjs export <ecosystem.sqlite> <out.json>
//      (as the ecosystem's user; reads SQLite + verified PDFs, writes JSON, mode 600)
//   2. node scripts/import-ecosystem.mjs import <out.json> --org <slug>
//      (as the ORVA user with its environment; idempotent, safe to run again)
//
// Imported: users → Migration Center contacts (name, email, sign-up date,
// login method; no passwords), short links (same codes), verified documents
// (same ids, original + stamped PDF), the Lab & Docs catalog and the map of
// former subdomains. ORVA platform owners and test accounts are marked
// "excluded" so announcements skip them.
import { readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import path from 'node:path';

const [cmd, input, output] = process.argv.slice(2);
const opt = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const SOURCE = 'febro-ecosystem';
const BASE = process.env.ORVA_PUBLIC_URL || 'https://orva.febro.id';

// ---------------------------------------------------------------- export
async function exportData(file, out) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  const all = (sql) => db.prepare(sql).all();
  const dataDir = path.dirname(file);
  const read = (p) => (p && existsSync(p) ? readFileSync(p).toString('base64') : (p && existsSync(path.join(dataDir, 'private', path.basename(p))) ? readFileSync(path.join(dataDir, 'private', path.basename(p))).toString('base64') : null));
  const docs = all('SELECT * FROM documents').map((d) => ({ ...d, source_b64: read(d.source_path), output_b64: read(d.output_path) }));
  const { PROJECTS, LABS } = await import(path.resolve(dataDir, '..', 'src', 'docs.mjs')).catch(() => ({ PROJECTS: [], LABS: [] }));
  const data = {
    exported_at: new Date().toISOString(),
    users: all('SELECT id, email, name, email_verified, google_sub IS NOT NULL AS google, password_hash IS NOT NULL AS has_password, created_at FROM users'),
    links: all('SELECT l.*, u.email AS owner_email FROM links l LEFT JOIN users u ON u.id = l.user_id'),
    snippets: all('SELECT s.*, u.email AS owner_email FROM snippets s LEFT JOIN users u ON u.id = s.user_id'),
    documents: docs,
    projects: PROJECTS, labs: LABS,
  };
  writeFileSync(out, JSON.stringify(data), { mode: 0o600 }); chmodSync(out, 0o600);
  console.log(`✓ ${data.users.length} user, ${data.links.length} link, ${data.snippets.length} snippet, ${docs.length} dokumen, ${PROJECTS.length + LABS.length} item katalog → ${out}`);
}

// ---------------------------------------------------------------- import
const SITES = [
  ['eco.febro.id', 'Dashboard gabungan semua tools', '/', 'deletable', 'Semua fitur sudah ada di workspace Space. Control Center SSO tetap tersedia di auth.febro.id/console selama auth.febro.id masih jalan.', 10],
  ['tools.febro.id', 'JSON, Base64, URL, hash, UUID, password, statistik teks', '/utilities', 'deletable', 'Tidak menyimpan data. Fitur lebih lengkap di Utilities.', 20],
  ['qr.febro.id', 'QR generator (web, teks, Wi-Fi, vCard)', '/utilities/qr', 'deletable', 'Tidak menyimpan data. QR yang sudah dicetak berisi tujuan akhirnya, bukan alamat qr.febro.id.', 30],
  ['convert.febro.id', 'Gabung PDF, ambil halaman, gambar/teks ke PDF', '/utilities/pdf', 'deletable', 'Tidak menyimpan file.', 40],
  ['snip.febro.id', 'Code snippets', '/snippets', 'deletable', 'Tidak ada snippet tersimpan saat dipindahkan.', 50],
  ['lab.febro.id', 'Showcase project & eksperimen', '/lab', 'deletable', 'Katalog sudah dipindahkan ke Lab & Docs (katalog publik /share/lab/…).', 60],
  ['docs.febro.id', 'Dokumentasi project & API', '/lab', 'deletable', 'Artikel dipindahkan ke Lab & Docs; dokumentasi API di Developer API → Referensi API.', 70],
  ['api.febro.id', 'REST API UUID, QR, short link + API key', '/developer', 'deletable', 'Tidak ada API key aktif saat dipindahkan. API baru: orva.febro.id/api/public/v1.', 80],
  ['short.febro.id', 'URL shortener', '/links', 'redirect_ready', 'Short link lama sudah dipindahkan dengan kode yang sama. Alihkan short.febro.id/<kode> → orva.febro.id/s/<kode> (nginx: return 301 https://orva.febro.id/s$request_uri;), hapus setelah link lama tidak dipakai lagi.', 90],
  ['verify.febro.id', 'Verifikasi dokumen dengan QR', '/verification', 'redirect_ready', 'QR pada PDF yang sudah diterbitkan menunjuk verify.febro.id/v/<id>. Alihkan /v/* → orva.febro.id/v/* (return 301 https://orva.febro.id$request_uri;) dan biarkan redirect itu selama dokumen lama masih perlu diverifikasi.', 100],
  ['auth.febro.id', 'Login, SSO (OpenID Connect) & Control Center', '/login', 'keep', 'Masih menjadi penyedia SSO untuk files.febro.id, receipt.febro.id, itinerary.febro.id dan cv.febro.id. Hapus hanya setelah aplikasi itu login lewat ORVA.', 110],
];
const TEST_NAME = /\btest\b|uji coba/i;
function contactsFrom(data, ownerEmails) {
  return data.users.map((u) => {
    const owner = ownerEmails.has(u.email.toLowerCase());
    const test = TEST_NAME.test(u.name);
    return {
      email: u.email, name: u.name, source_app: SOURCE, source_ref: u.id, registered_at: new Date(Number(u.created_at)).toISOString(),
      email_verified: !!u.email_verified, login_method: [u.has_password ? 'email' : '', u.google ? 'google' : ''].filter(Boolean).join('+') || 'email',
      notes: owner ? 'Akun ORVA Owner' : test ? 'Akun uji coba' : '', exclude: owner || test,
    };
  });
}
const rewriteUrl = (u) => ({ 'https://api.febro.id': `${BASE}/developer/docs`, 'https://verify.febro.id': `${BASE}/verification`, 'https://snip.febro.id': `${BASE}/snippets` }[u] || u);
function labItems(data) {
  const items = []; const usedLabs = new Set();
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  for (const [i, p] of data.projects.entries()) {
    const lab = data.labs.find((l) => { const a = norm(l.name); const b = norm(p.title); return a === b || b.startsWith(a) || a.split(' ').some((w) => w.length > 3 && b.split(' ').includes(w)); });
    if (lab) usedLabs.add(lab.name);
    const repo = /github\.com/.test(p.url) ? p.url : '';
    items.push({ kind: p.category === 'Project' ? 'project' : 'article', title: p.title, slug: p.slug, category: lab?.kind || p.category, summary: p.summary, body: p.body,
      url: repo ? '' : rewriteUrl(p.url), repo_url: repo, status: lab?.status === 'Dalam pengembangan' ? 'in_progress' : 'live', tags: [], published: true, sort_order: (i + 1) * 10 });
  }
  for (const [i, l] of data.labs.entries()) {
    if (usedLabs.has(l.name)) continue;
    items.push({ kind: 'experiment', title: l.name, slug: '', category: l.kind, summary: l.detail, body: '', url: rewriteUrl(l.url), repo_url: '', status: l.status === 'Dalam pengembangan' ? 'in_progress' : 'live', tags: [], published: true, sort_order: 500 + i });
  }
  return items;
}

async function importData(file, slug) {
  const { pool, tx } = await import('../apps/platform/lib/db.mjs');
  const { upsertContacts, upsertSites } = await import('../apps/module/mod-migration/api/module.mjs');
  const { createHash } = await import('node:crypto');
  const { PDFDocument } = await import('pdf-lib');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  try {
    const org = (await pool.query(`SELECT id, name, slug FROM core.organizations WHERE slug = $1`, [slug])).rows[0];
    if (!org) throw new Error(`Organisasi ${slug} tidak ditemukan.`);
    const owners = (await pool.query(`SELECT id, email FROM core.users WHERE is_platform_owner ORDER BY created_at`)).rows;
    const ownerEmails = new Set([...owners.map((o) => o.email.toLowerCase()), ...(await pool.query(`SELECT email FROM core.owner_invites`)).rows.map((r) => r.email)]);
    const fallbackUser = owners[0]?.id || null;
    const userByEmail = async (email) => (email ? (await pool.query(`SELECT id FROM core.users WHERE email = lower($1)`, [email])).rows[0]?.id : null) || fallbackUser;
    const report = await tx(async (client) => {
      // Workspace + modules for the organization.
      await client.query(`INSERT INTO core.organization_workspaces(organization_id, workspace_key, enabled) VALUES ($1, 'toolkit', true) ON CONFLICT (organization_id, workspace_key) DO UPDATE SET enabled = true`, [org.id]);
      for (const m of ['utilities', 'links', 'snippets', 'verification', 'developer', 'lab', 'migration']) {
        await client.query(`INSERT INTO core.organization_modules(organization_id, module_key, enabled) VALUES ($1, $2, true) ON CONFLICT (organization_id, module_key) DO UPDATE SET enabled = true`, [org.id, m]);
      }
      const contacts = contactsFrom(data, ownerEmails);
      const c = await upsertContacts(client, org.id, contacts);
      for (const x of contacts.filter((y) => y.exclude)) await client.query(`UPDATE migration.contacts SET status = 'excluded', notes = $3 WHERE organization_id = $1 AND email = lower($2) AND source_app = $4 AND status = 'active'`, [org.id, x.email, x.notes, SOURCE]);
      await upsertSites(client, org.id, SITES.map(([host, purpose, newUrl, status, notes, sort]) => ({ host, source_app: SOURCE, purpose, new_url: newUrl, status, notes, sort_order: sort })));
      let links = 0;
      for (const l of data.links) {
        const r = await client.query(`INSERT INTO links.links(organization_id, code, target_url, status, expires_at, clicks, source, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,'short.febro.id',$7,$8) ON CONFLICT DO NOTHING RETURNING id`,
          [org.id, l.code, l.url, l.disabled ? 'disabled' : 'active', new Date(Number(l.expires_at)), Number(l.clicks) || 0, await userByEmail(l.owner_email), new Date(Number(l.created_at))]);
        links += r.rowCount;
      }
      let snippets = 0;
      for (const s of data.snippets) {
        const r = await client.query(`INSERT INTO snippets.snippets(id, organization_id, title, language, content, visibility, created_by, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
          [s.id, org.id, s.title.slice(0, 160), /^[a-z0-9+#_-]{1,30}$/.test(s.language) ? s.language : 'plaintext', s.content, s.visibility === 'public' ? 'public' : 'private', await userByEmail(s.owner_email), new Date(Number(s.created_at)), new Date(Number(s.updated_at))]);
        snippets += r.rowCount;
      }
      let docs = 0;
      for (const d of data.documents) {
        if (!d.source_b64) { console.warn(`! dokumen ${d.id}: file asli tidak ada, dilewati`); continue; }
        const src = Buffer.from(d.source_b64, 'base64'); const out = d.output_b64 ? Buffer.from(d.output_b64, 'base64') : null;
        const pdf = await PDFDocument.load(src, { updateMetadata: false });
        const sizes = pdf.getPages().map((p) => ({ w: Math.round(p.getWidth()), h: Math.round(p.getHeight()), r: ((p.getRotation().angle % 360) + 360) % 360 }));
        const sha = (b) => createHash('sha256').update(b).digest('hex');
        if (out && d.output_hash && sha(out) !== d.output_hash) throw new Error(`Dokumen ${d.id}: hash file terbit tidak cocok.`);
        const status = d.status === 'valid' || d.status === 'revoked' ? d.status : 'draft';
        const number = `VRF-LEGACY-${String(d.id).slice(0, 8).toUpperCase()}`;
        const r = await client.query(`INSERT INTO verification.documents(id, organization_id, number, title, original_name, page_count, page_sizes, source, source_sha256, output, output_sha256, status, stamp, issuer_name, issuer_email, issued_by, issued_at, revoked_at, source_system, created_by, created_at)
                                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'verify.febro.id',$16,$19) ON CONFLICT (id) DO NOTHING`,
          [d.id, org.id, number, d.title, d.original_name, d.page_count, JSON.stringify(sizes), src, sha(src), out, out ? sha(out) : null, out ? status : 'draft',
            JSON.stringify(d.page_index !== null ? { page: d.page_index, x: d.x, y: d.y, size: d.size, caption: false } : {}), d.validator_name, d.validator_email, await userByEmail(d.validator_email),
            d.validated_at ? new Date(Number(d.validated_at)) : null, d.revoked_at ? new Date(Number(d.revoked_at)) : null, new Date(Number(d.created_at))]);
        docs += r.rowCount;
      }
      let lab = 0;
      const slugify = (v) => String(v).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
      for (const x of labItems(data)) {
        const r = await client.query(`INSERT INTO lab.items(organization_id, kind, title, slug, category, summary, body, url, repo_url, status, tags, published, sort_order, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (organization_id, slug) DO NOTHING`,
          [org.id, x.kind, x.title, x.slug || slugify(x.title), String(x.category || '').slice(0, 80), String(x.summary || '').slice(0, 400), x.body || '', x.url || '', x.repo_url || '', x.status, x.tags, x.published, x.sort_order, fallbackUser]);
        lab += r.rowCount;
      }
      await client.query(`INSERT INTO core.admin_audit_events(organization_id, actor_id, action, resource_type, summary, module_key) VALUES ($1,$2,'CREATE','migration.import',$3,'migration')`,
        [org.id, fallbackUser, `Imported Febro Ecosystem: ${c.added} contacts, ${links} links, ${snippets} snippets, ${docs} documents, ${lab} lab items`]);
      return { contacts: c, links, snippets, docs, lab };
    });
    console.log(`✓ ${org.name}: kontak +${report.contacts.added} (${report.contacts.kept} sudah ada), link +${report.links}, snippet +${report.snippets}, dokumen +${report.docs}, katalog +${report.lab}, ${SITES.length} subdomain dicatat.`);
  } finally { await pool.end(); }
}

const direct = process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (direct) try {
  if (cmd === 'export' && input && output) await exportData(input, output);
  else if (cmd === 'import' && input && opt('--org')) await importData(input, opt('--org'));
  else { console.error('pakai: import-ecosystem.mjs export <ecosystem.sqlite> <out.json> | import <out.json> --org <slug>'); process.exitCode = 1; }
} catch (e) { console.error('✗', e.message); process.exitCode = 1; }

export { contactsFrom, labItems, SITES };
