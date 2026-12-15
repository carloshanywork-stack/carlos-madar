import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROLES = Object.freeze({
  visit: new Set(['before', 'after']),
  maintenance_card: new Set(['before', 'after', 'attachment']),
  sales_invoice: new Set(['attachment'])
});

function requirePermission(principal, permission) {
  if (!principal || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes(permission)) {
    throw new DomainError('FORBIDDEN', 403, 'مش مسموح للحساب بالوصول للمرفق ده.');
  }
  if (!UUID_RE.test(principal.userId ?? '')) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
}

function validateEntity(entityType, entityId) {
  if (!Object.hasOwn(ROLES, entityType) || !UUID_RE.test(entityId ?? '')) {
    throw new DomainError('INVALID_FILE_ENTITY', 400, 'نوع أو معرّف الكيان غير صالح.');
  }
}

function validateOperationId(operationId) {
  if (!UUID_RE.test(operationId ?? '')) throw new DomainError('INVALID_FILE_OPERATION', 400, 'معرّف عملية الملف غير صالح.');
}

function projectLink(row) {
  return Object.freeze({
    linkId: row.id,
    fileId: row.file_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    role: row.role,
    displayPosition: Number(row.display_position),
    scanState: row.scan_state,
    displayName: row.display_name,
    byteSize: Number(row.byte_size),
    sha256: row.sha256,
    downloadable: row.scan_state === 'accepted' && row.location_verified === true,
    deleted: Boolean(row.deleted_at)
  });
}

function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

async function assertEntityAccess(tx, principal, entityType, entityId) {
  validateEntity(entityType, entityId);
  if (principal.role === 'admin') {
    requirePermission(principal, entityType === 'sales_invoice' ? 'finance.manage' : 'maintenance.manage');
    const query = entityType === 'visit'
      ? `SELECT v.id FROM visits v JOIN maintenance_cards c ON c.id=v.card_id WHERE v.id=$1 AND c.deleted_at IS NULL`
      : entityType === 'maintenance_card'
        ? `SELECT c.id FROM maintenance_cards c WHERE c.id=$1 AND c.deleted_at IS NULL`
        : `SELECT i.id FROM invoices i WHERE i.id=$1 AND i.kind='sales' AND i.deleted_at IS NULL`;
    if ((await tx.query(query, [entityId])).rows.length !== 1) throw new DomainError('FILE_ENTITY_NOT_FOUND', 404, 'الكيان المرتبط بالمرفق مش موجود.');
    return;
  }
  if (principal.role !== 'rep' || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('visit.create')
      || !UUID_RE.test(principal.employeeId ?? '')) {
    throw new DomainError('FORBIDDEN', 403, 'صلاحية الكيان مش متاحة للحساب ده.');
  }
  const query = entityType === 'visit'
    ? `SELECT v.id FROM visits v JOIN maintenance_cards c ON c.id=v.card_id
       WHERE v.id=$1 AND v.rep_employee_id=$2 AND c.deleted_at IS NULL`
    : `SELECT c.id FROM maintenance_cards c JOIN maintenance_orders o ON o.id=c.order_id
       JOIN order_assignments a ON a.order_id=o.id
       WHERE c.id=$1 AND c.deleted_at IS NULL AND a.employee_id=$2 AND a.unassigned_at IS NULL
         AND a.status IN ('assigned','accepted','completed')`;
  if ((await tx.query(query, [entityId, principal.employeeId])).rows.length !== 1) {
    throw new DomainError('FILE_ENTITY_FORBIDDEN', 403, 'المرفق مش تابع لزيارة أو كارت مسند للحساب ده.');
  }
}

async function readLink(tx, linkId) {
  const result = await tx.query(`
     SELECT l.id, l.file_id, l.entity_type, l.entity_id, l.role, l.display_position, l.deleted_at, l.created_by,
            f.scan_state, f.display_name, f.byte_size, f.sha256,
            EXISTS (SELECT 1 FROM file_locations fl WHERE fl.file_id=f.id
              AND fl.status='verified' AND fl.verified_sha256=f.sha256) AS location_verified
    FROM file_links l JOIN files f ON f.id=l.file_id WHERE l.id=$1
  `, [linkId]);
  if (result.rows.length !== 1) throw new DomainError('FILE_LINK_NOT_FOUND', 404, 'رابط الملف مش موجود.');
  return result.rows[0];
}

