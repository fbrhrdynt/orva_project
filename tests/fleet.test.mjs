// Fleet tests: vehicles & drivers, odometer rules, fuel consumption, service
// plans by km, documents & reminders, Finance journals, driver scope, analytics.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Client, createFixture, closePool, pool } from './helpers.mjs';
import { consumption, remindDocuments } from '../apps/module/mod-fleet/api/module.mjs';
import { todayIso } from '../apps/platform/lib/dates.mjs';

let server; let fx; let admin; let member; let adminA;
const ctx = {};
const day = (n) => { const d = new Date(todayIso() + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
before(async () => {
  fx = await createFixture();
  server = await startServer();
  admin = new Client(server.base); await admin.login(fx.users.adminB.email, fx.password);
  member = new Client(server.base); await member.login(fx.users.memberB.email, fx.password);
  adminA = new Client(server.base); await adminA.login(fx.users.adminA.email, fx.password);
});
after(async () => { server?.stop(); await pool.query(`UPDATE core.memberships SET role_id = NULL WHERE organization_id = ANY($1)`, [Object.values(fx.orgs)]); await fx?.cleanup(); await closePool(); });

test('fleet: consumption between full tanks', () => {
  const c = consumption([
    { id: 'a', odometer: 1000, liters: 40, full_tank: true, fill_date: '2026-01-01' },
    { id: 'b', odometer: 1200, liters: 10, full_tank: false, fill_date: '2026-01-05' },
    { id: 'c', odometer: 1500, liters: 30, full_tank: true, fill_date: '2026-01-10' },
    { id: 'x', odometer: null, liters: 5, full_tank: true, fill_date: '2026-01-11' },
    { id: 'd', odometer: 1900, liters: 25, full_tank: true, fill_date: '2026-01-20', status: 'cancelled' },
  ]);
  assert.equal(c.segments.length, 1);
  assert.equal(c.segments[0].km_per_liter, 12.5, '500 km / (10 + 30) l');
  assert.equal(c.average, 12.5);
});

test('fleet: vehicles and drivers', async () => {
  assert.equal((await adminA.get('/api/fleet/vehicles')).status, 403, 'org A does not run Fleet');
  ctx.driver = (await admin.post('/api/hr/employees', { employee_number: 'DRV-01', full_name: 'Pak Sopir', user_id: fx.users.memberB.id, hire_date: '2024-01-01' })).data.data.id;
  const r = await member.post('/api/fleet/vehicles', { plate_number: 'b 1234  xyz', name: 'Toyota Avanza', vehicle_type: 'car', fuel_type: 'gasoline', tank_capacity: 45, initial_odometer: 10000, driver_employee_id: ctx.driver });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  ctx.car = r.data.data.id;
  assert.equal((await member.post('/api/fleet/vehicles', { plate_number: 'B 1234 XYZ', name: 'Duplikat' })).status, 409);
  ctx.truck = (await admin.post('/api/fleet/vehicles', { plate_number: 'L 9001 AB', name: 'Isuzu Elf', vehicle_type: 'truck', fuel_type: 'diesel' })).data.data.id;
  const v = (await member.get(`/api/fleet/vehicles/${ctx.car}`)).data.data;
  assert.equal(v.plate_number, 'B 1234 XYZ');
  assert.equal(v.driver_name, 'Pak Sopir');
  assert.equal(v.driver_user_id, fx.users.memberB.id);
  assert.equal(v.odometer, 10000);
  const list = (await member.get('/api/fleet/vehicles?q=avanza')).data.data;
  assert.equal(list.length, 1);
});

test('fleet: fuel, odometer rules and Finance journal', async () => {
  const fuel = (c, b) => c.post('/api/fleet/fuel', { vehicle_id: ctx.car, ...b });
  assert.equal((await fuel(member, { fill_date: day(-10), odometer: 9000, liters: 30, price_per_liter: 10000 })).status, 422, 'below initial odometer');
  assert.equal((await fuel(member, { fill_date: day(-10), odometer: 10100, liters: 60, price_per_liter: 10000 })).status, 422, 'over tank capacity');
  assert.equal((await fuel(member, { fill_date: day(-10), odometer: 10100, liters: 30, price_per_liter: 10000, payment_method: 'bank' })).status, 403, 'journalling needs approve');
  assert.equal((await fuel(member, { fill_date: day(-10), odometer: 10100, liters: 30, price_per_liter: 10000 })).status, 201);
  assert.equal((await fuel(member, { fill_date: day(-5), odometer: 10050, liters: 20, price_per_liter: 10000 })).status, 422, 'odometer lower than an earlier reading');
  const f2 = await fuel(admin, { fill_date: day(-2), odometer: 10460, liters: 30, total: 300000, station: 'SPBU 34.1', payment_method: 'bank' });
  assert.equal(f2.status, 201, JSON.stringify(f2.data));
  ctx.fuel2 = f2.data.data.id;
  const v = (await member.get(`/api/fleet/vehicles/${ctx.car}`)).data.data;
  assert.equal(v.odometer, 10460);
  assert.equal(v.consumption.average, 12, '360 km / 30 l');
  assert.equal(Number(v.fuel[0].price_per_liter), 10000, 'price derived from total');
  const entry = (await pool.query(`SELECT e.id, e.status FROM finance.entries e WHERE e.organization_id = $1 AND e.source_key = $2`, [fx.orgs.B, `fleet.fuel:${ctx.fuel2}`])).rows[0];
  assert.ok(entry, 'fuel journalled');
  const lines = (await pool.query(`SELECT a.system_key, l.debit, l.credit FROM finance.entry_lines l JOIN finance.accounts a ON a.id = l.account_id WHERE l.entry_id = $1`, [entry.id])).rows;
  assert.equal(Number(lines.find((l) => l.system_key === 'vehicle_expense').debit), 300000);
  assert.equal(Number(lines.find((l) => l.system_key === 'bank').credit), 300000);
  // Odometer reading and cancellation (admin only) reverses the journal.
  assert.equal((await member.post(`/api/fleet/vehicles/${ctx.car}/odometer`, { odometer: 10400 })).status, 422, 'lower than the last reading');
  assert.equal((await member.post(`/api/fleet/vehicles/${ctx.car}/odometer`, { odometer: 10500 })).status, 201);
  assert.equal((await member.post(`/api/fleet/fuel/${ctx.fuel2}/cancel`, { reason: 'x' })).status, 403);
  assert.equal((await admin.post(`/api/fleet/fuel/${ctx.fuel2}/cancel`, { reason: 'Struk ganda' })).status, 200);
  assert.ok((await pool.query(`SELECT 1 FROM finance.entries WHERE organization_id = $1 AND source_key = $2`, [fx.orgs.B, `fleet.fuel:${ctx.fuel2}:reversal`])).rowCount, 'journal reversed');
  const fl = (await admin.get('/api/fleet/fuel?period=all')).data;
  assert.equal(fl.totals.liters, 30, 'cancelled fill not counted');
});

test('fleet: service plan by kilometres', async () => {
  const p = await member.post(`/api/fleet/vehicles/${ctx.car}/plans`, { name: 'Ganti oli', interval_km: 1000, interval_days: 180, last_date: day(-20), last_odometer: 9700 });
  assert.equal(p.status, 201, JSON.stringify(p.data));
  let v = (await member.get(`/api/fleet/vehicles/${ctx.car}`)).data.data;
  let plan = v.plans[0];
  assert.equal(plan.next_km, 10700);
  assert.equal(plan.state, 'soon', '10500 km is within 500 km of 10700');
  await member.post(`/api/fleet/vehicles/${ctx.car}/odometer`, { odometer: 10750 });
  plan = (await member.get(`/api/fleet/vehicles/${ctx.car}`)).data.data.plans[0];
  assert.equal(plan.state, 'overdue');
  assert.equal((await member.get('/api/fleet/overview')).data.data.services_overdue, 1);
  const o = await member.post(`/api/fleet/vehicles/${ctx.car}/services`, { plan_id: plan.id, send_to_workshop: true });
  assert.equal(o.status, 201);
  assert.equal((await member.post(`/api/fleet/vehicles/${ctx.car}/services`, { plan_id: plan.id })).status, 409, 'one open order per plan');
  assert.equal((await member.get(`/api/fleet/vehicles/${ctx.car}`)).data.data.status, 'in_service');
  const done = await admin.post(`/api/fleet/services/${o.data.data.id}/actions/done`, { odometer: 10760, cost: 450000, payment_method: 'cash', vendor: 'Bengkel Jaya' });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  v = (await member.get(`/api/fleet/vehicles/${ctx.car}`)).data.data;
  assert.equal(v.status, 'active', 'back from the workshop');
  assert.equal(v.plans[0].next_km, 11760);
  assert.equal(v.plans[0].state, 'ok');
  assert.equal(v.cost_ytd.service, 450000);
  assert.ok((await pool.query(`SELECT 1 FROM finance.entries WHERE organization_id = $1 AND source_key = $2`, [fx.orgs.B, `fleet.service:${o.data.data.id}`])).rowCount);
});

test('fleet: documents, reminders and renewal', async () => {
  const d = await member.post(`/api/fleet/vehicles/${ctx.car}/documents`, { doc_type: 'tax', number: 'PJK-01', expiry_date: day(10) });
  assert.equal(d.status, 201, JSON.stringify(d.data));
  await member.post(`/api/fleet/vehicles/${ctx.truck}/documents`, { doc_type: 'kir', expiry_date: day(-3) });
  await member.post(`/api/fleet/vehicles/${ctx.truck}/documents`, { doc_type: 'insurance', expiry_date: day(300) });
  const o = (await member.get('/api/fleet/overview')).data.data;
  assert.equal(o.documents_expiring, 1); assert.equal(o.documents_expired, 1);
  const docs = (await member.get('/api/fleet/documents?days=30')).data.data;
  assert.deepEqual(docs.map((x) => x.state), ['expired', 'expiring']);
  await remindDocuments();
  const notes = (await pool.query(`SELECT user_id, title FROM core.notifications WHERE organization_id = $1 AND module_key = 'fleet'`, [fx.orgs.B])).rows;
  assert.ok(notes.some((n) => n.user_id === fx.users.adminB.id && n.title.includes('L 9001 AB')), 'admin notified');
  assert.ok(notes.some((n) => n.user_id === fx.users.memberB.id && n.title.includes('B 1234 XYZ')), 'driver notified');
  const before = notes.length; await remindDocuments();
  assert.equal(Number((await pool.query(`SELECT count(*) FROM core.notifications WHERE organization_id = $1 AND module_key = 'fleet'`, [fx.orgs.B])).rows[0].count), before, 'reminded once');
  assert.equal((await member.post(`/api/fleet/documents/${d.data.data.id}/renew`, { expiry_date: day(5) })).status, 422, 'must extend');
  const r = await admin.post(`/api/fleet/documents/${d.data.data.id}/renew`, { expiry_date: day(375), number: 'PJK-02', cost: 2500000, payment_method: 'bank' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const v = (await member.get(`/api/fleet/vehicles/${ctx.car}`)).data.data;
  assert.deepEqual(v.documents.map((x) => x.state).sort(), ['renewed', 'valid']);
  assert.equal((await member.get('/api/fleet/overview')).data.data.documents_expiring, 0);
});

test('fleet: driver scope, retire, analytics, export', async () => {
  const role = (await pool.query(`INSERT INTO core.security_roles(organization_id, name, code) VALUES ($1, 'Pengemudi', 'driver_${fx.tag}') RETURNING id`, [fx.orgs.B])).rows[0].id;
  for (const p of ['fleet.read', 'fleet.create']) await pool.query(`INSERT INTO core.role_permissions(role_id, permission_key, effect) VALUES ($1, $2, 'allow')`, [role, p]);
  await pool.query(`INSERT INTO core.role_record_scopes(role_id, resource_key, scope_type) VALUES ($1, 'fleet.vehicles', 'own')`, [role]);
  await pool.query(`UPDATE core.memberships SET role_id = $1 WHERE user_id = $2`, [role, fx.users.memberB.id]);
  const list = (await member.get('/api/fleet/vehicles?status=all')).data.data;
  assert.deepEqual(list.map((x) => x.plate_number), ['B 1234 XYZ'], 'driver sees own vehicle only');
  assert.equal((await member.get(`/api/fleet/vehicles/${ctx.truck}`)).status, 404);
  assert.equal((await member.post('/api/fleet/fuel', { vehicle_id: ctx.truck, liters: 10, price_per_liter: 7000 })).status, 404);
  assert.equal((await member.post('/api/fleet/fuel', { vehicle_id: ctx.car, odometer: 10900, liters: 10, price_per_liter: 10000 })).status, 201);
  assert.equal((await member.get('/api/fleet/documents?days=30')).data.data.length, 0, "the truck's KIR is not the driver's");
  await pool.query(`UPDATE core.memberships SET role_id = NULL WHERE user_id = $1`, [fx.users.memberB.id]);
  assert.equal((await member.post(`/api/fleet/vehicles/${ctx.truck}/actions/retire`, { reason: 'x' })).status, 403);
  assert.equal((await admin.post(`/api/fleet/vehicles/${ctx.truck}/actions/retire`, { reason: 'Dijual' })).status, 200);
  assert.equal((await admin.post('/api/fleet/fuel', { vehicle_id: ctx.truck, liters: 10, price_per_liter: 7000 })).status, 409);
  const sec = (await admin.get('/api/analytics/dashboard')).data.data.sections.find((x) => x.module_key === 'fleet');
  assert.ok(sec, 'fleet analytics section');
  assert.equal(sec.kpis.find((k) => k.key === 'fuel').value, 400000, '300k cancelled; 300k + 100k remain');
  assert.equal(sec.kpis.find((k) => k.key === 'cost').value, 400000 + 450000 + 2500000);
  const csv = await admin.get('/api/fleet/export/costs');
  assert.equal(csv.status, 200);
  assert.ok(String(csv.data).includes('B 1234 XYZ') && String(csv.data).includes('Servis'));
  const s = (await admin.get('/api/console/search?q=1234')).data;
  assert.ok(JSON.stringify(s).includes('B 1234 XYZ'), 'global search');
});
