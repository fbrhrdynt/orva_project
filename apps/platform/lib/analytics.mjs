// Shared helpers for module analytics contracts. Each module may export
//   analytics(session, range) → { section, order, kpis, charts, tops }
// where range = { from: 'YYYY-MM-DD', to: 'YYYY-MM-DD', months: ['YYYY-MM', ...] }.
//   kpis:   [{ key, label, value, format: 'money'|'number'|'percent'|'hours', hint, exec }]
//   charts: [{ key, title, format, kind: 'column'|'line', series: [{ key, label }], rows: [{ label: 'YYYY-MM', <key>: n }] }]
//   tops:   [{ key, title, format, rows: [{ label, value }] }]
// The Analytics module combines the sections of the modules a user can use.

/** Month keys from `from` to `to` inclusive. */
export function monthList(from, to) {
  const out = []; const [y0, m0] = from.slice(0, 7).split('-').map(Number); const end = to.slice(0, 7);
  for (let i = 0; i < 120; i++) { const d = new Date(Date.UTC(y0, m0 - 1 + i, 1)); const k = d.toISOString().slice(0, 7); if (k > end) break; out.push(k); }
  return out;
}

/** Spread query rows ({ m: 'YYYY-MM', ...values }) over every month, zero-filled. */
export function byMonth(months, rows, keys) {
  const map = new Map(rows.map((r) => [r.m, r]));
  return months.map((m) => Object.fromEntries([['label', m], ...keys.map((k) => [k, Math.round(Number(map.get(m)?.[k] || 0) * 100) / 100])]));
}

export const num = (v) => Math.round(Number(v || 0) * 100) / 100;
