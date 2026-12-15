import test from 'node:test';
import assert from 'node:assert/strict';
import { estimatePackagingCost } from '../../src/workshop/packaging-calculator.mjs';

const base = {
  rolls: [{ kind: 'bubble', rollPricePiasters: '20000', usableLengthMm: 100000, usableWidthMm: 500, overlapMm: 50, layers: 2, seamAllowanceMm: 100, endCoverageMm: 100 }],
  parcels: [{ lengthMm: 1000, widthMm: 400, heightMm: 200, quantity: 2 }]
};

test('packaging estimator separates bubble and stretch, counts overlap, layers, end cover and manual overrides', () => {
  const result = estimatePackagingCost({
    ...base,
    rolls: [...base.rolls, { kind: 'stretch', rollPricePiasters: '10000', usableLengthMm: 100000, usableWidthMm: 250, overlapMm: 25, layers: 1, seamAllowanceMm: 0, endCoverageMm: 0 }]
  });
  assert.equal(result.formulaVersion, 'madar-v3-packaging-1');
  assert.equal(result.rolls[0].breakdown[0].stripsPerLayer, 3);
  assert.equal(result.rolls[0].requiredLengthMm, '15600');
  assert.equal(result.rolls[0].estimatedCostPiasters, '3120');
  assert.equal(result.rolls[0].pricePerMeterPiasters, '200');
  assert.equal(result.rolls[1].breakdown[0].stripsPerLayer, 5);
  assert.equal(result.totalPiasters, '4320');

  const override = estimatePackagingCost({
    ...base,
    rolls: [{ ...base.rolls[0], manualOverridePiasters: '4000', manualOverrideReason: 'تسعيرة مورد جديدة' }]
  });
  assert.equal(override.rolls[0].estimatedCostPiasters, '3120');
  assert.equal(override.rolls[0].finalCostPiasters, '4000');
  assert.equal(override.rolls[0].variancePiasters, '880');
});

test('packaging estimator rejects zero dimensions, empty lengths, impossible overlap, missing override reasons and duplicate roll types', () => {
  assert.throws(() => estimatePackagingCost({ ...base, parcels: [{ ...base.parcels[0], lengthMm: 0 }] }), { code: 'PACKAGING_INPUT_INVALID' });
  assert.throws(() => estimatePackagingCost({ ...base, rolls: [{ ...base.rolls[0], usableLengthMm: 0 }] }), { code: 'PACKAGING_INPUT_INVALID' });
  assert.throws(() => estimatePackagingCost({ ...base, rolls: [{ ...base.rolls[0], overlapMm: 500 }] }), { code: 'PACKAGING_INPUT_INVALID' });
  assert.throws(() => estimatePackagingCost({ ...base, rolls: [{ ...base.rolls[0], manualOverridePiasters: '3000' }] }), { code: 'PACKAGING_INPUT_INVALID' });
  assert.throws(() => estimatePackagingCost({ ...base, rolls: [...base.rolls, { ...base.rolls[0] }] }), { code: 'PACKAGING_INPUT_INVALID' });
});
