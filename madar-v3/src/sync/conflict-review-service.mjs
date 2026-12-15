import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import { assertServerPrincipal } from './operation-engine.mjs';
import { getV3OperationRegistry } from './v3-operation-dispatcher.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COMMAND_RE = /^[a-z][a-z0-9_.-]{1,95}$/;
const REVIEWABLE = new Set(['directory.machine.code.change', 'directory.machine.site.change']);
const DECISIONS = new Set(['accepted_current', 'accepted_proposed', 'merged', 'rejected']);
const MAX_PAGE_SIZE = 100;

function requireAdmin(principal) {
  if (principal?.role !== 'admin' || principal.appCode !== 'web'
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('conflicts.manage')) {
    throw new DomainError('FORBIDDEN', 403, 'مراجعة التعارضات متاحة لأدمن V3 المخوّل فقط.');
  }
}

function parsePage(filters) {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)
      || Object.keys(filters).some((key) => !['cursor', 'limit', 'state'].includes(key))) {
    throw new DomainError('INVALID_CONFLICT_FILTER', 400, 'فلتر التعارضات غير صالح.');
  }
  const limit = filters.limit ?? 25;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE
      || (filters.cursor !== undefined && !UUID_RE.test(filters.cursor))
      || (filters.state !== undefined && !['pending', 'accepted_current', 'accepted_proposed', 'merged', 'rejected'].includes(filters.state))) {
    throw new DomainError('INVALID_CONFLICT_FILTER', 400, 'فلتر التعارضات غير صالح.');
  }
  return { limit, cursor: filters.cursor ?? null, state: filters.state ?? 'pending' };
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function stringValue(value, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return null;
  return value.trim();
}

function projectConflict(row) {
  const payload = record(row.payload);
  const data = record(payload?.data);
  const command = typeof payload?.command === 'string' && COMMAND_RE.test(payload.command) ? payload.command : 'unknown';
  let currentValue = null;
  let proposedValue = null;
  let reviewable = false;
  if (command === 'directory.machine.code.change') {
    const current = record(row.current_value);
    const proposed = record(row.proposed_value);
    const code = stringValue(current?.code);
    const newCode = stringValue(proposed?.newCode ?? proposed?.code ?? data?.newCode);
    if (code && newCode) {
      currentValue = { code };
      proposedValue = { code: newCode };
      reviewable = true;
    }
  } else if (command === 'directory.machine.site.change') {
    const current = record(row.current_value);
    const proposed = record(row.proposed_value);
    const currentSiteId = current?.siteId ?? null;
    const proposedSiteId = proposed?.siteId ?? data?.siteId ?? null;
    if ((currentSiteId === null || UUID_RE.test(currentSiteId))
        && (proposedSiteId === null || UUID_RE.test(proposedSiteId))) {
      currentValue = { siteId: currentSiteId };
      proposedValue = { siteId: proposedSiteId };
      reviewable = true;
    }
  }
  return Object.freeze({
    id: row.id, operationId: row.operation_id, actorId: row.actor_id,
    actorLogin: row.actor_login, appCode: row.app_code, entityType: row.entity_type,
    entityId: row.entity_id, clientId: row.machine_client_id ?? null,
    command, state: row.state, currentVersion: row.current_version,
    currentValue, proposedValue, reason: stringValue(data?.reason, 500),
    occurredAt: row.occurred_at, receivedAt: row.received_at,
    decisionReason: row.decision_reason, decidedAt: row.decided_at, reviewable
  });
}

