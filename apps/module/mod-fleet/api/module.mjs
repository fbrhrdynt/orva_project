// ORVA Fleet Management: vehicles with their driver (HR employee), odometer
// readings, fuel logs with consumption (km/l between full tanks), service
// plans due by kilometres and/or days, service records, vehicle documents with
// expiry reminders (STNK, pajak, KIR, asuransi) and vehicle history.
//
// Access: read = view; create = fuel, odometer, service orders; update =
// vehicles, complete services, documents; approve = journal costs to Finance,
// retire vehicles, cancel fuel logs. Record scope "fleet.vehicles = own" limits
// a role (drivers) to the vehicles assigned to them.
// Costs with a payment method publish fleet.cost.recorded (Finance journals
// them on "Beban Kendaraan"); a cancelled fuel log publishes fleet.cost.cancelled.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, text, decimal, dateValue, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission, can, recordScope } from '../../../platform/lib/session.mjs';
import { audit, publish, nextNumber } from '../../../platform/lib/audit.mjs';
import { baseCurrency } from '../../../platform/lib/settings.mjs';
import { contract as hr } from '../../mod-hr/api/module.mjs';

export const key = 'fleet';
const M = key;
const TYPES = ['car', 'motorcycle', 'pickup', 'van', 'truck', 'bus', 'heavy_equipment', 'other'];
const FUELS = ['gasoline', 'diesel', 'electric', 'hybrid', 'lpg', 'other'];
const OWNERSHIP = ['owned', 'leased', 'rented', 'employee'];
const SERVICE_TYPES = ['routine', 'repair', 'tire', 'inspection', 'accident', 'other'];
const DOC_TYPES = ['stnk', 'tax', 'kir', 'insurance', 'permit', 'other'];
export const DOC_LABELS = { stnk: 'STNK', tax: 'Pajak kendaraan', kir: 'KIR / uji berkala', insurance: 'Asuransi', permit: 'Izin trayek / operasional', other: 'Dokumen lain' };
const METHODS = ['bank', 'cash', 'payable', 'none'];
const REMIND_DAYS = 30;          // documents expiring within this many days are flagged
const SOON_DAYS = 14; const SOON_KM = 500;
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const today = () => todayIso();
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const plate = (v) => text(v, { label: 'Nomor polisi', max: 20, required: true }).toUpperCase().replace(/\s+/g, ' ');

async function logEvent(db, s, vehicleId, type, summary) {
  await db.query(`INSERT INTO fleet.events(organization_id, vehicle_id, event_type, summary, actor_id) VALUES ($1,$2,$3,$4,$5)`, [s.organization.id, vehicleId, type, String(summary).slice(0, 500), s.user.id]);
}

/** Only roles with Fleet approve may journal costs to Finance. */
function costMethod(s, method, amount) {
  const m = oneOf(method || 'none', METHODS, 'Pencatatan biaya');
  if (!(amount > 0)) return 'none';
  if (m !== 'none' && !can(s, M, 'approve')) fail(403, 'Mencatat biaya ke Finance memerlukan izin approve Fleet. Pilih "Tidak dijurnal".');
  return m;
}
async function recordCost(db, s, { kind, sourceId, date, amount, method, vehicle, description, vendor }) {
  if (method === 'none' || !(amount > 0)) return;
  await publish(db, s, 'fleet.cost.recorded', { kind, source_id: sourceId, date, amount: round2(amount), method, plate_number: vehicle.plate_number, vehicle_id: vehicle.id, description, vendor: vendor || '', link: `/fleet/vehicles/${vehicle.id}` });
}

// ---------------------------------------------------------------- vehicles
const VEHICLE_SELECT = `SELECT v.*,
    GREATEST(v.initial_odometer, COALESCE((SELECT max(r.odometer) FROM fleet.odometer_readings r WHERE r.vehicle_id = v.id), 0)) AS odometer,
    (SELECT max(r.reading_date) FROM fleet.odometer_readings r WHERE r.vehicle_id = v.id) AS odometer_date
  FROM fleet.vehicles v`;
const ownFilter = (s) => (recordScope(s, 'fleet.vehicles') === 'own' ? s.user.id : null);
/** Ids of the vehicles a role limited to its own vehicles may see (null = all). */
async function ownVehicleIds(s) {
  const own = ownFilter(s);
  if (!own) return null;
  const { rows } = await pool.query(`SELECT id FROM fleet.vehicles WHERE organization_id = $1 AND driver_user_id = $2`, [s.organization.id, own]);
  return new Set(rows.map((r) => r.id));
}

async function loadVehicle(db, s, id, lock = false) {
  const { rows } = await db.query(`${VEHICLE_SELECT} WHERE v.id = $1 AND v.organization_id = $2 ${lock ? 'FOR UPDATE OF v' : ''}`, [requireUuid(id, 'Kendaraan'), s.organization.id]);
  const v = rows[0];
  const own = ownFilter(s);
  if (!v || (own && v.driver_user_id !== own)) fail(404, 'Kendaraan tidak ditemukan.');
  return { ...v, odometer: Number(v.odometer) };
}

async function listVehicles(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id]; const where = ['v.organization_id = $1'];
  const add = (sql, val) => { values.push(val); where.push(sql.replaceAll('?', `$${values.length}`)); };
  const status = url.searchParams.get('status') || 'active';
  if (status === 'active') where.push(`v.status IN ('active','in_service')`);
  else if (status !== 'all') add('v.status = ?', oneOf(status, ['active', 'in_service', 'inactive', 'retired'], 'Status'));
  const type = url.searchParams.get('type'); if (type) add('v.vehicle_type = ?', oneOf(type, TYPES, 'Jenis'));
  const own = ownFilter(s); if (own) add('v.driver_user_id = ?', own);
  const q = (url.searchParams.get('q') || '').trim();
  if (q) add(`(v.plate_number ILIKE '%' || ? || '%' OR v.name ILIKE '%' || ? || '%' OR v.driver_name ILIKE '%' || ? || '%' OR v.location ILIKE '%' || ? || '%')`, q);
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM fleet.vehicles v WHERE ${w}`, values),
    pool.query(`SELECT x.*, (SELECT count(*) FROM fleet.documents d WHERE d.vehicle_id = x.id AND d.replaced_by IS NULL AND d.expiry_date <= CURRENT_DATE + ${REMIND_DAYS}) AS documents_due
                  FROM (${VEHICLE_SELECT} WHERE ${w}) x ORDER BY x.plate_number LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  const plans = await duePlans(s, rows.rows.map((v) => v.id));
  return { data: rows.rows.map((v) => ({ ...v, odometer: Number(v.odometer), services_due: plans.filter((p) => p.vehicle_id === v.id && p.state !== 'ok').length })), pagination: pagination(page, limit, Number(count.rows[0].n)) };
}

