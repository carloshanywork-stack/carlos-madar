import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { calculateCutPlanning, ALGORITHM_VERSION } from '../server/modules/workshop/cut-planning.service.js';

const projectRoot = resolve(new URL('..', import.meta.url).pathname);
const servicePath = join(projectRoot, 'server', 'modules', 'workshop', 'cut-planning.service.js');

const SHEET_CODE = 'TEST-MDF-2000x1000';
const PART_CODE = 'TEST-PART-1000x600';

function workedInputs() {
  return {
    catalogSnapshot: {
      cutting: {
        kerfMm: 3,
        edgeTrimMm: 0,
        rotationAllowed: false,
        minRemnantWidthMm: 150,
        minRemnantLengthMm: 150,
        batchSize: 1,
      },
      materials: [
        {
          code: SHEET_CODE,
          family: 'wood',
          materialType: 'MDF',
          thicknessMm: 18,
          finish: 'raw',
          faceOrientation: 'none',
          dimensions: { widthMm: 2000, heightMm: 1000 },
          weightedAverageCostCents: 100000,
        },
      ],
    },
    rateSnapshot: {
      laborCentsPerHour: 12000,
      equipmentCentsPerHour: 8000,
      powerCentsPerKwh: 2000,
      overheadCentsPerMonth: 45000,
      capacityMinutesPerMonth: 1000,
    },
    taxPolicySnapshot: {
      marginBps: 2000,
      salesTaxRateBps: 1400,
      taxMode: 'exclusive',
    },
    stockSnapshot: {
      sheets: [{ code: SHEET_CODE, availableQuantity: 1 }],
    },
    itemLines: [
      {
        lineOrder: 1,
        quantity: 1,
        part: {
          code: PART_CODE,
          widthMm: 1000,
          heightMm: 600,
          family: 'wood',
          materialType: 'MDF',
          thicknessMm: 18,
          finish: 'raw',
          faceOrientation: 'none',
        },
      },
    ],
    plannedOperations: [{ code: 'cut', minutes: 60, kw: 1 }],
    extraCosts: [
      { code: 'screws', kind: 'consumable', scope: 'perBatch', amountCents: 2000 },
      { code: 'packaging', kind: 'service', scope: 'perBatch', amountCents: 3000 },
      { code: 'transport', kind: 'service', scope: 'perOrder', amountCents: 10000 },
    ],
  };
}

function remnantsOf(result) {
  return result.cutPlan.sources.flatMap((source) => source.remnants.map((remnant) => ({
    widthMm: remnant.widthMm,
    heightMm: remnant.heightMm,
    valueCents: remnant.valueCents,
  })));
}

test('worked fixture reproduces exact coordinates, remnants, cost, net, tax and gross', () => {
  const result = calculateCutPlanning(workedInputs());

  assert.equal(result.algorithmVersion, ALGORITHM_VERSION);
  assert.match(result.inputFingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.approval.approved, true);

  assert.equal(result.cutPlan.placements.length, 1);
  assert.deepEqual(result.cutPlan.placements[0], {
    lineOrder: 1,
    partIndex: 0,
    partCode: PART_CODE,
    widthMm: 1000,
    heightMm: 600,
    areaMm2: 600000,
    xMm: 0,
    yMm: 0,
    rotation: 'original',
    splitOrder: 'vertical',
    sourceCode: SHEET_CODE,
    sourceIndex: 0,
    sourceInstance: 0,
    sourceKind: 'sheet',
  });
  assert.deepEqual(remnantsOf(result), [
    { widthMm: 997, heightMm: 1000, valueCents: 49850 },
    { widthMm: 1000, heightMm: 397, valueCents: 19850 },
  ]);
  assert.deepEqual(result.cutPlan.sources[0].reconciliation, {
    sourceAreaMm2: 2000000,
    partAreaMm2: 600000,
    remnantAreaMm2: 1394000,
    scrapAreaMm2: 0,
    kerfAreaMm2: 6000,
    edgeTrimAreaMm2: 0,
    balanced: true,
  });

  const b = result.breakdown;
  assert.equal(b.issueCents, 100000);
  assert.equal(b.remnantReturnCents, 69700);
  assert.equal(b.materialNetCents, 30300);
  assert.equal(b.consumablesCents, 2000);
  assert.equal(b.laborCents, 12000);
  assert.equal(b.equipmentCents, 8000);
  assert.equal(b.powerCents, 2000);
  assert.equal(b.overheadCents, 2700);
  assert.equal(b.servicesCents, 13000);
  assert.deepEqual(b.services.map((service) => service.amountCents), [3000, 10000]);
  assert.equal(b.costCents, 70000);
  assert.equal(result.netCents, 87500);
  assert.equal(result.taxCents, 12250);
  assert.equal(result.grossCents, 99750);
  assert.equal(b.perPieceAverageCents, 70000);
});

