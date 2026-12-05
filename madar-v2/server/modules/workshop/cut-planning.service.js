/**
 * P2-01 — pure deterministic rectangular cut planning and batch costing.
 *
 * This module is a calculation core only. It takes immutable snapshots supplied
 * by the caller, performs no I/O, imports no database module, and never creates
 * reservations, movements, estimates, invoices, or audit rows. All money is
 * integer piastres; every multiplication/division goes through the single
 * BigInt `mulDiv` helper below with a safe-integer overflow guard.
 *
 * Input contract (all seven arguments are plain data):
 *   catalogSnapshot  { cutting?: { kerfMm, edgeTrimMm, rotationAllowed,
 *                    minRemnantWidthMm, minRemnantLengthMm, batchSize, businessDate },
 *                    materials?: [{ code, family, materialType, thicknessMm|
 *                    thicknessMicrons, finish, faceOrientation,
 *                    dimensions: {widthMm,heightMm}, weightedAverageCostCents|
 *                    unitCostCents|supplierPriceCents }] }
 *   rateSnapshot     { asOfDate?, rates?: [{effectiveDate, laborCentsPerHour,
 *                    equipmentCentsPerHour, powerCentsPerKwh,
 *                    overheadCentsPerMonth, capacityMinutesPerMonth}], ...direct fields }
 *   taxPolicySnapshot{ salesTaxRateBps, taxMode:'exclusive'|'inclusive',
 *                    marginBps, discountBps?, purchaseTaxBps?,
 *                    nonrecoverablePurchaseTax? }
 *   stockSnapshot    { sheets?: [{code, availableQuantity, dimensions,
 *                    weightedAverageCostCents}], remnants?: [{code, barcode,
 *                    availableQuantity, dimensions, unitValueCents}], sources?: [...] }
 *   itemLines        [{ lineOrder?, quantity?, part?: {...dimensions/compat},
 *                    ...part fields, unitPriceCents? }]
 *   plannedOperations[{ code, minutes, labor?, equipment?, power?, kw?,
 *                    overheadEligible? }]
 *   extraCosts       [{ code, kind:'consumable'|'service', scope:'perBatch'|
 *                    'perOrder'|'perUnit', amountCents|unitCostCents,
 *                    quantity?, reason? }]
 *
 * Omitted cutting/rate/tax values fall back to neutral defaults; this service
 * never reads global D-004 settings. Fixtures must pass explicit overrides.
 */

import { createHash } from 'node:crypto';
import { HttpError, nonNegativeInteger, optionalText, requireObject } from '../http.js';
import { normalizeMaterialDimensions } from '../warehouse/dimensions.js';

export const ALGORITHM_VERSION = 'p2-01.2';

const MAX_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const BASIS_POINTS = 10000n;
const SPLIT_ORDERS = ['vertical', 'horizontal'];

/* ------------------------------------------------------------------ *
 * One arithmetic implementation for all money work.                   *
 * ------------------------------------------------------------------ */

function toBig(value, label) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new HttpError(400, `${label} must be a non-negative safe integer.`);
}

function cents(big, label) {
  if (big > MAX_BIG) throw new HttpError(400, `${label} exceeds the safe integer-cents range.`);
  return Number(big);
}

/** The only multiplication/division primitive: floor, ceil, or half-up (positive values). */
function mulDiv(value, multiplier, divisor, mode, label) {
  const a = toBig(value, `${label} value`);
  const b = toBig(multiplier, `${label} multiplier`);
  const c = toBig(divisor, `${label} divisor`);
  if (c === 0n) throw new HttpError(400, `${label} divisor must be positive.`);
  if (!['floor', 'ceil', 'halfUp'].includes(mode)) throw new HttpError(400, `${label} has an unsupported rounding mode.`);
  const product = a * b;
  let result;
  if (mode === 'floor') result = product / c;
  else if (mode === 'ceil') result = (product + c - 1n) / c;
  else result = (product * 2n + c) / (c * 2n);
  return cents(result, label);
}

function sumCents(values, label) {
  let total = 0n;
  for (const value of values) total += toBig(value, label);
  return cents(total, label);
}

function decimalMilli(value, label) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    const scaled = Math.round(value * 1000);
    if (!Number.isSafeInteger(scaled)) throw new HttpError(400, `${label} is outside the supported precision.`);
    return BigInt(scaled);
  }
  if (typeof value === 'string' && /^\d+(?:\.\d{1,3})?$/.test(value.trim())) {
    const [whole, fraction = ''] = value.trim().split('.');
    return BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, '0'));
  }
  throw new HttpError(400, `${label} must be a non-negative number with at most three decimals.`);
}

/* ------------------------------------------------------------------ *
 * Determinism helpers.                                                *
 * ------------------------------------------------------------------ */

function canonicalize(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      result[key] = canonicalize(value[key]);
    }
    return result;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new HttpError(400, 'Snapshot inputs must contain only finite numbers.');
  }
  if (!['string', 'number', 'boolean'].includes(typeof value)) {
    throw new HttpError(400, 'Snapshot inputs must be JSON-compatible values.');
  }
  return value;
}

function fingerprintOf(inputs) {
  return createHash('sha256').update(JSON.stringify(canonicalize(inputs))).digest('hex');
}

function compareNumber(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/* ------------------------------------------------------------------ *
 * Validation and normalization.                                       *
 * ------------------------------------------------------------------ */

function objectOrEmpty(value, label) {
  if (value === undefined || value === null) return {};
  return requireObject(value, label);
}

function arrayOrEmpty(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, `${label} must be an array.`);
  return value;
}

function text(value, fallback = '') {
  const cleaned = optionalText(value, 'code', { maxLength: 128 });
  return cleaned ?? fallback;
}

function positiveInteger(value, label) {
  const parsed = nonNegativeInteger(value, label);
  if (parsed < 1) throw new HttpError(400, `${label} must be a positive integer.`);
  return parsed;
}

