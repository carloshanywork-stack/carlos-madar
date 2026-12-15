import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { createApiHandler } from '../apps/api/server.mjs';
import { createV3ApiIntegrations } from '../apps/api/integrations.mjs';
import { hashPassword, resolveBearerPrincipal } from '../src/auth/sessions.mjs';
import { seedSystemAuthorization } from '../src/auth/authorization-seed.mjs';
import { createPostgresTransactionAdapter } from '../src/db/postgres-transaction-adapter.mjs';
import { createSyntheticMigrationManifest, runSyntheticMigration } from '../src/migration/synthetic-import.mjs';
import { issueEmployeeAdvance } from '../src/payroll/database-service.mjs';
import { preparePayrollRun } from '../src/payroll/run-service.mjs';
import { applyOperation } from '../src/sync/operation-engine.mjs';
import { pullOperationOutcomes } from '../src/sync/change-feed-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const localConnection = Object.freeze({
  host: '127.0.0.1',
  port: 55432,
  user: 'madar_v3_test',
  ssl: false,
  connectionTimeoutMillis: 2_000,
  max: 12,
  application_name: 'madar-v3-local-integration'
});
const testDatabase = `madar_v3_it_${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
const localApiEnv = Object.freeze({
  MADAR_V3_MODE: 'local-test',
  MADAR_V3_HOST: '127.0.0.1',
  MADAR_V3_API_PORT: '4174',
  MADAR_V3_WEB_PORT: '4173',
  MADAR_V3_DATA_ROOT: './.local-data'
});
const adminPool = new Pool({ ...localConnection, database: 'postgres' });
let testPool;
let databaseCreated = false;

async function callApi(handler, { method = 'POST', url, headers = {}, body } = {}) {
  const encodedBody = body === undefined ? '' : JSON.stringify(body);
  const request = Readable.from(encodedBody === '' ? [] : [Buffer.from(encodedBody)]);
  request.method = method;
  request.url = url;
  request.headers = {
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    ...headers
  };
  const response = {
    writeHead(statusCode, responseHeaders) {
      this.statusCode = statusCode;
      this.headers = responseHeaders;
    },
    end(value) { this.body = value; }
  };
  await handler(request, response);
  return { statusCode: response.statusCode, body: JSON.parse(response.body) };
}

try {
  const server = await adminPool.query('SELECT inet_server_addr()::text AS address, inet_server_port() AS port');
  assert.match(server.rows[0].address, /^127\.0\.0\.1(?:\/32)?$/, 'integration database must be bound to loopback');
  assert.equal(server.rows[0].port, 55432, 'integration database must use the V3 test port');
  await adminPool.query(`CREATE DATABASE "${testDatabase}"`);
  databaseCreated = true;

  testPool = new Pool({ ...localConnection, database: testDatabase });
  const db = createPostgresTransactionAdapter(testPool);
  const schemaClient = await testPool.connect();
  try {
    await schemaClient.query('BEGIN');
    for (const file of schemaFiles) {
      await schemaClient.query(await readFile(resolve(root, 'db/design', file), 'utf8'));
    }
    await schemaClient.query('COMMIT');
  } catch (error) {
    await schemaClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    schemaClient.release();
  }

  const counts = await db.query(`
    SELECT
      (SELECT COUNT(*)::int FROM information_schema.tables WHERE table_schema='public') AS tables,
      (SELECT COUNT(*)::int FROM information_schema.columns WHERE table_schema='public') AS columns,
      (SELECT COUNT(*)::int FROM pg_constraint c JOIN pg_class r ON r.oid=c.conrelid JOIN pg_namespace n ON n.oid=r.relnamespace WHERE n.nspname='public') AS constraints,
      (SELECT COUNT(*)::int FROM pg_indexes WHERE schemaname='public') AS indexes
  `);
  assert.deepEqual(counts.rows[0], { tables: 154, columns: 1290, constraints: 1917, indexes: 347 });

  await db.query('CREATE TABLE transaction_probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  await assert.rejects(db.transaction(async (tx) => {
    await tx.query('INSERT INTO transaction_probe (id, value) VALUES (1, $1)', ['rolled back']);
    throw new Error('synthetic rollback probe');
  }), /synthetic rollback probe/);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM transaction_probe')).rows[0].count, 0);

  await db.transaction(async (tx) => {
    await tx.query('INSERT INTO transaction_probe (id, value) VALUES (1, $1)', ['committed']);
    await assert.rejects(db.transaction(async (nested) => {
      await nested.query('INSERT INTO transaction_probe (id, value) VALUES (2, $1)', ['savepoint rollback']);
      throw new Error('synthetic savepoint probe');
    }), /synthetic savepoint probe/);
    await tx.query('INSERT INTO transaction_probe (id, value) VALUES (3, $1)', ['outer commit']);
  });
  assert.deepEqual((await db.query('SELECT id, value FROM transaction_probe ORDER BY id')).rows, [
    { id: 1, value: 'committed' },
    { id: 3, value: 'outer commit' }
  ]);

  const migrationTables = {
      clients: [{ id: 'CLIENT-1', code: 'LOCAL-CLIENT-1', name: 'Synthetic PostgreSQL Client', created_at: '2026-12-13T08:00:00Z' }],
      machines: [{ id: 'MACHINE-1', client_id: 'CLIENT-1', code: 'LOCAL-ATM-1', active: true, created_at: '2026-12-13T08:10:00Z', updated_at: '2026-12-13T08:10:00Z' }],
      employees: [{ id: '501', name: 'Synthetic PostgreSQL Employee', department: 'Maintenance', active: 1, created_at: '2026-12-13T08:20:00Z' }]
  };
  const migrationFixture = {
    manifest: createSyntheticMigrationManifest({ sourceSystem: 'synthetic-postgres-local', batchKey: 'repeatable-postgres-001', tables: migrationTables }),
    tables: migrationTables
  };
  const migrationFirst = await runSyntheticMigration(db, migrationFixture);
  assert.equal(migrationFirst.status, 'completed');
  assert.equal(migrationFirst.imported.length, 3);
  const migrationReplay = await runSyntheticMigration(db, migrationFixture);
  assert.equal(migrationReplay.status, 'completed');
  assert.equal(migrationReplay.imported.length, 0);
  assert.equal(migrationReplay.reused.length, 3);

  const rollbackTables = {
    clients: [{ id: 'ROLLBACK-CLIENT', code: 'ROLLBACK-CLIENT', name: 'Should Roll Back', created_at: '2026-12-13T09:00:00Z' }]
  };
  const rollbackFixture = {
    manifest: createSyntheticMigrationManifest({ sourceSystem: 'synthetic-postgres-local', batchKey: 'atomic-rollback-postgres-001', tables: rollbackTables }),
    tables: rollbackTables
  };
  const failingMigrationTarget = Object.freeze({
    transaction: (callback) => db.transaction((tx) => callback(Object.freeze({
      query(text, values) {
        if (text.includes('INSERT INTO source_id_map')) throw new Error('synthetic import failure after target insert');
        return tx.query(text, values);
      },
      exec(text) { return tx.exec(text); }
    })))
  });
  await assert.rejects(runSyntheticMigration(failingMigrationTarget, rollbackFixture), /synthetic import failure after target insert/);
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM clients WHERE client_code='ROLLBACK-CLIENT'")).rows[0].count, 0);
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM migration_batches WHERE batch_key='atomic-rollback-postgres-001'")).rows[0].count, 0);
  await db.query("UPDATE employees SET start_date=date_trunc('month', NOW() AT TIME ZONE 'Africa/Cairo')::date WHERE employee_code='LEGACY-501'");

  const ids = Object.fromEntries([
    'department', 'repEmployee', 'repUser', 'repRole', 'repPermission',
    'adminEmployee', 'adminUser', 'adminRole', 'adminPermission', 'adminPayrollPermission', 'adminFinancePermission', 'adminMaintenancePermission', 'adminAuditPermission', 'syncPullPermission', 'adminDirectoryPermission', 'adminDevice'
  ].map((name) => [name, randomUUID()]));
  ids.extraPayrollEmployee = (await db.query("SELECT id FROM employees WHERE employee_code='LEGACY-501'")).rows[0].id;
  const repHash = await hashPassword('synthetic-rep-password');
  const adminHash = await hashPassword('synthetic-admin-password');
  await db.query('INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1, $2, $3, NOW(), NOW())', [ids.department, 'LOCAL-IT', 'Synthetic integration']);
  await db.query(`
    INSERT INTO employees (id, department_id, employee_code, full_name, start_date, status, created_at, updated_at) VALUES
      ($1, $2, 'IT-REP', 'Synthetic representative', date_trunc('month', NOW() AT TIME ZONE 'Africa/Cairo')::date, 'active', NOW(), NOW()),
      ($3, $2, 'IT-ADMIN', 'Synthetic administrator', date_trunc('month', NOW() AT TIME ZONE 'Africa/Cairo')::date, 'active', NOW(), NOW())
  `, [ids.repEmployee, ids.department, ids.adminEmployee]);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM employees WHERE start_date IS NULL')).rows[0].count, 0);
  await db.query(`
    INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at) VALUES
      ($1, $2, 'it.rep', 'it.rep', $3, 'active', NOW(), NOW()),
      ($4, $5, 'it.admin', 'it.admin', $6, 'active', NOW(), NOW())
  `, [ids.repUser, ids.repEmployee, repHash, ids.adminUser, ids.adminEmployee, adminHash]);
  await db.query(`
    INSERT INTO roles (id, code, name) VALUES ($1, 'rep', 'مندوب'), ($2, 'admin', 'أدمن')
  `, [ids.repRole, ids.adminRole]);
  await db.query(`
    INSERT INTO permissions (id, code, scope, action) VALUES
      ($1, 'visit.create', 'visit', 'create'), ($2, 'devices.manage', 'device', 'manage'),
      ($3, 'payroll.manage', 'payroll', 'manage'), ($4, 'finance.manage', 'finance', 'manage'),
      ($5, 'maintenance.manage', 'maintenance', 'manage'),
      ($6, 'audit.read', 'audit', 'read'), ($7, 'sync.pull', 'sync', 'pull'),
      ($8, 'directory.manage', 'directory', 'manage')
  `, [ids.repPermission, ids.adminPermission, ids.adminPayrollPermission, ids.adminFinancePermission, ids.adminMaintenancePermission, ids.adminAuditPermission, ids.syncPullPermission, ids.adminDirectoryPermission]);
  await db.query('INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2), ($3, $4), ($3, $5), ($3, $6), ($3, $7), ($3, $8), ($3, $9), ($1, $10), ($3, $10)', [ids.repRole, ids.repPermission, ids.adminRole, ids.adminPermission, ids.adminPayrollPermission, ids.adminFinancePermission, ids.adminMaintenancePermission, ids.adminAuditPermission, ids.adminDirectoryPermission, ids.syncPullPermission]);
  await seedSystemAuthorization(db);
  await db.query(`
    INSERT INTO user_roles (user_id, role_id, app_code, valid_from) VALUES
      ($1, $2, 'rep-android', NOW() - INTERVAL '1 minute'),
      ($3, $4, 'admin-android', NOW() - INTERVAL '1 minute')
  `, [ids.repUser, ids.repRole, ids.adminUser, ids.adminRole]);
  await db.query(`
    INSERT INTO app_access (user_id, app_code, enabled, changed_at) VALUES
      ($1, 'rep-android', TRUE, NOW()), ($2, 'admin-android', TRUE, NOW())
  `, [ids.repUser, ids.adminUser]);
  await db.query(`
    INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_at, created_at)
    VALUES ($1, $2, 'admin-android', 'android', 'synthetic-admin-installation', 'approved', NOW(), NOW())
  `, [ids.adminDevice, ids.adminUser]);

  const month = (await db.query("SELECT to_char(NOW() AT TIME ZONE 'Africa/Cairo', 'YYYY-MM') AS month")).rows[0].month;
  const maintenanceIds = Object.fromEntries(['client', 'area', 'site', 'machine', 'cycle', 'reasonCategory', 'reason', 'reasonVersion', 'actionType'].map((name) => [name, randomUUID()]));
  await db.query(`
    INSERT INTO clients (id, client_code, name, status, created_at, updated_at)
    VALUES ($1, 'CIB', 'Synthetic maintenance client', 'active', NOW(), NOW())
  `, [maintenanceIds.client]);
  await db.query(`
    INSERT INTO areas (id, client_id, name, normalized_name, status, created_at, updated_at)
    VALUES ($1, $2, 'Synthetic area', 'synthetic area', 'active', NOW(), NOW())
  `, [maintenanceIds.area, maintenanceIds.client]);
  await db.query(`
    INSERT INTO sites (id, area_id, name, created_at, updated_at)
    VALUES ($1, $2, 'Synthetic site', NOW(), NOW())
  `, [maintenanceIds.site, maintenanceIds.area]);
  await db.query(`
    INSERT INTO machines (id, client_id, site_id, code, status, created_at, updated_at)
    VALUES ($1, $2, $3, 'SYNTHETIC-MNT-ATM', 'active', NOW(), NOW())
  `, [maintenanceIds.machine, maintenanceIds.client, maintenanceIds.site]);
  await db.query("INSERT INTO reason_categories (id, code, label, status) VALUES ($1, 'SYNTHETIC-MNT', 'Synthetic maintenance', 'active')", [maintenanceIds.reasonCategory]);
  await db.query("INSERT INTO reasons (id, category_id, code, status) VALUES ($1, $2, 'SYNTHETIC-ACCESS', 'active')", [maintenanceIds.reason, maintenanceIds.reasonCategory]);
  await db.query("INSERT INTO reason_versions (id, reason_id, version, label, effective_at) VALUES ($1, $2, 1, 'Synthetic access reason', NOW() - INTERVAL '1 day')", [maintenanceIds.reasonVersion, maintenanceIds.reason]);
  await db.query("INSERT INTO action_types (id, code, label, status) VALUES ($1, 'SYNTHETIC-PERMIT', 'Synthetic permit', 'active')", [maintenanceIds.actionType]);
  const financeIds = Object.fromEntries(['period', 'cashAccount', 'advanceAccount', 'payableAccount', 'expenseAccount', 'equityAccount', 'revenueAccount', 'transferClearingAccount', 'primaryBankAccount', 'inventoryAccount', 'custodyAdvanceAccount', 'maintenanceMaterialExpenseAccount', 'workshopMaterialExpenseAccount', 'expenseCategory', 'costCenter', 'openingEvent', 'openingSource', 'emptyClient', 'pendingMachine', 'completedMachine', 'maintenanceCycle', 'maintenanceOrder', 'completedCard', 'secondCompletedCard', 'pendingCard', 'inventoryWarehouse', 'inventoryWire', 'inventoryConnector', 'inventoryReferencePrice', 'inventoryCycle', 'inventoryOrder', 'cashCustodyAccount', 'materialCustodyAccount', 'inventoryPurchase', 'custodyAdvance', 'custodyPurchase', 'cashCustodyReturn', 'materialIssue', 'materialUse', 'materialReturn'].map((name) => [name, randomUUID()]));
  await db.query('INSERT INTO accounting_periods (id, month, status, created_at) VALUES ($1, $2, \'open\', NOW())', [financeIds.period, month]);
  await db.query(`
    INSERT INTO accounts (id, code, name, account_type, system_key, created_at) VALUES
      ($1, 'TEST-CASH', 'Synthetic Treasury Cash', 'asset', 'treasury_cash', NOW()),
      ($2, 'TEST-ADVANCES', 'Synthetic Employee Advances', 'asset', 'employee_advances', NOW()),
      ($3, 'TEST-PAYABLE', 'Synthetic Payroll Payable', 'liability', 'payroll_payable', NOW()),
      ($4, 'TEST-PAYROLL-EXPENSE', 'Synthetic Payroll Expense', 'expense', 'payroll_expense', NOW()),
      ($5, 'TEST-OPENING-EQUITY', 'Synthetic Opening Equity', 'equity', 'opening_equity', NOW()),
      ($6, 'TEST-OPERATING-REVENUE', 'Synthetic Operating Revenue', 'revenue', 'operating_revenue', NOW()),
      ($7, 'TEST-TRANSFER-CLEARING', 'Synthetic Main Account Transfer Clearing', 'liability', 'main_account_transfer_clearing', NOW()),
      ($8, 'TEST-PRIMARY-BANK', 'Synthetic Primary Bank', 'asset', 'primary_bank', NOW())
  `, [financeIds.cashAccount, financeIds.advanceAccount, financeIds.payableAccount, financeIds.expenseAccount, financeIds.equityAccount, financeIds.revenueAccount, financeIds.transferClearingAccount, financeIds.primaryBankAccount]);
  await db.query(`
    INSERT INTO account_mappings (id, mapping_key, account_id, approved, updated_by, updated_at) VALUES
      ($1, 'treasury_cash', $2, TRUE, $6, NOW()),
      ($3, 'employee_advances', $4, TRUE, $6, NOW()),
      ($5, 'payroll_payable', $7, TRUE, $6, NOW()),
      ($8, 'payroll_expense', $9, TRUE, $6, NOW()),
      ($10, 'operating_revenue', $11, TRUE, $14, NOW()),
      ($12, 'main_account_transfer_clearing', $13, TRUE, $14, NOW()),
      ($15, 'primary_bank', $16, TRUE, $14, NOW())
  `, [randomUUID(), financeIds.cashAccount, randomUUID(), financeIds.advanceAccount, randomUUID(), ids.adminUser,
    financeIds.payableAccount, randomUUID(), financeIds.expenseAccount, randomUUID(), financeIds.revenueAccount,
    randomUUID(), financeIds.transferClearingAccount, ids.adminUser, randomUUID(), financeIds.primaryBankAccount]);
  await db.query(`
    INSERT INTO accounts (id, code, name, account_type, created_at) VALUES
      ($1,'TEST-INVENTORY-MATERIALS','Synthetic Inventory Materials','asset',NOW()),
      ($2,'TEST-CUSTODY-ADVANCES','Synthetic Custody Advances','asset',NOW()),
      ($3,'TEST-MAINT-MATERIAL-CONSUMPTION','Synthetic Maintenance Material Consumption','expense',NOW()),
      ($4,'TEST-WORKSHOP-MATERIAL-CONSUMPTION','Synthetic Workshop Material Consumption','expense',NOW())
  `, [financeIds.inventoryAccount, financeIds.custodyAdvanceAccount, financeIds.maintenanceMaterialExpenseAccount, financeIds.workshopMaterialExpenseAccount]);
  await db.query(`
    INSERT INTO account_mappings (id, mapping_key, account_id, approved, updated_by, updated_at) VALUES
      ($1,'inventory_materials',$2,TRUE,$6,NOW()),
      ($3,'employee_custody_advances',$4,TRUE,$6,NOW()),
      ($5,'maintenance_material_consumption',$7,TRUE,$6,NOW()),
      ($8,'workshop_material_consumption',$9,TRUE,$6,NOW())
  `, [randomUUID(), financeIds.inventoryAccount, randomUUID(), financeIds.custodyAdvanceAccount, randomUUID(), ids.adminUser,
    financeIds.maintenanceMaterialExpenseAccount, randomUUID(), financeIds.workshopMaterialExpenseAccount]);
  await db.query(`
    INSERT INTO expense_categories (id, code, name, normalized_name, account_id, active, created_at, updated_at)
    VALUES ($1, 'TEST-GENERAL', 'Synthetic General Expense', 'synthetic general expense', $2, TRUE, NOW(), NOW())
  `, [financeIds.expenseCategory, financeIds.expenseAccount]);
  await db.query(`
    INSERT INTO cost_centers (id, code, name, department_id, active)
    VALUES ($1, 'TEST-OPERATIONS', 'Synthetic Operations Cost Center', $2, TRUE)
  `, [financeIds.costCenter, ids.department]);
  await db.query(`
    INSERT INTO clients (id, client_code, name, status, created_at, updated_at)
    VALUES ($1, 'LOCAL-EMPTY-CLIENT', 'Synthetic Empty Client', 'active', NOW(), NOW())
  `, [financeIds.emptyClient]);
  const cibClientId = (await db.query("SELECT id FROM clients WHERE client_code='LOCAL-CLIENT-1'")).rows[0].id;
  const cibMachineId = (await db.query("SELECT id FROM machines WHERE code='LOCAL-ATM-1'")).rows[0].id;
  const pendingMachineId = financeIds.pendingMachine;
  await db.query(`
    INSERT INTO machines (id, client_id, code, status, created_at, updated_at)
    VALUES ($1, $2, 'LOCAL-ATM-PENDING', 'active', NOW(), NOW()),
      ($3, $2, 'LOCAL-ATM-SECOND', 'active', NOW(), NOW())
  `, [pendingMachineId, cibClientId, financeIds.completedMachine]);
  await db.query(`
    INSERT INTO maintenance_cycles (id, client_id, month, status, created_at, created_by)
    VALUES ($1, $2, $3, 'closed', NOW(), $4)
  `, [financeIds.maintenanceCycle, cibClientId, month, ids.adminUser]);
  await db.query(`
    INSERT INTO maintenance_orders (id, cycle_id, status, opened_at, closed_at, created_at, created_by)
    VALUES ($1, $2, 'completed', NOW(), NOW(), NOW(), $3)
  `, [financeIds.maintenanceOrder, financeIds.maintenanceCycle, ids.adminUser]);
  await db.query(`
    INSERT INTO maintenance_cards (id, order_id, machine_id, status, created_at, updated_at) VALUES
      ($1, $2, $3, 'completed', NOW(), NOW()),
      ($4, $2, $5, 'completed', NOW(), NOW()),
      ($6, $2, $7, 'pending', NOW(), NOW())
  `, [financeIds.completedCard, financeIds.maintenanceOrder, cibMachineId, financeIds.secondCompletedCard, financeIds.completedMachine, financeIds.pendingCard, pendingMachineId]);
  await db.query(`
    INSERT INTO visits (id, card_id, rep_employee_id, started_at, ended_at, outcome, source_operation_id, created_at) VALUES
      ($1, $2, $3, NOW() - INTERVAL '1 hour', NOW() - INTERVAL '45 minutes', 'completed', $4, NOW()),
      ($5, $2, $3, NOW() - INTERVAL '30 minutes', NOW() - INTERVAL '15 minutes', 'completed', $6, NOW()),
      ($7, $8, $3, NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '10 minutes', 'completed', $9, NOW()),
      ($10, $11, $3, NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '5 minutes', 'completed', $12, NOW())
  `, [randomUUID(), financeIds.completedCard, ids.repEmployee, randomUUID(), randomUUID(), randomUUID(), randomUUID(), financeIds.secondCompletedCard, randomUUID(), randomUUID(), financeIds.pendingCard, randomUUID()]);
  const openingOperationId = randomUUID();
  await db.query(`
    INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
    VALUES ($1, 'in', 'opening_balance', 1060000, 'synthetic', $2, $3, NOW(), $4, 'posted')
  `, [randomUUID(), financeIds.openingSource, openingOperationId, ids.adminUser]);
  const openingJournalId = randomUUID();
  await db.query(`
    INSERT INTO journal_entries (id, period_id, source_type, source_id, event_id, status, occurred_at, posted_at, posted_by, description)
    VALUES ($1, $2, 'opening_balance', $3, $4, 'posted', NOW(), NOW(), $5, 'Synthetic opening cash')
  `, [openingJournalId, financeIds.period, financeIds.openingSource, openingOperationId, ids.adminUser]);
  await db.query(`
    INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_piasters, credit_piasters) VALUES
      ($1, $2, $3, 1060000, 0), ($4, $2, $5, 0, 1060000)
  `, [randomUUID(), openingJournalId, financeIds.cashAccount, randomUUID(), financeIds.equityAccount]);
  await db.query(`
    INSERT INTO salary_history (id, employee_id, effective_month, basic_piasters, approved_by, created_at) VALUES
      ($1, $2, $4, 600000, $5, NOW()),
      ($3, $6, $4, 150000, $5, NOW()),
      ($7, $8, $4, 300000, $5, NOW())
  `, [randomUUID(), ids.repEmployee, randomUUID(), month, ids.adminUser, ids.adminEmployee, randomUUID(), ids.extraPayrollEmployee]);
  await db.query(`
    INSERT INTO payroll_adjustments (id, employee_id, adjustment_date, kind, amount_piasters, days, hours, reason, operation_id, created_by, created_at) VALUES
      ($1, $2, (($6 || '-01')::date + INTERVAL '9 days')::date, 'absence', 0, 1.5, NULL, 'Synthetic 1.5-day absence', $3, $5, NOW()),
      ($4, $2, (($6 || '-01')::date + INTERVAL '9 days')::date, 'overtime', 0, NULL, 9, 'Synthetic 9-hour overtime', $7, $5, NOW()),
      ($8, $2, (($6 || '-01')::date + INTERVAL '9 days')::date, 'bonus', 30000, NULL, NULL, 'Synthetic bonus', $9, $5, NOW()),
      ($10, $2, (($6 || '-01')::date + INTERVAL '9 days')::date, 'deduction', 10000, NULL, NULL, 'Synthetic cash deduction', $11, $5, NOW())
  `, [randomUUID(), ids.repEmployee, randomUUID(), randomUUID(), ids.adminUser, month,
    randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()]);

  await db.query("UPDATE employees SET start_date=NULL WHERE employee_code='LEGACY-501'");
  const missingStartDateActor = {
    role: 'admin', requiredPermission: 'payroll.manage', userId: ids.adminUser,
    operationId: randomUUID(), entityId: randomUUID()
  };
  await assert.rejects(
    preparePayrollRun(db, missingStartDateActor, { month }),
    (error) => error?.code === 'EMPLOYEE_START_DATE_REQUIRED'
  );
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM payroll_runs')).rows[0].count, 0);
  await db.query("UPDATE employees SET start_date=date_trunc('month', NOW() AT TIME ZONE 'Africa/Cairo')::date WHERE employee_code='LEGACY-501'");

  const api = createApiHandler(localApiEnv, createV3ApiIntegrations(db));
  const adminLogin = await callApi(api, {
    url: '/api/v3/auth/sessions',
    body: { login: 'it.admin', password: 'synthetic-admin-password', appCode: 'admin-android', platform: 'android', installationId: 'synthetic-admin-installation' }
  });
  assert.equal(adminLogin.statusCode, 200);
  const admin = adminLogin.body;
  assert.equal(admin.status, 'authenticated');

  const unknownLogin = 'synthetic-rate-limit-user';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const rejected = await callApi(api, {
      url: '/api/v3/auth/sessions',
      body: { login: unknownLogin, password: 'incorrect-synthetic-password', appCode: 'rep-android', platform: 'android', installationId: 'synthetic-rate-device' }
    });
    assert.equal(rejected.statusCode, 401);
    assert.equal(rejected.body.error.code, 'LOGIN_REJECTED');
  }
  const unknownLoginHash = createHash('sha256').update(unknownLogin).digest('hex');
  const limitedLogin = await db.query('SELECT failure_count, locked_until > NOW() AS locked FROM auth_login_attempts WHERE login_key_hash=$1', [unknownLoginHash]);
  assert.deepEqual(limitedLogin.rows[0], { failure_count: 5, locked: true });
  const sixthFailure = await callApi(api, {
    url: '/api/v3/auth/sessions',
    body: { login: unknownLogin, password: 'incorrect-synthetic-password', appCode: 'rep-android', platform: 'android', installationId: 'synthetic-rate-device' }
  });
  assert.equal(sixthFailure.statusCode, 401);
  assert.equal((await db.query('SELECT failure_count FROM auth_login_attempts WHERE login_key_hash=$1', [unknownLoginHash])).rows[0].failure_count, 5);

  const adminPrincipal = await resolveBearerPrincipal(db, { headers: { authorization: `Bearer ${admin.accessToken}` } });
  assert.equal(adminPrincipal.role, 'admin');
  assert.ok(adminPrincipal.permissionCodes.includes('devices.manage'));
  assert.ok(adminPrincipal.permissionCodes.includes('payroll.manage'));
  assert.ok(adminPrincipal.permissionCodes.includes('finance.manage'));
  assert.ok(adminPrincipal.permissionCodes.includes('maintenance.manage'));
  assert.ok(adminPrincipal.permissionCodes.includes('audit.read'));
  assert.ok(adminPrincipal.permissionCodes.includes('sync.pull'));
  assert.ok(adminPrincipal.permissionCodes.includes('directory.manage'));
  const sendAdminOperation = async (command, entityType, payload, entityId = randomUUID(), baseVersion = null) => {
    const envelope = {
      operationId: randomUUID(), entityType, entityId,
      baseVersion, schemaVersion: 1, occurredAt: new Date().toISOString()
    };
    const result = await callApi(api, {
      url: '/api/v3/sync/push',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      body: { operations: [{ command, envelope, payload }] }
    });
    return { envelope, entityId, result: result.body.results[0] };
  };
  const replayAdminOperation = async (command, envelope, payload) => {
    const result = await callApi(api, {
      url: '/api/v3/sync/push',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      body: { operations: [{ command, envelope, payload }] }
    });
    return result.body.results[0];
  };
  const permissionProbe = await applyOperation(db, adminPrincipal, {
    operationId: randomUUID(), entityType: 'payroll', entityId: randomUUID(),
    baseVersion: null, schemaVersion: 1, occurredAt: new Date().toISOString()
  }, { synthetic: true }, 'payroll.manage', async () => ({ status: 'applied', entityVersion: 1 }));
  assert.equal(permissionProbe.status, 'applied');

  const directoryIds = Object.fromEntries(['client', 'area', 'site', 'machine'].map((name) => [name, randomUUID()]));
  const createdDirectoryClient = await sendAdminOperation('directory.client.create', 'client', {
    clientCode: 'DIRECTORY-IT', name: 'Synthetic directory integration'
  }, directoryIds.client);
  assert.equal(createdDirectoryClient.result.response.status, 'applied');
  const createdDirectoryArea = await sendAdminOperation('directory.area.create', 'area', {
    clientId: directoryIds.client, name: 'Synthetic Directory Area'
  }, directoryIds.area);
  assert.equal(createdDirectoryArea.result.response.status, 'applied');
  const createdDirectorySite = await sendAdminOperation('directory.site.create', 'site', {
    areaId: directoryIds.area, name: 'Synthetic Directory Site'
  }, directoryIds.site);
  assert.equal(createdDirectorySite.result.response.status, 'applied');
  const createdDirectoryMachine = await sendAdminOperation('directory.machine.create', 'machine', {
    clientId: directoryIds.client, siteId: directoryIds.site, code: 'DIRECTORY-ATM-1', nameAr: 'ماكينة اختبار'
  }, directoryIds.machine);
  assert.equal(createdDirectoryMachine.result.response.status, 'applied');
  const changedDirectoryCode = await sendAdminOperation('directory.machine.code.change', 'machine', {
    newCode: 'DIRECTORY-ATM-2', reason: 'Synthetic integration code correction'
  }, directoryIds.machine, 1);
  assert.equal(changedDirectoryCode.result.response.entityVersion, 2);
  const changedDirectorySite = await sendAdminOperation('directory.machine.site.change', 'machine', {
    siteId: null, reason: 'Synthetic integration site removal'
  }, directoryIds.machine, 2);
  assert.equal(changedDirectorySite.result.response.entityVersion, 3);
  const directoryHistory = await db.query(
    'SELECT field_name, old_value::text AS old_value, new_value::text AS new_value FROM machine_history WHERE machine_id=$1 ORDER BY field_name',
    [directoryIds.machine]
  );
  assert.deepEqual(directoryHistory.rows, [
    { field_name: 'code', old_value: '"DIRECTORY-ATM-1"', new_value: '"DIRECTORY-ATM-2"' },
    { field_name: 'site_id', old_value: `"${directoryIds.site}"`, new_value: 'null' }
  ]);
  const listedDirectory = await callApi(api, {
    method: 'GET',
    url: `/api/v3/maintenance/directory?entity=machines&clientId=${directoryIds.client}`,
    headers: { authorization: `Bearer ${admin.accessToken}` }
  });
  assert.equal(listedDirectory.statusCode, 200);
  assert.equal(listedDirectory.body.items.find((item) => item.id === directoryIds.machine)?.code, 'DIRECTORY-ATM-2');
  assert.equal(Object.hasOwn(listedDirectory.body.items.find((item) => item.id === directoryIds.machine), 'maintenance_note'), false);

  const repPending = await callApi(api, {
    url: '/api/v3/auth/sessions',
    body: { login: 'it.rep', password: 'synthetic-rep-password', appCode: 'rep-android', platform: 'android', installationId: 'synthetic-rep-installation' }
  });
  assert.equal(repPending.statusCode, 200);
  const pendingRep = repPending.body;
  assert.equal(pendingRep.status, 'device_pending');
  const approvalEnvelope = {
    operationId: randomUUID(), entityType: 'device', entityId: pendingRep.deviceId,
    baseVersion: 1, schemaVersion: 1, occurredAt: new Date().toISOString()
  };
  const approvalPayload = { decision: 'approved', reason: 'Synthetic local integration approval' };
  const approvalResponse = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'device.approve', envelope: approvalEnvelope, payload: approvalPayload }] }
  });
  assert.equal(approvalResponse.statusCode, 200);
  const approval = approvalResponse.body.results[0].response;
  assert.deepEqual(approval, {
    operationId: approvalEnvelope.operationId,
    entityType: 'device',
    entityId: pendingRep.deviceId,
    status: 'applied',
    entityVersion: 2
  });
  const replayResponse = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'device.approve', envelope: approvalEnvelope, payload: approvalPayload }] }
  });
  const replay = replayResponse.body.results[0].response;
  assert.equal(replay.duplicate, true);

  const repLogin = await callApi(api, {
    url: '/api/v3/auth/sessions',
    body: { login: 'it.rep', password: 'synthetic-rep-password', appCode: 'rep-android', platform: 'android', installationId: 'synthetic-rep-installation' }
  });
  assert.equal(repLogin.statusCode, 200);
  const rep = repLogin.body;
  assert.equal(rep.status, 'authenticated');
  const repPrincipal = await resolveBearerPrincipal(db, { headers: { authorization: `Bearer ${rep.accessToken}` } });
  assert.equal(repPrincipal.role, 'rep');
  assert.deepEqual(repPrincipal.permissionCodes.toSorted(), ['file.upload', 'maintenance.work.read', 'sync.pull', 'visit.create']);

  const machineUpdatePermissionId = randomUUID();
  await db.query(`
    INSERT INTO permissions (id, code, scope, action)
    VALUES ($1, 'machine.update', 'machine', 'update') ON CONFLICT (code) DO NOTHING
  `, [machineUpdatePermissionId]);
  await db.query(`
    INSERT INTO role_permissions (role_id, permission_id)
    SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code='machine.update'
    WHERE r.code='rep' ON CONFLICT DO NOTHING
  `);
  const concurrencyClientId = randomUUID();
  await db.query(`
    INSERT INTO clients (id, client_code, name, status, created_at, updated_at)
    VALUES ($1, 'CONCURRENCY-IT', 'Synthetic concurrency client', 'active', NOW(), NOW())
  `, [concurrencyClientId]);
  const concurrencyActors = [];
  for (let index = 0; index < 10; index += 1) {
    const ordinal = String(index + 1).padStart(2, '0');
    const actor = {
      employeeId: randomUUID(), userId: randomUUID(), deviceId: randomUUID(),
      sessionId: randomUUID(), machineId: randomUUID(), operationId: randomUUID()
    };
    await db.query(`
      INSERT INTO employees (id, department_id, employee_code, full_name, start_date, status, created_at, updated_at)
      VALUES ($1, $2, $3, $4, date_trunc('month', NOW() AT TIME ZONE 'Africa/Cairo')::date, 'active', NOW(), NOW())
    `, [actor.employeeId, ids.department, `CONC-REP-${ordinal}`, `Synthetic concurrency rep ${ordinal}`]);
    await db.query(`
      INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at)
      VALUES ($1, $2, $3, $3, 'synthetic-concurrency-hash', 'active', NOW(), NOW())
    `, [actor.userId, actor.employeeId, `concurrency.rep.${ordinal}`]);
    await db.query(`
      INSERT INTO user_roles (user_id, role_id, app_code, valid_from)
      VALUES ($1, $2, 'rep-android', NOW() - INTERVAL '1 minute')
    `, [actor.userId, ids.repRole]);
    await db.query(`
      INSERT INTO app_access (user_id, app_code, enabled, changed_at)
      VALUES ($1, 'rep-android', TRUE, NOW())
    `, [actor.userId]);
    await db.query(`
      INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_at, created_at)
      VALUES ($1, $2, 'rep-android', 'android', $3, 'approved', NOW(), NOW())
    `, [actor.deviceId, actor.userId, `synthetic-concurrency-${ordinal}`]);
    await db.query(`
      INSERT INTO sessions (id, user_id, device_id, token_hash, issued_at, expires_at)
      VALUES ($1, $2, $3, $4, NOW(), NOW() + INTERVAL '1 day')
    `, [actor.sessionId, actor.userId, actor.deviceId, createHash('sha256').update(randomUUID()).digest('hex')]);
    await db.query(`
      INSERT INTO machines (id, client_id, code, maintenance_note, status, created_at, updated_at)
      VALUES ($1, $2, $3, '', 'active', NOW(), NOW())
    `, [actor.machineId, concurrencyClientId, `CONC-REP-MACHINE-${ordinal}`]);
    actor.principal = Object.freeze({
      userId: actor.userId, employeeId: actor.employeeId, deviceId: actor.deviceId, sessionId: actor.sessionId,
      appCode: 'rep-android', role: 'rep', permissionCodes: ['machine.update', 'sync.pull'], online: false
    });
    concurrencyActors.push(actor);
  }

  const backendPids = new Set();
  let activeConcurrentHandlers = 0;
  let peakConcurrentHandlers = 0;
  let releaseConcurrentHandlers;
  let concurrencyTimeout;
  const allConcurrentHandlers = new Promise((resolve) => { releaseConcurrentHandlers = resolve; });
  const concurrencyTimeoutError = new Promise((_, reject) => {
    concurrencyTimeout = setTimeout(() => reject(new Error('ten representative operations did not overlap within five seconds')), 5_000);
  });
  const concurrencyResults = await Promise.all(concurrencyActors.map((actor, index) => {
    const envelope = {
      operationId: actor.operationId, entityType: 'machine', entityId: actor.machineId,
      baseVersion: 1, schemaVersion: 1, occurredAt: new Date().toISOString()
    };
    const payload = { maintenanceNote: `synthetic PostgreSQL concurrency ${index + 1}` };
    return applyOperation(db, actor.principal, envelope, payload, 'machine.update', async (tx, context) => {
      activeConcurrentHandlers += 1;
      peakConcurrentHandlers = Math.max(peakConcurrentHandlers, activeConcurrentHandlers);
      try {
        const backend = await tx.query('SELECT pg_backend_pid()::int AS pid');
        backendPids.add(backend.rows[0].pid);
        if (activeConcurrentHandlers === 10) {
          clearTimeout(concurrencyTimeout);
          releaseConcurrentHandlers();
        }
        await Promise.race([allConcurrentHandlers, concurrencyTimeoutError]);
        const updated = await tx.query(`
          UPDATE machines SET maintenance_note=$1, version=version+1
          WHERE id=$2 AND version=$3 RETURNING version
        `, [payload.maintenanceNote, context.entityId, context.baseVersion]);
        assert.equal(updated.rows.length, 1);
        return { status: 'applied', entityVersion: updated.rows[0].version };
      } finally {
        activeConcurrentHandlers -= 1;
      }
    });
  }));
  assert.equal(concurrencyResults.length, 10);
  assert.ok(concurrencyResults.every((result) => result.status === 'applied' && result.entityVersion === 2));
  assert.equal(backendPids.size, 10, 'ten concurrent operations must use ten PostgreSQL backend sessions');
  assert.equal(peakConcurrentHandlers, 10, 'all ten transaction handlers must overlap');
  const actorPulls = await Promise.all(concurrencyActors.map((actor) =>
    pullOperationOutcomes(db, actor.principal, { cursor: '0', limit: 10 })));
  assert.ok(actorPulls.every((page, index) => page.changes.length === 1
    && page.changes[0].operationId === concurrencyActors[index].operationId
    && page.changes[0].resultState === 'applied'));

  const sharedMachineId = randomUUID();
  const sharedOperationIds = [randomUUID(), randomUUID()];
  await db.query(`
    INSERT INTO machines (id, client_id, code, maintenance_note, status, created_at, updated_at)
    VALUES ($1, $2, 'CONC-REP-MACHINE-SHARED', '', 'active', NOW(), NOW())
  `, [sharedMachineId, concurrencyClientId]);
  const sharedResults = await Promise.all(concurrencyActors.slice(0, 2).map((actor, index) => {
    const envelope = {
      operationId: sharedOperationIds[index], entityType: 'machine', entityId: sharedMachineId,
      baseVersion: 1, schemaVersion: 1, occurredAt: new Date().toISOString()
    };
    const payload = { maintenanceNote: `synthetic shared-machine contender ${index + 1}` };
    return applyOperation(db, actor.principal, envelope, payload, 'machine.update', async (tx, context) => {
      const current = await tx.query('SELECT version FROM machines WHERE id=$1 FOR UPDATE', [context.entityId]);
      if (current.rows[0]?.version !== context.baseVersion) {
        return {
          status: 'conflict', currentVersion: current.rows[0]?.version ?? 0,
          currentValue: { version: current.rows[0]?.version ?? 0 },
          proposedValue: { baseVersion: context.baseVersion, maintenanceNote: payload.maintenanceNote }
        };
      }
      const updated = await tx.query(
        'UPDATE machines SET maintenance_note=$1, version=version+1 WHERE id=$2 AND version=$3 RETURNING version',
        [payload.maintenanceNote, context.entityId, context.baseVersion]
      );
      assert.equal(updated.rows.length, 1);
      return { status: 'applied', entityVersion: updated.rows[0].version };
    });
  }));
  assert.deepEqual(sharedResults.map((result) => result.status).sort(), ['applied', 'conflict']);
  assert.equal((await db.query('SELECT version FROM machines WHERE id=$1', [sharedMachineId])).rows[0].version, 2);
  assert.deepEqual((await db.query(`
    SELECT result_state FROM sync_receipts WHERE operation_id = ANY($1::uuid[]) ORDER BY result_state
  `, [sharedOperationIds])).rows.map((row) => row.result_state), ['applied', 'conflict']);
  const sharedActorPulls = await Promise.all(concurrencyActors.slice(0, 2).map((actor) =>
    pullOperationOutcomes(db, actor.principal, { cursor: '0', limit: 10 })));
  assert.ok(sharedActorPulls.every((page, index) => page.changes.length === 2
    && page.changes.some((change) => change.operationId === sharedOperationIds[index]
      && change.resultState === sharedResults[index].status)
    && page.changes.every((change) => change.operationId === concurrencyActors[index].operationId
      || sharedOperationIds.includes(change.operationId))));
  await db.query('UPDATE employees SET status=\'inactive\' WHERE id = ANY($1::uuid[])', [concurrencyActors.map((actor) => actor.employeeId)]);
  await db.query('UPDATE users SET status=\'disabled\' WHERE id = ANY($1::uuid[])', [concurrencyActors.map((actor) => actor.userId)]);

  const maintenanceCycleId = randomUUID();
  const maintenanceCycleEnvelope = {
    operationId: randomUUID(), entityType: 'maintenance_cycle', entityId: maintenanceCycleId,
    baseVersion: null, schemaVersion: 1, occurredAt: new Date().toISOString()
  };
  const createCycleResponse = await callApi(api, {
    url: '/api/v3/sync/push', headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'maintenance.cycle.create', envelope: maintenanceCycleEnvelope, payload: { clientId: maintenanceIds.client, month } }] }
  });
  assert.equal(createCycleResponse.body.results[0].response.status, 'applied');
  const syncPull = await callApi(api, {
    method: 'GET', url: '/api/v3/sync/pull?cursor=0&limit=100',
    headers: { authorization: `Bearer ${admin.accessToken}` }
  });
  assert.equal(syncPull.statusCode, 200);
  const pulledCycle = syncPull.body.changes.find((event) => event.operationId === maintenanceCycleEnvelope.operationId);
  assert.ok(pulledCycle);
  assert.equal(pulledCycle.resultState, 'applied');
  assert.equal(pulledCycle.entityType, 'maintenance_cycle');
  assert.equal(pulledCycle.entityVersion, 1);
  assert.equal(syncPull.body.hasMore, false);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM sync_pull_events WHERE actor_id=$1', [adminPrincipal.userId])).rows[0].count, syncPull.body.changes.length);
  const repSyncPull = await callApi(api, {
    method: 'GET', url: '/api/v3/sync/pull?cursor=0&limit=100',
    headers: { authorization: `Bearer ${rep.accessToken}` }
  });
  assert.equal(repSyncPull.statusCode, 200);
  assert.equal(repSyncPull.body.changes.some((event) => event.operationId === maintenanceCycleEnvelope.operationId), false);
  const auditFeed = await callApi(api, {
    method: 'GET', url: '/api/v3/admin/audit?entityType=maintenance_cycle&limit=2',
    headers: { authorization: `Bearer ${admin.accessToken}` }
  });
  assert.equal(auditFeed.statusCode, 200);
  assert.equal(auditFeed.body.events[0].action, 'maintenance.cycle.created');
  assert.equal(auditFeed.body.events[0].actorId, adminPrincipal.userId);
  const repAuditFeed = await callApi(api, {
    method: 'GET', url: '/api/v3/admin/audit',
    headers: { authorization: `Bearer ${rep.accessToken}` }
  });
  assert.equal(repAuditFeed.statusCode, 403);
  const createCycleReplay = await callApi(api, {
    url: '/api/v3/sync/push', headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'maintenance.cycle.create', envelope: maintenanceCycleEnvelope, payload: { clientId: maintenanceIds.client, month } }] }
  });
  assert.equal(createCycleReplay.body.results[0].response.duplicate, true);

  const maintenanceOrderId = randomUUID();
  const publishEnvelope = {
    operationId: randomUUID(), entityType: 'maintenance_order', entityId: maintenanceOrderId,
    baseVersion: null, schemaVersion: 1, occurredAt: new Date().toISOString()
  };
  const publishPayload = {
    cycleId: maintenanceCycleId, areaId: maintenanceIds.area,
    repEmployeeId: ids.repEmployee, note: 'Synthetic access note'
  };
  const publishResponse = await callApi(api, {
    url: '/api/v3/sync/push', headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'maintenance.area.publish', envelope: publishEnvelope, payload: publishPayload }] }
  });
  assert.equal(publishResponse.body.results[0].response.status, 'applied');
  const duplicatePublish = await sendAdminOperation('maintenance.area.publish', 'maintenance_order', publishPayload, maintenanceOrderId);
  assert.equal(duplicatePublish.result.response.status, 'applied');
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM maintenance_cards WHERE order_id=$1', [maintenanceOrderId])).rows[0].count, 1);

  const maintenanceCardId = (await db.query('SELECT id FROM maintenance_cards WHERE order_id=$1', [maintenanceOrderId])).rows[0].id;
  const repWorkFeed = await callApi(api, {
    method: 'GET', url: '/api/v3/rep/maintenance-work?limit=1',
    headers: { authorization: `Bearer ${rep.accessToken}` }
  });
  assert.equal(repWorkFeed.statusCode, 200);
  assert.equal(repWorkFeed.body.items.length, 1);
  assert.equal(repWorkFeed.body.items[0].cardId, maintenanceCardId);
  assert.equal(repWorkFeed.body.items[0].cycleId, maintenanceCycleId);
  assert.equal(repWorkFeed.body.items[0].cardStatus, 'assigned');
  assert.equal(repWorkFeed.body.items[0].client.code, 'CIB');
  assert.equal(repWorkFeed.body.items[0].area.name, 'Synthetic area');
  assert.equal(repWorkFeed.body.items[0].machine.code, 'SYNTHETIC-MNT-ATM');
  assert.equal(repWorkFeed.body.items[0].activeVisit, null);
  assert.doesNotMatch(JSON.stringify(repWorkFeed.body), /Synthetic access note/);
  assert.equal(repWorkFeed.body.hasMore, false);
  const visitId = randomUUID();
  const visitStartEnvelope = {
    operationId: randomUUID(), entityType: 'visit', entityId: visitId,
    baseVersion: null, schemaVersion: 1, occurredAt: new Date().toISOString()
  };
  const visitStart = await callApi(api, {
    url: '/api/v3/sync/push', headers: { authorization: `Bearer ${rep.accessToken}` },
    body: { operations: [{ command: 'maintenance.visit.start', envelope: visitStartEnvelope, payload: { cardId: maintenanceCardId } }] }
  });
  assert.equal(visitStart.body.results[0].response.status, 'applied', JSON.stringify(visitStart.body.results[0]));
  const visitStartReceipt = await callApi(api, {
    method: 'GET', url: '/api/v3/sync/operations/' + visitStartEnvelope.operationId,
    headers: { authorization: `Bearer ${rep.accessToken}` }
  });
  assert.equal(visitStartReceipt.statusCode, 200);
  assert.equal(visitStartReceipt.body.receipt.status, 'applied');
  assert.equal(visitStartReceipt.body.receipt.result.entityId, visitId);
  assert.equal(Object.hasOwn(visitStartReceipt.body.receipt.result, 'payload'), false);
  const otherDeviceReceipt = await callApi(api, {
    method: 'GET', url: '/api/v3/sync/operations/' + visitStartEnvelope.operationId,
    headers: { authorization: `Bearer ${admin.accessToken}` }
  });
  assert.equal(otherDeviceReceipt.statusCode, 404);
  const visitFinishEnvelope = {
    operationId: randomUUID(), entityType: 'visit', entityId: visitId,
    baseVersion: 1, schemaVersion: 1, occurredAt: new Date().toISOString()
  };
  const visitFinish = await callApi(api, {
    url: '/api/v3/sync/push', headers: { authorization: `Bearer ${rep.accessToken}` },
    body: { operations: [{
      command: 'maintenance.visit.finish', envelope: visitFinishEnvelope,
      payload: {
        visitId, outcome: 'no_access', permitRequired: true,
        reasons: [{ reasonVersionId: maintenanceIds.reasonVersion, actionTypeId: maintenanceIds.actionType }],
        publicReason: 'Synthetic locked door', privateNote: 'Synthetic permit follow-up'
      }
    }] }
  });
  assert.equal(visitFinish.body.results[0].response.status, 'applied');
  const finishedMaintenanceCard = (await db.query('SELECT status, permit_required FROM maintenance_cards WHERE id=$1', [maintenanceCardId])).rows[0];
  assert.equal(finishedMaintenanceCard.status, 'deferred');
  assert.equal(finishedMaintenanceCard.permit_required, true);
  const expectedFollowUpMonth = (await db.query("SELECT to_char(($1 || '-01')::date + INTERVAL '1 month', 'YYYY-MM') AS month", [month])).rows[0].month;
  const savedFollowUp = (await db.query('SELECT due_month, follow_up_text FROM follow_ups WHERE source_visit_id=$1', [visitId])).rows[0];
  assert.equal(savedFollowUp.due_month, expectedFollowUpMonth);
  assert.equal(savedFollowUp.follow_up_text, 'Synthetic permit follow-up');
  const reopenEnvelope = {
    operationId: randomUUID(), entityType: 'maintenance_card', entityId: maintenanceCardId,
    baseVersion: 1, schemaVersion: 1, occurredAt: new Date().toISOString()
  };
  const reopenResponse = await callApi(api, {
    url: '/api/v3/sync/push', headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'maintenance.card.reopen', envelope: reopenEnvelope, payload: { cardId: maintenanceCardId, reason: 'Synthetic new visit requested' } }] }
  });
  assert.equal(reopenResponse.body.results[0].response.status, 'applied');
  assert.equal((await db.query('SELECT status FROM maintenance_orders WHERE id=$1', [maintenanceOrderId])).rows[0].status, 'reopened');

  const advanceOperation = {
    operationId: randomUUID(), entityType: 'advance', entityId: randomUUID(),
    baseVersion: null, schemaVersion: 1, occurredAt: new Date().toISOString()
  };
  const advanceRequest = {
    employeeId: ids.repEmployee, amountPiasters: 300000, firstDueMonth: month,
    mode: 'fixed_installment_count', installmentCount: 3, reason: 'Synthetic integration advance'
  };
  const advancePush = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'employee.advance.issue', envelope: advanceOperation, payload: advanceRequest }] }
  });
  assert.ok(advancePush.body.results[0]?.response, `advance API result: ${JSON.stringify(advancePush.body.results[0])}`);
  assert.equal(advancePush.body.results[0].response.status, 'applied');
  const advanceReplay = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'employee.advance.issue', envelope: advanceOperation, payload: advanceRequest }] }
  });
  assert.equal(advanceReplay.body.results[0].response.duplicate, true);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM advance_installments WHERE advance_id=$1', [advanceOperation.entityId])).rows[0].count, 3);
  assert.equal((await db.query("SELECT SUM(amount_piasters)::bigint AS piasters FROM treasury_entries WHERE status='posted' AND direction='out'")).rows[0].piasters, '300000');

  const payrollRunId = randomUUID();
  const prepareEnvelope = {
    operationId: randomUUID(), entityType: 'payroll_run', entityId: payrollRunId,
    baseVersion: null, schemaVersion: 1, occurredAt: new Date().toISOString()
  };
  const preparePayload = { month };
  const preparePush = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'payroll.run.prepare', envelope: prepareEnvelope, payload: preparePayload }] }
  });
  assert.equal(preparePush.body.results[0].response.status, 'applied', JSON.stringify(preparePush.body.results[0]));
  const prepareReplay = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'payroll.run.prepare', envelope: prepareEnvelope, payload: preparePayload }] }
  });
  assert.equal(prepareReplay.body.results[0].response.duplicate, true);
  const preparedLines = await db.query('SELECT id, employee_id, basic_piasters, advance_piasters, net_piasters, snapshot FROM payroll_lines WHERE payroll_run_id=$1', [payrollRunId]);
  assert.equal(preparedLines.rows.length, 3);
  const payrollLines = Object.fromEntries(preparedLines.rows.map((line) => [line.employee_id, line]));
  assert.equal(payrollLines[ids.repEmployee].basic_piasters, '600000');
  assert.equal(payrollLines[ids.repEmployee].advance_piasters, '100000');
  assert.equal(payrollLines[ids.repEmployee].net_piasters, '510000');
  assert.equal(payrollLines[ids.repEmployee].snapshot.netBeforeAdvancePiasters, 610000);
  assert.equal(payrollLines[ids.repEmployee].snapshot.absenceDeductionPiasters, 30000);
  assert.equal(payrollLines[ids.repEmployee].snapshot.overtimePiasters, 20000);
  assert.equal(payrollLines[ids.repEmployee].snapshot.bonusPiasters, 30000);
  assert.equal(payrollLines[ids.repEmployee].snapshot.cashDeductionsPiasters, 10000);
  assert.equal(payrollLines[ids.repEmployee].snapshot.advanceApplications[0].advanceId, advanceOperation.entityId);
  assert.equal(payrollLines[ids.adminEmployee].net_piasters, '150000');
  assert.equal(payrollLines[ids.extraPayrollEmployee].net_piasters, '300000');

  const payrollApprovalEnvelope = {
    operationId: randomUUID(), entityType: 'payroll_run', entityId: payrollRunId,
    baseVersion: 1, schemaVersion: 1, occurredAt: new Date().toISOString()
  };
  const payrollApprovalPayload = { payrollRunId };
  const approvalPush = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'payroll.run.approve', envelope: payrollApprovalEnvelope, payload: payrollApprovalPayload }] }
  });
  assert.equal(approvalPush.body.results[0].response.status, 'applied');
  const approvalReplay = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'payroll.run.approve', envelope: payrollApprovalEnvelope, payload: payrollApprovalPayload }] }
  });
  assert.equal(approvalReplay.body.results[0].response.duplicate, true);
  assert.equal((await db.query('SELECT status FROM payroll_runs WHERE id=$1', [payrollRunId])).rows[0].status, 'approved');
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM advance_events WHERE advance_id=$1 AND event_type='payroll_applied'", [advanceOperation.entityId])).rows[0].count, 1);
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM advance_installments WHERE advance_id=$1 AND status='paid'", [advanceOperation.entityId])).rows[0].count, 1);

  const repPayrollLineId = payrollLines[ids.repEmployee].id;
  const adminPayrollLineId = payrollLines[ids.adminEmployee].id;
  const extraPayrollLineId = payrollLines[ids.extraPayrollEmployee].id;
  const payment1 = { operationId: randomUUID(), entityType: 'payroll_line', entityId: repPayrollLineId, baseVersion: 1, schemaVersion: 1, occurredAt: new Date().toISOString() };
  const payment1Payload = { payrollLineId: repPayrollLineId, amountPiasters: 200000 };
  const payment1Push = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'payroll.payment.create', envelope: payment1, payload: payment1Payload }] }
  });
  assert.equal(payment1Push.body.results[0].response.status, 'applied');
  const payment1Replay = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'payroll.payment.create', envelope: payment1, payload: payment1Payload }] }
  });
  assert.equal(payment1Replay.body.results[0].response.duplicate, true);
  const payment2 = { operationId: randomUUID(), entityType: 'payroll_line', entityId: repPayrollLineId, baseVersion: 1, schemaVersion: 1, occurredAt: new Date().toISOString() };
  const payment2Push = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'payroll.payment.create', envelope: payment2, payload: { payrollLineId: repPayrollLineId, amountPiasters: 150000 } }] }
  });
  assert.equal(payment2Push.body.results[0].response.status, 'applied');
  const payment3 = { operationId: randomUUID(), entityType: 'payroll_line', entityId: repPayrollLineId, baseVersion: 1, schemaVersion: 1, occurredAt: new Date().toISOString() };
  const payment3Push = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'payroll.payment.create', envelope: payment3, payload: { payrollLineId: repPayrollLineId, amountPiasters: 160000 } }] }
  });
  assert.equal(payment3Push.body.results[0].response.status, 'applied');
  assert.equal((await db.query('SELECT status FROM payroll_runs WHERE id=$1', [payrollRunId])).rows[0].status, 'partially_paid');

  const adminPayment = { operationId: randomUUID(), entityType: 'payroll_line', entityId: adminPayrollLineId, baseVersion: 1, schemaVersion: 1, occurredAt: new Date().toISOString() };
  const adminPaymentPush = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'payroll.payment.create', envelope: adminPayment, payload: { payrollLineId: adminPayrollLineId, amountPiasters: 150000 } }] }
  });
  assert.equal(adminPaymentPush.body.results[0].response.status, 'applied');

  const insufficientPayment = { operationId: randomUUID(), entityType: 'payroll_line', entityId: extraPayrollLineId, baseVersion: 1, schemaVersion: 1, occurredAt: new Date().toISOString() };
  const rejectedCashPayment = await callApi(api, {
    url: '/api/v3/sync/push',
    headers: { authorization: `Bearer ${admin.accessToken}` },
    body: { operations: [{ command: 'payroll.payment.create', envelope: insufficientPayment, payload: { payrollLineId: extraPayrollLineId, amountPiasters: 150000 } }] }
  });
  assert.equal(rejectedCashPayment.body.results[0].response.status, 'rejected');
  assert.equal(rejectedCashPayment.body.results[0].response.errorCode, 'TREASURY_INSUFFICIENT');
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM payroll_payments WHERE payroll_line_id=$1', [extraPayrollLineId])).rows[0].count, 0);
  assert.equal((await db.query("SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END), 0)::bigint AS balance FROM treasury_entries WHERE status='posted'")).rows[0].balance, '100000');

  const receiptPayload = { amountPiasters: 50000, receivedDate: `${month}-10`, source: 'Synthetic receipt', reference: 'IT-REC-001' };
  const receipt = await sendAdminOperation('treasury.receipt.create', 'receipt', receiptPayload);
  assert.equal(receipt.result.response.status, 'applied');
  assert.equal((await replayAdminOperation('treasury.receipt.create', receipt.envelope, receiptPayload)).response.duplicate, true);
  const expensePayload = {
    amountPiasters: 55000, spentDate: `${month}-11`, categoryId: financeIds.expenseCategory,
    costCenterId: financeIds.costCenter, description: 'Synthetic operating expense'
  };
  const expense = await sendAdminOperation('treasury.expense.create', 'expense', expensePayload);
  assert.equal(expense.result.response.status, 'applied');
  assert.equal((await replayAdminOperation('treasury.expense.create', expense.envelope, expensePayload)).response.duplicate, true);
  const overdrawExpense = await sendAdminOperation('treasury.expense.create', 'expense', {
    ...expensePayload, amountPiasters: 200000, description: 'Synthetic overdraw probe'
  });
  assert.equal(overdrawExpense.result.response.status, 'rejected');
  assert.equal(overdrawExpense.result.response.errorCode, 'TREASURY_INSUFFICIENT');
  const transferInPayload = { direction: 'in', amountPiasters: 30000, transferDate: `${month}-12`, reference: 'IT-XFER-001' };
  const transferIn = await sendAdminOperation('treasury.transfer.create', 'treasury_transfer', transferInPayload);
  assert.equal(transferIn.result.response.status, 'applied');
  assert.equal((await replayAdminOperation('treasury.transfer.create', transferIn.envelope, transferInPayload)).response.duplicate, true);
  const transferOut = await sendAdminOperation('treasury.transfer.create', 'treasury_transfer', {
    direction: 'out', amountPiasters: 30000, transferDate: `${month}-13`, reference: 'IT-XFER-RETURN-001'
  });
  assert.equal(transferOut.result.response.status, 'applied');
  const overReturn = await sendAdminOperation('treasury.transfer.create', 'treasury_transfer', {
    direction: 'out', amountPiasters: 1, transferDate: `${month}-14`, reference: 'IT-XFER-OVER-RETURN'
  });
  assert.equal(overReturn.result.response.status, 'rejected');
  assert.equal(overReturn.result.response.errorCode, 'TRANSFER_RETURN_EXCEEDS_FUNDING');
  const cibPayload = {
    clientId: cibClientId, month, amountPiasters: 10001, receivedDate: `${month}-12`,
    sourceReference: 'Synthetic monthly CIB', destination: 'main_account'
  };
  const cibRevenue = await sendAdminOperation('maintenance.cib-revenue.record', 'maintenance_revenue', cibPayload);
  assert.equal(cibRevenue.result.response.status, 'applied');
  assert.equal((await replayAdminOperation('maintenance.cib-revenue.record', cibRevenue.envelope, cibPayload)).response.duplicate, true);
  const cibAllocations = await db.query(`
    SELECT machine_id, allocated_piasters::bigint AS amount, weight::text AS weight
    FROM revenue_allocations WHERE revenue_id=$1 ORDER BY machine_id
  `, [cibRevenue.entityId]);
  assert.deepEqual(cibAllocations.rows.map((row) => row.amount), ['5001', '5000']);
  assert.deepEqual(cibAllocations.rows.map((row) => row.weight), ['0.500000', '0.500000']);
  assert.ok(cibAllocations.rows.every((row) => row.machine_id !== pendingMachineId));
  const emptyCibPayload = {
    clientId: financeIds.emptyClient, month, amountPiasters: 5000, receivedDate: `${month}-12`,
    sourceReference: 'Synthetic unallocated CIB', destination: 'operating_treasury'
  };
  const emptyCibRevenue = await sendAdminOperation('maintenance.cib-revenue.record', 'maintenance_revenue', emptyCibPayload);
  assert.equal(emptyCibRevenue.result.response.status, 'applied');
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM revenue_allocations WHERE revenue_id=$1', [emptyCibRevenue.entityId])).rows[0].count, 0);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM receipts WHERE operation_id=$1 AND method=\'cib\' AND treasury_entry_id IS NULL', [cibRevenue.envelope.operationId])).rows[0].count, 1);
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM treasury_entries WHERE kind='cib_revenue'")).rows[0].count, 1);
  assert.equal((await db.query("SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END), 0)::bigint AS balance FROM treasury_entries WHERE status='posted'")).rows[0].balance, '100000');
  assert.equal((await db.query('SELECT COALESCE(SUM(credit_piasters), 0)::bigint AS amount FROM journal_lines WHERE account_id=$1', [financeIds.revenueAccount])).rows[0].amount, '65001');
  assert.equal((await db.query('SELECT COALESCE(SUM(debit_piasters), 0)::bigint AS amount FROM journal_lines WHERE account_id=$1', [financeIds.primaryBankAccount])).rows[0].amount, '10001');
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM expenses WHERE operation_id=$1', [expense.envelope.operationId])).rows[0].count, 1);

  const concurrentAdvances = await Promise.allSettled([ids.repEmployee, ids.adminEmployee].map((employeeId) => issueEmployeeAdvance(db, {
    userId: ids.adminUser,
    role: 'admin',
    requiredPermission: 'payroll.manage',
    operationId: randomUUID(),
    entityId: randomUUID()
  }, {
    employeeId,
    amountPiasters: 80000,
    firstDueMonth: month,
    mode: 'first_available_salary',
    reason: 'Synthetic concurrent treasury test'
  })));
  assert.equal(concurrentAdvances.filter((result) => result.status === 'fulfilled').length, 1);
  const rejectedAdvance = concurrentAdvances.find((result) => result.status === 'rejected');
  assert.equal(rejectedAdvance.reason.code, 'TREASURY_INSUFFICIENT');
  assert.equal((await db.query("SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END), 0)::bigint AS balance FROM treasury_entries WHERE status='posted'")).rows[0].balance, '20000');
  const ledgerBalance = await db.query('SELECT COALESCE(SUM(debit_piasters), 0)::bigint AS debits, COALESCE(SUM(credit_piasters), 0)::bigint AS credits FROM journal_lines');
  assert.equal(ledgerBalance.rows[0].debits, ledgerBalance.rows[0].credits);

  const inventoryDate = `${month}-01`;
  const inventoryWarehouseCreate = await sendAdminOperation('inventory.warehouse.create', 'warehouse', {
    code: 'TEST-MAINTENANCE-STOCK', name: 'Synthetic maintenance stock', location: 'Loopback test only'
  }, financeIds.inventoryWarehouse);
  assert.equal(inventoryWarehouseCreate.result.response.status, 'applied');
  const inventoryWireCreate = await sendAdminOperation('inventory.material.create', 'material', {
    code: 'TEST-WIRE-M', name: 'Synthetic wire', unit: 'meter'
  }, financeIds.inventoryWire);
  assert.equal(inventoryWireCreate.result.response.status, 'applied');
  const inventoryConnectorCreate = await sendAdminOperation('inventory.material.create', 'material', {
    code: 'TEST-CONNECTOR-PC', name: 'Synthetic connector', unit: 'piece'
  }, financeIds.inventoryConnector);
  assert.equal(inventoryConnectorCreate.result.response.status, 'applied');
  const inventoryReferencePrice = await sendAdminOperation('inventory.reference-price.set', 'material_price', {
    materialId: financeIds.inventoryWire, unit: 'meter', pricePiasters: 150, reason: 'Synthetic market quote'
  }, financeIds.inventoryReferencePrice);
  assert.equal(inventoryReferencePrice.result.response.status, 'applied');
  const invalidCatalogUnit = await sendAdminOperation('inventory.material.create', 'material', {
    code: 'TEST-BAD-UNIT', name: 'Rejected synthetic item', unit: 'meter-square'
  });
  assert.equal(invalidCatalogUnit.result.response.status, 'rejected');
  assert.equal(invalidCatalogUnit.result.response.errorCode, 'INVENTORY_UNIT_INVALID');
  await db.query(`INSERT INTO maintenance_cycles (id, client_id, month, status, created_at, created_by)
    VALUES ($1,$2,$3,'open',NOW(),$4)`, [financeIds.inventoryCycle, financeIds.emptyClient, month, ids.adminUser]);
  await db.query(`INSERT INTO maintenance_orders (id, cycle_id, status, opened_at, created_at, created_by)
    VALUES ($1,$2,'in_progress',NOW(),NOW(),$3)`, [financeIds.inventoryOrder, financeIds.inventoryCycle, ids.adminUser]);

  const cashCustodyOpen = await sendAdminOperation('custody.account.open', 'custody_account', {
    employeeId: ids.repEmployee, kind: 'cash'
  }, financeIds.cashCustodyAccount);
  assert.equal(cashCustodyOpen.result.response.status, 'applied');
  const materialCustodyOpen = await sendAdminOperation('custody.account.open', 'custody_account', {
    employeeId: ids.repEmployee, kind: 'material'
  }, financeIds.materialCustodyAccount);
  assert.equal(materialCustodyOpen.result.response.status, 'applied');

  const inventoryPurchasePayload = {
    warehouseId: financeIds.inventoryWarehouse, purchaseDate: inventoryDate, paidFrom: 'treasury',
    lines: [{ materialId: financeIds.inventoryWire, quantity: '10', unit: 'meter', unitCostPiasters: 100 }]
  };
  const inventoryPurchase = await sendAdminOperation('inventory.purchase.create', 'purchase', inventoryPurchasePayload, financeIds.inventoryPurchase);
  assert.equal(inventoryPurchase.result.response.status, 'applied');
  const inventoryPurchaseReplay = await replayAdminOperation('inventory.purchase.create', inventoryPurchase.envelope, inventoryPurchasePayload);
  assert.equal(inventoryPurchaseReplay.response.duplicate, true);

  const cashAdvancePayload = { custodyAccountId: financeIds.cashCustodyAccount, amountPiasters: 1000, issueDate: inventoryDate };
  const cashAdvance = await sendAdminOperation('custody.cash.advance', 'custody_movement', cashAdvancePayload, financeIds.custodyAdvance);
  assert.equal(cashAdvance.result.response.status, 'applied');
  const custodyPurchasePayload = {
    warehouseId: financeIds.inventoryWarehouse, purchaseDate: inventoryDate, paidFrom: 'custody', custodyAccountId: financeIds.cashCustodyAccount,
    lines: [{ materialId: financeIds.inventoryConnector, quantity: '1', unit: 'piece', unitCostPiasters: 350 }]
  };
  const custodyPurchase = await sendAdminOperation('inventory.purchase.create', 'purchase', custodyPurchasePayload, financeIds.custodyPurchase);
  assert.equal(custodyPurchase.result.response.status, 'applied');
  const cashReturn = await sendAdminOperation('custody.cash.return', 'custody_movement', {
    custodyAccountId: financeIds.cashCustodyAccount, amountPiasters: 200, returnDate: inventoryDate
  }, financeIds.cashCustodyReturn);
  assert.equal(cashReturn.result.response.status, 'applied');
  assert.equal((await db.query(`
    SELECT SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END)::bigint AS balance
    FROM custody_movements WHERE custody_account_id=$1
  `, [financeIds.cashCustodyAccount])).rows[0].balance, '450');

  const materialIssuePayload = {
    custodyAccountId: financeIds.materialCustodyAccount, warehouseId: financeIds.inventoryWarehouse,
    materialId: financeIds.inventoryWire, quantity: '10', movementDate: inventoryDate
  };
  const materialIssue = await sendAdminOperation('custody.material.issue', 'custody_movement', materialIssuePayload, financeIds.materialIssue);
  assert.equal(materialIssue.result.response.status, 'applied');
  const materialUsePayload = {
    custodyAccountId: financeIds.materialCustodyAccount, materialId: financeIds.inventoryWire,
    quantity: '4', movementDate: inventoryDate, maintenanceOrderId: financeIds.inventoryOrder, costCenterId: financeIds.costCenter
  };
  const materialUse = await sendAdminOperation('custody.material.consume', 'custody_movement', materialUsePayload, financeIds.materialUse);
  assert.equal(materialUse.result.response.status, 'applied');
  const materialReturn = await sendAdminOperation('custody.material.return', 'custody_movement', {
    custodyAccountId: financeIds.materialCustodyAccount, warehouseId: financeIds.inventoryWarehouse,
    materialId: financeIds.inventoryWire, quantity: '2', movementDate: inventoryDate, maintenanceOrderId: financeIds.inventoryOrder
  }, financeIds.materialReturn);
  assert.equal(materialReturn.result.response.status, 'applied');
  const materialBalances = await db.query(`
    SELECT (SELECT SUM(quantity_delta)::text FROM stock_movements WHERE warehouse_id=$1 AND material_id=$2) AS central_quantity,
           (SELECT SUM(CASE WHEN direction='in' THEN quantity ELSE -quantity END)::text FROM custody_movements WHERE custody_account_id=$3 AND material_id=$2) AS custody_quantity
  `, [financeIds.inventoryWarehouse, financeIds.inventoryWire, financeIds.materialCustodyAccount]);
  assert.equal(materialBalances.rows[0].central_quantity, '2.0000');
  assert.equal(materialBalances.rows[0].custody_quantity, '4.0000');
  const inventoryOverview = await callApi(api, {
    method: 'GET', url: '/api/v3/inventory/overview', headers: { authorization: `Bearer ${admin.accessToken}` }
  });
  assert.equal(inventoryOverview.statusCode, 200);
  assert.equal(inventoryOverview.body.stockBalances.find((row) => row.materialId === financeIds.inventoryWire && row.warehouseId === financeIds.inventoryWarehouse)?.quantity, '2.0000');
  assert.equal(inventoryOverview.body.custodyMaterials.find((row) => row.custodyAccountId === financeIds.materialCustodyAccount && row.materialId === financeIds.inventoryWire)?.quantity, '4.0000');
  assert.equal(inventoryOverview.body.custodyAccounts.find((row) => row.id === financeIds.cashCustodyAccount)?.cashBalancePiasters, '450');
  assert.ok(inventoryOverview.body.references.materials.some((row) => row.id === financeIds.inventoryWire));
  assert.ok(inventoryOverview.body.references.warehouses.some((row) => row.id === financeIds.inventoryWarehouse));
  assert.equal(inventoryOverview.body.lastReferencePrices.find((row) => row.materialId === financeIds.inventoryWire)?.pricePiasters, '150');
  assert.equal((await callApi(api, {
    method: 'GET', url: '/api/v3/inventory/overview', headers: { authorization: `Bearer ${rep.accessToken}` }
  })).statusCode, 403);
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM journal_entries WHERE source_type='maintenance_material_consumption' AND source_id=$1", [financeIds.inventoryOrder])).rows[0].count, 1);
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM expenses e JOIN purchases p ON p.operation_id=e.operation_id")).rows[0].count, 0);
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM treasury_entries WHERE kind='inventory_purchase'")).rows[0].count, 1);
  const inventoryTreasuryBalance = await db.query("SELECT SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END)::bigint AS balance FROM treasury_entries WHERE status='posted'");
  assert.equal(inventoryTreasuryBalance.rows[0].balance, '18200');
  const inventoryLedgerBalance = await db.query('SELECT SUM(debit_piasters)::bigint AS debits, SUM(credit_piasters)::bigint AS credits FROM journal_lines');
  assert.equal(inventoryLedgerBalance.rows[0].debits, inventoryLedgerBalance.rows[0].credits);
  for (const operation of [inventoryWarehouseCreate, inventoryWireCreate, inventoryConnectorCreate, inventoryReferencePrice, cashCustodyOpen, materialCustodyOpen,
    inventoryPurchase, cashAdvance, custodyPurchase, cashReturn, materialIssue, materialUse, materialReturn]) {
    const evidence = await db.query(`
      SELECT (SELECT COUNT(*)::int FROM sync_receipts WHERE operation_id=$1) AS receipts,
             (SELECT COUNT(*)::int FROM sync_pull_events WHERE operation_id=$1) AS pull_events,
             (SELECT COUNT(*)::int FROM audit_log WHERE operation_id=$1) AS audit_events
    `, [operation.envelope.operationId]);
    assert.deepEqual(evidence.rows[0], { receipts: 1, pull_events: 1, audit_events: 1 });
  }

  await assert.rejects(db.query(`
    INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_at, created_at)
    VALUES ($1, $2, 'rep-android', 'android', 'synthetic-second-approved-installation', 'approved', NOW(), NOW())
  `, [randomUUID(), ids.repUser]), (error) => error.code === '23505');

  const logout = await callApi(api, {
    url: '/api/v3/auth/logout',
    headers: { authorization: `Bearer ${rep.accessToken}` }
  });
  assert.equal(logout.statusCode, 200);
  assert.equal(logout.body.status, 'revoked');
  assert.equal(await resolveBearerPrincipal(db, { headers: { authorization: `Bearer ${rep.accessToken}` } }), null);

  console.log('PASS: PostgreSQL 18.7 schema (154/1290/1917/347), transaction rollback/savepoints, repeatable/atomic synthetic import, 10-representative concurrent operations on 10 distinct PostgreSQL backend sessions with actor-scoped pull, same-machine applied/conflict race, missing-start-date payroll rejection, login rate limiting, API auth/device/sync replay, rep assigned-work pagination and safe projection, owner/device-scoped receipt, admin-only audit and inventory overview, directory CRUD/read/code/site changes with history, inventory catalog and warehouse creation, cash and material custody purchases/issue/use/return through the API handler, workshop material purchase without stock movement and cost-pool allocation, payroll preparation/approval/advance application/replay, partial payments, treasury receipts/expenses/transfers, CIB allocation with duplicate/pending/empty machine cases, balanced journals, concurrent cash guard, and one-approved-rep-device constraint.');
} finally {
  await testPool?.end();
  if (databaseCreated) {
    await adminPool.query(`DROP DATABASE "${testDatabase}" WITH (FORCE)`);
  }
  await adminPool.end();
}
