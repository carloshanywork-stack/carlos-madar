import { db } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import { allowOnlyKeys, HttpError, nonNegativeInteger, optionalText, requireObject } from '../http.js';
import { calculateWorkshopCostComparison } from './cost-comparison.service.js';
import { getWorkshopRecipe } from './job-templates.service.js';

const DIMENSION_SCALES = { mm: 1, cm: 10, m: 1000 };
const PRICING_MODES = new Set(['cost_only', 'markup', 'margin', 'manual']);

function hasRatesTable(database) {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workshop_costing_rates'").get());
}

export function getWorkshopCostingRates(database = db) {
  if (!hasRatesTable(database)) {
    return {
      laborCentsPerHour: 10000,
      machineCentsPerHour: 20000,
      powerCentsPerKwh: 0,
      powerIncludedInMachineRate: true,
      monthlyOverheadCents: 0,
      monthlyCapacityHours: 160,
      defaultTransportCents: 0,
      defaultTaxRateBps: 0,
      updatedAt: null,
    };
  }
  const row = database.prepare('SELECT * FROM workshop_costing_rates WHERE id = 1').get();
  if (!row) {
    return {
      laborCentsPerHour: 10000,
      machineCentsPerHour: 20000,
      powerCentsPerKwh: 0,
      powerIncludedInMachineRate: true,
      monthlyOverheadCents: 0,
      monthlyCapacityHours: 160,
      defaultTransportCents: null,
      defaultTaxRateBps: 0,
      updatedAt: null,
    };
  }
  return {
    laborCentsPerHour: Number(row.labor_cents_per_hour),
    machineCentsPerHour: Number(row.machine_cents_per_hour),
    powerCentsPerKwh: Number(row.power_cents_per_kwh),
    powerIncludedInMachineRate: Number(row.power_included_in_machine_rate) === 1,
    monthlyOverheadCents: Number(row.monthly_overhead_cents),
    monthlyCapacityHours: Number(row.monthly_capacity_hours),
    defaultTransportCents: row.default_transport_cents === null ? null : Number(row.default_transport_cents),
    defaultTaxRateBps: Number(row.default_tax_rate_bps ?? 0),
    updatedAt: row.updated_at,
  };
}

export function updateWorkshopCostingRates(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, [
    'laborCentsPerHour',
    'machineCentsPerHour',
    'powerCentsPerKwh',
    'powerIncludedInMachineRate',
    'monthlyOverheadCents',
    'monthlyCapacityHours',
    'defaultTransportCents',
    'defaultTaxRateBps',
  ]);
  const current = getWorkshopCostingRates(database);
  const laborCentsPerHour = body.laborCentsPerHour === undefined
    ? current.laborCentsPerHour : nonNegativeInteger(body.laborCentsPerHour, 'laborCentsPerHour');
  const machineCentsPerHour = body.machineCentsPerHour === undefined
    ? current.machineCentsPerHour : nonNegativeInteger(body.machineCentsPerHour, 'machineCentsPerHour');
  const powerCentsPerKwh = body.powerCentsPerKwh === undefined
    ? current.powerCentsPerKwh : nonNegativeInteger(body.powerCentsPerKwh, 'powerCentsPerKwh');
  const powerIncludedInMachineRate = body.powerIncludedInMachineRate === undefined
    ? current.powerIncludedInMachineRate : Boolean(body.powerIncludedInMachineRate);
  const monthlyOverheadCents = body.monthlyOverheadCents === undefined
    ? current.monthlyOverheadCents : nonNegativeInteger(body.monthlyOverheadCents, 'monthlyOverheadCents');
  const monthlyCapacityHours = body.monthlyCapacityHours === undefined
    ? current.monthlyCapacityHours : Number(body.monthlyCapacityHours);
  if (!Number.isFinite(monthlyCapacityHours) || monthlyCapacityHours < 0) {
    throw new HttpError(400, 'monthlyCapacityHours must be a non-negative number.');
  }
  const defaultTransportCents = body.defaultTransportCents === undefined
    ? current.defaultTransportCents
    : body.defaultTransportCents === null || body.defaultTransportCents === ''
      ? null
      : nonNegativeInteger(body.defaultTransportCents, 'defaultTransportCents');
  const defaultTaxRateBps = body.defaultTaxRateBps === undefined
    ? current.defaultTaxRateBps : nonNegativeInteger(body.defaultTaxRateBps, 'defaultTaxRateBps');
  if (defaultTaxRateBps > 10000) throw new HttpError(400, 'defaultTaxRateBps must not exceed 10000.');

  database.prepare(`
    INSERT INTO workshop_costing_rates (
      id, labor_cents_per_hour, machine_cents_per_hour, power_cents_per_kwh,
      power_included_in_machine_rate, monthly_overhead_cents, monthly_capacity_hours,
      default_transport_cents, default_tax_rate_bps, updated_by, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET
      labor_cents_per_hour = excluded.labor_cents_per_hour,
      machine_cents_per_hour = excluded.machine_cents_per_hour,
      power_cents_per_kwh = excluded.power_cents_per_kwh,
      power_included_in_machine_rate = excluded.power_included_in_machine_rate,
      monthly_overhead_cents = excluded.monthly_overhead_cents,
      monthly_capacity_hours = excluded.monthly_capacity_hours,
      default_transport_cents = excluded.default_transport_cents,
      default_tax_rate_bps = excluded.default_tax_rate_bps,
      updated_by = excluded.updated_by,
      updated_at = CURRENT_TIMESTAMP
  `).run(
    laborCentsPerHour,
    machineCentsPerHour,
    powerCentsPerKwh,
    powerIncludedInMachineRate ? 1 : 0,
    monthlyOverheadCents,
    monthlyCapacityHours,
    defaultTransportCents,
    defaultTaxRateBps,
    actorId,
  );
  const updated = getWorkshopCostingRates(database);
  recordAudit({
    database,
    actorId,
    action: 'update_workshop_costing_rates',
    entityType: 'workshop_costing_rates',
    entityId: 1,
    oldValues: current,
    newValues: updated,
  });
  return updated;
}

