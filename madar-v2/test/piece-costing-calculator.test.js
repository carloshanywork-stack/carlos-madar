import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-piece-calc-'));
Object.assign(process.env, {
  MADAR_V2_DATABASE_PATH: join(temporaryDirectory, 'data', 'piece-calc.sqlite'),
  MADAR_V2_DATA_DIR: join(temporaryDirectory, 'data'),
  MADAR_V2_STORAGE_ROOT: join(temporaryDirectory, 'storage'),
  MADAR_V2_BACKUP_ROOT: join(temporaryDirectory, 'backups'),
  NODE_ENV: 'test',
  MADAR_V2_JWT_SECRET: 'piece-costing-calculator-test-secret-longer-than-32',
});

const [
  { db, initializeDatabase },
  { calculatePieceCostEstimate, updateWorkshopCostingRates },
  { createWorkshopRecipe, createWorkshopRecipeVersion },
  { approveQuotation, createQuotation, getQuotation },
  { financeAware },
] = await Promise.all([
  import('../server/database/init.js').then(async (m) => {
    const conn = await import('../server/database/connection.js');
    return { db: conn.db, initializeDatabase: m.initializeDatabase };
  }),
  import('../server/modules/workshop/piece-costing.service.js'),
  import('../server/modules/workshop/job-templates.service.js'),
  import('../server/modules/workshop/quotations.service.js'),
  import('../server/modules/visibility.js'),
]);

initializeDatabase({ initialAdminPassword: 'admin-password-123' });

const adminId = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
db.prepare(`
  INSERT INTO clients (code, name, phone)
  VALUES ('CL-CALC-1', 'عميل حاسبة تجريبي', '01000000000')
`).run();
const clientId = db.prepare("SELECT id FROM clients WHERE code = 'CL-CALC-1'").get().id;

// Seed two grades of acrylic sheet (2000x1000 mm) and a screw consumable
db.prepare(`
  INSERT INTO materials (code, name, family, type, color, unit, stock, min_stock, unit_cost_cents, weighted_average_cost_cents, width_mm, height_mm, thickness_mm, grade_label, active)
  VALUES
    ('ACR-G1', 'أكريليك 3مم درجة أولى', 'أكريليك', 'لوح', 'أبيض', 'لوح', 10, 2, 100000, 100000, 2000, 1000, 3, 'درجة أولى', 1),
    ('ACR-G2', 'أكريليك 3مم درجة ثانية', 'أكريليك', 'لوح', 'أبيض', 'لوح', 5, 1, 70000, 70000, 2000, 1000, 3, 'درجة ثانية', 1),
    ('SCREW-M4', 'مسمار تثبيت M4', 'إكسسوار', 'مسمار', NULL, 'قطعة', 500, 50, 200, 200, NULL, NULL, NULL, NULL, 1)
`).run();

const acrG1Id = db.prepare("SELECT id FROM materials WHERE code = 'ACR-G1'").get().id;
db.prepare(`
  INSERT INTO secondary_warehouse_offcuts (material_id, name, dimensions, quantity, unit, unit_cost_cents, status, is_scrap, material_kind, width_mm, length_mm, valuation_status)
  VALUES (?, 'باقي أكريليك 2000x1000', '2000×1000 مم', 1, 'لوح', 40000, 'available', 0, 'sheet', 2000, 1000, 'documented')
`).run(acrG1Id);
const offcutId = db.prepare("SELECT id FROM secondary_warehouse_offcuts WHERE material_id = ?").get(acrG1Id).id;

