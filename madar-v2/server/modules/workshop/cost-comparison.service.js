import { HttpError, nonNegativeInteger, requireObject } from '../http.js';
import { calculateCutPlanning } from './cut-planning.service.js';
import { calculateProfileCutPlan } from './profile-cut-planning.service.js';

function entriesOf(stockSnapshot = {}) {
  if (Array.isArray(stockSnapshot)) return stockSnapshot.map((entry) => ({ ...entry }));
  const entries = [];
  for (const entry of stockSnapshot.sources ?? []) entries.push({ ...entry });
  for (const entry of stockSnapshot.sheets ?? []) entries.push({ ...entry, kind: entry.kind ?? 'sheet' });
  for (const entry of stockSnapshot.remnants ?? []) entries.push({ ...entry, kind: 'remnant' });
  return entries;
}

function catalogOf(catalogSnapshot = {}) {
  return Array.isArray(catalogSnapshot.materials) ? catalogSnapshot.materials : [];
}

function lineQuantities(itemLines = []) {
  const quantities = new Map();
  for (const line of itemLines) {
    const ref = line.part ?? line.material ?? line;
    const code = String(ref.code ?? ref.sku ?? line.materialCode ?? '').trim();
    const quantity = nonNegativeInteger(line.quantity ?? 1, `${code || 'part'} quantity`);
    if (code) quantities.set(code, (quantities.get(code) ?? 0) + quantity);
  }
  return quantities;
}

function profileQuantities(profileLines = []) {
  const quantities = new Map();
  for (const line of profileLines) {
    const code = String(line.code ?? '').trim();
    const quantity = nonNegativeInteger(line.quantity ?? 1, `${code || 'profile'} quantity`);
    if (code) quantities.set(code, (quantities.get(code) ?? 0) + quantity);
  }
  return quantities;
}

function valueOf(material) {
  return material.weightedAverageCostCents ?? material.unitCostCents ?? material.supplierPriceCents ?? null;
}

function addPurchaseSheets(existing, catalog, quantities) {
  const added = [];
  for (const [code, quantity] of quantities) {
    const material = catalog.find((entry) => String(entry.code ?? '') === code);
    if (!material) continue;
    const dimensions = material.dimensions ?? material.structuredDimensions ?? {
      widthMm: material.widthMm ?? material.width_mm,
      heightMm: material.heightMm ?? material.height_mm,
    };
    if (!dimensions?.widthMm || !dimensions?.heightMm) continue;
    added.push({
      code,
      kind: 'sheet',
      dimensions,
      availableQuantity: quantity,
      unitValueCents: valueOf(material),
      priceReason: material.priceReason,
      _comparisonSource: 'purchase',
    });
  }
  return [...existing, ...added];
}

function addPurchaseProfiles(existing, catalog, quantities) {
  const added = [];
  for (const [code, quantity] of quantities) {
    const material = catalog.find((entry) => String(entry.code ?? '') === code);
    if (!material?.profile?.lengthMm) continue;
    added.push({
      code,
      sourceType: 'purchase',
      lengthMm: material.profile.lengthMm,
      availableQuantity: quantity,
      unitValueCents: valueOf(material),
      priceReason: material.priceReason,
      profile: material.profile,
      color: material.color,
      _comparisonSource: 'purchase',
    });
  }
  return [...existing, ...added];
}

function sourceTotals(cutResult, sourceInputs) {
  let purchaseUnits = 0;
  let purchaseCostCents = 0;
  let offcutBookValueCents = 0;
  let missingPurchaseValue = false;
  let missingOffcutValue = false;
  for (const source of cutResult.cutPlan.sources) {
    const input = sourceInputs[source.index];
    const units = Number(source.unitsIssued ?? 0);
    const rawValue = source.unitValueCents;
    const value = rawValue === undefined || rawValue === null ? null : Number(rawValue);
    if (input?._comparisonSource === 'purchase') {
      purchaseUnits += units;
      if (Number.isSafeInteger(value) && (value !== 0 || input?.priceReason)) purchaseCostCents += value * units;
      else missingPurchaseValue = true;
    }
    if (input?.kind === 'remnant') {
      if (Number.isSafeInteger(value) && (value !== 0 || input?.priceReason)) offcutBookValueCents += value * units;
      else missingOffcutValue = true;
    }
  }
  return {
    purchaseUnits,
    purchaseCostCents: missingPurchaseValue ? null : purchaseCostCents,
    offcutBookValueCents: missingOffcutValue ? null : offcutBookValueCents,
  };
}

