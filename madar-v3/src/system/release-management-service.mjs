import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const APP_CODES = new Set(['web', 'windows', 'rep-android', 'admin-android']);
const ADMIN_APPS = new Set(['web', 'windows', 'admin-android']);
const STATUSES = new Set(['draft', 'test_available', 'withdrawn', 'superseded']);
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const REVISION_RE = /^[0-9A-Za-z][0-9A-Za-z._/-]{6,79}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const PLATFORM_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const MAX_VERSION_CODE = 2_000_000_000;
const ALLOWED_NEXT = Object.freeze({
  draft: new Set(['test_available', 'withdrawn']),
  test_available: new Set(['withdrawn', 'superseded']),
  withdrawn: new Set(),
  superseded: new Set()
});
const CREATE_FIELDS = new Set([
  'appCode', 'versionCode', 'versionName', 'sourceRevision', 'sourceTreeDirty',
  'artifactSha256', 'signerCertificateSha256', 'targets'
]);
const TARGET_FIELDS = new Set([
  'platform', 'minimumVersionCode', 'maximumVersionCode', 'schemaVersion', 'optionalUpdate'
]);

function fail(code, status, message) {
  return new DomainError(code, status, message);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function invalidRelease(message = 'بيانات الإصدار غير صالحة.') {
  return fail('RELEASE_INPUT_INVALID', 400, message);
}

function invalidFilter() {
  return fail('INVALID_RELEASE_FILTER', 400, 'فلتر سجل الإصدارات غير صالح.');
}

function timestamp(value) {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw fail('RELEASE_RECORD_INVALID', 503, 'فيه سجل إصدار غير مكتمل.');
    return value.toISOString();
  }
  if (typeof value !== 'string' || value.length > 40
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    throw fail('RELEASE_RECORD_INVALID', 503, 'فيه سجل إصدار غير مكتمل.');
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw fail('RELEASE_RECORD_INVALID', 503, 'فيه سجل إصدار غير مكتمل.');
  return date.toISOString();
}

function decodeCursor(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalidFilter();
  let decoded;
  try { decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); } catch { throw invalidFilter(); }
  if (!Array.isArray(decoded) || decoded.length !== 2 || typeof decoded[0] !== 'string' || !UUID_RE.test(decoded[1])) {
    throw invalidFilter();
  }
  const createdAt = (() => {
    const date = new Date(decoded[0]);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i.test(decoded[0])
        || !Number.isFinite(date.getTime())) {
      throw invalidFilter();
    }
    return date.toISOString();
  })();
  return [createdAt, decoded[1]];
}

function requireReleaseAdmin(principal, permission = 'devices.manage') {
  if (!principal || principal.role !== 'admin' || !ADMIN_APPS.has(principal.appCode)
      || (principal.appCode === 'admin-android' && principal.online !== true)
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes(permission)) {
    throw fail('FORBIDDEN', 403, 'مش مسموح للحساب بإدارة إصدارات V3.');
  }
  if (!UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw fail('UNAUTHENTICATED', 401, 'سجّل الدخول من جهاز أدمن معتمد.');
  }
}

function nullableVersionCode(value, label) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_VERSION_CODE) {
    throw invalidRelease(`حقل ${label} في هدف الإصدار غير صالح.`);
  }
  return value;
}

function validateTarget(input, index) {
  if (!isRecord(input) || Object.keys(input).some((key) => !TARGET_FIELDS.has(key))) {
    throw invalidRelease(`هدف الإصدار رقم ${index + 1} غير صالح.`);
  }
  if (typeof input.platform !== 'string' || !PLATFORM_RE.test(input.platform)) {
    throw invalidRelease('منصة هدف الإصدار غير صالحة.');
  }
  const minimumVersionCode = nullableVersionCode(input.minimumVersionCode, 'أقل إصدار');
  const maximumVersionCode = nullableVersionCode(input.maximumVersionCode, 'أعلى إصدار');
  if (minimumVersionCode !== null && maximumVersionCode !== null && minimumVersionCode > maximumVersionCode) {
    throw invalidRelease('أقل إصدار لا يمكن أن يكون أكبر من أعلى إصدار في الهدف.');
  }
  if (!Number.isSafeInteger(input.schemaVersion) || input.schemaVersion < 1 || input.schemaVersion > 1_000_000) {
    throw invalidRelease('رقم مخطط هدف الإصدار غير صالح.');
  }
  if (input.optionalUpdate !== undefined && typeof input.optionalUpdate !== 'boolean') {
    throw invalidRelease('خاصية التحديث الاختياري لازم تكون صحيح أو خطأ.');
  }
  return Object.freeze({
    platform: input.platform,
    minimumVersionCode,
    maximumVersionCode,
    schemaVersion: input.schemaVersion,
    optionalUpdate: input.optionalUpdate !== false
  });
}

