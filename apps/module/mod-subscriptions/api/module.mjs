// ORVA Subscriptions & Rental.
//
// Subscriptions bill in advance: each billing period (1, 3, 6 or 12 months,
// anchored on the start day) becomes a draft invoice in Sales, created on the
// period's first day by the daily job (auto invoice) or with "Tagih sekarang".
// A fixed-term subscription's last period is prorated by days. Pausing stops
// billing; resuming continues at the next anchored period. Cancelling ends the
// service after the billed period. A cancelled Sales invoice frees its period.
// MRR = untaxed recurring amount / interval of active subscriptions.
//
// Rental: rentable products have a number of units and day/week/month rates;
// a rental order reserves units for a date range (availability checked against
// overlapping reservations and items not yet returned), is invoiced when
// confirmed, picked up and returned; a late return adds a late-fee invoice.
//
// Access: read = view; create/update = documents; approve = cancel, plans,
// rental products. Record scope "own" (salesperson) for subscriptions and rentals.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, isUuid, text, decimal, dateValue, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission, can, recordScope } from '../../../platform/lib/session.mjs';
import { audit, nextNumber, subscribe } from '../../../platform/lib/audit.mjs';
import { baseCurrency } from '../../../platform/lib/settings.mjs';
import { contract as crm } from '../../mod-crm/api/module.mjs';
import { contract as sales } from '../../mod-sales/api/contract.mjs';

export const key = 'subscriptions';
const M = key;
const INTERVALS = [1, 3, 6, 12];
export const INTERVAL_LABELS = { 1: 'Bulanan', 3: 'Per 3 bulan', 6: 'Per 6 bulan', 12: 'Tahunan' };
const UNIT_DAYS = { day: 1, week: 7, month: 30 };
const MAX_CATCHUP = 24;
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const today = () => todayIso();
const iso = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const addDays = (d, n) => { const x = new Date(iso(d) + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((Date.parse(iso(b)) - Date.parse(iso(a))) / 86400000);

/** Shift a date by whole months keeping the anchor day (clamped to the month's last day). */
export function addMonths(date, months, anchorDay = Number(iso(date).slice(8, 10))) {
  const [y, m] = iso(date).split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(anchorDay, last));
  return first.toISOString().slice(0, 10);
}
const anchorOf = (sub) => Number(iso(sub.start_date).slice(8, 10));

/** The billing period starting at `start`, cut at the end/cancel date, with its proration factor. */
export function periodOf(sub, start) {
  const fullEnd = addDays(addMonths(start, sub.interval_months, anchorOf(sub)), -1);
  const stop = [sub.end_date, sub.cancel_date].filter(Boolean).map(iso).sort()[0];
  const end = stop && stop < fullEnd ? stop : fullEnd;
  const factor = end === fullEnd ? 1 : (daysBetween(start, end) + 1) / (daysBetween(start, fullEnd) + 1);
  return { start: iso(start), end, factor };
}

async function logEvent(db, s, type, id, eventType, summary) {
  await db.query(`INSERT INTO subscriptions.events(organization_id, document_type, document_id, event_type, summary, actor_id) VALUES ($1,$2,$3,$4,$5,$6)`,
    [s.organization.id, type, id, eventType, String(summary).slice(0, 500), s.user.id]);
}
const ownScope = (s, resource) => (recordScope(s, `subscriptions.${resource}`) === 'own' ? s.user.id : null);

async function cleanLines(db, s, raw, { rental = false } = {}) {
  if (!Array.isArray(raw) || !raw.length) fail(422, 'Isi minimal satu baris.');
  if (raw.length > 100) fail(422, 'Maksimal 100 baris.');
  const ids = [...new Set(raw.map((l) => l.product_id).filter(Boolean))];
  if (ids.some((id) => !isUuid(id))) fail(422, 'Produk tidak valid.');
  const products = new Map((await sales.getProducts(s.organization.id, ids, db)).map((p) => [p.id, p]));
  const taxes = new Set((await sales.getTaxes(s.organization.id, db)).map((t) => t.id));
  return raw.map((l, i) => {
    const p = l.product_id ? products.get(l.product_id) : null;
    if (l.product_id && !p) fail(422, `Produk baris ${i + 1} tidak ditemukan.`);
    if (rental && !p) fail(422, `Baris ${i + 1}: pilih produk rental.`);
    if (l.tax_id && !taxes.has(l.tax_id)) fail(422, `Pajak baris ${i + 1} tidak ditemukan.`);
    return {
      product_id: p?.id || null, description: text(l.description || p?.name, { label: `Deskripsi baris ${i + 1}`, max: 500, required: true }),
      quantity: rental ? Number.parseInt(l.quantity, 10) : decimal(l.quantity, { label: `Qty baris ${i + 1}`, min: 0.0001, max: 1e7, places: 4, required: true }),
      unit_price: rental ? null : decimal(l.unit_price ?? p?.sale_price, { label: `Harga baris ${i + 1}`, min: 0, max: 1e13, places: 2, required: true }),
      tax_id: l.tax_id || (l.tax_id === undefined ? p?.tax_id || null : null), rate_unit: l.rate_unit, rate: l.rate,
    };
  });
}

// ------------------------------------------------------------------- plans
async function listPlans(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(`SELECT p.*, (SELECT count(*) FROM subscriptions.subscriptions x WHERE x.plan_id = p.id AND x.status IN ('active','paused')) AS active_count
                                       FROM subscriptions.plans p WHERE p.organization_id = $1 ORDER BY p.active DESC, p.name`, [s.organization.id]);
  const products = new Map((await sales.getProducts(s.organization.id, rows.map((r) => r.product_id).filter(Boolean))).map((p) => [p.id, p]));
  return { data: rows.map((r) => ({ ...r, product_name: r.product_id ? products.get(r.product_id)?.name || '' : '' })) };
}
async function savePlan(req, url, { id }) {
  const s = await requirePermission(req, M, 'approve');
  const b = await readJson(req);
  const v = [text(b.code, { label: 'Kode', max: 30, required: true }).toUpperCase(), text(b.name, { label: 'Nama paket', max: 160, required: true }), text(b.description, { label: 'Deskripsi', max: 2000 }),
    Number(oneOf(String(b.interval_months || 1), INTERVALS.map(String), 'Periode tagihan')), b.product_id || null, decimal(b.price, { label: 'Harga per periode', min: 0, max: 1e13, places: 2, required: true }), b.tax_id || null, b.active !== false];
  if (v[4]) { if (!isUuid(v[4]) || !(await sales.getProducts(s.organization.id, [v[4]])).length) fail(422, 'Produk tidak ditemukan.'); }
  if (v[6] && !(await sales.getTaxes(s.organization.id)).some((t) => t.id === v[6])) fail(422, 'Pajak tidak ditemukan.');
  if (id) {
    const r = await pool.query(`UPDATE subscriptions.plans SET code=$3, name=$4, description=$5, interval_months=$6, product_id=$7, price=$8, tax_id=$9, active=$10 WHERE id=$1 AND organization_id=$2`, [requireUuid(id, 'Paket'), s.organization.id, ...v]);
    if (!r.rowCount) fail(404, 'Paket tidak ditemukan.');
    return { data: { id } };
  }
  const r = await pool.query(`INSERT INTO subscriptions.plans(organization_id, code, name, description, interval_months, product_id, price, tax_id, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [s.organization.id, ...v]);
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}

// ----------------------------------------------------------- subscriptions
const recurring = (lines) => round2(lines.reduce((t, l) => t + Number(l.quantity) * Number(l.unit_price), 0));

async function loadSubscription(db, s, id, lock = false) {
  const sub = (await db.query(`SELECT * FROM subscriptions.subscriptions WHERE id = $1 AND organization_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [requireUuid(id, 'Langganan'), s.organization.id])).rows[0];
  const own = ownScope(s, 'subscriptions');
  if (!sub || (own && sub.salesperson_id !== own)) fail(404, 'Langganan tidak ditemukan.');
  sub.lines = (await db.query(`SELECT * FROM subscriptions.subscription_lines WHERE subscription_id = $1 ORDER BY sequence`, [sub.id])).rows;
  return sub;
}

