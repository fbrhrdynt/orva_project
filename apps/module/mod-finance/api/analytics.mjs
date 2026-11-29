// Finance analytics contract: monthly P&L, cash, receivables and payables.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';

export async function analytics(s, r) {
  const org = s.organization.id;
  const [pl, cashBefore, cashM, bal, exp] = await Promise.all([
    pool.query(`SELECT to_char(e.entry_date, 'YYYY-MM') AS m, sum(l.credit - l.debit) FILTER (WHERE a.account_type = 'income') AS income, sum(l.debit - l.credit) FILTER (WHERE a.account_type = 'expense') AS expense
                  FROM finance.entry_lines l JOIN finance.entries e ON e.id = l.entry_id JOIN finance.accounts a ON a.id = l.account_id
                 WHERE e.organization_id = $1 AND e.status = 'posted' AND e.entry_date BETWEEN $2 AND $3 GROUP BY 1`, [org, r.from, r.to]),
    pool.query(`SELECT COALESCE(sum(l.debit - l.credit), 0) AS v FROM finance.entry_lines l JOIN finance.entries e ON e.id = l.entry_id JOIN finance.accounts a ON a.id = l.account_id
                 WHERE e.organization_id = $1 AND e.status = 'posted' AND e.entry_date < $2 AND a.subtype IN ('cash','bank')`, [org, r.from]),
    pool.query(`SELECT to_char(e.entry_date, 'YYYY-MM') AS m, sum(l.debit - l.credit) AS cash FROM finance.entry_lines l JOIN finance.entries e ON e.id = l.entry_id JOIN finance.accounts a ON a.id = l.account_id
                 WHERE e.organization_id = $1 AND e.status = 'posted' AND e.entry_date BETWEEN $2 AND $3 AND a.subtype IN ('cash','bank') GROUP BY 1`, [org, r.from, r.to]),
    pool.query(`SELECT COALESCE(sum(l.debit - l.credit) FILTER (WHERE a.subtype IN ('cash','bank')), 0) AS cash, COALESCE(sum(l.debit - l.credit) FILTER (WHERE a.subtype = 'receivable'), 0) AS ar,
                        COALESCE(sum(l.credit - l.debit) FILTER (WHERE a.subtype = 'payable'), 0) AS ap
                   FROM finance.entry_lines l JOIN finance.entries e ON e.id = l.entry_id JOIN finance.accounts a ON a.id = l.account_id WHERE e.organization_id = $1 AND e.status = 'posted' AND e.entry_date <= $2`, [org, r.to]),
    pool.query(`SELECT a.name AS label, sum(l.debit - l.credit) AS value FROM finance.entry_lines l JOIN finance.entries e ON e.id = l.entry_id JOIN finance.accounts a ON a.id = l.account_id
                 WHERE e.organization_id = $1 AND e.status = 'posted' AND e.entry_date BETWEEN $2 AND $3 AND a.account_type = 'expense' GROUP BY 1 HAVING sum(l.debit - l.credit) > 0 ORDER BY 2 DESC LIMIT 8`, [org, r.from, r.to]),
  ]);
  const rows = byMonth(r.months, pl.rows, ['income', 'expense']).map((x) => ({ ...x, profit: num(x.income - x.expense) }));
  let running = Number(cashBefore.rows[0].v);
  const cashRows = byMonth(r.months, cashM.rows, ['cash']).map((x) => { running += x.cash; return { label: x.label, balance: num(running) }; });
  const income = rows.reduce((t, x) => t + x.income, 0); const expense = rows.reduce((t, x) => t + x.expense, 0); const b = bal.rows[0];
  return {
    section: 'Keuangan', order: 5,
    kpis: [
      { key: 'income', label: 'Pendapatan', value: num(income), format: 'money' },
      { key: 'profit', label: 'Laba bersih', value: num(income - expense), format: 'money', hint: income ? `margin ${Math.round(((income - expense) / income) * 1000) / 10}%` : '', exec: true },
      { key: 'cash', label: 'Kas & bank', value: num(b.cash), format: 'money', exec: true },
      { key: 'ar', label: 'Piutang usaha', value: num(b.ar), format: 'money', hint: `Hutang usaha ${Math.round(Number(b.ap)).toLocaleString('id-ID')}` },
    ],
    charts: [
      { key: 'pl', title: 'Pendapatan & beban per bulan', format: 'money', kind: 'column', series: [{ key: 'income', label: 'Pendapatan' }, { key: 'expense', label: 'Beban' }], rows },
      { key: 'profit', title: 'Laba (rugi) bersih per bulan', format: 'money', kind: 'column', series: [{ key: 'profit', label: 'Laba bersih' }], rows: rows.map((x) => ({ label: x.label, profit: x.profit })) },
      { key: 'cash', title: 'Saldo kas & bank (akhir bulan)', format: 'money', kind: 'line', series: [{ key: 'balance', label: 'Kas & bank' }], rows: cashRows },
    ],
    tops: [{ key: 'expenses', title: 'Beban terbesar', format: 'money', rows: exp.rows.map((x) => ({ label: x.label, value: num(x.value) })) }],
  };
}
