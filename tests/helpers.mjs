// Test harness: starts the ORVA server on a free port against the database in
// the environment (use a development database, never production), creates two
// isolated test organizations with users, and removes everything afterwards.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, closePool } from '../apps/platform/lib/db.mjs';
import { hashPassword } from '../apps/platform/lib/session.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (/^orva$/i.test(process.env.PGDATABASE || 'orva') && !process.env.ORVA_TEST_ALLOW_PRODUCTION_DB) {
  throw new Error('Refusing to run tests against the production database "orva". Set PGDATABASE to a development database.');
}

export async function startServer() {
  const port = 34000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ['apps/web/server.mjs'], { cwd: root, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${base}/healthz`); if (r.ok) return { base, stop: () => child.kill('SIGTERM'), log: () => log }; } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGTERM');
  throw new Error('Server did not start: ' + log);
}

export class Client {
  constructor(base) { this.base = base; this.cookie = ''; }
  async req(method, url, body, headers = {}) {
    const res = await fetch(this.base + url, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(this.cookie ? { cookie: this.cookie } : {}), origin: this.base, ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    return { status: res.status, data };
  }
  get(url) { return this.req('GET', url); }
  post(url, body = {}) { return this.req('POST', url, body); }
  put(url, body) { return this.req('PUT', url, body); }
  patch(url, body) { return this.req('PATCH', url, body); }
  del(url) { return this.req('DELETE', url); }
  async login(email, password) { const r = await this.post('/api/auth/login', { email, password }); if (r.status !== 200) throw new Error('login failed ' + JSON.stringify(r.data)); return r; }
}

export async function createFixture() {
  const tag = randomBytes(4).toString('hex');
  const password = randomBytes(12).toString('base64url');
  const hash = await hashPassword(password);
  const orgs = {};
  for (const name of ['A', 'B']) {
    const { rows } = await pool.query(`INSERT INTO core.organizations(name, slug) VALUES ($1, $2) RETURNING id`, [`Test Org ${name} ${tag}`, `test-${name.toLowerCase()}-${tag}`]);
    orgs[name] = rows[0].id;
    await pool.query(`INSERT INTO core.organization_modules(organization_id, module_key, enabled) VALUES ($1, 'crm', true), ($1, 'sales', true)`, [orgs[name]]);
    // Org B also runs Inventory (integrated flow); org A tests Sales on its own.
    if (name === 'B') await pool.query(`INSERT INTO core.organization_modules(organization_id, module_key, enabled) VALUES ($1, 'inventory', true), ($1, 'procurement', true), ($1, 'finance', true), ($1, 'hr', true), ($1, 'projects', true), ($1, 'assets', true), ($1, 'service', true), ($1, 'manufacturing', true), ($1, 'quality', true), ($1, 'analytics', true), ($1, 'fleet', true), ($1, 'subscriptions', true), ($1, 'documents', true), ($1, 'marketing', true)`, [orgs[name]]);
    // Minimal CRM configuration so the pipeline has stages and lost reasons.
    await pool.query(
      `INSERT INTO crm.records(organization_id, record_type, data) VALUES
        ($1, 'pipeline_stages', '{"name":"New","probability":10,"sequence":1,"active":"Yes"}'),
        ($1, 'pipeline_stages', '{"name":"Proposal","probability":50,"sequence":2,"active":"Yes"}'),
        ($1, 'lost_reasons', '{"name":"Price","active":"Yes"}')`, [orgs[name]]);
  }
  const users = {};
  const mk = async (key, org, role, modules) => {
    const email = `${key}.${tag}@test.orva.local`.toLowerCase();
    const { rows } = await pool.query(`INSERT INTO core.users(email, full_name, password_hash) VALUES ($1, $2, $3) RETURNING id`, [email, `Test ${key}`, hash]);
    await pool.query(`INSERT INTO core.memberships(user_id, organization_id, role) VALUES ($1, $2, $3)`, [rows[0].id, org, role]);
    for (const m of modules) await pool.query(`INSERT INTO core.user_module_access(user_id, organization_id, module_key, can_access) VALUES ($1, $2, $3, true)`, [rows[0].id, org, m]);
    users[key] = { id: rows[0].id, email };
  };
  await mk('adminA', orgs.A, 'admin', []);
  await mk('memberA', orgs.A, 'member', ['crm', 'sales']);
  await mk('memberB', orgs.B, 'member', ['crm', 'sales', 'inventory', 'procurement', 'finance', 'hr', 'projects', 'assets', 'service', 'manufacturing', 'quality', 'analytics', 'fleet', 'subscriptions', 'documents', 'marketing']);
  await mk('devB', orgs.B, 'member', ['projects']);
  await mk('crmOnlyA', orgs.A, 'member', ['crm']);
  await mk('adminB', orgs.B, 'admin', []);
  return {
    tag, password, orgs, users,
    async cleanup() {
      const ids = Object.values(orgs);
      const userIds = Object.values(users).map((u) => u.id);
      // Sales rows reference each other with RESTRICT; remove them explicitly first.
      for (const t of ['payments', 'delivery_lines', 'deliveries']) {
        if (t === 'delivery_lines') await pool.query(`DELETE FROM sales.delivery_lines WHERE delivery_id IN (SELECT id FROM sales.deliveries WHERE organization_id = ANY($1))`, [ids]);
        else await pool.query(`DELETE FROM sales.${t} WHERE organization_id = ANY($1)`, [ids]);
      }
      await pool.query(`DELETE FROM quality.alerts WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM quality.checks WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM manufacturing.orders WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM manufacturing.boms WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM manufacturing.workcenters WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM service.tickets WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM core.email_outbox WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM fleet.vehicles WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM subscriptions.subscriptions WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM subscriptions.rentals WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM assets.assets WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM assets.categories WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM projects.timesheets WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM projects.projects WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM hr.expense_claims WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM hr.leave_requests WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`UPDATE finance.entries SET reversal_of = NULL, reversed_by = NULL WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM finance.entries WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM finance.journals WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM finance.accounts WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM procurement.payments WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`UPDATE procurement.bills SET reversed_bill_id = NULL WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM procurement.bills WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM procurement.receipts WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM procurement.orders WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM procurement.suppliers WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM inventory.stock_moves WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`UPDATE inventory.operations SET backorder_of = NULL WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM inventory.operations WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM inventory.quants WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM inventory.locations WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM inventory.warehouses WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`UPDATE sales.invoices SET reversed_invoice_id = NULL WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM sales.invoices WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM sales.orders WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM sales.quotations WHERE organization_id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM core.organizations WHERE id = ANY($1)`, [ids]);
      await pool.query(`DELETE FROM core.users WHERE id = ANY($1)`, [userIds]);
    },
  };
}

export { pool, closePool };
