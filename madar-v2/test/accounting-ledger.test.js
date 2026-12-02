import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-accounting-ledger-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'accounting-ledger.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.MADAR_V2_DATA_DIR = join(temporaryDirectory, 'data');
process.env.NODE_ENV = 'test';

const { createConnection } = await import('../server/database/connection.js');
const { schemaPath } = await import('../server/config/paths.js');
const { initializeDatabase, migrateAccountingLedger } = await import('../server/database/init.js');
const { postJournalEntry, postSalesReceiptJournal, readJournalEntry } = await import('../server/modules/finance/ledger.service.js');
const { insertSalesInvoiceForWorkshopOrder, recordSalesReceipt } = await import('../server/modules/finance/invoices.service.js');

const database = createConnection(join(temporaryDirectory, 'data', 'accounting-ledger.sqlite'));
initializeDatabase({ database, initialAdminPassword: '' });
const actorId = Number(database.prepare(`
  INSERT INTO users (username, password_hash, full_name, role)
  VALUES ('ledger-actor', 'not-a-real-hash', 'Ledger Actor', 'admin')
`).run().lastInsertRowid);

after(() => {
  if (database.open) database.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

function createClient(code) {
  return Number(database.prepare('INSERT INTO clients (code, name) VALUES (?, ?)')
    .run(code, `Client ${code}`).lastInsertRowid);
}

function createReadyOrder(clientId, salePriceCents, code) {
  return Number(database.prepare(`
    INSERT INTO workshop_orders (order_code, client_id, product_name, machine_type, status, sale_price_cents)
    VALUES (?, ?, 'Test product', 'manual', 'ready', ?)
  `).run(code, clientId, salePriceCents).lastInsertRowid);
}

function entryBySourceKey(sourceKey) {
  const row = database.prepare('SELECT id FROM journal_entries WHERE source_key = ?').get(sourceKey);
  return row ? readJournalEntry(row.id, database) : null;
}

function journalCounts() {
  return {
    entries: database.prepare('SELECT COUNT(*) AS count FROM journal_entries').get().count,
    lines: database.prepare('SELECT COUNT(*) AS count FROM journal_lines').get().count,
  };
}

function accountNet(code) {
  return database.prepare(`
    SELECT COALESCE(SUM(line.debit_cents - line.credit_cents), 0) AS net
    FROM journal_lines line
    JOIN accounts account ON account.id = line.account_id
    WHERE account.code = ?
  `).get(code).net;
}

test('the ledger migration is additive, seeded, idempotent, and creates no historical entries', () => {
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version = ?')
    .get('20261201-accounting-ledger').count, 1);
  assert.deepEqual(
    database.prepare("SELECT mapping_key FROM account_mappings ORDER BY mapping_key").pluck().all(),
    ['accounts_receivable', 'sales_revenue', 'treasury_cash'],
  );
  assert.deepEqual(
    database.prepare("SELECT code FROM accounts WHERE system_key IS NOT NULL ORDER BY code").pluck().all(),
    ['1100', '1110', '4000'],
  );

  const before = journalCounts();
  migrateAccountingLedger(database);
  assert.deepEqual(journalCounts(), before, 'Re-running the migration must not rewrite the ledger.');
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version = ?')
    .get('20261201-accounting-ledger').count, 1);

  // A database that already holds a V2 invoice must gain the tables but no
  // generated journal entry for that historical document.
  const legacy = createConnection(':memory:');
  try {
    legacy.exec(readFileSync(schemaPath, 'utf8'));
    legacy.prepare(`
      INSERT INTO invoices (code, kind, total_cents, paid_total_cents, remaining_cents, payment_status, status)
      VALUES ('LEGACY-INV-1', 'sales', 50000, 20000, 30000, 'partial', 'approved')
    `).run();
    initializeDatabase({ database: legacy, initialAdminPassword: '' });
    assert.equal(legacy.prepare('SELECT COUNT(*) AS count FROM invoices').get().count, 1,
      'Existing V2 invoices must be preserved.');
    assert.equal(legacy.prepare('SELECT COUNT(*) AS count FROM journal_entries').get().count, 0,
      'The migration must not invent historical journal entries.');
    assert.ok(legacy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'journal_entries'").get());
  } finally {
    legacy.close();
  }
});

test('an unbalanced journal entry is rejected before anything is written', () => {
  const before = journalCounts();
  assert.throws(() => postJournalEntry({
    sourceType: 'manual',
    sourceId: 'unbalanced-1',
    sourceKey: 'manual:unbalanced:1',
    entryDate: '2026-12-01',
    description: 'Unbalanced probe',
    lines: [
      { mappingKey: 'accounts_receivable', debitCents: 100_000 },
      { mappingKey: 'sales_revenue', creditCents: 99_999 },
    ],
  }, database), (error) => error.status === 400 && error.apiCode === 'JOURNAL_ENTRY_UNBALANCED');
  assert.deepEqual(journalCounts(), before);

  assert.throws(() => postJournalEntry({
    sourceType: 'manual',
    sourceId: 'two-sided-1',
    sourceKey: 'manual:two-sided:1',
    entryDate: '2026-12-01',
    lines: [
      { mappingKey: 'accounts_receivable', debitCents: 100, creditCents: 100 },
      { mappingKey: 'sales_revenue', creditCents: 100 },
    ],
  }, database), /exactly one positive debit or credit/);
  assert.deepEqual(journalCounts(), before);

  assert.throws(() => postJournalEntry({
    sourceType: 'manual',
    sourceId: 'bad-date-1',
    sourceKey: 'manual:bad-date:1',
    entryDate: '2026-02-30',
    lines: [
      { mappingKey: 'accounts_receivable', debitCents: 100 },
      { mappingKey: 'sales_revenue', creditCents: 100 },
    ],
  }, database), /real calendar date/);
  assert.deepEqual(journalCounts(), before);
});

test('a 1000 invoice and a 300 partial receipt post balanced entries, and replaying the receipt changes nothing', () => {
  const clientId = createClient('LEDGER-C1');
  const orderId = createReadyOrder(clientId, 100_000, 'LEDGER-WS-1');

  const invoice = insertSalesInvoiceForWorkshopOrder(orderId, actorId, database);
  assert.equal(invoice.total_cents, 100_000);
  assert.equal(invoice.remaining_cents, 100_000);

  const invoiceEntry = entryBySourceKey(`sales_invoice:${invoice.id}`);
  assert.ok(invoiceEntry, 'A new sales invoice must be journalized.');
  assert.equal(invoiceEntry.totalDebitCents, 100_000);
  assert.equal(invoiceEntry.totalCreditCents, 100_000);
  assert.deepEqual(
    invoiceEntry.lines.map((line) => [line.accountCode, line.debitCents, line.creditCents]),
    [['1100', 100_000, 0], ['4000', 0, 100_000]],
  );

  const operationId = '5c1f0f62-3d5a-4f2e-9c2a-1a2b3c4d5e6f';
  const receipt = recordSalesReceipt(invoice.id, {
    amountCents: 30_000,
    notes: 'دفعة أولى',
    operationId,
  }, actorId, database);
  assert.equal(receipt.invoice.paid_total_cents, 30_000);
  assert.equal(receipt.invoice.remaining_cents, 70_000);
  assert.equal(receipt.invoice.payment_status, 'partial');
  assert.equal(receipt.treasuryEntry.amount_cents, 30_000);

  const receiptEntry = entryBySourceKey(`sales_receipt:treasury:${receipt.treasuryEntry.id}`);
  assert.ok(receiptEntry, 'A new sales receipt must be journalized.');
  assert.equal(receiptEntry.totalDebitCents, 30_000);
  assert.equal(receiptEntry.totalCreditCents, 30_000);
  assert.deepEqual(
    receiptEntry.lines.map((line) => [line.accountCode, line.debitCents, line.creditCents]),
    [['1110', 30_000, 0], ['1100', 0, 30_000]],
  );

  assert.deepEqual(journalCounts(), { entries: 2, lines: 4 });
  assert.equal(accountNet('1100'), 70_000, 'Receivables keep the unpaid 700.');
  assert.equal(accountNet('1110'), 30_000, 'Cash holds the collected 300.');
  assert.equal(accountNet('4000'), -100_000);
  const totals = database.prepare(`
    SELECT COALESCE(SUM(debit_cents), 0) AS debit, COALESCE(SUM(credit_cents), 0) AS credit
    FROM journal_lines
  `).get();
  assert.equal(totals.debit, totals.credit);
  assert.equal(totals.debit, 130_000);

  const replay = recordSalesReceipt(invoice.id, {
    amountCents: 30_000,
    notes: 'دفعة أولى',
    operationId,
  }, actorId, database);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.treasuryEntry.id, receipt.treasuryEntry.id);
  assert.deepEqual(journalCounts(), { entries: 2, lines: 4 }, 'A replay must not post a second journal entry.');
  assert.equal(accountNet('1100'), 70_000);
  assert.equal(accountNet('1110'), 30_000);
});

