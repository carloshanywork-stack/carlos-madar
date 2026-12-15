import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BIGINT = 9223372036854775807n;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

function invalidRange() {
  return new DomainError('INVOICE_NUMBER_RANGE_INVALID', 400, 'نطاق أرقام الفواتير أو الجهاز غير صالح.');
}

function invalidConsumption() {
  return new DomainError('INVOICE_NUMBER_INVALID', 400, 'رقم الفاتورة أو تاريخها غير صالح.');
}

function requireRangeAdmin(actor) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'finance.manage'
      || actor.appCode !== 'web' || !UUID_RE.test(actor.userId ?? '')
      || !UUID_RE.test(actor.deviceId ?? '') || !UUID_RE.test(actor.operationId ?? '')
      || !UUID_RE.test(actor.entityId ?? '') || actor.entityType !== 'number_range') {
    throw new DomainError('INVOICE_NUMBER_FORBIDDEN', 403, 'حجز أرقام الفواتير متاح لأدمن الويب المعتمد فقط.');
  }
}

function requireWindowsAdmin(actor) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'finance.manage'
      || actor.appCode !== 'windows' || !UUID_RE.test(actor.userId ?? '')
      || !UUID_RE.test(actor.deviceId ?? '') || !UUID_RE.test(actor.operationId ?? '')
      || !UUID_RE.test(actor.entityId ?? '') || actor.entityType !== 'invoice') {
    throw new DomainError('INVOICE_NUMBER_FORBIDDEN', 403, 'إصدار رقم فاتورة Offline متاح لجهاز Windows أدمن معتمد فقط.');
  }
}

function parseBigNumber(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1) return null;
    return BigInt(value);
  }
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= MAX_BIGINT ? parsed : null;
}

function validateRangeInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['targetDeviceId', 'documentKind', 'year', 'firstNumber', 'lastNumber'].includes(key))
      || !UUID_RE.test(input.targetDeviceId ?? '') || input.documentKind !== 'invoice'
      || !Number.isSafeInteger(input.year) || input.year < 2000 || input.year > 2200) throw invalidRange();
  const first = parseBigNumber(input.firstNumber);
  const last = parseBigNumber(input.lastNumber);
  if (first === null || last === null || first > last) throw invalidRange();
  return Object.freeze({ targetDeviceId: input.targetDeviceId, documentKind: input.documentKind, year: input.year, first, last });
}

function validateInvoiceInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['rangeId', 'documentKind', 'year', 'number', 'invoiceDate'].includes(key))
      || !UUID_RE.test(input.rangeId ?? '') || input.documentKind !== 'invoice'
      || !Number.isSafeInteger(input.year) || input.year < 2000 || input.year > 2200
      || typeof input.invoiceDate !== 'string' || !DATE_RE.test(input.invoiceDate)) throw invalidConsumption();
  const date = new Date(input.invoiceDate + 'T00:00:00.000Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== input.invoiceDate
      || Number(input.invoiceDate.slice(0, 4)) !== input.year) throw invalidConsumption();
  const number = parseBigNumber(input.number);
  if (number === null) throw invalidConsumption();
  return Object.freeze({
    rangeId: input.rangeId, documentKind: input.documentKind, year: input.year,
    number, invoiceDate: input.invoiceDate
  });
}

function result(row, duplicate) {
  return Object.freeze({
    status: 'applied', duplicate, rangeId: row.id, documentKind: row.document_kind,
    year: Number(row.year), deviceId: row.device_id,
    firstNumber: String(row.first_number), lastNumber: String(row.last_number), entityVersion: 1
  });
}

async function assertApprovedWindowsAdminDevice(tx, userId, deviceId) {
  const result = await tx.query(`
    SELECT d.id
    FROM devices d
    JOIN users u ON u.id=d.owner_user_id
    WHERE d.id=$1 AND d.owner_user_id=$2 AND d.app_code='windows' AND d.status='approved'
      AND u.status='active' AND u.deleted_at IS NULL
      AND EXISTS (
        SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id
        WHERE ur.user_id=u.id AND ur.app_code='windows' AND ur.valid_from<=NOW()
          AND ur.revoked_at IS NULL AND r.code='admin'
      )
      AND EXISTS (SELECT 1 FROM app_access a WHERE a.user_id=u.id AND a.app_code='windows' AND a.enabled=TRUE)
    FOR UPDATE OF d
  `, [deviceId, userId]);
  if (result.rows.length !== 1) throw new DomainError('INVOICE_RANGE_DEVICE_INVALID', 409, 'جهاز Windows مش معتمد للأدمن ده.');
}

