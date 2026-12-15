import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const FINAL_STATES = new Set(['applied', 'pending_admin', 'conflict', 'rejected']);
const RECEIPT_FIELDS = new Set(['operationId', 'entityType', 'entityId', 'status', 'entityVersion', 'approvalId', 'conflictId', 'currentVersion', 'errorCode']);
const RECEIPT_STATUS_FIELDS = Object.freeze({
  applied: ['entityVersion'],
  pending_admin: ['approvalId'],
  conflict: ['conflictId', 'currentVersion'],
  rejected: ['errorCode']
});
const AUTHORITY_KEYS = new Set(['actorid', 'userid', 'deviceid', 'role', 'roles', 'permissions', 'permissioncodes', 'approvedby', 'principal', 'auth']);
const FINAL_NUMBER_KEYS = new Set([
  'invoicenumber', 'invoiceno', 'documentnumber', 'documentno', 'issuednumber', 'issuedno',
  'reservednumber', 'reservedno', 'numberrangeid', 'receiptno', 'receiptnumber', 'paymentno', 'paymentnumber', 'voucherno', 'vouchernumber'
]);
const ONLINE_FINANCE_COMMANDS = new Set([
  'invoice', 'invoices', 'payment', 'payments', 'receipt', 'receipts', 'payroll', 'payrolls',
  'finance', 'treasury', 'salary', 'salaries', 'discount', 'cash', 'collection', 'collections',
  'expense', 'expenses', 'advance', 'settlement'
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function canonicalJson(value, seen = new WeakSet()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new DomainError('QUEUE_PAYLOAD_INVALID', 400, 'بيانات العملية مش صالحة للحفظ المحلي.');
    seen.add(value);
    const output = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) throw new DomainError('QUEUE_PAYLOAD_INVALID', 400, 'بيانات العملية مش صالحة للحفظ المحلي.');
      output.push(canonicalJson(value[index], seen));
    }
    seen.delete(value);
    return '[' + output.join(',') + ']';
  }
  if (isRecord(value)) {
    if (seen.has(value) || Object.getOwnPropertySymbols(value).length > 0) throw new DomainError('QUEUE_PAYLOAD_INVALID', 400, 'بيانات العملية مش صالحة للحفظ المحلي.');
    seen.add(value);
    const output = '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key], seen)).join(',') + '}';
    seen.delete(value);
    return output;
  }
  throw new DomainError('QUEUE_PAYLOAD_INVALID', 400, 'بيانات العملية مش صالحة للحفظ المحلي.');
}

