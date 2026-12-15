import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function invalidDirectoryData() {
  return new DomainError('INVALID_DIRECTORY_DATA', 400, 'بيانات الدليل غير صالحة.');
}

function requireDirectoryAdmin(actor) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'directory.manage'
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.entityId ?? '')
      || !UUID_RE.test(actor.operationId ?? '')) {
    throw new DomainError('FORBIDDEN', 403, 'إدارة دليل الصيانة متاحة للأدمن المصرح فقط.');
  }
}

function cleanName(value, max = 200) {
  if (typeof value !== 'string') throw invalidDirectoryData();
  const name = value.trim().replace(/\s+/gu, ' ');
  if (!name || name.length > max || /[\u0000-\u001f\u007f]/.test(name)) throw invalidDirectoryData();
  return name;
}

function normalizedName(value) {
  return cleanName(value).normalize('NFKC').toLowerCase();
}

function normalizeCode(value) {
  if (typeof value !== 'string') throw invalidDirectoryData();
  const code = value.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._-]{0,63}$/.test(code)) throw invalidDirectoryData();
  return code;
}

function optionalText(value, max = 500) {
  if (value === undefined || value === null || value === '') return null;
  return cleanName(value, max);
}

function coordinate(value, maximum) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -maximum || value > maximum) {
    throw invalidDirectoryData();
  }
  return value.toFixed(6);
}

function validateCreate(actor, payload, allowedKeys) {
  requireDirectoryAdmin(actor);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some((key) => !allowedKeys.includes(key))
      || actor.baseVersion !== null) throw invalidDirectoryData();
}

function mapUniqueViolation(error, code, message) {
  if (error?.code === '23505') throw new DomainError(code, 409, message);
  throw error;
}

export async function createDirectoryClient(tx, actor, payload) {
  validateCreate(actor, payload, ['clientCode', 'name', 'nameAr', 'nameEn']);
  const clientCode = normalizeCode(payload.clientCode);
  const name = cleanName(payload.name);
  const nameAr = optionalText(payload.nameAr);
  const nameEn = optionalText(payload.nameEn);
  try {
    await tx.query(`
      INSERT INTO clients (id, client_code, name, name_ar, name_en, status, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'active', NOW(), NOW())
    `, [actor.entityId, clientCode, name, nameAr, nameEn]);
  } catch (error) {
    mapUniqueViolation(error, 'CLIENT_CODE_EXISTS', 'كود العميل مستخدم بالفعل.');
  }
  return Object.freeze({ status: 'applied', entityVersion: 1, entityId: actor.entityId });
}

export async function createDirectoryArea(tx, actor, payload) {
  validateCreate(actor, payload, ['clientId', 'name']);
  if (!UUID_RE.test(payload.clientId ?? '')) throw invalidDirectoryData();
  const name = cleanName(payload.name);
  const normalized = normalizedName(name);
  const client = await tx.query('SELECT id, status FROM clients WHERE id=$1 FOR UPDATE', [payload.clientId]);
  if (client.rows.length !== 1 || client.rows[0].status !== 'active') {
    throw new DomainError('CLIENT_NOT_ACTIVE', 409, 'العميل غير موجود أو غير نشط.');
  }
  const existing = await tx.query('SELECT id FROM areas WHERE client_id=$1 AND normalized_name=$2 AND deleted_at IS NULL', [payload.clientId, normalized]);
  if (existing.rows.length > 0) throw new DomainError('AREA_ALREADY_EXISTS', 409, 'المنطقة موجودة بالفعل داخل العميل.');
  try {
    await tx.query(`
      INSERT INTO areas (id, client_id, name, normalized_name, status, created_at, updated_at)
      VALUES ($1, $2, $3, $4, 'active', NOW(), NOW())
    `, [actor.entityId, payload.clientId, name, normalized]);
  } catch (error) {
    mapUniqueViolation(error, 'AREA_ALREADY_EXISTS', 'المنطقة موجودة بالفعل داخل العميل.');
  }
  return Object.freeze({ status: 'applied', entityVersion: 1, entityId: actor.entityId });
}

