import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import {
  cancelSalesInvoice, collectSalesPayment, issueAdditionalSalesInvoice,
  generateOverdueSalesReminders, issueSalesInvoice, listCustomerSalesStatement,
  revisePaidSalesInvoice
} from '../../src/finance/sales-invoice-service.mjs';
import { listSalesInvoicesOverview } from '../../src/dashboard/overview-query-service.mjs';
import {
  buildSalesInvoiceHtml, getSalesInvoiceDocument, listSalesInvoiceVersions
} from '../../src/finance/invoice-document-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql', 'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql', 'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

async function createTarget() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  const userId = randomUUID();
  const deviceId = randomUUID();
  const clientId = randomUUID();
  const rangeId = randomUUID();
  await db.query(`INSERT INTO users (id, login, login_key, password_hash, status, created_at, updated_at)
    VALUES ($1,'sales-admin','sales-admin','synthetic-hash','active',NOW(),NOW())`, [userId]);
  await db.query(`INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_by, approved_at, created_at)
    VALUES ($1,$2,'windows','windows','synthetic-sales-device','approved',$2,NOW(),NOW())`, [deviceId, userId]);
  await db.query(`INSERT INTO clients (id, client_code, name, status, created_at, updated_at)
    VALUES ($1,'SYN-SALES','عميل مبيعات صناعي','active',NOW(),NOW())`, [clientId]);
  await db.query(`INSERT INTO number_ranges (id, document_kind, year, device_id, first_number, last_number, allocated_by, allocated_at)
    VALUES ($1,'invoice',2026,$2,1,20,$3,NOW())`, [rangeId, deviceId, userId]);
  await db.query("INSERT INTO accounting_periods (id, month, status, created_at) VALUES ($1,'2026-12','open',NOW())", [randomUUID()]);
  const accountIds = { cash: randomUUID(), receivable: randomUUID(), revenue: randomUUID(), tax: randomUUID() };
  for (const [id, code, type] of [
    [accountIds.cash, 'T-CASH', 'asset'], [accountIds.receivable, 'T-AR', 'asset'],
    [accountIds.revenue, 'T-SALES', 'revenue'], [accountIds.tax, 'T-TAX', 'liability']
  ]) await db.query(`INSERT INTO accounts (id, code, name, account_type, active, created_at) VALUES ($1,$2,$2,$3,TRUE,NOW())`, [id, code, type]);
  for (const [key, id] of [
    ['treasury_cash', accountIds.cash], ['accounts_receivable', accountIds.receivable],
    ['sales_revenue', accountIds.revenue], ['sales_tax_payable', accountIds.tax]
  ]) await db.query(`INSERT INTO account_mappings (id, mapping_key, account_id, approved, updated_at) VALUES ($1,$2,$3,TRUE,NOW())`, [randomUUID(), key, id]);
  return { db, userId, deviceId, clientId, rangeId, accountIds };
}

async function reserveNumber(db, { userId, deviceId, rangeId, invoiceId, number, operationId = randomUUID() }) {
  await db.query(`INSERT INTO issued_numbers (id, range_id, document_kind, year, number, entity_id, state, consumed_at, operation_id)
    VALUES ($1,$2,'invoice',2026,$3,$4,'reserved',NOW(),$5)`, [randomUUID(), rangeId, String(number), invoiceId, operationId]);
}

function actor({ userId, deviceId, entityId, entityType = 'invoice', appCode = 'windows', operationId = randomUUID() }) {
  return { userId, deviceId, role: 'admin', requiredPermission: 'finance.manage', appCode,
    operationId, entityId, entityType, payloadHash: 'a'.repeat(64) };
}