function assertNoAuthority(value, path = '') {
  if (!isRecord(value) && !Array.isArray(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (AUTHORITY_KEYS.has(key.replace(/[_-]/g, '').toLowerCase())) {
      throw new DomainError('CLIENT_AUTHORITY_FIELD', 400, 'بيانات العملية فيها حقل صلاحية يحدده الخادم.', { fieldNames: [path + key] });
    }
    assertNoAuthority(child, path + key + '.');
  }
}

function assertNoOfflineFinalNumber(value, path = '') {
  if (!isRecord(value) && !Array.isArray(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FINAL_NUMBER_KEYS.has(key.replace(/[_-]/g, '').toLowerCase()) && child !== null && child !== undefined) {
      throw new DomainError('OFFLINE_NUMBER_RESERVATION_FORBIDDEN', 409, 'رقم المستند النهائي يحتاج اتصال الخادم.');
    }
    assertNoOfflineFinalNumber(child, path + key + '.');
  }
}

function requiresOnlineFinance(command) {
  return typeof command === 'string' && command.split('.').some((part) => ONLINE_FINANCE_COMMANDS.has(part.replace(/[-_]/g, '')));
}

function prepareOperation(session, draft, now, { allowReservedInvoiceNumber = false } = {}) {
  const occurredAt = typeof draft?.envelope?.occurredAt === 'string' ? new Date(draft.envelope.occurredAt).getTime() : NaN;
  if (!isRecord(session) || !UUID_RE.test(session.userId ?? '') || !UUID_RE.test(session.deviceId ?? '')
      || !isRecord(draft) || !isRecord(draft.envelope) || !UUID_RE.test(draft.envelope.operationId ?? '')
      || !UUID_RE.test(draft.envelope.entityId ?? '') || typeof draft.command !== 'string'
      || !/^[a-z][a-z0-9_.-]{1,95}$/.test(draft.command) || !isRecord(draft.payload)
      || typeof draft.envelope.entityType !== 'string' || !/^[a-z][a-z0-9_]{1,63}$/.test(draft.envelope.entityType)
      || !Number.isSafeInteger(draft.envelope.schemaVersion) || draft.envelope.schemaVersion < 1
      || (draft.envelope.baseVersion !== null && draft.envelope.baseVersion !== undefined
        && (!Number.isSafeInteger(draft.envelope.baseVersion) || draft.envelope.baseVersion < 1))
      || typeof draft.envelope.occurredAt !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(draft.envelope.occurredAt)
      || !Number.isFinite(occurredAt)) {
    throw new DomainError('QUEUE_OPERATION_INVALID', 400, 'بيانات العملية مش كاملة.');
  }
  const dependencies = draft.dependencies ?? [];
  if (!Array.isArray(dependencies) || dependencies.some((id) => !UUID_RE.test(id) || id === draft.envelope.operationId)) {
    throw new DomainError('QUEUE_DEPENDENCIES_INVALID', 400, 'ارتباطات العملية مش صالحة.');
  }
  canonicalJson(draft.payload);
  assertNoAuthority(draft.payload);
  assertNoAuthority(draft.envelope);
  if (allowReservedInvoiceNumber && (draft.command !== 'invoice.number.consume' || draft.envelope.entityType !== 'invoice')) {
    throw new DomainError('QUEUE_OPERATION_INVALID', 400, 'عملية رقم الفاتورة المحلي مش مطابقة للعقد.');
  }
  const canonical = canonicalJson({ command: draft.command, envelope: draft.envelope, payload: draft.payload });
  if (Buffer.byteLength(canonical, 'utf8') > 256 * 1024) throw new DomainError('QUEUE_PAYLOAD_TOO_LARGE', 413, 'حجم العملية أكبر من الحد المسموح.');
  return Object.freeze({
    operationId: draft.envelope.operationId,
    command: draft.command,
    envelope: Object.freeze({ ...draft.envelope }),
    payload: draft.payload,
    payloadFingerprint: createHash('sha256').update(canonical).digest('hex'),
    actorId: session.userId,
    deviceId: session.deviceId,
    dependencies: Object.freeze([...new Set(dependencies)]),
    risk: requiresOnlineFinance(draft.command) ? 'financial_sensitive' : 'safe',
    status: 'queued',
    attempts: 0,
    createdAt: now,
    nextAttemptAt: now,
    sendingAt: null,
    leaseUntil: null,
    receivedAt: null,
    serverOutcome: null,
    receipt: null,
    lastErrorCode: null
  });
}

export async function enqueueOperation(repository, session, draft, { connectivity = 'offline', now = Date.now(), draftMutation = null, mutation = null } = {}) {
  if (!repository || typeof repository.transaction !== 'function' || !Number.isSafeInteger(now)) {
    throw new TypeError('a transactional local queue repository and integer clock are required');
  }
  if (!isRecord(session) || !UUID_RE.test(session.userId ?? '') || !UUID_RE.test(session.deviceId ?? '')) {
    throw new DomainError('UNAUTHENTICATED', 401, 'افتح جلسة مستخدم معتمدة قبل حفظ العملية.');
  }
  if (requiresOnlineFinance(draft?.command) && connectivity !== 'online') {
    if (typeof draftMutation !== 'function') throw new DomainError('DRAFT_REQUIRED', 400, 'احفظ مسودة غير مرقمة قبل تسجيل العملية المالية.');
    const draftId = randomUUID();
    await repository.transaction(async (tx) => {
      const draftValue = draftMutation();
      if (!isRecord(draftValue)) throw new DomainError('DRAFT_INVALID', 400, 'المسودة المالية مش بصيغة صالحة.');
      canonicalJson(draftValue);
      assertNoAuthority(draftValue);
      assertNoOfflineFinalNumber(draftValue);
      await tx.saveDraft({ id: draftId, draft: draftValue, createdAt: now, state: 'draft_only' });
    });
    return Object.freeze({ status: 'draft_only', draftId });
  }

  const operation = prepareOperation(session, draft, now);
  return repository.transaction(async (tx) => {
    const previous = await tx.getOperation(operation.operationId);
    if (previous) {
      if (previous.payloadFingerprint !== operation.payloadFingerprint || previous.actorId !== operation.actorId || previous.deviceId !== operation.deviceId) {
        throw new DomainError('OPERATION_ID_REUSED', 409, 'معرّف العملية مستخدم بمحتوى أو جهاز مختلف.');
      }
      return Object.freeze({ status: 'duplicate', operation: previous });
    }
    await tx.insertOperation(operation);
    if (mutation !== null) await tx.applyMutation(mutation, operation.operationId);
    return Object.freeze({ status: 'queued', operation });
  });
}

function requireOfflineInvoiceAdmin(session, deviceId = session?.deviceId) {
  if (!isRecord(session) || session.role !== 'admin' || session.appCode !== 'windows'
      || !UUID_RE.test(session.userId ?? '') || !UUID_RE.test(session.deviceId ?? '')
      || !Array.isArray(session.permissionCodes) || !session.permissionCodes.includes('finance.manage')
      || session.deviceId !== deviceId) {
    throw new DomainError('INVOICE_NUMBER_FORBIDDEN', 403, 'حجز أرقام الفواتير Offline متاح لجهاز Windows أدمن معتمد فقط.');
  }
}

export async function installOfflineInvoiceNumberRange(repository, session, range, { connectivity = 'online' } = {}) {
  if (!repository || typeof repository.transaction !== 'function') throw new TypeError('a transactional local queue repository is required');
  if (connectivity !== 'online') throw new DomainError('INVOICE_NUMBER_RANGE_SOURCE_REQUIRED', 409, 'نزّل نطاق الأرقام بعد اعتماده من الخادم.');
  requireOfflineInvoiceAdmin(session, range?.deviceId);
  if (!isRecord(range) || range.status !== 'applied' || range.entityVersion !== 1
      || !UUID_RE.test(range.rangeId ?? '') || range.documentKind !== 'invoice'
      || !Number.isSafeInteger(range.year) || range.year < 2000 || range.year > 2200) {
    throw new DomainError('INVOICE_NUMBER_RANGE_INVALID', 400, 'نطاق أرقام الفواتير المحلي مش صادرًا من استجابة صالحة.');
  }
  return repository.transaction((tx) => tx.installOfflineInvoiceRange(range));
}

export async function enqueueOfflineInvoiceNumber(repository, session, {
  operationId = randomUUID(), rangeId, invoiceId, invoiceDate, occurredAt, schemaVersion = 1
} = {}, { connectivity = 'offline', now = Date.now() } = {}) {
  if (!repository || typeof repository.transaction !== 'function' || !Number.isSafeInteger(now)) {
    throw new TypeError('a transactional local queue repository and integer clock are required');
  }
  requireOfflineInvoiceAdmin(session);
  if (connectivity !== 'offline') throw new DomainError('INVOICE_NUMBER_OFFLINE_PATH_REQUIRED', 409, 'استخدم تسجيل الرقم المحلي فقط أثناء عدم الاتصال.');
  if (!UUID_RE.test(operationId ?? '') || !UUID_RE.test(rangeId ?? '') || !UUID_RE.test(invoiceId ?? '')
      || typeof invoiceDate !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(invoiceDate)
      || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1
      || (occurredAt !== undefined && (typeof occurredAt !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(occurredAt)
        || !Number.isFinite(new Date(occurredAt).getTime())))) {
    throw new DomainError('INVOICE_NUMBER_INVALID', 400, 'بيانات حجز رقم الفاتورة المحلي مش صالحة.');
  }
  return repository.transaction(async (tx) => {
    const existingOperation = await tx.getOperation(operationId);
    if (existingOperation && !await tx.getOfflineInvoiceReservation(operationId)) {
      throw new DomainError('OPERATION_ID_REUSED', 409, 'معرّف العملية المحلي مستخدم خارج حجز رقم فاتورة.');
    }
    const reservation = await tx.reserveOfflineInvoiceNumber({
      operationId, rangeId, deviceId: session.deviceId, invoiceId, invoiceDate
    });
    const draft = {
      command: 'invoice.number.consume',
      envelope: {
        operationId, entityType: 'invoice', entityId: invoiceId, baseVersion: null,
        schemaVersion,
        occurredAt: occurredAt ?? existingOperation?.envelope?.occurredAt ?? new Date(now).toISOString()
      },
      payload: {
        rangeId: reservation.rangeId, documentKind: reservation.documentKind,
        year: reservation.year, number: reservation.number, invoiceDate: reservation.invoiceDate
      }
    };
    const operation = prepareOperation(session, draft, now, { allowReservedInvoiceNumber: true });
    if (existingOperation) {
      if (existingOperation.payloadFingerprint !== operation.payloadFingerprint
          || existingOperation.actorId !== operation.actorId || existingOperation.deviceId !== operation.deviceId) {
        throw new DomainError('OPERATION_ID_REUSED', 409, 'معرّف العملية مستخدم بمحتوى أو جهاز مختلف.');
      }
      return Object.freeze({ status: 'duplicate', operation: existingOperation, reservation });
    }
    await tx.insertOperation(operation);
    return Object.freeze({ status: 'queued', operation, reservation });
  });
}

export async function listReadyOperations(repository, { now = Date.now(), limit = 25 } = {}) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError('invalid queue selection window');
  const operations = await repository.listOperations();
  const byId = new Map(operations.map((operation) => [operation.operationId, operation]));
  return Object.freeze(operations
    .filter((operation) => operation.status === 'queued' && operation.nextAttemptAt <= now
      && operation.dependencies.every((id) => byId.get(id)?.status === 'applied'))
    .sort((left, right) => left.createdAt - right.createdAt || left.operationId.localeCompare(right.operationId))
    .slice(0, limit));
}

