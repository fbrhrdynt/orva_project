// ORVA Finance module: accounts, journals, entries, bank reconciliation,
// financial reports, period lock, Console summary/search and event wiring.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { createRouter, dispatch, fail, readJson, requireUuid, isUuid, text, dateValue, oneOf, pageParams, pagination, DATE_RE } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { audit, subscribe } from '../../../platform/lib/audit.mjs';
import { baseCurrency, saveOrgSetting } from '../../../platform/lib/settings.mjs';
import {
  MODULE, round2, TYPE_LABELS, balanceOf, ensureDefaults, financeSettings, assertOpenPeriod, logEntryEvent, checkLines, writeLines, postEntry,
  reverseEntry, handlers, financeEnabled,
} from './ledger.mjs';

export const key = MODULE;
const today = () => todayIso();
const SUBTYPES = ['cash', 'bank', 'receivable', 'inventory', 'tax_in', 'current_asset', 'fixed_asset', 'payable', 'tax_out', 'current_liability', 'long_term_liability', 'equity', 'retained_earnings', 'revenue', 'other_income', 'cogs', 'expense', 'other_expense', 'other'];

function range(url) {
  const to = url.searchParams.get('date_to') || today();
  const from = url.searchParams.get('date_from') || `${to.slice(0, 4)}-01-01`;
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) fail(422, 'Rentang tanggal tidak valid.');
  return { from, to };
}

// ---------------------------------------------------------------- accounts
async function listAccounts(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  await ensureDefaults(pool, s.organization.id);
  const asOf = url.searchParams.get('as_of') || today();
  const { rows } = await pool.query(
    `SELECT a.*, COALESCE(sum(l.debit), 0) AS debit, COALESCE(sum(l.credit), 0) AS credit, count(l.id) AS line_count
       FROM finance.accounts a
       LEFT JOIN finance.entry_lines l ON l.account_id = a.id AND EXISTS (SELECT 1 FROM finance.entries e WHERE e.id = l.entry_id AND e.status = 'posted' AND e.entry_date <= $2)
      WHERE a.organization_id = $1 ${url.searchParams.get('all') === '1' ? '' : 'AND a.active'}
      GROUP BY a.id ORDER BY a.code`, [s.organization.id, asOf]);
  return { data: rows.map((a) => ({ ...a, balance: balanceOf(a.account_type, a.debit, a.credit) })), currency: await baseCurrency(s.organization.id) };
}

