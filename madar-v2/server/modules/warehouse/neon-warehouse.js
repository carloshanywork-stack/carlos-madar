import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { materialDimensionReviewRequired, materialDimensionsOf } from './service.js';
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
