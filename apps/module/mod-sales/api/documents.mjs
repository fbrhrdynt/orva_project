// Sales documents: Quotation → Sales Order → Delivery → Invoice → Payment.
// Every state change is validated server-side, numbered, recorded in the
// document history and the audit trail, and published as a domain event.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { fail, readJson, requireUuid, isUuid, text, decimal, dateValue, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission, can } from '../../../platform/lib/session.mjs';
import { audit, publish, nextNumber } from '../../../platform/lib/audit.mjs';
import { contract as crm } from '../../mod-crm/api/module.mjs';
import {
  MODULE, SEQUENCES, STATUS_LABELS, round2, todayIso, addDays, salesSettings, ensureDefaults, ownScope, logDocEvent, docEvents,
  notifyApprovers, notifyUser, priceLines, replaceLines, getLines, customerSnapshot, paymentTermDays, assertSalesperson,
} from './common.mjs';

const QUOTATION_STATUS_SQL = `CASE WHEN q.status IN ('draft','pending_approval','approved','sent') AND q.valid_until < CURRENT_DATE THEN 'expired' ELSE q.status END`;
const EPS = 0.00005;

/** Accounting figures carried by sales.invoice.posted (Finance books from the event, not from sales tables). */
function invoiceAccounting(inv) {
  return {
    move_type: inv.move_type, invoice_date: inv.invoice_date, due_date: inv.due_date, customer_name: inv.customer_name,
    amount_untaxed: Number(inv.amount_untaxed), amount_tax: Number(inv.amount_tax),
  };
}

function eventPayload(kind, doc, extra = {}) {
  const labels = { quotation: 'Quotation', order: 'Sales Order', invoice: doc.move_type === 'credit_note' ? 'Credit Note' : 'Invoice' };
  const paths = { quotation: 'quotations', order: 'orders', invoice: 'invoices' };
  return {
    document_label: labels[kind], number: doc.number, customer_id: doc.customer_id, opportunity_id: doc.opportunity_id || null,
    amount_total: Number(doc.amount_total), currency: doc.currency, link: `/sales/${paths[kind]}/${doc.id}`, ...extra,
  };
}

/** Payload for sales.order.confirmed: header plus lines, so other modules never read sales tables. */
async function orderConfirmedPayload(client, order, extra) {
  const lines = await getLines(client, 'order_lines', order.id);
  return eventPayload('order', order, {
    ...extra, customer_name: order.customer_name, order_date: order.order_date, commitment_date: order.commitment_date,
    lines: lines.map((l) => ({ order_line_id: l.id, product_id: l.product_id, description: l.description, quantity: Number(l.quantity), uom_name: l.uom_name })),
  });
}

/** True when the organization runs Inventory: goods are then delivered through Inventory operations. */
export async function inventoryEnabled(db, orgId) {
  const { rows } = await db.query(
    `SELECT 1 FROM core.organization_modules om JOIN core.modules m USING (module_key)
      WHERE om.organization_id = $1 AND om.module_key = 'inventory' AND om.enabled AND m.status = 'available'`, [orgId]);
  return rows.length > 0;
}

async function lockDoc(client, table, id, orgId, label) {
  requireUuid(id, label);
  const { rows } = await client.query(`SELECT * FROM sales.${table} WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [id, orgId]);
  if (!rows.length) fail(404, `${label} tidak ditemukan.`);
  return rows[0];
}

function assertOwn(session, resource, doc) {
  const own = ownScope(session, resource);
  if (own && doc.salesperson_id !== own) fail(404, 'Dokumen tidak ditemukan.');
}

// =============================================================== QUOTATIONS
export async function listQuotations(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id];
  const where = ['q.organization_id = $1'];
  const add = (sql, v) => { values.push(v); where.push(sql.replaceAll('?', `$${values.length}`)); };
  const status = url.searchParams.get('status');
  if (status === 'open') where.push(`q.status IN ('draft','pending_approval','approved','sent') AND q.valid_until >= CURRENT_DATE`);
  else if (status) add(`${QUOTATION_STATUS_SQL} = ?`, status);
  else if (url.searchParams.get('include_superseded') !== '1') where.push(`q.status <> 'superseded'`);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) add(`(q.number ILIKE '%' || ? || '%' OR q.customer_name ILIKE '%' || ? || '%' OR q.opportunity_name ILIKE '%' || ? || '%')`, q);
  const customer = url.searchParams.get('customer_id');
  if (customer) add('q.customer_id = ?', requireUuid(customer, 'Customer'));
  const opportunity = url.searchParams.get('opportunity_id');
  if (opportunity) add('q.opportunity_id = ?', requireUuid(opportunity, 'Opportunity'));
  const own = ownScope(s, 'quotations') || (url.searchParams.get('mine') === '1' ? s.user.id : null);
  if (own) add('q.salesperson_id = ?', own);
  const sortMap = { number: 'q.number', customer_name: 'lower(q.customer_name)', quotation_date: 'q.quotation_date', valid_until: 'q.valid_until', amount_total: 'q.amount_total', status: 'q.status', created_at: 'q.created_at' };
  const sort = sortMap[url.searchParams.get('sort')] || 'q.created_at';
  const dir = url.searchParams.get('direction') === 'asc' ? 'ASC' : 'DESC';
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM sales.quotations q WHERE ${w}`, values),
    pool.query(
      `SELECT q.id, q.number, q.revision, q.customer_id, q.customer_name, q.opportunity_name, q.quotation_date, q.valid_until, q.currency,
              q.amount_total, q.status, ${QUOTATION_STATUS_SQL} AS display_status, q.approval_required, q.order_id, u.full_name AS salesperson_name
         FROM sales.quotations q LEFT JOIN core.users u ON u.id = q.salesperson_id
        WHERE ${w} ORDER BY ${sort} ${dir}, q.id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

export async function getQuotation(req, url, { id }) {
  requireUuid(id, 'Quotation');
  const s = await requirePermission(req, MODULE, 'read');
  const { rows } = await pool.query(
    `SELECT q.*, ${QUOTATION_STATUS_SQL} AS display_status, u.full_name AS salesperson_name, a.full_name AS approved_by_name,
            pt.name AS payment_term_name, o.number AS order_number, prev.number AS revision_of_number
       FROM sales.quotations q
       LEFT JOIN core.users u ON u.id = q.salesperson_id LEFT JOIN core.users a ON a.id = q.approved_by
       LEFT JOIN sales.payment_terms pt ON pt.id = q.payment_term_id LEFT JOIN sales.orders o ON o.id = q.order_id
       LEFT JOIN sales.quotations prev ON prev.id = q.revision_of
      WHERE q.id = $1 AND q.organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Quotation tidak ditemukan.');
  const doc = rows[0];
  assertOwn(s, 'quotations', doc);
  const [lines, events, revisions] = await Promise.all([
    getLines(pool, 'quotation_lines', id),
    docEvents(s.organization.id, 'quotation', id),
    pool.query(`SELECT id, number, revision, status FROM sales.quotations WHERE organization_id = $1 AND (id = $2 OR revision_of = $2 OR id = $3) AND id <> $4 ORDER BY revision`,
      [s.organization.id, doc.revision_of || id, doc.revision_of, id]),
  ]);
  return { data: { ...doc, lines, events, revisions: revisions.rows, status_label: STATUS_LABELS.quotation[doc.display_status] } };
}

async function quotationHeader(client, s, b, settings) {
  const orgId = s.organization.id;
  const customer = await customerSnapshot(crm, orgId, b.customer_id, client);
  let opportunity = { opportunity_id: null, opportunity_name: '' };
  if (b.opportunity_id) {
    const opp = await crm.getOpportunity(orgId, b.opportunity_id, client);
    if (!opp) fail(422, 'Opportunity tidak ditemukan di CRM.');
    if (opp.customer_id && opp.customer_id !== customer.customer_id) fail(422, 'Opportunity tersebut milik customer lain.');
    opportunity = { opportunity_id: opp.id, opportunity_name: opp.name };
  }
  const quotationDate = dateValue(b.quotation_date, { label: 'Tanggal quotation' }) || todayIso();
  const validUntil = dateValue(b.valid_until, { label: 'Berlaku sampai' }) || addDays(quotationDate, settings.quotation_validity_days);
  if (validUntil < quotationDate) fail(422, 'Tanggal berlaku tidak boleh sebelum tanggal quotation.');
  if (b.payment_term_id) await paymentTermDays(client, orgId, b.payment_term_id);
  return {
    ...customer, ...opportunity,
    contact_name: text(b.contact_name, { label: 'Kontak', max: 200 }),
    salesperson_id: (await assertSalesperson(client, orgId, b.salesperson_id)) || s.user.id,
    quotation_date: quotationDate, valid_until: validUntil,
    payment_term_id: b.payment_term_id || null,
    notes: text(b.notes, { label: 'Catatan', max: 5000 }),
    terms: text(b.terms ?? settings.default_terms, { label: 'Syarat & ketentuan', max: 5000 }),
  };
}

function needsApproval(settings, totals, maxDiscount) {
  const byAmount = settings.quotation_approval_threshold > 0 && totals.amount_total >= settings.quotation_approval_threshold;
  const byDiscount = settings.max_discount_without_approval > 0 && maxDiscount > settings.max_discount_without_approval;
  return byAmount || byDiscount;
}

export async function createQuotation(req) {
  const s = await requirePermission(req, MODULE, 'create');
  const b = await readJson(req);
  await ensureDefaults(s.organization.id);
  return tx(async (client) => {
    const settings = await salesSettings(s.organization.id, client);
    const header = await quotationHeader(client, s, b, settings);
    const { lines, totals, maxDiscount } = await priceLines(client, s.organization.id, b.lines);
    const number = await nextNumber(client, s.organization.id, SEQUENCES.quotation.key, { prefix: SEQUENCES.quotation.prefix });
    const cols = { ...header, ...totals, number, currency: settings.currency, approval_required: needsApproval(settings, totals, maxDiscount), created_by: s.user.id, updated_by: s.user.id };
    const keys = Object.keys(cols);
    const { rows } = await client.query(
      `INSERT INTO sales.quotations(organization_id, ${keys.join(', ')}) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING *`,
      [s.organization.id, ...keys.map((k) => cols[k])]);
    const doc = rows[0];
    await replaceLines(client, 'quotation_lines', doc.id, lines);
    await logDocEvent(client, s, 'quotation', doc.id, 'created', `Quotation ${number} dibuat`);
    await audit(client, s, { action: 'CREATE', resourceType: 'sales.quotation', resourceId: doc.id, summary: `Created quotation ${number}`, moduleKey: MODULE });
    await publish(client, s, 'sales.quotation.created', eventPayload('quotation', doc, { quotation_id: doc.id, status_label: 'dibuat' }));
    return { status: 201, body: { data: { id: doc.id, number } } };
  });
}

export async function updateQuotation(req, url, { id }) {
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const doc = await lockDoc(client, 'quotations', id, s.organization.id, 'Quotation');
    assertOwn(s, 'quotations', doc);
    if (doc.status !== 'draft') fail(409, 'Hanya quotation berstatus Draft yang dapat diubah. Gunakan Revisi untuk quotation yang sudah dikirim/disetujui.');
    const settings = await salesSettings(s.organization.id, client);
    const header = await quotationHeader(client, s, { ...b, customer_id: b.customer_id || doc.customer_id }, settings);
    const { lines, totals, maxDiscount } = await priceLines(client, s.organization.id, b.lines);
    const cols = { ...header, ...totals, approval_required: needsApproval(settings, totals, maxDiscount), approved_by: null, approved_at: null, updated_by: s.user.id };
    const keys = Object.keys(cols);
    await client.query(
      `UPDATE sales.quotations SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')}, updated_at = now() WHERE id = $1 AND organization_id = $2`,
      [id, s.organization.id, ...keys.map((k) => cols[k])]);
    await replaceLines(client, 'quotation_lines', id, lines);
    await logDocEvent(client, s, 'quotation', id, 'updated', `Quotation diperbarui (total ${totals.amount_total.toLocaleString('id-ID')})`);
    return { data: { id } };
  });
}