async function listSubscriptions(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id]; const where = ['x.organization_id = $1'];
  const add = (sql, v) => { values.push(v); where.push(sql.replaceAll('?', `$${values.length}`)); };
  const status = url.searchParams.get('status') || 'running';
  if (status === 'running') where.push(`x.status IN ('active','paused')`);
  else if (status !== 'all') add('x.status = ?', oneOf(status, ['draft', 'active', 'paused', 'cancelled', 'expired'], 'Status'));
  const own = ownScope(s, 'subscriptions') || (url.searchParams.get('mine') === '1' ? s.user.id : null); if (own) add('x.salesperson_id = ?', own);
  const plan = url.searchParams.get('plan_id'); if (plan) add('x.plan_id = ?', requireUuid(plan, 'Paket'));
  if (url.searchParams.get('due') === '1') where.push(`x.status = 'active' AND x.next_invoice_date <= CURRENT_DATE`);
  const q = (url.searchParams.get('q') || '').trim(); if (q) add(`(x.number ILIKE '%' || ? || '%' OR x.customer_name ILIKE '%' || ? || '%' OR x.reference ILIKE '%' || ? || '%')`, q);
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM subscriptions.subscriptions x WHERE ${w}`, values),
    pool.query(`SELECT x.*, p.name AS plan_name, (SELECT COALESCE(sum(l.quantity * l.unit_price), 0) FROM subscriptions.subscription_lines l WHERE l.subscription_id = x.id) AS recurring_amount
                  FROM subscriptions.subscriptions x LEFT JOIN subscriptions.plans p ON p.id = x.plan_id WHERE ${w} ORDER BY x.created_at DESC LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows.map((r) => ({ ...r, recurring_amount: round2(r.recurring_amount), mrr: round2(Number(r.recurring_amount) / r.interval_months) })), pagination: pagination(page, limit, Number(count.rows[0].n)) };
}

async function getSubscription(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const sub = await loadSubscription(pool, s, id);
  const [billings, events, plan] = await Promise.all([
    pool.query(`SELECT * FROM subscriptions.billings WHERE subscription_id = $1 ORDER BY period_start DESC, created_at DESC`, [id]),
    pool.query(`SELECT e.*, u.full_name AS actor_name FROM subscriptions.events e LEFT JOIN core.users u ON u.id = e.actor_id WHERE e.document_id = $1 ORDER BY e.created_at DESC LIMIT 100`, [id]),
    sub.plan_id ? pool.query(`SELECT id, code, name FROM subscriptions.plans WHERE id = $1`, [sub.plan_id]) : { rows: [] },
  ]);
  const states = new Map((await sales.invoiceStates(s.organization.id, billings.rows.map((b) => b.invoice_id))).map((i) => [i.id, i]));
  const amount = recurring(sub.lines);
  const next = sub.status === 'active' && sub.next_invoice_date ? periodOf(sub, sub.next_invoice_date) : null;
  return {
    data: {
      ...sub, plan: plan.rows[0] || null, recurring_amount: amount, mrr: round2(amount / sub.interval_months),
      next_period: next && (!sub.end_date || next.start <= iso(sub.end_date)) ? { ...next, amount: round2(amount * next.factor) } : null,
      billings: billings.rows.map((b) => ({ ...b, invoice: states.get(b.invoice_id) || null })), events: events.rows,
      currency: await baseCurrency(s.organization.id), can_approve: can(s, M, 'approve'),
    },
  };
}

async function saveSubscription(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const lines = await cleanLines(client, s, b.lines);
    const head = {
      reference: text(b.reference, { label: 'Referensi', max: 120 }), notes: text(b.notes, { label: 'Catatan', max: 5000 }),
      due_days: Math.min(365, Math.max(0, Number.parseInt(b.due_days ?? 14, 10) || 0)), auto_invoice: b.auto_invoice !== false,
    };
    let subId = id; let sub = null;
    if (id) {
      sub = await loadSubscription(client, s, id, true);
      if (['cancelled', 'expired'].includes(sub.status)) fail(409, 'Langganan yang sudah berakhir tidak dapat diubah.');
      if (sub.status === 'draft') Object.assign(head, await termFields(client, s, b));
      const cols = Object.keys(head);
      await client.query(`UPDATE subscriptions.subscriptions SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...cols.map((c) => head[c])]);
      const before = recurring(sub.lines); const after = recurring(lines.map((l) => ({ quantity: l.quantity, unit_price: l.unit_price })));
      if (sub.status !== 'draft' && before !== after) await logEvent(client, s, 'subscription', id, 'updated', `Nilai berulang ${before.toLocaleString('id-ID')} → ${after.toLocaleString('id-ID')} (berlaku periode berikutnya)`);
      await client.query(`DELETE FROM subscriptions.subscription_lines WHERE subscription_id = $1`, [id]);
    } else {
      Object.assign(head, await termFields(client, s, b));
      const number = await nextNumber(client, s.organization.id, 'subscriptions.subscription', { prefix: 'SUB' });
      const cols = Object.keys(head);
      const r = await client.query(`INSERT INTO subscriptions.subscriptions(organization_id, number, salesperson_id, created_by, ${cols.join(', ')}) VALUES ($1,$2,$3,$3,${cols.map((_, i) => `$${i + 4}`).join(',')}) RETURNING id`,
        [s.organization.id, number, s.user.id, ...cols.map((c) => head[c])]);
      subId = r.rows[0].id;
      await logEvent(client, s, 'subscription', subId, 'created', `Langganan ${number} dibuat (draft)`);
      await audit(client, s, { action: 'CREATE', resourceType: 'subscriptions.subscription', resourceId: subId, summary: `Created subscription ${number}`, moduleKey: M });
    }
    for (const [i, l] of lines.entries()) {
      await client.query(`INSERT INTO subscriptions.subscription_lines(subscription_id, sequence, product_id, description, quantity, unit_price, tax_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [subId, i, l.product_id, l.description, l.quantity, l.unit_price, l.tax_id]);
    }
    return id ? { data: { id } } : { status: 201, body: { data: { id: subId } } };
  });
}
async function termFields(client, s, b) {
  const c = await crm.getCustomer(s.organization.id, requireUuid(b.customer_id, 'Customer'), client);
  if (!c) fail(422, 'Customer tidak ditemukan di CRM.');
  let plan = null;
  if (b.plan_id) { plan = (await client.query(`SELECT * FROM subscriptions.plans WHERE id = $1 AND organization_id = $2`, [requireUuid(b.plan_id, 'Paket'), s.organization.id])).rows[0]; if (!plan) fail(422, 'Paket tidak ditemukan.'); }
  const start = dateValue(b.start_date, { label: 'Tanggal mulai', required: true });
  const end = dateValue(b.end_date, { label: 'Berakhir' });
  if (end && end < start) fail(422, 'Tanggal berakhir sebelum tanggal mulai.');
  return { customer_id: c.id, customer_name: c.name || c.data?.name, plan_id: plan?.id || null, interval_months: Number(oneOf(String(b.interval_months || plan?.interval_months || 1), INTERVALS.map(String), 'Periode tagihan')), start_date: start, end_date: end };
}

