// Documents analytics contract: documents added, approvals and approval lead time.
import { pool } from '../../../platform/lib/db.mjs';
import { byMonth, num } from '../../../platform/lib/analytics.mjs';

export async function analytics(s, r) {
  const org = s.organization.id;
  const [added, decided, lead, byType] = await Promise.all([
    pool.query(`SELECT to_char(created_at, 'YYYY-MM') AS m, count(*) AS added FROM documents.documents WHERE organization_id = $1 AND created_at::date BETWEEN $2 AND $3 GROUP BY 1`, [org, r.from, r.to]),
    pool.query(`SELECT to_char(completed_at, 'YYYY-MM') AS m, count(*) FILTER (WHERE status = 'approved') AS approved, count(*) FILTER (WHERE status = 'rejected') AS rejected
                  FROM documents.approvals WHERE organization_id = $1 AND completed_at::date BETWEEN $2 AND $3 GROUP BY 1`, [org, r.from, r.to]),
    pool.query(`SELECT avg(EXTRACT(EPOCH FROM (completed_at - requested_at)) / 3600) AS hours, count(*) AS n FROM documents.approvals WHERE organization_id = $1 AND status = 'approved' AND completed_at::date BETWEEN $2 AND $3`, [org, r.from, r.to]),
    pool.query(`SELECT doc_type AS label, count(*) AS value FROM documents.documents WHERE organization_id = $1 AND status <> 'archived' GROUP BY 1 ORDER BY 2 DESC`, [org]),
  ]);
  const LABELS = { contract: 'Kontrak / perjanjian', policy: 'Kebijakan', sop: 'SOP / prosedur', letter: 'Surat', certificate: 'Sertifikat / izin', report: 'Laporan', form: 'Formulir', other: 'Lainnya' };
  const addRows = byMonth(r.months, added.rows, ['added']);
  const decRows = byMonth(r.months, decided.rows, ['approved', 'rejected']);
  const sum = (rows, k) => num(rows.reduce((t, x) => t + x[k], 0));
  return {
    section: 'Dokumen', order: 85,
    kpis: [
      { key: 'added', label: 'Dokumen baru', value: sum(addRows, 'added'), format: 'number' },
      { key: 'approved', label: 'Disetujui', value: sum(decRows, 'approved'), format: 'number', hint: `${sum(decRows, 'rejected')} ditolak` },
      { key: 'lead', label: 'Rata-rata waktu persetujuan (jam)', value: num(lead.rows[0].hours), format: 'number', hint: `${lead.rows[0].n} pengajuan` },
    ],
    charts: [{ key: 'approvals', title: 'Hasil persetujuan per bulan', format: 'number', kind: 'column', series: [{ key: 'approved', label: 'Disetujui' }, { key: 'rejected', label: 'Ditolak' }], rows: decRows }],
    tops: [{ key: 'types', title: 'Dokumen aktif per jenis', format: 'number', rows: byType.rows.map((x) => ({ label: LABELS[x.label] || x.label, value: Number(x.value) })) }],
  };
}