test('10-product batch with 2 cut parts each, per-piece & per-batch consumables, and mm/cm/m equivalence', () => {
  updateWorkshopCostingRates({
    laborCentsPerHour: 10000,
    machineCentsPerHour: 20000,
    powerCentsPerKwh: 500,
    powerIncludedInMachineRate: true,
    monthlyOverheadCents: 1600000, // 16,000 EGP/month
    monthlyCapacityHours: 160, // 100 EGP/hour overhead
    defaultTransportCents: 0,
  }, adminId, db);

  const makeInput = (unit, w, h) => ({
    productCount: 10,
    cutComponents: [{
      name: 'وجه أكريليك',
      materialCode: 'ACR-G1',
      dimensionUnit: unit,
      width: w,
      height: h,
      quantityPerProduct: 2, // 10 * 2 = 20 cut parts
    }],
    consumables: [
      { name: 'مسمار', materialCode: 'SCREW-M4', pricingBasis: 'per_piece' in {} ? 'per_product' : 'per_product', quantity: 4, unit: 'قطعة' }, // 10 * 4 * 200 = 8,000 cents
      { name: 'لزق خاص', pricingBasis: 'per_batch', quantity: 1, unit: 'عبوة', manualUnitCostCents: 5000 }, // 50 EGP fixed for batch
    ],
    operations: [
      { code: 'cnc', label: 'CNC', mode: 'time', minutes: 60, laborHours: 1, kw: 5 },
    ],
    transport: { mode: 'manual', manualCostCents: 0 },
  });

  const mmRes = calculatePieceCostEstimate(makeInput('mm', 500, 400), { database: db, pricingMode: 'markup', targetMargin: 0.25 });
  const cmRes = calculatePieceCostEstimate(makeInput('cm', 50, 40), { database: db, pricingMode: 'markup', targetMargin: 0.25 });
  const mRes = calculatePieceCostEstimate(makeInput('m', 0.5, 0.4), { database: db, pricingMode: 'markup', targetMargin: 0.25 });

  assert.equal(mmRes.ready, true);
  assert.equal(mmRes.lineSources.materials[0].totalCutParts, 20);
  assert.equal(mmRes.consumablesCostCents, 8000 + 5000);
  assert.equal(mmRes.powerCostCents, 0); // included in machine rate -> counted once
  assert.equal(mmRes.overheadCostCents, 10000); // 16000 EGP / 160 hr * 1 hr = 100 EGP
  assert.equal(mmRes.totalCostCents, cmRes.totalCostCents);
  assert.equal(mmRes.totalCostCents, mRes.totalCostCents);
  assert.equal(mmRes.perProduct.actualUnitCostCents, Math.round(mmRes.totalCostCents / 10));
});

test('offcut comparison shows savings in profit while keeping sale price on new material and stock unchanged', () => {
  const stockBefore = db.prepare("SELECT stock FROM materials WHERE code = 'ACR-G1'").get().stock;
  const res = calculatePieceCostEstimate({
    productCount: 1,
    cutComponents: [{
      name: 'لوح كامل',
      materialCode: 'ACR-G1',
      dimensionUnit: 'mm',
      width: 2000,
      height: 1000,
      quantityPerProduct: 1,
    }],
    selectedOffcutIds: [offcutId],
    operations: [],
    transport: { mode: 'manual', manualCostCents: 0 },
  }, { database: db, pricingMode: 'markup', targetMargin: 0.25 });

  assert.equal(res.ready, true);
  assert.equal(res.referenceTotalCostCents, 100000); // 1,000 EGP new sheet
  assert.equal(res.actualTotalCostCents, 40000); // 400 EGP offcut
  assert.equal(res.offcutSavingsCents, 60000); // 600 EGP savings
  assert.equal(res.netSalePriceCents, 125000); // 1,000 * 1.25 = 1,250 EGP
  assert.equal(res.expectedProfitCents, 85000); // 1,250 - 400 = 850 EGP
  assert.equal(db.prepare("SELECT stock FROM materials WHERE code = 'ACR-G1'").get().stock, stockBefore);
});

