import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import { redactDiagnosticDescription } from './diagnostic-report.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ADMIN_APPS = new Set(['web', 'windows', 'admin-android']);
const APP_CODES = new Set(['web', 'windows', 'rep-android', 'admin-android']);
const REPORT_APP_CODES = new Map([
  ['web', 'web'], ['windows', 'windows'], ['rep', 'rep-android'], ['admin', 'admin-android'],
  ['rep-android', 'rep-android'], ['admin-android', 'admin-android']
]);
const STATUSES = new Set(['new', 'reviewing', 'resolved', 'archived']);
const CATEGORIES = new Set(['connection', 'login', 'sync', 'storage', 'queue', 'interface', 'other']);
const ERROR_CODES = new Set([
  'APP_INIT_FAILED', 'API_UNAVAILABLE', 'AUTH_NOT_CONFIGURED', 'LOCAL_API_UNAVAILABLE',
  'LOGIN_REJECTED', 'QUEUE_SAVE_FAILED', 'STORAGE_UNAVAILABLE', 'SYNC_FAILED', 'UNKNOWN'
]);
const CONNECTIONS = new Set(['offline', 'api_shell_only', 'online', 'lan', 'cloud', 'syncing', 'conflict']);
const DESCRIPTION_MAX = 600;

function fail(code, status, message) {
  return new DomainError(code, status, message);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (isRecord(value)) return '{' + Object.keys(value).sort()
    .map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

function exactKeys(value, allowed) {
  if (!isRecord(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'ملف التشخيص فيه حقول غير مدعومة.');
  }
}

function timestamp(value) {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'وقت تقرير التشخيص غير صالح.');
    return value.toISOString();
  }
  if (typeof value !== 'string' || value.length > 40
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'وقت تقرير التشخيص غير صالح.');
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'وقت تقرير التشخيص غير صالح.');
  return date.toISOString();
}

function nullableCount(value) {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000) {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'عداد تقرير التشخيص غير صالح.');
  }
  return value;
}

function text(value, maximum, field) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum
      || /[\u0000-\u001f\u007f]/.test(value)) {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'حقل ' + field + ' في تقرير التشخيص غير صالح.');
  }
  return value;
}

