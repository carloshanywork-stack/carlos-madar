import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { HttpError, nonNegativeInteger, positiveId } from '../http.js';
import { MAX_SAFE_CENTS } from './neon-treasury.js';

/**
 * Neon PostgreSQL port of `finance/ledger.service.js`.
 *
 * The invariants are identical to the SQLite implementation:
 *  - every entry is balanced before anything is written,
 *  - the persisted header must equal the persisted lines inside the same
 *    transaction,
 *  - `source_key` makes replaying a document idempotent,
 *  - closed accounting periods reject new postings.
 */

const ENTRY_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const YEAR_MONTH_PATTERN = /^(\d{4})-(\d{2})$/;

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

function assertValidYearMonth(yearMonth) {
  const match = typeof yearMonth === 'string' ? YEAR_MONTH_PATTERN.exec(yearMonth) : null;
  if (!match) throw new HttpError(400, 'yearMonth must use YYYY-MM.');
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new HttpError(400, 'yearMonth has an invalid month.');
  return yearMonth;
}

function periodOf(entryDate) { return String(entryDate).slice(0, 7); }

async function resolveAccount(executor, mappingKey) {
  if (typeof mappingKey !== 'string' || !mappingKey) {
    throw new HttpError(400, 'Every journal line needs a mappingKey.');
  }
  const account = await executor.queryOne(`
    SELECT account.id, account.code, account.name
    FROM account_mappings mapping
    JOIN accounts account ON account.id = mapping.account_id
    WHERE mapping.mapping_key = $1 AND mapping.approved = 1 AND account.active = 1
  `, [mappingKey]);
  if (!account) {
    throw new HttpError(409, `Ledger account mapping "${mappingKey}" is missing, unapproved, or inactive.`, {
      apiCode: 'LEDGER_ACCOUNT_NOT_CONFIGURED',
    });
  }
  return account;
}

async function resolveAccountId(executor, accountIdValue) {
  const accountId = positiveId(accountIdValue, 'accountId');
  const account = await executor.queryOne(`
    SELECT id, code, name
    FROM accounts
    WHERE id = $1 AND active = 1
  `, [accountId]);
  if (!account) {
    throw new HttpError(409, 'Ledger account is missing or inactive.', {
      apiCode: 'LEDGER_ACCOUNT_NOT_CONFIGURED',
    });
  }
  return account;
}

async function normalizeLine(line, index, executor) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) {
    throw new HttpError(400, `Journal line ${index + 1} must be an object.`);
  }
  const debitCents = line.debitCents === undefined ? 0 : nonNegativeInteger(line.debitCents, `lines[${index}].debitCents`);
  const creditCents = line.creditCents === undefined ? 0 : nonNegativeInteger(line.creditCents, `lines[${index}].creditCents`);
  if ((debitCents > 0) === (creditCents > 0)) {
    throw new HttpError(400, `Journal line ${index + 1} must have exactly one positive debit or credit amount.`);
  }
  return {
    account: line.accountId === undefined
      ? await resolveAccount(executor, line.mappingKey)
      : await resolveAccountId(executor, line.accountId),
    debitCents,
    creditCents,
    description: typeof line.description === 'string' ? line.description.trim().slice(0, 500) : '',
  };
}

export async function readJournalEntryNeon(entryId, executor = pgExecutor) {
  const entry = await executor.queryOne(`
    SELECT id, source_type, source_id, source_key, entry_date, description, status,
      total_debit_cents, total_credit_cents, reverses_entry_id, created_by, created_at, posted_at
    FROM journal_entries WHERE id = $1
  `, [entryId]);
  if (!entry) throw new HttpError(404, 'Journal entry was not found.');
  const lines = await executor.query(`
    SELECT line.line_number, line.account_id, account.code AS account_code,
      account.name AS account_name, line.description, line.debit_cents, line.credit_cents
    FROM journal_lines line
    JOIN accounts account ON account.id = line.account_id
    WHERE line.journal_entry_id = $1
    ORDER BY line.line_number
  `, [entry.id]);
  return {
    id: Number(entry.id),
    sourceType: entry.source_type,
    sourceId: entry.source_id,
    sourceKey: entry.source_key,
    entryDate: entry.entry_date,
    description: entry.description,
    status: entry.status,
    reversesEntryId: entry.reverses_entry_id === null ? null : Number(entry.reverses_entry_id),
    totalDebitCents: Number(entry.total_debit_cents),
    totalCreditCents: Number(entry.total_credit_cents),
    createdBy: entry.created_by === null ? null : Number(entry.created_by),
    createdAt: toIsoString(entry.created_at),
    postedAt: toIsoString(entry.posted_at),
    lines: lines.map((line) => ({
      lineNumber: Number(line.line_number),
      accountId: Number(line.account_id),
      accountCode: line.account_code,
      accountName: line.account_name,
      description: line.description,
      debitCents: Number(line.debit_cents),
      creditCents: Number(line.credit_cents),
    })),
  };
}

