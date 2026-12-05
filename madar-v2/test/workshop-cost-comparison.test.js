import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateWorkshopCostComparison } from '../server/modules/workshop/cost-comparison.service.js';
import { calculateProfileCutPlan } from '../server/modules/workshop/profile-cut-planning.service.js';
import { financeAware } from '../server/modules/visibility.js';

function inputs(overrides = {}) {
  const material = {
    code: 'DEMO-BOARD',
    family: 'wood',
    materialType: 'MDF',
    thicknessMm: 18,
    dimensions: { widthMm: 2000, heightMm: 1000 },
    weightedAverageCostCents: 10000,
  };
  return {
    catalogSnapshot: { cutting: { kerfMm: 3, minRemnantWidthMm: 100, minRemnantLengthMm: 100 }, materials: [material] },
    rateSnapshot: {},
    taxPolicySnapshot: {},
    stockSnapshot: { sources: [] },
    itemLines: [{ quantity: 1, part: { code: material.code, widthMm: 2000, heightMm: 1000 } }],
    extraCosts: [{ code: 'other-costs', kind: 'service', scope: 'perOrder', amountCents: 7000 }],
    comparison: {
      manualTransportCostCents: 0,
      installEnabled: false,
      finishingQuantity: 0,
      laborHours: 4,
      pricingMode: 'margin',
      marginBps: 2500,
      salesTaxRateBps: 1400,
    },
    ...overrides,
  };
}

test('reference material cost, prior charged offcut, actual profit and tax follow the P5 example', () => {
  const result = calculateWorkshopCostComparison(inputs({
    stockSnapshot: {
      sources: [{
        code: 'DEMO-BOARD', kind: 'remnant', barcode: 'DEMO-REMNANT-1',
        dimensions: { widthMm: 2000, heightMm: 1000 }, availableQuantity: 1,
        unitValueCents: 0, priceReason: 'قيمته الدفترية صفر بعد تحميلها سابقاً',
      }],
    },
  }));

  assert.equal(result.ready, true);
  assert.equal(result.reference.costCents, 17000);
  assert.equal(result.reference.purchaseUnits, 1);
  assert.equal(result.actual.costCents, 7000);
  assert.equal(result.actual.purchaseUnits, 0);
  assert.equal(result.actual.offcutBookValueCents, 0);
  assert.equal(result.newPurchaseSavingsCents, 10000);
  assert.equal(result.netSavingsCents, 10000);
  assert.equal(result.laborHours, 4);
  assert.equal(result.pricing.referenceSalePriceCents, 22667);
  assert.equal(result.pricing.expectedProfitCents, 15667);
  assert.equal(result.pricing.salesTaxCents, 3173);
  assert.equal(result.pricing.grossTotalCents, 25840);
});

test('a 20% sale margin keeps the new-material quote at 212.50 EGP while offcut value changes net savings', () => {
  const base = inputs({
    comparison: { manualTransportCostCents: 0, installEnabled: false, finishingQuantity: 0, marginBps: 2000 },
  });
  const run = (unitValueCents, priceReason) => calculateWorkshopCostComparison({
    ...base,
    stockSnapshot: { sources: [{
      code: 'DEMO-BOARD', kind: 'remnant', sourceId: `DEMO-${unitValueCents}`,
      dimensions: { widthMm: 2000, heightMm: 1000 }, availableQuantity: 1,
      unitValueCents, ...(priceReason ? { priceReason } : {}),
    }] },
  });
  const zero = run(0, 'قيمة صفرية موثقة في بيانات الاختبار');
  const thirty = run(3000);

  assert.equal(zero.reference.costCents, 17000);
  assert.equal(zero.actual.costCents, 7000);
  assert.equal(zero.netSavingsCents, 10000);
  assert.equal(zero.pricing.referenceSalePriceCents, 21250);
  assert.equal(thirty.actual.costCents, 10000);
  assert.equal(thirty.netSavingsCents, 7000);
  assert.equal(thirty.actual.offcutBookValueCents, 3000);
  assert.equal(thirty.newPurchaseSavingsCents, 10000);
  assert.equal(thirty.pricing.referenceSalePriceCents, 21250);
  assert.deepEqual(thirty, calculateWorkshopCostComparison({
    ...base,
    stockSnapshot: { sources: [{
      code: 'DEMO-BOARD', kind: 'remnant', sourceId: 'DEMO-3000',
      dimensions: { widthMm: 2000, heightMm: 1000 }, availableQuantity: 1, unitValueCents: 3000,
    }] },
  }));
});

