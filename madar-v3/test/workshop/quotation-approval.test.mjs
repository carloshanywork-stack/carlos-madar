import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { seedSystemAuthorization } from '../../src/auth/authorization-seed.mjs';
import { createSession, hashPassword, resolveBearerPrincipal } from '../../src/auth/sessions.mjs';
import { createV3OperationDispatcher } from '../../src/sync/v3-operation-dispatcher.mjs';
import { listQuotationsOverview } from '../../src/workshop/quotation-approval-service.mjs';

const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

test('quotation create + idempotent customer approval converts once to work order without price leakage', async () => {
  const pg = new PGlite();
  try {
    for (const f of schemaFiles) {
      await pg.exec(await readFile(resolve('db/design', f), 'utf8'));
    }
    await seedSystemAuthorization(pg);

    const deptId = '20000000-0000-4000-8000-000000000001';
    const empId = '20000000-0000-4000-8000-000000000002';
    const adminId = '20000000-0000-4000-8000-000000000003';
    const deviceId = '20000000-0000-4000-8000-000000000004';
    const quoteId = '20000000-0000-4000-8000-000000000010';
    const pwHash = await hashPassword('QuoteAdmin!12345');

    await pg.query("INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1, 'ADM', 'الإدارة', NOW(), NOW())", [deptId]);
    await pg.query("INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at) VALUES ($1, $2, 'ADM-1', 'مدير اختبار', 'active', NOW(), NOW())", [empId, deptId]);
    await pg.query("INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at) VALUES ($1, $2, 'quoteadmin', 'quoteadmin', $3, 'active', NOW(), NOW())", [adminId, empId, pwHash]);
    await pg.query("INSERT INTO app_access (user_id, app_code, enabled, changed_at) VALUES ($1, 'web', TRUE, NOW())", [adminId]);
    await pg.query("INSERT INTO user_roles (user_id, role_id, app_code, valid_from) SELECT $1, id, 'web', NOW() - INTERVAL '1 minute' FROM roles WHERE code = 'admin'", [adminId]);
    await pg.query("INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_at, created_at) VALUES ($1, $2, 'web', 'web', 'web-quote-inst-1', 'approved', NOW(), NOW())", [deviceId, adminId]);
    await pg.query("INSERT INTO accounting_periods (id, month, status, created_at) VALUES ('20000000-0000-4000-8000-000000000030','2026-12','open',NOW())");
    const accountIds = {
      receivable: '20000000-0000-4000-8000-000000000041',
      revenue: '20000000-0000-4000-8000-000000000042',
      tax: '20000000-0000-4000-8000-000000000043'
    };
    await pg.query("INSERT INTO accounts (id, code, name, account_type, active, created_at) VALUES ($1,'1100','ذمم العملاء','asset',TRUE,NOW()),($2,'4100','إيراد البيع','revenue',TRUE,NOW()),($3,'2200','ضريبة القيمة المضافة','liability',TRUE,NOW())", [accountIds.receivable, accountIds.revenue, accountIds.tax]);
    await pg.query("INSERT INTO account_mappings (id, mapping_key, account_id, approved, updated_at) VALUES ('20000000-0000-4000-8000-000000000051','accounts_receivable',$1,TRUE,NOW()),('20000000-0000-4000-8000-000000000052','sales_revenue',$2,TRUE,NOW()),('20000000-0000-4000-8000-000000000053','sales_tax_payable',$3,TRUE,NOW())", [accountIds.receivable, accountIds.revenue, accountIds.tax]);

    const loginRes = await createSession(pg, {
      login: 'quoteadmin',
      password: 'QuoteAdmin!12345',
      appCode: 'web',
      installationId: 'web-quote-inst-1',
      platform: 'web'
    });
    const adminPrincipal = await resolveBearerPrincipal(pg, { headers: { authorization: 'Bearer ' + loginRes.accessToken } });
    const dispatch = createV3OperationDispatcher(pg);

    // 1. Create quotation for 10 acrylic stands
    const createRes = await dispatch(adminPrincipal, [{
      command: 'quotation.create',
      envelope: {
        operationId: '20000000-0000-4000-8000-000000000021',
        entityType: 'quotation',
        entityId: quoteId,
        schemaVersion: 1,
        baseVersion: null,
        occurredAt: '2026-12-15T10:00:00.000Z'
      },
      payload: {
        displayNumber: 'Q-2026-001',
        description: 'استاند أكريليك شفاف 10×7 سم بقاعدة خشب',
        quantity: 10,
        unitPricePiasters: 30000
      }
    }]);
    assert.equal(createRes.results[0].response?.status, 'applied', JSON.stringify(createRes.results[0]));

    // 2. First customer approval -> creates 1 work order
    const approve1 = await dispatch(adminPrincipal, [{
      command: 'quotation.approve',
      envelope: {
        operationId: '20000000-0000-4000-8000-000000000022',
        entityType: 'quotation',
        entityId: quoteId,
        schemaVersion: 1,
        baseVersion: null,
        occurredAt: '2026-12-15T10:05:00.000Z'
      },
      payload: { quotationId: quoteId }
    }]);
    const response1 = approve1.results[0].response;
    assert.equal(response1.status, 'applied');
    const details1 = response1.details;
    assert.ok(details1, JSON.stringify(response1));
    assert.match(details1.documentNumber, /^INV-2026-0001$/);
    assert.ok(details1.invoiceId);
    assert.ok(details1.approvalId);
    const firstOrderRes = await pg.query('SELECT id FROM workshop_orders');
    assert.equal(firstOrderRes.rows.length, 1);
    const firstOrderId = firstOrderRes.rows[0].id;
    assert.ok(details1.workOrderId, 'approval response must include work order id');
    const invoiceRows = await pg.query("SELECT id, document_number, client_id, total_piasters, status FROM invoices WHERE kind='sales'");
    assert.equal(invoiceRows.rows.length, 1);
    assert.equal(invoiceRows.rows[0].document_number, 'INV-2026-0001');
    assert.equal(Number(invoiceRows.rows[0].total_piasters), 300000);
    assert.equal(invoiceRows.rows[0].id, details1.invoiceId);
    const approvalRows = await pg.query("SELECT state, operation_id FROM approval_requests");
    assert.equal(approvalRows.rows.length, 1);
    assert.equal(approvalRows.rows[0].state, 'approved');
    const journalRows = await pg.query("SELECT SUM(debit_piasters)::bigint AS debit, SUM(credit_piasters)::bigint AS credit FROM journal_lines");
    assert.equal(journalRows.rows[0].debit, journalRows.rows[0].credit);
    assert.equal(Number(journalRows.rows[0].debit), 300000);
    const linkedSnapshot = await pg.query("SELECT snapshot->'linkage' AS linkage FROM invoice_versions WHERE invoice_id=$1", [details1.invoiceId]);
    assert.equal(linkedSnapshot.rows[0].linkage.quotationId, quoteId);
    assert.equal(linkedSnapshot.rows[0].linkage.workOrderId, details1.workOrderId);

    // 3. Repeated customer approval with a DIFFERENT operationId -> duplicate: true, NO second work order!
    const approve2 = await dispatch(adminPrincipal, [{
      command: 'quotation.approve',
      envelope: {
        operationId: '20000000-0000-4000-8000-000000000023',
        entityType: 'quotation',
        entityId: quoteId,
        schemaVersion: 1,
        baseVersion: null,
        occurredAt: '2026-12-15T10:06:00.000Z'
      },
      payload: { quotationId: quoteId }
    }]);
    assert.equal(approve2.results[0].response?.status, 'applied');
    assert.equal(approve2.results[0].response?.details?.duplicate, true);
    assert.equal(approve2.results[0].response?.details?.invoiceId, details1.invoiceId);
    assert.equal(approve2.results[0].response?.details?.documentNumber, details1.documentNumber);
    // DB must still have EXACTLY 1 work order and 1 invoice even after a second approval with a different operationId
    const afterSecondRes = await pg.query('SELECT id FROM workshop_orders');
    assert.equal(afterSecondRes.rows.length, 1);
    assert.equal(afterSecondRes.rows[0].id, firstOrderId);
    const invoiceCount = await pg.query("SELECT COUNT(*)::int AS c FROM invoices WHERE kind='sales'");
    assert.equal(invoiceCount.rows[0].c, 1);
    const approvalCount = await pg.query('SELECT COUNT(*)::int AS c FROM approval_requests');
    assert.equal(approvalCount.rows[0].c, 1);

    // Verify DB has EXACTLY 1 work order and ZERO price leakage in accepted_scope
    const orderRows = await pg.query('SELECT id, status, accepted_scope FROM workshop_orders');
    assert.equal(orderRows.rows.length, 1);
    assert.equal(orderRows.rows[0].status, 'queued');
    const scopeJson = JSON.stringify(orderRows.rows[0].accepted_scope);
    assert.ok(!scopeJson.includes('30000'), 'Worker accepted_scope must never leak price!');
    assert.ok(!scopeJson.toLowerCase().includes('price'), 'Worker accepted_scope must never leak price fields!');

    // Verify overview lists the converted quotation linked to its work order
    const overview = await listQuotationsOverview(pg, adminPrincipal);
    assert.equal(overview.quotations.length, 1);
    assert.equal(overview.quotations[0].status, 'converted');
    assert.equal(overview.quotations[0].work_order_id, firstOrderId);
    assert.equal(overview.quotations[0].invoice_id, details1.invoiceId);
    assert.equal(overview.quotations[0].invoice_number, details1.documentNumber);

    // Verify unauthorized worker/rep is rejected
    await assert.rejects(() => listQuotationsOverview(pg, { userId: adminId, permissionCodes: ['workshop.production'] }), { code: 'FORBIDDEN' });
  } finally {
    await pg.close();
  }
});