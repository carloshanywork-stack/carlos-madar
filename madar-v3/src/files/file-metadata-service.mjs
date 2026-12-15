import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const STORAGE_TARGET = 'v3_local_encrypted';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function validateInput(principal, localStore, input) {
  if (!principal || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('file.upload')) {
    throw new DomainError('FORBIDDEN', 403, 'مش مسموح للحساب بحفظ ملف في V3.');
  }
  if (!UUID_RE.test(principal.userId ?? '')) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول من جهاز معتمد.');
  if (!localStore || typeof localStore.put !== 'function' || typeof localStore.get !== 'function') {
    throw new TypeError('encrypted local file store is required');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['operationId', 'bytes', 'displayName'].includes(key))) {
    throw new DomainError('INVALID_FILE_METADATA', 400, 'بيانات الملف غير صالحة.');
  }
  if (!UUID_RE.test(input.operationId ?? '')) throw new DomainError('INVALID_FILE_OPERATION', 400, 'معرّف عملية الملف غير صالح.');
  if (!Buffer.isBuffer(input.bytes) && !(input.bytes instanceof Uint8Array)) {
    throw new DomainError('INVALID_FILE_CONTENT', 400, 'محتوى الملف لازم يكون بايتات.');
  }
  if (input.bytes.byteLength > MAX_FILE_BYTES) throw new DomainError('FILE_TOO_LARGE', 413, 'حجم الملف أكبر من الحد المحلي.');
  if (typeof input.displayName !== 'string' || input.displayName !== input.displayName.trim()
      || input.displayName.length < 1 || input.displayName.length > 255
      || /[\\/\u0000-\u001f\u007f]/.test(input.displayName)) {
    throw new DomainError('INVALID_FILE_METADATA', 400, 'اسم الملف غير صالح.');
  }
}

function projectIndexedFile(row, duplicate) {
  if (!row || !UUID_RE.test(row.id ?? '') || !/^[0-9a-f]{64}$/.test(row.sha256 ?? '')
      || !Number.isSafeInteger(Number(row.byte_size)) || Number(row.byte_size) < 0
      || !['pending', 'accepted', 'rejected'].includes(row.scan_state)) {
    throw new DomainError('FILE_INDEX_INVALID', 503, 'فهرس الملف غير مكتمل.');
  }
  if (row.scan_state === 'rejected') throw new DomainError('FILE_CONTENT_REJECTED', 422, 'الملف مرفوض من مراجعة V3.');
  return Object.freeze({
    fileId: row.id,
    sha256: row.sha256,
    byteSize: Number(row.byte_size),
    scanState: row.scan_state,
    version: 1,
    duplicate
  });
}

