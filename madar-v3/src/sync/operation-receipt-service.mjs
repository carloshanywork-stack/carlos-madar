import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RESULT_STATES = new Set(['applied', 'pending_admin', 'conflict', 'rejected']);

function projectReceipt(row) {
  const response = row.response;
  if (!response || typeof response !== 'object' || Array.isArray(response)
      || !UUID_RE.test(response.operationId ?? '')
      || !UUID_RE.test(response.entityId ?? '')
      || typeof response.entityType !== 'string'
      || !/^[a-z][a-z0-9_]{1,63}$/.test(response.entityType)
      || response.operationId !== row.operation_id
      || response.status !== row.result_state
      || !RESULT_STATES.has(row.result_state)) {
    throw new DomainError('OPERATION_RECEIPT_UNAVAILABLE', 503, 'إيصال العملية غير مكتمل. حاول تاني بعد شوية.', { retryable: true });
  }

  const receivedAt = row.received_at instanceof Date ? row.received_at : new Date(row.received_at);
  if (!Number.isFinite(receivedAt.getTime())) {
    throw new DomainError('OPERATION_RECEIPT_UNAVAILABLE', 503, 'إيصال العملية غير مكتمل. حاول تاني بعد شوية.', { retryable: true });
  }

  const result = {
    operationId: response.operationId,
    entityType: response.entityType,
    entityId: response.entityId,
    status: response.status
  };
  if (Number.isSafeInteger(response.entityVersion)) result.entityVersion = response.entityVersion;
  if (UUID_RE.test(response.approvalId ?? '')) result.approvalId = response.approvalId;
  if (UUID_RE.test(response.conflictId ?? '')) result.conflictId = response.conflictId;
  if (Number.isSafeInteger(response.currentVersion)) result.currentVersion = response.currentVersion;
  if (typeof response.errorCode === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(response.errorCode)) {
    result.errorCode = response.errorCode;
  }

  return Object.freeze({
    operationId: row.operation_id,
    receivedAt: receivedAt.toISOString(),
    status: row.result_state,
    result: Object.freeze(result)
  });
}

export async function getOperationReceipt(db, principal, operationId) {
  if (!db || typeof db.query !== 'function') throw new TypeError('database adapter must provide query(sql, params)');
  if (!principal || !UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول من جهاز معتمد.');
  }
  if (typeof operationId !== 'string' || !UUID_RE.test(operationId)) {
    throw new DomainError('INVALID_OPERATION_ID', 400, 'معرّف العملية غير صالح.');
  }

  const result = await db.query(`
    SELECT o.operation_id, o.state AS operation_state,
           r.result_state, r.received_at, r.response
    FROM sync_operations o
    JOIN sync_receipts r ON r.operation_id=o.operation_id
    WHERE o.operation_id=$1
      AND o.actor_id=$2
      AND o.device_id=$3
      AND o.state=r.result_state
  `, [operationId, principal.userId, principal.deviceId]);
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  if (row.operation_state !== row.result_state) {
    throw new DomainError('OPERATION_RECEIPT_UNAVAILABLE', 503, 'إيصال العملية غير مكتمل. حاول تاني بعد شوية.', { retryable: true });
  }
  return projectReceipt(row);
}