async function createOrderFromQuotation(client, s, q, b) {
  const number = await nextNumber(client, s.organization.id, SEQUENCES.order.key, { prefix: SEQUENCES.order.prefix });
  const commitment = dateValue(b.commitment_date, { label: 'Tanggal komitmen' });
  const { rows } = await client.query(
    `INSERT INTO sales.orders(organization_id, number, quotation_id, customer_id, customer_name, customer_email, customer_phone, customer_address, contact_name,
       opportunity_id, customer_reference, salesperson_id, order_date, commitment_date, payment_term_id, currency, notes, terms,
       amount_untaxed, amount_discount, amount_tax, amount_total, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,CURRENT_DATE,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$22) RETURNING *`,
    [s.organization.id, number, q.id, q.customer_id, q.customer_name, q.customer_email, q.customer_phone, q.customer_address, q.contact_name,
      q.opportunity_id, text(b.customer_reference, { label: 'Referensi customer (PO)', max: 120 }), q.salesperson_id, commitment, q.payment_term_id, q.currency,
      q.notes, q.terms, q.amount_untaxed, q.amount_discount, q.amount_tax, q.amount_total, s.user.id]);
  const order = rows[0];
  const qLines = await getLines(client, 'quotation_lines', q.id);
  await replaceLines(client, 'order_lines', order.id, qLines, ['qty_delivered', 'qty_invoiced']);
  return order;
}