function validateCreateInput(input) {
  if (!isRecord(input) || Object.keys(input).some((key) => !CREATE_FIELDS.has(key))) {
    throw invalidRelease();
  }
  if (typeof input.appCode !== 'string' || !APP_CODES.has(input.appCode)) {
    throw invalidRelease('تطبيق الإصدار غير معتمد.');
  }
  if (!Number.isSafeInteger(input.versionCode) || input.versionCode < 1 || input.versionCode > MAX_VERSION_CODE) {
    throw invalidRelease('رقم إصدار التطبيق لازم يكون عدد صحيح موجب.');
  }
  if (typeof input.versionName !== 'string' || input.versionName.length > 48
      || /[\u0000-\u001f\u007f]/.test(input.versionName) || !VERSION_RE.test(input.versionName)) {
    throw invalidRelease('اسم إصدار التطبيق غير صالح.');
  }
  if (typeof input.sourceRevision !== 'string' || !REVISION_RE.test(input.sourceRevision)) {
    throw invalidRelease('مراجعة المصدر غير صالحة.');
  }
  if (typeof input.sourceTreeDirty !== 'boolean') {
    throw invalidRelease('حالة شجرة المصدر لازم تكون صريحة.');
  }
  if (typeof input.artifactSha256 !== 'string' || !SHA256_RE.test(input.artifactSha256)) {
    throw invalidRelease('بصمة ملف الإصدار لازم تكون SHA-256 من 64 حرفًا صغيرًا.');
  }
  let signerCertificateSha256 = null;
  if (input.signerCertificateSha256 !== undefined && input.signerCertificateSha256 !== null) {
    if (typeof input.signerCertificateSha256 !== 'string' || !SHA256_RE.test(input.signerCertificateSha256)) {
      throw invalidRelease('بصمة شهادة التوقيع غير صالحة.');
    }
    signerCertificateSha256 = input.signerCertificateSha256;
  }
  if (input.targets !== undefined && !Array.isArray(input.targets)) {
    throw invalidRelease('أهداف الإصدار لازم تكون قائمة.');
  }
  const rawTargets = input.targets ?? [];
  if (rawTargets.length > 8) throw invalidRelease('عدد أهداف الإصدار أكبر من الحد المسموح.');
  const targets = rawTargets.map(validateTarget);
  const platforms = new Set();
  for (const target of targets) {
    if (platforms.has(target.platform)) throw invalidRelease('منصة الهدف مكررة داخل الإصدار.');
    platforms.add(target.platform);
  }
  return Object.freeze({
    appCode: input.appCode,
    versionCode: input.versionCode,
    versionName: input.versionName,
    sourceRevision: input.sourceRevision,
    sourceTreeDirty: input.sourceTreeDirty,
    artifactSha256: input.artifactSha256,
    signerCertificateSha256,
    targets: Object.freeze(targets)
  });
}

function projectTarget(row) {
  return Object.freeze({
    id: row.target_id,
    platform: row.target_platform,
    minimumVersionCode: row.target_minimum_version_code === null ? null : Number(row.target_minimum_version_code),
    maximumVersionCode: row.target_maximum_version_code === null ? null : Number(row.target_maximum_version_code),
    schemaVersion: Number(row.target_schema_version),
    optionalUpdate: row.target_optional_update === true
  });
}

function groupReleaseRows(rows) {
  const byId = new Map();
  for (const row of rows) {
    const versionCode = Number(row.version_code);
    if (!UUID_RE.test(row.id ?? '') || !APP_CODES.has(row.app_code) || !STATUSES.has(row.status)
        || !Number.isSafeInteger(versionCode) || versionCode < 1 || typeof row.version_name !== 'string'
        || !SHA256_RE.test(row.artifact_sha256 ?? '')) {
      throw fail('RELEASE_RECORD_INVALID', 503, 'فيه سجل إصدار غير مكتمل.');
    }
    let release = byId.get(row.id);
    if (!release) {
      release = {
        id: row.id,
        appCode: row.app_code,
        versionCode,
        versionName: row.version_name,
        sourceRevision: row.source_revision,
        sourceTreeDirty: row.source_tree_dirty === true,
        artifactSha256: row.artifact_sha256,
        signerCertificateSha256: row.signer_certificate_sha256 ?? null,
        status: row.status,
        createdAt: timestamp(row.created_at),
        createdBy: row.created_by ?? null,
        targets: []
      };
      byId.set(row.id, release);
    }
    if (row.target_id) release.targets.push(projectTarget(row));
  }
  return [...byId.values()].map((release) => Object.freeze({
    ...release,
    targets: Object.freeze(release.targets)
  }));
}