async function priorOperation(tx, principal, operationId, kind, details) {
  const result = await tx.query(`SELECT file_id, actor_id, operation_kind, details FROM file_operations WHERE operation_id=$1 FOR UPDATE`, [operationId]);
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  const matches = kind === 'attach'
    ? row.details?.file_id === details.file_id && row.details?.entity_type === details.entity_type
      && row.details?.entity_id === details.entity_id && row.details?.role === details.role
      && Number(row.details?.display_position) === details.display_position && UUID_RE.test(row.details?.link_id ?? '')
    : stableJson(row.details) === stableJson(details);
  if (row.actor_id !== principal.userId || row.operation_kind !== kind || !matches) {
    throw new DomainError('FILE_OPERATION_ID_REUSED', 409, 'معرّف عملية الملف مستخدم بتفاصيل مختلفة.');
  }
  return row;
}

async function recordOperation(tx, principal, fileId, operationId, kind, details) {
  await tx.query(`
    INSERT INTO file_operations (id, file_id, operation_kind, operation_id, actor_id, occurred_at, details)
    VALUES ($1, $2, $3, $4, $5, NOW(), $6::jsonb)
  `, [randomUUID(), fileId, kind, operationId, principal.userId, JSON.stringify(details)]);
}

export async function attachFileLink(db, principal, input) {
  requirePermission(principal, 'file.upload');
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['operationId', 'fileId', 'entityType', 'entityId', 'role', 'displayPosition'].includes(key))) {
    throw new DomainError('INVALID_FILE_LINK', 400, 'بيانات ربط الملف غير صالحة.');
  }
  validateOperationId(input.operationId);
  validateEntity(input.entityType, input.entityId);
  if (!UUID_RE.test(input.fileId ?? '') || !ROLES[input.entityType].has(input.role)
      || !Number.isSafeInteger(input.displayPosition ?? 0) || (input.displayPosition ?? 0) < 0 || (input.displayPosition ?? 0) > 10000) {
    throw new DomainError('INVALID_FILE_LINK', 400, 'ملف الربط أو دوره أو ترتيبه غير صالح.');
  }
  const position = input.displayPosition ?? 0;
  const details = { file_id: input.fileId, entity_type: input.entityType, entity_id: input.entityId, role: input.role, display_position: position };
  return db.transaction(async (tx) => {
    const prior = await priorOperation(tx, principal, input.operationId, 'attach', details);
    if (prior) {
      return projectLink(await readLink(tx, prior.details.link_id));
    }
    await assertEntityAccess(tx, principal, input.entityType, input.entityId);
    const file = await tx.query(`
      SELECT f.id, f.sha256, f.byte_size, f.scan_state
      FROM files f JOIN file_locations l ON l.file_id=f.id AND l.status='verified' AND l.verified_sha256=f.sha256
      WHERE f.id=$1 FOR UPDATE OF f
    `, [input.fileId]);
    if (file.rows.length !== 1) throw new DomainError('FILE_NOT_READY', 409, 'الملف مش موجود في التخزين المحلي المتحقق.');
    if (file.rows[0].scan_state === 'rejected') throw new DomainError('FILE_CONTENT_REJECTED', 422, 'الملف مرفوض من مراجعة V3.');
    if (principal.role !== 'admin') {
      const owned = await tx.query(`SELECT 1 FROM files WHERE id=$1 AND created_by=$2`, [input.fileId, principal.userId]);
      if (owned.rows.length !== 1) throw new DomainError('FILE_LINK_FORBIDDEN', 403, 'المندوب يقدر يربط الملفات اللي رفعها بنفسه فقط.');
    }
    const linkId = randomUUID();
    await tx.query(`
      INSERT INTO file_links (id, file_id, entity_type, entity_id, role, display_position, created_by, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
    `, [linkId, input.fileId, input.entityType, input.entityId, input.role, position, principal.userId]);
    await recordOperation(tx, principal, input.fileId, input.operationId, 'attach', { ...details, link_id: linkId });
    return projectLink(await readLink(tx, linkId));
  });
}