export async function listAdminConflicts(db, principal, filters = {}) {
  requireAdmin(principal);
  await assertServerPrincipal(db, { ...principal, requiredPermission: 'conflicts.manage' });
  const { limit, cursor, state } = parsePage(filters);
  const result = await db.query(`
    SELECT c.id, c.operation_id, c.current_version, c.current_value, c.proposed_value,
           c.state, c.decision_reason, c.decided_at,
           o.actor_id, o.device_id, o.entity_type, o.entity_id, o.payload, o.occurred_at, o.received_at,
           u.login AS actor_login, d.app_code, m.client_id AS machine_client_id
    FROM conflicts c
    JOIN sync_operations o ON o.operation_id=c.operation_id
    JOIN users u ON u.id=o.actor_id
    JOIN devices d ON d.id=o.device_id
    LEFT JOIN machines m ON m.id=o.entity_id AND o.entity_type='machine'
    WHERE ($1::uuid IS NULL OR c.id>$1)
      AND ($2::text IS NULL OR c.state=$2)
    ORDER BY c.id
    LIMIT $3
  `, [cursor, state, limit + 1]);
  const hasMore = result.rows.length > limit;
  const conflicts = result.rows.slice(0, limit).map(projectConflict);
  return Object.freeze({ conflicts, hasMore, nextCursor: hasMore ? conflicts.at(-1)?.id ?? null : null });
}

function validateDecision(conflictId, input) {
  if (!UUID_RE.test(conflictId) || !record(input)
      || Object.keys(input).some((key) => !['decision', 'reason', 'mergeValue'].includes(key))
      || !DECISIONS.has(input.decision) || typeof input.reason !== 'string'
      || input.reason.trim().length < 3 || input.reason.length > 500
      || /[\u0000-\u001f\u007f]/.test(input.reason)) {
    throw new DomainError('INVALID_CONFLICT_DECISION', 400, 'قرار التعارض محتاج اختيار وسبب واضح.');
  }
  if ((input.decision === 'merged') !== (input.mergeValue !== undefined)) {
    throw new DomainError('INVALID_CONFLICT_DECISION', 400, 'بيانات الدمج مطلوبة لقرار الدمج فقط.');
  }
  return { decision: input.decision, reason: input.reason.trim(), mergeValue: input.mergeValue };
}

function mergedPayload(command, mergeValue, reason) {
  if (!record(mergeValue)) throw new DomainError('INVALID_CONFLICT_MERGE', 400, 'بيانات الدمج غير صالحة.');
  if (command === 'directory.machine.code.change') {
    if (Object.keys(mergeValue).some((key) => key !== 'code') || typeof mergeValue.code !== 'string'
        || !mergeValue.code.trim() || mergeValue.code.trim().length > 120) {
      throw new DomainError('INVALID_CONFLICT_MERGE', 400, 'كود الماكينة المدمج غير صالح.');
    }
    return { newCode: mergeValue.code.trim(), reason };
  }
  if (command === 'directory.machine.site.change') {
    if (Object.keys(mergeValue).some((key) => key !== 'siteId')
        || (mergeValue.siteId !== null && !UUID_RE.test(mergeValue.siteId ?? ''))) {
      throw new DomainError('INVALID_CONFLICT_MERGE', 400, 'الموقع المدمج غير صالح.');
    }
    return { siteId: mergeValue.siteId, reason };
  }
  throw new DomainError('CONFLICT_DECISION_UNSUPPORTED', 422, 'نوع التعارض محتاج مراجعة متخصصة.');
}

function responseFor(operation, decision, entityVersion) {
  if (decision === 'accepted_current' || decision === 'rejected') {
    return {
      operationId: operation.operation_id, entityType: operation.entity_type,
      entityId: operation.entity_id, status: 'rejected',
      errorCode: decision === 'accepted_current' ? 'CONFLICT_RESOLVED_TO_CURRENT' : 'CONFLICT_REJECTED',
      conflictId: operation.conflict_id
    };
  }
  return {
    operationId: operation.operation_id, entityType: operation.entity_type,
    entityId: operation.entity_id, status: 'applied', entityVersion,
    conflictId: operation.conflict_id
  };
}

