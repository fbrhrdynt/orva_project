// ORVA HR module: employees and organization structure, leave, holidays,
// attendance, expense claims and employee self-service.
//
// Access:
//   read     directory (work data only)
//   create/update  HR officers maintain employees, structure, attendance, leave types
//   approve  HR officers: approve any leave/claim, see personal data, pay claims
//   managers approve requests of their direct reports (by the employee ↔ user link)
//   every employee sees and edits their own requests through /api/hr/me
import { pool, tx } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, isUuid, text, decimal, dateValue, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission, requireSession, hasModule, can } from '../../../platform/lib/session.mjs';
import { audit, publish, nextNumber } from '../../../platform/lib/audit.mjs';
import { baseCurrency } from '../../../platform/lib/settings.mjs';
import { payrollRoutes } from './payroll.mjs';

export const key = 'hr';
const M = key;
const today = () => todayIso();
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const PERSONAL = ['birth_date', 'gender', 'national_id', 'tax_id', 'personal_email', 'personal_phone', 'address', 'bank_account', 'emergency_contact', 'notes'];
const DEFAULT_LEAVE_TYPES = [['ANNUAL', 'Cuti Tahunan', 12, true, true], ['SICK', 'Sakit (dengan surat dokter)', 0, false, true], ['MATERNITY', 'Cuti Melahirkan', 90, false, true], ['SPECIAL', 'Cuti Khusus / Izin Penting', 0, false, true], ['UNPAID', 'Izin Tidak Dibayar', 0, false, false]];
export const CATEGORIES = { transport: 'Transport lokal', travel: 'Perjalanan dinas', meals: 'Makan & minum', accommodation: 'Akomodasi', communication: 'Komunikasi', office: 'Perlengkapan kantor', other: 'Lainnya' };

const isHrOfficer = (s) => s.isOrgAdmin || can(s, M, 'approve');

async function logEvent(db, s, type, id, eventType, summary) {
  await db.query(`INSERT INTO hr.events(organization_id, document_type, document_id, event_type, summary, actor_id) VALUES ($1,$2,$3,$4,$5,$6)`,
    [s.organization.id, type, id, eventType, String(summary).slice(0, 500), s.user.id]);
}
async function events(orgId, type, id) {
  const { rows } = await pool.query(`SELECT e.id, e.event_type, e.summary, e.created_at, u.full_name AS actor_name FROM hr.events e LEFT JOIN core.users u ON u.id = e.actor_id
                                      WHERE e.organization_id = $1 AND e.document_type = $2 AND e.document_id = $3 ORDER BY e.created_at DESC LIMIT 100`, [orgId, type, id]);
  return rows;
}
async function notify(db, s, userId, title, body, link) {
  if (!userId || userId === s.user.id) return;
  await db.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1,$2,'hr',$3,$4,$5)`, [s.organization.id, userId, title, body, link]);
}

async function ensureDefaults(db, orgId) {
  const has = await db.query(`SELECT 1 FROM hr.leave_types WHERE organization_id = $1 LIMIT 1`, [orgId]);
  if (has.rowCount) return;
  for (const [code, name, days, alloc, paid] of DEFAULT_LEAVE_TYPES) {
    await db.query(`INSERT INTO hr.leave_types(organization_id, code, name, days_per_year, requires_allocation, paid) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [orgId, code, name, days, alloc, paid]);
  }
}

/** The employee record linked to the signed-in user (or null). */
async function myEmployee(db, s) {
  const { rows } = await db.query(`SELECT * FROM hr.employees WHERE organization_id = $1 AND user_id = $2 AND status = 'active'`, [s.organization.id, s.user.id]);
  return rows[0] || null;
}
async function requireHrAccess(req) {
  const s = await requireSession(req);
  if (!hasModule(s, M)) fail(403, 'Modul HR tidak tersedia untuk akun atau organisasi ini.');
  return s;
}
/** Can the session act as approver for this employee (HR officer or direct manager)? */
async function canApproveFor(db, s, employee) {
  if (isHrOfficer(s)) return true;
  if (!employee.manager_id) return false;
  const { rows } = await db.query(`SELECT user_id FROM hr.employees WHERE id = $1`, [employee.manager_id]);
  return rows[0]?.user_id === s.user.id;
}

// ------------------------------------------------------------- structure
const STRUCTURE = {
  departments: { table: 'departments', label: 'Departemen', fields: (b) => ({ code: text(b.code, { label: 'Kode', max: 20, required: true }).toUpperCase(), name: text(b.name, { label: 'Nama departemen', max: 120, required: true }), parent_id: b.parent_id || null }) },
  positions: { table: 'positions', label: 'Jabatan', fields: (b) => ({ name: text(b.name, { label: 'Nama jabatan', max: 120, required: true }), department_id: b.department_id || null }) },
};
async function listStructure(req, url, { kind }) {
  const c = STRUCTURE[kind] || fail(404, 'Tidak dikenal.');
  const s = await requirePermission(req, M, 'read');
  const extra = kind === 'departments'
    ? `, (SELECT count(*) FROM hr.employees e WHERE e.department_id = x.id AND e.status = 'active') AS employee_count, (SELECT name FROM hr.departments p WHERE p.id = x.parent_id) AS parent_name`
    : `, (SELECT name FROM hr.departments d WHERE d.id = x.department_id) AS department_name, (SELECT count(*) FROM hr.employees e WHERE e.position_id = x.id AND e.status = 'active') AS employee_count`;
  const { rows } = await pool.query(`SELECT x.* ${extra} FROM hr.${c.table} x WHERE x.organization_id = $1 ${url.searchParams.get('all') === '1' ? '' : 'AND x.active'} ORDER BY lower(x.name)`, [s.organization.id]);
  return { data: rows };
}
async function saveStructure(req, url, { kind, id }) {
  const c = STRUCTURE[kind] || fail(404, 'Tidak dikenal.');
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req);
  const v = c.fields(b);
  for (const ref of ['parent_id', 'department_id']) {
    if (!v[ref]) continue;
    requireUuid(v[ref], 'Departemen');
    if (id && ref === 'parent_id' && v[ref] === id) fail(422, 'Departemen tidak dapat menjadi induk dirinya sendiri.');
    const ok = await pool.query(`SELECT 1 FROM hr.departments WHERE id = $1 AND organization_id = $2`, [v[ref], s.organization.id]);
    if (!ok.rowCount) fail(422, 'Departemen tidak ditemukan.');
  }
  const keys = Object.keys(v);
  if (id) {
    requireUuid(id, c.label);
    const r = await pool.query(`UPDATE hr.${c.table} SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')}, active = $${keys.length + 3} WHERE id = $1 AND organization_id = $2 RETURNING id`,
      [id, s.organization.id, ...keys.map((k) => v[k]), b.active !== false]);
    if (!r.rowCount) fail(404, `${c.label} tidak ditemukan.`);
    return { data: { id } };
  }
  const r = await pool.query(`INSERT INTO hr.${c.table}(organization_id, ${keys.join(', ')}) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`, [s.organization.id, ...keys.map((k) => v[k])]);
  await audit(null, s, { action: 'CREATE', resourceType: `hr.${c.table}`, resourceId: r.rows[0].id, summary: `Created ${c.label.toLowerCase()} ${v.name}`, moduleKey: M });
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}

// ------------------------------------------------------------- employees
const EMP_SELECT = `SELECT e.*, d.name AS department_name, p.name AS position_name, m.full_name AS manager_name, u.email AS user_email
                      FROM hr.employees e LEFT JOIN hr.departments d ON d.id = e.department_id LEFT JOIN hr.positions p ON p.id = e.position_id
                      LEFT JOIN hr.employees m ON m.id = e.manager_id LEFT JOIN core.users u ON u.id = e.user_id`;
