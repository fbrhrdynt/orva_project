// ORVA Documents: folders (optionally restricted to members), documents with
// versioned files, approval workflows, expiry reminders and history.
//
// Visibility: administrators see everything. Others see documents in folders
// without restriction, restricted folders they are a member of (a restriction
// applies to the folder and its subfolders), documents they own, and documents
// they are asked to approve. Record scope "documents.documents = own" limits a
// role to documents it owns.
// Files are uploaded raw (request body = file, ?name=), max 20 MB, stored with
// SHA-256. /view shows PDF, images and plain text inline; /file downloads.
// Everything is served with a sandbox CSP and nosniff.
// Approval: approvers act on their own pending step (no extra permission
// needed); mode all = everyone approves, any = the first decision counts,
// sequence = one after another. A new version resets an approved document to
// draft. Access: read = view/download; create/update = documents, versions,
// request approval; approve = folders, archive; delete = delete drafts.
import { createHash } from 'node:crypto';
import { pool, tx } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, isUuid, text, dateValue, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission, can, recordScope } from '../../../platform/lib/session.mjs';
import { audit, nextNumber } from '../../../platform/lib/audit.mjs';

export const key = 'documents';
const M = key;
export const MAX_FILE = 20 * 1024 * 1024;
const TYPES = ['contract', 'policy', 'sop', 'letter', 'certificate', 'report', 'form', 'other'];
export const TYPE_LABELS = { contract: 'Kontrak / perjanjian', policy: 'Kebijakan', sop: 'SOP / prosedur', letter: 'Surat', certificate: 'Sertifikat / izin', report: 'Laporan', form: 'Formulir', other: 'Lainnya' };
const INLINE = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain']);
const REMIND_DAYS = 30;
const today = () => todayIso();

