import { Pool, neonConfig } from '@neondatabase/serverless';
import pg from 'pg';

/**
 * Neon PostgreSQL connection adapter for MADAR V2.
 *
 * Uses `@neondatabase/serverless` Pool in serverless/edge environments (Vercel)
 * and standard `pg.Pool` when `MADAR_PG_DRIVER=pg` or running long-lived Node scripts.
 *
 * All queries are asynchronous (`async/await`) and use `$1, $2, ...` placeholders.
 */

let pool = null;

function resolveDriver() {
  if (process.env.MADAR_PG_DRIVER === 'pg') return 'pg';
  return 'neon';
}

export function getPgPool() {
  if (pool) return pool;

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      'DATABASE_URL is not set. Configure your Neon PostgreSQL connection string in .env or Vercel Environment Variables.',
    );
  }

  if (resolveDriver() === 'pg') {
    pool = new pg.Pool({
      connectionString,
      ssl: connectionString.includes('sslmode=require') ? { rejectUnauthorized: false } : undefined,
      max: 10,
    });
  } else {
    neonConfig.fetchConnectionCache = true;
    pool = new Pool({ connectionString });
  }

  return pool;
}

/**
 * Execute a SQL query and return all matching rows.
 * @param {string} sql
 * @param {unknown[]} [params=[]]
 */
export async function query(sql, params = []) {
  const result = await getPgPool().query(sql, params);
  return result.rows;
}

/**
 * Execute a SQL query and return the first row or null.
 * @param {string} sql
 * @param {unknown[]} [params=[]]
 */
export async function queryOne(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] ?? null;
}

/**
 * Execute an INSERT/UPDATE/DELETE statement and return rowCount + rows (if RETURNING).
 * @param {string} sql
 * @param {unknown[]} [params=[]]
 */
export async function execute(sql, params = []) {
  const result = await getPgPool().query(sql, params);
  return { rowCount: result.rowCount ?? 0, rows: result.rows };
}

/**
 * Run an asynchronous callback inside a PostgreSQL transaction.
 * The callback receives `{ query, queryOne, execute }` bound to the transaction client.
 * @template T
 * @param {(tx: { query: Function, queryOne: Function, execute: Function }) => Promise<T>} callback
 * @returns {Promise<T>}
 */
export async function pgTransaction(callback) {
  if (typeof callback !== 'function') {
    throw new TypeError('pgTransaction() requires an async callback.');
  }

  const client = await getPgPool().connect();
  const tx = {
    // Marks this executor as an open transaction so nested service calls join
    // it instead of opening (and committing) a new one.
    inTransaction: true,
    async query(sql, params = []) {
      const res = await client.query(sql, params);
      return res.rows;
    },
    async queryOne(sql, params = []) {
      const res = await client.query(sql, params);
      return res.rows[0] ?? null;
    },
    async execute(sql, params = []) {
      const res = await client.query(sql, params);
      return { rowCount: res.rowCount ?? 0, rows: res.rows };
    },
  };

  try {
    await client.query('BEGIN');
    const result = await callback(tx);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function closePgPool() {
  if (!pool) return;
  const active = pool;
  pool = null;
  await active.end();
}