async function loadProjectedRelease(db, releaseId) {
  const result = await db.query(`
    SELECT r.id, r.app_code, r.version_code, r.version_name, r.source_revision, r.source_tree_dirty,
           r.artifact_sha256, r.signer_certificate_sha256, r.status, r.created_at, r.created_by,
           t.id AS target_id, t.platform AS target_platform,
           t.minimum_version_code AS target_minimum_version_code,
           t.maximum_version_code AS target_maximum_version_code,
           t.schema_version AS target_schema_version,
           t.optional_update AS target_optional_update
    FROM releases r
    LEFT JOIN release_targets t ON t.release_id = r.id
    WHERE r.id=$1
    ORDER BY t.platform ASC
  `, [releaseId]);
  return groupReleaseRows(result.rows)[0] ?? null;
}

export async function listAdminReleases(db, principal, filters = {}) {
  requireReleaseAdmin(principal, 'devices.manage');
  if (!db || typeof db.query !== 'function') throw new TypeError('database adapter must provide query(sql, params)');
  if (!isRecord(filters) || Object.keys(filters).some((key) => !['cursor', 'limit', 'status', 'appCode'].includes(key))) {
    throw invalidFilter();
  }
  const status = filters.status ?? 'all';
  const appCode = filters.appCode ?? 'all';
  const limit = filters.limit === undefined ? 50 : filters.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || (status !== 'all' && !STATUSES.has(status))
      || (appCode !== 'all' && !APP_CODES.has(appCode))) {
    throw invalidFilter();
  }
  const cursor = decodeCursor(filters.cursor);
  const result = await db.query(`
    SELECT r.id, r.app_code, r.version_code, r.version_name, r.source_revision, r.source_tree_dirty,
           r.artifact_sha256, r.signer_certificate_sha256, r.status, r.created_at, r.created_by,
           t.id AS target_id, t.platform AS target_platform,
           t.minimum_version_code AS target_minimum_version_code,
           t.maximum_version_code AS target_maximum_version_code,
           t.schema_version AS target_schema_version,
           t.optional_update AS target_optional_update
    FROM (
      SELECT id, app_code, version_code, version_name, source_revision, source_tree_dirty,
             artifact_sha256, signer_certificate_sha256, status, created_at, created_by
      FROM releases
      WHERE ($1::text = 'all' OR status=$1)
        AND ($2::text = 'all' OR app_code=$2)
        AND ($3::timestamptz IS NULL OR (created_at, id) < ($3, $4))
      ORDER BY created_at DESC, id DESC
      LIMIT $5
    ) r
    LEFT JOIN release_targets t ON t.release_id = r.id
    ORDER BY r.created_at DESC, r.id DESC, t.platform ASC
  `, [status, appCode, cursor?.[0] ?? null, cursor?.[1] ?? null, limit + 1]);
  const releases = groupReleaseRows(result.rows);
  const hasMore = releases.length > limit;
  const page = hasMore ? releases.slice(0, limit) : releases;
  const last = page.at(-1);
  return Object.freeze({
    releases: Object.freeze(page),
    hasMore,
    nextCursor: hasMore && last
      ? Buffer.from(JSON.stringify([last.createdAt, last.id])).toString('base64url')
      : null
  });
}

