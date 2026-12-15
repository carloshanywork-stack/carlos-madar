import { DomainError } from '../core/api-errors.mjs';
import { estimatePackagingCost } from './packaging-calculator.mjs';

const MONEY_MAX = 9_223_372_036_854_775_807n;
const QUANTITY_SCALE = 1_000_000n;
const PERCENT_SCALE = 10_000n;
const MULTIPLIER_SCALE = 1_000_000n;

function invalid(field, message = 'بيانات التسعير محتاجة مراجعة.') {
  return new DomainError('PRICING_INPUT_INVALID', 400, message, { fieldNames: [field] });
}

function decimalScaled(value, scaleDigits, field, { min = 0n, max = null, positive = false, integerDigits = 15 } = {}) {
  if (typeof value !== 'string') throw invalid(field);
  const match = new RegExp(`^(0|[1-9]\\d{0,${integerDigits - 1}})(?:\\.(\\d{1,${scaleDigits}}))?$`).exec(value);
  if (!match) throw invalid(field);
  const scale = 10n ** BigInt(scaleDigits);
  const result = BigInt(match[1]) * scale + BigInt((match[2] ?? '').padEnd(scaleDigits, '0') || '0');
  if ((positive ? result <= min : result < min) || (max !== null && result > max)) throw invalid(field);
  return result;
}

function money(value, field) {
  let result;
  if (Number.isSafeInteger(value) && value >= 0) result = BigInt(value);
  else if (typeof value === 'string' && /^(0|[1-9]\d{0,18})$/.test(value)) result = BigInt(value);
  else throw invalid(field, 'المبالغ لازم تكون أعداد قروش صحيحة من غير كسور.');
  if (result > MONEY_MAX) throw invalid(field, 'المبلغ أكبر من الحد المسموح.');
  return result;
}

function divideRounded(numerator, denominator) {
  return (numerator + denominator / 2n) / denominator;
}

function formatScaled(value, scaleDigits) {
  const scale = 10n ** BigInt(scaleDigits);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(scaleDigits, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function calculateBillableSheetUsage(physicalPercent, { reusableRemainder = false } = {}) {
  const actual = decimalScaled(physicalPercent, 4, 'physicalPercent', { max: 100n * PERCENT_SCALE, positive: true });
  const threshold = 85n * PERCENT_SCALE;
  const billed = actual > threshold
    ? 100n * PERCENT_SCALE
    : ((actual + 5n * PERCENT_SCALE - 1n) / (5n * PERCENT_SCALE)) * (5n * PERCENT_SCALE);
  const remainder = 100n * PERCENT_SCALE - actual;
  const canStore = reusableRemainder === true && actual <= threshold && remainder > 0n;
  return Object.freeze({
    physicalPercent: formatScaled(actual, 4),
    billedPercent: formatScaled(billed, 4),
    usableRemainderPercent: canStore ? formatScaled(remainder, 4) : '0',
    remainderDisposition: canStore ? 'usable_offcut' : remainder > 0n ? 'scrap_or_unrecorded' : 'none'
  });
}

function costFor(unitPiasters, quantityScaled, percentScaled, field) {
  const denominator = QUANTITY_SCALE * PERCENT_SCALE * 100n;
  const amount = divideRounded(unitPiasters * quantityScaled * percentScaled, denominator);
  if (amount > MONEY_MAX) throw invalid(field, 'إجمالي التكلفة أكبر من الحد المسموح.');
  return amount;
}

function normalizeMaterial(line, index) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) throw invalid(`materials.${index}`);
  const allowed = new Set(['materialId', 'quantity', 'actualUnitCostPiasters', 'referenceUnitPricePiasters', 'physicalPercent', 'billingRule', 'reusableRemainder']);
  if (Object.keys(line).some((key) => !allowed.has(key))) throw invalid(`materials.${index}`);
  const quantity = decimalScaled(line.quantity, 6, `materials.${index}.quantity`, { positive: true, integerDigits: 12 });
  const actualUnitPrice = money(line.actualUnitCostPiasters, `materials.${index}.actualUnitCostPiasters`);
  const referenceUnitPrice = money(line.referenceUnitPricePiasters, `materials.${index}.referenceUnitPricePiasters`);
  let use;
  let physical;
  if (line.billingRule === 'sheet-5-percent') {
    use = calculateBillableSheetUsage(line.physicalPercent, { reusableRemainder: line.reusableRemainder === true });
    physical = decimalScaled(use.physicalPercent, 4, `materials.${index}.physicalPercent`);
  } else if (line.billingRule === 'exact') {
    physical = decimalScaled(line.physicalPercent, 4, `materials.${index}.physicalPercent`, { max: 100n * PERCENT_SCALE, positive: true });
    use = Object.freeze({ physicalPercent: formatScaled(physical, 4), billedPercent: formatScaled(physical, 4), usableRemainderPercent: '0', remainderDisposition: 'not_applicable' });
  } else {
    throw invalid(`materials.${index}.billingRule`);
  }
  const billed = decimalScaled(use.billedPercent, 4, `materials.${index}.billedPercent`);
  return Object.freeze({
    materialId: line.materialId ?? null,
    quantity: formatScaled(quantity, 6),
    billingRule: line.billingRule,
    physicalPercent: use.physicalPercent,
    billedPercent: use.billedPercent,
    usableRemainderPercent: use.usableRemainderPercent,
    remainderDisposition: use.remainderDisposition,
    actualCostPiasters: costFor(actualUnitPrice, quantity, physical, `materials.${index}`).toString(),
    referenceCostPiasters: costFor(referenceUnitPrice, quantity, billed, `materials.${index}`).toString(),
    actualUnitCostPiasters: actualUnitPrice.toString(),
    referenceUnitPricePiasters: referenceUnitPrice.toString()
  });
}