async function logEvent(db, s, docId, type, summary) {
  await db.query(`INSERT INTO documents.events(organization_id, document_id, event_type, summary, actor_id) VALUES ($1,$2,$3,$4,$5)`, [s.organization.id, docId, type, String(summary).slice(0, 500), s.user.id]);
}
async function notify(db, orgId, userIds, title, body, link) {
  for (const u of [...new Set(userIds.filter(Boolean))]) {
    await db.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1,$2,'documents',$3,$4,$5)`, [orgId, u, String(title).slice(0, 200), String(body).slice(0, 1000), link]);
  }
}

// ------------------------------------------------------------- visibility
/** Folder ids the user may see (null = all). A restricted folder hides itself and its subfolders from non-members. */
async function visibleFolders(s, db = pool) {
  if (s.isOrgAdmin) return null;
  const [folders, member] = await Promise.all([
    db.query(`SELECT id, parent_id, restricted FROM documents.folders WHERE organization_id = $1`, [s.organization.id]),
    db.query(`SELECT m.folder_id FROM documents.folder_members m JOIN documents.folders f ON f.id = m.folder_id WHERE f.organization_id = $1 AND m.user_id = $2`, [s.organization.id, s.user.id]),
  ]);
  const byId = new Map(folders.rows.map((f) => [f.id, f])); const mine = new Set(member.rows.map((r) => r.folder_id));
  const ok = (f, depth = 0) => !f || depth > 20 || ((!f.restricted || mine.has(f.id)) && ok(byId.get(f.parent_id), depth + 1));
  return new Set(folders.rows.filter((f) => ok(f)).map((f) => f.id));
}
/** SQL condition (alias d) for documents visible to the session; pushes its parameters onto `values`. */
async function visibilitySql(s, values) {
  const own = recordScope(s, 'documents.documents') === 'own';
  const vis = await visibleFolders(s);
  if (!own && !vis) return 'true';
  values.push(s.user.id); const u = `$${values.length}`;
  const approver = `EXISTS (SELECT 1 FROM documents.approvals a JOIN documents.approval_steps st ON st.approval_id = a.id WHERE a.document_id = d.id AND st.approver_id = ${u})`;
  if (own) return `(d.owner_id = ${u} OR ${approver})`;
  values.push([...vis]);
  return `(d.folder_id IS NULL OR d.folder_id = ANY($${values.length}::uuid[]) OR d.owner_id = ${u} OR ${approver})`;
}
async function loadDocument(db, s, id, lock = false) {
  const values = [requireUuid(id, 'Dokumen'), s.organization.id];
  const cond = await visibilitySql(s, values);
  const d = (await db.query(`SELECT d.* FROM documents.documents d WHERE d.id = $1 AND d.organization_id = $2 AND ${cond} ${lock ? 'FOR UPDATE OF d' : ''}`, values)).rows[0];
  if (!d) fail(404, 'Dokumen tidak ditemukan.');
  return d;
}

// ---------------------------------------------------------------- folders
async function listFolders(req) {
  const s = await requirePermission(req, M, 'read');
  const vis = await visibleFolders(s);
  const { rows } = await pool.query(
    `SELECT f.*, (SELECT count(*) FROM documents.documents d WHERE d.folder_id = f.id AND d.status <> 'archived') AS document_count,
            COALESCE((SELECT json_agg(json_build_object('id', u.id, 'full_name', u.full_name) ORDER BY u.full_name) FROM documents.folder_members m JOIN core.users u ON u.id = m.user_id WHERE m.folder_id = f.id), '[]') AS members
       FROM documents.folders f WHERE f.organization_id = $1 ORDER BY lower(f.name)`, [s.organization.id]);
  return { data: rows.filter((f) => !vis || vis.has(f.id)), can_manage: can(s, M, 'approve') };
}
async function orgUsers(db, orgId, ids) {
  if (!ids.length) return [];
  if (ids.some((x) => !isUuid(x))) fail(422, 'Pengguna tidak valid.');
  const { rows } = await db.query(`SELECT u.id, u.full_name FROM core.memberships m JOIN core.users u ON u.id = m.user_id WHERE m.organization_id = $1 AND m.status = 'active' AND u.status = 'active' AND u.id = ANY($2::uuid[])`, [orgId, ids]);
  if (rows.length !== new Set(ids).size) fail(422, 'Sebagian pengguna bukan anggota aktif organisasi ini.');
  return rows;
}
async function saveFolder(req, url, { id }) {
  const s = await requirePermission(req, M, 'approve');
  const b = await readJson(req);
  return tx(async (client) => {
    const name = text(b.name, { label: 'Nama folder', max: 120, required: true });
    if (/[\\/]/.test(name)) fail(422, 'Nama folder tidak boleh mengandung / atau \\.');
    const parent = b.parent_id ? requireUuid(b.parent_id, 'Folder induk') : null;
    if (parent && !(await client.query(`SELECT 1 FROM documents.folders WHERE id = $1 AND organization_id = $2`, [parent, s.organization.id])).rowCount) fail(422, 'Folder induk tidak ditemukan.');
    if (id && parent) {   // no cycles
      let p = parent;
      for (let i = 0; p && i < 30; i++) { if (p === id) fail(422, 'Folder tidak dapat dipindah ke dalam dirinya sendiri.'); p = (await client.query(`SELECT parent_id FROM documents.folders WHERE id = $1`, [p])).rows[0]?.parent_id; }
    }
    const members = Array.isArray(b.member_ids) ? [...new Set(b.member_ids)] : [];
    await orgUsers(client, s.organization.id, members);
    const restricted = b.restricted === true;
    let fid = id;
    if (id) {
      const r = await client.query(`UPDATE documents.folders SET name = $3, description = $4, parent_id = $5, restricted = $6 WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Folder'), s.organization.id, name, text(b.description, { label: 'Deskripsi', max: 500 }), parent, restricted]);
      if (!r.rowCount) fail(404, 'Folder tidak ditemukan.');
      await client.query(`DELETE FROM documents.folder_members WHERE folder_id = $1`, [id]);
    } else {
      fid = (await client.query(`INSERT INTO documents.folders(organization_id, parent_id, name, description, restricted, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [s.organization.id, parent, name, text(b.description, { label: 'Deskripsi', max: 500 }), restricted, s.user.id])).rows[0].id;
    }
    if (restricted) for (const u of members) await client.query(`INSERT INTO documents.folder_members(folder_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [fid, u]);
    await audit(client, s, { action: id ? 'UPDATE' : 'CREATE', resourceType: 'documents.folder', resourceId: fid, summary: `${id ? 'Updated' : 'Created'} folder ${name}${restricted ? ' (restricted)' : ''}`, moduleKey: M });
    return id ? { data: { id } } : { status: 201, body: { data: { id: fid } } };
  });
}
async function deleteFolder(req, url, { id }) {
  const s = await requirePermission(req, M, 'approve');
  const used = await pool.query(`SELECT (SELECT count(*) FROM documents.documents WHERE folder_id = $1) + (SELECT count(*) FROM documents.folders WHERE parent_id = $1) AS n`, [requireUuid(id, 'Folder')]);
  if (Number(used.rows[0].n)) fail(409, 'Folder masih berisi dokumen atau subfolder.');
  const r = await pool.query(`DELETE FROM documents.folders WHERE id = $1 AND organization_id = $2`, [id, s.organization.id]);
  if (!r.rowCount) fail(404, 'Folder tidak ditemukan.');
  return { data: { id } };
}

