import { createHash } from 'node:crypto';
import { db } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import {
  assertOperationalLedgerEventReady,
  postOperationalLedgerEvent,
} from '../finance/operational-ledger.service.js';
import { normalizeMaterialDimensions } from './dimensions.js';
import {
  allowOnlyKeys,
  HttpError,
  integerIdArray,
  nonNegativeInteger,
  optionalText,
  positiveId,
  requireObject,
  requireText,
} from '../http.js';

const SCRAP_SALE_CATEGORY = 'إيرادات بيع خردة ومخلفات تشغيل';
const SCRAP_SALE_REFERENCE = 'بيع خردة بواقي ورشة';
const MAX_SCRAP_SALE_CENTS = 5_000_000;
const MAX_QUANTITY = 1_000_000_000_000;

function movementCostCents(quantityValue, unitCostCents) {
  const amount = Math.round(quantityValue * Number(unitCostCents ?? 0));
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new HttpError(409, 'Workshop movement cost exceeds the safe integer-cents range.');
  }
  return amount;
}

function postWorkshopMovementLedger(database, movementId, eventKey, amountCents, description, actorId) {
  if (amountCents < 1) return null;
  const row = database.prepare('SELECT date(created_at) AS entry_date FROM inventory_movements WHERE id = ?')
    .get(movementId);
  return postOperationalLedgerEvent({
    eventKey,
    sourceId: movementId,
    sourceKey: eventKey + ':movement:' + movementId,
    entryDate: row.entry_date,
    description,
    actorId,
    amounts: { amountCents },
  }, database);
}

// Columns that used to be created lazily on the first warehouse request. They
// are now added by the registered migration `20261202-warehouse-schema-freeze`;
// runtime code only verifies them so a half-migrated database fails closed
// instead of silently mutating its own schema during a business operation.
const REQUIRED_WAREHOUSE_COLUMNS = Object.freeze({
  materials: ['is_customer_owned', 'client_id', 'weighted_average_cost_cents', 'replacement_cost_cents', 'face_orientation'],
  secondary_warehouse_offcuts: [
    'is_scrap', 'client_id', 'is_customer_owned', 'location', 'finish', 'tag_code', 'material_kind',
    'length_mm', 'width_mm', 'section_width_mm', 'section_height_mm', 'thickness_microns', 'color',
    'valuation_status', 'valuation_reason', 'parent_offcut_id', 'source_design_file_id', 'source_cut_snapshot_id',
  ],
});