export async function quotationAction(req, url, { id, action }) {
  const permission = ['approve', 'reject_approval'].includes(action) ? 'approve' : action === 'duplicate' ? 'create' : 'update';
  const s = await requirePermission(req, MODULE, permission);
  const b = await readJson(req);
  return tx(async (client) => {
    const q = await lockDoc(client, 'quotations', id, s.organization.id, 'Quotation');
    assertOwn(s, 'quotations', q);
    const expired = ['draft', 'pending_approval', 'approved', 'sent'].includes(q.status) && q.valid_until < todayIso();
    const setStatus = (status, extra = '') => client.query(
      `UPDATE sales.quotations SET status = $2, updated_by = $3, updated_at = now() ${extra} WHERE id = $1`, [id, status, s.user.id]);
    const reason = () => text(b.reason, { label: 'Alasan', max: 500, required: true });
    const link = `/sales/quotations/${id}`;

    switch (action) {
      case 'request_approval': {
        if (q.status !== 'draft') fail(409, 'Hanya quotation Draft yang dapat diajukan untuk persetujuan.');
        if (!q.approval_required) fail(409, 'Quotation ini tidak memerlukan persetujuan.');
        await setStatus('pending_approval');
        await logDocEvent(client, s, 'quotation', id, 'approval_requested', 'Persetujuan diminta');
        await notifyApprovers(client, s, `Persetujuan quotation ${q.number}`, `${q.customer_name} · ${q.currency} ${Number(q.amount_total).toLocaleString('id-ID')}`, link);
        break;
      }
      case 'approve': {
        if (q.status !== 'pending_approval') fail(409, 'Quotation tidak sedang menunggu persetujuan.');
        await client.query(`UPDATE sales.quotations SET status = 'approved', approved_by = $2, approved_at = now(), updated_by = $2, updated_at = now() WHERE id = $1`, [id, s.user.id]);
        await logDocEvent(client, s, 'quotation', id, 'approved', 'Quotation disetujui');
        await notifyUser(client, s, q.salesperson_id, `Quotation ${q.number} disetujui`, q.customer_name, link);
        break;
      }
      case 'reject_approval': {
        if (q.status !== 'pending_approval') fail(409, 'Quotation tidak sedang menunggu persetujuan.');
        const r = reason();
        await client.query(`UPDATE sales.quotations SET status = 'draft', status_reason = $2, updated_by = $3, updated_at = now() WHERE id = $1`, [id, r, s.user.id]);
        await logDocEvent(client, s, 'quotation', id, 'approval_rejected', `Persetujuan ditolak: ${r}`);
        await notifyUser(client, s, q.salesperson_id, `Quotation ${q.number} perlu perbaikan`, r, link);
        break;
      }
      case 'send': {
        if (!['draft', 'approved', 'sent'].includes(q.status)) fail(409, 'Quotation pada status ini tidak dapat dikirim.');
        if (q.approval_required && !q.approved_at) fail(409, 'Quotation ini memerlukan persetujuan sebelum dikirim ke customer.');
        if (expired) fail(409, 'Quotation sudah kedaluwarsa. Buat revisi dengan masa berlaku baru.');
        await client.query(`UPDATE sales.quotations SET status = 'sent', sent_at = now(), updated_by = $2, updated_at = now() WHERE id = $1`, [id, s.user.id]);
        const channel = text(b.channel, { label: 'Kanal', max: 40 }) || 'manual';
        await logDocEvent(client, s, 'quotation', id, 'sent', `Quotation ditandai terkirim ke customer (${channel})`);
        await publish(client, s, 'sales.quotation.sent', eventPayload('quotation', q, { quotation_id: id, status_label: 'dikirim ke customer' }));
        break;
      }
      case 'confirm': {
        if (!['draft', 'approved', 'sent'].includes(q.status)) fail(409, 'Quotation pada status ini tidak dapat dikonfirmasi.');
        if (q.approval_required && !q.approved_at) fail(409, 'Quotation ini memerlukan persetujuan sebelum dikonfirmasi menjadi Sales Order.');
        if (expired) fail(409, 'Quotation sudah kedaluwarsa. Buat revisi dengan masa berlaku baru.');
        const order = await createOrderFromQuotation(client, s, q, b);
        await client.query(`UPDATE sales.quotations SET status = 'accepted', accepted_at = now(), order_id = $2, updated_by = $3, updated_at = now() WHERE id = $1`, [id, order.id, s.user.id]);
        await logDocEvent(client, s, 'quotation', id, 'confirmed', `Dikonfirmasi menjadi Sales Order ${order.number}`, { order_id: order.id });
        await logDocEvent(client, s, 'order', order.id, 'created', `Sales Order dibuat dari quotation ${q.number}`, { quotation_id: id });
        await audit(client, s, { action: 'CONFIRM', resourceType: 'sales.order', resourceId: order.id, summary: `Confirmed ${q.number} as ${order.number}`, moduleKey: MODULE });
        await publish(client, s, 'sales.order.confirmed', await orderConfirmedPayload(client, order, { order_id: order.id, quotation_id: id }));
        return { data: { id, order_id: order.id, order_number: order.number } };
      }
      case 'mark_rejected': {
        if (!['sent', 'approved'].includes(q.status)) fail(409, 'Hanya quotation terkirim/disetujui yang dapat ditandai ditolak customer.');
        const r = reason();
        await client.query(`UPDATE sales.quotations SET status = 'rejected', status_reason = $2, updated_by = $3, updated_at = now() WHERE id = $1`, [id, r, s.user.id]);
        await logDocEvent(client, s, 'quotation', id, 'rejected', `Ditolak customer: ${r}`);
        break;
      }
      case 'cancel': {
        if (!['draft', 'pending_approval', 'approved', 'sent'].includes(q.status)) fail(409, 'Quotation pada status ini tidak dapat dibatalkan.');
        const r = reason();
        await client.query(`UPDATE sales.quotations SET status = 'cancelled', status_reason = $2, updated_by = $3, updated_at = now() WHERE id = $1`, [id, r, s.user.id]);
        await logDocEvent(client, s, 'quotation', id, 'cancelled', `Dibatalkan: ${r}`);
        await audit(client, s, { action: 'CANCEL', resourceType: 'sales.quotation', resourceId: id, summary: `Cancelled quotation ${q.number}`, moduleKey: MODULE });
        break;
      }
      case 'reset_to_draft': {
        if (!['pending_approval', 'cancelled', 'rejected'].includes(q.status)) fail(409, 'Quotation ini tidak dapat dikembalikan ke Draft. Gunakan Revisi.');
        await client.query(`UPDATE sales.quotations SET status = 'draft', approved_by = NULL, approved_at = NULL, updated_by = $2, updated_at = now() WHERE id = $1`, [id, s.user.id]);
        await logDocEvent(client, s, 'quotation', id, 'reset', 'Dikembalikan ke Draft');
        break;
      }
      case 'revise':
      case 'duplicate': {
        if (action === 'revise' && !['sent', 'approved', 'rejected', 'pending_approval'].includes(q.status)) fail(409, 'Revisi hanya untuk quotation yang sudah diajukan/dikirim/ditolak. Quotation Draft dapat langsung diedit.');
        const settings = await salesSettings(s.organization.id, client);
        let number; let revision = 0; let revisionOf = null;
        if (action === 'revise') {
          const base = q.number.replace(/-R\d+$/, '');
          const root = q.revision_of || q.id;
          const max = await client.query(`SELECT COALESCE(max(revision),0) AS r FROM sales.quotations WHERE organization_id = $1 AND (id = $2 OR revision_of = $2)`, [s.organization.id, root]);
          revision = Number(max.rows[0].r) + 1; revisionOf = root; number = `${base}-R${revision}`;
        } else {
          number = await nextNumber(client, s.organization.id, SEQUENCES.quotation.key, { prefix: SEQUENCES.quotation.prefix });
        }
        const quotationDate = todayIso();
        const { rows } = await client.query(
          `INSERT INTO sales.quotations(organization_id, number, revision, revision_of, customer_id, customer_name, customer_email, customer_phone, customer_address,
             contact_name, opportunity_id, opportunity_name, salesperson_id, quotation_date, valid_until, payment_term_id, currency, approval_required,
             notes, terms, amount_untaxed, amount_discount, amount_tax, amount_total, created_by, updated_by)
           SELECT organization_id, $2, $3, $4, customer_id, customer_name, customer_email, customer_phone, customer_address, contact_name, opportunity_id, opportunity_name,
                  salesperson_id, $5::date, $6::date, payment_term_id, currency, approval_required, notes, terms, amount_untaxed, amount_discount, amount_tax, amount_total, $7, $7
             FROM sales.quotations WHERE id = $1 RETURNING id, number`,
          [id, number, revision, revisionOf, quotationDate, addDays(quotationDate, settings.quotation_validity_days), s.user.id]);
        const copy = rows[0];
        await replaceLines(client, 'quotation_lines', copy.id, await getLines(client, 'quotation_lines', id));
        if (action === 'revise') {
          await setStatus('superseded');
          await logDocEvent(client, s, 'quotation', id, 'superseded', `Digantikan oleh revisi ${number}`, { revision_id: copy.id });
          await logDocEvent(client, s, 'quotation', copy.id, 'created', `Revisi ${revision} dari ${q.number}`, { revision_of: id });
        } else {
          await logDocEvent(client, s, 'quotation', copy.id, 'created', `Duplikat dari ${q.number}`);
        }
        return { data: { id: copy.id, number } };
      }
      default:
        fail(404, 'Aksi quotation tidak dikenal.');
    }
    return { data: { id } };
  });
}