async function saveAccount(req, url, { id }) {
  const s = await requirePermission(req, MODULE, id ? 'update' : 'create');
  if (!s.isOrgAdmin) fail(403, 'Hanya admin organisasi yang dapat mengubah Chart of Accounts.');
  const b = await readJson(req);
  const code = text(b.code, { label: 'Kode akun', max: 20, required: true });
  if (!/^[0-9A-Za-z.-]{1,20}$/.test(code)) fail(422, 'Kode akun hanya angka, huruf, titik atau strip.');
  const name = text(b.name, { label: 'Nama akun', max: 160, required: true });
  const type = oneOf(b.account_type, Object.keys(TYPE_LABELS), 'Tipe akun');
  const subtype = oneOf(b.subtype || 'other', SUBTYPES, 'Subtipe');
  return tx(async (client) => {
    await ensureDefaults(client, s.organization.id);
    const dup = await client.query(`SELECT 1 FROM finance.accounts WHERE organization_id = $1 AND code = $2 AND id <> $3`, [s.organization.id, code, id || '00000000-0000-0000-0000-000000000000']);
    if (dup.rowCount) fail(409, `Kode akun ${code} sudah digunakan.`);
    if (id) {
      requireUuid(id, 'Akun');
      const cur = (await client.query(`SELECT * FROM finance.accounts WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [id, s.organization.id])).rows[0];
      if (!cur) fail(404, 'Akun tidak ditemukan.');
      const used = (await client.query(`SELECT count(*) AS n FROM finance.entry_lines WHERE account_id = $1`, [id])).rows[0].n > 0;
      if ((cur.system_key || used) && cur.account_type !== type) fail(409, 'Tipe akun sistem atau akun yang sudah dipakai tidak dapat diubah.');
      if (cur.system_key && b.active === false) fail(409, 'Akun sistem dipakai jurnal otomatis dan tidak dapat dinonaktifkan.');
      await client.query(`UPDATE finance.accounts SET code = $3, name = $4, account_type = $5, subtype = $6, reconcile = $7, description = $8, active = $9, updated_at = now() WHERE id = $1 AND organization_id = $2`,
        [id, s.organization.id, code, name, type, subtype, b.reconcile === true, text(b.description, { label: 'Deskripsi', max: 500 }), b.active !== false]);
      await audit(client, s, { action: 'UPDATE', resourceType: 'finance.account', resourceId: id, summary: `Updated account ${code} ${name}`, moduleKey: MODULE });
      return { data: { id } };
    }
    const r = await client.query(`INSERT INTO finance.accounts(organization_id, code, name, account_type, subtype, reconcile, description) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [s.organization.id, code, name, type, subtype, b.reconcile === true || ['bank', 'cash'].includes(subtype), text(b.description, { label: 'Deskripsi', max: 500 })]);
    await audit(client, s, { action: 'CREATE', resourceType: 'finance.account', resourceId: r.rows[0].id, summary: `Created account ${code} ${name}`, moduleKey: MODULE });
    return { status: 201, body: { data: { id: r.rows[0].id } } };
  });
}

async function listJournals(req) {
  const s = await requirePermission(req, MODULE, 'read');
  await ensureDefaults(pool, s.organization.id);
  const { rows } = await pool.query(
    `SELECT j.*, a.code AS account_code, a.name AS account_name, (SELECT count(*) FROM finance.entries e WHERE e.journal_id = j.id AND e.status = 'posted') AS entry_count
       FROM finance.journals j LEFT JOIN finance.accounts a ON a.id = j.default_account_id WHERE j.organization_id = $1 ORDER BY j.code`, [s.organization.id]);
  return { data: rows };
}

// ----------------------------------------------------------------- entries
async function listEntries(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  await ensureDefaults(pool, s.organization.id);
  const { limit, page, offset } = pageParams(url);
  const values = [s.organization.id];
  const where = ['e.organization_id = $1'];
  const add = (sql, v) => { values.push(v); where.push(sql.replaceAll('?', `$${values.length}`)); };
  const journal = url.searchParams.get('journal_id'); if (journal) add('e.journal_id = ?', requireUuid(journal, 'Jurnal'));
  const status = url.searchParams.get('status'); if (status) add('e.status = ?', oneOf(status, ['draft', 'posted', 'cancelled'], 'Status'));
  const origin = url.searchParams.get('origin');
  if (origin === 'manual') where.push('e.source_module IS NULL'); else if (origin === 'auto') where.push('e.source_module IS NOT NULL');
  const from = url.searchParams.get('date_from'); if (from) add('e.entry_date >= ?', dateValue(from, { label: 'Dari' }));
  const to = url.searchParams.get('date_to'); if (to) add('e.entry_date <= ?', dateValue(to, { label: 'Sampai' }));
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) add(`(e.number ILIKE '%' || ? || '%' OR e.reference ILIKE '%' || ? || '%' OR e.description ILIKE '%' || ? || '%')`, q);
  const w = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM finance.entries e WHERE ${w}`, values),
    pool.query(`SELECT e.id, e.number, e.entry_date, e.reference, e.description, e.status, e.amount, e.source_module, e.source_type, e.source_link, e.reversal_of, e.reversed_by,
                       j.code AS journal_code, j.name AS journal_name
                  FROM finance.entries e JOIN finance.journals j ON j.id = e.journal_id WHERE ${w}
                 ORDER BY e.entry_date DESC, e.created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

async function getEntry(req, url, { id }) {
  requireUuid(id, 'Jurnal');
  const s = await requirePermission(req, MODULE, 'read');
  const { rows } = await pool.query(
    `SELECT e.*, j.code AS journal_code, j.name AS journal_name, cu.full_name AS created_by_name, pu.full_name AS posted_by_name, r1.number AS reversal_of_number, r2.number AS reversed_by_number
       FROM finance.entries e JOIN finance.journals j ON j.id = e.journal_id LEFT JOIN core.users cu ON cu.id = e.created_by LEFT JOIN core.users pu ON pu.id = e.posted_by
       LEFT JOIN finance.entries r1 ON r1.id = e.reversal_of LEFT JOIN finance.entries r2 ON r2.id = e.reversed_by
      WHERE e.id = $1 AND e.organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Jurnal tidak ditemukan.');
  const [lines, events] = await Promise.all([
    pool.query(`SELECT l.*, a.code AS account_code, a.name AS account_name FROM finance.entry_lines l JOIN finance.accounts a ON a.id = l.account_id WHERE l.entry_id = $1 ORDER BY l.sequence`, [id]),
    pool.query(`SELECT ev.id, ev.event_type, ev.summary, ev.created_at, u.full_name AS actor_name FROM finance.entry_events ev LEFT JOIN core.users u ON u.id = ev.actor_id WHERE ev.entry_id = $1 ORDER BY ev.created_at DESC`, [id]),
  ]);
  return { data: { ...rows[0], lines: lines.rows, events: events.rows, currency: await baseCurrency(s.organization.id) } };
}

async function entryInput(client, s, b) {
  const journalId = requireUuid(b.journal_id, 'Jurnal');
  const j = await client.query(`SELECT id FROM finance.journals WHERE id = $1 AND organization_id = $2 AND active`, [journalId, s.organization.id]);
  if (!j.rowCount) fail(422, 'Jurnal tidak ditemukan.');
  const date = dateValue(b.entry_date, { label: 'Tanggal', required: true });
  const raw = (Array.isArray(b.lines) ? b.lines : []).map((l) => ({
    account_id: isUuid(l.account_id) ? l.account_id : fail(422, 'Pilih akun pada setiap baris.'),
    description: text(l.description, { label: 'Keterangan baris', max: 500 }), debit: l.debit, credit: l.credit,
  }));
  const { lines, total } = await checkLines(client, s.organization.id, raw);
  return { journal_id: journalId, entry_date: date, reference: text(b.reference, { label: 'Referensi', max: 160 }), description: text(b.description, { label: 'Keterangan', max: 500 }), lines, total };
}

async function createEntry(req) {
  const s = await requirePermission(req, MODULE, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    await ensureDefaults(client, s.organization.id);
    const v = await entryInput(client, s, b);
    const { rows } = await client.query(
      `INSERT INTO finance.entries(organization_id, journal_id, entry_date, reference, description, amount, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [s.organization.id, v.journal_id, v.entry_date, v.reference, v.description, v.total, s.user.id]);
    await writeLines(client, s.organization.id, rows[0].id, v.lines);
    await logEntryEvent(client, s, rows[0].id, 'created', 'Jurnal manual dibuat (draft)');
    return { status: 201, body: { data: { id: rows[0].id } } };
  });
}

async function updateEntry(req, url, { id }) {
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const e = await lockEntry(client, s, id);
    if (e.status !== 'draft') fail(409, 'Jurnal yang sudah diposting tidak dapat diubah. Gunakan pembalikan.');
    const v = await entryInput(client, s, b);
    await client.query(`UPDATE finance.entries SET journal_id = $2, entry_date = $3, reference = $4, description = $5, amount = $6, updated_at = now() WHERE id = $1`, [id, v.journal_id, v.entry_date, v.reference, v.description, v.total]);
    await writeLines(client, s.organization.id, id, v.lines);
    await logEntryEvent(client, s, id, 'updated', 'Draft diperbarui');
    return { data: { id } };
  });
}