function profileTotals(result) {
  const purchaseBars = result.bars.filter((bar) => bar.sourceType === 'purchase');
  const offcutBars = result.bars.filter((bar) => bar.sourceType === 'remnant');
  return {
    purchaseUnits: purchaseBars.length,
    purchaseCostCents: purchaseBars.every((bar) => Number.isSafeInteger(bar.unitValueCents)
      && (bar.unitValueCents !== 0 || bar.priceReason))
      ? purchaseBars.reduce((sum, bar) => sum + bar.unitValueCents, 0) : null,
    offcutBookValueCents: offcutBars.every((bar) => Number.isSafeInteger(bar.unitValueCents)
      && (bar.unitValueCents !== 0 || bar.priceReason))
      ? offcutBars.reduce((sum, bar) => sum + bar.unitValueCents, 0) : null,
  };
}

function pricedExtraCosts(inputs, options, blockers) {
  const extras = [...(inputs.extraCosts ?? [])];
  const finishQuantity = nonNegativeInteger(options.finishingQuantity ?? 0, 'finishingQuantity');
  if (finishQuantity > 0) {
    const price = options.finishingUnitCostCents;
    if (price === undefined || price === null || price === '') {
      blockers.push({ code: 'MISSING_FINISHING_RATE', detail: 'finishing' });
    } else {
      extras.push({
        code: 'finishing', kind: 'service', scope: 'perUnit', quantity: finishQuantity,
        unitCostCents: nonNegativeInteger(price, 'finishingUnitCostCents'),
        name: String(options.finishingName ?? 'تشطيب').trim(),
        unit: String(options.finishingUnit ?? 'unit').trim(),
      });
    }
  }
  if (options.machinePricingMode === 'operation') {
    if (options.machineOperationCostCents === undefined || options.machineOperationCostCents === null || options.machineOperationCostCents === '') {
      blockers.push({ code: 'MISSING_MACHINE_OPERATION_RATE', detail: 'machine-operation' });
    } else {
      extras.push({ code: 'machine-operation', kind: 'service', scope: 'perOrder', amountCents: nonNegativeInteger(options.machineOperationCostCents, 'machineOperationCostCents') });
    }
  }
  const transport = options.manualTransportCostCents;
  if (transport !== undefined && transport !== null && transport !== '') {
    extras.push({ code: 'transport', kind: 'service', scope: 'perOrder', amountCents: nonNegativeInteger(transport, 'manualTransportCostCents') });
  } else if (options.estimatedTransportCostCents !== undefined && options.estimatedTransportCostCents !== null) {
    extras.push({ code: 'transport', kind: 'service', scope: 'perOrder', amountCents: nonNegativeInteger(options.estimatedTransportCostCents, 'estimatedTransportCostCents') });
  } else {
    blockers.push({ code: 'MISSING_TRANSPORT_RATE', detail: 'transport' });
  }
  if (options.installEnabled === true) {
    if (options.installCostCents === undefined || options.installCostCents === null || options.installCostCents === '') {
      blockers.push({ code: 'MISSING_INSTALL_RATE', detail: 'installation' });
    } else {
      extras.push({ code: 'installation', kind: 'service', scope: 'perOrder', amountCents: nonNegativeInteger(options.installCostCents, 'installCostCents') });
    }
  }
  return extras;
}

function salePrice(referenceCostCents, pricingMode, targetRateBps, manualSalePriceCents) {
  if (referenceCostCents === null) return null;
  const rate = nonNegativeInteger(targetRateBps ?? 0, 'targetRateBps');
  if (pricingMode === 'margin') {
    if (rate >= 10000) throw new HttpError(400, 'هامش الربح من البيع يجب أن يكون أقل من 100%.');
    const n = BigInt(referenceCostCents) * 10000n;
    const d = BigInt(10000 - rate);
    return Number((n * 2n + d) / (2n * d));
  }
  if (pricingMode === 'markup') {
    return Number((BigInt(referenceCostCents) * BigInt(10000 + rate) * 2n + 10000n) / 20000n);
  }
  if (pricingMode === 'manual') return nonNegativeInteger(manualSalePriceCents ?? referenceCostCents, 'manualNetSalePriceCents');
  return referenceCostCents;
}