function toMillimeters(rawValue, unit) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return null;
  const scale = DIMENSION_SCALES[unit ?? 'mm'];
  if (!scale) return null;
  const numeric = Number(rawValue);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const mm = Math.round(numeric * scale);
  if (!Number.isSafeInteger(mm) || mm <= 0) return null;
  return mm;
}

function profileFromMaterial(material) {
  const isProfile = String(material.item_kind ?? material.type ?? '').toLowerCase() === 'profile'
    || String(material.family ?? '').toLowerCase() === 'profile';
  if (!isProfile) return null;
  const spec = String(material.specification ?? '');
  const match = /([0-9]+(?:\.[0-9]+)?)\s*[×xX]\s*([0-9]+(?:\.[0-9]+)?)\s*[×xX]\s*([0-9]+(?:\.[0-9]+)?)\s*مم(?:\s*[؛;]\s*طول العود\s*([0-9]+(?:\.[0-9]+)?)\s*مم)?/u.exec(spec);
  if (!match) return null;
  let dims = {};
  try { dims = JSON.parse(material.dimensions_json || '{}'); } catch { dims = {}; }
  const lengthMm = material.height_mm ?? dims.heightMm ?? (match[4] ? Number(match[4]) : null);
  if (!lengthMm) return null;
  return {
    sectionWidthMm: Number(match[1]),
    sectionHeightMm: Number(match[2]),
    thicknessMicrons: Math.round(Number(match[3]) * 1000),
    lengthMm: Number(lengthMm),
  };
}

function materialDimensions(material) {
  let dims = {};
  try { dims = JSON.parse(material.dimensions_json || '{}'); } catch { dims = {}; }
  const widthMm = material.width_mm ?? dims.widthMm ?? null;
  const heightMm = material.height_mm ?? dims.heightMm ?? null;
  const thicknessMicrons = material.thickness_microns ?? dims.thicknessMicrons
    ?? (material.thickness_mm != null ? Math.round(Number(material.thickness_mm) * 1000) : null);
  return { widthMm: widthMm ? Number(widthMm) : null, heightMm: heightMm ? Number(heightMm) : null, thicknessMicrons };
}

function readConsumerReferences(material, database, referencesByMaterial) {
  if (!material) return [];
  if (referencesByMaterial) return referencesByMaterial.get(Number(material.id)) ?? [];
  const hasCatalogRef = Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'material_catalog_reference_prices'").get());
  if (hasCatalogRef && material.catalog_id) {
    return database.prepare(`
      SELECT grade_label, list_key, effective_date, price_cents, price_unit
      FROM material_catalog_reference_prices
      WHERE catalog_id = ?
      ORDER BY effective_date DESC, id DESC
    `).all(material.catalog_id);
  }
  const hasLegacyRef = Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'material_reference_prices'").get());
  if (hasLegacyRef) {
    return database.prepare(`
      SELECT list_key, effective_date, grade_1_price_cents, grade_2_price_cents, grade_3_price_cents, price_unit
      FROM material_reference_prices
      WHERE material_id = ?
      ORDER BY effective_date DESC, id DESC
    `).all(material.id);
  }
  return [];
}

function resolveMaterialCost(material, manualUnitCostCents = null) {
  if (manualUnitCostCents !== undefined && manualUnitCostCents !== null && manualUnitCostCents !== '') {
    return {
      unitCostCents: nonNegativeInteger(manualUnitCostCents, 'manualUnitCostCents'),
      priceSource: 'manual_override',
    };
  }
  if (!material) return { unitCostCents: null, priceSource: 'missing' };
  const weighted = Number(material.weighted_average_cost_cents ?? 0);
  if (Number.isSafeInteger(weighted) && weighted > 0) {
    return { unitCostCents: weighted, priceSource: 'weighted_average' };
  }
  const unitCost = Number(material.unit_cost_cents ?? 0);
  if (Number.isSafeInteger(unitCost) && unitCost > 0) {
    return { unitCostCents: unitCost, priceSource: 'unit_cost' };
  }
  return { unitCostCents: null, priceSource: 'missing' };
}

function salePriceForMode(referenceCostCents, pricingMode, targetMargin, manualNetSalePriceCents, blockers = null) {
  if (pricingMode === 'manual') {
    if (manualNetSalePriceCents === undefined || manualNetSalePriceCents === null || manualNetSalePriceCents === '') {
      if (blockers) blockers.push({ code: 'MISSING_MANUAL_SALE_PRICE', detail: 'manualSalePrice', fieldId: 'calc-manual-price' });
      return null;
    }
    return nonNegativeInteger(manualNetSalePriceCents, 'manualNetSalePriceCents');
  }
  if (referenceCostCents === null) return null;
  if (pricingMode === 'cost_only') return referenceCostCents;
  const rate = Number(targetMargin ?? 0);
  if (!Number.isFinite(rate) || rate < 0) throw new HttpError(400, 'targetMargin must be non-negative.');
  if (pricingMode === 'markup') {
    return Math.round(referenceCostCents * (1 + rate));
  }
  if (rate >= 1) throw new HttpError(400, 'هامش الربح من البيع يجب أن يكون أقل من 100%.');
  return Math.round(referenceCostCents / (1 - rate));
}

function taxForNet(netCents, rateBps) {
  return Math.floor((netCents * rateBps + 5000) / 10000);
}