async function lockEntry(client, s, id) {
  requireUuid(id, 'Jurnal');
  const { rows } = await client.query(`SELECT * FROM finance.entries WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Jurnal tidak ditemukan.');
  return rows[0];
}

async function entryAction(req, url, { id, action }) {
  const s = await requirePermission(req, MODULE, action === 'reverse' ? 'approve' : 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const e = await lockEntry(client, s, id);
    if (action === 'post') {
      if (e.status !== 'draft') fail(409, 'Hanya draft yang dapat diposting.');
      const lines = (await client.query(`SELECT * FROM finance.entry_lines WHERE entry_id = $1`, [id])).rows;
      await checkLines(client, s.organization.id, lines.map((l) => ({ account_id: l.account_id, debit: l.debit, credit: l.credit })));
      const number = await postEntry(client, s, e);
      await logEntryEvent(client, s, id, 'posted', `Diposting sebagai ${number}`);
      await audit(client, s, { action: 'POST', resourceType: 'finance.entry', resourceId: id, summary: `Posted journal entry ${number}`, metadata: { amount: Number(e.amount) }, moduleKey: MODULE });
      return { data: { id, number } };
    }
    if (action === 'reverse') {
      const date = dateValue(b.date, { label: 'Tanggal pembalikan' }) || today();
      const reason = text(b.reason, { label: 'Alasan', max: 500, required: true });
      if (e.source_module) fail(409, 'Jurnal otomatis dibalik dengan membatalkan / mengoreksi dokumen sumbernya (credit note, debit note, batal pembayaran).');
      const r = await reverseEntry(client, s, e, { date, reason });
      await audit(client, s, { action: 'REVERSE', resourceType: 'finance.entry', resourceId: id, summary: `Reversed ${e.number} with ${r.number}`, moduleKey: MODULE });
      return { data: { id, reversal_id: r.id, number: r.number } };
    }
    if (action === 'cancel') {
      if (e.status !== 'draft') fail(409, 'Hanya draft yang dapat dibatalkan.');
      await client.query(`UPDATE finance.entries SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      await logEntryEvent(client, s, id, 'cancelled', 'Draft dibatalkan');
      return { data: { id } };
    }
    fail(404, 'Aksi tidak dikenal.');
  });
}