test('manufacturing price uses new-material cost for sale price and offcut cost for expected profit', () => {
  const fixture = inputs({
    catalogSnapshot: { cutting: { kerfMm: 0 }, materials: [{
      code: 'DEMO-BOARD', family: 'wood', dimensions: { widthMm: 2000, heightMm: 1000 },
      weightedAverageCostCents: 100000,
    }] },
    stockSnapshot: { sources: [{
      code: 'DEMO-BOARD', kind: 'remnant', barcode: 'DEMO-REMNANT-P3',
      dimensions: { widthMm: 2000, heightMm: 1000 }, availableQuantity: 1, unitValueCents: 90000,
    }] },
    extraCosts: [],
    comparison: {
      manualTransportCostCents: 0,
      installEnabled: false,
      finishingQuantity: 0,
      laborHours: 5,
      pricingMode: 'margin',
      marginBps: 2000,
      salesTaxRateBps: 1400,
    },
  });

  const targetMargin = calculateWorkshopCostComparison(fixture);
  assert.equal(targetMargin.reference.costCents, 100000);
  assert.equal(targetMargin.actual.costCents, 90000);
  assert.equal(targetMargin.pricing.referenceSalePriceCents, 125000);
  assert.equal(targetMargin.pricing.expectedProfitCents, 35000);
  assert.equal(targetMargin.pricing.salesTaxCents, 17500);
  assert.equal(targetMargin.pricing.grossTotalCents, 142500);
  assert.equal(targetMargin.laborHours, 5);

  const manual = calculateWorkshopCostComparison({
    ...fixture,
    comparison: { ...fixture.comparison, pricingMode: 'manual', manualNetSalePriceCents: 110000 },
  });
  assert.equal(manual.pricing.referenceSalePriceCents, 110000);
  assert.equal(manual.pricing.expectedProfitCents, 20000);
  assert.equal(Number((manual.pricing.expectedProfitCents / manual.pricing.referenceSalePriceCents * 100).toFixed(2)), 18.18);

  const zeroSale = calculateWorkshopCostComparison({
    ...fixture,
    comparison: { ...fixture.comparison, pricingMode: 'manual', manualNetSalePriceCents: 0 },
  });
  assert.equal(zeroSale.pricing.referenceSalePriceCents, 0);
  assert.equal(zeroSale.pricing.expectedProfitCents, -90000);
});

test('a partial offcut with a book value is charged, and equal new purchase units mean zero purchase savings', () => {
  const fixture = inputs({
    itemLines: [{ quantity: 2, part: { code: 'DEMO-BOARD', widthMm: 500, heightMm: 400 } }],
    stockSnapshot: {
      sources: [{
        code: 'DEMO-BOARD', kind: 'remnant', barcode: 'DEMO-REMNANT-2',
        dimensions: { widthMm: 500, heightMm: 400 }, availableQuantity: 1,
        unitValueCents: 2500,
      }],
    },
    comparison: { manualTransportCostCents: 0, finishingQuantity: 0, installEnabled: false, marginBps: 0 },
  });
  const result = calculateWorkshopCostComparison(fixture);

  assert.equal(result.ready, true);
  assert.equal(result.reference.purchaseUnits, 1);
  assert.equal(result.actual.purchaseUnits, 1);
  assert.equal(result.newPurchaseSavingsCents, 0);
  assert.equal(result.actual.offcutBookValueCents, 2500);
  assert.ok(result.actual.costCents > 0);
});