export async function listFileLinks(db, principal, entityType, entityId) {
  if (!principal || !Array.isArray(principal.permissionCodes)) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
  validateEntity(entityType, entityId);
  return db.transaction(async (tx) => {
    await assertEntityAccess(tx, principal, entityType, entityId);
    const result = await tx.query(`
       SELECT l.id, l.file_id, l.entity_type, l.entity_id, l.role, l.display_position, l.deleted_at,
              f.scan_state, f.display_name, f.byte_size, f.sha256,
              EXISTS (SELECT 1 FROM file_locations fl WHERE fl.file_id=f.id
                AND fl.status='verified' AND fl.verified_sha256=f.sha256) AS location_verified
      FROM file_links l JOIN files f ON f.id=l.file_id
      WHERE l.entity_type=$1 AND l.entity_id=$2 AND l.deleted_at IS NULL
      ORDER BY l.role, l.display_position, l.created_at, l.id
    `, [entityType, entityId]);
    return Object.freeze(result.rows.map(projectLink));
  });
}

export async function assertActiveFileLink(tx, principal, fileId, entityType, entityId) {
  if (!UUID_RE.test(fileId ?? '')) throw new DomainError('INVALID_FILE_LINK', 400, 'معرّف الملف غير صالح.');
  await assertEntityAccess(tx, principal, entityType, entityId);
  const result = await tx.query(`
       SELECT f.id, f.sha256, f.byte_size, f.scan_state, f.display_name, TRUE AS location_verified
    FROM file_links l
    JOIN files f ON f.id=l.file_id
    JOIN file_locations fl ON fl.file_id=f.id AND fl.status='verified' AND fl.verified_sha256=f.sha256
    WHERE l.file_id=$1 AND l.entity_type=$2 AND l.entity_id=$3 AND l.deleted_at IS NULL
    ORDER BY l.created_at DESC, l.id LIMIT 1
  `, [fileId, entityType, entityId]);
  if (result.rows.length !== 1) throw new DomainError('FILE_LINK_NOT_FOUND', 404, 'المرفق مش مربوط بالكيان ده.');
  if (result.rows[0].scan_state !== 'accepted') throw new DomainError('FILE_SCAN_PENDING', 423, 'المرفق محجوز لحد ما مراجعة سلامة الملف تكتمل.');
  return result.rows[0];
}

export async function detachFileLink(db, principal, linkId, operationId) {
  requirePermission(principal, 'file.upload');
  if (!UUID_RE.test(linkId ?? '')) throw new DomainError('INVALID_FILE_LINK', 400, 'معرّف رابط الملف غير صالح.');
  validateOperationId(operationId);
  return db.transaction(async (tx) => {
    const first = await readLink(tx, linkId);
    const details = { link_id: linkId };
    const prior = await priorOperation(tx, principal, operationId, 'detach', details);
    if (prior) return projectLink(await readLink(tx, linkId));
    await assertEntityAccess(tx, principal, first.entity_type, first.entity_id);
    if (first.deleted_at) throw new DomainError('FILE_LINK_ALREADY_DELETED', 409, 'الرابط محذوف بالفعل.');
    if (principal.role !== 'admin' && first.created_by !== principal.userId) {
      throw new DomainError('FILE_LINK_FORBIDDEN', 403, 'الحساب مش مالك رابط الملف.');
    }
    const updated = await tx.query(`UPDATE file_links SET deleted_at=NOW() WHERE id=$1 AND deleted_at IS NULL RETURNING id`, [linkId]);
    if (updated.rows.length !== 1) throw new DomainError('FILE_LINK_STATE_CHANGED', 409, 'حالة رابط الملف اتغيرت.');
    await recordOperation(tx, principal, first.file_id, operationId, 'detach', details);
    return projectLink(await readLink(tx, linkId));
  });
}