/** Throw if the YYYY-MM reference period for entryDate is closed. */
export async function assertPeriodOpenNeon(entryDate, executor = pgExecutor) {
  const yearMonth = periodOf(entryDate);
  let row;
  try {
    row = await executor.queryOne('SELECT status FROM accounting_periods WHERE year_month = $1', [yearMonth]) ?? null;
  } catch {
    // Fail closed: a period that cannot be read must block posting rather than
    // silently behave like an open period.
    throw new HttpError(500, `Accounting period ${yearMonth} could not be read; posting is blocked.`, {
      apiCode: 'ACCOUNTING_PERIOD_UNREADABLE',
    });
  }
  if (row && row.status === 'closed') {
    throw new HttpError(409, `Accounting period ${yearMonth} is closed.`, { apiCode: 'ACCOUNTING_PERIOD_CLOSED' });
  }
}

async function findEntryBySourceKey(sourceKey, executor) {
  return executor.queryOne(`
    SELECT id, source_type, source_id, total_debit_cents, total_credit_cents
    FROM journal_entries WHERE source_key = $1
  `, [sourceKey]);
}

async function assertReplayMatches(existing, { sourceType, sourceId, totalDebit, totalCredit }) {
  if (existing.source_type !== sourceType.trim()
      || existing.source_id !== String(sourceId)
      || BigInt(existing.total_debit_cents) !== totalDebit
      || BigInt(existing.total_credit_cents) !== totalCredit) {
    throw new HttpError(409, 'sourceKey was already posted with different journal content.', {
      apiCode: 'JOURNAL_SOURCE_KEY_CONFLICT',
    });
  }
}

