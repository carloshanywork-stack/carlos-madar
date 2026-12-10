import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getPgPool, closePgPool } from '../server/database/neon-connection.js';

/**
 * One-time SQLite -> Neon PostgreSQL data migration.
 *
 * Run this ON THE UBUNTU SERVER (where the live SQLite DB exists):
 *
 *   MADAR_PG_DRIVER=pg DATABASE_URL="postgresql://..." \
 *     node scripts/migrate-sqlite-to-neon.js ./data/madar-v2.sqlite
 *
 * Properties:
 *  - Applies the full generated PostgreSQL schema first (idempotent).
 *  - Copies every user table, not a hard-coded subset.
 *  - All foreign keys are DEFERRABLE, so table order does not matter and the
 *    whole copy runs in one transaction.
 *  - User triggers are disabled for the copy so migrating maintenance data does
 *    not emit thousands of `maintenance.reconcile` outbox events.
 *  - Identity sequences are advanced past the imported ids.
 *  - `ON CONFLICT DO NOTHING` makes a failed run safely resumable.
 *
 * Flags:
 *   --dry-run   Report row counts without writing anything.
 */

const BATCH_PARAMETER_LIMIT = 30000;

function quoteIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

async function listSqliteTables(sqlite) {
  return sqlite.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((row) => row.name);
}

async function listPgColumns(client, table) {
  const result = await client.query(
    `SELECT column_name, data_type
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  return new Map(result.rows.map((row) => [row.column_name, row.data_type]));
}

function normalizeValue(value, dataType) {
  if (value === '' && ['bigint', 'integer', 'smallint', 'numeric', 'double precision', 'real', 'timestamp with time zone'].includes(dataType)) {
    return null;
  }
  return value;
}

async function migrateTable(client, sqlite, table, dryRun) {
  const exists = sqlite.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table);
  if (!exists) {
    console.log(`[migrate] ${table}: not present in SQLite (skipped)`);
    return { rows: 0, missing: true };
  }

  const rows = sqlite.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).all();
  if (rows.length === 0) {
    console.log(`[migrate] ${table}: 0 rows`);
    return { rows: 0 };
  }
  if (dryRun) {
    console.log(`[migrate] ${table}: ${rows.length} rows (dry run)`);
    return { rows: rows.length };
  }

  const columnTypes = await listPgColumns(client, table);
  if (columnTypes.size === 0) {
    throw new Error(`PostgreSQL table "${table}" does not exist after schema setup.`);
  }

  const columns = Object.keys(rows[0]);
  const unknownColumns = columns.filter((column) => !columnTypes.has(column));
  if (unknownColumns.length) {
    throw new Error(`SQLite table "${table}" has columns missing in PostgreSQL: ${unknownColumns.join(', ')}`);
  }

  const columnList = columns.map(quoteIdentifier).join(', ');
  const batchSize = Math.max(1, Math.min(500, Math.floor(BATCH_PARAMETER_LIMIT / columns.length)));

  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    const placeholders = [];
    const values = [];
    let parameter = 1;
    for (const row of batch) {
      const rowPlaceholders = [];
      for (const column of columns) {
        rowPlaceholders.push(`$${parameter}`);
        values.push(normalizeValue(row[column], columnTypes.get(column)));
        parameter += 1;
      }
      placeholders.push(`(${rowPlaceholders.join(', ')})`);
    }

    const sql = `INSERT INTO ${quoteIdentifier(table)} (${columnList})
      VALUES ${placeholders.join(', ')}
      ON CONFLICT DO NOTHING`;
    try {
      await client.query(sql, values);
    } catch (error) {
      error.message = `${table} rows ${offset + 1}-${offset + batch.length}: ${error.message}`;
      throw error;
    }
  }

  console.log(`[migrate] ${table}: ${rows.length} rows migrated`);
  return { rows: rows.length };
}

async function resetSequences(client) {
  const identityColumns = await client.query(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND is_identity = 'YES'
     ORDER BY table_name, column_name`,
  );
  for (const { table_name: table, column_name: column } of identityColumns.rows) {
    const result = await client.query(
      `SELECT setval(
         pg_get_serial_sequence($1, $2),
         COALESCE((SELECT MAX(${quoteIdentifier(column)}) FROM ${quoteIdentifier(table)}), 1),
         EXISTS (SELECT 1 FROM ${quoteIdentifier(table)})
       ) AS value`,
      [table, column],
    );
    console.log(`[migrate] sequence ${table}.${column} -> ${result.rows[0]?.value}`);
  }
}

async function run() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const sqlitePath = resolve(
    args.find((argument) => !argument.startsWith('--'))
      || process.env.MADAR_V2_DATABASE_PATH
      || './data/madar-v2.sqlite',
  );

  let Database;
  try {
    ({ default: Database } = await import('better-sqlite3'));
  } catch {
    throw new Error(
      'better-sqlite3 is required to run this migration. Run it on the Ubuntu server where SQLite is installed.',
    );
  }

  const sqlite = new Database(sqlitePath, { readonly: true });
  const pgPool = getPgPool();
  const client = await pgPool.connect();

  try {
    console.log(`[migrate] Source: ${sqlitePath}`);
    console.log(`[migrate] Target: ${process.env.DATABASE_URL?.replace(/:[^:@/]+@/, ':****@') ?? '(missing DATABASE_URL)'}`);
    console.log(`[migrate] Mode: ${dryRun ? 'dry run' : 'copy'}`);

    const schemaSql = readFileSync(resolve('./server/database/schema.postgres.sql'), 'utf8');
    console.log('[migrate] Ensuring the PostgreSQL schema exists...');
    await client.query(schemaSql);

    const tables = await listSqliteTables(sqlite);
    console.log(`[migrate] SQLite tables: ${tables.length}`);

    if (dryRun) {
      let total = 0;
      for (const table of tables) total += (await migrateTable(client, sqlite, table, true)).rows;
      console.log(`[migrate] Dry run complete: ${total} rows across ${tables.length} tables.`);
      return;
    }

    await client.query('BEGIN');
    try {
      await client.query('SET CONSTRAINTS ALL DEFERRED');
      for (const table of tables) {
        await client.query(`ALTER TABLE ${quoteIdentifier(table)} DISABLE TRIGGER USER`);
      }

      let total = 0;
      for (const table of tables) {
        const result = await migrateTable(client, sqlite, table, false);
        total += result.rows;
      }

      for (const table of tables) {
        await client.query(`ALTER TABLE ${quoteIdentifier(table)} ENABLE TRIGGER USER`);
      }

      await resetSequences(client);
      await client.query('COMMIT');
      console.log(`[migrate] Complete: ${total} rows across ${tables.length} tables.`);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  } finally {
    client.release();
    sqlite.close();
    await closePgPool();
  }
}

run().catch((error) => {
  console.error('[migrate] Error:', error.message);
  process.exitCode = 1;
});
