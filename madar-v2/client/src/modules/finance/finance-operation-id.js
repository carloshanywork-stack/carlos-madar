// Client-owned retry identifier and pending-attempt record for invoice
// settlements (sales receipts and supplier payments).
//
// A settlement that failed without a definite answer (timeout, dropped
// connection, 5xx) may already have moved money on the server. The pending
// record therefore stores the identifier *and* the exact payload that was sent,
// so a retry can either replay the same content or verify what was recorded
// before a new amount is attempted. The record is persisted before the request
// leaves the browser; if that write fails, the caller must not submit at all,
// because no post-reload retry guarantee can be made.

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PENDING_KEY_PREFIX = 'madar.finance.settlement.pending.v1';
const RECORD_VERSION = 1;
export const SETTLEMENT_OPERATION_TYPES = ['sales_receipt', 'purchase_payment'];

function settlementStorage() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    if (globalThis.localStorage) return globalThis.localStorage;
  } catch {
    // Blocked storage is reported by returning null; callers then refuse to
    // submit instead of pretending the retry identifier survived.
  }
  return null;
}

export function isFinanceOperationId(value) {
  return typeof value === 'string' && UUID_V4.test(value);
}

export function createFinanceOperationId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    try {
      return globalThis.crypto.randomUUID();
    } catch {
      // randomUUID requires a secure context; fall back to getRandomValues.
    }
  }
  if (typeof globalThis.crypto?.getRandomValues !== 'function') {
    throw new Error('This browser cannot create a secure payment retry identifier.');
  }
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function settlementOperationKey(userId, invoiceId, operationType) {
  if (!Number.isSafeInteger(invoiceId) || invoiceId < 1) return null;
  if (!SETTLEMENT_OPERATION_TYPES.includes(operationType)) return null;
  const actor = Number.isSafeInteger(userId) && userId > 0 ? String(userId) : 'anon';
  return `${PENDING_KEY_PREFIX}:${actor}:${operationType}:${invoiceId}`;
}

function normalizeAmount(amountCents) {
  return Number.isSafeInteger(amountCents) && amountCents > 0 ? amountCents : null;
}

function normalizeNotes(notes) {
  return typeof notes === 'string' && notes.trim() ? notes.trim() : null;
}

function normalizeRecord(value) {
  // A bare identifier is what an earlier build stored; keep it so the retry
  // still replays instead of silently creating a second payment.
  if (isFinanceOperationId(value)) {
    return { v: RECORD_VERSION, operationId: value, amountCents: null, notes: null, verifyRequired: false };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!isFinanceOperationId(value.operationId)) return null;
  return {
    v: RECORD_VERSION,
    operationId: value.operationId,
    amountCents: normalizeAmount(value.amountCents),
    notes: normalizeNotes(value.notes),
    verifyRequired: value.verifyRequired === true,
  };
}

export function readPendingSettlementOperation(key) {
  if (!key) return null;
  let raw;
  try {
    raw = settlementStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return normalizeRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Persist the pending attempt. Returns false when storage refused the write. */
export function storePendingSettlementOperation(key, record) {
  const normalized = normalizeRecord(record);
  if (!key || !normalized) return false;
  const storage = settlementStorage();
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(normalized));
    return true;
  } catch {
    return false;
  }
}

/** Remove the pending attempt only when it still belongs to this identifier. */
export function clearPendingSettlementOperation(key, operationId) {
  if (!key) return false;
  const pending = readPendingSettlementOperation(key);
  if (pending && operationId && pending.operationId !== operationId) return false;
  try {
    settlementStorage()?.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/**
 * Mark a recorded identifier as needing verification. This is used after the
 * server answers FINANCE_OPERATION_ID_CONFLICT: the identifier is already known
 * to the server, so the next attempt must not silently send a new amount under
 * it. The record is kept, never cleared, and is re-created when storage lost it.
 */
export function markSettlementVerificationRequired(key, operationId) {
  if (!key || !isFinanceOperationId(operationId)) return false;
  const pending = readPendingSettlementOperation(key);
  if (pending && pending.operationId !== operationId) return false;
  const base = pending ?? { operationId, amountCents: null, notes: null };
  return storePendingSettlementOperation(key, { ...base, verifyRequired: true });
}

/**
 * Decide what the form may do with the requested payload.
 *
 * - fresh:    no pending attempt; a new identifier was pinned and stored.
 * - replay:   the pending attempt used the same amount and notes; resend it so
 *             the server returns the recorded response instead of paying again.
 * - mismatch: a pending attempt exists with different content; it must be
 *             verified (or the operator must re-enter the same amount).
 * - verify:   a previous answer was ambiguous (operationId conflict); verify
 *             before doing anything else.
 */
export function resolveSettlementAttempt({ userId, invoiceId, operationType, amountCents, notes }) {
  const key = settlementOperationKey(Number(userId), Number(invoiceId), operationType);
  const amount = normalizeAmount(amountCents);
  const cleanedNotes = normalizeNotes(notes);
  if (!key) {
    return { key: null, operationId: createFinanceOperationId(), status: 'fresh', durable: false, pending: null };
  }
  const pending = readPendingSettlementOperation(key);
  if (pending) {
    if (pending.verifyRequired) {
      return { key, operationId: pending.operationId, status: 'verify', durable: true, pending };
    }
    if (pending.amountCents === amount && pending.notes === cleanedNotes) {
      return { key, operationId: pending.operationId, status: 'replay', durable: true, pending };
    }
    return { key, operationId: pending.operationId, status: 'mismatch', durable: true, pending };
  }
  const operationId = createFinanceOperationId();
  const durable = storePendingSettlementOperation(key, { operationId, amountCents: amount, notes: cleanedNotes });
  return { key, operationId, status: 'fresh', durable, pending: null };
}

/**
 * Turn a verification result into the next action.
 *
 * - recorded:    the earlier amount is already on the server; resolve it, tell
 *                the operator, and only then clear the record.
 * - missing:     nothing was recorded for this actor. For a plain mismatch the
 *                same identifier is reused with the new amount, so a late
 *                arrival of the original request still cannot settle twice.
 *                For a conflict-flagged identifier the server provably belongs
 *                to somebody else, so the record is reset safely.
 * - unavailable: keep the record untouched and require the same amount again.
 */
export function planSettlementVerification({ attempt, verification, amountCents, notes }) {
  if (!attempt?.key) return { action: 'block', reason: 'storage' };
  if (verification === 'recorded') return { action: 'resolved', operationId: attempt.operationId };
  if (verification === 'unavailable') return { action: 'block', reason: 'unavailable' };
  if (verification === 'missing') {
    if (attempt.status === 'verify') return { action: 'reset' };
    const durable = storePendingSettlementOperation(attempt.key, {
      operationId: attempt.operationId,
      amountCents: normalizeAmount(amountCents),
      notes: normalizeNotes(notes),
    });
    return durable
      ? { action: 'send', operationId: attempt.operationId }
      : { action: 'block', reason: 'storage' };
  }
  return { action: 'block', reason: 'unavailable' };
}