// -------------------------------------------------------------- documents
const DOC_COLS = `d.id, d.folder_id, d.number, d.title, d.doc_type, d.description, d.tags, d.status, d.current_version, d.approved_version, d.effective_date, d.expiry_date, d.owner_id, d.counterparty, d.created_at, d.updated_at`;
async function listDocuments(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id]; const where = ['d.organization_id = $1'];
  const add = (sql, v) => { values.push(v); where.push(sql.replaceAll('?', `$${values.length}`)); };
  where.push(await visibilitySql(s, values));
  const status = url.searchParams.get('status') || 'active';
  if (status === 'active') where.push(`d.status <> 'archived'`);
  else if (status === 'expiring') where.push(`d.status <> 'archived' AND d.expiry_date <= CURRENT_DATE + ${REMIND_DAYS}`);
  else if (status !== 'all') add('d.status = ?', oneOf(status, ['draft', 'in_review', 'approved', 'rejected', 'archived'], 'Status'));
  const folder = url.searchParams.get('folder_id');
  if (folder === 'none') where.push('d.folder_id IS NULL');
  else if (folder) add('d.folder_id = ?', requireUuid(folder, 'Folder'));
  const type = url.searchParams.get('type'); if (type) add('d.doc_type = ?', oneOf(type, TYPES, 'Jenis'));
  const tag = (url.searchParams.get('tag') || '').trim().toLowerCase(); if (tag) add('? = ANY(d.tags)', tag);
  if (url.searchParams.get('mine') === '1') add('d.owner_id = ?', s.user.id);
  const q = (url.searchParams.get('q') || '').trim();
  if (q) add(`(d.title ILIKE '%' || ? || '%' OR d.number ILIKE '%' || ? || '%' OR d.counterparty ILIKE '%' || ? || '%' OR d.description ILIKE '%' || ? || '%' OR array_to_string(d.tags, ' ') ILIKE '%' || ? || '%'
                OR EXISTS (SELECT 1 FROM documents.versions v WHERE v.document_id = d.id AND v.file_name ILIKE '%' || ? || '%'))`, q);
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM documents.documents d WHERE ${w}`, values),
    pool.query(`SELECT ${DOC_COLS}, f.name AS folder_name, u.full_name AS owner_name, v.file_name, v.content_type, v.size_bytes, v.created_at AS version_at
                  FROM documents.documents d LEFT JOIN documents.folders f ON f.id = d.folder_id LEFT JOIN core.users u ON u.id = d.owner_id
                  LEFT JOIN documents.versions v ON v.document_id = d.id AND v.version_no = d.current_version
                 WHERE ${w} ORDER BY d.updated_at DESC LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, Number(count.rows[0].n)) };
}

async function getDocument(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const d = await loadDocument(pool, s, id);
  const [versions, approvals, events, folder, owner] = await Promise.all([
    pool.query(`SELECT v.id, v.version_no, v.file_name, v.content_type, v.size_bytes, v.sha256, v.note, v.created_at, u.full_name AS uploaded_by_name FROM documents.versions v LEFT JOIN core.users u ON u.id = v.uploaded_by WHERE v.document_id = $1 ORDER BY v.version_no DESC`, [id]),
    pool.query(`SELECT a.*, u.full_name AS requested_by_name,
                       COALESCE((SELECT json_agg(json_build_object('id', st.id, 'sequence', st.sequence, 'approver_id', st.approver_id, 'approver_name', x.full_name, 'status', st.status, 'comment', st.comment, 'acted_at', st.acted_at) ORDER BY st.sequence)
                                   FROM documents.approval_steps st JOIN core.users x ON x.id = st.approver_id WHERE st.approval_id = a.id), '[]') AS steps
                  FROM documents.approvals a LEFT JOIN core.users u ON u.id = a.requested_by WHERE a.document_id = $1 ORDER BY a.requested_at DESC`, [id]),
    pool.query(`SELECT e.id, e.event_type, e.summary, e.created_at, u.full_name AS actor_name FROM documents.events e LEFT JOIN core.users u ON u.id = e.actor_id WHERE e.document_id = $1 ORDER BY e.created_at DESC LIMIT 200`, [id]),
    d.folder_id ? pool.query(`SELECT id, name FROM documents.folders WHERE id = $1`, [d.folder_id]) : { rows: [] },
    d.owner_id ? pool.query(`SELECT id, full_name FROM core.users WHERE id = $1`, [d.owner_id]) : { rows: [] },
  ]);
  const open = approvals.rows.find((a) => a.status === 'pending');
  const myStep = open?.steps.find((st) => st.approver_id === s.user.id && st.status === 'pending');
  const editable = can(s, M, 'update') && (s.isOrgAdmin || d.owner_id === s.user.id || d.created_by === s.user.id || recordScope(s, 'documents.documents') !== 'own');
  return {
    data: {
      ...d, folder: folder.rows[0] || null, owner: owner.rows[0] || null, versions: versions.rows, approvals: approvals.rows, events: events.rows,
      my_step: myStep || null, can_edit: editable && d.status !== 'archived', can_approve: can(s, M, 'approve'), can_delete: can(s, M, 'delete') && d.status === 'draft',
      can_cancel_approval: !!open && (open.requested_by === s.user.id || s.isOrgAdmin),
    },
  };
}

