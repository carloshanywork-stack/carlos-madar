import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

// R6 acceptance: one operational path from a workshop order through materials,
// production, readiness and delivery ends in exactly one balanced journal with
// matching stock, while maintenance stays an independent journey that consumes
// material custody and cash custody without creating invoices or workshop orders.

const root = mkdtempSync(join(tmpdir(), 'madar-v2-r6-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  STORAGE_MOUNT_PATH: '',
  MADAR_WORKSHOP_PRODUCTION_GATE: '1',
  MADAR_V2_JWT_SECRET: 'isolated-madar-r6-test-secret-2026',
  MADAR_V2_DATA_DIR: join(root, 'data'),
  MADAR_V2_DATABASE_PATH: join(root, 'data', 'r6.sqlite'),
  MADAR_V2_STORAGE_ROOT: join(root, 'storage'),
  MADAR_V2_BACKUP_ROOT: join(root, 'backups'),
});

const [{ db }, { initializeDatabase }, workshop, warehouse, maintenance, procurement, technician] = await Promise.all([
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/workshop/service.js'),
  import('../server/modules/warehouse/service.js'),
  import('../server/modules/maintenance/service.js'),
  import('../server/modules/workshop/procurement.service.js'),
  import('../server/modules/workshop/technician.service.js'),
]);

initializeDatabase({ initialAdminPassword: 'r6-admin-password' });
const adminId = Number(db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id);

const clientId = Number(db.prepare(`INSERT INTO clients (code, name) VALUES ('R6-CLIENT', 'عميل تكامل R6')`)
  .run().lastInsertRowid);
const technicianId = Number(db.prepare(`INSERT INTO employees (name, department, active) VALUES ('فني R6', 'Workshop', 1)`)
  .run().lastInsertRowid);
const materialId = Number(db.prepare(`INSERT INTO materials
  (code, name, unit, stock, min_stock, unit_cost_cents, weighted_average_cost_cents, width_mm, height_mm)
  VALUES ('R6-MAT', 'لوح تكامل', 'sheet', 10, 0, 20000, 20000, 1200, 2400)`).run().lastInsertRowid);

function journalSummary() {
  return db.prepare(`SELECT id, source_key, total_debit_cents, total_credit_cents
    FROM journal_entries ORDER BY id`).all();
}

test('a workshop order follows design → reservation → issue/return → ready → delivery into one balanced journal', () => {
  const order = workshop.createWorkshopOrder({
    clientId, productName: 'لوحة تكامل R6', machineType: 'manual', technicianIds: [technicianId], salePriceCents: 100000,
  });
  const designFileId = Number(db.prepare(`INSERT INTO workshop_design_files (order_id, original_name, stored_path, extension, byte_size)
    VALUES (?, 'design.pdf', 'r6/design.pdf', '.pdf', 25)`).run(order.id).lastInsertRowid);
  workshop.saveProductionPreparation(order.id, {
    designFileId, materialsMode: 'required', materials: [{ materialId, quantity: 3 }],
  }, 1);
  warehouse.reserveMaterial({ workshopOrderId: order.id, materialId, warehouse: 'main', quantity: 3 }, 1);
  workshop.startWorkshopProduction(order.id, 1);

  const issued = warehouse.issueMaterial({
    workshopOrderId: order.id, sourceWarehouse: 'main', materialId, quantity: 2,
  }, 1);
  assert.ok(issued.movementId);
  const returned = warehouse.returnMaterial({
    workshopOrderId: order.id, targetWarehouse: 'main', materialId, quantity: 1,
  }, 1);
  assert.ok(returned.movementId);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock, 9,
    '10 − 2 issued + 1 returned');

  technician.submitOrderQualityInspection(order.id, { id: adminId }, {
    decision: 'rework_required', defectCategory: 'fit', notes: 'R6 QA hold before rework',
  });
  assert.throws(() => workshop.transitionWorkshopToReady(order.id, {}, adminId),
    (error) => error.status === 409 && error.apiCode === 'QUALITY_INSPECTION_NOT_APPROVED');
  technician.submitOrderQualityInspection(order.id, { id: adminId }, {
    decision: 'approved', notes: 'R6 quality recheck approved',
  });
  assert.equal(workshop.getWorkshopOrder(order.id).status, 'ready');
  const delivered = workshop.transitionWorkshopToDelivered(order.id, {}, 1);
  assert.equal(delivered.invoice.total_cents, 100000);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM journal_entries WHERE source_key = ?")
    .get(`sales_invoice:${delivered.invoice.id}`).c, 1);
  const journals = journalSummary();
  assert.equal(journals.length, 1);
  assert.equal(journals[0].total_debit_cents, journals[0].total_credit_cents);

  // Materials consumed stay internal: no treasury movement for an issue/return.
  assert.equal(db.prepare("SELECT COUNT(*) c FROM treasury_entries WHERE invoice_id = ?").get(delivered.invoice.id).c, 0);

  // The trace endpoint ties the whole journey to the same order.
  const trace = procurement.getWorkshopOrderTrace(order.id);
  assert.equal(trace.order.id, order.id);
  assert.ok(Array.isArray(trace.reservations) && trace.reservations.length >= 1);
  assert.equal(trace.order.billing_mode, 'legacy_delivery');
  assert.equal(trace.order.sales_invoice_id, delivered.invoice.id);

  assert.throws(() => warehouse.issueMaterial({
    workshopOrderId: order.id, sourceWarehouse: 'main', materialId, quantity: 1,
  }, 1), (error) => error.status === 409, 'a delivered order no longer accepts material issues');
});