export async function decideAdminConflict(db, principal, conflictId, input) {
  requireAdmin(principal);
  const decision = validateDecision(conflictId, input);
  return db.transaction(async (tx) => {
    await assertServerPrincipal(tx, { ...principal, requiredPermission: 'conflicts.manage' });
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['conflict:' + conflictId]);
    const found = await tx.query(`
      SELECT c.id AS conflict_id, c.operation_id, c.current_version, c.current_value, c.proposed_value,
             c.state, o.actor_id, o.device_id, o.entity_type, o.entity_id, o.payload, o.payload_hash,
             o.base_version, o.schema_version, o.occurred_at, o.received_at
      FROM conflicts c JOIN sync_operations o ON o.operation_id=c.operation_id
      WHERE c.id=$1 FOR UPDATE OF c, o
    `, [conflictId]);
    const operation = found.rows[0];
    if (!operation) throw new DomainError('CONFLICT_NOT_FOUND', 404, 'التعارض المطلوب مش موجود.');
    if (operation.state !== 'pending') {
      if (operation.state === decision.decision) return Object.freeze({ status: 'unchanged', decision: operation.state, duplicate: true });
      throw new DomainError('CONFLICT_ALREADY_RESOLVED', 409, 'التعارض اتحسم بالفعل؛ حدّث القائمة.');
    }
    const stored = record(operation.payload);
    const command = stored?.command;
    const data = record(stored?.data);
    if (typeof command !== 'string' || !record(data)) {
      throw new DomainError('CONFLICT_OPERATION_INVALID', 503, 'بيانات العملية الأصلية للتعارض مش مكتملة.');
    }
    let entityVersion = operation.current_version;
    if (decision.decision === 'accepted_proposed' || decision.decision === 'merged') {
      if (!REVIEWABLE.has(command)) throw new DomainError('CONFLICT_DECISION_UNSUPPORTED', 422, 'نوع التعارض محتاج مراجعة متخصصة.');
      const route = getV3OperationRegistry()[command];
      if (!route) throw new DomainError('CONFLICT_OPERATION_UNSUPPORTED', 422, 'نوع العملية مش متاح لمراجعته.');
      await assertServerPrincipal(tx, { ...principal, requiredPermission: route.requiredPermission });
      const payload = decision.decision === 'merged' ? mergedPayload(command, decision.mergeValue, decision.reason) : data;
      const now = new Date().toISOString();
      const actor = Object.freeze({
        userId: principal.userId, deviceId: principal.deviceId, appCode: principal.appCode,
        role: principal.role, requiredPermission: route.requiredPermission,
        operationId: operation.operation_id, entityType: operation.entity_type,
        entityId: operation.entity_id, baseVersion: operation.current_version,
        occurredAt: now, payloadHash: operation.payload_hash
      });
      const applied = await route.handle(tx, actor, payload);
      if (applied?.status !== 'applied' || !Number.isSafeInteger(applied.entityVersion) || applied.entityVersion < 1) {
        throw new DomainError('CONFLICT_STALE', 409, 'النسخة الحالية اتغيرت أو العملية لم تعد قابلة للتطبيق؛ التعارض يظل مفتوحًا للمراجعة.');
      }
      entityVersion = applied.entityVersion;
    }
    const response = responseFor({ ...operation, conflict_id: conflictId }, decision.decision, entityVersion);
    const resultState = response.status;
    await tx.query(`
      UPDATE conflicts SET state=$2, decision_by=$3, decision_reason=$4, decided_at=NOW()
      WHERE id=$1 AND state='pending'
    `, [conflictId, decision.decision, principal.userId, decision.reason]);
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
      VALUES ($1, $2, $3, $4, $5, 'conflict', $6, NOW(), $7::jsonb, $8::jsonb)
    `, [randomUUID(), principal.userId, principal.deviceId, operation.operation_id,
      'conflict.' + decision.decision, conflictId,
      JSON.stringify({ state: 'pending', currentVersion: operation.current_version }),
      JSON.stringify({ state: decision.decision, entityVersion, reason: decision.reason })]);
    return Object.freeze({ status: 'resolved', decision: decision.decision, entityVersion });
  });
}

