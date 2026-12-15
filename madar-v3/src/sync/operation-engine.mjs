import { createHash } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const APPS = new Set(['web', 'windows', 'rep-android', 'admin-android']);
const ROLES = new Set(['admin', 'operations', 'rep']);
const OUTCOMES = new Set(['applied', 'pending_admin', 'conflict', 'rejected']);
const FORBIDDEN_AUTHORITY_FIELDS = new Set([
  'actorid', 'userid', 'deviceid', 'role', 'roles', 'permissions', 'permissioncodes',
  'approvedby', 'grantedby', 'reviewerid', 'decisionby', 'owneruserid', 'submittedby',
  'principal', 'authorization', 'auth', '__proto__', 'prototype', 'constructor'
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stableJson(value, seen = new WeakSet()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new DomainError('INVALID_OPERATION_PAYLOAD', 400, 'بيانات العملية مش بصيغة صالحة.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new DomainError('INVALID_OPERATION_PAYLOAD', 400, 'بيانات العملية مش بصيغة صالحة.');
    seen.add(value);
    const entries = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) throw new DomainError('INVALID_OPERATION_PAYLOAD', 400, 'بيانات العملية مش بصيغة صالحة.');
      entries.push(stableJson(value[index], seen));
    }
    seen.delete(value);
    return '[' + entries.join(',') + ']';
  }
  if (isRecord(value)) {
    const prototype = Object.getPrototypeOf(value);
    if ((prototype !== Object.prototype && prototype !== null) || Object.getOwnPropertySymbols(value).length > 0 || seen.has(value)) {
      throw new DomainError('INVALID_OPERATION_PAYLOAD', 400, 'بيانات العملية مش بصيغة صالحة.');
    }
    seen.add(value);
    const output = '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key], seen)).join(',') + '}';
    seen.delete(value);
    return output;
  }
  throw new DomainError('INVALID_OPERATION_PAYLOAD', 400, 'بيانات العملية مش بصيغة صالحة.');
}

function assertNoClientAuthorityFields(value, path = '') {
  if (!isRecord(value) && !Array.isArray(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_AUTHORITY_FIELDS.has(key.replace(/[_-]/g, '').toLowerCase())) {
      throw new DomainError('CLIENT_AUTHORITY_FIELD', 400, 'بيانات العملية فيها حقل صلاحية يحدده الخادم.', { fieldNames: [path + key] });
    }
    assertNoClientAuthorityFields(child, path + key + '.');
  }
}