// =================================================================== ORDERS
function orderProgressSql(alias = 'o') {
  return `
    (SELECT CASE WHEN COALESCE(sum(l.quantity),0) = 0 THEN 'nothing'
                 WHEN sum(LEAST(l.qty_delivered, l.quantity)) >= sum(l.quantity) THEN 'delivered'
                 WHEN sum(l.qty_delivered) > 0 THEN 'partial' ELSE 'pending' END FROM sales.order_lines l WHERE l.document_id = ${alias}.id) AS delivery_status,
    (SELECT CASE WHEN COALESCE(sum(l.quantity),0) = 0 THEN 'nothing'
                 WHEN sum(LEAST(l.qty_invoiced, l.quantity)) >= sum(l.quantity) THEN 'invoiced'
                 WHEN sum(l.qty_invoiced) > 0 THEN 'partial' ELSE 'to_invoice' END FROM sales.order_lines l WHERE l.document_id = ${alias}.id) AS invoice_status`;
}

export async function listOrders(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id];
  const where = ['o.organization_id = $1'];
  const add = (sql, v) => { values.push(v); where.push(sql.replaceAll('?', `$${values.length}`)); };
  const status = url.searchParams.get('status');
  if (status) add('o.status = ?', oneOf(status, ['confirmed', 'done', 'cancelled'], 'Status'));
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) add(`(o.number ILIKE '%' || ? || '%' OR o.customer_name ILIKE '%' || ? || '%' OR o.customer_reference ILIKE '%' || ? || '%')`, q);
  const customer = url.searchParams.get('customer_id');
  if (customer) add('o.customer_id = ?', requireUuid(customer, 'Customer'));
  const own = ownScope(s, 'orders') || (url.searchParams.get('mine') === '1' ? s.user.id : null);
  if (own) add('o.salesperson_id = ?', own);
  const progress = url.searchParams.get('progress');
  const w = where.join(' AND ');
  const sortMap = { number: 'o.number', customer_name: 'lower(o.customer_name)', order_date: 'o.order_date', amount_total: 'o.amount_total', commitment_date: 'o.commitment_date', created_at: 'o.created_at' };
  const sort = sortMap[url.searchParams.get('sort')] || 'o.created_at';
  const dir = url.searchParams.get('direction') === 'asc' ? 'ASC' : 'DESC';
  const base = `SELECT o.id, o.number, o.customer_id, o.customer_name, o.customer_reference, o.order_date, o.commitment_date, o.currency, o.amount_total, o.status,
                       q.number AS quotation_number, u.full_name AS salesperson_name, o.created_at, ${orderProgressSql('o')}
                  FROM sales.orders o LEFT JOIN sales.quotations q ON q.id = o.quotation_id LEFT JOIN core.users u ON u.id = o.salesperson_id WHERE ${w}`;
  const progressFilter = progress === 'to_deliver' ? `WHERE x.status = 'confirmed' AND x.delivery_status IN ('pending','partial')`
    : progress === 'to_invoice' ? `WHERE x.status <> 'cancelled' AND x.invoice_status IN ('to_invoice','partial')` : '';
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM (${base}) x ${progressFilter}`, values),
    pool.query(`SELECT * FROM (${base}) x ${progressFilter} ORDER BY ${sort.replace(/^o\./, 'x.').replace('lower(o.', 'lower(x.')} ${dir}, x.id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

