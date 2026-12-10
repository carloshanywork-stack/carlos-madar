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

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as XLSX from 'xlsx';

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
  const workshop = await import('../server/modules/workshop/neon-workshop.js');
  const procurement = await import('../server/modules/workshop/neon-procurement.js');
  const workshopServiceExpenses = await import('../server/modules/finance/neon-workshop-service-expenses.js');
  const { getWorkshopOrderCostingNeon, getWorkshopOrderTraceNeon } = await import('../server/modules/workshop/neon-costing.js');
  const repTracking = await import('../server/modules/rep/neon-rep.js');
  const repLocation = await import('../server/modules/rep/neon-location.js');
  const repCustody = await import('../server/modules/rep/neon-custody.js');
  const machineCorrections = await import('../server/modules/rep/neon-machine-corrections.js');
  const maintenanceConsumables = await import('../server/modules/maintenance/neon-consumables.js');
  const maintenanceNotes = await import('../server/modules/maintenance/neon-maintenance-notes.js');
  const maintenanceMachineMap = await import('../server/modules/maintenance/neon-machine-map.js');
  const maintenanceMachineRoute = await import('../server/modules/maintenance/neon-machine-route.js');
  const maintenanceAnalysis = await import('../server/modules/maintenance/neon-analysis.js');
  const repSupport = await import('../server/modules/rep/neon-support.js');
    const approvedVisitReport = await import('../server/modules/supervisor/neon-approved-visits.js');
  const releaseRegistry = await import('../server/modules/system/neon-releases.js');
  const releaseArtifacts = await import('../server/modules/system/neon-release-artifacts.js');
  const machineImports = await import('../server/modules/maintenance/neon-machine-import.js');
  const cibSites = await import('../server/modules/maintenance/neon-cib-sites.js');
  const { buildAreaMaintenanceNotesWorkbook } = await import('../server/modules/maintenance/area-notes.js');
  const { buildMaintenanceAnalysisWorkbook } = await import('../server/modules/maintenance/analysis.js');
  const { setOrderArchiveMonthNeon } = await import('../server/modules/archive-period.js');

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
      INSERT INTO employees (id, name, department) VALUES (51, 'Workshop Technician', 'Workshop');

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

    await database.query("INSERT INTO settings (key,value) VALUES ('timezone','Africa/Cairo') ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value");
    const repUser = { id: 900, role: 'rep' };
    const trackNow = Date.now();
    const noAttendancePoint = { clientPointId: 'neon-ping-no-attendance', latitude: 25, longitude: 45,
      accuracy: 8, speed: 0, updatedAt: new Date(trackNow).toISOString() };
    const noAttendancePing = await repTracking.syncRepLocationPingNeon(repUser, { location: noAttendancePoint }, executor);
    assert(!noAttendancePing.onDuty && noAttendancePing.rejectedPoints === 1
      && noAttendancePing.points[0].reason === 'no_duty_session'
      && Number((await executor.queryOne('SELECT COUNT(*) AS count FROM rep_duty_sessions WHERE rep_user_id=900')).count) === 0,
    'Neon location-ping cannot create a duty session or accept GPS without attendance');
    const clockIn = new Date(Date.now() - 60_000).toISOString();
    await database.query("INSERT INTO employee_daily_attendance(employee_id,work_date,status,clock_in_time) VALUES (50,$1,'present',$2)",
      [clockIn.slice(0, 10), clockIn]);
    const healedPing = await repTracking.syncRepLocationPingNeon(repUser, {
      location: { ...noAttendancePoint, clientPointId: 'neon-ping-attendance-heal',
        updatedAt: new Date().toISOString(), latitude: 25.04 },
    }, executor);
    const healedSession = await executor.queryOne('SELECT id,started_at FROM rep_duty_sessions WHERE rep_user_id=900 AND ended_at IS NULL');
    assert(healedPing.onDuty && healedPing.acceptedPoints === 1 && healedSession
      && new Date(healedSession.started_at).toISOString() === clockIn,
    'Neon location-ping restores a missing duty session from current attendance');
    assert(Number((await executor.queryOne("SELECT COUNT(*) AS count FROM audit_log WHERE actor_id=900 AND action='start_duty' AND new_values_json LIKE '%auto_healed%'")).count) === 1,
      'Neon attendance auto-healing records its audit event');
    const healedStop = await repTracking.syncRepTrackingNeon(repUser, { onDuty: false }, executor);
    assert(!healedStop.onDuty && !(await executor.queryOne('SELECT id FROM rep_duty_sessions WHERE rep_user_id=900 AND ended_at IS NULL')),
      'Neon location-ping auto-healed duty remains subject to the normal explicit end transition');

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
    assert(faultReasons.success && Array.isArray(faultReasons.reasons), 'rep fault reasons match the native response envelope');
    const repRoute = await repMod.getRepTodayRouteNeon({ id: repUserId, username: 'rep_verify', full_name: 'Verify Rep' }, executor);
    assert(Array.isArray(repRoute.regions), 'rep today route built');
    const repRouteService = await import('../server/modules/rep/neon-route.js');
    const fieldRep = { id: repUserId, role: 'rep', assignedRegions: ['East'] };
    const machine = await executor.queryOne(`INSERT INTO machines(code,name_ar,area,latitude,longitude,is_location_locked)
      VALUES('REP-PG-MACHINE','اختبار','East',30,31,1) RETURNING id`);
    const repCard = await executor.queryOne('INSERT INTO maintenance_cards(order_id,machine_id) VALUES(21,$1) RETURNING id', [machine.id]);
    await executor.execute('INSERT INTO maintenance_order_reps(order_id,user_id) VALUES(21,$1),(21,900)', [repUserId]);
    const custodyEmployee = await executor.queryOne('SELECT id FROM employees WHERE user_id=900');
    const custodyRep = { id: 900 };
    const custodyMaterial = await executor.queryOne(`INSERT INTO materials(code,name,unit,stock,unit_cost_cents)
      VALUES('REP-PG-CUSTODY','Custody Filter','piece',15,100) RETURNING id`);
    await executor.execute(`INSERT INTO inventory_movements
      (material_id,kind,quantity,warehouse,unit_cost_cents,reference,source_type,source_id,notes,created_by)
      VALUES($1,'issue',5,'main',100,'M-21','maintenance_custody',21,$2,$3)`,
    [custodyMaterial.id, `card:${repCard.id} emp:${custodyEmployee.id}`, custodyRep.id]);
    const initialCustody = await repCustody.getRepMaintenanceCustodyNeon(custodyRep, executor);
    assert(initialCustody.items.length === 1 && initialCustody.items[0].availableQuantity === 5
      && initialCustody.items[0].cardId === Number(repCard.id),
    'rep sees only assigned maintenance consumables with the matching employee and card balance');
    const custodyOperation = { operationId: 'a61dbfd9-2c6e-4dc5-9c80-43af039b2c01', action: 'consume',
      orderId: 21, cardId: Number(repCard.id), materialId: Number(custodyMaterial.id), quantity: 2 };
    const consumedCustody = await repCustody.syncRepMaintenanceCustodyNeon(custodyRep, custodyOperation, executor);
    assert(consumedCustody.remainingQuantity === 3 && consumedCustody.movementId === null,
      'rep custody consumption reduces assigned balance without creating a second warehouse movement');
    assert((await repCustody.syncRepMaintenanceCustodyNeon(custodyRep, custodyOperation, executor)).idempotent,
      'rep custody consume retry returns the saved response without consuming twice');
    await expectHttpError(repCustody.syncRepMaintenanceCustodyNeon(custodyRep,
      { ...custodyOperation, quantity: 1 }, executor), 409, null, 'custody operation UUID rejects a changed payload');
    const returnCustody = { operationId: 'b61dbfd9-2c6e-4dc5-9c80-43af039b2c02', action: 'return',
      orderId: 21, cardId: Number(repCard.id), materialId: Number(custodyMaterial.id), quantity: 1 };
    const returnedCustody = await repCustody.syncRepMaintenanceCustodyNeon(custodyRep, returnCustody, executor);
    assert(returnedCustody.remainingQuantity === 2 && returnedCustody.movementId > 0
      && Number((await executor.queryOne('SELECT stock FROM materials WHERE id=$1', [custodyMaterial.id])).stock) === 16,
    'rep custody return records one stock movement and restores main warehouse stock transactionally');
    assert((await repCustody.syncRepMaintenanceCustodyNeon(custodyRep, returnCustody, executor)).idempotent
      && Number((await executor.queryOne('SELECT stock FROM materials WHERE id=$1', [custodyMaterial.id])).stock) === 16,
    'rep custody return retry does not restore warehouse stock twice');
    await expectHttpError(repCustody.syncRepMaintenanceCustodyNeon(custodyRep,
      { ...returnCustody, operationId: 'c61dbfd9-2c6e-4dc5-9c80-43af039b2c03', quantity: 3 }, executor),
    409, null, 'rep cannot return more than remaining issued custody');
    const maintenanceMaterial = await executor.queryOne(`INSERT INTO materials(code,name,unit,stock,unit_cost_cents)
      VALUES('MAINT-PG-CONSUMABLE','Maintenance Consumable','piece',10,250) RETURNING id`);
    const issuedConsumable = await maintenanceConsumables.issueMaintenanceConsumableNeon(21,
      { materialId: Number(maintenanceMaterial.id), employeeId: 50, cardId: Number(repCard.id), quantity: 3,
        notes: 'Field kit' }, 901, executor);
    assert(issuedConsumable.movementId > 0 && Number((await executor.queryOne('SELECT stock FROM materials WHERE id=$1',
      [maintenanceMaterial.id])).stock) === 7,
    'maintenance consumable issue updates main stock and records the custody movement');
    const returnedConsumable = await maintenanceConsumables.returnMaintenanceConsumableNeon(21,
      { materialId: Number(maintenanceMaterial.id), employeeId: 50, cardId: Number(repCard.id), quantity: 1 }, 901, executor);
    assert(returnedConsumable.remainingAfter === 2 && Number((await executor.queryOne('SELECT stock FROM materials WHERE id=$1',
      [maintenanceMaterial.id])).stock) === 8,
    'maintenance consumable return is bounded by issued minus consumed and restores stock once');
    await expectHttpError(maintenanceConsumables.returnMaintenanceConsumableNeon(21,
      { materialId: Number(maintenanceMaterial.id), employeeId: 50, cardId: Number(repCard.id), quantity: 3 }, 901, executor),
    409, null, 'maintenance consumable return rejects quantities above unreturned balance');
    await executor.execute(`INSERT INTO treasury_entries(kind,category,amount_cents,created_by)
      VALUES('income','PGlite custody float',1000,901)`);
    const cashAdvance = await maintenanceConsumables.disburseMaintenanceCustodyNeon(21,
      { amountCents: 500, notes: 'Field advance' }, 901, executor);
    assert(Number(cashAdvance.petty_cash_disbursed_cents) === 500
      && Number((await executor.queryOne(`SELECT COUNT(*) AS count FROM treasury_entries
        WHERE kind='expense' AND category='عهدة نقدية صيانة' AND maintenance_order_id=21`)).count) === 1,
    'maintenance petty-cash advance debits treasury and updates its order in one transaction');
    const cashAfterAdvance = await treasury.getCashBalanceCentsNeon(executor);
    const overCashAmount = Math.max(1, cashAfterAdvance + 1);
    await expectHttpError(maintenanceConsumables.disburseMaintenanceCustodyNeon(21,
      { amountCents: overCashAmount }, 901, executor), 409, null, 'maintenance petty-cash advance cannot exceed the remaining treasury balance');
    await expectHttpError(maintenanceConsumables.disburseMaintenanceCustodyNeon(20,
      { amountCents: 1 }, 901, executor), 409, null, 'maintenance cash custody is limited to in-progress orders');
    const cardNote = await maintenanceNotes.recordMachineNoteNeon({ machineId: Number(machine.id),
      note: 'PGlite latest-card note', actorId: 901 }, executor);
    assert(cardNote.cardId === Number(repCard.id) && cardNote.historyId > 0
      && (await executor.queryOne('SELECT notes FROM maintenance_cards WHERE id=$1', [repCard.id])).notes === 'PGlite latest-card note',
    'maintenance note update writes the latest card, history, and audit path');
    const noteHistory = await maintenanceNotes.getMachineNotesHistoryNeon(machine.id, executor);
    assert(noteHistory.length === 1 && noteHistory[0].note === 'PGlite latest-card note'
      && noteHistory[0].order_code === 'M-21' && Boolean(noteHistory[0].formatted_date),
    'machine note history projects author, order, and Cairo display date');
    const areaNoteGroups = await maintenanceNotes.getAreaMaintenanceNotesNeon({ area: 'East', machineId: Number(machine.id),
      historyMode: 'all' }, executor);
    assert(areaNoteGroups.length === 1 && areaNoteGroups[0].machines[0].notes.includes('PGlite latest-card note')
      && areaNoteGroups[0].machines[0].history_count === 1,
    'area notes reads the latest card note and its complete history');
    await executor.execute("INSERT INTO cib_public_sites(external_id,source,site_type,name_ar,governorate,latitude,longitude) VALUES('VERIFY-SITE','cib_official','atm','اختبار موقع عام','East',30.01,31.01)");
    const publicSite = await executor.queryOne("SELECT id FROM cib_public_sites WHERE external_id='VERIFY-SITE'");
    await executor.execute('INSERT INTO cib_site_machine_links(site_id,machine_id,match_method) VALUES($1,$2,\'manual\')',
      [publicSite.id, machine.id]);
    await executor.execute('UPDATE maintenance_cards SET before_photos_json=$1 WHERE id=$2',
      [JSON.stringify(['Areas/East/2026/12/REP-PG-MACHINE/front.jpg']), repCard.id]);
    const machineMap = await maintenanceMachineMap.getMachineMapNeon({ area: 'East', locationStatus: 'located' }, executor);
    assert(machineMap.machines.some((item) => item.id === Number(machine.id) && item.is_location_locked)
      && machineMap.publicSites.some((site) => site.id === Number(publicSite.id)
        && site.linkedMachines.some((item) => item.machineId === Number(machine.id) && item.distanceMeters > 0))
      && machineMap.counts.located >= 1 && machineMap.governorateCoverage.some((item) => item.governorate === 'East'),
    'maintenance Neon map filters located machines and projects public-site links and coverage');
    const cibWorkbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(cibWorkbook, XLSX.utils.json_to_sheet([{
      name_ar: 'موقع مستورد للتحقق', external_id: 'VERIFY-IMPORTED', machine_code: 'REP-PG-MACHINE',
      site_type: 'atm', governorate: 'East', latitude: 30.02, longitude: 31.02,
    }]), 'Sites');
    const cibFile = XLSX.write(cibWorkbook, { bookType: 'xlsx', type: 'buffer' });
    const cibPreview = await cibSites.previewCibSitesImportNeon(cibFile, { source: 'verify' }, executor);
    assert(cibPreview.totalRows === 1 && cibPreview.confirmedCount === 1
      && cibPreview.preview[0].autoLinkedMachine.id === Number(machine.id),
    'CIB import preview matches machine codes and reports coordinate distance from Neon');
    const cibImport = await cibSites.commitCibSitesImportNeon(cibPreview.preview, { source: 'verify', actorId: 901 }, executor);
    const cibReplay = await cibSites.commitCibSitesImportNeon(cibPreview.preview, { source: 'verify', actorId: 901 }, executor);
    assert(cibImport.importedCount === 1 && cibImport.linkedCount === 1 && cibReplay.importedCount === 1
      && Number((await executor.queryOne("SELECT COUNT(*) AS count FROM cib_public_sites WHERE external_id='VERIFY-IMPORTED'")).count) === 1,
    'CIB site import upserts stable IDs, links the confirmed machine, and replays without duplicates');
    const linkedCibSite = await executor.queryOne("SELECT id FROM cib_public_sites WHERE external_id='VERIFY-SITE'");
    const cibLink = await cibSites.linkCibSiteToMachineNeon(linkedCibSite.id, machine.id, 'suggested_accepted', 901, executor);
    assert(cibLink.ok && (await executor.queryOne('SELECT match_method FROM cib_site_machine_links WHERE site_id=$1 AND machine_id=$2',
      [linkedCibSite.id, machine.id])).match_method === 'suggested_accepted',
    'CIB manual link review updates the match method and returns the established response');
    const latestPhotos = await maintenanceMachineMap.getMachineLatestPhotosNeon(machine.id, executor);
    assert(latestPhotos.hasPhotos && latestPhotos.beforePhotoUrls[0].endsWith('/front.jpg')
      && latestPhotos.beforeThumbnailUrls[0].endsWith('/front.jpg/thumbnail'),
    'maintenance Neon latest-photo lookup preserves the office photo route contract');
    await executor.execute("UPDATE maintenance_cards SET before_photos_json='[]' WHERE id=$1", [repCard.id]);
    const areaNoteWorkbook = await buildAreaMaintenanceNotesWorkbook({ machineId: machine.id, historyMode: 'all' }, undefined, {
      groups: areaNoteGroups,
      getMachineNotesHistory: (id) => maintenanceNotes.getMachineNotesHistoryNeon(id, executor),
    });
    assert(Buffer.isBuffer(areaNoteWorkbook) && areaNoteWorkbook.byteLength > 0,
      'area maintenance notes workbook exports Neon groups and Neon note history');
    const clearedCardNote = await maintenanceNotes.clearMachineMaintenanceNotesNeon(machine.id, 901, executor);
    assert(clearedCardNote.clearedCount === 1
      && (await executor.queryOne('SELECT notes FROM maintenance_cards WHERE id=$1', [repCard.id])).notes === '',
    'clearing maintenance notes resets card and machine fallback notes transactionally');
    const standaloneNoteMachine = await executor.queryOne(`INSERT INTO machines(code,name_ar,area)
      VALUES('REP-PG-NOTE-STANDALONE','ماكينة بدون بطاقة','East') RETURNING id`);
    const standaloneNote = await maintenanceNotes.recordMachineNoteNeon({ machineId: Number(standaloneNoteMachine.id),
      note: 'PGlite machine-level note', actorId: 901 }, executor);
    assert(standaloneNote.cardId === null
      && (await executor.queryOne('SELECT maintenance_note FROM machines WHERE id=$1', [standaloneNoteMachine.id])).maintenance_note
        === 'PGlite machine-level note',
    'machines without a maintenance card retain the machine-level note fallback');
    assert((await maintenanceNotes.getAreaMaintenanceNotesNeon({ area: 'East', onlyNotes: true }, executor))
      .flatMap((group) => group.machines).some((item) => item.id === Number(standaloneNoteMachine.id)),
    'area note filters include machines that only have a machine-level note');
    await expectHttpError(maintenanceNotes.getMachineNotesHistoryNeon(999999, executor), 404, null,
      'machine note history rejects a missing machine');
    await executor.execute("INSERT INTO maintenance_orders(id,order_code,client_id,status,updated_at) VALUES(22,'M-22',1,'in_progress',CURRENT_TIMESTAMP)");
    const pendingLocationMachine = await executor.queryOne(`INSERT INTO machines(code,name_ar,area)
      VALUES('REP-PG-LOCATION-APPROVE','موقع جديد','West') RETURNING id`);
    const pendingLocationCard = await executor.queryOne('INSERT INTO maintenance_cards(order_id,machine_id) VALUES(22,$1) RETURNING id',
      [pendingLocationMachine.id]);
    const proposedLocation = { latitude: 25.5, longitude: 45.6, accuracy: 10, updatedAt: new Date().toISOString() };
    const locationConfirmation = await executor.queryOne(`INSERT INTO machine_correction_requests
      (action_uuid,payload_sha256,rep_user_id,machine_id,card_id,reported_code,reported_name,location_json,captured_at,request_type)
      VALUES('21dbfd91-f09e-4e21-b1bf-068d2cd70197',repeat('b',64),$1,$2,$3,'REP-PG-LOCATION-APPROVE','موقع جديد',$4,$5,'location_confirmation')
      RETURNING id`, [repUserId, pendingLocationMachine.id, pendingLocationCard.id, JSON.stringify(proposedLocation), proposedLocation.updatedAt]);
    const pendingConfirmations = await supMod.listLocationConfirmationsNeon({ status: 'pending' }, executor);
    assert(pendingConfirmations.some((item) => item.id === Number(locationConfirmation.id)
      && item.proposedLocation.latitude === proposedLocation.latitude && item.approvedLocation === null),
    'supervisor lists pending first-location confirmations from the same Neon table as SQLite');
    const approvedLocation = await supMod.reviewRepMachineLocationCorrectionNeon(locationConfirmation.id,
      { note: 'Verified on map' }, 901, 'approved', executor);
    assert(approvedLocation.status === 'approved' && approvedLocation.locationConfirmation.approvedLocation.latitude === proposedLocation.latitude
      && (await executor.queryOne('SELECT is_location_locked FROM machines WHERE id=$1', [pendingLocationMachine.id])).is_location_locked === 1,
    'supervisor approval locks the proposed machine location and returns the updated confirmation');
    assert((await supMod.reviewRepMachineLocationCorrectionNeon(locationConfirmation.id,
      { note: 'Verified on map' }, 901, 'approved', executor)).idempotent,
    'reviewing the same location confirmation decision is idempotent');
    assert(Number((await executor.queryOne("SELECT COUNT(*) AS count FROM operations_events WHERE event_type='rep.machine.location-reviewed'")).count) === 1
      && Number((await executor.queryOne("SELECT COUNT(*) AS count FROM audit_log WHERE action='machine_location_confirmation_approved'")).count) === 1,
    'location approval writes exactly one durable review event and audit record');
    const pendingRejectMachine = await executor.queryOne(`INSERT INTO machines(code,name_ar,area)
      VALUES('REP-PG-LOCATION-REJECT','موقع مرفوض','West') RETURNING id`);
    const pendingRejectCard = await executor.queryOne('INSERT INTO maintenance_cards(order_id,machine_id) VALUES(22,$1) RETURNING id',
      [pendingRejectMachine.id]);
    const rejectedConfirmation = await executor.queryOne(`INSERT INTO machine_correction_requests
      (action_uuid,payload_sha256,rep_user_id,machine_id,card_id,reported_code,reported_name,location_json,captured_at,request_type)
      VALUES('31dbfd91-f09e-4e21-b1bf-068d2cd70197',repeat('c',64),$1,$2,$3,'REP-PG-LOCATION-REJECT','موقع مرفوض',$4,$5,'location_confirmation')
      RETURNING id`, [repUserId, pendingRejectMachine.id, pendingRejectCard.id, JSON.stringify(proposedLocation), proposedLocation.updatedAt]);
    const rejectedLocation = await supMod.reviewRepMachineLocationCorrectionNeon(rejectedConfirmation.id,
      { note: 'Coordinates need another capture' }, 901, 'rejected', executor);
    assert(rejectedLocation.status === 'rejected' && (await executor.queryOne('SELECT is_location_locked FROM machines WHERE id=$1',
      [pendingRejectMachine.id])).is_location_locked === 0,
    'supervisor rejection leaves the machine position unlocked');

    const locationRepRow = await executor.queryOne(`INSERT INTO users(username,password_hash,role,full_name,active)
      VALUES('location_rep_verify','hash','rep','Location Verify Rep',1) RETURNING id`);
    const locationRep = { id: Number(locationRepRow.id), role: 'rep', assignedRegions: ['East'] };
    const selfMachine = await executor.queryOne("INSERT INTO machines(code,name_ar,area) VALUES('REP-PG-SELF-LOCATION','تأكيد موقع','East') RETURNING id");
    const selfCard = await executor.queryOne('INSERT INTO maintenance_cards(order_id,machine_id) VALUES(22,$1) RETURNING id', [selfMachine.id]);
    await executor.execute('INSERT INTO maintenance_order_reps(order_id,user_id) VALUES(22,$1)', [locationRep.id]);
    const selfConfirmationInput = { actionUuid: '41dbfd91-f09e-4e21-b1bf-068d2cd70197', cardId: Number(selfCard.id),
      location: { latitude: 30.5, longitude: 45.6, accuracy: 8, updatedAt: new Date().toISOString() } };
    const selfConfirmation = await repLocation.confirmRepMachineLocationNeon(locationRep, selfMachine.id, selfConfirmationInput, executor);
    assert(selfConfirmation.status === 'approved' && selfConfirmation.machine.is_location_locked === 1
      && selfConfirmation.locationConfirmation.proposedLocation.latitude === 30.5,
    'rep confirms a fresh, accurate first machine location directly in Neon');
    assert((await repLocation.confirmRepMachineLocationNeon(locationRep, selfMachine.id, selfConfirmationInput, executor)).idempotent,
      'first-location confirmation retries are idempotent by action UUID and normalized payload');

    const staleMachine = await executor.queryOne("INSERT INTO machines(code,name_ar,area) VALUES('REP-PG-STALE-LOCATION','موقع مؤجل','East') RETURNING id");
    const staleCard = await executor.queryOne('INSERT INTO maintenance_cards(order_id,machine_id) VALUES(22,$1) RETURNING id', [staleMachine.id]);
    const staleLocationInput = { actionUuid: '51dbfd91-f09e-4e21-b1bf-068d2cd70197', cardId: Number(staleCard.id),
      allowPendingReview: true, location: { latitude: 30.6, longitude: 45.7, accuracy: 8,
        updatedAt: new Date(Date.now() - 24 * 60 * 60_000).toISOString() } };
    const staleConfirmation = await repLocation.confirmRepMachineLocationNeon(locationRep, staleMachine.id, staleLocationInput, executor);
    assert(staleConfirmation.status === 'pending' && (await executor.queryOne('SELECT is_location_locked FROM machines WHERE id=$1',
      [staleMachine.id])).is_location_locked === 0,
    'offline first-location evidence stays pending for supervisor review');
    const staleDecision = await supMod.reviewRepMachineLocationCorrectionNeon(staleConfirmation.correctionId,
      { note: 'Need a current capture' }, 901, 'rejected', executor);
    assert(staleDecision.status === 'rejected', 'supervisor can reject an offline first-location proposal');

    const sharpRuntime = (await import('sharp')).default;
    const locationEvidenceBytes = await sharpRuntime({ create: { width: 16, height: 16, channels: 3, background: '#336699' } }).jpeg().toBuffer();
    const evidenceBlobs = new Map();
    const locationEvidenceStorage = {
      async put(path, bytes) { evidenceBlobs.set(path, Buffer.from(bytes)); },
      async get(path) { if (!evidenceBlobs.has(path)) throw new Error('missing test evidence'); return evidenceBlobs.get(path); },
      async remove(path) { evidenceBlobs.delete(path); },
    };
    const changePayload = { actionUuid: '61dbfd91-f09e-4e21-b1bf-068d2cd70197', cardId: Number(selfCard.id),
      note: 'GPS correction', location: { latitude: 30.5001, longitude: 45.6001, accuracy: 8, updatedAt: new Date().toISOString() } };
    const locationChange = await repLocation.submitRepMachineLocationChangeNeon(locationRep, selfMachine.id,
      changePayload, { buffer: locationEvidenceBytes }, executor, locationEvidenceStorage);
    assert(locationChange.status === 'pending' && !locationChange.idempotent && evidenceBlobs.size === 1,
      'rep location-change submissions write their evidence through the injected cloud-storage adapter');
    assert((await repLocation.submitRepMachineLocationChangeNeon(locationRep, selfMachine.id,
      changePayload, { buffer: locationEvidenceBytes }, executor, locationEvidenceStorage)).idempotent,
    'location-change retries preserve their original request and uploaded evidence');
    const listedLocationChanges = await repLocation.listRepMachineLocationChangeRequestsNeon({ repId: locationRep.id }, executor);
    assert(listedLocationChanges.length === 1 && listedLocationChanges[0].hasEvidence
      && listedLocationChanges[0].oldLocation.latitude === 30.5 && listedLocationChanges[0].visitPhotos.length === 0,
    'representative location-change history matches the existing UI projection');
    const ownerEvidence = await repLocation.getRepMachineLocationChangeEvidenceNeon(locationChange.requestId,
      locationRep.id, executor, locationEvidenceStorage);
    assert(ownerEvidence.contentType === 'image/jpeg' && Buffer.compare(ownerEvidence.bytes, [...evidenceBlobs.values()][0]) === 0,
      'location evidence can be read back only through its saved Neon path');
    await expectHttpError(repLocation.getRepMachineLocationChangeEvidenceNeon(locationChange.requestId, 900,
      executor, locationEvidenceStorage), 404, null, 'another representative cannot read location evidence');
    const reviewedLocationChange = await repLocation.reviewRepMachineLocationChangeNeon(locationChange.requestId,
      { note: 'Approved new coordinates' }, 901, 'approved', executor);
    assert(reviewedLocationChange.status === 'approved' && Number((await executor.queryOne('SELECT latitude FROM machines WHERE id=$1',
      [selfMachine.id])).latitude) === 30.5001,
    'admin approval applies a proposed machine location transactionally');
    assert((await repLocation.reviewRepMachineLocationChangeNeon(locationChange.requestId,
      { note: 'Approved new coordinates' }, 901, 'approved', executor)).idempotent,
    'an identical machine-location review is idempotent');
    const identityCorrectionInput = { actionUuid: '71dbfd91-f09e-4e21-b1bf-068d2cd70197',
      cardId: Number(staleCard.id), reportedCode: 'REP-PG-CORRECTED-LOCATION', reportedName: 'اسم الماكينة الصحيح',
      note: 'Wrong label on the cabinet', location: { latitude: 30.6, longitude: 45.7, accuracy: 8, updatedAt: new Date().toISOString() } };
    const identityCorrection = await machineCorrections.submitRepMachineCorrectionNeon(locationRep, staleMachine.id,
      identityCorrectionInput, { buffer: locationEvidenceBytes }, executor);
    assert(identityCorrection.status === 'pending' && !identityCorrection.idempotent && !identityCorrection.codeConflict,
      'rep can submit an assigned wrong-machine identity report with evidence');
    assert((await machineCorrections.submitRepMachineCorrectionNeon(locationRep, staleMachine.id,
      identityCorrectionInput, { buffer: locationEvidenceBytes }, executor)).idempotent,
    'wrong-machine identity reports are idempotent by UUID and evidence payload');
    const identityEvidence = await machineCorrections.getMachineCorrectionEvidenceNeon(identityCorrection.correctionId, executor);
    assert(identityEvidence.contentType === 'image/jpeg' && Buffer.compare(identityEvidence.data, locationEvidenceBytes) === 0,
      'identity correction evidence survives a Neon BYTEA round trip');
    const identityQueue = await machineCorrections.listMachineCorrectionRequestsNeon({ status: 'pending' }, executor);
    assert(identityQueue.some((request) => request.id === identityCorrection.correctionId
      && request.machine_id === Number(staleMachine.id) && request.has_evidence
      && request.location.latitude === 30.6),
    'admin machine-correction queue returns the existing SQLite UI projection');
    const uniqueCodeCandidates = await machineCorrections.getMachineCorrectionCodeCandidatesNeon(
      identityCorrection.correctionId, 'REP-PG-CORRECTED-LOCATION', executor);
    assert(!uniqueCodeCandidates.hasConflict && uniqueCodeCandidates.candidates.length === 1
      && uniqueCodeCandidates.candidates[0].id === Number(staleMachine.id)
      && !uniqueCodeCandidates.candidates[0].matches_code,
    'admin code-candidate check distinguishes the reporting machine from a machine already using the requested code');
    const identityDecision = await machineCorrections.resolveMachineCorrectionNeon(identityCorrection.correctionId,
      { action: 'approved', note: 'Verified from field photo' }, 901, executor);
    assert(identityDecision.status === 'approved' && identityDecision.renamed
      && (await executor.queryOne('SELECT code,name_ar FROM machines WHERE id=$1', [staleMachine.id])).code === 'REP-PG-CORRECTED-LOCATION',
    'admin approval applies a unique machine code/name correction transactionally');
    await expectHttpError(machineCorrections.resolveMachineCorrectionNeon(identityCorrection.correctionId,
      { action: 'approved' }, 901, executor), 409, null, 'reviewing an already resolved identity correction is rejected');
    const duplicateCodeInput = { ...identityCorrectionInput, actionUuid: '81dbfd91-f09e-4e21-b1bf-068d2cd70197',
      reportedCode: 'REP-PG-SELF-LOCATION', reportedName: 'اسم مكرر' };
    const duplicateIdentityCorrection = await machineCorrections.submitRepMachineCorrectionNeon(locationRep,
      staleMachine.id, duplicateCodeInput, null, executor);
    assert(duplicateIdentityCorrection.codeConflict, 'rep submission flags a code already assigned to another machine');
    const duplicateCandidates = await machineCorrections.getMachineCorrectionCodeCandidatesNeon(
      duplicateIdentityCorrection.correctionId, duplicateCodeInput.reportedCode, executor);
    assert(duplicateCandidates.hasConflict && duplicateCandidates.candidates.some((candidate) => candidate.id === Number(selfMachine.id)),
      'admin candidate lookup identifies the existing duplicate machine without merging records');
    const duplicateDecision = await machineCorrections.resolveMachineCorrectionNeon(duplicateIdentityCorrection.correctionId,
      { action: 'approved', resolvedMachineId: Number(selfMachine.id), note: 'Linked to the existing machine' }, 901, executor);
    assert(duplicateDecision.status === 'approved' && duplicateDecision.resolvedMachineId === Number(selfMachine.id)
      && duplicateDecision.merged === false
      && (await executor.queryOne('SELECT code FROM machines WHERE id=$1', [staleMachine.id])).code === 'REP-PG-CORRECTED-LOCATION',
    'duplicate identity approval links the report to the selected active record without merging or renaming either machine');
    const initialRoute = await repMod.getRepTodayRouteNeon(fieldRep, executor);
    assert(initialRoute.summary.totalMachines === 1 && initialRoute.regions[0].machines[0].canVisit
      && initialRoute.regions[0].machines[0].approvedLocation.latitude === 30, 'route exposes visit permission and approved location');
    const limitedRoute = await repMod.getRepTodayRouteNeon({ ...fieldRep, assignedRegions: ['North'] }, executor);
    assert(limitedRoute.summary.totalMachines === 0, 'route respects assigned regions');
    const visitUuid = '11dbfd91-f09e-4e21-b1bf-068d2cd70197';
    const gps = { latitude: 30, longitude: 31, accuracy: 10, updatedAt: new Date().toISOString() };
    await expectHttpError(repRouteService.claimRepMachineWorkNeon(fieldRep, repCard.id,
      { visitUuid, location: { ...gps, isMock: true } }, executor), 400, null, 'work rejects a mocked position');
    await expectHttpError(repRouteService.claimRepMachineWorkNeon(fieldRep, repCard.id,
      { visitUuid, location: { ...gps, longitude: 32 } }, executor), 403, null, 'work respects the approved geofence');
    const claim = await repRouteService.claimRepMachineWorkNeon(fieldRep, repCard.id, { visitUuid, location: gps }, executor);
    assert(claim.status === 'in_progress' && !claim.idempotent && claim.recipientUserIds.includes(900), 'work claim is saved and names assigned recipients');
    assert((await repRouteService.claimRepMachineWorkNeon(fieldRep, repCard.id, { visitUuid, location: gps }, executor)).idempotent,
      'work claim can be retried');
    const otherRep = { id: 900, role: 'rep' };
    assert((await repMod.getRepTodayRouteNeon(otherRep, executor)).summary.totalMachines === 0, 'an active claim hides the card from another rep');
    assert(!(await repRouteService.releaseRepMachineWorkNeon(otherRep, repCard.id, { visitUuid }, executor)).released,
      'a second rep cannot release the claim');
    assert((await repRouteService.releaseRepMachineWorkNeon(fieldRep, repCard.id, { visitUuid }, executor)).released,
      'the owner can release the claim');
    const workEvents = await executor.query(`SELECT event_type FROM operations_events
      WHERE event_type IN ('rep.machine.work-started','rep.machine.work-ended')
        AND (payload_json::jsonb ->> 'cardId')::bigint = $1 ORDER BY event_id`, [repCard.id]);
    assert(workEvents.map((row) => row.event_type).join(',') === 'rep.machine.work-started,rep.machine.work-ended',
      'claim and release each publish a durable event, with no duplicate for a retry');
    const repVisit = await executor.queryOne(`INSERT INTO rep_visits(visit_uuid,rep_user_id,order_id,card_id,machine_id,
      order_code,machine_code,region_name,payload_sha256,status,captured_at,staging_path,final_path)
      VALUES($1,$2,21,$3,$4,'M-21','REP-PG-MACHINE','East',repeat('a',64),'completed',CURRENT_TIMESTAMP,'stage','final') RETURNING id`,
    [visitUuid, repUserId, repCard.id, machine.id]);
    await executor.execute("INSERT INTO rep_visit_reviews(visit_id,status) VALUES($1,'pending')", [repVisit.id]);
    const visitReviewService = await import('../server/modules/supervisor/neon-visit-review.js');
    await expectHttpError(visitReviewService.reviewRepVisitNeon(repVisit.id, { action: 'reshoot' }, 901, executor),
      400, null, 'reshoot requires a note');
    const reshootDecision = await visitReviewService.reviewRepVisitNeon(repVisit.id,
      { action: 'reshoot', note: 'Try again' }, 901, executor);
    assert(reshootDecision.status === 'reshoot_requested', 'supervisor saves a reshoot decision in PostgreSQL');
    const visitReview = await repRouteService.getRepVisitReviewStatusNeon(fieldRep, visitUuid, executor);
    assert(visitReview.status === 'reshoot_requested' && visitReview.reviewNote === 'Try again', 'visit owner sees their review result');
    const reshootCard = (await repMod.getRepTodayRouteNeon(fieldRep, executor)).regions[0].machines[0];
    assert(reshootCard.canVisit && reshootCard.reviewStatus === 'reshoot' && reshootCard.reviewNote === 'Try again',
      'route matches the visit review and allows a reshoot');
    await expectHttpError(repRouteService.getRepVisitReviewStatusNeon(otherRep, visitUuid, executor), 404, null, 'other rep cannot read a visit review');
    const { syncRepVisitNeon } = await import('../server/modules/rep/neon-visit-sync.js');
    const { default: sharp } = await import('sharp');
    const image = await sharp({ create: { width: 12, height: 12, channels: 3, background: '#123456' } }).jpeg().toBuffer();
    const bundle = { beforePhotos: [{ buffer: image }], afterPhotos: [{ buffer: image }] };
    const capturedAt = new Date().toISOString();
    const upload = { visitUuid: '22dbfd91-f09e-4e21-b1bf-068d2cd70197', cardId: Number(repCard.id),
      machineCode: 'REP-PG-MACHINE', regionName: 'East', notes: 'Replaced cable', capturedAt,
      location: { ...gps, updatedAt: capturedAt }, beforeCapturedAt: [capturedAt], afterCapturedAt: [capturedAt], photoPolicyVersion: 2 };
    const blobs = new Map();
    let failAfter = true;
    const photoStorage = {
      async put(path, bytes) {
        blobs.set(path, bytes);
        if (failAfter && path.includes('/After/')) throw new Error('test: upload interrupted');
      },
      async get(path) {
        if (!blobs.has(path)) throw new Error('test: photo missing');
        return blobs.get(path);
      },
      async remove(path) { blobs.delete(path); },
    };
    await syncRepVisitNeon(fieldRep, upload, bundle, executor, photoStorage).then(() => {
      throw new Error('Expected a visit upload interruption');
    }, (error) => {
      assert(error.message === 'test: upload interrupted' && blobs.size === 0, 'interrupted visit cleans staged photos');
    });
    assert(!(await executor.queryOne('SELECT id FROM rep_visits WHERE visit_uuid = $1', [upload.visitUuid])),
      'interrupted visit leaves no database row');
    failAfter = false;
    const synced = await syncRepVisitNeon(fieldRep, upload, bundle, executor, photoStorage);
    assert(synced.status === 'pending_review' && synced.reasonCodes.includes('PERMISSION_DISABLED')
      && synced.beforePhotoCount === 1 && synced.afterPhotoCount === 1 && blobs.size === 2, 'visit records both photos and enters supervisor review');
    assert((await syncRepVisitNeon(fieldRep, upload, bundle, executor, photoStorage)).idempotent && blobs.size === 2,
      'visit retry returns the saved result without duplicating storage');
    await expectHttpError(syncRepVisitNeon(fieldRep, { ...upload, notes: 'Changed payload' }, bundle, executor, photoStorage),
      409, null, 'a visit UUID cannot be reused with changed data');
    const syncedRow = await executor.queryOne('SELECT id FROM rep_visits WHERE visit_uuid = $1', [upload.visitUuid]);
    const afterPath = await supMod.getSupervisorVisitPhotoPathNeon(syncedRow.id, 'after', 1, executor);
    assert(afterPath.includes('/After/') && blobs.get(afterPath)?.length > 0, 'supervisor resolves the requested visit photo from the saved path');
    const pendingVisit = (await supMod.getPendingVisitReviewsNeon(executor)).find((entry) => entry.visitUuid === upload.visitUuid);
    assert(pendingVisit?.repId === repUserId && pendingVisit.afterPhotos[0].url.endsWith('/photos/after/1'),
      'supervisor QA shows the new visit using the existing photo list contract');
    assert((await executor.queryOne('SELECT notes FROM maintenance_cards WHERE id = $1', [repCard.id])).notes === upload.notes,
      'submitted notes persist on the maintenance card');
    const reviewReason = await executor.queryOne(`INSERT INTO maintenance_reasons(name,category,action_meaning,is_countable,unit)
      VALUES('PG visit review quantity','service','replace',1,'piece') RETURNING id`);
    await executor.execute('UPDATE rep_visits SET reason_ids_json=$2 WHERE id=$1', [syncedRow.id, JSON.stringify([reviewReason.id])]);
    await executor.execute(`INSERT INTO rep_visit_lines(visit_id,reason_id,reason_label_snapshot,category_snapshot,
      action_meaning_snapshot,quantity,unit_snapshot,quantity_provenance)
      VALUES($1,$2,'PG visit review quantity','service','replace',2,'piece','user_entered')`, [syncedRow.id, reviewReason.id]);
    await expectHttpError(visitReviewService.reviewRepVisitNeon(syncedRow.id,
      { action: 'approve', maintenanceLines: [{ reasonId: Number(reviewReason.id), quantity: 3 }] }, 901, executor),
    400, 'MAINTENANCE_QUANTITY_JUSTIFICATION_REQUIRED', 'quantity corrections require a justification');
    assert((await executor.queryOne('SELECT status FROM rep_visit_reviews WHERE visit_id=$1', [syncedRow.id])).status === 'pending'
      && !(await executor.queryOne('SELECT id FROM maintenance_card_lines WHERE card_id=$1', [repCard.id])),
    'rejected correction rolls back the entire approval');
    const approval = await visitReviewService.reviewRepVisitNeon(syncedRow.id,
      { action: 'approve', maintenanceLines: [{ reasonId: Number(reviewReason.id), quantity: 3, justification: 'Measured by supervisor' }] },
      901, executor);
    const approvedCard = await executor.queryOne('SELECT status,before_photos_json,after_photos_json,notes FROM maintenance_cards WHERE id=$1', [repCard.id]);
    assert(approval.status === 'approved' && approvedCard.status === 'completed'
      && JSON.parse(approvedCard.before_photos_json).length === 1 && JSON.parse(approvedCard.after_photos_json).length === 1
      && approvedCard.notes === upload.notes, 'approval commits photos and preserves submitted notes');
    const approvedLine = await executor.queryOne('SELECT quantity,quantity_provenance FROM maintenance_card_lines WHERE card_id=$1 AND reason_id=$2',
      [repCard.id, reviewReason.id]);
    assert(Number(approvedLine.quantity) === 3 && approvedLine.quantity_provenance === 'admin_correction',
      'approved correction persists its quantity and provenance');
    const unmatchedPhotoPath = 'Clients/C-1/Archived_Orders/M-21/Unmatched/Review/Before/unmatched.jpg';
    const unmatchedFolder = await executor.queryOne(`INSERT INTO maintenance_unmatched_folders
      (order_id,folder_name,source_name,before_photos_json) VALUES(21,'Review','test.zip',$1) RETURNING id`,
    [JSON.stringify([unmatchedPhotoPath])]);
    const unmatchedPhoto = await maintMod.getMaintenanceUnmatchedPhotoNeon(21, unmatchedFolder.id,
      'before', 'unmatched.jpg', executor, { async get(path) { assert(path === unmatchedPhotoPath, 'unmatched photo resolves the stored Drive path'); return image; } });
    assert(unmatchedPhoto.buffer.equals(image) && unmatchedPhoto.contentType === 'image/jpeg' && unmatchedPhoto.etag.startsWith('"'),
      'Neon unmatched-folder photo reads cloud bytes and returns a cache validator');
    const tripFolderModule = await import('../server/modules/maintenance/neon-trip-folders.js');
    const deletedUnmatched = await tripFolderModule.deleteUnmatchedMaintenanceFolderNeon(21, unmatchedFolder.id, 901, executor,
      { async remove(path) { assert(path === unmatchedPhotoPath, 'unmatched cleanup targets only the recorded Drive object'); } });
    assert(deletedUnmatched.deleted && !(await executor.queryOne('SELECT id FROM maintenance_unmatched_folders WHERE id=$1', [unmatchedFolder.id])),
      'Neon unmatched-folder deletion records its audit and cleans retained cloud photos');
    const tripFolders = new Map([
      ['Areas/Trip', [
        { name: 'PG-TRIP-IMPORT', mimeType: 'application/vnd.google-apps.folder' },
        { name: 'Mystery Folder', mimeType: 'application/vnd.google-apps.folder' },
      ]],
      ['Areas/Trip/PG-TRIP-IMPORT', [
        { name: 'Before', mimeType: 'application/vnd.google-apps.folder' },
        { name: 'After', mimeType: 'application/vnd.google-apps.folder' },
      ]],
      ['Areas/Trip/PG-TRIP-IMPORT/Before', [{ name: 'before.jpg', mimeType: 'image/jpeg', size: image.length }]],
      ['Areas/Trip/PG-TRIP-IMPORT/After', [{ name: 'after.jpg', mimeType: 'image/jpeg', size: image.length }]],
      ['Areas/Trip/Mystery Folder', [{ name: '01-unknown.jpg', mimeType: 'image/jpeg', size: image.length }]],
    ]);
    const tripBlobs = new Map();
    const tripStorage = {
      configured() { return true; },
      async getMetadata(path) { return tripFolders.has(path) ? { mimeType: 'application/vnd.google-apps.folder' } : null; },
      async listFolder(path) { return tripFolders.get(path) ?? []; },
      async download() { return image; },
      async getStream() { return { stream: Readable.from([image]), size: image.length }; },
      async upload(path, stream, contentType) {
        const chunks = [];
        for await (const chunk of stream.stream) chunks.push(Buffer.from(chunk));
        tripBlobs.set(path, { bytes: Buffer.concat(chunks), contentType });
        return { path, size: tripBlobs.get(path).bytes.length };
      },
      async remove(path) { tripBlobs.delete(path); },
    };
    await executor.execute("UPDATE maintenance_orders SET area='East' WHERE id=21");
    const tripMachine = await executor.queryOne(`INSERT INTO machines(code,name_ar,area)
      VALUES('PG-TRIP-IMPORT','ماكينة رحلة اختبار','East') RETURNING id`);
    const unknownMachine = await executor.queryOne(`INSERT INTO machines(code,name_ar,area)
      VALUES('PG-TRIP-UNKNOWN','ماكينة مجلد غير مطابق','East') RETURNING id`);
    const importedTrip = await tripFolderModule.processMaintenanceTripFolderNeon(21, { folderPath: 'Areas/Trip' }, 901, executor, tripStorage);
    const tripCard = await executor.queryOne(`SELECT id,before_photos_json,after_photos_json FROM maintenance_cards
      WHERE order_id=21 AND machine_id=$1 AND deleted_at IS NULL`, [tripMachine.id]);
    const tripProgress = await tripFolderModule.getMaintenanceTripProgressNeon(21, executor);
    const pendingUnmatched = await executor.queryOne(`SELECT id,before_photos_json FROM maintenance_unmatched_folders
      WHERE order_id=21 AND folder_name='Mystery Folder' AND status='pending'`);
    assert(importedTrip.matchedMachineCount === 1 && importedTrip.unmatchedFolderCount === 1
      && importedTrip.attachedBefore === 1 && importedTrip.attachedAfter === 1
      && tripCard && JSON.parse(tripCard.before_photos_json).length === 1 && JSON.parse(tripCard.after_photos_json).length === 1
      && pendingUnmatched && tripProgress.percent === 100 && tripBlobs.size === 3,
    'Neon trip-folder import matches machines, stores photos in Drive, and persists cross-request progress');
    const boundFolder = await tripFolderModule.bindUnmatchedMaintenanceFolderNeon(21, pendingUnmatched.id,
      { machineId: unknownMachine.id }, 901, executor);
    assert(boundFolder.machineCode === 'PG-TRIP-UNKNOWN'
      && (await executor.queryOne('SELECT status FROM maintenance_unmatched_folders WHERE id=$1', [pendingUnmatched.id])).status === 'bound',
    'Neon unmatched-folder binding attaches retained Drive photos and records its review state');
    const decommissionMachine = await executor.queryOne(`INSERT INTO machines(code,name_ar,area)
      VALUES('PG-DECOMMISSION','ماكينة إلغاء','East') RETURNING id`);
    const decommissioned = await maintMod.decommissionMaintenanceMachineWithoutCardNeon(21, decommissionMachine.id, 901, executor);
    assert(decommissioned.active === 0 && decommissioned.filesRetained
      && Number((await executor.queryOne('SELECT active FROM machines WHERE id=$1', [decommissionMachine.id])).active) === 0
      && Number((await executor.queryOne("SELECT COUNT(*)::int AS count FROM audit_log WHERE action='decommission' AND entity_id=$1", [String(decommissionMachine.id)])).count) === 1,
    'Neon maintenance machine decommission is transactional, audited, and preserves cloud source files');
    const approvedReportData = await approvedVisitReport.getApprovedVisitsReportDataNeon(undefined, executor);
    const { buildApprovedVisitsWorkbook } = await import('../server/modules/supervisor/service.js');
    const approvedWorkbook = buildApprovedVisitsWorkbook(undefined, undefined, { reportData: approvedReportData });
    assert(approvedReportData.visits.some((row) => row.id === Number(syncedRow.id))
      && approvedReportData.visitLines.some((line) => Number(line.visit_id) === Number(syncedRow.id))
      && Buffer.isBuffer(approvedWorkbook) && approvedWorkbook.byteLength > 0,
    'approved-visit Excel report reads approved visit and inspection-line rows from Neon');
    const maintenanceExportModule = await import('../server/modules/maintenance/neon-export.js');
    const maintenanceExportBuilders = await import('../server/modules/maintenance/export.js');
    const maintenanceExportContext = await maintenanceExportModule.getMaintenanceExportContextNeon({
      orderIds: [21], reasonId: Number(reviewReason.id),
    }, executor);
    const archivePrintData = maintenanceExportBuilders.buildMaintenanceArchivePrintData({
      orderIds: [21], reasonId: Number(reviewReason.id),
    }, executor, maintenanceExportContext);
    assert(archivePrintData.entries.some((entry) => entry.orderId === 21
      && entry.machineCode === 'REP-PG-MACHINE'
      && entry.beforePhotoUrls.length === 1
      && entry.inspectionEntries.some((line) => line.note.includes('3'))),
    'maintenance archive print data uses Neon cards, cloud photo URLs, and structured inspection lines');
    const reportBlobs = [];
    const reportPhotoLoader = async (path) => { reportBlobs.push(path); return image; };
    const docxReport = await maintenanceExportBuilders.buildMaintenanceDocx(21, executor, {
      order: maintenanceExportContext.orders[0], loadStoredFile: reportPhotoLoader,
    });
    assert(Buffer.isBuffer(docxReport.buffer) && docxReport.filename.endsWith('.docx')
      && reportBlobs.some((path) => path.includes('/Before/')),
    'maintenance DOCX export reads archived card photos through the cloud storage adapter');
    const exportResponse = {
      destroyed: false, writableEnded: false, socket: { timeout: 0, destroyed: false, setTimeout() {} },
      headers: {}, statusCode: 200,
      setTimeout() {}, once() {},
      set(name, value) { this.headers[name] = value; return this; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; this.writableEnded = true; return this; },
      setHeader(name, value) { this.headers[name] = value; },
      send(body) { this.body = body; this.writableEnded = true; return this; },
    };
    await maintenanceExportModule.exportMaintenancePptxNeon({
      body: { orderIds: [21], reasonId: Number(reviewReason.id), mode: 'async', exportId: 'pglite-report-1' },
      query: {}, setTimeout() {}, socket: exportResponse.socket,
    }, exportResponse, executor, { loadStoredFile: reportPhotoLoader });
    const reportProgress = await maintenanceExportModule.getMaintenanceExportProgressNeon('pglite-report-1', executor);
    const storedPptx = await maintenanceExportModule.downloadMaintenanceExportNeon('pglite-report-1', executor);
    assert(exportResponse.statusCode === 202 && exportResponse.body.exportId === 'pglite-report-1'
      && reportProgress.ready && reportProgress.percent === 100
      && Buffer.isBuffer(storedPptx.buffer) && storedPptx.buffer.subarray(0, 2).toString() === 'PK',
    'Neon PowerPoint export persists progress and downloadable report bytes across requests');
    await expectHttpError(maintenanceExportModule.exportMaintenancePptxNeon({
      body: { orderIds: [21], reasonId: Number(reviewReason.id), mode: 'async', exportId: 'pglite-report-1' },
      query: {}, setTimeout() {}, socket: exportResponse.socket,
    }, { ...exportResponse, headers: {}, writableEnded: false }, executor, { loadStoredFile: reportPhotoLoader }),
    409, null, 'Neon report export IDs cannot overwrite active or unexpired exports');
    await expectHttpError(visitReviewService.reviewRepVisitNeon(syncedRow.id, { action: 'approve' }, 901, executor),
      409, null, 'a reviewed visit cannot be approved again');
    assert(!(await supMod.getPendingVisitReviewsNeon(executor)).some((entry) => entry.visitUuid === upload.visitUuid),
      'approved visit leaves the pending queue');
    const decisionEvents = await executor.query(`SELECT payload_json FROM operations_events
      WHERE event_type='rep.visit.reviewed' AND (payload_json::jsonb ->> 'visitId')::bigint = ANY($1::bigint[])
      ORDER BY event_id`, [[repVisit.id, syncedRow.id]]);
    assert(decisionEvents.length === 2, 'each supervisor decision emits one durable event');
    const officeReview = await import('../server/modules/maintenance/neon-photo-review.js');
    const { cardPhotoHash } = await import('../server/modules/maintenance/photo-review.js');
    const officeCards = [];
    for (const suffix of ['A', 'B']) {
      const officeMachine = await executor.queryOne(`INSERT INTO machines(code,name_ar,area)
        VALUES($1,'Office photo machine','East') RETURNING id`, [`PG-OFFICE-${suffix}`]);
      const officeCard = await executor.queryOne(`INSERT INTO maintenance_cards(order_id,machine_id,before_photos_json)
        VALUES(21,$1,$2) RETURNING id`, [officeMachine.id, JSON.stringify([`Areas/office/${suffix}.jpg`])]);
      const hash = cardPhotoHash({ before_photos_json: JSON.stringify([`Areas/office/${suffix}.jpg`]), after_photos_json: '[]' });
      await executor.execute(`INSERT INTO maintenance_card_photo_reviews(card_id,status,revision,content_hash,submitted_by)
        VALUES($1,'pending',1,$2,901)`, [officeCard.id, hash]);
      officeCards.push(Number(officeCard.id));
    }
    const officeQueue = await supMod.getPendingVisitReviewsNeon(executor);
    assert(officeQueue.filter((item) => officeCards.includes(item.cardId)).length === 2
      && officeQueue.some((item) => item.cardId === officeCards[0] && item.source === 'office'
        && item.beforePhotos[0].url.includes('/photos/before/')), 'supervisor queue includes system-uploaded card photos');
    await expectHttpError(officeReview.reviewCardPhotosNeon(officeCards[0], { action: 'approve', revision: 1 }, repUserId, executor),
      403, null, 'field representative cannot approve system photos');
    await expectHttpError(officeReview.reviewCardPhotosNeon(officeCards[0], { action: 'approve', revision: 2 }, 901, executor),
      409, null, 'stale card photo revision is rejected');
    await expectHttpError(visitReviewService.approveRepVisitsTogetherNeon({ cardReviews: [
      { cardId: officeCards[0], revision: 1 }, { cardId: officeCards[1], revision: 2 },
    ] }, 901, executor), 409, null, 'bulk approval rejects a stale item');
    assert((await executor.queryOne('SELECT status FROM maintenance_card_photo_reviews WHERE card_id=$1', [officeCards[0]])).status === 'pending',
      'bulk failure rolls back previously processed cards');
    const bulkOffice = await visitReviewService.approveRepVisitsTogetherNeon({ cardReviews: officeCards.map((cardId) => ({ cardId, revision: 1 })) },
      901, executor);
    assert(bulkOffice.approvedCount === 2 && bulkOffice.newlyApprovedCards.length === 2,
      'bulk approval commits both system cards');
    const bulkRetry = await visitReviewService.approveRepVisitsTogetherNeon({ cardReviews: officeCards.map((cardId) => ({ cardId, revision: 1 })) },
      901, executor);
    assert(bulkRetry.idempotent && bulkRetry.alreadyApprovedCount === 2,
      'bulk approval retry does not duplicate decisions');
    const actualOfficeUpload = await maintMod.uploadMaintenancePhotoNeon(21, officeCards[0], 'before',
      { buffer: image, originalname: 'office.jpg' }, 901, executor, photoStorage);
    const queuedOffice = await executor.queryOne('SELECT status,revision FROM maintenance_card_photo_reviews WHERE card_id=$1', [officeCards[0]]);
    assert(actualOfficeUpload.photos.length === 2 && queuedOffice.status === 'pending' && Number(queuedOffice.revision) === 2
      && blobs.has(actualOfficeUpload.path), 'office photo upload stores bytes and creates a new review revision');
    const mixedMachine = await executor.queryOne(`INSERT INTO machines(code,name_ar,area,latitude,longitude,is_location_locked)
      VALUES('PG-MIXED-REP','Mixed visit','East',30,31,1) RETURNING id`);
    const mixedCard = await executor.queryOne('INSERT INTO maintenance_cards(order_id,machine_id) VALUES(21,$1) RETURNING id', [mixedMachine.id]);
    const mixedCapturedAt = new Date().toISOString();
    const mixedUpload = { ...upload, visitUuid: '33dbfd91-f09e-4e21-b1bf-068d2cd70197', cardId: Number(mixedCard.id),
      machineCode: 'PG-MIXED-REP', notes: 'Mixed QA visit', capturedAt: mixedCapturedAt,
      location: { ...gps, updatedAt: mixedCapturedAt }, beforeCapturedAt: [mixedCapturedAt, mixedCapturedAt], afterCapturedAt: [mixedCapturedAt] };
    const mixedBundle = { beforePhotos: [{ buffer: image }, { buffer: image }], afterPhotos: [{ buffer: image }] };
    assert((await syncRepVisitNeon(fieldRep, mixedUpload, mixedBundle, executor, photoStorage)).status === 'pending_review',
      'mixed batch fixture contains a field visit awaiting review');
    const mixedVisit = await executor.queryOne('SELECT id FROM rep_visits WHERE visit_uuid=$1', [mixedUpload.visitUuid]);
    const blobCountBeforeConflict = blobs.size;
    await expectHttpError(maintMod.uploadMaintenancePhotoNeon(21, mixedCard.id, 'before',
      { buffer: image, originalname: 'conflict.jpg' }, 901, executor, photoStorage),
    409, null, 'office upload cannot bypass a pending representative review');
    assert(blobs.size === blobCountBeforeConflict
      && (await executor.queryOne('SELECT before_photos_json FROM maintenance_cards WHERE id=$1', [mixedCard.id])).before_photos_json === '[]',
    'rejected office upload removes its Drive object and leaves the card unchanged');
    await expectHttpError(visitReviewService.approveRepVisitsTogetherNeon({
      visitIds: [mixedVisit.id], cardReviews: [{ cardId: officeCards[0], revision: 1 }],
    }, 901, executor), 409, null, 'mixed bulk rejects a stale office revision');
    assert((await executor.queryOne('SELECT status FROM rep_visit_reviews WHERE visit_id=$1', [mixedVisit.id])).status === 'pending',
      'mixed bulk rolls back its field approval when the office item fails');
    const mixedApproved = await visitReviewService.approveRepVisitsTogetherNeon({
      visitIds: [mixedVisit.id], cardReviews: [{ cardId: officeCards[0], revision: 2 }],
    }, 901, executor);
    assert(mixedApproved.approvedCount === 2 && mixedApproved.newlyApproved.length === 1 && mixedApproved.newlyApprovedCards.length === 1,
      'mixed field and office batch commits both approvals atomically');
    const mixedBeforePath = (await executor.queryOne('SELECT before_path FROM rep_visits WHERE id=$1', [mixedVisit.id])).before_path;
    const mixedBeforeName = mixedBeforePath.split('/').at(-1);
    const mixedPhotoPhases = await executor.query('SELECT phase,stored_path FROM rep_visit_photos WHERE visit_id=$1 ORDER BY phase', [mixedVisit.id]);
    assert(mixedBeforePath === mixedPhotoPhases.find((photo) => photo.phase === 'before')?.stored_path,
      `visit before path matches photo phase (${JSON.stringify({ mixedBeforePath, mixedPhotoPhases })})`);
    const repMovePath = (await executor.queryOne(`SELECT stored_path FROM rep_visit_photos
      WHERE visit_id=$1 AND phase='before' ORDER BY ordinal DESC LIMIT 1`, [mixedVisit.id])).stored_path;
    const repMoveFilename = repMovePath.split('/').at(-1);
    await expectHttpError(maintMod.moveCardPhotoNeon(21, mixedCard.id,
      { fromPhase: 'before', toPhase: 'after', filename: repMoveFilename }, repUserId, executor),
    403, null, 'field representative cannot move an approved visit photo');
    const movedRep = await maintMod.moveCardPhotoNeon(21, mixedCard.id,
      { fromPhase: 'before', toPhase: 'after', filename: repMoveFilename }, 901, executor);
    assert(movedRep.ok && (await executor.queryOne(`SELECT display_phase FROM maintenance_rep_photo_edits
      WHERE photo_id=(SELECT id FROM rep_visit_photos WHERE stored_path=$1)`, [repMovePath])).display_phase === 'after',
    'approved representative photo can be moved between phases without copying its original');
    const movedRepBack = await maintMod.moveCardPhotoNeon(21, mixedCard.id,
      { fromPhase: 'after', toPhase: 'before', filename: repMoveFilename }, 901, executor);
    const movedRepBackPhase = await executor.queryOne(`SELECT display_phase FROM maintenance_rep_photo_edits
      WHERE photo_id=(SELECT id FROM rep_visit_photos WHERE stored_path=$1)`, [repMovePath]);
    assert(movedRepBackPhase.display_phase === 'before',
      `moving an approved representative photo back updates its displayed phase (${JSON.stringify({ movedRepBack, movedRepBackPhase })})`);
    await expectHttpError(maintMod.rotateMaintenanceCardPhotoNeon(21, mixedCard.id,
      { phase: 'before', filename: mixedBeforeName, angle: 90 }, repUserId, executor, photoStorage),
    403, null, 'field representative cannot rotate maintenance photos');
    const firstRotation = await maintMod.rotateMaintenanceCardPhotoNeon(21, mixedCard.id,
      { phase: 'before', filename: mixedBeforeName, angle: 90 }, 901, executor, photoStorage);
    assert(firstRotation.success && firstRotation.angle === 90 && blobs.has(firstRotation.rotatedPath)
      && blobs.has(mixedBeforePath), 'rotation stores a derived image without changing the representative original');
    const secondRotation = await maintMod.rotateMaintenanceCardPhotoNeon(21, mixedCard.id,
      { phase: 'before', filename: mixedBeforeName, angle: 90 }, 901, executor, photoStorage);
    assert(secondRotation.angle === 180 && blobs.has(secondRotation.rotatedPath) && !blobs.has(firstRotation.rotatedPath),
      'rotation composes angles and removes the superseded derivative');
    const displayedRotation = await maintMod.getMaintenancePhotoNeon(21, mixedCard.id, 'before', mixedBeforeName,
      { variant: 'original' }, executor, photoStorage);
    assert(displayedRotation.buffer.equals(blobs.get(secondRotation.rotatedPath)),
      'Neon photo read serves the saved rotated derivative');
    const officeDeleted = await maintMod.deleteCardPhotoNeon(21, officeCards[0], 'before',
      actualOfficeUpload.path.split('/').at(-1), 901, executor);
    assert(officeDeleted.deletionId > 0 && blobs.has(actualOfficeUpload.path)
      && (await executor.queryOne('SELECT status FROM maintenance_card_photo_reviews WHERE card_id=$1', [officeCards[0]])).status === 'pending',
      'office photo soft deletion preserves Drive bytes and queues a new review');
    assert((await maintMod.restoreCardPhotoDeletionNeon(21, officeCards[0], officeDeleted.deletionId, 901, executor)).ok,
      'office photo undo restores its card reference');
    const repDeleted = await maintMod.deleteCardPhotoNeon(21, mixedCard.id, 'before', mixedBeforePath.split('/').at(-1), 901, executor);
    const repHidden = await executor.queryOne('SELECT display_phase FROM maintenance_rep_photo_edits WHERE photo_id=(SELECT id FROM rep_visit_photos WHERE stored_path=$1)',
      [mixedBeforePath]);
    assert(repDeleted.deletionId > 0 && blobs.has(mixedBeforePath) && repHidden.display_phase === 'hidden',
      `representative photo soft deletion keeps the original and hides its card placement (${JSON.stringify({ repDeleted, blob: blobs.has(mixedBeforePath), repHidden })})`);
    assert((await maintMod.restoreCardPhotoDeletionNeon(21, mixedCard.id, repDeleted.deletionId, 901, executor)).ok
      && (await executor.queryOne('SELECT display_phase FROM maintenance_rep_photo_edits WHERE photo_id=(SELECT id FROM rep_visit_photos WHERE stored_path=$1)',
        [mixedBeforePath])).display_phase === 'before', 'representative photo undo restores the approved photo placement');
    const expiredOffice = await maintMod.deleteCardPhotoNeon(21, officeCards[0], 'before',
      actualOfficeUpload.path.split('/').at(-1), 901, executor);
    const expiredRep = await maintMod.deleteCardPhotoNeon(21, mixedCard.id, 'before',
      mixedBeforePath.split('/').at(-1), 901, executor);
    await executor.execute(`UPDATE maintenance_card_photo_deletions SET expires_at=CURRENT_TIMESTAMP-INTERVAL '1 day'
      WHERE id=ANY($1::bigint[])`, [[expiredOffice.deletionId, expiredRep.deletionId]]);
    const purgedPhotos = await officeReview.purgeExpiredCardPhotoDeletionsNeon(executor, photoStorage);
    assert(purgedPhotos.purged === 2 && !blobs.has(actualOfficeUpload.path) && blobs.has(mixedBeforePath),
      'expired office photo is removed while the representative original stays in Drive');
    assert(!(await executor.queryOne('SELECT id FROM maintenance_card_photo_deletions WHERE id=$1', [expiredOffice.deletionId])),
      'expired deletion record is removed after cleanup');
    const tagTargets = await maintMod.getMaintenancePhotoTagTargetsNeon(21, executor);
    assert(tagTargets[0].cards.some((card) => card.id === officeCards[0])
      && tagTargets[0].cards.some((card) => card.id === officeCards[1]), 'Neon lists same-client photo tag targets');
    const retagSource = await maintMod.uploadMaintenancePhotoNeon(21, officeCards[0], 'before',
      { buffer: image, originalname: 'retag.jpg' }, 901, executor, photoStorage);
    const retagged = await maintMod.retagMaintenancePhotoNeon(21, officeCards[0], {
      fromPhase: 'before', toPhase: 'before', filename: retagSource.path.split('/').at(-1),
      targetCardId: officeCards[1],
    }, 901, executor);
    assert(retagged.cardId === officeCards[1] && retagged.sourceStatus === 'pending'
      && (await executor.queryOne('SELECT before_photos_json FROM maintenance_cards WHERE id=$1', [officeCards[0]])).before_photos_json
        .includes('Areas/office/A.jpg')
      && (await executor.queryOne('SELECT before_photos_json FROM maintenance_cards WHERE id=$1', [officeCards[1]])).before_photos_json
        .includes(retagSource.path), 'office photo is reassigned between same-client cards with its original path');
    const sourceReview = await executor.queryOne('SELECT revision,status FROM maintenance_card_photo_reviews WHERE card_id=$1', [officeCards[0]]);
    const targetReview = await executor.queryOne('SELECT revision,status FROM maintenance_card_photo_reviews WHERE card_id=$1', [officeCards[1]]);
    assert(sourceReview.status === 'pending' && targetReview.status === 'pending', 'retag queues review for both cards');
    await maintMod.moveCardPhotoNeon(21, officeCards[1], { fromPhase: 'before', toPhase: 'after',
      filename: retagSource.path.split('/').at(-1) }, 901, executor);
    assert((await executor.queryOne('SELECT after_photos_json FROM maintenance_cards WHERE id=$1', [officeCards[1]])).after_photos_json
      .includes(retagSource.path), 'office photo can move between phases while retaining its Drive path');
    const hb = await repMod.recordRepDeviceHeartbeatNeon({ id: repUserId },
      { installationId: 'dev-verify-1', appVersionCode: 88, hasFinePermission: true }, executor);
    await repMod.recordRepDeviceHeartbeatNeon({ id: repUserId },
      { installationId: 'dev-verify-1', appVersionCode: 89, hasFinePermission: true }, executor);
    const installation = await executor.queryOne(`SELECT app_version_code, has_fine_permission
      FROM rep_device_installations WHERE rep_user_id=$1 AND installation_id='dev-verify-1'`, [repUserId]);
    assert(hb.success && typeof hb.serverTime === 'number' && Number(installation.app_version_code) === 89
      && Number(installation.has_fine_permission) === 1, 'device heartbeat persists and updates installation diagnostics');
    const supportFiles = new Map();
    const supportStorage = { configured: () => true,
      upload: async (path, bytes) => { supportFiles.set(path, Buffer.from(bytes)); return { id: path }; },
      download: async (path) => ({ buffer: Buffer.from(supportFiles.get(path) ?? []) }),
      delete: async (path) => supportFiles.delete(path) };
    const sharpModule = await import('sharp');
    const supportImage = await sharpModule.default({ create: { width: 3, height: 2, channels: 3, background: '#2080c0' } })
      .jpeg().toBuffer();
    const supportReport = await repSupport.createRepBugReportNeon({ id: repUserId, role: 'rep' }, {
      reportUuid: '2b738f50-763d-4a2e-8c27-c80182e3a208', category: 'sync', severity: 'high',
      description: 'Network timeout during sync', logs: 'SocketTimeoutException',
    }, { buffer: supportImage, originalname: 'sync.jpg' }, executor, supportStorage);
    assert(!supportReport.idempotent && supportReport.attachments.length === 1
      && supportReport.attachments[0].content_type === 'image/jpeg'
      && supportReport.diagnosis?.rootCause === 'network_timeout',
    'Neon support report stores its attachment metadata, diagnosis and sanitized report details');
    const repeatedSupportReport = await repSupport.createRepBugReportNeon({ id: repUserId, role: 'rep' }, {
      reportUuid: '2b738f50-763d-4a2e-8c27-c80182e3a208', category: 'sync', severity: 'high',
      description: 'Network timeout during sync', logs: 'SocketTimeoutException',
    }, { buffer: supportImage, originalname: 'sync.jpg' }, executor, supportStorage);
    assert(repeatedSupportReport.idempotent && repeatedSupportReport.id === supportReport.id,
      'Neon support report UUID retries are idempotent');
    const supportAttachment = await repSupport.downloadRepBugAttachmentNeon(supportReport.id,
      supportReport.attachments[0].id, { repId: repUserId }, executor, supportStorage);
    assert(supportAttachment.bytes.length > 0 && Number(supportAttachment.byte_size) > 0,
      'Neon support attachment download validates ownership and stored content hash');
    await executor.execute("UPDATE rep_bug_report_attachments SET created_at=CURRENT_TIMESTAMP-INTERVAL '181 days' WHERE report_id=$1", [supportReport.id]);
    const purgedAttachments = await repSupport.purgeExpiredRepBugAttachmentsNeon({ now: new Date(), executor, storage: supportStorage });
    assert(purgedAttachments.purged === 1
      && (await executor.queryOne('SELECT purged_at FROM rep_bug_report_attachments WHERE report_id=$1', [supportReport.id])).purged_at,
    'Neon support attachment retention removes expired Drive bytes and records a tombstone');
    const supportAdminReport = await repSupport.getRepBugReportNeon(supportReport.id, executor);
    assert((await repSupport.listRepBugReportsNeon({ status: 'new', limit: 10 }, executor))
      .some((row) => row.id === supportReport.id)
      && (await repSupport.listMyRepBugReportsNeon(repUserId, executor)).some((row) => row.id === supportReport.id)
      && (await repSupport.exportRepBugReportsNeon({ category: 'sync', from: '2000-01-01' }, executor))
        .some((row) => row.id === supportReport.id), 'Neon support queue, representative history and export filters read reports');
    const supportUpdated = await repSupport.updateRepBugReportNeon(supportReport.id,
      { status: 'in_progress', note: 'Assigned for follow-up' }, 901, executor);
    assert(supportUpdated.status === 'in_progress' && supportUpdated.events.some((event) => event.eventType === 'status_changed'),
      'Neon support status changes are transactional and audited');
    const diagnosticPayload = { reportUuid: '3109eaf0-6b1e-4afd-8434-4412f3b830a3', operation: 'visit_sync',
      failureCode: 'network', occurredAt: '2026-12-10T12:00:00.000Z', appVersion: '2.1.0', versionCode: 12, androidVersion: 35 };
    const diagnostic = await repSupport.recordAutomaticDiagnosticNeon({ id: repUserId, role: 'rep' },
      diagnosticPayload, executor, supportStorage);
    const diagnosticRetry = await repSupport.recordAutomaticDiagnosticNeon({ id: repUserId, role: 'rep' },
      diagnosticPayload, executor, supportStorage);
    const diagnosticDownload = await repSupport.downloadAutomaticDiagnosticNeon(diagnostic.id, executor, supportStorage);
    assert(!diagnostic.idempotent && diagnosticRetry.idempotent
      && (await repSupport.listAutomaticDiagnosticsNeon(executor)).some((row) => row.id === diagnostic.id)
      && diagnosticDownload.bytes.length > 0, 'Neon automatic diagnostics archive to Drive and deduplicate retries');
    await executor.execute(`INSERT INTO apk_releases (version_code,version_name,source_revision,source_tree_dirty,
      apk_sha256,signer_certificate_sha256,artifact_path,status) VALUES (91,'2.2.0',$1,0,$2,$3,'madar-rep-release.apk','available')`,
    ['b'.repeat(40), 'a'.repeat(64), 'c'.repeat(64)]);
    const supportDevices = await repSupport.listRepSupportDevicesNeon(executor);
    assert(supportDevices.devices.some((device) => device.installationId === 'dev-verify-1' && device.isOutdatedBuild)
      && supportDevices.latestRelease.version_code === 91,
    'Neon support device dashboard compares installations against the latest available APK');
    const releaseManifest = { versionCode: 92, versionName: '2.2.1', sourceRevision: 'd'.repeat(40),
      signerCertificateSha256: 'e'.repeat(64) };
    const recordedRelease = await releaseRegistry.recordVerifiedReleaseNeon({ actorId: 901, target: 'rep',
      notes: 'PGlite release registry assertion', manifest: releaseManifest, apkSha256: 'f'.repeat(64),
      artifactName: 'madar-rep-release.apk' }, executor);
    const foundRelease = await releaseRegistry.getLatestAvailableReleaseNeon('madar-rep-release.apk', executor);
    const matchedRegistry = await releaseRegistry.getReleaseRegistryEntryNeon({ versionCode: 92,
      versionName: '2.2.1', apkSha256: 'f'.repeat(64), signerCertificateSha256: 'e'.repeat(64) },
    'madar-rep-release.apk', executor);
    assert(recordedRelease.versionCode === 92 && foundRelease.id === recordedRelease.id
      && matchedRegistry.recorded && (await releaseRegistry.listReleaseHistoryNeon(executor))
        .some((release) => release.id === recordedRelease.id), 'Neon release registry publishes, lists and verifies signed APK metadata');
    await expectHttpError(releaseRegistry.recordVerifiedReleaseNeon({ actorId: 901, target: 'rep',
      manifest: releaseManifest, apkSha256: 'f'.repeat(64), artifactName: 'madar-rep-release.apk' }, executor),
    409, null, 'duplicate APK version cannot be published to the Neon registry');
    const withdrawnRelease = await releaseRegistry.withdrawReleaseNeon(recordedRelease.id, 901, executor);
    const mismatchedRegistry = await releaseRegistry.getReleaseRegistryEntryNeon({ versionCode: 92,
      versionName: '2.2.1', apkSha256: '0'.repeat(64), signerCertificateSha256: 'e'.repeat(64) },
    'madar-rep-release.apk', executor);
    assert(withdrawnRelease.status === 'withdrawn' && mismatchedRegistry.status === 'mismatch',
      'Neon release withdrawal and digest mismatch both block distribution');

    const releaseBytes = Buffer.from('synthetic signed cloud apk artifact');
    const releaseSigner = 'a'.repeat(64);
    process.env.MADAR_REP_SIGNER_CERT_SHA256 = releaseSigner;
    const cloudManifest = {
      buildType: 'release', sourceTreeDirty: false, versionCode: 93, versionName: '2.2.2',
      sourceRevision: 'e'.repeat(40), builtAt: '2026-12-10T12:00:00.000Z',
      apkSha256: createHash('sha256').update(releaseBytes).digest('hex'),
      signerCertificateSha256: releaseSigner,
    };
    const cloudArtifactFiles = new Map();
    const cloudArtifactStorage = {
      async upload(path, bytes) { cloudArtifactFiles.set(path, Buffer.from(bytes)); },
      async download(path) {
        const buffer = cloudArtifactFiles.get(path);
        if (!buffer) throw Object.assign(new Error('Stored file was not found.'), { status: 404 });
        return { buffer: Buffer.from(buffer), size: buffer.length };
      },
      async metadata(path) {
        const buffer = cloudArtifactFiles.get(path);
        return buffer ? { size: buffer.length, modifiedTime: '2026-12-10T12:01:00.000Z' } : null;
      },
    };
    const publishedCloudArtifact = await releaseArtifacts.uploadNeonReleaseArtifact({
      target: 'rep', apkBytes: releaseBytes, manifest: cloudManifest,
    }, cloudArtifactStorage);
    const downloadedCloudArtifact = await releaseArtifacts.readNeonReleaseArtifact(
      'rep', publishedCloudArtifact.artifactPath, cloudArtifactStorage);
    const cloudReleaseRegistryEntry = await releaseRegistry.recordVerifiedReleaseNeon({ actorId: 901,
      target: 'rep', manifest: cloudManifest, apkSha256: cloudManifest.apkSha256,
      artifactName: 'madar-rep-release.apk', artifactPath: publishedCloudArtifact.artifactPath }, executor);
    const latestCloudRelease = await releaseRegistry.getLatestReleaseNeon('madar-rep-release.apk', executor);
    assert(publishedCloudArtifact.artifactPath === `ApplicationReleases/rep/v93/${cloudManifest.apkSha256.slice(0, 16)}/madar-rep-release.apk`
      && downloadedCloudArtifact.apkSha256 === cloudManifest.apkSha256
      && downloadedCloudArtifact.manifest.versionCode === 93
      && downloadedCloudArtifact.size === releaseBytes.length
      && cloudReleaseRegistryEntry.artifactPath === publishedCloudArtifact.artifactPath
      && latestCloudRelease.id === cloudReleaseRegistryEntry.id,
    'cloud release artifacts use immutable versioned Drive paths, verify signed bytes, and resolve from the Neon registry');
    cloudArtifactFiles.set(publishedCloudArtifact.artifactPath, Buffer.from('tampered release bytes'));
    await expectHttpError(releaseArtifacts.readNeonReleaseArtifact(
      'rep', publishedCloudArtifact.artifactPath, cloudArtifactStorage), 409, null,
      'cloud APK downloads reject bytes that no longer match the signed manifest');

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

    // Batch 6: Workshop order reads and lifecycle basics
    const workshopOrder = await workshop.createWorkshopOrderNeon({
      clientId: Number(anyClient.id),
      productName: 'Neon Test Sign',
      description: 'Batch 6 order',
      machineType: 'laser',
      targetDeliveryDate: '2026-12-31',
      salePriceCents: 250000,
      technicianIds: [51],
    }, 901, executor);
    assert(workshopOrder.order_code === 'MFG-1001' && workshopOrder.status === 'in_production', 'workshop order created with matching MFG code');
    assert(workshopOrder.technicians.some((employee) => employee.id === 51), 'workshop order technician assignment returned');
    const listedWorkshopOrders = await workshop.listWorkshopOrdersNeon('in_production', executor, { month: '' });
    assert(listedWorkshopOrders.some((order) => order.id === workshopOrder.id), 'workshop orders listed from Neon');
    await expectHttpError(workshop.createWorkshopOrderNeon({
      clientId: Number(anyClient.id), productName: 'Invalid machine', machineType: 'fiber_laser',
      targetDeliveryDate: '2026-12-31', salePriceCents: 0, technicianIds: [],
    }, 901, executor), 400, null, 'invalid workshop machine type rejected');
    await executor.execute('UPDATE workshop_orders SET production_gate_version = 1 WHERE id = $1', [workshopOrder.id]);
    await expectHttpError(workshop.markWorkshopOrderReadyNeon(workshopOrder.id, {}, 901, executor), 409,
      null, 'production gate blocks ready before start');
    await expectHttpError(workshop.startWorkshopProductionNeon(workshopOrder.id, 901, executor), 409,
      'PRODUCTION_NOT_READY', 'production start rejects missing design and preparation');
    const design = await executor.queryOne(`INSERT INTO workshop_design_files
      (order_id, original_name, stored_path, extension, byte_size)
      VALUES ($1, 'design.dxf', 'Clients/C-1/Workshop/MFG-1001/designs/design.dxf', '.dxf', 12) RETURNING id`, [workshopOrder.id]);
    const downloadedDesign = await workshop.downloadWorkshopDesignFileNeon(design.id, executor, {
      configured: () => true, async download() { return { buffer: image, size: image.length }; },
    });
    assert(downloadedDesign.buffer.equals(image) && downloadedDesign.original_name === 'design.dxf',
      'Neon workshop design download returns the Google Drive byte buffer');
    const prepared = await workshop.saveWorkshopProductionPreparationNeon(workshopOrder.id, {
      designFileId: Number(design.id), materialsMode: 'none', materials: [], offcuts: [],
    }, 901, executor);
    assert(prepared.success && prepared.materialsMode === 'none', 'production preparation records the latest approved drawing and empty materials');
    const started = await workshop.startWorkshopProductionNeon(workshopOrder.id, 901, executor);
    assert(started.success && !started.alreadyStarted, 'workshop production starts after preparation gates pass');
    assert((await workshop.startWorkshopProductionNeon(workshopOrder.id, 901, executor)).alreadyStarted,
      'production start retry is idempotent');
    const cancelOrder = await workshop.createWorkshopOrderNeon({
      clientId: Number(anyClient.id), productName: 'Cancel Prep Test', machineType: 'manual',
      targetDeliveryDate: '2026-12-31', salePriceCents: 0, technicianIds: [],
    }, 901, executor);
    const traveler = await workshop.getWorkshopOrderTravelerNeon(cancelOrder.id, executor);
    assert(traveler.order.order_code === cancelOrder.order_code && Array.isArray(traveler.stageLogs)
      && Array.isArray(traveler.blockers), 'workshop traveler reads order state from Neon');
    await executor.execute("UPDATE workshop_orders SET production_gate_version = 1, inventory_mode = 'catalog_only' WHERE id = $1", [cancelOrder.id]);
    const catalogOffcutStatus = await workshop.getWorkshopCutPlanOffcutStatusNeon(cancelOrder.id, executor);
    assert(catalogOffcutStatus.inventoryMode === 'catalog_only' && catalogOffcutStatus.canConfirm === false,
      'catalog-only orders expose a no-stock cut-plan state');
    await expectHttpError(workshop.confirmWorkshopCutPlanReturnsNeon(cancelOrder.id, { returns: [] }, 901, executor), 409,
      null, 'cut-plan returns require an approved quotation snapshot');
    const cancelledPrep = await workshop.cancelWorkshopProductionPreparationNeon(cancelOrder.id, 901, executor);
    assert(cancelledPrep.success && cancelledPrep.releasedReservations === 0, 'unstarted production preparation cancels cleanly');
    await expectHttpError(workshop.markWorkshopOrderReadyNeon(workshopOrder.id, {}, 901, executor), 409,
      'QUALITY_INSPECTION_NOT_APPROVED', 'production gate blocks ready without approved QA');
    const workshopJobs = await workshop.listTechnicianJobsNeon({ id: 901, role: 'admin' }, executor);
    assert(workshopJobs.some((job) => job.id === workshopOrder.id), 'workshop technician jobs list reads Neon orders');
    const stageLog = await workshop.logWorkshopStageActionNeon(workshopOrder.id, { id: 901, role: 'admin' }, {
      stageName: 'design_cam', action: 'complete', durationMinutes: 30, notes: 'verified',
    }, executor);
    assert(stageLog.stage_name === 'design_cam' && stageLog.action === 'complete', 'workshop stage log persisted with audit');
    const qaSubmission = await workshop.submitWorkshopOrderForQaNeon(workshopOrder.id, { id: 901, role: 'admin' }, {}, executor);
    assert(qaSubmission.success && qaSubmission.status === 'in_production', 'workshop order submitted for QA');
    await executor.execute(`INSERT INTO workshop_quality_inspections (order_id, inspector_user_id, decision)
      VALUES ($1, 901, 'approved')`, [workshopOrder.id]);
    const readyWorkshopOrder = await workshop.markWorkshopOrderReadyNeon(workshopOrder.id, {}, 901, executor);
    assert(readyWorkshopOrder.status === 'ready', 'workshop order marked ready');
    const deliveredWorkshop = await workshop.deliverWorkshopOrderNeon(workshopOrder.id, { archiveMonth: '2026-12' }, 901, executor);
    assert(deliveredWorkshop.order.status === 'delivered_archived', 'workshop order delivered and archived');
    assert(deliveredWorkshop.invoice.kind === 'sales' && Number(deliveredWorkshop.invoice.paid_total_cents) === 0
      && Number(deliveredWorkshop.invoice.remaining_cents) === 250000, 'delivery creates an unpaid sales invoice without moving cash');
    const reclassifiedWorkshop = await workshop.setWorkshopArchiveMonthNeon(workshopOrder.id,
      { archiveMonth: '2026-11' }, 901, executor);
    assert(reclassifiedWorkshop.archive_month === '2026-11', 'workshop archive month updated by admin');
    await expectHttpError(workshop.setWorkshopArchiveMonthNeon(workshopOrder.id,
      { archiveMonth: '2026-13' }, 901, executor), 400, null, 'invalid workshop archive month rejected');
    await expectHttpError(workshop.getWorkshopCutPlanOffcutStatusNeon(workshopOrder.id, executor), 409,
      null, 'offcut plan state requires an approved quotation');
    await executor.execute(`INSERT INTO product_quotations
      (quotation_code, client_id, title, product_type, specifications_json, created_by)
      VALUES ('QUO-TEST-6', $1, 'Batch 6 quote', 'channel_letters', '{"width":120}', 901)`, [Number(anyClient.id)]);
    const quoteId = Number((await executor.queryOne("SELECT id FROM product_quotations WHERE quotation_code = 'QUO-TEST-6'" )).id);
    const quote = await workshop.getWorkshopQuotationNeon(quoteId, executor);
    assert(quote.specifications.width === 120 && quote.snapshots.length === 0 && quote.cutSnapshots.length === 0,
      'quotation detail preserves parsed specifications and snapshot collections');
    assert((await workshop.listWorkshopQuotationsNeon({ clientId: Number(anyClient.id) }, executor))
      .some((row) => row.id === quoteId), 'quotations filter by client in Neon');
    const simpleQuote = await workshop.createWorkshopQuotationNeon({
      clientId: Number(anyClient.id), title: 'Neon Direct Sign', productType: 'custom_signage',
      targetMargin: 0.3, specifications: { materialCostCents: 30000, laborCostCents: 10000 },
    }, 901, executor);
    assert(simpleQuote.status === 'draft' && simpleQuote.specifications.__estimateSnapshot.totalCostCents === 40000,
      'database-independent quotation estimate and creation work in Neon');
    const approvedSimpleQuote = await workshop.approveWorkshopQuotationNeon(simpleQuote.id, {}, 901, executor);
    const materialQuoteInput = { clientId: Number(anyClient.id), title: 'Neon material quote', productType: 'dimension_pricing',
      specifications: { widthMm: 300, heightMm: 200, materials: [{ materialId: 90, quantityOverride: 2 }] } };
    const material = await executor.queryOne('SELECT unit_cost_cents FROM materials WHERE id = 90');
    const materialPreview = await workshop.estimateWorkshopQuotationNeon(materialQuoteInput, executor);
    assert(materialPreview.materialCostCents === 2 * Number(material.unit_cost_cents), 'dimension preview reads live Neon material costs');
    const materialQuote = await workshop.createWorkshopQuotationNeon(materialQuoteInput, 901, executor);
    assert(materialQuote.specifications.__estimateSnapshot.materialCostCents === materialPreview.materialCostCents,
      'dimension quotation freezes the live input used by the preview');
    assert(approvedSimpleQuote.status === 'approved' && approvedSimpleQuote.snapshots.length === 1,
      'simple quotation approval writes its immutable snapshot and audit row');
    const convertedSimpleQuote = await workshop.convertWorkshopQuotationToOrderNeon(simpleQuote.id, {
      technicianIds: [51], targetDeliveryDate: '2026-12-29',
    }, 901, executor);
    assert(convertedSimpleQuote.orderCode.startsWith('MFG-') && convertedSimpleQuote.quotationCode === simpleQuote.quotation_code,
      'approved quotation converts to an assigned workshop order');
    const quoteReplay = await workshop.convertWorkshopQuotationToOrderNeon(simpleQuote.id, {}, 901, executor);
    assert(quoteReplay.alreadyConverted === true && quoteReplay.orderId === convertedSimpleQuote.orderId,
      'quotation conversion retry returns the existing workshop order');
    const rejectableQuote = await workshop.createWorkshopQuotationNeon({
      clientId: Number(anyClient.id), title: 'Neon Reject Test', productType: 'custom_signage',
      specifications: { materialCostCents: 10000 },
    }, 901, executor);
    const rejectedQuote = await workshop.rejectWorkshopQuotationNeon(rejectableQuote.id, { reason: 'Not proceeding' }, 901, executor);
    assert(rejectedQuote.status === 'rejected', 'quotation rejection is audited in Neon');
    await executor.execute(`INSERT INTO settings(key,value) VALUES('quotation_issue_documents','1')
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`);
    const issueQuote = await workshop.createWorkshopQuotationNeon({
      clientId: Number(anyClient.id), title: 'Neon Immediate Invoice', productType: 'custom_signage',
      specifications: { materialCostCents: 20000 },
    }, 901, executor);
    const issuedQuote = await workshop.approveWorkshopQuotationNeon(issueQuote.id, {}, 901, executor);
    assert(issuedQuote.status === 'converted_to_order' && issuedQuote.documents.invoice.payment_status === 'unpaid'
      && issuedQuote.documents.order.billing_mode === 'approval_issue',
    'configured quotation approval issues an unpaid sales invoice atomically');
    await executor.execute(`UPDATE settings SET value='0' WHERE key='quotation_issue_documents'`);
    const rates = await workshop.updateWorkshopCostingRatesNeon({
      laborCentsPerHour: 12000, monthlyCapacityHours: 180, defaultTaxRateBps: 1400,
    }, 901, executor);
    assert(rates.laborCentsPerHour === 12000 && rates.monthlyCapacityHours === 180
      && rates.defaultTaxRateBps === 1400, 'workshop costing rates updated with audit');
    const template = await workshop.createWorkshopJobTemplateNeon({ label: 'Sheet cut', payload: {
      family: 'sheet', kerfMm: 3, rotationAllowed: true, parts: [{ name: 'Door', widthMm: 500, heightMm: 700, quantity: 2 }],
    } }, 901, executor);
    assert(template.code.startsWith('JOB-') && template.payload.parts[0].quantity === 2, 'workshop job template created');
    const templateVersion = await workshop.createWorkshopJobTemplateVersionNeon(template.code, {
      label: 'Sheet cut v2', payload: { ...template.payload, kerfMm: 4 },
    }, 901, executor);
    assert(templateVersion.version === 2 && templateVersion.payload.kerfMm === 4, 'workshop job template version created');
    const recipe = await workshop.createWorkshopRecipeNeon({ label: 'Basic sign', payload: { productCount: 1, cutComponents: [], consumables: [], operations: [] } }, 901, executor);
    assert(recipe.code.startsWith('RCP-') && recipe.payload.productCount === 1, 'workshop recipe created');
    assert((await workshop.listWorkshopRecipesNeon({}, executor)).some((item) => item.code === recipe.code), 'workshop recipes listed');
    await workshop.deactivateWorkshopRecipeNeon(recipe.code, 901, executor);
    assert(!(await workshop.listWorkshopRecipesNeon({}, executor)).some((item) => item.code === recipe.code), 'workshop recipe deactivated');

    // Batch 7: workshop procurement and Neon goods receipt stock accounting
    const purchaseRequest = await procurement.createPurchaseRequestNeon({
      workshopOrderId: cancelOrder.id, materialId: 90, requestedQuantity: 2, notes: 'PGlite procurement',
    }, 901, executor);
    assert(purchaseRequest.status === 'draft' && purchaseRequest.requested_quantity === 2, 'purchase request created in Neon');
    assert((await procurement.listPurchaseRequestsNeon({ workshopOrderId: cancelOrder.id }, executor))
      .some((row) => Number(row.id) === Number(purchaseRequest.id)), 'purchase requests filtered in Neon');
    const purchaseOrder = await procurement.createPurchaseOrderNeon({
      supplier: 'Neon Supplier', workshopOrderId: cancelOrder.id, expectedDate: '2026-12-25',
      items: [{ materialId: 90, purchaseRequestId: purchaseRequest.id, quantity: 3, unitCostCents: 500 }],
    }, 901, executor);
    assert(purchaseOrder.status === 'draft' && Number(purchaseOrder.total_cents) === 1500
      && Number(purchaseOrder.items.length) === 1, 'purchase order and lines created atomically');
    assert((await procurement.listPurchaseOrdersNeon({ status: 'draft' }, executor))
      .some((row) => Number(row.id) === Number(purchaseOrder.id)), 'purchase orders listed by status');
    const approvedPo = await procurement.approvePurchaseOrderNeon(purchaseOrder.id, 901, executor);
    assert(approvedPo.status === 'approved', 'purchase order approved with audit');
    await expectHttpError(procurement.approvePurchaseOrderNeon(purchaseOrder.id, 901, executor), 409,
      null, 'purchase order approval is state guarded');
    const materialBeforeReceipt = await executor.queryOne('SELECT stock, weighted_average_cost_cents, unit_cost_cents FROM materials WHERE id=90');
    const goodsReceipt = await procurement.createGoodsReceiptNeon({
      purchaseOrderId: purchaseOrder.id, operationId: 'a8e38bc5-8a2c-4af9-9fa2-3e6d36b14e6e',
      notes: 'PGlite receipt', items: [{ poItemId: purchaseOrder.items[0].id, quantityReceived: 3, quantityAccepted: 2, quantityRejected: 1 }],
    }, 901, executor);
    assert(goodsReceipt.status === 'confirmed' && goodsReceipt.items[0].quantity_accepted === 2, 'goods receipt accepted and rejected quantities recorded');
    const goodsReceiptReplay = await procurement.createGoodsReceiptNeon({
      purchaseOrderId: purchaseOrder.id, operationId: 'a8e38bc5-8a2c-4af9-9fa2-3e6d36b14e6e',
      notes: 'PGlite receipt', items: [{ poItemId: purchaseOrder.items[0].id, quantityReceived: 3, quantityAccepted: 2, quantityRejected: 1 }],
    }, 901, executor);
    assert(goodsReceiptReplay.idempotent === true, 'goods receipt retry is idempotent');
    const materialAfterReceipt = await executor.queryOne('SELECT stock, weighted_average_cost_cents FROM materials WHERE id=90');
    const priorUnitCost = Number(materialBeforeReceipt.weighted_average_cost_cents ?? materialBeforeReceipt.unit_cost_cents ?? 0);
    const expectedReceiptCost = Math.round((Number(materialBeforeReceipt.stock) * priorUnitCost
      + 2 * 500) / (Number(materialBeforeReceipt.stock) + 2));
    assert(Number(materialAfterReceipt.stock) === Number(materialBeforeReceipt.stock) + 2
      && Number(materialAfterReceipt.weighted_average_cost_cents) === expectedReceiptCost,
      `goods receipt updates stock and weighted average cost (beforeStock=${materialBeforeReceipt.stock}, beforeWeighted=${materialBeforeReceipt.weighted_average_cost_cents}, beforeUnit=${materialBeforeReceipt.unit_cost_cents}, expected=${expectedReceiptCost}, stock=${materialAfterReceipt.stock}, cost=${materialAfterReceipt.weighted_average_cost_cents})`);
    assert((await procurement.listGoodsReceiptsNeon({ purchaseOrderId: purchaseOrder.id }, executor)).length === 1,
      'goods receipts listed by purchase order');
    await executor.execute(`INSERT INTO treasury_entries(kind,category,amount_cents,created_by) VALUES('income','PGlite cash fixture',1000000,901)`);
    await executor.execute(`INSERT INTO quotation_cut_snapshots
      (quotation_id,version_number,kind,algorithm_version,input_fingerprint,price_fingerprint,stock_fingerprint,payload_json,created_by)
      VALUES($1,1,'approval','workshop-cost-compare.v1','input','price','stock',$2,901)`,
    [simpleQuote.id, JSON.stringify({ algorithmVersion: 'workshop-cost-compare.v1' })]);
    const expensePayload = { operationId: '1d08c92f-e90c-4c84-a4f5-70fc8dadbb51', orderId: convertedSimpleQuote.orderId,
      category: 'finishing', amountCents: 1200, reference: 'PGlite finishing', notes: 'test expense' };
    const serviceExpense = await workshopServiceExpenses.createWorkshopServiceExpenseNeon(expensePayload, 901, executor);
    assert(serviceExpense.link.category === 'finishing' && serviceExpense.entry.kind === 'expense'
      && Number(serviceExpense.entry.amount_cents) === 1200, 'workshop service expense atomically debits treasury and links to the order');
    const serviceExpenseReplay = await workshopServiceExpenses.createWorkshopServiceExpenseNeon(expensePayload, 901, executor);
    assert(serviceExpenseReplay.link.id === serviceExpense.link.id
      && (await executor.queryOne("SELECT COUNT(*)::int AS count FROM treasury_entries WHERE category='workshop-service:finishing'")).count === 1,
    'workshop service expense retries return the prior operation without duplicating cash entries');
    assert((await workshopServiceExpenses.getWorkshopServiceExpenseOperationNeon(expensePayload.operationId, 901, executor))
      .response.link.id === serviceExpense.link.id, 'workshop expense operation can be recovered by its actor');
    const noTransportExpense = await workshopServiceExpenses.confirmNoWorkshopServiceExpenseNeon({
      operationId: '2d08c92f-e90c-4c84-a4f5-70fc8dadbb51', orderId: convertedSimpleQuote.orderId, category: 'transport',
    }, 901, executor);
    await expectHttpError(workshopServiceExpenses.confirmNoWorkshopServiceExpenseNeon({
      operationId: '3d08c92f-e90c-4c84-a4f5-70fc8dadbb51', orderId: convertedSimpleQuote.orderId, category: 'transport',
    }, 901, executor), 409, null, 'duplicate no-expense confirmation is rejected');
    const transportExpense = await workshopServiceExpenses.createWorkshopServiceExpenseNeon({
      operationId: '4d08c92f-e90c-4c84-a4f5-70fc8dadbb51', orderId: convertedSimpleQuote.orderId,
      category: 'transport', amountCents: 800,
    }, 901, executor);
    assert(Boolean((await executor.queryOne('SELECT revoked_at FROM workshop_service_no_expense_confirmations WHERE id=$1',
      [noTransportExpense.confirmation.id])).revoked_at), 'adding a recorded expense revokes prior no-expense confirmation');
    const unlinkedEntry = Number((await executor.queryOne(`INSERT INTO treasury_entries(kind,category,amount_cents,created_by)
      VALUES('expense','miscellaneous',500,901) RETURNING id`)).id);
    const linkedExisting = await workshopServiceExpenses.linkExistingWorkshopServiceExpenseNeon({
      operationId: '5d08c92f-e90c-4c84-a4f5-70fc8dadbb51', orderId: convertedSimpleQuote.orderId,
      category: 'installation', treasuryEntryId: unlinkedEntry,
    }, 901, executor);
    assert(linkedExisting.link.treasury_entry_id === unlinkedEntry
      && (await workshopServiceExpenses.listUnlinkedWorkshopServiceExpensesNeon(convertedSimpleQuote.orderId, executor))
        .every((row) => Number(row.id) !== unlinkedEntry), 'existing eligible expense links to an order and disappears from unlinked results');
    const reversedLink = await workshopServiceExpenses.reverseWorkshopServiceExpenseLinkNeon(linkedExisting.link.id, {
      operationId: '6d08c92f-e90c-4c84-a4f5-70fc8dadbb51', reason: 'incorrect category',
    }, 901, executor);
    assert(reversedLink.reversed && (await workshopServiceExpenses.listUnlinkedWorkshopServiceExpensesNeon(convertedSimpleQuote.orderId, executor))
      .some((row) => Number(row.id) === unlinkedEntry), 'reversing an expense link makes the direct expense available again');
    const noInstallExpense = await workshopServiceExpenses.confirmNoWorkshopServiceExpenseNeon({
      operationId: '7d08c92f-e90c-4c84-a4f5-70fc8dadbb51', orderId: convertedSimpleQuote.orderId, category: 'installation',
    }, 901, executor);
    const revokedNoExpense = await workshopServiceExpenses.revokeNoWorkshopServiceExpenseConfirmationNeon(
      noInstallExpense.confirmation.id, { operationId: '8d08c92f-e90c-4c84-a4f5-70fc8dadbb51', reason: 'recheck' }, 901, executor);
    assert(revokedNoExpense.revoked, 'no-expense confirmation can be revoked with a reason');
    await expectHttpError(workshopServiceExpenses.createWorkshopServiceExpenseNeon({
      ...expensePayload, operationId: '9d08c92f-e90c-4c84-a4f5-70fc8dadbb51', amountCents: 100000000,
    }, 901, executor), 409, null, 'workshop service expense enforces available treasury cash');
    const cashPurchase = await procurement.cashPurchaseNeon({
      materialId: 90, quantity: 1, unitCostCents: 200, supplier: 'Direct supplier',
      workshopOrderId: cancelOrder.id, operationId: '058ad1fd-fb4e-400e-a9a4-6ad83968fd46',
    }, 901, executor);
    assert(cashPurchase.success && cashPurchase.totalCostCents === 200 && cashPurchase.invoiceId > 0,
      'direct cash purchase creates matched paid invoice and receipt');
    const cashPurchaseReplay = await procurement.cashPurchaseNeon({
      materialId: 90, quantity: 1, unitCostCents: 200, supplier: 'Direct supplier',
      workshopOrderId: cancelOrder.id, operationId: '058ad1fd-fb4e-400e-a9a4-6ad83968fd46',
    }, 901, executor);
    assert(cashPurchaseReplay.idempotent === true && cashPurchaseReplay.invoiceId === cashPurchase.invoiceId,
      'direct cash purchase retry is idempotent');

    const costing = await getWorkshopOrderCostingNeon(workshopOrder.id, executor);
    assert(costing.salesInvoiceCount === 1 && costing.invoicedNetSalesCents === 250000 && costing.totalLaborMinutes === 30,
      'order costing reads invoiced sales and recorded labor');
    const closeout = await getWorkshopOrderCostingNeon(convertedSimpleQuote.orderId, executor);
    assert(closeout.closeout.actual.lines.find((line) => line.code === 'finishing')?.amountCents === 1200
      && !closeout.closeout.actual.complete, 'closeout reports recorded service expenses and keeps incomplete costs open');
    const trace = await getWorkshopOrderTraceNeon(cancelOrder.id, executor);
    assert(trace.procurement.purchaseOrders.some((po) => Number(po.id) === purchaseOrder.id && po.receipts.length === 1)
      && trace.procurement.supplierInvoices.some((invoice) => Number(invoice.id) === cashPurchase.invoiceId && invoice.payments.length === 1),
    'order trace connects purchase order receipts and supplier invoice payments');
    await expectHttpError(getWorkshopOrderTraceNeon(999999, executor), 404, null, 'order trace rejects missing orders');
    const sheet = await executor.queryOne(`INSERT INTO secondary_warehouse_offcuts
      (material_id,name,dimensions,quantity,unit,unit_cost_cents,tag_code,material_kind,length_mm,width_mm,valuation_status)
      VALUES(90,'PGlite sheet','500x400',2,'piece',300,'CUT-TEST-SHEET','sheet',400,500,'documented') RETURNING id`);
    const sheetId = Number(sheet.id);
    await executor.execute('UPDATE workshop_orders SET production_gate_version = 0 WHERE id = $1', [convertedSimpleQuote.orderId]);
    const cutMaterial = await executor.queryOne('SELECT code FROM materials WHERE id = 90');
    const cutPayload = {
      algorithmVersion: 'workshop-cost-compare.v1',
      inputs: { stockSnapshot: { sources: [{ id: sheetId, tagCode: 'CUT-TEST-SHEET', code: cutMaterial.code,
        snapshotDimensions: '500x400', widthMm: 500, lengthMm: 400, availableQuantity: 2, unitValueCents: 300 }] } },
      plan: { actual: { cutPlan: { sources: [{ kind: 'remnant', index: 0, unitsIssued: 1, remnants: [{ widthMm: 200, heightMm: 180 }] }] } } },
    };
    await executor.execute(`INSERT INTO quotation_cut_snapshots
      (quotation_id,version_number,kind,algorithm_version,input_fingerprint,price_fingerprint,stock_fingerprint,payload_json,created_by)
      VALUES($1,2,'approval','workshop-cost-compare.v1','input','price','stock',$2,901)`, [simpleQuote.id, JSON.stringify(cutPayload)]);
    const measured = { returns: [{ offcutId: sheetId, remnants: [{ widthMm: 180, heightMm: 170 }] }] };
    const cutOrderId = convertedSimpleQuote.orderId;
    await expectHttpError(workshop.confirmWorkshopCutPlanReturnsNeon(cutOrderId, measured, 901, executor),
      409, 'CUT_PLAN_OFFCUT_ISSUE_REQUIRED', 'returns require the actual issue transaction');
    await workshop.confirmWorkshopCutPlanOffcutsNeon(cutOrderId, 901, executor);
    await expectHttpError(workshop.confirmWorkshopCutPlanReturnsNeon(cutOrderId, {
      returns: [{ offcutId: sheetId, remnants: [{ widthMm: 201, heightMm: 180 }] }],
    }, 901, executor), 409, 'CUT_PLAN_RETURN_EXCEEDS_APPROVED_PLAN', 'overstated measured area is rejected');
    const measure = await workshop.confirmWorkshopCutPlanReturnsNeon(cutOrderId, measured, 901, executor);
    assert(measure.results[0].pendingWarehouseReturn && measure.results[0].measuredRemnants[0].parentOffcutId === sheetId,
      'measured remainder waits for warehouse valuation and preserves its source');
    const measureReplay = await workshop.confirmWorkshopCutPlanReturnsNeon(cutOrderId, measured, 901, executor);
    assert(measureReplay.idempotent && (await workshop.getWorkshopCutPlanOffcutStatusNeon(cutOrderId, executor)).allReturnsMeasured,
      'measured return replay preserves the operation and status');
    await executor.execute(`INSERT INTO materials(id, code, name, unit, stock, unit_cost_cents,
      weighted_average_cost_cents, width_mm, height_mm, thickness_mm, family, type)
      VALUES (990, 'CUT-PG', 'Cut fixture', 'sheet', 1, 10000, 10000, 2000, 1000, 18, 'wood', 'MDF')`);
    const comparisonInput = { clientId: Number(anyClient.id), title: 'Live cut-plan quote', productType: 'dimension_pricing',
      cutPlan: {
        rateSnapshot: { provenance: { transport: { valueCents: 0, source: 'manual-entry' } } },
        catalogSnapshot: { cutting: { kerfMm: 3, rotationAllowed: false }, materials: [{ code: 'CUT-PG' }] },
        stockSnapshot: { sources: [{ code: 'CUT-PG', kind: 'sheet' }] },
        itemLines: [{ quantity: 1, part: { code: 'CUT-PG', widthMm: 2000, heightMm: 1000,
          family: 'wood', materialType: 'MDF', thicknessMm: 18 } }],
        comparison: { manualTransportCostCents: 0, installEnabled: false, finishingQuantity: 0, marginBps: 2500 },
      },
    };
    const comparisonPreview = await workshop.estimateWorkshopQuotationNeon(comparisonInput, executor);
    assert(comparisonPreview.ready && comparisonPreview.totalCostCents === 10000, 'comparison preview fills live material price and geometry');
    const comparisonQuote = await workshop.createWorkshopQuotationNeon(comparisonInput, 901, executor);
    assert(comparisonQuote.cutSnapshots[0].payload.plan.actual.costCents === 10000, 'comparison quote stores estimate inputs and cost');
    await executor.execute("UPDATE materials SET weighted_average_cost_cents = 12000 WHERE code = 'CUT-PG'");
    await expectHttpError(workshop.approveWorkshopQuotationNeon(comparisonQuote.id, {}, 901, executor),
      409, 'QUOTATION_ESTIMATE_STALE', 'approval blocks stale cut-plan prices');
    const comparisonApproved = await workshop.approveWorkshopQuotationNeon(comparisonQuote.id, { overrideReason: 'Keep quoted price' }, 901, executor);
    assert(comparisonApproved.status === 'approved' && comparisonApproved.cutSnapshots[0].kind === 'approval'
      && comparisonApproved.cutSnapshots[0].stale && comparisonApproved.cutSnapshots[0].overrideReason === 'Keep quoted price',
    'approval saves a separately recorded override and preserves the original estimate');
    const pieceRecipe = await workshop.createWorkshopRecipeNeon({ label: 'Catalog cut', payload: {
      productCount: 1, cutComponents: [{ name: 'Panel', materialCode: 'CUT-PG', widthMm: 2000, heightMm: 1000 }],
      consumables: [], operations: [], transport: { manualCostCents: 0 },
    } }, 901, executor);
    const pieceInput = { clientId: Number(anyClient.id), title: 'Neon catalog-only piece', productType: 'piece_calculator',
      calculator: { recipeCode: pieceRecipe.code, recipeVersion: pieceRecipe.version, transport: { manualCostCents: 0 } } };
    const piecePreview = await workshop.estimateWorkshopQuotationNeon(pieceInput, executor);
    assert(piecePreview.ready && piecePreview.recipe.code === pieceRecipe.code && piecePreview.referenceMaterialCostCents === 12000,
      `piece preview reads recipe, live materials and rates: ${JSON.stringify(piecePreview.blockers)}`);
    const pieceQuote = await workshop.createWorkshopQuotationNeon(pieceInput, 901, executor);
    assert(pieceQuote.inventory_mode === 'catalog_only' && pieceQuote.cutSnapshots[0].kind === 'estimate',
      'the piece calculator saves its quote and manufacturing snapshot');
    const pieceApproved = await workshop.approveWorkshopQuotationNeon(pieceQuote.id, {}, 901, executor);
    const pieceOrder = await workshop.convertWorkshopQuotationToOrderNeon(pieceQuote.id, {}, 901, executor);
    assert(pieceApproved.status === 'approved' && (await workshop.getWorkshopOrderNeon(pieceOrder.orderId, executor)).inventory_mode === 'catalog_only',
      'piece quotation approval and conversion preserve catalog-only inventory mode');
    const workshopProfitability = await workshop.getWorkshopProfitabilitySummaryNeon(executor);
    assert(workshopProfitability.orders.some((row) => row.orderId === workshopOrder.id && row.totalCostCents > 0)
      && workshopProfitability.productionMetrics.sampleCount >= 2
      && workshopProfitability.productionMetrics.onTimeReadiness.sampleCount >= 1,
    'workshop profitability includes order costs, production comparison samples and readiness');
    await executor.execute("UPDATE maintenance_orders SET status='archived',archive_month='2026-12',archived_at=CURRENT_TIMESTAMP WHERE id=21");
    await executor.execute("UPDATE maintenance_cards SET status='completed',reason_id=$1,reason_ids_json=$2 WHERE id=$3",
      [reviewReason.id, JSON.stringify([Number(reviewReason.id)]), repCard.id]);
    const reportFilters = { month: '2026-12', reasonId: Number(reviewReason.id) };
    const analysisRecords = await maintenanceAnalysis.getMaintenanceAnalysisRecordsNeon(reportFilters, executor);
    assert(analysisRecords.some((record) => record.card_id === Number(repCard.id)
      && record.status === 'archived' && record.maintenance_lines.some((line) => line.reasonId === Number(reviewReason.id)
        && line.quantity === 3 && line.quantityProvenance === 'admin_correction')),
    'maintenance analysis records retain archived service, filter by reason, and read line quantity snapshots');
    const areaAnalysis = await maintenanceAnalysis.getMaintenanceAreaAnalysisNeon(reportFilters, executor);
    assert(areaAnalysis.some((area) => area.area === 'East' && area.completed_count >= 1
      && area.missing_count === area.total_count - area.completed_count),
    'maintenance area analysis matches archived completed cards against the active machine register');
    const analysisWorkbook = buildMaintenanceAnalysisWorkbook(reportFilters, undefined, { records: analysisRecords });
    assert(Buffer.isBuffer(analysisWorkbook) && analysisWorkbook.byteLength > 0,
      'maintenance analysis Excel workbook accepts records read from Neon');
    const reclassifiedMaintenance = await setOrderArchiveMonthNeon('maintenance', 21,
      { archiveMonth: '2026-11' }, 901, executor);
    assert(reclassifiedMaintenance.archive_month === '2026-11',
      'maintenance archive month can be changed by an administrator in Neon');
    await expectHttpError(setOrderArchiveMonthNeon('maintenance', 21,
      { archiveMonth: '2026-13' }, 901, executor), 400, null,
    'invalid maintenance archive month rejected');
    const reopenedMaintenance = await maintMod.unarchiveMaintenanceOrderNeon(21, 901, executor);
    assert(reopenedMaintenance.status === 'in_progress' && reopenedMaintenance.archived_at === null
      && reopenedMaintenance.archive_month === '2026-11',
    'maintenance order unarchives while retaining its selected archive month');
    const unarchiveAudit = await executor.queryOne(`SELECT action,old_values_json,new_values_json FROM audit_log
      WHERE action='unarchive_order' AND entity_id=$1 ORDER BY id DESC LIMIT 1`, [String(21)]);
    assert(unarchiveAudit?.action === 'unarchive_order'
      && JSON.parse(unarchiveAudit.old_values_json).status === 'archived'
      && JSON.parse(unarchiveAudit.new_values_json).status === 'in_progress',
    'maintenance unarchive action records its audit transition in Neon');
    const machineWorkbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(machineWorkbook, XLSX.utils.json_to_sheet([
      { code: 'REP-PG-MACHINE', name_ar: 'ماكينة مستوردة', name_en: 'Imported Machine', area: 'East' },
      { code: 'PG-IMPORT-NEW', name_ar: 'ماكينة جديدة', name_en: '', area: 'North' },
      { code: 'PG-IMPORT-NEW', name_ar: 'تكرار', name_en: '', area: 'North' },
      { code: 'INVALID CODE', name_ar: 'بيانات غير صالحة', name_en: '', area: 'North' },
    ]), 'Machines');
    const machineImportFile = { buffer: XLSX.write(machineWorkbook, { bookType: 'xlsx', type: 'buffer' }) };
    const ensuredFolders = [];
    const importedMachines = await machineImports.importMachinesNeon(machineImportFile, 901, executor,
      async (path) => ensuredFolders.push(path));
    const updatedImportedMachine = await executor.queryOne('SELECT id,name_ar,name_en,area,active,deleted_at FROM machines WHERE id=$1', [machine.id]);
    assert(importedMachines.added === 1 && importedMachines.updated === 1 && importedMachines.skipped === 2
      && Number(updatedImportedMachine.id) === Number(machine.id) && updatedImportedMachine.name_ar === 'ماكينة مستوردة'
      && updatedImportedMachine.area === 'East' && ensuredFolders.includes('Machines/PG-IMPORT-NEW')
      && ensuredFolders.includes('Areas/North'),
    'maintenance machine import preserves business IDs, restores/upserts rows, skips duplicates, and prepares Drive folders');
    const routeBase = Date.now();
    const routeStartedAt = new Date(routeBase - 4 * 60_000).toISOString();
    const routeCapturedAt = new Date(routeBase - 2 * 60_000).toISOString();
    const dutyRoute = await executor.queryOne(`INSERT INTO rep_duty_sessions(rep_user_id,started_at)
      VALUES($1,$2) RETURNING id`, [repUserId, routeStartedAt]);
    const routeVisit = await executor.queryOne(`INSERT INTO rep_visits(visit_uuid,rep_user_id,order_id,card_id,machine_id,
        order_code,machine_code,region_name,payload_sha256,status,captured_at,location_json,staging_path,final_path)
      VALUES('verify-neon-machine-route',$1,21,$2,$3,'M-21','REP-PG-MACHINE','East',$4,'completed',$5,$6,'Areas/.incoming/route','Areas/East/route')
      RETURNING id`, [repUserId, repCard.id, machine.id, 'a'.repeat(64), routeCapturedAt,
      JSON.stringify({ latitude: 30.001, longitude: 31.002, accuracy: 8 })]);
    await executor.execute(`INSERT INTO rep_location_breadcrumbs(user_id,duty_session_id,work_date,latitude,longitude,
      accuracy,speed,recorded_at) VALUES($1,$2,$3,30.000,31.000,8,1,$4),($1,$2,$3,30.001,31.001,7,2,$5)`,
    [repUserId, dutyRoute.id, routeStartedAt.slice(0, 10), new Date(routeBase - 150_000).toISOString(), new Date(routeBase - 90_000).toISOString()]);
    const neonMachineRoute = await maintenanceMachineRoute.getMachineOrCardRouteNeon({
      cardId: repCard.id, visitId: routeVisit.id, dutySessionId: dutyRoute.id,
    }, executor);
    assert(neonMachineRoute.machine.coordinateStatus === 'approved' && neonMachineRoute.context.visitId === Number(routeVisit.id)
      && neonMachineRoute.context.representativeId === repUserId && neonMachineRoute.arrivalPoint.accuracy === 8
      && neonMachineRoute.summary.pointCount === 2 && neonMachineRoute.summary.distanceMeters > 100,
    'maintenance Neon route resolves approved location, visit arrival, duty breadcrumbs, and distance summary');
    console.log(`[verify-neon] all ${passed} assertions passed`);
  } finally {
    await database.close();
  }
}

main().catch((error) => {
  console.error('[verify-neon] failed:', error.stack || error.message, '\nSQL:\n' + (error.sql ?? '(none)'));
  process.exitCode = 1;
});
