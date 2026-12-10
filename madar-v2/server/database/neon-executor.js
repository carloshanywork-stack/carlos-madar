import { execute, pgTransaction, query, queryOne } from './neon-connection.js';

/**
 * Small executor contract shared by every Neon service module.
 *
 * An executor exposes:
 *   query(sql, params)  -> rows[]
 *   queryOne(sql, params) -> row | null
 *   execute(sql, params)  -> { rowCount, rows }
 *
 * Services receive one as their last argument so a whole business operation can
 * run inside a single transaction and the exact same SQL can be exercised
 * against PGlite in `scripts/verify-neon-modules.mjs`.
 */
export const pgExecutor = Object.freeze({
  query,
  queryOne,
  execute,
  transaction: pgTransaction,
});

/**
 * Run `callback` atomically. The callback receives the same executor it was
 * given, so nested helpers joined to the same transaction keep using it.
 */
export async function withTransaction(executor, callback) {
  if (typeof callback !== 'function') {
    throw new TypeError('withTransaction() requires a callback.');
  }
  // Nested calls join the surrounding transaction: committing here would end
  // the caller's transaction early and lose its atomicity.
  if (executor.inTransaction) return callback(executor);
  if (typeof executor.transaction === 'function') {
    return executor.transaction(callback);
  }
  await executor.execute('BEGIN');
  try {
    const result = await callback(executor);
    await executor.execute('COMMIT');
    return result;
  } catch (error) {
    await executor.execute('ROLLBACK').catch(() => {});
    throw error;
  }
}

/** Normalize a timestamp column for JSON responses (Date -> ISO string). */
export function toIsoString(value) {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}
