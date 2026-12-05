import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

// R4 acceptance: the cut preview is read-only, the saved estimate freezes the
// algorithm inputs/plan, a later price or stock change is detected on approval,
// an allowed override keeps its reason, an old estimate stays explainable, and
// internal cost never appears in a non-finance API copy.

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-r4-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'r4.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.NODE_ENV = 'test';
process.env.MADAR_REP_MIN_SUPPORTED_VERSION_CODE = '0';

const [{ app }, { db }, init, warehouse] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/warehouse/service.js'),
]);

const adminPassword = 'r4-test-admin-password';
init.initializeDatabase({ initialAdminPassword: adminPassword });
db.prepare("UPDATE settings SET value = '0' WHERE key = 'quotation_issue_documents'").run();

const SHEET_CODE = 'R4-SHEET';
const PART = { widthMm: 600, heightMm: 400 };
const material = warehouse.createMaterial({
  code: SHEET_CODE,
  name: 'لوح قص R4',
  unit: 'sheet',
  minStock: 0,
  unitCostCents: 50000,
  initialStock: 5,
  dimensions: { widthMm: 2000, heightMm: 1000, thicknessMm: 18 },
  family: 'wood',
  type: 'MDF',
  finish: 'raw',
}, 1);

function cutPlan({ unitValueCents = 50000, availableQuantity = 5, kerfMm = 3, rotationAllowed = false } = {}) {
  const dimensions = { widthMm: 2000, heightMm: 1000 };
  return {
    catalogSnapshot: {
      cutting: { kerfMm, rotationAllowed },
      materials: [{
        code: SHEET_CODE,
        family: 'wood',
        materialType: 'MDF',
        thicknessMm: 18,
        finish: 'raw',
        dimensions,
        weightedAverageCostCents: unitValueCents,
      }],
    },
    stockSnapshot: {
      sheets: [{ code: SHEET_CODE, kind: 'sheet', dimensions, availableQuantity, unitValueCents }],
    },
    rateSnapshot: { laborCentsPerHour: 12000 },
    taxPolicySnapshot: { marginBps: 2500, salesTaxRateBps: 0, taxMode: 'exclusive' },
    itemLines: [{ code: SHEET_CODE, dimensions: PART, quantity: 2 }],
  };
}

let server;
let baseUrl;
let adminCookie;

async function login(username, password) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(response.status, 200, `login ${username}`);
  return (response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie'))?.split(';', 1)[0];
}

function request(path, { method = 'GET', cookie = adminCookie, body } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  adminCookie = await login('admin', adminPassword);
});

const clientId = Number(db.prepare(`INSERT INTO clients (code, name) VALUES ('R4-CLIENT', 'عميل قص R4')`)
  .run().lastInsertRowid);

function createQuote(plan = cutPlan(), extra = {}) {
  return request('/api/workshop/quotations', {
    method: 'POST',
    body: {
      clientId,
      title: 'مقايسة قص R4',
      productType: 'custom_signage',
      specifications: {},
      targetMargin: 0.25,
      manualNetSalePriceCents: 400000,
      cutPlan: plan,
      ...extra,
    },
  });
}

test('the cut preview only computes and writes nothing', async () => {
  const before = {
    quotes: db.prepare('SELECT COUNT(*) c FROM product_quotations').get().c,
    snapshots: db.prepare('SELECT COUNT(*) c FROM quotation_cut_snapshots').get().c,
    reservations: db.prepare('SELECT COUNT(*) c FROM inventory_reservations').get().c,
    movements: db.prepare('SELECT COUNT(*) c FROM inventory_movements').get().c,
    invoices: db.prepare('SELECT COUNT(*) c FROM invoices').get().c,
    audit: db.prepare('SELECT COUNT(*) c FROM audit_log').get().c,
  };
  const response = await request('/api/workshop/cut-plan/preview', { method: 'POST', body: cutPlan() });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.cutPlan.placements.length, 2);
  assert.ok(body.algorithmVersion);
  assert.deepEqual(body.blockers, []);
  const afterCounts = {
    quotes: db.prepare('SELECT COUNT(*) c FROM product_quotations').get().c,
    snapshots: db.prepare('SELECT COUNT(*) c FROM quotation_cut_snapshots').get().c,
    reservations: db.prepare('SELECT COUNT(*) c FROM inventory_reservations').get().c,
    movements: db.prepare('SELECT COUNT(*) c FROM inventory_movements').get().c,
    invoices: db.prepare('SELECT COUNT(*) c FROM invoices').get().c,
    audit: db.prepare('SELECT COUNT(*) c FROM audit_log').get().c,
  };
  assert.deepEqual(afterCounts, before, 'preview left no trace');
});