// ------------------------------------------------------- bank reconciliation
async function reconcileList(req, url, { account_id: accountId }) {
  requireUuid(accountId, 'Akun');
  const s = await requirePermission(req, MODULE, 'read');
  const acc = (await pool.query(`SELECT * FROM finance.accounts WHERE id = $1 AND organization_id = $2`, [accountId, s.organization.id])).rows[0];
  if (!acc) fail(404, 'Akun tidak ditemukan.');
  if (!acc.reconcile) fail(422, 'Akun ini tidak ditandai untuk rekonsiliasi.');
  const show = url.searchParams.get('show') || 'open';
  const { rows } = await pool.query(
    `SELECT l.id, l.debit, l.credit, l.description, l.partner_name, l.reconciled_at, l.statement_ref, e.id AS entry_id, e.number, e.entry_date, e.reference
       FROM finance.entry_lines l JOIN finance.entries e ON e.id = l.entry_id
      WHERE l.account_id = $1 AND e.status = 'posted' ${show === 'open' ? 'AND l.reconciled_at IS NULL' : ''}
      ORDER BY e.entry_date, e.number LIMIT 1000`, [accountId]);
  const totals = (await pool.query(
    `SELECT COALESCE(sum(l.debit - l.credit), 0) AS book, COALESCE(sum(l.debit - l.credit) FILTER (WHERE l.reconciled_at IS NOT NULL), 0) AS reconciled
       FROM finance.entry_lines l JOIN finance.entries e ON e.id = l.entry_id WHERE l.account_id = $1 AND e.status = 'posted'`, [accountId])).rows[0];
  return { data: { account: acc, lines: rows, book_balance: Number(totals.book), reconciled_balance: Number(totals.reconciled), currency: await baseCurrency(s.organization.id) } };
}

