import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaPaths = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
].map((name) => resolve(root, 'db/design', name));

test('all V3 PostgreSQL design modules run only in memory and enforce declared constraints', async () => {
  const db = new PGlite();
  try {
    for (const path of schemaPaths) await db.exec(await readFile(path, 'utf8'));
    const catalog = await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public'");
    const tables = new Set(catalog.rows.map((row) => row.table_name));
    assert.equal(tables.size, 154);
    const columnCount = await db.query("SELECT COUNT(*)::int AS count FROM information_schema.columns WHERE table_schema='public'");
    const constraintCount = await db.query("SELECT COUNT(*)::int AS count FROM pg_constraint c JOIN pg_class r ON r.oid=c.conrelid JOIN pg_namespace n ON n.oid=r.relnamespace WHERE n.nspname='public'");
    const indexCount = await db.query("SELECT COUNT(*)::int AS count FROM pg_indexes WHERE schemaname='public'");
    assert.equal(columnCount.rows[0].count, 1290);
    assert.equal(constraintCount.rows[0].count, 1917);
    assert.equal(indexCount.rows[0].count, 347);
    for (const table of ['users', 'auth_login_attempts', 'devices', 'clients', 'machines', 'maintenance_cycles', 'maintenance_cards', 'visits', 'files', 'sync_operations', 'sync_pull_events', 'conflicts', 'journal_entries', 'payments', 'materials', 'offcuts', 'offcut_allocations', 'offcut_cut_confirmations', 'custody_settlements', 'custody_settlement_lines', 'workshop_material_purchases', 'workshop_material_cost_allocations', 'workshop_orders', 'gps_points', 'source_id_map', 'releases']) {
      assert.ok(tables.has(table), `missing V3 table ${table}`);
    }
    const offcutCostColumns = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='public'
      AND table_name IN ('offcuts','offcut_cut_confirmations','workshop_material_cost_allocations')
      AND column_name IN ('source_purchase_id','cost_status','cost_operation_id','status','reversal_of')`);
    const offcutCostColumnNames = new Set(offcutCostColumns.rows.map((row) => row.column_name));
    for (const column of ['source_purchase_id', 'cost_status', 'cost_operation_id', 'status', 'reversal_of']) {
      assert.ok(offcutCostColumnNames.has(column), `missing offcut cost linkage column ${column}`);
    }

    await db.exec(`
      INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ('00000000-0000-4000-8000-000000000001', 'OPS', 'Operations', NOW(), NOW());
      INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at) VALUES ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'E-001', 'Synthetic Rep', 'active', NOW(), NOW());
      INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at) VALUES ('00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002', 'rep', 'rep', 'synthetic-only', 'active', NOW(), NOW());
      INSERT INTO roles (id, code, name) VALUES ('00000000-0000-4000-8000-000000000004', 'rep', 'مندوب');
      INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, created_at) VALUES ('00000000-0000-4000-8000-000000000005', '00000000-0000-4000-8000-000000000003', 'rep-android', 'test', 'synthetic-device', 'approved', NOW());
      INSERT INTO clients (id, client_code, name, status, created_at, updated_at) VALUES ('00000000-0000-4000-8000-000000000006', 'TEST-1', 'Synthetic Client', 'active', NOW(), NOW());
      INSERT INTO areas (id, client_id, name, normalized_name, status, created_at, updated_at) VALUES ('00000000-0000-4000-8000-000000000007', '00000000-0000-4000-8000-000000000006', 'Test Area', 'test area', 'active', NOW(), NOW());
      INSERT INTO sites (id, area_id, name, latitude, longitude, created_at, updated_at) VALUES ('00000000-0000-4000-8000-000000000008', '00000000-0000-4000-8000-000000000007', 'Test Site', 30.0, 31.0, NOW(), NOW());
      INSERT INTO machines (id, client_id, site_id, code, status, created_at, updated_at) VALUES ('00000000-0000-4000-8000-000000000009', '00000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000008', 'ATM-1', 'active', NOW(), NOW());
      INSERT INTO maintenance_cycles (id, client_id, month, status, created_at) VALUES ('00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000006', '2026-12', 'open', NOW());
      INSERT INTO maintenance_orders (id, cycle_id, status, created_at) VALUES ('00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000010', 'assigned', NOW());
      INSERT INTO maintenance_cards (id, order_id, machine_id, status, created_at, updated_at) VALUES ('00000000-0000-4000-8000-000000000012', '00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000009', 'pending', NOW(), NOW());
      INSERT INTO visits (id, card_id, rep_employee_id, started_at, outcome, source_operation_id, created_at) VALUES ('00000000-0000-4000-8000-000000000013', '00000000-0000-4000-8000-000000000012', '00000000-0000-4000-8000-000000000002', NOW(), 'completed', '00000000-0000-4000-8000-000000000014', NOW());
      INSERT INTO duty_sessions (id, employee_id, device_id, started_at, status, start_event_id) VALUES ('00000000-0000-4000-8000-000000000020', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000005', NOW(), 'open', '00000000-0000-4000-8000-000000000021');
      INSERT INTO gps_points (id, duty_session_id, device_id, event_id, observed_at, latitude, longitude, source, created_at) VALUES ('00000000-0000-4000-8000-000000000022', '00000000-0000-4000-8000-000000000020', '00000000-0000-4000-8000-000000000005', '00000000-0000-4000-8000-000000000023', NOW(), 30.0444, 31.2357, 'gps', NOW());
      INSERT INTO materials (id, code, name, unit, status, created_at, updated_at) VALUES ('00000000-0000-4000-8000-000000000024', 'MAT-1', 'Synthetic board', 'piece', 'active', NOW(), NOW());
      INSERT INTO offcuts (id, material_id, origin_type, origin_id, width, length, shape, remaining_area, book_value_piasters, quality, status, created_at, operation_id, created_by)
        VALUES ('00000000-0000-4000-8000-000000000025', '00000000-0000-4000-8000-000000000024', 'manual_import', '00000000-0000-4000-8000-000000000026', 100, 200,
        '{"dimensionUnit":"mm","geometry":"rectangle"}', 20000, 200, 'usable', 'available', NOW(), '00000000-0000-4000-8000-000000000026', '00000000-0000-4000-8000-000000000003');
    `);

    await assert.rejects(
      db.exec("INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, created_at) VALUES ('00000000-0000-4000-8000-000000000040', '00000000-0000-4000-8000-000000000003', 'rep-android', 'test', 'synthetic-second-approved-phone', 'approved', NOW())"),
      /duplicate key|unique constraint/i
    );

    await assert.rejects(
      db.exec("INSERT INTO roles (id, code, name) VALUES ('00000000-0000-4000-8000-000000000015', 'supervisor', 'forbidden role')"),
      /violates check constraint|check constraint/i
    );
    await assert.rejects(
      db.exec("INSERT INTO maintenance_cycles (id, client_id, month, status, created_at) VALUES ('00000000-0000-4000-8000-000000000016', '00000000-0000-4000-8000-000000000006', '2026-12', 'open', NOW())"),
      /duplicate key|unique constraint/i
    );
    await assert.rejects(
      db.exec("INSERT INTO visits (id, card_id, rep_employee_id, started_at, outcome, source_operation_id, created_at) VALUES ('00000000-0000-4000-8000-000000000017', '00000000-0000-4000-8000-000000000099', '00000000-0000-4000-8000-000000000002', NOW(), 'completed', '00000000-0000-4000-8000-000000000018', NOW())"),
      /foreign key constraint/i
    );
    await assert.rejects(
      db.exec("INSERT INTO maintenance_cycles (id, client_id, month, status, created_at) VALUES ('00000000-0000-4000-8000-000000000019', '00000000-0000-4000-8000-000000000006', '2026-13', 'open', NOW())"),
      /check constraint/i
    );
    await assert.rejects(
      db.exec("INSERT INTO duty_sessions (id, employee_id, device_id, started_at, status, start_event_id) VALUES ('00000000-0000-4000-8000-000000000027', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000005', NOW(), 'open', '00000000-0000-4000-8000-000000000028')"),
      /duplicate key|unique constraint/i
    );
    await db.exec("INSERT INTO reservations (id, offcut_id, quantity, status, created_at, operation_id) VALUES ('00000000-0000-4000-8000-000000000029', '00000000-0000-4000-8000-000000000025', 1, 'active', NOW(), '00000000-0000-4000-8000-000000000030')");
    await assert.rejects(
      db.exec("INSERT INTO reservations (id, offcut_id, quantity, status, created_at, operation_id) VALUES ('00000000-0000-4000-8000-000000000031', '00000000-0000-4000-8000-000000000025', 1, 'active', NOW(), '00000000-0000-4000-8000-000000000032')"),
      /duplicate key|unique constraint/i
    );
    await db.exec(`
      INSERT INTO accounts (id, code, name, account_type, created_at) VALUES ('00000000-0000-4000-8000-000000000033', 'CASH', 'Cash', 'asset', NOW());
      INSERT INTO accounting_periods (id, month, status, created_at) VALUES ('00000000-0000-4000-8000-000000000034', '2026-12', 'open', NOW());
      INSERT INTO journal_entries (id, period_id, source_type, source_id, event_id, status, occurred_at) VALUES ('00000000-0000-4000-8000-000000000035', '00000000-0000-4000-8000-000000000034', 'synthetic', '00000000-0000-4000-8000-000000000036', '00000000-0000-4000-8000-000000000037', 'draft', NOW());
      INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_piasters) VALUES ('00000000-0000-4000-8000-000000000038', '00000000-0000-4000-8000-000000000035', '00000000-0000-4000-8000-000000000033', 100);
    `);
    await assert.rejects(
      db.exec("INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_piasters, credit_piasters) VALUES ('00000000-0000-4000-8000-000000000039', '00000000-0000-4000-8000-000000000035', '00000000-0000-4000-8000-000000000033', 100, 100)"),
      /check constraint/i
    );
  } finally {
    await db.close();
  }
});