/** Create the Sales draft invoice for one period and move next_invoice_date. */
async function billPeriod(client, s, sub, { invoiceDate = today() } = {}) {
  const p = periodOf(sub, sub.next_invoice_date);
  const lines = sub.lines.map((l) => ({ product_id: l.product_id, description: `${l.description} · ${p.start} s.d. ${p.end}`, quantity: Number(l.quantity), unit_price: round2(Number(l.unit_price) * p.factor), tax_id: l.tax_id }));
  const inv = await sales.createDraftInvoice(client, s, { customer_id: sub.customer_id, lines, invoice_date: invoiceDate, due_days: sub.due_days, source_label: `langganan ${sub.number}`,
    notes: `Langganan ${sub.number}${sub.reference ? ` (ref. ${sub.reference})` : ''}, periode ${p.start} s.d. ${p.end}.` });
  await client.query(`INSERT INTO subscriptions.billings(organization_id, subscription_id, kind, period_start, period_end, invoice_id, amount, created_by) VALUES ($1,$2,'period',$3,$4,$5,$6,$7)`,
    [s.organization.id, sub.id, p.start, p.end, inv.id, inv.amount_total, s.user.id]);
  const next = addDays(p.end, 1);
  sub.next_invoice_date = next;
  const finished = (sub.end_date && next > iso(sub.end_date)) || (sub.cancel_date && next > iso(sub.cancel_date));
  await client.query(`UPDATE subscriptions.subscriptions SET next_invoice_date = $2, updated_at = now() WHERE id = $1`, [sub.id, next]);
  await logEvent(client, s, 'subscription', sub.id, 'invoiced', `Invoice draft periode ${p.start} s.d. ${p.end}: ${inv.amount_total.toLocaleString('id-ID')}`);
  if (finished && sub.status === 'active') {
    await client.query(`UPDATE subscriptions.subscriptions SET status = 'expired', updated_at = now() WHERE id = $1`, [sub.id]);
    sub.status = 'expired';
    await logEvent(client, s, 'subscription', sub.id, 'expired', 'Seluruh periode kontrak sudah ditagih; langganan berakhir');
  }
  return inv;
}
/** Bill every period that has started (up to `upTo`), at most MAX_CATCHUP. */
async function billDue(client, s, sub, upTo = today()) {
  const out = [];
  while (sub.status === 'active' && sub.next_invoice_date && iso(sub.next_invoice_date) <= upTo && out.length < MAX_CATCHUP) {
    if (sub.end_date && iso(sub.next_invoice_date) > iso(sub.end_date)) break;
    out.push(await billPeriod(client, s, sub));
  }
  return out;
}

async function subscriptionAction(req, url, { id, action }) {
  const s = await requirePermission(req, M, ['cancel'].includes(action) ? 'approve' : 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const sub = await loadSubscription(client, s, id, true);
    switch (action) {
      case 'activate': {
        if (sub.status !== 'draft') fail(409, 'Hanya langganan draft yang dapat diaktifkan.');
        if (!sub.lines.length) fail(422, 'Isi minimal satu baris.');
        await client.query(`UPDATE subscriptions.subscriptions SET status = 'active', next_invoice_date = start_date, updated_at = now() WHERE id = $1`, [id]);
        Object.assign(sub, { status: 'active', next_invoice_date: sub.start_date });
        await logEvent(client, s, 'subscription', id, 'activated', `Langganan aktif mulai ${iso(sub.start_date)}`);
        const invoices = sub.auto_invoice ? await billDue(client, s, sub) : [];
        return { data: { id, invoices: invoices.length } };
      }
      case 'bill': {
        if (sub.status !== 'active') fail(409, 'Hanya langganan aktif yang dapat ditagih.');
        if (sub.end_date && iso(sub.next_invoice_date) > iso(sub.end_date)) fail(409, 'Seluruh periode kontrak sudah ditagih.');
        // "Tagih sekarang": bill every started period, or the next period in advance when none is due.
        let invoices = await billDue(client, s, sub);
        if (!invoices.length) invoices = [await billPeriod(client, s, sub)];
        await audit(client, s, { action: 'POST', resourceType: 'subscriptions.billing', resourceId: id, summary: `Invoiced ${invoices.length} period(s) of ${sub.number}`, moduleKey: M });
        return { data: { id, invoices: invoices.map((i) => ({ id: i.id, amount_total: i.amount_total })) } };
      }
      case 'pause': {
        if (sub.status !== 'active') fail(409, 'Hanya langganan aktif yang dapat dijeda.');
        await client.query(`UPDATE subscriptions.subscriptions SET status = 'paused', paused_at = $2, updated_at = now() WHERE id = $1`, [id, today()]);
        await logEvent(client, s, 'subscription', id, 'paused', `Dijeda${b.reason ? `: ${text(b.reason, { label: 'Alasan', max: 300 })}` : ''}`);
        return { data: { id } };
      }
      case 'resume': {
        if (sub.status !== 'paused') fail(409, 'Langganan tidak sedang dijeda.');
        // Periods passed while paused are skipped: continue at the first anchored period from today.
        let next = iso(sub.next_invoice_date || sub.start_date);
        while (next < today()) next = addMonths(next, sub.interval_months, anchorOf(sub));
        await client.query(`UPDATE subscriptions.subscriptions SET status = 'active', paused_at = NULL, next_invoice_date = $2, updated_at = now() WHERE id = $1`, [id, next]);
        await logEvent(client, s, 'subscription', id, 'resumed', `Dilanjutkan; tagihan berikutnya ${next}`);
        Object.assign(sub, { status: 'active', next_invoice_date: next });
        const invoices = sub.auto_invoice ? await billDue(client, s, sub) : [];
        return { data: { id, next_invoice_date: next, invoices: invoices.length } };
      }
      case 'cancel': {
        if (!['draft', 'active', 'paused'].includes(sub.status)) fail(409, 'Langganan sudah berakhir.');
        const reason = text(b.reason, { label: 'Alasan', max: 500, required: true });
        const billedUntil = sub.next_invoice_date && iso(sub.next_invoice_date) > iso(sub.start_date) ? addDays(sub.next_invoice_date, -1) : null;
        const date = dateValue(b.date, { label: 'Layanan berakhir' }) || billedUntil || today();
        if (billedUntil && date > billedUntil) fail(422, `Layanan sudah ditagih sampai ${billedUntil}; pilih tanggal berakhir paling lambat tanggal itu.`);
        await client.query(`UPDATE subscriptions.subscriptions SET status = 'cancelled', cancel_date = $2, cancel_reason = $3, updated_at = now() WHERE id = $1`, [id, date, reason]);
        await logEvent(client, s, 'subscription', id, 'cancelled', `Dihentikan, layanan berakhir ${date}: ${reason}${billedUntil && date < billedUntil ? ' (periode yang sudah ditagih dapat dikreditkan dengan credit note di Sales)' : ''}`);
        await audit(client, s, { action: 'CANCEL', resourceType: 'subscriptions.subscription', resourceId: id, summary: `Cancelled subscription ${sub.number}`, moduleKey: M });
        return { data: { id, cancel_date: date } };
      }
      default: fail(404, 'Aksi tidak dikenal.');
    }
    return null;
  });
}

