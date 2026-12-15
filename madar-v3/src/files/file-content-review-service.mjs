import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const STORAGE_TARGET = 'v3_local_encrypted';

function requireAdmin(principal) {
  if (!principal || !Array.isArray(principal.permissionCodes)
      || !principal.permissionCodes.includes('maintenance.manage')) {
    throw new DomainError('FORBIDDEN', 403, 'مراجعة محتوى الملفات متاحة للأدمن فقط.');
  }
  if (principal.role !== 'admin' || !UUID_RE.test(principal.userId ?? '')) {
    throw new DomainError('FORBIDDEN', 403, 'مراجعة محتوى الملفات متاحة للأدمن فقط.');
  }
}

function validateLimit(limit) {
  if (limit === undefined) return 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new DomainError('INVALID_FILE_FILTER', 400, 'حجم صفحة مراجعة الملفات لازم يكون من 1 لـ100.');
  }
  return limit;
}

function safeScannerResult(result) {
  if (!result || result.engine !== 'Microsoft Defender AMSI'
      || typeof result.engineVersion !== 'string' || !result.engineVersion
      || typeof result.signatureVersion !== 'string' || !result.signatureVersion
      || !['clean', 'detected'].includes(result.result)
      || !Number.isInteger(result.amsiResult)
      || (result.result === 'clean' && ![0, 1].includes(result.amsiResult))
      || (result.result === 'detected' && result.amsiResult !== 32768)
      || !Number.isFinite(Date.parse(result.signatureUpdatedAt))
      || !Number.isFinite(Date.parse(result.scannedAt))) {
    throw new DomainError('FILE_SCANNER_RESULT_INVALID', 503, 'نتيجة ماسح المحتوى غير موثوقة أو غير مكتملة؛ الملف سيظل محجوبًا.');
  }
  return result;
}

async function lockPendingFile(tx, fileId) {
  const result = await tx.query(`
    SELECT f.id, f.sha256, f.byte_size, f.display_name, f.scan_state,
           fl.relative_key, fl.verified_sha256
    FROM files f
    JOIN file_locations fl ON fl.file_id=f.id
      AND fl.storage_target=$2 AND fl.status='verified' AND fl.verified_sha256=f.sha256
    WHERE f.id=$1
    ORDER BY fl.verified_at DESC, fl.id
    LIMIT 1
    FOR UPDATE OF f, fl
  `, [fileId, STORAGE_TARGET]);
  if (result.rows.length !== 1) throw new DomainError('FILE_SCAN_SOURCE_UNAVAILABLE', 409, 'الملف لا يملك موقعًا محليًا متحققًا للفحص.');
  const row = result.rows[0];
  if (row.scan_state !== 'pending') throw new DomainError('FILE_SCAN_NOT_PENDING', 409, 'الملف ليس في انتظار مراجعة المحتوى.');
  const byteSize = Number(row.byte_size);
  if (!Number.isSafeInteger(byteSize) || byteSize < 0 || byteSize > MAX_FILE_BYTES
      || !/^[0-9a-f]{64}$/.test(row.sha256 ?? '')
      || row.verified_sha256 !== row.sha256
      || row.relative_key !== `${row.sha256.slice(0, 2)}/${row.sha256}.m3f`) {
    throw new DomainError('FILE_SCAN_SOURCE_INVALID', 409, 'بيانات موقع الملف لا تطابق بصمته؛ سيظل محجوبًا.');
  }
  return { ...row, byte_size: byteSize };
}

export async function listPendingFileContentReviews(db, principal, limit) {
  requireAdmin(principal);
  const boundedLimit = validateLimit(limit);
  const result = await db.query(`
    SELECT f.id, f.sha256, f.byte_size, f.display_name, f.created_at,
           COUNT(DISTINCT l.id)::int AS link_count
    FROM files f
    JOIN file_locations fl ON fl.file_id=f.id
      AND fl.storage_target=$1 AND fl.status='verified' AND fl.verified_sha256=f.sha256
    LEFT JOIN file_links l ON l.file_id=f.id AND l.deleted_at IS NULL
    WHERE f.scan_state='pending'
    GROUP BY f.id, f.sha256, f.byte_size, f.display_name, f.created_at
    ORDER BY f.created_at, f.id
    LIMIT $2
  `, [STORAGE_TARGET, boundedLimit]);
  return Object.freeze(result.rows.map((row) => Object.freeze({
    fileId: row.id,
    sha256: row.sha256,
    byteSize: Number(row.byte_size),
    displayName: row.display_name,
    createdAt: row.created_at,
    activeLinkCount: Number(row.link_count),
    scanState: 'pending',
    downloadable: false
  })));
}