function dimensionsOf(input, label) {
  const dimensions = normalizeMaterialDimensions(input);
  if (!dimensions?.widthMm || !dimensions?.heightMm) {
    throw new HttpError(400, `${label} must include positive width and height dimensions.`);
  }
  return dimensions;
}

function thicknessOf(entry, dimensions) {
  if (entry.thicknessMicrons !== undefined) return nonNegativeInteger(entry.thicknessMicrons, 'thicknessMicrons');
  if (entry.thicknessMm !== undefined) {
    return nonNegativeInteger(entry.thicknessMm, 'thicknessMm') * 1000;
  }
  return dimensions.thicknessMicrons ?? 0;
}

function compatibilityOf(entry, dimensions) {
  return [
    text(entry.family),
    text(entry.materialType),
    thicknessOf(entry, dimensions),
    text(entry.color),
    text(entry.finish),
    text(entry.faceOrientation, 'none'),
  ].join('\u001f');
}

function cuttingSettings(catalogSnapshot) {
  const settings = objectOrEmpty(catalogSnapshot.cutting, 'catalogSnapshot.cutting');
  const kerfMm = nonNegativeInteger(settings.kerfMm ?? 0, 'kerfMm');
  const edgeTrimMm = nonNegativeInteger(settings.edgeTrimMm ?? 0, 'edgeTrimMm');
  const minRemnantWidthMm = nonNegativeInteger(settings.minRemnantWidthMm ?? 0, 'minRemnantWidthMm');
  const minRemnantLengthMm = nonNegativeInteger(settings.minRemnantLengthMm ?? 0, 'minRemnantLengthMm');
  const batchSize = nonNegativeInteger(settings.batchSize ?? 1, 'batchSize') || 1;
  const rotationAllowed = settings.rotationAllowed === true;
  const businessDate = settings.businessDate ?? '9999-12-31';
  return { kerfMm, edgeTrimMm, minRemnantWidthMm, minRemnantLengthMm, batchSize, rotationAllowed, businessDate };
}

function catalogMaterials(catalogSnapshot) {
  const materials = Array.isArray(catalogSnapshot)
    ? catalogSnapshot
    : arrayOrEmpty(catalogSnapshot.materials ?? catalogSnapshot.catalog, 'catalogSnapshot.materials');
  const byCode = new Map();
  materials.forEach((raw, index) => {
    requireObject(raw, `catalogSnapshot.materials[${index}]`);
    const code = text(raw.code ?? raw.sku ?? raw.materialCode, `CATALOG-${index}`);
    if (!byCode.has(code)) byCode.set(code, raw);
  });
  return byCode;
}

function sourcePrice(entry, catalogEntry, kind) {
  const sourceValues = [entry.unitValueCents, entry.weightedAverageCostCents, entry.bookValueCents,
    entry.unitCostCents, entry.priceCents];
  const candidates = kind === 'remnant' ? sourceValues : [
    ...sourceValues,
    catalogEntry?.weightedAverageCostCents, catalogEntry?.unitValueCents,
    catalogEntry?.unitCostCents, catalogEntry?.priceCents,
  ];
  const value = candidates.find((candidate) => candidate !== undefined && candidate !== null);
  if (value === undefined) return null;
  return nonNegativeInteger(value, `${text(entry.code, 'source')} unit value`);
}

function supplierPrice(entry) {
  const value = [entry?.supplierPriceCents, entry?.purchasePriceCents, entry?.unitCostCents, entry?.priceCents]
    .find((candidate) => candidate !== undefined && candidate !== null);
  if (value === undefined) return null;
  return nonNegativeInteger(value, `${text(entry?.code, 'shortage')} purchase price`);
}

function normalizeSources(stockSnapshot, catalogByCode) {
  const rawSources = [];
  if (Array.isArray(stockSnapshot)) {
    stockSnapshot.forEach((entry) => rawSources.push({ entry, kindHint: null }));
  } else {
    arrayOrEmpty(stockSnapshot.sources, 'stockSnapshot.sources').forEach((entry) => {
      rawSources.push({ entry, kindHint: null });
    });
    arrayOrEmpty(stockSnapshot.sheets, 'stockSnapshot.sheets').forEach((entry) => {
      rawSources.push({ entry, kindHint: 'sheet' });
    });
    arrayOrEmpty(stockSnapshot.remnants, 'stockSnapshot.remnants').forEach((entry) => {
      rawSources.push({ entry, kindHint: 'remnant' });
    });
  }
  return rawSources.map(({ entry, kindHint }, index) => {
    requireObject(entry, `stockSnapshot source[${index}]`);
    const code = text(entry.code ?? entry.sku ?? entry.barcode, `SOURCE-${index}`);
    const catalogEntry = catalogByCode.get(code) ?? null;
    const dimensions = dimensionsOf(
      entry.dimensions ?? entry.structuredDimensions ?? (catalogEntry?.dimensions ?? catalogEntry?.structuredDimensions ?? entry),
      `source ${code} dimensions`,
    );
    const kind = text(entry.kind, kindHint ?? 'sheet') === 'remnant' ? 'remnant' : 'sheet';
    return {
      index,
      code,
      barcode: kind === 'remnant' ? text(entry.barcode, `REMNANT-${code}`) : null,
      kind,
      catalogEntry,
      dimensions,
      compatibility: compatibilityOf(entry.catalogCompatibility ?? catalogEntry ?? entry, dimensions),
      availableQuantity: nonNegativeInteger(
        entry.availableQuantity ?? entry.quantity ?? entry.stock ?? catalogEntry?.stock ?? 0,
        `${code} availableQuantity`,
      ),
      unitValueCents: sourcePrice(entry, catalogEntry, kind),
      priceReason: optionalText(kind === 'remnant' ? entry.priceReason : entry.priceReason ?? catalogEntry?.priceReason,
        'priceReason', { maxLength: 500 }),
    };
  });
}

function hasFixedOrientation(value) {
  const orientation = String(value ?? '').trim().toLowerCase();
  return orientation !== '' && !['none', 'any', 'unrestricted', 'غير محدد', 'غير ثابت'].includes(orientation);
}