test('sales invoice issue uses reserved Windows number, explicit discount and VAT, and balanced approved mappings', async () => {
  const target = await createTarget();
  try {
    const invoiceId = randomUUID();
    await reserveNumber(target.db, { ...target, invoiceId, number: 1 });
    const result = await target.db.transaction((tx) => issueSalesInvoice(tx, actor({ ...target, entityId: invoiceId }), {
      rangeId: target.rangeId, number: '1', invoiceDate: '2026-12-14', dueDate: '2026-12-31', clientId: target.clientId,
      items: [{ description: 'لوحة تجريبية', quantity: '2.0000', unitPricePiasters: 5_000 }],
      discountPiasters: 1_000, taxRateBps: 1_400
    }));
    assert.equal(result.documentNumber, 'INV-2026-0001');
    assert.equal(result.totalPiasters, 10_260);
    const invoice = (await target.db.query(`SELECT status, subtotal_piasters::text AS subtotal,
      discount_piasters::text AS discount, tax_piasters::text AS tax, total_piasters::text AS total
      FROM invoices WHERE id=$1`, [invoiceId])).rows[0];
    assert.deepEqual(Object.values(invoice), ['issued', '10000', '1000', '1260', '10260']);
    assert.equal((await target.db.query('SELECT state FROM issued_numbers WHERE entity_id=$1', [invoiceId])).rows[0].state, 'issued');
    const journal = await target.db.query(`SELECT SUM(debit_piasters)::text AS debit, SUM(credit_piasters)::text AS credit
      FROM journal_lines jl JOIN journal_entries je ON je.id=jl.journal_entry_id WHERE je.source_id=$1`, [invoiceId]);
    assert.deepEqual(journal.rows[0], { debit: '10260', credit: '10260' });
    await assert.rejects(target.db.query('UPDATE invoices SET total_piasters=10000 WHERE id=$1', [invoiceId]), /check constraint/i);
  } finally { await target.db.close(); }
});

test('sales invoice fails closed on missing tax mapping and leaves the reserved number reusable only for this invoice', async () => {
  const target = await createTarget();
  try {
    await target.db.query("DELETE FROM account_mappings WHERE mapping_key='sales_tax_payable'");
    const invoiceId = randomUUID();
    await reserveNumber(target.db, { ...target, invoiceId, number: 2 });
    await assert.rejects(target.db.transaction((tx) => issueSalesInvoice(tx, actor({ ...target, entityId: invoiceId }), {
      rangeId: target.rangeId, number: '2', invoiceDate: '2026-12-14', clientId: target.clientId,
      items: [{ description: 'فاتورة بها ضريبة', quantity: 1, unitPricePiasters: 10_000 }], taxRateBps: 1_400
    })), (error) => error.code === 'FINANCE_ACCOUNT_MAPPING_REQUIRED');
    assert.equal((await target.db.query('SELECT id FROM invoices WHERE id=$1', [invoiceId])).rows.length, 0);
    assert.equal((await target.db.query('SELECT state FROM issued_numbers WHERE entity_id=$1', [invoiceId])).rows[0].state, 'reserved');
  } finally { await target.db.close(); }
});