async function vehicleFields(db, s, b) {
  const v = {
    plate_number: plate(b.plate_number), name: text(b.name, { label: 'Nama kendaraan', max: 160, required: true }),
    vehicle_type: oneOf(b.vehicle_type || 'car', TYPES, 'Jenis kendaraan'), brand: text(b.brand, { label: 'Merek', max: 80 }), model: text(b.model, { label: 'Model', max: 80 }),
    year: b.year ? Number.parseInt(b.year, 10) : null, color: text(b.color, { label: 'Warna', max: 40 }),
    chassis_number: text(b.chassis_number, { label: 'Nomor rangka', max: 60 }).toUpperCase(), engine_number: text(b.engine_number, { label: 'Nomor mesin', max: 60 }).toUpperCase(),
    fuel_type: oneOf(b.fuel_type || 'gasoline', FUELS, 'Bahan bakar'), tank_capacity: b.tank_capacity ? decimal(b.tank_capacity, { label: 'Kapasitas tangki', min: 0, max: 5000, places: 2 }) : null,
    ownership: oneOf(b.ownership || 'owned', OWNERSHIP, 'Kepemilikan'), asset_code: text(b.asset_code, { label: 'Kode aset', max: 40 }).toUpperCase(),
    location: text(b.location, { label: 'Pool / lokasi', max: 200 }), notes: text(b.notes, { label: 'Catatan', max: 5000 }),
    driver_employee_id: null, driver_user_id: null, driver_name: '',
  };
  if (v.year !== null && !(v.year >= 1950 && v.year <= 2100)) fail(422, 'Tahun kendaraan tidak valid.');
  if (b.driver_employee_id) {
    const e = (await hr.activeEmployees(s.organization.id, '', db)).find((x) => x.id === b.driver_employee_id);
    if (!e) fail(422, 'Pengemudi harus karyawan aktif di HR.');
    Object.assign(v, { driver_employee_id: e.id, driver_user_id: e.user_id || null, driver_name: e.full_name });
  } else v.driver_name = text(b.driver_name, { label: 'Pengemudi', max: 160 });
  return v;
}

