#!/usr/bin/env node
/**
 * MADAR V2 — execute `server/database/schema.postgres.sql` against a real
 * PostgreSQL engine (PGlite: PostgreSQL compiled to WASM) and assert that the
 * relational behavior matches the SQLite schema.
 *
 * Usage (from madar-v2/):
 *   node scripts/verify-postgres-schema.mjs [path/to/schema.postgres.sql]
 *
 * Exits non-zero on the first failed assertion. No network, no Neon project,
 * and no SQLite connection are required.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const schemaPath = process.argv[2]
  ? resolve(process.argv[2])
  : join(__dirname, '..', 'server', 'database', 'schema.postgres.sql');

let passed = 0;
function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  passed += 1;
}

async function expectFailure(database, sql, expectedPattern, message) {
  try {
    await database.exec(sql);
  } catch (error) {
    assert(expectedPattern.test(error.message), `${message} (got: ${error.message})`);
    return;
  }
  throw new Error(`ASSERTION FAILED: ${message} (statement unexpectedly succeeded)`);
}

async function main() {
  const { PGlite } = await import('@electric-sql/pglite');
  const schema = readFileSync(schemaPath, 'utf8');
  const database = new PGlite();

  try {
    await database.exec(schema);
    // Re-running the baseline on an initialized database must be a no-op.
    await database.exec(schema);

    const counts = await database.query(`
      SELECT
        (SELECT count(*) FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE')::int AS tables,
        (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public')::int AS indexes,
        (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal)::int AS triggers,
        (SELECT count(*) FROM information_schema.views WHERE table_schema = 'public')::int AS views
    `);
    const { tables, indexes, triggers, views } = counts.rows[0];
    console.log(`[verify] tables=${tables} indexes=${indexes} triggers=${triggers} views=${views}`);
    assert(tables === 121, `expected 121 tables, found ${tables}`);
    assert(indexes >= 204, `expected at least 204 indexes (138 SQLite + unique groups), found ${indexes}`);
    assert(triggers === 23, `expected 23 triggers, found ${triggers}`);
    assert(views === 1, `expected 1 view, found ${views}`);

    // Identity columns accept explicit IDs (needed for the SQLite import).
    await database.exec(`
      INSERT INTO users (id, username, password_hash, full_name, role)
      VALUES (10, 'Admin', 'hash', 'Administrator', 'admin');
      INSERT INTO users (username, password_hash, full_name, role)
      VALUES ('rep1', 'hash', 'Representative', 'rep');
    `);
    const ids = await database.query('SELECT id, username FROM users ORDER BY id');
    const idValues = ids.rows.map((row) => Number(row.id));
    assert(idValues.includes(10), 'explicit BIGINT identity id is preserved');
    assert(idValues.includes(1), 'identity generates ids for rows inserted without one');

    // Case-insensitive uniqueness from `COLLATE NOCASE`.
    await expectFailure(
      database,
      "INSERT INTO users (username, password_hash, full_name, role) VALUES ('admin', 'hash', 'Duplicate', 'admin')",
      /duplicate key|unique/i,
      'users.username remains case-insensitively unique',
    );

    await database.exec(`
      INSERT INTO machines (code, name_ar, area) VALUES ('M-100', 'ماكينة', 'Cairo');
    `);
    await expectFailure(
      database,
      "INSERT INTO machines (code, name_ar, area) VALUES ('m-100', 'أخرى', 'Cairo')",
      /duplicate key|unique/i,
      'machines.code remains case-insensitively unique',
    );

    // Outbox trigger fires on machine changes and carries rep recipients as JSON.
    const outbox = await database.query(
      "SELECT event_type, payload_json FROM operations_event_outbox WHERE publication_key = 'maintenance.reconcile'",
    );
    assert(outbox.rows.length === 1, 'machine insert emitted a maintenance.reconcile outbox row');
    const payload = JSON.parse(outbox.rows[0].payload_json);
    assert(Array.isArray(payload.recipientUserIds), 'outbox payload contains a recipientUserIds array');
    assert(payload.recipientUserIds.length === 1, 'outbox payload only targets active reps');

    // Main-warehouse stock must stay whole.
    await expectFailure(
      database,
      "INSERT INTO materials (code, name, unit, stock) VALUES ('MAT-1', 'Material', 'sheet', 1.5)",
      /whole units/i,
      'fractional main-warehouse stock is rejected',
    );
    await database.exec("INSERT INTO materials (code, name, unit, stock) VALUES ('MAT-1', 'Material', 'sheet', 2)");

    // Journal headers must balance.
    await expectFailure(
      database,
      `INSERT INTO journal_entries (source_type, source_id, source_key, entry_date, total_debit_cents, total_credit_cents)
       VALUES ('manual', '1', 'key-1', '2026-12-10', 100, 90)`,
      /not balanced/i,
      'unbalanced journal header is rejected',
    );
    await database.exec(
      `INSERT INTO journal_entries (source_type, source_id, source_key, entry_date, total_debit_cents, total_credit_cents)
       VALUES ('manual', '1', 'key-1', '2026-12-10', 100, 100)`,
    );

    const account = await database.query(
      "INSERT INTO accounts (code, name, account_type) VALUES ('1000', 'Cash', 'asset') RETURNING id",
    );
    const accountId = account.rows[0].id;
    const entry = await database.query("SELECT id FROM journal_entries WHERE source_key = 'key-1'");
    await expectFailure(
      database,
      `INSERT INTO journal_lines (journal_entry_id, line_number, account_id, debit_cents, credit_cents)
       VALUES (${entry.rows[0].id}, 1, ${accountId}, 10, 10)`,
      /violates check constraint/i,
      'journal line cannot be both debit and credit',
    );

    // Payroll disbursement must reference a real treasury entry.
    await expectFailure(
      database,
      `INSERT INTO payroll_runs (month_year, disbursed_treasury_entry_id)
       VALUES ('2026-12', 9999)`,
      /existing treasury entry/i,
      'payroll run rejects a missing treasury entry',
    );

    // Salary advances can only be settled through a payroll line.
    await database.exec(`
      INSERT INTO employees (id, name, department) VALUES (50, 'Technician', 'Maintenance');
      INSERT INTO treasury_entries (id, kind, category, amount_cents, reference)
      VALUES (70, 'expense', 'salary_advance', 5000, 'Advance');
      INSERT INTO employee_salary_advances (id, employee_id, month_year, amount_cents, treasury_entry_id)
      VALUES (80, 50, '2026-12', 5000, 70);
    `);
    await expectFailure(
      database,
      "UPDATE employee_salary_advances SET settled_at = NOW() WHERE id = 80",
      /approved payroll line/i,
      'advance settlement requires a payroll line',
    );

    // The tracking view resolves over both breadcrumb sources.
    const breadcrumbs = await database.query('SELECT count(*)::int AS count FROM rep_tracking_breadcrumbs');
    assert(breadcrumbs.rows[0].count === 0, 'rep_tracking_breadcrumbs view is queryable');

    // Foreign keys are enforced (SQLite tests historically used PRAGMA foreign_keys).
    await expectFailure(
      database,
      "INSERT INTO maintenance_cards (order_id, machine_id) VALUES (999999, (SELECT id FROM machines LIMIT 1))",
      /foreign key/i,
      'foreign keys are enforced',
    );

    // Deferrable FKs let the one-time import insert in any order.
    await database.exec('BEGIN; SET CONSTRAINTS ALL DEFERRED;');
    await database.exec(
      'INSERT INTO maintenance_cards (order_id, machine_id) VALUES (999, (SELECT id FROM machines LIMIT 1))',
    );
    await database.exec("INSERT INTO clients (id, code, name) VALUES (500, 'C-500', 'Client')");
    await database.exec(
      "INSERT INTO maintenance_orders (id, order_code, client_id) VALUES (999, 'ORD-999', 500)",
    );
    await database.exec('COMMIT;');
    const deferred = await database.query(
      'SELECT count(*)::int AS count FROM maintenance_cards WHERE order_id = 999',
    );
    assert(deferred.rows[0].count === 1, 'deferred foreign keys allow out-of-order imports');

    // Soft-delete column semantics survive the translation.
    const deletedAt = await database.query(
      "SELECT data_type FROM information_schema.columns WHERE table_name = 'clients' AND column_name = 'deleted_at'",
    );
    assert(deletedAt.rows[0].data_type === 'timestamp with time zone', 'deleted_at is TIMESTAMPTZ');

    console.log(`[verify] all ${passed} assertions passed`);
  } finally {
    await database.close();
  }
}

main().catch((error) => {
  console.error('[verify] failed:', error.message);
  process.exitCode = 1;
});
