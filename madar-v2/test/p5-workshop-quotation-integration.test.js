import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-p5-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'p5.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.MADAR_V2_JWT_SECRET = 'p5-local-test-only-secret-with-more-than-32-bytes';
process.env.NODE_ENV = 'test';
process.env.MADAR_REP_MIN_SUPPORTED_VERSION_CODE = '0';

const [{ app }, { db }, init, warehouse] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/warehouse/service.js'),
]);
const { calculateSignageJobEstimate } = await import('../server/modules/workshop/quotations.service.js');

init.initializeDatabase({ initialAdminPassword: 'p5-test-admin-password' });
const material = warehouse.createMaterial({
  code: 'P5-DEMO-BOARD',
  name: 'P5 test MDF board',
  unit: 'sheet',
  minStock: 0,
  unitCostCents: 10000,
  initialStock: 1,
  dimensions: { widthMm: 2000, heightMm: 1000, thicknessMm: 18 },
  family: 'wood',
  type: 'MDF',
}, 1);
const clientId = Number(db.prepare("INSERT INTO clients (code, name) VALUES ('P5-DEMO-CLIENT', 'P5 test client')")
  .run().lastInsertRowid);

const cutPlan = {
  templateSnapshot: { code: 'acrylic-sign', version: 1, label: 'لافتة أكريليك' },
  operationalReferences: { preparationSource: 'manual-entry', rateSetId: 'P5-SYNTHETIC' },
  rateSnapshot: { provenance: { transport: { valueCents: 0, source: 'manual-entry' } } },
  catalogSnapshot: {
    cutting: { kerfMm: 3, rotationAllowed: false },
    materials: [{
      code: material.code,
      family: 'wood',
      materialType: 'MDF',
      thicknessMm: 18,
      dimensions: { widthMm: 2000, heightMm: 1000 },
      weightedAverageCostCents: 10000,
      stock: 1,
    }],
  },
  stockSnapshot: {
    sources: [{
      code: material.code,
      kind: 'sheet',
      dimensions: { widthMm: 2000, heightMm: 1000 },
      availableQuantity: 1,
      unitValueCents: 10000,
    }],
    profiles: [],
  },
  itemLines: [{ quantity: 1, part: { code: material.code, widthMm: 2000, heightMm: 1000, family: 'wood', materialType: 'MDF', thicknessMm: 18 } }],
  profileLines: [],
  comparison: { manualTransportCostCents: 0, installEnabled: false, finishingQuantity: 0, marginBps: 2500 },
};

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
    body: JSON.stringify({ username: 'admin', password: 'p5-test-admin-password' }),
  });
  assert.equal(login.status, 200);
  adminCookie = (login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie'))?.split(';', 1)[0];
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

test('quotation preview and saved estimate use the comparison and freeze its price inputs', async () => {
  const previewResponse = await request('/api/workshop/quotations/estimate-preview', {
    method: 'POST',
    body: {
      productType: 'dimension_pricing',
      pricingMode: 'margin',
      targetMargin: 0.25,
      salesTaxRateBps: 1400,
      cutPlan,
    },
  });
  const preview = await previewResponse.json();
  assert.equal(previewResponse.status, 200, JSON.stringify(preview));
  assert.equal(preview.ready, true);
  assert.equal(preview.comparison.reference.costCents, 10000);
  assert.equal(preview.comparison.actual.costCents, 10000);
  assert.equal(preview.netSalePriceCents, 13333);
  assert.equal(preview.grossTotalCents, 15200);
  assert.equal(preview.comparison.templateSnapshot.version, 1);
  assert.equal(preview.comparison.operationalReferences.rateSetId, 'P5-SYNTHETIC');

  const quoteResponse = await request('/api/workshop/quotations', {
    method: 'POST',
    body: {
      clientId,
      title: 'P5 quotation preview acceptance',
      productType: 'dimension_pricing',
      specifications: {},
      targetMargin: 0.25,
      pricingMode: 'margin',
      salesTaxRateBps: 1400,
      cutPlan,
    },
  });
  const quote = await quoteResponse.json();
  assert.equal(quoteResponse.status, 201, JSON.stringify(quote));
  assert.equal(quote.estimated_cost_cents, 10000);
  assert.equal(quote.net_sale_price_cents, 13333);
  assert.equal(quote.cutSnapshots.length, 1);
  assert.equal(quote.cutSnapshots[0].payload.plan.ready, true);
  assert.equal(quote.cutSnapshots[0].payload.plan.reference.costCents, 10000);
  assert.equal(quote.cutSnapshots[0].payload.plan.actual.costCents, 10000);
  assert.deepEqual(quote.cutSnapshots[0].payload.inputs.templateSnapshot, cutPlan.templateSnapshot);
  assert.deepEqual(quote.cutSnapshots[0].payload.inputs.rateSnapshot.provenance.transport, { valueCents: 0, source: 'manual-entry' });
  cutPlan.templateSnapshot.version = 2;
  const reloaded = await request(`/api/workshop/quotations/${quote.id}`);
  const oldQuote = await reloaded.json();
  assert.equal(oldQuote.cutSnapshots[0].payload.inputs.templateSnapshot.version, 1);
  cutPlan.templateSnapshot.version = 1;
});

test('cut-plan preview leaves stock, reservations, workshop orders and invoices unchanged', async () => {
  const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
  const before = ['inventory_movements', 'inventory_reservations', 'workshop_orders', 'invoices'].map(count);
  const response = await request('/api/workshop/cut-plan/preview', { method: 'POST', body: cutPlan });
  const result = await response.json();
  const afterCounts = ['inventory_movements', 'inventory_reservations', 'workshop_orders', 'invoices'].map(count);

  assert.equal(response.status, 200, JSON.stringify(result));
  assert.deepEqual(afterCounts, before);
});

test('quotation preparation enforces the live material orientation over a stale client snapshot', () => {
  db.prepare('UPDATE materials SET width_mm = 1100, height_mm = 750 WHERE id = ?').run(material.id);
  const requestPlan = structuredClone(cutPlan);
  requestPlan.catalogSnapshot = {
    ...requestPlan.catalogSnapshot,
    cutting: { kerfMm: 0, rotationAllowed: true },
    materials: [{
      ...requestPlan.catalogSnapshot.materials[0],
      faceOrientation: 'none',
      dimensions: { widthMm: 1100, heightMm: 750 },
      supplierPriceCents: 10000,
    }],
  };
  requestPlan.stockSnapshot = {
    sources: [{ code: material.code, kind: 'sheet', dimensions: { widthMm: 1100, heightMm: 750 },
      availableQuantity: 1, unitValueCents: 10000 }],
    profiles: [],
  };
  requestPlan.itemLines = [{ quantity: 1, part: {
    code: material.code, widthMm: 700, heightMm: 1000, faceOrientation: 'none', family: 'wood', materialType: 'MDF',
  } }];

  const unrestrictedEstimate = calculateSignageJobEstimate('dimension_pricing', {}, 0.25, {
    database: db, cutPlan: requestPlan, pricingMode: 'margin',
  });
  assert.equal(unrestrictedEstimate.comparison.actual.cutPlan.placements.length, 1);

  warehouse.updateMaterialFaceOrientation(material.id, 'fixed', 1);
  const fixedOrientationEstimate = calculateSignageJobEstimate('dimension_pricing', {}, 0.25, {
    database: db, cutPlan: requestPlan, pricingMode: 'margin',
  });
  assert.equal(fixedOrientationEstimate.comparison.actual.cutPlan.placements.length, 0);
  assert.ok(fixedOrientationEstimate.comparison.shortages.length > 0);
});

test('a selected offcut that became unavailable is reported before saving a quotation', async () => {
  const offcut = warehouse.createOffcut({
    materialId: material.id,
    name: 'P5 consumed test offcut',
    dimensions: '2000x1000 mm',
    quantity: 1,
    unit: 'sheet',
    unitCostCents: 0,
    notes: 'synthetic P5 test row',
  }, 1);
  db.prepare("UPDATE secondary_warehouse_offcuts SET status = 'consumed' WHERE id = ?").run(offcut.id);
  const plan = {
    ...cutPlan,
    stockSnapshot: {
      ...cutPlan.stockSnapshot,
      sources: [...cutPlan.stockSnapshot.sources, {
        code: material.code,
        kind: 'remnant',
        sourceId: offcut.id,
        barcode: `OFFCUT-${offcut.id}`,
        dimensions: { widthMm: 2000, heightMm: 1000 },
        availableQuantity: 1,
        unitValueCents: 0,
      }],
    },
  };
  const response = await request('/api/workshop/quotations/estimate-preview', {
    method: 'POST',
    body: { productType: 'dimension_pricing', targetMargin: 0.25, pricingMode: 'margin', cutPlan: plan },
  });
  const preview = await response.json();
  assert.equal(response.status, 200, JSON.stringify(preview));
  assert.equal(preview.ready, false);
  assert.ok(preview.comparison.blockers.some((blocker) => blocker.code === 'OFFCUT_UNAVAILABLE'));
});
