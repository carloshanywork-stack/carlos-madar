import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import { assertServerPrincipal } from './operation-engine.mjs';
import { getV3OperationRegistry } from './v3-operation-dispatcher.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COMMAND_RE = /^[a-z][a-z0-9_.-]{1,95}$/;
const DECISIONS = new Set(['approved', 'rejected']);
const STATES = new Set(['pending', 'approved', 'rejected', 'stale']);
const MAX_PAGE_SIZE = 100;

function requireAdmin(principal) {
  if (principal?.role !== 'admin' || principal.appCode !== 'web'
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('approvals.manage')) {
    throw new DomainError('FORBIDDEN', 403, 'اعتمادات العمليات متاحة لأدمن V3 المخوّل فقط.');
  }
}

function parsePage(filters) {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)
      || Object.keys(filters).some((key) => !['cursor', 'limit', 'state'].includes(key))) {
    throw new DomainError('INVALID_APPROVAL_FILTER', 400, 'فلتر الاعتمادات غير صالح.');
  }
  const limit = filters.limit ?? 25;
  const state = filters.state ?? 'pending';
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE
      || (filters.cursor !== undefined && !UUID_RE.test(filters.cursor)) || !STATES.has(state)) {
    throw new DomainError('INVALID_APPROVAL_FILTER', 400, 'فلتر الاعتمادات غير صالح.');
  }
  return { limit, cursor: filters.cursor ?? null, state };
}

function safeText(value, max = 500) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return null;
  return value.trim();
}

function asRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function projectApproval(row) {
  const payload = asRecord(row.payload);
  const data = asRecord(payload?.data);
  const command = typeof payload?.command === 'string' && COMMAND_RE.test(payload.command) ? payload.command : 'unknown';
  if (!UUID_RE.test(row.id ?? '') || !UUID_RE.test(row.operation_id ?? '')
      || !UUID_RE.test(row.actor_id ?? '') || !UUID_RE.test(row.entity_id ?? '')
      || typeof row.entity_type !== 'string' || !/^[a-z][a-z0-9_]{1,63}$/.test(row.entity_type)
      || typeof row.required_permission !== 'string' || !/^[a-z][a-z0-9_.:-]{1,95}$/.test(row.required_permission)
      || !['web', 'windows', 'rep-android', 'admin-android'].includes(row.app_code)
      || (row.expected_version !== null && (!Number.isSafeInteger(row.expected_version) || row.expected_version < 0))
      || !['pending', 'approved', 'rejected', 'stale'].includes(row.state)) {
    throw new DomainError('APPROVAL_RECORD_INVALID', 503, 'فيه طلب اعتماد غير مكتمل.');
  }
  return Object.freeze({
    id: row.id, operationId: row.operation_id, actorId: row.actor_id,
    actorLogin: safeText(row.actor_login, 80), appCode: row.app_code,
    entityType: row.entity_type, entityId: row.entity_id,
    requiredPermission: row.required_permission, expectedVersion: row.expected_version,
    command, reason: safeText(data?.reason), state: row.state,
    decisionReason: safeText(row.decision_reason), decidedAt: row.decided_at,
    occurredAt: row.occurred_at, receivedAt: row.received_at
  });
}

export async function listAdminApprovals(db, principal, filters = {}) {
  requireAdmin(principal);
  await assertServerPrincipal(db, { ...principal, requiredPermission: 'approvals.manage' });
  const { limit, cursor, state } = parsePage(filters);
  const result = await db.query(`
    SELECT a.id, a.operation_id, a.required_permission, a.expected_version, a.state,
           a.reason AS decision_reason, a.decided_at,
           o.actor_id, o.entity_type, o.entity_id, o.payload, o.occurred_at, o.received_at,
           u.login AS actor_login, d.app_code
    FROM approval_requests a
    JOIN sync_operations o ON o.operation_id=a.operation_id
    JOIN users u ON u.id=o.actor_id
    JOIN devices d ON d.id=o.device_id
    WHERE ($1::uuid IS NULL OR a.id>$1)
      AND ($2::text IS NULL OR a.state=$2)
    ORDER BY a.id
    LIMIT $3
  `, [cursor, state, limit + 1]);
  const hasMore = result.rows.length > limit;
  const approvals = result.rows.slice(0, limit).map(projectApproval);
  return Object.freeze({ approvals, hasMore, nextCursor: hasMore ? approvals.at(-1)?.id ?? null : null });
}

