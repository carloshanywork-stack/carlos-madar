import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { seedSystemAuthorization } from '../../src/auth/authorization-seed.mjs';
import { createSession, hashPassword, resolveBearerPrincipal } from '../../src/auth/sessions.mjs';
import { createV3OperationDispatcher } from '../../src/sync/v3-operation-dispatcher.mjs';
import { renderSalesInvoicePdf, recordManualInvoiceResend } from '../../src/finance/invoice-document-service.mjs';
import { listSalesClients } from '../../src/finance/sales-invoice-service.mjs';
import { listWorkshopExtraCosts } from '../../src/dashboard/overview-query-service.mjs';

const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

async function setupAdmin(pg, installationId = 'web-auto-invoice-1') {
  const deptId = '21000000-0000-4000-8000-000000000001';
  const empId = '21000000-0000-4000-8000-000000000002';
  const adminId = '21000000-0000-4000-8000-000000000003';
  const deviceId = '21000000-0000-4000-8000-000000000004';
  const pwHash = await hashPassword('AutoInvoiceAdmin!12345');
  await pg.query("INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1, 'ADM', 'الإدارة', NOW(), NOW())", [deptId]);
  await pg.query("INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at) VALUES ($1, $2, 'ADM-1', 'مدير اختبار', 'active', NOW(), NOW())", [empId, deptId]);
  await pg.query("INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at) VALUES ($1, $2, 'autoadmin', 'autoadmin', $3, 'active', NOW(), NOW())", [adminId, empId, pwHash]);
  await pg.query("INSERT INTO app_access (user_id, app_code, enabled, changed_at) VALUES ($1, 'web', TRUE, NOW())", [adminId]);
  await pg.query("INSERT INTO user_roles (user_id, role_id, app_code, valid_from) SELECT $1, id, 'web', NOW() - INTERVAL '1 minute' FROM roles WHERE code = 'admin'", [adminId]);
  await pg.query("INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_at, created_at) VALUES ($1, $2, 'web', 'web', $3, 'approved', NOW(), NOW())", [deviceId, adminId, installationId]);
  await pg.query("INSERT INTO accounting_periods (id, month, status, created_at) VALUES ('21000000-0000-4000-8000-000000000030','2026-12','open',NOW())");
  const accountIds = {
    receivable: '21000000-0000-4000-8000-000000000041',
    revenue: '21000000-0000-4000-8000-000000000042',
    tax: '21000000-0000-4000-8000-000000000043',
    cash: '21000000-0000-4000-8000-000000000044'
  };
  await pg.query("INSERT INTO accounts (id, code, name, account_type, active, created_at) VALUES ($1,'1100','ذمم العملاء','asset',TRUE,NOW()),($2,'4100','إيراد البيع','revenue',TRUE,NOW()),($3,'2200','ضريبة القيمة المضافة','liability',TRUE,NOW()),($4,'1000','خزنة التشغيل','asset',TRUE,NOW())", [accountIds.receivable, accountIds.revenue, accountIds.tax, accountIds.cash]);
  await pg.query("INSERT INTO account_mappings (id, mapping_key, account_id, approved, updated_at) VALUES ('21000000-0000-4000-8000-000000000051','accounts_receivable',$1,TRUE,NOW()),('21000000-0000-4000-8000-000000000052','sales_revenue',$2,TRUE,NOW()),('21000000-0000-4000-8000-000000000053','sales_tax_payable',$3,TRUE,NOW()),('21000000-0000-4000-8000-000000000054','treasury_cash',$4,TRUE,NOW())", [accountIds.receivable, accountIds.revenue, accountIds.tax, accountIds.cash]);
  const login = await createSession(pg, {
    login: 'autoadmin', password: 'AutoInvoiceAdmin!12345', appCode: 'web',
    installationId, platform: 'web'
  });
  const principal = await resolveBearerPrincipal(pg, { headers: { authorization: 'Bearer ' + login.accessToken } });
  return { adminId, deviceId, principal, dispatch: createV3OperationDispatcher(pg) };
}

function op(command, entityType, entityId, payload, operationId) {
  return {
    command,
    envelope: {
      operationId, entityType, entityId, schemaVersion: 1, baseVersion: null,
      occurredAt: '2026-12-15T10:00:00.000Z'
    },
    payload
  };
}