function validateReport(input) {
  exactKeys(input, [
    'schema', 'reportId', 'generatedAt', 'application', 'device', 'services', 'resources', 'sync',
    'checks', 'recentSteps', 'incident', 'attachmentsIncluded', 'manuallyExported'
  ]);
  if (input.schema !== 'madar-v3-diagnostic-v1' || !UUID_RE.test(input.reportId ?? '')
      || input.attachmentsIncluded !== false || input.manuallyExported !== true) {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'صيغة تقرير التشخيص غير معتمدة.');
  }
  const generatedAt = timestamp(input.generatedAt);

  exactKeys(input.application, ['code', 'version', 'electronVersion', 'nodeVersion']);
  const normalizedAppCode = REPORT_APP_CODES.get(input.application.code);
  const application = { code: normalizedAppCode, version: text(input.application.version, 48, 'إصدار التطبيق') };
  if (!normalizedAppCode || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(application.version)) {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'هوية التطبيق أو إصداره غير صالح.');
  }
  for (const field of ['electronVersion', 'nodeVersion']) {
    if (input.application[field] !== undefined) {
      application[field] = text(input.application[field], 48, 'الإصدار');
      if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(application[field])) {
        throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'إصدار التطبيق غير صالح.');
      }
    }
  }

  exactKeys(input.device, ['platform', 'architecture', 'osVersion', 'sdkVersion']);
  const platform = text(input.device.platform, 24, 'النظام');
  const architecture = text(input.device.architecture, 40, 'المعمارية');
  if (!new Set(['win32', 'darwin', 'linux', 'android', 'ios']).has(platform)) {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'منصة تقرير التشخيص غير معتمدة.');
  }
  const device = { platform, architecture };
  if (input.device.osVersion !== undefined) device.osVersion = text(input.device.osVersion, 40, 'إصدار النظام');
  if (input.device.sdkVersion !== undefined) {
    if (!Number.isSafeInteger(input.device.sdkVersion) || input.device.sdkVersion < 1 || input.device.sdkVersion > 1000) {
      throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'إصدار Android غير صالح.');
    }
    device.sdkVersion = input.device.sdkVersion;
  }

  if (!Array.isArray(input.services) || input.services.length > 8) {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'قائمة الخدمات غير صالحة.');
  }
  const services = input.services.map((item) => {
    exactKeys(item, ['name', 'state']);
    const name = text(item.name, 32, 'الخدمة');
    const state = text(item.state, 32, 'حالة الخدمة');
    if (!new Set(['v3_local_api', 'v3_api', 'local_room']).has(name)
        || !new Set(['reachable', 'unreachable', 'unknown', 'disabled', 'available', 'not_initialized']).has(state)) {
      throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'بيانات الخدمة غير معتمدة.');
    }
    return { name, state };
  });

  exactKeys(input.resources, ['diskFreePercent']);
  const diskFreePercent = input.resources.diskFreePercent;
  if (diskFreePercent !== null && (!Number.isSafeInteger(diskFreePercent) || diskFreePercent < 0 || diskFreePercent > 100)) {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'نسبة المساحة المتاحة غير صالحة.');
  }

  exactKeys(input.sync, ['connection', 'pendingOperations', 'appliedOperations', 'localDrafts']);
  if (!CONNECTIONS.has(input.sync.connection)) throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'حالة الاتصال غير صالحة.');
  const sync = {
    connection: input.sync.connection,
    pendingOperations: nullableCount(input.sync.pendingOperations),
    appliedOperations: nullableCount(input.sync.appliedOperations),
    localDrafts: nullableCount(input.sync.localDrafts)
  };

  if (!Array.isArray(input.checks) || input.checks.length > 8) {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'قائمة الفحوص غير صالحة.');
  }
  const checks = input.checks.map((item) => {
    exactKeys(item, ['code', 'state']);
    const code = text(item.code, 40, 'الفحص');
    const state = text(item.state, 32, 'حالة الفحص');
    if (!new Set(['encrypted_local_queue', 'external_connections', 'local_database']).has(code)
        || !new Set(['available', 'disabled', 'not_initialized', 'unknown', 'unavailable']).has(state)) {
      throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'بيانات الفحص غير معتمدة.');
    }
    return { code, state };
  });

  if (!Array.isArray(input.recentSteps) || input.recentSteps.length > 20) {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'سجل الخطوات غير صالح.');
  }
  const recentSteps = input.recentSteps.map((item) => {
    exactKeys(item, ['code', 'occurredAt']);
    if (!new Set(['app_started', 'connection_check', 'login_attempt', 'logout']).has(item.code)) {
      throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'نوع الخطوة غير معتمد.');
    }
    return { code: item.code, occurredAt: timestamp(item.occurredAt) };
  });

  exactKeys(input.incident, ['screen', 'errorCode', 'descriptionCategory', 'description', 'descriptionReviewed']);
  const screen = text(input.incident.screen, 48, 'الشاشة');
  const errorCode = text(input.incident.errorCode, 64, 'نوع العطل');
  const category = input.incident.descriptionCategory;
  if (!new Set(['windows_dashboard', 'windows_login', 'windows_connection', 'windows_storage', 'windows_queue', 'rep_home', 'admin_home']).has(screen)
      || !ERROR_CODES.has(errorCode) || !CATEGORIES.has(category) || typeof input.incident.descriptionReviewed !== 'boolean') {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'تصنيف العطل غير معتمد.');
  }
  let description = null;
  if (input.incident.description !== null) {
    if (typeof input.incident.description !== 'string' || input.incident.description.length > DESCRIPTION_MAX
        || !input.incident.descriptionReviewed) {
      throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'وصف العطل لازم يكون منقحًا ومراجعًا.');
    }
    description = redactDiagnosticDescription(input.incident.description);
  }
  const incident = {
    screen, errorCode, descriptionCategory: category, description,
    descriptionReviewed: Boolean(description && input.incident.descriptionReviewed)
  };
  const report = {
    schema: 'madar-v3-diagnostic-v1', reportId: input.reportId, generatedAt, application, device,
    services, resources: { diskFreePercent }, sync, checks, recentSteps, incident,
    attachmentsIncluded: false, manuallyExported: true
  };
  if (Buffer.byteLength(JSON.stringify(report), 'utf8') > 32 * 1024) {
    throw fail('DIAGNOSTIC_REPORT_INVALID', 400, 'حجم تقرير التشخيص أكبر من الحد المسموح.');
  }
  return { report, appCode: normalizedAppCode, category, errorCode };
}

function requireAdmin(principal, permission) {
  if (!principal || principal.role !== 'admin' || !ADMIN_APPS.has(principal.appCode)
      || (principal.appCode === 'admin-android' && principal.online !== true)
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes(permission)) {
    throw fail('FORBIDDEN', 403, 'مش مسموح للحساب بإدارة تقارير التشخيص.');
  }
  if (!UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw fail('UNAUTHENTICATED', 401, 'سجّل الدخول من جهاز أدمن معتمد.');
  }
}