function validateDecision(approvalId, input) {
  if (!UUID_RE.test(approvalId) || !asRecord(input)
      || Object.keys(input).some((key) => !['decision', 'reason'].includes(key))
      || !DECISIONS.has(input.decision) || typeof input.reason !== 'string'
      || input.reason.trim().length < 3 || input.reason.length > 500
      || /[\u0000-\u001f\u007f]/.test(input.reason)) {
    throw new DomainError('INVALID_APPROVAL_DECISION', 400, 'قرار الاعتماد محتاج اختيار وسبب واضح.');
  }
  return { decision: input.decision, reason: input.reason.trim() };
}

function approvalResponse(operation, approvalId, decision, entityVersion = null) {
  const result = {
    operationId: operation.operation_id, entityType: operation.entity_type,
    entityId: operation.entity_id, status: decision === 'approved' ? 'applied' : 'rejected', approvalId
  };
  if (decision === 'approved') result.entityVersion = entityVersion;
  else result.errorCode = 'ADMIN_APPROVAL_REJECTED';
  return result;
}

async function recordStaleApproval(tx, principal, operation, approvalId, reason) {
  const response = {
    ...approvalResponse(operation, approvalId, 'rejected'),
    errorCode: 'APPROVAL_STALE'
  };
  await tx.query(`
    UPDATE approval_requests SET state='stale', reviewer_id=$2, reason=$3, decided_at=NOW()
    WHERE id=$1 AND state='pending'
  `, [approvalId, principal.userId, reason]);
  await tx.query('UPDATE sync_operations SET state=\'rejected\', result=$2::jsonb WHERE operation_id=$1',
    [operation.operation_id, JSON.stringify(response)]);
  await tx.query('UPDATE sync_receipts SET result_state=\'rejected\', response=$2::jsonb WHERE operation_id=$1',
    [operation.operation_id, JSON.stringify(response)]);
  await tx.query('DELETE FROM sync_pull_events WHERE operation_id=$1', [operation.operation_id]);
  await tx.query(`
    INSERT INTO sync_pull_events
      (operation_id, actor_id, device_id, entity_type, entity_id, result_state, entity_version, occurred_at, recorded_at)
    VALUES ($1, $2, $3, $4, $5, 'rejected', NULL, $6, NOW())
  `, [operation.operation_id, operation.actor_id, operation.device_id, operation.entity_type,
    operation.entity_id, operation.occurred_at]);
  await tx.query(`
    INSERT INTO audit_log
      (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, before_data, after_data)
    VALUES ($1, $2, $3, $4, 'approval.stale', 'approval', $5, NOW(), $6::jsonb, $7::jsonb)
  `, [randomUUID(), principal.userId, principal.deviceId, operation.operation_id, approvalId,
    JSON.stringify({ state: 'pending', expectedVersion: operation.expected_version }),
    JSON.stringify({ state: 'stale', reason })]);
  return Object.freeze({ status: 'resolved', decision: 'stale', entityVersion: null });
}