export async function indexEncryptedLocalFile(db, principal, localStore, input) {
  if (!db || typeof db.query !== 'function' || typeof db.transaction !== 'function') {
    throw new TypeError('file metadata service requires an explicit transaction-capable database adapter');
  }
  validateInput(principal, localStore, input);
  const bytes = Buffer.from(input.bytes);
  const inputSha256 = sha256(bytes);
  const nameHash = sha256(Buffer.from(input.displayName, 'utf8'));
  const preflight = await db.query('SELECT actor_id, details FROM file_operations WHERE operation_id=$1', [input.operationId]);
  if (preflight.rows.length > 0) {
    const prior = preflight.rows[0];
    if (prior.actor_id !== principal.userId || prior.details?.sha256 !== inputSha256
        || Number(prior.details?.byte_size) !== bytes.length
        || prior.details?.display_name_sha256 !== nameHash) {
      throw new DomainError('FILE_OPERATION_ID_REUSED', 409, 'معرّف عملية الملف مستخدم بمحتوى مختلف.');
    }
  }
  const stored = await localStore.put(bytes);
  if (!stored || stored.byteSize !== bytes.length || !/^[0-9a-f]{64}$/.test(stored.sha256 ?? '')
      || stored.sha256 !== inputSha256 || typeof stored.relativeKey !== 'string') {
    throw new DomainError('FILE_STORE_RESULT_INVALID', 503, 'مخزن الملفات رجّع نتيجة غير مكتملة.');
  }
  const verified = await localStore.get(stored.relativeKey, { sha256: stored.sha256, byteSize: stored.byteSize });
  if (!Buffer.isBuffer(verified) || !verified.equals(bytes)) {
    throw new DomainError('FILE_INTEGRITY_FAILED', 422, 'تعذر التحقق من نسخة الملف المشفرة.');
  }
  const details = { sha256: stored.sha256, byte_size: stored.byteSize, display_name_sha256: nameHash };

  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.operationId]);
    const prior = await tx.query(`
      SELECT file_id, actor_id, details
      FROM file_operations
      WHERE operation_id=$1
      FOR UPDATE
    `, [input.operationId]);
    if (prior.rows.length > 0) {
      const row = prior.rows[0];
      if (row.actor_id !== principal.userId || row.details?.sha256 !== details.sha256
          || Number(row.details?.byte_size) !== details.byte_size
          || row.details?.display_name_sha256 !== details.display_name_sha256) {
        throw new DomainError('FILE_OPERATION_ID_REUSED', 409, 'معرّف عملية الملف مستخدم بمحتوى مختلف.');
      }
      const existing = await tx.query('SELECT id, sha256, byte_size, scan_state FROM files WHERE id=$1 FOR UPDATE', [row.file_id]);
      if (existing.rows.length !== 1) throw new DomainError('FILE_INDEX_INVALID', 503, 'فهرس الملف غير مكتمل.');
      return projectIndexedFile(existing.rows[0], true);
    }

    const inserted = await tx.query(`
      INSERT INTO files (id, sha256, byte_size, mime_type, display_name, scan_state, created_by, created_at)
      VALUES ($1, $2, $3, 'application/octet-stream', $4, 'pending', $5, NOW())
      ON CONFLICT (sha256, byte_size) DO NOTHING
      RETURNING id, sha256, byte_size, scan_state
    `, [randomUUID(), stored.sha256, stored.byteSize, input.displayName, principal.userId]);
    const duplicate = inserted.rows.length === 0;
    const file = duplicate
      ? (await tx.query('SELECT id, sha256, byte_size, scan_state FROM files WHERE sha256=$1 AND byte_size=$2 FOR UPDATE', [stored.sha256, stored.byteSize])).rows[0]
      : inserted.rows[0];
    if (!file) throw new DomainError('FILE_INDEX_INVALID', 503, 'تعذر قراءة فهرس الملف بعد الحفظ.');
    const projected = projectIndexedFile(file, duplicate);

    await tx.query(`
      INSERT INTO file_versions (id, file_id, version, sha256, byte_size, created_at, created_by)
      VALUES ($1, $2, 1, $3, $4, NOW(), $5)
      ON CONFLICT (file_id, version) DO NOTHING
    `, [randomUUID(), file.id, stored.sha256, stored.byteSize, principal.userId]);
    const version = await tx.query('SELECT sha256, byte_size FROM file_versions WHERE file_id=$1 AND version=1', [file.id]);
    if (version.rows.length !== 1 || version.rows[0].sha256 !== stored.sha256 || Number(version.rows[0].byte_size) !== stored.byteSize) {
      throw new DomainError('FILE_VERSION_CONFLICT', 409, 'إصدار الملف الموجود لا يطابق البايتات المحفوظة.');
    }

    await tx.query(`
      INSERT INTO file_locations
        (id, file_id, storage_target, relative_key, verified_at, verified_sha256, status)
      VALUES ($1, $2, $3, $4, NOW(), $5, 'verified')
      ON CONFLICT (storage_target, relative_key) DO NOTHING
    `, [randomUUID(), file.id, STORAGE_TARGET, stored.relativeKey, stored.sha256]);
    const location = await tx.query(`
      SELECT file_id, verified_sha256, status
      FROM file_locations
      WHERE storage_target=$1 AND relative_key=$2
    `, [STORAGE_TARGET, stored.relativeKey]);
    if (location.rows.length !== 1 || location.rows[0].file_id !== file.id
        || location.rows[0].verified_sha256 !== stored.sha256 || location.rows[0].status !== 'verified') {
      throw new DomainError('FILE_LOCATION_CONFLICT', 409, 'موقع الملف المحلي مرتبط بفهرس مختلف.');
    }

    await tx.query(`
      INSERT INTO file_operations
        (id, file_id, operation_kind, operation_id, actor_id, occurred_at, details)
      VALUES ($1, $2, 'ingest', $3, $4, NOW(), $5::jsonb)
    `, [randomUUID(), file.id, input.operationId, principal.userId, JSON.stringify(details)]);
    return projected;
  });
}
