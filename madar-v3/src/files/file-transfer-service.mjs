import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import { indexEncryptedLocalFile } from './file-metadata-service.mjs';
import { assertActiveFileLink } from './file-link-service.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_CHUNK_BYTES = 256 * 1024;

function requireUploadPrincipal(principal) {
  if (!principal || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('file.upload')) {
    throw new DomainError('FORBIDDEN', 403, 'مش مسموح للحساب برفع ملف في V3.');
  }
  if (!UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول من جهاز معتمد.');
  }
}

function validateUploadInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['operationId', 'expectedSha256', 'expectedBytes', 'displayName'].includes(key))) {
    throw new DomainError('INVALID_FILE_TRANSFER', 400, 'بيانات جلسة رفع الملف غير صالحة.');
  }
  if (!UUID_RE.test(input.operationId ?? '') || typeof input.expectedSha256 !== 'string'
      || !SHA256_RE.test(input.expectedSha256) || !Number.isSafeInteger(input.expectedBytes)
      || input.expectedBytes < 0 || input.expectedBytes > MAX_FILE_BYTES) {
    throw new DomainError('INVALID_FILE_TRANSFER', 400, 'بصمة الملف أو حجمه أو معرّف الرفع غير صالح.');
  }
  if (typeof input.displayName !== 'string' || input.displayName !== input.displayName.trim()
      || input.displayName.length < 1 || input.displayName.length > 255
      || /[\\/\u0000-\u001f\u007f]/.test(input.displayName)) {
    throw new DomainError('INVALID_FILE_METADATA', 400, 'اسم الملف غير صالح.');
  }
}

function projectTransfer(row) {
  return Object.freeze({
    transferId: row.id,
    state: row.state,
    direction: row.direction,
    expectedSha256: row.expected_sha256,
    expectedBytes: Number(row.expected_bytes),
    completedBytes: Number(row.completed_bytes),
    complete: row.state === 'verified'
  });
}

async function assertApprovedDevice(tx, principal) {
  const device = await tx.query(`
    SELECT 1 FROM devices d JOIN users u ON u.id=d.owner_user_id AND u.status='active'
    WHERE d.id=$1 AND d.owner_user_id=$2 AND d.status='approved'
    FOR SHARE
  `, [principal.deviceId, principal.userId]);
  if (device.rows.length !== 1) throw new DomainError('DEVICE_NOT_APPROVED', 403, 'الجهاز مش معتمد لرفع الملفات.');
}

export async function createFileUploadTransfer(db, principal, stagingStore, fileStore, input) {
  requireUploadPrincipal(principal);
  validateUploadInput(input);
  if (!db || typeof db.transaction !== 'function' || typeof db.query !== 'function') throw new TypeError('file transfer service requires a transaction-capable database adapter');
  if (!stagingStore || typeof stagingStore.putChunk !== 'function' || typeof stagingStore.readAll !== 'function') throw new TypeError('encrypted transfer staging store is required');
  if (!fileStore || typeof fileStore.put !== 'function' || typeof fileStore.get !== 'function') throw new TypeError('encrypted file store is required');

  const row = await db.transaction(async (tx) => {
    await assertApprovedDevice(tx, principal);
    const prior = await tx.query(`
      SELECT t.id, t.state, t.direction, t.expected_sha256, t.expected_bytes, t.completed_bytes,
             t.device_id, f.display_name
      FROM file_transfers t
      JOIN files f ON f.id=t.file_id
      WHERE t.operation_id=$1
      FOR UPDATE OF t
    `, [input.operationId]);
    if (prior.rows.length > 0) {
      const existing = prior.rows[0];
      if (existing.device_id !== principal.deviceId || existing.direction !== 'upload'
          || existing.expected_sha256 !== input.expectedSha256 || Number(existing.expected_bytes) !== input.expectedBytes
          || existing.display_name !== input.displayName) {
        throw new DomainError('FILE_TRANSFER_ID_REUSED', 409, 'معرّف الرفع مستخدم ببيانات مختلفة.');
      }
      return existing;
    }

    const operationCollision = await tx.query('SELECT 1 FROM file_operations WHERE operation_id=$1', [input.operationId]);
    if (operationCollision.rows.length > 0) throw new DomainError('FILE_TRANSFER_ID_REUSED', 409, 'معرّف الرفع مستخدم في عملية ملف سابقة.');

    const fileId = randomUUID();
    await tx.query(`
      INSERT INTO files (id, sha256, byte_size, mime_type, display_name, scan_state, created_by, created_at)
      VALUES ($1, $2, $3, 'application/octet-stream', $4, 'pending', $5, NOW())
      ON CONFLICT (sha256, byte_size) DO NOTHING
    `, [fileId, input.expectedSha256, input.expectedBytes, input.displayName, principal.userId]);
    const file = await tx.query(`
      SELECT id, scan_state FROM files WHERE sha256=$1 AND byte_size=$2 FOR UPDATE
    `, [input.expectedSha256, input.expectedBytes]);
    if (file.rows.length !== 1) throw new DomainError('FILE_INDEX_INVALID', 503, 'تعذر تجهيز فهرس الملف.');
    if (file.rows[0].scan_state === 'rejected') throw new DomainError('FILE_CONTENT_REJECTED', 422, 'الملف مرفوض من مراجعة V3.');

    const transferId = randomUUID();
    const inserted = await tx.query(`
      INSERT INTO file_transfers
        (id, file_id, device_id, direction, expected_sha256, expected_bytes, completed_bytes, state, started_at, operation_id)
      VALUES ($1, $2, $3, 'upload', $4, $5, 0, 'pending', NOW(), $6)
      RETURNING id, state, direction, expected_sha256, expected_bytes, completed_bytes, device_id
    `, [transferId, file.rows[0].id, principal.deviceId, input.expectedSha256, input.expectedBytes, input.operationId]);
    return { ...inserted.rows[0], display_name: input.displayName };
  });

  if (Number(row.expected_bytes) === 0 && row.state !== 'verified') {
    return completeFileUploadTransfer(db, principal, stagingStore, fileStore, row.id);
  }
  return projectTransfer(row);
}

