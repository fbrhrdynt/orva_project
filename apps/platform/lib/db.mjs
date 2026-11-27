// Shared PostgreSQL pool for the ORVA process.
// Every module receives this pool through the platform; modules never open
// connections to another module's schema on their own.
import pg from 'pg';

const { Pool, types } = pg;

// Return NUMERIC as strings (exact money) and BIGINT counts as numbers.
types.setTypeParser(20, (v) => Number(v));
// DATE columns are returned as plain 'YYYY-MM-DD' strings to avoid timezone shifts.
types.setTypeParser(1082, (v) => v);

function password() {
  if (process.env.PGPASSWORD_B64) return Buffer.from(process.env.PGPASSWORD_B64, 'base64').toString('utf8');
  return process.env.PGPASSWORD;
}

export const pool = new Pool({
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE || 'orva',
  user: process.env.PGUSER || 'orva_app',
  password: password(),
  max: Number(process.env.PGPOOL_MAX || 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  application_name: 'orva',
});

pool.on('error', (error) => console.error('ORVA database pool error:', error.message));

/** Run `fn(client)` inside a transaction. Rolls back on any error. */
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function closePool() {
  await pool.end();
}