test('rotation fits a piece that does not fit until turned and changes the sheet outcome', () => {
  const input = workedInputs();
  input.catalogSnapshot.materials[0].dimensions = { widthMm: 1100, heightMm: 750 };
  input.stockSnapshot.sheets = [{ code: SHEET_CODE, availableQuantity: 1, dimensions: { widthMm: 1100, heightMm: 750 }, unitValueCents: 100000 }];
  input.itemLines[0].part.widthMm = 700;
  input.itemLines[0].part.heightMm = 1000;
  input.catalogSnapshot.cutting.minRemnantWidthMm = 40;
  input.catalogSnapshot.cutting.minRemnantLengthMm = 40;
  input.catalogSnapshot.cutting.rotationAllowed = false;
  const withoutRotation = calculateCutPlanning(input);
  assert.equal(withoutRotation.cutPlan.placements.length, 0);
  assert.equal(withoutRotation.shortages.length, 1);

  input.catalogSnapshot.cutting.rotationAllowed = true;
  const withRotation = calculateCutPlanning(input);
  assert.equal(withRotation.cutPlan.placements.length, 1);
  assert.equal(withRotation.cutPlan.placements[0].rotation, 'rotated');
  assert.equal(withRotation.cutPlan.sources.length, 1);
  assert.notDeepEqual(withRotation.cutPlan.sources[0].remnants, withoutRotation.cutPlan.sources[0]?.remnants ?? []);
});

test('fixed material or piece orientation blocks rotation even when the cutting option is enabled', () => {
  const input = workedInputs();
  input.stockSnapshot.sheets = [{ code: SHEET_CODE, availableQuantity: 1, dimensions: { widthMm: 1100, heightMm: 750 }, unitValueCents: 100000 }];
  input.itemLines[0].part.widthMm = 700;
  input.itemLines[0].part.heightMm = 1000;
  input.catalogSnapshot.cutting.rotationAllowed = true;

  input.catalogSnapshot.materials[0].faceOrientation = 'fixed';
  assert.equal(calculateCutPlanning(input).cutPlan.placements.length, 0);

  input.catalogSnapshot.materials[0].faceOrientation = 'none';
  input.itemLines[0].part.faceOrientation = 'fixed';
  assert.equal(calculateCutPlanning(input).cutPlan.placements.length, 0);
});

test('identical inputs are byte-equal; a changed input changes the fingerprint', () => {
  const inputs = workedInputs();
  const first = calculateCutPlanning(inputs);
  const second = calculateCutPlanning(inputs);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.inputFingerprint, second.inputFingerprint);

  const reordered = workedInputs();
  reordered.taxPolicySnapshot = {
    taxMode: reordered.taxPolicySnapshot.taxMode,
    salesTaxRateBps: reordered.taxPolicySnapshot.salesTaxRateBps,
    marginBps: reordered.taxPolicySnapshot.marginBps,
  };
  const reorderedResult = calculateCutPlanning(reordered);
  assert.equal(reorderedResult.inputFingerprint, first.inputFingerprint);
  assert.equal(JSON.stringify(reorderedResult), JSON.stringify(first));

  const changed = workedInputs();
  changed.catalogSnapshot.cutting.kerfMm = 4;
  const changedResult = calculateCutPlanning(changed);
  assert.notEqual(changedResult.inputFingerprint, first.inputFingerprint);
  assert.notEqual(JSON.stringify(changedResult), JSON.stringify(first));
  assert.equal(changedResult.cutPlan.sources[0].reconciliation.kerfAreaMm2, 8000);
});