function validateLimit(limit) {
  if (limit === undefined) return 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new DomainError('INVALID_FILE_FILTER', 400, 'حجم صفحة روابط الملفات لازم يكون من 1 لـ100.');
  return limit;
}

async function parentExists(tx, entityType, entityId) {
  if (!Object.hasOwn(ROLES, entityType)) return false;
  const query = entityType === 'visit'
    ? `SELECT 1 FROM visits v JOIN maintenance_cards c ON c.id=v.card_id WHERE v.id=$1 AND c.deleted_at IS NULL`
    : entityType === 'maintenance_card'
      ? `SELECT 1 FROM maintenance_cards WHERE id=$1 AND deleted_at IS NULL`
      : `SELECT 1 FROM invoices WHERE id=$1 AND kind='sales' AND deleted_at IS NULL`;
  return (await tx.query(query, [entityId])).rows.length === 1;
}

export async function previewDeletedFileLinks(db, principal, fileStore, limit) {
  requirePermission(principal, 'maintenance.manage');
  const boundedLimit = validateLimit(limit);
  if (!fileStore || typeof fileStore.get !== 'function') throw new TypeError('encrypted local file store is required');
  const rows = await db.query(`
    SELECT l.id, l.file_id, l.entity_type, l.entity_id, l.role, l.display_position,
           f.sha256, f.byte_size, f.scan_state, l.deleted_at
    FROM file_links l JOIN files f ON f.id=l.file_id
    WHERE l.deleted_at IS NOT NULL
    ORDER BY l.deleted_at DESC, l.id LIMIT $1
  `, [boundedLimit]);
  const preview = [];
  for (const row of rows.rows) {
    const entityExists = await db.transaction((tx) => parentExists(tx, row.entity_type, row.entity_id));
    let blobState = 'unavailable';
    if (row.scan_state !== 'rejected') {
      try {
        const bytes = await fileStore.get(row.sha256.slice(0, 2) + '/' + row.sha256 + '.m3f', { sha256: row.sha256, byteSize: Number(row.byte_size) });
        blobState = bytes ? 'verified' : 'missing';
      } catch {
        blobState = 'integrity_error';
      }
    }
    preview.push(Object.freeze({
      linkId: row.id, fileId: row.file_id, entityType: row.entity_type, entityId: row.entity_id,
      role: row.role, displayPosition: Number(row.display_position), scanState: row.scan_state,
      entityExists, blobState,
      restorable: entityExists && row.scan_state !== 'rejected' && blobState === 'verified'
    }));
  }
  return Object.freeze(preview);
}

export async function restoreFileLink(db, principal, fileStore, linkId, operationId) {
  requirePermission(principal, 'maintenance.manage');
  validateOperationId(operationId);
  if (!UUID_RE.test(linkId ?? '')) throw new DomainError('INVALID_FILE_LINK', 400, 'معرّف رابط الملف غير صالح.');
  return db.transaction(async (tx) => {
    const row = await readLink(tx, linkId);
    const details = { link_id: linkId };
    const prior = await priorOperation(tx, principal, operationId, 'restore', details);
    if (prior) return projectLink(await readLink(tx, linkId));
    if (!row.deleted_at) throw new DomainError('FILE_LINK_NOT_DELETED', 409, 'الرابط مش في سلة المحذوفات.');
    await assertEntityAccess(tx, principal, row.entity_type, row.entity_id);
    const content = await fileStore.get(row.sha256.slice(0, 2) + '/' + row.sha256 + '.m3f', { sha256: row.sha256, byteSize: Number(row.byte_size) });
    if (!content || row.scan_state === 'rejected') throw new DomainError('FILE_RESTORE_UNAVAILABLE', 409, 'الملف مش متاح للاسترجاع الآمن.');
    const updated = await tx.query(`UPDATE file_links SET deleted_at=NULL WHERE id=$1 AND deleted_at IS NOT NULL RETURNING id`, [linkId]);
    if (updated.rows.length !== 1) throw new DomainError('FILE_LINK_STATE_CHANGED', 409, 'حالة رابط الملف اتغيرت أثناء الاسترجاع.');
    await recordOperation(tx, principal, row.file_id, operationId, 'restore', details);
    return projectLink(await readLink(tx, linkId));
  });
}