export async function createDirectorySite(tx, actor, payload) {
  validateCreate(actor, payload, ['areaId', 'name', 'latitude', 'longitude', 'address']);
  if (!UUID_RE.test(payload.areaId ?? '')) throw invalidDirectoryData();
  const name = cleanName(payload.name);
  const area = await tx.query('SELECT id, status, deleted_at FROM areas WHERE id=$1 FOR UPDATE', [payload.areaId]);
  if (area.rows.length !== 1 || area.rows[0].status !== 'active' || area.rows[0].deleted_at !== null) {
    throw new DomainError('AREA_NOT_ACTIVE', 409, 'المنطقة غير موجودة أو غير نشطة.');
  }
  const latitude = coordinate(payload.latitude, 90);
  const longitude = coordinate(payload.longitude, 180);
  if ((latitude === null) !== (longitude === null)) throw invalidDirectoryData();
  const duplicate = await tx.query('SELECT id FROM sites WHERE area_id=$1 AND lower(name)=lower($2)', [payload.areaId, name]);
  if (duplicate.rows.length > 0) throw new DomainError('SITE_ALREADY_EXISTS', 409, 'الموقع موجود بالفعل داخل المنطقة.');
  await tx.query(`
    INSERT INTO sites (id, area_id, name, latitude, longitude, address, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
  `, [actor.entityId, payload.areaId, name, latitude, longitude, optionalText(payload.address)]);
  return Object.freeze({ status: 'applied', entityVersion: 1, entityId: actor.entityId });
}

export async function createDirectoryMachine(tx, actor, payload) {
  validateCreate(actor, payload, ['clientId', 'siteId', 'code', 'nameAr', 'nameEn', 'latitude', 'longitude']);
  if (!UUID_RE.test(payload.clientId ?? '')
      || (payload.siteId !== null && payload.siteId !== undefined && !UUID_RE.test(payload.siteId))) throw invalidDirectoryData();
  const clientCode = await tx.query('SELECT id, status FROM clients WHERE id=$1 FOR UPDATE', [payload.clientId]);
  if (clientCode.rows.length !== 1 || clientCode.rows[0].status !== 'active') {
    throw new DomainError('CLIENT_NOT_ACTIVE', 409, 'العميل غير موجود أو غير نشط.');
  }
  if (payload.siteId) {
    const site = await tx.query(`
      SELECT s.id
      FROM sites s JOIN areas a ON a.id=s.area_id
      WHERE s.id=$1 AND a.client_id=$2 AND a.status='active' AND a.deleted_at IS NULL
    `, [payload.siteId, payload.clientId]);
    if (site.rows.length !== 1) throw new DomainError('SITE_CLIENT_MISMATCH', 409, 'الموقع مش تابع للعميل المحدد.');
  }
  const code = normalizeCode(payload.code);
  const nameAr = optionalText(payload.nameAr);
  const nameEn = optionalText(payload.nameEn);
  const latitude = coordinate(payload.latitude, 90);
  const longitude = coordinate(payload.longitude, 180);
  if ((latitude === null) !== (longitude === null)) throw invalidDirectoryData();
  try {
    await tx.query(`
      INSERT INTO machines (id, client_id, site_id, code, name_ar, name_en, status, latitude, longitude, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, NOW(), NOW())
    `, [actor.entityId, payload.clientId, payload.siteId ?? null, code, nameAr, nameEn, latitude, longitude]);
  } catch (error) {
    mapUniqueViolation(error, 'MACHINE_CODE_EXISTS', 'كود الماكينة مستخدم بالفعل عند العميل.');
  }
  return Object.freeze({ status: 'applied', entityVersion: 1, entityId: actor.entityId });
}

function requireExistingVersion(actor) {
  requireDirectoryAdmin(actor);
  if (!Number.isSafeInteger(actor.baseVersion) || actor.baseVersion < 1) throw invalidDirectoryData();
}