test('changing part size, material type, or sheet count changes plan, shortages and totals', () => {
  const base = calculateCutPlanning(workedInputs());

  const smaller = workedInputs();
  smaller.itemLines[0].part.widthMm = 900;
  smaller.itemLines[0].part.code = 'TEST-PART-900x600';
  const smallerResult = calculateCutPlanning(smaller);
  assert.notDeepEqual(remnantsOf(smallerResult), remnantsOf(base));
  assert.deepEqual(remnantsOf(smallerResult), [
    { widthMm: 1097, heightMm: 1000, valueCents: 54850 },
    { widthMm: 900, heightMm: 397, valueCents: 17865 },
  ]);
  assert.notEqual(smallerResult.breakdown.costCents, base.breakdown.costCents);
  assert.equal(smallerResult.breakdown.materialNetCents, 27285);

  const otherMaterial = workedInputs();
  otherMaterial.itemLines[0].part.materialType = 'ACRYLIC';
  otherMaterial.itemLines[0].part.thicknessMm = 5;
  otherMaterial.itemLines[0].unitPriceCents = 60000;
  const otherResult = calculateCutPlanning(otherMaterial);
  assert.equal(otherResult.cutPlan.placements.length, 0);
  assert.equal(otherResult.shortages.length, 1);
  assert.equal(otherResult.shortages[0].kind, 'custom');
  assert.equal(otherResult.breakdown.shortagesCents, 60000);
  assert.notEqual(otherResult.breakdown.costCents, base.breakdown.costCents);

  const twoSheets = workedInputs();
  twoSheets.stockSnapshot.sheets[0].availableQuantity = 2;
  twoSheets.itemLines[0].quantity = 2;
  const twoResult = calculateCutPlanning(twoSheets);
  assert.equal(twoResult.cutPlan.placements.length, 2);
  assert.equal(twoResult.cutPlan.sources.length, 2);
  assert.deepEqual(twoResult.shortages, []);
  assert.equal(twoResult.breakdown.issueCents, 200000);
  assert.equal(twoResult.breakdown.remnantReturnCents, 139400);
  assert.equal(twoResult.breakdown.costCents, 100300);
});

test('a full-sheet part produces no remnant, scrap, or kerf', () => {
  const inputs = workedInputs();
  inputs.itemLines[0].part.widthMm = 2000;
  inputs.itemLines[0].part.heightMm = 1000;
  inputs.itemLines[0].part.code = 'TEST-PART-FULL';
  const result = calculateCutPlanning(inputs);

  assert.equal(result.cutPlan.placements.length, 1);
  assert.deepEqual(remnantsOf(result), []);
  assert.deepEqual(result.cutPlan.sources[0].scrap, []);
  assert.equal(result.cutPlan.sources[0].reconciliation.kerfAreaMm2, 0);
  assert.equal(result.breakdown.materialNetCents, 100000);
  assert.equal(result.breakdown.costCents, 139700);
});

test('rotation changes the layout deterministically when allowed', () => {
  const portrait = (rotationAllowed) => {
    const inputs = workedInputs();
    inputs.catalogSnapshot.cutting.rotationAllowed = rotationAllowed;
    const sheet = inputs.catalogSnapshot.materials[0];
    sheet.code = 'TEST-MDF-1000x2000';
    sheet.dimensions = { widthMm: 1000, heightMm: 2000 };
    inputs.stockSnapshot.sheets[0].code = sheet.code;
    inputs.itemLines[0].part = {
      code: 'TEST-PART-600x1000',
      widthMm: 600,
      heightMm: 1000,
      family: 'wood',
      materialType: 'MDF',
      thicknessMm: 18,
      finish: 'raw',
      faceOrientation: 'none',
    };
    return calculateCutPlanning(inputs);
  };

  const disabled = portrait(false);
  const enabled = portrait(true);
  assert.equal(disabled.cutPlan.placements[0].rotation, 'original');
  assert.deepEqual(remnantsOf(disabled), [
    { widthMm: 397, heightMm: 1000, valueCents: 19850 },
    { widthMm: 1000, heightMm: 997, valueCents: 49850 },
  ]);
  assert.equal(disabled.cutPlan.sources[0].reconciliation.balanced, true);
  assert.equal(enabled.cutPlan.placements[0].rotation, 'rotated');
  assert.deepEqual(remnantsOf(enabled), [{ widthMm: 1000, heightMm: 1397, valueCents: 69850 }]);
  assert.equal(JSON.stringify(portrait(true)), JSON.stringify(enabled));
});