test('maintenance stays independent: consumable custody moves stock, cash custody moves treasury, neither creates an invoice or workshop order', () => {
  // A synthetic opening balance is required to exercise the treasury guard.
  db.prepare(`INSERT INTO treasury_entries (kind, category, amount_cents, reference)
    VALUES ('income', 'R6 isolated opening balance', 100000, 'R6-SEED')`).run();
  const machineId = Number(db.prepare(`INSERT INTO machines (code, name_ar, area) VALUES ('R6-M', 'ماكينة R6', 'A')`)
    .run().lastInsertRowid);
  const orderId = Number(db.prepare(`INSERT INTO maintenance_orders (order_code, client_id, status)
    VALUES ('MNT-R6-1', ?, 'in_progress')`).run(clientId).lastInsertRowid);
  const cardId = Number(db.prepare('INSERT INTO maintenance_cards (order_id, machine_id) VALUES (?, ?)')
    .run(orderId, machineId).lastInsertRowid);

  const invoicesBefore = db.prepare('SELECT COUNT(*) c FROM invoices').get().c;
  const workshopBefore = db.prepare('SELECT COUNT(*) c FROM workshop_orders').get().c;
  const treasuryBefore = db.prepare('SELECT COUNT(*) c FROM treasury_entries').get().c;
  const journalsBefore = db.prepare('SELECT COUNT(*) c FROM journal_entries').get().c;

  maintenance.issueMaintenanceConsumable(orderId, { materialId, quantity: 2, employeeId: technicianId, cardId }, 1, db);
  maintenance.returnMaintenanceConsumable(orderId, { materialId, quantity: 1, employeeId: technicianId, cardId }, 1, db);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock, 8,
    'one net consumable stayed in the field custody');
  const custody = db.prepare(`SELECT kind, quantity, warehouse, source_type, source_id FROM inventory_movements
    WHERE source_type = 'maintenance_custody' ORDER BY id`).all();
  assert.deepEqual(custody.map((row) => row.kind), ['issue', 'return']);
  assert.ok(custody.every((row) => row.source_id === orderId));

  const cash = maintenance.disburseMaintenanceCustody(orderId, { amountCents: 50000, notes: 'عهدة نقدية R6' }, 1, db);
  assert.equal(cash.petty_cash_disbursed_cents, 50000);
  const treasury = db.prepare("SELECT * FROM treasury_entries WHERE maintenance_order_id = ?").get(orderId);
  assert.ok(treasury, 'cash custody is recorded in treasury');
  assert.match(treasury.category, /عهدة/);

  // Material custody never becomes cash.
  const materialTreasury = db.prepare(`SELECT COUNT(*) c FROM treasury_entries
    WHERE notes LIKE '%material%' OR category LIKE '%مادة%'`).get().c;
  assert.equal(materialTreasury, 0);
  // Maintenance is not an invoice/workshop journey.
  assert.equal(db.prepare('SELECT COUNT(*) c FROM invoices').get().c, invoicesBefore);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM workshop_orders').get().c, workshopBefore);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM journal_entries').get().c, journalsBefore);
  assert.ok(treasuryBefore >= 0);
});

test('rep material custody keeps a single movement per order without touching cash', () => {
  const employee = Number(db.prepare(`INSERT INTO employees (name, department, active) VALUES ('مندوب R6', 'Maintenance', 1)`)
    .run().lastInsertRowid);
  const machineId = Number(db.prepare(`INSERT INTO machines (code, name_ar, area) VALUES ('R6-M2', 'ماكينة R6-2', 'A')`)
    .run().lastInsertRowid);
  const orderId = Number(db.prepare(`INSERT INTO maintenance_orders (order_code, client_id, status)
    VALUES ('MNT-R6-2', ?, 'in_progress')`).run(clientId).lastInsertRowid);
  const cardId = Number(db.prepare('INSERT INTO maintenance_cards (order_id, machine_id) VALUES (?, ?)')
    .run(orderId, machineId).lastInsertRowid);
  const treasuryBefore = db.prepare('SELECT COUNT(*) c FROM treasury_entries').get().c;

  maintenance.issueMaintenanceConsumable(orderId, { materialId, quantity: 1, employeeId: employee, cardId }, 1, db);
  const movement = db.prepare(`SELECT id FROM inventory_movements WHERE source_type = 'maintenance_custody'
    AND source_id = ? AND material_id = ? ORDER BY id DESC LIMIT 1`).get(orderId, materialId);
  assert.ok(movement);
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM inventory_movements WHERE source_type = 'maintenance_custody'
    AND source_id = ? AND material_id = ? AND kind = 'issue'`).get(orderId, materialId).c, 1);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM treasury_entries').get().c, treasuryBefore,
    'material custody does not create cash entries');
});

after(() => {
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});