export async function claimOperation(repository, operationId, { now = Date.now(), leaseMs = 60000 } = {}) {
  if (!UUID_RE.test(operationId ?? '') || !Number.isSafeInteger(now) || !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300000) {
    throw new TypeError('invalid operation claim');
  }
  return repository.transaction(async (tx) => {
    const operation = await tx.getOperation(operationId);
    if (!operation || operation.status !== 'queued' || operation.nextAttemptAt > now) return null;
    const statuses = await Promise.all(operation.dependencies.map(async (id) => (await tx.getOperation(id))?.status));
    if (statuses.some((status) => status !== 'applied')) return null;
    const claimed = Object.freeze({ ...operation, status: 'sending', attempts: operation.attempts + 1, sendingAt: now, leaseUntil: now + leaseMs });
    await tx.updateOperation(claimed);
    return claimed;
  });
}

export async function recordNetworkFailure(repository, operationId, errorCode, { now = Date.now(), baseDelayMs = 1000, maxDelayMs = 3600000 } = {}) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(baseDelayMs) || !Number.isSafeInteger(maxDelayMs) || baseDelayMs < 1 || maxDelayMs < baseDelayMs) {
    throw new TypeError('invalid retry schedule');
  }
  const safeCode = typeof errorCode === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(errorCode) ? errorCode : 'NETWORK_ERROR';
  return repository.transaction(async (tx) => {
    const operation = await tx.getOperation(operationId);
    if (!operation || operation.status !== 'sending') return null;
    const exponent = Math.min(operation.attempts - 1, 30);
    const delay = Math.min(baseDelayMs * (2 ** exponent), maxDelayMs);
    const queued = Object.freeze({ ...operation, status: 'queued', nextAttemptAt: now + delay, sendingAt: null, leaseUntil: null, lastErrorCode: safeCode });
    await tx.updateOperation(queued);
    return queued;
  });
}

