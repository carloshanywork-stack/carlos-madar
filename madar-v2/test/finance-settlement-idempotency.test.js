import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-finance-idempotency-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'finance-idempotency.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.MADAR_V2_DATA_DIR = join(temporaryDirectory, 'data');
process.env.MADAR_V2_JWT_SECRET = 'finance-idempotency-test-secret-at-least-32-bytes';
process.env.MADAR_FINANCE_REQUIRE_OPERATION_ID = '1';
process.env.STORAGE_MOUNT_PATH = '';
process.env.NODE_ENV = 'test';
process.env.COOKIE_SECURE = 'false';

const [{ app }, { db }, { initializeDatabase }] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
]);

const adminPassword = 'finance-idempotency-admin-password';
initializeDatabase({ initialAdminPassword: adminPassword });

const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'admin', password: adminPassword }),
});
if (!loginResponse.ok) throw new Error(`Test administrator login failed: ${loginResponse.status}`);
const authCookie = (loginResponse.headers.getSetCookie?.()[0] ?? loginResponse.headers.get('set-cookie'))?.split(';', 1)[0];
if (!authCookie) throw new Error('Test administrator login did not issue a session cookie.');

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

async function request(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { ...(options.headers ?? {}), cookie: authCookie },
  });
  return { response, body: await response.json() };
}

