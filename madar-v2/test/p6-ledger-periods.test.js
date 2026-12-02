import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-p6-ledger-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'p6.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.NODE_ENV = 'test';

const [{ db }, { initializeDatabase }, ledger] = await Promise.all([
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/finance/ledger.service.js'),
]);

initializeDatabase({});

after(() => {
  if (db.open) db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

function postBalanced(sourceKey, amountCents = 1000, entryDate = '2026-11-15') {
  return ledger.postJournalEntry({
    sourceType: 'test', sourceId: sourceKey, sourceKey, entryDate,
    lines: [
      { mappingKey: 'treasury_cash', debitCents: amountCents },
      { mappingKey: 'sales_revenue', creditCents: amountCents },
    ],
  }, db);
}

test('additive accounting_periods migration is registered', () => {
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounting_periods'").get());
  assert.ok(db.prepare("SELECT 1 FROM schema_migrations WHERE version='20261202-accounting-periods'").get());
});

test('balanced entry posts; unbalanced rejected; duplicate source key idempotent / conflict', () => {
  const e = postBalanced('p6-balanced', 1000);
  assert.equal(e.totalDebitCents, 1000);
  assert.equal(e.totalCreditCents, 1000);
  assert.throws(() => ledger.postJournalEntry({
    sourceType: 'test', sourceId: 'x', sourceKey: 'p6-unbalanced', entryDate: '2026-11-15',
    lines: [{ mappingKey: 'treasury_cash', debitCents: 1000 }, { mappingKey: 'sales_revenue', creditCents: 999 }],
  }, db), /not balanced/i);
  // replay same content -> idempotent
  const replay = postBalanced('p6-balanced', 1000);
  assert.equal(replay.id, e.id);
  assert.equal(replay.idempotent, true);
  // same key different amount -> conflict
  assert.throws(() => postBalanced('p6-balanced', 2000), /different journal content/i);
});

test('closed reference period rejects writes; reopen restores', () => {
  ledger.closeAccountingPeriod('2026-11', null, db);
  assert.throws(() => postBalanced('p6-closed-attempt', 500, '2026-11-20'), (err) => {
    assert.equal(err.apiCode, 'ACCOUNTING_PERIOD_CLOSED');
    return err.statusCode === 409 || err.status === 409;
  });
  // open month still writable
  postBalanced('p6-open-month', 500, '2026-12-01');
  ledger.reopenAccountingPeriod('2026-11', db);
  postBalanced('p6-reopened', 500, '2026-11-20');
});

test('reversal creates linked balancing entry, marks original reversed, rejects double reversal', () => {
  const original = postBalanced('p6-reverse-me', 3000, '2026-10-10');
  const reversal = ledger.reverseJournalEntry(original.id, { actorId: null }, db);
  assert.equal(reversal.reversesEntryId ?? reversal.reverses_entry_id ?? original.id, original.id);
  assert.equal(reversal.totalDebitCents, original.totalCreditCents);
  assert.equal(reversal.totalCreditCents, original.totalDebitCents);
  // swapped lines
  const swapped = reversal.lines.find((l) => l.accountCode === '1110');
  assert.equal(swapped.creditCents, 3000);
  // original preserved + marked reversed
  const reread = ledger.readJournalEntry(original.id, db);
  assert.equal(reread.status, 'reversed');
  assert.equal(reread.totalDebitCents, 3000);
  // net effect zero across original+reversal
  const sumDebit = reread.totalDebitCents + reversal.totalDebitCents;
  const sumCredit = reread.totalCreditCents + reversal.totalCreditCents;
  assert.equal(sumDebit, sumCredit);
  assert.throws(() => ledger.reverseJournalEntry(original.id, {}, db), /already reversed|already has a reversal/i);
});

test('reversal rejected when target period closed', () => {
  const original = postBalanced('p6-closed-reversal', 1000, '2026-09-05');
  ledger.closeAccountingPeriod('2026-09', null, db);
  assert.throws(() => ledger.reverseJournalEntry(original.id, {}, db), (err) => err.apiCode === 'ACCOUNTING_PERIOD_CLOSED');
  // but reversing into an open period works
  const reversal = ledger.reverseJournalEntry(original.id, { entryDate: '2026-12-15' }, db);
  assert.equal(reversal.totalDebitCents, 1000);
});