async function saveVehicle(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const v = await vehicleFields(client, s, b);
    const dup = await client.query(`SELECT 1 FROM fleet.vehicles WHERE organization_id = $1 AND plate_number = $2 AND id <> COALESCE($3::uuid, '00000000-0000-0000-0000-000000000000')`, [s.organization.id, v.plate_number, id || null]);
    if (dup.rowCount) fail(409, `Nomor polisi ${v.plate_number} sudah terdaftar.`);
    const cols = Object.keys(v);
    if (id) {
      const old = await loadVehicle(client, s, id, true);
      if (old.status === 'retired') fail(409, 'Kendaraan yang sudah dipensiunkan tidak dapat diubah.');
      await client.query(`UPDATE fleet.vehicles SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...cols.map((c) => v[c])]);
      if ((old.driver_name || '') !== v.driver_name) await logEvent(client, s, id, 'driver', `Pengemudi: ${old.driver_name || '—'} → ${v.driver_name || '—'}`);
      if (old.plate_number !== v.plate_number) await logEvent(client, s, id, 'plate', `Nomor polisi: ${old.plate_number} → ${v.plate_number}`);
      return { data: { id } };
    }
    const initial = decimal(b.initial_odometer, { label: 'Odometer awal', min: 0, max: 1e8, places: 1 });
    const { rows } = await client.query(`INSERT INTO fleet.vehicles(organization_id, initial_odometer, created_by, ${cols.join(', ')}) VALUES ($1,$2,$3,${cols.map((_, i) => `$${i + 4}`).join(',')}) RETURNING id`,
      [s.organization.id, initial, s.user.id, ...cols.map((c) => v[c])]);
    await logEvent(client, s, rows[0].id, 'created', `Kendaraan ${v.plate_number} didaftarkan (odometer ${initial.toLocaleString('id-ID')} km)`);
    await audit(client, s, { action: 'CREATE', resourceType: 'fleet.vehicle', resourceId: rows[0].id, summary: `Registered vehicle ${v.plate_number}`, moduleKey: M });
    return { status: 201, body: { data: { id: rows[0].id } } };
  });
}

async function getVehicle(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const v = await loadVehicle(pool, s, id);
  const [fuel, services, docs, readings, events, costs] = await Promise.all([
    pool.query(`SELECT * FROM fleet.fuel_logs WHERE vehicle_id = $1 ORDER BY fill_date DESC, odometer DESC NULLS LAST, created_at DESC LIMIT 200`, [id]),
    pool.query(`SELECT * FROM fleet.services WHERE vehicle_id = $1 ORDER BY (status = 'open') DESC, COALESCE(done_date, scheduled_date) DESC LIMIT 200`, [id]),
    pool.query(`SELECT * FROM fleet.documents WHERE vehicle_id = $1 ORDER BY (replaced_by IS NULL) DESC, expiry_date`, [id]),
    pool.query(`SELECT r.*, u.full_name AS created_by_name FROM fleet.odometer_readings r LEFT JOIN core.users u ON u.id = r.created_by WHERE r.vehicle_id = $1 ORDER BY r.reading_date DESC, r.odometer DESC LIMIT 100`, [id]),
    pool.query(`SELECT e.id, e.event_type, e.summary, e.created_at, u.full_name AS actor_name FROM fleet.events e LEFT JOIN core.users u ON u.id = e.actor_id WHERE e.vehicle_id = $1 ORDER BY e.created_at DESC LIMIT 100`, [id]),
    pool.query(`SELECT COALESCE((SELECT sum(total) FROM fleet.fuel_logs WHERE vehicle_id = $1 AND status = 'posted' AND fill_date >= date_trunc('year', CURRENT_DATE)), 0) AS fuel,
                       COALESCE((SELECT sum(cost) FROM fleet.services WHERE vehicle_id = $1 AND status = 'done' AND done_date >= date_trunc('year', CURRENT_DATE)), 0) AS service,
                       COALESCE((SELECT sum(cost) FROM fleet.documents WHERE vehicle_id = $1 AND COALESCE(issued_date, created_at::date) >= date_trunc('year', CURRENT_DATE)), 0) AS documents`, [id]),
  ]);
  const plans = await duePlans(s, [id], v.odometer);
  const c = costs.rows[0];
  return {
    data: {
      ...v, fuel: fuel.rows, consumption: consumption(fuel.rows), services: services.rows, plans, documents: docs.rows.map(docState), readings: readings.rows, events: events.rows,
      cost_ytd: { fuel: Number(c.fuel), service: Number(c.service), documents: Number(c.documents), total: round2(Number(c.fuel) + Number(c.service) + Number(c.documents)) },
      currency: await baseCurrency(s.organization.id), can_approve: can(s, M, 'approve'),
    },
  };
}

async function vehicleAction(req, url, { id, action }) {
  const s = await requirePermission(req, M, action === 'retire' ? 'approve' : 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const v = await loadVehicle(client, s, id, true);
    if (action === 'retire') {
      if (v.status === 'retired') fail(409, 'Kendaraan sudah dipensiunkan.');
      const reason = text(b.reason, { label: 'Alasan', max: 500, required: true });
      await client.query(`UPDATE fleet.vehicles SET status = 'retired', retired_at = $2, retire_reason = $3, updated_at = now() WHERE id = $1`, [id, dateValue(b.date, { label: 'Tanggal' }) || today(), reason]);
      await client.query(`UPDATE fleet.service_plans SET active = false WHERE vehicle_id = $1`, [id]);
      await logEvent(client, s, id, 'retired', `Dipensiunkan: ${reason}`);
      await audit(client, s, { action: 'UPDATE', resourceType: 'fleet.vehicle', resourceId: id, summary: `Retired vehicle ${v.plate_number}`, moduleKey: M });
    } else {
      const to = { activate: 'active', inactivate: 'inactive' }[action];
      if (!to) fail(404, 'Aksi tidak dikenal.');
      if (v.status === 'retired') fail(409, 'Kendaraan sudah dipensiunkan.');
      await client.query(`UPDATE fleet.vehicles SET status = $2, updated_at = now() WHERE id = $1`, [id, to]);
      await logEvent(client, s, id, 'status', to === 'active' ? 'Diaktifkan kembali' : 'Dinonaktifkan sementara');
    }
    return { data: { id } };
  });
}

// ---------------------------------------------------------------- odometer
/** A reading must not be lower than an earlier reading nor higher than a later one. */
async function assertOdometer(db, vehicle, date, value) {
  if (value === null || value === undefined) return;
  if (value < Number(vehicle.initial_odometer)) fail(422, `Odometer ${value.toLocaleString('id-ID')} km lebih kecil dari odometer awal kendaraan (${Number(vehicle.initial_odometer).toLocaleString('id-ID')} km).`);
  const { rows } = await db.query(`SELECT (SELECT max(odometer) FROM fleet.odometer_readings WHERE vehicle_id = $1 AND reading_date <= $2) AS before,
                                          (SELECT min(odometer) FROM fleet.odometer_readings WHERE vehicle_id = $1 AND reading_date > $2) AS after`, [vehicle.id, date]);
  const { before, after } = rows[0];
  if (before !== null && value < Number(before)) fail(422, `Odometer ${value.toLocaleString('id-ID')} km lebih kecil dari pencatatan sebelumnya (${Number(before).toLocaleString('id-ID')} km).`);
  if (after !== null && value > Number(after)) fail(422, `Odometer ${value.toLocaleString('id-ID')} km lebih besar dari pencatatan setelah tanggal ini (${Number(after).toLocaleString('id-ID')} km).`);
}
async function addReading(db, s, vehicle, date, value, source, sourceId = null, note = '') {
  if (value === null || value === undefined) return;
  await assertOdometer(db, vehicle, date, value);
  await db.query(`INSERT INTO fleet.odometer_readings(organization_id, vehicle_id, reading_date, odometer, source, source_id, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [s.organization.id, vehicle.id, date, value, source, sourceId, note, s.user.id]);
}
async function postReading(req, url, { id }) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const v = await loadVehicle(client, s, id, true);
    if (v.status === 'retired') fail(409, 'Kendaraan sudah dipensiunkan.');
    const date = dateValue(b.date, { label: 'Tanggal' }) || today();
    if (date > today()) fail(422, 'Tanggal pencatatan tidak boleh di masa depan.');
    const value = decimal(b.odometer, { label: 'Odometer', min: 0, max: 1e8, places: 1, required: true });
    await addReading(client, s, v, date, value, 'manual', null, text(b.note, { label: 'Catatan', max: 300 }));
    return { status: 201, body: { data: { odometer: value } } };
  });
}

// -------------------------------------------------------------------- fuel
/** km/l between consecutive full tanks: distance / litres filled after the previous full tank. */
export function consumption(logs) {
  const fills = logs.filter((l) => l.status !== 'cancelled' && l.odometer !== null).map((l) => ({ ...l, odometer: Number(l.odometer), liters: Number(l.liters) }))
    .sort((a, b) => a.odometer - b.odometer || String(a.fill_date).localeCompare(String(b.fill_date)));
  const segments = []; let start = null; let liters = 0;
  for (const f of fills) {
    if (start === null) { if (f.full_tank) start = f; continue; }
    liters += f.liters;
    if (f.full_tank) {
      const km = f.odometer - start.odometer;
      if (km > 0 && liters > 0) segments.push({ to_log: f.id, date: f.fill_date, km, liters: round2(liters), km_per_liter: round2(km / liters) });
      start = f; liters = 0;
    }
  }
  const km = segments.reduce((t, x) => t + x.km, 0); const lt = segments.reduce((t, x) => t + x.liters, 0);
  return { average: lt ? round2(km / lt) : null, km, liters: round2(lt), segments };
}

