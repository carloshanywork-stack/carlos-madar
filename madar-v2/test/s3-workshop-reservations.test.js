import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import test, { after } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'madar-s3-workshop-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  STORAGE_MOUNT_PATH: '',
  MADAR_WORKSHOP_PRODUCTION_GATE: '1',
  MADAR_V2_JWT_SECRET: 'isolated-madar-s3-workshop-test-secret',
  MADAR_V2_DATA_DIR: join(root, 'data'),
  MADAR_V2_DATABASE_PATH: join(root, 'data', 'test.sqlite'),
  MADAR_V2_STORAGE_ROOT: join(root, 'storage'),
  MADAR_V2_BACKUP_ROOT: join(root, 'backups'),
});

const [{ db }, { initializeDatabase, migrateWorkshopExecutionEvidence, workshopExecutionEvidenceMigration, migrateWorkshopOffcutEngineering, workshopOffcutEngineeringMigration }, workshop, warehouse, procurement, quotations, { submitOrderQualityInspection }] = await Promise.all([
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/workshop/service.js'),
  import('../server/modules/warehouse/service.js'),
  import('../server/modules/workshop/procurement.service.js'),
  import('../server/modules/workshop/quotations.service.js'),
  import('../server/modules/workshop/technician.service.js'),
]);
const { deriveWorkshopBoardEntry } = await import('../client/src/modules/workshop/workshop-board.js');

initializeDatabase({ initialAdminPassword: 's3-workshop-admin-password' });
const adminId = Number(db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id);
const clientId = Number(db.prepare("INSERT INTO clients(code, name) VALUES ('S3-CLIENT', 'S3 test client')").run().lastInsertRowid);
const employeeId = Number(db.prepare("INSERT INTO employees(name, department) VALUES ('S3 technician', 'Workshop')").run().lastInsertRowid);