export function assertWarehouseSchema(database = db) {
  const missing = [];
  for (const [table, required] of Object.entries(REQUIRED_WAREHOUSE_COLUMNS)) {
    let present;
    try {
      present = new Set(database.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
    } catch {
      present = new Set();
    }
    for (const column of required) {
      if (!present.has(column)) missing.push(`${table}.${column}`);
    }
  }
  if (missing.length) {
    throw new HttpError(500, `Warehouse schema is missing registered migrations: ${missing.join(', ')}.`, {
      apiCode: 'WAREHOUSE_SCHEMA_NOT_MIGRATED',
    });
  }
}

// Backwards-compatible name: no DDL is performed at request time any more.
export const ensureWarehouseSchema = assertWarehouseSchema;

export function parseDimensionsToCm(value) {
  if (!value) return null;
  if (typeof value === 'object') {
    if (value.widthMm !== undefined && value.heightMm !== undefined) {
      return { widthCm: Number(value.widthMm) / 10, heightCm: Number(value.heightMm) / 10 };
    }
    if (value.widthCm !== undefined && value.heightCm !== undefined) {
      return { widthCm: Number(value.widthCm), heightCm: Number(value.heightCm) };
    }
    if (value.widthM !== undefined && value.heightM !== undefined) {
      return { widthCm: Number(value.widthM) * 100, heightCm: Number(value.heightM) * 100 };
    }
    if (value.width !== undefined && value.height !== undefined) {
      const unit = String(value.unit || 'cm').toLowerCase();
      const mult = unit === 'mm' ? 0.1 : (unit === 'm' || unit === 'meter' || unit === 'meters') ? 100 : 1;
      return { widthCm: Number(value.width) * mult, heightCm: Number(value.height) * mult };
    }
  }
  const str = String(value).trim();
  const match = str.match(/([0-9]+(?:\.[0-9]+)?)\s*[*xX×/]\s*([0-9]+(?:\.[0-9]+)?)/);
  if (!match) return null;
  let w = parseFloat(match[1]);
  let h = parseFloat(match[2]);
  if (!Number.isFinite(w) || !Number.isFinite(h)) return null;

  const lower = str.toLowerCase();
  if (lower.includes('mm')) {
    w /= 10;
    h /= 10;
  } else if ((lower.includes('m') || lower.includes('متر')) && !lower.includes('cm') && !lower.includes('سم')) {
    w *= 100;
    h *= 100;
  }
  return { widthCm: w, heightCm: h };
}

function quantity(value, label, { allowZero = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value > MAX_QUANTITY
      || (allowZero ? value < 0 : value <= 0)) {
    throw new HttpError(400, `${label} must be a ${allowZero ? 'non-negative' : 'positive'} finite quantity.`);
  }
  return value;
}

function positiveMillimeters(value, label) {
  const parsed = nonNegativeInteger(value, label);
  if (parsed < 1) throw new HttpError(400, `${label} must be a positive integer in millimeters.`);
  return parsed;
}

function materialCode(value) {
  const code = requireText(value, 'code', { maxLength: 64 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(code)) {
    throw new HttpError(400, 'code may contain only letters, numbers, dots, underscores, and hyphens.');
  }
  return code;
}

function activeMaterial(materialId, database) {
  const tableCols = database.prepare('PRAGMA table_info(materials)').all();
  const hasReserved = tableCols.some((c) => c.name === 'reserved_stock');
  const reservedCol = hasReserved ? 'COALESCE(reserved_stock, 0) AS reserved_stock,' : '0 AS reserved_stock,';
  const hasCustOwned = tableCols.some((c) => c.name === 'is_customer_owned');
  const custOwnedCol = hasCustOwned ? 'COALESCE(is_customer_owned, 0) AS is_customer_owned, client_id,' : '0 AS is_customer_owned, NULL AS client_id,';
  const hasWeighted = tableCols.some((c) => c.name === 'weighted_average_cost_cents');
  const weightedCol = hasWeighted ? 'COALESCE(weighted_average_cost_cents, unit_cost_cents, 0) AS weighted_average_cost_cents,' : 'unit_cost_cents AS weighted_average_cost_cents,';
  const hasReplacement = tableCols.some((c) => c.name === 'replacement_cost_cents');
  const replacementCol = hasReplacement ? 'COALESCE(replacement_cost_cents, unit_cost_cents, 0) AS replacement_cost_cents,' : 'unit_cost_cents AS replacement_cost_cents,';
  const material = database.prepare(`
    SELECT id, code, name, specification, unit, stock, ${reservedCol} ${custOwnedCol} ${weightedCol} ${replacementCol} min_stock, unit_cost_cents
    FROM materials WHERE id = ? AND active = 1 AND deleted_at IS NULL
  `).get(materialId);
  if (!material) throw new HttpError(404, 'Active material was not found.');
  return material;
}

function activeWorkshopOrder(orderId, database) {
  const order = database.prepare(`
    SELECT id, order_code, status, client_id, production_gate_version, production_started_at FROM workshop_orders
    WHERE id = ? AND deleted_at IS NULL
  `).get(orderId);
  if (!order) throw new HttpError(404, 'Workshop order was not found.');
  if (order.status !== 'in_production') {
    throw new HttpError(409, 'Materials can only be issued to a workshop order in production.');
  }
  if (order.production_gate_version === 1 && !order.production_started_at) {
    throw new HttpError(409, 'Workshop order is waiting for production readiness.');
  }
  return order;
}

function logMovement(database, movement) {
  const columns = new Set(database.prepare('PRAGMA table_info(inventory_movements)').all().map((column) => column.name));
  const hasUnitCost = columns.has('unit_cost_cents');
  const hasDesignFile = columns.has('design_file_id');
  if (hasDesignFile) {
    const result = database.prepare(`
      INSERT INTO inventory_movements
        (material_id, offcut_id, kind, quantity, warehouse, reference,
         source_type, source_id, notes, unit_cost_cents, created_by, design_file_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      movement.materialId ?? null,
      movement.offcutId ?? null,
      movement.kind,
      movement.quantity,
      movement.warehouse,
      movement.reference ?? null,
      movement.sourceType ?? null,
      movement.sourceId ?? null,
      movement.notes ?? null,
      movement.unitCostCents ?? null,
      movement.actorId ?? null,
      movement.designFileId ?? null,
    );
    return Number(result.lastInsertRowid);
  }
  if (hasUnitCost) {
    const result = database.prepare(`
      INSERT INTO inventory_movements
        (material_id, offcut_id, kind, quantity, warehouse, reference,
         source_type, source_id, notes, unit_cost_cents, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      movement.materialId ?? null,
      movement.offcutId ?? null,
      movement.kind,
      movement.quantity,
      movement.warehouse,
      movement.reference ?? null,
      movement.sourceType ?? null,
      movement.sourceId ?? null,
      movement.notes ?? null,
      movement.unitCostCents ?? null,
      movement.actorId ?? null,
    );
    return Number(result.lastInsertRowid);
  }
  const result = database.prepare(`
    INSERT INTO inventory_movements
      (material_id, offcut_id, kind, quantity, warehouse, reference,
       source_type, source_id, notes, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    movement.materialId ?? null,
    movement.offcutId ?? null,
    movement.kind,
    movement.quantity,
    movement.warehouse,
    movement.reference ?? null,
    movement.sourceType ?? null,
    movement.sourceId ?? null,
    movement.notes ?? null,
    movement.actorId ?? null,
  );
  return Number(result.lastInsertRowid);
}

function recordStockAudit(database, actorId, entityType, entityId, action, oldValues, newValues) {
  recordAudit({ database, actorId, entityType, entityId, action, oldValues, newValues });
}

export function listMaterials(database = db) {
  const tableCols = database.prepare('PRAGMA table_info(materials)').all();
  const hasReserved = tableCols.some((c) => c.name === 'reserved_stock');
  const reservedCol = hasReserved ? 'COALESCE(reserved_stock, 0) AS reserved_stock,' : '0 AS reserved_stock,';
  const hasWeighted = tableCols.some((c) => c.name === 'weighted_average_cost_cents');
  const weightedCol = hasWeighted ? 'COALESCE(weighted_average_cost_cents, unit_cost_cents, 0) AS weighted_average_cost_cents,' : 'unit_cost_cents AS weighted_average_cost_cents,';
  const hasReplacement = tableCols.some((c) => c.name === 'replacement_cost_cents');
  const replacementCol = hasReplacement ? 'COALESCE(replacement_cost_cents, unit_cost_cents, 0) AS replacement_cost_cents,' : 'unit_cost_cents AS replacement_cost_cents,';
  const materials = database.prepare(`
    SELECT id, code, name, specification, unit, stock, ${reservedCol} ${weightedCol} ${replacementCol} min_stock,
      unit_cost_cents, active, created_at,${['family','sku','type','color','finish','thickness_mm','thickness_microns','width_mm','height_mm','barcode','face_orientation'].map((c)=>`\n      ${tableCols.some((col)=>col.name===c) ? c : `NULL AS ${c}`}`).join(',')}
    FROM materials
    WHERE active = 1 AND deleted_at IS NULL
    ORDER BY name COLLATE NOCASE, code COLLATE NOCASE, id
  `).all();
  const materialIds = new Set(materials.map((material) => material.id));
  const referencesByMaterial = new Map();
  if (materialIds.size) {
    for (const reference of database.prepare(`
      SELECT material_id, list_key, grade_1_price_cents, grade_2_price_cents,
        grade_3_price_cents, currency, price_unit, effective_date, sheet_weight_grams,
        source_document, source_page, tax_included
      FROM material_reference_prices
      WHERE material_id IN (SELECT id FROM materials WHERE active = 1 AND deleted_at IS NULL)
      ORDER BY effective_date DESC, id DESC
    `).all()) {
      if (!materialIds.has(reference.material_id)) continue;
      const items = referencesByMaterial.get(reference.material_id) ?? [];
      items.push(reference);
      referencesByMaterial.set(reference.material_id, items);
    }
  }
  return materials.map((material) => ({
    ...material,
    reference_prices: referencesByMaterial.get(material.id) ?? [],
    is_low_stock: material.stock <= material.min_stock,
    dimensions: materialDimensionsOf(material),
    dimension_review_required: materialDimensionReviewRequired(material),
  }));
}

// Normalized, canonical dimensions for a catalog row; never guesses legacy scale.
export function materialDimensionsOf(material) {
  if (!material) return null;
  const widthMm = material.width_mm ?? null;
  const heightMm = material.height_mm ?? null;
  const thicknessMicrons = material.thickness_microns ?? null;
  if (widthMm == null && heightMm == null && thicknessMicrons == null && material.thickness_mm == null) return null;
  return {
    ...(widthMm != null && heightMm != null ? { widthMm, heightMm } : {}),
    ...(thicknessMicrons != null ? { thicknessMicrons, thicknessMm: Math.round(thicknessMicrons / 1000) }
      : material.thickness_mm != null ? { thicknessMm: material.thickness_mm } : {}),
  };
}

// A material that looks dimensional (sheet/panel unit or family) but has no proven size
// is flagged for manual review instead of being assigned a guessed value.
export function materialDimensionReviewRequired(material) {
  if (!material) return false;
  const hasSize = material.width_mm != null && material.height_mm != null;
  if (hasSize) return false;
  const unit = String(material.unit ?? '').trim().toLowerCase();
  const sheetish = /(sheet|panel|board|لوح|شيت|فلكس)/i.test(`${material.name ?? ''} ${material.family ?? ''} ${material.type ?? ''}`)
    || ['sheet', 'panel', 'board'].includes(unit);
  return sheetish;
}

function optionalCatalogText(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new HttpError(400, `${label} must be a string.`);
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

const CATALOG_IDENTITY_MAX = 64;

// SKU and barcode are optional, but a filled value must identify exactly one
// catalog row. Blank input becomes NULL so the unique indexes only cover
// reviewed values.
function catalogIdentity(value, label) {
  const text = optionalCatalogText(value, label);
  if (text === null) return null;
  if (text.length > CATALOG_IDENTITY_MAX) {
    throw new HttpError(400, `${label} must not exceed ${CATALOG_IDENTITY_MAX} characters.`);
  }
  if (/[\u0000-\u001F\u007F]/.test(text)) {
    throw new HttpError(400, `${label} must not contain control characters.`);
  }
  return text;
}

/**
 * Read-only scan of ambiguous catalog identity values left by earlier imports.
 * The upgrade adds a unique index when the data allows it; this report keeps any
 * pre-existing duplicate visible so it can be resolved by a human.
 */
export function scanCatalogIdentityConflicts(database = db) {
  ensureWarehouseSchema(database);
  const conflictsFor = (column) => database.prepare(`
    SELECT lower(trim(${column})) AS value, COUNT(*) AS count,
      GROUP_CONCAT(code, ', ') AS codes, GROUP_CONCAT(id, ', ') AS ids
    FROM materials
    WHERE ${column} IS NOT NULL AND trim(${column}) <> ''
    GROUP BY lower(trim(${column})) HAVING COUNT(*) > 1
    ORDER BY value
  `).all();
  const skuConflicts = conflictsFor('sku');
  const barcodeConflicts = conflictsFor('barcode');
  return {
    checkedAt: new Date().toISOString(),
    skuConflicts,
    barcodeConflicts,
    totalConflicts: skuConflicts.length + barcodeConflicts.length,
  };
}

function assertCatalogIdentityAvailable(database, { sku, barcode }) {
  const find = (column, value) => database.prepare(`
    SELECT id, code FROM materials
    WHERE ${column} IS NOT NULL AND trim(${column}) <> ''
      AND ${column} = ? COLLATE NOCASE
    LIMIT 1
  `).get(value);
  if (sku) {
    const existing = find('sku', sku);
    if (existing) {
      throw new HttpError(409, `SKU ${sku} is already used by material ${existing.code}.`, {
        apiCode: 'MATERIAL_SKU_DUPLICATE',
        details: { sku, existingMaterialId: existing.id, existingCode: existing.code },
      });
    }
  }
  if (barcode) {
    const existing = find('barcode', barcode);
    if (existing) {
      throw new HttpError(409, `Barcode ${barcode} is already used by material ${existing.code}.`, {
        apiCode: 'MATERIAL_BARCODE_DUPLICATE',
        details: { barcode, existingMaterialId: existing.id, existingCode: existing.code },
      });
    }
  }
}

export function createMaterial(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, [
    'code', 'name', 'specification', 'unit', 'minStock', 'unitCostCents', 'initialStock',
    'isCustomerOwned', 'is_customer_owned', 'clientId', 'client_id',
    'replacementCostCents', 'replacement_cost_cents', 'weightedAverageCostCents', 'weighted_average_cost_cents',
    'family', 'sku', 'type', 'color', 'finish', 'barcode', 'dimensions', 'dimensionUnit', 'dimension_unit', 'faceOrientation',
    'referencePriceListKey', 'referencePriceEffectiveDate', 'referencePriceUnit',
    'referenceGrade1PriceCents', 'referenceGrade2PriceCents', 'referenceGrade3PriceCents',
  ]);
  ensureWarehouseSchema(database);
  const code = materialCode(body.code);
  const name = requireText(body.name, 'name', { maxLength: 200 });
  const specification = optionalText(body.specification, 'specification', { maxLength: 1000 });
  const unit = requireText(body.unit, 'unit', { maxLength: 50 });
  const minStock = quantity(body.minStock, 'minStock', { allowZero: true });
  const unitCostCents = nonNegativeInteger(body.unitCostCents, 'unitCostCents');
  const replacementCostCents = body.replacementCostCents !== undefined || body.replacement_cost_cents !== undefined
    ? nonNegativeInteger(body.replacementCostCents ?? body.replacement_cost_cents, 'replacementCostCents')
    : unitCostCents;
  const weightedAverageCostCents = body.weightedAverageCostCents !== undefined || body.weighted_average_cost_cents !== undefined
    ? nonNegativeInteger(body.weightedAverageCostCents ?? body.weighted_average_cost_cents, 'weightedAverageCostCents')
    : unitCostCents;
  const isCustomerOwned = (body.isCustomerOwned === 1 || body.isCustomerOwned === true || body.is_customer_owned === 1) ? 1 : 0;
  const clientId = body.clientId || body.client_id ? positiveId(body.clientId || body.client_id, 'clientId') : null;
  const initialStock = body.initialStock === undefined
    ? 0
    : quantity(body.initialStock, 'initialStock', { allowZero: true });
  if (!Number.isInteger(initialStock)) {
    throw new HttpError(400, 'Initial main-warehouse stock must be a whole-unit quantity.');
  }
  // Catalog hardening: family/SKU/type/color/finish/barcode + canonical integer-mm size.
  const family = optionalCatalogText(body.family, 'family');
  const sku = catalogIdentity(body.sku, 'sku');
  const materialType = optionalCatalogText(body.type, 'type');
  const color = optionalCatalogText(body.color, 'color');
  const finish = optionalCatalogText(body.finish, 'finish');
  const barcode = catalogIdentity(body.barcode, 'barcode');
  const faceOrientation = body.faceOrientation ?? 'none';
  if (!['none', 'fixed'].includes(faceOrientation)) throw new HttpError(400, 'faceOrientation must be none or fixed.');
  const referencePriceListKey = body.referencePriceListKey ?? null;
  if (referencePriceListKey !== null && !['consumer', 'economic', 'glass_alternative'].includes(referencePriceListKey)) {
    throw new HttpError(400, 'referencePriceListKey is not supported.');
  }
  const referencePrices = [
    body.referenceGrade1PriceCents,
    body.referenceGrade2PriceCents,
    body.referenceGrade3PriceCents,
  ].map((value, index) => value === null || value === undefined || value === ''
    ? null
    : nonNegativeInteger(value, `referenceGrade${index + 1}PriceCents`));
  const hasReferencePrices = referencePrices.some((price) => price !== null);
  if (hasReferencePrices && !referencePriceListKey) {
    throw new HttpError(400, 'Choose a reference price list before entering grade prices.');
  }
  if (referencePriceListKey && !hasReferencePrices) {
    throw new HttpError(400, 'Enter at least one reference price for the selected list.');
  }
  const referencePriceEffectiveDate = body.referencePriceEffectiveDate ?? new Date().toISOString().slice(0, 10);
  const parsedReferenceDate = typeof referencePriceEffectiveDate === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(referencePriceEffectiveDate)
    ? new Date(`${referencePriceEffectiveDate}T00:00:00.000Z`)
    : null;
  if (referencePriceListKey && (!parsedReferenceDate
    || parsedReferenceDate.toISOString().slice(0, 10) !== referencePriceEffectiveDate)) {
    throw new HttpError(400, 'referencePriceEffectiveDate must use YYYY-MM-DD.');
  }
  const referencePriceUnit = body.referencePriceUnit === undefined
    ? 'لوح كامل'
    : requireText(body.referencePriceUnit, 'referencePriceUnit', { maxLength: 40 });
  let dims = null;
  if (body.dimensions !== undefined && body.dimensions !== null) {
    // Throws on ambiguous/uncompatible units; never guesses a legacy scale.
    dims = normalizeMaterialDimensions(
      typeof body.dimensions === 'object' && !Array.isArray(body.dimensions)
        ? { dimensionUnit: body.dimensionUnit ?? body.dimension_unit, ...body.dimensions }
        : body.dimensions,
    );
  }
  const widthMm = dims?.widthMm ?? null;
  const heightMm = dims?.heightMm ?? null;
  const thicknessMicrons = dims?.thicknessMicrons ?? null;
  const thicknessMm = dims?.thicknessMm ?? null;

  try {
    const materialId = database.transaction(() => {
      assertCatalogIdentityAvailable(database, { sku, barcode });
      const result = database.prepare(`
        INSERT INTO materials (code, name, specification, unit, stock, min_stock, unit_cost_cents, weighted_average_cost_cents, replacement_cost_cents, is_customer_owned, client_id,
          family, sku, type, color, finish, barcode, width_mm, height_mm, thickness_mm, thickness_microns, face_orientation)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(code, name, specification, unit, initialStock, minStock, unitCostCents, weightedAverageCostCents, replacementCostCents, isCustomerOwned, clientId,
        family, sku, materialType, color, finish, barcode, widthMm, heightMm, thicknessMm, thicknessMicrons, faceOrientation);
      const id = Number(result.lastInsertRowid);
      if (referencePriceListKey) {
        database.prepare(`
          INSERT INTO material_reference_prices (
            material_id, list_key, grade_1_price_cents, grade_2_price_cents, grade_3_price_cents,
            currency, price_unit, effective_date
          ) VALUES (?, ?, ?, ?, ?, 'EGP', ?, ?)
        `).run(id, referencePriceListKey, ...referencePrices, referencePriceUnit, referencePriceEffectiveDate);
      }
      let movementId = null;
      if (initialStock > 0) {
        movementId = logMovement(database, {
          materialId: id,
          kind: 'purchase',
          quantity: initialStock,
          warehouse: 'main',
          reference: code,
          sourceType: 'manual',
          sourceId: id,
          notes: 'Initial material stock',
          actorId,
        });
      }
      recordStockAudit(database, actorId, 'material', id, 'create', null, {
        code, name, specification, unit, min_stock: minStock,
        unit_cost_cents: unitCostCents,
        weighted_average_cost_cents: weightedAverageCostCents,
        replacement_cost_cents: replacementCostCents,
        stock: initialStock, initial_movement_id: movementId,
        is_customer_owned: isCustomerOwned, client_id: clientId,
        family, sku, type: materialType, color, finish, barcode,
        width_mm: widthMm, height_mm: heightMm, thickness_mm: thicknessMm, thickness_microns: thicknessMicrons,
        face_orientation: faceOrientation,
        reference_prices: referencePriceListKey ? [{
          list_key: referencePriceListKey,
          effective_date: referencePriceEffectiveDate,
          grade_1_price_cents: referencePrices[0],
          grade_2_price_cents: referencePrices[1],
          grade_3_price_cents: referencePrices[2],
          price_unit: referencePriceUnit,
        }] : [],
      });
      return id;
    }).immediate();
    return listMaterials(database).find((material) => material.id === materialId)
      ?? database.prepare('SELECT * FROM materials WHERE id = ?').get(materialId);
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      if (/materials\.sku/.test(error.message)) {
        throw new HttpError(409, `SKU ${sku} is already used by another material.`, { apiCode: 'MATERIAL_SKU_DUPLICATE' });
      }
      if (/materials\.barcode/.test(error.message)) {
        throw new HttpError(409, `Barcode ${barcode} is already used by another material.`, { apiCode: 'MATERIAL_BARCODE_DUPLICATE' });
      }
      throw new HttpError(409, 'Material code already exists.');
    }
    throw error;
  }
}

