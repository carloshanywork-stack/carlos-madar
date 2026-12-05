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
  { initializeDatabase, migrateWorkshopCostCloseoutMetrics, workshopCostCloseoutMetricsMigration,
    migrateWorkshopServiceExpenseActuals, workshopServiceExpenseActualsMigration },
  workshop,
  warehouse,
  quotations,
  technician,
  offcutIssue,
  { getWorkshopOrderCosting, getWorkshopProfitabilitySummary },
  { recordSalesReceipt },
  { createWorkshopServiceExpense, confirmNoWorkshopServiceExpense, linkExistingWorkshopServiceExpense,
    listUnlinkedWorkshopServiceExpenses, reverseWorkshopServiceExpenseLink, getWorkshopServiceExpenseOperation },
  { createTreasuryEntry, getCashBalanceCents, insertTreasuryEntry },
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
  import('../server/modules/finance/invoices.service.js'),
  import('../server/modules/finance/workshop-service-expenses.service.js'),
  import('../server/modules/finance/treasury.service.js'),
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

test('actual service expense migration is additive, idempotent, and records its schema version', () => {
  const legacy = new db.constructor(':memory:');
  legacy.exec('CREATE TABLE schema_migrations(version TEXT PRIMARY KEY);');
  migrateWorkshopServiceExpenseActuals(legacy);
  migrateWorkshopServiceExpenseActuals(legacy);
  assert.equal(legacy.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version = ?')
    .get(workshopServiceExpenseActualsMigration).count, 1);
  assert.ok(legacy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workshop_service_expense_links'").get());
  assert.ok(legacy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workshop_service_no_expense_confirmations'").get());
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
      machineMinutes: 30, machinePricingMode: 'time', marginBps: 2000, salesTaxRateBps: 0,
    },
  };
  const quote = quotations.createQuotation({
    clientId, title: 'W5 estimate with finish, transport and offcut', productType: 'dimension_pricing',
    specifications: {}, targetMargin: 0.2, pricingMode: 'manual', manualNetSalePriceCents: 125_000, salesTaxRateBps: 0,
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
  const deliveredOrder = workshop.getWorkshopOrder(converted.orderId, db);
  const invoice = deliveredOrder.salesInvoice;
  const issuedInvoice = db.prepare('SELECT subtotal_cents, tax_cents, total_cents FROM invoices WHERE id = ?').get(invoice.id);
  assert.equal(issuedInvoice.subtotal_cents, 125_000);
  assert.equal(issuedInvoice.tax_cents, 0);
  assert.equal(issuedInvoice.total_cents, 125_000);
  const partialReceiptCents = 40_000;
  recordSalesReceipt(invoice.id, {
    amountCents: partialReceiptCents,
    operationId: '5cf0fcbf-dc81-4d59-bf87-09e979aa7c2b',
    notes: 'W5 synthetic partial receipt',
  }, adminId, db);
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
  assert.equal(closeout.invoiceCollectedCents, partialReceiptCents);
  assert.equal(closeout.invoiceRemainingCents, invoice.total_cents - partialReceiptCents);
  assert.equal(closeout.operatingMarginBps, null, 'an incomplete actual cost must not show a margin');
  assert.ok(closeout.snapshot.approvedAt);
  assert.equal(closeout.snapshot.approvedByUserId, adminId);
  assert.equal(closeout.quotePreparationSeconds >= 120 && closeout.quotePreparationSeconds <= 126, true);
  assert.equal(closeout.offcutSavingsCents, approvedComparison.netSavingsCents);
  assert.equal(closeout.readiness.onTime, false);

  const visibleToOperations = financeAware(costing, { user: { role: 'operations', permissions: [] } });
  assert.equal(visibleToOperations.closeout.estimate.totalCents, undefined);
  assert.equal(visibleToOperations.closeout.estimate.lines[0].amountCents, undefined);
  assert.equal(visibleToOperations.closeout.invoiceNetSalesCents, undefined);
  assert.equal(visibleToOperations.closeout.invoiceCollectedCents, undefined);
  assert.equal(visibleToOperations.closeout.invoiceRemainingCents, undefined);

  const issuedMovementId = issued.issues[0].movementId;
  db.prepare('UPDATE inventory_movements SET unit_cost_cents = 0 WHERE id = ?').run(issuedMovementId);
  const zeroValuedCloseout = getWorkshopOrderCosting(converted.orderId, db).closeout;
  assert.equal(zeroValuedCloseout.actual.lines.find((line) => line.code === 'materials').amountCents, 0,
    'a documented zero valuation is a real amount, not a missing amount');
  assert.equal(zeroValuedCloseout.actual.lines.find((line) => line.code === 'materials').status, 'confirmed-issue-movements');
  db.prepare('UPDATE inventory_movements SET unit_cost_cents = NULL WHERE id = ?').run(issuedMovementId);
  const missingHistoricalValue = getWorkshopOrderCosting(converted.orderId, db);
  assert.equal(missingHistoricalValue.materialsUsed.find((movement) => movement.movement_id === issuedMovementId).stamped_unit_cost_cents, null,
    'legacy movement costs stay missing instead of using the material current price');
  assert.equal(missingHistoricalValue.materialCostCents, null);
  assert.equal(missingHistoricalValue.totalCostCents, null);
  assert.equal(missingHistoricalValue.marginPercent, null);
  db.prepare('UPDATE inventory_movements SET unit_cost_cents = 3000 WHERE id = ?').run(issuedMovementId);

  const funding = createTreasuryEntry({ kind: 'income', category: 'W5 synthetic opening cash', amountCents: 1_000_000 }, adminId, db);
  const zeroConfirmation = confirmNoWorkshopServiceExpense({
    operationId: '3e2e8cb1-c7ef-4f59-9d2b-c8fd3b8d67ad', orderId: converted.orderId, category: 'finishing',
  }, adminId, db);
  assert.equal(getWorkshopOrderCosting(converted.orderId, db).closeout.actual.lines.find((line) => line.code === 'finishing').status,
    'confirmed-no-expense');
  const finishingOperation = {
    operationId: '40c3a563-77a4-4ca6-97b0-b2ec0ceaf69f', orderId: converted.orderId,
    category: 'finishing', amountCents: 12_500, reference: 'W5 finish receipt', notes: 'Synthetic closeout expense',
  };
  const firstFinishing = createWorkshopServiceExpense(finishingOperation, adminId, db);
  const balanceAfterFinishing = getCashBalanceCents(db);
  const { app } = await import('../server/app.js');
  const apiServer = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    apiServer.once('listening', resolve);
    apiServer.once('error', reject);
  });
  try {
    const apiBase = `http://127.0.0.1:${apiServer.address().port}`;
    const loginResponse = await fetch(`${apiBase}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'closeout-test-admin-password' }),
    });
    assert.equal(loginResponse.status, 200);
    const cookie = (loginResponse.headers.getSetCookie?.()[0] ?? loginResponse.headers.get('set-cookie'))?.split(';', 1)[0];
    assert.ok(cookie);
    const endpointReplay = await fetch(`${apiBase}/api/finance/workshop-service-expenses`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(finishingOperation),
    });
    assert.equal(endpointReplay.status, 201);
    assert.equal((await endpointReplay.json()).entry.id, firstFinishing.entry.id);
    const operationCheck = await fetch(`${apiBase}/api/finance/workshop-service-expense-operations/${finishingOperation.operationId}`, {
      headers: { cookie },
    });
    assert.equal(operationCheck.status, 200);
    assert.equal((await operationCheck.json()).response.entry.id, firstFinishing.entry.id);
  } finally {
    await new Promise((resolve) => apiServer.close(resolve));
  }
  const replayedFinishing = createWorkshopServiceExpense(finishingOperation, adminId, db);
  assert.equal(replayedFinishing.entry.id, firstFinishing.entry.id, 'a retry replays the same expense and link');
  assert.equal(getCashBalanceCents(db), balanceAfterFinishing, 'a retry does not debit cash twice');
  assert.throws(() => createWorkshopServiceExpense({ ...finishingOperation, amountCents: 12_501 }, adminId, db),
    /already used for a different request/);
  assert.equal(getWorkshopServiceExpenseOperation(finishingOperation.operationId, adminId, db).response.entry.id,
    firstFinishing.entry.id, 'an authenticated operation lookup verifies the durable result');
  assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM workshop_service_expense_operations
    WHERE operation_id = ?`).get(finishingOperation.operationId).count, 1);
  assert.equal(db.prepare('SELECT revoked_at FROM workshop_service_no_expense_confirmations WHERE id = ?')
    .get(zeroConfirmation.confirmation.id).revoked_at !== null, true,
  'recording an expense revokes and audits the previous zero confirmation');
  const secondFinishing = createWorkshopServiceExpense({
    operationId: 'd412acdc-d98e-46bb-9cd9-4ed85920f8f8', orderId: converted.orderId,
    category: 'finishing', amountCents: 52_500, reference: 'W5 finish second receipt',
  }, adminId, db);
  const transportEntry = createTreasuryEntry({
    kind: 'expense', category: 'freight direct', amountCents: 3_200, reference: 'W5 freight source',
  }, adminId, db).entry;
  const linkedTransport = linkExistingWorkshopServiceExpense({
    operationId: 'ec38839a-21bd-48de-b20f-571f227dd10d', orderId: converted.orderId,
    category: 'transport', treasuryEntryId: transportEntry.id,
  }, adminId, db);
  const additionalTransport = createWorkshopServiceExpense({
    operationId: '72bf00f9-904a-44e2-8a0c-914719e0a0a2', orderId: converted.orderId,
    category: 'transport', amountCents: 6_800, reference: 'W5 freight second receipt',
  }, adminId, db);
  const installOperation = createWorkshopServiceExpense({
    operationId: 'c8a14d47-6dd8-4168-a8cc-3a539b35decb', orderId: converted.orderId,
    category: 'installation', amountCents: 4_750, reference: 'W5 install receipt',
  }, adminId, db);
  const additionalInstallation = createWorkshopServiceExpense({
    operationId: '697d1a8a-8b5e-40ce-af60-c5f46a7ee58a', orderId: converted.orderId,
    category: 'installation', amountCents: 5_250, reference: 'W5 installation second receipt',
  }, adminId, db);
  assert.equal(listUnlinkedWorkshopServiceExpenses(converted.orderId, db).some((entry) => entry.id === transportEntry.id), false);
  assert.throws(() => linkExistingWorkshopServiceExpense({
    operationId: '93594d43-3668-493b-8b3e-3b81d6f83106', orderId: converted.orderId,
    category: 'transport', treasuryEntryId: transportEntry.id,
  }, adminId, db), /already linked/);
  const cashExpenseWithInvoice = insertTreasuryEntry({ database: db, kind: 'expense', category: 'supplier payment',
    amountCents: 1_000, invoiceId: invoice.id, actorId: adminId });
  const payrollExpense = insertTreasuryEntry({ database: db, kind: 'expense', category: 'Payroll', amountCents: 1_000,
    employeeId, actorId: adminId });
  assert.throws(() => linkExistingWorkshopServiceExpense({
    operationId: '2f1004d3-3c37-48b3-825d-1d83b54e9ef0', orderId: converted.orderId,
    category: 'transport', treasuryEntryId: cashExpenseWithInvoice,
  }, adminId, db), /invoice payments/);
  assert.throws(() => linkExistingWorkshopServiceExpense({
    operationId: 'd3abcaac-9978-4afc-8b2a-588469783808', orderId: converted.orderId,
    category: 'installation', treasuryEntryId: payrollExpense,
  }, adminId, db), /invoice payments/);
  const closedWithExpenses = getWorkshopOrderCosting(converted.orderId, db).closeout;
  assert.equal(closedWithExpenses.actual.complete, true);
  assert.equal(closedWithExpenses.actual.lines.find((line) => line.code === 'finishing').amountCents, 65_000);
  assert.deepEqual(closedWithExpenses.actual.lines.find((line) => line.code === 'finishing').sourceIds,
    [firstFinishing.entry.id, secondFinishing.entry.id]);
  assert.equal(closedWithExpenses.actual.lines.find((line) => line.code === 'transport').amountCents, 10_000);
  assert.equal(closedWithExpenses.actual.lines.find((line) => line.code === 'installation').amountCents, 10_000);
  assert.equal(closedWithExpenses.actual.totalCents, 90_000);
  assert.equal(closedWithExpenses.invoiceNetSalesCents, issuedInvoice.subtotal_cents);
  assert.equal(closedWithExpenses.operatingResultCents,
    closedWithExpenses.invoiceNetSalesCents - closedWithExpenses.actual.totalCents);
  assert.equal(closedWithExpenses.operatingResultCents, 35_000,
    'EGP 1,250 net sales less EGP 900 actual cost yields EGP 350 operating result before wages');
  assert.equal(closedWithExpenses.invoiceCollectedCents, partialReceiptCents);
  assert.equal(closedWithExpenses.invoiceRemainingCents, issuedInvoice.total_cents - partialReceiptCents);
  assert.equal(closedWithExpenses.invoiceCollectedCents, 40_000);
  assert.equal(closedWithExpenses.invoiceRemainingCents, 85_000);
  assert.deepEqual(closedWithExpenses.actual.lines.find((line) => line.code === 'installation').sourceIds,
    [installOperation.entry.id, additionalInstallation.entry.id]);
  assert.ok(getCashBalanceCents(db) < funding.cashBalanceCents);
  const costDetailsHiddenFromOperations = financeAware(getWorkshopOrderCosting(converted.orderId, db), {
    user: { role: 'operations', permissions: [] },
  }).closeout;
  const hiddenServiceLine = costDetailsHiddenFromOperations.actual.lines.find((line) => line.code === 'finishing');
  assert.equal(hiddenServiceLine.amountCents, undefined);
  assert.equal(hiddenServiceLine.sources[0].amountCents, undefined);
  assert.equal(hiddenServiceLine.sources[0].treasuryEntryId, undefined);
  const reversedLink = reverseWorkshopServiceExpenseLink(linkedTransport.link.id, {
    operationId: 'c2282071-b084-42e8-b32e-b9347cb99888', reason: 'W5 synthetic link correction',
  }, adminId, db);
  assert.equal(reversedLink.reversed, true);
  assert.equal(db.prepare('SELECT id FROM treasury_entries WHERE id = ?').get(transportEntry.id).id, transportEntry.id,
    'reversing a job association does not delete or alter the cash expense');
  const costAfterReverse = getWorkshopOrderCosting(converted.orderId, db).closeout;
  assert.equal(costAfterReverse.actual.lines.find((line) => line.code === 'transport').amountCents, additionalTransport.link.amount_cents);
  assert.equal(costAfterReverse.actual.complete, true, 'the remaining linked transport receipt still covers the service cost');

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
  const unavailableStageLogDb = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return (sql) => {
        if (String(sql).includes('FROM workshop_stage_logs')) throw new Error('synthetic stage-log query failure');
        return target.prepare(sql);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const incompleteLegacyCosts = getWorkshopOrderCosting(demoOrder.id, unavailableStageLogDb);
  assert.equal(incompleteLegacyCosts.laborCostCents, null,
    'an unreadable stage log must not be reported as zero labor cost');
  assert.equal(incompleteLegacyCosts.machineCostCents, null,
    'an unreadable stage log must not be reported as zero machine cost');
  assert.equal(incompleteLegacyCosts.totalCostCents, null,
    'a failed stage-log read must make the legacy total cost unknown');
  assert.equal(incompleteLegacyCosts.grossProfitCents, null,
    'unknown costs must not produce a profit figure');
  assert.throws(() => createWorkshopServiceExpense({
    operationId: '0b6cacdb-afcf-4ed0-bf13-54f1544c41c2', orderId: demoOrder.id,
    category: 'transport', amountCents: 100,
  }, adminId, db), /approved workshop cost-comparison snapshot/);

  const summary = getWorkshopProfitabilitySummary(db);
  assert.equal(summary.orders.some((order) => order.orderCode === 'DEMO-MFG-CLOSEOUT'), false);
  assert.equal(summary.productionMetrics.sampleCount, 1);
  assert.equal(summary.productionMetrics.estimatePreparation.measuredSampleCount, 1);
  assert.equal(summary.productionMetrics.estimateVsActual.sampleCount, 1);
  assert.equal(summary.productionMetrics.estimateVsActual.incompleteSampleCount, 0);
  assert.equal(summary.productionMetrics.offcutSavings.sampleCount, 1);
  assert.equal(summary.productionMetrics.offcutSavings.totalCents, approvedComparison.netSavingsCents);
  assert.equal(summary.productionMetrics.onTimeReadiness.sampleCount, 1);
  assert.equal(summary.productionMetrics.onTimeReadiness.onTimeCount, 0);
});