function jsonOptions(method, body) {
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function createInvoice(kind, totalCents) {
  const code = `${kind === 'sales' ? 'SAL' : 'PUR'}-${randomUUID().slice(0, 8).toUpperCase()}`;
  const id = Number(db.prepare(`
    INSERT INTO invoices (code, kind, total_cents, paid_total_cents, remaining_cents, payment_status, status)
    VALUES (?, ?, ?, 0, ?, 'unpaid', 'approved')
  `).run(code, kind, totalCents, totalCents).lastInsertRowid);
  return { id, code };
}

function invoiceState(invoiceId) {
  return db.prepare(`
    SELECT paid_total_cents, remaining_cents, payment_status
    FROM invoices WHERE id = ?
  `).get(invoiceId);
}

function treasuryMovementCount(invoiceId) {
  return db.prepare('SELECT COUNT(*) AS count FROM treasury_entries WHERE invoice_id = ?').get(invoiceId).count;
}

function auditCount(invoiceId, action) {
  return db.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE action = ? AND entity_id = ?')
    .get(action, invoiceId).count;
}

async function cashBalance() {
  return (await request('/api/finance/treasury')).body.cashBalanceCents;
}

const opening = await request('/api/finance/treasury/entries', jsonOptions('POST', {
  kind: 'income',
  category: 'رأس مال / تمويل خزينة',
  amountCents: 5_000_000,
}));
assert.equal(opening.response.status, 201, JSON.stringify(opening.body));

test('a sales receipt requires an operationId before it may move any cash', async () => {
  const invoice = createInvoice('sales', 1_000_000);
  const path = `/api/finance/invoices/${invoice.id}/receipt`;

  const missing = await request(path, jsonOptions('POST', { amountCents: 400_000 }));
  assert.equal(missing.response.status, 400, JSON.stringify(missing.body));
  assert.equal(missing.body.code, 'FINANCE_OPERATION_ID_REQUIRED');
  assert.match(missing.body.error, /operationId is required/);
  assert.deepEqual(invoiceState(invoice.id), {
    paid_total_cents: 0, remaining_cents: 1_000_000, payment_status: 'unpaid',
  });
  assert.equal(treasuryMovementCount(invoice.id), 0, 'A rejected receipt must not move treasury cash.');
  assert.equal(await cashBalance(), 5_000_000);

  const malformed = await request(path, jsonOptions('POST', { amountCents: 400_000, operationId: 'retry-1' }));
  assert.equal(malformed.response.status, 400, JSON.stringify(malformed.body));
  assert.match(malformed.body.error, /UUID v4/);
  assert.equal(treasuryMovementCount(invoice.id), 0);
  assert.equal(await cashBalance(), 5_000_000);
});

test('a replayed receipt with the same operationId records exactly one treasury movement', async () => {
  const invoice = createInvoice('sales', 1_000_000);
  const path = `/api/finance/invoices/${invoice.id}/receipt`;
  const operationId = randomUUID();
  const payload = { amountCents: 400_000, notes: 'First collection.', operationId };

  const first = await request(path, jsonOptions('POST', payload));
  assert.equal(first.response.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.invoice.paid_total_cents, 400_000);
  assert.equal(first.body.invoice.remaining_cents, 600_000);
  assert.equal(first.body.invoice.payment_status, 'partial');
  assert.equal(first.body.idempotent, undefined);
  assert.equal(first.body.treasuryEntry.kind, 'income');
  assert.equal(first.body.treasuryEntry.amount_cents, 400_000);
  assert.equal(treasuryMovementCount(invoice.id), 1);
  assert.equal(await cashBalance(), 5_400_000);

  const replay = await request(path, jsonOptions('POST', payload));
  assert.equal(replay.response.status, 201, JSON.stringify(replay.body));
  assert.equal(replay.body.idempotent, true);
  assert.equal(replay.body.treasuryEntry.id, first.body.treasuryEntry.id);
  assert.deepEqual(invoiceState(invoice.id), {
    paid_total_cents: 400_000, remaining_cents: 600_000, payment_status: 'partial',
  });
  assert.equal(treasuryMovementCount(invoice.id), 1, 'The retry must not create a second movement.');
  assert.equal(auditCount(invoice.id, 'sales_receipt'), 1);
  assert.equal(await cashBalance(), 5_400_000);

  const changedAmount = await request(path, jsonOptions('POST', { ...payload, amountCents: 400_001 }));
  assert.equal(changedAmount.response.status, 409, JSON.stringify(changedAmount.body));
  assert.equal(changedAmount.body.code, 'FINANCE_OPERATION_ID_CONFLICT');
  const changedNotes = await request(path, jsonOptions('POST', { ...payload, notes: 'Different note.' }));
  assert.equal(changedNotes.response.status, 409);
  assert.equal(changedNotes.body.code, 'FINANCE_OPERATION_ID_CONFLICT');
  assert.deepEqual(invoiceState(invoice.id), {
    paid_total_cents: 400_000, remaining_cents: 600_000, payment_status: 'partial',
  });
  assert.equal(treasuryMovementCount(invoice.id), 1);
  assert.equal(await cashBalance(), 5_400_000);

  const finalOperationId = randomUUID();
  const finalReceipt = await request(path, jsonOptions('POST', { amountCents: 600_000, operationId: finalOperationId }));
  assert.equal(finalReceipt.response.status, 201, JSON.stringify(finalReceipt.body));
  assert.deepEqual(invoiceState(invoice.id), {
    paid_total_cents: 1_000_000, remaining_cents: 0, payment_status: 'paid',
  });
  assert.equal(treasuryMovementCount(invoice.id), 2);

  const finalReplay = await request(path, jsonOptions('POST', { amountCents: 600_000, operationId: finalOperationId }));
  assert.equal(finalReplay.body.idempotent, true);
  assert.equal(finalReplay.body.treasuryEntry.id, finalReceipt.body.treasuryEntry.id);
  assert.equal(treasuryMovementCount(invoice.id), 2);
  assert.equal(await cashBalance(), 6_000_000);
});

test('strict mode still reports the original business errors before the upgrade requirement', async () => {
  const invoice = createInvoice('sales', 100_000);
  const path = `/api/finance/invoices/${invoice.id}/receipt`;

  const overpay = await request(path, jsonOptions('POST', { amountCents: 100_001 }));
  assert.equal(overpay.response.status, 409, 'Overpayment keeps its 409 answer while the upgrade window is open.');

  const missingInvoice = await request('/api/finance/invoices/999999/receipt', jsonOptions('POST', { amountCents: 1 }));
  assert.equal(missingInvoice.response.status, 404);

  const wrongKind = createInvoice('purchase', 100_000);
  const wrongKindResponse = await request(
    `/api/finance/invoices/${wrongKind.id}/receipt`, jsonOptions('POST', { amountCents: 1 }),
  );
  assert.equal(wrongKindResponse.response.status, 409);
  assert.equal(treasuryMovementCount(invoice.id), 0);
  assert.equal(treasuryMovementCount(wrongKind.id), 0);
  assert.equal(await cashBalance(), 6_000_000);
});

test('a supplier payment requires an operationId and replays without a second deduction', async () => {
  const invoice = createInvoice('purchase', 1_000_000);
  const path = `/api/finance/invoices/${invoice.id}/payment`;

  const missing = await request(path, jsonOptions('POST', { amountCents: 300_000 }));
  assert.equal(missing.response.status, 400, JSON.stringify(missing.body));
  assert.equal(missing.body.code, 'FINANCE_OPERATION_ID_REQUIRED');
  assert.deepEqual(invoiceState(invoice.id), {
    paid_total_cents: 0, remaining_cents: 1_000_000, payment_status: 'unpaid',
  });
  assert.equal(treasuryMovementCount(invoice.id), 0);
  assert.equal(await cashBalance(), 6_000_000);

  const operationId = randomUUID();
  const payload = { amountCents: 300_000, notes: 'First installment.', operationId };
  const first = await request(path, jsonOptions('POST', payload));
  assert.equal(first.response.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.invoice.paid_total_cents, 300_000);
  assert.equal(first.body.invoice.remaining_cents, 700_000);
  assert.equal(first.body.invoice.payment_status, 'partial');
  assert.equal(first.body.treasuryEntry.kind, 'expense');
  assert.equal(first.body.treasuryEntry.amount_cents, 300_000);
  assert.equal(treasuryMovementCount(invoice.id), 1);
  assert.equal(await cashBalance(), 5_700_000);

  const replay = await request(path, jsonOptions('POST', payload));
  assert.equal(replay.response.status, 201);
  assert.equal(replay.body.idempotent, true);
  assert.equal(replay.body.treasuryEntry.id, first.body.treasuryEntry.id);
  assert.deepEqual(invoiceState(invoice.id), {
    paid_total_cents: 300_000, remaining_cents: 700_000, payment_status: 'partial',
  });
  assert.equal(treasuryMovementCount(invoice.id), 1);
  assert.equal(auditCount(invoice.id, 'purchase_payment'), 1);
  assert.equal(await cashBalance(), 5_700_000);

  const changedAmount = await request(path, jsonOptions('POST', { ...payload, amountCents: 500_000 }));
  assert.equal(changedAmount.response.status, 409, JSON.stringify(changedAmount.body));
  assert.equal(changedAmount.body.code, 'FINANCE_OPERATION_ID_CONFLICT');
  assert.equal(treasuryMovementCount(invoice.id), 1);
  assert.equal(await cashBalance(), 5_700_000);

  const overpayWithoutId = await request(path, jsonOptions('POST', { amountCents: 700_001 }));
  assert.equal(overpayWithoutId.response.status, 409, 'Overpayment keeps its 409 answer for older clients.');
  assert.equal(treasuryMovementCount(invoice.id), 1);
  assert.equal(await cashBalance(), 5_700_000);

  const crossEndpoint = await request(
    `/api/finance/invoices/${invoice.id}/receipt`, jsonOptions('POST', payload),
  );
  assert.equal(crossEndpoint.response.status, 409);
  assert.equal(crossEndpoint.body.code, 'FINANCE_OPERATION_ID_CONFLICT');

  const finalOperationId = randomUUID();
  const finalPayment = await request(path, jsonOptions('POST', { amountCents: 700_000, operationId: finalOperationId }));
  assert.equal(finalPayment.response.status, 201, JSON.stringify(finalPayment.body));
  assert.deepEqual(invoiceState(invoice.id), {
    paid_total_cents: 1_000_000, remaining_cents: 0, payment_status: 'paid',
  });
  assert.equal(treasuryMovementCount(invoice.id), 2);
  assert.equal(await cashBalance(), 5_000_000);

  const finalReplay = await request(path, jsonOptions('POST', { amountCents: 700_000, operationId: finalOperationId }));
  assert.equal(finalReplay.body.idempotent, true);
  assert.equal(finalReplay.body.treasuryEntry.id, finalPayment.body.treasuryEntry.id);
  assert.equal(treasuryMovementCount(invoice.id), 2);
  assert.equal(await cashBalance(), 5_000_000);
  assert.deepEqual(
    db.prepare(`
      SELECT kind, amount_cents FROM treasury_entries WHERE invoice_id = ? ORDER BY id
    `).all(invoice.id),
    [{ kind: 'expense', amount_cents: 300_000 }, { kind: 'expense', amount_cents: 700_000 }],
  );
});

async function requestAs(cookie, path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { ...(options.headers ?? {}), cookie },
  });
  return { response, body: await response.json() };
}

