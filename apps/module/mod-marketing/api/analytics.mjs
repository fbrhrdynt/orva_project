// Marketing analytics contract: audience growth and campaign engagement.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';

export async function analytics(s, r) {
  const org = s.organization.id;
  const [growth, sent, top, totals] = await Promise.all([
    pool.query(`SELECT to_char(d, 'YYYY-MM') AS m, sum(a) AS joined, sum(u) AS unsubscribed FROM (
                  SELECT created_at::date AS d, 1 AS a, 0 AS u FROM marketing.contacts WHERE organization_id = $1
                  UNION ALL SELECT unsubscribed_at::date, 0, 1 FROM marketing.contacts WHERE organization_id = $1 AND unsubscribed_at IS NOT NULL) t
                 WHERE d BETWEEN $2 AND $3 GROUP BY 1`, [org, r.from, r.to]),
    pool.query(`SELECT to_char(c.sent_at, 'YYYY-MM') AS m, count(rc.id) AS sent, count(rc.opened_at) AS opened, count(rc.clicked_at) AS clicked
                  FROM marketing.campaigns c JOIN marketing.recipients rc ON rc.campaign_id = c.id WHERE c.organization_id = $1 AND c.sent_at::date BETWEEN $2 AND $3 GROUP BY 1`, [org, r.from, r.to]),
    pool.query(`SELECT c.name AS label, round(100.0 * count(rc.clicked_at) / NULLIF(count(rc.id), 0), 1) AS value FROM marketing.campaigns c JOIN marketing.recipients rc ON rc.campaign_id = c.id
                 WHERE c.organization_id = $1 AND c.sent_at::date BETWEEN $2 AND $3 GROUP BY c.id HAVING count(rc.id) > 0 ORDER BY 2 DESC NULLS LAST LIMIT 8`, [org, r.from, r.to]),
    pool.query(`SELECT count(*) FILTER (WHERE status = 'subscribed') AS subscribed FROM marketing.contacts WHERE organization_id = $1`, [org]),
  ]);
  const g = byMonth(r.months, growth.rows, ['joined', 'unsubscribed']);
  const e = byMonth(r.months, sent.rows, ['sent', 'opened', 'clicked']);
  const sum = (rows, k) => rows.reduce((t, x) => t + x[k], 0);
  const sentN = sum(e, 'sent');
  return {
    section: 'Marketing', order: 28,
    kpis: [
      { key: 'subscribed', label: 'Audiens berlangganan', value: Number(totals.rows[0].subscribed), format: 'number', hint: `+${sum(g, 'joined')} bergabung · ${sum(g, 'unsubscribed')} berhenti` },
      { key: 'sent', label: 'Email kampanye dikirim', value: sentN, format: 'number' },
      { key: 'open_rate', label: 'Tingkat buka', value: sentN ? num((sum(e, 'opened') / sentN) * 100) : 0, format: 'percent' },
      { key: 'click_rate', label: 'Tingkat klik', value: sentN ? num((sum(e, 'clicked') / sentN) * 100) : 0, format: 'percent' },
    ],
    charts: [{ key: 'engagement', title: 'Email dikirim, dibuka & diklik', format: 'number', kind: 'column', series: [{ key: 'sent', label: 'Dikirim' }, { key: 'opened', label: 'Dibuka' }, { key: 'clicked', label: 'Diklik' }], rows: e }],
    tops: [{ key: 'campaigns', title: 'Tingkat klik per kampanye (%)', format: 'percent', rows: top.rows.map((x) => ({ label: x.label, value: num(x.value) })) }],
  };
}