test('multiple parts share a sheet; undersized residuals become scrap below thresholds', () => {
  const nested = workedInputs();
  nested.itemLines = [
    { ...nested.itemLines[0], lineOrder: 1 },
    {
      lineOrder: 2,
      quantity: 1,
      part: {
        code: 'TEST-PART-1000x397',
        widthMm: 1000,
        heightMm: 397,
        family: 'wood',
        materialType: 'MDF',
        thicknessMm: 18,
        finish: 'raw',
        faceOrientation: 'none',
      },
    },
  ];
  const nestedResult = calculateCutPlanning(nested);
  assert.equal(nestedResult.cutPlan.placements.length, 2);
  assert.equal(nestedResult.cutPlan.sources.length, 1);
  assert.deepEqual(remnantsOf(nestedResult), [{ widthMm: 997, heightMm: 1000, valueCents: 49850 }]);
  assert.equal(nestedResult.cutPlan.sources[0].reconciliation.scrapAreaMm2, 0);
  assert.equal(nestedResult.cutPlan.sources[0].reconciliation.kerfAreaMm2, 6000);
  assert.equal(nestedResult.breakdown.costCents, 89850);

  const scrap = workedInputs();
  scrap.itemLines[0].part.widthMm = 1900;
  scrap.itemLines[0].part.heightMm = 900;
  const scrapResult = calculateCutPlanning(scrap);
  assert.deepEqual(remnantsOf(scrapResult), []);
  assert.equal(scrapResult.cutPlan.sources[0].scrap.length, 2);
  const reconciliation = scrapResult.cutPlan.sources[0].reconciliation;
  assert.equal(reconciliation.balanced, true);
  assert.equal(reconciliation.partAreaMm2 + reconciliation.scrapAreaMm2
    + reconciliation.kerfAreaMm2 + reconciliation.edgeTrimAreaMm2, reconciliation.sourceAreaMm2);
});

test('missing prices emit stable blockers and no approved total', () => {
  const missingSource = workedInputs();
  delete missingSource.catalogSnapshot.materials[0].weightedAverageCostCents;
  const sourceResult = calculateCutPlanning(missingSource);
  assert.deepEqual(sourceResult.blockers, [
    { code: 'MISSING_SHORTAGE_PRICE', detail: `${PART_CODE}:1000x600` },
    { code: 'MISSING_SOURCE_PRICE', detail: SHEET_CODE },
  ]);
  assert.equal(sourceResult.approval.approved, false);
  assert.equal(sourceResult.netCents, null);
  assert.equal(sourceResult.taxCents, null);
  assert.equal(sourceResult.grossCents, null);

  const missingExtra = workedInputs();
  delete missingExtra.extraCosts[0].amountCents;
  const extraResult = calculateCutPlanning(missingExtra);
  assert.ok(extraResult.blockers.some((blocker) => blocker.code === 'MISSING_EXTRA_PRICE'
    && blocker.detail === 'screws'));
  assert.equal(extraResult.approval.approved, false);
  assert.equal(extraResult.netCents, null);
});

test('custom shortages carry a price and nonrecoverable purchase tax enters cost', () => {
  const inputs = workedInputs();
  inputs.stockSnapshot.sheets[0].availableQuantity = 0;
  inputs.itemLines[0].quantity = 2;
  inputs.itemLines[0].unitPriceCents = 45000;
  inputs.taxPolicySnapshot.nonrecoverablePurchaseTax = true;
  inputs.taxPolicySnapshot.purchaseTaxBps = 1400;
  const result = calculateCutPlanning(inputs);

  assert.equal(result.cutPlan.placements.length, 0);
  assert.deepEqual(result.shortages, [{
    code: `${PART_CODE}:1000x600`,
    kind: 'custom',
    widthMm: 1000,
    heightMm: 600,
    quantity: 2,
    family: 'wood',
    materialType: 'MDF',
    thicknessMicrons: 18000,
    finish: 'raw',
    faceOrientation: 'none',
    unitPriceCents: 45000,
    status: 'open',
  }]);
  assert.equal(result.breakdown.shortagesCents, 90000);
  assert.equal(result.breakdown.purchaseTaxCents, 12600);
  assert.equal(result.breakdown.costCents, 142300);
  assert.equal(result.netCents, 177875);
  assert.equal(result.taxCents, 24903);
  assert.equal(result.grossCents, 202778);
  assert.deepEqual(result.blockers, []);
});

