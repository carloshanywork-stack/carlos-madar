#!/usr/bin/env node
/**
 * MADAR V2 — execute Neon service modules against real PostgreSQL (PGlite).
 *
 * Each Neon service accepts an injected query executor, which lets this script
 * run the exact production SQL against an in-memory PostgreSQL database seeded
 * with a minimal fixture. No Neon project or DATABASE_URL is required.
 *
 * Usage (from madar-v2/):
 *   node scripts/verify-neon-modules.mjs
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const schemaPath = join(__dirname, '..', 'server', 'database', 'schema.postgres.sql');

let passed = 0;
function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  passed += 1;
}

async function main() {
  // `ensureNeonSchema()` must stay a no-op: this run uses PGlite, not Neon.
  delete process.env.DATABASE_URL;

  const { PGlite } = await import('@electric-sql/pglite');
  const { getOperationsTasksNeon } = await import('../server/modules/operations/neon-tasks.js');
  const database = new PGlite();
  const runQuery = async (sql, params = []) => (await database.query(sql, params)).rows;

  try {
    await database.exec(readFileSync(schemaPath, 'utf8'));

    await database.exec(`
      INSERT INTO clients (id, code, name) VALUES (1, 'C-1', 'Client One');

      INSERT INTO users (id, username, password_hash, full_name, role)
      VALUES (900, 'tech', 'hash', 'Technician User', 'rep');

      INSERT INTO employees (id, name, department, user_id)
      VALUES (50, 'Technician', 'Maintenance', 900);

      INSERT INTO product_quotations (quotation_code, client_id, title, product_type, status, updated_at)
      VALUES ('Q-1', 1, 'Quote One', 'banner_flex', 'pending_approval', '2026-12-01T09:00:00Z'),
             ('Q-2', 1, 'Quote Two', 'banner_flex', 'pending_approval', '2026-12-02T09:00:00Z');

      UPDATE product_quotations SET deleted_at = NOW() WHERE quotation_code = 'Q-2';

      INSERT INTO workshop_orders (id, order_code, client_id, product_name, machine_type, status, updated_at, target_delivery_date)
      VALUES (10, 'W-10', 1, 'Sign', 'cnc_router', 'ready', '2026-12-03T09:00:00Z', '2026-12-20'),
             (11, 'W-11', 1, 'Sign', 'cnc_router', 'in_production', '2026-12-04T09:00:00Z', '2026-12-21');

      INSERT INTO workshop_order_technicians (order_id, employee_id) VALUES (11, 50);

      INSERT INTO maintenance_orders (id, order_code, client_id, status, updated_at)
      VALUES (20, 'M-20', 1, 'review', '2026-12-05T09:00:00Z'),
             (21, 'M-21', 1, 'in_progress', '2026-12-06T09:00:00Z');

      INSERT INTO invoices (id, code, kind, status, payment_status, remaining_cents, created_at)
      VALUES (30, 'INV-30', 'sales', 'approved', 'partial', 5000, '2026-12-07T09:00:00Z');

      INSERT INTO payroll_runs (id, month_year, status, finalized_at)
      VALUES (40, '2026-11', 'finalized', '2026-12-08T09:00:00Z');

      INSERT INTO materials (id, code, name, unit)
      VALUES (90, 'MAT-90', 'Material', 'sheet');

      INSERT INTO purchase_requests (id, request_code, material_id, requested_quantity, status)
      VALUES (60, 'PR-60', 90, 2, 'draft');

      INSERT INTO purchase_orders (id, po_code, supplier, status)
      VALUES (70, 'PO-70', 'Supplier', 'draft');
    `);

    const admin = await getOperationsTasksNeon({ id: 1, role: 'admin' }, runQuery);
    const sources = admin.map((task) => task.source);
    for (const expected of [
      'quotation',
      'workshop_ready',
      'maintenance_review',
      'invoice_settlement',
      'payroll_disbursement',
      'purchase_request',
      'purchase_order',
      'maintenance_active',
    ]) {
      assert(sources.includes(expected), `admin queue includes ${expected}`);
    }
    assert(sources.filter((source) => source === 'quotation').length === 1, 'soft-deleted quotations are excluded');
    const sorted = admin.map((task) => task.updatedAt);
    assert(
      sorted.every((value, index) => index === 0 || String(sorted[index - 1]) <= String(value)),
      'tasks are ordered oldest-first',
    );
    assert(admin.every((task) => Number.isInteger(task.sourceId)), 'task ids are numeric');

    const finance = await getOperationsTasksNeon({ id: 2, role: 'accountant' }, runQuery);
    assert(
      finance.map((task) => task.source).sort().join(',') === 'invoice_settlement,payroll_disbursement',
      'accountant queue is limited to finance work',
    );

    const sales = await getOperationsTasksNeon({ id: 3, role: 'sales' }, runQuery);
    assert(sales.length === 1 && sales[0].source === 'quotation', 'sales queue only contains quotations');

    const technician = await getOperationsTasksNeon({ id: 900, role: 'technician' }, runQuery);
    assert(
      technician.length === 1
        && technician[0].source === 'technician_workshop'
        && technician[0].sourceId === 11,
      'technician queue resolves assigned workshop orders through employees.user_id',
    );

    const operations = await getOperationsTasksNeon({ id: 4, role: 'operations' }, runQuery);
    assert(
      operations.some((task) => task.source === 'workshop_ready')
        && operations.some((task) => task.source === 'maintenance_active'),
      'operations queue covers workshop delivery and active maintenance',
    );

    console.log(`[verify-neon] all ${passed} assertions passed`);
  } finally {
    await database.close();
  }
}

main().catch((error) => {
  console.error('[verify-neon] failed:', error.message);
  process.exitCode = 1;
});