export async function reviewPendingFileContent(db, principal, fileStore, scanner, fileId) {
  requireAdmin(principal);
  if (!UUID_RE.test(fileId ?? '')) throw new DomainError('INVALID_FILE_ID', 400, 'معرّف الملف غير صالح.');
  if (!fileStore || typeof fileStore.get !== 'function') {
    throw new DomainError('FILES_NOT_CONFIGURED', 503, 'مخزن الملفات المشفر غير متاح للمراجعة.');
  }
  if (!scanner || typeof scanner.scan !== 'function') {
    throw new DomainError('FILE_SCANNER_UNAVAILABLE', 503, 'ماسح محتوى موثوق غير مهيأ؛ سيظل الملف محجوبًا.');
  }

  const source = await db.transaction((tx) => lockPendingFile(tx, fileId));
  let bytes = await fileStore.get(source.relative_key, { sha256: source.sha256, byteSize: source.byte_size });
  if (!Buffer.isBuffer(bytes) || bytes.length !== source.byte_size
      || createHash('sha256').update(bytes).digest('hex') !== source.sha256) {
    bytes?.fill(0);
    throw new DomainError('FILE_INTEGRITY_FAILED', 422, 'تعذر مطابقة بايتات الملف مع الفهرس؛ سيظل محجوبًا.');
  }
  let result;
  try {
    try {
      result = safeScannerResult(await scanner.scan({
        bytes,
        sha256: source.sha256,
        byteSize: source.byte_size,
        displayName: source.display_name
      }));
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError('FILE_SCANNER_FAILED', 503, 'فشل ماسح المحتوى؛ سيظل الملف محجوبًا.');
    }
  } finally {
    bytes.fill(0);
    bytes = null;
  }

  const reviewed = await db.transaction(async (tx) => {
    const current = await lockPendingFile(tx, fileId);
    if (current.sha256 !== source.sha256 || current.byte_size !== source.byte_size
        || current.relative_key !== source.relative_key) {
      throw new DomainError('FILE_SCAN_SOURCE_CHANGED', 409, 'موقع أو بصمة الملف اتغيرت أثناء الفحص؛ سيظل محجوبًا.');
    }
    const scanState = result.result === 'clean' ? 'accepted' : 'rejected';
    const updated = await tx.query(`
      UPDATE files SET scan_state=$2 WHERE id=$1 AND scan_state='pending'
      RETURNING id, scan_state
    `, [fileId, scanState]);
    if (updated.rows.length !== 1) throw new DomainError('FILE_SCAN_STATE_CHANGED', 409, 'حالة الفحص اتغيرت أثناء المراجعة.');
    if (scanState === 'rejected') {
      const quarantined = await tx.query(`
        UPDATE file_locations SET status='quarantined'
        WHERE file_id=$1 AND storage_target=$2 AND status='verified' AND verified_sha256=$3
        RETURNING id
      `, [fileId, STORAGE_TARGET, source.sha256]);
      if (quarantined.rows.length < 1) throw new DomainError('FILE_SCAN_SOURCE_CHANGED', 409, 'تعذر عزل موقع الملف المرفوض.');
    }
    const operationId = randomUUID();
    const details = {
      engine: result.engine,
      engineVersion: result.engineVersion,
      signatureVersion: result.signatureVersion,
      signatureUpdatedAt: result.signatureUpdatedAt,
      amsiResult: result.amsiResult,
      result: result.result,
      sha256: source.sha256,
      byteSize: source.byte_size,
      scannedAt: result.scannedAt
    };
    await tx.query(`
      INSERT INTO file_operations (id,file_id,operation_kind,operation_id,actor_id,occurred_at,details)
      VALUES ($1,$2,'verify',$3,$4,NOW(),$5::jsonb)
    `, [randomUUID(), fileId, operationId, principal.userId, JSON.stringify(details)]);
    await tx.query(`
      INSERT INTO audit_log (id,actor_id,device_id,operation_id,action,entity_type,entity_id,occurred_at,before_data,after_data)
      VALUES ($1,$2,$3,$4,$5,'file',$6,NOW(),$7::jsonb,$8::jsonb)
    `, [randomUUID(), principal.userId, principal.deviceId ?? null, operationId,
      scanState === 'accepted' ? 'file.content_scan.accepted' : 'file.content_scan.rejected', fileId,
      JSON.stringify({ scanState: 'pending' }), JSON.stringify({ scanState, ...details })]);
    return Object.freeze({
      fileId,
      scanState,
      downloadable: scanState === 'accepted',
      ...details
    });
  });
  return reviewed;
}
