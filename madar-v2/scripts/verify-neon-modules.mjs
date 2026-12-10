#!/usr/bin/env node
/**
 * MADAR V2 — execute Neon service modules against real PostgreSQL (PGlite).
 *
 * Each Neon service accepts an injected query executor, which lets this script
 * run the exact production SQL against an in-memory PostgreSQL database seeded
 * with a minimal fixture. No Neon project or DATABASE_URL is required.
 *
 * Usage (from madar-v2/):
 *   node scripts/verify-neon-modules.mjs
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const schemaPath = join(__dirname, '..', 'server', 'database', 'schema.postgres.sql');

let passed = 0;
function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  passed += 1;
}

async function expectHttpError(promise, status, apiCode, message) {
  try {
    await promise;
  } catch (error) {
    assert(error.status === status, `${message}: expected status ${status}, got ${error.status} (${error.message})`);
    if (apiCode) assert(error.apiCode === apiCode, `${message}: expected apiCode ${apiCode}, got ${error.apiCode}`);
    return error;
  }
  throw new Error(`ASSERTION FAILED: ${message}: expected a ${status} error, none was thrown`);
}

function buildExecutor(database) {
  const bind = (client) => ({
    inTransaction: client !== database,
    async query(sql, params = []) {
      try {
        return (await client.query(sql, params)).rows;
      } catch (error) {
        error.sql = sql;
        throw error;
      }
    },
    async queryOne(sql, params = []) {
      try {
        return (await client.query(sql, params)).rows[0] ?? null;
      } catch (error) {
        error.sql = sql;
        throw error;
      }
    },
    async execute(sql, params = []) {
      try {
        const result = await client.query(sql, params);
        return { rowCount: result.affectedRows ?? result.rows.length, rows: result.rows };
      } catch (error) {
        error.sql = sql;
        throw error;
      }
    },
  });
  return {
    ...bind(database),
    async transaction(callback) {
      return database.transaction(async (tx) => callback(bind(tx)));
    },
  };
}

async function main() {
  // `ensureNeonSchema()` must stay a no-op: this run uses PGlite, not Neon.
  delete process.env.DATABASE_URL;

  const { PGlite } = await import('@electric-sql/pglite');
  const { getOperationsTasksNeon } = await import('../server/modules/operations/neon-tasks.js');
  const treasury = await import('../server/modules/finance/neon-treasury.js');
  const invoices = await import('../server/modules/finance/neon-invoices.js');
  const ledger = await import('../server/modules/finance/neon-ledger.js');
  const operationalLedger = await import('../server/modules/finance/neon-operational-ledger.js');
  const { OPERATIONAL_LEDGER_EVENTS } = await import('../server/modules/finance/operational-ledger.service.js');

  const database = new PGlite();
  const executor = buildExecutor(database);

  try {
    await database.exec(readFileSync(schemaPath, 'utf8'));

    await database.exec(`
      INSERT INTO clients (id, code, name) VALUES (1, 'C-1', 'Client One');

      INSERT INTO users (id, username, password_hash, full_name, role)
      VALUES (900, 'tech', 'hash', 'Technician User', 'rep'),
             (901, 'finance', 'hash', 'Finance User', 'admin');

      INSERT INTO employees (id, name, department, user_id)
      VALUES (50, 'Technician', 'Maintenance', 900);

      INSERT INTO product_quotations (quotation_code, client_id, title, product_type, status, updated_at)
      VALUES ('Q-1', 1, 'Quote One', 'banner_flex', 'pending_approval', '2026-12-01T09:00:00Z'),
             ('Q-2', 1, 'Quote Two', 'banner_flex', 'pending_approval', '2026-12-02T09:00:00Z');

      UPDATE product_quotations SET deleted_at = NOW() WHERE quotation_code = 'Q-2';

      INSERT INTO workshop_orders (id, order_code, client_id, product_name, machine_type, status, updated_at, target_delivery_date)
      VALUES (10, 'W-10', 1, 'Sign', 'cnc_router', 'ready', '2026-12-03T09:00:00Z', '2026-12-20'),
             (11, 'W-11', 1, 'Sign', 'cnc_router', 'in_production', '2026-12-04T09:00:00Z', '2026-12-21');

      INSERT INTO workshop_order_technicians (order_id, employee_id) VALUES (11, 50);

      INSERT INTO maintenance_orders (id, order_code, client_id, status, updated_at)
      VALUES (20, 'M-20', 1, 'review', '2026-12-05T09:00:00Z'),
             (21, 'M-21', 1, 'in_progress', '2026-12-06T09:00:00Z');

      INSERT INTO invoices
        (id, code, kind, status, payment_status, subtotal_cents, total_cents, paid_total_cents, remaining_cents, created_at)
      VALUES (30, 'INV-30', 'sales', 'approved', 'partial', 10000, 10000, 5000, 5000, '2026-12-07T09:00:00Z');

      INSERT INTO payroll_runs (id, month_year, status, finalized_at)
      VALUES (40, '2026-11', 'finalized', '2026-12-08T09:00:00Z');

      INSERT INTO materials (id, code, name, unit)
      VALUES (90, 'MAT-90', 'Material', 'sheet');

      INSERT INTO purchase_requests (id, request_code, material_id, requested_quantity, status)
      VALUES (60, 'PR-60', 90, 2, 'draft');

      INSERT INTO purchase_orders (id, po_code, supplier, status)
      VALUES (70, 'PO-70', 'Supplier', 'draft'),
             (71, 'PO-71', 'Supplier', 'approved');
      INSERT INTO purchase_order_items
        (purchase_order_id, material_id, quantity, unit_cost_cents, line_total_cents, received_quantity)
      VALUES (71, 90, 3, 500, 1500, 2.5);

      INSERT INTO accounts (id, code, name, account_type) VALUES
        (1000, '1010', 'Cash', 'asset'),
        (1100, '1120', 'Accounts receivable', 'asset'),
        (1200, '1130', 'Inventory', 'asset'),
        (2000, '2110', 'Supplier payables', 'liability'),
        (2100, '2130', 'Payroll payable', 'liability'),
        (2200, '2140', 'VAT payable', 'liability'),
        (4000, '4100', 'Sales revenue', 'revenue'),
        (5000, '5100', 'Cost of goods sold', 'expense'),
        (5100, '5110', 'Payroll expense', 'expense'),
        (6000, '1140', 'Employee advances', 'asset'),
        (6100, '5120', 'Payroll deductions', 'expense'),
        (6200, '1150', 'Work in progress', 'asset');

      INSERT INTO account_mappings (mapping_key, account_id, approved) VALUES
        ('treasury_cash', 1000, 1),
        ('accounts_receivable', 1100, 1),
        ('sales_revenue', 4000, 1),
        ('tax_payable', 2200, 1);
    `);

    const eventAccounts = {
      inventory: 1200,
      supplier_payables: 2000,
      treasury_cash: 1000,
      employee_advances: 6000,
      payroll_expense: 5100,
      payroll_payable: 2100,
      payroll_deductions: 6100,
      work_in_progress: 6200,
      cost_of_goods_sold: 5000,
    };
    for (const event of OPERATIONAL_LEDGER_EVENTS) {
      for (const line of event.lines) {
        const accountId = eventAccounts[line.key];
        if (!accountId) throw new Error(`No test account configured for operational ledger line "${line.key}".`);
        await database.query(
          `INSERT INTO ledger_event_account_mappings
             (event_key, line_key, side, account_id, effective_from, approval_source, approved)
           VALUES ($1, $2, $3, $4, '2026-01-01', 'تأسيس الاختبار', 1)`,
          [event.key, line.key, line.side, accountId],
        );
      }
    }

    // ---------------------------------------------------------------- operations

    const admin = await getOperationsTasksNeon({ id: 1, role: 'admin' }, executor.query);
    const sources = admin.map((task) => task.source);
    for (const expected of [
      'quotation',
      'workshop_ready',
      'maintenance_review',
      'invoice_settlement',
      'payroll_disbursement',
      'purchase_request',
      'purchase_order',
      'maintenance_active',
    ]) {
      assert(sources.includes(expected), `admin queue includes ${expected}`);
    }
    assert(sources.filter((source) => source === 'quotation').length === 1, 'soft-deleted quotations are excluded');
    const sorted = admin.map((task) => task.updatedAt);
    assert(
      sorted.every((value, index) => index === 0 || String(sorted[index - 1]) <= String(value)),
      'tasks are ordered oldest-first',
    );
    assert(admin.every((task) => Number.isInteger(task.sourceId)), 'task ids are numeric');

    const financeQueue = await getOperationsTasksNeon({ id: 2, role: 'accountant' }, executor.query);
    assert(
      financeQueue.map((task) => task.source).sort().join(',') === 'invoice_settlement,payroll_disbursement',
      'accountant queue is limited to finance work',
    );

    const sales = await getOperationsTasksNeon({ id: 3, role: 'sales' }, executor.query);
    assert(sales.length === 1 && sales[0].source === 'quotation', 'sales queue only contains quotations');

    const technician = await getOperationsTasksNeon({ id: 900, role: 'technician' }, executor.query);
    assert(
      technician.length === 1
        && technician[0].source === 'technician_workshop'
        && technician[0].sourceId === 11,
      'technician queue resolves assigned workshop orders through employees.user_id',
    );

    const operations = await getOperationsTasksNeon({ id: 4, role: 'operations' }, executor.query);
    assert(
      operations.some((task) => task.source === 'workshop_ready')
        && operations.some((task) => task.source === 'maintenance_active'),
      'operations queue covers workshop delivery and active maintenance',
    );

    // ------------------------------------------------------------- invoices
    const listedInvoices = await invoices.listInvoicesNeon('sales', executor);
    assert(listedInvoices.length === 1 && listedInvoices[0].code === 'INV-30', 'invoice list filters kind and omits deleted rows');
    const loadedInvoice = await invoices.getInvoiceNeon(30, executor);
    assert(loadedInvoice.total_cents === 10000 && Array.isArray(loadedInvoice.items), 'invoice detail includes line collections');
    const purchaseBody = {
      supplier: 'Test supplier',
      items: [{ materialId: 90, quantity: 2, unitCostCents: 1250 }],
      operationId: '123e4567-e89b-42d3-a456-426614174000',
      notes: 'invoice fixture',
    };
    const purchaseInvoice = await invoices.createPurchaseInvoiceNeon(purchaseBody, 901, executor);
    assert(
      purchaseInvoice.kind === 'purchase'
        && purchaseInvoice.total_cents === 2500
        && purchaseInvoice.items.length === 1,
      'purchase invoice creates a snapshot line and total',
    );
    const purchaseReplay = await invoices.createPurchaseInvoiceNeon(purchaseBody, 901, executor);
    assert(purchaseReplay.id === purchaseInvoice.id && purchaseReplay.idempotent === true, 'purchase invoice retry is idempotent');
    await expectHttpError(
      invoices.createPurchaseInvoiceNeon({
        ...purchaseBody,
        items: [{ materialId: 90, quantity: 2, unitCostCents: 1300 }],
      }, 901, executor),
      409,
      'FINANCE_OPERATION_ID_CONFLICT',
      'purchase operation id cannot be reused with different contents',
    );
    const receivedMaterial = await executor.queryOne('SELECT stock, unit_cost_cents FROM materials WHERE id = 90');
    assert(Number(receivedMaterial.stock) === 2 && Number(receivedMaterial.unit_cost_cents) === 1250, 'purchase updates main stock and material cost');
    const purchaseMovements = await executor.queryOne(
      "SELECT COUNT(*)::int AS count FROM inventory_movements WHERE source_type = 'manual' AND source_id = $1",
      [purchaseInvoice.id],
    );
    assert(purchaseMovements.count === 1, 'purchase invoice writes one inventory movement per line');
    const purchaseOperation = await invoices.getPurchaseInvoiceOperationNeon(purchaseBody.operationId, 901, executor);
    assert(purchaseOperation.invoice.id === purchaseInvoice.id, 'purchase operation readback is actor-scoped');
    const matchedPurchase = await invoices.createMatchedPurchaseInvoiceNeon({
      purchaseOrderId: 71,
      goodsReceiptId: null,
      notes: 'matched PO',
    }, 901, executor);
    assert(
      matchedPurchase.purchase_order_id === 71
        && matchedPurchase.items[0].quantity === 2.5
        && matchedPurchase.total_cents === 1250,
      'matched purchase invoice bills received quantity with rounded cents',
    );
    const matchedReplay = await invoices.createMatchedPurchaseInvoiceNeon({ purchaseOrderId: 71 }, 901, executor);
    assert(matchedReplay.id === matchedPurchase.id, 'matched purchase invoice retry returns the existing invoice');

    // ------------------------------------------------------------------ treasury

    assert(await treasury.getCashBalanceCentsNeon(executor) === 0, 'treasury starts empty');
    await treasury.createTreasuryEntryNeon(
      { kind: 'income', category: 'capital', amountCents: 100000, notes: 'opening' },
      901,
      executor,
    );
    await treasury.createTreasuryEntryNeon(
      { kind: 'expense', category: 'rent', amountCents: 25000 },
      901,
      executor,
    );
    assert(await treasury.getCashBalanceCentsNeon(executor) === 75000, 'income adds and expense subtracts');
    await expectHttpError(
      treasury.createTreasuryEntryNeon({ kind: 'expense', category: 'rent', amountCents: 80000 }, 901, executor),
      409,
      null,
      'expense above the cash balance is rejected',
    );
    const treasuryView = await treasury.getTreasuryNeon(executor);
    assert(treasuryView.entries.length === 2, 'treasury lists both entries');
    assert(
      treasuryView.entries.every((entry) => typeof entry.created_at === 'string'),
      'treasury timestamps are serialized',
    );
    const auditCount = await executor.queryOne(
      "SELECT COUNT(*)::int AS count FROM audit_log WHERE entity_type = 'treasury_entry'",
    );
    assert(auditCount.count === 2, 'treasury writes an audit row per entry');
    const employeeExpense = await treasury.createTreasuryEntryNeon(
      { kind: 'expense', category: 'advance', amountCents: 1000, employeeId: 50 },
      901,
      executor,
    );
    assert(Number.isInteger(employeeExpense), 'treasury entry accepts an active employee');

    // --------------------------------------------------------------- journal core

    const manual = await ledger.postJournalEntryNeon({
      sourceType: 'manual',
      sourceId: 1,
      sourceKey: 'manual:1',
      entryDate: '2026-05-10',
      description: 'قيد يدوي',
      actorId: 901,
      lines: [
        { mappingKey: 'treasury_cash', debitCents: 5000, description: 'cash' },
        { mappingKey: 'sales_revenue', creditCents: 5000, description: 'revenue' },
      ],
    }, executor);
    assert(manual.totalDebitCents === 5000 && manual.totalCreditCents === 5000, 'balanced entry totals are stored');
    assert(manual.lines.length === 2 && manual.lines[0].lineNumber === 1, 'journal lines are ordered');
    assert(manual.status === 'posted' && manual.postedAt !== null, 'entry is posted with a timestamp');

    const replay = await ledger.postJournalEntryNeon({
      sourceType: 'manual',
      sourceId: 1,
      sourceKey: 'manual:1',
      entryDate: '2026-05-10',
      description: 'قيد يدوي',
      actorId: 901,
      lines: [
        { mappingKey: 'treasury_cash', debitCents: 5000, description: 'cash' },
        { mappingKey: 'sales_revenue', creditCents: 5000, description: 'revenue' },
      ],
    }, executor);
    assert(replay.id === manual.id && replay.idempotent === true, 'replaying a source key returns the original entry');
    await expectHttpError(
      ledger.postJournalEntryNeon({
        sourceType: 'manual',
        sourceId: 1,
        sourceKey: 'manual:1',
        entryDate: '2026-05-10',
        lines: [
          { mappingKey: 'treasury_cash', debitCents: 6000 },
          { mappingKey: 'sales_revenue', creditCents: 6000 },
        ],
      }, executor),
      409,
      'JOURNAL_SOURCE_KEY_CONFLICT',
      'reusing a source key with different amounts is rejected',
    );
    await expectHttpError(
      ledger.postJournalEntryNeon({
        sourceType: 'manual',
        sourceId: 2,
        sourceKey: 'manual:2',
        entryDate: '2026-05-10',
        lines: [
          { mappingKey: 'treasury_cash', debitCents: 6000 },
          { mappingKey: 'sales_revenue', creditCents: 4000 },
        ],
      }, executor),
      400,
      'JOURNAL_ENTRY_UNBALANCED',
      'unbalanced entries are rejected',
    );
    const entryCount = await executor.queryOne('SELECT COUNT(*)::int AS count FROM journal_entries');
    assert(entryCount.count === 1, 'rejected entries never write a header');

    // -------------------------------------------------------- accounting periods

    await ledger.closeAccountingPeriodNeon('2026-05', { actorId: 901, reason: 'إقفال تجريبي' }, executor);
    await expectHttpError(
      ledger.postJournalEntryNeon({
        sourceType: 'manual',
        sourceId: 3,
        sourceKey: 'manual:3',
        entryDate: '2026-05-11',
        lines: [
          { mappingKey: 'treasury_cash', debitCents: 100 },
          { mappingKey: 'sales_revenue', creditCents: 100 },
        ],
      }, executor),
      409,
      'ACCOUNTING_PERIOD_CLOSED',
      'closed periods reject new postings',
    );
    await ledger.reopenAccountingPeriodNeon('2026-05', { actorId: 901, reason: 'إعادة فتح' }, executor);
    const afterReopen = await ledger.postJournalEntryNeon({
      sourceType: 'manual',
      sourceId: 3,
      sourceKey: 'manual:3',
      entryDate: '2026-05-11',
      lines: [
        { mappingKey: 'treasury_cash', debitCents: 100 },
        { mappingKey: 'sales_revenue', creditCents: 100 },
      ],
    }, executor);
    assert(afterReopen.idempotent === undefined, 'posting works again after the period is reopened');
    const periodEvents = await ledger.listAccountingPeriodEventsNeon('2026-05', executor);
    assert(
      periodEvents.map((event) => event.action).join(',') === 'close,reopen',
      'period events record close and reopen in order',
    );
    const periods = await ledger.listAccountingPeriodsNeon(executor);
    assert(periods.length === 1 && periods[0].status === 'open', 'period listing reflects the reopen');

    // ----------------------------------------------------------------- reversals

    const reversal = await ledger.reverseJournalEntryNeon(
      manual.id,
      { actorId: 901, entryDate: '2026-05-12', description: 'عكس القيد' },
      executor,
    );
    assert(reversal.reversesEntryId === manual.id, 'reversal links back to the original entry');
    assert(
      reversal.lines[0].creditCents === 5000 && reversal.lines[0].debitCents === 0,
      'reversal swaps debits and credits',
    );
    const reversedOriginal = await ledger.readJournalEntryNeon(manual.id, executor);
    assert(reversedOriginal.status === 'reversed', 'original entry is marked reversed but kept');
    await expectHttpError(
      ledger.reverseJournalEntryNeon(manual.id, { actorId: 901, entryDate: '2026-05-13' }, executor),
      409,
      null,
      'an entry can only be reversed once',
    );

    const page = await ledger.listJournalEntriesNeon({ limit: 2, offset: 0, month: '2026-05' }, executor);
    assert(page.entries.length === 2 && page.limit === 2, 'journal listing honours the page limit');
    const filtered = await ledger.listJournalEntriesNeon({ month: '2026-05' }, executor);
    assert(filtered.entries.length === 3, 'month filter returns only matching entries');
    assert(
      filtered.entries.every((entry, index) => index === 0 || filtered.entries[index - 1].id > entry.id),
      'journal listing is newest first',
    );

    const reconciliation = await ledger.getLedgerReconciliationNeon(executor);
    assert(
      reconciliation.checkedEntries === 3 && reconciliation.problemCount === 0,
      'ledger integrity report finds no problems',
    );

    // ------------------------------------------------------- sales invoice posting

    const invoiceEntry = await ledger.postSalesInvoiceJournalNeon({
      invoiceId: 77,
      code: 'INV-77',
      totalCents: 1150,
      taxCents: 150,
      entryDate: '2026-06-01',
      actorId: 901,
      executor,
    });
    assert(invoiceEntry.lines.length === 3, 'taxed invoice posts revenue, tax, and receivable lines');
    assert(
      invoiceEntry.lines.reduce((sum, line) => sum + line.creditCents, 0) === 1150
        && invoiceEntry.lines.reduce((sum, line) => sum + line.debitCents, 0) === 1150,
      'taxed invoice stays balanced',
    );

    // ----------------------------------------------------------- operational ledger

    assert(await operationalLedger.isOperationalLedgerEnabledNeon(executor) === false, 'operational ledger starts disabled');
    assert(
      await operationalLedger.postOperationalLedgerEventNeon({
        eventKey: 'salary_advance', sourceId: 1, entryDate: '2026-06-02', amounts: { amountCents: 2000 },
      }, executor) === null,
      'disabled operational ledger posts nothing',
    );
    await operationalLedger.setOperationalLedgerEnabledNeon(true, 901, executor);
    assert(await operationalLedger.isOperationalLedgerEnabledNeon(executor) === true, 'ledger enables after approval');
    const advanceEntry = await operationalLedger.postOperationalLedgerEventNeon({
      eventKey: 'salary_advance',
      sourceId: 5,
      entryDate: '2026-06-02',
      amounts: { amountCents: 2000 },
      actorId: 901,
    }, executor);
    assert(
      advanceEntry.lines[0].accountId === 6000 && advanceEntry.lines[0].debitCents === 2000,
      'salary advance debits employee advances',
    );
    assert(
      advanceEntry.lines[1].accountId === 1000 && advanceEntry.lines[1].creditCents === 2000,
      'salary advance credits the approved treasury cash mapping',
    );
    const receipt = await invoices.recordSalesReceiptNeon(30, {
      amountCents: 1000,
      operationId: '123e4567-e89b-42d3-a456-426614174001',
      notes: 'partial collection',
    }, 901, executor);
    assert(
      receipt.invoice.paid_total_cents === 6000
        && receipt.invoice.remaining_cents === 4000
        && receipt.invoice.payment_status === 'partial',
      'sales receipt updates paid, remaining, and payment status without invoice-time cash movement',
    );
    const receiptReplay = await invoices.recordSalesReceiptNeon(30, {
      amountCents: 1000,
      operationId: '123e4567-e89b-42d3-a456-426614174001',
      notes: 'partial collection',
    }, 901, executor);
    assert(receiptReplay.idempotent === true, 'sales receipt retry does not move cash twice');
    const settlementReadback = await invoices.getSettlementOperationNeon('123e4567-e89b-42d3-a456-426614174001', 901, executor);
    assert(settlementReadback.invoice.id === 30 && settlementReadback.amountCents === 1000, 'settlement lookup returns actor-owned receipt');
    await expectHttpError(
      invoices.recordSalesReceiptNeon(30, {
        amountCents: 1200,
        operationId: '123e4567-e89b-42d3-a456-426614174001',
        notes: 'conflict',
      }, 901, executor),
      409,
      'FINANCE_OPERATION_ID_CONFLICT',
      'settlement operation id cannot be reused with different contents',
    );
    const paidPurchase = await invoices.recordPurchasePaymentNeon(purchaseInvoice.id, {
      amountCents: 1000,
      operationId: '123e4567-e89b-42d3-a456-426614174002',
    }, 901, executor);
    assert(
      paidPurchase.invoice.paid_total_cents === 1000
        && paidPurchase.invoice.remaining_cents === 1500
        && paidPurchase.treasuryEntry.kind === 'expense',
      'purchase payment records treasury expense and partial balance',
    );

    // ------------------------------------------------------- workshop material cost

    await database.exec(`
      INSERT INTO inventory_movements (material_id, kind, quantity, warehouse, source_type, source_id, unit_cost_cents)
      VALUES (90, 'issue', 2, 'main', 'workshop_order', 10, 1000),
             (90, 'return', 0.5, 'main', 'workshop_order', 10, 1000);
    `);
    const pending = await operationalLedger.listPendingWorkshopMaterialCostNeon(executor);
    assert(
      pending.length === 1 && pending[0].id === 10 && pending[0].materialCostCents === 1500,
      'pending production cost nets returns against issues',
    );
    const release = await operationalLedger.releaseWorkshopMaterialCostNeon(
      10,
      { entryDate: '2026-06-03', actorId: 901 },
      executor,
    );
    assert(release.lines.length === 2, 'material cost release posts a balanced entry');
    assert(
      await operationalLedger.listPendingWorkshopMaterialCostNeon(executor).then((rows) => rows.length) === 0,
      'released orders leave the pending list',
    );
    const secondRelease = await operationalLedger.releaseWorkshopMaterialCostNeon(
      10,
      { entryDate: '2026-06-03', actorId: 901 },
      executor,
    );
    assert(secondRelease.idempotent === true, 'releasing the same cost twice is idempotent');

    // A service called with an open transaction must join it, not commit it.
    const { withTransaction } = await import('../server/database/neon-executor.js');
    let rolledBack = false;
    try {
      await withTransaction(executor, async (tx) => {
        await tx.execute("INSERT INTO settings (key, value) VALUES ('rollback_probe', '1')");
        await operationalLedger.postOperationalLedgerEventNeon({
          eventKey: 'salary_advance',
          sourceId: 99,
          entryDate: '2026-06-04',
          amounts: { amountCents: 300 },
          actorId: 901,
        }, tx);
        throw new Error('forced rollback');
      });
    } catch {
      rolledBack = true;
    }
    assert(rolledBack, 'the forced rollback propagated');
    const probe = await executor.queryOne("SELECT COUNT(*)::int AS count FROM settings WHERE key = 'rollback_probe'");
    assert(probe.count === 0, 'nested writes do not commit before the caller finishes');
    const orphan = await executor.queryOne(
      "SELECT COUNT(*)::int AS count FROM journal_entries WHERE source_key = 'salary_advance:99'",
    );
    assert(orphan.count === 0, 'nested journal postings roll back with the caller');

    // Every operational event must resolve to the seeded chart of accounts.
    const configuration = await operationalLedger.listOperationalLedgerConfigurationNeon(executor);
    assert(
      configuration.mappings.length === OPERATIONAL_LEDGER_EVENTS.reduce((sum, event) => sum + event.lines.length, 0),
      'configuration lists one row per event line',
    );
    assert(configuration.readyToEnable === true, 'all event mappings are approved');

    // ------------------------------------------------------- employees, attendance, staff, payroll

    const employeesMod = await import('../server/modules/employees/neon-employees.js');
    const staffMod = await import('../server/modules/employees/neon-staff.js');

    const emp = await employeesMod.createEmployeeNeon({
      name: 'Ahmed Technician',
      department: 'Maintenance',
      monthlySalaryCents: 260000,
    }, 901, executor);
    assert(emp.id > 0 && emp.monthly_salary_cents === 260000, 'employee created in PostgreSQL');

    const empList = await employeesMod.listEmployeesNeon('Maintenance', executor);
    assert(empList.some((e) => e.id === emp.id), 'employee appears in department list');

    const staffMember = await staffMod.createStaffMemberNeon({
      classification: 'worker',
      name: 'Workshop Worker',
      department: 'Workshop',
      monthlySalaryCents: 180000,
    }, 901, executor);
    assert(staffMember.classification === 'worker' && staffMember.id > 0, 'staff worker created via neon-staff');
    const staffRows = await staffMod.listStaffNeon('workers', executor);
    assert(staffRows.some((s) => s.id === staffMember.id), 'staff list filters workers');

    const attDay = await employeesMod.saveAttendanceNeon({
      date: '2026-07-05',
      records: [{ employeeId: emp.id, status: 'present', overtimeHours: 2, notes: 'on site' }],
    }, 901, executor);
    assert(attDay.employees.some((r) => r.employee_id === emp.id && r.status === 'present'), 'daily attendance saved');
    const monthlyAtt = await employeesMod.getMonthlyAttendanceNeon('2026-07', executor);
    assert(monthlyAtt.records.some((r) => r.employee_id === emp.id && r.overtime_hours === 2), 'monthly attendance reads overtime');

    const tool = await employeesMod.issueEmployeeToolNeon(emp.id, { toolName: 'Drill', serialNumber: 'DR-10' }, 901, executor);
    assert(tool.id > 0 && tool.returned_at === null, 'tool issued to employee');
    const returnedTool = await employeesMod.returnEmployeeToolNeon(tool.id, 901, executor);
    assert(returnedTool.returned_at !== null, 'tool returned');

    const salAdvance = await employeesMod.createEmployeeAdvanceNeon(emp.id, {
      month: '2026-07',
      amountCents: 5000,
      notes: 'mid-month',
    }, 901, executor);
    assert(salAdvance.id > 0 && salAdvance.amount_cents === 5000, 'salary advance created and posted');

    const bonus = await employeesMod.createPayrollAdjustmentNeon(emp.id, {
      month: '2026-07',
      kind: 'bonus',
      amountCents: 2500,
      description: 'performance',
    }, 901, executor);
    assert(bonus.id > 0 && bonus.amount_cents === 2500, 'payroll adjustment created');

    const finalized = await employeesMod.finalizePayrollNeon({ month: '2026-07' }, 901, executor);
    assert(finalized.finalized === true && finalized.lines.length >= 2, 'payroll finalized with lines');

    await treasury.createTreasuryEntryNeon({
      kind: 'income',
      category: 'إيراد',
      amountCents: finalized.totals.net_total_cents + 10000,
      reference: 'Payroll test funding',
    }, 901, executor);

    const disbursed = await employeesMod.disbursePayrollNeon({ month: '2026-07' }, 901, executor);
    assert(disbursed.disbursed === true && disbursed.treasuryEntryId > 0, 'payroll disbursed and advances settled');

    // ------------------------------------------------------- warehouse, targets, workshop, maintenance reads

    const targetsMod = await import('../server/modules/finance/neon-business-targets.js');
    const savedTarget = await targetsMod.recordBusinessTargetsNeon({
      month: '2026-07',
      salesTargetCents: 1000000,
      fixedExpenseBudgetCents: 250000,
    }, 901, executor);
    assert(savedTarget.salesTargetCents === 1000000, 'business target saved and read back');

    const warehouseMod = await import('../server/modules/warehouse/neon-warehouse.js');
    const stockCountMod = await import('../server/modules/warehouse/neon-stock-count.js');
    const cat = await warehouseMod.createMaterialCategoryNeon({
      name: 'Acrylic Sheets',
      itemKind: 'panel',
      stockUnit: 'sheet',
    }, 901, executor);
    assert(cat.id > 0 && cat.name === 'Acrylic Sheets', 'material category created');
    const mat = await warehouseMod.createMaterialNeon({
      code: 'MAT-ACR-3',
      name: 'Clear Acrylic 3mm',
      unit: 'sheet',
      stock: 10,
      minStock: 2,
      unitCostCents: 5000,
    }, 901, executor);
    assert(mat.id > 0 && mat.stock === 10, 'material created in PostgreSQL');
    const mats = await warehouseMod.listMaterialsNeon(executor);
    assert(mats.some((m) => m.id === mat.id), 'material listed with neon-warehouse');

    const sc = await stockCountMod.startStockCountNeon({ notes: 'july count' }, 901, executor);
    assert(sc.id > 0 && sc.lines.main.length >= 1, 'stock count started');

    const workshopMod = await import('../server/modules/workshop/neon-workshop.js');
    const wOrders = await workshopMod.listWorkshopOrdersNeon('in_production', executor);
    assert(Array.isArray(wOrders), 'workshop orders listed');
    const wProf = await workshopMod.getWorkshopProfitabilitySummaryNeon(executor);
    assert(typeof wProf.totalOrders === 'number' && 'percent' in wProf.productionMetrics.onTimeReadiness, 'workshop profitability summary matches OverviewPage shape');

    const maintMod = await import('../server/modules/maintenance/neon-maintenance.js');
    const mOrders = await maintMod.listMaintenanceOrdersNeon('in_progress', executor);
    assert(Array.isArray(mOrders), 'maintenance orders listed');

    const supMod = await import('../server/modules/supervisor/neon-supervisor.js');
    const radar = await supMod.getSupervisorRadarNeon(executor);
    assert(Array.isArray(radar.representatives) && Array.isArray(radar.recentVisits), 'supervisor radar reads reps and visits');
    const qaQueue = await supMod.getPendingVisitReviewsNeon(executor);
    assert(Array.isArray(qaQueue), 'supervisor QA queue listed');
    const locConfs = await supMod.listLocationConfirmationsNeon({ status: 'pending' }, executor);
    assert(Array.isArray(locConfs), 'supervisor location confirmations listed');

    // Batch 4a: Device sessions + Rep routes
    const repUserRow = await executor.queryOne(
      `INSERT INTO users (username, password_hash, role, full_name, active)
       VALUES ('rep_verify', 'hash', 'rep', 'Verify Rep', 1) RETURNING id`,
    );
    const repUserId = Number(repUserRow.id);
    const devMod = await import('../server/modules/auth/neon-device-session.js');
    const enrolled = await devMod.enrollNativeDeviceSessionNeon({
      user: { id: repUserId, username: 'rep_verify', role: 'rep', full_name: 'Verify Rep' },
      deviceId: 'dev-verify-1',
      deviceName: 'Pixel 8',
      appVersion: '2.0.0',
      serverOrigin: 'https://madar.test',
      executor,
    });
    assert(enrolled.deviceSessionId && enrolled.refreshToken && enrolled.token, 'device session enrolled in PostgreSQL');
    const rotated = await devMod.rotateNativeDeviceSessionNeon({
      deviceId: 'dev-verify-1',
      refreshToken: enrolled.refreshToken,
      serverOrigin: 'https://madar.test',
      executor,
    });
    assert(rotated.refreshToken && rotated.refreshToken !== enrolled.refreshToken, 'device session rotated');
    await devMod.revokeDeviceSessionNeon({ deviceSessionId: enrolled.deviceSessionId, userId: repUserId, reason: 'test', executor });

    const repMod = await import('../server/modules/rep/neon-rep.js');
    const faultReasons = await repMod.getRepFaultReasonsNeon(executor);
    assert(Array.isArray(faultReasons), 'rep fault reasons listed');
    const repRoute = await repMod.getRepTodayRouteNeon({ id: repUserId, username: 'rep_verify', full_name: 'Verify Rep' }, executor);
    assert(Array.isArray(repRoute.regions), 'rep today route built');
    const hb = await repMod.recordRepDeviceHeartbeatNeon({ id: repUserId }, { deviceId: 'dev-verify-1', batteryPct: 88 }, executor);
    assert(hb.success === true, 'rep device heartbeat recorded');

    // Batch 4b: Employee & Rep Attendance
    const attMod = await import('../server/modules/employees/neon-attendance.js');
    const empMod = await import('../server/modules/employees/neon-employees.js');
    const attEmp = await empMod.createEmployeeNeon({
      name: 'Attendance Test Tech',
      department: 'Workshop',
      monthlySalaryCents: 600000,
    }, 901, executor);
    const clockedIn = await attMod.clockInForEmployeeNeon(attEmp.id, 901, executor);
    assert(clockedIn.employee_id === attEmp.id && clockedIn.clock_in_time, 'employee clocked in');
    const clockedOut = await attMod.clockOutForEmployeeNeon(attEmp.id, 901, executor, { adminNote: 'end shift' });
    assert(clockedOut.clock_out_time && clockedOut.total_hours >= 0, 'employee clocked out');
    const overdueList = await attMod.getOverdueAttendanceNeon(executor);
    assert(Array.isArray(overdueList), 'overdue attendance listed');
    const pendingOt = await attMod.listPendingOvertimeNeon(executor);
    assert(Array.isArray(pendingOt), 'pending overtime listed');
    const otReqs = await attMod.listOvertimeRequestsNeon('all', executor);
    assert(Array.isArray(otReqs), 'overtime requests listed');
    const cancelledAtt = await attMod.cancelDailyAttendanceNeon(attEmp.id, clockedIn.work_date, 901, executor);
    assert(cancelledAtt.status === 'cancelled', 'daily attendance cancelled');

    // Batch 4c: Warehouse mutations (catalog, grade, reserve, issue, return, offcut, scrap sale)
    const catalogRes = await warehouseMod.createMaterialCatalogNeon({
      name: 'PVC Foam',
      itemKind: 'panel',
      stockUnit: 'sheet',
      hasGrades: true,
      tracksLength: true,
      tracksWidth: true,
      tracksThickness: false,
      tracksColor: false,
      tracksFinish: false,
      dimensionUnit: 'mm',
      variants: [
        { code: 'PVC-G1', gradeLabel: 'Grade A', length: 2440, width: 1220, minStock: 1 },
      ],
    }, 901, executor);
    assert(catalogRes.catalog.id > 0 && catalogRes.variants.length === 1, 'material catalog created');
    const gradeAdded = await warehouseMod.addMaterialGradeNeon(catalogRes.catalog.id, {
      code: 'PVC-G2',
      gradeLabel: 'Grade B',
      length: 2440,
      width: 1220,
      minStock: 1,
    }, 901, executor);
    assert(gradeAdded.id > 0 && gradeAdded.code === 'PVC-G2', 'material grade added');

    const anyClient = await executor.queryOne('SELECT id FROM clients LIMIT 1');
    const woInserted = await executor.queryOne(
      `INSERT INTO workshop_orders (order_code, product_name, machine_type, client_id, status, created_by)
       VALUES ('WO-TEST-4C', 'Test Fabrication', 'cnc_router', $1, 'in_production', 901) RETURNING id`,
      [Number(anyClient.id)],
    );
    const woId = Number(woInserted.id);
    const resMain = await warehouseMod.reserveMaterialNeon({
      workshopOrderId: woId,
      materialId: mat.id,
      warehouse: 'main',
      quantity: 2,
    }, 901, executor);
    assert(resMain.id > 0 && resMain.reservedQuantity === 2, 'main material reserved');
    const relRes = await warehouseMod.releaseReservationNeon(resMain.id, 901, executor);
    assert(relRes.released === true, 'reservation released');

    const issued = await warehouseMod.issueMaterialNeon({
      workshopOrderId: woId,
      sourceWarehouse: 'main',
      materialId: mat.id,
      quantity: 2,
      notes: 'batch 4c issue',
    }, 901, executor);
    assert(issued.success === true && issued.movementId > 0, 'material issued to workshop order');
    const returned = await warehouseMod.returnMaterialNeon({
      workshopOrderId: woId,
      targetWarehouse: 'main',
      materialId: mat.id,
      quantity: 1,
    }, 901, executor);
    assert(returned.movementId > 0, 'material returned from workshop order');

    const scrapOffcut = await warehouseMod.createOffcutNeon({
      name: 'Acrylic Scrap',
      dimensions: '50x40cm',
      quantity: 1,
      unit: 'piece',
      materialId: mat.id,
      isScrap: true,
    }, 901, executor);
    assert(scrapOffcut.id > 0 && scrapOffcut.is_scrap === 1, 'scrap offcut registered');
    const scrapSale = await warehouseMod.sellScrapNeon({
      offcutIds: [scrapOffcut.id],
      totalSaleAmountCents: 15000,
      buyerName: 'Scrap Buyer',
    }, 901, executor);
    assert(scrapSale.treasuryEntry.id > 0 && scrapSale.offcuts[0].status === 'scrapped_sold', 'scrap sold');

    // Batch 5: Maintenance machines, reasons, orders, cards, follow-ups, archive
    const machineCreated = await maintMod.createMachineNeon({
      code: 'MCH-TEST-5',
      name_ar: 'ماكينة اختبار',
      area: 'Cairo-East',
    }, 901, executor);
    assert(machineCreated.id > 0 && machineCreated.code === 'MCH-TEST-5', 'maintenance machine created');
    const dir = await maintMod.listMachinesNeon({ area: 'Cairo-East' }, executor);
    assert(dir.total >= 1 && dir.areas.includes('Cairo-East'), 'machines listed by area');

    const reasonCreated = await maintMod.createMaintenanceReasonNeon({
      name: 'تنظيف شاشة',
      category: 'وقائي',
      actionMeaning: 'تنظيف',
    }, 901, executor);
    assert(reasonCreated.id > 0, 'maintenance reason created');

    const mOrderCreated = await maintMod.createMaintenanceOrderNeon({
      clientId: Number(anyClient.id),
      areas: ['Cairo-East'],
      employeeIds: [],
      repUserIds: [repUserId],
      autoPopulateAreaMachines: true,
      notes: 'Batch 5 order',
    }, 901, executor);
    assert(mOrderCreated.id > 0 && mOrderCreated.cards.length === 1, 'maintenance order created with auto-populated card');
    const firstCard = mOrderCreated.cards[0];
    const updatedCard = await maintMod.updateMaintenanceCardNeon(mOrderCreated.id, firstCard.id, {
      notes: 'Checked OK',
      reasonIds: [reasonCreated.id],
    }, 901, executor);
    assert(updatedCard.notes === 'Checked OK' && updatedCard.reason_ids.includes(reasonCreated.id), 'maintenance card updated');

    const followUpMod = await import('../server/modules/maintenance/neon-follow-ups.js');
    const fuEmp = await empMod.createEmployeeNeon({
      name: 'FollowUp Tech',
      department: 'Maintenance',
    }, 901, executor);
    await executor.execute('UPDATE employees SET user_id = $1 WHERE id = $2', [repUserId, fuEmp.id]);
    const fuCreated = await followUpMod.createMaintenanceCardFollowUpNeon(mOrderCreated.id, firstCard.id, {
      employeeId: fuEmp.id,
      note: 'Re-check cable',
      dueDate: '2026-12-20',
    }, 901, { role: 'admin', executor });
    assert(fuCreated.id > 0 && fuCreated.status === 'open', 'maintenance follow-up created');
    const fuDone = await followUpMod.completeMaintenanceCardFollowUpNeon(mOrderCreated.id, firstCard.id, fuCreated.id, 901, { role: 'admin', executor });
    assert(fuDone.status === 'completed', 'maintenance follow-up completed');

    const inReview = await maintMod.transitionMaintenanceToReviewNeon(mOrderCreated.id, 901, executor);
    assert(inReview.status === 'review', 'maintenance order moved to review');
    const archivedOrder = await maintMod.archiveMaintenanceOrderNeon(mOrderCreated.id, {
      warrantyPeriodMonths: 3,
      actualExpensesCents: 0,
      archiveMonth: '2026-12',
    }, 901, executor);
    assert(archivedOrder.status === 'archived', 'maintenance order archived');

    console.log(`[verify-neon] all ${passed} assertions passed`);
  } finally {
    await database.close();
  }
}

main().catch((error) => {
  console.error('[verify-neon] failed:', error.stack || error.message, '\nSQL:\n' + (error.sql ?? '(none)'));
  process.exitCode = 1;
});
