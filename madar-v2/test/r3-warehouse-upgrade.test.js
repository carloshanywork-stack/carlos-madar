import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import bcrypt from 'bcryptjs';

// R3 acceptance: the warehouse schema is frozen into registered migrations, a
// database from the previous layout upgrades without losing data, SKU/barcode
// uniqueness is scoped and reviewable, and the stored role list matches the
// roles the server and client actually use.

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-r3-'));
const databasePath = join(temporaryDirectory, 'data', 'r3.sqlite');
process.env.MADAR_V2_DATABASE_PATH = databasePath;
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.NODE_ENV = 'test';

const [{ app }, { db }, init, warehouse] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/warehouse/service.js'),
]);

const adminPassword = 'r3-test-admin-password';
init.initializeDatabase({ initialAdminPassword: adminPassword });

const previousSalesPassword = 'r3-test-sales-password';
db.prepare(`INSERT INTO users (username, password_hash, full_name, role) VALUES ('sales-r3', ?, 'Sales R3', 'sales')`)
  .run(bcrypt.hashSync(previousSalesPassword, 4));

const beforeUpgrade = {
  userIds: db.prepare('SELECT id, username, role FROM users ORDER BY id').all(),
};

// ---------------------------------------------------------------------------
// Rewind only the parts of the schema that this round added or fixed, so the
// upgrade below starts from the layout a previous release actually wrote.
// ---------------------------------------------------------------------------
function rewindToPreviousWarehouseSchema() {
  db.prepare('DELETE FROM schema_migrations WHERE version IN (?, ?)')
    .run(init.warehouseSchemaFreezeMigration, init.unifiedUserRolesMigration);
  db.prepare('DELETE FROM schema_migrations WHERE version = ?').run(init.inventoryReturnKindMigration);

  db.exec(`
    DROP INDEX IF EXISTS idx_secondary_offcuts_match;
    DROP INDEX IF EXISTS idx_materials_sku_unique;
    DROP INDEX IF EXISTS idx_materials_barcode_unique;
    DROP INDEX IF EXISTS idx_materials_sku_lookup;
    DROP INDEX IF EXISTS idx_materials_barcode_lookup;
  `);
  for (const column of ['is_customer_owned', 'client_id', 'weighted_average_cost_cents', 'replacement_cost_cents']) {
    db.exec(`ALTER TABLE materials DROP COLUMN ${column}`);
  }
  for (const column of ['is_scrap', 'client_id', 'is_customer_owned', 'location', 'finish']) {
    db.exec(`ALTER TABLE secondary_warehouse_offcuts DROP COLUMN ${column}`);
  }

  // Previous users CHECK: no supervisor.
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      const dependents = db.prepare(`SELECT type, name, sql FROM sqlite_master
        WHERE type IN ('trigger', 'view') AND sql IS NOT NULL AND sql LIKE '%users%'`).all()
        .filter((item) => /\busers\b/.test(item.sql));
      for (const item of dependents) db.exec(`DROP ${item.type.toUpperCase()} IF EXISTS "${item.name}"`);
      db.exec(`
        CREATE TABLE users_previous_v1 (
          id INTEGER PRIMARY KEY,
          username TEXT NOT NULL UNIQUE COLLATE NOCASE,
          password_hash TEXT NOT NULL,
          full_name TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('admin', 'sales', 'operations', 'purchasing', 'finance', 'accountant', 'rep')),
          active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
          failed_login_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_attempts >= 0),
          locked_until TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          deleted_at TEXT,
          assigned_regions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(assigned_regions_json)),
          is_online INTEGER NOT NULL DEFAULT 0 CHECK (is_online IN (0, 1)),
          last_location_json TEXT CHECK (last_location_json IS NULL OR json_valid(last_location_json)),
          can_self_approve_visits INTEGER NOT NULL DEFAULT 0 CHECK (can_self_approve_visits IN (0, 1))
        );
        INSERT INTO users_previous_v1 SELECT * FROM users;
        DROP TABLE users;
        ALTER TABLE users_previous_v1 RENAME TO users;
        CREATE INDEX IF NOT EXISTS idx_users_role_presence ON users(role, is_online, active, deleted_at);
      `);
      for (const item of dependents) db.exec(item.sql);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }

  // Previous inventory_movements kind CHECK: no 'return'.
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE inventory_movements_previous_v1 (
          id INTEGER PRIMARY KEY,
          material_id INTEGER REFERENCES materials(id),
          offcut_id INTEGER REFERENCES secondary_warehouse_offcuts(id),
          kind TEXT NOT NULL CHECK (kind IN ('purchase', 'issue', 'offcut_return', 'scrap_sale', 'variance_gain', 'variance_loss')),
          quantity REAL NOT NULL CHECK (quantity > 0),
          warehouse TEXT NOT NULL CHECK (warehouse IN ('main', 'secondary')),
          reference TEXT,
          source_type TEXT CHECK (source_type IN ('workshop_order', 'maintenance_custody', 'manual', 'stock_count')),
          source_id INTEGER,
          notes TEXT,
          created_by INTEGER REFERENCES users(id),
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          unit_cost_cents INTEGER DEFAULT NULL,
          CHECK (material_id IS NOT NULL OR offcut_id IS NOT NULL)
        );
        INSERT INTO inventory_movements_previous_v1 (
          id, material_id, offcut_id, kind, quantity, warehouse, reference,
          source_type, source_id, notes, created_by, created_at, unit_cost_cents
        )
        SELECT id, material_id, offcut_id, kind, quantity, warehouse, reference,
          source_type, source_id, notes, created_by, created_at, unit_cost_cents
        FROM inventory_movements;
        DROP TABLE inventory_movements;
        ALTER TABLE inventory_movements_previous_v1 RENAME TO inventory_movements;
        CREATE INDEX IF NOT EXISTS idx_inventory_movements_material_created ON inventory_movements(material_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_inventory_movements_offcut_created ON inventory_movements(offcut_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_inventory_movements_source ON inventory_movements(source_type, source_id, created_at);
      `);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

rewindToPreviousWarehouseSchema();

const legacyMaterialId = Number(db.prepare(`
  INSERT INTO materials (code, name, specification, unit, stock, reserved_stock, min_stock, unit_cost_cents, active)
  VALUES ('LEGACY-SHEET', 'لوح قديم', '4x8', 'sheet', 12, 0, 2, 12500, 1)
`).run().lastInsertRowid);
const legacyOffcutId = Number(db.prepare(`
  INSERT INTO secondary_warehouse_offcuts (material_id, name, dimensions, quantity, unit, unit_cost_cents, status)
  VALUES (?, 'بواقي قديمة', '60x40', 3.5, 'قطعة', 9000, 'available')
`).run(legacyMaterialId).lastInsertRowid);
const legacyMovementId = Number(db.prepare(`
  INSERT INTO inventory_movements (material_id, kind, quantity, warehouse, reference, source_type, notes, unit_cost_cents)
  VALUES (?, 'purchase', 12, 'main', 'LEGACY-SHEET', 'manual', 'رصيد افتتاحي', 12500)
`).run(legacyMaterialId).lastInsertRowid);

const columnsOf = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
const indexesOn = (table) => db.prepare(`PRAGMA index_list(${table})`).all();

test('previous layout rejects the supervisor role before the upgrade', () => {
  assert.ok(!columnsOf('materials').includes('is_customer_owned'), 'materials is at the previous layout');
  assert.ok(!columnsOf('secondary_warehouse_offcuts').includes('is_scrap'), 'offcuts are at the previous layout');
  assert.throws(() => db.prepare(`INSERT INTO users (username, password_hash, full_name, role)
      VALUES ('pre-supervisor', 'x', 'Pre Supervisor', 'supervisor')`).run(),
  /CHECK constraint failed/i);
  assert.throws(() => db.prepare(`INSERT INTO inventory_movements (material_id, kind, quantity, warehouse)
      VALUES (?, 'return', 1, 'main')`).run(legacyMaterialId),
  /CHECK constraint failed/i);
});

test('upgrade adds the registered warehouse columns and preserves every row', () => {
  init.initializeDatabase();

  assert.ok(columnsOf('materials').includes('is_customer_owned'));
  assert.ok(columnsOf('materials').includes('client_id'));
  assert.ok(columnsOf('materials').includes('weighted_average_cost_cents'));
  assert.ok(columnsOf('materials').includes('replacement_cost_cents'));
  for (const column of ['is_scrap', 'client_id', 'is_customer_owned', 'location', 'finish']) {
    assert.ok(columnsOf('secondary_warehouse_offcuts').includes(column), `offcut column ${column}`);
  }

  const material = db.prepare('SELECT * FROM materials WHERE id = ?').get(legacyMaterialId);
  assert.equal(material.stock, 12, 'stock is preserved');
  assert.equal(material.unit_cost_cents, 12500);
  assert.equal(material.weighted_average_cost_cents, 12500, 'new cost column is backfilled from unit cost');
  assert.equal(material.replacement_cost_cents, 12500);
  assert.equal(db.prepare('SELECT quantity FROM secondary_warehouse_offcuts WHERE id = ?').get(legacyOffcutId).quantity, 3.5);
  assert.equal(db.prepare('SELECT kind FROM inventory_movements WHERE id = ?').get(legacyMovementId).kind, 'purchase');
  assert.deepEqual(db.prepare('SELECT id, username, role FROM users ORDER BY id').all(), beforeUpgrade.userIds,
    'user ids and roles survive the role-table rebuild');

  const versions = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((row) => row.version));
  for (const version of [init.warehouseSchemaFreezeMigration, init.unifiedUserRolesMigration, init.inventoryReturnKindMigration]) {
    assert.ok(versions.has(version), `migration ${version} is recorded`);
  }

  const materialIndexes = indexesOn('materials').map((index) => index.name);
  assert.ok(materialIndexes.includes('idx_materials_sku_unique'));
  assert.ok(materialIndexes.includes('idx_materials_barcode_unique'));
});

test('a second initialization is a no-op that keeps totals and indexes', () => {
  const snapshot = {
    materials: db.prepare('SELECT COUNT(*) c, COALESCE(SUM(stock), 0) s FROM materials').get(),
    offcuts: db.prepare('SELECT COUNT(*) c FROM secondary_warehouse_offcuts').get(),
    movements: db.prepare('SELECT COUNT(*) c FROM inventory_movements').get(),
    users: db.prepare('SELECT COUNT(*) c FROM users').get(),
    migrations: db.prepare('SELECT COUNT(*) c FROM schema_migrations').get(),
    materialIndexes: indexesOn('materials').length,
  };

  init.initializeDatabase({ initialAdminPassword: adminPassword });

  assert.deepEqual(db.prepare('SELECT COUNT(*) c, COALESCE(SUM(stock), 0) s FROM materials').get(), snapshot.materials);
  assert.deepEqual(db.prepare('SELECT COUNT(*) c FROM secondary_warehouse_offcuts').get(), snapshot.offcuts);
  assert.deepEqual(db.prepare('SELECT COUNT(*) c FROM inventory_movements').get(), snapshot.movements);
  assert.deepEqual(db.prepare('SELECT COUNT(*) c FROM users').get(), snapshot.users);
  assert.deepEqual(db.prepare('SELECT COUNT(*) c FROM schema_migrations').get(), snapshot.migrations);
  assert.equal(indexesOn('materials').length, snapshot.materialIndexes);
});

test('warehouse access fails closed instead of changing the schema at runtime', () => {
  const legacyDatabase = new Database(':memory:');
  legacyDatabase.exec(`
    CREATE TABLE materials (id INTEGER PRIMARY KEY, code TEXT, name TEXT, unit TEXT, stock REAL DEFAULT 0);
    CREATE TABLE secondary_warehouse_offcuts (id INTEGER PRIMARY KEY, name TEXT);
  `);
  const before = legacyDatabase.prepare('PRAGMA table_info(materials)').all().map((column) => column.name);
  assert.throws(() => warehouse.ensureWarehouseSchema(legacyDatabase), (error) => (
    error.status === 500 && error.apiCode === 'WAREHOUSE_SCHEMA_NOT_MIGRATED'
  ));
  assert.deepEqual(legacyDatabase.prepare('PRAGMA table_info(materials)').all().map((column) => column.name), before,
    'no column was created by the request path');
  legacyDatabase.close();
});

test('supervisor is a stored, login-capable role after the upgrade', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: adminPassword }),
    });
    assert.equal(adminLogin.status, 200, 'admin still logs in after the role rebuild');
    const adminCookie = (adminLogin.headers.getSetCookie?.()[0] ?? adminLogin.headers.get('set-cookie'))?.split(';', 1)[0];

    const created = await fetch(`${baseUrl}/api/auth/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        username: 'supervisor-r3', full_name: 'مشرف اختبار', role: 'supervisor', password: 'supervisor-r3-pass',
      }),
    });
    const createdBody = await created.json();
    assert.equal(created.status, 201, JSON.stringify(createdBody));
    assert.equal(createdBody.role, 'supervisor');
    assert.equal(
      db.prepare("SELECT role FROM users WHERE username = 'supervisor-r3'").get().role,
      'supervisor',
    );
    // The role is linked to a real employee profile without a manual step.
    assert.ok(db.prepare(`SELECT e.id FROM employees e JOIN users u ON u.id = e.user_id
      WHERE u.username = 'supervisor-r3' AND e.department = 'Administration'`).get());

    const supervisorLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'supervisor-r3', password: 'supervisor-r3-pass' }),
    });
    assert.equal(supervisorLogin.status, 200, 'supervisor can log in');
    const supervisorCookie = (supervisorLogin.headers.getSetCookie?.()[0] ?? supervisorLogin.headers.get('set-cookie'))?.split(';', 1)[0];
    const radar = await fetch(`${baseUrl}/api/supervisor/radar`, { headers: { cookie: supervisorCookie } });
    assert.equal(radar.status, 200, 'supervisor reaches the supervisor routes');

    const forbidden = await fetch(`${baseUrl}/api/auth/users`, { headers: { cookie: supervisorCookie } });
    assert.equal(forbidden.status, 403, 'supervisor is not an administrator');

    const salesLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'sales-r3', password: previousSalesPassword }),
    });
    assert.equal(salesLogin.status, 200, 'pre-existing account still logs in after the rebuild');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('SKU and barcode identify one catalog row, while blanks and distinct sizes stay valid', () => {
  const base = {
    unit: 'sheet', minStock: 0, unitCostCents: 10000, initialStock: 0,
  };
  const first = warehouse.createMaterial({
    ...base, code: 'CAT-1200', name: 'لوح 1200', sku: 'SKU-1200', barcode: 'BAR-1200',
    dimensions: { widthMm: 1200, heightMm: 2400, thicknessMicrons: 3000 },
  }, 1);
  assert.equal(first.sku, 'SKU-1200');
  assert.deepEqual(first.dimensions, { widthMm: 1200, heightMm: 2400, thicknessMicrons: 3000, thicknessMm: 3 });

  const second = warehouse.createMaterial({
    ...base, code: 'CAT-1500', name: 'لوح 1500', sku: 'SKU-1500', barcode: 'BAR-1500',
    dimensions: { widthMm: 1500, heightMm: 3000, thicknessMicrons: 3000 },
  }, 1);
  assert.equal(second.dimensions.widthMm, 1500);

  assert.throws(() => warehouse.createMaterial({
    ...base, code: 'CAT-DUP-SKU', name: 'لوح مكرر', sku: 'sku-1200', barcode: 'BAR-NEW',
    dimensions: { widthMm: 1500, heightMm: 3000 },
  }, 1), (error) => error.status === 409 && error.apiCode === 'MATERIAL_SKU_DUPLICATE');

  assert.throws(() => warehouse.createMaterial({
    ...base, code: 'CAT-DUP-BAR', name: 'لوح مكرر باركود', barcode: 'bar-1500',
  }, 1), (error) => error.status === 409 && error.apiCode === 'MATERIAL_BARCODE_DUPLICATE');

  // Blank identity values are allowed to repeat and stay unspecified.
  const blankOne = warehouse.createMaterial({ ...base, code: 'CAT-BLANK-1', name: 'لوح بلا كود', sku: '', barcode: '  ' }, 1);
  const blankTwo = warehouse.createMaterial({ ...base, code: 'CAT-BLANK-2', name: 'لوح بلا كود 2', sku: null }, 1);
  assert.equal(blankOne.sku, null);
  assert.equal(blankTwo.barcode, null);

  // A sheet unit without a proven size is flagged for review instead of guessed.
  assert.equal(blankOne.dimension_review_required, true);
  assert.equal(first.dimension_review_required, false);

  const conflicts = warehouse.scanCatalogIdentityConflicts();
  assert.equal(conflicts.totalConflicts, 0);
});