test('saving a quotation freezes the algorithm version, inputs, plan, cost, remnants and scrap', async () => {
  const response = await createQuote();
  const quote = await response.json();
  assert.equal(response.status, 201, JSON.stringify(quote));
  assert.equal(quote.cutSnapshots.length, 1);
  const snapshot = quote.cutSnapshots[0];
  assert.equal(snapshot.kind, 'estimate');
  assert.equal(snapshot.stale, false);
  assert.equal(snapshot.algorithmVersion, quote.cutSnapshots[0].payload.algorithmVersion);
  assert.deepEqual(snapshot.payload.inputs, cutPlan());
  assert.equal(snapshot.payload.plan.cutPlan.placements.length, 2);
  assert.ok(snapshot.payload.plan.cutPlan.sources[0].remnants.length >= 1);
  assert.ok(snapshot.payload.plan.breakdown.issueCents > 0);
  assert.ok(snapshot.payload.plan.breakdown.remnantReturnCents >= 0);
  assert.equal(snapshot.payload.plan.breakdown.costCents, snapshot.payload.plan.breakdown.costCents | 0);
  assert.match(snapshot.inputFingerprint, /^[a-f0-9]{64}$/);
  assert.match(snapshot.priceFingerprint, /^[a-f0-9]{64}$/);
  assert.match(snapshot.stockFingerprint, /^[a-f0-9]{64}$/);
});

test('a price change after the preview is detected and blocks approval until refreshed or overridden', async () => {
  const created = await createQuote();
  const quote = await created.json();
  assert.equal(created.status, 201, JSON.stringify(quote));

  // The catalog price moved after the user saw the estimate.
  db.prepare('UPDATE materials SET weighted_average_cost_cents = 65000 WHERE id = ?').run(material.id);

  const blocked = await request(`/api/workshop/quotations/${quote.id}/approve`, { method: 'POST', body: {} });
  const blockedBody = await blocked.json();
  assert.equal(blocked.status, 409, JSON.stringify(blockedBody));
  assert.equal(blockedBody.code, 'QUOTATION_ESTIMATE_STALE');
  assert.equal(blockedBody.details.changedPrices[0].code, SHEET_CODE);
  assert.equal(blockedBody.details.changedPrices[0].expectedCents, 50000);
  assert.equal(blockedBody.details.changedPrices[0].actualCents, 65000);
  assert.equal(db.prepare('SELECT status FROM product_quotations WHERE id = ?').get(quote.id).status, 'draft',
    'a stale estimate is not approved');

  const override = await request(`/api/workshop/quotations/${quote.id}/approve`, {
    method: 'POST',
    body: { overrideReason: 'اعتماد إداري مؤقت لارتفاع سعر المورد' },
  });
  const approved = await override.json();
  assert.equal(override.status, 200, JSON.stringify(approved));
  assert.equal(approved.status, 'approved');
  const approvalSnapshot = approved.cutSnapshots.find((snapshot) => snapshot.kind === 'approval');
  assert.ok(approvalSnapshot, 'approval saved its own frozen snapshot');
  assert.equal(approvalSnapshot.stale, true);
  assert.equal(approvalSnapshot.overrideReason, 'اعتماد إداري مؤقت لارتفاع سعر المورد');
  assert.equal(approvalSnapshot.staleDetails.changedPrices[0].actualCents, 65000);

  const audit = db.prepare(`SELECT new_values_json FROM audit_log
    WHERE action = 'override_stale_quotation_estimate' AND entity_id = ?`).get(quote.id);
  assert.ok(audit, 'the override is audited');
  assert.match(audit.new_values_json, /اعتماد إداري مؤقت/);
});

