import { randomUUID } from 'node:crypto';
import { db } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import { HttpError, allowOnlyKeys, optionalText, requireObject, requireText } from '../http.js';

const TEMPLATE_FAMILIES = new Set(['sheet', 'profile', 'mixed', 'free']);
const PART_KEYS = new Set([
  'name', 'materialCode', 'widthMm', 'heightMm', 'lengthMm', 'quantity',
  'thicknessMm', 'color', 'finish', 'faceOrientation',
]);

function cleanPart(value, index) {
  requireObject(value, `parts[${index}]`);
  const unknown = Object.keys(value).find((key) => !PART_KEYS.has(key));
  if (unknown) throw new HttpError(400, `Unsupported template part field: ${unknown}.`);
  const part = {};
  for (const key of PART_KEYS) {
    const field = value[key];
    if (field === undefined || field === null) continue;
    if (key === 'faceOrientation') {
      if (!['none', 'fixed'].includes(field)) throw new HttpError(400, `parts[${index}].faceOrientation must be none or fixed.`);
      part[key] = field;
    } else if (['widthMm', 'heightMm', 'lengthMm', 'quantity', 'thicknessMm'].includes(key)) {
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

function normalizePayload(value) {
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

function rowToTemplate(row) {
  return {
    code: row.template_code,
    version: Number(row.version_number),
    label: row.label,
    payload: JSON.parse(row.payload_json),
    active: row.active === 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listWorkshopJobTemplates({ includeInactive = false } = {}, database = db) {
  const where = includeInactive ? '' : 'WHERE active = 1';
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

function saveNewTemplateVersion(database, { code, label, payload, version, actorId, action, oldValues = null }) {
  database.prepare('UPDATE workshop_job_templates SET active = 0 WHERE template_code = ?').run(code);
  const result = database.prepare(`
    INSERT INTO workshop_job_templates
      (template_code, version_number, label, payload_json, active, created_by, updated_by)
    VALUES (?, ?, ?, ?, 1, ?, ?)
  `).run(code, version, label, JSON.stringify(payload), actorId, actorId);
  const id = Number(result.lastInsertRowid);
  recordAudit({ database, actorId, action, entityType: 'workshop_job_template', entityId: id,
    oldValues, newValues: { code, version, label, payload } });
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