export async function recoverExpiredSending(repository, { now = Date.now() } = {}) {
  if (!Number.isSafeInteger(now)) throw new TypeError('invalid queue recovery clock');
  return repository.transaction(async (tx) => {
    const operations = await tx.listOperations();
    const recovered = [];
    for (const operation of operations) {
      if (operation.status !== 'sending' || operation.leaseUntil > now) continue;
      const queued = Object.freeze({ ...operation, status: 'queued', nextAttemptAt: now, sendingAt: null, leaseUntil: null, lastErrorCode: 'SENDER_LEASE_EXPIRED' });
      await tx.updateOperation(queued);
      recovered.push(queued.operationId);
    }
    return Object.freeze(recovered);
  });
}

export async function recordServerReceipt(repository, operationId, response, { now = Date.now() } = {}) {
  if (!Number.isSafeInteger(now) || !UUID_RE.test(operationId ?? '') || !isRecord(response) || response.operationId !== operationId || !FINAL_STATES.has(response.status)
      || Object.keys(response).some((key) => !RECEIPT_FIELDS.has(key))) {
    throw new DomainError('SERVER_RECEIPT_INVALID', 502, 'إيصال الخادم مش مطابق للعملية.');
  }
  const receiptKeys = ['operationId', 'entityType', 'entityId', 'status', ...RECEIPT_STATUS_FIELDS[response.status]];
  if (Object.keys(response).length !== receiptKeys.length || receiptKeys.some((key) => !Object.hasOwn(response, key))) {
    throw new DomainError('SERVER_RECEIPT_INVALID', 502, 'إيصال الخادم مش مطابق للعملية.');
  }
  try {
    if (Buffer.byteLength(canonicalJson(response), 'utf8') > 4096) throw new Error('receipt too large');
  } catch {
    throw new DomainError('SERVER_RECEIPT_INVALID', 502, 'إيصال الخادم مش مطابق للعملية.');
  }
  return repository.transaction(async (tx) => {
    const operation = await tx.getOperation(operationId);
    if (!operation) throw new DomainError('QUEUE_OPERATION_NOT_FOUND', 404, 'العملية المحلية مش موجودة.');
    if (response.entityType !== operation.envelope.entityType || response.entityId !== operation.envelope.entityId) {
      throw new DomainError('SERVER_RECEIPT_INVALID', 502, 'إيصال الخادم مش مطابق للعملية.');
    }
    if ((response.status === 'applied' && (!Number.isSafeInteger(response.entityVersion) || response.entityVersion < 1))
        || (response.status === 'pending_admin' && !UUID_RE.test(response.approvalId ?? ''))
        || (response.status === 'conflict' && (!UUID_RE.test(response.conflictId ?? '') || !Number.isSafeInteger(response.currentVersion) || response.currentVersion < 0))
        || (response.status === 'rejected' && (typeof response.errorCode !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(response.errorCode)))) {
      throw new DomainError('SERVER_RECEIPT_INVALID', 502, 'إيصال الخادم مش مطابق للعملية.');
    }
    if (operation.receipt) {
      if (canonicalJson(operation.receipt) !== canonicalJson(response)) {
        throw new DomainError('SERVER_RECEIPT_REPLAY_MISMATCH', 409, 'إيصال مكرر بمحتوى مختلف.');
      }
      return Object.freeze({ ...operation, duplicate: true });
    }
    if (operation.status !== 'sending') throw new DomainError('QUEUE_STATE_INVALID', 409, 'حالة العملية المحلية لا تسمح بتسجيل الإيصال.');
    const received = Object.freeze({ ...operation, status: 'received', receivedAt: now, serverOutcome: response.status, receipt: Object.freeze({ ...response }) });
    await tx.updateOperation(received);
    return received;
  });
}

