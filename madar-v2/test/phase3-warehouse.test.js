import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import * as XLSX from 'xlsx';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-phase3-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'phase3.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.NODE_ENV = 'test';

const [{ app }, { db }, { initializeDatabase }] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
]);
const { buildWarehouseWorkbook } = await import('../server/modules/warehouse/export.js');

const adminPassword = 'phase3-test-admin-password';
initializeDatabase({ initialAdminPassword: adminPassword });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'admin', password: adminPassword }),
});
if (!loginResponse.ok) throw new Error(`Test administrator login failed: ${loginResponse.status}`);
const loginCookieHeader = loginResponse.headers.getSetCookie?.()[0] ?? loginResponse.headers.get('set-cookie');
const authCookie = loginCookieHeader?.split(';', 1)[0];
if (!authCookie) throw new Error('Test administrator login did not issue a session cookie.');

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

async function request(path, options = {}, cookie = authCookie) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { ...(options.headers ?? {}), ...(cookie ? { cookie } : {}) },
  });
  return {
    response,
    body: await response.json(),
  };
}

function jsonOptions(method, body) {
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

async function createWorkshopOrder(clientId, productName) {
  const { response, body } = await request('/api/workshop/orders', jsonOptions('POST', {
    clientId,
    productName,
    description: 'Phase 3 warehouse verification order',
    machineType: 'cnc_router',
    targetDeliveryDate: '2026-12-15',
    salePriceCents: 100000,
    technicianIds: [],
  }));
  assert.equal(response.status, 201);
  return body;
}

test('Phase 3 warehouse lifecycle preserves Phase 1/2 domains and reconciles physical stock', async () => {
  const clientResult = await request('/api/clients', jsonOptions('POST', { name: 'Warehouse Verification Client' }));
  assert.equal(clientResult.response.status, 201);
  const clientId = clientResult.body.id;

  const materialResult = await request('/api/warehouse/materials', jsonOptions('POST', {
    code: 'MAT-ACR-3MM',
    name: 'Clear acrylic sheet',
    specification: '3 mm transparent acrylic',
    unit: 'لوح',
    minStock: 2,
    unitCostCents: 12500,
    initialStock: 10,
  }));
  assert.equal(materialResult.response.status, 201);
  const material = materialResult.body;
  assert.equal(material.stock, 10);
  assert.equal(material.unit_cost_cents, 12500);
  assert.equal(material.is_low_stock, false);
  const initialMovement = db.prepare(`
    SELECT kind, quantity, warehouse, source_type FROM inventory_movements WHERE material_id = ?
  `).get(material.id);
  assert.deepEqual(initialMovement, {
    kind: 'purchase',
    quantity: 10,
    warehouse: 'main',
    source_type: 'manual',
  });

  const firstWorkshopOrder = await createWorkshopOrder(clientId, 'Acrylic display stand');
  const excessiveIssue = await request('/api/warehouse/issue', jsonOptions('POST', {
    workshopOrderId: firstWorkshopOrder.id,
    sourceWarehouse: 'main',
    materialId: material.id,
    quantity: 11,
  }));
  assert.equal(excessiveIssue.response.status, 409);
  assert.equal((await request('/api/warehouse/materials')).body.find((row) => row.id === material.id).stock, 10);
  const mainIssue = await request('/api/warehouse/issue', jsonOptions('POST', {
    workshopOrderId: firstWorkshopOrder.id,
    sourceWarehouse: 'main',
    materialId: material.id,
    quantity: 1,
    notes: 'صرف لوح أكريليك شفاف 3 مم',
  }));
  assert.equal(mainIssue.response.status, 201);
  assert.equal(mainIssue.body.movement.kind, 'issue');
  assert.equal(mainIssue.body.movement.warehouse, 'main');
  assert.equal(mainIssue.body.movement.source_type, 'workshop_order');
  assert.equal(mainIssue.body.workshop_order_code, firstWorkshopOrder.order_code);
  assert.equal((await request('/api/warehouse/materials')).body.find((row) => row.id === material.id).stock, 9);

  const ready = await request(`/api/workshop/orders/${firstWorkshopOrder.id}/ready`, jsonOptions('POST', {
    offcuts: [{
      name: 'Acrylic display stand leftover',
      dimensions: '80×40 cm',
      quantity: 1,
      unit: 'قطعة',
      materialId: material.id,
    }],
  }));
  assert.equal(ready.response.status, 200);
  const reusableOffcut = ready.body.offcuts[0];
  assert.equal(reusableOffcut.status, 'available');
  assert.equal(reusableOffcut.dimensions, '80×40 cm');
  assert.equal(reusableOffcut.origin_workshop_order_id, firstWorkshopOrder.id);
  assert.equal(reusableOffcut.valuation_status, 'review_required');

  const secondWorkshopOrder = await createWorkshopOrder(clientId, 'Second acrylic display stand');
  const excessiveOffcutIssue = await request('/api/warehouse/issue', jsonOptions('POST', {
    workshopOrderId: secondWorkshopOrder.id,
    sourceWarehouse: 'secondary',
    offcutId: reusableOffcut.id,
    quantity: 1.5,
  }));
  assert.equal(excessiveOffcutIssue.response.status, 409);
  assert.equal((await request('/api/warehouse/offcuts?status=available')).body
    .find((offcut) => offcut.id === reusableOffcut.id).quantity, 1);
  const secondaryIssue = await request('/api/warehouse/issue', jsonOptions('POST', {
    workshopOrderId: secondWorkshopOrder.id,
    sourceWarehouse: 'secondary',
    offcutId: reusableOffcut.id,
    quantity: 1,
  }));
  assert.equal(secondaryIssue.response.status, 409);
  assert.equal(secondaryIssue.body.code, 'OFFCUT_REVIEW_REQUIRED');
  assert.equal((await request('/api/warehouse/offcuts?status=available')).body
    .find((offcut) => offcut.id === reusableOffcut.id).quantity, 1);
  const invalidScrapSale = await request('/api/warehouse/offcuts/scrap-sales', jsonOptions('POST', {
    offcutIds: [reusableOffcut.id],
    totalSaleAmountCents: 1000,
  }));
  assert.equal(invalidScrapSale.response.status, 409);
  assert.equal(invalidScrapSale.body.code, 'REUSABLE_OFFCUT_CANNOT_BE_SOLD_AS_SCRAP');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM treasury_entries').get().count, 0);

  const operationsUser = await request('/api/users', jsonOptions('POST', {
    username: 'warehouse-operations',
    role: 'operations',
    full_name: 'Warehouse Operations',
    password: 'warehouse-operations-test-password',
  }));
  assert.equal(operationsUser.response.status, 201, JSON.stringify(operationsUser.body));
  const operationsLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'warehouse-operations', password: 'warehouse-operations-test-password' }),
  });
  assert.equal(operationsLogin.status, 200);
  const operationsCookie = (operationsLogin.headers.getSetCookie?.()[0] ?? operationsLogin.headers.get('set-cookie'))
    ?.split(';', 1)[0];
  assert.ok(operationsCookie);
  const forbiddenScrapSale = await request('/api/warehouse/offcuts/scrap-sales', jsonOptions('POST', {
    offcutIds: [reusableOffcut.id],
    totalSaleAmountCents: 1000,
  }), operationsCookie);
  assert.equal(forbiddenScrapSale.response.status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM treasury_entries').get().count, 0);

  const scrapOffcut = await request('/api/warehouse/offcuts', jsonOptions('POST', {
    name: 'Unusable acrylic scrap',
    dimensions: 'small mixed pieces',
    quantity: 1,
    unit: 'kg',
    isScrap: true,
    notes: 'Manual scrap sale test',
  }));
  assert.equal(scrapOffcut.response.status, 201);
  assert.equal(scrapOffcut.body.is_scrap, 1);
  assert.equal(scrapOffcut.body.status, 'available');
  const excessiveScrapSale = await request('/api/warehouse/offcuts/scrap-sales', jsonOptions('POST', {
    offcutIds: [scrapOffcut.body.id],
    totalSaleAmountCents: 5_000_001,
  }));
  assert.equal(excessiveScrapSale.response.status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM treasury_entries').get().count, 0);
  const scrapSale = await request('/api/warehouse/offcuts/scrap-sales', jsonOptions('POST', {
    offcutIds: [scrapOffcut.body.id],
    totalSaleAmountCents: 50000,
    buyerName: 'Local recycler',
  }));
  assert.equal(scrapSale.response.status, 201);
  assert.equal(scrapSale.body.offcuts[0].status, 'scrapped_sold');
  assert.deepEqual(
    db.prepare(`
      SELECT kind, category, amount_cents, reference, notes
      FROM treasury_entries WHERE id = ?
    `).get(scrapSale.body.treasuryEntry.id),
    {
      kind: 'income',
      category: 'إيرادات بيع خردة ومخلفات تشغيل',
      amount_cents: 50000,
      reference: 'بيع خردة بواقي ورشة',
      notes: 'Buyer: Local recycler',
    },
  );

  const maintenance = await request('/api/maintenance/orders', jsonOptions('POST', {
    clientId,
    area: 'Cairo',
    employeeIds: [],
    notes: 'This must not receive warehouse materials.',
  }));
  assert.equal(maintenance.response.status, 201);
  const blockedMaintenanceIssue = await request('/api/warehouse/issue', jsonOptions('POST', {
    maintenanceOrderId: maintenance.body.id,
    sourceWarehouse: 'main',
    materialId: material.id,
    quantity: 1,
    materialCostCents: 12500,
  }));
  assert.equal(blockedMaintenanceIssue.response.status, 400);
  assert.match(blockedMaintenanceIssue.body.error, /Unsupported field/);
  const blockedFinancialIssue = await request('/api/warehouse/issue', jsonOptions('POST', {
    workshopOrderId: maintenance.body.id,
    sourceWarehouse: 'main',
    materialId: material.id,
    quantity: 1,
    materialCostCents: 12500,
  }));
  assert.equal(blockedFinancialIssue.response.status, 400);
  assert.equal((await request('/api/warehouse/materials')).body.find((row) => row.id === material.id).stock, 9);

  const countableOffcut = await request('/api/warehouse/offcuts', jsonOptions('POST', {
    name: 'Counted acrylic remnant', dimensions: '30×20 cm', quantity: 2, unit: 'قطعة',
  }));
  const foundOffcut = await request('/api/warehouse/offcuts', jsonOptions('POST', {
    name: 'Unrecorded remnant', dimensions: '20×10 cm', quantity: 1, unit: 'قطعة',
  }));
  assert.equal(countableOffcut.response.status, 201);
  assert.equal(foundOffcut.response.status, 201);

  const countStart = await request('/api/warehouse/stock-counts/start', jsonOptions('POST', {
    notes: 'Monthly physical count',
  }));
  assert.equal(countStart.response.status, 201);
  assert.equal(countStart.body.status, 'open');
  assert.equal(
    countStart.body.lines.main.length,
    db.prepare('SELECT COUNT(*) AS count FROM materials WHERE active = 1 AND deleted_at IS NULL').get().count,
  );
  assert.ok(countStart.body.lines.main.some((line) => line.material_id === material.id));
  const mainCounts = countStart.body.lines.main.map((line) => ({
    materialId: line.material_id,
    countedQuantity: line.material_id === material.id ? 8 : line.snapshot_quantity,
  }));
  assert.deepEqual(
    countStart.body.lines.offcuts.map((line) => line.offcut_id).sort((a, b) => a - b),
    [reusableOffcut.id, countableOffcut.body.id, foundOffcut.body.id].sort((a, b) => a - b),
  );

  const fractionalMainWithoutChoice = await request('/api/warehouse/issue', jsonOptions('POST', {
    workshopOrderId: secondWorkshopOrder.id,
    sourceWarehouse: 'main',
    materialId: material.id,
    quantity: 0.5,
  }));
  assert.equal(fractionalMainWithoutChoice.response.status, 400);
  assert.equal((await request('/api/warehouse/materials')).body.find((row) => row.id === material.id).stock, 9);

  const duringCountIssue = await request('/api/warehouse/issue', jsonOptions('POST', {
    workshopOrderId: secondWorkshopOrder.id,
    sourceWarehouse: 'main',
    materialId: material.id,
    quantity: 0.5,
    mainWithdrawalMode: 'round_up',
    offcutName: 'Acrylic fractional remainder',
    offcutDimensions: '0.5 sheet equivalent',
  }));
  assert.equal(duringCountIssue.response.status, 201);
  assert.equal(duringCountIssue.body.requested_quantity, 0.5);
  assert.equal(duringCountIssue.body.main_withdrawal_quantity, 1);
  assert.equal(duringCountIssue.body.remainder_quantity, 0.5);
  assert.equal(duringCountIssue.body.movement.quantity, 1);
  assert.equal(duringCountIssue.body.offcutMovement.kind, 'offcut_return');
  assert.equal(duringCountIssue.body.offcutMovement.quantity, 0.5);
  assert.equal(duringCountIssue.body.offcut.quantity, 0.5);
  assert.equal(duringCountIssue.body.offcut.dimensions, '0.5 sheet equivalent');
  assert.equal((await request('/api/warehouse/materials')).body.find((row) => row.id === material.id).stock, 8);

  const incompleteReconciliation = await request(
    `/api/warehouse/stock-counts/${countStart.body.id}/reconcile`,
    jsonOptions('POST', { main: [], offcuts: [] }),
  );
  assert.equal(incompleteReconciliation.response.status, 400);
  const fractionalMainCount = await request(
    `/api/warehouse/stock-counts/${countStart.body.id}/reconcile`,
    jsonOptions('POST', {
      main: mainCounts.map((line) => ({
        ...line,
        countedQuantity: line.materialId === material.id ? 8.5 : line.countedQuantity,
      })),
      offcuts: [
        { offcutId: reusableOffcut.id, countedQuantity: 1 },
        { offcutId: countableOffcut.body.id, countedQuantity: 0 },
        { offcutId: foundOffcut.body.id, countedQuantity: 2 },
      ],
    }),
  );
  assert.equal(fractionalMainCount.response.status, 400);

  const reconciliation = await request(
    `/api/warehouse/stock-counts/${countStart.body.id}/reconcile`,
    jsonOptions('POST', {
      main: mainCounts,
      offcuts: [
        { offcutId: reusableOffcut.id, countedQuantity: 1 },
        { offcutId: countableOffcut.body.id, countedQuantity: 0 },
        { offcutId: foundOffcut.body.id, countedQuantity: 2 },
      ],
      notes: 'Physical count checked by warehouse staff.',
    }),
  );
  assert.equal(reconciliation.response.status, 200);
  assert.equal(reconciliation.body.session.status, 'reconciled');
  assert.equal(reconciliation.body.session.closed_by !== null, true);
  assert.equal((await request('/api/warehouse/materials')).body.find((row) => row.id === material.id).stock, 8);
  const reconciledMaterialLine = reconciliation.body.session.lines.main.find((line) => line.material_id === material.id);
  assert.equal(reconciledMaterialLine.snapshot_quantity, 9);
  assert.equal(reconciledMaterialLine.system_quantity_at_reconcile, 8);
  assert.equal(reconciledMaterialLine.variance_quantity, 0);
  assert.equal(reconciliation.body.variances.filter((variance) => variance.movement_id !== null).length, 2);
  const countMovements = db.prepare(`
    SELECT kind, quantity, warehouse FROM inventory_movements
    WHERE source_type = 'stock_count' AND source_id = ? ORDER BY id
  `).all(countStart.body.id);
  assert.deepEqual(countMovements, [
    { kind: 'variance_loss', quantity: 2, warehouse: 'secondary' },
    { kind: 'variance_gain', quantity: 1, warehouse: 'secondary' },
  ]);
  assert.equal(
    (await request(`/api/warehouse/offcuts?status=variance_lost`)).body[0].id,
    countableOffcut.body.id,
  );
  assert.equal(
    (await request(`/api/warehouse/offcuts?status=available`)).body.some((offcut) => offcut.id === foundOffcut.body.id),
    true,
  );

  const secondReconcile = await request(
    `/api/warehouse/stock-counts/${countStart.body.id}/reconcile`,
    jsonOptions('POST', {
      main: [{ materialId: material.id, countedQuantity: 8 }],
      offcuts: [
        { offcutId: reusableOffcut.id, countedQuantity: 1 },
        { offcutId: countableOffcut.body.id, countedQuantity: 0 },
        { offcutId: foundOffcut.body.id, countedQuantity: 2 },
      ],
    }),
  );
  assert.equal(secondReconcile.response.status, 409);

  const movements = await request('/api/warehouse/movements');
  assert.equal(movements.response.status, 200);
  assert.ok(movements.body.length <= 100);
  assert.equal(
    movements.body.find((row) => row.id === mainIssue.body.movement.id).workshop_order_code,
    firstWorkshopOrder.order_code,
  );
  const productionDetail = await request(`/api/workshop/orders/${firstWorkshopOrder.id}`);
  assert.equal(productionDetail.response.status, 200);
  assert.equal(productionDetail.body.materialConsumption.length, 1);
  assert.equal(productionDetail.body.materialConsumption[0].material_code, 'MAT-ACR-3MM');
  assert.equal(productionDetail.body.materialConsumption[0].warehouse, 'main');

  const emptyStockMaterial = await request('/api/warehouse/materials', jsonOptions('POST', {
    code: 'MAT-EMPTY', name: 'Empty stock material', unit: 'sheet', minStock: 0,
    unitCostCents: 0, initialStock: 0,
  }));
  assert.equal(emptyStockMaterial.response.status, 201);
  assert.equal(emptyStockMaterial.body.is_low_stock, true);
});