async function listFuel(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id]; const where = ['f.organization_id = $1'];
  const add = (sql, val) => { values.push(val); where.push(sql.replaceAll('?', `$${values.length}`)); };
  const vid = url.searchParams.get('vehicle_id'); if (vid) add('f.vehicle_id = ?', requireUuid(vid, 'Kendaraan'));
  const period = url.searchParams.get('period') || 'all';
  const start = { month: `${today().slice(0, 7)}-01`, quarter: addDays(today(), -90), year: `${today().slice(0, 4)}-01-01` }[period];
  if (start) add('f.fill_date >= ?', start);
  const from = url.searchParams.get('from'); if (from) add('f.fill_date >= ?', dateValue(from, { label: 'Dari' }));
  const to = url.searchParams.get('to'); if (to) add('f.fill_date <= ?', dateValue(to, { label: 'Sampai' }));
  const own = ownFilter(s); if (own) add('v.driver_user_id = ?', own);
  const q = (url.searchParams.get('q') || '').trim(); if (q) add(`(v.plate_number ILIKE '%' || ? || '%' OR f.station ILIKE '%' || ? || '%' OR f.driver_name ILIKE '%' || ? || '%' OR f.receipt_number ILIKE '%' || ? || '%')`, q);
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n, COALESCE(sum(f.total) FILTER (WHERE f.status = 'posted'), 0) AS total, COALESCE(sum(f.liters) FILTER (WHERE f.status = 'posted'), 0) AS liters FROM fleet.fuel_logs f JOIN fleet.vehicles v ON v.id = f.vehicle_id WHERE ${w}`, values),
    pool.query(`SELECT f.*, v.plate_number, v.name AS vehicle_name FROM fleet.fuel_logs f JOIN fleet.vehicles v ON v.id = f.vehicle_id WHERE ${w} ORDER BY f.fill_date DESC, f.created_at DESC LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  const c = count.rows[0];
  return { data: rows.rows, pagination: pagination(page, limit, Number(c.n)), totals: { total: Number(c.total), liters: Number(c.liters) } };
}

async function createFuel(req) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const v = await loadVehicle(client, s, b.vehicle_id, true);
    if (v.status === 'retired') fail(409, 'Kendaraan sudah dipensiunkan.');
    const date = dateValue(b.fill_date, { label: 'Tanggal' }) || today();
    if (date > today()) fail(422, 'Tanggal pengisian tidak boleh di masa depan.');
    const liters = decimal(b.liters, { label: 'Liter', min: 0.01, max: 100000, places: 2, required: true });
    let price = decimal(b.price_per_liter, { label: 'Harga per liter', min: 0, max: 1e9, places: 2 });
    let total = b.total !== undefined && b.total !== null && b.total !== '' ? decimal(b.total, { label: 'Total', min: 0, max: 1e13, places: 2 }) : round2(liters * price);
    if (!price && total) price = round2(total / liters);
    if (!total) fail(422, 'Isi harga per liter atau total pembayaran.');
    const odometer = b.odometer === undefined || b.odometer === null || b.odometer === '' ? null : decimal(b.odometer, { label: 'Odometer', min: 0, max: 1e8, places: 1 });
    if (v.tank_capacity && liters > Number(v.tank_capacity) * 1.05) fail(422, `Pengisian ${liters} liter melebihi kapasitas tangki ${Number(v.tank_capacity)} liter.`);
    const method = costMethod(s, b.payment_method, total);
    const { rows } = await client.query(
      `INSERT INTO fleet.fuel_logs(organization_id, vehicle_id, fill_date, odometer, liters, price_per_liter, total, full_tank, station, driver_name, payment_method, receipt_number, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [s.organization.id, v.id, date, odometer, liters, price, total, b.full_tank !== false, text(b.station, { label: 'SPBU', max: 160 }), text(b.driver_name, { label: 'Pengemudi', max: 160 }) || v.driver_name || s.user.full_name,
        method, text(b.receipt_number, { label: 'Nomor struk', max: 60 }), text(b.notes, { label: 'Catatan', max: 500 }), s.user.id]);
    await addReading(client, s, v, date, odometer, 'fuel', rows[0].id);
    await recordCost(client, s, { kind: 'fuel', sourceId: rows[0].id, date, amount: total, method, vehicle: v, description: `BBM ${v.plate_number} ${liters} L`, vendor: b.station });
    return { status: 201, body: { data: { id: rows[0].id, total } } };
  });
}

async function cancelFuel(req, url, { id }) {
  const s = await requirePermission(req, M, 'approve');
  const b = await readJson(req);
  return tx(async (client) => {
    const f = (await client.query(`SELECT * FROM fleet.fuel_logs WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [requireUuid(id, 'Pengisian BBM'), s.organization.id])).rows[0];
    if (!f) fail(404, 'Pengisian BBM tidak ditemukan.');
    if (f.status === 'cancelled') fail(409, 'Pengisian BBM sudah dibatalkan.');
    const v = await loadVehicle(client, s, f.vehicle_id);
    const reason = text(b.reason, { label: 'Alasan', max: 500, required: true });
    await client.query(`UPDATE fleet.fuel_logs SET status = 'cancelled', notes = left(notes || ' [dibatalkan: ' || $2 || ']', 500) WHERE id = $1`, [id, reason]);
    await client.query(`DELETE FROM fleet.odometer_readings WHERE source = 'fuel' AND source_id = $1`, [id]);
    if (f.payment_method !== 'none') await publish(client, s, 'fleet.cost.cancelled', { kind: 'fuel', source_id: id, reason, link: `/fleet/vehicles/${v.id}` });
    await logEvent(client, s, v.id, 'fuel', `Pengisian BBM ${f.fill_date} dibatalkan: ${reason}`);
    return { data: { id } };
  });
}

// ---------------------------------------------------------------- services
/** Service plans with their due state ('overdue' | 'soon' | 'ok') by date and kilometres. */
async function duePlans(s, vehicleIds = null, odometer = null) {
  const values = [s.organization.id]; let extra = '';
  if (vehicleIds) { if (!vehicleIds.length) return []; values.push(vehicleIds); extra = `AND p.vehicle_id = ANY($2::uuid[])`; }
  const { rows } = await pool.query(
    `SELECT p.*, v.plate_number, v.name AS vehicle_name,
            GREATEST(v.initial_odometer, COALESCE((SELECT max(r.odometer) FROM fleet.odometer_readings r WHERE r.vehicle_id = v.id), 0)) AS current_odometer,
            (SELECT x.id FROM fleet.services x WHERE x.plan_id = p.id AND x.status = 'open' LIMIT 1) AS open_service_id
       FROM fleet.service_plans p JOIN fleet.vehicles v ON v.id = p.vehicle_id
      WHERE p.organization_id = $1 AND p.active AND v.status <> 'retired' ${extra} ORDER BY v.plate_number, p.name`, values);
  const t = today();
  return rows.map((p) => {
    const odo = odometer ?? Number(p.current_odometer);
    const nextDate = p.interval_days ? addDays(String(p.last_date).slice(0, 10), p.interval_days) : null;
    const nextKm = p.interval_km ? round2(Number(p.last_odometer) + Number(p.interval_km)) : null;
    const overdue = (nextDate && nextDate <= t) || (nextKm !== null && odo >= nextKm);
    const soon = (nextDate && nextDate <= addDays(t, SOON_DAYS)) || (nextKm !== null && odo >= nextKm - SOON_KM);
    return { ...p, current_odometer: Number(odo), next_date: nextDate, next_km: nextKm, km_left: nextKm === null ? null : round2(nextKm - odo), state: overdue ? 'overdue' : soon ? 'soon' : 'ok' };
  });
}

