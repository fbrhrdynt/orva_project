// Finance ledger engine: default chart of accounts, journals, posting rules
// (balanced, period lock) and automatic entries from other modules' events.
import { pool } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { fail } from '../../../platform/lib/http.mjs';
import { nextNumber } from '../../../platform/lib/audit.mjs';
import { getOrgSetting } from '../../../platform/lib/settings.mjs';

export const MODULE = 'finance';
export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Simplified Indonesian chart of accounts (editable after seeding).
const DEFAULT_ACCOUNTS = [
  ['1-1100', 'Kas', 'asset', 'cash', 'cash', true],
  ['1-1200', 'Bank', 'asset', 'bank', 'bank', true],
  ['1-1300', 'Piutang Usaha', 'asset', 'receivable', 'receivable', false],
  ['1-1400', 'Persediaan Barang Dagang', 'asset', 'inventory', 'inventory', false],
  ['1-1500', 'PPN Masukan', 'asset', 'tax_in', 'tax_in', false],
  ['1-1600', 'Uang Muka & Biaya Dibayar Dimuka', 'asset', 'current_asset', null, false],
  ['1-1700', 'Piutang Karyawan', 'asset', 'current_asset', 'employee_receivable', false],
  ['1-2100', 'Aset Tetap', 'asset', 'fixed_asset', 'fixed_asset', false],
  ['1-2200', 'Akumulasi Penyusutan', 'asset', 'fixed_asset', 'accumulated_depreciation', false],
  ['2-1100', 'Hutang Usaha', 'liability', 'payable', 'payable', false],
  ['2-1200', 'Barang Diterima Belum Ditagih', 'liability', 'current_liability', 'grni', false],
  ['2-1300', 'PPN Keluaran', 'liability', 'tax_out', 'tax_out', false],
  ['2-1400', 'Hutang Lain-lain', 'liability', 'current_liability', 'other_payable', false],
  ['2-1500', 'Hutang Klaim Karyawan', 'liability', 'current_liability', 'employee_payable', false],
  ['2-1600', 'Hutang Gaji', 'liability', 'current_liability', 'salary_payable', false],
  ['2-1700', 'Hutang PPh 21', 'liability', 'current_liability', 'pph21_payable', false],
  ['2-1800', 'Hutang BPJS', 'liability', 'current_liability', 'bpjs_payable', false],
  ['3-1000', 'Modal Disetor', 'equity', 'equity', null, false],
  ['3-2000', 'Laba Ditahan', 'equity', 'retained_earnings', 'retained_earnings', false],
  ['3-9000', 'Ekuitas Saldo Awal', 'equity', 'equity', 'opening', false],
  ['4-1000', 'Pendapatan Penjualan', 'income', 'revenue', 'sales', false],
  ['4-2000', 'Retur & Potongan Penjualan', 'income', 'revenue', 'sales_return', false],
  ['5-1000', 'Harga Pokok Penjualan', 'expense', 'cogs', 'cogs', false],
  ['5-2000', 'Selisih Persediaan', 'expense', 'cogs', 'stock_adjustment', false],
  ['6-1000', 'Beban Gaji & Tunjangan', 'expense', 'expense', 'salary_expense', false],
  ['6-1100', 'Beban BPJS Perusahaan', 'expense', 'expense', 'payroll_employer', false],
  ['6-2000', 'Beban Sewa', 'expense', 'expense', null, false],
  ['6-3000', 'Beban Listrik, Air & Telepon', 'expense', 'expense', null, false],
  ['6-4000', 'Beban Jasa & Pembelian Non-Stok', 'expense', 'expense', 'purchase_expense', false],
  ['6-5000', 'Beban Penyusutan', 'expense', 'expense', 'depreciation_expense', false],
  ['6-5100', 'Beban Pemeliharaan & Perbaikan', 'expense', 'expense', 'maintenance_expense', false],
  ['6-5200', 'Beban Kendaraan (BBM, Servis, Pajak)', 'expense', 'expense', 'vehicle_expense', false],
  ['6-8000', 'Beban Perjalanan & Klaim Karyawan', 'expense', 'expense', 'employee_expense', false],
  ['6-9000', 'Beban Operasional Lain', 'expense', 'expense', null, false],
  ['7-1000', 'Pendapatan Lain-lain', 'income', 'other_income', 'other_income', false],
  ['8-1000', 'Beban Lain-lain & Administrasi Bank', 'expense', 'other_expense', 'other_expense', false],
];
const DEFAULT_JOURNALS = [
  ['SALE', 'Penjualan', 'sales', null], ['PURC', 'Pembelian', 'purchase', null], ['BANK', 'Bank', 'bank', 'bank'],
  ['CASH', 'Kas', 'cash', 'cash'], ['STK', 'Persediaan', 'stock', null], ['MISC', 'Umum / Memorial', 'general', null],
];
export const TYPE_LABELS = { asset: 'Aset', liability: 'Kewajiban', equity: 'Ekuitas', income: 'Pendapatan', expense: 'Beban' };
const DEBIT_NORMAL = new Set(['asset', 'expense']);
export const balanceOf = (type, debit, credit) => round2(DEBIT_NORMAL.has(type) ? Number(debit) - Number(credit) : Number(credit) - Number(debit));