function normalizeParts(itemLines, batchSize, catalogByCode, cutting) {
  const parts = [];
  itemLines.forEach((raw, linePosition) => {
    requireObject(raw, `itemLines[${linePosition}]`);
    const lineOrder = nonNegativeInteger(raw.lineOrder ?? linePosition + 1, 'lineOrder');
    const quantity = positiveInteger(raw.quantity ?? 1, 'quantity');
    const ref = raw.part ?? raw.material ?? raw;
    requireObject(ref, `itemLines[${linePosition}].part`);
    const code = text(ref.code ?? ref.sku ?? raw.materialCode, 'CUSTOM-PART');
    const catalogEntry = catalogByCode.get(code) ?? null;
    const dimensions = dimensionsOf(
      ref.dimensions ?? ref.structuredDimensions ?? ref,
      `itemLines[${linePosition}] dimensions`,
    );
    const partCompatibility = { ...(catalogEntry ?? {}), ...ref };
    const compatibility = compatibilityOf(ref.catalogCompatibility ?? partCompatibility, dimensions);
    const unitPriceCents = [raw.unitPriceCents, ref.supplierPriceCents].find((v) => v !== undefined && v !== null);
    const expanded = quantity * batchSize;
    if (!Number.isSafeInteger(expanded)) throw new HttpError(400, 'Expanded part quantity exceeds the safe integer range.');
    for (let partIndex = 0; partIndex < expanded; partIndex += 1) {
      parts.push({
        lineOrder,
        partIndex,
        code,
        widthMm: dimensions.widthMm,
        heightMm: dimensions.heightMm,
        areaMm2: dimensions.widthMm * dimensions.heightMm,
        compatibility,
        family: text(ref.family ?? catalogEntry?.family),
        materialType: text(ref.materialType ?? catalogEntry?.materialType),
        thicknessMicrons: thicknessOf(ref.catalogCompatibility ?? partCompatibility, dimensions),
        color: text(ref.color ?? catalogEntry?.color),
        finish: text(ref.finish ?? catalogEntry?.finish),
        faceOrientation: text(ref.faceOrientation ?? catalogEntry?.faceOrientation, 'none'),
        rotationBlocked: hasFixedOrientation(ref.faceOrientation)
          || hasFixedOrientation(catalogEntry?.faceOrientation),
        unitPriceCents: unitPriceCents === undefined ? null : nonNegativeInteger(unitPriceCents, `${code} unit price`),
      });
    }
  });
  parts.sort((a, b) => compareNumber(b.areaMm2, a.areaMm2)
    || compareNumber(Math.max(b.widthMm, b.heightMm), Math.max(a.widthMm, a.heightMm))
    || compareNumber(b.widthMm, a.widthMm)
    || compareNumber(b.heightMm, a.heightMm)
    || compareNumber(a.lineOrder, b.lineOrder)
    || compareNumber(a.partIndex, b.partIndex)
    || compareText(a.code, b.code));
  return parts;
}

function selectedRate(rateSnapshot, businessDate) {
  const direct = objectOrEmpty(rateSnapshot, 'rateSnapshot');
  const rates = arrayOrEmpty(direct.rates, 'rateSnapshot.rates');
  if (!rates.length) return { values: direct, effectiveDate: direct.effectiveDate ?? businessDate };
  const eligible = rates
    .map((raw, index) => {
      requireObject(raw, `rateSnapshot.rates[${index}]`);
      const effectiveDate = optionalText(raw.effectiveDate, 'effectiveDate', { maxLength: 32 }) ?? '0000-00-00';
      return { raw, index, effectiveDate };
    })
    .filter(({ effectiveDate }) => effectiveDate <= businessDate)
    .sort((a, b) => compareText(b.effectiveDate, a.effectiveDate) || compareNumber(a.index, b.index));
  if (!eligible.length) return { values: direct, effectiveDate: businessDate };
  const values = { ...direct, ...eligible[0].raw };
  return { values, effectiveDate: eligible[0].effectiveDate };
}

/* ------------------------------------------------------------------ *
 * Rectangular cutting.                                                *
 * ------------------------------------------------------------------ */

function sourceClass(source, part) {
  const exact = (source.dimensions.widthMm === part.widthMm && source.dimensions.heightMm === part.heightMm)
    || (source.dimensions.widthMm === part.heightMm && source.dimensions.heightMm === part.widthMm);
  if (exact) return 0;
  return source.kind === 'remnant' ? 1 : 2;
}

function fits(free, width, height) {
  return width <= free.widthMm && height <= free.heightMm;
}

function orientations(part, rotationAllowed) {
  const original = { width: part.widthMm, height: part.heightMm, rotation: 'original' };
  if (!rotationAllowed || part.rotationBlocked || part.widthMm === part.heightMm) return [original];
  return [original, { width: part.heightMm, height: part.widthMm, rotation: 'rotated' }];
}

function residualRect(rect) {
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    xMm: rect.x,
    yMm: rect.y,
    widthMm: rect.width,
    heightMm: rect.height,
    areaMm2: rect.width * rect.height,
  };
}

function reusable(rect, minWidthMm, minLengthMm) {
  return (rect.widthMm >= minWidthMm && rect.heightMm >= minLengthMm)
    || (rect.heightMm >= minWidthMm && rect.widthMm >= minLengthMm);
}