async function docFields(db, s, b) {
  const v = {
    title: text(b.title, { label: 'Judul', max: 200, required: true }), doc_type: oneOf(b.doc_type || 'other', TYPES, 'Jenis dokumen'),
    description: text(b.description, { label: 'Deskripsi', max: 5000 }), counterparty: text(b.counterparty, { label: 'Pihak terkait', max: 200 }),
    effective_date: dateValue(b.effective_date, { label: 'Berlaku mulai' }), expiry_date: dateValue(b.expiry_date, { label: 'Berlaku sampai' }),
    tags: [...new Set((Array.isArray(b.tags) ? b.tags : String(b.tags || '').split(',')).map((t) => String(t).trim().toLowerCase()).filter(Boolean))].slice(0, 20),
    folder_id: b.folder_id ? requireUuid(b.folder_id, 'Folder') : null,
  };
  if (v.tags.some((t) => t.length > 40)) fail(422, 'Tag maksimal 40 karakter.');
  if (v.effective_date && v.expiry_date && v.expiry_date < v.effective_date) fail(422, 'Tanggal berakhir sebelum tanggal berlaku.');
  if (v.folder_id) {
    const vis = await visibleFolders(s, db);
    if (!(await db.query(`SELECT 1 FROM documents.folders WHERE id = $1 AND organization_id = $2`, [v.folder_id, s.organization.id])).rowCount || (vis && !vis.has(v.folder_id))) fail(422, 'Folder tidak ditemukan.');
  }
  if (b.owner_id) { await orgUsers(db, s.organization.id, [b.owner_id]); v.owner_id = b.owner_id; }
  return v;
}
async function saveDocument(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const v = await docFields(client, s, b);
    if (id) {
      const d = await loadDocument(client, s, id, true);
      if (d.status === 'archived') fail(409, 'Dokumen diarsipkan; pulihkan dulu untuk mengubah.');
      if (recordScope(s, 'documents.documents') === 'own' && d.owner_id !== s.user.id) fail(403, 'Hanya pemilik dokumen yang dapat mengubahnya.');
      if (d.expiry_date !== v.expiry_date) v.reminded_at = null;
      const cols = Object.keys(v);
      await client.query(`UPDATE documents.documents SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...cols.map((c) => v[c])]);
      await logEvent(client, s, id, 'updated', 'Informasi dokumen diperbarui');
      return { data: { id } };
    }
    v.owner_id ||= s.user.id;
    const number = await nextNumber(client, s.organization.id, 'documents.document', { prefix: 'DOC' });
    const cols = Object.keys(v);
    const { rows } = await client.query(`INSERT INTO documents.documents(organization_id, number, created_by, ${cols.join(', ')}) VALUES ($1,$2,$3,${cols.map((_, i) => `$${i + 4}`).join(',')}) RETURNING id`,
      [s.organization.id, number, s.user.id, ...cols.map((c) => v[c])]);
    await logEvent(client, s, rows[0].id, 'created', `Dokumen ${number} dibuat`);
    return { status: 201, body: { data: { id: rows[0].id, number } } };
  });
}

// ---------------------------------------------------------------- versions
async function readRaw(req, limit) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > limit) fail(413, 'Ukuran file maksimal 20 MB.');
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > limit) fail(413, 'Ukuran file maksimal 20 MB.'); chunks.push(c); }
  return Buffer.concat(chunks);
}
function cleanName(name) {
  const n = String(name || '').normalize('NFC').replace(/[\u0000-\u001f\u007f"\\/]/g, '_').replace(/^\.+/, '').trim().slice(0, 255);
  if (!n) fail(422, 'Nama file wajib diisi.');
  return n;
}
function contentType(header, name) {
  const t = String(header || '').split(';')[0].trim().toLowerCase();
  if (/^[a-z]+\/[a-z0-9.+-]+$/.test(t) && t !== 'application/json') return t.slice(0, 120);
  const ext = name.split('.').pop().toLowerCase();
  return { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', txt: 'text/plain', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }[ext] || 'application/octet-stream';
}
async function uploadVersion(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const name = cleanName(url.searchParams.get('name'));
  const data = await readRaw(req, MAX_FILE);
  if (!data.length) fail(422, 'File kosong.');
  return tx(async (client) => {
    const d = await loadDocument(client, s, id, true);
    if (d.status === 'archived') fail(409, 'Dokumen diarsipkan.');
    if (d.status === 'in_review') fail(409, 'Dokumen sedang dalam proses persetujuan. Batalkan pengajuan untuk mengunggah versi baru.');
    if (recordScope(s, 'documents.documents') === 'own' && d.owner_id !== s.user.id) fail(403, 'Hanya pemilik dokumen yang dapat mengunggah versi.');
    const no = d.current_version + 1;
    const sha = createHash('sha256').update(data).digest('hex');
    const type = contentType(req.headers['content-type'], name);
    await client.query(`INSERT INTO documents.versions(document_id, version_no, file_name, content_type, size_bytes, sha256, data, note, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, no, name, type, data.length, sha, data, text(url.searchParams.get('note'), { label: 'Catatan', max: 500 }), s.user.id]);
    const reset = d.status === 'approved' || d.status === 'rejected';
    await client.query(`UPDATE documents.documents SET current_version = $2, status = CASE WHEN status IN ('approved','rejected') THEN 'draft' ELSE status END, updated_at = now() WHERE id = $1`, [id, no]);
    await logEvent(client, s, id, 'version', `Versi ${no} diunggah: ${name} (${Math.ceil(data.length / 1024)} KB)${reset ? '; perlu disetujui ulang' : ''}`);
    return { status: 201, body: { data: { version_no: no, sha256: sha, size_bytes: data.length } } };
  });
}
async function downloadVersion(req, url, { id, version }, res, preview = false) {
  const s = await requirePermission(req, M, 'read');
  const d = await loadDocument(pool, s, id);
  const no = version === 'current' ? d.current_version : Number.parseInt(version, 10);
  const v = (await pool.query(`SELECT file_name, content_type, data, sha256 FROM documents.versions WHERE document_id = $1 AND version_no = $2`, [id, no])).rows[0];
  if (!v) fail(404, 'Versi tidak ditemukan.');
  if (preview && !INLINE.has(v.content_type)) fail(415, 'Pratinjau hanya untuk PDF, gambar dan teks. Unduh file untuk membukanya.');
  const inline = preview;
  await logEvent(pool, s, id, inline ? 'viewed' : 'downloaded', `${inline ? 'Dilihat' : 'Diunduh'}: versi ${no} (${v.file_name})`);
  const ascii = v.file_name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  res.writeHead(200, {
    'Content-Type': inline ? v.content_type : 'application/octet-stream', 'Content-Length': v.data.length,
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(v.file_name)}`,
    // Browsers' PDF viewers refuse sandboxed documents: a PDF preview may only be framed by ORVA itself; everything else is sandboxed.
    'Content-Security-Policy': inline && v.content_type === 'application/pdf' ? "frame-ancestors 'self'" : "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox", 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', ETag: `"${v.sha256}"`,
  });
  res.end(v.data);
}

// ---------------------------------------------------------------- approval
async function requestApproval(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const d = await loadDocument(client, s, id, true);
    if (!['draft', 'rejected'].includes(d.status)) fail(409, d.status === 'in_review' ? 'Dokumen sudah dalam proses persetujuan.' : 'Dokumen ini tidak dapat diajukan.');
    if (!d.current_version) fail(422, 'Unggah file dokumen terlebih dahulu.');
    const ids = Array.isArray(b.approver_ids) ? b.approver_ids.filter(Boolean) : [];
    if (!ids.length) fail(422, 'Pilih minimal satu penyetuju.');
    if (ids.length > 10) fail(422, 'Maksimal 10 penyetuju.');
    if (new Set(ids).size !== ids.length) fail(422, 'Penyetuju tidak boleh ganda.');
    const users = await orgUsers(client, s.organization.id, ids);
    const mode = oneOf(b.mode || 'all', ['all', 'any', 'sequence'], 'Mode persetujuan');
    const due = dateValue(b.due_date, { label: 'Batas waktu' });
    const a = (await client.query(`INSERT INTO documents.approvals(organization_id, document_id, version_no, mode, note, due_date, requested_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [s.organization.id, id, d.current_version, mode, text(b.note, { label: 'Catatan', max: 1000 }), due, s.user.id])).rows[0];
    for (const [i, u] of ids.entries()) await client.query(`INSERT INTO documents.approval_steps(approval_id, sequence, approver_id, status) VALUES ($1,$2,$3,$4)`, [a.id, i + 1, u, mode === 'sequence' && i > 0 ? 'waiting' : 'pending']);
    await client.query(`UPDATE documents.documents SET status = 'in_review', updated_at = now() WHERE id = $1`, [id]);
    const first = mode === 'sequence' ? [ids[0]] : ids;
    await notify(client, s.organization.id, first, `Persetujuan dokumen: ${d.title}`, `${d.number} versi ${d.current_version} menunggu persetujuan Anda${due ? ` sebelum ${due}` : ''}.`, `/documents/${id}`);
    const names = ids.map((x) => users.find((u) => u.id === x).full_name);
    await logEvent(client, s, id, 'review', `Diajukan untuk persetujuan (${{ all: 'semua harus setuju', any: 'cukup satu', sequence: 'berurutan' }[mode]}): ${names.join(', ')}`);
    return { status: 201, body: { data: { id: a.id } } };
  });
}
async function decide(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const b = await readJson(req);
  const decision = oneOf(b.decision, ['approve', 'reject'], 'Keputusan');
  const comment = text(b.comment, { label: 'Komentar', max: 1000, required: decision === 'reject' });
  return tx(async (client) => {
    const d = await loadDocument(client, s, id, true);
    const a = (await client.query(`SELECT * FROM documents.approvals WHERE document_id = $1 AND status = 'pending' FOR UPDATE`, [id])).rows[0];
    if (!a) fail(409, 'Tidak ada persetujuan yang berjalan.');
    const steps = (await client.query(`SELECT * FROM documents.approval_steps WHERE approval_id = $1 ORDER BY sequence FOR UPDATE`, [a.id])).rows;
    const mine = steps.find((st) => st.approver_id === s.user.id && st.status === 'pending');
    if (!mine) fail(403, steps.some((st) => st.approver_id === s.user.id && st.status === 'waiting') ? 'Belum giliran Anda menyetujui.' : 'Anda bukan penyetuju yang sedang ditunggu.');
    await client.query(`UPDATE documents.approval_steps SET status = $2, comment = $3, acted_at = now() WHERE id = $1`, [mine.id, decision === 'approve' ? 'approved' : 'rejected', comment]);
    mine.status = decision === 'approve' ? 'approved' : 'rejected';
    await logEvent(client, s, id, decision === 'approve' ? 'approved_step' : 'rejected_step', `${decision === 'approve' ? 'Menyetujui' : 'Menolak'} versi ${a.version_no}${comment ? `: ${comment}` : ''}`);
    let outcome = null;
    if (decision === 'reject') outcome = 'rejected';
    else if (a.mode === 'any' || steps.every((st) => st.status === 'approved')) outcome = 'approved';
    else if (a.mode === 'sequence') {
      const next = steps.find((st) => st.status === 'waiting');
      await client.query(`UPDATE documents.approval_steps SET status = 'pending' WHERE id = $1`, [next.id]);
      await notify(client, s.organization.id, [next.approver_id], `Persetujuan dokumen: ${d.title}`, `${d.number} versi ${a.version_no} menunggu persetujuan Anda.`, `/documents/${id}`);
    }
    if (outcome) {
      await client.query(`UPDATE documents.approval_steps SET status = 'skipped' WHERE approval_id = $1 AND status IN ('pending','waiting')`, [a.id]);
      await client.query(`UPDATE documents.approvals SET status = $2, completed_at = now() WHERE id = $1`, [a.id, outcome]);
      await client.query(`UPDATE documents.documents SET status = $2::varchar, approved_version = CASE WHEN $2::varchar = 'approved' THEN $3::int ELSE approved_version END, updated_at = now() WHERE id = $1`, [id, outcome, a.version_no]);
      await logEvent(client, s, id, outcome, outcome === 'approved' ? `Versi ${a.version_no} disetujui` : `Pengajuan ditolak; perbaiki lalu ajukan ulang`);
      await notify(client, s.organization.id, [a.requested_by, d.owner_id].filter((u) => u !== s.user.id), `Dokumen ${outcome === 'approved' ? 'disetujui' : 'ditolak'}: ${d.title}`, `${d.number} versi ${a.version_no} ${outcome === 'approved' ? 'disetujui' : `ditolak oleh ${s.user.full_name || 'penyetuju'}${comment ? `: ${comment}` : ''}`}.`, `/documents/${id}`);
      await audit(client, s, { action: outcome === 'approved' ? 'APPROVE' : 'REJECT', resourceType: 'documents.document', resourceId: id, summary: `${outcome} ${d.number} v${a.version_no}`, moduleKey: M });
    }
    return { data: { id, outcome: outcome || 'pending' } };
  });
}
async function cancelApproval(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  return tx(async (client) => {
    const d = await loadDocument(client, s, id, true);
    const a = (await client.query(`SELECT * FROM documents.approvals WHERE document_id = $1 AND status = 'pending' FOR UPDATE`, [id])).rows[0];
    if (!a) fail(409, 'Tidak ada persetujuan yang berjalan.');
    if (a.requested_by !== s.user.id && !s.isOrgAdmin) fail(403, 'Hanya pengaju atau administrator yang dapat membatalkan pengajuan.');
    await client.query(`UPDATE documents.approvals SET status = 'cancelled', completed_at = now() WHERE id = $1`, [a.id]);
    await client.query(`UPDATE documents.approval_steps SET status = 'skipped' WHERE approval_id = $1 AND status IN ('pending','waiting')`, [a.id]);
    await client.query(`UPDATE documents.documents SET status = 'draft', updated_at = now() WHERE id = $1`, [id]);
    await logEvent(client, s, id, 'review_cancelled', 'Pengajuan persetujuan dibatalkan');
    return { data: { id, number: d.number } };
  });
}