export async function getOrder(req, url, { id }) {
  requireUuid(id, 'Sales Order');
  const s = await requirePermission(req, MODULE, 'read');
  const { rows } = await pool.query(
    `SELECT o.*, ${orderProgressSql('o')}, q.number AS quotation_number, u.full_name AS salesperson_name, pt.name AS payment_term_name
       FROM sales.orders o LEFT JOIN sales.quotations q ON q.id = o.quotation_id LEFT JOIN core.users u ON u.id = o.salesperson_id
       LEFT JOIN sales.payment_terms pt ON pt.id = o.payment_term_id
      WHERE o.id = $1 AND o.organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Sales Order tidak ditemukan.');
  const order = rows[0];
  assertOwn(s, 'orders', order);
  const [lines, deliveries, invoices, events, drafted] = await Promise.all([
    getLines(pool, 'order_lines', id),
    pool.query(`SELECT d.id, d.number, d.delivery_date, d.reference, d.notes, u.full_name AS created_by_name,
                       (SELECT json_agg(json_build_object('order_line_id', dl.order_line_id, 'quantity', dl.quantity)) FROM sales.delivery_lines dl WHERE dl.delivery_id = d.id) AS lines
                  FROM sales.deliveries d LEFT JOIN core.users u ON u.id = d.created_by WHERE d.order_id = $1 ORDER BY d.created_at`, [id]),
    pool.query(`SELECT id, number, move_type, invoice_date, due_date, status, payment_state, amount_total, amount_residual FROM sales.invoices WHERE order_id = $1 ORDER BY created_at`, [id]),
    docEvents(s.organization.id, 'order', id),
    pool.query(`SELECT il.order_line_id, sum(il.quantity) AS qty FROM sales.invoice_lines il JOIN sales.invoices i ON i.id = il.document_id
                 WHERE i.order_id = $1 AND i.status = 'draft' GROUP BY 1`, [id]),
  ]);
  const draftQty = new Map(drafted.rows.map((r) => [r.order_line_id, Number(r.qty)]));
  const types = new Map((await pool.query(`SELECT id, product_type FROM sales.products WHERE organization_id = $1 AND id = ANY($2::uuid[])`,
    [s.organization.id, lines.map((l) => l.product_id).filter(Boolean)])).rows.map((r) => [r.id, r.product_type]));
  const viaInventory = await inventoryEnabled(pool, s.organization.id);
  return {
    data: {
      ...order, inventory_enabled: viaInventory,
      lines: lines.map((l) => ({ ...l, product_type: types.get(l.product_id) || null, delivered_by_inventory: viaInventory && types.get(l.product_id) === 'goods', qty_to_deliver: Math.max(0, Number(l.quantity) - Number(l.qty_delivered)), qty_to_invoice: Math.max(0, Number(l.quantity) - Number(l.qty_invoiced) - (draftQty.get(l.id) || 0)) })),
      deliveries: deliveries.rows, invoices: invoices.rows, events, status_label: STATUS_LABELS.order[order.status],
    },
  };
}

export async function createDirectOrder(req) {
  const s = await requirePermission(req, MODULE, 'create');
  const b = await readJson(req);
  await ensureDefaults(s.organization.id);
  const directReason = text(b.direct_reason, { label: 'Alasan Sales Order tanpa quotation', max: 500, required: true });
  return tx(async (client) => {
    const settings = await salesSettings(s.organization.id, client);
    const customer = await customerSnapshot(crm, s.organization.id, b.customer_id, client);
    const { lines, totals } = await priceLines(client, s.organization.id, b.lines);
    if (b.payment_term_id) await paymentTermDays(client, s.organization.id, b.payment_term_id);
    const number = await nextNumber(client, s.organization.id, SEQUENCES.order.key, { prefix: SEQUENCES.order.prefix });
    const { rows } = await client.query(
      `INSERT INTO sales.orders(organization_id, number, direct_reason, customer_id, customer_name, customer_email, customer_phone, customer_address, contact_name,
         customer_reference, salesperson_id, order_date, commitment_date, payment_term_id, currency, notes, terms,
         amount_untaxed, amount_discount, amount_tax, amount_total, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$22) RETURNING *`,
      [s.organization.id, number, directReason, customer.customer_id, customer.customer_name, customer.customer_email, customer.customer_phone, customer.customer_address,
        text(b.contact_name, { label: 'Kontak', max: 200 }), text(b.customer_reference, { label: 'Referensi customer', max: 120 }),
        (await assertSalesperson(client, s.organization.id, b.salesperson_id)) || s.user.id,
        dateValue(b.order_date, { label: 'Tanggal order' }) || todayIso(), dateValue(b.commitment_date, { label: 'Tanggal komitmen' }), b.payment_term_id || null,
        settings.currency, text(b.notes, { label: 'Catatan', max: 5000 }), text(b.terms ?? settings.default_terms, { label: 'Syarat', max: 5000 }),
        totals.amount_untaxed, totals.amount_discount, totals.amount_tax, totals.amount_total, s.user.id]);
    const order = rows[0];
    await replaceLines(client, 'order_lines', order.id, lines, ['qty_delivered', 'qty_invoiced']);
    await logDocEvent(client, s, 'order', order.id, 'created', `Sales Order dibuat langsung: ${directReason}`);
    await audit(client, s, { action: 'CREATE', resourceType: 'sales.order', resourceId: order.id, summary: `Created direct sales order ${number}`, moduleKey: MODULE });
    await publish(client, s, 'sales.order.confirmed', await orderConfirmedPayload(client, order, { order_id: order.id }));
    return { status: 201, body: { data: { id: order.id, number } } };
  });
}

export async function updateOrder(req, url, { id }) {
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const o = await lockDoc(client, 'orders', id, s.organization.id, 'Sales Order');
    assertOwn(s, 'orders', o);
    if (o.status === 'cancelled') fail(409, 'Sales Order yang dibatalkan tidak dapat diubah.');
    // After confirmation only logistics/reference fields may change; prices and lines are fixed.
    await client.query(
      `UPDATE sales.orders SET commitment_date = $2, customer_reference = $3, notes = $4, updated_by = $5, updated_at = now() WHERE id = $1`,
      [id, dateValue(b.commitment_date, { label: 'Tanggal komitmen' }), text(b.customer_reference, { label: 'Referensi customer', max: 120 }), text(b.notes, { label: 'Catatan', max: 5000 }), s.user.id]);
    await logDocEvent(client, s, 'order', id, 'updated', 'Informasi pengiriman/referensi diperbarui');
    return { data: { id } };
  });
}

async function refreshOrderDone(client, s, orderId) {
  const { rows } = await client.query(
    `SELECT o.status, bool_and(l.qty_delivered >= l.quantity - ${EPS}) AS delivered, bool_and(l.qty_invoiced >= l.quantity - ${EPS}) AS invoiced
       FROM sales.orders o JOIN sales.order_lines l ON l.document_id = o.id WHERE o.id = $1 GROUP BY o.status`, [orderId]);
  const r = rows[0];
  if (!r) return;
  if (r.status === 'confirmed' && r.delivered && r.invoiced) {
    await client.query(`UPDATE sales.orders SET status = 'done', updated_at = now() WHERE id = $1`, [orderId]);
    await logDocEvent(client, s, 'order', orderId, 'done', 'Sales Order selesai: seluruh barang/jasa terkirim dan tertagih');
  } else if (r.status === 'done' && !(r.delivered && r.invoiced)) {
    await client.query(`UPDATE sales.orders SET status = 'confirmed', updated_at = now() WHERE id = $1`, [orderId]);
  }
}

async function draftInvoiceFromOrder(client, s, o, b) {
  const lines = await getLines(client, 'order_lines', o.id);
  const drafted = await client.query(
    `SELECT il.order_line_id, sum(il.quantity) AS qty FROM sales.invoice_lines il JOIN sales.invoices i ON i.id = il.document_id
      WHERE i.order_id = $1 AND i.status = 'draft' GROUP BY 1`, [o.id]);
  const draftQty = new Map(drafted.rows.map((r) => [r.order_line_id, Number(r.qty)]));
  const raw = lines
    .map((l) => ({ ...l, remaining: round2(Number(l.quantity) - Number(l.qty_invoiced) - (draftQty.get(l.id) || 0)) }))
    .filter((l) => l.remaining > EPS)
    .map((l) => ({ product_id: l.product_id, description: l.description, quantity: l.remaining, uom_name: l.uom_name, unit_price: l.unit_price, discount_percent: l.discount_percent, tax_id: l.tax_id, order_line_id: l.id }));
  if (!raw.length) fail(409, 'Seluruh kuantitas pada Sales Order ini sudah ditagihkan atau sudah ada di invoice draft.');
  const { lines: priced, totals } = await priceLines(client, s.organization.id, raw);
  const invoiceDate = dateValue(b.invoice_date, { label: 'Tanggal invoice' }) || todayIso();
  const dueDate = addDays(invoiceDate, await paymentTermDays(client, s.organization.id, o.payment_term_id));
  const { rows } = await client.query(
    `INSERT INTO sales.invoices(organization_id, order_id, customer_id, customer_name, customer_email, customer_address, invoice_date, due_date, payment_term_id, currency,
       notes, amount_untaxed, amount_discount, amount_tax, amount_total, amount_residual, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$16,$16) RETURNING *`,
    [s.organization.id, o.id, o.customer_id, o.customer_name, o.customer_email, o.customer_address, invoiceDate, dueDate, o.payment_term_id, o.currency,
      o.customer_reference ? `Ref. PO customer: ${o.customer_reference}` : '', totals.amount_untaxed, totals.amount_discount, totals.amount_tax, totals.amount_total, s.user.id]);
  await replaceLines(client, 'invoice_lines', rows[0].id, priced, ['order_line_id']);
  return rows[0];
}

export async function orderAction(req, url, { id, action }) {
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const o = await lockDoc(client, 'orders', id, s.organization.id, 'Sales Order');
    assertOwn(s, 'orders', o);
    switch (action) {
      case 'register_delivery': {
        if (o.status !== 'confirmed' && o.status !== 'done') fail(409, 'Pengiriman hanya dapat dicatat untuk Sales Order aktif.');
        if (!Array.isArray(b.lines) || !b.lines.length) fail(422, 'Isi minimal satu kuantitas yang dikirim.');
        const lines = new Map((await getLines(client, 'order_lines', id)).map((l) => [l.id, l]));
        const items = b.lines
          .map((x) => ({ order_line_id: x.order_line_id, quantity: decimal(x.quantity, { label: 'Qty kirim', min: 0, max: 1e9 }) }))
          .filter((x) => x.quantity > 0);
        if (!items.length) fail(422, 'Isi minimal satu kuantitas yang dikirim.');
        const viaInventory = await inventoryEnabled(client, s.organization.id);
        const goods = viaInventory ? new Set((await client.query(
          `SELECT id FROM sales.products WHERE organization_id = $1 AND product_type = 'goods' AND id = ANY($2::uuid[])`,
          [s.organization.id, [...lines.values()].map((l) => l.product_id).filter(Boolean)])).rows.map((r) => r.id)) : new Set();
        for (const it of items) {
          const l = lines.get(it.order_line_id);
          if (!l) fail(422, 'Baris Sales Order tidak valid.');
          if (goods.has(l.product_id)) fail(409, `"${l.description}" adalah barang stok: pengirimannya divalidasi lewat Delivery Order di modul Inventory.`);
          const remaining = Number(l.quantity) - Number(l.qty_delivered);
          if (it.quantity > remaining + EPS) fail(422, `Qty kirim untuk "${l.description}" melebihi sisa (${remaining}).`);
        }
        const number = await nextNumber(client, s.organization.id, SEQUENCES.delivery.key, { prefix: SEQUENCES.delivery.prefix });
        const d = await client.query(
          `INSERT INTO sales.deliveries(organization_id, number, order_id, delivery_date, reference, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [s.organization.id, number, id, dateValue(b.delivery_date, { label: 'Tanggal kirim' }) || todayIso(), text(b.reference, { label: 'Referensi', max: 120 }), text(b.notes, { label: 'Catatan', max: 2000 }), s.user.id]);
        for (const it of items) {
          await client.query(`INSERT INTO sales.delivery_lines(delivery_id, order_line_id, quantity) VALUES ($1,$2,$3)`, [d.rows[0].id, it.order_line_id, it.quantity]);
          await client.query(`UPDATE sales.order_lines SET qty_delivered = qty_delivered + $2 WHERE id = $1`, [it.order_line_id, it.quantity]);
        }
        await logDocEvent(client, s, 'order', id, 'delivered', `Pengiriman ${number} dicatat (${items.length} baris)`, { delivery_id: d.rows[0].id });
        await refreshOrderDone(client, s, id);
        return { data: { id, delivery_id: d.rows[0].id, delivery_number: number } };
      }
      case 'create_invoice': {
        if (o.status === 'cancelled') fail(409, 'Sales Order dibatalkan.');
        const inv = await draftInvoiceFromOrder(client, s, o, b);
        await logDocEvent(client, s, 'order', id, 'invoice_drafted', 'Invoice draft dibuat', { invoice_id: inv.id });
        await logDocEvent(client, s, 'invoice', inv.id, 'created', `Invoice draft dibuat dari ${o.number}`);
        return { data: { id, invoice_id: inv.id } };
      }
      case 'cancel': {
        if (o.status !== 'confirmed') fail(409, 'Hanya Sales Order berstatus Dikonfirmasi yang dapat dibatalkan.');
        const reason = text(b.reason, { label: 'Alasan pembatalan', max: 500, required: true });
        const deps = await client.query(
          `SELECT (SELECT count(*) FROM sales.deliveries WHERE order_id = $1) AS deliveries,
                  (SELECT count(*) FROM sales.invoices WHERE order_id = $1 AND status = 'posted') AS invoices`, [id]);
        if (deps.rows[0].deliveries > 0 || deps.rows[0].invoices > 0) fail(409, 'Sales Order sudah memiliki pengiriman atau invoice posted, sehingga tidak dapat dibatalkan. Gunakan credit note / retur.');
        await client.query(`UPDATE sales.invoices SET status = 'cancelled', status_reason = 'Sales Order dibatalkan', updated_at = now() WHERE order_id = $1 AND status = 'draft'`, [id]);
        await client.query(`UPDATE sales.orders SET status = 'cancelled', status_reason = $2, updated_by = $3, updated_at = now() WHERE id = $1`, [id, reason, s.user.id]);
        await logDocEvent(client, s, 'order', id, 'cancelled', `Dibatalkan: ${reason}`);
        await audit(client, s, { action: 'CANCEL', resourceType: 'sales.order', resourceId: id, summary: `Cancelled sales order ${o.number}`, moduleKey: MODULE });
        await publish(client, s, 'sales.order.cancelled', { order_id: id, number: o.number, reason });
        return { data: { id } };
      }
      default:
        fail(404, 'Aksi Sales Order tidak dikenal.');
    }
  });
}