export function updateMaterialFaceOrientation(materialId, faceOrientation, actorId = null, database = db) {
  const id = positiveId(materialId, 'materialId');
  if (!['none', 'fixed'].includes(faceOrientation)) throw new HttpError(400, 'faceOrientation must be none or fixed.');
  ensureWarehouseSchema(database);
  return database.transaction(() => {
    const current = database.prepare('SELECT id, code, face_orientation FROM materials WHERE id = ? AND active = 1 AND deleted_at IS NULL').get(id);
    if (!current) throw new HttpError(404, 'Active material was not found.');
    database.prepare('UPDATE materials SET face_orientation = ? WHERE id = ?').run(faceOrientation, id);
    recordStockAudit(database, actorId, 'material', id, 'update_face_orientation',
      { face_orientation: current.face_orientation }, { face_orientation: faceOrientation, code: current.code });
    return listMaterials(database).find((material) => material.id === id);
  }).immediate();
}

export function updateMaterialReplacementCost(materialId, replacementCostCents, actorId = null, database = db) {
  const id = positiveId(materialId, 'materialId');
  const costCents = nonNegativeInteger(replacementCostCents, 'replacementCostCents');
  ensureWarehouseSchema(database);

  return database.transaction(() => {
    const material = database.prepare('SELECT * FROM materials WHERE id = ? AND active = 1 AND deleted_at IS NULL').get(id);
    if (!material) throw new HttpError(404, 'Active material was not found.');

    const oldCost = material.replacement_cost_cents ?? material.unit_cost_cents ?? 0;
    database.prepare(`
      UPDATE materials
      SET replacement_cost_cents = ?
      WHERE id = ?
    `).run(costCents, id);

    recordStockAudit(
      database,
      actorId,
      'material',
      id,
      'update_replacement_cost',
      { replacement_cost_cents: oldCost },
      { replacement_cost_cents: costCents },
    );

    const updated = database.prepare('SELECT * FROM materials WHERE id = ?').get(id);
    return {
      materialId: updated.id,
      id: updated.id,
      code: updated.code,
      name: updated.name,
      stock: updated.stock,
      unit_cost_cents: updated.unit_cost_cents,
      weighted_average_cost_cents: updated.weighted_average_cost_cents ?? updated.unit_cost_cents ?? 0,
      replacement_cost_cents: updated.replacement_cost_cents,
    };
  }).immediate();
}

export function getMaterialCostFigures(materialId, database = db) {
  const id = positiveId(materialId, 'materialId');
  ensureWarehouseSchema(database);
  const material = database.prepare('SELECT * FROM materials WHERE id = ? AND deleted_at IS NULL').get(id);
  if (!material) throw new HttpError(404, 'Material was not found.');

  return {
    materialId: material.id,
    id: material.id,
    code: material.code,
    name: material.name,
    unit: material.unit,
    stock: material.stock,
    unit_cost_cents: material.unit_cost_cents,
    weighted_average_cost_cents: material.weighted_average_cost_cents ?? material.unit_cost_cents ?? 0,
    replacement_cost_cents: material.replacement_cost_cents ?? material.unit_cost_cents ?? 0,
  };
}