// ------------------------------------------------------------------ rental
async function listRentalProducts(req) {
  const s = await requirePermission(req, M, 'read');
  const { rows } = await pool.query(`SELECT * FROM subscriptions.rental_products WHERE organization_id = $1 ORDER BY active DESC, created_at`, [s.organization.id]);
  const products = new Map((await sales.getProducts(s.organization.id, rows.map((r) => r.product_id))).map((p) => [p.id, p]));
  const busy = await bookedNow(s.organization.id, rows.map((r) => r.product_id));
  return { data: rows.map((r) => ({ ...r, product_name: products.get(r.product_id)?.name || '—', sku: products.get(r.product_id)?.sku || '', uom_name: products.get(r.product_id)?.uom_name || '', out_now: busy.get(r.product_id) || 0 })) };
}
async function saveRentalProduct(req, url, { id }) {
  const s = await requirePermission(req, M, 'approve');
  const b = await readJson(req);
  const price = (k) => (b[k] === null || b[k] === undefined || b[k] === '' ? null : decimal(b[k], { label: 'Tarif', min: 0, max: 1e13, places: 2 }));
  const v = { units: Number.parseInt(b.units, 10), price_day: price('price_day'), price_week: price('price_week'), price_month: price('price_month'), deposit: decimal(b.deposit, { label: 'Deposit', min: 0, max: 1e13, places: 2 }), active: b.active !== false };
  if (!(v.units >= 1 && v.units <= 100000)) fail(422, 'Jumlah unit harus 1–100.000.');
  if (v.price_day === null && v.price_week === null && v.price_month === null) fail(422, 'Isi minimal satu tarif (harian, mingguan atau bulanan).');
  const cols = Object.keys(v);
  if (id) {
    const r = await pool.query(`UPDATE subscriptions.rental_products SET ${cols.map((c, i) => `${c} = $${i + 3}`).join(', ')} WHERE id = $1 AND organization_id = $2`, [requireUuid(id, 'Produk rental'), s.organization.id, ...cols.map((c) => v[c])]);
    if (!r.rowCount) fail(404, 'Produk rental tidak ditemukan.');
    return { data: { id } };
  }
  const pid = requireUuid(b.product_id, 'Produk');
  if (!(await sales.getProducts(s.organization.id, [pid])).length) fail(422, 'Produk tidak ditemukan di Sales.');
  const r = await pool.query(`INSERT INTO subscriptions.rental_products(organization_id, product_id, ${cols.join(', ')}) VALUES ($1,$2,${cols.map((_, i) => `$${i + 3}`).join(',')}) RETURNING id`, [s.organization.id, pid, ...cols.map((c) => v[c])]);
  return { status: 201, body: { data: { id: r.rows[0].id } } };
}

/** Rentals holding units: reserved or picked up; an overdue pickup keeps its units until returned. */
const HOLDING = `r.status IN ('reserved','picked_up')`;
const holdEnd = `CASE WHEN r.status = 'picked_up' THEN GREATEST(r.end_date, CURRENT_DATE) ELSE r.end_date END`;
async function bookedNow(orgId, productIds) {
  if (!productIds.length) return new Map();
  const { rows } = await pool.query(`SELECT l.product_id, sum(l.quantity) AS q FROM subscriptions.rental_lines l JOIN subscriptions.rentals r ON r.id = l.rental_id
    WHERE r.organization_id = $1 AND ${HOLDING} AND r.start_date <= CURRENT_DATE AND ${holdEnd} >= CURRENT_DATE AND l.product_id = ANY($2::uuid[]) GROUP BY 1`, [orgId, productIds]);
  return new Map(rows.map((r) => [r.product_id, Number(r.q)]));
}
/** Highest number of units of each product booked on any day of [from, to], excluding one rental. */
async function peakBooked(db, orgId, productIds, from, to, excludeId = null) {
  const { rows } = await db.query(`SELECT l.product_id, l.quantity, r.start_date, ${holdEnd} AS end_date FROM subscriptions.rental_lines l JOIN subscriptions.rentals r ON r.id = l.rental_id
    WHERE r.organization_id = $1 AND ${HOLDING} AND r.start_date <= $3 AND ${holdEnd} >= $2 AND l.product_id = ANY($4::uuid[]) AND ($5::uuid IS NULL OR r.id <> $5)`, [orgId, from, to, productIds, excludeId]);
  const peak = new Map();
  for (const pid of productIds) {
    const mine = rows.filter((r) => r.product_id === pid);
    let max = 0;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const q = mine.filter((r) => iso(r.start_date) <= d && iso(r.end_date) >= d).reduce((t, r) => t + Number(r.quantity), 0);
      if (q > max) max = q;
      if (daysBetween(from, d) > 400) break;
    }
    peak.set(pid, max);
  }
  return peak;
}