function taxForNet(netCents, rateBps) {
  return Number((BigInt(netCents) * BigInt(rateBps) * 2n + 10000n) / 20000n);
}

/** Compare a new-material reference with an execution plan that can consume selected offcuts. */
export function calculateWorkshopCostComparison(input = {}) {
  const inputs = requireObject(input, 'cutPlan');
  const options = requireObject(inputs.comparison ?? {}, 'cutPlan.comparison');
  const catalog = catalogOf(inputs.catalogSnapshot);
  const selectedSources = entriesOf(inputs.stockSnapshot);
  const sheetNeeds = lineQuantities(inputs.itemLines);
  const profileNeeds = profileQuantities(inputs.profileLines);
  const extraBlockers = [];
  selectedSources.forEach((source) => {
    const isOffcut = source.kind === 'remnant' || source.sourceType === 'remnant';
    if (isOffcut
      && source._liveStatus && source._liveStatus !== 'available') {
      extraBlockers.push({ code: 'OFFCUT_UNAVAILABLE', detail: String(source.sourceId ?? source.id ?? source._liveStatus) });
    }
    if (isOffcut && (source.unitValueCents === undefined || source.unitValueCents === null
      || (Number(source.unitValueCents) === 0 && !source.priceReason))) {
      extraBlockers.push({ code: 'MISSING_SOURCE_PRICE', detail: String(source.sourceId ?? source.id ?? source.code ?? 'offcut') });
    }
  });
  const extras = pricedExtraCosts(inputs, options, extraBlockers);
  const operations = (inputs.plannedOperations ?? []).map((operation) => ({
    ...operation,
    labor: false,
    overheadEligible: false,
  }));
  const referenceSources = addPurchaseSheets([], catalog, sheetNeeds);
  const actualSources = addPurchaseSheets(selectedSources, catalog, sheetNeeds);
  const referenceProfileSources = addPurchaseProfiles([], catalog, profileNeeds);
  const actualProfileSources = addPurchaseProfiles(inputs.stockSnapshot?.profiles ?? [], catalog, profileNeeds);

  const base = {
    catalogSnapshot: inputs.catalogSnapshot,
    rateSnapshot: inputs.rateSnapshot,
    taxPolicySnapshot: { ...(inputs.taxPolicySnapshot ?? {}), marginBps: 0, salesTaxRateBps: 0 },
    itemLines: inputs.itemLines ?? [],
    plannedOperations: operations,
    extraCosts: extras,
  };
  const referenceInput = { ...base, stockSnapshot: { sources: referenceSources } };
  const actualInput = { ...base, stockSnapshot: { sources: actualSources } };
  const referenceCut = calculateCutPlanning(referenceInput);
  const actualCut = calculateCutPlanning(actualInput);
  const referenceProfile = calculateProfileCutPlan({
    catalogSnapshot: inputs.catalogSnapshot,
    stockSnapshot: { profiles: referenceProfileSources },
    profileLines: inputs.profileLines ?? [],
    kerfMm: options.profileKerfMm ?? 3,
  });
  const actualProfile = calculateProfileCutPlan({
    catalogSnapshot: inputs.catalogSnapshot,
    stockSnapshot: { profiles: actualProfileSources },
    profileLines: inputs.profileLines ?? [],
    kerfMm: options.profileKerfMm ?? 3,
  });

  const referenceSourcesTotal = sourceTotals(referenceCut, referenceSources);
  const actualSourcesTotal = sourceTotals(actualCut, actualSources);
  const referenceProfilesTotal = profileTotals(referenceProfile);
  const actualProfilesTotal = profileTotals(actualProfile);
  const referenceKnown = referenceCut.approval.approved && referenceProfile.blockers.length === 0
    && referenceProfile.purchaseCostCents !== null && referenceSourcesTotal.purchaseCostCents !== null
    && extraBlockers.length === 0;
  const actualKnown = actualCut.approval.approved && actualProfile.blockers.length === 0
    && actualProfile.purchaseCostCents !== null && actualSourcesTotal.purchaseCostCents !== null
    && actualSourcesTotal.offcutBookValueCents !== null && extraBlockers.length === 0;
  const referenceCostCents = referenceKnown
    ? referenceCut.breakdown.costCents + referenceProfile.purchaseCostCents : null;
  const actualCostCents = actualKnown
    ? actualCut.breakdown.costCents + actualProfile.purchaseCostCents : null;
  const blockers = [...referenceCut.blockers, ...actualCut.blockers, ...referenceProfile.blockers, ...actualProfile.blockers, ...extraBlockers]
    .filter((entry, index, list) => list.findIndex((candidate) => candidate.code === entry.code && candidate.detail === entry.detail) === index)
    .sort((a, b) => a.code.localeCompare(b.code) || a.detail.localeCompare(b.detail));
  const referencePurchaseCostCents = referenceSourcesTotal.purchaseCostCents === null || referenceProfilesTotal.purchaseCostCents === null
    ? null : referenceSourcesTotal.purchaseCostCents + referenceProfilesTotal.purchaseCostCents;
  const actualPurchaseCostCents = actualSourcesTotal.purchaseCostCents === null || actualProfilesTotal.purchaseCostCents === null
    ? null : actualSourcesTotal.purchaseCostCents + actualProfilesTotal.purchaseCostCents;
  const referencePurchaseUnits = referenceSourcesTotal.purchaseUnits + referenceProfilesTotal.purchaseUnits;
  const actualPurchaseUnits = actualSourcesTotal.purchaseUnits + actualProfilesTotal.purchaseUnits;
  const referenceMarginBps = nonNegativeInteger(options.marginBps ?? 2500, 'marginBps');
  const netSalePriceCents = blockers.length === 0
    ? salePrice(referenceCostCents, options.pricingMode ?? 'margin', referenceMarginBps, options.manualNetSalePriceCents)
    : null;
  const salesTaxRateBps = nonNegativeInteger(options.salesTaxRateBps ?? 0, 'salesTaxRateBps');
  if (salesTaxRateBps > 10000) throw new HttpError(400, 'salesTaxRateBps must not exceed 10000.');
  const salesTaxCents = netSalePriceCents === null ? null : taxForNet(netSalePriceCents, salesTaxRateBps);
  const laborHours = Number(options.laborHours ?? 0);
  if (!Number.isFinite(laborHours) || laborHours < 0) throw new HttpError(400, 'laborHours must be non-negative.');
  return {
    algorithmVersion: 'workshop-cost-compare.1',
    templateSnapshot: inputs.templateSnapshot ?? null,
    operationalReferences: inputs.operationalReferences ?? {},
    ready: blockers.length === 0,
    reference: {
      costCents: referenceCostCents,
      purchaseUnits: referencePurchaseUnits,
      purchaseCostCents: referencePurchaseCostCents,
      cutPlan: referenceCut.cutPlan,
      profilePlan: referenceProfile,
    },
    actual: {
      costCents: actualCostCents,
      purchaseUnits: actualPurchaseUnits,
      purchaseCostCents: actualPurchaseCostCents,
      offcutBookValueCents: extraBlockers.some((blocker) => blocker.code === 'MISSING_SOURCE_PRICE')
        ? null : actualSourcesTotal.offcutBookValueCents + (actualProfilesTotal.offcutBookValueCents ?? 0),
      cutPlan: actualCut.cutPlan,
      profilePlan: actualProfile,
    },
    newPurchaseSavingsCents: referencePurchaseCostCents === null || actualPurchaseCostCents === null
      ? null : referencePurchaseCostCents - actualPurchaseCostCents,
    netSavingsCents: referenceCostCents === null || actualCostCents === null ? null : referenceCostCents - actualCostCents,
    laborHours,
    breakdown: {
      reference: referenceCut.breakdown,
      actual: actualCut.breakdown,
      finishingQuantity: nonNegativeInteger(options.finishingQuantity ?? 0, 'finishingQuantity'),
      transportSource: options.manualTransportCostCents !== undefined && options.manualTransportCostCents !== null
        && options.manualTransportCostCents !== '' ? 'manual' : 'estimated',
      installEnabled: options.installEnabled === true,
    },
    pricing: {
      pricingMode: options.pricingMode ?? 'margin',
      targetMarginBps: referenceMarginBps,
      referenceSalePriceCents: netSalePriceCents,
      expectedProfitCents: netSalePriceCents === null || actualCostCents === null ? null : netSalePriceCents - actualCostCents,
      salesTaxRateBps,
      salesTaxCents,
      grossTotalCents: salesTaxCents === null ? null : netSalePriceCents + salesTaxCents,
    },
    shortages: [...referenceCut.shortages, ...actualCut.shortages],
    blockers,
  };
}

export default calculateWorkshopCostComparison;