function buildCandidate({ source, free, freeIndex, orientation, splitOrder, part, cutting }) {
  const gapX = free.widthMm - orientation.width;
  const gapY = free.heightMm - orientation.height;
  if (gapX < 0 || gapY < 0) return null;
  if (gapX > 0 && gapX < cutting.kerfMm) return null;
  if (gapY > 0 && gapY < cutting.kerfMm) return null;
  const separatedX = gapX > 0;
  const separatedY = gapY > 0;
  const rightX = free.xMm + orientation.width + (separatedX ? cutting.kerfMm : 0);
  const bottomY = free.yMm + orientation.height + (separatedY ? cutting.kerfMm : 0);
  const rightWidth = separatedX ? free.widthMm - orientation.width - cutting.kerfMm : 0;
  const bottomHeight = separatedY ? free.heightMm - orientation.height - cutting.kerfMm : 0;
  let rects;
  let kerfLengthMm;
  if (separatedX && separatedY) {
    if (splitOrder === 'vertical') {
      rects = [
        { x: rightX, y: free.yMm, width: rightWidth, height: free.heightMm },
        { x: free.xMm, y: bottomY, width: orientation.width, height: bottomHeight },
      ];
      kerfLengthMm = free.heightMm + orientation.width;
    } else {
      rects = [
        { x: free.xMm, y: bottomY, width: free.widthMm, height: bottomHeight },
        { x: rightX, y: free.yMm, width: rightWidth, height: orientation.height },
      ];
      kerfLengthMm = free.widthMm + orientation.height;
    }
  } else if (separatedX) {
    rects = [{ x: rightX, y: free.yMm, width: rightWidth, height: free.heightMm }];
    kerfLengthMm = free.heightMm;
  } else if (separatedY) {
    rects = [{ x: free.xMm, y: bottomY, width: free.widthMm, height: bottomHeight }];
    kerfLengthMm = free.widthMm;
  } else {
    rects = [];
    kerfLengthMm = 0;
  }
  const residuals = rects.map(residualRect).filter(Boolean)
    .map((rect) => ({
      ...rect,
      reusable: reusable(rect, cutting.minRemnantWidthMm, cutting.minRemnantLengthMm),
    }));
  const remnantAreas = residuals.filter((rect) => rect.reusable).map((rect) => rect.areaMm2);
  return {
    sourceIndex: source.index,
    sourceInstance: source.instanceIndex,
    sourceCode: source.code,
    freeIndex,
    rotation: orientation.rotation,
    splitOrder,
    xMm: free.xMm,
    yMm: free.yMm,
    widthMm: orientation.width,
    heightMm: orientation.height,
    residuals,
    kerfAreaMm2: cutting.kerfMm * kerfLengthMm,
    maxRemnantArea: remnantAreas.length ? Math.max(...remnantAreas) : 0,
    totalRemnantArea: sumAreas(remnantAreas),
  };
}

function sumAreas(areas) {
  return areas.reduce((total, area) => total + area, 0);
}

function compareCandidates(a, b) {
  return compareNumber(b.maxRemnantArea, a.maxRemnantArea)
    || compareNumber(b.totalRemnantArea, a.totalRemnantArea)
    || compareText(a.rotation, b.rotation)
    || compareNumber(SPLIT_ORDERS.indexOf(a.splitOrder), SPLIT_ORDERS.indexOf(b.splitOrder))
    || compareNumber(a.sourceInstance, b.sourceInstance)
    || compareNumber(a.sourceIndex, b.sourceIndex)
    || compareNumber(a.freeIndex, b.freeIndex)
    || compareNumber(a.xMm, b.xMm)
    || compareNumber(a.yMm, b.yMm)
    || compareNumber(a.kerfAreaMm2, b.kerfAreaMm2);
}

function createSourceRecord(source, cutting, instanceIndex) {
  const trim = cutting.edgeTrimMm;
  if (trim * 2 >= source.dimensions.widthMm || trim * 2 >= source.dimensions.heightMm) {
    throw new HttpError(400, `edgeTrimMm leaves no usable area on source ${source.code}.`);
  }
  const usableArea = (source.dimensions.widthMm - trim * 2) * (source.dimensions.heightMm - trim * 2);
  return {
    instanceIndex,
    index: source.index,
    code: source.code,
    barcode: source.barcode,
    kind: source.kind,
    widthMm: source.dimensions.widthMm,
    heightMm: source.dimensions.heightMm,
    areaMm2: source.dimensions.widthMm * source.dimensions.heightMm,
    unitValueCents: source.unitValueCents,
    priceReason: source.priceReason,
    unitsIssued: 1,
    edgeTrimAreaMm2: source.dimensions.widthMm * source.dimensions.heightMm - usableArea,
    kerfAreaMm2: 0,
    freeRects: [{ xMm: trim, yMm: trim, widthMm: source.dimensions.widthMm - trim * 2, heightMm: source.dimensions.heightMm - trim * 2 }],
    placements: [],
    remnants: [],
    scrap: [],
  };
}

function classCandidates(source, part) {
  const sourceArea = source.dimensions.widthMm * source.dimensions.heightMm;
  const partArea = part.areaMm2;
  return {
    source,
    class: sourceClass(source, part),
    surplusArea: sourceArea >= partArea ? sourceArea - partArea : Number.MAX_SAFE_INTEGER,
    cost: source.unitValueCents ?? Number.MAX_SAFE_INTEGER,
  };
}

function chooseNewSource(available, part, cutting, blockers) {
  const options = available
    .filter((source) => source.compatibility === part.compatibility && source.availableQuantity > 0)
    .map((source) => classCandidates(source, part))
    .filter((option) => option.surplusArea !== Number.MAX_SAFE_INTEGER)
    .sort((a, b) => compareNumber(a.class, b.class)
      || compareNumber(a.surplusArea, b.surplusArea)
      || compareNumber(a.cost, b.cost)
      || compareText(a.source.code, b.source.code)
      || compareNumber(a.source.index, b.source.index));
  for (const option of options) {
    if (option.source.unitValueCents === null
      || (option.source.unitValueCents === 0 && !option.source.priceReason)) {
      blockers.set(`MISSING_SOURCE_PRICE|${option.source.code}`, {
        code: 'MISSING_SOURCE_PRICE',
        detail: option.source.code,
      });
      continue;
    }
    const free = createSourceRecord(option.source, cutting, 0).freeRects[0];
    const probe = { index: option.source.index, code: option.source.code, instanceIndex: 0 };
    const feasible = orientations(part, cutting.rotationAllowed).some((orientation) =>
      SPLIT_ORDERS.some((splitOrder) => buildCandidate({
        source: probe, free, freeIndex: 0, orientation, splitOrder, part, cutting,
      })));
    if (feasible) return option.source;
  }
  return null;
}