async function documentAction(req, url, { id, action }) {
  const s = await requirePermission(req, M, action === 'delete' ? 'delete' : 'approve');
  return tx(async (client) => {
    const d = await loadDocument(client, s, id, true);
    if (action === 'archive') {
      if (d.status === 'archived') fail(409, 'Dokumen sudah diarsipkan.');
      if (d.status === 'in_review') fail(409, 'Batalkan dulu pengajuan persetujuannya.');
      await client.query(`UPDATE documents.documents SET status = 'archived', updated_at = now() WHERE id = $1`, [id]);
      await logEvent(client, s, id, 'archived', 'Diarsipkan');
    } else if (action === 'restore') {
      if (d.status !== 'archived') fail(409, 'Dokumen tidak diarsipkan.');
      await client.query(`UPDATE documents.documents SET status = CASE WHEN approved_version = current_version THEN 'approved' ELSE 'draft' END, updated_at = now() WHERE id = $1`, [id]);
      await logEvent(client, s, id, 'restored', 'Dipulihkan dari arsip');
    } else if (action === 'delete') {
      if (d.status !== 'draft' || d.approved_version) fail(409, 'Hanya draft yang belum pernah disetujui yang dapat dihapus. Arsipkan dokumen lainnya.');
      await client.query(`DELETE FROM documents.documents WHERE id = $1`, [id]);
      await audit(client, s, { action: 'DELETE', resourceType: 'documents.document', resourceId: id, summary: `Deleted ${d.number} ${d.title}`, moduleKey: M });
    } else fail(404, 'Aksi tidak dikenal.');
    return { data: { id } };
  });
}

