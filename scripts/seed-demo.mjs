// Demo company "Orva Company" with realistic data in every module.
//
//   node scripts/seed-demo.mjs [--reset]
//
// Needs the ORVA server running (ORVA_SEED_URL, default http://127.0.0.1:$PORT)
// and the database environment (same env file as the service). The company,
// its roles and users are written to the database; every business document is
// then created through the API as the user who would do it, so journals,
// stock, numbering and history are exactly what real use produces.
// --reset deletes an existing "Orva Company" first. The platform owner (or
// ORVA_OWNER_EMAIL) becomes an administrator of the company.
// Demo logins: <name>@orvacompany.test, password ORVA_DEMO_PASSWORD (or a
// generated one), written to ORVA_DEMO_CREDENTIALS_FILE when set.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { pool } from '../apps/platform/lib/db.mjs';
import { hashPassword, issueToken, sessionClaims, SESSION_COOKIE } from '../apps/platform/lib/session.mjs';

const BASE = (process.env.ORVA_SEED_URL || `http://127.0.0.1:${process.env.PORT || 3210}`).replace(/\/$/, '');
const ORG = { name: 'Orva Company', slug: 'orva-company' };
const DOMAIN = 'orvacompany.test';
const PASSWORD = process.env.ORVA_DEMO_PASSWORD || `Orva-${randomBytes(6).toString('base64url')}-Demo`;
const RESET = process.argv.includes('--reset');
const ALL = ['read', 'create', 'update', 'delete', 'export', 'approve'];
const RW = ['read', 'create', 'update'];

