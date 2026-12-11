// Record an email that becomes an ORVA Owner (platform owner) when its account
// is created: through Settings Center → Users, a script, or the "Aktivasi akun
// owner" page on the login screen with the activation code written here.
//
//   node scripts/owner-invite.mjs <email> --org <organization slug> --out <file>
//   node scripts/owner-invite.mjs --list
//   node scripts/owner-invite.mjs <email> --revoke
//
// The code is stored only as a scrypt hash; its plaintext goes to --out
// (created with mode 600). Running it again for an unused invite issues a new code.
import { randomBytes } from 'node:crypto';
import { writeFileSync, chmodSync } from 'node:fs';
import { pool } from '../apps/platform/lib/db.mjs';
import { hashPassword } from '../apps/platform/lib/session.mjs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const email = args.find((a, i) => !a.startsWith('--') && !['--org', '--out'].includes(args[i - 1]))?.trim().toLowerCase();

try {
  if (args.includes('--list')) {
    const { rows } = await pool.query(`SELECT i.email, o.name AS organization, i.created_at, i.used_at, i.code_hash IS NOT NULL AS has_code
                                         FROM core.owner_invites i LEFT JOIN core.organizations o ON o.id = i.organization_id ORDER BY i.created_at`);
    for (const r of rows) console.log(`${r.email}  ${r.organization || '-'}  ${r.used_at ? `dipakai ${r.used_at.toISOString()}` : r.has_code ? 'menunggu aktivasi' : 'menunggu (tanpa kode)'}`);
    if (!rows.length) console.log('Belum ada undangan owner.');
  } else if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('pakai: node scripts/owner-invite.mjs <email> --org <slug> --out <file>  |  --list  |  <email> --revoke');
  } else if (args.includes('--revoke')) {
    const r = await pool.query(`DELETE FROM core.owner_invites WHERE email = $1 AND used_at IS NULL`, [email]);
    console.log(r.rowCount ? `✓ undangan ${email} dicabut.` : `Tidak ada undangan aktif untuk ${email}.`);
  } else {
    const existing = (await pool.query(`SELECT is_platform_owner FROM core.users WHERE email = $1`, [email])).rows[0];
    if (existing) throw new Error(`${email} sudah punya akun${existing.is_platform_owner ? ' dan sudah owner' : ''}. Undangan hanya untuk akun baru.`);
    const slug = opt('--org'); const out = opt('--out');
    if (!slug || !out) throw new Error('--org <slug organisasi> dan --out <file kode> wajib diisi.');
    const org = (await pool.query(`SELECT id, name FROM core.organizations WHERE slug = $1`, [slug])).rows[0];
    if (!org) throw new Error(`Organisasi ${slug} tidak ditemukan.`);
    const code = randomBytes(15).toString('base64url');
    await pool.query(`INSERT INTO core.owner_invites(email, code_hash, organization_id, note) VALUES ($1,$2,$3,'owner-invite script')
                      ON CONFLICT (email) DO UPDATE SET code_hash = EXCLUDED.code_hash, organization_id = EXCLUDED.organization_id, created_at = now()
                      WHERE core.owner_invites.used_at IS NULL`, [email, await hashPassword(code), org.id]);
    writeFileSync(out, [
      'ORVA Owner activation',
      `Email        : ${email}`,
      `Organization : ${org.name}`,
      `Code         : ${code}`,
      'Open the ORVA login page → "Aktivasi akun owner", or create the account in Settings Center → Users',
      '(any account created for this email becomes ORVA Owner automatically).',
      '',
    ].join('\n'), { mode: 0o600 });
    chmodSync(out, 0o600);
    console.log(`✓ undangan owner ${email} (${org.name}) dicatat; kode aktivasi ditulis ke ${out}`);
  }
} catch (e) { console.error('✗', e.message); process.exitCode = 1; } finally { await pool.end(); }