async function reconcile(req, url, { account_id: accountId }) {
  requireUuid(accountId, 'Akun');
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  if (!Array.isArray(b.line_ids) || !b.line_ids.length || b.line_ids.length > 1000 || b.line_ids.some((x) => !isUuid(x))) fail(422, 'Pilih baris yang akan direkonsiliasi.');
  const ref = text(b.statement_ref, { label: 'Referensi rekening koran', max: 120 });
  const on = b.reconciled !== false;
  const r = await pool.query(
    `UPDATE finance.entry_lines SET reconciled_at = ${on ? 'now()' : 'NULL'}, statement_ref = $3 WHERE organization_id = $1 AND account_id = $2 AND id = ANY($4::uuid[]) RETURNING id`,
    [s.organization.id, accountId, on ? ref : '', b.line_ids]);
  await audit(null, s, { action: on ? 'RECONCILE' : 'UNRECONCILE', resourceType: 'finance.bank', resourceId: accountId, summary: `${on ? 'Reconciled' : 'Unreconciled'} ${r.rowCount} lines${ref ? ' · ' + ref : ''}`, moduleKey: MODULE });
  return { data: { count: r.rowCount } };
}

// ----------------------------------------------------------------- reports
async function accountTotals(orgId, from, to) {
  const { rows } = await pool.query(
    `SELECT a.id, a.code, a.name, a.account_type, a.subtype,
            COALESCE(t.open_debit, 0) AS open_debit, COALESCE(t.open_credit, 0) AS open_credit, COALESCE(t.debit, 0) AS debit, COALESCE(t.credit, 0) AS credit
       FROM finance.accounts a
       LEFT JOIN (
         SELECT l.account_id,
                sum(l.debit) FILTER (WHERE e.entry_date < $2) AS open_debit, sum(l.credit) FILTER (WHERE e.entry_date < $2) AS open_credit,
                sum(l.debit) FILTER (WHERE e.entry_date >= $2) AS debit, sum(l.credit) FILTER (WHERE e.entry_date >= $2) AS credit
           FROM finance.entry_lines l JOIN finance.entries e ON e.id = l.entry_id
          WHERE l.organization_id = $1 AND e.status = 'posted' AND e.entry_date <= $3
          GROUP BY l.account_id) t ON t.account_id = a.id
      WHERE a.organization_id = $1 ORDER BY a.code`, [orgId, from, to]);
  return rows.map((r) => {
    const opening = balanceOf(r.account_type, r.open_debit, r.open_credit);
    const movement = balanceOf(r.account_type, r.debit, r.credit);
    return { ...r, debit: Number(r.debit), credit: Number(r.credit), opening, movement, closing: round2(opening + movement) };
  });
}

async function trialBalance(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  await ensureDefaults(pool, s.organization.id);
  const { from, to } = range(url);
  const rows = (await accountTotals(s.organization.id, from, to)).filter((r) => r.opening || r.debit || r.credit);
  const tot = rows.reduce((a, r) => ({ debit: a.debit + r.debit, credit: a.credit + r.credit }), { debit: 0, credit: 0 });
  const closingDr = rows.reduce((a, r) => a + (['asset', 'expense'].includes(r.account_type) ? r.closing : -r.closing), 0);
  return { data: { from, to, rows, totals: { debit: round2(tot.debit), credit: round2(tot.credit), balanced: Math.abs(round2(closingDr)) < 0.01 }, currency: await baseCurrency(s.organization.id) } };
}

async function profitLossData(orgId, from, to) {
  const rows = (await accountTotals(orgId, from, to)).filter((r) => ['income', 'expense'].includes(r.account_type) && r.movement);
  const sum = (pred) => round2(rows.filter(pred).reduce((a, r) => a + r.movement, 0));
  const revenue = sum((r) => r.account_type === 'income' && r.subtype === 'revenue');
  const cogs = sum((r) => r.subtype === 'cogs');
  const opex = sum((r) => r.account_type === 'expense' && !['cogs', 'other_expense'].includes(r.subtype));
  const otherIncome = sum((r) => r.account_type === 'income' && r.subtype !== 'revenue');
  const otherExpense = sum((r) => r.subtype === 'other_expense');
  const gross = round2(revenue - cogs);
  const operating = round2(gross - opex);
  return { from, to, rows, revenue, cogs, gross_profit: gross, operating_expenses: opex, operating_profit: operating, other_income: otherIncome, other_expense: otherExpense, net_profit: round2(operating + otherIncome - otherExpense) };
}