test('a stock change is also detected, and the old estimate stays explainable after the catalog moved', async () => {
  db.prepare('UPDATE materials SET weighted_average_cost_cents = 50000 WHERE id = ?').run(material.id);
  const created = await createQuote();
  const quote = await created.json();
  assert.equal(created.status, 201, JSON.stringify(quote));

  db.prepare('UPDATE materials SET stock = 1 WHERE id = ?').run(material.id);
  const blocked = await request(`/api/workshop/quotations/${quote.id}/approve`, { method: 'POST', body: {} });
  const blockedBody = await blocked.json();
  assert.equal(blocked.status, 409);
  assert.equal(blockedBody.code, 'QUOTATION_ESTIMATE_STALE');
  assert.equal(blockedBody.details.changedAvailability[0].code, SHEET_CODE);
  assert.equal(blockedBody.details.changedAvailability[0].expectedQuantity, 5);
  assert.equal(blockedBody.details.changedAvailability[0].actualQuantity, 1);

  // The frozen estimate still shows the price/stock the user saw, so the old
  // number is explainable even though the live catalog now says something else.
  const fetched = await (await request(`/api/workshop/quotations/${quote.id}`)).json();
  const estimate = fetched.cutSnapshots.find((snapshot) => snapshot.kind === 'estimate');
  assert.equal(estimate.payload.expectations.prices[SHEET_CODE], 50000);
  assert.equal(estimate.payload.expectations.availability[SHEET_CODE], 5);
  assert.equal(estimate.payload.plan.breakdown.issueCents, 50000);
  assert.equal(estimate.payload.plan.breakdown.materialNetCents,
    50000 - estimate.payload.plan.breakdown.remnantReturnCents);

  db.prepare('UPDATE materials SET stock = 5 WHERE id = ?').run(material.id);
});

test('approving with a fresh cut plan freezes the approval snapshot without an override', async () => {
  const created = await createQuote();
  const quote = await created.json();
  const refreshed = cutPlan({ unitValueCents: 52000, availableQuantity: 4 });
  db.prepare('UPDATE materials SET weighted_average_cost_cents = 52000, stock = 4 WHERE id = ?').run(material.id);

  const approved = await request(`/api/workshop/quotations/${quote.id}/approve`, {
    method: 'POST',
    body: { cutPlan: refreshed },
  });
  const body = await approved.json();
  assert.equal(approved.status, 200, JSON.stringify(body));
  assert.equal(body.status, 'approved');
  const snapshot = body.cutSnapshots.find((item) => item.kind === 'approval');
  assert.equal(snapshot.stale, false);
  assert.equal(snapshot.overrideReason, null);
  assert.deepEqual(snapshot.payload.inputs, refreshed);

  db.prepare('UPDATE materials SET weighted_average_cost_cents = 50000, stock = 5 WHERE id = ?').run(material.id);
});

test('internal cost is absent from a non-finance API copy while the operational plan stays visible', async () => {
  const created = await createQuote();
  const quote = await created.json();
  const operationsPassword = 'r4-operations-password';
  const userCreation = await request('/api/auth/users', {
    method: 'POST',
    body: { username: 'operations-r4', full_name: 'عمليات R4', role: 'operations', password: operationsPassword },
  });
  assert.equal(userCreation.status, 201, await userCreation.text());
  const operationsCookie = await login('operations-r4', operationsPassword);

  const response = await request(`/api/workshop/quotations/${quote.id}`, { cookie: operationsCookie });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));

  const text = JSON.stringify(body);
  for (const forbidden of ['costCents', 'materialNetCents', 'unitValueCents', 'weightedAverageCostCents', 'issueCents', 'remnantReturnCents', 'laborCents', 'netSalePriceCents', 'estimatedCostCents']) {
    assert.ok(!text.includes(`"${forbidden}"`), `${forbidden} is hidden from a non-finance copy`);
  }
  const estimate = body.cutSnapshots.find((snapshot) => snapshot.kind === 'estimate');
  assert.ok(estimate, 'operational cut snapshot is still returned');
  assert.equal(estimate.payload.plan.cutPlan.placements.length, 2, 'parts/rotation/source remain visible');
  assert.ok(estimate.payload.plan.algorithmVersion, 'algorithm version stays visible');
  assert.ok(estimate.inputFingerprint, 'input fingerprint stays visible');

  // The finance-authorized copy still contains the costing figures.
  const adminView = await (await request(`/api/workshop/quotations/${quote.id}`)).json();
  assert.ok(JSON.stringify(adminView).includes('"costCents"'), 'finance/admin sees the cost breakdown');
});