async function findOwnedTransfer(tx, principal, transferId, { lock = false } = {}) {
  const result = await tx.query(`
    SELECT t.id, t.file_id, t.device_id, t.direction, t.expected_sha256, t.expected_bytes,
           t.completed_bytes, t.state, t.operation_id, f.display_name, f.scan_state
    FROM file_transfers t
    JOIN files f ON f.id=t.file_id
    JOIN devices d ON d.id=t.device_id AND d.owner_user_id=$2 AND d.status='approved'
    JOIN users u ON u.id=d.owner_user_id AND u.status='active'
    WHERE t.id=$1 AND t.device_id=$3
    ${lock ? 'FOR UPDATE OF t' : ''}
  `, [transferId, principal.userId, principal.deviceId]);
  if (result.rows.length !== 1) throw new DomainError('FILE_TRANSFER_NOT_FOUND', 404, 'جلسة الرفع مش موجودة على الجهاز ده.');
  return result.rows[0];
}

export async function getFileUploadTransfer(db, principal, transferId) {
  requireUploadPrincipal(principal);
  if (!UUID_RE.test(transferId ?? '')) throw new DomainError('INVALID_FILE_TRANSFER', 400, 'معرّف جلسة الرفع غير صالح.');
  return db.transaction(async (tx) => {
    const row = await findOwnedTransfer(tx, principal, transferId);
    if (row.direction !== 'upload') throw new DomainError('FILE_TRANSFER_DIRECTION_INVALID', 409, 'الجلسة مش مخصصة لرفع ملف.');
    return projectTransfer(row);
  });
}