function planCuts(parts, sources, cutting, blockers) {
  const records = new Map();
  const opened = [];
  const placements = [];
  const shortages = [];
  const remaining = sources.map((source) => ({ ...source }));
  let nextInstance = 0;

  for (const part of parts) {
    const candidates = [];
    for (const record of opened) {
      if (record.compatibility !== part.compatibility) continue;
      if (!records.get(record.instanceIndex)) continue;
      const sourceRecord = records.get(record.instanceIndex);
      sourceRecord.freeRects.forEach((free, freeIndex) => {
        for (const orientation of orientations(part, cutting.rotationAllowed)) {
          for (const splitOrder of SPLIT_ORDERS) {
            const candidate = buildCandidate({ source: sourceRecord, free, freeIndex, orientation, splitOrder, part, cutting });
            if (candidate) candidates.push(candidate);
          }
        }
      });
    }

    let chosen = null;
    if (candidates.length) {
      candidates.sort(compareCandidates);
      chosen = candidates[0];
    } else {
      const source = chooseNewSource(remaining, part, cutting, blockers);
      if (source) {
        const record = createSourceRecord(source, cutting, nextInstance);
        nextInstance += 1;
        records.set(record.instanceIndex, record);
        opened.push({ instanceIndex: record.instanceIndex, compatibility: source.compatibility, code: source.code });
        source.availableQuantity -= 1;
        record.freeRects.forEach((free, freeIndex) => {
          for (const orientation of orientations(part, cutting.rotationAllowed)) {
            for (const splitOrder of SPLIT_ORDERS) {
              const candidate = buildCandidate({ source: record, free, freeIndex, orientation, splitOrder, part, cutting });
              if (candidate) candidates.push(candidate);
            }
          }
        });
        candidates.sort(compareCandidates);
        chosen = candidates[0] ?? null;
      }
    }

    if (!chosen) {
      shortages.push(part);
      continue;
    }
    const record = records.get(chosen.sourceInstance);
    const updatedFreeRects = record.freeRects.slice();
    updatedFreeRects.splice(chosen.freeIndex, 1);
    for (const { xMm, yMm, widthMm, heightMm } of chosen.residuals) {
      updatedFreeRects.push({ xMm, yMm, widthMm, heightMm });
    }
    record.freeRects = updatedFreeRects;
    record.kerfAreaMm2 += chosen.kerfAreaMm2;
    placements.push({
      lineOrder: part.lineOrder,
      partIndex: part.partIndex,
      partCode: part.code,
      widthMm: chosen.widthMm,
      heightMm: chosen.heightMm,
      areaMm2: part.areaMm2,
      xMm: chosen.xMm,
      yMm: chosen.yMm,
      rotation: chosen.rotation,
      splitOrder: chosen.splitOrder,
      sourceCode: record.code,
      sourceIndex: record.index,
      sourceInstance: record.instanceIndex,
      sourceKind: record.kind,
    });
    record.placements.push(placements[placements.length - 1]);
  }

  const sourceRecords = [...records.values()].sort((a, b) => compareNumber(a.instanceIndex, b.instanceIndex));
  for (const record of sourceRecords) {
    for (const rect of record.freeRects) {
      if (rect.widthMm <= 0 || rect.heightMm <= 0) continue;
      const classification = {
        xMm: rect.xMm,
        yMm: rect.yMm,
        widthMm: rect.widthMm,
        heightMm: rect.heightMm,
        areaMm2: rect.widthMm * rect.heightMm,
        sourceCode: record.code,
        sourceIndex: record.index,
      };
      if (reusable(rect, cutting.minRemnantWidthMm, cutting.minRemnantLengthMm)) {
        record.remnants.push(classification);
      } else {
        record.scrap.push(classification);
      }
    }
    record.remnants.sort((a, b) => compareNumber(a.yMm, b.yMm) || compareNumber(a.xMm, b.xMm)
      || compareNumber(a.widthMm, b.widthMm) || compareNumber(b.heightMm, a.heightMm));
    record.scrap.sort((a, b) => compareNumber(a.yMm, b.yMm) || compareNumber(a.xMm, b.xMm));
    const partArea = sumAreas(record.placements.map((placement) => placement.areaMm2));
    const remnantArea = sumAreas(record.remnants.map((rect) => rect.areaMm2));
    const scrapArea = sumAreas(record.scrap.map((rect) => rect.areaMm2));
    record.reconciliation = {
      sourceAreaMm2: record.areaMm2,
      partAreaMm2: partArea,
      remnantAreaMm2: remnantArea,
      scrapAreaMm2: scrapArea,
      kerfAreaMm2: record.kerfAreaMm2,
      edgeTrimAreaMm2: record.edgeTrimAreaMm2,
      balanced: partArea + remnantArea + scrapArea + record.kerfAreaMm2 + record.edgeTrimAreaMm2 === record.areaMm2,
    };
    if (!record.reconciliation.balanced) {
      blockers.set(`RECONCILIATION_MISMATCH|${record.code}`, {
        code: 'RECONCILIATION_MISMATCH',
        detail: record.code,
      });
    }
    for (const remnant of record.remnants) {
      remnant.valueCents = mulDiv(record.unitValueCents, remnant.areaMm2, record.areaMm2, 'floor', `remnant ${record.code}`);
    }
  }

  const groups = new Map();
  for (const part of parts) {
    const key = part.compatibility;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        family: part.family,
        materialType: part.materialType,
        thicknessMicrons: part.thicknessMicrons,
        finish: part.finish,
        faceOrientation: part.faceOrientation,
        partCodes: [],
        requestedPieces: 0,
        placedPieces: 0,
        sourceCodes: [],
      });
    }
    const group = groups.get(key);
    group.requestedPieces += 1;
    if (!group.partCodes.includes(part.code)) group.partCodes.push(part.code);
  }
  for (const record of sourceRecords) {
    for (const placement of record.placements) {
      const part = parts.find((candidate) => candidate.lineOrder === placement.lineOrder
        && candidate.partIndex === placement.partIndex && candidate.code === placement.partCode);
      if (!part) continue;
      const group = groups.get(part.compatibility);
      group.placedPieces += 1;
      if (!group.sourceCodes.includes(record.code)) group.sourceCodes.push(record.code);
    }
  }
  const groupList = [...groups.values()].sort((a, b) => compareText(a.key, b.key));
  for (const group of groupList) {
    group.partCodes.sort(compareText);
    group.sourceCodes.sort(compareText);
  }

  const cutPlan = {
    groupCount: groupList.length,
    groups: groupList,
    placements: placements
      .slice()
      .sort((a, b) => compareNumber(a.lineOrder, b.lineOrder) || compareNumber(a.partIndex, b.partIndex)
        || compareNumber(a.sourceInstance, b.sourceInstance) || compareNumber(a.sourceIndex, b.sourceIndex)
        || compareNumber(a.yMm, b.yMm) || compareNumber(a.xMm, b.xMm)),
    sources: sourceRecords.map((record) => ({
      instanceIndex: record.instanceIndex,
      index: record.index,
      code: record.code,
      barcode: record.barcode,
      kind: record.kind,
      widthMm: record.widthMm,
      heightMm: record.heightMm,
      areaMm2: record.areaMm2,
      unitValueCents: record.unitValueCents,
      unitsIssued: record.unitsIssued,
      placements: record.placements,
      remnants: record.remnants,
      scrap: record.scrap,
      reconciliation: record.reconciliation,
    })),
    remnantCount: sumAreas(sourceRecords.map((record) => record.remnants.length)),
    scrapCount: sumAreas(sourceRecords.map((record) => record.scrap.length)),
    kerfAreaMm2: sumAreas(sourceRecords.map((record) => record.kerfAreaMm2)),
    edgeTrimAreaMm2: sumAreas(sourceRecords.map((record) => record.edgeTrimAreaMm2)),
  };
  return { cutPlan, sourceRecords, shortages, blockers };
}