export async function applyReceivedOutcome(repository, operationId) {
  return repository.transaction(async (tx) => {
    const operation = await tx.getOperation(operationId);
    if (!operation || operation.status !== 'received' || !FINAL_STATES.has(operation.serverOutcome)) return null;
    const applied = Object.freeze({ ...operation, status: operation.serverOutcome });
    await tx.updateOperation(applied);
    return applied;
  });
}

export async function applyPendingReceipts(repository, { limit = 100 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new TypeError('invalid receipt recovery limit');
  const operations = await repository.listOperations();
  const results = [];
  for (const operation of operations.filter((item) => item.status === 'received').slice(0, limit)) {
    try {
      const applied = await applyReceivedOutcome(repository, operation.operationId);
      if (applied) results.push(Object.freeze({ operationId: applied.operationId, status: applied.status }));
    } catch {
      results.push(Object.freeze({ operationId: operation.operationId, status: 'received', errorCode: 'LOCAL_OUTCOME_RETRY' }));
    }
  }
  return Object.freeze(results);
}

function safeTransportErrorCode(error) {
  return typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : 'NETWORK_ERROR';
}

async function sendWithTimeout(transport, operation, timeoutMs) {
  const controller = new AbortController();
  let timeoutHandle;
  const timeout = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => {
      controller.abort();
      const error = new Error('transport timed out');
      error.code = 'NETWORK_TIMEOUT';
      reject(error);
    }, timeoutMs);
  });
  try {
    const response = await Promise.race([
      Promise.resolve().then(() => transport(operation, { signal: controller.signal })),
      timeout
    ]);
    return response;
  } finally {
    clearTimeout(timeoutHandle);
  }
}