/** Price rental lines for the date range from the rental product's rates. */
export function priceRental(lines, rentalProducts, start, end) {
  const days = daysBetween(start, end) + 1;
  return lines.map((l, i) => {
    const rp = rentalProducts.get(l.product_id);
    if (!rp || !rp.active) fail(422, `Baris ${i + 1}: produk ini belum diatur sebagai produk rental.`);
    if (!(l.quantity >= 1)) fail(422, `Baris ${i + 1}: jumlah unit minimal 1.`);
    const unit = l.rate_unit || (rp.price_month !== null && days >= 30 ? 'month' : rp.price_week !== null && days >= 7 ? 'week' : rp.price_day !== null ? 'day' : rp.price_week !== null ? 'week' : 'month');
    const listed = rp[`price_${oneOf(unit, ['day', 'week', 'month'], 'Satuan tarif')}`];
    if (listed === null && (l.rate === undefined || l.rate === null || l.rate === '')) fail(422, `Baris ${i + 1}: tarif ${unit === 'day' ? 'harian' : unit === 'week' ? 'mingguan' : 'bulanan'} belum diatur.`);
    const rate = l.rate !== undefined && l.rate !== null && l.rate !== '' ? decimal(l.rate, { label: `Tarif baris ${i + 1}`, min: 0, max: 1e13, places: 2 }) : Number(listed);
    const periods = Math.ceil(days / UNIT_DAYS[unit]);
    return { ...l, rate_unit: unit, rate, periods, amount: round2(l.quantity * periods * rate), daily: rp.price_day !== null ? Number(rp.price_day) : round2(rate / UNIT_DAYS[unit]), deposit: Number(rp.deposit) * l.quantity };
  });
}

async function loadRental(db, s, id, lock = false) {
  const r = (await db.query(`SELECT * FROM subscriptions.rentals WHERE id = $1 AND organization_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [requireUuid(id, 'Rental'), s.organization.id])).rows[0];
  const own = ownScope(s, 'rentals');
  if (!r || (own && r.salesperson_id !== own)) fail(404, 'Order rental tidak ditemukan.');
  r.lines = (await db.query(`SELECT * FROM subscriptions.rental_lines WHERE rental_id = $1 ORDER BY sequence`, [r.id])).rows;
  return r;
}
async function rentalProductsFor(db, orgId, ids) {
  const { rows } = await db.query(`SELECT * FROM subscriptions.rental_products WHERE organization_id = $1 AND product_id = ANY($2::uuid[])`, [orgId, ids]);
  return new Map(rows.map((r) => [r.product_id, { ...r, price_day: r.price_day === null ? null : Number(r.price_day), price_week: r.price_week === null ? null : Number(r.price_week), price_month: r.price_month === null ? null : Number(r.price_month) }]));
}
async function assertAvailable(db, s, lines, start, end, excludeId) {
  const want = new Map(); for (const l of lines) want.set(l.product_id, (want.get(l.product_id) || 0) + l.quantity);
  const ids = [...want.keys()];
  const [rps, peak] = await Promise.all([rentalProductsFor(db, s.organization.id, ids), peakBooked(db, s.organization.id, ids, start, end, excludeId)]);
  for (const [pid, q] of want) {
    const free = rps.get(pid).units - (peak.get(pid) || 0);
    if (q > free) { const name = lines.find((l) => l.product_id === pid).description; fail(409, `${name}: hanya ${Math.max(0, free)} dari ${rps.get(pid).units} unit tersedia pada ${start} s.d. ${end}.`); }
  }
}

async function listRentals(req, url) {
  const s = await requirePermission(req, M, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id]; const where = ['r.organization_id = $1'];
  const add = (sql, v) => { values.push(v); where.push(sql.replaceAll('?', `$${values.length}`)); };
  const status = url.searchParams.get('status') || 'open';
  if (status === 'open') where.push(`r.status IN ('draft','reserved','picked_up')`);
  else if (status === 'late') where.push(`r.status = 'picked_up' AND r.end_date < CURRENT_DATE`);
  else if (status === 'today') where.push(`((r.status = 'reserved' AND r.start_date <= CURRENT_DATE) OR (r.status = 'picked_up' AND r.end_date <= CURRENT_DATE))`);
  else if (status !== 'all') add('r.status = ?', oneOf(status, ['draft', 'reserved', 'picked_up', 'returned', 'cancelled'], 'Status'));
  const own = ownScope(s, 'rentals'); if (own) add('r.salesperson_id = ?', own);
  const q = (url.searchParams.get('q') || '').trim(); if (q) add(`(r.number ILIKE '%' || ? || '%' OR r.customer_name ILIKE '%' || ? || '%' OR r.reference ILIKE '%' || ? || '%')`, q);
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS n FROM subscriptions.rentals r WHERE ${w}`, values),
    pool.query(`SELECT r.*, (SELECT string_agg(l.quantity || '× ' || l.description, ', ' ORDER BY l.sequence) FROM subscriptions.rental_lines l WHERE l.rental_id = r.id) AS items
                  FROM subscriptions.rentals r WHERE ${w} ORDER BY r.start_date DESC, r.created_at DESC LIMIT ${limit} OFFSET ${offset}`, values),
  ]);
  return { data: rows.rows.map((r) => ({ ...r, late: r.status === 'picked_up' && iso(r.end_date) < today() })), pagination: pagination(page, limit, Number(count.rows[0].n)) };
}

async function getRental(req, url, { id }) {
  const s = await requirePermission(req, M, 'read');
  const r = await loadRental(pool, s, id);
  const [billings, events] = await Promise.all([
    pool.query(`SELECT * FROM subscriptions.billings WHERE rental_id = $1 ORDER BY created_at`, [id]),
    pool.query(`SELECT e.*, u.full_name AS actor_name FROM subscriptions.events e LEFT JOIN core.users u ON u.id = e.actor_id WHERE e.document_id = $1 ORDER BY e.created_at DESC LIMIT 100`, [id]),
  ]);
  const states = new Map((await sales.invoiceStates(s.organization.id, billings.rows.map((b) => b.invoice_id))).map((i) => [i.id, i]));
  const lateDays = r.status === 'picked_up' ? Math.max(0, daysBetween(r.end_date, today())) : r.returned_at ? Math.max(0, daysBetween(r.end_date, r.returned_at)) : 0;
  return { data: { ...r, days: daysBetween(r.start_date, r.end_date) + 1, late_days: lateDays, billings: billings.rows.map((b) => ({ ...b, invoice: states.get(b.invoice_id) || null })), events: events.rows, currency: await baseCurrency(s.organization.id), can_approve: can(s, M, 'approve') } };
}