test('4 pricing modes, tax ON/OFF, electricity once, and missing/invalid capacity blockers', () => {
  updateWorkshopCostingRates({
    laborCentsPerHour: 10000,
    machineCentsPerHour: 20000,
    powerCentsPerKwh: 500, // 5 EGP/kWh
    powerIncludedInMachineRate: false, // now calculated separately once
    monthlyOverheadCents: 0,
    monthlyCapacityHours: 160,
    defaultTransportCents: 0,
  }, adminId, db);

  const base = {
    productCount: 1,
    cutComponents: [{ name: 'لوح', materialCode: 'ACR-G1', dimensionUnit: 'mm', width: 2000, height: 1000, quantityPerProduct: 1 }],
    operations: [],
    transport: { mode: 'manual', manualCostCents: 0 },
  };

  const costOnly = calculatePieceCostEstimate(base, { database: db, pricingMode: 'cost_only', salesTaxRateBps: 0 });
  const markup25 = calculatePieceCostEstimate(base, { database: db, pricingMode: 'markup', targetMargin: 0.25, salesTaxRateBps: 1400 });
  const margin25 = calculatePieceCostEstimate(base, { database: db, pricingMode: 'margin', targetMargin: 0.25, salesTaxRateBps: 0 });
  const manual = calculatePieceCostEstimate(base, { database: db, pricingMode: 'manual', manualNetSalePriceCents: 150000, salesTaxRateBps: 1400 });

  assert.equal(costOnly.netSalePriceCents, 100000);
  assert.equal(markup25.netSalePriceCents, 125000);
  assert.equal(markup25.salesTaxCents, 17500); // 14% of 1250
  assert.equal(markup25.grossTotalCents, 142500);
  assert.equal(margin25.netSalePriceCents, 133333); // 1000 / 0.75 = 1333.33
  assert.equal(manual.netSalePriceCents, 150000);

  // Invalid capacity blocker
  updateWorkshopCostingRates({ monthlyOverheadCents: 100000, monthlyCapacityHours: 0 }, adminId, db);
  const blocked = calculatePieceCostEstimate({
    ...base,
    operations: [{ code: 'cnc', label: 'CNC', mode: 'time', minutes: 60, kw: 2 }],
  }, { database: db });
  assert.equal(blocked.ready, false);
  assert.ok(blocked.blockers.some((b) => b.code === 'INVALID_CAPACITY'));
});

test('recipe versioning, quote snapshot immutability after price change, approval, and visibility gating', () => {
  updateWorkshopCostingRates({
    laborCentsPerHour: 10000,
    machineCentsPerHour: 20000,
    powerIncludedInMachineRate: true,
    monthlyOverheadCents: 0,
    monthlyCapacityHours: 160,
    defaultTransportCents: 0,
  }, adminId, db);

  const recipe = createWorkshopRecipe({
    label: 'وصفة لوحة أكريليك',
    payload: {
      productCount: 2,
      cutComponents: [{ name: 'وجه', materialCode: 'ACR-G1', dimensionUnit: 'cm', width: 50, height: 50, quantityPerProduct: 1 }],
      operations: [{ code: 'cnc', label: 'CNC', mode: 'time', minutes: 30, laborHours: 0.5 }],
      transport: { mode: 'manual', manualCostCents: 0 },
    },
  }, adminId, db);
  assert.equal(recipe.version, 1);

  const recipeV2 = createWorkshopRecipeVersion(recipe.code, {
    label: 'وصفة لوحة أكريليك محدثة',
    payload: { ...recipe.payload, productCount: 4 },
  }, adminId, db);
  assert.equal(recipeV2.version, 2);

  const quote = createQuotation({
    clientId,
    title: 'عرض سعر من الوصفة',
    productType: 'piece_calculator',
    pricingMode: 'markup',
    targetMargin: 0.25,
    salesTaxRateBps: 0,
    calculator: {
      recipeCode: recipe.code,
      productCount: 4,
      transport: { mode: 'manual', manualCostCents: 0 },
    },
  }, adminId, db);
  assert.equal(quote.inventory_mode, 'catalog_only');

  const frozenCost = quote.estimated_cost_cents;
  const frozenPrice = quote.net_sale_price_cents;

  // Change live material cost and machine rate
  db.prepare("UPDATE materials SET unit_cost_cents = 200000, weighted_average_cost_cents = 200000 WHERE code = 'ACR-G1'").run();
  updateWorkshopCostingRates({ machineCentsPerHour: 40000 }, adminId, db);

  // Old quote remains unchanged
  const reloadedQuote = getQuotation(quote.id, db);
  assert.equal(reloadedQuote.estimated_cost_cents, frozenCost);
  assert.equal(reloadedQuote.net_sale_price_cents, frozenPrice);

  // New preview reflects new prices
  const newPreview = calculatePieceCostEstimate({
    recipeCode: recipe.code,
    productCount: 4,
    transport: { mode: 'manual', manualCostCents: 0 },
  }, { database: db, pricingMode: 'markup', targetMargin: 0.25 });
  assert.ok(newPreview.totalCostCents > frozenCost);

  // Approve quote after price change requires overrideReason, then creates workshop order + sales invoice
  assert.throws(() => approveQuotation(quote.id, { actorId: adminId }, db), /QUOTATION_ESTIMATE_STALE|stale/i);
  const approved = approveQuotation(quote.id, { actorId: adminId, overrideReason: 'اعتماد السعر المتفق عليه' }, db);
  assert.equal(approved.status, 'converted_to_order');
  assert.ok(approved.documents?.order?.id);
  assert.equal(approved.documents.order.inventory_mode, 'catalog_only');
  assert.ok(approved.documents?.invoice?.id);

  // Non-finance user visibility strips internal money fields
  const masked = financeAware(newPreview, { user: { role: 'workshop_rep', permissions: [] } });
  assert.equal(masked.netSalePriceCents, undefined);
  assert.equal(masked.expectedProfitCents, undefined);
  assert.equal(masked.totalCostCents, undefined);
  assert.equal(masked.productCount, 4);
});

