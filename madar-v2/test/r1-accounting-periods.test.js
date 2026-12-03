import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import bcrypt from 'bcryptjs';

// R1 acceptance: accounting periods fail closed, lifecycle history, reversal,
// header balance enforced in the database, permissions on the operational routes.

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-r1-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'r1.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.NODE_ENV = 'test';

const [{ app }, { db }, { initializeDatabase }, ledger] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/finance/ledger.service.js'),
]);

const adminPassword = 'r1-test-admin-password';
initializeDatabase({ initialAdminPassword: adminPassword });

const salesPassword = 'r1-test-sales-password';
db.prepare(`INSERT INTO users (username, password_hash, full_name, role) VALUES ('sales-r1', ?, 'Sales R1', 'sales')`)
  .run(bcrypt.hashSync(salesPassword, 4));

const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;

async function login(username, password) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(response.status, 200, `login ${username}`);
  const cookie = (response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie'))?.split(';', 1)[0];
  assert.ok(cookie);
  return cookie;
}

const adminCookie = await login('admin', adminPassword);
const salesCookie = await login('sales-r1', salesPassword);

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

async function request(path, { method = 'GET', body, cookie = adminCookie } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function post(entryDate, key, amountCents = 10000) {
  return ledger.postJournalEntry({
    sourceType: 'r1_test', sourceId: key, sourceKey: key, entryDate,
    description: `R1 ${key}`,
    lines: [
      { mappingKey: 'accounts_receivable', debitCents: amountCents },
      { mappingKey: 'sales_revenue', creditCents: amountCents },
    ],
  }, db);
}

const entryCount = () => db.prepare('SELECT COUNT(*) c FROM journal_entries').get().c;

test('open period accepts posting', () => {
  const before = entryCount();
  const entry = post('2026-11-10', 'r1-open-1');
  assert.equal(entry.status, 'posted');
  assert.equal(entry.totalDebitCents, entry.totalCreditCents);
  assert.equal(entryCount(), before + 1);
});

test('closed period rejects posting without writing', () => {
  const closed = ledger.closeAccountingPeriod('2026-11', { actorId: 1, reason: 'إقفال اختبار R1' }, db);
  assert.equal(closed.status, 'closed');
  assert.equal(closed.closed_by, 1);
  const before = entryCount();
  assert.throws(() => post('2026-11-11', 'r1-closed-1'), (error) => error.apiCode === 'ACCOUNTING_PERIOD_CLOSED');
  assert.equal(entryCount(), before);
});

test('period read failure blocks posting without writing', () => {
  const before = entryCount();
  db.exec('ALTER TABLE accounting_periods RENAME TO accounting_periods_hidden');
  try {
    assert.throws(() => post('2026-12-01', 'r1-readfail-1'), (error) => (
      error.apiCode === 'ACCOUNTING_PERIOD_UNREADABLE' && error.status === 500
    ));
    assert.equal(entryCount(), before);
  } finally {
    db.exec('ALTER TABLE accounting_periods_hidden RENAME TO accounting_periods');
  }
});

test('close -> reopen -> close keeps every transition with actor and reason', () => {
  const reopened = ledger.reopenAccountingPeriod('2026-11', { actorId: 1, reason: 'فتح لتصحيح' }, db);
  assert.equal(reopened.status, 'open');
  assert.ok(reopened.closed_at, 'last closure timestamp is preserved');
  // posting works again after reopen
  const entry = post('2026-11-12', 'r1-reopened-1');
  assert.equal(entry.status, 'posted');
  ledger.closeAccountingPeriod('2026-11', { actorId: 1, reason: 'إقفال ثانٍ' }, db);

  const events = ledger.listAccountingPeriodEvents('2026-11', db);
  assert.deepEqual(events.map((event) => event.action), ['close', 'reopen', 'close']);
  assert.equal(events[0].reason, 'إقفال اختبار R1');
  assert.equal(events[1].reason, 'فتح لتصحيح');
  assert.equal(events[2].reason, 'إقفال ثانٍ');
  assert.ok(events.every((event) => event.occurred_at && Boolean(event.actor_name)), 'each transition records an actor name');
});

test('only one reversal is possible and it is linked to the original', () => {
  const original = post('2026-12-02', 'r1-reverse-1', 25000);
  const reversal = ledger.reverseJournalEntry(original.id, { actorId: 1, description: 'عكس اختبار' }, db);
  assert.equal(reversal.reversesEntryId, original.id);
  assert.equal(reversal.totalDebitCents, original.totalCreditCents);
  assert.equal(db.prepare('SELECT status FROM journal_entries WHERE id = ?').get(original.id).status, 'reversed');
  assert.throws(() => ledger.reverseJournalEntry(original.id, {}, db), /already reversed|already has a reversal/i);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM journal_entries WHERE reverses_entry_id = ?').get(original.id).c, 1);
});

test('database refuses an unbalanced journal header written directly', () => {
  assert.throws(() => db.prepare(`INSERT INTO journal_entries
      (source_type, source_id, source_key, entry_date, total_debit_cents, total_credit_cents)
      VALUES ('direct', 'x', 'r1-direct-unbalanced', '2026-12-03', 5000, 4000)`).run(),
  /not balanced/i);
});

test('ledger reconciliation reports no problems on the synthetic book', () => {
  const report = ledger.getLedgerReconciliation(db);
  assert.ok(report.checkedEntries >= 3);
  assert.equal(report.problemCount, 0, JSON.stringify(report.problems));
  assert.deepEqual(report.duplicateSourceKeys, []);
});

test('finance routes work for admin and reject a non-finance user', async () => {
  const list = await request('/api/finance/accounting-periods');
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body.periods));

  const forbiddenClose = await request('/api/finance/accounting-periods/2026-10/close', {
    method: 'POST', body: { reason: 'must be rejected' }, cookie: salesCookie,
  });
  assert.equal(forbiddenClose.status, 403);

  const forbiddenReversal = await request('/api/finance/ledger/entries/1/reverse', {
    method: 'POST', body: {}, cookie: salesCookie,
  });
  assert.equal(forbiddenReversal.status, 403);

  // authorized close through the operational route
  const closed = await request('/api/finance/accounting-periods/2026-10/close', {
    method: 'POST', body: { reason: 'إقفال عبر المسار' },
  });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.period.status, 'closed');

  const reopen = await request('/api/finance/accounting-periods/2026-10/reopen', {
    method: 'POST', body: { reason: 'إعادة فتح عبر المسار' },
  });
  assert.equal(reopen.status, 200);
  assert.equal(reopen.body.period.status, 'open');

  const entries = await request('/api/finance/ledger/entries?limit=5');
  assert.equal(entries.status, 200);
  assert.ok(entries.body.entries.length > 0);
});