export async function appendFileUploadChunk(db, principal, stagingStore, fileStore, transferId, offset, input) {
  requireUploadPrincipal(principal);
  if (!UUID_RE.test(transferId ?? '') || !Number.isSafeInteger(offset) || offset < 0
      || (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) || input.byteLength < 1 || input.byteLength > MAX_CHUNK_BYTES) {
    throw new DomainError('FILE_CHUNK_INVALID', 400, 'جزء الرفع أو موضعه غير صالح.');
  }
  const bytes = Buffer.from(input);
  const result = await db.transaction(async (tx) => {
    const row = await findOwnedTransfer(tx, principal, transferId, { lock: true });
    if (row.direction !== 'upload') throw new DomainError('FILE_TRANSFER_DIRECTION_INVALID', 409, 'الجلسة مش مخصصة لرفع ملف.');
    const expectedBytes = Number(row.expected_bytes);
    const completedBytes = Number(row.completed_bytes);
    if (offset + bytes.length > expectedBytes) throw new DomainError('FILE_CHUNK_RANGE_INVALID', 416, 'جزء الرفع بيتجاوز الحجم المعلن.');
    if (row.state === 'verified') {
      const stored = await fileStore.get(row.expected_sha256.slice(0, 2) + '/' + row.expected_sha256 + '.m3f', {
        sha256: row.expected_sha256, byteSize: expectedBytes
      });
      if (!stored || !stored.subarray(offset, offset + bytes.length).equals(bytes)) {
        throw new DomainError('FILE_CHUNK_REPLAY_CONFLICT', 409, 'إعادة الرفع لا تطابق المحتوى المثبت.');
      }
      return { ...row, duplicate: true };
    }
    if (!['pending', 'transferring'].includes(row.state)) throw new DomainError('FILE_TRANSFER_CLOSED', 409, 'جلسة الرفع اتقفلت.');
    if (offset < completedBytes) {
      const previous = await stagingStore.getChunk(transferId, offset);
      if (!previous?.equals(bytes)) throw new DomainError('FILE_CHUNK_REPLAY_CONFLICT', 409, 'إعادة الرفع لا تطابق الجزء المحفوظ.');
      return { ...row, duplicate: true };
    }
    if (offset !== completedBytes) throw new DomainError('FILE_CHUNK_OFFSET_MISMATCH', 409, 'موضع الرفع مش مطابق للجزء التالي.', { completedBytes });
    await stagingStore.putChunk(transferId, offset, bytes);
    const updated = await tx.query(`
      UPDATE file_transfers
      SET completed_bytes=$2, state='transferring'
      WHERE id=$1 AND state IN ('pending','transferring')
      RETURNING id, state, direction, expected_sha256, expected_bytes, completed_bytes
    `, [transferId, completedBytes + bytes.length]);
    if (updated.rows.length !== 1) throw new DomainError('FILE_TRANSFER_CLOSED', 409, 'جلسة الرفع اتقفلت أثناء الاستكمال.');
    return updated.rows[0];
  });

  if (Number(result.completed_bytes) === Number(result.expected_bytes) && result.state !== 'verified') {
    return completeFileUploadTransfer(db, principal, stagingStore, fileStore, transferId);
  }
  return Object.freeze({ ...projectTransfer(result), duplicate: result.duplicate === true });
}

export async function completeFileUploadTransfer(db, principal, stagingStore, fileStore, transferId) {
  requireUploadPrincipal(principal);
  if (!UUID_RE.test(transferId ?? '')) throw new DomainError('INVALID_FILE_TRANSFER', 400, 'معرّف جلسة الرفع غير صالح.');
  const current = await db.transaction(async (tx) => findOwnedTransfer(tx, principal, transferId, { lock: true }));
  if (current.direction !== 'upload') throw new DomainError('FILE_TRANSFER_DIRECTION_INVALID', 409, 'الجلسة مش مخصصة لرفع ملف.');
  if (current.state === 'verified') return Object.freeze({ ...projectTransfer(current), fileId: current.file_id, scanState: current.scan_state });
  if (!['pending', 'transferring'].includes(current.state)) throw new DomainError('FILE_TRANSFER_CLOSED', 409, 'جلسة الرفع اتقفلت.');
  if (Number(current.completed_bytes) !== Number(current.expected_bytes)) throw new DomainError('FILE_TRANSFER_INCOMPLETE', 409, 'الرفع لسه ناقص.');

  const bytes = await stagingStore.readAll(transferId, Number(current.expected_bytes));
  const actualHash = createHash('sha256').update(bytes).digest('hex');
  if (actualHash !== current.expected_sha256) {
    await db.transaction(async (tx) => {
      await tx.query(`UPDATE file_transfers SET state='failed' WHERE id=$1 AND state IN ('pending','transferring')`, [transferId]);
    });
    await stagingStore.remove(transferId);
    throw new DomainError('FILE_HASH_MISMATCH', 422, 'بصمة المحتوى المرفوع مش مطابقة للجلسة.');
  }

  const indexed = await indexEncryptedLocalFile(db, principal, fileStore, {
    operationId: current.operation_id,
    bytes,
    displayName: current.display_name
  });
  if (indexed.fileId !== current.file_id || indexed.sha256 !== current.expected_sha256 || indexed.byteSize !== Number(current.expected_bytes)) {
    throw new DomainError('FILE_INDEX_CONFLICT', 409, 'فهرس المحتوى لا يطابق جلسة الرفع.');
  }
  const completed = await db.transaction(async (tx) => {
    const row = await findOwnedTransfer(tx, principal, transferId, { lock: true });
    if (row.state === 'verified') return row;
    if (row.state !== 'transferring' || Number(row.completed_bytes) !== Number(row.expected_bytes)) {
      throw new DomainError('FILE_TRANSFER_STATE_CHANGED', 409, 'حالة جلسة الرفع اتغيرت أثناء الإنهاء.');
    }
    const updated = await tx.query(`
      UPDATE file_transfers SET state='verified', completed_at=NOW()
      WHERE id=$1 RETURNING id, state, direction, expected_sha256, expected_bytes, completed_bytes, file_id
    `, [transferId]);
    return updated.rows[0];
  });
  await stagingStore.remove(transferId);
  return Object.freeze({ ...projectTransfer(completed), fileId: current.file_id, scanState: indexed.scanState });
}

function validateDownloadInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['operationId', 'fileId', 'entityType', 'entityId'].includes(key))
      || !UUID_RE.test(input.operationId ?? '') || !UUID_RE.test(input.fileId ?? '')
       || !['visit', 'maintenance_card', 'sales_invoice'].includes(input.entityType) || !UUID_RE.test(input.entityId ?? '')) {
    throw new DomainError('INVALID_FILE_TRANSFER', 400, 'بيانات تنزيل المرفق غير صالحة.');
  }
}

export async function createFileDownloadTransfer(db, principal, input) {
  if (!principal || !UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول من جهاز معتمد.');
  }
  validateDownloadInput(input);
  return db.transaction(async (tx) => {
    await assertApprovedDevice(tx, principal);
    const prior = await tx.query(`
      SELECT t.id, t.file_id, t.device_id, t.direction, t.expected_sha256, t.expected_bytes, t.completed_bytes, t.state
      FROM file_transfers t WHERE t.operation_id=$1 FOR UPDATE OF t
    `, [input.operationId]);
    if (prior.rows.length > 0) {
      const row = prior.rows[0];
      if (row.device_id !== principal.deviceId || row.file_id !== input.fileId || row.direction !== 'download') {
        throw new DomainError('FILE_TRANSFER_ID_REUSED', 409, 'معرّف التنزيل مستخدم في جلسة مختلفة.');
      }
      const file = await assertActiveFileLink(tx, principal, input.fileId, input.entityType, input.entityId);
      if (file.sha256 !== row.expected_sha256 || Number(file.byte_size) !== Number(row.expected_bytes)) {
        throw new DomainError('FILE_TRANSFER_STATE_CHANGED', 409, 'بيانات الملف اتغيرت أثناء التنزيل.');
      }
      return Object.freeze({ ...projectTransfer(row), fileId: row.file_id });
    }
    if ((await tx.query('SELECT 1 FROM file_operations WHERE operation_id=$1', [input.operationId])).rows.length > 0) {
      throw new DomainError('FILE_TRANSFER_ID_REUSED', 409, 'معرّف التنزيل مستخدم في عملية ملف سابقة.');
    }
    const file = await assertActiveFileLink(tx, principal, input.fileId, input.entityType, input.entityId);
    const transferId = randomUUID();
    const zeroBytes = Number(file.byte_size) === 0;
    const result = await tx.query(`
      INSERT INTO file_transfers
        (id, file_id, device_id, direction, expected_sha256, expected_bytes, completed_bytes, state, started_at, completed_at, operation_id)
      VALUES ($1,$2,$3,'download',$4,$5,$6,$7,NOW(),$8,$9)
      RETURNING id, file_id, direction, expected_sha256, expected_bytes, completed_bytes, state
    `, [transferId, input.fileId, principal.deviceId, file.sha256, Number(file.byte_size), zeroBytes ? 0 : 0,
      zeroBytes ? 'verified' : 'pending', zeroBytes ? new Date().toISOString() : null, input.operationId]);
    return Object.freeze({ ...projectTransfer(result.rows[0]), fileId: result.rows[0].file_id });
  });
}