// ------------------------------------------------------------ inbox, users
async function myApprovals(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(
    `SELECT d.id, d.number, d.title, d.doc_type, a.version_no, a.mode, a.note, a.due_date, a.requested_at, u.full_name AS requested_by_name
       FROM documents.approval_steps st JOIN documents.approvals a ON a.id = st.approval_id AND a.status = 'pending' JOIN documents.documents d ON d.id = a.document_id
       LEFT JOIN core.users u ON u.id = a.requested_by
      WHERE a.organization_id = $1 AND st.approver_id = $2 AND st.status = 'pending' ORDER BY a.due_date NULLS LAST, a.requested_at`, [s.organization.id, s.user.id]);
  return { data: rows };
}
async function users(req, url) {
  const s = await requirePermission(req, M, 'read');
  const q = (url.searchParams.get('q') || '').trim();
  const { rows } = await pool.query(`SELECT u.id, u.full_name, u.email FROM core.memberships m JOIN core.users u ON u.id = m.user_id WHERE m.organization_id = $1 AND m.status = 'active' AND u.status = 'active'
    AND ($2 = '' OR u.full_name ILIKE '%' || $2 || '%' OR u.email ILIKE '%' || $2 || '%') ORDER BY lower(u.full_name) LIMIT 20`, [s.organization.id, q]);
  return { data: rows };
}