export async function decideAdminApproval(db, principal, approvalId, input) {
  requireAdmin(principal);
  const decision = validateDecision(approvalId, input);
  return db.transaction(async (tx) => {
    await assertServerPrincipal(tx, { ...principal, requiredPermission: 'approvals.manage' });
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['approval:' + approvalId]);
    const found = await tx.query(`
      SELECT a.id AS approval_id, a.operation_id, a.required_permission, a.expected_version,
             a.state AS approval_state, o.actor_id, o.device_id, o.entity_type, o.entity_id,
             o.payload, o.payload_hash, o.schema_version, o.occurred_at, o.received_at
      FROM approval_requests a JOIN sync_operations o ON o.operation_id=a.operation_id
      WHERE a.id=$1 FOR UPDATE OF a, o
    `, [approvalId]);
    const operation = found.rows[0];
    if (!operation) throw new DomainError('APPROVAL_NOT_FOUND', 404, 'طلب الاعتماد مش موجود.');
    if (operation.approval_state !== 'pending') {
      if (operation.approval_state === decision.decision) return Object.freeze({ status: 'unchanged', decision: operation.approval_state, duplicate: true });
      throw new DomainError('APPROVAL_ALREADY_RESOLVED', 409, 'طلب الاعتماد اتحسم بالفعل؛ حدّث القائمة.');
    }

    let entityVersion = null;
    if (decision.decision === 'approved') {
      const payload = asRecord(operation.payload);
      const data = asRecord(payload?.data);
      const command = payload?.command;
      const route = typeof command === 'string' ? getV3OperationRegistry()[command] : null;
      if (!route || route.requiredPermission !== operation.required_permission || !data) {
        throw new DomainError('APPROVAL_OPERATION_UNSUPPORTED', 422, 'العملية الأصلية لا تطابق الصلاحية المسجلة للاعتماد.');
      }
      await assertServerPrincipal(tx, { ...principal, requiredPermission: operation.required_permission });
      if (!Number.isSafeInteger(operation.expected_version) || operation.expected_version < 0) {
        throw new DomainError('APPROVAL_VERSION_INVALID', 503, 'نسخة الكيان المطلوبة للاعتماد غير صالحة.');
      }
      const now = new Date().toISOString();
      const actor = Object.freeze({
        userId: principal.userId, deviceId: principal.deviceId, appCode: principal.appCode,
        role: principal.role, requiredPermission: operation.required_permission,
        operationId: operation.operation_id, entityType: operation.entity_type,
        entityId: operation.entity_id, baseVersion: operation.expected_version,
        occurredAt: now, payloadHash: operation.payload_hash
      });
      let applied;
      await tx.query('SAVEPOINT approval_apply');
      try {
        applied = await route.handle(tx, actor, data);
        if (applied?.status !== 'applied' || !Number.isSafeInteger(applied.entityVersion) || applied.entityVersion < 1) {
          throw new DomainError('APPROVAL_STALE', 409, 'العملية لم تعد قابلة للتطبيق.');
        }
        await tx.query('RELEASE SAVEPOINT approval_apply');
      } catch (error) {
        await tx.query('ROLLBACK TO SAVEPOINT approval_apply');
        await tx.query('RELEASE SAVEPOINT approval_apply');
        const stale = error?.code === 'APPROVAL_STALE' || (error?.status === 409 && typeof error?.code === 'string' && error.code.endsWith('_VERSION_CONFLICT'));
        if (!stale) throw error;
        return recordStaleApproval(tx, principal, operation, approvalId, decision.reason);
      }
      entityVersion = applied.entityVersion;
    }

    const response = approvalResponse(operation, approvalId, decision.decision, entityVersion);
    const resultState = response.status;
    await tx.query(`
      UPDATE approval_requests SET state=$2, reviewer_id=$3, reason=$4, decided_at=NOW()
      WHERE id=$1 AND state='pending'
    `, [approvalId, decision.decision, principal.userId, decision.reason]);
    await tx.query('UPDATE sync_operations SET state=$2, result=$3::jsonb WHERE operation_id=$1',
      [operation.operation_id, resultState, JSON.stringify(response)]);
    await tx.query('UPDATE sync_receipts SET result_state=$2, response=$3::jsonb WHERE operation_id=$1',
      [operation.operation_id, resultState, JSON.stringify(response)]);
    await tx.query('DELETE FROM sync_pull_events WHERE operation_id=$1', [operation.operation_id]);
    await tx.query(`
      INSERT INTO sync_pull_events
        (operation_id, actor_id, device_id, entity_type, entity_id, result_state, entity_version, occurred_at, recorded_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
    `, [operation.operation_id, operation.actor_id, operation.device_id, operation.entity_type,
      operation.entity_id, resultState, entityVersion, operation.occurred_at]);
    await tx.query(`
      INSERT INTO audit_log
        (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, before_data, after_data)
      VALUES ($1, $2, $3, $4, $5, 'approval', $6, NOW(), $7::jsonb, $8::jsonb)
    `, [randomUUID(), principal.userId, principal.deviceId, operation.operation_id,
      'approval.' + decision.decision, approvalId,
      JSON.stringify({ state: 'pending', expectedVersion: operation.expected_version }),
      JSON.stringify({ state: decision.decision, entityVersion, reason: decision.reason })]);
    return Object.freeze({ status: 'resolved', decision: decision.decision, entityVersion });
  });
}