async function savePlan(req, url, { id, plan_id: planId }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  const name = text(b.name, { label: 'Nama servis', max: 160, required: true });
  const km = b.interval_km ? decimal(b.interval_km, { label: 'Interval km', min: 1, max: 1e6, places: 1 }) : null;
  const days = b.interval_days ? Number.parseInt(b.interval_days, 10) : null;
  if (days !== null && !(days >= 1 && days <= 3650)) fail(422, 'Interval hari harus 1–3650.');
  if (!km && !days) fail(422, 'Isi interval kilometer dan/atau hari.');
  if (planId) {
    const r = await pool.query(`UPDATE fleet.service_plans p SET name = $3, interval_km = $4, interval_days = $5, active = $6 FROM fleet.vehicles v
                                 WHERE p.id = $1 AND p.organization_id = $2 AND v.id = p.vehicle_id AND ($7::uuid IS NULL OR v.driver_user_id = $7) RETURNING p.id`,
      [requireUuid(planId, 'Rencana'), s.organization.id, name, km, days, b.active !== false, ownFilter(s)]);
    if (!r.rowCount) fail(404, 'Rencana servis tidak ditemukan.');
    return { data: { id: planId } };
  }
  const v = await loadVehicle(pool, s, id);
  if (v.status === 'retired') fail(409, 'Kendaraan sudah dipensiunkan.');
  const lastDate = dateValue(b.last_date, { label: 'Terakhir servis' }) || today();
  const lastKm = b.last_odometer === undefined || b.last_odometer === '' || b.last_odometer === null ? v.odometer : decimal(b.last_odometer, { label: 'Odometer terakhir servis', min: 0, max: 1e8, places: 1 });
  const r = await pool.query(`INSERT INTO fleet.service_plans(organization_id, vehicle_id, name, interval_km, interval_days, last_date, last_odometer) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [s.organization.id, v.id, name, km, days, lastDate, lastKm]);
  await logEvent(pool, s, v.id, 'plan', `Rencana servis "${name}" setiap ${[km ? `${km.toLocaleString('id-ID')} km` : '', days ? `${days} hari` : ''].filter(Boolean).join(' / ')}`);
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}

async function createService(req, url, { id }) {
  const s = await requirePermission(req, M, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const v = await loadVehicle(client, s, id, true);
    if (v.status === 'retired') fail(409, 'Kendaraan sudah dipensiunkan.');
    let plan = null;
    if (b.plan_id) {
      plan = (await client.query(`SELECT * FROM fleet.service_plans WHERE id = $1 AND vehicle_id = $2`, [requireUuid(b.plan_id, 'Rencana'), v.id])).rows[0];
      if (!plan) fail(404, 'Rencana servis tidak ditemukan.');
      if ((await client.query(`SELECT 1 FROM fleet.services WHERE plan_id = $1 AND status = 'open'`, [plan.id])).rowCount) fail(409, 'Sudah ada order servis terbuka untuk rencana ini.');
    }
    const number = await nextNumber(client, s.organization.id, 'fleet.service', { prefix: 'SRV' });
    const { rows } = await client.query(
      `INSERT INTO fleet.services(organization_id, vehicle_id, plan_id, number, service_type, title, description, vendor, scheduled_date, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [s.organization.id, v.id, plan?.id || null, number, plan ? 'routine' : oneOf(b.service_type || 'repair', SERVICE_TYPES, 'Jenis servis'),
        plan ? plan.name : text(b.title, { label: 'Pekerjaan', max: 200, required: true }), text(b.description, { label: 'Deskripsi', max: 5000 }),
        text(b.vendor, { label: 'Bengkel', max: 200 }), dateValue(b.scheduled_date, { label: 'Tanggal' }) || today(), s.user.id]);
    if (b.send_to_workshop) await client.query(`UPDATE fleet.vehicles SET status = 'in_service', updated_at = now() WHERE id = $1 AND status = 'active'`, [v.id]);
    await logEvent(client, s, v.id, 'service', `Order servis ${number}: ${plan ? plan.name : b.title}`);
    return { status: 201, body: { data: { id: rows[0].id, number } } };
  });
}

async function serviceAction(req, url, { id, action }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const sv = (await client.query(`SELECT * FROM fleet.services WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [requireUuid(id, 'Servis'), s.organization.id])).rows[0];
    if (!sv) fail(404, 'Order servis tidak ditemukan.');
    const v = await loadVehicle(client, s, sv.vehicle_id, true);
    if (sv.status !== 'open') fail(409, 'Order servis sudah ditutup.');
    const backInUse = async () => { if (v.status === 'in_service' && !(await client.query(`SELECT 1 FROM fleet.services WHERE vehicle_id = $1 AND status = 'open' AND id <> $2`, [v.id, id])).rowCount) await client.query(`UPDATE fleet.vehicles SET status = 'active', updated_at = now() WHERE id = $1`, [v.id]); };
    if (action === 'cancel') {
      await client.query(`UPDATE fleet.services SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      await backInUse();
      await logEvent(client, s, v.id, 'service', `Order servis ${sv.number} dibatalkan`);
      return { data: { id } };
    }
    oneOf(action, ['done'], 'Aksi');
    const done = dateValue(b.done_date, { label: 'Tanggal selesai' }) || today();
    if (done > today()) fail(422, 'Tanggal selesai tidak boleh di masa depan.');
    const odometer = b.odometer === undefined || b.odometer === null || b.odometer === '' ? null : decimal(b.odometer, { label: 'Odometer', min: 0, max: 1e8, places: 1 });
    const cost = decimal(b.cost, { label: 'Biaya', min: 0, max: 1e13, places: 2 });
    const method = costMethod(s, b.payment_method, cost);
    await client.query(`UPDATE fleet.services SET status = 'done', done_date = $2, odometer = $3, cost = $4, payment_method = $5, vendor = $6, description = $7, downtime_days = $8, updated_at = now() WHERE id = $1`,
      [id, done, odometer, cost, method, text(b.vendor ?? sv.vendor, { label: 'Bengkel', max: 200 }), text(b.description ?? sv.description, { label: 'Catatan', max: 5000 }), decimal(b.downtime_days, { label: 'Hari tidak beroperasi', min: 0, max: 3650, places: 1 })]);
    await addReading(client, s, v, done, odometer, 'service', id);
    if (sv.plan_id) await client.query(`UPDATE fleet.service_plans SET last_date = $2, last_odometer = COALESCE($3, (SELECT GREATEST(initial_odometer, COALESCE((SELECT max(odometer) FROM fleet.odometer_readings WHERE vehicle_id = $4), 0)) FROM fleet.vehicles WHERE id = $4)) WHERE id = $1`, [sv.plan_id, done, odometer, v.id]);
    await backInUse();
    await recordCost(client, s, { kind: 'service', sourceId: id, date: done, amount: cost, method, vehicle: v, description: `Servis ${v.plate_number}: ${sv.title}`, vendor: b.vendor || sv.vendor });
    await logEvent(client, s, v.id, 'service', `Servis selesai ${sv.number}: ${sv.title}${cost ? ` (biaya ${cost.toLocaleString('id-ID')})` : ''}`);
    return { data: { id } };
  });
}