// ================================================================= INVOICES
const INVOICE_OVERDUE_SQL = `(i.status = 'posted' AND i.move_type = 'invoice' AND i.payment_state IN ('not_paid','partial') AND i.due_date < CURRENT_DATE)`;

export async function listInvoices(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id];
  const where = ['i.organization_id = $1'];
  const add = (sql, v) => { values.push(v); where.push(sql.replaceAll('?', `$${values.length}`)); };
  const status = url.searchParams.get('status');
  if (status === 'overdue') where.push(INVOICE_OVERDUE_SQL);
  else if (status === 'unpaid') where.push(`i.status = 'posted' AND i.move_type = 'invoice' AND i.payment_state IN ('not_paid','partial')`);
  else if (status === 'paid') where.push(`i.status = 'posted' AND i.payment_state = 'paid'`);
  else if (status) add('i.status = ?', oneOf(status, ['draft', 'posted', 'cancelled'], 'Status'));
  const type = url.searchParams.get('move_type');
  if (type) add('i.move_type = ?', oneOf(type, ['invoice', 'credit_note'], 'Tipe'));
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) add(`(i.number ILIKE '%' || ? || '%' OR i.customer_name ILIKE '%' || ? || '%' OR o.number ILIKE '%' || ? || '%')`, q);
  const customer = url.searchParams.get('customer_id');
  if (customer) add('i.customer_id = ?', requireUuid(customer, 'Customer'));
  const w = where.join(' AND ');
  const sortMap = { number: 'i.number', customer_name: 'lower(i.customer_name)', invoice_date: 'i.invoice_date', due_date: 'i.due_date', amount_total: 'i.amount_total', amount_residual: 'i.amount_residual', created_at: 'i.created_at' };
  const sort = sortMap[url.searchParams.get('sort')] || 'i.created_at';
  const dir = url.searchParams.get('direction') === 'asc' ? 'ASC' : 'DESC';
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM sales.invoices i LEFT JOIN sales.orders o ON o.id = i.order_id WHERE ${w}`, values),
    pool.query(
      `SELECT i.id, i.number, i.move_type, i.customer_id, i.customer_name, i.invoice_date, i.due_date, i.currency, i.amount_total, i.amount_residual,
              i.status, i.payment_state, ${INVOICE_OVERDUE_SQL} AS overdue, o.number AS order_number
         FROM sales.invoices i LEFT JOIN sales.orders o ON o.id = i.order_id
        WHERE ${w} ORDER BY ${sort} ${dir} NULLS LAST, i.id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