async function saveRental(req, url, { id }) {
  const s = await requirePermission(req, M, id ? 'update' : 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const start = dateValue(b.start_date, { label: 'Mulai sewa', required: true });
    const end = dateValue(b.end_date, { label: 'Selesai sewa', required: true });
    if (end < start) fail(422, 'Tanggal selesai sebelum tanggal mulai.');
    if (daysBetween(start, end) > 366) fail(422, 'Masa sewa maksimal 1 tahun per order; untuk sewa berkelanjutan gunakan langganan.');
    const raw = await cleanLines(client, s, b.lines, { rental: true });
    const rps = await rentalProductsFor(client, s.organization.id, [...new Set(raw.map((l) => l.product_id))]);
    const lines = priceRental(raw, rps, start, end);
    const amount = round2(lines.reduce((t, l) => t + l.amount, 0));
    const deposit = b.deposit === undefined || b.deposit === null || b.deposit === '' ? round2(lines.reduce((t, l) => t + l.deposit, 0)) : decimal(b.deposit, { label: 'Deposit', min: 0, max: 1e13, places: 2 });
    const c = await crm.getCustomer(s.organization.id, requireUuid(b.customer_id, 'Customer'), client);
    if (!c) fail(422, 'Customer tidak ditemukan di CRM.');
    const head = { customer_id: c.id, customer_name: c.name || c.data?.name, start_date: start, end_date: end, deposit, amount, due_days: Math.min(365, Math.max(0, Number.parseInt(b.due_days ?? 0, 10) || 0)),
      reference: text(b.reference, { label: 'Referensi', max: 120 }), notes: text(b.notes, { label: 'Catatan', max: 5000 }) };
    let rid = id;
    if (id) {
      const r = await loadRental(client, s, id, true);
      if (r.status !== 'draft') fail(409, 'Hanya order rental draft yang dapat diubah.');
      const cols = Object.keys(head);
      await client.query(`UPDATE subscriptions.rentals SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...cols.map((k) => head[k])]);
      await client.query(`DELETE FROM subscriptions.rental_lines WHERE rental_id = $1`, [id]);
    } else {
      const number = await nextNumber(client, s.organization.id, 'subscriptions.rental', { prefix: 'RNT' });
      const cols = Object.keys(head);
      rid = (await client.query(`INSERT INTO subscriptions.rentals(organization_id, number, salesperson_id, created_by, ${cols.join(', ')}) VALUES ($1,$2,$3,$3,${cols.map((_, i) => `$${i + 4}`).join(',')}) RETURNING id`,
        [s.organization.id, number, s.user.id, ...cols.map((k) => head[k])])).rows[0].id;
      await logEvent(client, s, 'rental', rid, 'created', `Order rental ${number} dibuat (draft)`);
    }
    for (const [i, l] of lines.entries()) {
      await client.query(`INSERT INTO subscriptions.rental_lines(rental_id, sequence, product_id, description, quantity, rate_unit, rate, periods, amount, tax_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [rid, i, l.product_id, l.description, l.quantity, l.rate_unit, l.rate, l.periods, l.amount, l.tax_id]);
    }
    return id ? { data: { id, amount } } : { status: 201, body: { data: { id: rid, amount } } };
  });
}

async function invoiceRental(client, s, r, kind, lines, note) {
  const inv = await sales.createDraftInvoice(client, s, { customer_id: r.customer_id, lines, due_days: r.due_days, source_label: `rental ${r.number}`, notes: note });
  await client.query(`INSERT INTO subscriptions.billings(organization_id, rental_id, kind, period_start, period_end, invoice_id, amount, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [s.organization.id, r.id, kind, r.start_date, kind === 'late_fee' ? r.returned_at : r.end_date, inv.id, inv.amount_total, s.user.id]);
  return inv;
}
const unitLabel = { day: 'hari', week: 'minggu', month: 'bulan' };

async function rentalAction(req, url, { id, action }) {
  const s = await requirePermission(req, M, action === 'cancel' ? 'approve' : 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const r = await loadRental(client, s, id, true);
    switch (action) {
      case 'confirm': {
        if (r.status !== 'draft') fail(409, 'Hanya order draft yang dapat dikonfirmasi.');
        const lines = r.lines.map((l) => ({ ...l, quantity: Number(l.quantity) }));
        await assertAvailable(client, s, lines, iso(r.start_date), iso(r.end_date), r.id);
        await client.query(`UPDATE subscriptions.rentals SET status = 'reserved', updated_at = now() WHERE id = $1`, [id]);
        const inv = await invoiceRental(client, s, r, 'rental', r.lines.map((l) => ({ product_id: l.product_id, description: `Sewa ${l.description} · ${iso(r.start_date)} s.d. ${iso(r.end_date)} (${l.periods} ${unitLabel[l.rate_unit]})`, quantity: Number(l.quantity) * l.periods, unit_price: Number(l.rate), tax_id: l.tax_id })),
          `Order rental ${r.number}${r.reference ? ` (ref. ${r.reference})` : ''}. Deposit ${Number(r.deposit).toLocaleString('id-ID')} dicatat terpisah.`);
        await logEvent(client, s, 'rental', id, 'confirmed', `Dikonfirmasi, unit dipesan; invoice draft ${inv.amount_total.toLocaleString('id-ID')}`);
        return { data: { id, invoice_id: inv.id } };
      }
      case 'pickup': {
        if (r.status !== 'reserved') fail(409, 'Hanya order yang sudah dikonfirmasi yang dapat diambil.');
        const date = dateValue(b.date, { label: 'Tanggal ambil' }) || today();
        await client.query(`UPDATE subscriptions.rentals SET status = 'picked_up', picked_up_at = $2, updated_at = now() WHERE id = $1`, [id, date]);
        await logEvent(client, s, 'rental', id, 'picked_up', `Barang diserahkan ke customer ${date}`);
        return { data: { id } };
      }
      case 'return': {
        if (r.status !== 'picked_up') fail(409, 'Barang belum diambil customer.');
        const date = dateValue(b.date, { label: 'Tanggal kembali' }) || today();
        if (date < iso(r.picked_up_at)) fail(422, 'Tanggal kembali sebelum tanggal ambil.');
        const late = Math.max(0, daysBetween(r.end_date, date));
        const rps = await rentalProductsFor(client, s.organization.id, r.lines.map((l) => l.product_id));
        let fee = 0; let inv = null;
        if (late && b.charge_late !== false) {
          const lines = r.lines.map((l) => { const rp = rps.get(l.product_id); const daily = rp?.price_day ?? round2(Number(l.rate) / UNIT_DAYS[l.rate_unit]); return { product_id: l.product_id, description: `Denda keterlambatan ${l.description} · ${late} hari`, quantity: Number(l.quantity) * late, unit_price: daily, tax_id: l.tax_id }; });
          fee = round2(lines.reduce((t, l) => t + l.quantity * l.unit_price, 0));
          if (fee > 0) inv = await invoiceRental(client, s, { ...r, returned_at: date }, 'late_fee', lines, `Keterlambatan pengembalian order rental ${r.number}: ${late} hari.`);
        }
        await client.query(`UPDATE subscriptions.rentals SET status = 'returned', returned_at = $2, late_fee = $3, deposit_returned = $4, return_notes = $5, updated_at = now() WHERE id = $1`,
          [id, date, fee, b.deposit_returned === true, text(b.notes, { label: 'Catatan pengembalian', max: 1000 })]);
        await logEvent(client, s, 'rental', id, 'returned', `Barang kembali ${date}${late ? `, terlambat ${late} hari${fee ? ` (denda ${fee.toLocaleString('id-ID')})` : ''}` : ''}${b.deposit_returned ? '; deposit dikembalikan' : ''}`);
        return { data: { id, late_days: late, late_fee: fee, invoice_id: inv?.id || null } };
      }
      case 'cancel': {
        if (!['draft', 'reserved'].includes(r.status)) fail(409, 'Order yang barangnya sudah diambil tidak dapat dibatalkan; catat pengembalian.');
        const reason = text(b.reason, { label: 'Alasan', max: 500, required: true });
        await client.query(`UPDATE subscriptions.rentals SET status = 'cancelled', cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
        const open = (await client.query(`SELECT 1 FROM subscriptions.billings WHERE rental_id = $1 AND status = 'invoiced'`, [id])).rowCount;
        await logEvent(client, s, 'rental', id, 'cancelled', `Dibatalkan: ${reason}${open ? '. Batalkan invoice draft atau buat credit note di Sales.' : ''}`);
        return { data: { id, invoiced: !!open } };
      }
      default: fail(404, 'Aksi tidak dikenal.');
    }
    return null;
  });
}

