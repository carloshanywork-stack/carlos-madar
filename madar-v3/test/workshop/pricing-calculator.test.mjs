import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateBillableSheetUsage, calculateWorkshopPrice } from '../../src/workshop/pricing-calculator.mjs';

test('sheet billing rounds up to five percent and treats over 85 percent as a full sheet', () => {
  for (const [physical, billed, remainder] of [
    ['40', '40', '60'], ['50', '50', '50'], ['60', '60', '40'], ['71', '75', '29'],
    ['72', '75', '28'], ['81', '85', '19'], ['85', '85', '15'], ['85.1', '100', '0']
  ]) {
    const result = calculateBillableSheetUsage(physical, { reusableRemainder: true });
    assert.equal(result.billedPercent, billed);
    assert.equal(result.usableRemainderPercent, remainder);
    if (physical === '85.1') assert.equal(result.remainderDisposition, 'scrap_or_unrecorded');
  }
  assert.equal(calculateBillableSheetUsage('72', { reusableRemainder: false }).usableRemainderPercent, '0');
  assert.equal(calculateBillableSheetUsage('100').remainderDisposition, 'none');
  assert.throws(() => calculateBillableSheetUsage('100.0001'), { code: 'PRICING_INPUT_INVALID' });
});

test('pricing separates original material cost from reference price and never double counts offcut savings', () => {
  const result = calculateWorkshopPrice({
    complexity: 'standard',
    materials: [{ materialId: 'synthetic-sheet', quantity: '1', actualUnitCostPiasters: 100000,
      referenceUnitPricePiasters: 120000, physicalPercent: '72', billingRule: 'sheet-5-percent', reusableRemainder: true }],
    pricingCosts: { suppliesPiasters: '0', packagingPiasters: '0', transportPiasters: '0', directPiasters: '0' },
    actualCosts: { suppliesPiasters: '0', packagingPiasters: '0', transportPiasters: '0', directPiasters: '0' }
  });
  assert.equal(result.materials[0].actualCostPiasters, '72000');
  assert.equal(result.materials[0].referenceCostPiasters, '90000');
  assert.equal(result.materials[0].usableRemainderPercent, '28');
  assert.equal(result.pricingCostPiasters, '90000');
  assert.equal(result.actualCostPiasters, '72000');
  assert.equal(result.proposedPricePiasters, '270000');
  assert.equal(result.profitAgainstActualCostPiasters, '198000');
  assert.equal(result.referenceVariancePiasters, '18000');
});

test('pricing examples apply one multiplier to total cost and permit an explicit below-cost final price with warnings', () => {
  const ordinary = calculateWorkshopPrice({
    complexity: 'standard',
    materials: [{ quantity: '1', actualUnitCostPiasters: '7000', referenceUnitPricePiasters: '7000', physicalPercent: '100', billingRule: 'exact' }],
    pricingCosts: { suppliesPiasters: '0', packagingPiasters: '1000', transportPiasters: '2000', directPiasters: '0' }
  });
  assert.equal(ordinary.pricingCostPiasters, '10000');
  assert.equal(ordinary.proposedPricePiasters, '30000');

  const large = calculateWorkshopPrice({
    complexity: 'large_or_difficult',
    materials: [{ quantity: '10', actualUnitCostPiasters: '1000', referenceUnitPricePiasters: '1000', physicalPercent: '100', billingRule: 'exact' }],
    pricingCosts: { suppliesPiasters: '0', packagingPiasters: '0', transportPiasters: '0', directPiasters: '0' },
    finalPricePiasters: '5000'
  });
  assert.equal(large.proposedPricePiasters, '40000');
  assert.equal(large.finalPricePiasters, '5000');
  assert.equal(large.warningBelowPricingCost, true);
  assert.equal(large.warningBelowActualCost, true);
  assert.throws(() => calculateWorkshopPrice({ complexity: 'standard', materials: [], machineCostPiasters: '1000' }), { code: 'PRICING_INPUT_INVALID' });
});
