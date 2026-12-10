import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPgPool } from './neon-connection.js';
import { POSTGRES_SCHEMA_VERSION } from './postgres-schema.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let initPromise = null;

export function isNeonEnabled() {
  return Boolean(process.env.DATABASE_URL?.trim());
}

/**
 * Idempotently ensure the PostgreSQL schema exists on Neon.
 *
 * `schema.postgres.sql` is generated from the SQLite schema (121 tables, all
 * indexes, foreign keys, triggers, and views) and records
 * POSTGRES_SCHEMA_VERSION in `schema_migrations` when it completes. Runs once
 * per process/cold start when `DATABASE_URL` is configured.
 */
export async function ensureNeonSchema() {
  if (!isNeonEnabled()) return false;
  if (!initPromise) {
    initPromise = (async () => {
      const pool = getPgPool();
      const migrations = await pool.query(
        "SELECT to_regclass('public.schema_migrations') AS table_name",
      );
      if (migrations.rows[0]?.table_name) {
        const applied = await pool.query(
          'SELECT 1 FROM schema_migrations WHERE version = $1',
          [POSTGRES_SCHEMA_VERSION],
        );
        if (applied.rowCount > 0) return false;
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