test('an unsuitable valued offcut is left unused while the plan buys the new sheet', () => {
  const result = calculateWorkshopCostComparison(inputs({
    stockSnapshot: { sources: [{
      code: 'DEMO-BOARD', kind: 'remnant', barcode: 'DEMO-TOO-SMALL',
      dimensions: { widthMm: 300, heightMm: 300 }, availableQuantity: 1, unitValueCents: 2500,
    }] },
  }));

  assert.equal(result.ready, true);
  assert.equal(result.actual.purchaseUnits, result.reference.purchaseUnits);
  assert.equal(result.actual.offcutBookValueCents, 0);
  assert.equal(result.newPurchaseSavingsCents, 0);
  assert.equal(result.netSavingsCents, 0);
  assert.equal(result.actual.cutPlan.placements[0].sourceKind, 'sheet');
});

test('an offcut without book value is blocked instead of treated as zero', () => {
  const result = calculateWorkshopCostComparison(inputs({
    stockSnapshot: { sources: [{
      code: 'DEMO-BOARD', kind: 'remnant', barcode: 'DEMO-REMNANT-UNKNOWN',
      dimensions: { widthMm: 2000, heightMm: 1000 }, availableQuantity: 1,
    }] },
  }));
  assert.equal(result.ready, false);
  assert.equal(result.actual.costCents, null);
  assert.equal(result.actual.offcutBookValueCents, null);
  assert.equal(result.netSavingsCents, null);
  assert.equal(result.pricing.referenceSalePriceCents, null);
  assert.ok(result.blockers.some((blocker) => blocker.code === 'MISSING_SOURCE_PRICE'));
});

test('profile purchase count includes kerf between three 2m cuts on 6m bars', () => {
  const catalogSnapshot = { materials: [{
    code: 'DEMO-PROFILE', color: 'black',
    profile: { sectionWidthMm: 40, sectionHeightMm: 20, thicknessMicrons: 1500, lengthMm: 6000 },
    weightedAverageCostCents: 42000,
  }] };
  const result = calculateProfileCutPlan({
    catalogSnapshot,
    profileLines: [{ code: 'DEMO-PROFILE', lengthMm: 2000, quantity: 3 }],
    kerfMm: 3,
  });

  assert.equal(result.sourceCounts.purchase, 2);
  assert.equal(result.cuts.length, 3);
  assert.deepEqual(result.bars.map((bar) => bar.parts.length).sort(), [1, 2]);
  assert.equal(result.purchaseCostCents, 84000);
});

test('manual zero transport overrides estimate, and installation stays excluded until enabled', () => {
  const result = calculateWorkshopCostComparison(inputs({
    comparison: {
      manualTransportCostCents: 0,
      estimatedTransportCostCents: 8000,
      installEnabled: false,
      installCostCents: 9000,
      finishingQuantity: 0,
      laborHours: 7,
      pricingMode: 'cost_only',
    },
  }));
  assert.equal(result.ready, true);
  assert.equal(result.breakdown.transportSource, 'manual');
  assert.equal(result.reference.costCents, 17000);
  assert.equal(result.laborHours, 7);

  const installed = calculateWorkshopCostComparison(inputs({
    comparison: { manualTransportCostCents: 0, installEnabled: true, installCostCents: 9000, finishingQuantity: 0 },
  }));
  assert.equal(installed.actual.costCents, 26000);
});

test('missing transport and machine rates remain explicit blockers; 100% margin is rejected', () => {
  const missing = calculateWorkshopCostComparison(inputs({
    comparison: { installEnabled: false, finishingQuantity: 0 },
    plannedOperations: [{ code: 'saw', minutes: 30, labor: true, overheadEligible: true }],
  }));
  assert.equal(missing.ready, false);
  assert.ok(missing.blockers.some((blocker) => blocker.code === 'MISSING_TRANSPORT_RATE'));
  assert.ok(missing.blockers.some((blocker) => blocker.code === 'MISSING_EQUIPMENT_RATE'));
  assert.equal(missing.laborHours, 0);

  assert.throws(() => calculateWorkshopCostComparison(inputs({
    comparison: { manualTransportCostCents: 0, installEnabled: false, finishingQuantity: 0, marginBps: 10000 },
  })), /أقل من 100%/);
});

test('missing finishing rate blocks only when finishing quantity is requested', () => {
  const result = calculateWorkshopCostComparison(inputs({
    comparison: { manualTransportCostCents: 0, installEnabled: false, finishingQuantity: 2 },
  }));
  assert.equal(result.ready, false);
  assert.ok(result.blockers.some((blocker) => blocker.code === 'MISSING_FINISHING_RATE'));
});

