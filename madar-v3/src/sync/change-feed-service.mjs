import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BIGINT = 9223372036854775807n;
const MAX_PAGE_SIZE = 100;
const RESULT_STATES = new Set(['applied', 'pending_admin', 'conflict', 'rejected']);

function invalidFilter() {
  return new DomainError('INVALID_SYNC_PULL_FILTER', 400, 'مؤشر أو حد صفحة المزامنة غير صالح.');
}

function parseCursor(value) {
  if (value === undefined || value === null) return '0';
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(value)) throw invalidFilter();
  if (BigInt(value) > MAX_BIGINT) throw invalidFilter();
  return value;
}

function parseRecordedAt(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new DomainError('SYNC_PULL_RECORD_INVALID', 503, 'فيه سجل مزامنة غير مكتمل.');
  }
  return date.toISOString();
}

function projectChange(row) {
  if (typeof row.cursor !== 'string' || !/^[1-9]\d{0,18}$/.test(row.cursor)
      || BigInt(row.cursor) > MAX_BIGINT
      || !UUID_RE.test(row.operation_id ?? '') || !UUID_RE.test(row.entity_id ?? '')
      || !UUID_RE.test(row.device_id ?? '') || !UUID_RE.test(row.actor_id ?? '')
      || typeof row.entity_type !== 'string' || !/^[a-z][a-z0-9_]{1,63}$/.test(row.entity_type)
      || !RESULT_STATES.has(row.result_state)
      || (row.entity_version !== null && (!Number.isSafeInteger(row.entity_version) || row.entity_version < 1))) {
    throw new DomainError('SYNC_PULL_RECORD_INVALID', 503, 'فيه سجل مزامنة غير مكتمل.');
  }
  return Object.freeze({
    cursor: row.cursor,
    operationId: row.operation_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    resultState: row.result_state,
    entityVersion: row.entity_version,
    occurredAt: parseRecordedAt(row.occurred_at),
    recordedAt: parseRecordedAt(row.recorded_at)
  });
}

export async function pullOperationOutcomes(db, principal, filters = {}) {
  if (!db || typeof db.query !== 'function') throw new TypeError('database adapter must provide query(sql, params)');
  if (!principal || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('sync.pull')) {
    throw new DomainError('FORBIDDEN', 403, 'مش مسموح للحساب بسحب نتيجة المزامنة.');
  }
  if (!UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول من جهاز معتمد.');
  }
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)
      || Object.keys(filters).some((key) => !['cursor', 'limit'].includes(key))) throw invalidFilter();

  const cursor = parseCursor(filters.cursor);
  const limit = filters.limit === undefined ? 25 : filters.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw invalidFilter();

  const result = await db.query(`
    SELECT cursor::text AS cursor, operation_id, actor_id, device_id, entity_type,
           entity_id, result_state, entity_version, occurred_at, recorded_at
    FROM sync_pull_events
    WHERE actor_id=$1 AND cursor>$2::bigint
    ORDER BY cursor ASC
    LIMIT $3
  `, [principal.userId, cursor, limit + 1]);
  const hasMore = result.rows.length > limit;
  const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
  const changes = rows.map((row) => {
    if (row.actor_id !== principal.userId) {
      throw new DomainError('SYNC_PULL_RECORD_INVALID', 503, 'فيه سجل مزامنة خارج نطاق الحساب.');
    }
    return projectChange(row);
  });
  return Object.freeze({
    changes: Object.freeze(changes),
    nextCursor: changes.at(-1)?.cursor ?? cursor,
    hasMore
  });
}
