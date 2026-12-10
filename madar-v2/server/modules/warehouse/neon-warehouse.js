import { createHash } from 'node:crypto';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import {
  assertOperationalLedgerEventReadyNeon,
  postOperationalLedgerEventNeon,
} from '../finance/neon-operational-ledger.js';
import {
  materialDimensionReviewRequired,
  materialDimensionsOf,
  normalizeCatalogConfig,
  normalizeCatalogVariant,
  parseDimensionsToCm,
} from './service.js';
import {
  allowOnlyKeys,
  HttpError,
  nonNegativeInteger,
  optionalText,
  positiveId,
  requireObject,
  requireText,
} from '../http.js';

const MAX_QUANTITY = 1_000_000_000_000;
const ITEM_KINDS = ['panel', 'profile', 'consumable', 'other'];

function quantity(value, label, { allowZero = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value > MAX_QUANTITY
      || (allowZero ? value < 0 : value <= 0)) {
    throw new HttpError(400, `${label} must be a ${allowZero ? 'non-negative' : 'positive'} finite quantity.`);
  }
  return value;
}

function materialCode(value) {
  const code = requireText(value, 'code', { maxLength: 64 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(code)) {
    throw new HttpError(400, 'code may contain only letters, numbers, dots, underscores, and hyphens.');
  }
  return code;
}

function categoryRow(row) {
  return {
    ...row,
    id: Number(row.id),
    has_grades: Number(row.has_grades ?? 0),
    tracks_length: Number(row.tracks_length ?? 0),
    tracks_width: Number(row.tracks_width ?? 0),
    tracks_thickness: Number(row.tracks_thickness ?? 0),
    tracks_color: Number(row.tracks_color ?? 0),
    tracks_finish: Number(row.tracks_finish ?? 0),
    active: Number(row.active ?? 0),
    created_at: toIsoString(row.created_at),
    updated_at: toIsoString(row.updated_at),
    custom_fields: JSON.parse(row.custom_fields_json || '[]'),
  };
}

function normalizeMaterialCategory(input) {
  const body = requireObject(input);
  allowOnlyKeys(body, [
    'name', 'itemKind', 'stockUnit', 'hasGrades', 'tracksLength', 'tracksWidth',
    'tracksThickness', 'tracksColor', 'tracksFinish', 'dimensionUnit', 'customFields',
  ]);
  const name = requireText(body.name, 'name', { maxLength: 120 });
  const itemKind = body.itemKind ?? 'other';
  if (!ITEM_KINDS.includes(itemKind)) throw new HttpError(400, `itemKind must be one of: ${ITEM_KINDS.join(', ')}.`);
  const stockUnit = requireText(body.stockUnit ?? 'قطعة', 'stockUnit', { maxLength: 40 });
  const dimensionUnit = body.dimensionUnit === undefined || body.dimensionUnit === null
    ? 'mm'
    : requireText(body.dimensionUnit, 'dimensionUnit', { maxLength: 20 });
  const customFields = Array.isArray(body.customFields) ? body.customFields : [];
  return {
    name,
    itemKind,
    stockUnit,
    hasGrades: Boolean(body.hasGrades),
    tracksLength: Boolean(body.tracksLength),
    tracksWidth: Boolean(body.tracksWidth),
    tracksThickness: Boolean(body.tracksThickness),
    tracksColor: Boolean(body.tracksColor),
    tracksFinish: Boolean(body.tracksFinish),
    dimensionUnit,
    customFields,
  };
}

export async function listMaterialsNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const materials = await executor.query(
    `SELECT materials.id, materials.code, materials.name, materials.specification, materials.unit,
       materials.stock, COALESCE(materials.reserved_stock, 0) AS reserved_stock,
       COALESCE(materials.weighted_average_cost_cents, materials.unit_cost_cents, 0) AS weighted_average_cost_cents,
       COALESCE(materials.replacement_cost_cents, materials.unit_cost_cents, 0) AS replacement_cost_cents,
       materials.min_stock, materials.unit_cost_cents, materials.active, materials.created_at,
       materials.catalog_id, materials.grade_label,
       catalogs.name AS catalog_name, catalogs.category AS catalog_category,
       catalogs.category_id, catalogs.custom_fields_json AS catalog_custom_fields_json,
       materials.custom_attributes_json,
       catalogs.item_kind, catalogs.has_grades, catalogs.tracks_length, catalogs.tracks_width,
       catalogs.tracks_thickness, catalogs.tracks_color, catalogs.tracks_finish,
       catalogs.dimension_unit,
       materials.family, materials.sku, materials.type, materials.color, materials.finish,
       materials.thickness_mm, materials.thickness_microns, materials.width_mm, materials.height_mm, materials.barcode
     FROM materials
     LEFT JOIN material_catalogs catalogs ON catalogs.id = materials.catalog_id
     WHERE materials.active = 1 AND materials.deleted_at IS NULL
     ORDER BY lower(COALESCE(catalogs.category, materials.family, 'مواد عامة')),
       lower(COALESCE(catalogs.name, materials.name)), lower(COALESCE(materials.grade_label, '')),
       lower(materials.code), materials.id`,
  );

  const [matRefs, catRefs] = await Promise.all([
    executor.query(
      `SELECT material_id, list_key, grade_1_price_cents, grade_2_price_cents,
         grade_3_price_cents, currency, price_unit, effective_date, sheet_weight_grams,
         source_document, source_page, tax_included
       FROM material_reference_prices
       WHERE material_id IN (SELECT id FROM materials WHERE active = 1 AND deleted_at IS NULL)
       ORDER BY effective_date DESC, id DESC`,
    ),
    executor.query(
      `SELECT catalog_id, grade_label, list_key, price_cents, currency, price_unit,
         effective_date, source_document, source_page
       FROM material_catalog_reference_prices
       WHERE catalog_id IN (SELECT id FROM material_catalogs WHERE active = 1)
       ORDER BY effective_date DESC, id DESC`,
    ),
  ]);

  const referencesByMaterial = new Map();
  for (const ref of matRefs) {
    const id = Number(ref.material_id);
    if (!referencesByMaterial.has(id)) referencesByMaterial.set(id, []);
    referencesByMaterial.get(id).push({ ...ref, material_id: id });
  }
  const referencesByCatalog = new Map();
  for (const ref of catRefs) {
    const id = Number(ref.catalog_id);
    if (!referencesByCatalog.has(id)) referencesByCatalog.set(id, []);
    referencesByCatalog.get(id).push({ ...ref, catalog_id: id });
  }

  return materials.map((m) => {
    const id = Number(m.id);
    const catalogId = m.catalog_id === null ? null : Number(m.catalog_id);
    const stock = Number(m.stock ?? 0);
    const minStock = Number(m.min_stock ?? 0);
    const normalized = {
      ...m,
      id,
      catalog_id: catalogId,
      category_id: m.category_id === null ? null : Number(m.category_id),
      stock,
      reserved_stock: Number(m.reserved_stock ?? 0),
      min_stock: minStock,
      unit_cost_cents: Number(m.unit_cost_cents ?? 0),
      weighted_average_cost_cents: Number(m.weighted_average_cost_cents ?? 0),
      replacement_cost_cents: Number(m.replacement_cost_cents ?? 0),
      active: Number(m.active ?? 0),
      created_at: toIsoString(m.created_at),
      custom_attributes: JSON.parse(m.custom_attributes_json || '{}'),
      custom_field_definitions: JSON.parse(m.catalog_custom_fields_json || '[]'),
      reference_prices: referencesByMaterial.get(id) ?? [],
      catalog_reference_prices: catalogId ? (referencesByCatalog.get(catalogId) ?? []) : [],
      is_low_stock: stock <= minStock,
    };
    normalized.dimensions = materialDimensionsOf(normalized);
    normalized.dimension_review_required = materialDimensionReviewRequired(normalized);
    return normalized;
  });
}