async function createApprovedQuote(target, pg) {
  const quoteId = '21000000-0000-4000-8000-000000000010';
  const create = await target.dispatch(target.principal, [op('quotation.create', 'quotation', quoteId, {
    displayNumber: 'Q-2026-201',
    description: 'استاند أكريليك شفاف 10×7 سم بقاعدة خشب',
    quantity: 10,
    unitPricePiasters: 30000
  }, '21000000-0000-4000-8000-000000000021')]);
  assert.equal(create.results[0].response?.status, 'applied', JSON.stringify(create.results[0]));
  const approve = await target.dispatch(target.principal, [op('quotation.approve', 'quotation', quoteId, {
    quotationId: quoteId
  }, '21000000-0000-4000-8000-000000000022')]);
  assert.equal(approve.results[0].response?.status, 'applied', JSON.stringify(approve.results[0]));
  const details = approve.results[0].response.details;
  return { quoteId, ...details };
}

test('approved extra cost splits customer share into a linked additional invoice and exposes company profit impact', async () => {
  const pg = new PGlite();
  try {
    for (const file of schemaFiles) await pg.exec(await readFile(resolve('db/design', file), 'utf8'));
    await seedSystemAuthorization(pg);
    const target = await setupAdmin(pg, 'web-extra-cost-1');
    const quote = await createApprovedQuote(target, pg);
    const extraCostId = '21000000-0000-4000-8000-000000000061';
    await pg.query(`INSERT INTO order_extra_costs (id, workshop_order_id, category, amount_piasters, entered_by, occurred_at, operation_id)
      VALUES ($1,$2,'نقل وتركيب',$3,$4,NOW(),$5)`, [extraCostId, quote.workOrderId, 20000, target.adminId, '21000000-0000-4000-8000-000000000062']);

    const approve1 = await target.dispatch(target.principal, [op('workshop.extra-cost.approve', 'order_extra_cost', extraCostId, {
      extraCostId, customerSharePiasters: 8000, invoiceDate: '2026-12-15'
    }, '21000000-0000-4000-8000-000000000063')]);
    assert.equal(approve1.results[0].response?.status, 'applied', JSON.stringify(approve1.results[0]));
    const d1 = approve1.results[0].response.details;
    assert.equal(d1.amountPiasters, 20000);
    assert.equal(d1.customerSharePiasters, 8000);
    assert.equal(d1.companySharePiasters, 12000);
    assert.equal(d1.profitImpactPiasters, -12000);
    assert.equal(d1.costLoadedPiasters, 20000);
    assert.equal(d1.chargeMode, 'split');
    assert.equal(d1.additionalInvoiceDocumentNumber, 'INV-2026-0002');
    assert.equal(d1.additionalInvoicePdfPath, `/api/v3/sales/invoices/${d1.additionalInvoiceId}/pdf`);

    const invoiceRows = await pg.query("SELECT id, document_number, total_piasters, status FROM invoices WHERE kind='sales' ORDER BY document_number");
    assert.deepEqual(invoiceRows.rows.map((row) => [row.document_number, Number(row.total_piasters)]), [
      ['INV-2026-0001', 300000],
      ['INV-2026-0002', 8000]
    ]);
    const snapshot = await pg.query("SELECT snapshot->'linkage' AS linkage FROM invoice_versions WHERE invoice_id=$1", [d1.additionalInvoiceId]);
    assert.equal(snapshot.rows[0].linkage.source, 'extra_cost');
    assert.equal(snapshot.rows[0].linkage.extraCostId, extraCostId);
    assert.equal(snapshot.rows[0].linkage.workOrderId, quote.workOrderId);
    assert.equal(snapshot.rows[0].linkage.quoteVersionId, quote.quoteVersionId);
    const extraRow = await pg.query('SELECT approved_by FROM order_extra_costs WHERE id=$1', [extraCostId]);
    assert.equal(extraRow.rows[0].approved_by, target.adminId);
    const journal = await pg.query('SELECT SUM(debit_piasters)::bigint AS d, SUM(credit_piasters)::bigint AS c FROM journal_lines');
    assert.equal(journal.rows[0].d, journal.rows[0].c);
    assert.equal(Number(journal.rows[0].d), 308000);

    const duplicate = await target.dispatch(target.principal, [op('workshop.extra-cost.approve', 'order_extra_cost', extraCostId, {
      extraCostId, customerSharePiasters: 8000, invoiceDate: '2026-12-15'
    }, '21000000-0000-4000-8000-000000000064')]);
    assert.equal(duplicate.results[0].response?.status, 'applied');
    assert.equal(duplicate.results[0].response.details.duplicate, true);
    assert.equal(duplicate.results[0].response.details.additionalInvoiceId, d1.additionalInvoiceId);
    assert.equal((await pg.query("SELECT COUNT(*)::int AS c FROM invoices WHERE kind='sales'")).rows[0].c, 2);

    const conflicting = await target.dispatch(target.principal, [op('workshop.extra-cost.approve', 'order_extra_cost', extraCostId, {
      extraCostId, customerSharePiasters: 9000, invoiceDate: '2026-12-15'
    }, '21000000-0000-4000-8000-000000000065')]);
    assert.equal(conflicting.results[0].response?.status, 'rejected');
    assert.equal(conflicting.results[0].response?.errorCode, 'WORKSHOP_EXTRA_COST_ALREADY_APPROVED');

    const list = await listWorkshopExtraCosts(pg, target.principal);
    assert.equal(list.extraCosts.length, 1);
    assert.equal(list.extraCosts[0].approved, true);
    assert.equal(list.extraCosts[0].customerSharePiasters, 8000);
    assert.equal(list.extraCosts[0].companySharePiasters, 12000);
    assert.equal(list.extraCosts[0].profitImpactPiasters, -12000);
    assert.equal(list.extraCosts[0].additionalInvoiceNumber, 'INV-2026-0002');

    const pdf1 = await renderSalesInvoicePdf(pg, target.principal, d1.additionalInvoiceId);
    assert.equal(pdf1.documentNumber, 'INV-2026-0002');
    assert.ok(pdf1.bytes.length > 1000);
    assert.equal(pdf1.bytes.subarray(0, 5).toString('ascii'), '%PDF-');
    const pdf2 = await renderSalesInvoicePdf(pg, target.principal, d1.additionalInvoiceId);
    assert.equal(pdf2.documentNumber, 'INV-2026-0002');
    assert.ok(pdf2.bytes.length > 1000);
    assert.equal((await pg.query("SELECT COUNT(*)::int AS c FROM invoices WHERE kind='sales'")).rows[0].c, 2);

    const resend = await recordManualInvoiceResend(pg, target.principal, d1.additionalInvoiceId);
    assert.equal(resend.documentNumber, 'INV-2026-0002');
    assert.equal(resend.sentExternally, false);
    const audit = await pg.query("SELECT COUNT(*)::int AS c FROM audit_log WHERE action='sales.invoice.resent_manually' AND entity_id=$1", [d1.additionalInvoiceId]);
    assert.equal(audit.rows[0].c, 1);
  } finally {
    await pg.close();
  }
});

