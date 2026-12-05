import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'madar-workshop-closeout-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  MADAR_WORKSHOP_PRODUCTION_GATE: '1',
  MADAR_REP_MIN_SUPPORTED_VERSION_CODE: '0',
  MADAR_V2_JWT_SECRET: 'closeout-local-test-only-secret-with-more-than-32-bytes',
  MADAR_V2_DATA_DIR: join(root, 'data'),
  MADAR_V2_DATABASE_PATH: join(root, 'data', 'closeout.sqlite'),
  MADAR_V2_STORAGE_ROOT: join(root, 'storage'),
  MADAR_V2_BACKUP_ROOT: join(root, 'backups'),
});

const [
  { db },
  { initializeDatabase, migrateWorkshopCostCloseoutMetrics, workshopCostCloseoutMetricsMigration },
  workshop,
  warehouse,
  quotations,
  technician,
  offcutIssue,
  { getWorkshopOrderCosting, getWorkshopProfitabilitySummary },
  { financeAware },
] = await Promise.all([
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/workshop/service.js'),
  import('../server/modules/warehouse/service.js'),
  import('../server/modules/workshop/quotations.service.js'),
  import('../server/modules/workshop/technician.service.js'),
  import('../server/modules/workshop/cut-offcut-issue.service.js'),
  import('../server/modules/workshop/costing.js'),
  import('../server/modules/visibility.js'),
]);

initializeDatabase({ initialAdminPassword: 'closeout-test-admin-password' });
const adminId = Number(db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id);
const clientId = Number(db.prepare("INSERT INTO clients(code, name) VALUES ('W5-CLIENT', 'W5 synthetic client')").run().lastInsertRowid);
const employeeId = Number(db.prepare("INSERT INTO employees(name, department) VALUES ('W5 synthetic technician', 'Workshop')").run().lastInsertRowid);