async function computeOverview(s) {
  const values = [s.organization.id];
  const cond = await visibilitySql(s, values);
  const { rows } = await pool.query(
    `SELECT count(*) FILTER (WHERE d.status <> 'archived') AS total, count(*) FILTER (WHERE d.status = 'in_review') AS in_review,
            count(*) FILTER (WHERE d.status = 'approved') AS approved, count(*) FILTER (WHERE d.status IN ('draft','rejected')) AS draft,
            count(*) FILTER (WHERE d.status <> 'archived' AND d.expiry_date < CURRENT_DATE) AS expired,
            count(*) FILTER (WHERE d.status <> 'archived' AND d.expiry_date BETWEEN CURRENT_DATE AND CURRENT_DATE + ${REMIND_DAYS}) AS expiring,
            COALESCE((SELECT sum(v.size_bytes) FROM documents.versions v JOIN documents.documents x ON x.id = v.document_id WHERE x.organization_id = $1), 0) AS storage_bytes
       FROM documents.documents d WHERE d.organization_id = $1 AND ${cond}`, values);
  const mine = await pool.query(`SELECT count(*) AS n FROM documents.approval_steps st JOIN documents.approvals a ON a.id = st.approval_id AND a.status = 'pending' WHERE a.organization_id = $1 AND st.approver_id = $2 AND st.status = 'pending'`, [s.organization.id, s.user.id]);
  return { ...Object.fromEntries(Object.entries(rows[0]).map(([k, v]) => [k, Number(v)])), my_approvals: Number(mine.rows[0].n) };
}
async function overview(req) {
  const s = await requirePermission(req, M, 'read');
  return { data: await computeOverview(s) };
}