async function createFinanceUser(username) {
  const created = await request('/api/users', jsonOptions('POST', {
    username,
    role: 'finance',
    full_name: `${username} verification user`,
    password: 'settlement-verification-password',
  }));
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'settlement-verification-password' }),
  });
  assert.equal(login.status, 200, 'The verification test user must be able to sign in.');
  return (login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie'))?.split(';', 1)[0];
}

test('a recorded settlement can be verified without moving any cash', async () => {
  const invoice = createInvoice('sales', 1_000_000);
  const path = `/api/finance/invoices/${invoice.id}/receipt`;
  const operationId = randomUUID();
  const recorded = await request(path, jsonOptions('POST', {
    amountCents: 400_000, notes: 'Lost response case.', operationId,
  }));
  assert.equal(recorded.response.status, 201, JSON.stringify(recorded.body));
  const balanceAfterReceipt = await cashBalance();

  const verification = await request(`/api/finance/settlement-operations/${operationId}`);
  assert.equal(verification.response.status, 200, JSON.stringify(verification.body));
  assert.equal(verification.body.operationId, operationId);
  assert.equal(verification.body.operationType, 'sales_receipt');
  assert.equal(verification.body.invoiceId, invoice.id);
  assert.equal(verification.body.amountCents, 400_000);
  assert.equal(verification.body.treasuryEntryId, recorded.body.treasuryEntry.id);
  assert.equal(verification.body.invoice.remaining_cents, 600_000);
  assert.equal(typeof verification.body.recordedAt, 'string');
  assert.equal(verification.body.idempotent, undefined, 'A verification read is not a settlement replay.');

  assert.equal(treasuryMovementCount(invoice.id), 1, 'Verification must not create a treasury movement.');
  assert.equal(auditCount(invoice.id, 'sales_receipt'), 1);
  assert.equal(await cashBalance(), balanceAfterReceipt);

  const unknown = await request(`/api/finance/settlement-operations/${randomUUID()}`);
  assert.equal(unknown.response.status, 404, JSON.stringify(unknown.body));
  assert.equal(unknown.body.code, 'FINANCE_OPERATION_NOT_FOUND');
  assert.equal(treasuryMovementCount(invoice.id), 1);
  assert.equal(await cashBalance(), balanceAfterReceipt);

  const malformed = await request('/api/finance/settlement-operations/not-a-uuid');
  assert.equal(malformed.response.status, 400, JSON.stringify(malformed.body));
  assert.match(malformed.body.error, /UUID v4/);
  assert.equal(await cashBalance(), balanceAfterReceipt);

  const purchase = createInvoice('purchase', 500_000);
  const paymentOperationId = randomUUID();
  const payment = await request(`/api/finance/invoices/${purchase.id}/payment`, jsonOptions('POST', {
    amountCents: 200_000, operationId: paymentOperationId,
  }));
  assert.equal(payment.response.status, 201, JSON.stringify(payment.body));
  const paymentVerification = await request(`/api/finance/settlement-operations/${paymentOperationId}`);
  assert.equal(paymentVerification.response.status, 200, JSON.stringify(paymentVerification.body));
  assert.equal(paymentVerification.body.operationType, 'purchase_payment');
  assert.equal(paymentVerification.body.amountCents, 200_000);
  assert.equal(paymentVerification.body.treasuryEntryId, payment.body.treasuryEntry.id);
  assert.equal(treasuryMovementCount(purchase.id), 1);
});