after(() => {
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

test('closeout migration is additive and safe to replay while legacy quotation starts remain unavailable', () => {
  const legacy = new db.constructor(':memory:');
  legacy.exec(`CREATE TABLE schema_migrations(version TEXT PRIMARY KEY);
    CREATE TABLE product_quotations(id INTEGER PRIMARY KEY, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO product_quotations DEFAULT VALUES;`);
  migrateWorkshopCostCloseoutMetrics(legacy);
  migrateWorkshopCostCloseoutMetrics(legacy);
  const columns = new Set(legacy.prepare('PRAGMA table_info(product_quotations)').all().map((column) => column.name));
  assert.ok(columns.has('estimate_started_at'));
  assert.equal(legacy.prepare('SELECT estimate_started_at FROM product_quotations WHERE id = 1').get().estimate_started_at, null);
  assert.equal(legacy.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version = ?')
    .get(workshopCostCloseoutMetricsMigration).count, 1);
  legacy.close();
});

test('approved workshop closeout reproduces sources, keeps missing actual costs incomplete, records quote metrics, and excludes DEMO documents', async () => {
  const material = warehouse.createMaterial({
    code: 'W5-MDF', name: 'W5 MDF board', unit: 'sheet', minStock: 0, initialStock: 1,
    unitCostCents: 10000, dimensions: { widthMm: 1000, heightMm: 500, thicknessMm: 18 }, family: 'wood', type: 'MDF',
  }, adminId, db);
  const offcut = warehouse.createOffcut({
    materialId: material.id, name: 'W5 valued remainder', dimensions: '1000x500 mm', quantity: 1,
    unit: 'sheet', unitCostCents: 3000, materialKind: 'sheet', widthMm: 1000, lengthMm: 500,
    thicknessMicrons: 18000, color: 'white', valuationStatus: 'documented', valuationReason: 'W5 synthetic source value.',
  }, adminId, db);
  const cutPlan = {
    templateSnapshot: { code: 'W5-CLOSEOUT', version: 1 },
    rateSnapshot: {
      equipmentCentsPerHour: 6000,
      provenance: {
        machine: { valueCentsPerHour: 6000, source: 'synthetic-approved-rate' },
        finishing: { valueCents: 1500, source: 'synthetic-approved-rate' },
        transport: { valueCents: 5000, source: 'synthetic-approved-rate' },
        installation: { valueCents: 2000, source: 'synthetic-approved-rate' },
      },
    },
    catalogSnapshot: {
      cutting: { kerfMm: 3, rotationAllowed: false, minRemnantWidthMm: 100, minRemnantLengthMm: 100 },
      materials: [{ code: material.code, family: 'wood', materialType: 'MDF', thicknessMm: 18,
        color: 'white', finish: 'matte', dimensions: { widthMm: 1000, heightMm: 500 }, weightedAverageCostCents: 10000, stock: 1 }],
    },
    stockSnapshot: { sources: [{
      code: material.code, kind: 'remnant', sourceId: offcut.id, barcode: offcut.tag_code,
      dimensions: { widthMm: 1000, heightMm: 500 }, snapshotDimensions: offcut.dimensions,
      availableQuantity: 1, unitValueCents: 3000, thicknessMicrons: 18000, color: 'white',
    }], profiles: [] },
    itemLines: [{ quantity: 1, part: { code: material.code, name: 'W5 panel', widthMm: 800, heightMm: 400,
      family: 'wood', materialType: 'MDF', thicknessMm: 18, color: 'white', finish: 'matte' } }],
    profileLines: [],
    plannedOperations: [{ code: 'machine-operation', minutes: 30, labor: false, power: false, overheadEligible: false }],
    comparison: {
      manualTransportCostCents: 5000, installEnabled: true, installCostCents: 2000,
      finishingQuantity: 1, finishingUnitCostCents: 1500, finishingName: 'دهان مطفي', finishingUnit: 'unit',
      machineMinutes: 30, machinePricingMode: 'time', marginBps: 2000, salesTaxRateBps: 1400,
    },
  };
  const quote = quotations.createQuotation({
    clientId, title: 'W5 estimate with finish, transport and offcut', productType: 'dimension_pricing',
    specifications: {}, targetMargin: 0.2, pricingMode: 'margin', salesTaxRateBps: 1400,
    cutPlan, preparationDurationSeconds: 125,
  }, adminId, db);
  assert.ok(quote.estimate_started_at);
  assert.equal(quote.cutSnapshots[0].payload.plan.actual.offcutBookValueCents, 3000);
  const approvedQuote = quotations.approveQuotation(quote.id, { actorId: adminId, database: db, cutPlan, issueDocuments: false });
  const approvedComparison = approvedQuote.cutSnapshots.find((snapshot) => snapshot.kind === 'approval').payload.plan;
  const converted = quotations.convertQuotationToWorkshopOrder(quote.id, {
    technicianIds: [employeeId], machineType: 'cnc_router', targetDeliveryDate: '2000-01-01',
  }, adminId, db);
  const design = await workshop.saveWorkshopDesign(converted.orderId, {
    originalname: 'w5-approved.pdf', buffer: Buffer.from('%PDF-1.4 W5 synthetic drawing'),
  }, adminId, db);
  const plannedOffcuts = workshop.getWorkshopOrder(converted.orderId, db).productionPreparation.plannedOffcuts
    .map((entry) => ({ offcutId: entry.offcutId, quantity: entry.quantity }));
  const preparation = workshop.saveProductionPreparation(converted.orderId, {
    designFileId: design.id, materialsMode: 'required', materials: [], offcuts: plannedOffcuts,
  }, adminId, db);
  assert.ok(preparation.reservations.length > 0);
  workshop.startWorkshopProduction(converted.orderId, adminId, db);
  const issued = offcutIssue.confirmWorkshopCutPlanOffcuts(converted.orderId, adminId, db);
  assert.equal(issued.idempotent, false);
  technician.logStageAction(converted.orderId, { id: adminId, role: 'admin' }, {
    stageName: 'cnc_laser', action: 'complete', durationMinutes: 20,
  }, db);

  const beforeClose = getWorkshopOrderCosting(converted.orderId, db).closeout;
  assert.equal(beforeClose.enabled, true);
  assert.deepEqual(beforeClose.reference.lines.map((line) => line.code), beforeClose.estimate.lines.map((line) => line.code));
  assert.deepEqual(beforeClose.estimate.lines.map((line) => line.code), ['materials', 'machine', 'finishing', 'transport', 'installation', 'other']);
  assert.ok(beforeClose.estimate.lines.find((line) => line.code === 'finishing').amountCents > 0);
  assert.ok(beforeClose.estimate.lines.find((line) => line.code === 'transport').amountCents > 0);
  assert.ok(beforeClose.estimate.lines.find((line) => line.code === 'installation').amountCents > 0);
  assert.equal(beforeClose.estimate.lines.find((line) => line.code === 'materials').offcutBookValueCents, 3000);
  assert.equal(beforeClose.actual.lines.find((line) => line.code === 'materials').amountCents, 3000);
  assert.equal(beforeClose.actual.lines.find((line) => line.code === 'machine').amountCents, 2000);
  assert.ok(beforeClose.actual.lines.find((line) => line.code === 'materials').sourceIds.includes(issued.issues[0].movementId));
  assert.ok(beforeClose.actual.lines.find((line) => line.code === 'machine').sourceIds.length > 0);
  assert.equal(beforeClose.actual.totalCents, null, 'an open order has no closeout total');

  technician.submitOrderQualityInspection(converted.orderId, { id: adminId }, { decision: 'approved', notes: 'W5 synthetic QA approval' }, db);
  workshop.transitionWorkshopToDelivered(converted.orderId, { archiveMonth: '2026-12' }, adminId, db);
  const costing = getWorkshopOrderCosting(converted.orderId, db);
  const closeout = costing.closeout;
  assert.equal(closeout.actual.closed, true);
  assert.equal(closeout.actual.workerPayExcluded, true);
  assert.equal(closeout.actual.complete, false);
  assert.equal(closeout.actual.totalCents, null, 'unknown actual lines must not be filled from the estimate');
  assert.ok(closeout.actual.missing.includes('transport'));
  assert.ok(closeout.actual.missing.includes('finishing'));
  assert.ok(closeout.actual.missing.includes('installation'));
  assert.equal(closeout.operatingResultCents, null);
  assert.ok(closeout.estimate.totalCents > 0);
  assert.ok(closeout.estimate.suggestedNetPriceCents > 0);
  assert.ok(closeout.estimate.approvedQuoteNetCents > 0);
  assert.equal(closeout.invoiceNetSalesCents, closeout.estimate.approvedQuoteNetCents);
  assert.ok(closeout.snapshot.approvedAt);
  assert.equal(closeout.snapshot.approvedByUserId, adminId);
  assert.equal(closeout.quotePreparationSeconds >= 120 && closeout.quotePreparationSeconds <= 126, true);
  assert.equal(closeout.offcutSavingsCents, approvedComparison.netSavingsCents);
  assert.equal(closeout.readiness.onTime, false);

  const visibleToOperations = financeAware(costing, { user: { role: 'operations', permissions: [] } });
  assert.equal(visibleToOperations.closeout.estimate.totalCents, undefined);
  assert.equal(visibleToOperations.closeout.estimate.lines[0].amountCents, undefined);
  assert.equal(visibleToOperations.closeout.invoiceNetSalesCents, undefined);

  const legacyQuote = quotations.createQuotation({
    clientId, title: 'W5 old request without timer', productType: 'channel_letters', specifications: {},
    targetMargin: 0.25, pricingMode: 'margin',
  }, adminId, db);
  assert.equal(legacyQuote.estimate_started_at, null, 'requests without an internal start are not backfilled as measured');
  const demoOrder = workshop.createWorkshopOrder({
    clientId, productName: 'DEMO test order', machineType: 'manual', targetDeliveryDate: '2030-01-01',
    salePriceCents: 10000, technicianIds: [],
  }, adminId, db);
  db.prepare('UPDATE workshop_orders SET order_code = ? WHERE id = ?').run('DEMO-MFG-CLOSEOUT', demoOrder.id);

  const summary = getWorkshopProfitabilitySummary(db);
  assert.equal(summary.orders.some((order) => order.orderCode === 'DEMO-MFG-CLOSEOUT'), false);
  assert.equal(summary.productionMetrics.sampleCount, 1);
  assert.equal(summary.productionMetrics.estimatePreparation.measuredSampleCount, 1);
  assert.equal(summary.productionMetrics.estimateVsActual.sampleCount, 0);
  assert.equal(summary.productionMetrics.estimateVsActual.incompleteSampleCount, 1);
  assert.equal(summary.productionMetrics.offcutSavings.sampleCount, 1);
  assert.equal(summary.productionMetrics.offcutSavings.totalCents, approvedComparison.netSavingsCents);
  assert.equal(summary.productionMetrics.onTimeReadiness.sampleCount, 1);
  assert.equal(summary.productionMetrics.onTimeReadiness.onTimeCount, 0);
});