test('effective-dated rates and post-discount tax are deterministic', () => {
  const inputs = workedInputs();
  inputs.catalogSnapshot.cutting.businessDate = '2026-06-30';
  inputs.rateSnapshot = {
    laborCentsPerHour: 99999,
    rates: [
      {
        effectiveDate: '2026-01-01',
        laborCentsPerHour: 12000,
        equipmentCentsPerHour: 8000,
        powerCentsPerKwh: 2000,
        overheadCentsPerMonth: 45000,
        capacityMinutesPerMonth: 1000,
      },
      {
        effectiveDate: '2026-07-01',
        laborCentsPerHour: 1,
        equipmentCentsPerHour: 1,
        powerCentsPerKwh: 1,
        overheadCentsPerMonth: 1,
        capacityMinutesPerMonth: 1,
      },
    ],
  };
  inputs.taxPolicySnapshot.discountBps = 1000;
  const result = calculateCutPlanning(inputs);

  assert.equal(result.breakdown.rateEffectiveDate, '2026-01-01');
  assert.equal(result.breakdown.laborCents, 12000);
  assert.equal(result.breakdown.costCents, 70000);
  assert.equal(result.breakdown.discountCents, 8750);
  assert.equal(result.netCents, 78750);
  assert.equal(result.taxCents, 11025);
  assert.equal(result.grossCents, 89775);
});

test('invalid input throws a 400 HttpError and inputs are never mutated', () => {
  const invalid = workedInputs();
  invalid.catalogSnapshot.cutting.kerfMm = -1;
  assert.throws(() => calculateCutPlanning(invalid), (error) => error.status === 400);

  const noDimensions = workedInputs();
  delete noDimensions.itemLines[0].part.heightMm;
  assert.throws(() => calculateCutPlanning(noDimensions), (error) => error.status === 400);

  const inputs = workedInputs();
  const before = structuredClone(inputs);
  calculateCutPlanning(inputs);
  assert.deepEqual(inputs, before);
});

test('sheet part quantities must be positive whole numbers', () => {
  for (const quantity of [0, 1.5, -1]) {
    const inputs = workedInputs();
    inputs.itemLines[0].quantity = quantity;
    assert.throws(() => calculateCutPlanning(inputs), (error) => error.status === 400,
      `quantity ${quantity} must be rejected`);
  }
});