export async function getLowStockMaterialsNeon(executor = pgExecutor) {
  const all = await listMaterialsNeon(executor);
  return all.filter((m) => m.stock <= m.min_stock);
}

export async function listMaterialCategoriesNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query('SELECT * FROM material_categories WHERE active = 1 ORDER BY lower(name), id');
  return rows.map(categoryRow);
}

export async function createMaterialCategoryNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const category = normalizeMaterialCategory(input);
  try {
    return await withTransaction(executor, async (tx) => {
      const created = await tx.queryOne(
        `INSERT INTO material_categories (
           name, item_kind, stock_unit, has_grades, tracks_length, tracks_width,
           tracks_thickness, tracks_color, tracks_finish, dimension_unit, custom_fields_json, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          category.name, category.itemKind, category.stockUnit, Number(category.hasGrades),
          Number(category.tracksLength), Number(category.tracksWidth), Number(category.tracksThickness),
          Number(category.tracksColor), Number(category.tracksFinish), category.dimensionUnit,
          JSON.stringify(category.customFields), actorId,
        ],
      );
      await recordAuditAsync({
        tx,
        actorId,
        action: 'create',
        entityType: 'material_category',
        entityId: String(created.id),
        newValues: category,
      });
      return categoryRow(created);
    });
  } catch (error) {
    if (error.code === '23505') throw new HttpError(409, 'A material category with this name already exists.');
    throw error;
  }
}

export async function updateMaterialCategoryNeon(categoryIdValue, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const categoryId = positiveId(categoryIdValue, 'categoryId');
  const existing = await executor.queryOne('SELECT * FROM material_categories WHERE id = $1 AND active = 1', [categoryId]);
  if (!existing) throw new HttpError(404, 'Active material category was not found.');
  const category = normalizeMaterialCategory(input);
  try {
    const updated = await withTransaction(executor, async (tx) => {
      const row = await tx.queryOne(
        `UPDATE material_categories SET name = $1, item_kind = $2, stock_unit = $3, has_grades = $4,
           tracks_length = $5, tracks_width = $6, tracks_thickness = $7, tracks_color = $8, tracks_finish = $9,
           dimension_unit = $10, custom_fields_json = $11, updated_at = NOW() WHERE id = $12
         RETURNING *`,
        [
          category.name, category.itemKind, category.stockUnit, Number(category.hasGrades),
          Number(category.tracksLength), Number(category.tracksWidth), Number(category.tracksThickness),
          Number(category.tracksColor), Number(category.tracksFinish), category.dimensionUnit,
          JSON.stringify(category.customFields), categoryId,
        ],
      );
      if (existing.name !== category.name) {
        await tx.execute('UPDATE material_catalogs SET category = $1 WHERE category_id = $2', [category.name, categoryId]);
        await tx.execute(
          'UPDATE materials SET family = $1 WHERE catalog_id IN (SELECT id FROM material_catalogs WHERE category_id = $2)',
          [category.name, categoryId],
        );
      }
      await recordAuditAsync({
        tx,
        actorId,
        action: 'update',
        entityType: 'material_category',
        entityId: String(categoryId),
        oldValues: categoryRow(existing),
        newValues: category,
      });
      return row;
    });
    return categoryRow(updated);
  } catch (error) {
    if (error.code === '23505') throw new HttpError(409, 'A material category with this name already exists.');
    throw error;
  }
}

export async function createMaterialNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['code', 'name', 'specification', 'unit', 'stock', 'minStock', 'unitCostCents', 'replacementCostCents', 'isCustomerOwned', 'clientId']);
  const code = materialCode(body.code);
  const name = requireText(body.name, 'name', { maxLength: 200 });
  const specification = optionalText(body.specification, 'specification', { maxLength: 500 });
  const unit = requireText(body.unit, 'unit', { maxLength: 40 });
  const stock = body.stock === undefined ? 0 : quantity(body.stock, 'stock', { allowZero: true });
  if (!Number.isInteger(stock)) throw new HttpError(400, 'Main-warehouse stock must be a whole-unit integer.');
  const minStock = body.minStock === undefined ? 0 : quantity(body.minStock, 'minStock', { allowZero: true });
  const unitCostCents = body.unitCostCents === undefined ? 0 : nonNegativeInteger(body.unitCostCents, 'unitCostCents');
  const replacementCostCents = body.replacementCostCents === undefined ? unitCostCents : nonNegativeInteger(body.replacementCostCents, 'replacementCostCents');
  const isCustomerOwned = body.isCustomerOwned ? 1 : 0;
  const clientId = body.clientId ? positiveId(body.clientId, 'clientId') : null;

  try {
    return await withTransaction(executor, async (tx) => {
      const created = await tx.queryOne(
        `INSERT INTO materials
          (code, name, specification, unit, stock, min_stock, unit_cost_cents,
           weighted_average_cost_cents, replacement_cost_cents, is_customer_owned, client_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id, code, name, specification, unit, stock, reserved_stock, min_stock,
           unit_cost_cents, weighted_average_cost_cents, replacement_cost_cents, active, created_at`,
        [code, name, specification, unit, stock, minStock, unitCostCents, unitCostCents, replacementCostCents, isCustomerOwned, clientId],
      );
      await recordAuditAsync({
        tx,
        actorId,
        action: 'create',
        entityType: 'material',
        entityId: String(created.id),
        newValues: { code, name, unit, stock, minStock, unitCostCents },
      });
      return {
        ...created,
        id: Number(created.id),
        stock: Number(created.stock),
        reserved_stock: Number(created.reserved_stock ?? 0),
        min_stock: Number(created.min_stock),
        unit_cost_cents: Number(created.unit_cost_cents),
        weighted_average_cost_cents: Number(created.weighted_average_cost_cents),
        replacement_cost_cents: Number(created.replacement_cost_cents),
        active: Number(created.active),
        created_at: toIsoString(created.created_at),
      };
    });
  } catch (error) {
    if (error.code === '23505') throw new HttpError(409, 'That material code is already in use.');
    throw error;
  }
}

export async function updateMaterialReplacementCostNeon(materialId, replacementCostCents, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(materialId, 'materialId');
  const costCents = nonNegativeInteger(replacementCostCents, 'replacementCostCents');

  return withTransaction(executor, async (tx) => {
    const material = await tx.queryOne('SELECT * FROM materials WHERE id = $1 AND active = 1 AND deleted_at IS NULL', [id]);
    if (!material) throw new HttpError(404, 'Active material was not found.');
    const oldCost = Number(material.replacement_cost_cents ?? material.unit_cost_cents ?? 0);
    const updated = await tx.queryOne(
      'UPDATE materials SET replacement_cost_cents = $1 WHERE id = $2 RETURNING *',
      [costCents, id],
    );
    await recordAuditAsync({
      tx,
      actorId,
      action: 'update_replacement_cost',
      entityType: 'material',
      entityId: String(id),
      oldValues: { replacement_cost_cents: oldCost },
      newValues: { replacement_cost_cents: costCents },
    });
    return {
      materialId: Number(updated.id),
      id: Number(updated.id),
      code: updated.code,
      name: updated.name,
      stock: Number(updated.stock),
      unit_cost_cents: Number(updated.unit_cost_cents),
      weighted_average_cost_cents: Number(updated.weighted_average_cost_cents ?? updated.unit_cost_cents ?? 0),
      replacement_cost_cents: Number(updated.replacement_cost_cents),
    };
  });
}

export async function getMaterialCostFiguresNeon(materialId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(materialId, 'materialId');
  const material = await executor.queryOne('SELECT * FROM materials WHERE id = $1 AND deleted_at IS NULL', [id]);
  if (!material) throw new HttpError(404, 'Material was not found.');
  return {
    materialId: Number(material.id),
    id: Number(material.id),
    code: material.code,
    name: material.name,
    unit: material.unit,
    stock: Number(material.stock),
    unit_cost_cents: Number(material.unit_cost_cents),
    weighted_average_cost_cents: Number(material.weighted_average_cost_cents ?? material.unit_cost_cents ?? 0),
    replacement_cost_cents: Number(material.replacement_cost_cents ?? material.unit_cost_cents ?? 0),
  };
}

export async function listMovementsNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(
    `SELECT movement.id, movement.material_id, movement.offcut_id,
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
     LIMIT 100`,
  );
  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    material_id: r.material_id === null ? null : Number(r.material_id),
    offcut_id: r.offcut_id === null ? null : Number(r.offcut_id),
    quantity: Number(r.quantity),
    source_id: r.source_id === null ? null : Number(r.source_id),
    created_by: r.created_by === null ? null : Number(r.created_by),
    design_file_id: r.design_file_id === null ? null : Number(r.design_file_id),
    created_at: toIsoString(r.created_at),
  }));
}

export async function listOffcutsNeon(status = 'available', executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const allowedStatuses = ['available', 'consumed', 'scrapped_sold', 'scrap', 'variance_lost', 'all'];
  if (!allowedStatuses.includes(status)) {
    throw new HttpError(400, `status must be one of: ${allowedStatuses.join(', ')}.`);
  }
  let where = '';
  const parameters = [];
  if (status === 'available') {
    where = 'WHERE offcut.status = $1 AND (offcut.is_scrap IS NULL OR offcut.is_scrap = 0)';
    parameters.push('available');
  } else if (status === 'scrap') {
    where = 'WHERE (offcut.status = $1 OR offcut.is_scrap = 1)';
    parameters.push('scrap');
  } else if (status !== 'all') {
    where = 'WHERE offcut.status = $1';
    parameters.push(status);
  }
  const rows = await executor.query(
    `SELECT offcut.id, offcut.material_id, material.code AS material_code,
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
       GREATEST(0, offcut.quantity - COALESCE((SELECT SUM(reservation.reserved_quantity) FROM inventory_reservations reservation
         WHERE reservation.offcut_id = offcut.id AND reservation.status = 'active'), 0)) AS available_quantity
     FROM secondary_warehouse_offcuts offcut
     LEFT JOIN materials material ON material.id = offcut.material_id
     LEFT JOIN workshop_orders workshop_order ON workshop_order.id = offcut.origin_workshop_order_id
     ${where}
     ORDER BY CASE offcut.status WHEN 'available' THEN 0 ELSE 1 END,
       offcut.created_at DESC, offcut.id DESC`,
    parameters,
  );
  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    material_id: r.material_id === null ? null : Number(r.material_id),
    quantity: Number(r.quantity),
    unit_cost_cents: Number(r.unit_cost_cents ?? 0),
    origin_workshop_order_id: r.origin_workshop_order_id === null ? null : Number(r.origin_workshop_order_id),
    reserved_quantity: Number(r.reserved_quantity ?? 0),
    available_quantity: Number(r.available_quantity ?? 0),
    created_at: toIsoString(r.created_at),
    updated_at: toIsoString(r.updated_at),
  }));
}

const SCRAP_SALE_CATEGORY = 'بيع خرده';
const SCRAP_SALE_REFERENCE = 'SCRAP-SALE';
const MAX_SCRAP_SALE_CENTS = 5_000_000;

function positiveMillimeters(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100_000) {
    throw new HttpError(400, `${label} must be a positive millimeter measurement.`);
  }
  return Math.round(value);
}

function integerIdArray(value, label) {
  if (!Array.isArray(value)) throw new HttpError(400, `${label} must be an array.`);
  const ids = value.map((item, idx) => positiveId(item, `${label}[${idx}]`));
  return Array.from(new Set(ids));
}

function movementCostCents(quantityValue, unitCostCents) {
  const amount = Math.round(quantityValue * Number(unitCostCents ?? 0));
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new HttpError(409, 'Workshop movement cost exceeds the safe integer-cents range.');
  }
  return amount;
}

async function activeMaterialNeon(materialId, executor) {
  const row = await executor.queryOne(
    'SELECT * FROM materials WHERE id = $1 AND active = 1 AND deleted_at IS NULL',
    [Number(materialId)],
  );
  if (!row) throw new HttpError(404, 'Active material was not found.');
  return {
    ...row,
    id: Number(row.id),
    stock: Number(row.stock),
    reserved_stock: Number(row.reserved_stock ?? 0),
    unit_cost_cents: Number(row.unit_cost_cents ?? 0),
    is_customer_owned: Number(row.is_customer_owned ?? 0),
    client_id: row.client_id === null ? null : Number(row.client_id),
    thickness_microns: row.thickness_microns === null ? null : Number(row.thickness_microns),
    thickness_mm: row.thickness_mm === null ? null : Number(row.thickness_mm),
  };
}

async function activeOptionalMaterialNeon(materialId, executor) {
  if (materialId === undefined || materialId === null) return null;
  const id = positiveId(materialId, 'materialId');
  await activeMaterialNeon(id, executor);
  return id;
}

async function activeWorkshopOrderNeon(orderId, executor) {
  const order = await executor.queryOne(
    `SELECT id, order_code, status, client_id, inventory_mode, production_gate_version
     FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL`,
    [Number(orderId)],
  );
  if (!order) throw new HttpError(404, 'Workshop order was not found.');
  if (order.inventory_mode === 'catalog_only') {
    throw new HttpError(409, 'This workshop order is catalog-only and cannot issue warehouse stock.', {
      apiCode: 'CATALOG_ONLY_ORDER_NO_STOCK_MOVEMENTS',
    });
  }
  return {
    ...order,
    id: Number(order.id),
    client_id: order.client_id === null ? null : Number(order.client_id),
    production_gate_version: Number(order.production_gate_version ?? 0),
  };
}

async function logMovementNeon(tx, {
  materialId = null,
  offcutId = null,
  kind,
  quantity: qty,
  warehouse,
  reference = null,
  sourceType = null,
  sourceId = null,
  notes = null,
  unitCostCents = null,
  actorId = null,
  designFileId = null,
}) {
  const row = await tx.queryOne(
    `INSERT INTO inventory_movements
       (material_id, offcut_id, kind, quantity, warehouse, reference, source_type, source_id,
        notes, unit_cost_cents, created_by, design_file_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING id`,
    [
      materialId,
      offcutId,
      kind,
      qty,
      warehouse,
      reference,
      sourceType,
      sourceId === null ? null : String(sourceId),
      notes,
      unitCostCents,
      actorId,
      designFileId,
    ],
  );
  return Number(row.id);
}

async function postWorkshopMovementLedgerNeon(tx, movementId, eventKey, amountCents, description, actorId) {
  if (amountCents < 1) return null;
  const row = await tx.queryOne(
    'SELECT created_at::date::text AS entry_date FROM inventory_movements WHERE id = $1',
    [movementId],
  );
  return postOperationalLedgerEventNeon({
    eventKey,
    sourceId: movementId,
    sourceKey: `${eventKey}:movement:${movementId}`,
    entryDate: row.entry_date,
    description,
    actorId,
    amounts: { amountCents },
  }, tx);
}

async function assertCatalogIdentityAvailableNeon(tx, { sku, barcode }) {
  if (sku) {
    const existing = await tx.queryOne('SELECT id FROM materials WHERE LOWER(sku) = LOWER($1) LIMIT 1', [sku]);
    if (existing) throw new HttpError(409, 'Material code, SKU, or barcode is already in use.');
  }
  if (barcode) {
    const existing = await tx.queryOne('SELECT id FROM materials WHERE LOWER(barcode) = LOWER($1) LIMIT 1', [barcode]);
    if (existing) throw new HttpError(409, 'Material code, SKU, or barcode is already in use.');
  }
}

async function insertCatalogVariantNeon(tx, catalogId, config, variant, actorId) {
  await assertCatalogIdentityAvailableNeon(tx, { sku: variant.sku, barcode: variant.barcode });
  const created = await tx.queryOne(
    `INSERT INTO materials (
       code, name, specification, unit, stock, min_stock, unit_cost_cents,
       weighted_average_cost_cents, replacement_cost_cents, family, sku, type, color,
       finish, barcode, width_mm, height_mm, thickness_mm, thickness_microns,
       catalog_id, grade_label, custom_attributes_json
     ) VALUES ($1, $2, $3, $4, 0, $5, 0, 0, 0, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     RETURNING id`,
    [
      variant.code, config.name, variant.specification, config.stockUnit, variant.minStock,
      config.category, variant.sku, config.itemKind, variant.color, variant.finish,
      variant.barcode, variant.widthMm, variant.heightMm, variant.thicknessMm,
      variant.thicknessMicrons, catalogId, variant.gradeLabel, JSON.stringify(variant.customAttributes),
    ],
  );
  const materialId = Number(created.id);
  if (variant.referencePriceCents !== null) {
    await tx.execute(
      `INSERT INTO material_catalog_reference_prices (
         catalog_id, grade_label, list_key, price_cents, price_unit, effective_date
       ) VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        catalogId,
        variant.gradeLabel ?? 'بدون درجة',
        config.referencePriceListKey,
        variant.referencePriceCents,
        config.referencePriceUnit,
        config.referencePriceEffectiveDate,
      ],
    );
  }
  await recordAuditAsync({
    tx,
    actorId,
    action: 'create',
    entityType: 'material',
    entityId: materialId,
    newValues: {
      catalog_id: catalogId,
      code: variant.code,
      grade_label: variant.gradeLabel,
      stock: 0,
      unit: config.stockUnit,
      dimension_unit: config.dimensionUnit,
      dimensions: {
        length_mm: variant.heightMm,
        width_mm: variant.widthMm,
        thickness_microns: variant.thicknessMicrons,
      },
    },
  });
  return materialId;
}

export async function createMaterialCatalogNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input, 'catalog');
  let catalogInput = body;
  let category = null;
  if (body.categoryId !== undefined && body.categoryId !== null) {
    const categoryId = positiveId(body.categoryId, 'categoryId');
    category = await executor.queryOne('SELECT * FROM material_categories WHERE id = $1 AND active = 1', [categoryId]);
    if (!category) throw new HttpError(404, 'Active material category was not found.');
    catalogInput = {
      ...body,
      categoryId,
      category: category.name,
      itemKind: body.itemKind ?? category.item_kind,
      stockUnit: body.stockUnit ?? category.stock_unit,
      hasGrades: body.hasGrades ?? Boolean(category.has_grades),
      tracksLength: body.tracksLength ?? Boolean(category.tracks_length),
      tracksWidth: body.tracksWidth ?? Boolean(category.tracks_width),
      tracksThickness: body.tracksThickness ?? Boolean(category.tracks_thickness),
      tracksColor: body.tracksColor ?? Boolean(category.tracks_color),
      tracksFinish: body.tracksFinish ?? Boolean(category.tracks_finish),
      dimensionUnit: body.dimensionUnit ?? category.dimension_unit,
    };
  }
  const config = normalizeCatalogConfig(catalogInput);
  config.customFields = category ? categoryRow(category).custom_fields : [];
  const variantsInput = body.variants;
  if (!Array.isArray(variantsInput) || variantsInput.length < 1 || variantsInput.length > 100) {
    throw new HttpError(400, 'variants must contain between 1 and 100 material rows.');
  }
  if (!config.hasGrades && variantsInput.length !== 1) {
    throw new HttpError(400, 'A catalog without grades must have exactly one material row.');
  }
  const variants = variantsInput.map((variant, index) => normalizeCatalogVariant(variant, config, index));
  if (config.hasGrades && new Set(variants.map((v) => v.gradeLabel.normalize('NFKC').toLocaleLowerCase('ar'))).size !== variants.length) {
    throw new HttpError(400, 'Grade labels must be unique within a material catalog.');
  }
  if (new Set(variants.map((v) => v.code.toLowerCase())).size !== variants.length) {
    throw new HttpError(400, 'Material codes must be unique within the new catalog.');
  }

  let catalogId;
  try {
    catalogId = await withTransaction(executor, async (tx) => {
      const catRow = await tx.queryOne(
        `INSERT INTO material_catalogs (
           name, category, item_kind, stock_unit, has_grades, tracks_length, tracks_width,
           tracks_thickness, tracks_color, tracks_finish, dimension_unit, created_by, category_id,
           custom_fields_json
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING id`,
        [
          config.name, config.category, config.itemKind, config.stockUnit,
          Number(config.hasGrades), Number(config.tracksLength), Number(config.tracksWidth),
          Number(config.tracksThickness), Number(config.tracksColor), Number(config.tracksFinish),
          config.dimensionUnit, actorId, config.categoryId, JSON.stringify(config.customFields),
        ],
      );
      const id = Number(catRow.id);
      for (const variant of variants) await insertCatalogVariantNeon(tx, id, config, variant, actorId);
      await recordAuditAsync({
        tx,
        actorId,
        action: 'create',
        entityType: 'material_catalog',
        entityId: id,
        newValues: {
          name: config.name, category: config.category, item_kind: config.itemKind,
          stock_unit: config.stockUnit, has_grades: config.hasGrades,
          tracks_length: config.tracksLength, tracks_width: config.tracksWidth,
          tracks_thickness: config.tracksThickness, tracks_color: config.tracksColor,
          tracks_finish: config.tracksFinish, dimension_unit: config.dimensionUnit,
          material_codes: variants.map((v) => v.code),
        },
      });
      return id;
    });
  } catch (error) {
    if (error?.code === '23505') throw new HttpError(409, 'Material code, SKU, or barcode is already in use.');
    throw error;
  }

  const catalog = await executor.queryOne('SELECT * FROM material_catalogs WHERE id = $1', [catalogId]);
  const allMaterials = await listMaterialsNeon(executor);
  return {
    catalog: { ...catalog, id: Number(catalog.id) },
    variants: allMaterials.filter((m) => Number(m.catalog_id) === catalogId),
  };
}

export async function addMaterialGradeNeon(catalogIdValue, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const catalogId = positiveId(catalogIdValue, 'catalogId');
  const catalog = await executor.queryOne('SELECT * FROM material_catalogs WHERE id = $1 AND active = 1', [catalogId]);
  if (!catalog) throw new HttpError(404, 'Active material catalog was not found.');
  if (!catalog.has_grades) throw new HttpError(409, 'This catalog is configured without material grades.');
  const variantInput = { ...requireObject(input) };
  const referencePriceListKey = variantInput.referencePriceListKey ?? null;
  const referencePriceEffectiveDate = variantInput.referencePriceEffectiveDate;
  const referencePriceUnit = variantInput.referencePriceUnit;
  delete variantInput.referencePriceListKey;
  delete variantInput.referencePriceEffectiveDate;
  delete variantInput.referencePriceUnit;
  const config = normalizeCatalogConfig({
    name: catalog.name,
    category: catalog.category,
    categoryId: catalog.category_id || undefined,
    itemKind: catalog.item_kind,
    stockUnit: catalog.stock_unit,
    hasGrades: true,
    tracksLength: Boolean(catalog.tracks_length),
    tracksWidth: Boolean(catalog.tracks_width),
    tracksThickness: Boolean(catalog.tracks_thickness),
    tracksColor: Boolean(catalog.tracks_color),
    tracksFinish: Boolean(catalog.tracks_finish),
    dimensionUnit: catalog.dimension_unit,
    ...(referencePriceListKey ? {
      referencePriceListKey,
      referencePriceEffectiveDate,
      referencePriceUnit: referencePriceUnit || catalog.stock_unit,
    } : {}),
  });
  config.customFields = JSON.parse(catalog.custom_fields_json || '[]');
  const variant = normalizeCatalogVariant(variantInput, config, 0);
  const existing = await executor.queryOne(
    `SELECT id FROM materials
     WHERE catalog_id = $1 AND LOWER(grade_label) = LOWER($2) AND active = 1 AND deleted_at IS NULL
     LIMIT 1`,
    [catalogId, variant.gradeLabel],
  );
  if (existing) throw new HttpError(409, `Grade ${variant.gradeLabel} already exists in this catalog.`);
  try {
    const materialId = await withTransaction(executor, (tx) => insertCatalogVariantNeon(tx, catalogId, config, variant, actorId));
    const allMaterials = await listMaterialsNeon(executor);
    return allMaterials.find((m) => m.id === materialId);
  } catch (error) {
    if (error?.code === '23505') throw new HttpError(409, 'Material code, SKU, or barcode is already in use.');
    throw error;
  }
}

export async function issueMaterialNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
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

  return withTransaction(executor, async (tx) => {
    if (normalizedOperationId) {
      const existing = await tx.queryOne(
        'SELECT actor_id, payload_sha256, response_json FROM inventory_issue_operations WHERE operation_id = $1',
        [normalizedOperationId],
      );
      if (existing) {
        if ((existing.actor_id == null ? null : Number(existing.actor_id)) !== (actorId ?? null) || existing.payload_sha256 !== payloadSha256) {
          throw new HttpError(409, 'operationId was already used for different issue content or by another actor.', {
            apiCode: 'WAREHOUSE_ISSUE_OPERATION_ID_CONFLICT',
          });
        }
        return { ...JSON.parse(existing.response_json), idempotent: true };
      }
    }

    const order = await activeWorkshopOrderNeon(workshopOrderId, tx);
    const productionDesign = order.production_gate_version === 1
      ? await tx.queryOne(
          'SELECT approved_design_file_id, cut_snapshot_id FROM workshop_production_preparations WHERE order_id = $1',
          [order.id],
        )
      : null;
    await assertOperationalLedgerEventReadyNeon('material_to_wip', new Date().toISOString().slice(0, 10), tx);

    let selectedMaterial = null;
    let selectedOffcut = null;
    let fitsChecked = null;

    if (sourceWarehouse === 'main') {
      selectedMaterial = await activeMaterialNeon(materialId, tx);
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
      await tx.execute(
        'UPDATE materials SET stock = stock - $1 WHERE id = $2 AND stock >= $1',
        [mainWithdrawalQuantity, materialId],
      );
      if (remainderQuantity > 0) {
        selectedOffcut = await tx.queryOne(
          `INSERT INTO secondary_warehouse_offcuts
             (material_id, name, dimensions, quantity, unit, unit_cost_cents, origin_workshop_order_id, notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING *`,
          [
            selectedMaterial.id,
            requireText(body.offcutName, 'offcutName', { maxLength: 200 }),
            requireText(body.offcutDimensions, 'offcutDimensions', { maxLength: 200 }),
            remainderQuantity,
            selectedMaterial.unit,
            selectedMaterial.unit_cost_cents,
            order.id,
            notes ?? `Remainder from ${mainWithdrawalQuantity} whole-unit main-warehouse withdrawal.`,
          ],
        );
      }
    } else {
      selectedOffcut = await tx.queryOne('SELECT * FROM secondary_warehouse_offcuts WHERE id = $1', [offcutId]);
      if (!selectedOffcut) throw new HttpError(404, 'Offcut was not found.');
      if (selectedOffcut.status !== 'available') throw new HttpError(409, 'Offcut is not available for reuse.');
      if (Number(selectedOffcut.is_scrap) === 1 || selectedOffcut.status === 'scrap' || selectedOffcut.status === 'scrapped_sold') {
        throw new HttpError(409, 'Scrap offcuts cannot be issued to production jobs.', { apiCode: 'SCRAP_CANNOT_BE_ISSUED' });
      }
      if (Number(selectedOffcut.is_customer_owned) === 1) {
        if (!order.client_id || !selectedOffcut.client_id || order.client_id !== Number(selectedOffcut.client_id)) {
          throw new HttpError(409, 'Customer-owned stock is strictly separated and cannot be issued to general or other client jobs.', {
            apiCode: 'CUSTOMER_STOCK_SEPARATION',
          });
        }
      }
      if (selectedOffcut.valuation_status !== 'documented' || selectedOffcut.material_kind === 'unknown') {
        throw new HttpError(409, 'Offcut identity, geometry, or valuation needs review before issue.', { apiCode: 'OFFCUT_REVIEW_REQUIRED' });
      }
      const resSum = await tx.queryOne(
        "SELECT COALESCE(SUM(reserved_quantity), 0) AS quantity FROM inventory_reservations WHERE offcut_id = $1 AND status = 'active'",
        [offcutId],
      );
      const activeReserved = Number(resSum?.quantity ?? 0);
      let currentResQty = 0;
      if (reservationId) {
        const reservation = await tx.queryOne(
          "SELECT * FROM inventory_reservations WHERE id = $1 AND offcut_id = $2 AND workshop_order_id = $3 AND status = 'active'",
          [reservationId, offcutId, order.id],
        );
        if (!reservation || Number(reservation.reserved_quantity) < requestedQuantity
            || (order.production_gate_version === 1 && (Number(reservation.design_file_id) !== Number(productionDesign?.approved_design_file_id)
              || Number(reservation.cut_snapshot_id) !== Number(productionDesign?.cut_snapshot_id)))) {
          throw new HttpError(409, 'The active offcut reservation does not match this order, drawing, and approved cut plan.', {
            apiCode: 'OFFCUT_RESERVATION_STALE',
          });
        }
        currentResQty = Number(reservation.reserved_quantity);
      } else if (order.production_gate_version === 1) {
        throw new HttpError(409, 'Production orders must issue the offcut reserved by their approved preparation.', {
          apiCode: 'OFFCUT_RESERVATION_REQUIRED',
        });
      }
      const availableOffcutQuantity = Number(selectedOffcut.quantity) - activeReserved + currentResQty;
      if (availableOffcutQuantity < requestedQuantity) {
        throw new HttpError(409, 'Insufficient unreserved offcut quantity.');
      }

      const reqDimInput = body.requiredDimensions
        || ((body.widthMm !== undefined && body.heightMm !== undefined) || (body.widthCm !== undefined && body.heightCm !== undefined) ? body : null);
      if (reqDimInput) {
        const reqDim = parseDimensionsToCm(reqDimInput);
        const offcutDim = parseDimensionsToCm(selectedOffcut.dimensions);
        if (reqDim && offcutDim) {
          const fits = (offcutDim.widthCm >= reqDim.widthCm && offcutDim.heightCm >= reqDim.heightCm)
            || (offcutDim.heightCm >= reqDim.widthCm && offcutDim.widthCm >= reqDim.heightCm);
          fitsChecked = fits;
          if (!fits) {
            throw new HttpError(
              409,
              'Offcut dimensions do not fit the required piece dimensions (same area does not guarantee geometric fit).',
              { apiCode: 'OFFCUT_DIMENSION_MISMATCH' },
            );
          }
        }
      }

      const remaining = Number(selectedOffcut.quantity) - requestedQuantity;
      if (remaining === 0) {
        await tx.execute(
          "UPDATE secondary_warehouse_offcuts SET status = 'consumed', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'available'",
          [offcutId],
        );
      } else {
        await tx.execute(
          "UPDATE secondary_warehouse_offcuts SET quantity = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND status = 'available'",
          [remaining, offcutId],
        );
      }
    }

    const movementUnitCostCents = sourceWarehouse === 'main'
      ? selectedMaterial.unit_cost_cents
      : Number(selectedOffcut.unit_cost_cents || 0);

    const movementId = await logMovementNeon(tx, {
      materialId: selectedMaterial?.id ?? (selectedOffcut?.material_id ? Number(selectedOffcut.material_id) : null),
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
      designFileId: productionDesign?.approved_design_file_id ? Number(productionDesign.approved_design_file_id) : null,
    });

    let offcutMovementId = null;
    if (remainderQuantity > 0 && selectedOffcut) {
      offcutMovementId = await logMovementNeon(tx, {
        offcutId: Number(selectedOffcut.id),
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
      await recordAuditAsync({
        tx,
        actorId,
        action: 'created_from_main_withdrawal',
        entityType: 'warehouse_offcut',
        entityId: Number(selectedOffcut.id),
        newValues: {
          material_id: selectedMaterial.id,
          workshop_order_id: order.id,
          quantity: remainderQuantity,
          unit: selectedMaterial.unit,
        },
      });
    }

    if (sourceWarehouse === 'secondary' && reservationId) {
      const fulfilled = await tx.execute(
        "UPDATE inventory_reservations SET status = 'fulfilled', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'active'",
        [reservationId],
      );
      if (fulfilled.rowCount !== 1) {
        throw new HttpError(409, 'The offcut reservation changed before issue; review production preparation.');
      }
    }

    const issuedCostCents = movementCostCents(requestedQuantity, movementUnitCostCents);
    await postWorkshopMovementLedgerNeon(
      tx,
      movementId,
      'material_to_wip',
      issuedCostCents,
      'صرف خامة لأمر التشغيل ' + order.order_code,
      actorId,
    );

    if (sourceWarehouse === 'main' && selectedMaterial) {
      const reservation = await tx.queryOne(
        "SELECT id, reserved_quantity FROM inventory_reservations WHERE workshop_order_id = $1 AND material_id = $2 AND status = 'active' LIMIT 1",
        [order.id, selectedMaterial.id],
      );
      if (reservation) {
        const fulfillQty = Math.min(Number(reservation.reserved_quantity), mainWithdrawalQuantity);
        const remainingReserved = Number(reservation.reserved_quantity) - fulfillQty;
        if (remainingReserved <= 0) {
          await tx.execute("UPDATE inventory_reservations SET status = 'fulfilled', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [reservation.id]);
        } else {
          await tx.execute('UPDATE inventory_reservations SET reserved_quantity = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [remainingReserved, reservation.id]);
        }
        await tx.execute('UPDATE materials SET reserved_stock = GREATEST(0, reserved_stock - $1) WHERE id = $2', [fulfillQty, selectedMaterial.id]);
      }
    }

    await recordAuditAsync({
      tx,
      actorId,
      action: 'workshop_issue',
      entityType: 'inventory_movement',
      entityId: movementId,
      newValues: {
        workshop_order_id: order.id,
        workshop_order_code: order.order_code,
        source_warehouse: sourceWarehouse,
        material_id: selectedMaterial?.id ?? selectedOffcut?.material_id ?? null,
        requested_quantity: requestedQuantity,
        main_withdrawal_quantity: sourceWarehouse === 'main' ? mainWithdrawalQuantity : null,
        remainder_quantity: remainderQuantity,
        offcut_id: sourceWarehouse === 'secondary' ? offcutId : null,
        returned_offcut_id: remainderQuantity > 0 ? Number(selectedOffcut?.id) : null,
        offcut_movement_id: offcutMovementId,
      },
    });

    const movement = await tx.queryOne('SELECT * FROM inventory_movements WHERE id = $1', [movementId]);
    const offcutMovement = offcutMovementId
      ? await tx.queryOne('SELECT * FROM inventory_movements WHERE id = $1', [offcutMovementId])
      : null;
    const response = {
      success: true,
      movementId,
      stampedUnitCostCents: movementUnitCostCents,
      fits: fitsChecked === null ? true : fitsChecked,
      movement: movement ? { ...movement, id: Number(movement.id), quantity: Number(movement.quantity) } : null,
      offcutMovement: offcutMovement ? { ...offcutMovement, id: Number(offcutMovement.id), quantity: Number(offcutMovement.quantity) } : null,
      offcutMovementId,
      material: selectedMaterial ? await activeMaterialNeon(materialId, tx) : null,
      offcut: selectedOffcut
        ? await tx.queryOne('SELECT * FROM secondary_warehouse_offcuts WHERE id = $1', [selectedOffcut.id])
        : null,
      workshop_order_code: order.order_code,
      requested_quantity: requestedQuantity,
      main_withdrawal_quantity: sourceWarehouse === 'main' ? mainWithdrawalQuantity : null,
      remainder_quantity: remainderQuantity,
    };
    if (normalizedOperationId) {
      await tx.execute(
        `INSERT INTO inventory_issue_operations (operation_id, actor_id, payload_sha256, response_json)
         VALUES ($1, $2, $3, $4)`,
        [normalizedOperationId, actorId ?? null, payloadSha256, JSON.stringify(response)],
      );
    }
    return response;
  });
}

export async function createOffcutNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, [
    'name', 'dimensions', 'quantity', 'unit', 'materialId', 'unitCostCents', 'notes',
    'isScrap', 'is_scrap', 'status', 'isCustomerOwned', 'is_customer_owned',
    'clientId', 'client_id', 'location', 'finish', 'tagCode', 'materialKind',
    'lengthMm', 'widthMm', 'sectionWidthMm', 'sectionHeightMm', 'thicknessMicrons', 'color',
    'valuationStatus', 'valuationReason', 'priceReason', 'parentOffcutId', 'sourceDesignFileId', 'sourceCutSnapshotId',
  ]);
  const name = requireText(body.name, 'name', { maxLength: 200 });
  const dimensions = requireText(body.dimensions, 'dimensions', { maxLength: 200 });
  const quantityValue = quantity(body.quantity, 'quantity');
  const unit = requireText(body.unit, 'unit', { maxLength: 50 });
  const materialId = await activeOptionalMaterialNeon(body.materialId, executor);
  const unitCostCents = body.unitCostCents === undefined ? 0 : nonNegativeInteger(body.unitCostCents, 'unitCostCents');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  const isScrap = (body.isScrap === 1 || body.isScrap === true || body.is_scrap === 1 || body.status === 'scrap') ? 1 : 0;
  const isCustomerOwned = (body.isCustomerOwned === 1 || body.isCustomerOwned === true || body.is_customer_owned === 1) ? 1 : 0;
  const clientId = body.clientId || body.client_id ? positiveId(body.clientId || body.client_id, 'clientId') : null;
  const location = optionalText(body.location, 'location', { maxLength: 100 });
  const finish = optionalText(body.finish, 'finish', { maxLength: 100 });
  const material = materialId
    ? await executor.queryOne('SELECT family, color, finish, thickness_microns, thickness_mm FROM materials WHERE id = $1', [materialId])
    : null;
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
    ? (material?.thickness_microns != null ? Number(material.thickness_microns) : (material?.thickness_mm == null ? null : Number(material.thickness_mm) * 1000))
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
  const initialStatus = 'available';

  const id = await withTransaction(executor, async (tx) => {
    const inserted = await tx.queryOne(
      `INSERT INTO secondary_warehouse_offcuts
         (material_id, name, dimensions, quantity, unit, unit_cost_cents, notes, status,
          is_scrap, is_customer_owned, client_id, location, finish, tag_code, material_kind,
          length_mm, width_mm, section_width_mm, section_height_mm, thickness_microns, color,
          valuation_status, valuation_reason, parent_offcut_id, source_design_file_id, source_cut_snapshot_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
       RETURNING id`,
      [
        materialId, name, dimensions, quantityValue, unit, unitCostCents, notes, initialStatus,
        isScrap, isCustomerOwned, clientId, location, finish, tagCode, materialKind,
        lengthMm, widthMm, sectionWidthMm, sectionHeightMm, thicknessMicrons, color,
        valuationStatus, valuationReason, parentOffcutId, sourceDesignFileId, sourceCutSnapshotId,
      ],
    );
    const offcutId = Number(inserted.id);
    const printableTag = tagCode ?? `OFFCUT-${offcutId}`;
    if (!tagCode) {
      await tx.execute('UPDATE secondary_warehouse_offcuts SET tag_code = $1 WHERE id = $2', [printableTag, offcutId]);
    }
    await recordAuditAsync({
      tx,
      actorId,
      action: 'manual_register',
      entityType: 'warehouse_offcut',
      entityId: offcutId,
      newValues: {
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
      },
    });
    return offcutId;
  });

  const allOffcuts = await listOffcutsNeon('all', executor);
  return allOffcuts.find((o) => o.id === id);
}

export async function sellScrapNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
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

  const treasuryEntryId = await withTransaction(executor, async (tx) => {
    const offcuts = await tx.query(
      `SELECT id, material_id, name, dimensions, quantity, unit, status, is_scrap
       FROM secondary_warehouse_offcuts WHERE id = ANY($1::bigint[])`,
      [offcutIds],
    );
    if (offcuts.length !== offcutIds.length) throw new HttpError(404, 'One or more offcuts were not found.');
    if (offcuts.some((o) => Number(o.is_scrap) !== 1)) {
      throw new HttpError(409, 'Reusable offcuts cannot be sold as scrap.', { apiCode: 'REUSABLE_OFFCUT_CANNOT_BE_SOLD_AS_SCRAP' });
    }
    if (offcuts.some((o) => !['available', 'scrap'].includes(o.status))) {
      throw new HttpError(409, 'Only unsold scrap offcuts can be included in a scrap sale.', { apiCode: 'SCRAP_OFFCUT_NOT_AVAILABLE' });
    }
    const treasury = await tx.queryOne(
      `INSERT INTO treasury_entries (kind, category, amount_cents, reference, notes, created_by)
       VALUES ('income', $1, $2, $3, $4, $5)
       RETURNING id`,
      [SCRAP_SALE_CATEGORY, totalSaleAmountCents, SCRAP_SALE_REFERENCE, buyerName ? `Buyer: ${buyerName}` : null, actorId],
    );
    const entryId = Number(treasury.id);
    for (const offcut of offcuts) {
      await tx.execute(
        `UPDATE secondary_warehouse_offcuts
         SET status = 'scrapped_sold', updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND is_scrap = 1 AND status IN ('available', 'scrap')`,
        [offcut.id],
      );
      const movementId = await logMovementNeon(tx, {
        materialId: offcut.material_id ? Number(offcut.material_id) : null,
        offcutId: Number(offcut.id),
        kind: 'scrap_sale',
        quantity: Number(offcut.quantity),
        warehouse: 'secondary',
        reference: SCRAP_SALE_REFERENCE,
        sourceType: 'manual',
        sourceId: entryId,
        notes: buyerName ? `Buyer: ${buyerName}` : null,
        actorId,
      });
      await recordAuditAsync({
        tx,
        actorId,
        action: 'scrap_sale',
        entityType: 'warehouse_offcut',
        entityId: Number(offcut.id),
        oldValues: { status: offcut.status },
        newValues: { status: 'scrapped_sold', movement_id: movementId, treasury_entry_id: entryId },
      });
    }
    await recordAuditAsync({
      tx,
      actorId,
      action: 'scrap_sale',
      entityType: 'treasury_entry',
      entityId: entryId,
      newValues: {
        kind: 'income',
        category: SCRAP_SALE_CATEGORY,
        amount_cents: totalSaleAmountCents,
        reference: SCRAP_SALE_REFERENCE,
        offcut_ids: offcutIds,
        buyer_name: buyerName,
      },
    });
    return entryId;
  });

  const treasuryEntry = await executor.queryOne('SELECT * FROM treasury_entries WHERE id = $1', [treasuryEntryId]);
  const allOffcuts = await listOffcutsNeon('all', executor);
  return {
    treasuryEntry: treasuryEntry ? { ...treasuryEntry, id: Number(treasuryEntry.id), amount_cents: Number(treasuryEntry.amount_cents) } : null,
    offcuts: offcutIds.map((id) => allOffcuts.find((o) => o.id === id)),
  };
}

export async function returnMaterialNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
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

  return withTransaction(executor, async (tx) => {
    const order = await tx.queryOne(
      'SELECT id, order_code, status, client_id, inventory_mode FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL',
      [workshopOrderId],
    );
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (order.inventory_mode === 'catalog_only') {
      throw new HttpError(409, 'This workshop order is catalog-only and cannot receive stock returns.', {
        apiCode: 'CATALOG_ONLY_ORDER_NO_STOCK_MOVEMENTS',
      });
    }
    await assertOperationalLedgerEventReadyNeon('material_return_from_wip', new Date().toISOString().slice(0, 10), tx);

    let movementId = null;
    let selectedMaterial = null;
    let createdOffcut = null;

    if (targetWarehouse === 'main') {
      const materialId = positiveId(body.materialId, 'materialId');
      selectedMaterial = await activeMaterialNeon(materialId, tx);
      await tx.execute('UPDATE materials SET stock = stock + $1 WHERE id = $2', [returnQty, materialId]);
      movementId = await logMovementNeon(tx, {
        materialId,
        kind: 'return',
        quantity: returnQty,
        warehouse: 'main',
        reference: order.order_code,
        sourceType: 'workshop_order',
        sourceId: Number(order.id),
        unitCostCents: selectedMaterial.unit_cost_cents,
        notes: notes || `Returned whole-unit material from ${order.order_code}`,
        actorId,
      });
    } else {
      const materialId = body.materialId ? positiveId(body.materialId, 'materialId') : null;
      const offcutName = requireText(body.offcutName, 'offcutName', { maxLength: 200 });
      const offcutDimensions = requireText(body.offcutDimensions, 'offcutDimensions', { maxLength: 200 });
      const unit = body.unit ? requireText(body.unit, 'unit', { maxLength: 50 }) : 'قطعة';
      if (materialId) selectedMaterial = await activeMaterialNeon(materialId, tx);
      let unitCostCents = 0;
      if (body.unitCostCents !== undefined) unitCostCents = nonNegativeInteger(body.unitCostCents, 'unitCostCents');
      else if (materialId) unitCostCents = selectedMaterial.unit_cost_cents;

      const issuedRow = await tx.queryOne(
        `SELECT COALESCE(SUM(quantity * COALESCE(unit_cost_cents, 0)), 0) AS total_cents
         FROM inventory_movements
         WHERE source_type = 'workshop_order' AND source_id = $1 AND kind = 'issue'`,
        [String(order.id)],
      );
      const creditedRow = await tx.queryOne(
        `SELECT COALESCE(SUM(quantity * COALESCE(unit_cost_cents, 0)), 0) AS total_cents
         FROM inventory_movements
         WHERE source_type = 'workshop_order' AND source_id = $1 AND kind IN ('return', 'offcut_return')`,
        [String(order.id)],
      );
      const maxEligibleCredit = Math.max(0, Number(issuedRow?.total_cents ?? 0) - Number(creditedRow?.total_cents ?? 0));
      if (returnQty * unitCostCents > maxEligibleCredit && maxEligibleCredit > 0) {
        unitCostCents = Math.floor(maxEligibleCredit / returnQty);
      }

      const finish = optionalText(body.finish, 'finish', { maxLength: 100 });
      const location = optionalText(body.location || body.warehouseLocation, 'location', { maxLength: 100 });
      const isScrap = (body.isScrap === 1 || body.isScrap === true || body.is_scrap === 1) ? 1 : 0;
      const isCustomerOwned = (body.isCustomerOwned === 1 || body.isCustomerOwned === true || body.is_customer_owned === 1) ? 1 : 0;
      const clientId = isCustomerOwned
        ? (body.clientId || body.client_id ? positiveId(body.clientId || body.client_id, 'clientId') : (order.client_id ? Number(order.client_id) : null))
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

      const inserted = await tx.queryOne(
        `INSERT INTO secondary_warehouse_offcuts
           (material_id, name, dimensions, quantity, unit, unit_cost_cents, origin_workshop_order_id, status, notes,
            finish, location, is_scrap, is_customer_owned, client_id, tag_code, material_kind,
            length_mm, width_mm, section_width_mm, section_height_mm, thickness_microns, color,
            valuation_status, valuation_reason, parent_offcut_id, source_design_file_id, source_cut_snapshot_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'available', $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
         RETURNING *`,
        [
          materialId, offcutName, offcutDimensions, returnQty, unit, unitCostCents, Number(order.id), notes,
          finish, location, isScrap, isCustomerOwned, clientId, tagCode, materialKind,
          lengthMm, widthMm, sectionWidthMm, sectionHeightMm, thicknessMicrons, color,
          valuationStatus, valuationReason, parentOffcutId, sourceDesignFileId, sourceCutSnapshotId,
        ],
      );
      const offcutId = Number(inserted.id);
      if (!tagCode) {
        await tx.execute('UPDATE secondary_warehouse_offcuts SET tag_code = $1 WHERE id = $2', [`OFFCUT-${offcutId}`, offcutId]);
      }
      createdOffcut = await tx.queryOne('SELECT * FROM secondary_warehouse_offcuts WHERE id = $1', [offcutId]);
      movementId = await logMovementNeon(tx, {
        materialId,
        offcutId,
        kind: 'offcut_return',
        quantity: returnQty,
        warehouse: 'secondary',
        reference: order.order_code,
        sourceType: 'workshop_order',
        sourceId: Number(order.id),
        unitCostCents,
        notes: notes || `Offcut return from ${order.order_code}`,
        actorId,
      });
    }

    await postWorkshopMovementLedgerNeon(
      tx,
      movementId,
      'material_return_from_wip',
      movementCostCents(returnQty, targetWarehouse === 'main'
        ? selectedMaterial.unit_cost_cents
        : Number(createdOffcut.unit_cost_cents ?? 0)),
      'إرجاع خامة من أمر التشغيل ' + order.order_code,
      actorId,
    );

    await recordAuditAsync({
      tx,
      actorId,
      action: 'workshop_return',
      entityType: 'inventory_movement',
      entityId: movementId,
      newValues: {
        order_id: Number(order.id),
        order_code: order.order_code,
        warehouse: targetWarehouse,
        quantity: returnQty,
        movement_id: movementId,
      },
    });

    return {
      movementId,
      orderCode: order.order_code,
      warehouse: targetWarehouse,
      quantity: returnQty,
      material: selectedMaterial,
      offcut: createdOffcut,
    };
  });
}

