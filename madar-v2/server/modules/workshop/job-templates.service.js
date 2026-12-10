import { randomUUID } from 'node:crypto';
import { db } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import { HttpError, allowOnlyKeys, optionalText, requireObject, requireText } from '../http.js';

const TEMPLATE_FAMILIES = new Set(['sheet', 'profile', 'mixed', 'free']);
const PART_KEYS = new Set([
  'name', 'materialCode', 'widthMm', 'heightMm', 'lengthMm', 'quantity',
  'thicknessMm', 'color', 'finish',
]);

function cleanPart(value, index) {
  requireObject(value, `parts[${index}]`);
  const unknown = Object.keys(value).find((key) => !PART_KEYS.has(key));
  if (unknown) throw new HttpError(400, `Unsupported template part field: ${unknown}.`);
  const part = {};
  for (const key of PART_KEYS) {
    const field = value[key];
    if (field === undefined || field === null) continue;
    if (['widthMm', 'heightMm', 'lengthMm', 'quantity', 'thicknessMm'].includes(key)) {
      const parsed = field === '' ? '' : Number(field);
      if (parsed !== '' && (!Number.isSafeInteger(parsed) || parsed < 0)) {
        throw new HttpError(400, `parts[${index}].${key} must be a non-negative integer or blank.`);
      }
      part[key] = parsed;
    } else {
      part[key] = optionalText(field, `parts[${index}].${key}`, { maxLength: key === 'name' ? 200 : 128 }) ?? '';
    }
  }
  return part;
}

export function normalizePayload(value) {
  const body = requireObject(value, 'payload');
  allowOnlyKeys(body, ['family', 'kerfMm', 'rotationAllowed', 'parts']);
  const family = body.family ?? 'free';
  if (!TEMPLATE_FAMILIES.has(family)) throw new HttpError(400, 'Unsupported template family.');
  const parts = body.parts ?? [];
  if (!Array.isArray(parts) || parts.length > 100) throw new HttpError(400, 'Template parts must contain at most 100 rows.');
  const kerfMm = body.kerfMm === '' || body.kerfMm === undefined ? '' : Number(body.kerfMm);
  if (kerfMm !== '' && (!Number.isSafeInteger(kerfMm) || kerfMm < 0)) throw new HttpError(400, 'kerfMm must be a non-negative integer or blank.');
  if (body.rotationAllowed !== undefined && typeof body.rotationAllowed !== 'boolean') {
    throw new HttpError(400, 'rotationAllowed must be boolean.');
  }
  return {
    family,
    kerfMm,
    rotationAllowed: body.rotationAllowed === true,
    parts: parts.map(cleanPart),
  };
}