test('one cash receipt allocates across invoices and records an explicit overpaid invoice state', async () => {
  const target = await createTarget();
  try {
    const invoiceIds = [randomUUID(), randomUUID()];
    for (let index = 0; index < invoiceIds.length; index += 1) {
      const id = invoiceIds[index];
      await reserveNumber(target.db, { ...target, invoiceId: id, number: index + 3 });
      await target.db.transaction((tx) => issueSalesInvoice(tx, actor({ ...target, entityId: id }), {
        rangeId: target.rangeId, number: String(index + 3), invoiceDate: '2026-12-14', clientId: target.clientId,
        items: [{ description: `بند ${index + 1}`, quantity: 1, unitPricePiasters: index === 0 ? 10_000 : 20_000 }]
      }));
    }
    const paymentId = randomUUID();
    const paymentActor = actor({ ...target, entityId: paymentId, entityType: 'payment', appCode: 'web' });
    const payment = await target.db.transaction((tx) => collectSalesPayment(tx, paymentActor, {
      clientId: target.clientId, receivedDate: '2026-12-14', amountPiasters: 15_000,
      allocations: [{ invoiceId: invoiceIds[0], amountPiasters: 10_000 }, { invoiceId: invoiceIds[1], amountPiasters: 5_000 }]
    }));
    assert.equal(payment.amountPiasters, 15_000);
    await assert.rejects(target.db.transaction((tx) => issueAdditionalSalesInvoice(tx,
      actor({ ...target, entityId: randomUUID(), appCode: 'web' }), {
        sourceInvoiceId: invoiceIds[1], invoiceDate: '2026-12-15',
        items: [{ description: 'غير مسموح قبل السداد', quantity: 1, unitPricePiasters: 500 }]
      })), (error) => error.code === 'SALES_ADDITIONAL_INVOICE_REQUIRES_PAID_SOURCE');
    await assert.rejects(target.db.transaction((tx) => revisePaidSalesInvoice(tx,
      actor({ ...target, entityId: invoiceIds[1], appCode: 'web' }), {
        reason: 'تصحيح وصف', itemDescriptions: ['وصف معدل']
      })), (error) => error.code === 'SALES_REVISION_REQUIRES_PAID_SOURCE');
    const fileId = randomUUID();
    const fileHash = 'a'.repeat(64);
    await target.db.query(`INSERT INTO files (id, sha256, byte_size, mime_type, display_name, scan_state, created_by, created_at)
      VALUES ($1,$2,12,'application/pdf','invoice-proof.pdf','accepted',$3,NOW())`, [fileId, fileHash, target.userId]);
    await target.db.query(`INSERT INTO file_locations (id,file_id,storage_target,relative_key,verified_at,verified_sha256,status)
      VALUES ($1,$2,'local-test','aa/file.m3f',NOW(),$3,'verified')`, [randomUUID(), fileId, fileHash]);
    await target.db.query(`INSERT INTO file_links (id,file_id,entity_type,entity_id,role,display_position,created_by,created_at)
      VALUES ($1,$2,'sales_invoice',$3,'attachment',0,$4,NOW())`, [randomUUID(), fileId, invoiceIds[0], target.userId]);
    assert.equal((await target.db.query('SELECT COUNT(*)::int AS count FROM receipts WHERE operation_id=$1', [paymentActor.operationId])).rows[0].count, 1);
    const statuses = await target.db.query('SELECT id,status FROM invoices WHERE id=ANY($1::uuid[]) ORDER BY total_piasters', [invoiceIds]);
    assert.deepEqual(statuses.rows.map((row) => row.status), ['paid', 'partially_paid']);
    const overpaymentActor = actor({ ...target, entityId: randomUUID(), entityType: 'payment', appCode: 'web' });
    await target.db.transaction((tx) => collectSalesPayment(tx, overpaymentActor, {
      clientId: target.clientId, receivedDate: '2026-12-14', amountPiasters: 16_000,
      allocations: [{ invoiceId: invoiceIds[1], amountPiasters: 16_000 }]
    }));
    assert.equal((await target.db.query('SELECT status FROM invoices WHERE id=$1', [invoiceIds[1]])).rows[0].status, 'paid');
    const journal = await target.db.query(`SELECT SUM(debit_piasters)::text AS debit, SUM(credit_piasters)::text AS credit
      FROM journal_lines jl JOIN journal_entries je ON je.id=jl.journal_entry_id WHERE je.event_id=$1`, [paymentActor.operationId]);
    assert.deepEqual(journal.rows[0], { debit: '15000', credit: '15000' });
    await assert.rejects(target.db.transaction((tx) => collectSalesPayment(tx,
      actor({ ...target, entityId: randomUUID(), entityType: 'payment', appCode: 'web' }), {
        clientId: target.clientId, receivedDate: '2026-12-14', amountPiasters: 1,
        allocations: [{ invoiceId: invoiceIds[0], amountPiasters: 1 }]
      })), (error) => error.code === 'SALES_INVOICE_UNAVAILABLE');
    const statement = await listCustomerSalesStatement(target.db, { role: 'admin', permissionCodes: ['finance.manage'] }, target.clientId);
    assert.equal(statement.balancePiasters, -1_000);
    assert.equal(statement.payments.length, 2);
    assert.equal(statement.invoices.find((row) => row.id === invoiceIds[1]).status, 'overpaid');
    const overpaidRows = await listSalesInvoicesOverview(target.db,
      { userId: target.userId, role: 'admin', permissionCodes: ['finance.manage'] }, { status: 'overpaid' });
    assert.equal(overpaidRows.invoices.length, 1);
    assert.equal(overpaidRows.invoices[0].id, invoiceIds[1]);
    assert.equal(Number(overpaidRows.invoices[0].remaining_piasters), -1_000);
    const additionalId = randomUUID();
    const additional = await target.db.transaction((tx) => issueAdditionalSalesInvoice(tx,
      actor({ ...target, entityId: additionalId, appCode: 'web' }), {
        sourceInvoiceId: invoiceIds[1], invoiceDate: '2026-12-15',
        items: [{ description: 'إضافة بعد السداد', quantity: 1, unitPricePiasters: 2_500 }]
      }));
    assert.equal(additional.additionalInvoice, true);
    assert.equal(additional.sourceInvoiceId, invoiceIds[1]);
    assert.equal((await target.db.query(`SELECT snapshot->'linkage'->>'relatedInvoiceId' AS source
      FROM invoice_versions WHERE invoice_id=$1`, [additionalId])).rows[0].source, invoiceIds[1]);
    const revisionActor = actor({ ...target, entityId: invoiceIds[1], appCode: 'web' });
    const revision = await target.db.transaction((tx) => revisePaidSalesInvoice(tx, revisionActor, {
      reason: 'تصحيح وصف المنتج بعد اعتماد العميل',
      itemDescriptions: ['بند 2 — وصف مصحح']
    }));
    assert.equal(revision.version, 2);
    assert.equal(revision.monetaryValuesUnchanged, true);
    const revisedDocument = await getSalesInvoiceDocument(target.db,
      { userId: target.userId, role: 'admin', permissionCodes: ['finance.manage'] }, invoiceIds[1]);
    assert.equal(revisedDocument.versionNumber, 2);
    assert.equal(revisedDocument.items[0].description, 'بند 2 — وصف مصحح');
    assert.equal(revisedDocument.totalPiasters, 20_000);
    assert.equal(revisedDocument.revision.reason, 'تصحيح وصف المنتج بعد اعتماد العميل');
    const html = await buildSalesInvoiceHtml(revisedDocument, { fontBase64: 'Zm9udA==' });
    assert.match(html, /إصدار مراجعة موثق/);
    assert.match(html, /وصف مصحح/);
    const originalDocument = await getSalesInvoiceDocument(target.db,
      { userId: target.userId, role: 'admin', permissionCodes: ['finance.manage'] }, invoiceIds[1], 1);
    assert.equal(originalDocument.items[0].description, 'بند 2');
    const versions = await listSalesInvoiceVersions(target.db,
      { userId: target.userId, role: 'admin', permissionCodes: ['finance.manage'] }, invoiceIds[1]);
    assert.deepEqual(versions.versions.map((entry) => entry.version), [2, 1]);
    assert.equal(versions.versions[0].reason, 'تصحيح وصف المنتج بعد اعتماد العميل');
    assert.equal(statement.files.length, 1);
    assert.equal(statement.files[0].invoiceId, invoiceIds[0]);
    assert.equal(statement.files[0].displayName, 'invoice-proof.pdf');
    assert.equal(statement.files[0].downloadable, true);
  } finally { await target.db.close(); }
});