test('settlement verification is scoped to the actor that recorded the operation', async () => {
  const cookie = await createFinanceUser('finance-verification-scope');
  const invoice = createInvoice('sales', 200_000);
  const operationId = randomUUID();
  const recorded = await request(`/api/finance/invoices/${invoice.id}/receipt`, jsonOptions('POST', {
    amountCents: 50_000, operationId,
  }));
  assert.equal(recorded.response.status, 201, JSON.stringify(recorded.body));
  const adminId = db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id;
  assert.equal(
    db.prepare('SELECT actor_id FROM finance_settlement_operations WHERE operation_id = ?').get(operationId).actor_id,
    adminId,
    'The admin recorded this receipt.',
  );

  const foreignLookup = await requestAs(cookie, `/api/finance/settlement-operations/${operationId}`);
  assert.equal(foreignLookup.response.status, 404, JSON.stringify(foreignLookup.body));
  assert.equal(foreignLookup.body.code, 'FINANCE_OPERATION_NOT_FOUND',
    'Another actor must not learn that this identifier exists.');

  await requestAs(cookie, '/api/finance/treasury/entries', jsonOptions('POST', {
    kind: 'income', category: 'رأس مال / تمويل خزينة', amountCents: 100_000,
  }));
  const ownOperationId = randomUUID();
  const own = await requestAs(cookie, `/api/finance/invoices/${invoice.id}/receipt`, jsonOptions('POST', {
    amountCents: 20_000, operationId: ownOperationId,
  }));
  assert.equal(own.response.status, 201, JSON.stringify(own.body));

  const ownLookup = await requestAs(cookie, `/api/finance/settlement-operations/${ownOperationId}`);
  assert.equal(ownLookup.response.status, 200, JSON.stringify(ownLookup.body));
  assert.equal(ownLookup.body.amountCents, 20_000);
  assert.equal(ownLookup.body.treasuryEntryId, own.body.treasuryEntry.id);

  const adminSeesOwn = await request(`/api/finance/settlement-operations/${ownOperationId}`);
  assert.equal(adminSeesOwn.response.status, 404, 'Verification is never shared across actors.');
  assert.equal(treasuryMovementCount(invoice.id), 2);
});