test('a legacy duplicate is reported instead of silently resolved', () => {
  db.exec('DROP INDEX IF EXISTS idx_materials_sku_unique');
  db.prepare(`INSERT INTO materials (code, name, unit, sku) VALUES ('LEGACY-DUP-1', 'مكرر 1', 'sheet', 'DUP-9')`).run();
  db.prepare(`INSERT INTO materials (code, name, unit, sku) VALUES ('LEGACY-DUP-2', 'مكرر 2', 'sheet', 'dup-9')`).run();
  const conflicts = warehouse.scanCatalogIdentityConflicts();
  assert.equal(conflicts.skuConflicts.length, 1);
  assert.equal(conflicts.skuConflicts[0].value, 'dup-9');
  assert.equal(Number(conflicts.skuConflicts[0].count), 2);
  db.prepare("DELETE FROM materials WHERE code IN ('LEGACY-DUP-1', 'LEGACY-DUP-2')").run();
  warehouse.ensureWarehouseSchema();
});

test('issue, whole-unit rounding and return still write the expected movements', () => {
  const clientId = Number(db.prepare(`INSERT INTO clients (code, name) VALUES ('R3-CLIENT', 'عميل اختبار R3')`)
    .run().lastInsertRowid);
  const orderId = Number(db.prepare(`
    INSERT INTO workshop_orders (order_code, client_id, product_name, machine_type, status)
    VALUES ('WO-R3-1', ?, 'لوحة اختبار', 'cnc_router', 'in_production')
  `).run(clientId).lastInsertRowid);

  const material = warehouse.createMaterial({
    code: 'ISSUE-500', name: 'لوح صرف', unit: 'sheet', minStock: 0, unitCostCents: 20000, initialStock: 10,
    sku: 'SKU-ISSUE', dimensions: { widthMm: 1200, heightMm: 2400 },
  }, 1);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id = ?').get(material.id).stock, 10);

  const issued = warehouse.issueMaterial({
    workshopOrderId: orderId, sourceWarehouse: 'main', materialId: material.id, quantity: 3.5,
    mainWithdrawalMode: 'round_up', offcutName: 'بواقي الصرف', offcutDimensions: '60x40',
  }, 1);
  assert.equal(issued.main_withdrawal_quantity, 4);
  assert.equal(issued.remainder_quantity, 0.5);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id = ?').get(material.id).stock, 6);
  const offcut = db.prepare('SELECT * FROM secondary_warehouse_offcuts WHERE id = ?').get(issued.offcut.id);
  assert.equal(offcut.quantity, 0.5);
  assert.equal(offcut.location, null);
  assert.equal(offcut.finish, null);

  const returned = warehouse.returnMaterial({
    workshopOrderId: orderId, targetWarehouse: 'main', materialId: material.id, quantity: 1,
  }, 1);
  assert.ok(returned.movementId);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id = ?').get(material.id).stock, 7);
  const returnMovement = db.prepare('SELECT * FROM inventory_movements WHERE id = ?').get(returned.movementId);
  assert.equal(returnMovement.kind, 'return', "the previously dropped 'return' kind works again");
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM inventory_movements WHERE kind = 'return'`).get().c, 1);
});

after(() => {
  try {
    if (db.open) db.close();
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