function redact(s, e) {
  if (isHrOfficer(s) || e.user_id === s.user.id) return { ...e, personal_visible: true };
  const out = { ...e, personal_visible: false };
  for (const k of PERSONAL) delete out[k];
  return out;
}

async function listEmployees(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url, { maxLimit: 500 });
  const values = [s.organization.id];
  const where = ['e.organization_id = $1'];
  const status = url.searchParams.get('status') || 'active';
  if (status !== 'all') { values.push(oneOf(status, ['active', 'resigned', 'terminated'], 'Status')); where.push(`e.status = $${values.length}`); }
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) { values.push(q); where.push(`(e.full_name ILIKE '%' || $${values.length} || '%' OR e.employee_number ILIKE '%' || $${values.length} || '%' OR e.work_email ILIKE '%' || $${values.length} || '%')`); }
  const dep = url.searchParams.get('department_id'); if (dep) { values.push(requireUuid(dep, 'Departemen')); where.push(`e.department_id = $${values.length}`); }
  const type = url.searchParams.get('employment_type'); if (type) { values.push(oneOf(type, ['permanent', 'contract', 'probation', 'intern', 'freelance'], 'Tipe')); where.push(`e.employment_type = $${values.length}`); }
  if (url.searchParams.get('contract_ending') === '1') where.push(`e.status = 'active' AND e.contract_end_date IS NOT NULL AND e.contract_end_date <= CURRENT_DATE + 45`);
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM hr.employees e WHERE ${w}`, values),
    pool.query(`${EMP_SELECT} WHERE ${w} ORDER BY lower(e.full_name) LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows.map((e) => redact(s, e)), pagination: pagination(page, limit, count.rows[0].total) };
}

async function getEmployee(req, url, { id }) {
  requireUuid(id, 'Karyawan');
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(`${EMP_SELECT} WHERE e.id = $1 AND e.organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Karyawan tidak ditemukan.');
  const e = rows[0];
  const [reports, balances] = await Promise.all([
    pool.query(`SELECT id, full_name, employee_number FROM hr.employees WHERE manager_id = $1 AND status = 'active' ORDER BY lower(full_name)`, [id]),
    isHrOfficer(s) || e.user_id === s.user.id || await canApproveFor(pool, s, e) ? leaveBalances(pool, s.organization.id, id, Number(today().slice(0, 4))) : null,
  ]);
  return { data: { ...redact(s, e), direct_reports: reports.rows, balances, events: isHrOfficer(s) ? await events(s.organization.id, 'employee', id) : [], can_manage: can(s, M, 'update') } };
}

async function employeeInput(db, s, b, id) {
  const org = s.organization.id;
  const ref = async (table, value, label) => {
    if (!value) return null;
    requireUuid(value, label);
    const r = await db.query(`SELECT 1 FROM hr.${table} WHERE id = $1 AND organization_id = $2`, [value, org]);
    if (!r.rowCount) fail(422, `${label} tidak ditemukan.`);
    return value;
  };
  const email = (v, label) => { const x = text(v, { label, max: 254 }).toLowerCase(); if (x && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x)) fail(422, `Format ${label.toLowerCase()} tidak valid.`); return x; };
  const v = {
    employee_number: text(b.employee_number, { label: 'Nomor induk', max: 30, required: true }).toUpperCase(),
    full_name: text(b.full_name, { label: 'Nama lengkap', max: 160, required: true }),
    work_email: email(b.work_email, 'Email kantor'), work_phone: text(b.work_phone, { label: 'Telepon kantor', max: 40 }),
    department_id: await ref('departments', b.department_id, 'Departemen'), position_id: await ref('positions', b.position_id, 'Jabatan'),
    manager_id: await ref('employees', b.manager_id, 'Atasan'),
    employment_type: oneOf(b.employment_type || 'permanent', ['permanent', 'contract', 'probation', 'intern', 'freelance'], 'Tipe karyawan'),
    hire_date: dateValue(b.hire_date, { label: 'Tanggal masuk' }) || today(),
    contract_end_date: dateValue(b.contract_end_date, { label: 'Akhir kontrak' }),
  };
  if (id && v.manager_id === id) fail(422, 'Karyawan tidak dapat menjadi atasan dirinya sendiri.');
  if (id && v.manager_id) {
    // Prevent reporting cycles.
    const cycle = await db.query(`WITH RECURSIVE up AS (SELECT id, manager_id FROM hr.employees WHERE id = $1 UNION ALL SELECT e.id, e.manager_id FROM hr.employees e JOIN up ON e.id = up.manager_id) SELECT 1 FROM up WHERE id = $2 LIMIT 1`, [v.manager_id, id]);
    if (cycle.rowCount) fail(422, 'Atasan yang dipilih berada di bawah karyawan ini (struktur melingkar).');
  }
  if (['contract', 'probation', 'intern'].includes(v.employment_type) && !v.contract_end_date) fail(422, 'Isi tanggal akhir kontrak untuk karyawan kontrak/probation/magang.');
  if (b.user_id) {
    requireUuid(b.user_id, 'User');
    const u = await db.query(`SELECT 1 FROM core.memberships WHERE user_id = $1 AND organization_id = $2 AND status = 'active'`, [b.user_id, org]);
    if (!u.rowCount) fail(422, 'User ORVA yang dipilih bukan anggota organisasi ini.');
    v.user_id = b.user_id;
  } else v.user_id = null;
  if (isHrOfficer(s)) {
    Object.assign(v, {
      birth_date: dateValue(b.birth_date, { label: 'Tanggal lahir' }), gender: b.gender ? oneOf(b.gender, ['male', 'female'], 'Jenis kelamin') : null,
      national_id: text(b.national_id, { label: 'NIK', max: 40 }), tax_id: text(b.tax_id, { label: 'NPWP', max: 40 }),
      personal_email: email(b.personal_email, 'Email pribadi'), personal_phone: text(b.personal_phone, { label: 'Telepon pribadi', max: 40 }),
      address: text(b.address, { label: 'Alamat', max: 1000 }), bank_account: text(b.bank_account, { label: 'Rekening', max: 200 }),
      emergency_contact: text(b.emergency_contact, { label: 'Kontak darurat', max: 300 }), notes: text(b.notes, { label: 'Catatan HR', max: 5000 }),
    });
  }
  return v;
}

async function saveEmployee(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const v = await employeeInput(client, s, b, id);
    const dup = await client.query(`SELECT 1 FROM hr.employees WHERE organization_id = $1 AND employee_number = $2 AND id <> $3`, [s.organization.id, v.employee_number, id || '00000000-0000-0000-0000-000000000000']);
    if (dup.rowCount) fail(409, `Nomor induk ${v.employee_number} sudah digunakan.`);
    if (v.user_id) {
      const linked = await client.query(`SELECT full_name FROM hr.employees WHERE organization_id = $1 AND user_id = $2 AND id <> $3`, [s.organization.id, v.user_id, id || '00000000-0000-0000-0000-000000000000']);
      if (linked.rowCount) fail(409, `User tersebut sudah terhubung ke karyawan ${linked.rows[0].full_name}.`);
    }
    const keys = Object.keys(v);
    let empId = id;
    if (id) {
      requireUuid(id, 'Karyawan');
      const r = await client.query(`UPDATE hr.employees SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')}, updated_at = now() WHERE id = $1 AND organization_id = $2 RETURNING id`, [id, s.organization.id, ...keys.map((k) => v[k])]);
      if (!r.rowCount) fail(404, 'Karyawan tidak ditemukan.');
      await logEvent(client, s, 'employee', id, 'updated', 'Data karyawan diperbarui');
    } else {
      const r = await client.query(`INSERT INTO hr.employees(organization_id, ${keys.join(', ')}, created_by) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}, $${keys.length + 2}) RETURNING id`, [s.organization.id, ...keys.map((k) => v[k]), s.user.id]);
      empId = r.rows[0].id;
      await logEvent(client, s, 'employee', empId, 'created', `Karyawan ${v.full_name} ditambahkan`);
      // Annual allocations for the current year (pro-rated by hire month).
      await ensureDefaults(client, s.organization.id);
      await allocateYear(client, s, Number(today().slice(0, 4)), empId);
    }
    await audit(client, s, { action: id ? 'UPDATE' : 'CREATE', resourceType: 'hr.employee', resourceId: empId, summary: `${id ? 'Updated' : 'Created'} employee ${v.employee_number}`, moduleKey: M });
    return id ? { data: { id } } : { status: 201, body: { data: { id: empId } } };
  });
}