test('dimension pricing supports multi-unit materials, separated finishing & labor, 0%/50% markup vs margin, preview/save parity, and catalog immutability', async () => {
  const wood = warehouse.createMaterial({ code: 'WD-M2-1', name: 'خشب كونتر', unit: 'm2', minStock: 0, unitCostCents: 20000, initialStock: 50 }, 1);
  const iron = warehouse.createMaterial({ code: 'IR-M-1', name: 'علبة حديد', unit: 'm', minStock: 0, unitCostCents: 10000, initialStock: 50 }, 1);

  // 1000mm x 1000mm x 1 piece: wood = 1 m2 (200 EGP), iron = 1 m (100 EGP), finishing = 500 EGP, labor = 2h * 100 = 200 EGP => total = 1000 EGP (100000 cents)
  const baseSpecs = {
    widthMm: 1000,
    heightMm: 1000,
    pieceCount: 1,
    materials: [{ materialId: wood.id }, { materialId: iron.id }, { materialId: wood.id }], // duplicate wood ignored
    finishingCostCents: 50000,
    laborHours: 2,
    laborHourlyRateCents: 10000,
  };

  // 0% markup => 1000 EGP
  const zeroPreviewRes = await request('/api/workshop/quotations/estimate-preview', {
    method: 'POST',
    body: { productType: 'dimension_pricing', specifications: baseSpecs, pricingMode: 'markup', targetMargin: 0 },
  });
  const zeroPreview = await zeroPreviewRes.json();
  assert.equal(zeroPreviewRes.status, 200, JSON.stringify(zeroPreview));
  assert.equal(zeroPreview.totalCostCents, 100000);
  assert.equal(zeroPreview.netSalePriceCents, 100000);
  assert.equal(zeroPreview.breakdown.materials.length, 2);

  // 50% markup => 1500 EGP
  const markup50 = await (await request('/api/workshop/quotations/estimate-preview', {
    method: 'POST',
    body: { productType: 'dimension_pricing', specifications: baseSpecs, pricingMode: 'markup', targetMargin: 0.5 },
  })).json();
  assert.equal(markup50.totalCostCents, 100000);
  assert.equal(markup50.netSalePriceCents, 150000);

  // 50% margin => 2000 EGP
  const margin50 = await (await request('/api/workshop/quotations/estimate-preview', {
    method: 'POST',
    body: { productType: 'dimension_pricing', specifications: baseSpecs, pricingMode: 'margin', targetMargin: 0.5 },
  })).json();
  assert.equal(margin50.totalCostCents, 100000);
  assert.equal(margin50.netSalePriceCents, 200000);

  // Save quotation with 50% markup and verify exact preview/save parity
  const savedRes = await request('/api/workshop/quotations', {
    method: 'POST',
    body: {
      clientId,
      title: 'مقايسة مقاس خشب وحديد',
      productType: 'dimension_pricing',
      specifications: baseSpecs,
      pricingMode: 'markup',
      targetMargin: 0.5,
      salesTaxRateBps: 1400,
    },
  });
  assert.equal(savedRes.status, 201);
  const saved = await savedRes.json();
  assert.equal(saved.estimated_cost_cents, markup50.totalCostCents);
  assert.equal(saved.net_sale_price_cents, markup50.netSalePriceCents);

  // Mutate catalog price and verify saved quotation snapshot stays unchanged
  db.prepare('UPDATE materials SET unit_cost_cents = 99900 WHERE id = ?').run(wood.id);
  const reloaded = await (await request(`/api/workshop/quotations/${saved.id}`)).json();
  assert.equal(reloaded.estimated_cost_cents, 100000);
  assert.equal(reloaded.net_sale_price_cents, 150000);
  const specsObj = JSON.parse(reloaded.specifications_json);
  assert.equal(specsObj.__estimateSnapshot.breakdown.materials[0].unitCostCents, 20000);
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try {
    if (db.open) db.close();
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