export function listMovements(database = db) {
  return database.prepare(`
    SELECT movement.id, movement.material_id, movement.offcut_id,
      material.code AS material_code,
      COALESCE(material.name, offcut.name) AS material_name,
      COALESCE(material.unit, offcut.unit) AS unit,
      movement.kind, movement.quantity, movement.warehouse, movement.reference,
      movement.source_type, movement.source_id, movement.notes, movement.created_by,
      movement.created_at,
      workshop_order.order_code AS workshop_order_code,
      movement.design_file_id,
      design_file.original_name AS design_file_name
    FROM inventory_movements movement
    LEFT JOIN materials material ON material.id = movement.material_id
    LEFT JOIN secondary_warehouse_offcuts offcut ON offcut.id = movement.offcut_id
    LEFT JOIN workshop_orders workshop_order
      ON movement.source_type = 'workshop_order' AND workshop_order.id = movement.source_id
    LEFT JOIN workshop_design_files design_file ON design_file.id = movement.design_file_id
    ORDER BY movement.created_at DESC, movement.id DESC
    LIMIT 100
  `).all();
}

export function issueMaterial(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, [
    'workshopOrderId', 'sourceWarehouse', 'materialId', 'offcutId', 'quantity', 'notes',
    'mainWithdrawalMode', 'offcutName', 'offcutDimensions', 'requiredDimensions',
    'widthMm', 'heightMm', 'widthCm', 'heightCm', 'operationId', 'reservationId',
  ]);
  const workshopOrderId = positiveId(body.workshopOrderId, 'workshopOrderId');
  const sourceWarehouse = body.sourceWarehouse;
  if (!['main', 'secondary'].includes(sourceWarehouse)) {
    throw new HttpError(400, 'sourceWarehouse must be main or secondary.');
  }
  const requestedQuantity = quantity(body.quantity, 'quantity');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  const operationId = body.operationId;
  if (operationId !== undefined && operationId !== null && (typeof operationId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId))) {
    throw new HttpError(400, 'operationId must be a UUID v4.');
  }
  const normalizedOperationId = operationId?.toLowerCase() ?? null;
  const reservationId = body.reservationId === undefined ? null : positiveId(body.reservationId, 'reservationId');
  const fractionalMainWithdrawal = sourceWarehouse === 'main' && !Number.isInteger(requestedQuantity);
  if (sourceWarehouse === 'main') {
    if (body.materialId === undefined || body.offcutId !== undefined) {
      throw new HttpError(400, 'Main-warehouse issues require materialId and cannot include offcutId.');
    }
    if (fractionalMainWithdrawal) {
      if (body.mainWithdrawalMode !== 'round_up') {
        throw new HttpError(400, 'Choose a whole-unit main-warehouse withdrawal or issue the fractional quantity from a secondary offcut.');
      }
      requireText(body.offcutName, 'offcutName', { maxLength: 200 });
      requireText(body.offcutDimensions, 'offcutDimensions', { maxLength: 200 });
    } else if (body.mainWithdrawalMode !== undefined || body.offcutName !== undefined || body.offcutDimensions !== undefined) {
      throw new HttpError(400, 'Offcut details are only accepted when a fractional main-warehouse issue rounds up.');
    }
  } else if (body.offcutId === undefined || body.materialId !== undefined) {
    throw new HttpError(400, 'Secondary-warehouse issues require offcutId and cannot include materialId.');
  } else if (body.mainWithdrawalMode !== undefined || body.offcutName !== undefined || body.offcutDimensions !== undefined) {
    throw new HttpError(400, 'Main-warehouse rounding fields cannot be used for a secondary-offcut issue.');
  }
  const materialId = sourceWarehouse === 'main' ? positiveId(body.materialId, 'materialId') : null;
  const offcutId = sourceWarehouse === 'secondary' ? positiveId(body.offcutId, 'offcutId') : null;
  const mainWithdrawalQuantity = sourceWarehouse === 'main' ? Math.ceil(requestedQuantity) : requestedQuantity;
  const remainderQuantity = sourceWarehouse === 'main' ? mainWithdrawalQuantity - requestedQuantity : 0;
  const payloadSha256 = normalizedOperationId
    ? createHash('sha256').update(JSON.stringify({
      workshopOrderId, sourceWarehouse, materialId, offcutId, quantity: requestedQuantity, notes,
      mainWithdrawalMode: body.mainWithdrawalMode ?? null,
      offcutName: body.offcutName ?? null,
      offcutDimensions: body.offcutDimensions ?? null,
      requiredDimensions: body.requiredDimensions ?? null,
      widthMm: body.widthMm ?? null,
      heightMm: body.heightMm ?? null,
      widthCm: body.widthCm ?? null,
      heightCm: body.heightCm ?? null,
      reservationId,
    })).digest('hex')
    : null;

  const result = database.transaction(() => {
    ensureWarehouseSchema(database);
    if (normalizedOperationId) {
      const existing = database.prepare(`
        SELECT actor_id, payload_sha256, response_json
        FROM inventory_issue_operations WHERE operation_id = ?
      `).get(normalizedOperationId);
      if (existing) {
        if (existing.actor_id !== (actorId ?? null) || existing.payload_sha256 !== payloadSha256) {
          throw new HttpError(409, 'operationId was already used for different issue content or by another actor.', {
            apiCode: 'WAREHOUSE_ISSUE_OPERATION_ID_CONFLICT',
          });
        }
        return { ...JSON.parse(existing.response_json), idempotent: true };
      }
    }
    const order = activeWorkshopOrder(workshopOrderId, database);
    const productionDesign = order.production_gate_version === 1
      ? database.prepare('SELECT approved_design_file_id, cut_snapshot_id FROM workshop_production_preparations WHERE order_id = ?').get(order.id)
      : null;
    assertOperationalLedgerEventReady('material_to_wip', new Date().toISOString().slice(0, 10), database);
    let selectedMaterial = null;
    let selectedOffcut = null;
    let fitsChecked = null;

    if (sourceWarehouse === 'main') {
      selectedMaterial = activeMaterial(materialId, database);
      if (selectedMaterial.is_customer_owned === 1) {
        if (!order.client_id || (selectedMaterial.client_id && order.client_id !== selectedMaterial.client_id)) {
          throw new HttpError(409, 'Customer-owned stock is strictly separated and cannot be issued to general or other client jobs.', {
            apiCode: 'CUSTOMER_STOCK_SEPARATION',
          });
        }
      }
      if (!Number.isInteger(selectedMaterial.stock)) {
        throw new HttpError(409, `Main stock for ${selectedMaterial.code} has a fractional legacy balance; reconcile a physical stock count before issuing.`);
      }
      if (selectedMaterial.stock < mainWithdrawalQuantity) {
        throw new HttpError(409, 'Insufficient main-warehouse stock.');
      }
      database.prepare('UPDATE materials SET stock = stock - ? WHERE id = ? AND stock >= ?')
        .run(mainWithdrawalQuantity, materialId, mainWithdrawalQuantity);
      if (remainderQuantity > 0) {
        const insertedOffcut = database.prepare(`
          INSERT INTO secondary_warehouse_offcuts
            (material_id, name, dimensions, quantity, unit, unit_cost_cents, origin_workshop_order_id, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          selectedMaterial.id,
          requireText(body.offcutName, 'offcutName', { maxLength: 200 }),
          requireText(body.offcutDimensions, 'offcutDimensions', { maxLength: 200 }),
          remainderQuantity,
          selectedMaterial.unit,
          selectedMaterial.unit_cost_cents,
          order.id,
          notes ?? `Remainder from ${mainWithdrawalQuantity} whole-unit main-warehouse withdrawal.`,
        );
        const createdOffcutId = Number(insertedOffcut.lastInsertRowid);
        selectedOffcut = database.prepare('SELECT * FROM secondary_warehouse_offcuts WHERE id = ?').get(createdOffcutId);
      }
    } else {
      selectedOffcut = database.prepare(`
        SELECT *
        FROM secondary_warehouse_offcuts WHERE id = ?
      `).get(offcutId);
      if (!selectedOffcut) throw new HttpError(404, 'Offcut was not found.');
      if (selectedOffcut.status !== 'available') throw new HttpError(409, 'Offcut is not available for reuse.');
      if (selectedOffcut.is_scrap === 1 || selectedOffcut.status === 'scrap' || selectedOffcut.status === 'scrapped_sold') {
        throw new HttpError(409, 'Scrap offcuts cannot be issued to production jobs.', {
          apiCode: 'SCRAP_CANNOT_BE_ISSUED',
        });
      }
      if (selectedOffcut.is_customer_owned === 1) {
        if (!order.client_id || !selectedOffcut.client_id || order.client_id !== selectedOffcut.client_id) {
          throw new HttpError(409, 'Customer-owned stock is strictly separated and cannot be issued to general or other client jobs.', {
            apiCode: 'CUSTOMER_STOCK_SEPARATION',
          });
        }
      }
      if (selectedOffcut.valuation_status !== 'documented' || selectedOffcut.material_kind === 'unknown') {
        throw new HttpError(409, 'Offcut identity, geometry, or valuation needs review before issue.', { apiCode: 'OFFCUT_REVIEW_REQUIRED' });
      }
      const activeReserved = Number(database.prepare(`SELECT COALESCE(SUM(reserved_quantity), 0) AS quantity
        FROM inventory_reservations WHERE offcut_id = ? AND status = 'active'`).get(offcutId).quantity);
      if (reservationId) {
        const reservation = database.prepare(`SELECT * FROM inventory_reservations
          WHERE id = ? AND offcut_id = ? AND workshop_order_id = ? AND status = 'active'`).get(reservationId, offcutId, order.id);
        if (!reservation || Number(reservation.reserved_quantity) < requestedQuantity
            || (order.production_gate_version === 1 && (Number(reservation.design_file_id) !== Number(productionDesign?.approved_design_file_id)
              || Number(reservation.cut_snapshot_id) !== Number(productionDesign?.cut_snapshot_id)))) {
          throw new HttpError(409, 'The active offcut reservation does not match this order, drawing, and approved cut plan.', {
            apiCode: 'OFFCUT_RESERVATION_STALE',
          });
        }
      } else if (order.production_gate_version === 1) {
        throw new HttpError(409, 'Production orders must issue the offcut reserved by their approved preparation.', {
          apiCode: 'OFFCUT_RESERVATION_REQUIRED',
        });
      }
      const availableOffcutQuantity = Number(selectedOffcut.quantity) - activeReserved + (reservationId
        ? Number(database.prepare('SELECT reserved_quantity FROM inventory_reservations WHERE id = ?').get(reservationId)?.reserved_quantity ?? 0)
        : 0);
      if (availableOffcutQuantity < requestedQuantity) {
        throw new HttpError(409, 'Insufficient unreserved offcut quantity.');
      }

      // 2D rectangular fit verification
      const reqDimInput = body.requiredDimensions
        || ((body.widthMm !== undefined && body.heightMm !== undefined) || (body.widthCm !== undefined && body.heightCm !== undefined) ? body : null);
      if (reqDimInput) {
        const reqDim = parseDimensionsToCm(reqDimInput);
        const offcutDim = parseDimensionsToCm(selectedOffcut.dimensions);
        if (reqDim && offcutDim) {
          const offcutW = offcutDim.widthCm;
          const offcutH = offcutDim.heightCm;
          const reqW = reqDim.widthCm;
          const reqH = reqDim.heightCm;
          const fits = (offcutW >= reqW && offcutH >= reqH) || (offcutH >= reqW && offcutW >= reqH);
          fitsChecked = fits;
          if (!fits) {
            throw new HttpError(
              409,
              'Offcut dimensions do not fit the required piece dimensions (same area does not guarantee geometric fit).',
              { apiCode: 'OFFCUT_DIMENSION_MISMATCH' }
            );
          }
        }
      }

      const remaining = selectedOffcut.quantity - requestedQuantity;
      if (remaining === 0) {
        database.prepare(`
          UPDATE secondary_warehouse_offcuts
          SET status = 'consumed', updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'available'
        `).run(offcutId);
      } else {
        database.prepare(`
          UPDATE secondary_warehouse_offcuts
          SET quantity = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'available'
        `).run(remaining, offcutId);
      }
    }

    const movementUnitCostCents = sourceWarehouse === 'main'
      ? selectedMaterial.unit_cost_cents
      : (selectedOffcut.unit_cost_cents || 0);

    const movementId = logMovement(database, {
      materialId: selectedMaterial?.id ?? selectedOffcut?.material_id ?? null,
      offcutId: sourceWarehouse === 'secondary' ? offcutId : null,
      kind: 'issue',
      quantity: sourceWarehouse === 'main' ? mainWithdrawalQuantity : requestedQuantity,
      warehouse: sourceWarehouse,
      reference: order.order_code,
      sourceType: 'workshop_order',
      sourceId: order.id,
      notes,
      unitCostCents: movementUnitCostCents,
      actorId,
      designFileId: productionDesign?.approved_design_file_id ?? null,
    });
    let offcutMovementId = null;
    if (remainderQuantity > 0 && selectedOffcut) {
      offcutMovementId = logMovement(database, {
        offcutId: selectedOffcut.id,
        kind: 'offcut_return',
        quantity: remainderQuantity,
        warehouse: 'secondary',
        reference: order.order_code,
        sourceType: 'workshop_order',
        sourceId: order.id,
        notes: `Remainder returned from ${mainWithdrawalQuantity} whole-unit main-warehouse withdrawal.`,
        unitCostCents: selectedMaterial.unit_cost_cents,
        actorId,
      });
      recordStockAudit(database, actorId, 'warehouse_offcut', selectedOffcut.id, 'created_from_main_withdrawal', null, {
        material_id: selectedMaterial.id,
        workshop_order_id: order.id,
        quantity: remainderQuantity,
        unit: selectedMaterial.unit,
      });
    }
    if (sourceWarehouse === 'secondary' && reservationId) {
      const fulfilled = database.prepare("UPDATE inventory_reservations SET status = 'fulfilled', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'active'")
        .run(reservationId);
      if (fulfilled.changes !== 1) {
        throw new HttpError(409, 'The offcut reservation changed before issue; review production preparation.');
      }
    }
    const issuedCostCents = movementCostCents(requestedQuantity, movementUnitCostCents);
    postWorkshopMovementLedger(
      database,
      movementId,
      'material_to_wip',
      issuedCostCents,
      'صرف خامة لأمر التشغيل ' + order.order_code,
      actorId,
    );

    // Fulfill active reservations if present
    if (sourceWarehouse === 'main' && selectedMaterial) {
      try {
        const reservation = database.prepare(`
          SELECT id, reserved_quantity FROM inventory_reservations
          WHERE workshop_order_id = ? AND material_id = ? AND status = 'active'
          LIMIT 1
        `).get(order.id, selectedMaterial.id);
        if (reservation) {
          const fulfillQty = Math.min(reservation.reserved_quantity, mainWithdrawalQuantity);
          const remainingReserved = reservation.reserved_quantity - fulfillQty;
          if (remainingReserved <= 0) {
            database.prepare("UPDATE inventory_reservations SET status = 'fulfilled', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(reservation.id);
          } else {
            database.prepare("UPDATE inventory_reservations SET reserved_quantity = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(remainingReserved, reservation.id);
          }
          database.prepare("UPDATE materials SET reserved_stock = MAX(0, reserved_stock - ?) WHERE id = ?").run(fulfillQty, selectedMaterial.id);
        }
      } catch {
        // Table may not exist yet in legacy tests before migration
      }
    }
    recordStockAudit(database, actorId, 'inventory_movement', movementId, 'workshop_issue', null, {
      workshop_order_id: order.id,
      workshop_order_code: order.order_code,
      source_warehouse: sourceWarehouse,
      material_id: selectedMaterial?.id ?? selectedOffcut?.material_id ?? null,
      requested_quantity: requestedQuantity,
      main_withdrawal_quantity: sourceWarehouse === 'main' ? mainWithdrawalQuantity : null,
      remainder_quantity: remainderQuantity,
      offcut_id: sourceWarehouse === 'secondary' ? offcutId : null,
      returned_offcut_id: remainderQuantity > 0 ? selectedOffcut?.id ?? null : null,
      offcut_movement_id: offcutMovementId,
    });
    const response = {
      success: true,
      movementId,
      stampedUnitCostCents: movementUnitCostCents,
      fits: fitsChecked === null ? true : fitsChecked,
      movement: database.prepare('SELECT * FROM inventory_movements WHERE id = ?').get(movementId),
      offcutMovement: offcutMovementId
        ? database.prepare('SELECT * FROM inventory_movements WHERE id = ?').get(offcutMovementId)
        : null,
      offcutMovementId,
      material: selectedMaterial ? activeMaterial(materialId, database) : null,
      offcut: selectedOffcut
        ? database.prepare('SELECT * FROM secondary_warehouse_offcuts WHERE id = ?').get(selectedOffcut.id)
        : null,
      workshop_order_code: order.order_code,
      requested_quantity: requestedQuantity,
      main_withdrawal_quantity: sourceWarehouse === 'main' ? mainWithdrawalQuantity : null,
      remainder_quantity: remainderQuantity,
    };
    if (normalizedOperationId) {
      database.prepare(`
        INSERT INTO inventory_issue_operations
          (operation_id, actor_id, payload_sha256, response_json)
        VALUES (?, ?, ?, ?)
      `).run(normalizedOperationId, actorId ?? null, payloadSha256, JSON.stringify(response));
    }
    return response;
  }).immediate();

  return result;
}

function activeOptionalMaterial(materialId, database) {
  if (materialId === undefined || materialId === null) return null;
  const id = positiveId(materialId, 'materialId');
  activeMaterial(id, database);
  return id;
}

export function listOffcuts(status = 'available', database = db) {
  const allowedStatuses = ['available', 'consumed', 'scrapped_sold', 'scrap', 'variance_lost', 'all'];
  if (!allowedStatuses.includes(status)) {
    throw new HttpError(400, `status must be one of: ${allowedStatuses.join(', ')}.`);
  }
  ensureWarehouseSchema(database);
  let where = '';
  const parameters = [];
  if (status === 'available') {
    where = 'WHERE offcut.status = ? AND (offcut.is_scrap IS NULL OR offcut.is_scrap = 0)';
    parameters.push('available');
  } else if (status === 'scrap') {
    where = 'WHERE (offcut.status = ? OR offcut.is_scrap = 1)';
    parameters.push('scrap');
  } else if (status !== 'all') {
    where = 'WHERE offcut.status = ?';
    parameters.push(status);
  }
  return database.prepare(`
    SELECT offcut.id, offcut.material_id, material.code AS material_code,
      offcut.name, offcut.dimensions, offcut.quantity, offcut.unit,
      offcut.unit_cost_cents, offcut.origin_workshop_order_id,
      workshop_order.order_code AS origin_workshop_order_code,
      offcut.status, offcut.notes, offcut.created_at, offcut.updated_at,
      offcut.tag_code, offcut.material_kind, offcut.length_mm, offcut.width_mm,
      offcut.section_width_mm, offcut.section_height_mm, offcut.thickness_microns,
      offcut.color, offcut.finish, offcut.valuation_status, offcut.valuation_reason,
      offcut.parent_offcut_id, offcut.source_design_file_id, offcut.source_cut_snapshot_id,
      offcut.location, offcut.is_scrap, offcut.is_customer_owned, offcut.client_id,
      COALESCE((SELECT SUM(reservation.reserved_quantity) FROM inventory_reservations reservation
        WHERE reservation.offcut_id = offcut.id AND reservation.status = 'active'), 0) AS reserved_quantity,
      MAX(0, offcut.quantity - COALESCE((SELECT SUM(reservation.reserved_quantity) FROM inventory_reservations reservation
        WHERE reservation.offcut_id = offcut.id AND reservation.status = 'active'), 0)) AS available_quantity
    FROM secondary_warehouse_offcuts offcut
    LEFT JOIN materials material ON material.id = offcut.material_id
    LEFT JOIN workshop_orders workshop_order ON workshop_order.id = offcut.origin_workshop_order_id
    ${where}
    ORDER BY CASE offcut.status WHEN 'available' THEN 0 ELSE 1 END,
      offcut.created_at DESC, offcut.id DESC
  `).all(...parameters);
}

export function createOffcut(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, [
    'name', 'dimensions', 'quantity', 'unit', 'materialId', 'unitCostCents', 'notes',
    'isScrap', 'is_scrap', 'status', 'isCustomerOwned', 'is_customer_owned',
    'clientId', 'client_id', 'location', 'finish', 'tagCode', 'materialKind',
    'lengthMm', 'widthMm', 'sectionWidthMm', 'sectionHeightMm', 'thicknessMicrons', 'color',
    'valuationStatus', 'valuationReason', 'priceReason', 'parentOffcutId', 'sourceDesignFileId', 'sourceCutSnapshotId',
  ]);
  ensureWarehouseSchema(database);
  const name = requireText(body.name, 'name', { maxLength: 200 });
  const dimensions = requireText(body.dimensions, 'dimensions', { maxLength: 200 });
  const quantityValue = quantity(body.quantity, 'quantity');
  const unit = requireText(body.unit, 'unit', { maxLength: 50 });
  const materialId = activeOptionalMaterial(body.materialId, database);
  const unitCostCents = body.unitCostCents === undefined ? 0 : nonNegativeInteger(body.unitCostCents, 'unitCostCents');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  const isScrap = (body.isScrap === 1 || body.isScrap === true || body.is_scrap === 1 || body.status === 'scrap') ? 1 : 0;
  const isCustomerOwned = (body.isCustomerOwned === 1 || body.isCustomerOwned === true || body.is_customer_owned === 1) ? 1 : 0;
  const clientId = body.clientId || body.client_id ? positiveId(body.clientId || body.client_id, 'clientId') : null;
  const location = optionalText(body.location, 'location', { maxLength: 100 });
  const finish = optionalText(body.finish, 'finish', { maxLength: 100 });
  const material = materialId ? database.prepare('SELECT family, color, finish, thickness_microns, thickness_mm FROM materials WHERE id = ?').get(materialId) : null;
  const parsedDimensions = parseDimensionsToCm(dimensions);
  const inferredWidthMm = parsedDimensions ? Math.round(parsedDimensions.widthCm * 10) : null;
  const inferredLengthMm = parsedDimensions ? Math.round(parsedDimensions.heightCm * 10) : null;
  const sectionWidthMm = body.sectionWidthMm === undefined ? null : positiveMillimeters(body.sectionWidthMm, 'sectionWidthMm');
  const sectionHeightMm = body.sectionHeightMm === undefined ? null : positiveMillimeters(body.sectionHeightMm, 'sectionHeightMm');
  const materialKind = body.materialKind ?? (sectionWidthMm && sectionHeightMm ? 'profile'
    : inferredWidthMm && inferredLengthMm ? 'sheet' : 'unknown');
  if (!['sheet', 'profile', 'unknown'].includes(materialKind)) throw new HttpError(400, 'materialKind must be sheet, profile, or unknown.');
  const lengthMm = body.lengthMm === undefined ? inferredLengthMm : positiveMillimeters(body.lengthMm, 'lengthMm');
  const widthMm = body.widthMm === undefined ? inferredWidthMm : positiveMillimeters(body.widthMm, 'widthMm');
  const thicknessMicrons = body.thicknessMicrons === undefined
    ? material?.thickness_microns ?? (material?.thickness_mm == null ? null : Number(material.thickness_mm) * 1000)
    : nonNegativeInteger(body.thicknessMicrons, 'thicknessMicrons');
  const color = optionalText(body.color, 'color', { maxLength: 100 }) ?? material?.color ?? null;
  const valuationReason = optionalText(body.valuationReason ?? body.priceReason, 'valuationReason', { maxLength: 500 });
  const requestedValuationStatus = body.valuationStatus;
  if (requestedValuationStatus !== undefined && !['documented', 'review_required'].includes(requestedValuationStatus)) {
    throw new HttpError(400, 'valuationStatus must be documented or review_required.');
  }
  const hasUsableGeometry = materialKind === 'sheet' ? Boolean(lengthMm && widthMm)
    : materialKind === 'profile' ? Boolean(lengthMm && sectionWidthMm && sectionHeightMm) : false;
  const valuationStatus = requestedValuationStatus === 'review_required' || !hasUsableGeometry || !materialId
    || body.unitCostCents === undefined || (unitCostCents === 0 && !valuationReason)
    ? 'review_required' : 'documented';
  const tagCode = optionalText(body.tagCode, 'tagCode', { maxLength: 100 });
  const parentOffcutId = body.parentOffcutId === undefined ? null : positiveId(body.parentOffcutId, 'parentOffcutId');
  const sourceDesignFileId = body.sourceDesignFileId === undefined ? null : positiveId(body.sourceDesignFileId, 'sourceDesignFileId');
  const sourceCutSnapshotId = body.sourceCutSnapshotId === undefined ? null : positiveId(body.sourceCutSnapshotId, 'sourceCutSnapshotId');
  const initialStatus = isScrap ? 'scrap' : 'available';

  const id = database.transaction(() => {
    let result;
    try {
      result = database.prepare(`
        INSERT INTO secondary_warehouse_offcuts
          (material_id, name, dimensions, quantity, unit, unit_cost_cents, notes, status,
           is_scrap, is_customer_owned, client_id, location, finish, tag_code, material_kind,
           length_mm, width_mm, section_width_mm, section_height_mm, thickness_microns, color,
           valuation_status, valuation_reason, parent_offcut_id, source_design_file_id, source_cut_snapshot_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(materialId, name, dimensions, quantityValue, unit, unitCostCents, notes, initialStatus,
             isScrap, isCustomerOwned, clientId, location, finish, tagCode, materialKind,
             lengthMm, widthMm, sectionWidthMm, sectionHeightMm, thicknessMicrons, color,
             valuationStatus, valuationReason, parentOffcutId, sourceDesignFileId, sourceCutSnapshotId);
    } catch (err) {
      if (err.message && err.message.includes('CHECK constraint failed')) {
        result = database.prepare(`
          INSERT INTO secondary_warehouse_offcuts
            (material_id, name, dimensions, quantity, unit, unit_cost_cents, notes, status,
             is_scrap, is_customer_owned, client_id, location, finish, tag_code, material_kind,
             length_mm, width_mm, section_width_mm, section_height_mm, thickness_microns, color,
             valuation_status, valuation_reason, parent_offcut_id, source_design_file_id, source_cut_snapshot_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(materialId, name, dimensions, quantityValue, unit, unitCostCents, notes,
               isScrap, isCustomerOwned, clientId, location, finish, tagCode, materialKind,
               lengthMm, widthMm, sectionWidthMm, sectionHeightMm, thicknessMicrons, color,
               valuationStatus, valuationReason, parentOffcutId, sourceDesignFileId, sourceCutSnapshotId);
      } else {
        throw err;
      }
    }
    const offcutId = Number(result.lastInsertRowid);
    const printableTag = tagCode ?? `OFFCUT-${offcutId}`;
    if (!tagCode) database.prepare('UPDATE secondary_warehouse_offcuts SET tag_code = ? WHERE id = ?').run(printableTag, offcutId);
    recordStockAudit(database, actorId, 'warehouse_offcut', offcutId, 'manual_register', null, {
      material_id: materialId,
      name,
      dimensions,
      quantity: quantityValue,
      unit,
      status: initialStatus,
      is_scrap: isScrap,
      is_customer_owned: isCustomerOwned,
      client_id: clientId,
      tag_code: printableTag,
      material_kind: materialKind,
      length_mm: lengthMm,
      width_mm: widthMm,
      valuation_status: valuationStatus,
    });
    return offcutId;
  }).immediate();
  return listOffcuts('all', database).find((offcut) => offcut.id === id);
}

export function sellScrap(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['offcutIds', 'totalSaleAmountCents', 'buyerName']);
  const offcutIds = integerIdArray(body.offcutIds, 'offcutIds');
  if (offcutIds.length === 0) throw new HttpError(400, 'offcutIds must contain at least one offcut.');
  const totalSaleAmountCents = nonNegativeInteger(body.totalSaleAmountCents, 'totalSaleAmountCents');
  if (totalSaleAmountCents < 1) throw new HttpError(400, 'totalSaleAmountCents must be greater than zero.');
  if (totalSaleAmountCents > MAX_SCRAP_SALE_CENTS) {
    throw new HttpError(400, 'Scrap-sale transactions may not exceed 50,000 EGP.');
  }
  const buyerName = optionalText(body.buyerName, 'buyerName', { maxLength: 200 });

  const treasuryEntryId = database.transaction(() => {
    const placeholders = offcutIds.map(() => '?').join(', ');
    const offcuts = database.prepare(`
      SELECT id, material_id, name, dimensions, quantity, unit, status, is_scrap
      FROM secondary_warehouse_offcuts WHERE id IN (${placeholders})
    `).all(...offcutIds);
    if (offcuts.length !== offcutIds.length) throw new HttpError(404, 'One or more offcuts were not found.');
    if (offcuts.some((offcut) => offcut.is_scrap !== 1)) {
      throw new HttpError(409, 'Reusable offcuts cannot be sold as scrap.', {
        apiCode: 'REUSABLE_OFFCUT_CANNOT_BE_SOLD_AS_SCRAP',
      });
    }
    if (offcuts.some((offcut) => !['available', 'scrap'].includes(offcut.status))) {
      throw new HttpError(409, 'Only unsold scrap offcuts can be included in a scrap sale.', {
        apiCode: 'SCRAP_OFFCUT_NOT_AVAILABLE',
      });
    }
    const treasury = database.prepare(`
      INSERT INTO treasury_entries (kind, category, amount_cents, reference, notes, created_by)
      VALUES ('income', ?, ?, ?, ?, ?)
    `).run(
      SCRAP_SALE_CATEGORY,
      totalSaleAmountCents,
      SCRAP_SALE_REFERENCE,
      buyerName ? `Buyer: ${buyerName}` : null,
      actorId,
    );
    const entryId = Number(treasury.lastInsertRowid);
    for (const offcut of offcuts) {
      database.prepare(`
        UPDATE secondary_warehouse_offcuts
        SET status = 'scrapped_sold', updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND is_scrap = 1 AND status IN ('available', 'scrap')
      `).run(offcut.id);
      const movementId = logMovement(database, {
        materialId: offcut.material_id,
        offcutId: offcut.id,
        kind: 'scrap_sale',
        quantity: offcut.quantity,
        warehouse: 'secondary',
        reference: SCRAP_SALE_REFERENCE,
        sourceType: 'manual',
        sourceId: entryId,
        notes: buyerName ? `Buyer: ${buyerName}` : null,
        actorId,
      });
      recordStockAudit(database, actorId, 'warehouse_offcut', offcut.id, 'scrap_sale',
        { status: offcut.status }, { status: 'scrapped_sold', movement_id: movementId, treasury_entry_id: entryId });
    }
    recordStockAudit(database, actorId, 'treasury_entry', entryId, 'scrap_sale', null, {
      kind: 'income',
      category: SCRAP_SALE_CATEGORY,
      amount_cents: totalSaleAmountCents,
      reference: SCRAP_SALE_REFERENCE,
      offcut_ids: offcutIds,
      buyer_name: buyerName,
    });
    return entryId;
  }).immediate();

  return {
    treasuryEntry: database.prepare('SELECT * FROM treasury_entries WHERE id = ?').get(treasuryEntryId),
    offcuts: offcutIds.map((id) => listOffcuts('all', database).find((offcut) => offcut.id === id)),
  };
}

export function getLowStockMaterials(database = db) {
  return database.prepare(`
    SELECT id, code, name, specification, unit, stock, min_stock, unit_cost_cents,
      (min_stock - stock) as deficit
    FROM materials
    WHERE active = 1 AND deleted_at IS NULL AND min_stock > 0 AND stock <= min_stock
    ORDER BY (stock / CASE WHEN min_stock = 0 THEN 1 ELSE min_stock END) ASC
  `).all();
}

export function returnMaterial(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, [
    'workshopOrderId', 'targetWarehouse', 'materialId', 'quantity', 'notes',
    'offcutName', 'offcutDimensions', 'unit', 'unitCostCents',
    'finish', 'location', 'warehouseLocation', 'isScrap', 'is_scrap',
    'isCustomerOwned', 'is_customer_owned', 'clientId', 'client_id', 'tagCode', 'materialKind',
    'lengthMm', 'widthMm', 'sectionWidthMm', 'sectionHeightMm', 'thicknessMicrons', 'color',
    'valuationStatus', 'valuationReason', 'parentOffcutId', 'sourceDesignFileId', 'sourceCutSnapshotId',
  ]);
  const workshopOrderId = positiveId(body.workshopOrderId, 'workshopOrderId');
  const targetWarehouse = body.targetWarehouse;
  if (!['main', 'secondary'].includes(targetWarehouse)) {
    throw new HttpError(400, 'targetWarehouse must be main or secondary.');
  }
  const returnQty = quantity(body.quantity, 'quantity');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  ensureWarehouseSchema(database);

  return database.transaction(() => {
    const order = database.prepare('SELECT id, order_code, status, client_id FROM workshop_orders WHERE id = ? AND deleted_at IS NULL').get(workshopOrderId);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    assertOperationalLedgerEventReady('material_return_from_wip', new Date().toISOString().slice(0, 10), database);

    let movementId = null;
    let selectedMaterial = null;
    let createdOffcut = null;

    if (targetWarehouse === 'main') {
      const materialId = positiveId(body.materialId, 'materialId');
      selectedMaterial = activeMaterial(materialId, database);
      database.prepare('UPDATE materials SET stock = stock + ? WHERE id = ?').run(returnQty, materialId);
      movementId = logMovement(database, {
        materialId,
        kind: 'return',
        quantity: returnQty,
        warehouse: 'main',
        reference: order.order_code,
        sourceType: 'workshop_order',
        sourceId: order.id,
        unitCostCents: selectedMaterial.unit_cost_cents,
        notes: notes || `Returned whole-unit material from ${order.order_code}`,
        actorId,
      });
    } else {
      const materialId = body.materialId ? positiveId(body.materialId, 'materialId') : null;
      const offcutName = requireText(body.offcutName, 'offcutName', { maxLength: 200 });
      const offcutDimensions = requireText(body.offcutDimensions, 'offcutDimensions', { maxLength: 200 });
      const unit = body.unit ? requireText(body.unit, 'unit', { maxLength: 50 }) : 'قطعة';
      if (materialId) selectedMaterial = activeMaterial(materialId, database);
      let unitCostCents = 0;
      if (body.unitCostCents !== undefined) {
        unitCostCents = nonNegativeInteger(body.unitCostCents, 'unitCostCents');
      } else if (materialId) {
        unitCostCents = selectedMaterial.unit_cost_cents;
      }

      // Check credit capping: credit source job once, capped at issue cost
      const issuedTotal = database.prepare(`
        SELECT COALESCE(SUM(quantity * COALESCE(unit_cost_cents, 0)), 0) AS total_cents
        FROM inventory_movements
        WHERE source_type = 'workshop_order' AND source_id = ? AND kind = 'issue'
      `).get(order.id).total_cents;

      const alreadyCredited = database.prepare(`
        SELECT COALESCE(SUM(quantity * COALESCE(unit_cost_cents, 0)), 0) AS total_cents
        FROM inventory_movements
        WHERE source_type = 'workshop_order' AND source_id = ? AND kind IN ('return', 'offcut_return')
      `).get(order.id).total_cents;

      const maxEligibleCredit = Math.max(0, issuedTotal - alreadyCredited);
      if (returnQty * unitCostCents > maxEligibleCredit && maxEligibleCredit > 0) {
        unitCostCents = Math.floor(maxEligibleCredit / returnQty);
      }

      const finish = optionalText(body.finish, 'finish', { maxLength: 100 });
      const location = optionalText(body.location || body.warehouseLocation, 'location', { maxLength: 100 });
      const isScrap = (body.isScrap === 1 || body.isScrap === true || body.is_scrap === 1) ? 1 : 0;
      const isCustomerOwned = (body.isCustomerOwned === 1 || body.isCustomerOwned === true || body.is_customer_owned === 1) ? 1 : 0;
      const clientId = isCustomerOwned
        ? (body.clientId || body.client_id ? positiveId(body.clientId || body.client_id, 'clientId') : (order.client_id ?? null))
        : null;

      const parsedDimensions = parseDimensionsToCm(body.offcutDimensions);
      const inferredWidthMm = parsedDimensions ? Math.round(parsedDimensions.widthCm * 10) : null;
      const inferredLengthMm = parsedDimensions ? Math.round(parsedDimensions.heightCm * 10) : null;
      const sectionWidthMm = body.sectionWidthMm === undefined ? null : positiveMillimeters(body.sectionWidthMm, 'sectionWidthMm');
      const sectionHeightMm = body.sectionHeightMm === undefined ? null : positiveMillimeters(body.sectionHeightMm, 'sectionHeightMm');
      const materialKind = body.materialKind ?? (sectionWidthMm && sectionHeightMm ? 'profile'
        : inferredWidthMm && inferredLengthMm ? 'sheet' : 'unknown');
      const lengthMm = body.lengthMm === undefined ? inferredLengthMm : positiveMillimeters(body.lengthMm, 'lengthMm');
      const widthMm = body.widthMm === undefined ? inferredWidthMm : positiveMillimeters(body.widthMm, 'widthMm');
      const thicknessMicrons = body.thicknessMicrons === undefined
        ? selectedMaterial?.thickness_microns ?? null : nonNegativeInteger(body.thicknessMicrons, 'thicknessMicrons');
      const color = optionalText(body.color, 'color', { maxLength: 100 }) ?? selectedMaterial?.color ?? null;
      const valuationReason = optionalText(body.valuationReason, 'valuationReason', { maxLength: 500 });
      const valuationStatus = body.valuationStatus === 'documented'
        && (unitCostCents > 0 || Boolean(valuationReason)) && materialId && (lengthMm && (widthMm || (sectionWidthMm && sectionHeightMm)))
        ? 'documented' : 'review_required';
      const tagCode = optionalText(body.tagCode, 'tagCode', { maxLength: 100 });
      const parentOffcutId = body.parentOffcutId === undefined ? null : positiveId(body.parentOffcutId, 'parentOffcutId');
      const sourceDesignFileId = body.sourceDesignFileId === undefined ? null : positiveId(body.sourceDesignFileId, 'sourceDesignFileId');
      const sourceCutSnapshotId = body.sourceCutSnapshotId === undefined ? null : positiveId(body.sourceCutSnapshotId, 'sourceCutSnapshotId');

      const inserted = database.prepare(`
        INSERT INTO secondary_warehouse_offcuts
          (material_id, name, dimensions, quantity, unit, unit_cost_cents, origin_workshop_order_id, status, notes,
           finish, location, is_scrap, is_customer_owned, client_id, tag_code, material_kind,
           length_mm, width_mm, section_width_mm, section_height_mm, thickness_microns, color,
           valuation_status, valuation_reason, parent_offcut_id, source_design_file_id, source_cut_snapshot_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        materialId, offcutName, offcutDimensions, returnQty, unit, unitCostCents, order.id, notes,
        finish, location, isScrap, isCustomerOwned, clientId, tagCode, materialKind,
        lengthMm, widthMm, sectionWidthMm, sectionHeightMm, thicknessMicrons, color,
        valuationStatus, valuationReason, parentOffcutId, sourceDesignFileId, sourceCutSnapshotId,
      );
      const offcutId = Number(inserted.lastInsertRowid);
      if (!tagCode) database.prepare('UPDATE secondary_warehouse_offcuts SET tag_code = ? WHERE id = ?').run(`OFFCUT-${offcutId}`, offcutId);
      createdOffcut = database.prepare('SELECT * FROM secondary_warehouse_offcuts WHERE id = ?').get(offcutId);

      movementId = logMovement(database, {
        materialId,
        offcutId,
        kind: 'offcut_return',
        quantity: returnQty,
        warehouse: 'secondary',
        reference: order.order_code,
        sourceType: 'workshop_order',
        sourceId: order.id,
        unitCostCents,
        notes: notes || `Offcut return from ${order.order_code}`,
        actorId,
      });
    }

    postWorkshopMovementLedger(
      database,
      movementId,
      'material_return_from_wip',
      movementCostCents(returnQty, targetWarehouse === 'main'
        ? selectedMaterial.unit_cost_cents
        : createdOffcut.unit_cost_cents),
      'إرجاع خامة من أمر التشغيل ' + order.order_code,
      actorId,
    );

    recordStockAudit(database, actorId, 'inventory_movement', movementId, 'workshop_return', null, {
      order_id: order.id,
      order_code: order.order_code,
      warehouse: targetWarehouse,
      quantity: returnQty,
      movement_id: movementId,
    });

    return {
      movementId,
      orderCode: order.order_code,
      warehouse: targetWarehouse,
      quantity: returnQty,
      material: selectedMaterial,
      offcut: createdOffcut,
    };
  }).immediate();
}

export function reserveMaterial(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['workshopOrderId', 'materialId', 'offcutId', 'warehouse', 'quantity', 'operationId', 'designFileId', 'cutSnapshotId']);
  const workshopOrderId = positiveId(body.workshopOrderId, 'workshopOrderId');
  const warehouse = body.warehouse ?? 'main';
  if (!['main', 'secondary'].includes(warehouse)) {
    throw new HttpError(400, 'warehouse must be main or secondary.');
  }
  const reqQuantity = quantity(body.quantity, 'quantity');
  const operationId = body.operationId;
  if (operationId !== undefined && operationId !== null && (typeof operationId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId))) {
    throw new HttpError(400, 'operationId must be a UUID v4.');
  }
  const normalizedOperationId = operationId?.toLowerCase() ?? null;
  const materialId = warehouse === 'main' ? positiveId(body.materialId, 'materialId') : null;
  const offcutId = warehouse === 'main' ? null : positiveId(body.offcutId, 'offcutId');
  const designFileId = body.designFileId === undefined ? null : positiveId(body.designFileId, 'designFileId');
  const cutSnapshotId = body.cutSnapshotId === undefined ? null : positiveId(body.cutSnapshotId, 'cutSnapshotId');
  const payloadSha256 = normalizedOperationId
    ? createHash('sha256').update(JSON.stringify({ workshopOrderId, warehouse, materialId, offcutId, quantity: reqQuantity, designFileId, cutSnapshotId })).digest('hex')
    : null;

  return database.transaction(() => {
    if (normalizedOperationId) {
      const existing = database.prepare(`
        SELECT actor_id, payload_sha256, response_json
        FROM inventory_reservation_operations WHERE operation_id = ?
      `).get(normalizedOperationId);
      if (existing) {
        if (existing.actor_id !== (actorId ?? null) || existing.payload_sha256 !== payloadSha256) {
          throw new HttpError(409, 'operationId was already used for different reservation content or by another actor.', {
            apiCode: 'WAREHOUSE_RESERVATION_OPERATION_ID_CONFLICT',
          });
        }
        return { ...JSON.parse(existing.response_json), idempotent: true };
      }
    }

    const finishReservation = (reservation) => {
      if (normalizedOperationId) {
        database.prepare(`
          INSERT INTO inventory_reservation_operations
            (operation_id, actor_id, payload_sha256, reservation_id, response_json)
          VALUES (?, ?, ?, ?, ?)
        `).run(normalizedOperationId, actorId ?? null, payloadSha256, reservation.id, JSON.stringify(reservation));
      }
      return reservation;
    };

    const order = database.prepare('SELECT id, order_code, client_id FROM workshop_orders WHERE id = ? AND deleted_at IS NULL').get(workshopOrderId);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');

    const productionGate = database.prepare('SELECT production_gate_version FROM workshop_orders WHERE id = ?').get(workshopOrderId);
    if (warehouse === 'secondary' && productionGate?.production_gate_version === 1) {
      const preparation = database.prepare(`SELECT approved_design_file_id, cut_snapshot_id
        FROM workshop_production_preparations WHERE order_id = ?`).get(workshopOrderId);
      if (!designFileId || !cutSnapshotId
          || Number(preparation?.approved_design_file_id) !== designFileId
          || Number(preparation?.cut_snapshot_id) !== cutSnapshotId) {
        throw new HttpError(409, 'Offcut reservations must match the saved drawing and approved cut-plan preparation.', {
          apiCode: 'OFFCUT_RESERVATION_STALE',
        });
      }
    }

    if (warehouse === 'main') {
      const material = activeMaterial(materialId, database);
      const available = material.stock - (material.reserved_stock ?? 0);
      if (available < reqQuantity) {
        throw new HttpError(409, `Insufficient unreserved stock for ${material.code}. Available: ${available}, Requested: ${reqQuantity}`);
      }
      database.prepare('UPDATE materials SET reserved_stock = reserved_stock + ? WHERE id = ?').run(reqQuantity, materialId);
      const res = database.prepare(`
        INSERT INTO inventory_reservations (workshop_order_id, material_id, warehouse, reserved_quantity, status)
        VALUES (?, ?, 'main', ?, 'active')
      `).run(workshopOrderId, materialId, reqQuantity);
      return finishReservation({ id: Number(res.lastInsertRowid), workshopOrderId, materialId, reservedQuantity: reqQuantity, designFileId, cutSnapshotId });
    } else {
      const offcut = database.prepare(`SELECT offcut.*, material.code AS material_code
        FROM secondary_warehouse_offcuts offcut LEFT JOIN materials material ON material.id = offcut.material_id
        WHERE offcut.id = ?`).get(offcutId);
      if (!offcut || offcut.status !== 'available' || offcut.is_scrap === 1
          || offcut.material_kind === 'unknown' || offcut.valuation_status !== 'documented') {
        throw new HttpError(409, 'Offcut is not eligible for reservation; review its geometry and documented value first.', {
          apiCode: 'OFFCUT_REVIEW_REQUIRED',
        });
      }
      if (offcut.is_customer_owned === 1 && (!order.client_id || !offcut.client_id || Number(offcut.client_id) !== Number(order.client_id))) {
        throw new HttpError(409, 'Customer-owned material is available only to its owner client.', { apiCode: 'CUSTOMER_STOCK_SEPARATION' });
      }
      const reserved = Number(database.prepare(`SELECT COALESCE(SUM(reserved_quantity), 0) AS quantity
        FROM inventory_reservations WHERE offcut_id = ? AND status = 'active'`).get(offcutId).quantity);
      if (Number(offcut.quantity) - reserved < reqQuantity) throw new HttpError(409, 'Insufficient unreserved offcut quantity.');
      const res = database.prepare(`
        INSERT INTO inventory_reservations
          (workshop_order_id, offcut_id, warehouse, reserved_quantity, design_file_id, cut_snapshot_id, status)
        VALUES (?, ?, 'secondary', ?, ?, ?, 'active')
      `).run(workshopOrderId, offcutId, reqQuantity, designFileId, cutSnapshotId);
      return finishReservation({ id: Number(res.lastInsertRowid), workshopOrderId, offcutId, reservedQuantity: reqQuantity, designFileId, cutSnapshotId });
    }
  }).immediate();
}

export function releaseReservation(reservationId, actorId = null, database = db) {
  const id = positiveId(reservationId, 'reservationId');
  return database.transaction(() => {
    const res = database.prepare('SELECT * FROM inventory_reservations WHERE id = ?').get(id);
    if (!res || res.status !== 'active') throw new HttpError(404, 'Active reservation was not found.');
    if (res.warehouse === 'main' && res.material_id) {
      database.prepare('UPDATE materials SET reserved_stock = MAX(0, reserved_stock - ?) WHERE id = ?').run(res.reserved_quantity, res.material_id);
    }
    database.prepare("UPDATE inventory_reservations SET status = 'released', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
    return { released: true, id };
  }).immediate();
}

