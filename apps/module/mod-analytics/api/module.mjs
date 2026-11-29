// ORVA Analytics: cross-module executive dashboard. It owns no data; it asks
// every implemented module the user can read for its analytics contract
// (see platform/lib/analytics.mjs) and combines the sections.
import { createRouter, dispatch, fail } from '../../../platform/lib/http.mjs';
import { requirePermission, can, hasModule } from '../../../platform/lib/session.mjs';
import { audit } from '../../../platform/lib/audit.mjs';
import { baseCurrency } from '../../../platform/lib/settings.mjs';
import { monthList } from '../../../platform/lib/analytics.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';

export const key = 'analytics';
const M = key;
const iso = (d) => d.toISOString().slice(0, 10);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Resolve a period: 12m (default), ytd, last_year, or custom from/to (max 36 months). */
export function resolveRange(url, now = new Date()) {
  const period = url.searchParams.get('period') || '12m';
  const t = todayIso(now); const y = Number(t.slice(0, 4)); const m = Number(t.slice(5, 7)) - 1;
  let from; let to = t;
  if (period === 'ytd') from = `${y}-01-01`;
  else if (period === 'last_year') { from = `${y - 1}-01-01`; to = `${y - 1}-12-31`; }
  else if (period === 'custom') {
    from = url.searchParams.get('from'); to = url.searchParams.get('to');
    if (!DATE.test(from || '') || !DATE.test(to || '')) fail(422, 'Tanggal periode tidak valid.');
    if (from > to) fail(422, 'Tanggal awal setelah tanggal akhir.');
  } else from = iso(new Date(Date.UTC(y, m - 11, 1)));
  const months = monthList(from, to);
  if (months.length > 36) fail(422, 'Periode maksimal 36 bulan.');
  return { period, from, to, months };
}

async function sections(s, range) {
  // Loaded lazily: the module registry itself imports this module.
  const { implementedModules } = await import('../../../platform/modules.mjs');
  const mods = implementedModules.filter((m) => m.key !== M && typeof m.analytics === 'function' && hasModule(s, m.key) && can(s, m.key, 'read'));
  const results = await Promise.all(mods.map(async (m) => {
    try { return { module_key: m.key, module_name: m.manifest.name, route: m.manifest.route, ...(await m.analytics(s, range)) }; }
    catch (e) { console.error(`Analytics ${m.key}:`, e.message); return { module_key: m.key, module_name: m.manifest.name, section: m.manifest.name, order: 999, error: 'Data modul ini tidak dapat dimuat.', kpis: [], charts: [], tops: [] }; }
  }));
  return results.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}

async function dashboard(req, url) {
  const s = await requirePermission(req, M, 'read');
  const range = resolveRange(url);
  const list = await sections(s, range);
  const exec = list.flatMap((x) => x.kpis.filter((k) => k.exec).map((k) => ({ ...k, module_key: x.module_key, section: x.section })));
  return { data: { range, currency: await baseCurrency(s.organization.id), executive: exec, sections: list } };
}

function csvCell(v) { if (v === null || v === undefined) return ''; let x = String(v); if (/^[=+\-@\t\r]/.test(x) && !/^-?\d/.test(x)) x = `'${x}`; return /[",\n\r]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; }
async function exportCsv(req, url, params, res) {
  const s = await requirePermission(req, M, 'export');
  const range = resolveRange(url);
  const list = await sections(s, range);
  const lines = [['bagian', 'jenis', 'judul', 'periode/label', 'seri', 'nilai'].join(',')];
  for (const sec of list) {
    for (const k of sec.kpis) lines.push([sec.section, 'kpi', k.label, `${range.from} s.d. ${range.to}`, '', k.value].map(csvCell).join(','));
    for (const c of sec.charts) for (const r of c.rows) for (const ser of c.series) lines.push([sec.section, 'grafik', c.title, r.label, ser.label, r[ser.key]].map(csvCell).join(','));
    for (const t of sec.tops) for (const r of t.rows) lines.push([sec.section, 'peringkat', t.title, r.label, '', r.value].map(csvCell).join(','));
  }
  await audit(null, s, { action: 'EXPORT', resourceType: 'analytics.dashboard', summary: `Exported analytics ${range.from}..${range.to}`, moduleKey: M });
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `attachment; filename="orva-analytics-${range.from}-${range.to}.csv"` });
  res.end('﻿' + lines.join('\r\n'));
}

const match = createRouter('/api/analytics', [
  ['GET', '/health', async () => ({ status: 'ok', module: 'analytics' })],
  ['GET', '/dashboard', dashboard],
  ['GET', '/export', exportCsv],
]);

export function handleApi(req, res, pathname) {
  if (!pathname.startsWith('/api/analytics/')) return false;
  return dispatch(match, req, res, pathname, 'Analytics');
}