export async function syncReadyOperations(repository, {
  transport,
  connectivity = 'offline',
  now = Date.now(),
  limit = 25,
  timeoutMs = 15000,
  baseDelayMs = 1000,
  maxDelayMs = 3600000
} = {}) {
  if (!repository || typeof repository.transaction !== 'function' || typeof repository.listOperations !== 'function'
      || typeof transport !== 'function' || !Number.isSafeInteger(now) || !Number.isSafeInteger(limit) || limit < 1 || limit > 25
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 30000) {
    throw new TypeError('invalid sync worker configuration');
  }
  if (!Number.isSafeInteger(baseDelayMs) || !Number.isSafeInteger(maxDelayMs) || baseDelayMs < 1 || maxDelayMs < baseDelayMs) {
    throw new TypeError('invalid sync retry schedule');
  }

  await recoverExpiredSending(repository, { now });
  const receiptResults = await applyPendingReceipts(repository);
  if (connectivity !== 'online') return Object.freeze(receiptResults);

  const ready = await listReadyOperations(repository, { now, limit });
  const results = [...receiptResults];
  for (const candidate of ready) {
    const operation = await claimOperation(repository, candidate.operationId, { now });
    if (!operation) continue;
    try {
      const response = await sendWithTimeout(transport, operation, timeoutMs);
      await recordServerReceipt(repository, operation.operationId, response, { now });
      const outcome = await applyReceivedOutcome(repository, operation.operationId);
      results.push(Object.freeze({ operationId: operation.operationId, status: outcome?.status ?? 'received' }));
    } catch (error) {
      const queued = await recordNetworkFailure(repository, operation.operationId, safeTransportErrorCode(error), {
        now, baseDelayMs, maxDelayMs
      });
      results.push(Object.freeze({
        operationId: operation.operationId,
        status: queued?.status ?? 'received',
        errorCode: safeTransportErrorCode(error)
      }));
    }
  }
  return Object.freeze(results);
}