test('machine cost can be supplied per operation instead of an hourly rate', () => {
  const result = calculateWorkshopCostComparison(inputs({
    comparison: {
      manualTransportCostCents: 0,
      installEnabled: false,
      finishingQuantity: 0,
      machinePricingMode: 'operation',
      machineOperationCostCents: 8000,
    },
  }));
  assert.equal(result.ready, true);
  assert.equal(result.actual.costCents, 25000);

  const missing = calculateWorkshopCostComparison(inputs({
    comparison: { manualTransportCostCents: 0, installEnabled: false, finishingQuantity: 0, machinePricingMode: 'operation' },
  }));
  assert.ok(missing.blockers.some((blocker) => blocker.code === 'MISSING_MACHINE_OPERATION_RATE'));
});

test('non-finance roles cannot read internal comparison values', () => {
  const result = calculateWorkshopCostComparison(inputs({
    comparison: { manualTransportCostCents: 0, installEnabled: false, finishingQuantity: 0 },
  }));
  const visible = financeAware(result, { user: { role: 'operations', permissions: [] } });
  assert.equal(visible.ready, true);
  assert.equal(visible.reference.costCents, undefined);
  assert.equal(visible.actual.offcutBookValueCents, undefined);
  assert.equal(visible.newPurchaseSavingsCents, undefined);
  assert.equal(visible.pricing.referenceSalePriceCents, undefined);
  const snapshot = financeAware({ cutSnapshots: [{ payload: { inputs: {
    rateSnapshot: { provenance: {
      finishing: { valueCents: 1200 },
      machine: { valueCentsPerHour: 3000 },
      transport: { valueCents: 0 },
    } },
    comparison: { manualNetSalePriceCents: 9999, manualTransportCostCents: 0 },
    catalogSnapshot: { materials: [{ unitCostCents: 5000, weightedAverageCostCents: 4500 }] },
  } } }] }, { user: { role: 'operations', permissions: [] } });
  const input = snapshot.cutSnapshots[0].payload.inputs;
  assert.equal(input.rateSnapshot.provenance.finishing.valueCents, undefined);
  assert.equal(input.rateSnapshot.provenance.machine.valueCentsPerHour, undefined);
  assert.equal(input.comparison.manualNetSalePriceCents, undefined);
  assert.equal(input.comparison.manualTransportCostCents, undefined);
  assert.equal(input.catalogSnapshot.materials[0].unitCostCents, undefined);
});

test('profile cuts honor cross-section, thickness, color, kerf and stock length', () => {
  const catalogSnapshot = { materials: [{
    code: 'DEMO-PROFILE', color: 'black',
    profile: { sectionWidthMm: 40, sectionHeightMm: 20, thicknessMicrons: 1500, lengthMm: 6000 },
    weightedAverageCostCents: 68000,
  }] };
  const result = calculateProfileCutPlan({
    catalogSnapshot,
    stockSnapshot: { profiles: [{
      code: 'DEMO-PROFILE', sourceType: 'remnant', sourceId: 'DEMO-R-1',
      profile: { sectionWidthMm: 40, sectionHeightMm: 20, thicknessMicrons: 1500 },
      color: 'black', lengthMm: 2500, availableQuantity: 1, unitValueCents: 12000,
    }] },
    profileLines: [{ code: 'DEMO-PROFILE', lengthMm: 2500, quantity: 2 }],
    kerfMm: 3,
  });
  assert.deepEqual(result.sourceCounts, { stock: 0, remnant: 1, purchase: 1 });
  assert.equal(result.purchaseCostCents, 80000);
  assert.equal(result.bars.find((bar) => bar.sourceType === 'remnant').remainingLengthMm, 0);
  assert.equal(result.bars.find((bar) => bar.sourceType === 'purchase').remainingLengthMm, 3500);

  const impossible = calculateProfileCutPlan({
    catalogSnapshot,
    profileLines: [{ code: 'DEMO-PROFILE', lengthMm: 6001, quantity: 1 }],
  });
  assert.ok(impossible.blockers.some((blocker) => blocker.code === 'PROFILE_PART_EXCEEDS_STOCK_LENGTH'));
});