function hashPayload(value) {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

function validateOperation(principal, envelope, payload, requiredPermission) {
  if (typeof requiredPermission !== 'string' || !/^[a-z][a-z0-9_.:-]{1,95}$/.test(requiredPermission)) {
    throw new DomainError('PERMISSION_INVALID', 500, 'تعذر التحقق من صلاحية العملية.');
  }
  if (!isRecord(principal) || !UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')
      || !UUID_RE.test(principal.sessionId ?? '')) {
    throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول من جهاز معتمد.');
  }
  if (!ROLES.has(principal.role)) throw new DomainError('ROLE_INVALID', 403, 'الدور الحالي غير معتمد في MADAR V3.');
  if (!APPS.has(principal.appCode)) throw new DomainError('APP_INVALID', 403, 'التطبيق ده غير معتمد للعملية.');
  if (!Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes(requiredPermission)) {
    throw new DomainError('FORBIDDEN', 403, 'مش مسموح للحساب تنفيذ العملية دي.');
  }
  if (principal.appCode === 'admin-android' && principal.online !== true) {
    throw new DomainError('ADMIN_APP_ONLINE_ONLY', 403, 'تطبيق MADAR إدارة محتاج اتصال مباشر بالخادم.');
  }
  if (!isRecord(envelope)
      || !UUID_RE.test(envelope.operationId ?? '')
      || !UUID_RE.test(envelope.entityId ?? '')
      || typeof envelope.entityType !== 'string'
      || !/^[a-z][a-z0-9_]{1,63}$/.test(envelope.entityType)
      || !Number.isSafeInteger(envelope.schemaVersion)
      || envelope.schemaVersion < 1
      || (envelope.baseVersion !== null && envelope.baseVersion !== undefined && (!Number.isSafeInteger(envelope.baseVersion) || envelope.baseVersion < 1))
      || typeof envelope.occurredAt !== 'string'
      || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(envelope.occurredAt)
      || !Number.isFinite(new Date(envelope.occurredAt).getTime())) {
    throw new DomainError('INVALID_OPERATION_ENVELOPE', 400, 'بيانات العملية أو إصدارها غير صالح.');
  }
  if (!isRecord(payload)) throw new DomainError('INVALID_OPERATION_PAYLOAD', 400, 'محتوى العملية لازم يكون كائن بيانات.');
  const serialized = stableJson(payload);
  assertNoClientAuthorityFields(payload);
  if (Buffer.byteLength(serialized, 'utf8') > 256 * 1024) throw new DomainError('PAYLOAD_TOO_LARGE', 413, 'حجم العملية أكبر من الحد المسموح.');
}

function responseFor(envelope, status, extras = {}) {
  const result = {
    operationId: envelope.operationId,
    entityType: envelope.entityType,
    entityId: envelope.entityId,
    status,
    ...extras
  };
  return Object.freeze(result);
}

async function priorResult(db, principal, envelope, payloadHash) {
  const result = await db.query(`
    SELECT o.payload_hash, o.actor_id, o.device_id, o.state AS operation_state,
           r.response, r.payload_hash AS receipt_payload_hash, r.result_state AS receipt_result_state
    FROM sync_operations o
    LEFT JOIN sync_receipts r ON r.operation_id=o.operation_id
    WHERE o.operation_id=$1
  `, [envelope.operationId]);
  if (result.rows.length === 0) return null;
  const prior = result.rows[0];
  if (prior.payload_hash !== payloadHash || prior.actor_id !== principal.userId || prior.device_id !== principal.deviceId) {
    throw new DomainError('OPERATION_ID_REUSED', 409, 'معرّف العملية مستخدم بمحتوى أو جهاز مختلف.');
  }
  if (!prior.response || prior.receipt_payload_hash !== payloadHash
      || prior.receipt_result_state !== prior.operation_state || prior.operation_state !== prior.response.status) {
    throw new DomainError('OPERATION_RECEIPT_MISSING', 503, 'إيصال العملية لسه مش جاهز. حاول تاني بنفس المعرّف.', { retryable: true });
  }
  return Object.freeze({ ...prior.response, duplicate: true });
}

export async function assertServerPrincipal(db, principal) {
  const result = await db.query(`
    SELECT u.status AS user_status, e.status AS employee_status, u.employee_id,
           d.status AS device_status,
           d.owner_user_id, d.app_code AS device_app,
           r.code AS assigned_role,
           EXISTS (
             SELECT 1 FROM role_permissions rp
             JOIN permissions p ON p.id=rp.permission_id
             WHERE rp.role_id=r.id AND p.code=$6
           ) AS permission_granted,
           aa.enabled AS app_enabled
    FROM users u
    LEFT JOIN employees e ON e.id=u.employee_id
    JOIN devices d ON d.id=$2 AND d.owner_user_id=u.id
    JOIN sessions s ON s.id=$3 AND s.user_id=u.id AND s.device_id=d.id
      AND s.expires_at>NOW() AND s.revoked_at IS NULL
    JOIN app_access aa ON aa.user_id=u.id AND aa.app_code=$4
    LEFT JOIN user_roles ur ON ur.user_id=u.id AND ur.app_code=$4
      AND ur.valid_from<=NOW() AND ur.revoked_at IS NULL
    LEFT JOIN roles r ON r.id=ur.role_id AND r.code=$5
    WHERE u.id=$1
  `, [principal.userId, principal.deviceId, principal.sessionId, principal.appCode, principal.role, principal.requiredPermission]);
  const row = result.rows[0];
  if (!row || row.user_status !== 'active' || (row.employee_id && row.employee_status !== 'active')) {
    throw new DomainError('UNAUTHENTICATED', 401, 'الجلسة انتهت أو اتلغت. سجّل الدخول تاني.');
  }
  if (row.device_status !== 'approved' || row.owner_user_id !== principal.userId || row.device_app !== principal.appCode) {
    throw new DomainError('DEVICE_NOT_APPROVED', 403, 'الحساب أو الجهاز مش معتمد للعملية دي.');
  }
  if (row.app_enabled !== true || row.assigned_role !== principal.role || row.permission_granted !== true) {
    throw new DomainError('FORBIDDEN', 403, 'مش مسموح للحساب تنفيذ العملية دي.');
  }
}

function validateHandlerResult(result) {
  if (!isRecord(result) || !OUTCOMES.has(result.status)) {
    throw new DomainError('INVALID_HANDLER_RESULT', 500, 'تعذر تسجيل نتيجة العملية.');
  }
  if (result.status === 'applied' && (!Number.isSafeInteger(result.entityVersion) || result.entityVersion < 1)) {
    throw new DomainError('INVALID_HANDLER_RESULT', 500, 'نتيجة التطبيق لا تحتوي نسخة كيان صالحة.');
  }
  if (result.status === 'pending_admin' && (typeof result.requiredPermission !== 'string' || !Number.isSafeInteger(result.expectedVersion))) {
    throw new DomainError('INVALID_HANDLER_RESULT', 500, 'طلب الاعتماد لا يحتوي الصلاحية أو النسخة المطلوبة.');
  }
  if (result.status === 'conflict' && (!Number.isSafeInteger(result.currentVersion) || !isRecord(result.currentValue) || !isRecord(result.proposedValue))) {
    throw new DomainError('INVALID_HANDLER_RESULT', 500, 'تفاصيل التعارض غير مكتملة.');
  }
  if (result.status === 'rejected' && (typeof result.errorCode !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(result.errorCode))) {
    throw new DomainError('INVALID_HANDLER_RESULT', 500, 'سبب رفض العملية غير صالح.');
  }
}

export async function applyOperation(db, principal, envelope, payload, requiredPermission, handler) {
  validateOperation(principal, envelope, payload, requiredPermission);
  if (typeof handler !== 'function') throw new TypeError('handler must be a function');
  if (typeof requiredPermission !== 'string' || !/^[a-z][a-z0-9_.:-]{1,95}$/.test(requiredPermission)) {
    throw new DomainError('PERMISSION_INVALID', 500, 'تعذر التحقق من صلاحية العملية.');
  }
  const authenticatedPrincipal = Object.freeze({ ...principal, requiredPermission });
  const payloadHash = hashPayload({
    entityType: envelope.entityType,
    entityId: envelope.entityId,
    baseVersion: envelope.baseVersion ?? null,
    schemaVersion: envelope.schemaVersion,
    occurredAt: new Date(envelope.occurredAt).toISOString(),
    payload
  });

  if (!db || typeof db.transaction !== 'function') {
    throw new TypeError('database adapter must provide an explicit transaction(callback) method');
  }

  return db.transaction(async (tx) => {
    await assertServerPrincipal(tx, authenticatedPrincipal);
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [envelope.operationId]);
    const prior = await priorResult(tx, principal, envelope, payloadHash);
    if (prior) return prior;

    const occurredAt = new Date(envelope.occurredAt).toISOString();
    await tx.query(`
      INSERT INTO sync_operations
        (operation_id, device_id, actor_id, entity_type, entity_id, base_version,
         schema_version, occurred_at, received_at, payload_hash, payload, state)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), $9, $10::jsonb, 'received')
    `, [envelope.operationId, principal.deviceId, principal.userId, envelope.entityType, envelope.entityId,
      envelope.baseVersion ?? null, envelope.schemaVersion, occurredAt, payloadHash, JSON.stringify(payload)]);

    await tx.exec('SAVEPOINT apply_domain_operation');
    let handlerResult;
    try {
      handlerResult = await handler(tx, Object.freeze({
        userId: principal.userId,
        employeeId: principal.employeeId ?? null,
        deviceId: principal.deviceId,
        appCode: principal.appCode,
        role: principal.role,
        requiredPermission,
        operationId: envelope.operationId,
        entityType: envelope.entityType,
        entityId: envelope.entityId,
        baseVersion: envelope.baseVersion ?? null,
        occurredAt,
        payloadHash
      }), payload);
      validateHandlerResult(handlerResult);
      await tx.exec('RELEASE SAVEPOINT apply_domain_operation');
    } catch (error) {
      if (!(error instanceof DomainError) || error.status >= 500) throw error;
      await tx.exec('ROLLBACK TO SAVEPOINT apply_domain_operation');
      await tx.exec('RELEASE SAVEPOINT apply_domain_operation');
      const errorCode = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
        ? error.code
        : 'BUSINESS_RULE_REJECTED';
      handlerResult = { status: 'rejected', errorCode };
    }

    let response;
    if (handlerResult.status === 'applied') {
      const extras = { entityVersion: handlerResult.entityVersion };
      if (handlerResult.details !== undefined) {
        if (!isRecord(handlerResult.details)) {
          throw new DomainError('INVALID_HANDLER_RESULT', 500, 'تفاصيل نتيجة العملية غير صالحة.');
        }
        stableJson(handlerResult.details);
        extras.details = handlerResult.details;
      }
      response = responseFor(envelope, 'applied', extras);
    } else if (handlerResult.status === 'pending_admin') {
      const approvalId = envelope.operationId;
      await tx.query(`
        INSERT INTO approval_requests
          (id, operation_id, required_permission, expected_version, state)
        VALUES ($1, $2, $3, $4, 'pending')
      `, [approvalId, envelope.operationId, handlerResult.requiredPermission, handlerResult.expectedVersion]);
      response = responseFor(envelope, 'pending_admin', { approvalId });
    } else if (handlerResult.status === 'conflict') {
      const conflictId = envelope.operationId;
      await tx.query(`
        INSERT INTO conflicts
          (id, operation_id, current_version, current_value, proposed_value, state)
        VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, 'pending')
      `, [conflictId, envelope.operationId, handlerResult.currentVersion,
        JSON.stringify(handlerResult.currentValue), JSON.stringify(handlerResult.proposedValue)]);
      response = responseFor(envelope, 'conflict', { conflictId, currentVersion: handlerResult.currentVersion });
    } else {
      response = responseFor(envelope, 'rejected', { errorCode: handlerResult.errorCode });
    }

    await tx.query('UPDATE sync_operations SET state=$2, result=$3::jsonb WHERE operation_id=$1', [envelope.operationId, response.status, JSON.stringify(response)]);
    await tx.query(`
      INSERT INTO sync_receipts (operation_id, received_at, payload_hash, result_state, response)
      VALUES ($1, NOW(), $2, $3, $4::jsonb)
    `, [envelope.operationId, payloadHash, response.status, JSON.stringify(response)]);
    await tx.query(`
      INSERT INTO sync_pull_events
        (operation_id, actor_id, device_id, entity_type, entity_id, result_state,
         entity_version, occurred_at, recorded_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
    `, [envelope.operationId, principal.userId, principal.deviceId, envelope.entityType,
      envelope.entityId, response.status, response.entityVersion ?? null, occurredAt]);
    return response;
  });
}

