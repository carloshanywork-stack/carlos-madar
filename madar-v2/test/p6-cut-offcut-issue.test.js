import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-p6-cut-offcuts-'));
Object.assign(process.env, {
  MADAR_V2_DATABASE_PATH: join(temporaryDirectory, 'data', 'p6.sqlite'),
  MADAR_V2_STORAGE_ROOT: join(temporaryDirectory, 'storage'),
  MADAR_V2_BACKUP_ROOT: join(temporaryDirectory, 'backups'),
  MADAR_V2_JWT_SECRET: 'p6-local-test-only-secret-with-more-than-32-bytes',
  MADAR_WORKSHOP_PRODUCTION_GATE: '0',
  NODE_ENV: 'test',
  MADAR_REP_MIN_SUPPORTED_VERSION_CODE: '0',
});

const [{ app }, init, { db }, warehouse, quotations, cutOffcutIssue, workshopService] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/init.js'),
  import('../server/database/connection.js'),
  import('../server/modules/warehouse/service.js'),
  import('../server/modules/workshop/quotations.service.js'),
  import('../server/modules/workshop/cut-offcut-issue.service.js'),
  import('../server/modules/workshop/service.js'),
]);

init.initializeDatabase({ initialAdminPassword: 'p6-test-admin-password' });
const adminId = Number(db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id);
const clientId = Number(db.prepare("INSERT INTO clients (code, name) VALUES ('P6-CLIENT', 'P6 synthetic client')").run().lastInsertRowid);
const material = warehouse.createMaterial({
  code: 'P6-BOARD', name: 'P6 synthetic board', unit: 'sheet', minStock: 0,
  unitCostCents: 10000, initialStock: 1,
  dimensions: { widthMm: 1000, heightMm: 1000, thicknessMm: 18 },
  family: 'wood', type: 'MDF', color: 'white',
}, adminId);
let server;
let baseUrl;
let adminCookie;