test('sales invoice and payment reject unsupported clients, wrong app, duplicate allocations, and authority gaps', async () => {
  const target = await createTarget();
  try {
    const invoiceId = randomUUID();
    await reserveNumber(target.db, { ...target, invoiceId, number: 6 });
    await assert.rejects(target.db.transaction((tx) => issueSalesInvoice(tx, actor({ ...target, entityId: invoiceId, appCode: 'web' }), {
      rangeId: target.rangeId, number: '6', invoiceDate: '2026-12-14', clientId: target.clientId,
      items: [{ description: 'x', quantity: 1, unitPricePiasters: 1_000 }]
    })), (error) => error.code === 'FINANCE_FORBIDDEN');
    await assert.rejects(target.db.transaction((tx) => collectSalesPayment(tx,
      actor({ ...target, entityId: randomUUID(), entityType: 'payment', appCode: 'rep-android' }), {
        clientId: target.clientId, receivedDate: '2026-12-14', amountPiasters: 2,
        allocations: [{ invoiceId: randomUUID(), amountPiasters: 1 }, { invoiceId: randomUUID(), amountPiasters: 1 }]
      })), (error) => error.code === 'FINANCE_FORBIDDEN');
    await assert.rejects(target.db.transaction((tx) => collectSalesPayment(tx,
      actor({ ...target, entityId: randomUUID(), entityType: 'payment', appCode: 'web' }), {
        clientId: target.clientId, receivedDate: '2026-12-14', amountPiasters: 2,
        allocations: [{ invoiceId: invoiceId, amountPiasters: 1 }, { invoiceId, amountPiasters: 1 }]
      })), (error) => error.code === 'SALES_ALLOCATION_INVALID');
  } finally { await target.db.close(); }
});