export async function getInvoice(req, url, { id }) {
  requireUuid(id, 'Invoice');
  const s = await requirePermission(req, MODULE, 'read');
  const { rows } = await pool.query(
    `SELECT i.*, ${INVOICE_OVERDUE_SQL} AS overdue, o.number AS order_number, r.number AS reversed_invoice_number, pt.name AS payment_term_name, pu.full_name AS posted_by_name,
            (SELECT json_build_object('id', c.id, 'number', c.number) FROM sales.invoices c WHERE c.reversed_invoice_id = i.id LIMIT 1) AS credit_note
       FROM sales.invoices i LEFT JOIN sales.orders o ON o.id = i.order_id LEFT JOIN sales.invoices r ON r.id = i.reversed_invoice_id
       LEFT JOIN sales.payment_terms pt ON pt.id = i.payment_term_id LEFT JOIN core.users pu ON pu.id = i.posted_by
      WHERE i.id = $1 AND i.organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Invoice tidak ditemukan.');
  const [lines, payments, events] = await Promise.all([
    getLines(pool, 'invoice_lines', id),
    pool.query(`SELECT p.id, p.number, p.payment_date, p.amount, p.method, p.reference, p.status, u.full_name AS created_by_name
                  FROM sales.payments p LEFT JOIN core.users u ON u.id = p.created_by WHERE p.invoice_id = $1 ORDER BY p.payment_date, p.created_at`, [id]),
    docEvents(s.organization.id, 'invoice', id),
  ]);
  return { data: { ...rows[0], lines, payments: payments.rows, events, status_label: STATUS_LABELS.invoice[rows[0].status] } };
}

export async function updateInvoice(req, url, { id }) {
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const inv = await lockDoc(client, 'invoices', id, s.organization.id, 'Invoice');
    if (inv.status !== 'draft') fail(409, 'Invoice yang sudah diposting tidak dapat diubah. Gunakan credit note untuk koreksi.');
    const invoiceDate = dateValue(b.invoice_date, { label: 'Tanggal invoice', required: true });
    const dueDate = dateValue(b.due_date, { label: 'Jatuh tempo', required: true });
    if (dueDate < invoiceDate) fail(422, 'Jatuh tempo tidak boleh sebelum tanggal invoice.');
    await client.query(`UPDATE sales.invoices SET invoice_date = $2, due_date = $3, notes = $4, updated_by = $5, updated_at = now() WHERE id = $1`,
      [id, invoiceDate, dueDate, text(b.notes, { label: 'Catatan', max: 5000 }), s.user.id]);
    await logDocEvent(client, s, 'invoice', id, 'updated', 'Tanggal/catatan invoice draft diperbarui');
    return { data: { id } };
  });
}

export async function invoiceAction(req, url, { id, action }) {
  const permission = ['credit_note'].includes(action) ? 'approve' : 'update';
  const s = await requirePermission(req, MODULE, permission);
  const b = await readJson(req);
  return tx(async (client) => {
    const inv = await lockDoc(client, 'invoices', id, s.organization.id, 'Invoice');
    switch (action) {
      case 'post': {
        if (inv.status !== 'draft') fail(409, 'Hanya invoice draft yang dapat diposting.');
        const lines = await getLines(client, 'invoice_lines', id);
        for (const l of lines) {
          if (!l.order_line_id) continue;
          const ol = await client.query(`SELECT quantity, qty_invoiced, description FROM sales.order_lines WHERE id = $1 FOR UPDATE`, [l.order_line_id]);
          const r = ol.rows[0];
          if (r && Number(r.qty_invoiced) + Number(l.quantity) > Number(r.quantity) + EPS) fail(409, `Qty invoice untuk "${r.description}" melebihi qty Sales Order.`);
          await client.query(`UPDATE sales.order_lines SET qty_invoiced = qty_invoiced + $2 WHERE id = $1`, [l.order_line_id, l.quantity]);
        }
        const seq = inv.move_type === 'credit_note' ? SEQUENCES.credit_note : SEQUENCES.invoice;
        const number = await nextNumber(client, s.organization.id, seq.key, { prefix: seq.prefix, date: new Date(inv.invoice_date + 'T00:00:00Z') });
        const { rows } = await client.query(
          `UPDATE sales.invoices SET number = $2, status = 'posted', posted_at = now(), posted_by = $3, amount_paid = 0, amount_residual = amount_total,
                  payment_state = CASE WHEN amount_total = 0 THEN 'paid' ELSE 'not_paid' END, updated_by = $3, updated_at = now() WHERE id = $1 RETURNING *`,
          [id, number, s.user.id]);
        await logDocEvent(client, s, 'invoice', id, 'posted', `Invoice diposting sebagai ${number}`);
        if (inv.order_id) {
          await logDocEvent(client, s, 'order', inv.order_id, 'invoiced', `Invoice ${number} diposting`, { invoice_id: id });
          await refreshOrderDone(client, s, inv.order_id);
        }
        await audit(client, s, { action: 'POST', resourceType: 'sales.invoice', resourceId: id, summary: `Posted invoice ${number}`, metadata: { amount_total: Number(inv.amount_total) }, moduleKey: MODULE });
        await publish(client, s, 'sales.invoice.posted', eventPayload('invoice', rows[0], { invoice_id: id, status_label: 'diposting', ...invoiceAccounting(rows[0]) }));
        return { data: { id, number } };
      }
      case 'cancel': {
        if (inv.status !== 'draft') fail(409, 'Invoice posted tidak dapat dibatalkan langsung. Gunakan credit note.');
        await client.query(`UPDATE sales.invoices SET status = 'cancelled', status_reason = $2, updated_by = $3, updated_at = now() WHERE id = $1`,
          [id, text(b.reason, { label: 'Alasan', max: 500 }) || 'Draft dibatalkan', s.user.id]);
        await logDocEvent(client, s, 'invoice', id, 'cancelled', 'Invoice draft dibatalkan');
        await publish(client, s, 'sales.invoice.cancelled', { invoice_id: id, link: `/sales/invoices/${id}` });
        return { data: { id } };
      }
      case 'credit_note': {
        if (inv.status !== 'posted' || inv.move_type !== 'invoice') fail(409, 'Credit note hanya dapat dibuat dari invoice yang sudah diposting.');
        if (inv.payment_state === 'reversed') fail(409, 'Invoice ini sudah dibalik dengan credit note.');
        if (Number(inv.amount_paid) > 0) fail(409, 'Invoice sudah memiliki pembayaran. Batalkan pembayaran terlebih dahulu sebelum membuat credit note penuh.');
        const reason = text(b.reason, { label: 'Alasan credit note', max: 500, required: true });
        const number = await nextNumber(client, s.organization.id, SEQUENCES.credit_note.key, { prefix: SEQUENCES.credit_note.prefix });
        const { rows } = await client.query(
          `INSERT INTO sales.invoices(organization_id, number, move_type, order_id, reversed_invoice_id, customer_id, customer_name, customer_email, customer_address,
             invoice_date, due_date, payment_term_id, currency, status, payment_state, status_reason, notes,
             amount_untaxed, amount_discount, amount_tax, amount_total, amount_paid, amount_residual, posted_at, posted_by, created_by, updated_by)
           SELECT organization_id, $2, 'credit_note', order_id, id, customer_id, customer_name, customer_email, customer_address,
                  CURRENT_DATE, CURRENT_DATE, payment_term_id, currency, 'posted', 'paid', $3, $4,
                  amount_untaxed, amount_discount, amount_tax, amount_total, amount_total, 0, now(), $5, $5, $5
             FROM sales.invoices WHERE id = $1 RETURNING *`,
          [id, number, reason, `Pembalikan invoice ${inv.number}`, s.user.id]);
        const credit = rows[0];
        const lines = await getLines(client, 'invoice_lines', id);
        await replaceLines(client, 'invoice_lines', credit.id, lines, ['order_line_id']);
        for (const l of lines) if (l.order_line_id) await client.query(`UPDATE sales.order_lines SET qty_invoiced = GREATEST(qty_invoiced - $2, 0) WHERE id = $1`, [l.order_line_id, l.quantity]);
        await client.query(`UPDATE sales.invoices SET payment_state = 'reversed', amount_residual = 0, status_reason = $2, updated_by = $3, updated_at = now() WHERE id = $1`, [id, reason, s.user.id]);
        await logDocEvent(client, s, 'invoice', id, 'reversed', `Dibalik dengan credit note ${number}: ${reason}`, { credit_note_id: credit.id });
        await logDocEvent(client, s, 'invoice', credit.id, 'posted', `Credit note untuk ${inv.number}`, { reversed_invoice_id: id });
        if (inv.order_id) { await logDocEvent(client, s, 'order', inv.order_id, 'credit_note', `Credit note ${number} untuk ${inv.number}`); await refreshOrderDone(client, s, inv.order_id); }
        await audit(client, s, { action: 'REVERSE', resourceType: 'sales.invoice', resourceId: id, summary: `Reversed ${inv.number} with ${number}`, moduleKey: MODULE });
        await publish(client, s, 'sales.invoice.posted', eventPayload('invoice', credit, { invoice_id: credit.id, reversed_invoice_id: id, status_label: 'diposting', ...invoiceAccounting(credit) }));
        return { data: { id, credit_note_id: credit.id, number } };
      }
      case 'register_payment': {
        if (inv.status !== 'posted' || inv.move_type !== 'invoice') fail(409, 'Pembayaran hanya untuk invoice yang sudah diposting.');
        if (!['not_paid', 'partial'].includes(inv.payment_state)) fail(409, 'Invoice ini sudah lunas atau dibalik.');
        const residual = Number(inv.amount_residual);
        const amount = round2(decimal(b.amount ?? residual, { label: 'Jumlah pembayaran', min: 0.01, max: 1e15, required: true }));
        if (amount > residual + 0.001) fail(422, `Jumlah pembayaran melebihi sisa tagihan (${residual}).`);
        const paymentDate = dateValue(b.payment_date, { label: 'Tanggal bayar' }) || todayIso();
        const method = oneOf(b.method || 'bank_transfer', ['bank_transfer', 'cash', 'card', 'giro', 'other'], 'Metode pembayaran');
        const number = await nextNumber(client, s.organization.id, SEQUENCES.payment.key, { prefix: SEQUENCES.payment.prefix });
        const p = await client.query(
          `INSERT INTO sales.payments(organization_id, number, invoice_id, customer_id, customer_name, payment_date, amount, currency, method, reference, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
          [s.organization.id, number, id, inv.customer_id, inv.customer_name, paymentDate, amount, inv.currency, method, text(b.reference, { label: 'Referensi', max: 120 }), s.user.id]);
        const newResidual = round2(residual - amount);
        await client.query(
          `UPDATE sales.invoices SET amount_paid = amount_paid + $2, amount_residual = $3, payment_state = $4, updated_by = $5, updated_at = now() WHERE id = $1`,
          [id, amount, newResidual, newResidual <= 0.001 ? 'paid' : 'partial', s.user.id]);
        await logDocEvent(client, s, 'invoice', id, 'payment', `Pembayaran ${number} sebesar ${amount.toLocaleString('id-ID')} dicatat`, { payment_id: p.rows[0].id });
        await logDocEvent(client, s, 'payment', p.rows[0].id, 'created', `Pembayaran untuk ${inv.number}`);
        await audit(client, s, { action: 'PAYMENT', resourceType: 'sales.payment', resourceId: p.rows[0].id, summary: `Registered payment ${number} for ${inv.number}`, metadata: { amount }, moduleKey: MODULE });
        await publish(client, s, 'sales.payment.registered', { number, payment_id: p.rows[0].id, payment_date: paymentDate, method, customer_name: inv.customer_name, invoice_id: id, invoice_number: inv.number, customer_id: inv.customer_id, amount, currency: inv.currency, link: `/sales/invoices/${id}` });
        return { data: { id, payment_id: p.rows[0].id, number } };
      }
      default:
        fail(404, 'Aksi invoice tidak dikenal.');
    }
  });
}

