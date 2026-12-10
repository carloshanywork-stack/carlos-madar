import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getPgPool, closePgPool } from '../server/database/neon-connection.js';

/**
 * One-time SQLite -> Neon PostgreSQL data migration script.
 *
 * Run this ON THE UBUNTU SERVER (where `better-sqlite3` and the live SQLite DB exist):
 *   MADAR_PG_DRIVER=pg DATABASE_URL="postgresql://..." node scripts/migrate-sqlite-to-neon.js ./data/madar-v2.sqlite
 */

const TABLE_ORDER = [
  'users',
  'sessions',
  'employees',
  'clients',
  'machines',
  'client_machines',
  'maintenance_orders',
  'maintenance_order_technicians',
  'maintenance_cards',
  'cib_public_sites',
  'cib_site_machine_links',
  'rep_visits',
  'rep_visit_reviews',
  'rep_duty_sessions',
  'rep_location_points',
  'rep_location_breadcrumbs',
  'product_quotations',
  'quotation_snapshots',
  'materials',
  'workshop_orders',
  'workshop_order_technicians',
  'workshop_design_files',
  'secondary_warehouse_offcuts',
  'inventory_movements',
  'inventory_reservations',
  'workshop_stage_logs',
  'workshop_overhead_rates',
  'workshop_quality_inspections',
  'stock_count_sessions',
  'stock_count_lines',
  'purchase_requests',
  'purchase_orders',
  'purchase_order_items',
  'goods_receipts',
  'goods_receipt_items',
  'invoices',
  'invoice_items',
  'treasury_entries',
  'workshop_service_expense_links',
  'workshop_service_no_expense_confirmations',
  'workshop_service_expense_operations',
  'settings',
  'schema_migrations',
  'audit_log',
];

async function run() {
  const sqlitePath = resolve(process.argv[2] || process.env.MADAR_V2_DATABASE_PATH || './data/madar-v2.sqlite');
  let Database;
  try {
    ({ default: Database } = await import('better-sqlite3'));
  } catch {
    throw new Error('better-sqlite3 is required to run this migration script. Run on Ubuntu where SQLite is installed.');
  }

  const sqlite = new Database(sqlitePath, { readonly: true });
  const pgPool = getPgPool();
  const client = await pgPool.connect();

  try {
    const schemaSql = readFileSync(resolve('./server/database/schema.postgres.sql'), 'utf8');
    console.log('[Migrate] Applying PostgreSQL schema to Neon...');
    await client.query(schemaSql);

    await client.query('BEGIN');
    for (const table of TABLE_ORDER) {
      const existsRow = sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
        .get(table);
      if (!existsRow) continue;

      const rows = sqlite.prepare(`SELECT * FROM ${table}`).all();
      if (rows.length === 0) {
        console.log(`[Migrate] ${table}: 0 rows (skipped)`);
        continue;
      }

      const columns = Object.keys(rows[0]);
      const colList = columns.map((c) => `"${c}"`).join(', ');
      const placeholders = columns.map((_, idx) => `$${idx + 1}`).join(', ');
      const sql = `INSERT INTO ${table} (${colList}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;

      for (const row of rows) {
        const values = columns.map((col) => row[col]);
        await client.query(sql, values);
      }

      if (columns.includes('id')) {
        await client.query(
          `SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE((SELECT MAX(id) FROM ${table}), 1), true)`,
          [table],
        );
      }

      console.log(`[Migrate] ${table}: ${rows.length} rows migrated`);
    }
    await client.query('COMMIT');
    console.log('[Migrate] Migration to Neon completed successfully.');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
    sqlite.close();
    await closePgPool();
  }
}

run().catch((err) => {
  console.error('[Migrate] Error:', err);
  process.exitCode = 1;
});
