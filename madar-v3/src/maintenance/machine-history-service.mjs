import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_APPS = new Set(['web', 'windows', 'admin-android']);
const ALLOWED_FIELDS = new Map([['code', 'كود الماكينة'], ['site_id', 'الموقع']]);
const MAX_PAGE_SIZE = 50;

function invalidHistoryFilter() {
  return new DomainError('INVALID_MACHINE_HISTORY_FILTER', 400, 'فلتر تاريخ الماكينة مش صالح.');
}

function parseCursor(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalidHistoryFilter();
  let decoded;
  try { decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); }
  catch { throw invalidHistoryFilter(); }
  if (!Array.isArray(decoded) || decoded.length !== 2 || typeof decoded[0] !== 'string' || !UUID_RE.test(decoded[1])) throw invalidHistoryFilter();
  const occurredAt = new Date(decoded[0]);
  if (!Number.isFinite(occurredAt.getTime())) throw invalidHistoryFilter();
  return { occurredAt: occurredAt.toISOString(), id: decoded[1] };
}

function projectValue(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' && value.length <= 120 && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
}

export async function listMachineIdentityHistory(db, principal, machineId, filters = {}) {
  if (!db || typeof db.query !== 'function') throw new TypeError('database adapter must provide query(sql, params)');
  if (!principal || principal.role !== 'admin' || !ALLOWED_APPS.has(principal.appCode)
      || (principal.appCode === 'admin-android' && principal.online !== true)
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('directory.manage')) {
    throw new DomainError('FORBIDDEN', 403, 'مش مسموح بعرض تاريخ هوية الماكينة.');
  }
  if (!UUID_RE.test(machineId ?? '') || !filters || typeof filters !== 'object' || Array.isArray(filters)
      || Object.keys(filters).some((key) => !['cursor', 'limit'].includes(key))) throw invalidHistoryFilter();
  const limit = filters.limit === undefined ? 20 : filters.limit;
  const cursor = parseCursor(filters.cursor);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw invalidHistoryFilter();

  const machine = await db.query('SELECT id FROM machines WHERE id=$1 AND deleted_at IS NULL', [machineId]);
  if (machine.rows.length !== 1) throw new DomainError('MACHINE_NOT_FOUND', 404, 'الماكينة مش موجودة في دليل V3.');

  const result = await db.query(`
    SELECT h.id, h.field_name, h.old_value, h.new_value, h.effective_at, h.reason, u.login AS actor_login
    FROM machine_history h LEFT JOIN users u ON u.id=h.actor_id
    WHERE h.machine_id=$1 AND h.field_name IN ('code', 'site_id')
      AND ($2::timestamptz IS NULL OR (h.effective_at, h.id) < ($2, $3))
    ORDER BY h.effective_at DESC, h.id DESC
    LIMIT $4
  `, [machineId, cursor?.occurredAt ?? null, cursor?.id ?? null, limit + 1]);
  const hasMore = result.rows.length > limit;
  const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
  const events = rows.map((row) => {
    const effectiveAt = row.effective_at instanceof Date ? row.effective_at : new Date(row.effective_at);
    const fieldLabel = ALLOWED_FIELDS.get(row.field_name);
    if (!UUID_RE.test(row.id ?? '') || !fieldLabel || !Number.isFinite(effectiveAt.getTime())) {
      throw new DomainError('MACHINE_HISTORY_INVALID', 503, 'تاريخ هوية الماكينة فيه سجل غير مكتمل.');
    }
    return Object.freeze({
      id: row.id, field: row.field_name, fieldLabel,
      oldValue: projectValue(row.old_value), newValue: projectValue(row.new_value),
      reason: typeof row.reason === 'string' ? row.reason.slice(0, 500) : '',
      actorLogin: typeof row.actor_login === 'string' ? row.actor_login.slice(0, 80) : null,
      effectiveAt: effectiveAt.toISOString()
    });
  });
  const last = events.at(-1);
  const nextCursor = hasMore && last
    ? Buffer.from(JSON.stringify([last.effectiveAt, last.id])).toString('base64url')
    : null;
  return Object.freeze({ events: Object.freeze(events), nextCursor });
}