async function readMachineForUpdate(tx, actor) {
  const result = await tx.query(`
    SELECT id, client_id, site_id, code, status, version
    FROM machines WHERE id=$1 AND deleted_at IS NULL FOR UPDATE
  `, [actor.entityId]);
  const machine = result.rows[0];
  if (!machine || ['decommissioned', 'archived'].includes(machine.status)) {
    throw new DomainError('MACHINE_NOT_ACTIVE', 409, 'الماكينة غير متاحة للتعديل.');
  }
  if (machine.version !== actor.baseVersion) {
    throw new DomainError('MACHINE_VERSION_CONFLICT', 409, 'بيانات الماكينة اتغيرت؛ راجع النسخة الحالية.');
  }
  return machine;
}

async function addMachineHistory(tx, actor, fieldName, oldValue, newValue, reason) {
  await tx.query(`
    INSERT INTO machine_history (id, machine_id, field_name, old_value, new_value, effective_at, actor_id, operation_id, reason)
    VALUES (gen_random_uuid(), $1, $2, $3::jsonb, $4::jsonb, NOW(), $5, $6, $7)
  `, [actor.entityId, fieldName, JSON.stringify(oldValue), JSON.stringify(newValue), actor.userId, actor.operationId, reason]);
}

export async function changeDirectoryMachineCode(tx, actor, payload) {
  requireExistingVersion(actor);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some((key) => !['newCode', 'reason'].includes(key))) throw invalidDirectoryData();
  const newCode = normalizeCode(payload.newCode);
  const reason = cleanName(payload.reason, 500);
  const machine = await readMachineForUpdate(tx, actor);
  if (machine.code === newCode) return Object.freeze({ status: 'applied', entityVersion: machine.version, entityId: actor.entityId });
  try {
    const result = await tx.query(`
      UPDATE machines SET code=$1, version=version+1, updated_at=NOW()
      WHERE id=$2 AND version=$3 RETURNING version
    `, [newCode, actor.entityId, actor.baseVersion]);
    if (result.rows.length !== 1) throw new DomainError('MACHINE_VERSION_CONFLICT', 409, 'بيانات الماكينة اتغيرت؛ راجع النسخة الحالية.');
    await addMachineHistory(tx, actor, 'code', machine.code, newCode, reason);
    return Object.freeze({ status: 'applied', entityVersion: result.rows[0].version, entityId: actor.entityId });
  } catch (error) {
    mapUniqueViolation(error, 'MACHINE_CODE_EXISTS', 'كود الماكينة مستخدم بالفعل عند العميل.');
  }
}

export async function changeDirectoryMachineSite(tx, actor, payload) {
  requireExistingVersion(actor);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some((key) => !['siteId', 'reason'].includes(key))
      || (payload.siteId !== null && !UUID_RE.test(payload.siteId ?? ''))) throw invalidDirectoryData();
  const reason = cleanName(payload.reason, 500);
  const machine = await readMachineForUpdate(tx, actor);
  if (machine.site_id === (payload.siteId ?? null)) return Object.freeze({ status: 'applied', entityVersion: machine.version, entityId: actor.entityId });
  if (payload.siteId) {
    const site = await tx.query(`
      SELECT s.id
      FROM sites s JOIN areas a ON a.id=s.area_id
      WHERE s.id=$1 AND a.client_id=$2 AND a.status='active' AND a.deleted_at IS NULL
    `, [payload.siteId, machine.client_id]);
    if (site.rows.length !== 1) throw new DomainError('SITE_CLIENT_MISMATCH', 409, 'الموقع مش تابع للعميل المحدد.');
  }
  const result = await tx.query(`
    UPDATE machines SET site_id=$1, version=version+1, updated_at=NOW()
    WHERE id=$2 AND version=$3 RETURNING version
  `, [payload.siteId ?? null, actor.entityId, actor.baseVersion]);
  if (result.rows.length !== 1) throw new DomainError('MACHINE_VERSION_CONFLICT', 409, 'بيانات الماكينة اتغيرت؛ راجع النسخة الحالية.');
  await addMachineHistory(tx, actor, 'site_id', machine.site_id, payload.siteId ?? null, reason);
  return Object.freeze({ status: 'applied', entityVersion: result.rows[0].version, entityId: actor.entityId });
}