function invalidFilter() {
  return fail('INVALID_DIAGNOSTIC_FILTER', 400, 'فلتر تقارير التشخيص غير صالح.');
}

function decodeCursor(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalidFilter();
  let decoded;
  try { decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); } catch { throw invalidFilter(); }
  if (!Array.isArray(decoded) || decoded.length !== 2 || !UUID_RE.test(decoded[1])) throw invalidFilter();
  try { return [timestamp(decoded[0]), decoded[1]]; } catch { throw invalidFilter(); }
}

function projectRow(row) {
  if (!UUID_RE.test(row.id ?? '') || !UUID_RE.test(row.report_uuid ?? '') || !APP_CODES.has(row.app_code)
      || !STATUSES.has(row.status) || typeof row.category !== 'string'
      || !['info', 'warning', 'error', 'critical'].includes(row.severity)) {
    throw fail('DIAGNOSTIC_RECORD_INVALID', 503, 'فيه سجل تشخيص غير مكتمل.');
  }
  const validated = validateReport(row.redacted_payload);
  if (validated.report.reportId !== row.report_uuid || validated.appCode !== row.app_code
      || validated.category !== row.category) {
    throw fail('DIAGNOSTIC_RECORD_INVALID', 503, 'بيانات تقرير التشخيص مش مطابقة لسجله.');
  }
  return Object.freeze({
    id: row.id, reportId: row.report_uuid, appCode: row.app_code, category: row.category,
    severity: row.severity, status: row.status, createdAt: timestamp(row.created_at),
    archivedAt: row.archived_at === null ? null : timestamp(row.archived_at),
    report: row.redacted_payload
  });
}

function sameReport(left, right) {
  return left.app_code === right.appCode && stableJson(left.redacted_payload) === stableJson(right.report);
}