async function availability(req, url) {
  const s = await requirePermission(req, M, 'read');
  const from = dateValue(url.searchParams.get('from'), { label: 'Dari' }) || today();
  const days = Math.min(Math.max(Number.parseInt(url.searchParams.get('days') || '14', 10) || 14, 1), 62);
  const to = addDays(from, days - 1);
  const rps = (await pool.query(`SELECT * FROM subscriptions.rental_products WHERE organization_id = $1 AND active ORDER BY created_at`, [s.organization.id])).rows;
  const ids = rps.map((r) => r.product_id);
  const products = new Map((await sales.getProducts(s.organization.id, ids)).map((p) => [p.id, p]));
  const { rows } = ids.length ? await pool.query(`SELECT l.product_id, l.quantity, r.id AS rental_id, r.number, r.customer_name, r.status, r.start_date, ${holdEnd} AS end_date FROM subscriptions.rental_lines l JOIN subscriptions.rentals r ON r.id = l.rental_id
      WHERE r.organization_id = $1 AND ${HOLDING} AND r.start_date <= $3 AND ${holdEnd} >= $2 AND l.product_id = ANY($4::uuid[])`, [s.organization.id, from, to, ids]) : { rows: [] };
  const dates = Array.from({ length: days }, (_, i) => addDays(from, i));
  return {
    data: {
      from, to, dates,
      products: rps.map((rp) => {
        const mine = rows.filter((r) => r.product_id === rp.product_id);
        return { product_id: rp.product_id, name: products.get(rp.product_id)?.name || '—', units: rp.units,
          booked: dates.map((d) => mine.filter((r) => iso(r.start_date) <= d && iso(r.end_date) >= d).reduce((t, r) => t + Number(r.quantity), 0)),
          rentals: [...new Map(mine.map((r) => [r.rental_id, { id: r.rental_id, number: r.number, customer_name: r.customer_name, status: r.status, start_date: iso(r.start_date), end_date: iso(r.end_date), quantity: Number(r.quantity) }])).values()] };
      }),
    },
  };
}

// ---------------------------------------------------------------- overview
export async function computeOverview(s) {
  const org = s.organization.id;
  const own = ownScope(s, 'subscriptions'); const ownR = ownScope(s, 'rentals');
  const { rows } = await pool.query(
    `SELECT count(*) FILTER (WHERE x.status = 'active') AS active, count(*) FILTER (WHERE x.status = 'paused') AS paused, count(*) FILTER (WHERE x.status = 'draft') AS draft,
            COALESCE(sum((SELECT sum(l.quantity * l.unit_price) FROM subscriptions.subscription_lines l WHERE l.subscription_id = x.id) / x.interval_months) FILTER (WHERE x.status = 'active'), 0) AS mrr,
            count(*) FILTER (WHERE x.status = 'active' AND x.next_invoice_date <= CURRENT_DATE AND (x.end_date IS NULL OR x.next_invoice_date <= x.end_date)) AS due,
            count(*) FILTER (WHERE x.status = 'cancelled' AND x.updated_at >= date_trunc('month', CURRENT_DATE)) AS churned_month,
            count(*) FILTER (WHERE x.status = 'active' AND x.end_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 30) AS ending_soon
       FROM subscriptions.subscriptions x WHERE x.organization_id = $1 AND ($2::uuid IS NULL OR x.salesperson_id = $2)`, [org, own]);
  const rent = await pool.query(
    `SELECT count(*) FILTER (WHERE status = 'picked_up') AS out, count(*) FILTER (WHERE status = 'picked_up' AND end_date < CURRENT_DATE) AS late,
            count(*) FILTER (WHERE status = 'reserved' AND start_date <= CURRENT_DATE) AS pickup_due, count(*) FILTER (WHERE status = 'picked_up' AND end_date = CURRENT_DATE) AS return_today,
            count(*) FILTER (WHERE status = 'reserved') AS reserved
       FROM subscriptions.rentals WHERE organization_id = $1 AND ($2::uuid IS NULL OR salesperson_id = $2)`, [org, ownR]);
  const r = rows[0];
  const mrr = round2(r.mrr);
  return { ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v)])), mrr, arr: round2(mrr * 12), rental: Object.fromEntries(Object.entries(rent.rows[0]).map(([k, v]) => [k, Number(v)])), currency: await baseCurrency(org) };
}
async function overview(req) {
  const s = await requirePermission(req, M, 'read');
  return { data: await computeOverview(s) };
}

async function lookupCustomers(req, url) {
  const s = await requirePermission(req, M, 'read');
  return { data: await crm.searchCustomers(s.organization.id, (url.searchParams.get('q') || '').trim(), 20) };
}
async function lookupProducts(req, url) {
  const s = await requirePermission(req, M, 'read');
  const rows = await sales.searchProducts(s.organization.id, (url.searchParams.get('q') || '').trim(), 20);
  if (url.searchParams.get('rental') !== '1') return { data: rows };
  const rps = await rentalProductsFor(pool, s.organization.id, rows.map((p) => p.id));
  return { data: rows.filter((p) => rps.get(p.id)?.active).map((p) => ({ ...p, rental: rps.get(p.id) })) };
}
async function lookupTaxes(req) {
  const s = await requirePermission(req, M, 'read');
  return { data: (await sales.getTaxes(s.organization.id)).filter((t) => t.active !== false) };
}