export async function createAdminRelease(db, principal, input) {
  requireReleaseAdmin(principal, 'devices.manage');
  if (!db || typeof db.transaction !== 'function') throw new TypeError('database adapter must provide transaction(callback)');
  const normalized = validateCreateInput(input);
  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`release:${normalized.appCode}:${normalized.versionCode}`]);
    const existing = await tx.query(
      'SELECT id FROM releases WHERE app_code=$1 AND version_code=$2 FOR UPDATE',
      [normalized.appCode, normalized.versionCode]
    );
    if (existing.rows.length) {
      throw fail('RELEASE_VERSION_EXISTS', 409, 'رقم الإصدار ده مسجل بالفعل للتطبيق.');
    }
    const releaseId = randomUUID();
    await tx.query(`
      INSERT INTO releases
        (id, app_code, version_code, version_name, source_revision, source_tree_dirty,
         artifact_sha256, signer_certificate_sha256, status, created_at, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', NOW(), $9)
    `, [
      releaseId, normalized.appCode, normalized.versionCode, normalized.versionName,
      normalized.sourceRevision, normalized.sourceTreeDirty, normalized.artifactSha256,
      normalized.signerCertificateSha256, principal.userId
    ]);
    for (const target of normalized.targets) {
      await tx.query(`
        INSERT INTO release_targets
          (id, release_id, platform, minimum_version_code, maximum_version_code, schema_version, optional_update)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [
        randomUUID(), releaseId, target.platform, target.minimumVersionCode,
        target.maximumVersionCode, target.schemaVersion, target.optionalUpdate
      ]);
    }
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, device_id, action, entity_type, entity_id, occurred_at, before_data, after_data)
      VALUES ($1, $2, $3, 'release.created', 'release', $4, NOW(), NULL, $5::jsonb)
    `, [
      randomUUID(), principal.userId, principal.deviceId, releaseId,
      JSON.stringify({
        appCode: normalized.appCode, versionCode: normalized.versionCode,
        versionName: normalized.versionName, status: 'draft',
        artifactSha256: normalized.artifactSha256, targetCount: normalized.targets.length
      })
    ]);
    const release = await loadProjectedRelease(tx, releaseId);
    if (!release) throw fail('RELEASE_RECORD_INVALID', 503, 'تعذر إعادة تحميل الإصدار بعد حفظه.');
    return release;
  });
}

export async function changeAdminReleaseStatus(db, principal, releaseId, input) {
  requireReleaseAdmin(principal, 'devices.manage');
  if (!db || typeof db.transaction !== 'function') throw new TypeError('database adapter must provide transaction(callback)');
  if (!UUID_RE.test(releaseId ?? '') || !isRecord(input)
      || Object.keys(input).some((key) => !['expectedStatus', 'status', 'reason'].includes(key))) {
    throw fail('INVALID_RELEASE_DECISION', 400, 'قرار إصدار غير صالح.');
  }
  const { expectedStatus, status } = input;
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!STATUSES.has(expectedStatus) || !STATUSES.has(status) || expectedStatus === status
      || reason.length < 3 || reason.length > 500 || /[\u0000-\u001f\u007f]/.test(reason)) {
    throw fail('INVALID_RELEASE_DECISION', 400, 'اختار حالة مختلفة واكتب سببًا واضحًا للإجراء.');
  }
  if (!ALLOWED_NEXT[expectedStatus].has(status)) {
    throw fail('INVALID_RELEASE_TRANSITION', 409, 'انتقال حالة الإصدار ده غير مسموح.');
  }
  return db.transaction(async (tx) => {
    const selected = await tx.query(
      'SELECT id, app_code, version_code, signer_certificate_sha256, status FROM releases WHERE id=$1 FOR UPDATE',
      [releaseId]
    );
    const current = selected.rows[0];
    if (!current) throw fail('RELEASE_NOT_FOUND', 404, 'الإصدار المطلوب مش موجود.');
    if (current.status !== expectedStatus) {
      throw fail('RELEASE_STALE', 409, 'حالة الإصدار اتغيرت؛ حدّث القائمة وجرب تاني.');
    }
    if (status === 'test_available') {
      const readiness = await tx.query(
        'SELECT COUNT(*)::int AS target_count FROM release_targets WHERE release_id=$1',
        [releaseId]
      );
      if ((readiness.rows[0]?.target_count ?? 0) === 0) {
        throw fail('RELEASE_TARGET_REQUIRED', 409, 'حدد هدف منصة ومخطط قبل إتاحة الإصدار للاختبار.');
      }
      if (current.app_code !== 'web' && !current.signer_certificate_sha256) {
        throw fail('RELEASE_SIGNER_REQUIRED', 409, 'سجّل بصمة شهادة التوقيع قبل إتاحة إصدار التطبيق للاختبار.');
      }
    }
    await tx.query('UPDATE releases SET status=$2 WHERE id=$1', [releaseId, status]);
    await tx.query(`
      INSERT INTO audit_log
        (id, actor_id, device_id, action, entity_type, entity_id, occurred_at, before_data, after_data)
      VALUES ($1, $2, $3, 'release.status_changed', 'release', $4, NOW(), $5::jsonb, $6::jsonb)
    `, [
      randomUUID(), principal.userId, principal.deviceId, releaseId,
      JSON.stringify({ appCode: current.app_code, versionCode: Number(current.version_code), status: current.status }),
      JSON.stringify({ appCode: current.app_code, versionCode: Number(current.version_code), status, reason })
    ]);
    const release = await loadProjectedRelease(tx, releaseId);
    if (!release) throw fail('RELEASE_RECORD_INVALID', 503, 'تعذر إعادة تحميل الإصدار بعد تحديثه.');
    return release;
  });
}
