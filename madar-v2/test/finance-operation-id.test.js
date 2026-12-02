import assert from 'node:assert/strict';
import test from 'node:test';

const storage = new Map();
let failWrites = false;
globalThis.window = {
  localStorage: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, val) => {
      if (failWrites) throw new Error('QuotaExceededError');
      storage.set(key, String(val));
    },
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear(),
  },
  dispatchEvent: () => true,
  addEventListener: () => {},
  removeEventListener: () => {},
};

const {
  createFinanceOperationId,
  isFinanceOperationId,
  settlementOperationKey,
  readPendingSettlementOperation,
  storePendingSettlementOperation,
  clearPendingSettlementOperation,
  markSettlementVerificationRequired,
  resolveSettlementAttempt,
  planSettlementVerification,
} = await import('../client/src/modules/finance/finance-operation-id.js');

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY = settlementOperationKey(3, 12, 'purchase_payment');

function reset() {
  storage.clear();
  failWrites = false;
}

test('operation identifiers are random UUID v4 values accepted by the server contract', () => {
  const ids = new Set();
  for (let index = 0; index < 50; index += 1) {
    const id = createFinanceOperationId();
    assert.match(id, UUID_V4);
    assert.equal(isFinanceOperationId(id), true);
    ids.add(id);
  }
  assert.equal(ids.size, 50, 'Every settlement attempt must get its own identifier.');
  for (const invalid of [null, undefined, 42, '', 'not-a-uuid',
    '00000000-0000-1000-8000-000000000000',
    '00000000-0000-4000-0000-000000000000']) {
    assert.equal(isFinanceOperationId(invalid), false, `Rejected: ${invalid}`);
  }
});

test('the identifier fallback still produces UUID v4 when randomUUID is unavailable', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const realCrypto = globalThis.crypto;
  try {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { getRandomValues: realCrypto.getRandomValues.bind(realCrypto) },
    });
    assert.match(createFinanceOperationId(), UUID_V4);

    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
    assert.throws(() => createFinanceOperationId(), /secure payment retry identifier/);
  } finally {
    Object.defineProperty(globalThis, 'crypto', descriptor);
  }
});

test('a fresh attempt persists its identifier together with the exact payload', () => {
  reset();
  const attempt = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment',
    amountCents: 400_000, notes: 'First installment.',
  });
  assert.equal(attempt.status, 'fresh');
  assert.equal(attempt.reused, undefined);
  assert.equal(attempt.durable, true);
  assert.match(attempt.operationId, UUID_V4);
  assert.deepEqual(readPendingSettlementOperation(KEY), {
    v: 1,
    operationId: attempt.operationId,
    amountCents: 400_000,
    notes: 'First installment.',
    verifyRequired: false,
  });

  const replay = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment',
    amountCents: 400_000, notes: 'First installment.',
  });
  assert.equal(replay.status, 'replay');
  assert.equal(replay.operationId, attempt.operationId,
    'The retry after a lost response must resend the pinned identifier.');
});

test('a lost response followed by an amount edit is a mismatch, never a new identifier', () => {
  reset();
  const first = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment',
    amountCents: 400_000, notes: 'First installment.',
  });
  const editedAmount = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment',
    amountCents: 600_000, notes: 'First installment.',
  });
  assert.equal(editedAmount.status, 'mismatch');
  assert.equal(editedAmount.operationId, first.operationId, 'The identifier must be kept.');
  assert.equal(editedAmount.pending.amountCents, 400_000);
  assert.equal(readPendingSettlementOperation(KEY).amountCents, 400_000,
    'The pending record still describes what was actually sent.');

  const editedNotes = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment',
    amountCents: 400_000, notes: 'Different note.',
  });
  assert.equal(editedNotes.status, 'mismatch');
  assert.equal(editedNotes.operationId, first.operationId);
});

test('verification of a recorded operation resolves it and only then clears the record', () => {
  reset();
  const attempt = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 400_000, notes: 'A',
  });
  const edited = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 600_000, notes: 'A',
  });
  const decision = planSettlementVerification({ attempt: edited, verification: 'recorded', amountCents: 600_000, notes: 'A' });
  assert.deepEqual(decision, { action: 'resolved', operationId: attempt.operationId });
  // The caller clears after telling the operator which amount was recorded.
  assert.equal(clearPendingSettlementOperation(edited.key, edited.operationId), true);
  assert.equal(readPendingSettlementOperation(KEY), null);
});

test('a verified-missing mismatch is resent with the same identifier and the new payload', () => {
  reset();
  const first = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 400_000, notes: 'A',
  });
  const edited = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 600_000, notes: 'B',
  });
  const decision = planSettlementVerification({ attempt: edited, verification: 'missing', amountCents: 600_000, notes: 'B' });
  assert.deepEqual(decision, { action: 'send', operationId: first.operationId },
    'A late arrival of the original request still collides instead of paying twice.');
  assert.deepEqual(readPendingSettlementOperation(KEY), {
    v: 1,
    operationId: first.operationId,
    amountCents: 600_000,
    notes: 'B',
    verifyRequired: false,
  });
});