test('material catalog API creates zero-stock grades and keeps reference prices finance-only', async () => {
  const catalogResponse = await request('/api/warehouse/materials/catalogs', jsonOptions('POST', {
    name: 'Acrylic API test', category: 'Acrylic', itemKind: 'panel', stockUnit: 'sheet',
    hasGrades: true, tracksLength: true, tracksWidth: true, tracksThickness: true,
    tracksColor: true, tracksFinish: false, dimensionUnit: 'cm',
    referencePriceListKey: 'consumer', referencePriceEffectiveDate: '2026-12-06',
    referencePriceUnit: 'sheet',
    variants: [{ code: 'ACR-API-G1', gradeLabel: 'First', length: 200, width: 130,
      thickness: 0.3, color: 'white', referencePriceCents: 123400 }],
  }));
  assert.equal(catalogResponse.response.status, 201, JSON.stringify(catalogResponse.body));
  const firstGrade = catalogResponse.body.variants[0];
  assert.equal(firstGrade.stock, 0);
  assert.equal(firstGrade.height_mm, 2000);
  assert.equal(firstGrade.width_mm, 1300);
  assert.equal(firstGrade.thickness_microns, 3000);
  assert.equal(firstGrade.catalog_reference_prices[0].price_cents, 123400);

  const addedGrade = await request(`/api/warehouse/materials/catalogs/${catalogResponse.body.catalog.id}/grades`, jsonOptions('POST', {
    code: 'ACR-API-G2', gradeLabel: 'Second', length: 200, width: 130,
    thickness: 0.3, color: 'white',
  }));
  assert.equal(addedGrade.response.status, 201, JSON.stringify(addedGrade.body));
  assert.equal(addedGrade.body.stock, 0);
  assert.equal(addedGrade.body.grade_label, 'Second');

  const salesUser = await request('/api/users', jsonOptions('POST', {
    username: 'catalog-sales-reader', role: 'sales', full_name: 'Catalog Sales Reader',
    password: 'catalog-sales-test-password',
  }));
  assert.equal(salesUser.response.status, 201);
  const salesLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'catalog-sales-reader', password: 'catalog-sales-test-password' }),
  });
  assert.equal(salesLogin.status, 200);
  const salesCookie = (salesLogin.headers.getSetCookie?.()[0] ?? salesLogin.headers.get('set-cookie'))?.split(';', 1)[0];
  assert.ok(salesCookie);
  const salesMaterials = await request('/api/warehouse/materials', {}, salesCookie);
  const salesGrade = salesMaterials.body.find((material) => material.id === firstGrade.id);
  assert.equal(Object.hasOwn(salesGrade, 'catalog_reference_prices'), false);
  const forbiddenPriceWrite = await request('/api/warehouse/materials/catalogs', jsonOptions('POST', {
    name: 'Restricted price catalog', category: 'Acrylic', itemKind: 'panel', stockUnit: 'sheet',
    hasGrades: false, tracksLength: true, tracksWidth: true, tracksThickness: false,
    tracksColor: false, tracksFinish: false, dimensionUnit: 'mm',
    referencePriceListKey: 'consumer',
    variants: [{ code: 'ACR-RESTRICTED', length: 1000, width: 500, referencePriceCents: 10000 }],
  }), salesCookie);
  assert.equal(forbiddenPriceWrite.response.status, 403);
});