function normalizeShortages(shortageParts, catalogByCode, blockers) {
  const grouped = new Map();
  for (const part of shortageParts) {
    const exactCode = [...catalogByCode.entries()]
      .filter(([, entry]) => {
        let dimensions;
        try {
          dimensions = dimensionsOf(entry.dimensions ?? entry.structuredDimensions ?? entry, 'catalog dimensions');
        } catch (error) {
          if (error instanceof HttpError && error.status === 400) return false;
          throw error;
        }
        return dimensions.widthMm === part.widthMm && dimensions.heightMm === part.heightMm
          && compatibilityOf(entry, dimensions) === part.compatibility;
      })
      .map(([code]) => code)
      .sort(compareText)[0];
    const kind = exactCode ? 'sku' : 'custom';
    const code = exactCode ?? `${part.code}:${part.widthMm}x${part.heightMm}`;
    const key = `${part.compatibility}|${part.widthMm}|${part.heightMm}|${code}`;
    if (!grouped.has(key)) {
      const catalogEntry = exactCode ? catalogByCode.get(exactCode) : null;
      const price = part.unitPriceCents ?? supplierPrice(catalogEntry);
      if (price === null) {
        blockers.set(`MISSING_SHORTAGE_PRICE|${code}`, {
          code: 'MISSING_SHORTAGE_PRICE',
          detail: code,
        });
      }
      grouped.set(key, {
        code,
        kind,
        widthMm: part.widthMm,
        heightMm: part.heightMm,
        quantity: 0,
        family: part.family,
        materialType: part.materialType,
        thicknessMicrons: part.thicknessMicrons,
        finish: part.finish,
        faceOrientation: part.faceOrientation,
        unitPriceCents: price,
        status: 'open',
      });
    }
    grouped.get(key).quantity += 1;
  }
  return [...grouped.values()].sort((a, b) => compareText(a.kind, b.kind) || compareText(a.code, b.code)
    || compareNumber(a.widthMm, b.widthMm) || compareNumber(a.heightMm, b.heightMm));
}

/* ------------------------------------------------------------------ *
 * Costing.                                                            *
 * ------------------------------------------------------------------ */