export async function listFileIntegrityIssues(db, principal, fileStore, limit) {
  requirePermission(principal, 'maintenance.manage');
  const boundedLimit = validateLimit(limit);
  if (!fileStore || typeof fileStore.get !== 'function') throw new TypeError('encrypted local file store is required');
  const rows = await db.query(`
    SELECT l.id, l.file_id, l.entity_type, l.entity_id, l.role, l.deleted_at,
           f.sha256, f.byte_size, f.scan_state,
           EXISTS (SELECT 1 FROM file_locations fl WHERE fl.file_id=f.id AND fl.status='verified' AND fl.verified_sha256=f.sha256) AS location_verified
    FROM file_links l JOIN files f ON f.id=l.file_id
    ORDER BY l.created_at DESC, l.id LIMIT $1
  `, [boundedLimit]);
  const issues = [];
  for (const row of rows.rows) {
    let issue = null;
    if (!await db.transaction((tx) => parentExists(tx, row.entity_type, row.entity_id))) issue = 'parent_missing';
    else if (!row.location_verified) issue = 'location_unverified';
    else if (row.scan_state === 'rejected') issue = 'file_rejected';
    else {
      try {
        const content = await fileStore.get(row.sha256.slice(0, 2) + '/' + row.sha256 + '.m3f', { sha256: row.sha256, byteSize: Number(row.byte_size) });
        if (!content) issue = 'blob_missing';
      } catch {
        issue = 'blob_integrity_error';
      }
    }
    if (issue) issues.push(Object.freeze({
      linkId: row.id, fileId: row.file_id, entityType: row.entity_type, entityId: row.entity_id,
      role: row.role, deleted: Boolean(row.deleted_at), issue
    }));
  }
  return Object.freeze(issues);
}

export async function previewUnlinkedFileRecords(db, principal, limit) {
  requirePermission(principal, 'maintenance.manage');
  if (principal.role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'معاينة الملفات غير المرتبطة للأدمن فقط.');
  const boundedLimit = validateLimit(limit);
  const result = await db.query(`
    SELECT f.id, f.sha256, f.byte_size, f.display_name, f.scan_state, f.created_at,
           EXISTS (
             SELECT 1 FROM file_transfers t
             WHERE t.file_id=f.id AND t.state IN ('pending','transferring')
           ) AS has_active_transfer
    FROM files f
    WHERE NOT EXISTS (SELECT 1 FROM file_links l WHERE l.file_id=f.id)
      AND NOT EXISTS (
        SELECT 1 FROM file_versions v
        WHERE (v.file_id=f.id AND v.version > 1) OR v.source_file_id=f.id
      )
      AND NOT EXISTS (SELECT 1 FROM report_selections s WHERE s.file_id=f.id)
      AND NOT EXISTS (SELECT 1 FROM design_files d WHERE d.file_id=f.id)
      AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.evidence_file_id=f.id)
      AND NOT EXISTS (SELECT 1 FROM order_extra_costs c WHERE c.evidence_file_id=f.id)
      AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.evidence_file_id=f.id)
      AND NOT EXISTS (SELECT 1 FROM storage_migration_journal j WHERE j.file_id=f.id)
      AND NOT EXISTS (
        SELECT 1 FROM file_transfers t
        WHERE t.file_id=f.id AND t.state IN ('pending','transferring')
      )
    ORDER BY f.created_at, f.id
    LIMIT $1
  `, [boundedLimit]);
  return Object.freeze(result.rows.map((row) => Object.freeze({
    fileId: row.id,
    sha256: row.sha256,
    byteSize: Number(row.byte_size),
    displayName: row.display_name,
    scanState: row.scan_state,
    createdAt: row.created_at,
    classification: 'unlinked_index_record',
    storageInspection: 'not_performed',
    deletionEligible: false
  })));
}