async function profitLoss(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  await ensureDefaults(pool, s.organization.id);
  const { from, to } = range(url);
  return { data: { ...(await profitLossData(s.organization.id, from, to)), currency: await baseCurrency(s.organization.id) } };
}

async function balanceSheet(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  await ensureDefaults(pool, s.organization.id);
  const asOf = url.searchParams.get('as_of') || today();
  if (!DATE_RE.test(asOf)) fail(422, 'Tanggal tidak valid.');
  const { fiscal_year_start_month: m } = await financeSettings(s.organization.id);
  let fyStart = `${asOf.slice(0, 4)}-${String(m).padStart(2, '0')}-01`;
  if (fyStart > asOf) fyStart = `${Number(asOf.slice(0, 4)) - 1}-${String(m).padStart(2, '0')}-01`;
  const rows = await accountTotals(s.organization.id, '1900-01-01', asOf);
  const pick = (t) => rows.filter((r) => r.account_type === t && r.closing).map((r) => ({ id: r.id, code: r.code, name: r.name, subtype: r.subtype, balance: r.closing }));
  const current = await profitLossData(s.organization.id, fyStart, asOf);
  const prior = fyStart > '1900-01-02' ? await profitLossData(s.organization.id, '1900-01-01', addDays(fyStart, -1)) : { net_profit: 0 };
  const assets = pick('asset'); const liabilities = pick('liability'); const equity = pick('equity');
  if (prior.net_profit) equity.push({ code: '', name: 'Laba ditahan (tahun-tahun lalu, belum ditutup)', balance: prior.net_profit });
  equity.push({ code: '', name: `Laba tahun berjalan (sejak ${fyStart})`, balance: current.net_profit });
  const total = (list) => round2(list.reduce((a, r) => a + r.balance, 0));
  const ta = total(assets); const tl = total(liabilities); const te = total(equity);
  return { data: { as_of: asOf, fiscal_year_start: fyStart, assets, liabilities, equity, total_assets: ta, total_liabilities: tl, total_equity: te, balanced: Math.abs(round2(ta - tl - te)) < 0.01, currency: await baseCurrency(s.organization.id) } };
}
function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

async function generalLedger(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const accountId = requireUuid(url.searchParams.get('account_id'), 'Akun');
  const { from, to } = range(url);
  const acc = (await pool.query(`SELECT * FROM finance.accounts WHERE id = $1 AND organization_id = $2`, [accountId, s.organization.id])).rows[0];
  if (!acc) fail(404, 'Akun tidak ditemukan.');
  const open = (await pool.query(`SELECT COALESCE(sum(l.debit), 0) AS d, COALESCE(sum(l.credit), 0) AS c FROM finance.entry_lines l JOIN finance.entries e ON e.id = l.entry_id
                                   WHERE l.account_id = $1 AND e.status = 'posted' AND e.entry_date < $2`, [accountId, from])).rows[0];
  const { rows } = await pool.query(
    `SELECT l.id, l.debit, l.credit, l.description, l.partner_name, e.id AS entry_id, e.number, e.entry_date, e.reference, e.source_link
       FROM finance.entry_lines l JOIN finance.entries e ON e.id = l.entry_id
      WHERE l.account_id = $1 AND e.status = 'posted' AND e.entry_date BETWEEN $2 AND $3 ORDER BY e.entry_date, e.number, l.sequence LIMIT 5000`, [accountId, from, to]);
  let running = balanceOf(acc.account_type, open.d, open.c);
  const opening = running;
  const lines = rows.map((r) => { running = round2(running + balanceOf(acc.account_type, r.debit, r.credit)); return { ...r, balance: running }; });
  return { data: { account: acc, from, to, opening, closing: running, lines, currency: await baseCurrency(s.organization.id) } };
}

