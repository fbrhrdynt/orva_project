#!/usr/bin/env node
// Applies ORVA database migrations in the order listed in migrations.json and
// records each one in core.schema_migrations with its checksum.
//
//   node apps/platform/migrate.mjs            apply pending migrations
//   node apps/platform/migrate.mjs --status   list applied / pending
//
// Migrations 001–009 were applied by earlier deploy scripts before this runner
// existed. On first run they are recorded as a baseline when their tables are
// already present, instead of being executed again.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, closePool } from './lib/db.mjs';

const appsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(path.join(appsDir, 'platform/migrations.json'), 'utf8')).migrations;
const LEGACY_BASELINE = manifest.filter((m) => /mod-crm\/migrations\/00\d_/.test(m));

const checksum = (sql) => createHash('sha256').update(sql).digest('hex');

async function main() {
  const statusOnly = process.argv.includes('--status');
  await pool.query(`CREATE SCHEMA IF NOT EXISTS core`);
  await pool.query(`CREATE TABLE IF NOT EXISTS core.schema_migrations (
    migration varchar(255) PRIMARY KEY,
    checksum char(64) NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(),
    baseline boolean NOT NULL DEFAULT false)`);

  const applied = new Map((await pool.query('SELECT migration, checksum FROM core.schema_migrations')).rows.map((r) => [r.migration, r.checksum]));

  if (!applied.size && !statusOnly) {
    const legacy = await pool.query(`SELECT to_regclass('core.smtp_servers') IS NOT NULL AS present`);
    if (legacy.rows[0].present) {
      for (const m of LEGACY_BASELINE) {
        const sql = readFileSync(path.join(appsDir, m), 'utf8');
        await pool.query('INSERT INTO core.schema_migrations(migration, checksum, baseline) VALUES ($1, $2, true)', [m, checksum(sql)]);
        applied.set(m, checksum(sql));
        console.log(`baseline  ${m}`);
      }
    }
  }

  let pending = 0;
  for (const m of manifest) {
    const sql = readFileSync(path.join(appsDir, m), 'utf8');
    const sum = checksum(sql);
    if (applied.has(m)) {
      if (applied.get(m) !== sum) console.warn(`WARNING   ${m} changed after it was applied (checksum mismatch)`);
      if (statusOnly) console.log(`applied   ${m}`);
      continue;
    }
    pending++;
    if (statusOnly) { console.log(`pending   ${m}`); continue; }
    const client = await pool.connect();
    try {
      // Each migration file manages its own BEGIN/COMMIT.
      await client.query(sql);
      await client.query('INSERT INTO core.schema_migrations(migration, checksum) VALUES ($1, $2)', [m, sum]);
      console.log(`applied   ${m}`);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`FAILED    ${m}: ${error.message}`);
      process.exitCode = 1;
      return;
    } finally {
      client.release();
    }
  }
  if (!pending) console.log('Database is up to date.');
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => closePool());