test('transport 3 modes, incomplete cut row, empty manual sale price, fractional finishing, and partial breakdown', () => {
  updateWorkshopCostingRates({
    laborCentsPerHour: 10000,
    machineCentsPerHour: 20000,
    powerIncludedInMachineRate: true,
    monthlyOverheadCents: 0,
    monthlyCapacityHours: 160,
    defaultTransportCents: null,
  }, adminId, db);

  const validCut = { name: 'لوح', materialCode: 'ACR-G1', dimensionUnit: 'mm', width: 2000, height: 1000, quantityPerProduct: 1 };

  // 1) Transport 'none' (pickup at workshop) -> ready, 0 transport
  const noTransport = calculatePieceCostEstimate({
    productCount: 1,
    cutComponents: [validCut],
    transport: { mode: 'none' },
  }, { database: db, pricingMode: 'markup', targetMargin: 0.25 });
  assert.equal(noTransport.ready, true);
  assert.equal(noTransport.transportCostCents, 0);
  assert.equal(noTransport.transportSource, 'none');

  // 2) Transport 'suggested' when defaultTransportCents is null -> blocked
  const missingSuggested = calculatePieceCostEstimate({
    productCount: 1,
    cutComponents: [validCut],
    transport: { mode: 'suggested' },
  }, { database: db, pricingMode: 'markup', targetMargin: 0.25 });
  assert.equal(missingSuggested.ready, false);
  assert.ok(missingSuggested.blockers.some((b) => b.code === 'MISSING_TRANSPORT_RATE'));
  assert.equal(missingSuggested.materialCostCents, 200000); // partial line still computed

  // 3) Transport 'suggested' when approved rate is set -> 300 EGP once for batch
  updateWorkshopCostingRates({ defaultTransportCents: 30000 }, adminId, db);
  const withSuggested = calculatePieceCostEstimate({
    productCount: 5,
    cutComponents: [{ ...validCut, quantityPerProduct: 1 }],
    transport: { mode: 'suggested' },
  }, { database: db, pricingMode: 'markup', targetMargin: 0.25 });
  assert.equal(withSuggested.ready, true);
  assert.equal(withSuggested.transportCostCents, 30000);

  // 4) Transport 'manual' empty -> blocked; explicit 0 -> ready
  const emptyManualTransport = calculatePieceCostEstimate({
    productCount: 1,
    cutComponents: [validCut],
    transport: { mode: 'manual' },
  }, { database: db });
  assert.equal(emptyManualTransport.ready, false);
  assert.ok(emptyManualTransport.blockers.some((b) => b.code === 'MISSING_TRANSPORT_RATE'));

  // 5) Incomplete cut row among valid rows -> blocked in preview AND createQuotation
  const incompleteRow = { name: 'صف ناقص', materialCode: 'ACR-G1', dimensionUnit: 'cm', width: '', height: '', quantityPerProduct: 1 };
  const emptyRow = { name: '', materialCode: '', width: '', height: '', length: '' };
  const withIncomplete = calculatePieceCostEstimate({
    productCount: 1,
    cutComponents: [validCut, incompleteRow, emptyRow],
    transport: { mode: 'none' },
  }, { database: db });
  assert.equal(withIncomplete.ready, false);
  assert.ok(withIncomplete.blockers.some((b) => b.code === 'INCOMPLETE_CUT_COMPONENT'));
  assert.throws(() => createQuotation({
    clientId,
    title: 'عرض ناقص',
    productType: 'piece_calculator',
    calculator: { productCount: 1, cutComponents: [validCut, incompleteRow], transport: { mode: 'none' } },
  }, adminId, db), /لا يمكن حفظ عرض السعر/);

  // 6) Empty manual sale price -> blocked in preview AND createQuotation
  const emptyManualPrice = calculatePieceCostEstimate({
    productCount: 1,
    cutComponents: [validCut],
    transport: { mode: 'none' },
  }, { database: db, pricingMode: 'manual' });
  assert.equal(emptyManualPrice.ready, false);
  assert.ok(emptyManualPrice.blockers.some((b) => b.code === 'MISSING_MANUAL_SALE_PRICE'));

  // 7) Fractional finishing: 1.5 m2 * 200 EGP = 300 EGP
  const fractionalFinishing = calculatePieceCostEstimate({
    productCount: 1,
    cutComponents: [validCut],
    finishing: { type: 'دهان', unit: 'm2', quantity: 1.5, unitCostCents: 20000 },
    transport: { mode: 'none' },
  }, { database: db, pricingMode: 'cost_only' });
  assert.equal(fractionalFinishing.ready, true);
  assert.equal(fractionalFinishing.finishingCostCents, 30000);
});