test('the source key is unique: identical content replays, different content conflicts', () => {
  const clientId = createClient('LEDGER-C3');
  const orderId = createReadyOrder(clientId, 45_000, 'LEDGER-WS-3');
  const invoice = insertSalesInvoiceForWorkshopOrder(orderId, actorId, database);
  const receipt = recordSalesReceipt(invoice.id, {
    amountCents: 5_000,
    operationId: '8d3a1b47-6c2e-4b1f-9a55-0f1e2d3c4b5a',
  }, actorId, database);
  const treasuryEntryId = receipt.treasuryEntry.id;

  const replay = postSalesReceiptJournal({
    invoiceId: invoice.id,
    code: invoice.code,
    amountCents: 5_000,
    treasuryEntryId,
    entryDate: '2026-12-01',
  }, database);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.sourceKey, `sales_receipt:treasury:${treasuryEntryId}`);

  const before = journalCounts();
  assert.throws(() => postSalesReceiptJournal({
    invoiceId: invoice.id,
    code: invoice.code,
    amountCents: 5_001,
    treasuryEntryId,
    entryDate: '2026-12-01',
  }, database), (error) => error.status === 409 && error.apiCode === 'JOURNAL_SOURCE_KEY_CONFLICT');
  assert.deepEqual(journalCounts(), before, 'A conflicting source key must not alter the posted entry.');
});

