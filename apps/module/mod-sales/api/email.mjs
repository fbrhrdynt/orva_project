// Sales documents by email: quotations, sales orders and invoices are sent
// to the customer as an HTML email (letterhead, lines, totals, terms, bank
// accounts) through the organization's SMTP servers (platform outbox).
// Sending a quotation by email also marks it as sent.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { todayIso } from '../../../platform/lib/dates.mjs';
import { fail, readJson, requireUuid, text } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { publish } from '../../../platform/lib/audit.mjs';
import { enqueueEmail, emailConfigured, isEmail } from '../../../platform/lib/mailer.mjs';
import { MODULE, getLines, logDocEvent } from './common.mjs';

const KINDS = {
  quotations: { table: 'quotations', lines: 'quotation_lines', doc: 'quotation', title: 'Penawaran Harga', ref: 'sales.quotation' },
  orders: { table: 'orders', lines: 'order_lines', doc: 'order', title: 'Konfirmasi Pesanan', ref: 'sales.order' },
  invoices: { table: 'invoices', lines: 'invoice_lines', doc: 'invoice', title: 'Invoice', ref: 'sales.invoice' },
};
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (v, c) => { const n = Number(v) || 0; try { return n.toLocaleString('id-ID', { style: 'currency', currency: c, minimumFractionDigits: c === 'IDR' ? 0 : 2, maximumFractionDigits: c === 'IDR' ? 0 : 2 }); } catch { return `${c} ${n.toFixed(2)}`; } };
const date = (d) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString('id-ID', { day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '—');
const qty = (v) => Number(v).toLocaleString('id-ID', { maximumFractionDigits: 4 });

async function load(db, s, kind, id) {
  const k = KINDS[kind] || fail(404, 'Dokumen tidak dikenal.');
  const doc = (await db.query(`SELECT * FROM sales.${k.table} WHERE id = $1 AND organization_id = $2 ${db === pool ? '' : 'FOR UPDATE'}`, [requireUuid(id, 'Dokumen'), s.organization.id])).rows[0];
  if (!doc) fail(404, 'Dokumen tidak ditemukan.');
  return { k, doc, lines: await getLines(db, k.lines, id) };
}

function titleOf(k, doc) {
  if (k.doc === 'invoice' && doc.move_type === 'credit_note') return 'Credit Note';
  return k.title;
}

function renderHtml(org, k, doc, lines, message) {
  const p = org.profile || {}; const c = doc.currency;
  const title = titleOf(k, doc);
  const meta = k.doc === 'quotation' ? [['Tanggal', date(doc.quotation_date)], ['Berlaku s.d.', date(doc.valid_until)]]
    : k.doc === 'order' ? [['Tanggal', date(doc.order_date)], ['Rencana kirim', date(doc.commitment_date)]]
      : [['Tanggal', date(doc.invoice_date)], ['Jatuh tempo', date(doc.due_date)]];
  const th = 'padding:8px 10px;border-bottom:2px solid #1A2334;text-align:left;font-size:12px;text-transform:uppercase;color:#5b6475';
  const td = 'padding:8px 10px;border-bottom:1px solid #e6e9f0;vertical-align:top';
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1A2334;line-height:1.5;max-width:720px">
  <div style="white-space:pre-wrap;margin-bottom:22px">${esc(message)}</div>
  <table style="width:100%;border-collapse:collapse;margin-bottom:14px"><tr><td style="vertical-align:top"><div style="font-size:18px;font-weight:700">${esc(p.legal_name || org.name)}</div>
    <div style="color:#5b6475;font-size:12px;white-space:pre-wrap">${esc([[p.address, [p.city, p.postal_code].filter(Boolean).join(' ')].filter(Boolean).join(', '), [p.phone, p.email, p.website].filter(Boolean).join(' · '), p.tax_id ? `NPWP ${p.tax_id}` : ''].filter(Boolean).join('\n'))}</div></td>
    <td style="text-align:right;vertical-align:top"><div style="font-size:20px;font-weight:800;color:#4263D6">${esc(title.toUpperCase())}</div><div style="font-weight:700">${esc(doc.number || 'DRAFT')}</div>
    ${meta.map(([a, b]) => `<div style="font-size:12px;color:#5b6475">${esc(a)}: <b style="color:#1A2334">${esc(b)}</b></div>`).join('')}</td></tr></table>
  <div style="margin-bottom:14px"><div style="font-size:12px;color:#5b6475;text-transform:uppercase">Kepada</div><b>${esc(doc.customer_name)}</b><div style="color:#5b6475;white-space:pre-wrap">${esc(doc.customer_address || '')}</div></div>
  <table style="width:100%;border-collapse:collapse"><thead><tr><th style="${th}">Deskripsi</th><th style="${th};text-align:right">Qty</th><th style="${th};text-align:right">Harga</th><th style="${th};text-align:right">Jumlah</th></tr></thead><tbody>
  ${lines.map((l) => `<tr><td style="${td}">${esc(l.description)}${Number(l.discount_percent) ? `<div style="color:#5b6475;font-size:12px">diskon ${qty(l.discount_percent)}%</div>` : ''}${l.tax_name ? `<div style="color:#5b6475;font-size:12px">${esc(l.tax_name)}</div>` : ''}</td><td style="${td};text-align:right;white-space:nowrap">${qty(l.quantity)} ${esc(l.uom_name || '')}</td><td style="${td};text-align:right;white-space:nowrap">${money(l.unit_price, c)}</td><td style="${td};text-align:right;white-space:nowrap">${money(l.amount_untaxed, c)}</td></tr>`).join('')}
  </tbody></table>
  <table style="margin:10px 0 0 auto;border-collapse:collapse;min-width:260px">
    <tr><td style="padding:4px 10px;color:#5b6475">Subtotal</td><td style="padding:4px 10px;text-align:right">${money(doc.amount_untaxed, c)}</td></tr>
    <tr><td style="padding:4px 10px;color:#5b6475">Pajak</td><td style="padding:4px 10px;text-align:right">${money(doc.amount_tax, c)}</td></tr>
    <tr><td style="padding:8px 10px;font-weight:800;border-top:2px solid #1A2334">Total</td><td style="padding:8px 10px;text-align:right;font-weight:800;border-top:2px solid #1A2334">${money(doc.amount_total, c)}</td></tr>
    ${k.doc === 'invoice' && doc.status === 'posted' && doc.move_type === 'invoice' && Number(doc.amount_residual) !== Number(doc.amount_total) ? `<tr><td style="padding:4px 10px;color:#5b6475">Sisa tagihan</td><td style="padding:4px 10px;text-align:right;font-weight:700">${money(doc.amount_residual, c)}</td></tr>` : ''}
  </table>
  ${doc.notes ? `<p style="white-space:pre-wrap;margin-top:18px"><b>Catatan:</b> ${esc(doc.notes)}</p>` : ''}
  ${doc.terms ? `<p style="white-space:pre-wrap;font-size:12px;color:#5b6475"><b>Syarat & ketentuan:</b><br>${esc(doc.terms)}</p>` : ''}
  ${k.doc === 'invoice' && p.bank_accounts ? `<p style="white-space:pre-wrap;margin-top:16px"><b>Pembayaran ke:</b><br>${esc(p.bank_accounts)}</p>` : ''}
  ${p.document_footer ? `<p style="font-size:12px;color:#8a93a6;border-top:1px solid #e6e9f0;padding-top:8px;margin-top:22px;text-align:center;white-space:pre-wrap">${esc(p.document_footer)}</p>` : ''}
</div>`;
}

function renderText(org, k, doc, lines, message) {
  const c = doc.currency;
  return [message, '', `${titleOf(k, doc)} ${doc.number || 'DRAFT'} — ${org.name}`, `Kepada: ${doc.customer_name}`, '',
    ...lines.map((l) => `- ${l.description}: ${qty(l.quantity)} ${l.uom_name || ''} x ${money(l.unit_price, c)} = ${money(l.amount_untaxed, c)}`), '',
    `Subtotal: ${money(doc.amount_untaxed, c)}`, `Pajak: ${money(doc.amount_tax, c)}`, `TOTAL: ${money(doc.amount_total, c)}`,
    ...(k.doc === 'invoice' && org.profile?.bank_accounts ? ['', `Pembayaran ke: ${org.profile.bank_accounts}`] : [])].join('\n');
}

/** Default subject/message/recipient for the email form. */
export async function emailDraft(req, url, { kind, id }) {
  const s = await requirePermission(req, MODULE, 'read');
  const { k, doc } = await load(pool, s, kind, id);
  const org = (await pool.query(`SELECT name FROM core.organizations WHERE id = $1`, [s.organization.id])).rows[0];
  const title = titleOf(k, doc);
  const { rows } = await pool.query(`SELECT id, to_emails, subject, status, last_error, sent_at, created_at FROM core.email_outbox WHERE organization_id = $1 AND reference_type = $2 AND reference_id = $3 ORDER BY created_at DESC`, [s.organization.id, k.ref, id]);
  const intro = k.doc === 'quotation' ? `Terlampir penawaran harga ${doc.number} yang berlaku sampai ${date(doc.valid_until)}.`
    : k.doc === 'order' ? `Terima kasih atas pesanan Anda. Berikut konfirmasi pesanan ${doc.number}.`
      : `Berikut ${title.toLowerCase()} ${doc.number || ''} dengan total ${money(doc.amount_total, doc.currency)}${doc.due_date ? `, jatuh tempo ${date(doc.due_date)}` : ''}.`;
  return {
    data: {
      to: doc.customer_email || '', subject: `${title} ${doc.number || 'DRAFT'} dari ${org.name}`,
      message: `Yth. ${doc.customer_name},\n\n${intro}\n\nSilakan hubungi kami bila ada pertanyaan.\n\nSalam,\n${s.user.full_name}\n${org.name}`,
      smtp_ready: await emailConfigured(s.organization.id), history: rows,
      sendable: k.doc !== 'invoice' || doc.status === 'posted',
    },
  };
}

export async function sendEmail(req, url, { kind, id }) {
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const { k, doc, lines } = await load(client, s, kind, id);
    if (k.doc === 'invoice' && doc.status !== 'posted') fail(409, 'Invoice harus diposting sebelum dikirim ke customer.');
    if (k.doc === 'quotation') {
      if (!['draft', 'approved', 'sent'].includes(doc.status)) fail(409, 'Quotation pada status ini tidak dapat dikirim.');
      if (doc.approval_required && !doc.approved_at) fail(409, 'Quotation ini memerlukan persetujuan sebelum dikirim ke customer.');
      if (doc.valid_until < todayIso()) fail(409, 'Quotation sudah kedaluwarsa. Buat revisi dengan masa berlaku baru.');
    }
    if (k.doc === 'order' && doc.status === 'cancelled') fail(409, 'Sales Order dibatalkan.');
    const to = String(b.to || '').split(/[,;\s]+/).filter(Boolean);
    const cc = String(b.cc || '').split(/[,;\s]+/).filter(Boolean);
    if (!to.length) fail(422, 'Isi alamat email customer.');
    for (const e of [...to, ...cc]) if (!isEmail(e)) fail(422, `Alamat email tidak valid: ${e}`);
    if (to.length + cc.length > 10) fail(422, 'Maksimal 10 penerima.');
    if (!(await emailConfigured(s.organization.id, client))) fail(409, 'Belum ada server SMTP aktif untuk organisasi ini (Settings Center → SMTP).');
    const subject = text(b.subject, { label: 'Subjek', max: 250, required: true });
    const message = text(b.message, { label: 'Pesan', max: 5000 });
    const org = (await client.query(`SELECT name, profile FROM core.organizations WHERE id = $1`, [s.organization.id])).rows[0];
    const emailId = await enqueueEmail(client, s, { module: MODULE, refType: k.ref, refId: id, to, cc, subject, text: renderText(org, k, doc, lines, message), html: renderHtml(org, k, doc, lines, message), replyTo: isEmail(s.user.email) ? s.user.email : undefined });
    await logDocEvent(client, s, k.doc, id, 'emailed', `Dikirim via email ke ${to.join(', ')}${cc.length ? ` (cc ${cc.join(', ')})` : ''}`);
    if (k.doc === 'quotation' && doc.status !== 'sent') {
      await client.query(`UPDATE sales.quotations SET status = 'sent', sent_at = now(), updated_by = $2, updated_at = now() WHERE id = $1`, [id, s.user.id]);
      await publish(client, s, 'sales.quotation.sent', { document_label: 'Quotation', number: doc.number, customer_id: doc.customer_id, opportunity_id: doc.opportunity_id || null, amount_total: Number(doc.amount_total), currency: doc.currency, link: `/sales/quotations/${id}`, quotation_id: id, status_label: 'dikirim via email' });
    }
    return { data: { email_id: emailId } };
  });
}