test('a conflict flag forces verification and is kept on every ambiguous outcome', () => {
  reset();
  const first = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 400_000, notes: 'A',
  });
  assert.equal(markSettlementVerificationRequired(first.key, first.operationId), true);
  const sameAmount = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 400_000, notes: 'A',
  });
  assert.equal(sameAmount.status, 'verify',
    'A conflicted identifier must be verified even when the payload looks identical.');
  assert.equal(sameAmount.operationId, first.operationId);

  const unavailable = planSettlementVerification({
    attempt: sameAmount, verification: 'unavailable', amountCents: 400_000, notes: 'A',
  });
  assert.deepEqual(unavailable, { action: 'block', reason: 'unavailable' });
  assert.equal(readPendingSettlementOperation(KEY).operationId, first.operationId,
    'An unavailable verification must not drop the identifier.');

  const missing = planSettlementVerification({
    attempt: sameAmount, verification: 'missing', amountCents: 400_000, notes: 'A',
  });
  assert.deepEqual(missing, { action: 'reset' },
    'A conflicted identifier that is not ours was provably never recorded for this actor.');
});

test('the record survives a reload because it is in localStorage, not memory', async () => {
  reset();
  const first = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 400_000, notes: 'A',
  });
  // Simulate a page reload: a fresh module instance reads the same storage.
  const reloaded = await import(`../client/src/modules/finance/finance-operation-id.js?reload=${Date.now()}`);
  const afterReload = reloaded.resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 400_000, notes: 'A',
  });
  assert.equal(afterReload.status, 'replay');
  assert.equal(afterReload.operationId, first.operationId);
});

test('when the browser refuses to store the identifier the attempt is marked non-durable', () => {
  reset();
  failWrites = true;
  const attempt = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 400_000, notes: 'A',
  });
  assert.equal(attempt.status, 'fresh');
  assert.equal(attempt.durable, false, 'The caller must refuse to submit without a durable record.');
  assert.equal(readPendingSettlementOperation(KEY), null);

  const blocked = planSettlementVerification({ attempt, verification: 'missing', amountCents: 400_000, notes: 'A' });
  assert.deepEqual(blocked, { action: 'block', reason: 'storage' });
});

test('clearing only removes the identifier that belongs to the finished attempt', () => {
  reset();
  const pinned = resolveSettlementAttempt({
    userId: 8, invoiceId: 21, operationType: 'sales_receipt', amountCents: 100_000, notes: null,
  });
  const staleId = createFinanceOperationId();
  assert.equal(clearPendingSettlementOperation(pinned.key, staleId), false);
  assert.equal(readPendingSettlementOperation(pinned.key).operationId, pinned.operationId);
  assert.equal(clearPendingSettlementOperation(pinned.key, pinned.operationId), true);
  assert.equal(readPendingSettlementOperation(pinned.key), null);
});

test('corrupt storage is replaced while a legacy bare identifier is still honoured', () => {
  reset();
  storage.set(KEY, 'not-json');
  const recovered = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 400_000, notes: 'A',
  });
  assert.equal(recovered.status, 'fresh');
  assert.match(recovered.operationId, UUID_V4);

  const legacyId = createFinanceOperationId();
  storage.set(KEY, JSON.stringify(legacyId));
  const fromLegacy = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 400_000, notes: 'A',
  });
  assert.equal(fromLegacy.status, 'mismatch',
    'An identifier stored without its payload must be verified before reuse.');
  assert.equal(fromLegacy.operationId, legacyId);
});

test('keys are scoped per actor, invoice and operation type', () => {
  assert.equal(settlementOperationKey(3, 12, 'purchase_payment'), 'madar.finance.settlement.pending.v1:3:purchase_payment:12');
  assert.equal(settlementOperationKey(undefined, 44, 'sales_receipt'), 'madar.finance.settlement.pending.v1:anon:sales_receipt:44');
  assert.equal(settlementOperationKey(1, 0, 'sales_receipt'), null);
  assert.equal(settlementOperationKey(1, 5, 'treasury_entry'), null);

  reset();
  const base = resolveSettlementAttempt({ userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 1, notes: null });
  for (const scope of [
    { userId: 4, invoiceId: 12, operationType: 'purchase_payment' },
    { userId: 3, invoiceId: 13, operationType: 'purchase_payment' },
    { userId: 3, invoiceId: 12, operationType: 'sales_receipt' },
  ]) {
    const other = resolveSettlementAttempt({ ...scope, amountCents: 1, notes: null });
    assert.notEqual(other.operationId, base.operationId);
  }
  assert.equal(storePendingSettlementOperation(null, { operationId: createFinanceOperationId() }), false);
  assert.equal(clearPendingSettlementOperation(null), false);
});

test('a conflicted identifier is re-recorded when storage lost the pending attempt', () => {
  reset();
  const key = settlementOperationKey(3, 12, 'purchase_payment');
  const operationId = createFinanceOperationId();
  assert.equal(markSettlementVerificationRequired(key, operationId), true,
    'The server knows this identifier, so it must be kept even without a prior record.');
  assert.deepEqual(readPendingSettlementOperation(key), {
    v: 1, operationId, amountCents: null, notes: null, verifyRequired: true,
  });

  const attempt = resolveSettlementAttempt({
    userId: 3, invoiceId: 12, operationType: 'purchase_payment', amountCents: 700_000, notes: 'Edited amount.',
  });
  assert.equal(attempt.status, 'verify', 'The next attempt must verify instead of starting a new operation.');
  assert.equal(attempt.operationId, operationId);

  // Refuse to overwrite an in-flight attempt that belongs to another identifier.
  const pinned = resolveSettlementAttempt({
    userId: 4, invoiceId: 12, operationType: 'purchase_payment', amountCents: 5, notes: null,
  });
  assert.equal(markSettlementVerificationRequired(pinned.key, createFinanceOperationId()), false);
  assert.equal(readPendingSettlementOperation(pinned.key).operationId, pinned.operationId);

  assert.equal(markSettlementVerificationRequired(null, operationId), false);
  assert.equal(markSettlementVerificationRequired(key, 'not-a-uuid'), false);
});
