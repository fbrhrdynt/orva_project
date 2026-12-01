// Subscriptions & Rental analytics contract: MRR trend, new vs churned
// subscriptions, invoiced recurring and rental revenue.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';

export async function analytics(s, r) {
  const org = s.organization.id;
  const [mrr, flow, billed, top] = await Promise.all([
    // MRR at each month end from subscriptions running on that day (current lines).
    pool.query(`SELECT to_char(m, 'YYYY-MM') AS m, COALESCE(sum((SELECT sum(l.quantity * l.unit_price) FROM subscriptions.subscription_lines l WHERE l.subscription_id = x.id) / x.interval_months), 0) AS mrr
                  FROM generate_series(date_trunc('month', $2::date), date_trunc('month', $3::date), interval '1 month') m
                  LEFT JOIN subscriptions.subscriptions x ON x.organization_id = $1 AND x.status <> 'draft' AND x.start_date <= (m + interval '1 month - 1 day')::date
                       AND COALESCE(x.cancel_date, x.end_date, 'infinity'::date) >= (m + interval '1 month - 1 day')::date
                 GROUP BY m`, [org, r.from, r.to]),
    pool.query(`SELECT to_char(d, 'YYYY-MM') AS m, sum(n) AS new, sum(c) AS churned FROM (
                  SELECT start_date AS d, 1 AS n, 0 AS c FROM subscriptions.subscriptions WHERE organization_id = $1 AND status <> 'draft'
                  UNION ALL SELECT cancel_date, 0, 1 FROM subscriptions.subscriptions WHERE organization_id = $1 AND status = 'cancelled') t
                 WHERE d BETWEEN $2 AND $3 GROUP BY 1`, [org, r.from, r.to]),
    pool.query(`SELECT to_char(created_at, 'YYYY-MM') AS m, sum(amount) FILTER (WHERE kind = 'period') AS recurring, sum(amount) FILTER (WHERE kind IN ('rental','late_fee')) AS rental
                  FROM subscriptions.billings WHERE organization_id = $1 AND status = 'invoiced' AND created_at::date BETWEEN $2 AND $3 GROUP BY 1`, [org, r.from, r.to]),
    pool.query(`SELECT x.customer_name AS label, sum((SELECT sum(l.quantity * l.unit_price) FROM subscriptions.subscription_lines l WHERE l.subscription_id = x.id) / x.interval_months) AS value
                  FROM subscriptions.subscriptions x WHERE x.organization_id = $1 AND x.status = 'active' GROUP BY 1 ORDER BY 2 DESC LIMIT 8`, [org]),
  ]);
  const mrrRows = byMonth(r.months, mrr.rows, ['mrr']);
  const flowRows = byMonth(r.months, flow.rows, ['new', 'churned']);
  const billedRows = byMonth(r.months, billed.rows, ['recurring', 'rental']);
  const sum = (rows, k) => num(rows.reduce((t, x) => t + x[k], 0));
  const current = mrrRows.at(-1)?.mrr || 0;
  return {
    section: 'Langganan & rental', order: 25,
    kpis: [
      { key: 'mrr', label: 'MRR', value: current, format: 'money', hint: `ARR ${Math.round(current * 12).toLocaleString('id-ID')}`, exec: true },
      { key: 'new', label: 'Langganan baru', value: sum(flowRows, 'new'), format: 'number' },
      { key: 'churned', label: 'Langganan berhenti', value: sum(flowRows, 'churned'), format: 'number' },
      { key: 'rental', label: 'Pendapatan rental (ditagih)', value: sum(billedRows, 'rental'), format: 'money' },
    ],
    charts: [
      { key: 'mrr', title: 'MRR per akhir bulan', format: 'money', kind: 'line', series: [{ key: 'mrr', label: 'MRR' }], rows: mrrRows },
      { key: 'billed', title: 'Tagihan langganan & rental', format: 'money', kind: 'column', series: [{ key: 'recurring', label: 'Langganan' }, { key: 'rental', label: 'Rental' }], rows: billedRows },
    ],
    tops: [{ key: 'customers', title: 'MRR per customer', format: 'money', rows: top.rows.map((x) => ({ label: x.label, value: num(x.value) })) }],
  };
}