export async function postJournalEntryNeon({
  sourceType,
  sourceId,
  sourceKey,
  entryDate = new Date().toISOString().slice(0, 10),
  description = '',
  lines,
  actorId = null,
}, executor = pgExecutor) {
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

  const normalized = [];
  for (let index = 0; index < lines.length; index += 1) {
    normalized.push(await normalizeLine(lines[index], index, executor));
  }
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

  await assertPeriodOpenNeon(date, executor);

  const replay = { sourceType, sourceId, totalDebit, totalCredit };
  const existing = await findEntryBySourceKey(sourceKey, executor);
  if (existing) {
    await assertReplayMatches(existing, replay);
    return { ...await readJournalEntryNeon(existing.id, executor), idempotent: true };
  }

  let entryId;
  try {
    entryId = await withTransaction(executor, async (tx) => {
      const header = await tx.queryOne(`
        INSERT INTO journal_entries
          (source_type, source_id, source_key, entry_date, description, status,
           total_debit_cents, total_credit_cents, created_by, posted_at)
        VALUES ($1, $2, $3, $4, $5, 'posted', $6, $7, $8, NOW())
        RETURNING id
      `, [
        sourceType.trim(),
        String(sourceId),
        sourceKey,
        date,
        typeof description === 'string' ? description.trim().slice(0, 500) : '',
        Number(totalDebit),
        Number(totalCredit),
        actorId,
      ]);
      const id = Number(header.id);
    for (let index = 0; index < normalized.length; index += 1) {
      const line = normalized[index];
      await tx.execute(`
        INSERT INTO journal_lines
          (journal_entry_id, line_number, account_id, description, debit_cents, credit_cents)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, [id, index + 1, line.account.id, line.description, line.debitCents, line.creditCents]);
    }
    // Independent of the caller's arithmetic: the persisted header must equal the
    // persisted lines, inside the same transaction, or the whole post rolls back.
    const persisted = await tx.queryOne(`
      SELECT COUNT(*)::int AS line_count,
        COALESCE(SUM(debit_cents), 0)::text AS debit_sum,
        COALESCE(SUM(credit_cents), 0)::text AS credit_sum
      FROM journal_lines WHERE journal_entry_id = $1
    `, [id]);
    if (Number(persisted.line_count) !== normalized.length
        || BigInt(persisted.debit_sum) !== totalDebit
        || BigInt(persisted.credit_sum) !== totalCredit) {
      throw new HttpError(500, 'Journal entry header does not match its persisted lines.', {
        apiCode: 'JOURNAL_ENTRY_LINE_MISMATCH',
      });
    }
      return id;
    });
  } catch (error) {
    // A concurrent post won the unique source_key race: PostgreSQL aborts the
    // failed transaction, so re-read the winner outside it and return the same
    // idempotent result the sequential path returns.
    if (error.code === '23505') {
      const winner = await findEntryBySourceKey(sourceKey, executor);
      if (winner) {
        await assertReplayMatches(winner, replay);
        return { ...await readJournalEntryNeon(winner.id, executor), idempotent: true };
      }
    }
    throw error;
  }

  return readJournalEntryNeon(entryId, executor);
}

/** AR debit / sales revenue credit for a new sales invoice. */
export async function postSalesInvoiceJournalNeon({
  invoiceId,
  code,
  totalCents,
  taxCents = 0,
  entryDate,
  actorId = null,
  executor = pgExecutor,
} = {}) {
  const netCents = totalCents - taxCents;
  if (!Number.isSafeInteger(taxCents) || taxCents < 0 || taxCents > totalCents) {
    throw new HttpError(400, 'Sales invoice tax must be a non-negative part of the total.');
  }
  const lines = [
    { mappingKey: 'accounts_receivable', debitCents: totalCents, description: `فاتورة مبيعات ${code}` },
    { mappingKey: 'sales_revenue', creditCents: netCents, description: `فاتورة مبيعات ${code}` },
  ];
  if (taxCents > 0) {
    // The VAT liability account is a financial-policy value. Until finance
    // approves the mapping the invoice is refused (and rolled back) rather than
    // silently posting tax as revenue or inventing an account code.
    const mapping = await executor.queryOne(`SELECT m.account_id FROM account_mappings m
      JOIN accounts a ON a.id = m.account_id
      WHERE m.mapping_key = 'tax_payable' AND m.approved = 1 AND a.active = 1`);
    if (!mapping) {
      throw new HttpError(409, 'Sales tax requires an approved tax_payable account mapping before invoices can be issued.', {
        apiCode: 'VAT_MAPPING_NOT_APPROVED',
      });
    }
    lines.push({ mappingKey: 'tax_payable', creditCents: taxCents, description: `ضريبة قيمة مضافة ${code}` });
  }
  return postJournalEntryNeon({
    sourceType: 'sales_invoice',
    sourceId: invoiceId,
    sourceKey: `sales_invoice:${invoiceId}`,
    entryDate,
    description: `فاتورة مبيعات ${code}`,
    actorId,
    lines,
  }, executor);
}

/** Cash debit / AR credit for a new sales receipt; keyed by its treasury entry. */
export async function postSalesReceiptJournalNeon({
  invoiceId,
  code,
  amountCents,
  treasuryEntryId,
  entryDate,
  actorId = null,
  executor = pgExecutor,
} = {}) {
  return postJournalEntryNeon({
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
  }, executor);
}

export async function listAccountingPeriodsNeon(executor = pgExecutor) {
  const rows = await executor.query(`
    SELECT period.*, actor.full_name AS closed_by_name
    FROM accounting_periods period
    LEFT JOIN users actor ON actor.id = period.closed_by
    ORDER BY period.year_month DESC
  `);
  const periods = [];
  for (const row of rows) {
    const recentEvents = await executor.query(`
      SELECT event.id, event.action, event.reason, event.occurred_at, actor_user.full_name AS actor_name
      FROM accounting_period_events event
      LEFT JOIN users actor_user ON actor_user.id = event.actor_id
      WHERE event.year_month = $1
      ORDER BY event.id DESC LIMIT 5
    `, [row.year_month]);
    periods.push({
      ...row,
      closed_at: toIsoString(row.closed_at),
      recent_events: recentEvents.map((event) => ({
        ...event,
        id: Number(event.id),
        occurred_at: toIsoString(event.occurred_at),
      })),
    });
  }
  return periods;
}

export async function listAccountingPeriodEventsNeon(yearMonth, executor = pgExecutor) {
  assertValidYearMonth(yearMonth);
  const rows = await executor.query(`
    SELECT event.id, event.year_month, event.action, event.reason, event.occurred_at,
      actor_user.full_name AS actor_name
    FROM accounting_period_events event
    LEFT JOIN users actor_user ON actor_user.id = event.actor_id
    WHERE event.year_month = $1 ORDER BY event.id
  `, [yearMonth]);
  return rows.map((row) => ({
    ...row,
    id: Number(row.id),
    occurred_at: toIsoString(row.occurred_at),
  }));
}

async function recordPeriodEvent(executor, yearMonth, action, actorId, reason) {
  await executor.execute(`INSERT INTO accounting_period_events (year_month, action, actor_id, reason)
    VALUES ($1, $2, $3, $4)`, [yearMonth, action, actorId, reason ?? null]);
}

async function readPeriod(executor, yearMonth) {
  return executor.queryOne('SELECT * FROM accounting_periods WHERE year_month = $1', [yearMonth]);
}

export async function closeAccountingPeriodNeon(yearMonth, { actorId = null, reason = null } = {}, executor = pgExecutor) {
  assertValidYearMonth(yearMonth);
  return withTransaction(executor, async (tx) => {
    const existing = await tx.queryOne('SELECT status FROM accounting_periods WHERE year_month = $1', [yearMonth]);
    if (existing?.status === 'closed') {
      throw new HttpError(409, `Accounting period ${yearMonth} is already closed.`, { apiCode: 'ACCOUNTING_PERIOD_ALREADY_CLOSED' });
    }
    await tx.execute(`INSERT INTO accounting_periods (year_month, status, closed_at, closed_by, notes)
      VALUES ($1, 'closed', NOW(), $2, $3)
      ON CONFLICT (year_month) DO UPDATE SET status = 'closed', closed_at = NOW(),
        closed_by = excluded.closed_by, notes = COALESCE(excluded.notes, accounting_periods.notes)`,
    [yearMonth, actorId, reason ?? null]);
    await recordPeriodEvent(tx, yearMonth, 'close', actorId, reason ?? null);
    return readPeriod(tx, yearMonth);
  });
}

export async function reopenAccountingPeriodNeon(yearMonth, { actorId = null, reason = null } = {}, executor = pgExecutor) {
  assertValidYearMonth(yearMonth);
  return withTransaction(executor, async (tx) => {
    const existing = await tx.queryOne('SELECT status FROM accounting_periods WHERE year_month = $1', [yearMonth]);
    if (!existing) throw new HttpError(404, `Accounting period ${yearMonth} was not found.`);
    if (existing.status !== 'closed') {
      throw new HttpError(409, `Accounting period ${yearMonth} is already open.`, { apiCode: 'ACCOUNTING_PERIOD_ALREADY_OPEN' });
    }
    // Keep closed_at/closed_by as the last closure; the event log carries the full history.
    await tx.execute("UPDATE accounting_periods SET status = 'open' WHERE year_month = $1", [yearMonth]);
    await recordPeriodEvent(tx, yearMonth, 'reopen', actorId, reason ?? null);
    return readPeriod(tx, yearMonth);
  });
}

/**
 * Reverse a posted journal entry: create a linked balancing entry (debits/credits swapped),
 * mark the original 'reversed', keep the original intact, and reject reversal on a closed period.
 */
export async function reverseJournalEntryNeon(entryId, { actorId = null, entryDate = null, description = '' } = {}, executor = pgExecutor) {
  const id = Number(entryId);
  if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'entryId must be a positive integer.');
  return withTransaction(executor, async (tx) => {
    const original = await tx.queryOne('SELECT * FROM journal_entries WHERE id = $1', [id]);
    if (!original) throw new HttpError(404, 'Journal entry was not found.');
    if (original.status === 'reversed') throw new HttpError(409, 'Journal entry is already reversed.');
    const already = await tx.queryOne('SELECT id FROM journal_entries WHERE reverses_entry_id = $1', [id]);
    if (already) throw new HttpError(409, 'Journal entry already has a reversal.');
    const lines = await tx.query('SELECT * FROM journal_lines WHERE journal_entry_id = $1 ORDER BY line_number', [id]);
    const reversalDate = entryDate ? assertEntryDate(entryDate) : original.entry_date;
    await assertPeriodOpenNeon(reversalDate, tx);
    const sourceKey = `${original.source_key}:reversal`;
    const header = await tx.queryOne(`INSERT INTO journal_entries
      (source_type, source_id, source_key, entry_date, description, status,
       total_debit_cents, total_credit_cents, reverses_entry_id, created_by, posted_at)
      VALUES ($1, $2, $3, $4, $5, 'posted', $6, $7, $8, $9, NOW())
      RETURNING id`,
    [original.source_type, original.source_id, sourceKey, reversalDate,
      (description || `عكس القيد ${id}`).slice(0, 500),
      original.total_credit_cents, original.total_debit_cents, id, actorId]);
    const reversalId = Number(header.id);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      await tx.execute(`INSERT INTO journal_lines
        (journal_entry_id, line_number, account_id, description, debit_cents, credit_cents)
        VALUES ($1, $2, $3, $4, $5, $6)`,
      [reversalId, index + 1, line.account_id, line.description, line.credit_cents, line.debit_cents]);
    }
    await tx.execute("UPDATE journal_entries SET status = 'reversed' WHERE id = $1", [id]);
    return readJournalEntryNeon(reversalId, tx);
  });
}

export async function listJournalEntriesNeon({ limit = 50, offset = 0, month = null } = {}, executor = pgExecutor) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const params = [];
  let where = '';
  if (month) {
    assertValidYearMonth(month);
    where = 'WHERE entry.entry_date LIKE $1';
    params.push(`${month}-%`);
  }
  const limitParameter = `$${params.length + 1}`;
  const offsetParameter = `$${params.length + 2}`;
  const rows = await executor.query(`
    SELECT entry.id, entry.source_type, entry.source_id, entry.source_key, entry.entry_date,
      entry.description, entry.status, entry.total_debit_cents, entry.total_credit_cents,
      entry.reverses_entry_id, entry.created_by, entry.posted_at,
      (SELECT COUNT(*)::int FROM journal_lines line WHERE line.journal_entry_id = entry.id) AS line_count
    FROM journal_entries entry
    ${where}
    ORDER BY entry.id DESC LIMIT ${limitParameter} OFFSET ${offsetParameter}
  `, [...params, safeLimit, safeOffset]);
  return {
    entries: rows.map((row) => ({
      ...row,
      id: Number(row.id),
      total_debit_cents: Number(row.total_debit_cents),
      total_credit_cents: Number(row.total_credit_cents),
      posted_at: toIsoString(row.posted_at),
    })),
    limit: safeLimit,
    offset: safeOffset,
  };
}

/**
 * Read-only integrity report: header totals must equal the sum of persisted
 * lines and be non-zero/equal; each entry may have at most one reversal.
 */
export async function getLedgerReconciliationNeon(executor = pgExecutor) {
  const rows = await executor.query(`
    SELECT entry.id, entry.source_key, entry.status,
      entry.total_debit_cents, entry.total_credit_cents,
      COUNT(line.id)::int AS line_count,
      COALESCE(SUM(line.debit_cents), 0)::text AS line_debit_cents,
      COALESCE(SUM(line.credit_cents), 0)::text AS line_credit_cents,
      (SELECT COUNT(*)::int FROM journal_entries reversal WHERE reversal.reverses_entry_id = entry.id) AS reversal_count
    FROM journal_entries entry
    LEFT JOIN journal_lines line ON line.journal_entry_id = entry.id
    GROUP BY entry.id
    ORDER BY entry.id
  `);
  const problems = [];
  for (const row of rows) {
    const headerDebit = BigInt(row.total_debit_cents);
    const headerCredit = BigInt(row.total_credit_cents);
    if (headerDebit !== headerCredit || headerDebit === 0n) {
      problems.push({ entryId: Number(row.id), code: 'HEADER_UNBALANCED', sourceKey: row.source_key });
    }
    if (Number(row.line_count) < 2
        || BigInt(row.line_debit_cents) !== headerDebit
        || BigInt(row.line_credit_cents) !== headerCredit) {
      problems.push({ entryId: Number(row.id), code: 'LINES_DO_NOT_MATCH_HEADER', sourceKey: row.source_key });
    }
    if (Number(row.reversal_count) > 1) {
      problems.push({ entryId: Number(row.id), code: 'MULTIPLE_REVERSALS', sourceKey: row.source_key });
    }
  }
  const duplicates = await executor.query(`
    SELECT source_key, COUNT(*)::int AS count FROM journal_entries GROUP BY source_key HAVING COUNT(*) > 1
  `);
  return {
    checkedEntries: rows.length,
    problemCount: problems.length,
    problems,
    duplicateSourceKeys: duplicates,
    checkedAt: new Date().toISOString(),
  };
}