export async function getFileDownloadTransfer(db, principal, transferId, entityType, entityId) {
  if (!principal || !UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول من جهاز معتمد.');
  }
  if (!UUID_RE.test(transferId ?? '') || !['visit', 'maintenance_card'].includes(entityType) || !UUID_RE.test(entityId ?? '')) {
    throw new DomainError('INVALID_FILE_TRANSFER', 400, 'بيانات التنزيل غير صالحة.');
  }
  return db.transaction(async (tx) => {
    const row = await findOwnedTransfer(tx, principal, transferId);
    if (row.direction !== 'download') throw new DomainError('FILE_TRANSFER_DIRECTION_INVALID', 409, 'الجلسة مش مخصصة لتنزيل ملف.');
    const file = await assertActiveFileLink(tx, principal, row.file_id, entityType, entityId);
    if (file.sha256 !== row.expected_sha256 || Number(file.byte_size) !== Number(row.expected_bytes)) {
      throw new DomainError('FILE_TRANSFER_STATE_CHANGED', 409, 'بيانات الملف اتغيرت أثناء التنزيل.');
    }
    return Object.freeze({ ...projectTransfer(row), fileId: row.file_id });
  });
}

export async function readFileDownloadChunk(db, principal, fileStore, transferId, entityType, entityId, offset, requestedBytes = MAX_CHUNK_BYTES) {
  if (!principal || !UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول من جهاز معتمد.');
  }
  if (!UUID_RE.test(transferId ?? '') || !['visit', 'maintenance_card', 'sales_invoice'].includes(entityType) || !UUID_RE.test(entityId ?? '')
      || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(requestedBytes)
      || requestedBytes < 1 || requestedBytes > MAX_CHUNK_BYTES) {
    throw new DomainError('FILE_CHUNK_INVALID', 400, 'موضع أو حجم جزء التنزيل غير صالح.');
  }
  return db.transaction(async (tx) => {
    const row = await findOwnedTransfer(tx, principal, transferId, { lock: true });
    if (row.direction !== 'download') throw new DomainError('FILE_TRANSFER_DIRECTION_INVALID', 409, 'الجلسة مش مخصصة لتنزيل ملف.');
    const file = await assertActiveFileLink(tx, principal, row.file_id, entityType, entityId);
    const expectedBytes = Number(row.expected_bytes);
    const completedBytes = Number(row.completed_bytes);
    if (file.sha256 !== row.expected_sha256 || Number(file.byte_size) !== expectedBytes) {
      throw new DomainError('FILE_TRANSFER_STATE_CHANGED', 409, 'بيانات الملف اتغيرت أثناء التنزيل.');
    }
    if (offset > expectedBytes) throw new DomainError('FILE_CHUNK_RANGE_INVALID', 416, 'موضع التنزيل خارج حجم الملف.');
    const length = Math.min(requestedBytes, Math.max(0, expectedBytes - offset));
    if (offset < completedBytes && offset + length > completedBytes) {
      throw new DomainError('FILE_CHUNK_OFFSET_MISMATCH', 409, 'جزء التنزيل يتداخل مع التقدم المحفوظ.');
    }
    if (offset > completedBytes) throw new DomainError('FILE_CHUNK_OFFSET_MISMATCH', 409, 'موضع التنزيل مش مطابق للجزء التالي.', { completedBytes });
    const content = await fileStore.get(row.expected_sha256.slice(0, 2) + '/' + row.expected_sha256 + '.m3f', {
      sha256: row.expected_sha256, byteSize: expectedBytes
    });
    if (!content) throw new DomainError('FILE_BLOB_MISSING', 503, 'النسخة المحلية للمرفق مش موجودة.');
    const bytes = content.subarray(offset, offset + length);
    if (offset === completedBytes && length > 0) {
      const nextOffset = offset + length;
      const updated = await tx.query(`
        UPDATE file_transfers SET completed_bytes=$2, state=$3, completed_at=$4
        WHERE id=$1 AND direction='download' AND completed_bytes=$5
        RETURNING id, state, direction, expected_sha256, expected_bytes, completed_bytes
      `, [transferId, nextOffset, nextOffset === expectedBytes ? 'verified' : 'transferring',
        nextOffset === expectedBytes ? new Date().toISOString() : null, completedBytes]);
      if (updated.rows.length !== 1) throw new DomainError('FILE_TRANSFER_STATE_CHANGED', 409, 'تقدم التنزيل اتغير أثناء القراءة.');
      return Object.freeze({ bytes, transfer: projectTransfer(updated.rows[0]), offset, duplicate: false });
    }
    return Object.freeze({ bytes, transfer: projectTransfer(row), offset, duplicate: true });
  });
}