test('material category templates apply typed defaults while existing catalogs retain their property snapshot', async () => {
  const categoryPayload = {
    name: 'Template acrylic panels', itemKind: 'panel', stockUnit: 'sheet', hasGrades: true,
    tracksLength: true, tracksWidth: true, tracksThickness: true, tracksColor: true, tracksFinish: false,
    dimensionUnit: 'cm',
    customFields: [
      { key: 'origin', label: 'المنشأ', type: 'select', required: true, options: ['صيني', 'محلي'] },
      { key: 'waterproof', label: 'مقاوم للماء', type: 'boolean', required: true, options: [] },
      { key: 'density', label: 'الكثافة', type: 'number', required: false, options: [], unit: 'g/cm3' },
    ],
  };
  const createdCategory = await request('/api/warehouse/material-categories', jsonOptions('POST', categoryPayload));
  assert.equal(createdCategory.response.status, 201, JSON.stringify(createdCategory.body));
  const categoryId = createdCategory.body.id;
  assert.deepEqual(createdCategory.body.custom_fields.map((field) => field.key), ['origin', 'waterproof', 'density']);

  const duplicateCategory = await request('/api/warehouse/material-categories', jsonOptions('POST', {
    ...categoryPayload, name: 'template ACRYLIC panels',
  }));
  assert.equal(duplicateCategory.response.status, 409);

  const invalidCategory = await request('/api/warehouse/material-categories', jsonOptions('POST', {
    ...categoryPayload, name: 'Invalid select category',
    customFields: [{ key: 'head', label: 'نوع الرأس', type: 'select', required: true, options: [] }],
  }));
  assert.equal(invalidCategory.response.status, 400);

  const catalogResponse = await request('/api/warehouse/materials/catalogs', jsonOptions('POST', {
    categoryId,
    name: 'Template acrylic white',
    variants: [{ code: 'TPL-ACR-G1', gradeLabel: 'أولى', length: 200, width: 130,
      thickness: 0.3, color: 'أبيض', customAttributes: { origin: 'صيني', waterproof: false, density: 1.19 } }],
  }));
  assert.equal(catalogResponse.response.status, 201, JSON.stringify(catalogResponse.body));
  const createdMaterial = catalogResponse.body.variants[0];
  assert.equal(createdMaterial.stock, 0);
  assert.equal(createdMaterial.height_mm, 2000);
  assert.equal(createdMaterial.width_mm, 1300);
  assert.deepEqual(createdMaterial.custom_attributes, { origin: 'صيني', waterproof: false, density: 1.19 });
  assert.equal(createdMaterial.custom_field_definitions.length, 3);

  const renamedTemplate = await request(`/api/warehouse/material-categories/${categoryId}`, jsonOptions('PATCH', {
    ...categoryPayload,
    name: 'Template acrylic renamed',
    customFields: [
      { key: 'origin', label: 'المنشأ', type: 'select', required: true, options: ['محلي'] },
      { key: 'waterproof', label: 'مقاوم للماء', type: 'boolean', required: true, options: [] },
    ],
  }));
  assert.equal(renamedTemplate.response.status, 200, JSON.stringify(renamedTemplate.body));
  const renamedMaterial = (await request('/api/warehouse/materials')).body.find((material) => material.code === 'TPL-ACR-G1');
  assert.equal(renamedMaterial.catalog_category, 'Template acrylic renamed');

  const addedGrade = await request(`/api/warehouse/materials/catalogs/${catalogResponse.body.catalog.id}/grades`, jsonOptions('POST', {
    code: 'TPL-ACR-G2', gradeLabel: 'ثانية', length: 200, width: 130, thickness: 0.3, color: 'أبيض',
    customAttributes: { origin: 'صيني', waterproof: true, density: 1.2 },
  }));
  assert.equal(addedGrade.response.status, 201, JSON.stringify(addedGrade.body));
  assert.deepEqual(addedGrade.body.custom_attributes, { origin: 'صيني', waterproof: true, density: 1.2 });

  const invalidAttribute = await request('/api/warehouse/materials/catalogs', jsonOptions('POST', {
    categoryId, name: 'Invalid acrylic', variants: [{ code: 'TPL-ACR-BAD', gradeLabel: 'أولى',
      length: 200, width: 130, thickness: 0.3, color: 'أبيض', customAttributes: { origin: 'مستورد', waterproof: true } }],
  }));
  assert.equal(invalidAttribute.response.status, 400);

  const missingRequiredAttribute = await request('/api/warehouse/materials/catalogs', jsonOptions('POST', {
    categoryId, name: 'Missing required attribute', variants: [{ code: 'TPL-ACR-MISSING', gradeLabel: 'أولى',
      length: 200, width: 130, thickness: 0.3, color: 'أبيض', customAttributes: { origin: 'صيني' } }],
  }));
  assert.equal(missingRequiredAttribute.response.status, 400);

  const workbook = XLSX.read(buildWarehouseWorkbook(db), { type: 'buffer' });
  const exportedRows = XLSX.utils.sheet_to_json(workbook.Sheets['المخزون الرئيسي']);
  const exportedMaterial = exportedRows.find((row) => row['كود الصنف'] === 'TPL-ACR-G1');
  assert.equal(exportedMaterial['خصائص الفئة'], 'المنشأ: صيني | مقاوم للماء: false | الكثافة: 1.19 g/cm3');
});