async function cashSummary(orgId, from, to) {
  const rows = (await accountTotals(orgId, from, to)).filter((r) => ['cash', 'bank'].includes(r.subtype));
  return rows.map((r) => ({ id: r.id, code: r.code, name: r.name, opening: r.opening, inflow: r.debit, outflow: r.credit, closing: r.closing }));
}

async function cashReport(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  await ensureDefaults(pool, s.organization.id);
  const { from, to } = range(url);
  const accounts = await cashSummary(s.organization.id, from, to);
  // Classify cash movements by the counterpart of each cash line's entry.
  const { rows } = await pool.query(
    `WITH cash AS (SELECT l.entry_id, sum(l.debit - l.credit) AS amount FROM finance.entry_lines l JOIN finance.accounts a ON a.id = l.account_id JOIN finance.entries e ON e.id = l.entry_id
                    WHERE l.organization_id = $1 AND a.subtype IN ('cash','bank') AND e.status = 'posted' AND e.entry_date BETWEEN $2 AND $3 GROUP BY l.entry_id)
     SELECT CASE WHEN e.source_type = 'customer_payment' THEN 'customers' WHEN e.source_type = 'supplier_payment' THEN 'suppliers' ELSE 'other' END AS category, sum(c.amount) AS amount
       FROM cash c JOIN finance.entries e ON e.id = c.entry_id GROUP BY 1`, [s.organization.id, from, to]);
  return { data: { from, to, accounts, by_category: Object.fromEntries(rows.map((r) => [r.category, Number(r.amount)])), currency: await baseCurrency(s.organization.id) } };
}

async function partnerBalances(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  const type = oneOf(url.searchParams.get('type') || 'customer', ['customer', 'supplier'], 'Tipe');
  const subtype = type === 'customer' ? 'receivable' : 'payable';
  const { rows } = await pool.query(
    `SELECT l.partner_id, max(l.partner_name) AS partner_name, sum(l.debit) AS debit, sum(l.credit) AS credit
       FROM finance.entry_lines l JOIN finance.accounts a ON a.id = l.account_id JOIN finance.entries e ON e.id = l.entry_id
      WHERE l.organization_id = $1 AND a.subtype = $2 AND e.status = 'posted' AND l.partner_type = $3 GROUP BY l.partner_id ORDER BY 2`, [s.organization.id, subtype, type]);
  const data = rows.map((r) => ({ ...r, balance: type === 'customer' ? round2(Number(r.debit) - Number(r.credit)) : round2(Number(r.credit) - Number(r.debit)) })).filter((r) => r.balance);
  return { data, currency: await baseCurrency(s.organization.id) };
}

// --------------------------------------------------------- settings/periods
async function getSettings(req) {
  const s = await requirePermission(req, MODULE, 'read');
  return { data: await financeSettings(s.organization.id), can_edit: s.isOrgAdmin };
}

async function putSettings(req) {
  const s = await requirePermission(req, MODULE, 'approve');
  if (!s.isOrgAdmin) fail(403, 'Hanya admin organisasi yang dapat menutup periode.');
  const b = await readJson(req);
  const current = await financeSettings(s.organization.id);
  const lock = b.lock_date ? dateValue(b.lock_date, { label: 'Tanggal tutup periode' }) : null;
  if (lock && lock >= today()) fail(422, 'Periode hanya dapat ditutup sampai tanggal sebelum hari ini.');
  const month = Number(b.fiscal_year_start_month ?? current.fiscal_year_start_month);
  if (!Number.isInteger(month) || month < 1 || month > 12) fail(422, 'Bulan awal tahun fiskal tidak valid.');
  if (lock) {
    const drafts = await pool.query(`SELECT count(*) AS n FROM finance.entries WHERE organization_id = $1 AND status = 'draft' AND entry_date <= $2`, [s.organization.id, lock]);
    if (Number(drafts.rows[0].n)) fail(409, `Masih ada ${drafts.rows[0].n} jurnal draft bertanggal ≤ ${lock}. Posting atau batalkan terlebih dahulu.`);
  }
  await saveOrgSetting(s.organization.id, 'finance', { lock_date: lock, fiscal_year_start_month: month }, s.user.id);
  await audit(null, s, { action: 'UPDATE', resourceType: 'finance.period', summary: lock ? `Closed accounting period up to ${lock}` : 'Reopened accounting periods', metadata: { lock_date: lock, previous: current.lock_date }, moduleKey: MODULE });
  return { data: await financeSettings(s.organization.id) };
}