export async function reserveMaterialNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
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

  return withTransaction(executor, async (tx) => {
    if (normalizedOperationId) {
      const existing = await tx.queryOne(
        'SELECT actor_id, payload_sha256, response_json FROM inventory_reservation_operations WHERE operation_id = $1',
        [normalizedOperationId],
      );
      if (existing) {
        if ((existing.actor_id == null ? null : Number(existing.actor_id)) !== (actorId ?? null) || existing.payload_sha256 !== payloadSha256) {
          throw new HttpError(409, 'operationId was already used for different reservation content or by another actor.', {
            apiCode: 'WAREHOUSE_RESERVATION_OPERATION_ID_CONFLICT',
          });
        }
        return { ...JSON.parse(existing.response_json), idempotent: true };
      }
    }

    const finishReservation = async (reservation) => {
      if (normalizedOperationId) {
        await tx.execute(
          `INSERT INTO inventory_reservation_operations (operation_id, actor_id, payload_sha256, reservation_id, response_json)
           VALUES ($1, $2, $3, $4, $5)`,
          [normalizedOperationId, actorId ?? null, payloadSha256, reservation.id, JSON.stringify(reservation)],
        );
      }
      return reservation;
    };

    const order = await tx.queryOne(
      'SELECT id, order_code, client_id, inventory_mode, production_gate_version FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL',
      [workshopOrderId],
    );
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (order.inventory_mode === 'catalog_only') {
      throw new HttpError(409, 'This workshop order is catalog-only and cannot reserve stock.', {
        apiCode: 'CATALOG_ONLY_ORDER_NO_STOCK_MOVEMENTS',
      });
    }

    if (warehouse === 'secondary' && Number(order.production_gate_version) === 1) {
      const preparation = await tx.queryOne(
        'SELECT approved_design_file_id, cut_snapshot_id FROM workshop_production_preparations WHERE order_id = $1',
        [workshopOrderId],
      );
      if (!designFileId || !cutSnapshotId
          || Number(preparation?.approved_design_file_id) !== designFileId
          || Number(preparation?.cut_snapshot_id) !== cutSnapshotId) {
        throw new HttpError(409, 'Offcut reservations must match the saved drawing and approved cut-plan preparation.', {
          apiCode: 'OFFCUT_RESERVATION_STALE',
        });
      }
    }

    if (warehouse === 'main') {
      const material = await activeMaterialNeon(materialId, tx);
      const available = material.stock - material.reserved_stock;
      if (available < reqQuantity) {
        throw new HttpError(409, `Insufficient unreserved stock for ${material.code}. Available: ${available}, Requested: ${reqQuantity}`);
      }
      await tx.execute('UPDATE materials SET reserved_stock = reserved_stock + $1 WHERE id = $2', [reqQuantity, materialId]);
      const inserted = await tx.queryOne(
        `INSERT INTO inventory_reservations (workshop_order_id, material_id, warehouse, reserved_quantity, status)
         VALUES ($1, $2, 'main', $3, 'active') RETURNING id`,
        [workshopOrderId, materialId, reqQuantity],
      );
      return finishReservation({ id: Number(inserted.id), workshopOrderId, materialId, reservedQuantity: reqQuantity, designFileId, cutSnapshotId });
    }

    const offcut = await tx.queryOne(
      `SELECT offcut.*, material.code AS material_code
       FROM secondary_warehouse_offcuts offcut LEFT JOIN materials material ON material.id = offcut.material_id
       WHERE offcut.id = $1`,
      [offcutId],
    );
    if (!offcut || offcut.status !== 'available' || Number(offcut.is_scrap) === 1
        || offcut.material_kind === 'unknown' || offcut.valuation_status !== 'documented') {
      throw new HttpError(409, 'Offcut is not eligible for reservation; review its geometry and documented value first.', {
        apiCode: 'OFFCUT_REVIEW_REQUIRED',
      });
    }
    if (Number(offcut.is_customer_owned) === 1 && (!order.client_id || !offcut.client_id || Number(offcut.client_id) !== Number(order.client_id))) {
      throw new HttpError(409, 'Customer-owned material is available only to its owner client.', { apiCode: 'CUSTOMER_STOCK_SEPARATION' });
    }
    const resRow = await tx.queryOne(
      "SELECT COALESCE(SUM(reserved_quantity), 0) AS quantity FROM inventory_reservations WHERE offcut_id = $1 AND status = 'active'",
      [offcutId],
    );
    const reserved = Number(resRow?.quantity ?? 0);
    if (Number(offcut.quantity) - reserved < reqQuantity) throw new HttpError(409, 'Insufficient unreserved offcut quantity.');
    const inserted = await tx.queryOne(
      `INSERT INTO inventory_reservations (workshop_order_id, offcut_id, warehouse, reserved_quantity, design_file_id, cut_snapshot_id, status)
       VALUES ($1, $2, 'secondary', $3, $4, $5, 'active') RETURNING id`,
      [workshopOrderId, offcutId, reqQuantity, designFileId, cutSnapshotId],
    );
    return finishReservation({ id: Number(inserted.id), workshopOrderId, offcutId, reservedQuantity: reqQuantity, designFileId, cutSnapshotId });
  });
}

export async function releaseReservationNeon(reservationId, _actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(reservationId, 'reservationId');
  return withTransaction(executor, async (tx) => {
    const res = await tx.queryOne('SELECT * FROM inventory_reservations WHERE id = $1', [id]);
    if (!res || res.status !== 'active') throw new HttpError(404, 'Active reservation was not found.');
    if (res.warehouse === 'main' && res.material_id) {
      await tx.execute(
        'UPDATE materials SET reserved_stock = GREATEST(0, reserved_stock - $1) WHERE id = $2',
        [Number(res.reserved_quantity), Number(res.material_id)],
      );
    }
    await tx.execute("UPDATE inventory_reservations SET status = 'released', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id]);
    return { released: true, id };
  });
}