export async function ensureDefaults(db, orgId) {
  const has = await db.query(`SELECT 1 FROM finance.journals WHERE organization_id = $1 LIMIT 1`, [orgId]);
  if (has.rowCount) return;
  for (const [code, name, type, subtype, key, reconcile] of DEFAULT_ACCOUNTS) {
    await db.query(
      `INSERT INTO finance.accounts(organization_id, code, name, account_type, subtype, system_key, reconcile) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [orgId, code, name, type, subtype, key, reconcile]);
  }
  for (const [code, name, type, accountKey] of DEFAULT_JOURNALS) {
    await db.query(
      `INSERT INTO finance.journals(organization_id, code, name, journal_type, default_account_id)
       VALUES ($1, $2, $3, $4, (SELECT id FROM finance.accounts WHERE organization_id = $1 AND system_key = $5)) ON CONFLICT DO NOTHING`,
      [orgId, code, name, type, accountKey]);
  }
}

export async function accountByKey(db, orgId, key) {
  const { rows } = await db.query(`SELECT id FROM finance.accounts WHERE organization_id = $1 AND system_key = $2`, [orgId, key]);
  if (!rows.length) fail(409, `Akun sistem "${key}" belum ada di Chart of Accounts.`);
  return rows[0].id;
}

export async function journalByCode(db, orgId, code) {
  const { rows } = await db.query(`SELECT id, code FROM finance.journals WHERE organization_id = $1 AND code = $2`, [orgId, code]);
  if (!rows.length) fail(409, `Jurnal ${code} tidak ditemukan.`);
  return rows[0];
}

export async function financeSettings(orgId, db = pool) {
  const s = await getOrgSetting(orgId, 'finance', db);
  return { lock_date: /^\d{4}-\d{2}-\d{2}$/.test(s.lock_date || '') ? s.lock_date : null, fiscal_year_start_month: Number(s.fiscal_year_start_month) || 1 };
}

export async function assertOpenPeriod(db, orgId, date) {
  const { lock_date: lock } = await financeSettings(orgId, db);
  if (lock && date <= lock) fail(409, `Periode akuntansi sampai ${lock} sudah ditutup. Transaksi bertanggal ${date} tidak dapat diposting.`);
}

export async function logEntryEvent(db, session, entryId, type, summary) {
  await db.query(`INSERT INTO finance.entry_events(organization_id, entry_id, event_type, summary, actor_id) VALUES ($1,$2,$3,$4,$5)`,
    [session.organization.id, entryId, type, String(summary).slice(0, 500), session.user.id]);
}

/** Validate lines: each one side, positive amounts, balanced, accounts of the organization. */
export async function checkLines(db, orgId, lines) {
  if (!Array.isArray(lines) || lines.length < 2) fail(422, 'Jurnal minimal memiliki dua baris.');
  if (lines.length > 500) fail(422, 'Maksimal 500 baris per jurnal.');
  let debit = 0; let credit = 0;
  const ids = [...new Set(lines.map((l) => l.account_id))];
  const { rows } = await db.query(`SELECT id, active FROM finance.accounts WHERE organization_id = $1 AND id = ANY($2::uuid[])`, [orgId, ids]);
  const accounts = new Map(rows.map((r) => [r.id, r]));
  const clean = lines.map((l, i) => {
    const a = accounts.get(l.account_id);
    if (!a) fail(422, `Akun pada baris ${i + 1} tidak ditemukan.`);
    const d = round2(Number(l.debit) || 0); const c = round2(Number(l.credit) || 0);
    if (d < 0 || c < 0 || (d > 0 && c > 0) || (d === 0 && c === 0)) fail(422, `Baris ${i + 1} harus berisi debit atau kredit (salah satu, lebih dari 0).`);
    debit += d; credit += c;
    return { ...l, debit: d, credit: c, sequence: (i + 1) * 10 };
  });
  if (round2(debit) !== round2(credit)) fail(422, `Jurnal tidak seimbang: debit ${round2(debit).toLocaleString('id-ID')} ≠ kredit ${round2(credit).toLocaleString('id-ID')}.`);
  return { lines: clean, total: round2(debit) };
}

export async function writeLines(db, orgId, entryId, lines) {
  await db.query(`DELETE FROM finance.entry_lines WHERE entry_id = $1`, [entryId]);
  for (const l of lines) {
    await db.query(
      `INSERT INTO finance.entry_lines(entry_id, organization_id, sequence, account_id, partner_type, partner_id, partner_name, description, debit, credit)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [entryId, orgId, l.sequence, l.account_id, l.partner_type || null, l.partner_id || null, l.partner_name || '', String(l.description || '').slice(0, 500), l.debit, l.credit]);
  }
}