after(() => {
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

test('stage 3 migration upgrades an older warehouse schema and is safe to replay', () => {
  db.prepare('DELETE FROM schema_migrations WHERE version = ?').run(workshopExecutionEvidenceMigration);
  db.exec(`
    DROP TABLE goods_receipt_operations;
    DROP TABLE inventory_reservation_operations;
    ALTER TABLE inventory_movements DROP COLUMN design_file_id;
  `);
  migrateWorkshopExecutionEvidence(db);
  migrateWorkshopExecutionEvidence(db);
  const movementColumns = new Set(db.prepare('PRAGMA table_info(inventory_movements)').all().map((column) => column.name));
  assert.ok(movementColumns.has('design_file_id'));
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'goods_receipt_operations'").get());
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inventory_reservation_operations'").get());
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version = ?')
    .get(workshopExecutionEvidenceMigration).count, 1);
});

test('offcut engineering migration is safe to replay on an already upgraded isolated database', () => {
  db.prepare('DELETE FROM schema_migrations WHERE version = ?').run(workshopOffcutEngineeringMigration);
  migrateWorkshopOffcutEngineering(db);
  migrateWorkshopOffcutEngineering(db);
  const columns = new Set(db.prepare('PRAGMA table_info(secondary_warehouse_offcuts)').all().map((column) => column.name));
  for (const name of ['tag_code', 'material_kind', 'length_mm', 'width_mm', 'valuation_status', 'parent_offcut_id', 'source_cut_snapshot_id']) {
    assert.ok(columns.has(name), `missing migrated offcut column ${name}`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version = ?')
    .get(workshopOffcutEngineeringMigration).count, 1);
});

const reserveWorkerSource = `
  (async () => {
    const { workerData, parentPort } = await import('node:worker_threads');
    Object.assign(process.env, workerData.env);
    const [{ db }, { reserveMaterial }] = await Promise.all([
      import(workerData.connectionUrl),
      import(workerData.warehouseUrl),
    ]);
    parentPort.postMessage({ type: 'ready' });
    await new Promise((resolve) => parentPort.once('message', resolve));
    try {
      const reservation = reserveMaterial({
        workshopOrderId: workerData.orderId,
        materialId: workerData.materialId,
        warehouse: 'main',
        quantity: 8,
        operationId: workerData.operationId,
      }, null, db);
      parentPort.postMessage({ type: 'result', ok: true, reservation });
    } catch (error) {
      parentPort.postMessage({ type: 'result', ok: false, status: error.status ?? 500, message: error.message });
    } finally {
      db.close();
    }
  })().catch((error) => {
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({ type: 'worker-error', message: error.message });
  });
`;

function reserveInIndependentConnection(orderId, materialId, operationId) {
  const worker = new Worker(reserveWorkerSource, {
    eval: true,
    workerData: {
      orderId,
      materialId,
      operationId,
      env: {
        NODE_ENV: process.env.NODE_ENV,
        STORAGE_MOUNT_PATH: process.env.STORAGE_MOUNT_PATH,
        MADAR_WORKSHOP_PRODUCTION_GATE: process.env.MADAR_WORKSHOP_PRODUCTION_GATE,
        MADAR_V2_JWT_SECRET: process.env.MADAR_V2_JWT_SECRET,
        MADAR_V2_DATA_DIR: process.env.MADAR_V2_DATA_DIR,
        MADAR_V2_DATABASE_PATH: process.env.MADAR_V2_DATABASE_PATH,
        MADAR_V2_STORAGE_ROOT: process.env.MADAR_V2_STORAGE_ROOT,
        MADAR_V2_BACKUP_ROOT: process.env.MADAR_V2_BACKUP_ROOT,
      },
      connectionUrl: new URL('../server/database/connection.js', import.meta.url).href,
      warehouseUrl: new URL('../server/modules/warehouse/service.js', import.meta.url).href,
    },
  });
  let readyResolve;
  let readyReject;
  let resultResolve;
  let resultReject;
  const ready = new Promise((resolve, fail) => { readyResolve = resolve; readyReject = fail; });
  const result = new Promise((resolve, fail) => {
    resultResolve = resolve;
    resultReject = fail;
  });
  const finished = new Promise((resolve, fail) => {
    worker.once('error', (error) => {
      readyReject(error);
      resultReject(error);
      fail(error);
    });
    worker.once('exit', (code) => code === 0 ? resolve() : fail(new Error(`Reservation worker exited with code ${code}.`)));
  });
  worker.on('message', (message) => {
    if (message.type === 'ready') readyResolve();
    if (message.type === 'result') resultResolve(message);
    if (message.type === 'worker-error') {
      const error = new Error(message.message);
      readyReject(error);
      resultReject(error);
    }
  });
  return { worker, ready, result, finished };
}

function createOrder(productName) {
  return workshop.createWorkshopOrder({
    clientId,
    productName,
    machineType: 'manual',
    technicianIds: [employeeId],
    salePriceCents: 100000,
  }, adminId);
}

test('two independent reservation connections cannot reserve beyond stock, partial receipt replay is idempotent, and production captures approved drawings and blocks failed QA', async () => {
  const materialId = Number(db.prepare(`
    INSERT INTO materials(code, name, unit, stock, unit_cost_cents)
    VALUES ('S3-MAT', 'S3 test sheet', 'sheet', 10, 1000)
  `).run().lastInsertRowid);
  const orderA = createOrder('S3 reservation A');
  const orderB = createOrder('S3 reservation B');
  const workers = [
    reserveInIndependentConnection(orderA.id, materialId, randomUUID()),
    reserveInIndependentConnection(orderB.id, materialId, randomUUID()),
  ];
  await Promise.all(workers.map((entry) => entry.ready));
  for (const entry of workers) entry.worker.postMessage('reserve-now');
  const reservationResults = await Promise.all(workers.map((entry) => entry.result));
  await Promise.all(workers.map((entry) => entry.finished));

  assert.equal(reservationResults.filter((result) => result.ok).length, 1);
  assert.equal(reservationResults.filter((result) => !result.ok && result.status === 409).length, 1);
  const afterRace = db.prepare(`
    SELECT material.stock, material.reserved_stock,
      COALESCE(SUM(CASE WHEN reservation.status = 'active' THEN reservation.reserved_quantity ELSE 0 END), 0) AS active_reserved
    FROM materials material LEFT JOIN inventory_reservations reservation ON reservation.material_id = material.id
    WHERE material.id = ? GROUP BY material.id
  `).get(materialId);
  assert.equal(afterRace.stock, 10);
  assert.equal(afterRace.reserved_stock, 8);
  assert.equal(afterRace.active_reserved, 8);
  assert.ok(afterRace.stock - afterRace.reserved_stock >= 0);

  const purchaseOrder = procurement.createPurchaseOrder({
    supplier: 'S3 synthetic supplier',
    items: [{ materialId, quantity: 8, unitCostCents: 1200 }],
  }, adminId);
  const approvedPo = procurement.approvePurchaseOrder(purchaseOrder.id, adminId);
  const poItemId = approvedPo.items[0].id;
  const receiptInput = {
    purchaseOrderId: purchaseOrder.id,
    notes: 'S3 partial synthetic receipt: five accepted, three rejected',
    operationId: randomUUID(),
    items: [{ poItemId, quantityReceived: 8, quantityAccepted: 5, quantityRejected: 3, warehouse: 'main' }],
  };
  const receipt = procurement.createGoodsReceipt(receiptInput, adminId);
  assert.equal(receipt.items[0].quantity_received, 8);
  assert.equal(receipt.items[0].quantity_accepted, 5);
  assert.equal(receipt.items[0].quantity_rejected, 3);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock, 15,
    'only the accepted five units enter stock');
  const movementCountAfterReceipt = db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE source_id = ? AND kind = 'purchase'")
    .get(purchaseOrder.id).count;
  assert.equal(movementCountAfterReceipt, 1);

  const replayedReceipt = procurement.createGoodsReceipt(receiptInput, adminId);
  assert.equal(replayedReceipt.id, receipt.id);
  assert.equal(replayedReceipt.idempotent, true);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock, 15);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE source_id = ? AND kind = 'purchase'")
    .get(purchaseOrder.id).count, 1);
  assert.throws(() => procurement.createGoodsReceipt({
    ...receiptInput,
    notes: 'different content under the same operation id',
  }, adminId), (error) => error.status === 409 && error.apiCode === 'GOODS_RECEIPT_OPERATION_ID_CONFLICT');

  const unreservedOrder = reservationResults.find((result) => !result.ok);
  const acceptedReservationInput = {
    workshopOrderId: unreservedOrder === reservationResults[0] ? orderA.id : orderB.id,
    materialId,
    warehouse: 'main',
    quantity: 5,
    operationId: randomUUID(),
  };
  const acceptedOnlyReservation = warehouse.reserveMaterial(acceptedReservationInput, adminId);
  assert.equal(acceptedOnlyReservation.reservedQuantity, 5);
  const replayedReservation = warehouse.reserveMaterial(acceptedReservationInput, adminId);
  assert.equal(replayedReservation.id, acceptedOnlyReservation.id);
  assert.equal(replayedReservation.idempotent, true);
  assert.throws(() => warehouse.reserveMaterial({
    ...acceptedReservationInput,
    operationId: randomUUID(),
  }, adminId), (error) => error.status === 409,
  'a repeated reservation cannot reserve the same accepted quantity twice');
  assert.throws(() => warehouse.reserveMaterial({
    ...acceptedReservationInput,
    quantity: 6,
  }, adminId), (error) => error.status === 409 && error.apiCode === 'WAREHOUSE_RESERVATION_OPERATION_ID_CONFLICT',
  'reusing a reservation operation id with altered quantity is rejected');
  const afterRereserve = db.prepare('SELECT stock, reserved_stock FROM materials WHERE id = ?').get(materialId);
  assert.equal(afterRereserve.stock, 15);
  assert.equal(afterRereserve.reserved_stock, 13);
  assert.equal(afterRereserve.stock - afterRereserve.reserved_stock, 2);

  const productionOrder = createOrder('S3 drawing and QA gate');
  const firstDesign = await workshop.saveWorkshopDesign(productionOrder.id, {
    originalname: 'drawing-v1.pdf', buffer: Buffer.from('%PDF-1.4 S3 revision one'),
  }, adminId);
  workshop.saveProductionPreparation(productionOrder.id, {
    designFileId: firstDesign.id,
    materialsMode: 'required',
    materials: [{ materialId, quantity: 1 }],
  }, adminId);
  warehouse.reserveMaterial({ workshopOrderId: productionOrder.id, materialId, warehouse: 'main', quantity: 1 }, adminId);
  workshop.startWorkshopProduction(productionOrder.id, adminId);
  const firstIssue = warehouse.issueMaterial({
    workshopOrderId: productionOrder.id, sourceWarehouse: 'main', materialId, quantity: 1,
  }, adminId);
  assert.equal(firstIssue.movement.design_file_id, firstDesign.id);

  const revisedDesign = await workshop.saveWorkshopDesign(productionOrder.id, {
    originalname: 'drawing-v2.pdf', buffer: Buffer.from('%PDF-1.4 S3 revision two'),
  }, adminId);
  assert.notEqual(revisedDesign.id, firstDesign.id);
  assert.equal(db.prepare('SELECT design_file_id FROM inventory_movements WHERE id = ?').get(firstIssue.movementId).design_file_id,
    firstDesign.id, 'the first issue keeps the exact drawing approved when it was issued');
  workshop.saveProductionPreparation(productionOrder.id, {
    designFileId: revisedDesign.id,
    materialsMode: 'required',
    materials: [{ materialId, quantity: 1 }],
  }, adminId);
  warehouse.reserveMaterial({ workshopOrderId: productionOrder.id, materialId, warehouse: 'main', quantity: 1 }, adminId);
  workshop.startWorkshopProduction(productionOrder.id, adminId);
  const secondIssue = warehouse.issueMaterial({
    workshopOrderId: productionOrder.id, sourceWarehouse: 'main', materialId, quantity: 1,
  }, adminId);
  assert.equal(secondIssue.movement.design_file_id, revisedDesign.id);
  const listedFirstIssue = warehouse.listMovements().find((movement) => movement.id === firstIssue.movementId);
  assert.equal(listedFirstIssue.design_file_id, firstDesign.id);
  assert.equal(listedFirstIssue.design_file_name, 'drawing-v1.pdf');

  assert.throws(() => workshop.transitionWorkshopToReady(productionOrder.id, {}, adminId),
    (error) => error.status === 409 && error.apiCode === 'QUALITY_INSPECTION_NOT_APPROVED');
  submitOrderQualityInspection(productionOrder.id, { id: adminId }, {
    decision: 'rework_required', defectCategory: 'fit', notes: 'S3 rejected quality sample',
  });
  assert.throws(() => workshop.transitionWorkshopToReady(productionOrder.id, {}, adminId),
    (error) => error.status === 409 && error.apiCode === 'QUALITY_INSPECTION_NOT_APPROVED');
  submitOrderQualityInspection(productionOrder.id, { id: adminId }, {
    decision: 'approved', notes: 'S3 rework reinspected and approved',
  });
  assert.equal(workshop.getWorkshopOrder(productionOrder.id).status, 'ready');
});