function costOperations(plannedOperations, rate, blockers) {
  let laborCents = 0;
  let equipmentCents = 0;
  let powerCents = 0;
  let productionMinutes = 0;
  const zeroCostReasons = [];
  const rateValues = rate.values;
  const has = (field) => rateValues[field] !== undefined && rateValues[field] !== null;
  const zeroReason = (operation, suffix, key) => {
    const reason = optionalText(operation[key], `${operation.code ?? suffix} ${suffix} reason`, { maxLength: 500 });
    if (!reason) {
      blockers.set(`ZERO_${suffix.toUpperCase()}_RATE_NO_REASON|${operation.code ?? suffix}`, {
        code: `ZERO_${suffix.toUpperCase()}_RATE_NO_REASON`,
        detail: operation.code ?? suffix,
      });
      return false;
    }
    zeroCostReasons.push({ code: `${operation.code ?? suffix}:${suffix}`, reason });
    return true;
  };
  plannedOperations.forEach((raw, index) => {
    requireObject(raw, `plannedOperations[${index}]`);
    const code = text(raw.code, `OPERATION-${index}`);
    const minutes = nonNegativeInteger(raw.minutes ?? 0, `${code} minutes`);
    if (raw.overheadEligible !== false) productionMinutes += minutes;
    const operation = { code, laborReason: raw.laborReason, equipmentReason: raw.equipmentReason, powerReason: raw.powerReason };
    if (minutes > 0 && raw.labor !== false) {
      if (!has('laborCentsPerHour')) {
        blockers.set(`MISSING_LABOR_RATE|${code}`, { code: 'MISSING_LABOR_RATE', detail: code });
      } else if (rateValues.laborCentsPerHour === 0) {
        zeroReason(operation, 'labor', 'laborReason');
      } else {
        laborCents += mulDiv(rateValues.laborCentsPerHour, minutes, 60, 'halfUp', `${code} labor`);
      }
    }
    if (minutes > 0 && raw.equipment !== false) {
      if (!has('equipmentCentsPerHour')) {
        blockers.set(`MISSING_EQUIPMENT_RATE|${code}`, { code: 'MISSING_EQUIPMENT_RATE', detail: code });
      } else if (rateValues.equipmentCentsPerHour === 0) {
        zeroReason(operation, 'equipment', 'equipmentReason');
      } else {
        equipmentCents += mulDiv(rateValues.equipmentCentsPerHour, minutes, 60, 'halfUp', `${code} equipment`);
      }
    }
    if (minutes > 0 && raw.kw !== undefined && raw.power !== false) {
      if (!has('powerCentsPerKwh')) {
        blockers.set(`MISSING_POWER_RATE|${code}`, { code: 'MISSING_POWER_RATE', detail: code });
      } else if (rateValues.powerCentsPerKwh === 0) {
        zeroReason(operation, 'power', 'powerReason');
      } else {
        const kwMilli = decimalMilli(raw.kw, `${code} kW`);
        powerCents += mulDiv(toBig(rateValues.powerCentsPerKwh, 'powerCentsPerKwh') * kwMilli, minutes, 60_000, 'halfUp', `${code} power`);
      }
    }
  });
  let overheadCents = 0;
  if (productionMinutes > 0) {
    if (!has('overheadCentsPerMonth') || !has('capacityMinutesPerMonth')) {
      blockers.set('MISSING_OVERHEAD_RATE|overhead', { code: 'MISSING_OVERHEAD_RATE', detail: 'overhead' });
    } else {
      const capacity = nonNegativeInteger(rateValues.capacityMinutesPerMonth, 'capacityMinutesPerMonth');
      if (capacity === 0) {
        blockers.set('INVALID_CAPACITY|overhead', { code: 'INVALID_CAPACITY', detail: 'overhead' });
      } else {
        overheadCents = mulDiv(rateValues.overheadCentsPerMonth, productionMinutes, capacity, 'halfUp', 'overhead');
      }
    }
  }
  return {
    laborCents, equipmentCents, powerCents, overheadCents, productionMinutes,
    effectiveDate: rate.effectiveDate, zeroCostReasons,
  };
}

function costExtras(extraCosts, partCount, blockers) {
  let consumablesCents = 0;
  let servicesCents = 0;
  const services = [];
  const zeroCostReasons = [];
  extraCosts.forEach((raw, index) => {
    requireObject(raw, `extraCosts[${index}]`);
    const code = text(raw.code, `EXTRA-${index}`);
    const kind = text(raw.kind, 'service') === 'consumable' ? 'consumable' : 'service';
    const scope = text(raw.scope, 'perBatch');
    if (!['perBatch', 'perOrder', 'perUnit'].includes(scope)) {
      throw new HttpError(400, `${code} has an unsupported cost scope.`);
    }
    const price = [raw.amountCents, raw.unitCostCents, raw.unitPriceCents]
      .find((value) => value !== undefined && value !== null);
    const reason = optionalText(raw.reason, `${code} reason`, { maxLength: 500 });
    if (price === undefined) {
      blockers.set(`MISSING_EXTRA_PRICE|${code}`, { code: 'MISSING_EXTRA_PRICE', detail: code });
      return;
    }
    const priceCents = nonNegativeInteger(price, `${code} amount`);
    const quantity = scope === 'perUnit'
      ? nonNegativeInteger(raw.quantity ?? partCount, `${code} quantity`)
      : nonNegativeInteger(raw.quantity ?? 1, `${code} quantity`);
    const amountCents = mulDiv(priceCents, quantity, 1, 'halfUp', code);
    if (kind === 'consumable') consumablesCents += amountCents;
    else {
      servicesCents += amountCents;
      services.push({ code, scope, quantity, amountCents, reason });
    }
    if (priceCents === 0 && reason) zeroCostReasons.push({ code, reason });
  });
  return {
    consumablesCents: cents(BigInt(consumablesCents), 'consumables'),
    servicesCents: cents(BigInt(servicesCents), 'services'),
    services,
    zeroCostReasons,
  };
}

function costTax(policy, netBeforeDiscount, blockers) {
  const taxMode = text(policy.taxMode, 'exclusive');
  if (!['exclusive', 'inclusive'].includes(taxMode)) {
    throw new HttpError(400, 'taxMode must be exclusive or inclusive.');
  }
  const marginBps = nonNegativeInteger(policy.marginBps ?? 0, 'marginBps');
  const salesTaxRateBps = nonNegativeInteger(policy.salesTaxRateBps ?? 0, 'salesTaxRateBps');
  const discountBps = nonNegativeInteger(policy.discountBps ?? 0, 'discountBps');
  if (marginBps >= 10000 || salesTaxRateBps >= 10000 || discountBps >= 10000) {
    throw new HttpError(400, 'Basis-point rates must be below 10000.');
  }
  const discountCents = mulDiv(netBeforeDiscount, discountBps, 10000, 'halfUp', 'discount');
  const netCents = netBeforeDiscount - discountCents;
  let taxCents;
  let grossCents;
  if (taxMode === 'exclusive') {
    taxCents = mulDiv(netCents, salesTaxRateBps, 10000, 'halfUp', 'sales tax');
    grossCents = netCents + taxCents;
  } else {
    grossCents = mulDiv(netCents, 10000 + salesTaxRateBps, 10000, 'halfUp', 'inclusive gross');
    taxCents = grossCents - netCents;
  }
  return { marginBps, salesTaxRateBps, discountBps, discountCents, netCents, taxCents, grossCents };
}

