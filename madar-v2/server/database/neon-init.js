import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPgPool } from './neon-connection.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let initPromise = null;

export function isNeonEnabled() {
  return Boolean(process.env.DATABASE_URL?.trim());
}

/**
 * Idempotently ensure the PostgreSQL schema exists on Neon.
 * Runs once per process/cold-start when `DATABASE_URL` is configured.
 */
export async function ensureNeonSchema() {
  if (!isNeonEnabled()) return false;
  if (!initPromise) {
    initPromise = (async () => {
      const pool = getPgPool();
      const check = await pool.query(
        "SELECT to_regclass('public.users') AS users_table",
      );
      if (check.rows[0]?.users_table) {
        await pool.query('ALTER TABLE employees ADD COLUMN IF NOT EXISTS department_label TEXT');
        return true;
      }
      const schemaSql = readFileSync(join(__dirname, 'schema.postgres.sql'), 'utf8');
      await pool.query(schemaSql);
      return true;
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}