test('a missing ledger mapping rolls the business document back atomically', () => {
  database.prepare("UPDATE account_mappings SET approved = 0 WHERE mapping_key = 'sales_revenue'").run();
  const clientId = createClient('LEDGER-C2');
  const orderId = createReadyOrder(clientId, 70_000, 'LEDGER-WS-2');
  const before = journalCounts();
  try {
    assert.throws(() => insertSalesInvoiceForWorkshopOrder(orderId, actorId, database), (error) => (
      error.status === 409 && error.apiCode === 'LEDGER_ACCOUNT_NOT_CONFIGURED'
    ));
    assert.equal(
      database.prepare('SELECT COUNT(*) AS count FROM invoices WHERE workshop_order_id = ?').get(orderId).count,
      0,
      'The invoice must not survive a failed posting.',
    );
    assert.deepEqual(journalCounts(), before, 'The failed posting must not leave a journal entry.');
  } finally {
    database.prepare("UPDATE account_mappings SET approved = 1 WHERE mapping_key = 'sales_revenue'").run();
  }

  const invoice = insertSalesInvoiceForWorkshopOrder(orderId, actorId, database);
  assert.equal(invoice.total_cents, 70_000);
  assert.ok(entryBySourceKey(`sales_invoice:${invoice.id}`));
});
