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
        await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS can_self_approve_visits INTEGER NOT NULL DEFAULT 0');
        await pool.query(`
          CREATE TABLE IF NOT EXISTS native_device_sessions (
            id BIGSERIAL PRIMARY KEY,
            user_id BIGINT NOT NULL REFERENCES users(id),
            device_id TEXT NOT NULL,
            refresh_token_hash TEXT NOT NULL UNIQUE,
            expires_at TIMESTAMPTZ NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            revoked_at TIMESTAMPTZ,
            revocation_reason TEXT
          )
        `);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS user_notifications (
            id BIGSERIAL PRIMARY KEY,
            user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            event_id BIGINT,
            event_type TEXT NOT NULL,
            message TEXT NOT NULL,
            href TEXT NOT NULL,
            occurred_at TIMESTAMPTZ NOT NULL,
            read_at TIMESTAMPTZ,
            dismissed_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE(user_id, event_id)
          )
        `);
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
