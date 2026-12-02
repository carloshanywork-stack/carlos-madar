import { db } from '../../database/connection.js';
import { HttpError, nonNegativeInteger } from '../http.js';
import { MAX_SAFE_CENTS } from './treasury.service.js';

// Double-entry journal for the closed-loop documents that are posted so far
// (sales invoice and sales receipt). The service is the single writer: callers
// must pass their ledger lines inside the same SQLite transaction as the
// business document, so an unbalanced or unconfigured entry rolls the document
// back instead of leaving it without accounting.

const ENTRY_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function assertEntryDate(value) {
  const match = typeof value === 'string' ? ENTRY_DATE_PATTERN.exec(value) : null;
  if (!match) throw new HttpError(400, 'entryDate must use YYYY-MM-DD.');
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year)
      || date.getUTCMonth() !== Number(month) - 1
      || date.getUTCDate() !== Number(day)) {
    throw new HttpError(400, 'entryDate must be a real calendar date.');
  }
  return value;
}

function resolveAccount(database, mappingKey) {
  if (typeof mappingKey !== 'string' || !mappingKey) {
    throw new HttpError(400, 'Every journal line needs a mappingKey.');
  }
  const account = database.prepare(`
    SELECT account.id, account.code, account.name
    FROM account_mappings mapping
    JOIN accounts account ON account.id = mapping.account_id
    WHERE mapping.mapping_key = ? AND mapping.approved = 1 AND account.active = 1
  `).get(mappingKey);
  if (!account) {
    throw new HttpError(409, `Ledger account mapping "${mappingKey}" is missing, unapproved, or inactive.`, {
      apiCode: 'LEDGER_ACCOUNT_NOT_CONFIGURED',
    });
  }
  return account;
}

function normalizeLine(line, index, database) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) {
    throw new HttpError(400, `Journal line ${index + 1} must be an object.`);
  }
  const debitCents = line.debitCents === undefined ? 0 : nonNegativeInteger(line.debitCents, `lines[${index}].debitCents`);
  const creditCents = line.creditCents === undefined ? 0 : nonNegativeInteger(line.creditCents, `lines[${index}].creditCents`);
  if ((debitCents > 0) === (creditCents > 0)) {
    throw new HttpError(400, `Journal line ${index + 1} must have exactly one positive debit or credit amount.`);
  }
  return {
    account: resolveAccount(database, line.mappingKey),
    debitCents,
    creditCents,
    description: typeof line.description === 'string' ? line.description.trim().slice(0, 500) : '',
  };
}

export function readJournalEntry(entryId, database = db) {
  const entry = database.prepare(`
    SELECT id, source_type, source_id, source_key, entry_date, description, status,
      total_debit_cents, total_credit_cents, created_by, created_at, posted_at
    FROM journal_entries WHERE id = ?
  `).get(entryId);
  if (!entry) throw new HttpError(404, 'Journal entry was not found.');
  const lines = database.prepare(`
    SELECT line.line_number, line.account_id, account.code AS account_code,
      account.name AS account_name, line.description, line.debit_cents, line.credit_cents
    FROM journal_lines line
    JOIN accounts account ON account.id = line.account_id
    WHERE line.journal_entry_id = ?
    ORDER BY line.line_number
  `).all(entry.id);
  return {
    id: entry.id,
    sourceType: entry.source_type,
    sourceId: entry.source_id,
    sourceKey: entry.source_key,
    entryDate: entry.entry_date,
    description: entry.description,
    status: entry.status,
    totalDebitCents: Number(entry.total_debit_cents),
    totalCreditCents: Number(entry.total_credit_cents),
    createdBy: entry.created_by,
    createdAt: entry.created_at,
    postedAt: entry.posted_at,
    lines: lines.map((line) => ({
      lineNumber: line.line_number,
      accountId: line.account_id,
      accountCode: line.account_code,
      accountName: line.account_name,
      description: line.description,
      debitCents: Number(line.debit_cents),
      creditCents: Number(line.credit_cents),
    })),
  };
}

/**
 * Post one balanced journal entry. The source key is unique, so replaying the
 * same document returns the original entry instead of posting twice; reusing a
 * key for a different amount is rejected. Unbalanced input throws before
 * anything is written.
 */