test('preview calculation writes nothing and needs no database environment', () => {
  const source = readFileSync(servicePath, 'utf8');
  assert.doesNotMatch(source, /from\s+['"][^'"]*database/);
  assert.doesNotMatch(source, /\b(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i);
  assert.doesNotMatch(source, /\brecordAudit\s*\(/);
  assert.doesNotMatch(source, /\btransaction\s*\(/);

  const watched = ['data', 'storage', 'Backups'].map((name) => join(projectRoot, name));
  const snapshot = () => watched.map((path) => {
    let entries = [];
    try {
      entries = readdirSync(path, { recursive: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    let stat = null;
    try {
      stat = statSync(path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return { path, entries: [...entries].sort(), mtimeMs: stat?.mtimeMs ?? null };
  });
  const before = snapshot();
  for (let index = 0; index < 3; index += 1) calculateCutPlanning(workedInputs());
  assert.deepEqual(snapshot(), before);

  mkdirSync('/tmp/opencode', { recursive: true });
  const cwd = mkdtempSync('/tmp/opencode/p2-cut-purity-');
  try {
    const script = `
      import { calculateCutPlanning } from ${JSON.stringify(servicePath)};
      const sheet = { code: 'S', family: 'wood', materialType: 'MDF', thicknessMm: 18,
        finish: 'raw', faceOrientation: 'none', dimensions: { widthMm: 2000, heightMm: 1000 },
        weightedAverageCostCents: 100000 };
      const result = calculateCutPlanning({
        catalogSnapshot: { cutting: { kerfMm: 3, edgeTrimMm: 0, rotationAllowed: false,
          minRemnantWidthMm: 150, minRemnantLengthMm: 150, batchSize: 1 }, materials: [sheet] },
        rateSnapshot: { laborCentsPerHour: 12000, equipmentCentsPerHour: 8000,
          powerCentsPerKwh: 2000, overheadCentsPerMonth: 45000, capacityMinutesPerMonth: 1000 },
        taxPolicySnapshot: { marginBps: 2000, salesTaxRateBps: 1400, taxMode: 'exclusive' },
        stockSnapshot: { sheets: [{ code: 'S', availableQuantity: 1 }] },
        itemLines: [{ lineOrder: 1, quantity: 1, part: { code: 'P', widthMm: 1000, heightMm: 600,
          family: 'wood', materialType: 'MDF', thicknessMm: 18, finish: 'raw',
          faceOrientation: 'none' } }],
        plannedOperations: [{ code: 'cut', minutes: 60, kw: 1 }],
        extraCosts: [
          { code: 'screws', kind: 'consumable', scope: 'perBatch', amountCents: 2000 },
          { code: 'packaging', kind: 'service', scope: 'perBatch', amountCents: 3000 },
          { code: 'transport', kind: 'service', scope: 'perOrder', amountCents: 10000 },
        ],
      });
      console.log(JSON.stringify([result.costCents ?? result.breakdown.costCents,
        result.netCents, result.taxCents, result.grossCents]));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd,
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(stdout.trim()), [70000, 87500, 12250, 99750]);
    assert.deepEqual(readdirSync(cwd), []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('horizontal-first split leaves non-overlapping residuals and balanced kerf', () => {
  const inputs = workedInputs();
  const sheetCode = 'TEST-MDF-1000x1000';
  inputs.catalogSnapshot.materials[0].code = sheetCode;
  inputs.catalogSnapshot.materials[0].dimensions = { widthMm: 1000, heightMm: 1000 };
  inputs.stockSnapshot.sheets[0].code = sheetCode;
  inputs.itemLines[0].part.code = 'TEST-PART-900x300';
  inputs.itemLines[0].part.widthMm = 900;
  inputs.itemLines[0].part.heightMm = 300;

  const result = calculateCutPlanning(inputs);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.approval.approved, true);
  assert.equal(result.cutPlan.placements[0].splitOrder, 'horizontal');
  const source = result.cutPlan.sources[0];
  assert.equal(source.reconciliation.kerfAreaMm2, 3 * (1000 + 300));
  assert.equal(source.reconciliation.balanced, true);

  const rects = [result.cutPlan.placements[0], ...source.remnants, ...source.scrap];
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i];
      const b = rects[j];
      const overlapX = Math.min(a.xMm + a.widthMm, b.xMm + b.widthMm) - Math.max(a.xMm, b.xMm);
      const overlapY = Math.min(a.yMm + a.heightMm, b.yMm + b.heightMm) - Math.max(a.yMm, b.yMm);
      assert.ok(overlapX <= 0 || overlapY <= 0, `rectangles ${i} and ${j} overlap`);
    }
  }
});

test('missing operation rates block approval; explicit zero rates require reasons', () => {
  const missing = workedInputs();
  missing.rateSnapshot = { overheadCentsPerMonth: 45000, capacityMinutesPerMonth: 1000 };
  const blocked = calculateCutPlanning(missing);
  const codes = blocked.blockers.map((blocker) => blocker.code).sort();
  assert.deepEqual(codes, ['MISSING_EQUIPMENT_RATE', 'MISSING_LABOR_RATE', 'MISSING_POWER_RATE']);
  assert.equal(blocked.approval.approved, false);
  assert.equal(blocked.netCents, null);
  assert.equal(blocked.taxCents, null);
  assert.equal(blocked.grossCents, null);

  const zero = workedInputs();
  zero.rateSnapshot = {
    laborCentsPerHour: 0, equipmentCentsPerHour: 0, powerCentsPerKwh: 0,
    overheadCentsPerMonth: 45000, capacityMinutesPerMonth: 1000,
  };
  zero.plannedOperations = [{ code: 'cut', minutes: 60, kw: 1, laborReason: 'included in setup',
    equipmentReason: 'shop-owned tool', powerReason: 'generator included' }];
  const approved = calculateCutPlanning(zero);
  assert.deepEqual(approved.blockers, []);
  assert.equal(approved.approval.approved, true);
  assert.deepEqual(approved.breakdown.zeroCostReasons.map((entry) => entry.code),
    ['cut:equipment', 'cut:labor', 'cut:power']);
});

test('a source is not opened when every placement is rejected by the kerf rule', () => {
  const inputs = workedInputs();
  const sheetCode = 'TEST-MDF-1000x1000';
  inputs.catalogSnapshot.materials[0].code = sheetCode;
  inputs.catalogSnapshot.materials[0].dimensions = { widthMm: 1000, heightMm: 1000 };
  inputs.stockSnapshot.sheets[0].code = sheetCode;
  inputs.itemLines[0].part.code = 'TEST-PART-998x997';
  inputs.itemLines[0].part.widthMm = 998;
  inputs.itemLines[0].part.heightMm = 997;

  const result = calculateCutPlanning(inputs);
  assert.equal(result.cutPlan.placements.length, 0);
  assert.equal(result.cutPlan.sources.length, 0);
  assert.equal(result.shortages.length, 1);
  assert.equal(result.breakdown.issueCents, 0);
});
