import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'madar-workshop-gate-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  STORAGE_MOUNT_PATH: '',
  MADAR_WORKSHOP_PRODUCTION_GATE: '1',
  MADAR_V2_JWT_SECRET: 'isolated-madar-workshop-gate-test-secret',
  MADAR_V2_DATA_DIR: join(root, 'data'),
  MADAR_V2_DATABASE_PATH: join(root, 'data', 'test.sqlite'),
  MADAR_V2_STORAGE_ROOT: join(root, 'storage'),
  MADAR_V2_BACKUP_ROOT: join(root, 'backups'),
});

const { db } = await import('../server/database/connection.js');
const { initializeDatabase } = await import('../server/database/init.js');
const { createWorkshopOrder, saveProductionPreparation, startWorkshopProduction } = await import('../server/modules/workshop/service.js');
const { reserveMaterial, issueMaterial } = await import('../server/modules/warehouse/service.js');

after(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test('production requires an approved drawing and actual reservations, and starts only once', () => {
  initializeDatabase();
  const clientId = Number(db.prepare("INSERT INTO clients(code, name) VALUES ('GATE-CLIENT', 'Test client')").run().lastInsertRowid);
  const employeeId = Number(db.prepare("INSERT INTO employees(name, department) VALUES ('Test technician', 'Workshop')").run().lastInsertRowid);
  const materialId = Number(db.prepare("INSERT INTO materials(code, name, unit, stock) VALUES ('GATE-MAT', 'Test material', 'unit', 10)").run().lastInsertRowid);
  const order = createWorkshopOrder({ clientId, productName: 'Test item', machineType: 'manual', technicianIds: [employeeId], salePriceCents: 1000 });
  assert.equal(order.production_gate_version, 1);
  assert.throws(() => startWorkshopProduction(order.id, null), { status: 409 });
  const designFileId = Number(db.prepare(`
    INSERT INTO workshop_design_files(order_id, original_name, stored_path, extension, byte_size)
    VALUES (?, 'design.pdf', 'test/design.pdf', '.pdf', 25)
  `).run(order.id).lastInsertRowid);
  saveProductionPreparation(order.id, { designFileId, materialsMode: 'required', materials: [{ materialId, quantity: 2 }] }, null);
  db.prepare("INSERT INTO purchase_requests(request_code, workshop_order_id, material_id, requested_quantity) VALUES ('GATE-PO', ?, ?, 2)").run(order.id, materialId);
  assert.throws(() => startWorkshopProduction(order.id, null), { status: 409 });
  assert.throws(() => issueMaterial({ workshopOrderId: order.id, sourceWarehouse: 'main', materialId, quantity: 1 }), { status: 409 });
  reserveMaterial({ workshopOrderId: order.id, materialId, warehouse: 'main', quantity: 2 });
  const started = startWorkshopProduction(order.id, null);
  assert.ok(started.startedAt);
  assert.equal(startWorkshopProduction(order.id, null).startedAt, started.startedAt);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'start_production'").get().count, 1);
  initializeDatabase();
  assert.equal(startWorkshopProduction(order.id, null).startedAt, started.startedAt);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('catalog-only production keeps the approved drawing gate without stock movements', () => {
  initializeDatabase();
  const clientId = Number(db.prepare("INSERT INTO clients(code, name) VALUES ('CATALOG-GATE-CLIENT', 'Catalog-only client')").run().lastInsertRowid);
  const employeeId = Number(db.prepare("INSERT INTO employees(name, department) VALUES ('Catalog-only technician', 'Workshop')").run().lastInsertRowid);
  const order = createWorkshopOrder({ clientId, productName: 'Catalog-only item', machineType: 'manual', technicianIds: [employeeId], salePriceCents: 1000 });
  db.prepare("UPDATE workshop_orders SET inventory_mode = 'catalog_only' WHERE id = ?").run(order.id);
  const designFileId = Number(db.prepare(`
    INSERT INTO workshop_design_files(order_id, original_name, stored_path, extension, byte_size)
    VALUES (?, 'design.pdf', 'catalog-only/design.pdf', '.pdf', 25)
  `).run(order.id).lastInsertRowid);

  saveProductionPreparation(order.id, { designFileId, materialsMode: 'none', materials: [], offcuts: [] }, null);
  assert.ok(startWorkshopProduction(order.id, null).startedAt);
  assert.throws(() => reserveMaterial({ workshopOrderId: order.id, materialId: 999999, warehouse: 'main', quantity: 1 }), { status: 409 });
  assert.throws(() => issueMaterial({ workshopOrderId: order.id, sourceWarehouse: 'main', materialId: 999999, quantity: 1 }), { status: 409 });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM inventory_movements WHERE source_type = ? AND source_id = ?')
    .get('workshop_order', order.id).count, 0);
});