export async function reserveOfflineInvoiceNumberRange(tx, actor, input) {
  requireRangeAdmin(actor);
  if (!tx || typeof tx.query !== 'function') throw new TypeError('invoice range reservation requires a transaction query adapter');
  const range = validateRangeInput(input);

  const prior = await tx.query(`
    SELECT id, document_kind, year, device_id, first_number, last_number, allocated_by, revoked_at
    FROM number_ranges WHERE id=$1 FOR UPDATE
  `, [actor.entityId]);
  if (prior.rows.length === 1) {
    const row = prior.rows[0];
    if (row.document_kind !== range.documentKind || Number(row.year) !== range.year
        || row.device_id !== range.targetDeviceId || String(row.first_number) !== range.first.toString()
        || String(row.last_number) !== range.last.toString() || row.allocated_by !== actor.userId) {
      throw new DomainError('INVOICE_RANGE_ID_REUSED', 409, 'معرّف حجز النطاق مستخدم بتفاصيل مختلفة.');
    }
    return result(row, true);
  }

  await assertApprovedWindowsAdminDevice(tx, actor.userId, range.targetDeviceId);
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`madar_v3_invoice_range:${range.documentKind}:${range.year}`]);
  const overlap = await tx.query(`
    SELECT id FROM number_ranges
    WHERE document_kind=$1 AND year=$2 AND first_number<=$4::bigint AND last_number>=$3::bigint
    LIMIT 1 FOR UPDATE
  `, [range.documentKind, range.year, range.first.toString(), range.last.toString()]);
  if (overlap.rows.length) throw new DomainError('INVOICE_NUMBER_RANGE_OVERLAP', 409, 'النطاق بيتداخل مع أرقام محجوزة قبل كده؛ الأرقام القديمة تفضل محجوزة حتى بعد إلغاء النطاق.');
  const invoiceOverlap = await tx.query(`
    SELECT document_number FROM invoices
    WHERE kind='sales' AND document_number ~ $1
      AND SUBSTRING(document_number FROM '([0-9]+)$')::bigint BETWEEN $2::bigint AND $3::bigint
    LIMIT 1
  `, [`^INV-${range.year}-[0-9]+$`, range.first.toString(), range.last.toString()]);
  if (invoiceOverlap.rows.length) {
    throw new DomainError('INVOICE_NUMBER_RANGE_OVERLAP', 409, 'النطاق بيتداخل مع أرقام فواتير صادرة بالفعل.');
  }

  const inserted = await tx.query(`
    INSERT INTO number_ranges
      (id, document_kind, year, device_id, first_number, last_number, allocated_by, allocated_at)
    VALUES ($1,$2,$3,$4,$5::bigint,$6::bigint,$7,NOW())
    RETURNING id, document_kind, year, device_id, first_number, last_number, allocated_by, revoked_at
  `, [actor.entityId, range.documentKind, range.year, range.targetDeviceId,
    range.first.toString(), range.last.toString(), actor.userId]);
  const row = inserted.rows[0];
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
    VALUES ($1,$2,$3,$4,'invoice.number_range.reserved','number_range',$5,NOW(),$6::jsonb)
  `, [randomUUID(), actor.userId, actor.deviceId, actor.operationId, actor.entityId, JSON.stringify({
    documentKind: range.documentKind, year: range.year, deviceId: range.targetDeviceId,
    firstNumber: range.first.toString(), lastNumber: range.last.toString()
  })]);
  return result(row, false);
}

export async function consumeOfflineInvoiceNumber(tx, actor, input) {
  requireWindowsAdmin(actor);
  if (!tx || typeof tx.query !== 'function') throw new TypeError('invoice number consumption requires a transaction query adapter');
  const invoice = validateInvoiceInput(input);

  const prior = await tx.query(`
    SELECT n.id, n.range_id, n.document_kind, n.year, n.number::text AS number,
           n.entity_id, n.state, r.device_id, r.allocated_by
    FROM issued_numbers n JOIN number_ranges r ON r.id=n.range_id
    WHERE n.operation_id=$1 FOR UPDATE OF n
  `, [actor.operationId]);
  if (prior.rows.length === 1) {
    const row = prior.rows[0];
    if (row.range_id !== invoice.rangeId || row.document_kind !== invoice.documentKind
        || Number(row.year) !== invoice.year || row.number !== invoice.number.toString()
        || row.entity_id !== actor.entityId || row.device_id !== actor.deviceId || row.allocated_by !== actor.userId) {
      throw new DomainError('INVOICE_NUMBER_OPERATION_REUSED', 409, 'معرّف عملية الفاتورة مستخدم برقم أو جهاز مختلف.');
    }
    return Object.freeze({ status: 'applied', duplicate: true, invoiceId: actor.entityId,
      documentKind: row.document_kind, year: Number(row.year), number: row.number, state: row.state, entityVersion: 1 });
  }

  const rangeResult = await tx.query(`
    SELECT id, document_kind, year, device_id, first_number::text AS first_number,
           last_number::text AS last_number, allocated_by, revoked_at
    FROM number_ranges WHERE id=$1 FOR UPDATE
  `, [invoice.rangeId]);
  const range = rangeResult.rows[0];
  if (!range || range.revoked_at || range.device_id !== actor.deviceId || range.allocated_by !== actor.userId
      || range.document_kind !== invoice.documentKind || Number(range.year) !== invoice.year) {
    throw new DomainError('INVOICE_NUMBER_RANGE_UNAVAILABLE', 409, 'النطاق مش متاح للجهاز أو السنة دي.');
  }
  if (invoice.number < BigInt(range.first_number) || invoice.number > BigInt(range.last_number)) {
    throw new DomainError('INVOICE_NUMBER_OUTSIDE_RANGE', 409, 'رقم الفاتورة خارج النطاق المحجوز للجهاز.');
  }

  const inserted = await tx.query(`
    INSERT INTO issued_numbers
      (id, range_id, document_kind, year, number, entity_id, state, consumed_at, operation_id)
    VALUES ($1,$2,$3,$4,$5::bigint,$6,'reserved',NOW(),$7)
    RETURNING number::text AS number, state
  `, [randomUUID(), range.id, invoice.documentKind, invoice.year, invoice.number.toString(), actor.entityId, actor.operationId]).catch((error) => {
    if (error?.code === '23505') {
      if (error?.constraint === 'issued_numbers_entity_once_idx') {
        throw new DomainError('INVOICE_ALREADY_NUMBERED', 409, 'الفاتورة دي لها رقم محجوز بالفعل.');
      }
      throw new DomainError('INVOICE_NUMBER_ALREADY_CONSUMED', 409, 'رقم الفاتورة اتحجز قبل كده ومش هيتعاد استخدامه.');
    }
    throw error;
  });
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
    VALUES ($1,$2,$3,$4,'invoice.number.reserved_offline','invoice',$5,NOW(),$6::jsonb)
  `, [randomUUID(), actor.userId, actor.deviceId, actor.operationId, actor.entityId, JSON.stringify({
    documentKind: invoice.documentKind, year: invoice.year, number: inserted.rows[0].number,
    rangeId: invoice.rangeId, invoiceDate: invoice.invoiceDate, state: inserted.rows[0].state
  })]);
  return Object.freeze({ status: 'applied', duplicate: false, invoiceId: actor.entityId,
    documentKind: invoice.documentKind, year: invoice.year, number: inserted.rows[0].number,
    state: inserted.rows[0].state, entityVersion: 1 });
}