function readCostInputs(input, name) {
  const keys = ['suppliesPiasters', 'packagingPiasters', 'transportPiasters', 'directPiasters'];
  const result = {};
  for (const key of keys) result[key] = money(input?.[key] ?? '0', `${name}.${key}`);
  return result;
}

function sum(values) {
  const result = values.reduce((total, value) => total + value, 0n);
  if (result > MONEY_MAX) throw invalid('total', 'إجمالي التكلفة أكبر من الحد المسموح.');
  return result;
}

export function calculateWorkshopPrice(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('request');
  const allowed = new Set(['materials', 'pricingCosts', 'actualCosts', 'packagingEstimate', 'complexity', 'multiplierOverride', 'finalPricePiasters']);
  if (Object.keys(input).some((key) => !allowed.has(key))) {
    throw invalid('request', 'التسعير لا يقبل تكلفة ماكينة أو ساعة تشغيل أو كهرباء.');
  }
  if (!Array.isArray(input.materials) || input.materials.length > 100) throw invalid('materials');
  if (!['standard', 'large_or_difficult'].includes(input.complexity)) throw invalid('complexity');
  const materials = input.materials.map(normalizeMaterial);
  const packagingEstimate = input.packagingEstimate === undefined ? null : estimatePackagingCost(input.packagingEstimate);
  const suppliedPricingCosts = readCostInputs(input.pricingCosts, 'pricingCosts');
  if (packagingEstimate && suppliedPricingCosts.packagingPiasters !== 0n) {
    throw invalid('pricingCosts.packagingPiasters', 'اختار تقدير التغليف أو المبلغ اليدوي، عشان ما يتحسبوش مرتين.');
  }
  const pricingCosts = { ...suppliedPricingCosts, packagingPiasters: packagingEstimate ? BigInt(packagingEstimate.totalPiasters) : suppliedPricingCosts.packagingPiasters };
  const baseActualCosts = Object.fromEntries(Object.entries(pricingCosts).map(([key, value]) => [key, value.toString()]));
  const actualCosts = input.actualCosts
    ? readCostInputs({ ...baseActualCosts, ...input.actualCosts }, 'actualCosts')
    : pricingCosts;
  const referenceMaterialCost = sum(materials.map((line) => BigInt(line.referenceCostPiasters)));
  const actualMaterialCost = sum(materials.map((line) => BigInt(line.actualCostPiasters)));
  const pricingCost = sum([referenceMaterialCost, ...Object.values(pricingCosts)]);
  const actualCost = sum([actualMaterialCost, ...Object.values(actualCosts)]);
  const multiplier = input.multiplierOverride === undefined
    ? (input.complexity === 'standard' ? '3' : '4')
    : input.multiplierOverride;
  const multiplierScaled = decimalScaled(multiplier, 6, 'multiplierOverride', { max: 1_000_000n * MULTIPLIER_SCALE, positive: true });
  const proposedPrice = divideRounded(pricingCost * multiplierScaled, MULTIPLIER_SCALE);
  if (proposedPrice > MONEY_MAX) throw invalid('multiplierOverride', 'السعر المقترح أكبر من الحد المسموح.');
  const finalPrice = input.finalPricePiasters === undefined ? proposedPrice : money(input.finalPricePiasters, 'finalPricePiasters');
  return Object.freeze({
    formulaVersion: 'madar-v3-pricing-1',
    materials: Object.freeze(materials),
    pricingMaterialCostPiasters: referenceMaterialCost.toString(),
    actualMaterialCostPiasters: actualMaterialCost.toString(),
    pricingCostPiasters: pricingCost.toString(),
    actualCostPiasters: actualCost.toString(),
    multiplier: formatScaled(multiplierScaled, 6),
    proposedPricePiasters: proposedPrice.toString(),
    finalPricePiasters: finalPrice.toString(),
    profitAgainstActualCostPiasters: (finalPrice - actualCost).toString(),
    referenceVariancePiasters: (pricingCost - actualCost).toString(),
    packagingEstimate,
    warningBelowPricingCost: finalPrice < pricingCost,
    warningBelowActualCost: finalPrice < actualCost
  });
}