export function calculatePieceCostEstimate(input = {}, options = {}) {
  const database = options.database ?? db;
  const body = requireObject(input, 'calculator');
  const rates = options.ratesOverride ?? getWorkshopCostingRates(database);
  const inventoryMode = options.inventoryMode ?? 'tracked';
  if (!['tracked', 'catalog_only'].includes(inventoryMode)) {
    throw new HttpError(400, 'inventoryMode must be tracked or catalog_only.');
  }

  let recipeSnapshot = null;
  let merged = { ...body };
  if (body.recipeCode) {
    const recipe = options.recipe ?? getWorkshopRecipe(body.recipeCode, body.recipeVersion ?? null, database);
    recipeSnapshot = { code: recipe.code, version: recipe.version, label: recipe.label };
    const rp = recipe.payload ?? {};
    merged = {
      ...rp,
      ...body,
      cutComponents: body.cutComponents ?? rp.cutComponents ?? [],
      consumables: body.consumables ?? rp.consumables ?? [],
      operations: body.operations ?? rp.operations ?? [],
      finishing: body.finishing ?? rp.finishing ?? null,
      transport: body.transport ?? rp.transport ?? null,
      installation: body.installation ?? rp.installation ?? null,
    };
  }

  const productCount = Number(merged.productCount ?? 1);
  if (!Number.isSafeInteger(productCount) || productCount < 1) {
    throw new HttpError(400, 'عدد المنتجات يجب أن يكون رقمًا صحيحًا أكبر من أو يساوي 1.');
  }

  const pricingMode = options.pricingMode ?? merged.pricingMode ?? 'markup';
  if (!PRICING_MODES.has(pricingMode)) {
    throw new HttpError(400, `Unsupported pricingMode: ${pricingMode}.`);
  }
  const targetMargin = Number(options.targetMargin ?? merged.targetMargin ?? 0.25);
  const salesTaxRateBps = nonNegativeInteger(
    options.salesTaxRateBps ?? merged.salesTaxRateBps ?? rates.defaultTaxRateBps ?? 0,
    'salesTaxRateBps',
  );
  if (salesTaxRateBps > 10000) throw new HttpError(400, 'salesTaxRateBps must not exceed 10000.');

  const kerfMm = merged.kerfMm === undefined || merged.kerfMm === '' ? 3 : Number(merged.kerfMm);
  if (!Number.isFinite(kerfMm) || kerfMm < 0) throw new HttpError(400, 'kerfMm must be non-negative.');
  // The new piece calculator does not expose the old grain/rotation control.
  // It allows rectangular parts to rotate automatically; legacy estimates keep
  // the explicitly saved setting for reproducibility.
  const rotationAllowed = inventoryMode === 'catalog_only' ? true : Boolean(merged.rotationAllowed);

  const blockers = [];
  const warnings = [];
  const lineSources = { materials: [], consumables: [], operations: [] };

  const cutComponents = Array.isArray(merged.cutComponents) ? merged.cutComponents : [];
  const catalogMaterials = new Map();
  const itemLines = [];
  const profileLines = [];

  for (let idx = 0; idx < cutComponents.length; idx += 1) {
    const comp = requireObject(cutComponents[idx], `cutComponents[${idx}]`);
    const code = String(comp.materialCode ?? '').trim();
    const rawName = String(comp.name ?? '').trim();
    const hasAnyInput = Boolean(code || rawName
      || (comp.width !== undefined && comp.width !== null && comp.width !== '')
      || (comp.widthMm !== undefined && comp.widthMm !== null && comp.widthMm !== '')
      || (comp.height !== undefined && comp.height !== null && comp.height !== '')
      || (comp.heightMm !== undefined && comp.heightMm !== null && comp.heightMm !== '')
      || (comp.length !== undefined && comp.length !== null && comp.length !== '')
      || (comp.lengthMm !== undefined && comp.lengthMm !== null && comp.lengthMm !== '')
      || (comp.manualUnitCostCents !== undefined && comp.manualUnitCostCents !== null && comp.manualUnitCostCents !== ''));
    if (!hasAnyInput) continue;

    if (!code) {
      blockers.push({
        code: 'INCOMPLETE_CUT_COMPONENT',
        detail: `مكون القص #${idx + 1}${rawName ? ` (${rawName})` : ''}`,
        rowIndex: idx,
        fieldId: `calc-cut-material-${idx}`,
      });
      lineSources.materials.push({ name: rawName || `مكون #${idx + 1}`, materialCode: null, priceSource: 'missing', incomplete: true });
      continue;
    }

    const mat = options.materialsByCode ? options.materialsByCode.get(code) : database.prepare(`
      SELECT m.*, COALESCE(m.reserved_stock, 0) AS reserved_stock
      FROM materials m
      WHERE m.code = ? AND m.active = 1 AND m.deleted_at IS NULL
    `).get(code);
    if (!mat) {
      blockers.push({ code: 'MATERIAL_NOT_FOUND', detail: code, rowIndex: idx, fieldId: `calc-cut-material-${idx}` });
      lineSources.materials.push({ name: rawName || code, materialCode: code, priceSource: 'missing', incomplete: true });
      continue;
    }

    const unit = comp.dimensionUnit ?? 'mm';
    const qtyPerProduct = comp.quantityPerProduct !== undefined && comp.quantityPerProduct !== ''
      ? Number(comp.quantityPerProduct)
      : null;
    const explicitTotalQty = comp.totalQuantity !== undefined && comp.totalQuantity !== ''
      ? Number(comp.totalQuantity)
      : null;
    const totalQuantity = explicitTotalQty !== null
      ? nonNegativeInteger(explicitTotalQty, `cutComponents[${idx}].totalQuantity`)
      : nonNegativeInteger((qtyPerProduct ?? 1) * productCount, `cutComponents[${idx}].quantityPerProduct`);
    if (totalQuantity < 1) {
      blockers.push({ code: 'INCOMPLETE_CUT_COMPONENT', detail: `الكمية في مكون #${idx + 1}`, rowIndex: idx, fieldId: `calc-cut-qty-${idx}` });
      continue;
    }

    const availableStock = Math.max(0, Number(mat.stock ?? 0) - Number(mat.reserved_stock ?? 0));
    const zeroStock = availableStock <= 0;
    const stockMetadata = inventoryMode === 'tracked' ? { availableStock, zeroStock } : {};
    const { unitCostCents, priceSource } = resolveMaterialCost(mat, comp.manualUnitCostCents);
    const consumerReferences = readConsumerReferences(mat, database, options.referencesByMaterial);

    if (priceSource === 'missing') {
      blockers.push({ code: 'MISSING_MATERIAL_PRICE', detail: `${mat.name} (${code})`, rowIndex: idx, fieldId: `calc-cut-cost-${idx}` });
    }
    if (inventoryMode === 'tracked' && zeroStock) {
      warnings.push({ code: 'ZERO_STOCK_EXPECTED_PURCHASE', detail: code, label: mat.name });
    }

    const profile = profileFromMaterial(mat);
    const dims = materialDimensions(mat);
    if (!catalogMaterials.has(code)) {
      catalogMaterials.set(code, {
        code: mat.code,
        name: mat.name,
        family: mat.family ?? null,
        materialType: mat.type ?? null,
        color: mat.color ?? null,
        finish: mat.finish ?? null,
        thicknessMicrons: dims.thicknessMicrons,
        dimensions: dims.widthMm && dims.heightMm ? { widthMm: dims.widthMm, heightMm: dims.heightMm } : undefined,
        ...(profile ? { profile } : {}),
        weightedAverageCostCents: unitCostCents,
        ...(inventoryMode === 'tracked' ? { stock: availableStock } : {}),
      });
    }

    const compName = optionalText(comp.name, `cutComponents[${idx}].name`, { maxLength: 200 }) || mat.name;
    if (profile) {
      const lengthMm = toMillimeters(comp.length ?? comp.lengthMm ?? comp.width ?? comp.widthMm, unit);
      if (!lengthMm) {
        blockers.push({
          code: 'INCOMPLETE_CUT_COMPONENT',
          detail: `طول القطعة في مكون #${idx + 1} (${compName})`,
          rowIndex: idx,
          fieldId: `calc-cut-length-${idx}`,
        });
        lineSources.materials.push({
          name: compName, materialCode: code, kind: 'profile', unit: mat.unit,
          unitCostCents, priceSource, ...stockMetadata, consumerReferences, incomplete: true,
        });
        continue;
      }
      profileLines.push({
        code,
        name: compName,
        lengthMm,
        quantity: totalQuantity,
        color: mat.color ?? undefined,
      });
      lineSources.materials.push({
        name: compName,
        materialCode: code,
        kind: 'profile',
        unit: mat.unit,
        quantityPerProduct: qtyPerProduct ?? Math.round((totalQuantity / productCount) * 1000) / 1000,
        totalCutParts: totalQuantity,
        lengthMm,
        unitCostCents,
        priceSource,
        ...stockMetadata,
        consumerReferences,
      });
    } else {
      const widthMm = toMillimeters(comp.width ?? comp.widthMm, unit);
      const heightMm = toMillimeters(comp.height ?? comp.heightMm, unit);
      if (!widthMm || !heightMm) {
        blockers.push({
          code: 'INCOMPLETE_CUT_COMPONENT',
          detail: `مقاس العرض والطول في مكون #${idx + 1} (${compName})`,
          rowIndex: idx,
          fieldId: `calc-cut-width-${idx}`,
        });
        lineSources.materials.push({
          name: compName, materialCode: code, kind: 'sheet', unit: mat.unit,
          unitCostCents, priceSource, ...stockMetadata, consumerReferences, incomplete: true,
        });
        continue;
      }
      const fixedByMaterial = inventoryMode === 'tracked' && mat.face_orientation === 'fixed';
      const faceOrientation = inventoryMode === 'catalog_only'
        ? 'none'
        : fixedByMaterial ? 'fixed' : (comp.faceOrientation === 'fixed' ? 'fixed' : 'none');
      itemLines.push({
        quantity: totalQuantity,
        part: {
          code,
          name: compName,
          widthMm,
          heightMm,
          rotationAllowed: !fixedByMaterial && faceOrientation !== 'fixed' && rotationAllowed,
          faceOrientation,
        },
      });
      lineSources.materials.push({
        name: compName,
        materialCode: code,
        kind: 'sheet',
        unit: mat.unit,
        sheetDimensions: dims.widthMm && dims.heightMm ? { widthMm: dims.widthMm, heightMm: dims.heightMm } : null,
        quantityPerProduct: qtyPerProduct ?? Math.round((totalQuantity / productCount) * 1000) / 1000,
        totalCutParts: totalQuantity,
        widthMm,
        heightMm,
        unitCostCents,
        priceSource,
        ...stockMetadata,
        consumerReferences,
      });
    }
  }

  // Selected offcuts — validate availability, valuation, customer ownership, and reservations against live DB
  const selectedOffcutIds = inventoryMode === 'tracked' && Array.isArray(merged.selectedOffcutIds)
    ? merged.selectedOffcutIds : [];
  const offcutSources = [];
  const offcutProfiles = [];
  const clientId = options.clientId ? Number(options.clientId) : null;
  for (const rawId of selectedOffcutIds) {
    const offcutId = Number(rawId);
    if (!Number.isSafeInteger(offcutId) || offcutId <= 0) continue;
    const offcut = database.prepare(`
      SELECT o.*, m.code AS material_code, m.color AS material_color,
        COALESCE((SELECT SUM(r.reserved_quantity) FROM inventory_reservations r
          WHERE r.offcut_id = o.id AND r.status = 'active'), 0) AS reserved_quantity
      FROM secondary_warehouse_offcuts o
      LEFT JOIN materials m ON m.id = o.material_id
      WHERE o.id = ?
    `).get(offcutId);
    const ownerMatches = offcut?.is_customer_owned !== 1
      || (clientId && Number(offcut.client_id ?? 0) === clientId);
    const availableQty = offcut
      ? Math.max(0, Number(offcut.quantity ?? 0) - Number(offcut.reserved_quantity ?? 0))
      : 0;
    if (!offcut || !offcut.material_code || offcut.status !== 'available' || offcut.is_scrap === 1
      || offcut.material_kind === 'unknown' || offcut.valuation_status !== 'documented'
      || !ownerMatches || availableQty <= 0) {
      blockers.push({
        code: offcut?.valuation_status === 'review_required' ? 'MISSING_SOURCE_PRICE' : 'OFFCUT_UNAVAILABLE',
        detail: String(offcutId),
        fieldId: 'calc-offcuts',
      });
      continue;
    }
    if (offcut.material_kind === 'profile') {
      offcutProfiles.push({
        code: offcut.material_code,
        sourceType: 'remnant',
        sourceId: offcutId,
        lengthMm: Number(offcut.length_mm),
        availableQuantity: availableQty,
        unitValueCents: offcut.unit_cost_cents,
        valuationStatus: offcut.valuation_status,
        _liveStatus: 'available',
        profile: {
          sectionWidthMm: Number(offcut.section_width_mm),
          sectionHeightMm: Number(offcut.section_height_mm),
        },
        color: offcut.color ?? offcut.material_color ?? undefined,
      });
    } else {
      offcutSources.push({
        code: offcut.material_code,
        kind: 'remnant',
        sourceId: offcutId,
        dimensions: { widthMm: Number(offcut.width_mm), heightMm: Number(offcut.length_mm) },
        availableQuantity: availableQty,
        unitValueCents: offcut.unit_cost_cents,
        valuationStatus: offcut.valuation_status,
        _liveStatus: 'available',
      });
    }
  }

  // Consumables / accessories (screws, glue, edge banding, etc.)
  const consumables = Array.isArray(merged.consumables) ? merged.consumables : [];
  const extraCosts = [];
  let consumablesCostCents = 0;

  for (let idx = 0; idx < consumables.length; idx += 1) {
    const item = requireObject(consumables[idx], `consumables[${idx}]`);
    const name = optionalText(item.name, `consumables[${idx}].name`, { maxLength: 200 });
    const matCode = String(item.materialCode ?? '').trim();
    const hasManualPrice = item.manualUnitCostCents !== undefined && item.manualUnitCostCents !== null && item.manualUnitCostCents !== '';
    if (!name && !matCode && !hasManualPrice) continue;

    const mat = !matCode ? null : options.materialsByCode
      ? options.materialsByCode.get(matCode)
      : database.prepare('SELECT *, COALESCE(reserved_stock, 0) AS reserved_stock FROM materials WHERE code = ? AND active = 1 AND deleted_at IS NULL').get(matCode);
    if (matCode && !mat) {
      blockers.push({ code: 'MATERIAL_NOT_FOUND', detail: matCode });
      continue;
    }

    const pricingBasis = item.pricingBasis ?? 'per_product';
    if (!['per_product', 'per_batch', 'material_unit'].includes(pricingBasis)) {
      throw new HttpError(400, `consumables[${idx}].pricingBasis is invalid.`);
    }
    const baseQty = Number(item.quantity ?? 1);
    if (!Number.isFinite(baseQty) || baseQty < 0) {
      throw new HttpError(400, `consumables[${idx}].quantity must be non-negative.`);
    }
    const wastePercent = Number(item.manualWastePercent ?? 0);
    if (!Number.isFinite(wastePercent) || wastePercent < 0 || wastePercent > 100) {
      throw new HttpError(400, `consumables[${idx}].manualWastePercent must be between 0 and 100.`);
    }
    const rawTotalQty = pricingBasis === 'per_product' ? baseQty * productCount : baseQty;
    const effectiveQty = Math.round(rawTotalQty * (1 + wastePercent / 100) * 1000) / 1000;

    const { unitCostCents, priceSource } = resolveMaterialCost(mat, item.manualUnitCostCents);
    if (priceSource === 'missing') {
      blockers.push({ code: 'MISSING_CONSUMABLE_PRICE', detail: matCode || name || `consumable-${idx + 1}` });
    }
    const availableStock = mat ? Math.max(0, Number(mat.stock ?? 0) - Number(mat.reserved_stock ?? 0)) : null;
    const zeroStock = mat ? availableStock <= 0 : false;
    const stockMetadata = inventoryMode === 'tracked' ? { availableStock, zeroStock } : {};
    if (inventoryMode === 'tracked' && zeroStock) {
      warnings.push({ code: 'ZERO_STOCK_EXPECTED_PURCHASE', detail: mat.code, label: mat.name });
    }

    const lineCostCents = unitCostCents === null ? null : Math.round(effectiveQty * unitCostCents);
    if (lineCostCents !== null) {
      consumablesCostCents += lineCostCents;
      extraCosts.push({
        code: `consumable-${idx + 1}`,
        kind: 'consumable',
        scope: 'perOrder',
        amountCents: lineCostCents,
        name: name || mat?.name || `مستلزم ${idx + 1}`,
        unit: item.unit || mat?.unit || 'قطعة',
      });
    }

    lineSources.consumables.push({
      name: name || mat?.name || `مستلزم ${idx + 1}`,
      materialCode: mat?.code ?? null,
      pricingBasis,
      quantity: baseQty,
      effectiveQuantity: effectiveQty,
      manualWastePercent: wastePercent,
      unit: item.unit || mat?.unit || 'قطعة',
      unitCostCents,
      costCents: lineCostCents,
      priceSource,
      ...stockMetadata,
      consumerReferences: readConsumerReferences(mat, database, options.referencesByMaterial),
    });
  }

  // Operations (CNC, assembly, painting, etc.)
  const operations = Array.isArray(merged.operations) ? merged.operations : [];
  let totalMachineMinutes = 0;
  let totalOperationLaborHours = 0;
  let machineTimeCostCents = 0;
  let machineOperationCostCents = 0;
  let powerCostCents = 0;

  for (let idx = 0; idx < operations.length; idx += 1) {
    const op = requireObject(operations[idx], `operations[${idx}]`);
    const label = optionalText(op.label, `operations[${idx}].label`, { maxLength: 120 }) || `تشغيل ${idx + 1}`;
    const code = optionalText(op.code, `operations[${idx}].code`, { maxLength: 64 }) || `op-${idx + 1}`;
    const mode = op.mode ?? 'time';
    if (!['time', 'operation'].includes(mode)) throw new HttpError(400, `operations[${idx}].mode is invalid.`);

    const minutes = Math.max(0, Number(op.minutes ?? 0) || 0);
    const opLaborHours = Math.max(0, Number(op.laborHours ?? 0) || 0);
    const kw = Math.max(0, Number(op.kw ?? 0) || 0);

    totalMachineMinutes += minutes;
    totalOperationLaborHours += opLaborHours;

    let opCostCents = 0;
    let opPowerCents = 0;
    let priceSource = 'approved_rate';

    if (mode === 'time') {
      const rateCentsPerHour = op.rateCentsPerHour !== undefined && op.rateCentsPerHour !== null && op.rateCentsPerHour !== ''
        ? nonNegativeInteger(op.rateCentsPerHour, `operations[${idx}].rateCentsPerHour`)
        : rates.machineCentsPerHour;
      if (op.rateCentsPerHour !== undefined && op.rateCentsPerHour !== null && op.rateCentsPerHour !== '') {
        priceSource = 'manual_override';
      }
      if (minutes > 0 && rateCentsPerHour === null) {
        blockers.push({ code: 'MISSING_MACHINE_RATE', detail: code });
      } else {
        opCostCents = Math.round((rateCentsPerHour * minutes) / 60);
        machineTimeCostCents += opCostCents;
      }
      if (!rates.powerIncludedInMachineRate && minutes > 0 && kw > 0 && rates.powerCentsPerKwh > 0) {
        opPowerCents = Math.round((rates.powerCentsPerKwh * kw * minutes) / 60);
        powerCostCents += opPowerCents;
      }
    } else {
      if (op.operationCostCents === undefined || op.operationCostCents === null || op.operationCostCents === '') {
        blockers.push({ code: 'MISSING_MACHINE_OPERATION_RATE', detail: code });
      } else {
        opCostCents = nonNegativeInteger(op.operationCostCents, `operations[${idx}].operationCostCents`);
        machineOperationCostCents += opCostCents;
        priceSource = 'manual_override';
      }
    }

    if (opCostCents > 0) {
      extraCosts.push({ code: `op-${code}`, kind: 'service', scope: 'perOrder', amountCents: opCostCents, name: label });
    }
    if (opPowerCents > 0) {
      extraCosts.push({ code: `power-${code}`, kind: 'service', scope: 'perOrder', amountCents: opPowerCents, name: `كهرباء ${label}` });
    }

    lineSources.operations.push({
      code,
      label,
      mode,
      minutes,
      laborHours: opLaborHours,
      kw,
      costCents: opCostCents,
      powerCents: opPowerCents,
      powerSource: rates.powerIncludedInMachineRate ? 'included_in_machine_rate' : 'kwh_rate',
      priceSource,
    });
  }

  // Direct Labor
  const extraLaborHours = Math.max(0, Number(merged.laborHours ?? 0) || 0);
  const totalLaborHours = Math.round((totalOperationLaborHours + extraLaborHours) * 1000) / 1000;
  let laborCostCents = 0;
  if (totalLaborHours > 0) {
    if (rates.laborCentsPerHour === null || rates.laborCentsPerHour === undefined) {
      blockers.push({ code: 'MISSING_LABOR_RATE', detail: 'labor' });
    } else {
      laborCostCents = Math.round(totalLaborHours * rates.laborCentsPerHour);
      extraCosts.push({ code: 'direct-labor', kind: 'service', scope: 'perOrder', amountCents: laborCostCents, name: 'عمالة مباشرة' });
    }
  }

  // Shared Monthly Overhead
  let overheadCostCents = 0;
  if (totalMachineMinutes > 0 && rates.monthlyOverheadCents > 0) {
    if (!Number.isFinite(rates.monthlyCapacityHours) || rates.monthlyCapacityHours <= 0) {
      blockers.push({ code: 'INVALID_CAPACITY', detail: 'monthlyCapacityHours' });
    } else {
      const capacityMinutes = rates.monthlyCapacityHours * 60;
      overheadCostCents = Math.round((rates.monthlyOverheadCents * totalMachineMinutes) / capacityMinutes);
      if (overheadCostCents > 0) {
        extraCosts.push({ code: 'monthly-overhead', kind: 'service', scope: 'perOrder', amountCents: overheadCostCents, name: 'مصاريف شهرية مشتركة' });
      }
    }
  }

  // Finishing
  const finishing = merged.finishing && typeof merged.finishing === 'object' ? merged.finishing : null;
  const finishingQty = finishing && finishing.quantity !== undefined && finishing.quantity !== null && finishing.quantity !== ''
    ? Number(finishing.quantity) : 0;
  if (!Number.isFinite(finishingQty) || finishingQty < 0) {
    throw new HttpError(400, 'finishing.quantity must be a non-negative number.');
  }
  let finishingCostCents = 0;
  if (finishingQty > 0) {
    if (finishing.unitCostCents === undefined || finishing.unitCostCents === null || finishing.unitCostCents === '') {
      blockers.push({ code: 'MISSING_FINISHING_RATE', detail: finishing.type || 'التشطيب', fieldId: 'calc-finishing-cost' });
    } else {
      finishingCostCents = Math.round(finishingQty * nonNegativeInteger(finishing.unitCostCents, 'finishing.unitCostCents'));
      extraCosts.push({
        code: 'finishing',
        kind: 'service',
        scope: 'perOrder',
        amountCents: finishingCostCents,
        name: finishing.type || 'تشطيب',
        unit: finishing.unit || 'm2',
      });
    }
  }

  // Transport (batch-level): 'none' | 'suggested' | 'manual'
  const transport = merged.transport && typeof merged.transport === 'object' ? merged.transport : {};
  const transportMode = transport.mode
    ?? (transport.manualCostCents !== undefined && transport.manualCostCents !== null && transport.manualCostCents !== ''
      ? 'manual'
      : rates.defaultTransportCents !== null && rates.defaultTransportCents !== undefined
        ? 'suggested'
        : 'none');
  if (!['none', 'suggested', 'manual'].includes(transportMode)) {
    throw new HttpError(400, `Unsupported transport mode: ${transportMode}.`);
  }
  let transportCostCents = 0;
  let transportSource = transportMode;
  if (transportMode === 'none') {
    transportCostCents = 0;
    transportSource = 'none';
  } else if (transportMode === 'manual') {
    if (transport.manualCostCents === undefined || transport.manualCostCents === null || transport.manualCostCents === '') {
      blockers.push({ code: 'MISSING_TRANSPORT_RATE', detail: 'النقل اليدوي', fieldId: 'calc-transport-manual' });
    } else {
      transportCostCents = nonNegativeInteger(transport.manualCostCents, 'transport.manualCostCents');
      transportSource = 'manual_override';
    }
  } else if (rates.defaultTransportCents === null || rates.defaultTransportCents === undefined) {
    blockers.push({ code: 'MISSING_TRANSPORT_RATE', detail: 'النقل المعتمد غير محدد في الإعدادات', fieldId: 'calc-transport-mode' });
  } else {
    transportCostCents = rates.defaultTransportCents;
    transportSource = 'approved_rate';
  }

  // Installation (optional, batch-level)
  const installation = merged.installation && typeof merged.installation === 'object' ? merged.installation : { enabled: false };
  let installCostCents = 0;
  if (installation.enabled === true) {
    if (installation.costCents === undefined || installation.costCents === null || installation.costCents === '') {
      blockers.push({ code: 'MISSING_INSTALL_RATE', detail: 'التركيب', fieldId: 'calc-install-cost' });
    } else {
      installCostCents = nonNegativeInteger(installation.costCents, 'installation.costCents');
    }
  }

  // Build cutPlan & run calculateWorkshopCostComparison when there are cut components,
  // or compute directly when there are only consumables/operations.
  const hasCutComponents = itemLines.length > 0 || profileLines.length > 0;
  let comparison = null;
  let referenceMaterialCostCents = 0;
  let actualMaterialCostCents = 0;
  let cutPlanPayload = null;

  if (hasCutComponents) {
    cutPlanPayload = {
      catalogSnapshot: {
        cutting: { kerfMm, minRemnantWidthMm: 100, minRemnantLengthMm: 100 },
        materials: [...catalogMaterials.values()],
      },
      rateSnapshot: {
        laborCentsPerHour: rates.laborCentsPerHour,
        equipmentCentsPerHour: rates.machineCentsPerHour,
        powerCentsPerKwh: rates.powerIncludedInMachineRate ? 0 : rates.powerCentsPerKwh,
        overheadCentsPerMonth: rates.monthlyOverheadCents,
        capacityMinutesPerMonth: Math.round(rates.monthlyCapacityHours * 60),
      },
      taxPolicySnapshot: { marginBps: 0, salesTaxRateBps: 0 },
      stockSnapshot: {
        sources: offcutSources,
        profiles: offcutProfiles,
      },
      itemLines,
      profileLines,
      plannedOperations: [],
      extraCosts,
      comparison: {
        finishingQuantity: 0,
        laborHours: totalLaborHours,
        machineMinutes: totalMachineMinutes,
        machinePricingMode: 'time',
        manualTransportCostCents: transportCostCents,
        installEnabled: installation.enabled === true,
        ...(installation.enabled === true ? { installCostCents } : {}),
        pricingMode,
        marginBps: Math.round(targetMargin * 10000),
        salesTaxRateBps,
        profileKerfMm: kerfMm,
        ...(options.manualNetSalePriceCents !== undefined ? { manualNetSalePriceCents: options.manualNetSalePriceCents } : {}),
      },
    };
    comparison = calculateWorkshopCostComparison(cutPlanPayload);
    for (const b of comparison.blockers ?? []) {
      if (!blockers.some((existing) => existing.code === b.code && existing.detail === b.detail)) {
        blockers.push(b);
      }
    }
    const refMatBreakdown = comparison.breakdown.reference ?? {};
    const actMatBreakdown = comparison.breakdown.actual ?? {};
    referenceMaterialCostCents = comparison.reference.costCents === null ? null
      : Number(refMatBreakdown.materialNetCents ?? 0) + Number(refMatBreakdown.shortagesCents ?? 0)
        + Number(refMatBreakdown.purchaseTaxCents ?? 0) + Number(comparison.reference.profilePlan?.purchaseCostCents ?? 0);
    actualMaterialCostCents = comparison.actual.costCents === null ? null
      : Number(actMatBreakdown.materialNetCents ?? 0) + Number(actMatBreakdown.shortagesCents ?? 0)
        + Number(actMatBreakdown.purchaseTaxCents ?? 0) + Number(comparison.actual.profilePlan?.purchaseCostCents ?? 0);
  }

  const nonMaterialBatchCostCents = consumablesCostCents + machineTimeCostCents + machineOperationCostCents
    + powerCostCents + laborCostCents + overheadCostCents + finishingCostCents + transportCostCents + installCostCents;

  const netSalePriceCentsFromManual = salePriceForMode(
    referenceMaterialCostCents !== null && blockers.length === 0 ? referenceMaterialCostCents + nonMaterialBatchCostCents : null,
    pricingMode,
    targetMargin,
    options.manualNetSalePriceCents ?? merged.manualNetSalePriceCents,
    blockers,
  );
  const ready = blockers.length === 0;
  const referenceTotalCostCents = !ready || referenceMaterialCostCents === null
    ? null
    : referenceMaterialCostCents + nonMaterialBatchCostCents;
  const actualTotalCostCents = !ready || actualMaterialCostCents === null
    ? null
    : actualMaterialCostCents + nonMaterialBatchCostCents;
  const offcutSavingsCents = referenceTotalCostCents !== null && actualTotalCostCents !== null
    ? referenceTotalCostCents - actualTotalCostCents
    : 0;

  const netSalePriceCents = !ready ? null : netSalePriceCentsFromManual;
  const salesTaxCents = netSalePriceCents === null ? null : taxForNet(netSalePriceCents, salesTaxRateBps);
  const grossTotalCents = salesTaxCents === null ? null : netSalePriceCents + salesTaxCents;
  const expectedProfitCents = netSalePriceCents === null || actualTotalCostCents === null
    ? null
    : netSalePriceCents - actualTotalCostCents;

  const marginPercent = netSalePriceCents > 0 && expectedProfitCents !== null
    ? Math.round((expectedProfitCents / netSalePriceCents) * 1000) / 10
    : 0;
  const markupPercent = actualTotalCostCents > 0 && expectedProfitCents !== null
    ? Math.round((expectedProfitCents / actualTotalCostCents) * 1000) / 10
    : 0;

  return {
    productType: 'piece_calculator',
    inventoryMode,
    ready,
    productCount,
    recipe: recipeSnapshot,
    pricingMode,
    targetMargin,
    materialCostCents: actualMaterialCostCents,
    referenceMaterialCostCents,
    consumablesCostCents,
    machineCostCents: machineTimeCostCents + machineOperationCostCents + powerCostCents,
    powerCostCents,
    powerIncludedInMachineRate: rates.powerIncludedInMachineRate,
    laborCostCents,
    laborHours: totalLaborHours,
    overheadCostCents,
    finishingCostCents,
    finishingType: finishing?.type || 'تشطيب',
    finishingUnit: finishing?.unit || 'm2',
    finishingQuantity: finishingQty,
    transportMode,
    transportCostCents,
    transportSource,
    installCostCents,
    outsourcedCostCents: consumablesCostCents,
    referenceTotalCostCents,
    actualTotalCostCents,
    totalCostCents: actualTotalCostCents,
    offcutSavingsCents,
    netSalePriceCents,
    salesTaxRateBps,
    salesTaxCents,
    grossTotalCents,
    expectedProfitCents,
    marginPercent,
    markupPercent,
    needsApproval: netSalePriceCents !== null && expectedProfitCents !== null
      ? (netSalePriceCents > 0 ? (expectedProfitCents / netSalePriceCents) < 0.20 : false)
      : false,
    perProduct: {
      productCount,
      referenceUnitCostCents: referenceTotalCostCents === null ? null : Math.round(referenceTotalCostCents / productCount),
      actualUnitCostCents: actualTotalCostCents === null ? null : Math.round(actualTotalCostCents / productCount),
      netUnitSalePriceCents: netSalePriceCents === null ? null : Math.round(netSalePriceCents / productCount),
      grossUnitSalePriceCents: grossTotalCents === null ? null : Math.round(grossTotalCents / productCount),
      expectedUnitProfitCents: expectedProfitCents === null ? null : Math.round(expectedProfitCents / productCount),
    },
    lineSources,
    ratesSnapshot: { ...rates },
    blockers,
    warnings,
    comparison,
    cutPlan: cutPlanPayload,
    breakdown: {
      materials: [
        ...lineSources.materials.map((m) => ({
          name: m.name,
          materialCode: m.materialCode,
          quantity: m.totalCutParts,
          unit: m.unit,
          costCents: m.unitCostCents,
          priceSource: m.priceSource,
        })),
        ...lineSources.consumables.map((c) => ({
          name: c.name,
          materialCode: c.materialCode,
          quantity: c.effectiveQuantity,
          unit: c.unit,
          costCents: c.costCents,
          priceSource: c.priceSource,
        })),
      ],
      laborHours: totalLaborHours,
      machineMinutes: totalMachineMinutes,
      finishingCostCents,
      comparison,
    },
  };
}