export function postJournalEntry({
  sourceType,
  sourceId,
  sourceKey,
  entryDate = new Date().toISOString().slice(0, 10),
  description = '',
  lines,
  actorId = null,
}, database = db) {
  if (typeof sourceType !== 'string' || !sourceType.trim() || sourceType.length > 60) {
    throw new HttpError(400, 'sourceType is required.');
  }
  if (sourceId === undefined || sourceId === null || String(sourceId).length === 0) {
    throw new HttpError(400, 'sourceId is required.');
  }
  if (typeof sourceKey !== 'string' || !sourceKey.trim() || sourceKey.length > 200) {
    throw new HttpError(400, 'sourceKey is required.');
  }
  const date = assertEntryDate(entryDate);
  if (!Array.isArray(lines) || lines.length < 2) {
    throw new HttpError(400, 'A journal entry needs at least two lines.');
  }

  const normalized = lines.map((line, index) => normalizeLine(line, index, database));
  const totalDebit = normalized.reduce((sum, line) => sum + BigInt(line.debitCents), 0n);
  const totalCredit = normalized.reduce((sum, line) => sum + BigInt(line.creditCents), 0n);
  if (totalDebit !== totalCredit || totalDebit === 0n) {
    throw new HttpError(400, 'Journal entry is not balanced: total debits must equal total credits.', {
      apiCode: 'JOURNAL_ENTRY_UNBALANCED',
    });
  }
  if (totalDebit > MAX_SAFE_CENTS) {
    throw new HttpError(400, 'Journal entry total exceeds the safe integer-cents range.');
  }

  // P6 period control: reject writes into a closed reference period.
  assertPeriodOpen(date, database);

  const existing = database.prepare(`
    SELECT id, source_type, source_id, total_debit_cents, total_credit_cents
    FROM journal_entries WHERE source_key = ?
  `).get(sourceKey);
  if (existing) {
    if (existing.source_type !== sourceType.trim()
        || existing.source_id !== String(sourceId)
        || BigInt(existing.total_debit_cents) !== totalDebit
        || BigInt(existing.total_credit_cents) !== totalCredit) {
      throw new HttpError(409, 'sourceKey was already posted with different journal content.', {
        apiCode: 'JOURNAL_SOURCE_KEY_CONFLICT',
      });
    }
    return { ...readJournalEntry(existing.id, database), idempotent: true };
  }

  const entryId = database.transaction(() => {
    const result = database.prepare(`
      INSERT INTO journal_entries
        (source_type, source_id, source_key, entry_date, description, status,
         total_debit_cents, total_credit_cents, created_by, posted_at)
      VALUES (?, ?, ?, ?, ?, 'posted', ?, ?, ?, CURRENT_TIMESTAMP)
    `).run(
      sourceType.trim(),
      String(sourceId),
      sourceKey,
      date,
      typeof description === 'string' ? description.trim().slice(0, 500) : '',
      Number(totalDebit),
      Number(totalCredit),
      actorId,
    );
    const id = Number(result.lastInsertRowid);
    const insertLine = database.prepare(`
      INSERT INTO journal_lines
        (journal_entry_id, line_number, account_id, description, debit_cents, credit_cents)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    normalized.forEach((line, index) => {
      insertLine.run(id, index + 1, line.account.id, line.description, line.debitCents, line.creditCents);
    });
    return id;
  })();

  return readJournalEntry(entryId, database);
}

/** AR debit / sales revenue credit for a new sales invoice. */
export function postSalesInvoiceJournal(
  { invoiceId, code, totalCents, entryDate, actorId = null, database: explicitDatabase },
  database = db,
) {
  return postJournalEntry({
    sourceType: 'sales_invoice',
    sourceId: invoiceId,
    sourceKey: `sales_invoice:${invoiceId}`,
    entryDate,
    description: `فاتورة مبيعات ${code}`,
    actorId,
    lines: [
      { mappingKey: 'accounts_receivable', debitCents: totalCents, description: `فاتورة مبيعات ${code}` },
      { mappingKey: 'sales_revenue', creditCents: totalCents, description: `فاتورة مبيعات ${code}` },
    ],
  }, explicitDatabase ?? database);
}

/** Cash debit / AR credit for a new sales receipt; keyed by its treasury entry. */
export function postSalesReceiptJournal(
  { invoiceId, code, amountCents, treasuryEntryId, entryDate, actorId = null, database: explicitDatabase },
  database = db,
) {
  return postJournalEntry({
    sourceType: 'sales_receipt',
    sourceId: `${invoiceId}:${treasuryEntryId}`,
    sourceKey: `sales_receipt:treasury:${treasuryEntryId}`,
    entryDate,
    description: `سند قبض ${code}`,
    actorId,
    lines: [
      { mappingKey: 'treasury_cash', debitCents: amountCents, description: `تحصيل ${code}` },
      { mappingKey: 'accounts_receivable', creditCents: amountCents, description: `تحصيل ${code}` },
    ],
  }, explicitDatabase ?? database);
}


const YEAR_MONTH_PATTERN = /^(\d{4})-(\d{2})$/;

function assertValidYearMonth(yearMonth) {
  const match = typeof yearMonth === 'string' ? YEAR_MONTH_PATTERN.exec(yearMonth) : null;
  if (!match) throw new HttpError(400, 'yearMonth must use YYYY-MM.');
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new HttpError(400, 'yearMonth has an invalid month.');
  return yearMonth;
}

function periodOf(entryDate) { return String(entryDate).slice(0, 7); }

/** Throw if the YYYY-MM reference period for entryDate is closed. */
export function assertPeriodOpen(entryDate, database = db) {
  const yearMonth = periodOf(entryDate);
  let row = null;
  try {
    row = database.prepare('SELECT status FROM accounting_periods WHERE year_month = ?').get(yearMonth) ?? null;
  } catch { row = null; } // table may not exist yet on a legacy DB
  if (row && row.status === 'closed') {
    throw new HttpError(409, `Accounting period ${yearMonth} is closed.`, { apiCode: 'ACCOUNTING_PERIOD_CLOSED' });
  }
}

export function closeAccountingPeriod(yearMonth, actorId = null, database = db) {
  assertValidYearMonth(yearMonth);
  return database.transaction(() => {
    database.prepare(`INSERT INTO accounting_periods (year_month, status, closed_at, closed_by)
      VALUES (?, 'closed', CURRENT_TIMESTAMP, ?)
      ON CONFLICT(year_month) DO UPDATE SET status='closed', closed_at=CURRENT_TIMESTAMP, closed_by=excluded.closed_by`)
      .run(yearMonth, actorId);
    return database.prepare('SELECT * FROM accounting_periods WHERE year_month = ?').get(yearMonth);
  })();
}

export function reopenAccountingPeriod(yearMonth, database = db) {
  assertValidYearMonth(yearMonth);
  return database.transaction(() => {
    database.prepare(`UPDATE accounting_periods SET status='open', closed_at=NULL, closed_by=NULL WHERE year_month=?`).run(yearMonth);
    return database.prepare('SELECT * FROM accounting_periods WHERE year_month = ?').get(yearMonth) ?? null;
  })();
}

/**
 * Reverse a posted journal entry: create a linked balancing entry (debits/credits swapped),
 * mark the original 'reversed', keep the original intact, and reject reversal on a closed period.
 */
export function reverseJournalEntry(entryId, { actorId = null, entryDate = null, description = '' } = {}, database = db) {
  const id = Number(entryId);
  if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'entryId must be a positive integer.');
  return database.transaction(() => {
    const original = database.prepare('SELECT * FROM journal_entries WHERE id = ?').get(id);
    if (!original) throw new HttpError(404, 'Journal entry was not found.');
    if (original.status === 'reversed') throw new HttpError(409, 'Journal entry is already reversed.');
    // A reversal already exists for this original?
    const already = database.prepare('SELECT id FROM journal_entries WHERE reverses_entry_id = ?').get(id);
    if (already) throw new HttpError(409, 'Journal entry already has a reversal.');
    const lines = database.prepare('SELECT * FROM journal_lines WHERE journal_entry_id = ? ORDER BY line_number').all(id);
    const reversalDate = entryDate ? assertEntryDate(entryDate) : original.entry_date;
    assertPeriodOpen(reversalDate, database);
    // Reversal is posted in the original period only if that period is still open; otherwise caller supplies an open entryDate.
    const sourceKey = `${original.source_key}:reversal`;
    const result = database.prepare(`INSERT INTO journal_entries
      (source_type, source_id, source_key, entry_date, description, status,
       total_debit_cents, total_credit_cents, reverses_entry_id, created_by, posted_at)
      VALUES (?, ?, ?, ?, ?, 'posted', ?, ?, ?, ?, CURRENT_TIMESTAMP)`)
      .run(original.source_type, original.source_id, sourceKey, reversalDate,
        (description || `عكس القيد ${id}`).slice(0, 500),
        original.total_credit_cents, original.total_debit_cents, id, actorId);
    const reversalId = Number(result.lastInsertRowid);
    const insertLine = database.prepare(`INSERT INTO journal_lines
      (journal_entry_id, line_number, account_id, description, debit_cents, credit_cents) VALUES (?, ?, ?, ?, ?, ?)`);
    lines.forEach((line, index) => {
      insertLine.run(reversalId, index + 1, line.account_id, line.description, line.credit_cents, line.debit_cents);
    });
    database.prepare("UPDATE journal_entries SET status='reversed' WHERE id = ?").run(id);
    return readJournalEntry(reversalId, database);
  })();
}