test('approved offcuts reserve against the exact drawing and cut snapshot, block a competing order, release on cancel, and fulfill once on issue', async () => {
  const material = warehouse.createMaterial({
    code: 'S3-OFFCUT-MATERIAL', name: 'S3 offcut board', unit: 'sheet', minStock: 0,
    unitCostCents: 10000, initialStock: 1,
    dimensions: { widthMm: 1000, heightMm: 1000, thicknessMm: 18 }, family: 'wood', type: 'MDF', color: 'white',
  }, adminId, db);
  const offcut = warehouse.createOffcut({
    materialId: material.id, name: 'S3 approved reusable sheet', dimensions: '1000x1000 mm',
    quantity: 1, unit: 'sheet', unitCostCents: 8000, materialKind: 'sheet',
    widthMm: 1000, lengthMm: 1000, thicknessMicrons: 18000, color: 'white',
    valuationStatus: 'documented', valuationReason: 'Synthetic tested opening value.',
  }, adminId, db);
  const cutPlan = {
    catalogSnapshot: {
      cutting: { kerfMm: 3, rotationAllowed: false, minRemnantWidthMm: 100, minRemnantLengthMm: 100 },
      materials: [{ code: material.code, family: 'wood', materialType: 'MDF', thicknessMm: 18,
        color: 'white', dimensions: { widthMm: 1000, heightMm: 1000 }, weightedAverageCostCents: 10000, stock: 1 }],
    },
    stockSnapshot: { sources: [
      { code: material.code, kind: 'sheet', sourceId: material.id, dimensions: { widthMm: 1000, heightMm: 1000 }, availableQuantity: 1, unitValueCents: 10000 },
      { code: material.code, kind: 'remnant', sourceId: offcut.id, barcode: offcut.tag_code,
        dimensions: { widthMm: 1000, heightMm: 1000 }, snapshotDimensions: offcut.dimensions,
        availableQuantity: 1, unitValueCents: 8000, thicknessMicrons: 18000, color: 'white' },
    ], profiles: [] },
    itemLines: [{ quantity: 1, part: { code: material.code, widthMm: 600, heightMm: 400,
      family: 'wood', materialType: 'MDF', thicknessMm: 18, color: 'white' } }],
    profileLines: [],
    comparison: { manualTransportCostCents: 0, installEnabled: false, finishingQuantity: 0, marginBps: 2500 },
  };
  const makeOrder = async (suffix) => {
    const quote = quotations.createQuotation({ clientId, title: `S3 offcut reservation ${suffix}`,
      productType: 'dimension_pricing', specifications: {}, targetMargin: 0.25, pricingMode: 'margin',
      salesTaxRateBps: 0, cutPlan }, adminId, db);
    quotations.approveQuotation(quote.id, { actorId: adminId, database: db, cutPlan, issueDocuments: false });
    const converted = quotations.convertQuotationToWorkshopOrder(quote.id, { technicianIds: [employeeId] }, adminId, db);
    const design = await workshop.saveWorkshopDesign(converted.orderId, {
      originalname: `s3-${suffix}.pdf`, buffer: Buffer.from('%PDF-1.4 S3 offcut drawing'),
    }, adminId, db);
    return { orderId: converted.orderId, designFileId: design.id };
  };
  const first = await makeOrder('first');
  const second = await makeOrder('second');
  const travelerBeforePreparation = workshop.getWorkshopOrderTraveler(first.orderId, db);
  assert.equal(travelerBeforePreparation.approvedCutPlan.version > 0, true);
  assert.equal(travelerBeforePreparation.approvedCutPlan.items[0].code, material.code);
  assert.equal(travelerBeforePreparation.designFile.approved, false);
  assert.ok(travelerBeforePreparation.blockers.length > 0);
  assert.doesNotMatch(JSON.stringify(travelerBeforePreparation), /sale_price|salePrice|unit_cost|margin|invoice|tax_cents/i,
    'the operational traveler must not expose finance fields');
  const firstPreparation = workshop.getWorkshopOrder(first.orderId, db).productionPreparation;
  const secondPreparation = workshop.getWorkshopOrder(second.orderId, db).productionPreparation;
  const selected = (preparation) => preparation.plannedOffcuts.map((item) => ({ offcutId: item.offcutId, quantity: item.quantity }));
  assert.deepEqual(selected(firstPreparation), [{ offcutId: offcut.id, quantity: 1 }]);
  assert.deepEqual(selected(secondPreparation), selected(firstPreparation));

  const savedFirst = workshop.saveProductionPreparation(first.orderId, {
    designFileId: first.designFileId, materialsMode: 'required', materials: [], offcuts: selected(firstPreparation),
  }, adminId, db);
  const reservation = db.prepare('SELECT * FROM inventory_reservations WHERE id = ?').get(savedFirst.reservations[0].id);
  assert.equal(reservation.status, 'active');
  assert.equal(reservation.design_file_id, first.designFileId);
  assert.equal(reservation.cut_snapshot_id, firstPreparation.cutSnapshotId);
  const travelerAfterPreparation = workshop.getWorkshopOrderTraveler(first.orderId, db);
  assert.equal(travelerAfterPreparation.designFile.approved, true);
  assert.deepEqual(travelerAfterPreparation.blockers, []);
  const boardOrder = workshop.listWorkshopOrders('in_production', db).find((order) => order.id === first.orderId);
  const boardEntry = deriveWorkshopBoardEntry(boardOrder);
  assert.equal(boardEntry.key, 'ready_for_cut');
  assert.equal(boardEntry.owner, 'S3 technician');
  assert.equal(boardEntry.blocker, '');
  assert.throws(() => workshop.saveProductionPreparation(second.orderId, {
    designFileId: second.designFileId, materialsMode: 'required', materials: [], offcuts: selected(secondPreparation),
  }, adminId, db), (error) => error.status === 409 && /unreserved offcut quantity/i.test(error.message));
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inventory_reservations WHERE offcut_id = ? AND status = 'active'")
    .get(offcut.id).count, 1);

  const canceled = workshop.cancelProductionPreparation(first.orderId, adminId, db);
  assert.equal(canceled.releasedReservations, 1);
  assert.equal(db.prepare('SELECT status FROM inventory_reservations WHERE id = ?').get(reservation.id).status, 'released');
  const savedSecond = workshop.saveProductionPreparation(second.orderId, {
    designFileId: second.designFileId, materialsMode: 'required', materials: [], offcuts: selected(secondPreparation),
  }, adminId, db);
  const started = workshop.startWorkshopProduction(second.orderId, adminId, db);
  assert.equal(started.success, true);
  const cutIssue = await import('../server/modules/workshop/cut-offcut-issue.service.js');
  const issued = cutIssue.confirmWorkshopCutPlanOffcuts(second.orderId, adminId, db);
  assert.equal(issued.idempotent, false);
  assert.equal(db.prepare('SELECT status FROM inventory_reservations WHERE id = ?').get(savedSecond.reservations[0].id).status, 'fulfilled');
  const movement = db.prepare("SELECT * FROM inventory_movements WHERE offcut_id = ? AND source_id = ? AND kind = 'issue'")
    .get(offcut.id, second.orderId);
  assert.equal(movement.design_file_id, second.designFileId);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM inventory_movements WHERE offcut_id = ? AND source_id = ? AND kind = \'issue\'')
    .get(offcut.id, second.orderId).count, 1);
});