export function rowToTemplate(row) {
  const payload = JSON.parse(row.payload_json);
  if (Array.isArray(payload.parts)) {
    payload.parts = payload.parts.map((part) => {
      const { faceOrientation, ...currentPart } = part;
      return currentPart;
    });
  }
  return {
    code: row.template_code,
    version: Number(row.version_number),
    label: row.label,
    payload,
    active: row.active === 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hasTemplateKindColumn(database) {
  return database.prepare('PRAGMA table_info(workshop_job_templates)').all().some((col) => col.name === 'template_kind');
}

export function listWorkshopJobTemplates({ includeInactive = false } = {}, database = db) {
  const filters = [];
  if (!includeInactive) filters.push('active = 1');
  if (hasTemplateKindColumn(database)) filters.push("template_kind = 'cut_template'");
  const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  const rows = database.prepare(`
    SELECT template_code, version_number, label, payload_json, active,
      created_by, created_at, updated_at
    FROM workshop_job_templates
    ${where}
    ORDER BY label COLLATE NOCASE, template_code, version_number DESC
  `).all();
  const latestByCode = new Map();
  for (const row of rows) {
    if (!latestByCode.has(row.template_code)) latestByCode.set(row.template_code, rowToTemplate(row));
  }
  return [...latestByCode.values()].filter((template) => includeInactive || template.active);
}

function saveNewTemplateVersion(database, { code, label, payload, version, actorId, action, oldValues = null, templateKind = 'cut_template' }) {
  database.prepare('UPDATE workshop_job_templates SET active = 0 WHERE template_code = ?').run(code);
  const withKind = hasTemplateKindColumn(database);
  const result = withKind
    ? database.prepare(`
      INSERT INTO workshop_job_templates
        (template_code, version_number, label, payload_json, template_kind, active, created_by, updated_by)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?)
    `).run(code, version, label, JSON.stringify(payload), templateKind, actorId, actorId)
    : database.prepare(`
      INSERT INTO workshop_job_templates
        (template_code, version_number, label, payload_json, active, created_by, updated_by)
      VALUES (?, ?, ?, ?, 1, ?, ?)
    `).run(code, version, label, JSON.stringify(payload), actorId, actorId);
  const id = Number(result.lastInsertRowid);
  recordAudit({ database, actorId, action, entityType: templateKind === 'product_recipe' ? 'workshop_recipe' : 'workshop_job_template', entityId: id,
    oldValues, newValues: { code, version, label, payload, templateKind } });
  return database.prepare('SELECT * FROM workshop_job_templates WHERE id = ?').get(id);
}

export function createWorkshopJobTemplate(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['label', 'payload']);
  const label = requireText(body.label, 'label', { maxLength: 120 });
  const payload = normalizePayload(body.payload);
  const code = `JOB-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
  const row = database.transaction(() => saveNewTemplateVersion(database, {
    code, label, payload, version: 1, actorId, action: 'create',
  })).immediate();
  return rowToTemplate(row);
}

export function duplicateWorkshopJobTemplate(codeInput, input, actorId = null, database = db) {
  const code = requireText(codeInput, 'template code', { maxLength: 64 });
  const body = requireObject(input);
  allowOnlyKeys(body, ['label']);
  const source = database.prepare(`SELECT * FROM workshop_job_templates
    WHERE template_code = ? ORDER BY version_number DESC LIMIT 1`).get(code);
  if (!source) throw new HttpError(404, 'Workshop job template was not found.');
  const label = requireText(body.label, 'label', { maxLength: 120 });
  const payload = normalizePayload(JSON.parse(source.payload_json));
  const duplicateCode = `JOB-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
  const row = database.transaction(() => saveNewTemplateVersion(database, {
    code: duplicateCode, label, payload, version: 1, actorId, action: 'duplicate',
    oldValues: { sourceCode: source.template_code, sourceVersion: source.version_number },
  })).immediate();
  return rowToTemplate(row);
}

export function createWorkshopJobTemplateVersion(codeInput, input, actorId = null, database = db) {
  const code = requireText(codeInput, 'template code', { maxLength: 64 });
  const body = requireObject(input);
  allowOnlyKeys(body, ['label', 'payload']);
  const current = database.prepare(`SELECT * FROM workshop_job_templates
    WHERE template_code = ? ORDER BY version_number DESC LIMIT 1`).get(code);
  if (!current) throw new HttpError(404, 'Workshop job template was not found.');
  if (current.active !== 1) throw new HttpError(409, 'An inactive template cannot be versioned. Duplicate it to create a new active template.');
  const label = requireText(body.label ?? current.label, 'label', { maxLength: 120 });
  const payload = normalizePayload(body.payload ?? JSON.parse(current.payload_json));
  const row = database.transaction(() => saveNewTemplateVersion(database, {
    code, label, payload, version: Number(current.version_number) + 1, actorId, action: 'create_version',
    oldValues: { code, version: current.version_number, label: current.label, payload: JSON.parse(current.payload_json) },
  })).immediate();
  return rowToTemplate(row);
}

export function deactivateWorkshopJobTemplate(codeInput, actorId = null, database = db) {
  const code = requireText(codeInput, 'template code', { maxLength: 64 });
  return database.transaction(() => {
    const rows = database.prepare(`SELECT * FROM workshop_job_templates
      WHERE template_code = ? AND active = 1`).all(code);
    if (!rows.length) throw new HttpError(404, 'Active workshop job template was not found.');
    database.prepare(`UPDATE workshop_job_templates SET active = 0, updated_by = ?, updated_at = CURRENT_TIMESTAMP
      WHERE template_code = ?`).run(actorId, code);
    recordAudit({ database, actorId, action: 'deactivate', entityType: 'workshop_job_template', entityId: rows[0].id,
      oldValues: { code, activeVersions: rows.map((row) => row.version_number) },
      newValues: { code, active: false } });
    const latest = database.prepare(`SELECT * FROM workshop_job_templates
      WHERE template_code = ? ORDER BY version_number DESC LIMIT 1`).get(code);
    return rowToTemplate(latest);
  }).immediate();
}

const RECIPE_DIMENSION_UNITS = new Set(['mm', 'cm', 'm']);
const RECIPE_CONSUMABLE_BASES = new Set(['per_product', 'per_batch', 'material_unit']);
const RECIPE_OPERATION_MODES = new Set(['time', 'operation']);

export function cleanRecipePayload(value) {
  const body = requireObject(value, 'payload');
  allowOnlyKeys(body, [
    'productCount', 'kerfMm', 'rotationAllowed',
    'cutComponents', 'consumables', 'operations',
    'finishing', 'transport', 'installation', 'pricingMode', 'targetMargin',
  ]);
  const productCount = body.productCount === undefined ? 1 : Number(body.productCount);
  if (!Number.isSafeInteger(productCount) || productCount < 1) {
    throw new HttpError(400, 'recipe productCount must be a positive integer.');
  }
  const kerfMm = body.kerfMm === undefined || body.kerfMm === '' ? 3 : Number(body.kerfMm);
  if (!Number.isFinite(kerfMm) || kerfMm < 0) {
    throw new HttpError(400, 'recipe kerfMm must be a non-negative number.');
  }
  const cutComponents = (Array.isArray(body.cutComponents) ? body.cutComponents : []).map((part, idx) => {
    const item = requireObject(part, `cutComponents[${idx}]`);
    const unit = item.dimensionUnit ?? 'mm';
    if (!RECIPE_DIMENSION_UNITS.has(unit)) throw new HttpError(400, `cutComponents[${idx}].dimensionUnit is invalid.`);
    return {
      name: optionalText(item.name, `cutComponents[${idx}].name`, { maxLength: 200 }) ?? '',
      materialCode: optionalText(item.materialCode, `cutComponents[${idx}].materialCode`, { maxLength: 128 }) ?? '',
      dimensionUnit: unit,
      width: item.width ?? item.widthMm ?? '',
      height: item.height ?? item.heightMm ?? '',
      length: item.length ?? item.lengthMm ?? '',
      quantityPerProduct: Math.max(1, Number(item.quantityPerProduct ?? item.quantity ?? 1) || 1),
    };
  });
  const consumables = (Array.isArray(body.consumables) ? body.consumables : []).map((entry, idx) => {
    const item = requireObject(entry, `consumables[${idx}]`);
    const pricingBasis = item.pricingBasis ?? 'per_product';
    if (!RECIPE_CONSUMABLE_BASES.has(pricingBasis)) throw new HttpError(400, `consumables[${idx}].pricingBasis is invalid.`);
    return {
      name: optionalText(item.name, `consumables[${idx}].name`, { maxLength: 200 }) ?? '',
      materialCode: optionalText(item.materialCode, `consumables[${idx}].materialCode`, { maxLength: 128 }) ?? '',
      pricingBasis,
      quantity: Math.max(0, Number(item.quantity ?? 1) || 0),
      unit: optionalText(item.unit, `consumables[${idx}].unit`, { maxLength: 50 }) ?? 'قطعة',
      manualWastePercent: Math.max(0, Number(item.manualWastePercent ?? 0) || 0),
      manualUnitCostCents: item.manualUnitCostCents === undefined || item.manualUnitCostCents === null || item.manualUnitCostCents === ''
        ? null : Math.max(0, Math.round(Number(item.manualUnitCostCents))),
    };
  });
  const operations = (Array.isArray(body.operations) ? body.operations : []).map((entry, idx) => {
    const item = requireObject(entry, `operations[${idx}]`);
    const mode = item.mode ?? 'time';
    if (!RECIPE_OPERATION_MODES.has(mode)) throw new HttpError(400, `operations[${idx}].mode is invalid.`);
    return {
      code: optionalText(item.code, `operations[${idx}].code`, { maxLength: 64 }) ?? `op-${idx + 1}`,
      label: optionalText(item.label, `operations[${idx}].label`, { maxLength: 120 }) ?? '',
      mode,
      minutes: Math.max(0, Number(item.minutes ?? 0) || 0),
      laborHours: Math.max(0, Number(item.laborHours ?? 0) || 0),
      kw: Math.max(0, Number(item.kw ?? 0) || 0),
      rateCentsPerHour: item.rateCentsPerHour === undefined || item.rateCentsPerHour === null || item.rateCentsPerHour === ''
        ? null : Math.max(0, Math.round(Number(item.rateCentsPerHour))),
      operationCostCents: item.operationCostCents === undefined || item.operationCostCents === null || item.operationCostCents === ''
        ? null : Math.max(0, Math.round(Number(item.operationCostCents))),
    };
  });
  return {
    productCount,
    kerfMm,
    rotationAllowed: body.rotationAllowed === true,
    cutComponents,
    consumables,
    operations,
    finishing: body.finishing ? requireObject(body.finishing, 'finishing') : null,
    transport: body.transport ? (() => {
      const tr = requireObject(body.transport, 'transport');
      if (tr.mode !== undefined && !['none', 'suggested', 'manual'].includes(tr.mode)) {
        throw new HttpError(400, 'transport.mode must be none, suggested, or manual.');
      }
      return tr;
    })() : null,
    installation: body.installation ? requireObject(body.installation, 'installation') : null,
    pricingMode: body.pricingMode ?? 'markup',
    targetMargin: body.targetMargin ?? 0.25,
  };
}

export function listWorkshopRecipes({ includeInactive = false } = {}, database = db) {
  const filters = ["template_kind = 'product_recipe'"];
  if (!includeInactive) filters.push('active = 1');
  const rows = database.prepare(`
    SELECT template_code, version_number, label, payload_json, active,
      created_by, created_at, updated_at
    FROM workshop_job_templates
    WHERE ${filters.join(' AND ')}
    ORDER BY label COLLATE NOCASE, template_code, version_number DESC
  `).all();
  const latestByCode = new Map();
  for (const row of rows) {
    if (!latestByCode.has(row.template_code)) latestByCode.set(row.template_code, rowToTemplate(row));
  }
  return [...latestByCode.values()].filter((recipe) => includeInactive || recipe.active);
}

export function getWorkshopRecipe(codeInput, version = null, database = db) {
  const code = requireText(codeInput, 'recipe code', { maxLength: 64 });
  const row = version
    ? database.prepare(`SELECT * FROM workshop_job_templates
        WHERE template_code = ? AND version_number = ? AND template_kind = 'product_recipe'`).get(code, Number(version))
    : database.prepare(`SELECT * FROM workshop_job_templates
        WHERE template_code = ? AND template_kind = 'product_recipe'
        ORDER BY version_number DESC LIMIT 1`).get(code);
  if (!row) throw new HttpError(404, 'Workshop recipe was not found.');
  return rowToTemplate(row);
}

export function createWorkshopRecipe(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['label', 'payload']);
  const label = requireText(body.label, 'label', { maxLength: 120 });
  const payload = cleanRecipePayload(body.payload);
  const code = `RCP-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
  const row = database.transaction(() => saveNewTemplateVersion(database, {
    code, label, payload, version: 1, actorId, action: 'create', templateKind: 'product_recipe',
  })).immediate();
  return rowToTemplate(row);
}

export function createWorkshopRecipeVersion(codeInput, input, actorId = null, database = db) {
  const code = requireText(codeInput, 'recipe code', { maxLength: 64 });
  const body = requireObject(input);
  allowOnlyKeys(body, ['label', 'payload']);
  const current = database.prepare(`SELECT * FROM workshop_job_templates
    WHERE template_code = ? AND template_kind = 'product_recipe' ORDER BY version_number DESC LIMIT 1`).get(code);
  if (!current) throw new HttpError(404, 'Workshop recipe was not found.');
  if (current.active !== 1) throw new HttpError(409, 'An inactive recipe cannot be versioned.');
  const label = requireText(body.label ?? current.label, 'label', { maxLength: 120 });
  const payload = cleanRecipePayload(body.payload ?? JSON.parse(current.payload_json));
  const row = database.transaction(() => saveNewTemplateVersion(database, {
    code, label, payload, version: Number(current.version_number) + 1, actorId, action: 'create_version',
    oldValues: { code, version: current.version_number, label: current.label, payload: JSON.parse(current.payload_json) },
    templateKind: 'product_recipe',
  })).immediate();
  return rowToTemplate(row);
}

export function duplicateWorkshopRecipe(codeInput, input, actorId = null, database = db) {
  const code = requireText(codeInput, 'recipe code', { maxLength: 64 });
  const body = requireObject(input);
  allowOnlyKeys(body, ['label']);
  const source = database.prepare(`SELECT * FROM workshop_job_templates
    WHERE template_code = ? AND template_kind = 'product_recipe' ORDER BY version_number DESC LIMIT 1`).get(code);
  if (!source) throw new HttpError(404, 'Workshop recipe was not found.');
  const label = requireText(body.label, 'label', { maxLength: 120 });
  const payload = cleanRecipePayload(JSON.parse(source.payload_json));
  const duplicateCode = `RCP-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
  const row = database.transaction(() => saveNewTemplateVersion(database, {
    code: duplicateCode, label, payload, version: 1, actorId, action: 'duplicate',
    oldValues: { sourceCode: source.template_code, sourceVersion: source.version_number },
    templateKind: 'product_recipe',
  })).immediate();
  return rowToTemplate(row);
}

export function deactivateWorkshopRecipe(codeInput, actorId = null, database = db) {
  return deactivateWorkshopJobTemplate(codeInput, actorId, database);
}