async function request(path, { method = 'GET', body } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie: adminCookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function newOffcut(code) {
  return warehouse.createOffcut({
    materialId: material.id,
    name: `${code} synthetic reusable offcut`,
    dimensions: '1000x1000 mm',
    quantity: 1,
    unit: 'sheet',
    unitCostCents: 8000,
    notes: 'P6 synthetic test fixture',
  }, adminId);
}

function cutPlan(offcut) {
  return {
    catalogSnapshot: {
      cutting: { kerfMm: 3, rotationAllowed: false, minRemnantWidthMm: 100, minRemnantLengthMm: 100 },
      materials: [{
        code: material.code, family: 'wood', materialType: 'MDF', thicknessMm: 18,
        color: 'white', dimensions: { widthMm: 1000, heightMm: 1000 },
        weightedAverageCostCents: 10000, stock: 1,
      }],
    },
    stockSnapshot: { sources: [
      {
        code: material.code, kind: 'sheet', sourceId: material.id,
        dimensions: { widthMm: 1000, heightMm: 1000 }, availableQuantity: 1, unitValueCents: 10000,
      },
      {
        code: material.code, kind: 'remnant', sourceId: offcut.id, barcode: `OFFCUT-${offcut.id}`,
        dimensions: { widthMm: 1000, heightMm: 1000 }, snapshotDimensions: offcut.dimensions,
        availableQuantity: offcut.quantity, unitValueCents: offcut.unit_cost_cents,
        thicknessMicrons: 18000, color: 'white',
      },
    ], profiles: [] },
    itemLines: [{ quantity: 1, part: {
      code: material.code, widthMm: 600, heightMm: 400, family: 'wood', materialType: 'MDF',
      thicknessMm: 18, color: 'white',
    } }],
    profileLines: [],
    comparison: { manualTransportCostCents: 0, installEnabled: false, finishingQuantity: 0, marginBps: 2500 },
  };
}

function createApprovedOrder(offcut) {
  const plan = cutPlan(offcut);
  const quote = quotations.createQuotation({
    clientId, title: `P6 cut offcut ${offcut.id}`, productType: 'dimension_pricing',
    specifications: {}, targetMargin: 0.25, pricingMode: 'margin', salesTaxRateBps: 0, cutPlan: plan,
  }, adminId, db);
  assert.equal(offcut.quantity, db.prepare('SELECT quantity FROM secondary_warehouse_offcuts WHERE id = ?').get(offcut.id).quantity,
    'quotation preview/snapshot creation does not deduct warehouse inventory');
  const approved = quotations.approveQuotation(quote.id, {
    actorId: adminId, database: db, cutPlan: plan, issueDocuments: false,
  });
  const converted = quotations.convertQuotationToWorkshopOrder(quote.id, {}, adminId, db);
  const snapshot = db.prepare(`SELECT id, stale, payload_json FROM quotation_cut_snapshots
    WHERE quotation_id = ? AND kind = 'approval' ORDER BY version_number DESC LIMIT 1`).get(quote.id);
  assert.ok(snapshot);
  assert.equal(snapshot.stale, 0);
  assert.equal(approved.status, 'approved');
  const payload = JSON.parse(snapshot.payload_json);
  assert.ok(payload.plan.actual.cutPlan.sources.some((source) => source.kind === 'remnant'));
  return { orderId: converted.orderId, snapshotId: snapshot.id };
}

const connectionUrl = new URL('../server/database/connection.js', import.meta.url).href;
const issueServiceUrl = new URL('../server/modules/workshop/cut-offcut-issue.service.js', import.meta.url).href;
const workerSource = `
  (async () => {
    const { workerData, parentPort } = await import('node:worker_threads');
    Object.assign(process.env, workerData.env);
    const [{ db }, service] = await Promise.all([
      import(workerData.connectionUrl),
      import(workerData.issueServiceUrl),
    ]);
    parentPort.postMessage({ type: 'ready' });
    await new Promise((resolve) => parentPort.once('message', resolve));
    try {
      const result = service.confirmWorkshopCutPlanOffcuts(workerData.orderId, workerData.actorId, db);
      parentPort.postMessage({ type: 'result', ok: true, result });
    } catch (error) {
      parentPort.postMessage({ type: 'result', ok: false, status: error.status ?? 500, apiCode: error.apiCode, message: error.message });
    } finally {
      db.close();
    }
  })().catch((error) => {
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({ type: 'worker-error', message: error.message });
  });
`;

function confirmInIndependentConnection(orderId) {
  const worker = new Worker(workerSource, {
    eval: true,
    workerData: {
      orderId, actorId: adminId, connectionUrl, issueServiceUrl,
      env: {
        NODE_ENV: process.env.NODE_ENV,
        MADAR_V2_JWT_SECRET: process.env.MADAR_V2_JWT_SECRET,
        MADAR_WORKSHOP_PRODUCTION_GATE: process.env.MADAR_WORKSHOP_PRODUCTION_GATE,
        MADAR_V2_DATABASE_PATH: process.env.MADAR_V2_DATABASE_PATH,
        MADAR_V2_STORAGE_ROOT: process.env.MADAR_V2_STORAGE_ROOT,
        MADAR_V2_BACKUP_ROOT: process.env.MADAR_V2_BACKUP_ROOT,
      },
    },
  });
  let readyResolve;
  let resultResolve;
  let readyReject;
  let resultReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const result = new Promise((resolve, reject) => { resultResolve = resolve; resultReject = reject; });
  const finished = new Promise((resolve, reject) => {
    worker.once('error', (error) => { readyReject(error); resultReject(error); reject(error); });
    worker.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`P6 worker exited ${code}.`)));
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

test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'p6-test-admin-password' }),
  });
  assert.equal(login.status, 200);
  adminCookie = (login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie'))?.split(';', 1)[0];
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

test('approved cut-plan offcut issue is atomic and idempotent; actual residual dimensions are recorded without inventing a book value', async () => {
  const offcut = newOffcut('P6-RACE');
  const { orderId } = createApprovedOrder(offcut);
  assert.equal(cutOffcutIssue.getWorkshopCutPlanOffcutStatus(orderId, db).canConfirm, true);
  const movementCountBefore = db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE offcut_id = ? AND kind = 'issue'")
    .get(offcut.id).count;
  assert.equal(movementCountBefore, 0, 'approval and preview do not deduct the offcut');

  const workers = [confirmInIndependentConnection(orderId), confirmInIndependentConnection(orderId)];
  await Promise.all(workers.map((worker) => worker.ready));
  for (const worker of workers) worker.worker.postMessage('confirm-now');
  const results = await Promise.all(workers.map((worker) => worker.result));
  await Promise.all(workers.map((worker) => worker.finished));
  assert.ok(results.every((result) => result.ok), JSON.stringify(results));
  assert.equal(results.filter((result) => result.result.idempotent === false).length, 1);
  assert.equal(results.filter((result) => result.result.idempotent === true).length, 1);

  assert.equal(db.prepare('SELECT status FROM secondary_warehouse_offcuts WHERE id = ?').get(offcut.id).status, 'consumed');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE offcut_id = ? AND kind = 'issue'")
    .get(offcut.id).count, 1);
  const operationCount = db.prepare('SELECT COUNT(*) AS count FROM inventory_issue_operations').get().count;
  assert.equal(operationCount, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE entity_type = 'inventory_movement' AND action = 'workshop_issue'")
    .get().count, 1);

  const afterIssue = cutOffcutIssue.getWorkshopCutPlanOffcutStatus(orderId, db);
  assert.equal(afterIssue.canConfirmReturns, true);
  const returnInput = { returns: afterIssue.plannedReturns.map((source) => ({
    offcutId: source.offcutId,
    remnants: source.expected,
  })) };
  const measured = cutOffcutIssue.confirmWorkshopCutPlanReturns(orderId, returnInput, adminId, db);
  assert.equal(measured.success, true);
  assert.equal(measured.results[0].pendingWarehouseReturn, true);
  assert.equal(measured.results[0].valuationStatus, 'review_required');
  const returnedCount = db.prepare('SELECT COUNT(*) AS count FROM secondary_warehouse_offcuts WHERE parent_offcut_id = ?')
    .get(offcut.id).count;
  assert.equal(returnedCount, 0, 'measurements do not create valued inventory until the existing valuation policy is approved');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE source_type = 'workshop_order' AND source_id = ? AND kind = 'offcut_return'")
    .get(orderId).count, 0, 'measurement capture is not a warehouse movement');
  const measuredReplay = cutOffcutIssue.confirmWorkshopCutPlanReturns(orderId, returnInput, adminId, db);
  assert.equal(measuredReplay.idempotent, true);
  assert.equal(cutOffcutIssue.getWorkshopCutPlanOffcutStatus(orderId, db).allReturnsMeasured, true);
  assert.equal(cutOffcutIssue.getWorkshopCutPlanOffcutStatus(orderId, db).allIssued, true);

  const replay = cutOffcutIssue.confirmWorkshopCutPlanOffcuts(orderId, adminId, db);
  assert.equal(replay.idempotent, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE offcut_id = ? AND kind = 'issue'")
    .get(offcut.id).count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM secondary_warehouse_offcuts WHERE parent_offcut_id = ?')
    .get(offcut.id).count, returnedCount);
});