async function listServices(req) {
  const s = await requirePermission(req, M, 'read');
  const own = ownFilter(s);
  const [plans, services] = await Promise.all([
    duePlans(s),
    pool.query(`SELECT x.*, v.plate_number, v.name AS vehicle_name FROM fleet.services x JOIN fleet.vehicles v ON v.id = x.vehicle_id
                 WHERE x.organization_id = $1 AND ($2::uuid IS NULL OR v.driver_user_id = $2) AND (x.status = 'open' OR COALESCE(x.done_date, x.scheduled_date) >= CURRENT_DATE - 90)
                 ORDER BY (x.status = 'open') DESC, COALESCE(x.done_date, x.scheduled_date) DESC LIMIT 300`, [s.organization.id, own]),
  ]);
  const ids = await ownVehicleIds(s);
  return { data: { plans: plans.filter((p) => p.state !== 'ok' && (!ids || ids.has(p.vehicle_id))), services: services.rows, today: today() } };
}

// --------------------------------------------------------------- documents
const docState = (d) => {
  const t = today();
  const state = d.replaced_by ? 'renewed' : d.expiry_date < t ? 'expired' : d.expiry_date <= addDays(t, REMIND_DAYS) ? 'expiring' : 'valid';
  return { ...d, state, days_left: Math.round((Date.parse(d.expiry_date) - Date.parse(t)) / 86400000) };
};
function docFields(s, b) {
  const v = {
    doc_type: oneOf(b.doc_type, DOC_TYPES, 'Jenis dokumen'), name: text(b.name, { label: 'Nama dokumen', max: 160 }), number: text(b.number, { label: 'Nomor', max: 80 }),
    issuer: text(b.issuer, { label: 'Penerbit / asuradur', max: 160 }), issued_date: dateValue(b.issued_date, { label: 'Tanggal terbit' }),
    expiry_date: dateValue(b.expiry_date, { label: 'Berlaku sampai', required: true }), notes: text(b.notes, { label: 'Catatan', max: 500 }),
  };
  if (v.issued_date && v.issued_date > v.expiry_date) fail(422, 'Tanggal terbit setelah tanggal berakhir.');
  if (!v.name) v.name = DOC_LABELS[v.doc_type];
  return v;
}
async function addDocument(client, s, v, b, renewOf = null) {
  const f = docFields(s, b);
  const cost = decimal(b.cost, { label: 'Biaya', min: 0, max: 1e13, places: 2 });
  const method = costMethod(s, b.payment_method, cost);
  const { rows } = await client.query(
    `INSERT INTO fleet.documents(organization_id, vehicle_id, doc_type, name, number, issuer, issued_date, expiry_date, cost, payment_method, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [s.organization.id, v.id, f.doc_type, f.name, f.number, f.issuer, f.issued_date, f.expiry_date, cost, method, f.notes, s.user.id]);
  if (renewOf) await client.query(`UPDATE fleet.documents SET replaced_by = $2 WHERE id = $1`, [renewOf, rows[0].id]);
  await recordCost(client, s, { kind: 'document', sourceId: rows[0].id, date: f.issued_date || today(), amount: cost, method, vehicle: v, description: `${f.name} ${v.plate_number}`, vendor: f.issuer });
  await logEvent(client, s, v.id, 'document', `${renewOf ? 'Perpanjangan' : 'Dokumen'} ${f.name}${f.number ? ' ' + f.number : ''} berlaku s.d. ${f.expiry_date}`);
  return rows[0].id;
}
async function createDocument(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const v = await loadVehicle(client, s, id, true);
    if (v.status === 'retired') fail(409, 'Kendaraan sudah dipensiunkan.');
    return { status: 201, body: { data: { id: await addDocument(client, s, v, b) } } };
  });
}
async function renewDocument(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const d = (await client.query(`SELECT * FROM fleet.documents WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [requireUuid(id, 'Dokumen'), s.organization.id])).rows[0];
    if (!d) fail(404, 'Dokumen tidak ditemukan.');
    if (d.replaced_by) fail(409, 'Dokumen ini sudah diperpanjang.');
    const v = await loadVehicle(client, s, d.vehicle_id, true);
    const nb = { doc_type: d.doc_type, name: d.name, issuer: d.issuer, ...b };
    if (dateValue(nb.expiry_date, { label: 'Berlaku sampai', required: true }) <= String(d.expiry_date).slice(0, 10)) fail(422, 'Masa berlaku baru harus setelah masa berlaku lama.');
    return { status: 201, body: { data: { id: await addDocument(client, s, v, nb, d.id) } } };
  });
}
async function updateDocument(req, url, { id }) {
  const s = await requirePermission(req, M, 'update');
  const b = await readJson(req);
  const f = docFields(s, b);
  const r = await pool.query(`UPDATE fleet.documents d SET doc_type = $3, name = $4, number = $5, issuer = $6, issued_date = $7, expiry_date = $8, notes = $9, reminded_at = NULL FROM fleet.vehicles v
                               WHERE d.id = $1 AND d.organization_id = $2 AND v.id = d.vehicle_id AND ($10::uuid IS NULL OR v.driver_user_id = $10) RETURNING d.id`,
    [requireUuid(id, 'Dokumen'), s.organization.id, f.doc_type, f.name, f.number, f.issuer, f.issued_date, f.expiry_date, f.notes, ownFilter(s)]);
  if (!r.rowCount) fail(404, 'Dokumen tidak ditemukan.');
  return { data: { id } };
}
async function listDocuments(req, url) {
  const s = await requirePermission(req, M, 'read');
  const days = Math.min(Number.parseInt(url.searchParams.get('days') || '60', 10) || 60, 3650);
  const { rows } = await pool.query(
    `SELECT d.*, v.plate_number, v.name AS vehicle_name, v.driver_name FROM fleet.documents d JOIN fleet.vehicles v ON v.id = d.vehicle_id
      WHERE d.organization_id = $1 AND d.replaced_by IS NULL AND v.status <> 'retired' AND d.expiry_date <= CURRENT_DATE + $2::int AND ($3::uuid IS NULL OR v.driver_user_id = $3)
      ORDER BY d.expiry_date, v.plate_number`, [s.organization.id, days, ownFilter(s)]);
  return { data: rows.map(docState), days };
}