test('direct sales invoice quick-issue numbers once, supports discount and VAT, and lists clients', async () => {
  const pg = new PGlite();
  try {
    for (const file of schemaFiles) await pg.exec(await readFile(resolve('db/design', file), 'utf8'));
    await seedSystemAuthorization(pg);
    const target = await setupAdmin(pg, 'web-direct-sale-1');
    const invoiceId = '21000000-0000-4000-8000-000000000070';
    const operationId = '21000000-0000-4000-8000-000000000071';
    const payload = {
      invoiceDate: '2026-12-15',
      dueDate: '2026-12-31',
      items: [{ description: 'لافتة أكريليك مضيئة', quantity: 3, unitPricePiasters: 25000 }],
      discountRateBps: 1000,
      taxRateBps: 1400
    };
    const issued = await target.dispatch(target.principal, [op('sales.invoice.quick-issue', 'invoice', invoiceId, payload, operationId)]);
    assert.equal(issued.results[0].response?.status, 'applied', JSON.stringify(issued.results[0]));
    const details = issued.results[0].response.details;
    assert.equal(details.documentNumber, 'INV-2026-0001');
    assert.equal(details.invoiceId, invoiceId);
    // 3 * 25000 = 75000; 10% discount = 7500; net = 67500; 14% VAT = 9450; total = 76950
    assert.equal(details.totalPiasters, 76950);

    const replay = await target.dispatch(target.principal, [op('sales.invoice.quick-issue', 'invoice', invoiceId, payload, operationId)]);
    assert.equal(replay.results[0].response?.status, 'applied');
    assert.equal(replay.results[0].response.duplicate, true);
    assert.equal(replay.results[0].response.details.documentNumber, 'INV-2026-0001');
    assert.equal((await pg.query("SELECT COUNT(*)::int AS c FROM invoices WHERE kind='sales'")).rows[0].c, 1);

    const clients = await listSalesClients(pg, target.principal);
    assert.ok(clients.clients.some((client) => client.code === 'WALK-IN'));
    const invoiceRow = await pg.query("SELECT i.total_piasters, i.document_number, c.client_code FROM invoices i JOIN clients c ON c.id=i.client_id WHERE i.id=$1", [invoiceId]);
    assert.equal(Number(invoiceRow.rows[0].total_piasters), 76950);
    assert.equal(invoiceRow.rows[0].client_code, 'WALK-IN');
    const lines = await pg.query('SELECT SUM(debit_piasters)::bigint AS d, SUM(credit_piasters)::bigint AS c FROM journal_lines');
    assert.equal(lines.rows[0].d, lines.rows[0].c);
    assert.equal(Number(lines.rows[0].d), 76950);
  } finally {
    await pg.close();
  }
});
