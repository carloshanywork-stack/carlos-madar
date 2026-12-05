import { HttpError, nonNegativeInteger, requireObject } from '../http.js';

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveInteger(value, label) {
  const parsed = nonNegativeInteger(value, label);
  if (parsed < 1) throw new HttpError(400, `${label} must be a positive integer.`);
  return parsed;
}

function compatibleProfile(source, catalog) {
  const sourceProfile = source.profile ?? {};
  const catalogProfile = catalog.profile ?? {};
  const keys = ['sectionWidthMm', 'sectionHeightMm', 'thicknessMicrons'];
  return keys.every((key) => Number(sourceProfile[key] ?? catalogProfile[key]) === Number(catalogProfile[key]))
    && text(source.color ?? catalog.color) === text(catalog.color)
    && text(source.finish ?? catalog.finish) === text(catalog.finish);
}

function sourceValue(source, catalog, sourceType) {
  if (source.unitValueCents !== undefined && source.unitValueCents !== null) return Number(source.unitValueCents);
  if (source.bookValueCents !== undefined && source.bookValueCents !== null) return Number(source.bookValueCents);
  if (sourceType === 'purchase') {
    return Number(catalog.weightedAverageCostCents ?? catalog.unitCostCents ?? catalog.supplierPriceCents ?? NaN);
  }
  return NaN;
}

function addBlocker(blockers, code, detail) {
  const key = `${code}:${detail}`;
  if (!blockers.has(key)) blockers.set(key, { code, detail });
}