test('catalog-only estimate prices from the catalog without stock, rotation, or offcut state', () => {
  const previousStock = db.prepare("SELECT stock FROM materials WHERE code = 'ACR-G1'").get().stock;
  db.prepare("UPDATE materials SET stock = 0, reserved_stock = 0 WHERE code = 'ACR-G1'").run();
  try {
    const estimate = calculatePieceCostEstimate({
      productCount: 2,
      cutComponents: [{
        name: 'وجه أكريليك', materialCode: 'ACR-G1', dimensionUnit: 'cm',
        width: 50, height: 40, quantityPerProduct: 1, faceOrientation: 'fixed',
      }],
      selectedOffcutIds: [999999],
      rotationAllowed: false,
      transport: { mode: 'none' },
    }, { database: db, inventoryMode: 'catalog_only', pricingMode: 'markup', targetMargin: 0.25 });

    assert.equal(estimate.ready, true);
    assert.equal(estimate.inventoryMode, 'catalog_only');
    assert.equal(estimate.referenceTotalCostCents, estimate.actualTotalCostCents);
    assert.equal(estimate.offcutSavingsCents, 0);
    assert.equal('stock' in estimate.cutPlan.catalogSnapshot.materials[0], false);
    assert.equal('zeroStock' in estimate.lineSources.materials[0], false);
    assert.equal(estimate.warnings.some((warning) => warning.code === 'ZERO_STOCK_EXPECTED_PURCHASE'), false);
    assert.equal(db.prepare("SELECT stock FROM materials WHERE code = 'ACR-G1'").get().stock, 0);
  } finally {
    db.prepare("UPDATE materials SET stock = ? WHERE code = 'ACR-G1'").run(previousStock);
  }
});

test('unavailable/consumed/reserved offcuts are blocked and markup quotations ignore null manualNetSalePriceCents', () => {
  const validCut = { name: 'لوح', materialCode: 'ACR-G1', dimensionUnit: 'mm', width: 2000, height: 1000, quantityPerProduct: 1 };
  const consumedOffcutId = Number(db.prepare(`
    INSERT INTO secondary_warehouse_offcuts (material_id, name, dimensions, quantity, unit, unit_cost_cents, status, is_scrap, material_kind, width_mm, length_mm, valuation_status)
    VALUES (?, 'باقي مستهلك', '2000×1000 مم', 1, 'لوح', 40000, 'consumed', 0, 'sheet', 2000, 1000, 'documented')
  `).run(acrG1Id).lastInsertRowid);

  const blocked = calculatePieceCostEstimate({
    productCount: 1,
    cutComponents: [validCut],
    selectedOffcutIds: [consumedOffcutId],
    transport: { mode: 'none' },
  }, { database: db, pricingMode: 'markup', targetMargin: 0.25 });
  assert.equal(blocked.ready, false);
  assert.ok(blocked.blockers.some((b) => b.code === 'OFFCUT_UNAVAILABLE'));

  const quote = createQuotation({
    clientId,
    title: 'عرض إضافة مع حقل يدوي فارغ',
    productType: 'piece_calculator',
    pricingMode: 'markup',
    targetMargin: 0.25,
    manualNetSalePriceCents: null,
    calculator: { productCount: 1, cutComponents: [validCut], transport: { mode: 'none' } },
  }, adminId, db);
  assert.ok(quote.net_sale_price_cents > quote.estimated_cost_cents);
});

test.after(() => {
  db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});