// ------------------------------------------------------------- date helpers
const tz = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' });
const TODAY = tz.format(new Date());
const day = (n, from = TODAY) => { const d = new Date(from + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const monthStart = (n) => { const d = new Date(TODAY.slice(0, 7) + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); };
const ym = (n) => monthStart(n).slice(0, 7);
const monday = (weeksAgo) => { const d = new Date(TODAY + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) - 7 * weeksAgo); return d.toISOString().slice(0, 10); };
const weekdays = (from, to) => { const out = []; for (let d = from; d <= to; d = day(1, d)) { const w = new Date(d + 'T00:00:00Z').getUTCDay(); if (w > 0 && w < 6) out.push(d); } return out; };

// -------------------------------------------------------------------- client
class Client {
  constructor(email) { this.email = email; this.cookie = ''; }
  async req(method, path, body) {
    const res = await fetch(BASE + path, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(this.cookie ? { cookie: this.cookie } : {}), origin: BASE }, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual' });
    const set = res.headers.get('set-cookie'); if (set) this.cookie = set.split(';')[0];
    const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error(`${this.email} ${method} ${path} → ${res.status} ${typeof data === 'object' ? data.error || JSON.stringify(data) : String(data).slice(0, 200)}`);
    return data;
  }
  get(p) { return this.req('GET', p); }
  post(p, b = {}) { return this.req('POST', p, b); }
  put(p, b) { return this.req('PUT', p, b); }
  patch(p, b) { return this.req('PATCH', p, b); }
  /** A session for the user in the demo company (no login request: the login rate limit would stop a seed). */
  async login(userId, orgId, role) { this.cookie = `${SESSION_COOKIE}=${encodeURIComponent(issueToken(sessionClaims({ id: userId, is_platform_owner: false }, orgId, role)))}`; return this; }
}
const log = (...a) => console.log('·', ...a);

// ------------------------------------------------------------ roles & users
const ROLES = [
  { code: 'manajer_penjualan', name: 'Manajer Penjualan', description: 'Memimpin tim sales: pipeline, quotation, harga & diskon, langganan, kampanye.',
    perms: { crm: ALL, sales: ALL, subscriptions: ALL, marketing: ALL, service: ['read'], projects: ['read'], documents: RW, analytics: ['read', 'export'] } },
  { code: 'staf_sales', name: 'Staf Sales', description: 'Mengelola lead, opportunity dan quotation miliknya sendiri.',
    perms: { crm: RW, sales: RW, subscriptions: RW, marketing: ['read'], documents: ['read'] },
    scopes: ['crm.leads', 'crm.opportunities', 'crm.activities', 'crm.contacts', 'sales.quotations', 'sales.orders', 'subscriptions.subscriptions', 'subscriptions.rentals'],
    fields: [['sales', 'cost_price', 'hidden']] },
  { code: 'kepala_gudang', name: 'Kepala Gudang', description: 'Bertanggung jawab atas stok, penerimaan, pengiriman dan stock opname.',
    perms: { inventory: ALL, procurement: RW, quality: RW, sales: ['read'], manufacturing: ['read'], fleet: ['read'], documents: ['read'] } },
  { code: 'staf_gudang', name: 'Staf Gudang', description: 'Memproses penerimaan dan pengiriman barang; tidak melihat nilai persediaan.',
    perms: { inventory: RW, quality: RW },
    fields: [['inventory', 'cost', 'hidden']], denied: [['inventory.operations', 'cancel']] },
  { code: 'purchasing', name: 'Purchasing', description: 'Membeli barang & jasa: RFQ, purchase order, tagihan supplier.',
    perms: { procurement: ALL, inventory: ['read'], sales: ['read'], quality: ['read'], documents: RW } },
  { code: 'produksi_qc', name: 'Produksi & QC', description: 'Menjalankan manufacturing order dan pemeriksaan mutu.',
    perms: { manufacturing: ALL, quality: ALL, inventory: RW } },
  { code: 'finance_accounting', name: 'Finance & Accounting', description: 'Jurnal, rekonsiliasi bank, posting invoice & tagihan, pembayaran, aset tetap.',
    perms: { finance: ALL, sales: ['read', 'update', 'approve', 'export'], procurement: ['read', 'update', 'approve', 'export'], assets: ALL, subscriptions: ['read', 'update'], fleet: ['read', 'approve'], analytics: ['read', 'export'], documents: RW } },
  { code: 'hr_payroll', name: 'HR & Payroll', description: 'Data karyawan, cuti, absensi, klaim biaya dan payroll.',
    perms: { hr: ALL, documents: ALL, projects: ['read'] } },
  { code: 'project_manager', name: 'Project Manager', description: 'Mengelola proyek, tugas, persetujuan timesheet dan penagihan proyek.',
    perms: { projects: ALL, sales: ['read', 'create'], crm: ['read'], hr: RW, service: ['read'], procurement: RW, documents: RW } },
  { code: 'agen_helpdesk', name: 'Agen Helpdesk', description: 'Menangani tiket pelanggan dan mencatat waktu kerja.',
    perms: { service: RW, crm: ['read'], projects: RW, hr: RW, documents: ['read'] } },
  { code: 'pengemudi', name: 'Pengemudi', description: 'Mencatat BBM dan odometer kendaraan yang dipegangnya.',
    perms: { fleet: ['read', 'create'], hr: RW }, scopes: ['fleet.vehicles'] },
  { code: 'karyawan', name: 'Karyawan', description: 'Portal karyawan: absensi, cuti, klaim, slip gaji, timesheet proyek.',
    perms: { hr: RW, projects: RW, documents: ['read'] } },
];
// Every employee uses the HR portal (Saya: attendance, leave, claims, payslips).
for (const r of ROLES) if (!r.perms.hr) r.perms = { ...r.perms, hr: RW };
const PEOPLE = [
  ['andi', 'Andi Wijaya', 'admin', 'DIR', 'Direktur Utama', 45000000, 'K/2'],
  ['sari', 'Sari Kusuma', 'manajer_penjualan', 'SLS', 'Sales Manager', 22000000, 'K/1'],
  ['budi', 'Budi Santoso', 'staf_sales', 'SLS', 'Account Executive', 9500000, 'K/0'],
  ['rina', 'Rina Lestari', 'staf_sales', 'SLS', 'Account Executive', 9000000, 'TK/0'],
  ['dedi', 'Dedi Pratama', 'kepala_gudang', 'WHS', 'Kepala Gudang', 12000000, 'K/2'],
  ['eko', 'Eko Saputra', 'staf_gudang', 'WHS', 'Staf Gudang', 6000000, 'K/1'],
  ['fitri', 'Fitri Handayani', 'purchasing', 'PRC', 'Purchasing Officer', 10000000, 'TK/0'],
  ['gilang', 'Gilang Ramadhan', 'produksi_qc', 'PRD', 'Supervisor Produksi', 11000000, 'K/1'],
  ['hana', 'Hana Puspita', 'finance_accounting', 'FIN', 'Finance Manager', 18000000, 'K/0'],
  ['indra', 'Indra Gunawan', 'hr_payroll', 'HRD', 'HR Manager', 16000000, 'K/2'],
  ['joko', 'Joko Susilo', 'project_manager', 'PRJ', 'Project Manager', 17000000, 'K/1'],
  ['kartika', 'Kartika Dewi', 'agen_helpdesk', 'CS', 'Customer Support', 7000000, 'TK/0'],
  ['lukman', 'Lukman Hakim', 'pengemudi', 'OPS', 'Pengemudi', 5500000, 'K/3'],
  ['maya', 'Maya Anggraini', 'karyawan', 'PRJ', 'Implementation Consultant', 11000000, 'TK/0'],
];
const NO_LOGIN = [['Rudi Hartono', 'PRD', 'Operator Produksi', 5200000, 'K/1'], ['Siti Aminah', 'PRD', 'Operator Produksi', 5200000, 'TK/0'], ['Tono Wibowo', 'OPS', 'Pengemudi', 5300000, 'K/2']];
const DEPARTMENTS = [['DIR', 'Direksi'], ['SLS', 'Penjualan'], ['WHS', 'Gudang & Logistik'], ['PRC', 'Pembelian'], ['PRD', 'Produksi'], ['FIN', 'Keuangan'], ['HRD', 'SDM'], ['PRJ', 'Proyek & Implementasi'], ['CS', 'Layanan Pelanggan'], ['OPS', 'Operasional']];
const email = (k) => `${k}@${DOMAIN}`;

async function setupCompany() {
  const existing = (await pool.query(`SELECT id FROM core.organizations WHERE slug = $1`, [ORG.slug])).rows[0];
  if (existing && !RESET) throw new Error(`${ORG.name} sudah ada. Jalankan dengan --reset untuk membuat ulang.`);
  if (existing) {
    log('menghapus', ORG.name, 'lama');
    const users = (await pool.query(`SELECT id FROM core.users WHERE email LIKE '%@' || $1`, [DOMAIN])).rows.map((r) => r.id);
    await wipeOrganization(existing.id, { everything: true });
    await pool.query(`DELETE FROM core.organizations WHERE id = $1`, [existing.id]);
    if (users.length) await pool.query(`DELETE FROM core.users WHERE id = ANY($1)`, [users]);
  }
  const org = (await pool.query(`INSERT INTO core.organizations(name, slug, profile) VALUES ($1,$2,$3::jsonb) RETURNING id`, [ORG.name, ORG.slug, JSON.stringify({
    legal_name: 'PT Orva Company Indonesia', display_name: 'Orva Company', address: 'Jl. Jend. Sudirman Kav. 52, Senayan', city: 'Jakarta Selatan', province: 'DKI Jakarta', postal_code: '12190', country: 'Indonesia',
    phone: '+62 21 5098 7700', email: 'info@orvacompany.test', website: 'https://orvacompany.test', tax_id: '01.234.567.8-901.000',
    bank_name: 'Bank Central Asia', bank_account: '123-456-7890', bank_holder: 'PT Orva Company Indonesia', currency: 'IDR', timezone: 'Asia/Jakarta',
  })])).rows[0].id;
  await pool.query(`INSERT INTO core.organization_modules(organization_id, module_key, enabled) SELECT $1, module_key, true FROM core.modules WHERE implemented ON CONFLICT DO NOTHING`, [org]);
  const hash = await hashPassword(PASSWORD);
  const ids = {};
  const roleIds = {};
  for (const r of ROLES) {
    const id = (await pool.query(`INSERT INTO core.security_roles(organization_id, name, code, description) VALUES ($1,$2,$3,$4) RETURNING id`, [org, r.name, r.code, r.description])).rows[0].id;
    roleIds[r.code] = id;
    for (const [m, acts] of Object.entries(r.perms)) for (const a of acts) await pool.query(`INSERT INTO core.role_permissions(role_id, permission_key, effect) VALUES ($1,$2,'allow')`, [id, `${m}.${a}`]);
    for (const s of r.scopes || []) await pool.query(`INSERT INTO core.role_record_scopes(role_id, resource_key, scope_type) VALUES ($1,$2,'own')`, [id, s]);
    for (const [res, field, policy] of r.fields || []) await pool.query(`INSERT INTO core.role_field_policies(role_id, resource_key, field_key, policy) VALUES ($1,$2,$3,$4)`, [id, res, field, policy]);
    for (const [res, action] of r.denied || []) await pool.query(`INSERT INTO core.role_action_policies(role_id, resource_key, action_key, allowed) VALUES ($1,$2,$3,false)`, [id, res, action]);
  }
  for (const [key, name, role] of PEOPLE) {
    const u = (await pool.query(`INSERT INTO core.users(email, full_name, password_hash) VALUES ($1,$2,$3) RETURNING id`, [email(key), name, hash])).rows[0].id;
    ids[key] = u;
    const admin = role === 'admin';
    await pool.query(`INSERT INTO core.memberships(user_id, organization_id, role, role_id) VALUES ($1,$2,$3,$4)`, [u, org, admin ? 'admin' : role, admin ? null : roleIds[role]]);
    if (!admin) for (const m of Object.keys(ROLES.find((r) => r.code === role).perms)) await pool.query(`INSERT INTO core.user_module_access(user_id, organization_id, module_key, can_access) VALUES ($1,$2,$3,true)`, [u, org, m]);
  }
  const owner = (await pool.query(process.env.ORVA_OWNER_EMAIL ? `SELECT id, email FROM core.users WHERE email = $1` : `SELECT id, email FROM core.users WHERE is_platform_owner ORDER BY created_at LIMIT 1`, process.env.ORVA_OWNER_EMAIL ? [process.env.ORVA_OWNER_EMAIL] : [])).rows[0];
  if (owner) { await pool.query(`INSERT INTO core.memberships(user_id, organization_id, role) VALUES ($1,$2,'admin') ON CONFLICT (user_id, organization_id) DO UPDATE SET role = 'admin', status = 'active'`, [owner.id, org]); log('owner', owner.email, 'menjadi admin', ORG.name); }
  return { org, ids, roleIds };
}

/** Delete an organization's business data. everything=false keeps configuration (accounts, taxes, warehouses, CRM stages…). */
export async function wipeOrganization(orgId, { everything = false } = {}) {
  const keep = everything ? [] : ['finance.accounts', 'finance.journals', 'hr.leave_types', 'inventory.locations', 'inventory.warehouses', 'sales.payment_terms', 'sales.taxes', 'sales.uoms', 'service.categories', 'service.inbound_status', 'service.settings', 'core.memberships', 'core.organization_logos', 'core.organization_modules', 'core.admin_audit_events', 'core.security_roles', 'core.user_module_access', 'core.smtp_servers', 'core.organization_settings', 'core.exchange_rates', 'core.currencies'];
  const schemas = ['crm', 'sales', 'inventory', 'procurement', 'manufacturing', 'quality', 'finance', 'hr', 'projects', 'assets', 'fleet', 'subscriptions', 'documents', 'marketing', 'service', 'analytics', 'core'];
  const { rows } = await pool.query(`SELECT c.table_schema AS s, c.table_name AS t FROM information_schema.columns c JOIN information_schema.tables x ON x.table_schema = c.table_schema AND x.table_name = c.table_name AND x.table_type = 'BASE TABLE'
                                      WHERE c.column_name = 'organization_id' AND c.table_schema = ANY($1) ORDER BY 1, 2`, [schemas]);
  const coreOk = new Set(['domain_events', 'document_sequences', 'notifications', 'email_outbox']);
  let tables = rows.map((r) => `${r.s}.${r.t}`).filter((n) => !keep.includes(n) && (!n.startsWith('core.') || everything || coreOk.has(n.slice(5))));
  if (everything) tables = tables.filter((n) => !['core.memberships'].includes(n));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // CRM configuration lives in crm.records: keep it unless everything goes.
    const crmKeep = everything ? '' : ` AND record_type NOT IN ('pipeline_stages','lead_sources','activity_types','lost_reasons','sales_teams')`;
    for (let pass = 0; pass < 8 && tables.length; pass++) {
      const left = [];
      for (const t of tables) {
        await client.query('SAVEPOINT s');
        try {
          // Break self references and circular links first where they exist.
          if (t === 'finance.entries') await client.query(`UPDATE finance.entries SET reversal_of = NULL, reversed_by = NULL WHERE organization_id = $1`, [orgId]);
          if (t === 'sales.invoices') await client.query(`UPDATE sales.invoices SET reversed_invoice_id = NULL WHERE organization_id = $1`, [orgId]);
          if (t === 'procurement.bills') await client.query(`UPDATE procurement.bills SET reversed_bill_id = NULL WHERE organization_id = $1`, [orgId]);
          if (t === 'inventory.operations') await client.query(`UPDATE inventory.operations SET backorder_of = NULL WHERE organization_id = $1`, [orgId]);
          await client.query(`DELETE FROM ${t} WHERE organization_id = $1${t === 'crm.records' ? crmKeep : ''}`, [orgId]);
          await client.query('RELEASE SAVEPOINT s');
        } catch (e) {
          await client.query('ROLLBACK TO SAVEPOINT s');
          if (e.code !== '23503') throw new Error(`${t}: ${e.message}`);
          left.push(t);
        }
      }
      tables = left;
    }
    if (tables.length) throw new Error(`Tidak dapat menghapus: ${tables.join(', ')}`);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

// -------------------------------------------------------------------- seed
async function seed({ org, ids }) {
  const as = {};
  for (const [key, , role] of PEOPLE) as[key] = await new Client(email(key)).login(ids[key], org, role === 'admin' ? 'admin' : role);
  const A = as.andi;
  const byNum = {};

  // ---------- HR: structure, employees, payroll profiles
  log('HR: struktur & karyawan');
  const dept = {};
  for (const [code, name] of DEPARTMENTS) dept[code] = (await A.post('/api/hr/structure/departments', { code, name })).data.id;
  const posIds = {};
  const pos = async (title, d) => { if (!posIds[title]) posIds[title] = (await A.post('/api/hr/structure/positions', { name: title, department_id: dept[d] })).data.id; return posIds[title]; };
  const emp = {};
  let n = 1;
  for (const [key, name, , d, title, salary, ptkp] of PEOPLE) {
    emp[key] = (await A.post('/api/hr/employees', { employee_number: `OC-${String(n).padStart(3, '0')}`, full_name: name, user_id: ids[key], department_id: dept[d], position_id: await pos(title, d), manager_id: key === 'andi' ? undefined : emp.andi,
      hire_date: day(-400 - n * 37), national_id: `31740${String(1000000000 + n * 7919).slice(0, 11)}`, bank_account: `BCA 88${String(n).padStart(6, '0')}`, personal_email: `${key}.pribadi@mail.test` })).data.id;
    byNum[key] = { salary, ptkp }; n++;
  }
  for (const [name, d, title, salary, ptkp] of NO_LOGIN) {
    const k = name.split(' ')[0].toLowerCase();
    emp[k] = (await A.post('/api/hr/employees', { employee_number: `OC-${String(n).padStart(3, '0')}`, full_name: name, department_id: dept[d], position_id: await pos(title, d), manager_id: emp.gilang, hire_date: day(-300 - n * 11), national_id: `31750${String(2000000000 + n * 104729).slice(0, 11)}`, bank_account: `Mandiri 12${String(n).padStart(6, '0')}` })).data.id;
    byNum[k] = { salary, ptkp }; n++;
  }
  const prof = await as.indra.get('/api/hr/payroll/profiles');
  const comp = (code) => prof.components?.find((c) => c.code === code)?.id;
  for (const [k, e] of Object.entries(emp)) {
    const comps = [comp('T_JABATAN') && ['andi', 'sari', 'dedi', 'hana', 'indra', 'joko', 'gilang'].includes(k) ? { component_id: comp('T_JABATAN'), amount: Math.round(byNum[k].salary * 0.1 / 1000) * 1000 } : null, comp('T_MAKAN') ? { component_id: comp('T_MAKAN'), amount: 40000 } : null].filter(Boolean);
    await as.indra.put(`/api/hr/payroll/profiles/${e}`, { basic_salary: byNum[k].salary, ptkp_status: byNum[k].ptkp, components: comps });
  }
  // Attendance for the last 3 weeks, leave, claims.
  log('HR: absensi, cuti, klaim');
  const workdays = weekdays(day(-21), day(-1));
  for (const k of ['budi', 'rina', 'eko', 'maya', 'kartika', 'lukman', 'rudi', 'siti']) {
    for (const [i, d] of workdays.entries()) if ((i + k.length) % 9 !== 0) await A.post('/api/hr/attendance', { employee_id: emp[k], work_date: d, check_in: i % 5 === 0 ? '08:17' : '07:55', check_out: i % 4 === 0 ? '18:30' : '17:05' });
  }
  const types = (await A.get('/api/hr/leave-types')).data;
  const annual = types.find((t) => /tahunan/i.test(t.name))?.id || types[0].id;
  const sick = types.find((t) => /sakit/i.test(t.name))?.id || types[1]?.id || annual;
  const l1 = (await as.budi.post('/api/hr/leave', { leave_type_id: annual, date_from: day(10), date_to: day(12), reason: 'Liburan keluarga' })).data.id;
  await A.post(`/api/hr/leave/${l1}/actions/approve`);
  await as.maya.post('/api/hr/leave', { leave_type_id: annual, date_from: day(20), date_to: day(21), reason: 'Acara pernikahan saudara' });
  const l3 = (await as.eko.post('/api/hr/leave', { leave_type_id: sick, date_from: day(-8), date_to: day(-8), reason: 'Demam' })).data.id;
  await A.post(`/api/hr/leave/${l3}/actions/approve`);
  const c1 = (await as.budi.post('/api/hr/expenses', { title: 'Kunjungan PT Sinar Makmur Bekasi', lines: [{ expense_date: day(-6), category: 'transport', description: 'Tol + BBM', amount: 185000 }, { expense_date: day(-6), category: 'meals', description: 'Makan siang dengan klien', amount: 245000 }] })).data.id;
  await as.budi.post(`/api/hr/expenses/${c1}/actions/submit`).catch(() => {});
  await A.post(`/api/hr/expenses/${c1}/actions/approve`).catch(() => {});
  const c2 = (await as.joko.post('/api/hr/expenses', { title: 'Perjalanan implementasi Surabaya', lines: [{ expense_date: day(-12), category: 'travel', description: 'Tiket pesawat PP', amount: 1850000 }, { expense_date: day(-11), category: 'accommodation', description: 'Hotel 2 malam', amount: 1200000 }] })).data.id;
  await as.joko.post(`/api/hr/expenses/${c2}/actions/submit`).catch(() => {});
  await as.maya.post('/api/hr/expenses', { title: 'Parkir & tol bulan ini', lines: [{ expense_date: day(-3), category: 'transport', description: 'Parkir gedung klien', amount: 60000 }] });

  // ---------- Finance: opening capital and recurring costs
  log('Finance: modal & biaya rutin');
  const accounts = (await as.hana.get('/api/finance/accounts')).data;
  const acc = (k) => accounts.find((a) => a.system_key === k)?.id;
  const accCode = (c) => accounts.find((a) => a.code === c)?.id;
  const journals = (await as.hana.get('/api/finance/journals')).data;
  const jr = (c) => journals.find((j) => j.code === c).id;
  const entry = async (journal, date, ref, lines) => { const e = (await as.hana.post('/api/finance/entries', { journal_id: jr(journal), entry_date: date, reference: ref, lines })).data.id; await as.hana.post(`/api/finance/entries/${e}/actions/post`); return e; };
  await entry('MISC', monthStart(-6), 'Setoran modal awal', [{ account_id: acc('bank'), debit: 2500000000 }, { account_id: accCode('3-1000'), credit: 2500000000 }]);
  for (let m = -6; m <= 0; m++) {
    const d = m === 0 ? day(-1) : day(4, monthStart(m));
    await entry('BANK', d, `Sewa kantor ${ym(m)}`, [{ account_id: accCode('6-2000'), debit: 35000000 }, { account_id: acc('bank'), credit: 35000000 }]);
    await entry('BANK', day(2, d), `Listrik, air & internet ${ym(m)}`, [{ account_id: accCode('6-3000'), debit: 6800000 + (m % 3) * 450000 }, { account_id: acc('bank'), credit: 6800000 + (m % 3) * 450000 }]);
  }

  // ---------- Sales catalog
  log('Sales: katalog produk');
  const taxes = (await A.get('/api/sales/catalog/taxes')).data;
  const ppn = taxes.find((t) => Number(t.rate) === 11)?.id || null;
  await A.put('/api/sales/settings', { quotation_validity_days: 30, quotation_approval_threshold: 150000000, max_discount_without_approval: 10 }).catch(() => {});
  const P = {};
  const product = async (key, sku, name, type, sale, cost) => { P[key] = (await A.post('/api/sales/products', { sku, name, product_type: type, sale_price: sale, cost_price: cost, tax_id: ppn })).data.id; };
  await product('panel', 'PNL-SURYA-450', 'Panel Surya 450 Wp', 'goods', 2850000, 1900000);
  await product('inverter', 'INV-5KW', 'Inverter Hybrid 5 kW', 'goods', 14500000, 10200000);
  await product('baterai', 'BAT-LFP-5K', 'Baterai LiFePO4 5 kWh', 'goods', 21000000, 15500000);
  await product('kabel', 'KBL-PV-4MM', 'Kabel PV 4 mm² (roll 100 m)', 'goods', 1650000, 1100000);
  await product('rangka', 'RNG-ALU-4', 'Rangka Mounting Aluminium (4 panel)', 'goods', 1200000, 0);
  await product('paket', 'PKT-PLTS-5', 'Paket PLTS Atap 5 kWp', 'goods', 98000000, 0);
  await product('genset', 'GEN-5KVA', 'Genset Silent 5 kVA', 'goods', 18500000, 12800000);
  await product('instalasi', 'JSA-INSTAL', 'Jasa Instalasi PLTS', 'service', 7500000, 0);
  await product('survey', 'JSA-SURVEY', 'Survey & Desain Sistem', 'service', 2500000, 0);
  await product('maint', 'JSA-MAINT', 'Kontrak Pemeliharaan Bulanan', 'service', 1750000, 0);
  await product('monitor', 'SAAS-MON', 'Monitoring Energi Online (per bulan)', 'service', 450000, 0);
  await product('konsul', 'JSA-KONSUL', 'Konsultasi Efisiensi Energi (per jam)', 'service', 650000, 0);
  // Raw materials for the mounting frame (manufactured in house).
  await A.post('/api/sales/products', { sku: 'RAW-ALU-6M', name: 'Profil Aluminium 6 m', product_type: 'goods', sale_price: 0, cost_price: 185000 }).then((r) => { P.profil = r.data.id; });
  await A.post('/api/sales/products', { sku: 'RAW-BAUT-SS', name: 'Set Baut Stainless (isi 20)', product_type: 'goods', sale_price: 0, cost_price: 45000 }).then((r) => { P.baut = r.data.id; });

  // ---------- Procurement & Inventory: suppliers, initial stock, purchases
  log('Procurement & Inventory: supplier, stok awal, pembelian');
  const S = {};
  for (const [k, code, name, mail, days] of [['surya', 'SUP-SURYA', 'PT Surya Energi Distribusi', 'sales@suryaenergi.test', 30], ['volt', 'SUP-VOLT', 'PT Voltindo Power', 'order@voltindo.test', 30], ['alu', 'SUP-ALU', 'CV Aluminium Jaya', 'cs@alujaya.test', 14], ['kabel', 'SUP-KBL', 'PT Kabel Nusantara', 'sales@kabelnusa.test', 21]]) {
    S[k] = (await as.fitri.post('/api/procurement/suppliers', { code, name, email: mail, phone: '+62 21 555 01' + code.length, payment_term_days: days })).data.id;
  }
  await as.fitri.put('/api/procurement/settings', { po_approval_threshold: 250000000 }).catch(() => {});
  // Quality control points before goods arrive.
  await as.gilang.post('/api/quality/control-points', { name: 'Cek fisik & segel panel surya', trigger: 'receipt', product_id: P.panel, check_type: 'checklist', checklist: 'Kaca tidak retak\nFrame tidak penyok\nLabel & nomor seri sesuai' });
  await as.gilang.post('/api/quality/control-points', { name: 'Uji tegangan inverter', trigger: 'receipt', product_id: P.inverter, check_type: 'measure', measure_unit: 'V', min_value: 228, max_value: 232, instructions: 'Ukur tegangan keluaran tanpa beban' });
  await as.gilang.post('/api/quality/control-points', { name: 'Final inspection rangka', trigger: 'production', check_type: 'pass_fail', instructions: 'Cek kelurusan, lubang baut dan anodizing' });
  const receiveAll = async (po) => {
    const ops = (await as.dedi.get(`/api/inventory/operations?source_document_id=${po}&status=open`)).data;
    for (const op of ops.filter((o) => ['draft', 'ready'].includes(o.status))) await as.eko.post(`/api/inventory/operations/${op.id}/actions/validate`, {});
  };
  const purchase = async (sup, lines, { bill = true, pay = false, ref } = {}) => {
    const po = (await as.fitri.post('/api/procurement/orders', { supplier_id: sup, expected_date: day(7), lines })).data.id;
    await as.fitri.post(`/api/procurement/orders/${po}/actions/confirm`);
    const o = (await as.fitri.get(`/api/procurement/orders/${po}`)).data;
    if (o.status === 'pending_approval') await A.post(`/api/procurement/orders/${po}/actions/approve`);
    await receiveAll(po);
    if (!bill) return po;
    const b = (await as.fitri.post(`/api/procurement/orders/${po}/actions/create_bill`)).data.bill_id;
    const bd = (await as.hana.get(`/api/procurement/bills/${b}`)).data;
    await as.hana.put(`/api/procurement/bills/${b}`, { bill_date: bd.bill_date, due_date: bd.due_date, supplier_invoice_number: ref });
    await as.hana.post(`/api/procurement/bills/${b}/actions/post`);
    if (pay) await as.hana.post(`/api/procurement/bills/${b}/actions/register_payment`, { method: 'bank_transfer', reference: `TRF-${ref}` });
    return po;
  };
  await purchase(S.surya, [{ product_id: P.panel, quantity: 120, unit_price: 1900000, tax_id: ppn }], { pay: true, ref: 'SED-2026-1182' });
  await purchase(S.volt, [{ product_id: P.inverter, quantity: 12, unit_price: 10200000, tax_id: ppn }, { product_id: P.baterai, quantity: 8, unit_price: 15500000, tax_id: ppn }, { product_id: P.genset, quantity: 6, unit_price: 12800000, tax_id: ppn }], { pay: true, ref: 'VP/INV/7731' });
  await purchase(S.kabel, [{ product_id: P.kabel, quantity: 40, unit_price: 1100000, tax_id: ppn }], { ref: 'KN-55102' });
  await purchase(S.alu, [{ product_id: P.profil, quantity: 200, unit_price: 185000 }, { product_id: P.baut, quantity: 150, unit_price: 45000 }], { ref: 'ALJ-0911' });
  // An open requisition and an RFQ waiting for prices.
  const pr = (await as.dedi.post('/api/procurement/requisitions', { department: 'Gudang & Logistik', needed_by: day(14), reason: 'Stok panel untuk proyek kuartal depan', lines: [{ product_id: P.panel, quantity: 80 }, { product_id: P.kabel, quantity: 20 }] })).data.id;
  await as.dedi.post(`/api/procurement/requisitions/${pr}/actions/submit`);
  const pr2 = (await as.joko.post('/api/procurement/requisitions', { department: 'Proyek & Implementasi', needed_by: day(10), reason: 'Baterai cadangan proyek Klinik Sehat', lines: [{ product_id: P.baterai, quantity: 4 }] })).data.id;
  await as.joko.post(`/api/procurement/requisitions/${pr2}/actions/submit`);
  await A.post(`/api/procurement/requisitions/${pr2}/actions/approve`);
  await as.fitri.post(`/api/procurement/requisitions/${pr2}/actions/create_rfqs`, { supplier_ids: [S.volt] });
  // Reorder rules.
  await as.dedi.put(`/api/inventory/stock/${P.panel}/rule`, { min_quantity: 60, max_quantity: 200 });
  await as.dedi.put(`/api/inventory/stock/${P.inverter}/rule`, { min_quantity: 5, max_quantity: 20 });
  await as.dedi.put(`/api/inventory/stock/${P.baterai}/rule`, { min_quantity: 6, max_quantity: 16 });
  // Quality checks created by the receipts: inverter voltage fails on one batch → NCR.
  log('Quality: pemeriksaan & NCR');
  const checks = (await as.gilang.get('/api/quality/checks?status=todo').catch(() => ({ data: [] }))).data || [];
  for (const c of checks) {
    if (/tegangan/i.test(c.title || '')) await as.gilang.post(`/api/quality/checks/${c.id}/record`, { measured_value: 236.4, notes: '2 unit tegangan keluaran di atas toleransi' });
    else if (c.check_type === 'checklist') await as.eko.post(`/api/quality/checks/${c.id}/record`, { checklist_result: [true, true, true] });
    else await as.gilang.post(`/api/quality/checks/${c.id}/record`, { result: 'pass' }).catch(() => {});
  }
  const alerts = (await as.gilang.get('/api/quality/alerts').catch(() => ({ data: [] }))).data || [];
  if (alerts[0]) await as.gilang.put(`/api/quality/alerts/${alerts[0].id}`, { stage: 'action', root_cause: 'Setelan pabrik inverter batch Oktober tidak sesuai spesifikasi', corrective_action: 'Retur 2 unit ke PT Voltindo Power, minta pengganti', preventive_action: 'Minta laporan uji pabrik untuk setiap pengiriman', assignee_id: ids.gilang });
  await as.gilang.post('/api/quality/alerts', { title: 'Keluhan pelanggan: baut rangka berkarat', priority: 'normal', product_id: P.rangka, description: 'PT Griya Asri melaporkan karat ringan pada baut setelah 3 bulan.' }).catch(() => {});

  // ---------- Manufacturing: mounting frames
  log('Manufacturing: BOM & produksi rangka');
  const wc = (await as.gilang.post('/api/manufacturing/workcenters', { code: 'POT', name: 'Mesin Potong & Bor', cost_per_hour: 85000 })).data.id;
  const wc2 = (await as.gilang.post('/api/manufacturing/workcenters', { code: 'RKT', name: 'Lini Rakit', cost_per_hour: 60000 })).data.id;
  const bom = (await as.gilang.post('/api/manufacturing/boms', { product_id: P.rangka, quantity: 1, make_to_order: false, lines: [{ product_id: P.profil, quantity: 2 }, { product_id: P.baut, quantity: 1 }], operations: [{ name: 'Potong & bor profil', workcenter_id: wc, minutes: 25 }, { name: 'Rakit & cek', workcenter_id: wc2, minutes: 20 }] })).data.id;
  const mo1 = (await as.gilang.post('/api/manufacturing/orders', { bom_id: bom, quantity: 30, deadline: day(-10) })).data.id;
  await as.gilang.post(`/api/manufacturing/orders/${mo1}/actions/confirm`).catch(() => {});
  await as.gilang.post(`/api/manufacturing/orders/${mo1}/actions/produce`, {});
  const mo2 = (await as.gilang.post('/api/manufacturing/orders', { bom_id: bom, quantity: 20, deadline: day(5) })).data.id;
  await as.gilang.post(`/api/manufacturing/orders/${mo2}/actions/confirm`).catch(() => {});
  await as.gilang.post(`/api/manufacturing/orders/${mo2}/actions/start`).catch(() => {});
  await as.gilang.post('/api/manufacturing/orders', { bom_id: bom, quantity: 25, deadline: day(18) });
  for (const c of ((await as.gilang.get('/api/quality/checks?status=todo').catch(() => ({ data: [] }))).data || [])) await as.gilang.post(`/api/quality/checks/${c.id}/record`, { result: 'pass' }).catch(() => {});

  // ---------- CRM
  log('CRM: pipeline, customer, lead, opportunity');
  for (const [i, [nm, p]] of [['New', 10], ['Qualified', 30], ['Proposal', 50], ['Negotiation', 75], ['Closing', 90]].entries()) await as.sari.post('/api/crm/records', { entity: 'pipeline_stages', data: { name: nm, probability: p, sequence: i + 1, active: 'Yes' } });
  for (const [nm, d] of [['Website', 'Formulir website'], ['Referral', 'Rekomendasi pelanggan'], ['Pameran', 'Pameran energi terbarukan'], ['LinkedIn', 'Media sosial']]) await as.sari.post('/api/crm/records', { entity: 'lead_sources', data: { name: nm, description: d, active: 'Yes' } });
  for (const nm of ['Telepon', 'Meeting', 'Email', 'Survey lokasi']) await as.sari.post('/api/crm/records', { entity: 'activity_types', data: { name: nm, active: 'Yes' } });
  for (const nm of ['Harga', 'Pilih kompetitor', 'Anggaran ditunda']) await as.sari.post('/api/crm/records', { entity: 'lost_reasons', data: { name: nm, active: 'Yes' } });
  const C = {};
  const customers = [
    ['griya', 'PT Griya Asri Properti', 'procurement@griyaasri.test', 'Tangerang Selatan'], ['sinar', 'PT Sinar Makmur Tekstil', 'purchasing@sinarmakmur.test', 'Bekasi'],
    ['klinik', 'Klinik Sehat Bersama', 'admin@kliniksehat.test', 'Depok'], ['hotel', 'Hotel Bumi Pasundan', 'gm@bumipasundan.test', 'Bandung'],
    ['sekolah', 'Yayasan Pendidikan Cendekia', 'sarpras@cendekia.test', 'Bogor'], ['pabrik', 'PT Agro Lestari Pangan', 'engineering@agrolestari.test', 'Karawang'],
    ['resto', 'CV Dapur Nusantara', 'owner@dapurnusantara.test', 'Jakarta Barat'], ['kantor', 'PT Mitra Logistik Prima', 'ga@mitralogistik.test', 'Jakarta Utara'],
  ];
  for (const [k, name, mail, city] of customers) C[k] = (await as.sari.post('/api/crm/records', { entity: 'customers', data: { name, email: mail, phone: '+62 21 7' + String(1000000 + name.length * 7331).slice(0, 7), city, country: 'Indonesia' } })).data.id;
  for (const [k, nm, mail, title] of [['griya', 'Ir. Hendra Kusuma', 'hendra@griyaasri.test', 'Head of Procurement'], ['sinar', 'Linda Wati', 'linda@sinarmakmur.test', 'Purchasing'], ['klinik', 'dr. Ratna Sari', 'ratna@kliniksehat.test', 'Direktur'], ['hotel', 'Bambang Irawan', 'bambang@bumipasundan.test', 'General Manager'], ['pabrik', 'Agus Salim', 'agus@agrolestari.test', 'Engineering Manager']]) {
    await as.budi.post('/api/crm/records', { entity: 'contacts', data: { name: nm, email: mail, job_title: title, company_id: C[k], owner_id: ids.budi } }).catch(() => as.budi.post('/api/crm/records', { entity: 'contacts', data: { name: nm, email: mail, company_id: C[k] } }));
  }
  const leads = [['budi', 'Wahyu Hidayat', 'PT Cahaya Retail', 'wahyu@cahayaretail.test', 120000000], ['budi', 'Desi Ratnasari', 'Rumah Makan Sederhana', 'desi@rmsederhana.test', 45000000], ['rina', 'Fajar Nugroho', 'PT Baja Perkasa', 'fajar@bajaperkasa.test', 350000000], ['rina', 'Lestari Putri', 'Sekolah Harapan Bangsa', 'lestari@harapanbangsa.test', 85000000], ['budi', 'Yusuf Maulana', 'Gudang Sentosa', 'yusuf@sentosa.test', 60000000], ['rina', 'Anita Wijayanti', 'Apotek Medika', 'anita@medika.test', 30000000]];
  const leadIds = [];
  for (const [owner, name, company, mail, value] of leads) leadIds.push((await as[owner].post('/api/crm/records', { entity: 'leads', data: { name, company, email: mail, expected_value: value, owner_id: ids[owner] } })).data.id);
  const conv = (await as.rina.post(`/api/crm/leads/${leadIds[2]}/convert`, {})).data;
  const conv2 = (await as.budi.post(`/api/crm/leads/${leadIds[0]}/convert`, {})).data;
  await as.rina.patch(`/api/crm/records/${conv.opportunity_id}`, { data: { stage: 'Negotiation', value: 350000000 } }).catch(() => {});
  await as.budi.patch(`/api/crm/records/${conv2.opportunity_id}`, { data: { stage: 'Proposal' } }).catch(() => {});
  const opps = [['budi', 'Atap PLTS gedung parkir Griya Asri', 'griya', 'Qualified', 420000000], ['rina', 'Backup daya Klinik Sehat', 'klinik', 'Proposal', 65000000], ['budi', 'PLTS hotel 30 kWp', 'hotel', 'Negotiation', 610000000], ['rina', 'Audit energi sekolah', 'sekolah', 'New', 15000000]];
  for (const [owner, name, cust, stage, value] of opps) await as[owner].post('/api/crm/records', { entity: 'opportunities', data: { name, customer_id: C[cust], stage, value, owner_id: ids[owner], expected_close: day(30) } }).catch(() => {});
  for (const [owner, subj, due, rel] of [['budi', 'Survey atap gedung parkir', 3, C.griya], ['budi', 'Telepon follow-up penawaran hotel', -2, C.hotel], ['rina', 'Presentasi solusi backup daya', 5, C.klinik], ['rina', 'Kirim proposal audit energi', 1, C.sekolah]]) {
    await as[owner].post('/api/crm/records', { entity: 'activities', data: { subject: subj, due_date: day(due), owner_id: ids[owner], customer_id: rel } }).catch(() => {});
  }

  // ---------- Sales: quotations, orders, deliveries, invoices, payments
  log('Sales: quotation → SO → pengiriman → invoice → pembayaran');
  const sell = async (user, cust, lines, { deliver = true, invoice = true, pay = 0, discount } = {}) => {
    const q = (await as[user].post('/api/sales/quotations', { customer_id: cust, lines: lines.map((l) => ({ ...l, tax_id: ppn, discount_percent: discount })) })).data;
    const doc = (await as[user].get(`/api/sales/quotations/${q.id}`)).data;
    if (doc.approval_required && !doc.approved_at) { await as[user].post(`/api/sales/quotations/${q.id}/actions/request_approval`); await as.sari.post(`/api/sales/quotations/${q.id}/actions/approve`); }
    await as[user].post(`/api/sales/quotations/${q.id}/actions/send`).catch(() => {});
    const so = (await as[user].post(`/api/sales/quotations/${q.id}/actions/confirm`, { customer_reference: `PO-${cust.slice(0, 4).toUpperCase()}-${q.number.slice(-3)}` })).data.order_id;
    if (deliver) {
      const ops = (await as.dedi.get(`/api/inventory/operations?source_document_id=${so}&status=open`)).data;
      for (const op of ops.filter((o) => ['draft', 'ready'].includes(o.status))) {
        if (op.status === 'draft') await as.eko.post(`/api/inventory/operations/${op.id}/actions/confirm`).catch(() => {});
        await as.eko.post(`/api/inventory/operations/${op.id}/actions/validate`, {});
      }
      const order = (await as[user].get(`/api/sales/orders/${so}`)).data;
      const services = order.lines.filter((l) => !ops.length || !l.product_id || [P.instalasi, P.survey, P.maint, P.monitor, P.konsul].includes(l.product_id));
      if (services.length) await as[user].post(`/api/sales/orders/${so}/actions/register_delivery`, { lines: services.map((l) => ({ order_line_id: l.id, quantity: Number(l.quantity) - Number(l.quantity_delivered || 0) })).filter((l) => l.quantity > 0) }).catch(() => {});
    }
    if (!invoice) return { so };
    const inv = (await as.hana.post(`/api/sales/orders/${so}/actions/create_invoice`)).data.invoice_id;
    await as.hana.post(`/api/sales/invoices/${inv}/actions/post`);
    if (pay) await as.hana.post(`/api/sales/invoices/${inv}/actions/register_payment`, pay === 'full' ? { method: 'bank_transfer', reference: `TRF-${inv.slice(0, 6)}` } : { amount: pay, method: 'bank_transfer' });
    return { so, inv };
  };
  await sell('budi', C.griya, [{ product_id: P.panel, quantity: 24, unit_price: 2850000 }, { product_id: P.inverter, quantity: 2, unit_price: 14500000 }, { product_id: P.rangka, quantity: 6, unit_price: 1200000 }, { product_id: P.instalasi, quantity: 1, unit_price: 7500000 }], { pay: 'full' });
  await sell('rina', C.klinik, [{ product_id: P.baterai, quantity: 2, unit_price: 21000000 }, { product_id: P.inverter, quantity: 1, unit_price: 14500000 }, { product_id: P.instalasi, quantity: 1, unit_price: 7500000 }], { pay: 30000000 });
  await sell('budi', C.sinar, [{ product_id: P.genset, quantity: 2, unit_price: 18500000 }, { product_id: P.survey, quantity: 1, unit_price: 2500000 }], { pay: 'full' });
  await sell('rina', C.pabrik, [{ product_id: P.panel, quantity: 40, unit_price: 2750000 }, { product_id: P.kabel, quantity: 8, unit_price: 1650000 }, { product_id: P.rangka, quantity: 10, unit_price: 1200000 }], { discount: 5 });
  await sell('budi', C.resto, [{ product_id: P.panel, quantity: 8, unit_price: 2850000 }, { product_id: P.inverter, quantity: 1, unit_price: 14500000 }], { invoice: false });
  await sell('sari', C.kantor, [{ product_id: P.konsul, quantity: 12, unit_price: 650000 }], { pay: 'full' });
  // Two EPC projects (service only): the bulk of this year's revenue.
  await sell('sari', C.pabrik, [{ product_id: P.instalasi, description: 'EPC PLTS atap pabrik 150 kWp (termin 1 dari 2)', quantity: 1, unit_price: 925000000 }], { pay: 400000000 });
  await sell('rina', conv.customer_id, [{ product_id: P.instalasi, description: 'EPC PLTS gudang 80 kWp', quantity: 1, unit_price: 480000000 }, { product_id: P.survey, quantity: 2, unit_price: 2500000 }], { pay: 'full' });
  // Open quotations at various stages.
  const qOpen = (await as.budi.post('/api/sales/quotations', { customer_id: C.hotel, lines: [{ product_id: P.paket, quantity: 6, unit_price: 98000000, tax_id: ppn }, { product_id: P.instalasi, quantity: 6, unit_price: 7500000 }] })).data.id;
  await as.budi.post(`/api/sales/quotations/${qOpen}/actions/request_approval`).catch(() => {});
  const q2 = (await as.rina.post('/api/sales/quotations', { customer_id: C.sekolah, lines: [{ product_id: P.konsul, quantity: 16, unit_price: 650000 }, { product_id: P.survey, quantity: 1, unit_price: 2500000 }] })).data.id;
  await as.rina.post(`/api/sales/quotations/${q2}/actions/send`);
  await as.budi.post('/api/sales/quotations', { customer_id: C.griya, lines: [{ product_id: P.baterai, quantity: 4, unit_price: 21000000, tax_id: ppn }] });

  // ---------- Assets
  log('Assets: aset tetap & penyusutan');
  const cats = (await as.hana.get('/api/assets/categories')).data;
  const cat = (code) => cats.find((c) => c.code === code).id;
  const asset = async (b) => { const id = (await as.hana.post('/api/assets/assets', b)).data.id; await as.hana.post(`/api/assets/assets/${id}/actions/confirm`); return id; };
  await asset({ name: 'Laptop Lenovo ThinkPad T14 (5 unit)', category_id: cat('KOM'), cost: 92500000, acquisition_date: monthStart(-6), acquisition_posting: 'bank', location: 'Kantor Jakarta', supplier_name: 'PT Datacomm Retail' });
  await asset({ name: 'Server & perangkat jaringan', category_id: cat('KOM'), cost: 48000000, acquisition_date: monthStart(-5), acquisition_posting: 'bank', location: 'Ruang server' });
  await asset({ name: 'Furnitur kantor lantai 12', category_id: cat('FUR'), cost: 64000000, acquisition_date: monthStart(-6), acquisition_posting: 'bank', location: 'Kantor Jakarta' });
  const pickup = await asset({ name: 'Mobil pick-up Mitsubishi L300', category_id: cat('KND'), cost: 265000000, acquisition_date: monthStart(-6), acquisition_posting: 'bank', location: 'Pool Cakung', serial_number: 'MHMFE74P5NK012345' });
  const mesin = await asset({ name: 'Mesin potong aluminium CNC', category_id: cat('MSN'), cost: 185000000, acquisition_date: monthStart(-4), acquisition_posting: 'payable', location: 'Workshop Cakung', supplier_name: 'PT Mesindo Teknik' });
  await as.hana.post('/api/assets/depreciation/run', { up_to: ym(-1) });
  await as.hana.post(`/api/assets/assets/${mesin}/plans`, { name: 'Servis & kalibrasi mesin', interval_days: 90, next_due: day(9) });
  await as.hana.post(`/api/assets/assets/${pickup}/plans`, { name: 'Servis berkala kendaraan', interval_days: 120, next_due: day(-3) });

  // ---------- Fleet
  log('Fleet: kendaraan, BBM, servis, dokumen');
  const v1 = (await as.dedi.post('/api/fleet/vehicles', { plate_number: 'B 9132 KCA', name: 'Mitsubishi L300 Pick-up', vehicle_type: 'pickup', brand: 'Mitsubishi', model: 'L300', year: 2024, color: 'Putih', fuel_type: 'diesel', tank_capacity: 47, initial_odometer: 18250, driver_employee_id: emp.lukman, location: 'Pool Cakung', ownership: 'owned', asset_code: 'AST-0004' }).catch(() => A.post('/api/fleet/vehicles', { plate_number: 'B 9132 KCA', name: 'Mitsubishi L300 Pick-up', vehicle_type: 'pickup', fuel_type: 'diesel', tank_capacity: 47, initial_odometer: 18250, driver_employee_id: emp.lukman, location: 'Pool Cakung' }))).data.id;
  const v2 = (await A.post('/api/fleet/vehicles', { plate_number: 'B 1847 TOA', name: 'Toyota Avanza 1.5 G', vehicle_type: 'car', brand: 'Toyota', model: 'Avanza', year: 2023, color: 'Hitam', fuel_type: 'gasoline', tank_capacity: 43, initial_odometer: 32100, driver_employee_id: emp.tono, location: 'Kantor Jakarta', ownership: 'leased' })).data.id;
  const v3 = (await A.post('/api/fleet/vehicles', { plate_number: 'B 4415 SJT', name: 'Isuzu Elf NMR 71', vehicle_type: 'truck', brand: 'Isuzu', model: 'Elf NMR', year: 2022, fuel_type: 'diesel', tank_capacity: 100, initial_odometer: 61200, driver_employee_id: emp.lukman, location: 'Pool Cakung', ownership: 'owned' })).data.id;
  const fuelRun = async (who, v, start, perFill, price, every, count, odo, kmPer) => {
    for (let i = 0; i < count; i++) { odo += kmPer + (i % 3) * 25; await as[who].post('/api/fleet/fuel', { vehicle_id: v, fill_date: day(-every * (count - i), start), odometer: odo, liters: perFill + (i % 2) * 3, price_per_liter: price, station: i % 2 ? 'SPBU 34.131.02 Cakung' : 'SPBU 31.139.01 Pulogadung', full_tank: true }); }
  };
  await fuelRun('lukman', v1, TODAY, 38, 6800, 8, 12, 18250, 420);
  await fuelRun('andi', v2, TODAY, 32, 12500, 10, 9, 32100, 380);
  await fuelRun('lukman', v3, TODAY, 70, 6800, 9, 10, 61200, 520);
  await A.post(`/api/fleet/vehicles/${v1}/plans`, { name: 'Ganti oli mesin & filter', interval_km: 5000, interval_days: 180, last_date: day(-70), last_odometer: 21000 });
  await A.post(`/api/fleet/vehicles/${v2}/plans`, { name: 'Servis berkala 10.000 km', interval_km: 10000, interval_days: 180, last_date: day(-150), last_odometer: 30000 });
  await A.post(`/api/fleet/vehicles/${v3}/plans`, { name: 'Ganti oli & cek rem', interval_km: 7500, last_date: day(-40), last_odometer: 63500 });
  const sv = (await A.post(`/api/fleet/vehicles/${v3}/services`, { service_type: 'repair', title: 'Ganti kampas rem belakang', vendor: 'Bengkel Sinar Diesel', scheduled_date: day(-20) })).data.id;
  await A.post(`/api/fleet/services/${sv}/actions/done`, { done_date: day(-19), cost: 1850000, payment_method: 'cash', vendor: 'Bengkel Sinar Diesel', downtime_days: 1 });
  await A.post(`/api/fleet/vehicles/${v2}/services`, { service_type: 'tire', title: 'Ganti 2 ban depan', vendor: 'Bridgestone Tire Center', scheduled_date: day(2) });
  for (const [v, docs] of [[v1, [['stnk', 'STNK', day(600)], ['tax', 'Pajak tahunan', day(22)], ['kir', 'KIR', day(70)], ['insurance', 'Asuransi All Risk', day(190)]]], [v2, [['stnk', 'STNK', day(400)], ['tax', 'Pajak tahunan', day(-5)], ['insurance', 'Asuransi All Risk', day(14)]]], [v3, [['stnk', 'STNK', day(900)], ['tax', 'Pajak tahunan', day(150)], ['kir', 'KIR', day(9)]]]]) {
    for (const [type, name, exp] of docs) await A.post(`/api/fleet/vehicles/${v}/documents`, { doc_type: type, name, number: `${type.toUpperCase()}-${exp.replace(/-/g, '').slice(2)}`, issuer: type === 'insurance' ? 'Asuransi Sinar Mas' : type === 'kir' ? 'Dishub DKI' : 'Samsat Jakarta Timur', expiry_date: exp });
  }

  // ---------- Projects & timesheets
  log('Projects: proyek, tugas, timesheet');
  const p1 = (await as.joko.post('/api/projects/projects', { code: 'PLTS-GRY', name: 'Instalasi PLTS Griya Asri', billing_type: 'time_material', customer_id: C.griya, default_bill_rate: 450000, budget_hours: 160, member_ids: [ids.maya, ids.joko] })).data.id;
  const p2 = (await as.joko.post('/api/projects/projects', { code: 'AUD-PAB', name: 'Audit Energi Agro Lestari', billing_type: 'time_material', customer_id: C.pabrik, default_bill_rate: 650000, budget_hours: 80, member_ids: [ids.maya] })).data.id;
  const p3 = (await as.joko.post('/api/projects/projects', { code: 'INT-SOP', name: 'Standarisasi SOP Instalasi (internal)', open_to_all: true })).data.id;
  const task = async (p, title, who, hours, stage) => { const t = (await as.joko.post('/api/projects/tasks', { project_id: p, title, assignee_id: ids[who], planned_hours: hours, priority: hours > 10 ? 'high' : 'normal' })).data.id; if (stage) await as.joko.post(`/api/projects/tasks/${t}/move`, { stage }); return t; };
  const t1 = await task(p1, 'Survey struktur atap', 'maya', 8, 'done');
  const t2 = await task(p1, 'Desain layout panel & single line diagram', 'maya', 16, 'done');
  const t3 = await task(p1, 'Instalasi & commissioning', 'joko', 40, 'in_progress');
  await task(p1, 'Training operator gedung', 'maya', 6);
  const t5 = await task(p2, 'Pengukuran beban listrik', 'maya', 24, 'in_progress');
  await task(p2, 'Laporan rekomendasi efisiensi', 'maya', 16);
  await task(p3, 'Draft SOP keselamatan kerja di atap', 'joko', 8, 'in_progress');
  for (let w = 3; w >= 1; w--) {
    const wk = monday(w);
    await as.maya.put('/api/projects/timesheet/week', { week_start: wk, cells: [{ project_id: p1, task_id: w === 3 ? t1 : t2, work_date: wk, hours: 6 }, { project_id: p1, task_id: w === 3 ? t1 : t2, work_date: day(1, wk), hours: 7 }, { project_id: p2, task_id: t5, work_date: day(2, wk), hours: 8 }, { project_id: p2, task_id: t5, work_date: day(3, wk), hours: 6 }, { project_id: p3, work_date: day(4, wk), hours: 3 }] });
    await as.maya.post('/api/projects/timesheet/week/submit', { week_start: wk });
    await as.joko.put('/api/projects/timesheet/week', { week_start: wk, cells: [{ project_id: p1, task_id: t3, work_date: day(1, wk), hours: 8 }, { project_id: p1, task_id: t3, work_date: day(2, wk), hours: 8 }] });
    await as.joko.post('/api/projects/timesheet/week/submit', { week_start: wk });
  }
  const pending = (await as.joko.get('/api/projects/timesheet/approvals').catch(() => ({ data: [] }))).data;
  const entryIds = (Array.isArray(pending) ? pending : pending.entries || []).flatMap((g) => g.entries ? g.entries.map((e) => e.id) : [g.id]).filter(Boolean);
  if (entryIds.length) await as.joko.post('/api/projects/timesheet/actions/approve', { ids: entryIds.slice(0, Math.ceil(entryIds.length * 0.7)) });
  await as.joko.post(`/api/projects/projects/${p1}/invoice`, { mode: 'timesheet', group_by: 'task', date_to: day(-7), tax_id: ppn }).catch((e) => log('  (penagihan proyek dilewati:', e.message.slice(0, 80) + ')'));

  // ---------- Service desk
  log('Service: tiket helpdesk');
  const st = (await as.kartika.get('/api/service/settings')).data;
  await A.put('/api/service/settings', { sla: st.sla, service_project_id: p3 }).catch(() => {});
  const cat0 = (st.categories || [])[0]?.id;
  const tk = async (b, flow) => {
    const t = (await as.kartika.post('/api/service/tickets', { ...b, category_id: b.category_id || cat0 })).data.id;
    for (const [a, body] of flow) await as.kartika.post(`/api/service/tickets/${t}/actions/${a}`, body);
    return t;
  };
  await tk({ subject: 'Inverter menampilkan error E-031', customer_id: C.griya, priority: 'high', channel: 'email', description: 'Sejak pagi inverter lantai 3 berhenti produksi, layar menampilkan E-031.' }, [['assign', { assignee_id: ids.kartika }], ['reply', { body: 'Terima kasih laporannya. Mohon kirim foto layar dan nomor seri inverter. Teknisi kami jadwalkan kunjungan besok pagi.', wait_customer: true }]]);
  const tDone = await tk({ subject: 'Permintaan salinan invoice November', customer_id: C.sinar, priority: 'low', channel: 'email', description: 'Mohon dikirim ulang invoice bulan lalu untuk arsip.' }, [['assign', { assignee_id: ids.kartika }], ['reply', { body: 'Salinan invoice sudah kami kirim ke email purchasing Anda.' }]]);
  await as.kartika.post(`/api/service/tickets/${tDone}/time`, { hours: 0.5, description: 'Cari & kirim invoice' });
  await as.kartika.post(`/api/service/tickets/${tDone}/actions/resolve`, { resolution_note: 'Invoice dikirim ulang.' });
  await as.kartika.post(`/api/service/tickets/${tDone}/actions/close`, { satisfaction: 5 });
  await tk({ subject: 'Produksi panel turun 20% di musim hujan?', customer_id: C.klinik, priority: 'normal', channel: 'whatsapp', description: 'Apakah normal produksi listrik turun? Tolong dicek.' }, [['assign', { assignee_id: ids.kartika }], ['note', { body: 'Cek data monitoring 30 hari terakhir sebelum menjawab.' }]]);
  await tk({ subject: 'Jadwal pembersihan panel', contact_name: 'Ibu Wulan (Hotel Bumi Pasundan)', priority: 'low', channel: 'phone', description: 'Minta jadwal pembersihan panel triwulanan.' }, []);
  await tk({ subject: 'Genset tidak menyala otomatis saat PLN padam', customer_id: C.sinar, priority: 'urgent', channel: 'phone', description: 'ATS tidak memindahkan beban ke genset.' }, [['assign', { assignee_id: ids.kartika }]]);

  // ---------- Subscriptions & rental
  log('Subscriptions & Rental');
  const plan1 = (await as.sari.post('/api/subscriptions/plans', { code: 'MON-M', name: 'Monitoring Energi Online', interval_months: 1, product_id: P.monitor, price: 450000, tax_id: ppn })).data.id;
  const plan2 = (await as.sari.post('/api/subscriptions/plans', { code: 'MNT-M', name: 'Kontrak Pemeliharaan Bulanan', interval_months: 1, product_id: P.maint, price: 1750000, tax_id: ppn })).data.id;
  await as.sari.post('/api/subscriptions/plans', { code: 'MNT-Y', name: 'Kontrak Pemeliharaan Tahunan', interval_months: 12, product_id: P.maint, price: 18900000, tax_id: ppn });
  const sub = async (who, cust, plan, product, price, start, qty = 1) => { const s = (await as[who].post('/api/subscriptions/subscriptions', { customer_id: cust, plan_id: plan, start_date: start, interval_months: 1, due_days: 14, lines: [{ product_id: product, quantity: qty, unit_price: price, tax_id: ppn }] })).data.id; await as[who].post(`/api/subscriptions/subscriptions/${s}/actions/activate`); return s; };
  await sub('budi', C.griya, plan1, P.monitor, 450000, day(3, monthStart(-5)), 4);
  await sub('budi', C.griya, plan2, P.maint, 1750000, day(3, monthStart(-5)));
  await sub('rina', C.klinik, plan1, P.monitor, 450000, day(10, monthStart(-3)));
  await sub('budi', C.sinar, plan2, P.maint, 1750000, day(15, monthStart(-4)));
  const sCancel = await sub('rina', C.resto, plan1, P.monitor, 450000, day(1, monthStart(-2)));
  await as.sari.post(`/api/subscriptions/subscriptions/${sCancel}/actions/cancel`, { reason: 'Usaha tutup sementara' });
  await as.hana.post('/api/subscriptions/rental-products', { product_id: P.genset, units: 4, price_day: 750000, price_week: 4500000, price_month: 15000000, deposit: 5000000 }).catch(() => as.sari.post('/api/subscriptions/rental-products', { product_id: P.genset, units: 4, price_day: 750000, price_week: 4500000, price_month: 15000000, deposit: 5000000 }));
  const rent = async (who, cust, start, end, qty, flow) => { const r = (await as[who].post('/api/subscriptions/rentals', { customer_id: cust, start_date: start, end_date: end, lines: [{ product_id: P.genset, quantity: qty }], reference: 'Acara' })).data.id; for (const [a, b] of flow) await as[who].post(`/api/subscriptions/rentals/${r}/actions/${a}`, b); return r; };
  await rent('budi', C.hotel, day(-20), day(-14), 2, [['confirm', {}], ['pickup', { date: day(-20) }], ['return', { date: day(-12), deposit_returned: true, notes: 'Unit kembali baik' }]]);
  await rent('rina', C.sekolah, day(-3), day(4), 1, [['confirm', {}], ['pickup', { date: day(-3) }]]);
  await rent('budi', C.kantor, day(6), day(9), 2, [['confirm', {}]]);

  // ---------- Payroll: last three months
  log('HR: payroll 3 bulan terakhir');
  for (const m of [-3, -2, -1]) {
    const run = (await as.indra.post('/api/hr/payroll/runs', { period: ym(m) })).data.id;
    await as.indra.post(`/api/hr/payroll/runs/${run}/actions/confirm`);
    await as.indra.post(`/api/hr/payroll/runs/${run}/actions/pay`, { method: 'bank_transfer', paid_date: day(-1, monthStart(m + 1)) });
  }

  // ---------- Documents
  log('Documents: folder, dokumen & persetujuan');
  const fLegal = (await A.post('/api/documents/folders', { name: 'Legal & Kontrak' })).data.id;
  const fSop = (await A.post('/api/documents/folders', { name: 'SOP & Kebijakan' })).data.id;
  const fHr = (await A.post('/api/documents/folders', { name: 'Personalia', restricted: true, member_ids: [ids.indra, ids.andi] })).data.id;
  const fIzin = (await A.post('/api/documents/folders', { name: 'Perizinan', parent_id: fLegal })).data.id;
  const pdf = (title) => Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length ${46 + title.length}>>stream\nBT /F1 18 Tf 60 760 Td (${title.replace(/[()\\]/g, '')}) Tj ET\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`);
  const upload = async (client, id, title) => { const res = await fetch(`${BASE}/api/documents/documents/${id}/versions?name=${encodeURIComponent(title)}.pdf`, { method: 'POST', headers: { cookie: client.cookie, origin: BASE, 'content-type': 'application/pdf' }, body: pdf(title) }); if (!res.ok) throw new Error(`upload ${res.status}`); };
  const doc = async (client, b) => { const id = (await client.post('/api/documents/documents', b)).data.id; await upload(client, id, b.title); return id; };
  const dPks = await doc(as.sari, { title: 'Perjanjian Kerja Sama Griya Asri 2026', doc_type: 'contract', folder_id: fLegal, counterparty: 'PT Griya Asri Properti', tags: 'pks, pelanggan', effective_date: monthStart(-5), expiry_date: day(150, monthStart(7)) });
  await as.sari.post(`/api/documents/documents/${dPks}/approval`, { approver_ids: [ids.hana, ids.andi], mode: 'sequence', note: 'Mohon review pasal pembayaran' });
  await as.hana.post(`/api/documents/documents/${dPks}/approval/decision`, { decision: 'approve', comment: 'Termin sudah sesuai' });
  await A.post(`/api/documents/documents/${dPks}/approval/decision`, { decision: 'approve' });
  const dSop = await doc(as.joko, { title: 'SOP Instalasi PLTS Atap v2', doc_type: 'sop', folder_id: fSop, tags: 'sop, instalasi, k3' });
  await as.joko.post(`/api/documents/documents/${dSop}/approval`, { approver_ids: [ids.andi, ids.gilang], mode: 'all', due_date: day(5) });
  await doc(as.indra, { title: 'Kebijakan Cuti & Lembur 2026', doc_type: 'policy', folder_id: fSop, tags: 'hr, kebijakan' });
  await doc(as.indra, { title: 'Kontrak Kerja - Maya Anggraini', doc_type: 'contract', folder_id: fHr, counterparty: 'Maya Anggraini', expiry_date: day(45) });
  await doc(A, { title: 'NIB & Izin Usaha', doc_type: 'certificate', folder_id: fIzin, issuer: 'OSS RBA', expiry_date: day(-10), tags: 'izin' });
  await doc(as.fitri, { title: 'Kontrak Pengadaan Panel PT Surya Energi', doc_type: 'contract', folder_id: fLegal, counterparty: 'PT Surya Energi Distribusi', expiry_date: day(25), tags: 'supplier' });

  // ---------- Marketing
  log('Marketing: audiens & kampanye');
  const list1 = (await as.sari.post('/api/marketing/lists', { name: 'Pelanggan Aktif', description: 'Customer dengan transaksi 12 bulan terakhir' })).data.id;
  const list2 = (await as.sari.post('/api/marketing/lists', { name: 'Newsletter Energi Hijau' })).data.id;
  await as.sari.post('/api/marketing/contacts/import', { source: 'crm', entities: ['customers', 'contacts'], list_ids: [list1, list2], consent_note: 'Pelanggan aktif yang setuju menerima info produk' });
  await as.sari.post('/api/marketing/contacts/import', { csv: 'email,nama,perusahaan\nhendri@pameran.test,Hendri Gunawan,PT Bangun Jaya\nmirna@pameran.test,Mirna Sari,CV Tani Makmur\nopik@pameran.test,Taufik Hidayat,Hotel Cemara\nlina@pameran.test,Lina Marlina,Sekolah Pelita', list_ids: [list2], consent_note: 'Formulir pameran Indonesia Energy Expo 2026' });
  const camp = (await as.sari.post('/api/marketing/campaigns', { name: 'Promo Akhir Tahun PLTS', subject: '{{first_name}}, hemat listrik hingga 40% dengan PLTS atap', preheader: 'Diskon instalasi 20% sampai 31 Desember', list_ids: [list1, list2],
    body: '# Halo {{first_name}}!\n\nTagihan listrik naik setiap tahun. Dengan PLTS atap dari **Orva Company**, {{company}} bisa menghemat hingga 40% biaya listrik.\n\n- Diskon jasa instalasi 20% sampai 31 Desember\n- Gratis survey & desain sistem\n- Garansi panel 25 tahun\n\n[[Jadwalkan survey gratis](https://orvacompany.test/survey)]\n\nPertanyaan? Balas email ini atau lihat [studi kasus kami](https://orvacompany.test/studi-kasus).' })).data.id;
  await as.sari.post('/api/marketing/campaigns', { name: 'Newsletter Januari 2027', subject: 'Tren energi terbarukan 2027', list_ids: [list2], body: '# Tren energi terbarukan 2027\n\nRingkasan regulasi dan insentif terbaru untuk PLTS atap.' });
  void camp;

  // ---------- Bank reconciliation for older lines
  log('Finance: rekonsiliasi bank');
  const bankAcc = acc('bank');
  const lines = (await as.hana.get(`/api/finance/reconcile/${bankAcc}?show=open`).catch(() => ({ data: { lines: [] } }))).data.lines || [];
  const older = lines.filter((l) => l.entry_date < monthStart(0)).map((l) => l.id);
  if (older.length) await as.hana.post(`/api/finance/reconcile/${bankAcc}`, { line_ids: older, reconciled: true, statement_ref: `RK ${ym(-1)}` }).catch((e) => log('  (rekonsiliasi dilewati:', e.message.slice(0, 80) + ')'));
}

async function main() {
  console.log(`Seed ${ORG.name} → ${BASE}`);
  const ctx = await setupCompany();
  try { await seed(ctx); }
  catch (e) { console.error('✗', e.stack || e.message); process.exitCode = 1; }
  const lines = [`ORVA demo: ${ORG.name}`, `URL: ${BASE.replace('127.0.0.1', 'localhost')}`, `Password semua akun demo: ${PASSWORD}`, '', ...PEOPLE.map(([k, n, r]) => `${email(k).padEnd(32)} ${n.padEnd(18)} ${r === 'admin' ? 'Administrator (Direktur)' : ROLES.find((x) => x.code === r).name}`)];
  if (process.env.ORVA_DEMO_CREDENTIALS_FILE) { writeFileSync(process.env.ORVA_DEMO_CREDENTIALS_FILE, lines.join('\n') + '\n', { mode: 0o600 }); console.log(`✓ akun demo ditulis ke ${process.env.ORVA_DEMO_CREDENTIALS_FILE}`); }
  else console.log(lines.join('\n'));
  await pool.end();
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) main().catch(async (e) => { console.error('✗', e.message); await pool.end(); process.exit(1); });