/** Calculate a deterministic cut plan and cost breakdown from caller-owned snapshots. */
export function calculateCutPlanning({
  catalogSnapshot = {},
  rateSnapshot = {},
  taxPolicySnapshot = {},
  stockSnapshot = {},
  itemLines = [],
  plannedOperations = [],
  extraCosts = [],
} = {}) {
  const inputs = { catalogSnapshot, rateSnapshot, taxPolicySnapshot, stockSnapshot, itemLines, plannedOperations, extraCosts };
  const fingerprint = fingerprintOf(inputs);
  const catalog = objectOrEmpty(catalogSnapshot, 'catalogSnapshot');
  const rate = objectOrEmpty(rateSnapshot, 'rateSnapshot');
  const policy = objectOrEmpty(taxPolicySnapshot, 'taxPolicySnapshot');
  const stock = stockSnapshot ?? {};
  const lines = arrayOrEmpty(itemLines, 'itemLines');
  const operations = arrayOrEmpty(plannedOperations, 'plannedOperations');
  const extras = arrayOrEmpty(extraCosts, 'extraCosts');
  const cutting = cuttingSettings(catalog);
  const catalogByCode = catalogMaterials(catalog);
  const blockers = new Map();

  const parts = normalizeParts(lines, cutting.batchSize, catalogByCode, cutting);
  const sources = normalizeSources(stock, catalogByCode);
  const { cutPlan, sourceRecords, shortages: shortageParts } = planCuts(parts, sources, cutting, blockers);
  const shortages = normalizeShortages(shortageParts, catalogByCode, blockers);

  const issueCents = sumCents(sourceRecords.map((record) => record.unitValueCents), 'material issues');
  const remnantReturnCents = sumCents(
    sourceRecords.flatMap((record) => record.remnants.map((remnant) => remnant.valueCents)),
    'remnant returns',
  );
  const materialNetCents = issueCents - remnantReturnCents;
  const shortagesCents = sumCents(
    shortages.map((shortage) => mulDiv(shortage.unitPriceCents ?? 0, shortage.quantity, 1, 'halfUp', `${shortage.code} shortage`)),
    'shortages',
  );
  const purchasedTaxBps = nonNegativeInteger(policy.purchaseTaxBps ?? 0, 'purchaseTaxBps');
  const purchaseTaxCents = policy.nonrecoverablePurchaseTax === true
    ? mulDiv(shortagesCents, purchasedTaxBps, 10000, 'halfUp', 'nonrecoverable purchase tax')
    : 0;
  const operationCosts = costOperations(operations, selectedRate(rate, cutting.businessDate), blockers);
  const extrasCosts = costExtras(extras, parts.length, blockers);
  const costCents = materialNetCents + shortagesCents + purchaseTaxCents
    + operationCosts.laborCents + operationCosts.equipmentCents + operationCosts.powerCents
    + operationCosts.overheadCents + extrasCosts.consumablesCents + extrasCosts.servicesCents;
  if (!Number.isSafeInteger(costCents)) throw new HttpError(400, 'Batch cost exceeds the safe integer-cents range.');

  const marginBps = nonNegativeInteger(policy.marginBps ?? 0, 'marginBps');
  if (marginBps >= 10000 || marginBps < 0) {
    blockers.set('INVALID_MARGIN|margin', { code: 'INVALID_MARGIN', detail: 'margin' });
  }
  const suggestedNetCents = blockers.size === 0 && marginBps < 10000
    ? mulDiv(costCents, 10000, 10000 - marginBps, 'ceil', 'suggested net price')
    : null;
  const tax = suggestedNetCents === null ? null : costTax(policy, suggestedNetCents, blockers);
  const blockerList = [...blockers.values()].sort((a, b) => compareText(a.code, b.code) || compareText(a.detail, b.detail));
  const approved = blockerList.length === 0;

  const breakdown = {
    currency: 'EGP',
    batchSize: cutting.batchSize,
    pieceCount: parts.length,
    productionMinutes: operationCosts.productionMinutes,
    rateEffectiveDate: operationCosts.effectiveDate,
    issueCents,
    remnantReturnCents,
    materialNetCents,
    shortagesCents,
    consumablesCents: extrasCosts.consumablesCents,
    laborCents: operationCosts.laborCents,
    equipmentCents: operationCosts.equipmentCents,
    powerCents: operationCosts.powerCents,
    overheadCents: operationCosts.overheadCents,
    services: extrasCosts.services,
    servicesCents: extrasCosts.servicesCents,
    purchaseTaxCents,
    costCents,
    perPieceAverageCents: parts.length ? mulDiv(costCents, 1, parts.length, 'ceil', 'per-piece average') : 0,
    marginBps,
    discountBps: tax?.discountBps ?? nonNegativeInteger(policy.discountBps ?? 0, 'discountBps'),
    discountCents: tax?.discountCents ?? 0,
    salesTaxRateBps: tax?.salesTaxRateBps ?? nonNegativeInteger(policy.salesTaxRateBps ?? 0, 'salesTaxRateBps'),
    taxMode: text(policy.taxMode, 'exclusive'),
    netCents: tax?.netCents ?? null,
    taxCents: tax?.taxCents ?? null,
    grossCents: tax?.grossCents ?? null,
    zeroCostReasons: [
      ...sourceRecords
        .filter((record) => record.unitValueCents === 0 && record.priceReason)
        .map((record) => ({ code: record.code, reason: record.priceReason })),
      ...extrasCosts.zeroCostReasons,
      ...operationCosts.zeroCostReasons,
    ].sort((a, b) => compareText(a.code, b.code) || compareText(a.reason, b.reason)),
  };

  return {
    algorithmVersion: ALGORITHM_VERSION,
    inputFingerprint: fingerprint,
    cutPlan,
    shortages,
    breakdown,
    netCents: tax?.netCents ?? null,
    taxCents: tax?.taxCents ?? null,
    grossCents: tax?.grossCents ?? null,
    approval: { approved, blockers: blockerList },
    blockers: blockerList,
  };
}

export default calculateCutPlanning;