export function calculateProfileCutPlan({
  catalogSnapshot = {},
  stockSnapshot = {},
  profileLines = [],
  kerfMm = 3,
  purchaseMissing = true,
} = {}) {
  const kerf = nonNegativeInteger(kerfMm, 'profile kerfMm');
  if (!Array.isArray(profileLines)) throw new HttpError(400, 'profileLines must be an array.');
  const materials = Array.isArray(catalogSnapshot.materials) ? catalogSnapshot.materials : [];
  const catalogByCode = new Map(materials.map((material) => [text(material?.code), requireObject(material, 'profile catalog material')]));
  const blockers = new Map();
  const quantities = new Map();

  profileLines.forEach((raw, index) => {
    const line = requireObject(raw, `profileLines[${index}]`);
    const code = text(line.code);
    const lengthMm = positiveInteger(line.lengthMm, `${code || 'profile'} lengthMm`);
    const quantity = positiveInteger(line.quantity ?? 1, `${code || 'profile'} quantity`);
    if (!code || !catalogByCode.has(code)) throw new HttpError(400, `profileLines[${index}] references an unknown profile code.`);
    const catalog = catalogByCode.get(code);
    const profile = catalog.profile;
    if ((line.profile && ['sectionWidthMm', 'sectionHeightMm', 'thicknessMicrons'].some((key) => (
      Number(line.profile[key] ?? profile[key]) !== Number(profile[key])
    ))) || (line.color !== undefined && text(line.color) !== text(catalog.color))
        || (line.finish !== undefined && text(line.finish) !== text(catalog.finish))) {
      addBlocker(blockers, 'PROFILE_COMPATIBILITY_MISMATCH', code);
      return;
    }
    if (!profile || !profile.lengthMm || !profile.sectionWidthMm || !profile.sectionHeightMm || !profile.thicknessMicrons) {
      addBlocker(blockers, 'MISSING_PROFILE_DIMENSIONS', code);
      return;
    }
    if (lengthMm > Number(profile.lengthMm)) {
      addBlocker(blockers, 'PROFILE_PART_EXCEEDS_STOCK_LENGTH', code);
      return;
    }
    const entries = quantities.get(code) ?? [];
    for (let partIndex = 0; partIndex < quantity; partIndex += 1) entries.push({ code, lengthMm, lineOrder: index, partIndex });
    quantities.set(code, entries);
  });

  const bars = [];
  const cutParts = [];
  const sourceCounts = { stock: 0, remnant: 0, purchase: 0 };
  let totalCostCents = 0;
  let missingValue = false;

  for (const code of [...quantities.keys()].sort()) {
    const catalog = catalogByCode.get(code);
    const profile = catalog.profile;
    const requested = quantities.get(code).sort((a, b) => b.lengthMm - a.lengthMm
      || a.lineOrder - b.lineOrder || a.partIndex - b.partIndex);
    const inputs = Array.isArray(stockSnapshot.profiles) ? stockSnapshot.profiles : [];
    const available = [];
    inputs.forEach((raw, sourceIndex) => {
      const source = requireObject(raw, `stockSnapshot.profiles[${sourceIndex}]`);
      if (text(source.code) !== code || !compatibleProfile(source, catalog)) return;
      const sourceType = ['stock', 'remnant', 'purchase'].includes(source.sourceType) ? source.sourceType : 'stock';
      const sourceLength = positiveInteger(source.lengthMm ?? source.profile?.lengthMm, `${code} stock length`);
      const quantity = nonNegativeInteger(source.availableQuantity ?? source.quantity ?? 0, `${code} availableQuantity`);
      const unitValueCents = sourceValue(source, catalog, sourceType);
      for (let unitIndex = 0; unitIndex < quantity; unitIndex += 1) {
        available.push({
          code,
          sourceId: source.sourceId ?? source.id ?? null,
          sourceType,
          lengthMm: sourceLength,
          remainingMm: sourceLength,
          unitValueCents,
          priceReason: text(source.priceReason ?? catalog.priceReason),
          profile,
          color: catalog.color ?? null,
          unitIndex,
          hasParts: false,
          parts: [],
        });
      }
    });
    const hasKnownValue = (bar) => Number.isSafeInteger(bar.unitValueCents) && bar.unitValueCents >= 0
      && (bar.unitValueCents !== 0 || Boolean(bar.priceReason));

    for (const part of requested) {
      const fits = (bar) => bar.remainingMm >= part.lengthMm + (bar.hasParts ? kerf : 0);
      const candidates = available
        .filter((bar) => bar.sourceType !== 'purchase' && hasKnownValue(bar) && fits(bar))
        .sort((a, b) => (a.remainingMm - part.lengthMm) - (b.remainingMm - part.lengthMm)
          || a.unitValueCents - b.unitValueCents || String(a.sourceId ?? '').localeCompare(String(b.sourceId ?? '')));
      let selected = candidates[0];
      if (!selected && purchaseMissing) {
        selected = available.filter((bar) => bar.sourceType === 'purchase' && hasKnownValue(bar) && fits(bar))
          .sort((a, b) => a.remainingMm - b.remainingMm)[0];
      }
      if (!selected && purchaseMissing) {
        const purchaseLength = positiveInteger(profile.lengthMm, `${code} profile lengthMm`);
        if (purchaseLength < part.lengthMm) {
          addBlocker(blockers, 'PROFILE_PART_EXCEEDS_STOCK_LENGTH', code);
          continue;
        }
        selected = {
          code,
          sourceId: null,
          sourceType: 'purchase',
          lengthMm: purchaseLength,
          remainingMm: purchaseLength,
          unitValueCents: sourceValue({}, catalog, 'purchase'),
          priceReason: '',
          profile,
          color: catalog.color ?? null,
          unitIndex: available.filter((bar) => bar.sourceType === 'purchase').length,
          hasParts: false,
          parts: [],
        };
        available.push(selected);
      }
      if (!selected) {
        addBlocker(blockers, 'PROFILE_STOCK_SHORTAGE', code);
        continue;
      }

      const kerfForCut = selected.hasParts ? kerf : 0;
      selected.remainingMm -= part.lengthMm + kerfForCut;
      selected.hasParts = true;
      const cut = { ...part, sourceType: selected.sourceType, sourceId: selected.sourceId, sourceCode: code, kerfMm: kerfForCut };
      selected.parts.push(cut);
      cutParts.push(cut);
      if (!Number.isSafeInteger(selected.unitValueCents) || selected.unitValueCents < 0
        || (selected.unitValueCents === 0 && !selected.priceReason)) {
        missingValue = true;
        addBlocker(blockers, selected.sourceType === 'remnant' ? 'MISSING_OFFCUT_BOOK_VALUE' : 'MISSING_PROFILE_SOURCE_VALUE', String(selected.sourceId ?? code));
      } else if (selected.parts.length === 1 || !selected.costCounted) {
        totalCostCents += selected.unitValueCents;
        selected.costCounted = true;
      }
    }
    bars.push(...available.filter((bar) => bar.parts.length > 0).map((bar) => ({
      code: bar.code,
      sourceId: bar.sourceId,
      sourceType: bar.sourceType,
      stockLengthMm: bar.lengthMm,
      remainingLengthMm: Math.max(0, bar.remainingMm),
      unitValueCents: Number.isSafeInteger(bar.unitValueCents) && bar.unitValueCents >= 0 ? bar.unitValueCents : null,
      priceReason: bar.priceReason || null,
      unclassifiedRemainder: bar.remainingMm > 0,
      parts: bar.parts,
    })));
  }

  for (const bar of bars) sourceCounts[bar.sourceType] += 1;

  return {
    algorithmVersion: 'profile-1d.1',
    bars: bars.sort((a, b) => a.code.localeCompare(b.code) || String(a.sourceId ?? '').localeCompare(String(b.sourceId ?? ''))),
    cuts: cutParts.sort((a, b) => a.lineOrder - b.lineOrder || a.partIndex - b.partIndex),
    sourceCounts,
    purchaseCostCents: missingValue ? null : totalCostCents,
    unclassifiedRemainders: bars.filter((bar) => bar.unclassifiedRemainder).map((bar) => ({
      code: bar.code,
      sourceId: bar.sourceId,
      lengthMm: bar.remainingLengthMm,
    })),
    blockers: [...blockers.values()].sort((a, b) => a.code.localeCompare(b.code) || a.detail.localeCompare(b.detail)),
  };
}
