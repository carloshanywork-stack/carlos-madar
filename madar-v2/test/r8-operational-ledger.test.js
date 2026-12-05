import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-operational-ledger-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'acceptance.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.MADAR_V2_JWT_SECRET = 'operational-ledger-isolated-test-secret-2026';
process.env.NODE_ENV = 'test';

const [databaseModule, init, ledger, operational, invoices, employees, warehouse, procurement] = await Promise.all([
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/finance/ledger.service.js'),
  import('../server/modules/finance/operational-ledger.service.js'),
  import('../server/modules/finance/invoices.service.js'),
  import('../server/modules/employees/service.js'),
  import('../server/modules/warehouse/service.js'),
  import('../server/modules/workshop/procurement.service.js'),
]);

const database = databaseModule.createConnection(process.env.MADAR_V2_DATABASE_PATH);
init.initializeDatabase({ database, initialAdminPassword: '' });
const actorId = Number(database.prepare(`
  INSERT INTO users (username, password_hash, full_name, role)
  VALUES ('operational-ledger-actor', 'test-only', 'Operational Ledger Test', 'admin')
`).run().lastInsertRowid);

after(() => {
  if (database.open) database.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

function makeAccount(code) {
  return Number(database.prepare(`INSERT INTO accounts (code, name, account_type) VALUES (?, ?, 'asset')`)
    .run(code, `اختبار ${code}`).lastInsertRowid);
}

function invoiceLineCount() {
  return Number(database.prepare("SELECT COUNT(*) AS count FROM invoices WHERE kind = 'purchase'").get().count);
}

function journalTotals() {
  return database.prepare(`
    SELECT COUNT(*) AS entries,
      COALESCE(SUM(CASE WHEN total_debit_cents = total_credit_cents THEN 0 ELSE 1 END), 0) AS unbalanced
    FROM journal_entries
  `).get();
}

test('operational sources post balanced and idempotent journals and roll back with failed posting steps', () => {
  assert.equal(operational.isOperationalLedgerEnabled(database), false);
  assert.equal(operational.listOperationalLedgerConfiguration(database).readyToEnable, false);

  const accountIds = new Map();
  const establishedCashId = Number(database.prepare(`
    SELECT account_id FROM account_mappings WHERE mapping_key = 'treasury_cash' AND approved = 1
  `).get().account_id);
  let accountNumber = 1;
  let firstMapping = true;
  for (const event of operational.OPERATIONAL_LEDGER_EVENTS) {
    for (const line of event.lines) {
      const key = `${event.key}:${line.key}`;
      const accountId = line.key === 'treasury_cash'
        ? establishedCashId
        : makeAccount(`T-${String(accountNumber++).padStart(3, '0')}`);
      accountIds.set(key, accountId);
      operational.saveOperationalLedgerMapping({
        eventKey: event.key,
        lineKey: line.key,
        accountId,
        effectiveFrom: '2026-01-01',
        approvalSource: firstMapping ? '' : 'TEST ONLY · synthetic approval reference',
      }, actorId, database);
      firstMapping = false;
    }
  }

  assert.throws(() => operational.saveOperationalLedgerMapping({
    eventKey: 'supplier_payment', lineKey: 'treasury_cash', accountId: makeAccount('T-WRONG-CASH'),
    effectiveFrom: '2026-01-01', approvalSource: 'TEST ONLY · invalid alternate cash mapping',
  }, actorId, database), /must reuse the approved treasury_cash account mapping/);

  assert.equal(operational.listOperationalLedgerConfiguration(database).readyToEnable, false,
    'a missing approval reference keeps the configuration unavailable');
  assert.throws(() => operational.setOperationalLedgerEnabled(true, actorId, database),
    (error) => error.apiCode === 'LEDGER_MAPPINGS_INCOMPLETE');
  operational.saveOperationalLedgerMapping({
    eventKey: 'supplier_invoice',
    lineKey: 'inventory',
    accountId: accountIds.get('supplier_invoice:inventory'),
    effectiveFrom: '2026-01-01',
    approvalSource: 'TEST ONLY · synthetic approval reference',
  }, actorId, database);
  const decemberInventoryId = makeAccount('T-INV-DEC');
  operational.saveOperationalLedgerMapping({
    eventKey: 'supplier_invoice', lineKey: 'inventory', accountId: decemberInventoryId,
    effectiveFrom: '2026-12-01', approvalSource: 'TEST ONLY · December mapping fixture',
  }, actorId, database);
  const novemberConfiguration = operational.listOperationalLedgerConfiguration(database, '2026-11-30');
  const decemberConfiguration = operational.listOperationalLedgerConfiguration(database, '2026-12-02');
  assert.equal(novemberConfiguration.mappings.find((mapping) => mapping.eventKey === 'supplier_invoice'
    && mapping.lineKey === 'inventory').accountId, accountIds.get('supplier_invoice:inventory'));
  assert.equal(decemberConfiguration.mappings.find((mapping) => mapping.eventKey === 'supplier_invoice'
    && mapping.lineKey === 'inventory').accountId, decemberInventoryId);
  operational.setOperationalLedgerEnabled(true, actorId, database);
  assert.equal(operational.isOperationalLedgerEnabled(database), true);

  const materialId = Number(database.prepare(`
    INSERT INTO materials (code, name, unit, stock, unit_cost_cents, active)
    VALUES ('LEDGER-MAT', 'خامة اختبار', 'piece', 10, 100, 1)
  `).run().lastInsertRowid);

  const roundedOrder = procurement.createPurchaseOrder({
    supplier: 'مورد تقريب اختبار',
    items: [{ materialId, quantity: 1.005, unitCostCents: 100 }],
  }, actorId, database);
  assert.equal(roundedOrder.total_cents, 101, 'decimal quantities round to cents from their decimal representation');
  const purchaseOrderCount = Number(database.prepare('SELECT COUNT(*) AS count FROM purchase_orders').get().count);
  assert.throws(() => procurement.createPurchaseOrder({
    supplier: 'مورد إجمالي غير آمن',
    items: [{ materialId, quantity: Number.MAX_SAFE_INTEGER, unitCostCents: Number.MAX_SAFE_INTEGER }],
  }, actorId, database), (error) => error.status === 400);
  assert.equal(Number(database.prepare('SELECT COUNT(*) AS count FROM purchase_orders').get().count), purchaseOrderCount,
    'an unsafe purchase order total must not be persisted');
  const stockBeforeUnsafeCashPurchase = Number(database.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock);
  const treasuryCountBeforeUnsafeCashPurchase = Number(database.prepare('SELECT COUNT(*) AS count FROM treasury_entries').get().count);
  assert.throws(() => procurement.cashPurchase({
    supplier: 'مورد نقدي بإجمالي غير آمن',
    materialId,
    quantity: Number.MAX_SAFE_INTEGER,
    unitCostCents: Number.MAX_SAFE_INTEGER,
  }, actorId, database), (error) => error.status === 400);
  assert.equal(Number(database.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock),
    stockBeforeUnsafeCashPurchase);
  assert.equal(Number(database.prepare('SELECT COUNT(*) AS count FROM treasury_entries').get().count),
    treasuryCountBeforeUnsafeCashPurchase);

  const unsafeMatchedOrderId = Number(database.prepare(`
    INSERT INTO purchase_orders (po_code, supplier, status, total_cents, created_by)
    VALUES ('LEDGER-PO-UNSAFE', 'مورد إجمالي غير آمن', 'approved', 0, ?)
  `).run(actorId).lastInsertRowid);
  database.prepare(`INSERT INTO purchase_order_items
    (purchase_order_id, material_id, quantity, unit_cost_cents, line_total_cents, received_quantity)
    VALUES (?, ?, ?, ?, 0, 0)`)
    .run(unsafeMatchedOrderId, materialId, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const invoiceCountBeforeUnsafeMatch = invoiceLineCount();
  assert.throws(() => invoices.createMatchedPurchaseInvoice({ purchaseOrderId: unsafeMatchedOrderId }, actorId, database),
    (error) => error.status === 400);
  assert.equal(invoiceLineCount(), invoiceCountBeforeUnsafeMatch,
    'an unsafe matched invoice total must not create an invoice');

  database.prepare(`INSERT INTO treasury_entries (kind, category, amount_cents, reference)
    VALUES ('income', 'TEST ONLY', 10000000, 'TEST ONLY')`).run();
  const purchasePayload = {
    supplier: 'مورد اختبار',
    items: [{ materialId, quantity: 5, unitCostCents: 200 }],
    operationId: randomUUID(),
  };
  const invoice = invoices.createPurchaseInvoice(purchasePayload, actorId, database);
  const invoiceRetry = invoices.createPurchaseInvoice(purchasePayload, actorId, database);
  assert.equal(invoice.id, invoiceRetry.id);
  assert.equal(invoiceRetry.idempotent, true);
  assert.equal(invoices.getPurchaseInvoiceOperation(purchasePayload.operationId, actorId, database).invoice.id, invoice.id);
  assert.equal(database.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock, 15);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM journal_entries WHERE source_key = ?')
    .get(`supplier_invoice:${invoice.id}`).count, 1);

  const paymentPayload = { amountCents: 300, notes: 'سداد اختبار', operationId: randomUUID() };
  const payment = invoices.recordPurchasePayment(invoice.id, paymentPayload, actorId, database);
  const paymentRetry = invoices.recordPurchasePayment(invoice.id, paymentPayload, actorId, database);
  assert.equal(paymentRetry.idempotent, true);
  assert.equal(paymentRetry.treasuryEntry.id, payment.treasuryEntry.id);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM journal_entries WHERE source_type = 'supplier_payment'").get().count, 1);

  const purchaseOrderId = Number(database.prepare(`
    INSERT INTO purchase_orders (po_code, supplier, status, total_cents, created_by)
    VALUES ('LEDGER-PO-1', 'مورد أمر شراء اختبار', 'approved', 1000, ?)
  `).run(actorId).lastInsertRowid);
  database.prepare(`INSERT INTO purchase_order_items
    (purchase_order_id, material_id, quantity, unit_cost_cents, line_total_cents, received_quantity)
    VALUES (?, ?, 2, 500, 1000, 2)`).run(purchaseOrderId, materialId);
  const matchedInvoice = invoices.createMatchedPurchaseInvoice({ purchaseOrderId }, actorId, database);
  const matchedInvoiceRetry = invoices.createMatchedPurchaseInvoice({ purchaseOrderId }, actorId, database);
  assert.equal(matchedInvoiceRetry.id, matchedInvoice.id);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM journal_entries WHERE source_type = 'supplier_invoice'").get().count, 2);

  const employeeId = Number(database.prepare(`
    INSERT INTO employees (name, department, base_salary_cents, can_login, active)
    VALUES ('موظف اختبار', 'Workshop', 100000, 0, 1)
  `).run().lastInsertRowid);
  const advance = employees.createEmployeeAdvance(employeeId, {
    month: '2026-12', amountCents: 5000, notes: 'سلفة اختبار',
  }, actorId, database);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM journal_entries WHERE source_key = ?')
    .get(`salary_advance:${advance.id}`).count, 1);
  const payroll = employees.finalizePayroll({ month: '2026-12' }, actorId, database);
  assert.equal(payroll.finalized, true);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM journal_entries WHERE source_type = 'payroll_accrual'").get().count, 1);
  employees.disbursePayroll({ month: '2026-12' }, actorId, database);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM journal_entries WHERE source_type = 'payroll_disbursement'").get().count, 1);
  assert.throws(() => employees.disbursePayroll({ month: '2026-12' }, actorId, database), /already been disbursed/i);

  const clientId = Number(database.prepare("INSERT INTO clients (code, name) VALUES ('LEDGER-C1', 'عميل اختبار')")
    .run().lastInsertRowid);
  const orderId = Number(database.prepare(`
    INSERT INTO workshop_orders
      (order_code, client_id, product_name, machine_type, status, production_gate_version, production_started_at)
    VALUES ('LEDGER-ORDER-1', ?, 'منتج اختبار', 'manual', 'in_production', 1, CURRENT_TIMESTAMP)
  `).run(clientId).lastInsertRowid);
  const issue = warehouse.issueMaterial({
    workshopOrderId: orderId, sourceWarehouse: 'main', materialId, quantity: 2,
  }, actorId, database);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM journal_entries WHERE source_key = ?')
    .get(`material_to_wip:movement:${issue.movementId}`).count, 1);
  const returned = warehouse.returnMaterial({
    workshopOrderId: orderId, targetWarehouse: 'main', materialId, quantity: 1,
  }, actorId, database);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM journal_entries WHERE source_key = ?')
    .get(`material_return_from_wip:movement:${returned.movementId}`).count, 1);
  database.prepare("UPDATE workshop_orders SET status = 'ready' WHERE id = ?").run(orderId);
  assert.equal(operational.listPendingWorkshopMaterialCost(database)[0].materialCostCents, 200);
  const release = operational.releaseWorkshopMaterialCost(orderId, { actorId, entryDate: '2026-12-02' }, database);
  const releaseRetry = operational.releaseWorkshopMaterialCost(orderId, { actorId, entryDate: '2026-12-02' }, database);
  assert.equal(releaseRetry.idempotent, true);
  assert.equal(releaseRetry.id, release.id);
  assert.equal(operational.listPendingWorkshopMaterialCost(database).length, 0);

  assert.equal(journalTotals().unbalanced, 0, 'every posted event must have equal persisted debit and credit');
  assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM (
    SELECT source_key FROM journal_entries GROUP BY source_key HAVING COUNT(*) > 1
  )`).get().count, 0, 'each operational source key may be posted only once');

  const stockBeforeFailure = database.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock;
  const invoiceCountBeforeFailure = invoiceLineCount();
  database.exec(`CREATE TRIGGER fail_operational_journal_line BEFORE INSERT ON journal_lines
    WHEN NEW.description = 'مخزون المواد' BEGIN SELECT RAISE(ABORT, 'injected journal-line failure'); END`);
  assert.throws(() => invoices.createPurchaseInvoice({
    supplier: 'مورد فشل الترحيل',
    items: [{ materialId, quantity: 3, unitCostCents: 250 }],
    operationId: randomUUID(),
  }, actorId, database), /injected journal-line failure/);
  database.exec('DROP TRIGGER fail_operational_journal_line');
  assert.equal(database.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock, stockBeforeFailure);
  assert.equal(invoiceLineCount(), invoiceCountBeforeFailure);

  const mapping = decemberInventoryId;
  operational.saveOperationalLedgerMapping({
    eventKey: 'supplier_invoice', lineKey: 'inventory', accountId: null,
    effectiveFrom: '2026-12-02', approvalSource: '',
  }, actorId, database);
  const invoiceCountBeforeMissingMap = invoiceLineCount();
  assert.throws(() => invoices.createPurchaseInvoice({
    supplier: 'مورد بلا ربط',
    items: [{ materialId, quantity: 1, unitCostCents: 250 }],
    operationId: randomUUID(),
  }, actorId, database), (error) => error.apiCode === 'LEDGER_ACCOUNT_NOT_CONFIGURED');
  assert.equal(invoiceLineCount(), invoiceCountBeforeMissingMap);
  assert.equal(database.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock, stockBeforeFailure);
  operational.saveOperationalLedgerMapping({
    eventKey: 'supplier_invoice', lineKey: 'inventory', accountId: mapping,
    effectiveFrom: '2026-12-02', approvalSource: 'TEST ONLY · synthetic approval reference',
  }, actorId, database);

  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  ledger.closeAccountingPeriod(month, { actorId, reason: 'TEST ONLY · closed period rollback probe' }, database);
  const invoiceCountBeforeClosedPeriod = invoiceLineCount();
  assert.throws(() => invoices.createPurchaseInvoice({
    supplier: 'مورد بفترة مقفلة',
    items: [{ materialId, quantity: 1, unitCostCents: 250 }],
    operationId: randomUUID(),
  }, actorId, database), (error) => error.apiCode === 'ACCOUNTING_PERIOD_CLOSED');
  assert.equal(invoiceLineCount(), invoiceCountBeforeClosedPeriod);
  assert.equal(database.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock, stockBeforeFailure);
});
