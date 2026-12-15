import { DomainError } from '../core/api-errors.mjs';

const MAX_PIASTERS = 9_223_372_036_854_775_807n;

function invalid(field, message = 'بيانات تقدير التغليف مش صالحة.') {
  return new DomainError('PACKAGING_INPUT_INVALID', 400, message, { fieldNames: [field] });
}

function positiveDimension(value, field, { allowZero = false, max = 1_000_000 } = {}) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value > max || (allowZero ? value < 0 : value <= 0)) {
    throw invalid(field);
  }
  return value;
}

function money(value, field) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(value)) throw invalid(field, 'السعر لازم يتسجل بالقروش كعدد صحيح.');
  const result = BigInt(value);
  if (result > MAX_PIASTERS) throw invalid(field, 'سعر الرول أكبر من الحد المسموح.');
  return result;
}

function roundRatio(numerator, denominator) {
  return (numerator + denominator / 2n) / denominator;
}

function normalizeRoll(roll, index) {
  if (!roll || typeof roll !== 'object' || Array.isArray(roll)) throw invalid(`rolls.${index}`);
  const allowed = new Set(['kind', 'rollPricePiasters', 'usableLengthMm', 'usableWidthMm', 'overlapMm', 'layers', 'seamAllowanceMm', 'endCoverageMm', 'manualOverridePiasters', 'manualOverrideReason']);
  if (Object.keys(roll).some((key) => !allowed.has(key))) throw invalid(`rolls.${index}`, 'فيه بيانات تغليف غير معروفة.');
  if (!['bubble', 'stretch'].includes(roll.kind)) throw invalid(`rolls.${index}.kind`);
  const usableLengthMm = positiveDimension(roll.usableLengthMm, `rolls.${index}.usableLengthMm`);
  const usableWidthMm = positiveDimension(roll.usableWidthMm, `rolls.${index}.usableWidthMm`);
  const overlapMm = positiveDimension(roll.overlapMm, `rolls.${index}.overlapMm`, { allowZero: true });
  if (overlapMm >= usableWidthMm) throw invalid(`rolls.${index}.overlapMm`, 'التداخل لازم يكون أقل من عرض الرول القابل للاستخدام.');
  if (!Number.isInteger(roll.layers) || roll.layers < 1 || roll.layers > 100) throw invalid(`rolls.${index}.layers`);
  return {
    kind: roll.kind,
    rollPricePiasters: money(roll.rollPricePiasters, `rolls.${index}.rollPricePiasters`),
    usableLengthMm,
    usableWidthMm,
    overlapMm,
    layers: roll.layers,
    seamAllowanceMm: positiveDimension(roll.seamAllowanceMm ?? 0, `rolls.${index}.seamAllowanceMm`, { allowZero: true }),
    endCoverageMm: positiveDimension(roll.endCoverageMm ?? 0, `rolls.${index}.endCoverageMm`, { allowZero: true }),
    manualOverridePiasters: roll.manualOverridePiasters === undefined ? null : money(roll.manualOverridePiasters, `rolls.${index}.manualOverridePiasters`),
    manualOverrideReason: roll.manualOverrideReason
  };
}

function normalizeParcel(parcel, index) {
  if (!parcel || typeof parcel !== 'object' || Array.isArray(parcel)) throw invalid(`parcels.${index}`);
  const allowed = new Set(['lengthMm', 'widthMm', 'heightMm', 'quantity']);
  if (Object.keys(parcel).some((key) => !allowed.has(key))) throw invalid(`parcels.${index}`, 'فيه أبعاد طرد غير معروفة.');
  for (const key of ['lengthMm', 'widthMm', 'heightMm']) positiveDimension(parcel[key], `parcels.${index}.${key}`);
  if (!Number.isInteger(parcel.quantity) || parcel.quantity < 1 || parcel.quantity > 100_000) throw invalid(`parcels.${index}.quantity`);
  return parcel;
}