const match = createRouter('/api/documents', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM documents.documents LIMIT 1'); return { status: 'ok', module: 'documents' }; }],
  ['GET', '/overview', overview],
  ['GET', '/users', users],
  ['GET', '/approvals/mine', myApprovals],
  ['GET', '/folders', listFolders],
  ['POST', '/folders', (req, url) => saveFolder(req, url, {})],
  ['PUT', '/folders/:id', saveFolder],
  ['DELETE', '/folders/:id', deleteFolder],
  ['GET', '/documents', listDocuments],
  ['POST', '/documents', (req, url) => saveDocument(req, url, {})],
  ['GET', '/documents/:id', getDocument],
  ['PUT', '/documents/:id', saveDocument],
  ['POST', '/documents/:id/versions', uploadVersion],
  ['GET', '/documents/:id/versions/:version/file', downloadVersion],
  ['GET', '/documents/:id/versions/:version/view', (req, url, p, res) => downloadVersion(req, url, p, res, true)],
  ['POST', '/documents/:id/approval', requestApproval],
  ['POST', '/documents/:id/approval/decision', decide],
  ['POST', '/documents/:id/approval/cancel', cancelApproval],
  ['POST', '/documents/:id/actions/:action', documentAction],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/documents/')) return false;
  return dispatch(match, req, res, pathname, 'Documents');
}

export async function summary(session) {
  const o = await computeOverview(session);
  return {
    title: 'Documents',
    kpis: [
      { key: 'mine', label: 'Menunggu persetujuan Anda', value: o.my_approvals, format: 'number', tone: o.my_approvals ? 'warning' : 'neutral', link: '/documents/approvals' },
      { key: 'expiring', label: 'Dokumen akan berakhir', value: o.expired + o.expiring, format: 'number', hint: o.expired ? `${o.expired} sudah lewat masa berlaku` : `≤ ${REMIND_DAYS} hari`, tone: o.expired ? 'warning' : 'neutral', link: '/documents/list?status=expiring' },
    ],
  };
}

export async function search(session, q) {
  const values = [session.organization.id, q];
  const cond = await visibilitySql(session, values);
  const { rows } = await pool.query(`SELECT d.id, d.number, d.title, d.status FROM documents.documents d WHERE d.organization_id = $1 AND ${cond}
    AND (d.title ILIKE '%' || $2 || '%' OR d.number ILIKE '%' || $2 || '%' OR d.counterparty ILIKE '%' || $2 || '%' OR array_to_string(d.tags, ' ') ILIKE '%' || $2 || '%') ORDER BY d.updated_at DESC LIMIT 6`, values);
  return rows.map((r) => ({ module_key: key, type: 'Dokumen', label: `${r.number} · ${r.title}`, hint: r.status, link: `/documents/${r.id}` }));
}

/** Notify the owner and administrators about documents expiring within REMIND_DAYS (once per expiry date). */
export async function remindExpiring() {
  const { rows } = await pool.query(
    `SELECT d.id, d.organization_id, d.number, d.title, d.expiry_date, d.owner_id FROM documents.documents d
       JOIN core.organization_modules om ON om.organization_id = d.organization_id AND om.module_key = 'documents' AND om.enabled
      WHERE d.status <> 'archived' AND d.reminded_at IS NULL AND d.expiry_date <= CURRENT_DATE + ${REMIND_DAYS} LIMIT 500`);
  for (const d of rows) {
    const admins = (await pool.query(`SELECT user_id FROM core.memberships WHERE organization_id = $1 AND status = 'active' AND role IN ('admin','owner')`, [d.organization_id])).rows.map((r) => r.user_id);
    const expired = d.expiry_date < today();
    await notify(pool, d.organization_id, [d.owner_id, ...admins], `${d.title} ${expired ? 'sudah lewat masa berlaku' : 'segera berakhir'}`, `${d.number} berlaku s.d. ${d.expiry_date}. Perpanjang atau arsipkan di Documents.`, `/documents/${d.id}`);
    await pool.query(`UPDATE documents.documents SET reminded_at = now() WHERE id = $1`, [d.id]);
  }
  return rows.length;
}
export function startBackground(intervalMs = Number(process.env.ORVA_DOCUMENT_REMINDER_MS) || 6 * 3600 * 1000) {
  const run = () => remindExpiring().catch((e) => console.error('Document reminders:', e.message));
  setTimeout(run, 45000).unref();
  setInterval(run, intervalMs).unref();
}

export { analytics } from './analytics.mjs';
