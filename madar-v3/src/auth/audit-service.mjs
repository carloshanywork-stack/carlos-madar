import { createHash } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AUDIT_APPS = new Set(['web', 'windows', 'admin-android']);
const MAX_PAGE_SIZE = 20;
const MAX_VALUE_BYTES = 8192;
const SENSITIVE_KEY_RE = /password|token|secret|credential|authorization|privatekey/i;

function invalidFilter() {
  return new DomainError('INVALID_AUDIT_FILTER', 400, 'فلتر سجل النشاط مش صالح.');
}

function parseTimestamp(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 40
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    throw invalidFilter();
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : (() => { throw invalidFilter(); })();
}

function decodeCursor(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalidFilter();
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw invalidFilter();
  }
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || !UUID_RE.test(parsed[1])) throw invalidFilter();
  const occurredAt = parseTimestamp(parsed[0]);
  return { occurredAt, id: parsed[1] };
}

function redactData(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 16) return '[تم اختصار العمق]';
  if (Array.isArray(value)) return value.map((item) => redactData(item, depth + 1));
  const safe = {};
  for (const [key, item] of Object.entries(value)) {
    safe[key] = SENSITIVE_KEY_RE.test(key) ? '[محجوب]' : redactData(item, depth + 1);
  }
  return safe;
}

function projectData(value) {
  if (value === null || value === undefined) return null;
  const redacted = redactData(value);
  const serialized = JSON.stringify(redacted);
  const byteSize = Buffer.byteLength(serialized, 'utf8');
  if (byteSize <= MAX_VALUE_BYTES) return redacted;
  return Object.freeze({
    truncated: true,
    byteSize,
    sha256: createHash('sha256').update(serialized).digest('hex')
  });
}

function projectEvent(row) {
  const occurredAt = row.occurred_at instanceof Date ? row.occurred_at : new Date(row.occurred_at);
  if (!Number.isFinite(occurredAt.getTime()) || !UUID_RE.test(row.id ?? '')
      || (row.actor_id !== null && !UUID_RE.test(row.actor_id ?? ''))
      || (row.device_id !== null && !UUID_RE.test(row.device_id ?? ''))
      || (row.operation_id !== null && !UUID_RE.test(row.operation_id ?? ''))
      || (row.entity_id !== null && !UUID_RE.test(row.entity_id ?? ''))
      || typeof row.action !== 'string' || typeof row.entity_type !== 'string') {
    throw new DomainError('AUDIT_RECORD_INVALID', 503, 'سجل النشاط فيه سجل غير مكتمل.');
  }
  return Object.freeze({
    id: row.id,
    actorId: row.actor_id,
    deviceId: row.device_id,
    operationId: row.operation_id,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    occurredAt: occurredAt.toISOString(),
    before: projectData(row.before_data),
    after: projectData(row.after_data)
  });
}

export async function listAuditEvents(db, principal, filters = {}) {
  if (!db || typeof db.query !== 'function') throw new TypeError('database adapter must provide query(sql, params)');
  if (!principal || principal.role !== 'admin' || !AUDIT_APPS.has(principal.appCode)
      || (principal.appCode === 'admin-android' && principal.online !== true)
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('audit.read')) {
    throw new DomainError('FORBIDDEN', 403, 'مش مسموح للحساب بعرض سجل النشاط.');
  }
  if (!UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول من جهاز معتمد.');
  }
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw invalidFilter();

  const actorId = filters.actorId ?? null;
  const entityId = filters.entityId ?? null;
  const entityType = filters.entityType ?? null;
  const from = parseTimestamp(filters.from);
  const to = parseTimestamp(filters.to);
  const cursor = decodeCursor(filters.cursor);
  const limit = filters.limit === undefined ? 10 : filters.limit;
  if ((actorId !== null && !UUID_RE.test(actorId))
      || (entityId !== null && !UUID_RE.test(entityId))
      || (entityType !== null && (typeof entityType !== 'string' || !/^[a-z][a-z0-9_]{1,63}$/.test(entityType)))
      || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE
      || (from && to && from > to)) {
    throw invalidFilter();
  }

  const result = await db.query(`
    SELECT id, actor_id, device_id, operation_id, action, entity_type, entity_id,
           occurred_at, before_data, after_data
    FROM audit_log
    WHERE ($1::uuid IS NULL OR actor_id=$1)
      AND ($2::text IS NULL OR entity_type=$2)
      AND ($3::uuid IS NULL OR entity_id=$3)
      AND ($4::timestamptz IS NULL OR occurred_at >= $4)
      AND ($5::timestamptz IS NULL OR occurred_at <= $5)
      AND ($6::timestamptz IS NULL OR (occurred_at, id) < ($6, $7))
    ORDER BY occurred_at DESC, id DESC
    LIMIT $8
  `, [actorId, entityType, entityId, from, to, cursor?.occurredAt ?? null, cursor?.id ?? null, limit + 1]);
  const hasMore = result.rows.length > limit;
  const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
  const events = rows.map(projectEvent);
  const last = events.at(-1);
  const nextCursor = hasMore && last
    ? Buffer.from(JSON.stringify([last.occurredAt, last.id])).toString('base64url')
    : null;
  return Object.freeze({ events: Object.freeze(events), nextCursor });
}