// ---------------------------------------------------------------- overview
async function computeOverview(s) {
  const org = s.organization.id; const own = ownFilter(s);
  const { rows } = await pool.query(
    `SELECT count(*) FILTER (WHERE v.status = 'active') AS active, count(*) FILTER (WHERE v.status = 'in_service') AS in_service,
            count(*) FILTER (WHERE v.status = 'inactive') AS inactive,
            (SELECT count(*) FROM fleet.documents d JOIN fleet.vehicles x ON x.id = d.vehicle_id WHERE d.organization_id = $1 AND d.replaced_by IS NULL AND x.status <> 'retired' AND d.expiry_date < CURRENT_DATE AND ($2::uuid IS NULL OR x.driver_user_id = $2)) AS documents_expired,
            (SELECT count(*) FROM fleet.documents d JOIN fleet.vehicles x ON x.id = d.vehicle_id WHERE d.organization_id = $1 AND d.replaced_by IS NULL AND x.status <> 'retired' AND d.expiry_date BETWEEN CURRENT_DATE AND CURRENT_DATE + ${REMIND_DAYS} AND ($2::uuid IS NULL OR x.driver_user_id = $2)) AS documents_expiring,
            (SELECT count(*) FROM fleet.services x JOIN fleet.vehicles y ON y.id = x.vehicle_id WHERE x.organization_id = $1 AND x.status = 'open' AND ($2::uuid IS NULL OR y.driver_user_id = $2)) AS open_services,
            (SELECT COALESCE(sum(f.total), 0) FROM fleet.fuel_logs f JOIN fleet.vehicles y ON y.id = f.vehicle_id WHERE f.organization_id = $1 AND f.status = 'posted' AND f.fill_date >= date_trunc('month', CURRENT_DATE) AND ($2::uuid IS NULL OR y.driver_user_id = $2)) AS fuel_month,
            (SELECT COALESCE(sum(f.liters), 0) FROM fleet.fuel_logs f JOIN fleet.vehicles y ON y.id = f.vehicle_id WHERE f.organization_id = $1 AND f.status = 'posted' AND f.fill_date >= date_trunc('month', CURRENT_DATE) AND ($2::uuid IS NULL OR y.driver_user_id = $2)) AS liters_month,
            (SELECT COALESCE(sum(x.cost), 0) FROM fleet.services x JOIN fleet.vehicles y ON y.id = x.vehicle_id WHERE x.organization_id = $1 AND x.status = 'done' AND x.done_date >= date_trunc('month', CURRENT_DATE) AND ($2::uuid IS NULL OR y.driver_user_id = $2)) AS service_month
       FROM fleet.vehicles v WHERE v.organization_id = $1 AND ($2::uuid IS NULL OR v.driver_user_id = $2)`, [org, own]);
  const ids = await ownVehicleIds(s);
  const mine = (await duePlans(s)).filter((p) => !ids || ids.has(p.vehicle_id));
  const r = rows[0];
  return {
    ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v)])),
    services_overdue: mine.filter((p) => p.state === 'overdue').length, services_soon: mine.filter((p) => p.state === 'soon').length,
    currency: await baseCurrency(org),
  };
}
async function overview(req) {
  const s = await requirePermission(req, M, 'read');
  return { data: await computeOverview(s) };
}
async function employees(req, url) {
  const s = await requirePermission(req, M, 'read');
  return { data: await hr.activeEmployees(s.organization.id, (url.searchParams.get('q') || '').trim()) };
}

function csvCell(v) { if (v === null || v === undefined) return ''; let x = String(v); if (/^[=+\-@\t\r]/.test(x) && !/^-?\d/.test(x)) x = `'${x}`; return /[",\n\r]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; }
async function exportCosts(req, url, params, res) {
  const s = await requirePermission(req, M, 'export');
  const from = dateValue(url.searchParams.get('from'), { label: 'Dari' }) || `${today().slice(0, 4)}-01-01`;
  const to = dateValue(url.searchParams.get('to'), { label: 'Sampai' }) || today();
  const { rows } = await pool.query(
    `SELECT * FROM (
       SELECT f.fill_date AS date, v.plate_number, 'BBM' AS kind, f.liters || ' L' || CASE WHEN f.station <> '' THEN ' · ' || f.station ELSE '' END AS description, f.odometer, f.total AS amount, f.payment_method FROM fleet.fuel_logs f JOIN fleet.vehicles v ON v.id = f.vehicle_id WHERE f.organization_id = $1 AND f.status = 'posted' AND f.fill_date BETWEEN $2 AND $3
       UNION ALL SELECT x.done_date, v.plate_number, 'Servis', x.number || ' ' || x.title, x.odometer, x.cost, x.payment_method FROM fleet.services x JOIN fleet.vehicles v ON v.id = x.vehicle_id WHERE x.organization_id = $1 AND x.status = 'done' AND x.done_date BETWEEN $2 AND $3
       UNION ALL SELECT COALESCE(d.issued_date, d.created_at::date), v.plate_number, 'Dokumen', d.name || ' ' || d.number, NULL, d.cost, d.payment_method FROM fleet.documents d JOIN fleet.vehicles v ON v.id = d.vehicle_id WHERE d.organization_id = $1 AND d.cost > 0 AND COALESCE(d.issued_date, d.created_at::date) BETWEEN $2 AND $3
     ) t ORDER BY date, plate_number`, [s.organization.id, from, to]);
  const cols = ['date', 'plate_number', 'kind', 'description', 'odometer', 'amount', 'payment_method'];
  const lines = [['tanggal', 'nomor_polisi', 'jenis', 'keterangan', 'odometer', 'jumlah', 'pencatatan'].join(','), ...rows.map((r) => cols.map((c) => csvCell(c === 'date' ? String(r.date).slice(0, 10) : r[c])).join(','))];
  await audit(null, s, { action: 'EXPORT', resourceType: 'fleet.costs', summary: `Exported fleet costs ${from}..${to}`, moduleKey: M });
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `attachment; filename="orva-biaya-kendaraan-${from}-${to}.csv"` });
  res.end('﻿' + lines.join('\r\n'));
}