function estimateRoll(roll, parcels) {
  const breakdown = [];
  let requiredLengthMm = 0;
  for (const [index, parcel] of parcels.entries()) {
    const wrapCoverageMm = parcel.lengthMm + roll.endCoverageMm;
    const wrapPerimeterMm = 2 * (parcel.widthMm + parcel.heightMm) + roll.seamAllowanceMm;
    const stripAdvanceMm = roll.usableWidthMm - roll.overlapMm;
    const strips = 1 + Math.ceil(Math.max(0, wrapCoverageMm - roll.usableWidthMm) / stripAdvanceMm);
    const lineLengthMm = wrapPerimeterMm * strips * roll.layers * parcel.quantity;
    if (!Number.isSafeInteger(strips) || strips > 100_000 || !Number.isSafeInteger(lineLengthMm)) throw invalid(`parcels.${index}`, 'أبعاد التغليف أكبر من نطاق الحاسبة.');
    requiredLengthMm += lineLengthMm;
    if (!Number.isSafeInteger(requiredLengthMm)) throw invalid('parcels', 'إجمالي طول التغليف أكبر من نطاق الحاسبة.');
    breakdown.push(Object.freeze({
      parcelIndex: index,
      quantity: parcel.quantity,
      coverageLengthMm: String(wrapCoverageMm),
      wrapPerimeterMm: String(wrapPerimeterMm),
      stripsPerLayer: strips,
      layers: roll.layers,
      requiredLengthMm: String(lineLengthMm)
    }));
  }
  const rawCost = roundRatio(BigInt(requiredLengthMm) * roll.rollPricePiasters, BigInt(roll.usableLengthMm));
  if (rawCost > MAX_PIASTERS) throw invalid('rollPricePiasters', 'إجمالي تكلفة التغليف أكبر من الحد المسموح.');
  const manual = roll.manualOverridePiasters !== null;
  if (manual && (typeof roll.manualOverrideReason !== 'string' || !roll.manualOverrideReason.trim() || roll.manualOverrideReason.length > 500)) {
    throw invalid('manualOverrideReason', 'سبب تعديل تكلفة التغليف مطلوب ومحدود الطول.');
  }
  if (!manual && roll.manualOverrideReason !== undefined) throw invalid('manualOverrideReason', 'سبب التعديل لا يُرسل بدون تعديل يدوي.');
  const finalCost = manual ? roll.manualOverridePiasters : rawCost;
  const pricePerMeterPiasters = roundRatio(roll.rollPricePiasters * 1_000n, BigInt(roll.usableLengthMm));
  if (pricePerMeterPiasters > MAX_PIASTERS) throw invalid('rollPricePiasters', 'سعر المتر أكبر من الحد المسموح.');
  return Object.freeze({
    kind: roll.kind,
    rollPricePiasters: roll.rollPricePiasters.toString(),
    usableLengthMm: String(roll.usableLengthMm),
    pricePerMeterPiasters: pricePerMeterPiasters.toString(),
    requiredLengthMm: String(requiredLengthMm),
    requiredLengthMeters: (requiredLengthMm / 1_000).toFixed(3).replace(/0+$/, '').replace(/\.$/, ''),
    estimatedCostPiasters: rawCost.toString(),
    finalCostPiasters: finalCost.toString(),
    manualOverride: manual,
    manualOverrideReason: manual ? roll.manualOverrideReason.trim() : null,
    variancePiasters: (finalCost - rawCost).toString(),
    breakdown: Object.freeze(breakdown)
  });
}

export function estimatePackagingCost(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('request');
  if (Object.keys(input).some((key) => !['rolls', 'parcels'].includes(key))) throw invalid('request', 'تقدير التغليف لا يقبل حقولًا غير معروفة.');
  if (!Array.isArray(input.rolls) || input.rolls.length < 1 || input.rolls.length > 2) throw invalid('rolls');
  if (!Array.isArray(input.parcels) || input.parcels.length < 1 || input.parcels.length > 100) throw invalid('parcels');
  const rolls = input.rolls.map(normalizeRoll);
  if (new Set(rolls.map((roll) => roll.kind)).size !== rolls.length) throw invalid('rolls', 'أضف رول فقاعات ورول استرتش مرة واحدة كحد أقصى لكل نوع.');
  const parcels = input.parcels.map(normalizeParcel);
  const rollEstimates = rolls.map((roll) => estimateRoll(roll, parcels));
  const total = rollEstimates.reduce((sum, estimate) => sum + BigInt(estimate.finalCostPiasters), 0n);
  if (total > MAX_PIASTERS) throw invalid('rolls', 'إجمالي تكلفة التغليف أكبر من الحد المسموح للطلب.');
  return Object.freeze({
    formulaVersion: 'madar-v3-packaging-1',
    unit: 'mm',
    estimateOnly: true,
    rolls: Object.freeze(rollEstimates),
    totalPiasters: total.toString()
  });
}