test('invoice cancellation reverses the posted invoice, refunds explicit cash, retains the remainder, and audits the order impact', async () => {
  const target = await createTarget();
  try {
    const invoiceId = randomUUID();
    await reserveNumber(target.db, { ...target, invoiceId, number: 7 });
    await target.db.transaction((tx) => issueSalesInvoice(tx, actor({ ...target, entityId: invoiceId }), {
      rangeId: target.rangeId, number: '7', invoiceDate: '2026-12-14', clientId: target.clientId,
      items: [{ description: 'فاتورة إلغاء صناعية', quantity: 1, unitPricePiasters: 10_000 }]
    }));
    const paymentActor = actor({ ...target, entityId: randomUUID(), entityType: 'payment', appCode: 'web' });
    await target.db.transaction((tx) => collectSalesPayment(tx, paymentActor, {
      clientId: target.clientId, receivedDate: '2026-12-14', amountPiasters: 10_000,
      allocations: [{ invoiceId, amountPiasters: 10_000 }]
    }));
    const cancelActor = actor({ ...target, entityId: invoiceId, appCode: 'web' });
    const canceled = await target.db.transaction((tx) => cancelSalesInvoice(tx, cancelActor, {
      cancellationDate: '2026-12-15', refundedPiasters: 4_000, reason: 'إلغاء بطلب العميل'
    }));
    assert.equal(canceled.status, 'applied');
    assert.equal(canceled.refundedPiasters, 4_000);
    assert.equal(canceled.retainedPiasters, 6_000);
    assert.equal(canceled.orderProfitImpactPiasters, -4_000);
    assert.equal((await target.db.query('SELECT status FROM invoices WHERE id=$1', [invoiceId])).rows[0].status, 'cancelled');
    assert.equal((await target.db.query(`SELECT SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END)::text AS balance
      FROM treasury_entries WHERE status='posted'`)).rows[0].balance, '6000');
    const reversal = await target.db.query(`SELECT reversal_of,status FROM journal_entries WHERE id=$1`, [canceled.reversalJournalId]);
    assert.equal(reversal.rows[0].status, 'posted');
    assert.ok(reversal.rows[0].reversal_of);
    const audit = await target.db.query(`SELECT action,after_data FROM audit_log WHERE operation_id=$1`, [cancelActor.operationId]);
    assert.equal(audit.rows[0].action, 'sales.invoice.cancelled');
    assert.equal(Number(audit.rows[0].after_data.refundedPiasters), 4_000);
    const snapshot = await target.db.query(`SELECT snapshot FROM invoice_versions WHERE invoice_id=$1 ORDER BY version DESC LIMIT 1`, [invoiceId]);
    assert.equal(snapshot.rows[0].snapshot.cancellation.retainedPiasters, 6_000);
    const statement = await listCustomerSalesStatement(target.db,
      { userId: target.userId, role: 'admin', permissionCodes: ['finance.manage'] }, target.clientId);
    assert.equal(statement.balancePiasters, 0);
    assert.equal(statement.invoices[0].totalPiasters, 6_000);
    assert.equal(statement.invoices[0].originalTotalPiasters, 10_000);
    assert.equal(statement.invoices[0].paidPiasters, 6_000);
    assert.equal(statement.invoices[0].refundedPiasters, 4_000);
    assert.ok(statement.payments.some((payment) => payment.activityKind === 'refund' && payment.amountPiasters === 4_000));
    const statementHtml = await (await import('../../src/finance/invoice-document-service.mjs'))
      .buildCustomerSalesStatementHtml(statement, { fontBase64: 'Zm9udA==' });
    assert.match(statementHtml, /استرداد نقدي/);
    assert.match(statementHtml, /مردود/);
    await assert.rejects(target.db.transaction((tx) => cancelSalesInvoice(tx, cancelActor, {
      cancellationDate: '2026-12-15', refundedPiasters: 0, reason: 'تكرار'
    })), (error) => error.code === 'SALES_INVOICE_UNAVAILABLE');
  } finally { await target.db.close(); }
});

