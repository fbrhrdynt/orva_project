// Delete an organization's business data (leads, customers, documents,
// transactions, numbering, events) and keep its configuration, users, roles,
// logo and enabled modules.
//
//   node scripts/wipe-org.mjs <organization slug> --yes
//
// Take a database backup first. Configuration kept: chart of accounts and
// journals, taxes, payment terms, units, warehouses & locations, leave types,
// helpdesk categories/settings, CRM pipeline stages, lead sources, activity
// types, lost reasons and sales teams.
import { pool } from '../apps/platform/lib/db.mjs';
import { wipeOrganization } from './seed-demo.mjs';

const [slug] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!slug || !process.argv.includes('--yes')) { console.error('pakai: node scripts/wipe-org.mjs <slug organisasi> --yes'); process.exit(1); }
try {
  const org = (await pool.query(`SELECT id, name FROM core.organizations WHERE slug = $1`, [slug])).rows[0];
  if (!org) throw new Error(`Organisasi ${slug} tidak ditemukan.`);
  await wipeOrganization(org.id);
  console.log(`✓ data bisnis ${org.name} dihapus; konfigurasi, pengguna dan modul tetap.`);
} catch (e) { console.error('✗', e.message); process.exitCode = 1; } finally { await pool.end(); }