export async function importAdminDiagnostic(db, principal, input) {
  requireAdmin(principal, 'diagnostics.manage');
  if (!db || typeof db.transaction !== 'function') throw new TypeError('database adapter must provide transaction(callback)');
  if (!isRecord(input) || Object.keys(input).some((key) => key !== 'report')) {
    throw fail('DIAGNOSTIC_IMPORT_INVALID', 400, 'طلب استيراد التقرير غير صالح.');
  }
  const normalized = validateReport(input.report);
  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['diagnostic:' + normalized.report.reportId]);
    const existing = await tx.query('SELECT id, report_uuid, app_code, category, severity, redacted_payload, status, created_at, archived_at FROM diagnostics WHERE report_uuid=$1 FOR UPDATE', [normalized.report.reportId]);
    if (existing.rows.length) {
      if (!sameReport(existing.rows[0], normalized)) {
        throw fail('DIAGNOSTIC_ID_REUSED', 409, 'معرّف التقرير مستخدم بمحتوى مختلف.');
      }
      return Object.freeze({ duplicate: true, diagnostic: projectRow(existing.rows[0]) });
    }
    const severity = ['STORAGE_UNAVAILABLE', 'QUEUE_SAVE_FAILED', 'SYNC_FAILED'].includes(normalized.errorCode)
      ? 'error'
      : ['API_UNAVAILABLE', 'AUTH_NOT_CONFIGURED', 'LOCAL_API_UNAVAILABLE', 'LOGIN_REJECTED'].includes(normalized.errorCode)
        ? 'warning' : 'info';
    const id = randomUUID();
    const inserted = await tx.query(`
      INSERT INTO diagnostics
        (id, user_id, device_id, app_code, report_uuid, category, severity, redacted_payload, status, created_at)
      VALUES ($1, NULL, NULL, $2, $3, $4, $5, $6::jsonb, 'new', NOW())
      RETURNING id, report_uuid, app_code, category, severity, redacted_payload, status, created_at, archived_at
    `, [id, normalized.appCode, normalized.report.reportId, normalized.category, severity, JSON.stringify(normalized.report)]);
    const row = inserted.rows[0];
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, device_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1, $2, $3, 'diagnostic.imported', 'diagnostic', $4, NOW(), $5::jsonb)
    `, [randomUUID(), principal.userId, principal.deviceId, id,
      JSON.stringify({ reportId: normalized.report.reportId, appCode: normalized.appCode, status: 'new' })]);
    return Object.freeze({ duplicate: false, diagnostic: projectRow(row) });
  });
}

export async function listAdminDiagnostics(db, principal, filters = {}) {
  requireAdmin(principal, 'diagnostics.read');
  if (!db || typeof db.query !== 'function') throw new TypeError('database adapter must provide query(sql, params)');
  if (!isRecord(filters) || Object.keys(filters).some((key) => !['cursor', 'limit', 'status', 'appCode'].includes(key))) throw invalidFilter();
  const cursor = decodeCursor(filters.cursor);
  const limit = filters.limit === undefined ? 25 : filters.limit;
  const status = filters.status ?? 'all';
  const appCode = filters.appCode ?? 'all';
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (status !== 'all' && !STATUSES.has(status))
      || (appCode !== 'all' && !APP_CODES.has(appCode))) throw invalidFilter();
  const result = await db.query(`
    SELECT id, report_uuid, app_code, category, severity, redacted_payload, status, created_at, archived_at
    FROM diagnostics
    WHERE ($1::text = 'all' OR status=$1)
      AND ($2::text = 'all' OR app_code=$2)
      AND ($3::timestamptz IS NULL OR (created_at, id) < ($3, $4))
    ORDER BY created_at DESC, id DESC
    LIMIT $5
  `, [status, appCode, cursor?.[0] ?? null, cursor?.[1] ?? null, limit + 1]);
  const hasMore = result.rows.length > limit;
  const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
  const diagnostics = rows.map(projectRow);
  const last = diagnostics.at(-1);
  return Object.freeze({
    diagnostics: Object.freeze(diagnostics), hasMore,
    nextCursor: hasMore && last
      ? Buffer.from(JSON.stringify([last.createdAt, last.id])).toString('base64url')
      : null
  });
}

export async function changeAdminDiagnosticStatus(db, principal, diagnosticId, input) {
  requireAdmin(principal, 'diagnostics.manage');
  if (!UUID_RE.test(diagnosticId ?? '') || !isRecord(input)
      || Object.keys(input).some((key) => !['expectedStatus', 'status', 'note'].includes(key))) {
    throw fail('INVALID_DIAGNOSTIC_DECISION', 400, 'قرار تقرير التشخيص غير صالح.');
  }
  const { expectedStatus, status } = input;
  if (!STATUSES.has(expectedStatus) || !STATUSES.has(status) || expectedStatus === status
      || typeof input.note !== 'string' || input.note.length > 1000) {
    throw fail('INVALID_DIAGNOSTIC_DECISION', 400, 'اختار حالة مختلفة واكتب ملاحظة مراجعة صالحة.');
  }
  const note = redactDiagnosticDescription(input.note);
  if (['resolved', 'archived'].includes(status) && !note) {
    throw fail('DIAGNOSTIC_RESOLUTION_REQUIRED', 400, 'اكتب ملخصًا منقحًا للحل أو سبب الأرشفة.');
  }
  const allowedNext = {
    new: new Set(['reviewing', 'resolved', 'archived']),
    reviewing: new Set(['resolved', 'archived']),
    resolved: new Set(['reviewing', 'archived']),
    archived: new Set()
  };
  if (!allowedNext[expectedStatus].has(status)) {
    throw fail('INVALID_DIAGNOSTIC_TRANSITION', 409, 'انتقال الحالة ده غير مسموح.');
  }
  return db.transaction(async (tx) => {
    const selected = await tx.query('SELECT id, report_uuid, status FROM diagnostics WHERE id=$1 FOR UPDATE', [diagnosticId]);
    const current = selected.rows[0];
    if (!current) throw fail('DIAGNOSTIC_NOT_FOUND', 404, 'تقرير التشخيص مش موجود.');
    if (current.status !== expectedStatus) throw fail('DIAGNOSTIC_STALE', 409, 'حالة التقرير اتغيرت؛ حدّث القائمة وجرب تاني.');
    const updated = await tx.query(`
      UPDATE diagnostics SET status=$2,
        archived_at=CASE WHEN $2='archived' THEN NOW() ELSE NULL END
      WHERE id=$1
      RETURNING status, archived_at
    `, [diagnosticId, status]);
    const archivedAt = updated.rows[0].archived_at === null ? null : timestamp(updated.rows[0].archived_at);
    await tx.query(`
      INSERT INTO audit_log
        (id, actor_id, device_id, action, entity_type, entity_id, occurred_at, before_data, after_data)
      VALUES ($1, $2, $3, 'diagnostic.status_changed', 'diagnostic', $4, NOW(), $5::jsonb, $6::jsonb)
    `, [randomUUID(), principal.userId, principal.deviceId, diagnosticId,
      JSON.stringify({ reportId: current.report_uuid, status: current.status }),
      JSON.stringify({ reportId: current.report_uuid, status, note })]);
    return Object.freeze({ id: diagnosticId, status, archivedAt });
  });
}