/** Billing run: invoice every due period of auto-invoice subscriptions (all, or one organization). */
export async function runBilling(orgId = null, upTo = today()) {
  const { rows } = await pool.query(
    `SELECT x.id, x.organization_id, COALESCE(x.salesperson_id, x.created_by) AS user_id FROM subscriptions.subscriptions x
       JOIN core.organization_modules om ON om.organization_id = x.organization_id AND om.module_key = 'subscriptions' AND om.enabled
      WHERE x.status = 'active' AND x.auto_invoice AND x.next_invoice_date <= $1 AND (x.end_date IS NULL OR x.next_invoice_date <= x.end_date) AND ($2::uuid IS NULL OR x.organization_id = $2)
      ORDER BY x.next_invoice_date LIMIT 1000`, [upTo, orgId]);
  let count = 0; const errors = [];
  for (const r of rows) {
    if (!r.user_id) continue;
    const s = { organization: { id: r.organization_id }, user: { id: r.user_id }, isOrgAdmin: true, rolePermissions: null, recordScopes: new Map() };
    try { count += await tx(async (client) => { const sub = await loadSubscription(client, s, r.id, true); return (await billDue(client, s, sub, upTo)).length; }); }
    catch (e) { errors.push({ id: r.id, error: e.message }); console.error('Subscription billing', r.id, e.message); }
  }
  return { invoices: count, errors };
}
async function runBillingNow(req) {
  const s = await requirePermission(req, M, 'approve');
  const r = await runBilling(s.organization.id);
  await audit(null, s, { action: 'POST', resourceType: 'subscriptions.billing', summary: `Billing run: ${r.invoices} invoice(s)`, moduleKey: M });
  return { data: r };
}

const match = createRouter('/api/subscriptions', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM subscriptions.subscriptions LIMIT 1'); return { status: 'ok', module: 'subscriptions' }; }],
  ['GET', '/overview', overview],
  ['GET', '/lookup/customers', lookupCustomers],
  ['GET', '/lookup/products', lookupProducts],
  ['GET', '/lookup/taxes', lookupTaxes],
  ['GET', '/plans', listPlans],
  ['POST', '/plans', (req, url) => savePlan(req, url, {})],
  ['PUT', '/plans/:id', savePlan],
  ['GET', '/subscriptions', listSubscriptions],
  ['POST', '/subscriptions', (req, url) => saveSubscription(req, url, {})],
  ['GET', '/subscriptions/:id', getSubscription],
  ['PUT', '/subscriptions/:id', saveSubscription],
  ['POST', '/subscriptions/:id/actions/:action', subscriptionAction],
  ['POST', '/billing/run', runBillingNow],
  ['GET', '/rental-products', listRentalProducts],
  ['POST', '/rental-products', (req, url) => saveRentalProduct(req, url, {})],
  ['PUT', '/rental-products/:id', saveRentalProduct],
  ['GET', '/rentals', listRentals],
  ['POST', '/rentals', (req, url) => saveRental(req, url, {})],
  ['GET', '/rentals/:id', getRental],
  ['PUT', '/rentals/:id', saveRental],
  ['POST', '/rentals/:id/actions/:action', rentalAction],
  ['GET', '/availability', availability],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/subscriptions/')) return false;
  return dispatch(match, req, res, pathname, 'Subscriptions');
}

export async function summary(session) {
  const o = await computeOverview(session);
  return {
    title: 'Subscriptions & Rental', currency: o.currency,
    kpis: [
      { key: 'mrr', label: 'MRR (pendapatan berulang)', value: o.mrr, format: 'money', hint: `${o.active} langganan aktif · ARR ${Math.round(o.arr).toLocaleString('id-ID')}`, link: '/subscriptions/list' },
      { key: 'due', label: 'Langganan perlu ditagih', value: o.due, format: 'number', hint: o.ending_soon ? `${o.ending_soon} kontrak berakhir ≤ 30 hari` : '', tone: o.due ? 'warning' : 'neutral', link: '/subscriptions/list?due=1' },
      { key: 'rental', label: 'Barang sedang disewa', value: o.rental.out, format: 'number', hint: o.rental.late ? `${o.rental.late} terlambat kembali` : `${o.rental.reserved} pemesanan`, tone: o.rental.late ? 'warning' : 'neutral', link: '/subscriptions/rentals' },
    ],
  };
}

export async function search(session, q) {
  const [subs, rentals] = await Promise.all([
    pool.query(`SELECT id, number, customer_name, status FROM subscriptions.subscriptions WHERE organization_id = $1 AND (number ILIKE '%' || $2 || '%' OR customer_name ILIKE '%' || $2 || '%') ORDER BY created_at DESC LIMIT 5`, [session.organization.id, q]),
    pool.query(`SELECT id, number, customer_name, status FROM subscriptions.rentals WHERE organization_id = $1 AND (number ILIKE '%' || $2 || '%' OR customer_name ILIKE '%' || $2 || '%') ORDER BY created_at DESC LIMIT 5`, [session.organization.id, q]),
  ]);
  return [...subs.rows.map((r) => ({ module_key: key, type: 'Langganan', label: `${r.number} · ${r.customer_name}`, hint: r.status, link: `/subscriptions/list/${r.id}` })),
    ...rentals.rows.map((r) => ({ module_key: key, type: 'Rental', label: `${r.number} · ${r.customer_name}`, hint: r.status, link: `/subscriptions/rentals/${r.id}` }))];
}

export function init() {
  // A cancelled Sales invoice frees its billing: the latest subscription period is billed again on the next run.
  subscribe('sales.invoice.cancelled', async (client, s, e) => {
    const { rows } = await client.query(`UPDATE subscriptions.billings SET status = 'cancelled' WHERE invoice_id = $1 AND status = 'invoiced' RETURNING *`, [e.payload.invoice_id]);
    for (const b of rows) {
      if (b.kind === 'period' && b.subscription_id) {
        const r = await client.query(`UPDATE subscriptions.subscriptions SET next_invoice_date = $2, status = CASE WHEN status = 'expired' THEN 'active' ELSE status END, updated_at = now()
                                         WHERE id = $1 AND next_invoice_date = $3::date + 1 RETURNING number`, [b.subscription_id, b.period_start, b.period_end]);
        await client.query(`INSERT INTO subscriptions.events(organization_id, document_type, document_id, event_type, summary, actor_id) VALUES ($1,'subscription',$2,'invoice_cancelled',$3,$4)`,
          [b.organization_id, b.subscription_id, `Invoice periode ${iso(b.period_start)} s.d. ${iso(b.period_end)} dibatalkan di Sales${r.rowCount ? '; periode ini akan ditagih ulang' : ''}`, s.user.id]);
      } else if (b.rental_id) {
        await client.query(`INSERT INTO subscriptions.events(organization_id, document_type, document_id, event_type, summary, actor_id) VALUES ($1,'rental',$2,'invoice_cancelled',$3,$4)`,
          [b.organization_id, b.rental_id, `Invoice ${b.kind === 'late_fee' ? 'denda keterlambatan' : 'sewa'} dibatalkan di Sales`, s.user.id]);
      }
    }
  });
}

export function startBackground(intervalMs = Number(process.env.ORVA_BILLING_INTERVAL_MS) || 3600 * 1000) {
  const run = () => runBilling().catch((e) => console.error('Subscription billing:', e.message));
  setTimeout(run, 60000).unref();
  setInterval(run, intervalMs).unref();
}

export { analytics } from './analytics.mjs';