const match = createRouter('/api/finance', [
  ['GET', '/health', async () => { await pool.query('SELECT 1 FROM finance.entries LIMIT 1'); return { status: 'ok', module: 'finance' }; }],
  ['GET', '/accounts', listAccounts],
  ['POST', '/accounts', (req, url) => saveAccount(req, url, {})],
  ['PUT', '/accounts/:id', saveAccount],
  ['GET', '/journals', listJournals],
  ['GET', '/entries', listEntries],
  ['POST', '/entries', createEntry],
  ['GET', '/entries/:id', getEntry],
  ['PUT', '/entries/:id', updateEntry],
  ['POST', '/entries/:id/actions/:action', entryAction],
  ['GET', '/reconcile/:account_id', reconcileList],
  ['POST', '/reconcile/:account_id', reconcile],
  ['GET', '/reports/trial-balance', trialBalance],
  ['GET', '/reports/profit-loss', profitLoss],
  ['GET', '/reports/balance-sheet', balanceSheet],
  ['GET', '/reports/general-ledger', generalLedger],
  ['GET', '/reports/cash', cashReport],
  ['GET', '/reports/partners', partnerBalances],
  ['GET', '/settings', getSettings],
  ['PUT', '/settings', putSettings],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/finance/')) return false;
  return dispatch(match, req, res, pathname, 'Finance');
}

export async function summary(session) {
  const org = session.organization.id;
  await ensureDefaults(pool, org);
  const t = today(); const monthStart = `${t.slice(0, 7)}-01`;
  const rows = await accountTotals(org, monthStart, t);
  const sum = (pred) => round2(rows.filter(pred).reduce((a, r) => a + r.closing, 0));
  const pl = await profitLossData(org, monthStart, t);
  return {
    title: 'Finance', currency: await baseCurrency(org),
    kpis: [
      { key: 'cash', label: 'Kas & bank', value: sum((r) => ['cash', 'bank'].includes(r.subtype)), format: 'currency', link: '/finance/reports/cash' },
      { key: 'ar', label: 'Piutang (buku besar)', value: sum((r) => r.subtype === 'receivable'), format: 'currency', link: '/finance/reports/partners?type=customer' },
      { key: 'ap', label: 'Hutang (buku besar)', value: sum((r) => r.subtype === 'payable'), format: 'currency', link: '/finance/reports/partners?type=supplier' },
      { key: 'net', label: 'Laba bersih bulan ini', value: pl.net_profit, format: 'currency', tone: pl.net_profit < 0 ? 'warning' : 'neutral', link: '/finance/reports/profit-loss' },
    ],
  };
}

export async function search(session, q) {
  const { rows } = await pool.query(
    `SELECT id, number, reference, description FROM finance.entries WHERE organization_id = $1 AND status <> 'cancelled'
        AND (number ILIKE '%' || $2 || '%' OR reference ILIKE '%' || $2 || '%') ORDER BY entry_date DESC LIMIT 8`, [session.organization.id, q]);
  return rows.map((r) => ({ module_key: key, type: 'Jurnal', label: r.number || 'Draft', hint: r.reference || r.description, link: `/finance/entries/${r.id}` }));
}

export function init() {
  for (const [event, handler] of Object.entries(handlers)) {
    subscribe(event, async (client, session, e) => {
      if (!(await financeEnabled(client, session.organization.id))) return;
      await handler(client, session, e);
    });
  }
}

export { assertOpenPeriod };

export { analytics } from './analytics.mjs';