// ================================================================= PAYMENTS
export async function listPayments(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id];
  const where = ['p.organization_id = $1'];
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) { values.push(q); where.push(`(p.number ILIKE '%' || $2 || '%' OR p.customer_name ILIKE '%' || $2 || '%' OR i.number ILIKE '%' || $2 || '%' OR p.reference ILIKE '%' || $2 || '%')`); }
  const status = url.searchParams.get('status');
  if (status) { values.push(oneOf(status, ['posted', 'cancelled'], 'Status')); where.push(`p.status = $${values.length}`); }
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM sales.payments p JOIN sales.invoices i ON i.id = p.invoice_id WHERE ${w}`, values),
    pool.query(
      `SELECT p.id, p.number, p.payment_date, p.customer_id, p.customer_name, p.amount, p.currency, p.method, p.reference, p.status, p.invoice_id, i.number AS invoice_number
         FROM sales.payments p JOIN sales.invoices i ON i.id = p.invoice_id WHERE ${w}
        ORDER BY p.payment_date DESC, p.created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

export async function cancelPayment(req, url, { id }) {
  const s = await requirePermission(req, MODULE, 'approve');
  const b = await readJson(req);
  const reason = text(b.reason, { label: 'Alasan pembatalan', max: 500, required: true });
  return tx(async (client) => {
    const p = await lockDoc(client, 'payments', id, s.organization.id, 'Pembayaran');
    if (p.status !== 'posted') fail(409, 'Pembayaran sudah dibatalkan.');
    const inv = await lockDoc(client, 'invoices', p.invoice_id, s.organization.id, 'Invoice');
    await client.query(`UPDATE sales.payments SET status = 'cancelled', status_reason = $2 WHERE id = $1`, [id, reason]);
    const paid = round2(Number(inv.amount_paid) - Number(p.amount));
    const residual = round2(Number(inv.amount_residual) + Number(p.amount));
    await client.query(`UPDATE sales.invoices SET amount_paid = $2, amount_residual = $3, payment_state = $4, updated_at = now() WHERE id = $1`,
      [inv.id, paid, residual, paid <= 0.001 ? 'not_paid' : 'partial']);
    await logDocEvent(client, s, 'invoice', inv.id, 'payment_cancelled', `Pembayaran ${p.number} dibatalkan: ${reason}`);
    await logDocEvent(client, s, 'payment', id, 'cancelled', `Dibatalkan: ${reason}`);
    await audit(client, s, { action: 'CANCEL', resourceType: 'sales.payment', resourceId: id, summary: `Cancelled payment ${p.number}`, metadata: { amount: Number(p.amount) }, moduleKey: MODULE });
    await publish(client, s, 'sales.payment.cancelled', { payment_id: id, number: p.number, reason, link: `/sales/invoices/${inv.id}` });
    return { data: { id } };
  });
}

// ================================================================== LOOKUPS
export async function lookupCustomers(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  return { data: await crm.searchCustomers(s.organization.id, q, 20) };
}

export async function lookupOpportunities(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const customer = url.searchParams.get('customer_id');
  if (!isUuid(customer)) return { data: [] };
  return { data: await crm.listOpportunities(s.organization.id, customer) };
}

export async function lookupSalespeople(req) {
  const s = await requirePermission(req, MODULE, 'read');
  const { rows } = await pool.query(
    `SELECT u.id, u.full_name AS label, u.email AS hint FROM core.users u JOIN core.memberships m ON m.user_id = u.id
      WHERE m.organization_id = $1 AND m.status = 'active' AND u.status = 'active' ORDER BY u.full_name LIMIT 200`, [s.organization.id]);
  return { data: rows };
}

export { can };

/**
 * Inventory validated a delivery for a sales order: record it as a Sales
 * delivery (same number) and update delivered quantities.
 */
export async function applyInventoryDelivery(client, s, event) {
  const p = event.payload;
  if (p.source_module !== 'sales' || !p.source_document_id) return;
  const o = await client.query(`SELECT id, number, status FROM sales.orders WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [p.source_document_id, s.organization.id]);
  if (!o.rowCount) return;
  const items = (p.lines || []).filter((l) => l.source_line_id && Number(l.quantity) > 0);
  if (!items.length) return;
  const d = await client.query(
    `INSERT INTO sales.deliveries(organization_id, number, order_id, delivery_date, reference, notes, created_by)
     VALUES ($1, $2, $3, CURRENT_DATE, $4, $5, $6) ON CONFLICT (organization_id, number) DO NOTHING RETURNING id`,
    [s.organization.id, p.number, o.rows[0].id, 'Inventory', `Delivery Order ${p.number} divalidasi di Inventory`, s.user.id]);
  if (!d.rowCount) return; // already applied
  for (const it of items) {
    const line = await client.query(`SELECT id FROM sales.order_lines WHERE id = $1 AND document_id = $2`, [it.source_line_id, o.rows[0].id]);
    if (!line.rowCount) continue;
    await client.query(`INSERT INTO sales.delivery_lines(delivery_id, order_line_id, quantity) VALUES ($1, $2, $3)`, [d.rows[0].id, it.source_line_id, it.quantity]);
    await client.query(`UPDATE sales.order_lines SET qty_delivered = qty_delivered + $2 WHERE id = $1`, [it.source_line_id, it.quantity]);
  }
  await logDocEvent(client, s, 'order', o.rows[0].id, 'delivered', `Pengiriman ${p.number} divalidasi di Inventory`, { operation_id: p.operation_id });
  await refreshOrderDone(client, s, o.rows[0].id);
}