/** Assign a number and post an entry (period must be open). */
export async function postEntry(db, session, entry) {
  await assertOpenPeriod(db, session.organization.id, entry.entry_date);
  const j = (await db.query(`SELECT code FROM finance.journals WHERE id = $1`, [entry.journal_id])).rows[0];
  const number = entry.number || await nextNumber(db, session.organization.id, `finance.${j.code}`, { prefix: j.code, date: new Date(entry.entry_date + 'T00:00:00Z') });
  await db.query(`UPDATE finance.entries SET number = $2, status = 'posted', posted_at = now(), posted_by = $3, updated_at = now() WHERE id = $1`, [entry.id, number, session.user.id]);
  return number;
}

/**
 * Create and post an automatic entry for a source event. Idempotent through
 * source_key. Lines with zero amounts are dropped.
 */
export async function autoEntry(db, session, { journal, date, reference, description, sourceModule, sourceType, sourceId, sourceKey, link, lines }) {
  const orgId = session.organization.id;
  await ensureDefaults(db, orgId);
  const exists = await db.query(`SELECT id FROM finance.entries WHERE organization_id = $1 AND source_key = $2`, [orgId, sourceKey]);
  if (exists.rowCount) return null;
  const resolved = [];
  for (const l of lines) {
    const amount = round2(l.amount);
    if (!amount) continue;
    const accountId = l.account_id || await accountByKey(db, orgId, l.account);
    resolved.push({ account_id: accountId, partner_type: l.partner_type, partner_id: l.partner_id, partner_name: l.partner_name, description: l.description || description, debit: l.side === 'debit' ? Math.abs(amount) : 0, credit: l.side === 'credit' ? Math.abs(amount) : 0 });
  }
  if (resolved.length < 2) return null;
  const { lines: clean, total } = await checkLines(db, orgId, resolved);
  const j = await journalByCode(db, orgId, journal);
  const { rows } = await db.query(
    `INSERT INTO finance.entries(organization_id, journal_id, entry_date, reference, description, source_module, source_type, source_id, source_key, source_link, amount, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [orgId, j.id, date, String(reference || '').slice(0, 160), String(description || '').slice(0, 500), sourceModule, sourceType, sourceId || null, sourceKey, link || '', total, session.user.id]);
  await writeLines(db, orgId, rows[0].id, clean);
  const number = await postEntry(db, session, rows[0]);
  await logEntryEvent(db, session, rows[0].id, 'posted', `Jurnal otomatis dari ${sourceModule}: ${reference}`);
  return { id: rows[0].id, number };
}

/** Post a reversal of an existing posted entry (swap debit/credit). */
export async function reverseEntry(db, session, entry, { date, reason, sourceKey = null }) {
  if (entry.status !== 'posted') fail(409, 'Hanya jurnal posted yang dapat dibalik.');
  if (entry.reversed_by) fail(409, 'Jurnal ini sudah dibalik.');
  const lines = (await db.query(`SELECT * FROM finance.entry_lines WHERE entry_id = $1 ORDER BY sequence`, [entry.id])).rows;
  const { rows } = await db.query(
    `INSERT INTO finance.entries(organization_id, journal_id, entry_date, reference, description, source_module, source_type, source_id, source_key, source_link, amount, reversal_of, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [entry.organization_id, entry.journal_id, date, `Pembalikan ${entry.number}`, String(reason || '').slice(0, 500), entry.source_module, entry.source_type, entry.source_id, sourceKey, entry.source_link, entry.amount, entry.id, session.user.id]);
  await writeLines(db, entry.organization_id, rows[0].id, lines.map((l) => ({ ...l, debit: Number(l.credit), credit: Number(l.debit) })));
  const number = await postEntry(db, session, rows[0]);
  await db.query(`UPDATE finance.entries SET reversed_by = $2, updated_at = now() WHERE id = $1`, [entry.id, rows[0].id]);
  await logEntryEvent(db, session, entry.id, 'reversed', `Dibalik dengan ${number}${reason ? ': ' + reason : ''}`);
  await logEntryEvent(db, session, rows[0].id, 'posted', `Pembalikan ${entry.number}`);
  return { id: rows[0].id, number };
}

// ------------------------------------------------- automatic posting rules
export async function financeEnabled(db, orgId) {
  const { rows } = await db.query(
    `SELECT 1 FROM core.organization_modules om JOIN core.modules m USING (module_key) WHERE om.organization_id = $1 AND om.module_key = 'finance' AND om.enabled AND m.status = 'available'`, [orgId]);
  return rows.length > 0;
}

const cashAccountFor = (method) => (method === 'cash' ? 'cash' : 'bank');
const cashJournalFor = (method) => (method === 'cash' ? 'CASH' : 'BANK');

export const handlers = {
  /** Customer invoice: Dr Receivable / Cr Sales, Cr VAT out. Credit note: the opposite (sales return). */
  async 'sales.invoice.posted'(db, s, e) {
    const p = e.payload; const credit = p.move_type === 'credit_note';
    const partner = { partner_type: 'customer', partner_id: p.customer_id, partner_name: p.customer_name };
    const [dr, cr] = credit ? ['credit', 'debit'] : ['debit', 'credit'];
    await autoEntry(db, s, {
      journal: 'SALE', date: p.invoice_date, reference: p.number, description: `${credit ? 'Credit note' : 'Invoice'} ${p.number} · ${p.customer_name}`,
      sourceModule: 'sales', sourceType: credit ? 'credit_note' : 'invoice', sourceId: p.invoice_id, sourceKey: `sales.invoice:${p.invoice_id}`, link: p.link,
      lines: [
        { account: 'receivable', side: dr, amount: p.amount_total, ...partner },
        { account: credit ? 'sales_return' : 'sales', side: cr, amount: p.amount_untaxed, ...partner },
        { account: 'tax_out', side: cr, amount: p.amount_tax, ...partner },
      ],
    });
  },
  /** Customer payment: Dr Bank/Cash / Cr Receivable. */
  async 'sales.payment.registered'(db, s, e) {
    const p = e.payload; const partner = { partner_type: 'customer', partner_id: p.customer_id, partner_name: p.customer_name };
    await autoEntry(db, s, {
      journal: cashJournalFor(p.method), date: p.payment_date, reference: p.number, description: `Penerimaan ${p.number} atas ${p.invoice_number} · ${p.customer_name}`,
      sourceModule: 'sales', sourceType: 'customer_payment', sourceId: p.payment_id, sourceKey: `sales.payment:${p.payment_id}`, link: p.link,
      lines: [{ account: cashAccountFor(p.method), side: 'debit', amount: p.amount, ...partner }, { account: 'receivable', side: 'credit', amount: p.amount, ...partner }],
    });
  },
  async 'sales.payment.cancelled'(db, s, e) { await reverseBySource(db, s, `sales.payment:${e.payload.payment_id}`, e.payload.reason); },
  /** Supplier bill: Dr GRNI (goods) / Dr Expense (services) / Dr VAT in / Cr Payable. Debit note: the opposite. */
  async 'procurement.bill.posted'(db, s, e) {
    const p = e.payload; const debitNote = p.move_type === 'debit_note';
    const partner = { partner_type: 'supplier', partner_id: p.supplier_id, partner_name: p.supplier_name };
    const [dr, cr] = debitNote ? ['credit', 'debit'] : ['debit', 'credit'];
    await autoEntry(db, s, {
      journal: 'PURC', date: p.bill_date, reference: p.number, description: `${debitNote ? 'Debit note' : 'Tagihan'} ${p.number}${p.supplier_invoice_number ? ` (${p.supplier_invoice_number})` : ''} · ${p.supplier_name}`,
      sourceModule: 'procurement', sourceType: debitNote ? 'debit_note' : 'bill', sourceId: p.bill_id, sourceKey: `procurement.bill:${p.bill_id}`, link: p.link,
      lines: [
        { account: 'grni', side: dr, amount: p.goods_amount, ...partner, description: 'Barang stok (diterima di gudang)' },
        { account: 'purchase_expense', side: dr, amount: p.service_amount, ...partner },
        { account: 'tax_in', side: dr, amount: p.amount_tax, ...partner },
        { account: 'payable', side: cr, amount: p.amount_total, ...partner },
      ],
    });
  },
  /** Supplier payment: Dr Payable / Cr Bank/Cash. */
  async 'procurement.payment.registered'(db, s, e) {
    const p = e.payload; const partner = { partner_type: 'supplier', partner_id: p.supplier_id, partner_name: p.supplier_name };
    await autoEntry(db, s, {
      journal: cashJournalFor(p.method), date: p.payment_date, reference: p.number, description: `Pembayaran ${p.number} atas ${p.bill_number} · ${p.supplier_name}`,
      sourceModule: 'procurement', sourceType: 'supplier_payment', sourceId: p.payment_id, sourceKey: `procurement.payment:${p.payment_id}`, link: p.link,
      lines: [{ account: 'payable', side: 'debit', amount: p.amount, ...partner }, { account: cashAccountFor(p.method), side: 'credit', amount: p.amount, ...partner }],
    });
  },
  async 'procurement.payment.cancelled'(db, s, e) { await reverseBySource(db, s, `procurement.payment:${e.payload.payment_id}`, e.payload.reason); },
  /** Goods received: Dr Inventory / Cr Goods received not invoiced. */
  async 'inventory.receipt.done'(db, s, e) {
    const p = e.payload;
    await autoEntry(db, s, {
      journal: 'STK', date: p.done_date, reference: p.number, description: `Penerimaan barang ${p.number}${p.origin ? ' · ' + p.origin : ''}`,
      sourceModule: 'inventory', sourceType: 'receipt', sourceId: p.operation_id, sourceKey: `inventory.op:${p.operation_id}`, link: p.link,
      lines: [{ account: 'inventory', side: 'debit', amount: p.total_value }, { account: 'grni', side: 'credit', amount: p.total_value }],
    });
  },
  /** Goods delivered: Dr Cost of goods sold / Cr Inventory (average cost). */
  async 'inventory.delivery.done'(db, s, e) {
    const p = e.payload;
    await autoEntry(db, s, {
      journal: 'STK', date: p.done_date, reference: p.number, description: `Pengiriman barang ${p.number}${p.origin ? ' · ' + p.origin : ''}`,
      sourceModule: 'inventory', sourceType: 'delivery', sourceId: p.operation_id, sourceKey: `inventory.op:${p.operation_id}`, link: p.link,
      lines: [{ account: 'cogs', side: 'debit', amount: p.total_value }, { account: 'inventory', side: 'credit', amount: p.total_value }],
    });
  },
  /** Stock count differences: gains Dr Inventory / Cr Stock adjustment; losses the opposite. */
  async 'inventory.adjustment.done'(db, s, e) {
    const p = e.payload;
    const gain = round2((p.adjustments || []).filter((m) => m.direction === 'in').reduce((a, m) => a + m.value, 0));
    const loss = round2((p.adjustments || []).filter((m) => m.direction === 'out').reduce((a, m) => a + m.value, 0));
    await autoEntry(db, s, {
      journal: 'STK', date: p.done_date, reference: p.number, description: `Selisih stock opname ${p.number}`,
      sourceModule: 'inventory', sourceType: 'adjustment', sourceId: p.operation_id, sourceKey: `inventory.op:${p.operation_id}`, link: p.link,
      lines: [
        { account: 'inventory', side: 'debit', amount: gain }, { account: 'stock_adjustment', side: 'credit', amount: gain },
        { account: 'stock_adjustment', side: 'debit', amount: loss }, { account: 'inventory', side: 'credit', amount: loss },
      ].filter((l) => l.amount),
    });
  },
};

Object.assign(handlers, {
  /** Approved expense claim: Dr employee expenses / Cr payable to the employee. */
  async 'hr.expense.approved'(db, s, e) {
    const p = e.payload;
    await autoEntry(db, s, {
      journal: 'MISC', date: p.approved_date, reference: p.number, description: `Klaim biaya ${p.number} · ${p.employee_name}`,
      sourceModule: 'hr', sourceType: 'expense_claim', sourceId: p.claim_id, sourceKey: `hr.expense:${p.claim_id}`, link: p.link,
      lines: [{ account: 'employee_expense', side: 'debit', amount: p.total, description: p.title }, { account: 'employee_payable', side: 'credit', amount: p.total, partner_name: p.employee_name }],
    });
  },
  /** Reimbursement paid: Dr payable to the employee / Cr bank or cash. */
  async 'hr.expense.paid'(db, s, e) {
    const p = e.payload;
    await autoEntry(db, s, {
      journal: cashJournalFor(p.method), date: p.paid_date, reference: p.number, description: `Penggantian klaim ${p.number} · ${p.employee_name}`,
      sourceModule: 'hr', sourceType: 'expense_payment', sourceId: p.claim_id, sourceKey: `hr.expense.paid:${p.claim_id}`, link: p.link,
      lines: [{ account: 'employee_payable', side: 'debit', amount: p.total, partner_name: p.employee_name }, { account: cashAccountFor(p.method), side: 'credit', amount: p.total }],
    });
  },
});

Object.assign(handlers, {
  /**
   * Confirmed payroll: Dr salaries (earnings) + employer BPJS /
   * Cr salaries payable (net), PPh 21 payable, BPJS payable (employee + employer)
   * and employee receivables (loan / advance deductions).
   */
  async 'hr.payroll.confirmed'(db, s, e) {
    const p = e.payload;
    const lines = [
      { account: 'salary_expense', side: 'debit', amount: p.total_earnings, description: `Gaji & tunjangan ${p.period}` },
      { account: 'payroll_employer', side: 'debit', amount: p.bpjs_employer, description: `BPJS perusahaan ${p.period}` },
      { account: 'salary_payable', side: 'credit', amount: p.total_net, description: `Gaji bersih ${p.period}` },
      { account: 'pph21_payable', side: 'credit', amount: p.total_pph21, description: `PPh 21 ${p.period}` },
      { account: 'bpjs_payable', side: 'credit', amount: round2(p.bpjs_employee + p.bpjs_employer), description: `BPJS ${p.period}` },
      { account: 'employee_receivable', side: 'credit', amount: p.other_deductions, description: `Potongan karyawan ${p.period}` },
    ].filter((l) => Math.abs(l.amount) >= 0.005)
      // A negative amount (e.g. PPh 21 over-withholding refunded in December) belongs on the other side.
      .map((l) => (l.amount < 0 ? { ...l, side: l.side === 'debit' ? 'credit' : 'debit', amount: -l.amount } : l));
    await autoEntry(db, s, {
      journal: 'MISC', date: p.date, reference: p.number, description: `Payroll ${p.period} · ${p.employee_count} karyawan`,
      sourceModule: 'hr', sourceType: 'payroll', sourceId: p.run_id, sourceKey: `hr.payroll:${p.run_id}`, link: p.link, lines,
    });
  },
  async 'hr.payroll.cancelled'(db, s, e) {
    await reverseBySource(db, s, `hr.payroll:${e.payload.run_id}`, `Payroll ${e.payload.number} dibatalkan`);
  },
  /** Salaries paid: Dr salaries payable / Cr bank or cash. */
  async 'hr.payroll.paid'(db, s, e) {
    const p = e.payload;
    await autoEntry(db, s, {
      journal: cashJournalFor(p.method), date: p.paid_date, reference: p.number, description: `Pembayaran gaji ${p.period}`,
      sourceModule: 'hr', sourceType: 'payroll_payment', sourceId: p.run_id, sourceKey: `hr.payroll.paid:${p.run_id}`, link: p.link,
      lines: [{ account: 'salary_payable', side: 'debit', amount: p.total_net }, { account: cashAccountFor(p.method), side: 'credit', amount: p.total_net }],
    });
  },
});

// ------------------------------------------------------------- assets
const ASSET_CREDIT = { bank: 'bank', cash: 'cash', payable: 'other_payable', opening: 'opening' };
Object.assign(handlers, {
  /** Asset confirmed: Dr fixed assets (cost) / Cr bank, cash, other payables or opening equity (opening assets also Cr accumulated depreciation to date). */
  async 'assets.asset.acquired'(db, s, e) {
    const p = e.payload;
    if (!ASSET_CREDIT[p.posting]) return;
    const lines = [{ account: 'fixed_asset', side: 'debit', amount: p.cost, description: `${p.code} ${p.name}` }];
    if (p.opening_accumulated > 0) lines.push({ account: 'accumulated_depreciation', side: 'credit', amount: p.opening_accumulated, description: `Akumulasi penyusutan s.d. go-live ${p.code}` });
    lines.push({ account: ASSET_CREDIT[p.posting], side: 'credit', amount: round2(p.cost - (p.opening_accumulated || 0)), partner_name: p.supplier_name || undefined });
    await autoEntry(db, s, {
      journal: p.posting === 'bank' ? 'BANK' : p.posting === 'cash' ? 'CASH' : 'MISC', date: p.date, reference: p.code, description: `Perolehan aset ${p.code} · ${p.name}`,
      sourceModule: 'assets', sourceType: 'asset_acquisition', sourceId: p.asset_id, sourceKey: `assets.acquired:${p.asset_id}`, link: p.link, lines,
    });
  },
  /** Depreciation batch: Dr depreciation expense / Cr accumulated depreciation. */
  async 'assets.depreciation.posted'(db, s, e) {
    const p = e.payload;
    await autoEntry(db, s, {
      journal: 'MISC', date: p.date, reference: p.number, description: `Penyusutan aset s.d. ${p.up_to} (${p.line_count} baris)`,
      sourceModule: 'assets', sourceType: 'depreciation', sourceId: p.batch_id, sourceKey: `assets.depreciation:${p.batch_id}`, link: p.link,
      lines: [{ account: 'depreciation_expense', side: 'debit', amount: p.total }, { account: 'accumulated_depreciation', side: 'credit', amount: p.total }],
    });
  },
  /** Disposal: remove cost and accumulated depreciation, book proceeds and the gain or loss. */
  async 'assets.asset.disposed'(db, s, e) {
    const p = e.payload;
    const book = round2(p.cost - p.accumulated);
    const result = round2(p.proceeds - book);
    const lines = [
      { account: 'accumulated_depreciation', side: 'debit', amount: p.accumulated },
      { account: 'fixed_asset', side: 'credit', amount: p.cost },
    ];
    if (p.proceeds > 0) lines.push({ account: p.method === 'cash' ? 'cash' : 'bank', side: 'debit', amount: p.proceeds });
    if (result > 0) lines.push({ account: 'other_income', side: 'credit', amount: result, description: `Laba pelepasan ${p.code}` });
    if (result < 0) lines.push({ account: 'other_expense', side: 'debit', amount: -result, description: `Rugi pelepasan ${p.code}` });
    await autoEntry(db, s, {
      journal: p.proceeds > 0 ? (p.method === 'cash' ? 'CASH' : 'BANK') : 'MISC', date: p.date, reference: p.code, description: `${p.type === 'sale' ? 'Penjualan' : 'Penghapusan'} aset ${p.code} · ${p.name}`,
      sourceModule: 'assets', sourceType: 'asset_disposal', sourceId: p.asset_id, sourceKey: `assets.disposed:${p.asset_id}`, link: p.link, lines,
    });
  },
  /** Maintenance cost: Dr maintenance expense / Cr bank, cash or other payables. */
  async 'assets.maintenance.done'(db, s, e) {
    const p = e.payload;
    if (!(p.cost > 0) || !ASSET_CREDIT[p.method] || p.method === 'opening') return;
    await autoEntry(db, s, {
      journal: p.method === 'bank' ? 'BANK' : p.method === 'cash' ? 'CASH' : 'MISC', date: p.date, reference: p.code, description: `Pemeliharaan ${p.code}: ${p.title}`,
      sourceModule: 'assets', sourceType: 'maintenance', sourceId: p.log_id, sourceKey: `assets.maintenance:${p.log_id}`, link: p.link,
      lines: [{ account: 'maintenance_expense', side: 'debit', amount: p.cost, description: p.title }, { account: ASSET_CREDIT[p.method], side: 'credit', amount: p.cost, partner_name: p.vendor || undefined }],
    });
  },
});

// -------------------------------------------------------------- fleet
const FLEET_KIND = { fuel: 'BBM', service: 'Servis', document: 'Dokumen' };
Object.assign(handlers, {
  /** Vehicle running cost (fuel, service, documents): Dr vehicle expense / Cr bank, cash or other payables. */
  async 'fleet.cost.recorded'(db, s, e) {
    const p = e.payload;
    if (!(p.amount > 0) || !['bank', 'cash', 'payable'].includes(p.method)) return;
    // Organizations whose chart lacks the vehicle account (code taken) book on maintenance expense.
    await ensureDefaults(db, s.organization.id);
    const has = await db.query(`SELECT 1 FROM finance.accounts WHERE organization_id = $1 AND system_key = 'vehicle_expense'`, [s.organization.id]);
    await autoEntry(db, s, {
      journal: p.method === 'bank' ? 'BANK' : p.method === 'cash' ? 'CASH' : 'MISC', date: p.date, reference: p.plate_number, description: `${FLEET_KIND[p.kind] || 'Biaya'} kendaraan: ${p.description}`,
      sourceModule: 'fleet', sourceType: `fleet_${p.kind}`, sourceId: p.source_id, sourceKey: `fleet.${p.kind}:${p.source_id}`, link: p.link,
      lines: [{ account: has.rowCount ? 'vehicle_expense' : 'maintenance_expense', side: 'debit', amount: p.amount, description: p.description }, { account: ASSET_CREDIT[p.method], side: 'credit', amount: p.amount, partner_name: p.vendor || undefined }],
    });
  },
  async 'fleet.cost.cancelled'(db, s, e) { await reverseBySource(db, s, `fleet.${e.payload.kind}:${e.payload.source_id}`, e.payload.reason); },
});

async function reverseBySource(db, s, sourceKey, reason) {
  const { rows } = await db.query(`SELECT * FROM finance.entries WHERE organization_id = $1 AND source_key = $2 FOR UPDATE`, [s.organization.id, sourceKey]);
  if (!rows.length || rows[0].reversed_by) return;
  await reverseEntry(db, s, rows[0], { date: todayIso(), reason: reason || 'Dokumen sumber dibatalkan', sourceKey: `${sourceKey}:reversal` });
}