test('an offcut used on another order after approval conflicts and writes no second issue movement', () => {
  const offcut = newOffcut('P6-STALE');
  const { orderId } = createApprovedOrder(offcut);
  const competingOrder = workshopService.createWorkshopOrder({
    clientId, productName: 'P6 competing synthetic issue', machineType: 'manual', salePriceCents: 10000,
    technicianIds: [],
  }, adminId, db);
  warehouse.issueMaterial({
    workshopOrderId: competingOrder.id, sourceWarehouse: 'secondary', offcutId: offcut.id, quantity: 1,
  }, adminId, db);
  assert.throws(() => cutOffcutIssue.confirmWorkshopCutPlanOffcuts(orderId, adminId, db),
    (error) => error.status === 409 && error.apiCode === 'CUT_PLAN_OFFCUT_STALE'
      && /recalculate/i.test(error.message));
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE source_type = 'workshop_order' AND source_id = ? AND kind = 'issue'")
    .get(orderId).count, 0);
  assert.equal(db.prepare('SELECT status FROM secondary_warehouse_offcuts WHERE id = ?').get(offcut.id).status, 'consumed');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE offcut_id = ? AND kind = 'issue'")
    .get(offcut.id).count, 1);
});

test('the authenticated workshop endpoint exposes and confirms the same idempotent issue action used by the order screen', async () => {
  const offcut = newOffcut('P6-API');
  const { orderId } = createApprovedOrder(offcut);
  const statusResponse = await request(`/api/workshop/orders/${orderId}/cut-plan-offcuts`);
  const status = await statusResponse.json();
  assert.equal(statusResponse.status, 200, JSON.stringify(status));
  assert.equal(status.canConfirm, true);

  const firstResponse = await request(`/api/workshop/orders/${orderId}/confirm-cut-plan-offcuts`, { method: 'POST', body: {} });
  const first = await firstResponse.json();
  assert.equal(firstResponse.status, 200, JSON.stringify(first));
  assert.equal(first.idempotent, false);
  const replayResponse = await request(`/api/workshop/orders/${orderId}/confirm-cut-plan-offcuts`, { method: 'POST', body: {} });
  const replay = await replayResponse.json();
  assert.equal(replayResponse.status, 200, JSON.stringify(replay));
  assert.equal(replay.idempotent, true);

  const afterIssue = await (await request(`/api/workshop/orders/${orderId}/cut-plan-offcuts`)).json();
  const returnBody = { returns: afterIssue.plannedReturns.map((source) => ({ offcutId: source.offcutId, remnants: source.expected })) };
  const measuredResponse = await request(`/api/workshop/orders/${orderId}/confirm-cut-plan-returns`, { method: 'POST', body: returnBody });
  const measured = await measuredResponse.json();
  assert.equal(measuredResponse.status, 200, JSON.stringify(measured));
  assert.equal(measured.results[0].pendingWarehouseReturn, true);
  const measuredReplayResponse = await request(`/api/workshop/orders/${orderId}/confirm-cut-plan-returns`, { method: 'POST', body: returnBody });
  const measuredReplay = await measuredReplayResponse.json();
  assert.equal(measuredReplayResponse.status, 200, JSON.stringify(measuredReplay));
  assert.equal(measuredReplay.idempotent, true);
});