async function offboard(req, url, { id }) {
  requireUuid(id, 'Karyawan');
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  const status = oneOf(b.status, ['resigned', 'terminated', 'active'], 'Status');
  return tx(async (client) => {
    const cur = (await client.query(`SELECT * FROM hr.employees WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [id, s.organization.id])).rows[0];
    if (!cur) fail(404, 'Karyawan tidak ditemukan.');
    if (status === 'active') {
      await client.query(`UPDATE hr.employees SET status = 'active', exit_date = NULL, exit_reason = '', updated_at = now() WHERE id = $1`, [id]);
      await logEvent(client, s, 'employee', id, 'reactivated', 'Karyawan diaktifkan kembali');
      return { data: { id } };
    }
    const exitDate = dateValue(b.exit_date, { label: 'Tanggal keluar', required: true });
    const reason = text(b.reason, { label: 'Alasan', max: 500, required: true });
    await client.query(`UPDATE hr.employees SET status = $2, exit_date = $3, exit_reason = $4, updated_at = now() WHERE id = $1`, [id, status, exitDate, reason]);
    // Direct reports move up to the leaving employee's manager.
    await client.query(`UPDATE hr.employees SET manager_id = $2 WHERE manager_id = $1`, [id, cur.manager_id]);
    await client.query(`UPDATE hr.leave_requests SET status = 'cancelled', status_reason = 'Karyawan keluar', updated_at = now() WHERE employee_id = $1 AND status = 'submitted'`, [id]);
    await logEvent(client, s, 'employee', id, 'offboarded', `${status === 'resigned' ? 'Mengundurkan diri' : 'Diberhentikan'} per ${exitDate}: ${reason}`);
    await audit(client, s, { action: 'OFFBOARD', resourceType: 'hr.employee', resourceId: id, summary: `${cur.employee_number} ${status} per ${exitDate}`, moduleKey: M });
    return { data: { id } };
  });
}

async function orgChart(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(
    `SELECT e.id, e.full_name, e.employee_number, e.manager_id, p.name AS position_name, d.name AS department_name FROM hr.employees e
       LEFT JOIN hr.positions p ON p.id = e.position_id LEFT JOIN hr.departments d ON d.id = e.department_id
      WHERE e.organization_id = $1 AND e.status = 'active' ORDER BY lower(e.full_name)`, [s.organization.id]);
  return { data: rows };
}

// -------------------------------------------------------------- leave
async function workingDays(db, orgId, from, to) {
  const { rows } = await db.query(
    `SELECT count(*) AS n FROM generate_series($2::date, $3::date, interval '1 day') d
      WHERE EXTRACT(ISODOW FROM d) < 6 AND NOT EXISTS (SELECT 1 FROM hr.holidays h WHERE h.organization_id = $1 AND h.holiday_date = d::date)`, [orgId, from, to]);
  return Number(rows[0].n);
}

async function leaveBalances(db, orgId, employeeId, year) {
  const { rows } = await db.query(
    `SELECT t.id AS leave_type_id, t.code, t.name, t.requires_allocation, t.paid, COALESCE(a.days, 0) AS allocated,
            COALESCE((SELECT sum(r.days) FROM hr.leave_requests r WHERE r.employee_id = $2 AND r.leave_type_id = t.id AND r.status = 'approved' AND EXTRACT(YEAR FROM r.date_from) = $3), 0) AS taken,
            COALESCE((SELECT sum(r.days) FROM hr.leave_requests r WHERE r.employee_id = $2 AND r.leave_type_id = t.id AND r.status = 'submitted' AND EXTRACT(YEAR FROM r.date_from) = $3), 0) AS pending
       FROM hr.leave_types t LEFT JOIN hr.leave_allocations a ON a.leave_type_id = t.id AND a.employee_id = $2 AND a.year = $3
      WHERE t.organization_id = $1 AND t.active ORDER BY t.requires_allocation DESC, t.name`, [orgId, employeeId, year]);
  return rows.map((r) => ({ ...r, allocated: Number(r.allocated), taken: Number(r.taken), pending: Number(r.pending), remaining: r.requires_allocation ? round2(Number(r.allocated) - Number(r.taken) - Number(r.pending)) : null }));
}

/** Allocate the yearly quota of every allocation-based leave type (pro-rated for new hires). */
async function allocateYear(db, s, year, onlyEmployee = null) {
  const types = (await db.query(`SELECT id, days_per_year FROM hr.leave_types WHERE organization_id = $1 AND active AND requires_allocation AND days_per_year > 0`, [s.organization.id])).rows;
  const emps = (await db.query(`SELECT id, hire_date FROM hr.employees WHERE organization_id = $1 AND status = 'active' ${onlyEmployee ? 'AND id = $2' : ''}`, onlyEmployee ? [s.organization.id, onlyEmployee] : [s.organization.id])).rows;
  let n = 0;
  for (const e of emps) {
    const hired = new Date(e.hire_date + 'T00:00:00Z');
    const months = hired.getUTCFullYear() < year ? 12 : hired.getUTCFullYear() > year ? 0 : 12 - hired.getUTCMonth();
    if (!months) continue;
    for (const t of types) {
      const days = Math.floor((Number(t.days_per_year) * months) / 12);
      const r = await db.query(`INSERT INTO hr.leave_allocations(organization_id, employee_id, leave_type_id, year, days, updated_by) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id`,
        [s.organization.id, e.id, t.id, year, days, s.user.id]);
      n += r.rowCount;
    }
  }
  return n;
}

async function listLeaveTypes(req) {
  const s = await requireHrAccess(req);
  await ensureDefaults(pool, s.organization.id);
  const { rows } = await pool.query(`SELECT * FROM hr.leave_types WHERE organization_id = $1 ORDER BY requires_allocation DESC, name`, [s.organization.id]);
  return { data: rows };
}
async function saveLeaveType(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req);
  const v = [text(b.code, { label: 'Kode', max: 20, required: true }).toUpperCase(), text(b.name, { label: 'Nama', max: 120, required: true }), decimal(b.days_per_year, { label: 'Hari per tahun', min: 0, max: 366 }), b.requires_allocation === true, b.paid !== false, b.active !== false];
  if (id) {
    const r = await pool.query(`UPDATE hr.leave_types SET code = $3, name = $4, days_per_year = $5, requires_allocation = $6, paid = $7, active = $8 WHERE id = $1 AND organization_id = $2 RETURNING id`, [requireUuid(id, 'Jenis cuti'), s.organization.id, ...v]);
    if (!r.rowCount) fail(404, 'Jenis cuti tidak ditemukan.');
    return { data: { id } };
  }
  const r = await pool.query(`INSERT INTO hr.leave_types(organization_id, code, name, days_per_year, requires_allocation, paid, active) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [s.organization.id, ...v]);
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}
async function allocate(req) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  const year = Number(b.year) || Number(today().slice(0, 4));
  if (year < 2000 || year > 2100) fail(422, 'Tahun tidak valid.');
  return tx(async (client) => {
    await ensureDefaults(client, s.organization.id);
    if (b.employee_id) {
      // Manual adjustment of one allocation.
      requireUuid(b.employee_id, 'Karyawan'); requireUuid(b.leave_type_id, 'Jenis cuti');
      const days = decimal(b.days, { label: 'Jumlah hari', min: 0, max: 366, required: true });
      await client.query(`INSERT INTO hr.leave_allocations(organization_id, employee_id, leave_type_id, year, days, updated_by)
                          SELECT $1, e.id, t.id, $4, $5, $6 FROM hr.employees e, hr.leave_types t WHERE e.id = $2 AND t.id = $3 AND e.organization_id = $1 AND t.organization_id = $1
                          ON CONFLICT (employee_id, leave_type_id, year) DO UPDATE SET days = EXCLUDED.days, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [s.organization.id, b.employee_id, b.leave_type_id, year, days, s.user.id]);
      await logEvent(client, s, 'employee', b.employee_id, 'allocation', `Jatah cuti ${year} diatur ${days} hari`);
      return { data: { count: 1 } };
    }
    const n = await allocateYear(client, s, year);
    await audit(client, s, { action: 'ALLOCATE', resourceType: 'hr.leave_allocation', summary: `Allocated ${year} leave (${n} new allocations)`, moduleKey: M });
    return { data: { count: n } };
  });
}

async function listHolidays(req, url) {
  const s = await requireHrAccess(req);
  const year = Number(url.searchParams.get('year')) || Number(today().slice(0, 4));
  const { rows } = await pool.query(`SELECT * FROM hr.holidays WHERE organization_id = $1 AND EXTRACT(YEAR FROM holiday_date) = $2 ORDER BY holiday_date`, [s.organization.id, year]);
  return { data: rows };
}
async function saveHoliday(req) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  const r = await pool.query(`INSERT INTO hr.holidays(organization_id, holiday_date, name) VALUES ($1,$2,$3) ON CONFLICT (organization_id, holiday_date) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [s.organization.id, dateValue(b.holiday_date, { label: 'Tanggal', required: true }), text(b.name, { label: 'Nama hari libur', max: 160, required: true })]);
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}
async function deleteHoliday(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  await pool.query(`DELETE FROM hr.holidays WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Hari libur'), s.organization.id]);
  return { ok: true };
}

const LEAVE_SELECT = `SELECT r.*, e.full_name AS employee_name, e.employee_number, e.manager_id, e.user_id AS employee_user_id, t.name AS leave_type_name, t.code AS leave_type_code, a.full_name AS approved_by_name
                        FROM hr.leave_requests r JOIN hr.employees e ON e.id = r.employee_id JOIN hr.leave_types t ON t.id = r.leave_type_id LEFT JOIN core.users a ON a.id = r.approved_by`;

async function listLeave(req, url) {
  const s = await requireHrAccess(req);
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id];
  const where = ['r.organization_id = $1'];
  const scope = url.searchParams.get('scope') || (isHrOfficer(s) ? 'all' : 'mine');
  const me = await myEmployee(pool, s);
  if (scope === 'mine') { if (!me) return { data: [], pagination: pagination(page, limit, 0) }; values.push(me.id); where.push(`r.employee_id = $${values.length}`); }
  else if (scope === 'team') { if (!me) return { data: [], pagination: pagination(page, limit, 0) }; values.push(me.id); where.push(`e.manager_id = $${values.length}`); }
  else if (!isHrOfficer(s)) fail(403, 'Hanya HR yang dapat melihat semua pengajuan cuti.');
  const status = url.searchParams.get('status'); if (status) { values.push(oneOf(status, ['submitted', 'approved', 'rejected', 'cancelled'], 'Status')); where.push(`r.status = $${values.length}`); }
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80); if (q) { values.push(q); where.push(`(e.full_name ILIKE '%' || $${values.length} || '%' OR r.number ILIKE '%' || $${values.length} || '%')`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM hr.leave_requests r JOIN hr.employees e ON e.id = r.employee_id WHERE ${w}`, values),
    pool.query(`${LEAVE_SELECT} WHERE ${w} ORDER BY r.date_from DESC, r.created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

async function createLeave(req) {
  const s = await requireHrAccess(req);
  const b = await readJson(req);
  return tx(async (client) => {
    await ensureDefaults(client, s.organization.id);
    let emp;
    if (b.employee_id && isHrOfficer(s)) emp = (await client.query(`SELECT * FROM hr.employees WHERE id = $1 AND organization_id = $2 AND status = 'active'`, [requireUuid(b.employee_id, 'Karyawan'), s.organization.id])).rows[0];
    else emp = await myEmployee(client, s);
    if (!emp) fail(409, 'Akun Anda belum terhubung ke data karyawan aktif. Hubungi HR.');
    const type = (await client.query(`SELECT * FROM hr.leave_types WHERE id = $1 AND organization_id = $2 AND active`, [requireUuid(b.leave_type_id, 'Jenis cuti'), s.organization.id])).rows[0];
    if (!type) fail(422, 'Jenis cuti tidak ditemukan.');
    const from = dateValue(b.date_from, { label: 'Tanggal mulai', required: true });
    const to = dateValue(b.date_to, { label: 'Tanggal selesai', required: true });
    if (to < from) fail(422, 'Tanggal selesai tidak boleh sebelum tanggal mulai.');
    if (from.slice(0, 4) !== to.slice(0, 4)) fail(422, 'Pisahkan pengajuan cuti yang melewati pergantian tahun.');
    const days = await workingDays(client, s.organization.id, from, to);
    if (!days) fail(422, 'Rentang tanggal tidak berisi hari kerja.');
    const overlap = await client.query(`SELECT number FROM hr.leave_requests WHERE employee_id = $1 AND status IN ('submitted','approved') AND daterange(date_from, date_to, '[]') && daterange($2::date, $3::date, '[]') LIMIT 1`, [emp.id, from, to]);
    if (overlap.rowCount) fail(409, `Tanggal bertabrakan dengan pengajuan ${overlap.rows[0].number}.`);
    if (type.requires_allocation) {
      const bal = (await leaveBalances(client, s.organization.id, emp.id, Number(from.slice(0, 4)))).find((x) => x.leave_type_id === type.id);
      if (!bal || bal.remaining < days) fail(422, `Sisa ${type.name} tidak cukup: tersisa ${bal ? bal.remaining : 0} hari, diajukan ${days} hari kerja.`);
    }
    const number = await nextNumber(client, s.organization.id, 'hr.leave', { prefix: 'LV' });
    const { rows } = await client.query(
      `INSERT INTO hr.leave_requests(organization_id, number, employee_id, leave_type_id, date_from, date_to, days, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [s.organization.id, number, emp.id, type.id, from, to, days, text(b.reason, { label: 'Alasan', max: 1000 }), s.user.id]);
    await logEvent(client, s, 'leave', rows[0].id, 'submitted', `${type.name} ${days} hari kerja diajukan`);
    // Notify the manager (or HR officers when there is no manager).
    const mgr = emp.manager_id ? (await client.query(`SELECT user_id FROM hr.employees WHERE id = $1`, [emp.manager_id])).rows[0]?.user_id : null;
    if (mgr) await notify(client, s, mgr, `Pengajuan cuti ${emp.full_name}`, `${type.name} · ${from} s.d. ${to} (${days} hari)`, '/hr/leave?scope=team');
    else await client.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link)
                             SELECT $1, m.user_id, 'hr', $2, $3, '/hr/leave?scope=all' FROM core.memberships m WHERE m.organization_id = $1 AND m.status = 'active' AND m.role IN ('admin','owner','platform_owner') AND m.user_id <> $4`,
    [s.organization.id, `Pengajuan cuti ${emp.full_name}`, `${type.name} · ${from} s.d. ${to} (${days} hari)`, s.user.id]);
    return { status: 201, body: { data: { id: rows[0].id, number, days } } };
  });
}

async function leaveAction(req, url, { id, action }) {
  const s = await requireHrAccess(req);
  const b = await readJson(req);
  return tx(async (client) => {
    const r = (await client.query(`${LEAVE_SELECT} WHERE r.id = $1 AND r.organization_id = $2 FOR UPDATE OF r`, [requireUuid(id, 'Pengajuan'), s.organization.id])).rows[0];
    if (!r) fail(404, 'Pengajuan cuti tidak ditemukan.');
    const emp = { id: r.employee_id, manager_id: r.manager_id };
    if (action === 'cancel') {
      if (r.employee_user_id !== s.user.id && !isHrOfficer(s)) fail(403, 'Hanya karyawan bersangkutan atau HR yang dapat membatalkan.');
      if (!['submitted', 'approved'].includes(r.status)) fail(409, 'Pengajuan ini tidak dapat dibatalkan.');
      if (r.status === 'approved' && r.date_from <= today() && !isHrOfficer(s)) fail(409, 'Cuti yang sudah berjalan hanya dapat dibatalkan oleh HR.');
      await client.query(`UPDATE hr.leave_requests SET status = 'cancelled', status_reason = $2, updated_at = now() WHERE id = $1`, [id, text(b.reason, { label: 'Alasan', max: 500 })]);
      await logEvent(client, s, 'leave', id, 'cancelled', 'Pengajuan dibatalkan');
      return { data: { id } };
    }
    if (!['approve', 'reject'].includes(action)) fail(404, 'Aksi tidak dikenal.');
    if (r.status !== 'submitted') fail(409, 'Pengajuan tidak sedang menunggu persetujuan.');
    if (r.employee_user_id === s.user.id && !s.isOrgAdmin) fail(403, 'Anda tidak dapat menyetujui pengajuan Anda sendiri.');
    if (!(await canApproveFor(client, s, emp))) fail(403, 'Hanya atasan langsung atau HR yang dapat memproses pengajuan ini.');
    if (action === 'approve') {
      await client.query(`UPDATE hr.leave_requests SET status = 'approved', approved_by = $2, approved_at = now(), updated_at = now() WHERE id = $1`, [id, s.user.id]);
      await logEvent(client, s, 'leave', id, 'approved', 'Pengajuan disetujui');
      await notify(client, s, r.employee_user_id, `${r.number} disetujui`, `${r.leave_type_name} ${r.date_from} s.d. ${r.date_to}`, '/hr/me');
    } else {
      const reason = text(b.reason, { label: 'Alasan', max: 500, required: true });
      await client.query(`UPDATE hr.leave_requests SET status = 'rejected', status_reason = $2, approved_by = $3, approved_at = now(), updated_at = now() WHERE id = $1`, [id, reason, s.user.id]);
      await logEvent(client, s, 'leave', id, 'rejected', `Ditolak: ${reason}`);
      await notify(client, s, r.employee_user_id, `${r.number} ditolak`, reason, '/hr/me');
    }
    return { data: { id } };
  });
}

async function leaveCalendar(req, url) {
  const s = await requirePermission(req, M, 'read');
  const month = url.searchParams.get('month') || today().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) fail(422, 'Bulan tidak valid.');
  const start = `${month}-01`;
  const { rows } = await pool.query(
    `SELECT r.id, r.date_from, r.date_to, r.status, e.full_name AS employee_name, t.name AS leave_type_name FROM hr.leave_requests r JOIN hr.employees e ON e.id = r.employee_id JOIN hr.leave_types t ON t.id = r.leave_type_id
      WHERE r.organization_id = $1 AND r.status IN ('approved','submitted') AND daterange(r.date_from, r.date_to, '[]') && daterange($2::date, ($2::date + interval '1 month')::date, '[)')
      ORDER BY r.date_from`, [s.organization.id, start]);
  const holidays = await pool.query(`SELECT holiday_date, name FROM hr.holidays WHERE organization_id = $1 AND holiday_date >= $2 AND holiday_date < ($2::date + interval '1 month')`, [s.organization.id, start]);
  return { data: { month, leaves: rows, holidays: holidays.rows } };
}

// ------------------------------------------------------------ attendance
async function checkInOut(req, url, { action }) {
  const s = await requireHrAccess(req);
  const me = await myEmployee(pool, s);
  if (!me) fail(409, 'Akun Anda belum terhubung ke data karyawan aktif.');
  const d = today();
  const cur = (await pool.query(`SELECT * FROM hr.attendance WHERE employee_id = $1 AND work_date = $2`, [me.id, d])).rows[0];
  if (action === 'check-in') {
    if (cur?.check_in) fail(409, 'Anda sudah check-in hari ini.');
    await pool.query(`INSERT INTO hr.attendance(organization_id, employee_id, work_date, check_in, source, updated_by) VALUES ($1,$2,$3,now(),'self',$4)
                      ON CONFLICT (employee_id, work_date) DO UPDATE SET check_in = now(), updated_at = now()`, [s.organization.id, me.id, d, s.user.id]);
  } else if (action === 'check-out') {
    if (!cur?.check_in) fail(409, 'Check-in terlebih dahulu.');
    await pool.query(`UPDATE hr.attendance SET check_out = now(), updated_at = now(), updated_by = $2 WHERE id = $1`, [cur.id, s.user.id]);
  } else fail(404, 'Aksi tidak dikenal.');
  return { data: (await pool.query(`SELECT * FROM hr.attendance WHERE employee_id = $1 AND work_date = $2`, [me.id, d])).rows[0] };
}

async function listAttendance(req, url) {
  const s = await requireHrAccess(req);
  const from = dateValue(url.searchParams.get('date_from'), { label: 'Dari' }) || `${today().slice(0, 7)}-01`;
  const to = dateValue(url.searchParams.get('date_to'), { label: 'Sampai' }) || today();
  const values = [s.organization.id, from, to];
  let filter = '';
  const me = await myEmployee(pool, s);
  if (!can(s, M, 'update') && !isHrOfficer(s)) { if (!me) return { data: [] }; values.push(me.id); filter = `AND a.employee_id = $${values.length}`; }
  else if (url.searchParams.get('employee_id')) { values.push(requireUuid(url.searchParams.get('employee_id'), 'Karyawan')); filter = `AND a.employee_id = $${values.length}`; }
  const { rows } = await pool.query(
    `SELECT a.*, e.full_name AS employee_name, e.employee_number, EXTRACT(EPOCH FROM (a.check_out - a.check_in)) / 3600 AS hours
       FROM hr.attendance a JOIN hr.employees e ON e.id = a.employee_id WHERE a.organization_id = $1 AND a.work_date BETWEEN $2 AND $3 ${filter}
      ORDER BY a.work_date DESC, lower(e.full_name) LIMIT 2000`, values);
  return { data: rows.map((r) => ({ ...r, hours: r.hours === null ? null : Math.round(Number(r.hours) * 100) / 100 })) };
}

async function saveAttendance(req) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  const emp = (await pool.query(`SELECT id FROM hr.employees WHERE id = $1 AND organization_id = $2`, [requireUuid(b.employee_id, 'Karyawan'), s.organization.id])).rows[0];
  if (!emp) fail(422, 'Karyawan tidak ditemukan.');
  const date = dateValue(b.work_date, { label: 'Tanggal', required: true });
  const time = (v, label) => { if (!v) return null; if (!/^\d{2}:\d{2}$/.test(v)) fail(422, `${label} harus HH:MM.`); return `${date}T${v}:00+07:00`; };
  const cin = time(b.check_in, 'Jam masuk'); const cout = time(b.check_out, 'Jam pulang');
  if (cin && cout && cout < cin) fail(422, 'Jam pulang sebelum jam masuk.');
  await pool.query(`INSERT INTO hr.attendance(organization_id, employee_id, work_date, check_in, check_out, source, notes, updated_by) VALUES ($1,$2,$3,$4,$5,'manual',$6,$7)
                    ON CONFLICT (employee_id, work_date) DO UPDATE SET check_in = EXCLUDED.check_in, check_out = EXCLUDED.check_out, source = 'manual', notes = EXCLUDED.notes, updated_by = EXCLUDED.updated_by, updated_at = now()`,
  [s.organization.id, emp.id, date, cin, cout, text(b.notes, { label: 'Catatan', max: 500 }), s.user.id]);
  await audit(null, s, { action: 'UPDATE', resourceType: 'hr.attendance', resourceId: emp.id, summary: `Attendance corrected for ${date}`, moduleKey: M });
  return { ok: true };
}

// --------------------------------------------------------- expense claims
const CLAIM_SELECT = `SELECT c.*, e.full_name AS employee_name, e.employee_number, e.manager_id, e.user_id AS employee_user_id, a.full_name AS approved_by_name
                        FROM hr.expense_claims c JOIN hr.employees e ON e.id = c.employee_id LEFT JOIN core.users a ON a.id = c.approved_by`;

async function listClaims(req, url) {
  const s = await requireHrAccess(req);
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id];
  const where = ['c.organization_id = $1'];
  const scope = url.searchParams.get('scope') || (isHrOfficer(s) ? 'all' : 'mine');
  const me = await myEmployee(pool, s);
  if (scope === 'mine') { if (!me) return { data: [], pagination: pagination(page, limit, 0) }; values.push(me.id); where.push(`c.employee_id = $${values.length}`); }
  else if (scope === 'team') { if (!me) return { data: [], pagination: pagination(page, limit, 0) }; values.push(me.id); where.push(`e.manager_id = $${values.length}`); }
  else if (!isHrOfficer(s)) fail(403, 'Hanya HR yang dapat melihat semua klaim.');
  const status = url.searchParams.get('status'); if (status) { values.push(oneOf(status, ['draft', 'submitted', 'approved', 'rejected', 'paid', 'cancelled'], 'Status')); where.push(`c.status = $${values.length}`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM hr.expense_claims c JOIN hr.employees e ON e.id = c.employee_id WHERE ${w}`, values),
    pool.query(`${CLAIM_SELECT} WHERE ${w} ORDER BY c.created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

async function getClaim(req, url, { id }) {
  const s = await requireHrAccess(req);
  const c = (await pool.query(`${CLAIM_SELECT} WHERE c.id = $1 AND c.organization_id = $2`, [requireUuid(id, 'Klaim'), s.organization.id])).rows[0];
  if (!c) fail(404, 'Klaim tidak ditemukan.');
  if (c.employee_user_id !== s.user.id && !isHrOfficer(s) && !(await canApproveFor(pool, s, { manager_id: c.manager_id }))) fail(404, 'Klaim tidak ditemukan.');
  const lines = (await pool.query(`SELECT * FROM hr.expense_lines WHERE claim_id = $1 ORDER BY sequence`, [id])).rows;
  return { data: { ...c, lines, events: await events(s.organization.id, 'expense', id), can_approve: c.employee_user_id !== s.user.id && await canApproveFor(pool, s, { manager_id: c.manager_id }), can_pay: isHrOfficer(s) } };
}

async function claimLines(raw) {
  if (!Array.isArray(raw) || !raw.length) fail(422, 'Isi minimal satu rincian biaya.');
  if (raw.length > 100) fail(422, 'Maksimal 100 rincian.');
  return raw.map((l, i) => ({
    expense_date: dateValue(l.expense_date, { label: `Tanggal rincian ${i + 1}`, required: true }),
    category: oneOf(l.category || 'other', Object.keys(CATEGORIES), `Kategori rincian ${i + 1}`),
    description: text(l.description, { label: `Keterangan rincian ${i + 1}`, max: 500, required: true }),
    amount: decimal(l.amount, { label: `Jumlah rincian ${i + 1}`, min: 1, max: 1e12, required: true, places: 2 }),
  }));
}
async function writeClaimLines(db, id, lines) {
  await db.query(`DELETE FROM hr.expense_lines WHERE claim_id = $1`, [id]);
  let seq = 10;
  for (const l of lines) { await db.query(`INSERT INTO hr.expense_lines(claim_id, sequence, expense_date, category, description, amount) VALUES ($1,$2,$3,$4,$5,$6)`, [id, seq, l.expense_date, l.category, l.description, l.amount]); seq += 10; }
  return round2(lines.reduce((a, l) => a + l.amount, 0));
}

async function saveClaim(req, url, { id }) {
  const s = await requireHrAccess(req);
  const b = await readJson(req);
  return tx(async (client) => {
    const lines = await claimLines(b.lines);
    const title = text(b.title, { label: 'Judul klaim', max: 200, required: true });
    if (id) {
      const c = (await client.query(`${CLAIM_SELECT} WHERE c.id = $1 AND c.organization_id = $2 FOR UPDATE OF c`, [requireUuid(id, 'Klaim'), s.organization.id])).rows[0];
      if (!c) fail(404, 'Klaim tidak ditemukan.');
      if (c.employee_user_id !== s.user.id && !isHrOfficer(s)) fail(403, 'Hanya pemilik klaim yang dapat mengubahnya.');
      if (c.status !== 'draft') fail(409, 'Hanya klaim draft yang dapat diubah.');
      const total = await writeClaimLines(client, id, lines);
      await client.query(`UPDATE hr.expense_claims SET title = $2, total = $3, updated_at = now() WHERE id = $1`, [id, title, total]);
      return { data: { id } };
    }
    let me;
    if (b.employee_id && isHrOfficer(s)) {
      me = (await client.query(`SELECT id FROM hr.employees WHERE id = $1 AND organization_id = $2 AND status = 'active'`, [requireUuid(b.employee_id, 'Karyawan'), s.organization.id])).rows[0];
      if (!me) fail(404, 'Karyawan aktif tidak ditemukan.');
    } else {
      me = await myEmployee(client, s);
      if (!me) fail(409, 'Akun Anda belum terhubung ke data karyawan aktif. Hubungi HR.');
    }
    const number = await nextNumber(client, s.organization.id, 'hr.expense', { prefix: 'EXP' });
    const { rows } = await client.query(`INSERT INTO hr.expense_claims(organization_id, number, employee_id, title, currency, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [s.organization.id, number, me.id, title, await baseCurrency(s.organization.id, client), s.user.id]);
    const total = await writeClaimLines(client, rows[0].id, lines);
    await client.query(`UPDATE hr.expense_claims SET total = $2 WHERE id = $1`, [rows[0].id, total]);
    await logEvent(client, s, 'expense', rows[0].id, 'created', `Klaim ${number} dibuat`);
    return { status: 201, body: { data: { id: rows[0].id, number } } };
  });
}

async function claimAction(req, url, { id, action }) {
  const s = await requireHrAccess(req);
  const b = await readJson(req);
  return tx(async (client) => {
    const c = (await client.query(`${CLAIM_SELECT} WHERE c.id = $1 AND c.organization_id = $2 FOR UPDATE OF c`, [requireUuid(id, 'Klaim'), s.organization.id])).rows[0];
    if (!c) fail(404, 'Klaim tidak ditemukan.');
    const owner = c.employee_user_id === s.user.id;
    const link = `/hr/expenses/${id}`;
    const payload = { claim_id: id, number: c.number, title: c.title, employee_name: c.employee_name, total: Number(c.total), currency: c.currency, link };
    switch (action) {
      case 'submit':
        if (!owner && !isHrOfficer(s)) fail(403, 'Hanya pemilik klaim yang dapat mengajukan.');
        if (c.status !== 'draft') fail(409, 'Hanya klaim draft yang dapat diajukan.');
        await client.query(`UPDATE hr.expense_claims SET status = 'submitted', status_reason = '', updated_at = now() WHERE id = $1`, [id]);
        await logEvent(client, s, 'expense', id, 'submitted', 'Klaim diajukan');
        if (c.manager_id) await notify(client, s, (await client.query(`SELECT user_id FROM hr.employees WHERE id = $1`, [c.manager_id])).rows[0]?.user_id, `Klaim ${c.employee_name}`, `${c.title} · ${Number(c.total).toLocaleString('id-ID')}`, link);
        return { data: { id } };
      case 'approve':
      case 'reject': {
        if (c.status !== 'submitted') fail(409, 'Klaim tidak sedang menunggu persetujuan.');
        if (owner) fail(403, 'Anda tidak dapat menyetujui klaim Anda sendiri.');
        if (!(await canApproveFor(client, s, { manager_id: c.manager_id }))) fail(403, 'Hanya atasan langsung atau HR yang dapat memproses klaim ini.');
        if (action === 'reject') {
          const reason = text(b.reason, { label: 'Alasan', max: 500, required: true });
          await client.query(`UPDATE hr.expense_claims SET status = 'draft', status_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
          await logEvent(client, s, 'expense', id, 'rejected', `Dikembalikan: ${reason}`);
          await notify(client, s, c.employee_user_id, `${c.number} dikembalikan`, reason, link);
          return { data: { id } };
        }
        await client.query(`UPDATE hr.expense_claims SET status = 'approved', approved_by = $2, approved_at = now(), updated_at = now() WHERE id = $1`, [id, s.user.id]);
        await logEvent(client, s, 'expense', id, 'approved', 'Klaim disetujui');
        await notify(client, s, c.employee_user_id, `${c.number} disetujui`, c.title, link);
        await publish(client, s, 'hr.expense.approved', { ...payload, approved_date: today() });
        return { data: { id } };
      }
      case 'pay': {
        if (!isHrOfficer(s)) fail(403, 'Hanya HR / finance yang dapat mencatat pembayaran klaim.');
        if (c.status !== 'approved') fail(409, 'Hanya klaim yang disetujui yang dapat dibayar.');
        const method = oneOf(b.method || 'bank_transfer', ['bank_transfer', 'cash'], 'Metode');
        await client.query(`UPDATE hr.expense_claims SET status = 'paid', paid_at = now(), payment_method = $2, payment_reference = $3, updated_at = now() WHERE id = $1`, [id, method, text(b.reference, { label: 'Referensi', max: 120 })]);
        await logEvent(client, s, 'expense', id, 'paid', `Dibayar (${method === 'cash' ? 'tunai' : 'transfer'})`);
        await notify(client, s, c.employee_user_id, `${c.number} dibayar`, c.title, link);
        await publish(client, s, 'hr.expense.paid', { ...payload, method, paid_date: today() });
        await audit(client, s, { action: 'PAYMENT', resourceType: 'hr.expense', resourceId: id, summary: `Paid expense claim ${c.number}`, metadata: { total: Number(c.total) }, moduleKey: M });
        return { data: { id } };
      }
      case 'cancel':
        if (!owner && !isHrOfficer(s)) fail(403, 'Hanya pemilik klaim yang dapat membatalkan.');
        if (!['draft', 'submitted'].includes(c.status)) fail(409, 'Klaim yang sudah disetujui tidak dapat dibatalkan.');
        await client.query(`UPDATE hr.expense_claims SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
        await logEvent(client, s, 'expense', id, 'cancelled', 'Klaim dibatalkan');
        return { data: { id } };
      default: fail(404, 'Aksi tidak dikenal.');
    }
  });
}

// ----------------------------------------------------------- self-service
async function me(req) {
  const s = await requireHrAccess(req);
  await ensureDefaults(pool, s.organization.id);
  const emp = await myEmployee(pool, s);
  if (!emp) return { data: { employee: null, is_hr: isHrOfficer(s) } };
  const full = (await pool.query(`${EMP_SELECT} WHERE e.id = $1`, [emp.id])).rows[0];
  const [balances, todayAtt, team] = await Promise.all([
    leaveBalances(pool, s.organization.id, emp.id, Number(today().slice(0, 4))),
    pool.query(`SELECT * FROM hr.attendance WHERE employee_id = $1 AND work_date = $2`, [emp.id, today()]),
    pool.query(`SELECT (SELECT count(*) FROM hr.leave_requests r JOIN hr.employees e ON e.id = r.employee_id WHERE e.manager_id = $1 AND r.status = 'submitted') AS leave,
                       (SELECT count(*) FROM hr.expense_claims c JOIN hr.employees e ON e.id = c.employee_id WHERE e.manager_id = $1 AND c.status = 'submitted') AS claims,
                       (SELECT count(*) FROM hr.employees WHERE manager_id = $1 AND status = 'active') AS reports`, [emp.id]),
  ]);
  return { data: { employee: { ...full, personal_visible: true }, balances, today: todayAtt.rows[0] || null, team: team.rows[0], is_hr: isHrOfficer(s) } };
}

async function users(req) {
  const s = await requirePermission(req, M, 'update');
  const { rows } = await pool.query(
    `SELECT u.id, u.full_name, u.email, (SELECT full_name FROM hr.employees e WHERE e.organization_id = $1 AND e.user_id = u.id) AS linked_employee
       FROM core.users u JOIN core.memberships m ON m.user_id = u.id WHERE m.organization_id = $1 AND m.status = 'active' ORDER BY u.full_name`, [s.organization.id]);
  return { data: rows };
}

async function computeOverview(s) {
  const org = s.organization.id;
  const { rows } = await pool.query(
    `SELECT (SELECT count(*) FROM hr.employees WHERE organization_id = $1 AND status = 'active') AS headcount,
            (SELECT count(*) FROM hr.employees WHERE organization_id = $1 AND status = 'active' AND hire_date >= date_trunc('month', CURRENT_DATE)) AS joined_month,
            (SELECT count(*) FROM hr.employees WHERE organization_id = $1 AND status = 'active' AND contract_end_date IS NOT NULL AND contract_end_date <= CURRENT_DATE + 45) AS contracts_ending,
            (SELECT count(DISTINCT employee_id) FROM hr.leave_requests WHERE organization_id = $1 AND status = 'approved' AND CURRENT_DATE BETWEEN date_from AND date_to) AS on_leave_today,
            (SELECT count(*) FROM hr.leave_requests WHERE organization_id = $1 AND status = 'submitted') AS leave_pending,
            (SELECT count(*) FROM hr.expense_claims WHERE organization_id = $1 AND status = 'submitted') AS claims_pending,
            (SELECT count(*) FROM hr.expense_claims WHERE organization_id = $1 AND status = 'approved') AS claims_to_pay,
            (SELECT COALESCE(sum(total), 0) FROM hr.expense_claims WHERE organization_id = $1 AND status = 'approved') AS claims_to_pay_amount,
            (SELECT count(*) FROM hr.attendance WHERE organization_id = $1 AND work_date = CURRENT_DATE AND check_in IS NOT NULL) AS present_today`, [org]);
  const byDept = await pool.query(`SELECT COALESCE(d.name, 'Tanpa departemen') AS name, count(*) AS n FROM hr.employees e LEFT JOIN hr.departments d ON d.id = e.department_id
                                    WHERE e.organization_id = $1 AND e.status = 'active' GROUP BY 1 ORDER BY 2 DESC`, [org]);
  return { ...rows[0], by_department: byDept.rows, currency: await baseCurrency(org) };
}

async function overview(req) {
  const s = await requirePermission(req, M, 'read');
  return { data: await computeOverview(s) };
}

function csvCell(v) { if (v === null || v === undefined) return ''; let x = String(v); if (/^[=+\-@\t\r]/.test(x)) x = `'${x}`; return /[",\n\r]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; }
async function exportEmployees(req, url, params, res) {
  const s = await requirePermission(req, M, 'export');
  const { rows } = await pool.query(`${EMP_SELECT} WHERE e.organization_id = $1 ORDER BY e.employee_number`, [s.organization.id]);
  const cols = ['employee_number', 'full_name', 'work_email', 'work_phone', 'department_name', 'position_name', 'manager_name', 'employment_type', 'status', 'hire_date', 'contract_end_date', 'exit_date'];
  const lines = [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))];
  await audit(null, s, { action: 'EXPORT', resourceType: 'hr.employee', summary: `Exported ${rows.length} employees (work data only)`, moduleKey: M });
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `attachment; filename="orva-karyawan-${today()}.csv"` });
  res.end('﻿' + lines.join('\r\n'));
}

const match = createRouter('/api/hr', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM hr.employees LIMIT 1'); return { status: 'ok', module: 'hr' }; }],
  ['GET', '/me', me],
  ['POST', '/me/:action', checkInOut],
  ['GET', '/overview', overview],
  ['GET', '/users', users],
  ['GET', '/structure/:kind', listStructure],
  ['POST', '/structure/:kind', (req, url, p) => saveStructure(req, url, { kind: p.kind })],
  ['PUT', '/structure/:kind/:id', saveStructure],
  ['GET', '/employees', listEmployees],
  ['POST', '/employees', (req, url) => saveEmployee(req, url, {})],
  ['GET', '/employees/:id', getEmployee],
  ['PUT', '/employees/:id', saveEmployee],
  ['POST', '/employees/:id/status', offboard],
  ['GET', '/org-chart', orgChart],
  ['GET', '/export/employees', exportEmployees],
  ['GET', '/leave-types', listLeaveTypes],
  ['POST', '/leave-types', (req, url) => saveLeaveType(req, url, {})],
  ['PUT', '/leave-types/:id', saveLeaveType],
  ['POST', '/allocations', allocate],
  ['GET', '/holidays', listHolidays],
  ['POST', '/holidays', saveHoliday],
  ['DELETE', '/holidays/:id', deleteHoliday],
  ['GET', '/leave', listLeave],
  ['POST', '/leave', createLeave],
  ['GET', '/leave-calendar', leaveCalendar],
  ['POST', '/leave/:id/actions/:action', leaveAction],
  ['GET', '/attendance', listAttendance],
  ['POST', '/attendance', saveAttendance],
  ['GET', '/expenses', listClaims],
  ['POST', '/expenses', (req, url) => saveClaim(req, url, {})],
  ['GET', '/expenses/:id', getClaim],
  ['PUT', '/expenses/:id', saveClaim],
  ['POST', '/expenses/:id/actions/:action', claimAction],
  ...payrollRoutes,
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/hr/')) return false;
  return dispatch(match, req, res, pathname, 'HR');
}

export async function summary(session) {
  const o = await computeOverview(session);
  return {
    title: 'HR', currency: o.currency,
    kpis: [
      { key: 'headcount', label: 'Karyawan aktif', value: Number(o.headcount), format: 'number', hint: `${o.present_today} hadir hari ini`, link: '/hr/employees' },
      { key: 'on_leave', label: 'Cuti hari ini', value: Number(o.on_leave_today), format: 'number', link: '/hr/leave-calendar' },
      { key: 'approvals', label: 'Pengajuan menunggu', value: Number(o.leave_pending) + Number(o.claims_pending), format: 'number', hint: `${o.leave_pending} cuti · ${o.claims_pending} klaim`, tone: Number(o.leave_pending) + Number(o.claims_pending) ? 'warning' : 'neutral', link: '/hr/leave?scope=all&status=submitted' },
      { key: 'contracts', label: 'Kontrak berakhir ≤ 45 hari', value: Number(o.contracts_ending), format: 'number', tone: Number(o.contracts_ending) ? 'warning' : 'neutral', link: '/hr/employees?contract_ending=1' },
    ],
  };
}

export async function search(session, q) {
  const { rows } = await pool.query(
    `SELECT id, full_name, employee_number, work_email FROM hr.employees WHERE organization_id = $1 AND status = 'active'
        AND (full_name ILIKE '%' || $2 || '%' OR employee_number ILIKE '%' || $2 || '%') ORDER BY lower(full_name) LIMIT 8`, [session.organization.id, q]);
  return rows.map((r) => ({ module_key: key, type: 'Karyawan', label: r.full_name, hint: `${r.employee_number}${r.work_email ? ' · ' + r.work_email : ''}`, link: `/hr/employees/${r.id}` }));
}

export { isUuid };

// ------------------------------------------------------ contract for modules
/** Read-only HR facts for other modules (Projects timesheets). */
export const contract = {
  /**
   * Crew a user may log time for: every active employee for HR officers,
   * otherwise the employees reporting (directly or indirectly) to the user's
   * own employee record. Includes employees without an ORVA login.
   */
  async crewFor(session, db = pool) {
    const orgId = session.organization.id;
    if (isHrOfficer(session) && hasModule(session, M)) {
      const { rows } = await db.query(`SELECT id, full_name, employee_number, user_id FROM hr.employees WHERE organization_id = $1 AND status = 'active' ORDER BY lower(full_name)`, [orgId]);
      return rows;
    }
    const { rows } = await db.query(
      `WITH RECURSIVE me AS (SELECT id FROM hr.employees WHERE organization_id = $1 AND user_id = $2 AND status = 'active'),
       crew AS (SELECT e.id, 1 AS depth FROM hr.employees e JOIN me ON e.manager_id = me.id WHERE e.status = 'active'
                UNION SELECT e.id, c.depth + 1 FROM hr.employees e JOIN crew c ON e.manager_id = c.id WHERE e.status = 'active' AND c.depth < 10)
       SELECT DISTINCT e.id, e.full_name, e.employee_number, e.user_id FROM hr.employees e JOIN crew c ON c.id = e.id ORDER BY e.full_name`, [orgId, session.user.id]);
    return rows;
  },
  /** Active employees (work data only) for pickers in other modules, e.g. asset custodians. */
  async activeEmployees(orgId, q = '', db = pool) {
    const { rows } = await db.query(
      `SELECT e.id, e.full_name, e.employee_number, e.user_id, d.name AS department_name FROM hr.employees e LEFT JOIN hr.departments d ON d.id = e.department_id
        WHERE e.organization_id = $1 AND e.status = 'active' AND ($2 = '' OR e.full_name ILIKE '%' || $2 || '%' OR e.employee_number ILIKE '%' || $2 || '%')
        ORDER BY lower(e.full_name) LIMIT 50`, [orgId, q]);
    return rows;
  },
  /** Approved/pending leave of the employee linked to a user, and holidays, in a date range. */
  async leaveAndHolidays(orgId, userId, from, to, db = pool) {
    const [leave, holidays] = await Promise.all([
      db.query(`SELECT r.date_from, r.date_to, r.status, t.name AS leave_type_name FROM hr.leave_requests r JOIN hr.employees e ON e.id = r.employee_id JOIN hr.leave_types t ON t.id = r.leave_type_id
                 WHERE r.organization_id = $1 AND e.user_id = $2 AND r.status IN ('approved','submitted') AND r.date_from <= $4 AND r.date_to >= $3 ORDER BY r.date_from`, [orgId, userId, from, to]),
      db.query(`SELECT holiday_date, name FROM hr.holidays WHERE organization_id = $1 AND holiday_date BETWEEN $2 AND $3 ORDER BY holiday_date`, [orgId, from, to]),
    ]);
    return { leave: leave.rows, holidays: holidays.rows };
  },
};

export { analytics } from './analytics.mjs';