const match = createRouter('/api/fleet', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM fleet.vehicles LIMIT 1'); return { status: 'ok', module: 'fleet' }; }],
  ['GET', '/overview', overview],
  ['GET', '/employees', employees],
  ['GET', '/vehicles', listVehicles],
  ['POST', '/vehicles', (req, url) => saveVehicle(req, url, {})],
  ['GET', '/vehicles/:id', getVehicle],
  ['PUT', '/vehicles/:id', saveVehicle],
  ['POST', '/vehicles/:id/actions/:action', vehicleAction],
  ['POST', '/vehicles/:id/odometer', postReading],
  ['POST', '/vehicles/:id/plans', savePlan],
  ['PUT', '/plans/:plan_id', savePlan],
  ['POST', '/vehicles/:id/services', createService],
  ['POST', '/vehicles/:id/documents', createDocument],
  ['GET', '/fuel', listFuel],
  ['POST', '/fuel', createFuel],
  ['POST', '/fuel/:id/cancel', cancelFuel],
  ['GET', '/services', listServices],
  ['POST', '/services/:id/actions/:action', serviceAction],
  ['GET', '/documents', listDocuments],
  ['PUT', '/documents/:id', updateDocument],
  ['POST', '/documents/:id/renew', renewDocument],
  ['GET', '/export/costs', exportCosts],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/fleet/')) return false;
  return dispatch(match, req, res, pathname, 'Fleet');
}

export async function summary(session) {
  const o = await computeOverview(session);
  return {
    title: 'Fleet', currency: o.currency,
    kpis: [
      { key: 'vehicles', label: 'Kendaraan aktif', value: o.active, format: 'number', hint: o.in_service ? `${o.in_service} sedang servis` : '', link: '/fleet/vehicles' },
      { key: 'documents', label: 'Dokumen kendaraan', value: o.documents_expired + o.documents_expiring, format: 'number', hint: o.documents_expired ? `${o.documents_expired} sudah lewat masa berlaku` : `berakhir ≤ ${REMIND_DAYS} hari`, tone: o.documents_expired ? 'danger' : o.documents_expiring ? 'warning' : 'neutral', link: '/fleet/documents' },
      { key: 'services', label: 'Servis jatuh tempo', value: o.services_overdue, format: 'number', hint: `${o.services_soon} segera · ${o.open_services} order terbuka`, tone: o.services_overdue ? 'warning' : 'neutral', link: '/fleet/services' },
    ],
  };
}

export async function search(session, q) {
  const own = ownFilter(session);
  const { rows } = await pool.query(`SELECT id, plate_number, name, driver_name FROM fleet.vehicles WHERE organization_id = $1 AND ($3::uuid IS NULL OR driver_user_id = $3)
    AND (plate_number ILIKE '%' || $2 || '%' OR replace(plate_number, ' ', '') ILIKE '%' || replace($2, ' ', '') || '%' OR name ILIKE '%' || $2 || '%' OR chassis_number ILIKE '%' || $2 || '%') ORDER BY plate_number LIMIT 6`, [session.organization.id, q, own]);
  return rows.map((r) => ({ module_key: key, type: 'Kendaraan', label: `${r.plate_number} · ${r.name}`, hint: r.driver_name, link: `/fleet/vehicles/${r.id}` }));
}

// ------------------------------------------------------------- reminders
/** Notify organization admins and the driver about documents expiring within REMIND_DAYS (once per document). */
export async function remindDocuments() {
  const { rows } = await pool.query(
    `SELECT d.id, d.organization_id, d.name, d.number, d.expiry_date, v.id AS vehicle_id, v.plate_number, v.driver_user_id
       FROM fleet.documents d JOIN fleet.vehicles v ON v.id = d.vehicle_id
       JOIN core.organization_modules om ON om.organization_id = d.organization_id AND om.module_key = 'fleet' AND om.enabled
      WHERE d.replaced_by IS NULL AND d.reminded_at IS NULL AND v.status <> 'retired' AND d.expiry_date <= CURRENT_DATE + ${REMIND_DAYS}
      ORDER BY d.expiry_date LIMIT 500`);
  for (const d of rows) {
    const expired = String(d.expiry_date).slice(0, 10) < today();
    const users = await pool.query(`SELECT user_id FROM core.memberships WHERE organization_id = $1 AND status = 'active' AND role IN ('admin','owner') UNION SELECT $2::uuid WHERE $2::uuid IS NOT NULL`, [d.organization_id, d.driver_user_id]);
    for (const u of users.rows) {
      await pool.query(`INSERT INTO core.notifications(organization_id, user_id, module_key, title, body, link) VALUES ($1,$2,'fleet',$3,$4,$5)`,
        [d.organization_id, u.user_id, `${d.name} ${d.plate_number} ${expired ? 'sudah lewat masa berlaku' : 'segera berakhir'}`, `${d.name}${d.number ? ' ' + d.number : ''} berlaku s.d. ${String(d.expiry_date).slice(0, 10)}. Perpanjang di Fleet → Dokumen.`, `/fleet/vehicles/${d.vehicle_id}?tab=documents`]);
    }
    await pool.query(`UPDATE fleet.documents SET reminded_at = now() WHERE id = $1`, [d.id]);
  }
  return rows.length;
}
export function startBackground(intervalMs = Number(process.env.ORVA_FLEET_REMINDER_MS) || 6 * 3600 * 1000) {
  const run = () => remindDocuments().catch((e) => console.error('Fleet reminders:', e.message));
  setTimeout(run, 30000).unref();
  setInterval(run, intervalMs).unref();
}

export { analytics } from './analytics.mjs';