export async function cancelOfflineInvoiceNumber(tx, actor, input) {
  requireWindowsAdmin(actor);
  if (!tx || typeof tx.query !== 'function') throw new TypeError('invoice number cancellation requires a transaction query adapter');
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['rangeId', 'documentKind', 'year', 'number'].includes(key))
      || !UUID_RE.test(input.rangeId ?? '') || input.documentKind !== 'invoice'
      || !Number.isSafeInteger(input.year) || input.year < 2000 || input.year > 2200) throw invalidConsumption();
  const number = parseBigNumber(input.number);
  if (number === null) throw invalidConsumption();

  const result = await tx.query(`
    SELECT n.id, n.state, n.range_id, n.document_kind, n.year, n.number::text AS number,
           r.device_id, r.allocated_by
    FROM issued_numbers n JOIN number_ranges r ON r.id=n.range_id
    WHERE n.range_id=$1 AND n.document_kind=$2 AND n.year=$3 AND n.number=$4::bigint
      AND n.entity_id=$5 FOR UPDATE OF n
  `, [input.rangeId, input.documentKind, input.year, number.toString(), actor.entityId]);
  const row = result.rows[0];
  if (!row || row.device_id !== actor.deviceId || row.allocated_by !== actor.userId) {
    throw new DomainError('INVOICE_NUMBER_NOT_FOUND', 404, 'رقم الفاتورة مش مسجل على الجهاز ده.');
  }
  if (row.state === 'cancelled') {
    return Object.freeze({ status: 'applied', duplicate: true, invoiceId: actor.entityId,
      documentKind: row.document_kind, year: Number(row.year), number: row.number, state: row.state, entityVersion: 1 });
  }
  if (!['reserved', 'issued'].includes(row.state)) throw new DomainError('INVOICE_NUMBER_STATE_INVALID', 409, 'حالة رقم الفاتورة لا تسمح بالإلغاء.');
  await tx.query(`UPDATE issued_numbers SET state='cancelled' WHERE id=$1 AND state IN ('reserved','issued')`, [row.id]);
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, before_data, after_data)
    VALUES ($1,$2,$3,$4,'invoice.number.cancelled','invoice',$5,NOW(),$6::jsonb,$7::jsonb)
  `, [randomUUID(), actor.userId, actor.deviceId, actor.operationId, actor.entityId,
    JSON.stringify({ state: row.state, documentKind: row.document_kind, year: Number(row.year), number: row.number }),
    JSON.stringify({ state: 'cancelled' })]);
  return Object.freeze({ status: 'applied', duplicate: false, invoiceId: actor.entityId,
    documentKind: row.document_kind, year: Number(row.year), number: row.number, state: 'cancelled', entityVersion: 1 });
}