test('invoice cancellation fails closed for unapproved tax treatment and refunds above collected cash', async () => {
  const target = await createTarget();
  try {
    const invoiceId = randomUUID();
    await reserveNumber(target.db, { ...target, invoiceId, number: 8 });
    await target.db.transaction((tx) => issueSalesInvoice(tx, actor({ ...target, entityId: invoiceId }), {
      rangeId: target.rangeId, number: '8', invoiceDate: '2026-12-14', clientId: target.clientId,
      items: [{ description: 'ضريبة اختبارية', quantity: 1, unitPricePiasters: 10_000 }], taxRateBps: 1_400
    }));
    const cancelActor = actor({ ...target, entityId: invoiceId, appCode: 'web' });
    await assert.rejects(target.db.transaction((tx) => cancelSalesInvoice(tx, cancelActor, {
      cancellationDate: '2026-12-15', refundedPiasters: 0, reason: 'إلغاء ضريبي'
    })), (error) => error.code === 'SALES_CANCEL_TAX_REVIEW_REQUIRED');
    assert.equal((await target.db.query('SELECT status FROM invoices WHERE id=$1', [invoiceId])).rows[0].status, 'issued');

    const plainId = randomUUID();
    await reserveNumber(target.db, { ...target, invoiceId: plainId, number: 9 });
    await target.db.transaction((tx) => issueSalesInvoice(tx, actor({ ...target, entityId: plainId }), {
      rangeId: target.rangeId, number: '9', invoiceDate: '2026-12-14', clientId: target.clientId,
      items: [{ description: 'فاتورة بلا ضريبة', quantity: 1, unitPricePiasters: 1_000 }]
    }));
    await assert.rejects(target.db.transaction((tx) => cancelSalesInvoice(tx,
      actor({ ...target, entityId: plainId, appCode: 'web' }), {
        cancellationDate: '2026-12-15', refundedPiasters: 1, reason: 'مردود غير مقبوض'
      })), (error) => error.code === 'SALES_REFUND_EXCEEDS_RECEIPTS');
    assert.equal((await target.db.query('SELECT status FROM invoices WHERE id=$1', [plainId])).rows[0].status, 'issued');
  } finally { await target.db.close(); }
});

test('overdue reminder generation persists one admin-only local reminder per invoice without sending externally', async () => {
  const target = await createTarget();
  try {
    const invoiceId = randomUUID();
    await reserveNumber(target.db, { ...target, invoiceId, number: 10 });
    await target.db.transaction((tx) => issueSalesInvoice(tx, actor({ ...target, entityId: invoiceId }), {
      rangeId: target.rangeId, number: '10', invoiceDate: '2026-12-01',
      clientId: target.clientId,
      items: [{ description: 'فاتورة متأخرة صناعية', quantity: 1, unitPricePiasters: 2_000 }]
    }));
    await target.db.query(`UPDATE invoices SET due_date=(NOW() AT TIME ZONE 'Africa/Cairo')::date-1 WHERE id=$1`, [invoiceId]);
    const firstActor = actor({
      ...target, entityId: randomUUID(), entityType: 'sales_reminder_batch', appCode: 'web'
    });
    const first = await target.db.transaction((tx) => generateOverdueSalesReminders(tx, firstActor, {}));
    assert.equal(first.generatedCount, 1);
    assert.equal(first.invoiceIds[0], invoiceId);
    assert.equal(first.externalNotificationsSent, false);
    const second = await target.db.transaction((tx) => generateOverdueSalesReminders(tx,
      actor({ ...target, entityId: randomUUID(), entityType: 'sales_reminder_batch', appCode: 'web' }), {}));
    assert.equal(second.generatedCount, 0);
    const reminders = await target.db.query(`SELECT invoice_id,due_rule,status,generated_at
      FROM reminders WHERE invoice_id=$1`, [invoiceId]);
    assert.equal(reminders.rows.length, 1);
    assert.equal(reminders.rows[0].due_rule, 'overdue_once_v1');
    assert.equal(reminders.rows[0].status, 'generated');
    assert.ok(reminders.rows[0].generated_at);
    const audit = await target.db.query(`SELECT action FROM audit_log WHERE operation_id=$1`, [firstActor.operationId]);
    assert.equal(audit.rows[0].action, 'sales.overdue.reminders.generated');
  } finally { await target.db.close(); }
});
