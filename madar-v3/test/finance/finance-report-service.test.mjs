import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { getFinanceProfitabilityReport } from '../../src/finance/finance-report-service.mjs';

const files = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const id = (n) => `33000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const admin = { userId: id(1), role: 'admin', permissionCodes: ['finance.manage'] };

test('financial report separates posted P&L, treasury movement, and invoice receivables', async () => {
  const pg = new PGlite();
  try {
    for (const file of files) await pg.exec(await readFile(resolve('db/design', file), 'utf8'));
    await pg.query("INSERT INTO departments (id,code,name,created_at,updated_at) VALUES ($1,'OPS','ورشة',NOW(),NOW())", [id(2)]);
    await pg.query("INSERT INTO cost_centers (id,code,name,department_id,active) VALUES ($1,'WORKSHOP','الورشة',$2,TRUE)", [id(3), id(2)]);
    await pg.query("INSERT INTO accounting_periods (id,month,status,created_at) VALUES ($1,'2026-12','open',NOW())", [id(4)]);
    await pg.query(`INSERT INTO accounts (id,code,name,account_type,active,created_at)
      VALUES ($1,'4100','مبيعات','revenue',TRUE,NOW()),($2,'5200','مصروف ورشة','expense',TRUE,NOW())`, [id(5), id(6)]);
    await pg.query(`INSERT INTO journal_entries
      (id,period_id,source_type,source_id,event_id,status,occurred_at,posted_at,posted_by,description)
      VALUES ($1,$2,'test',$3,$4,'posted','2026-12-04T10:00:00Z','2026-12-04T10:00:00Z',$5,'دخل'),
             ($6,$2,'test',$7,$8,'posted','2026-12-05T10:00:00Z','2026-12-05T10:00:00Z',$5,'تكلفة'),
             ($9,$2,'test',$10,$11,'draft','2026-12-06T10:00:00Z',NULL,$5,'مسودة')`,
    [id(10),id(4),id(12),id(13),null,id(14),id(15),id(16),id(17),id(18),id(19)]);
    await pg.query(`INSERT INTO journal_lines
      (id,journal_entry_id,account_id,cost_center_id,debit_piasters,credit_piasters,description)
      VALUES ($1,$2,$3,$4,0,100000,'إيراد'),($5,$6,$7,$4,30000,0,'مصروف'),
             ($8,$9,$7,$4,90000,0,'مسودة غير مرحلة')`,
    [id(20),id(10),id(5),id(3),id(21),id(14),id(6),id(22),id(17)]);
    await pg.query(`INSERT INTO clients (id,client_code,name,name_ar,status,created_at,updated_at)
      VALUES ($1,'C-1','Client','عميل','active',NOW(),NOW())`, [id(30)]);
    await pg.query(`INSERT INTO invoices
      (id,document_number,kind,client_id,status,subtotal_piasters,discount_piasters,tax_piasters,total_piasters,created_at,issued_at)
      VALUES ($1,'INV-2026-0001','sales',$2,'partially_paid',100000,0,0,100000,'2026-12-02T10:00:00Z','2026-12-02T10:00:00Z')`,
    [id(31),id(30)]);
    await pg.query(`INSERT INTO invoice_versions (id,invoice_id,version,snapshot,changed_at,reason)
      VALUES ($1,$2,1,'{}'::jsonb,NOW(),'test')`, [id(32),id(31)]);
    await pg.query(`INSERT INTO payments (id,client_id,method,amount_piasters,received_at,operation_id,status)
      VALUES ($1,$2,'cash',40000,'2026-12-08T10:00:00Z',$3,'posted')`, [id(33),id(30),id(34)]);
    await pg.query(`INSERT INTO payment_allocations (id,payment_id,invoice_id,amount_piasters,operation_id,created_at)
      VALUES ($1,$2,$3,40000,$4,NOW())`, [id(35),id(33),id(31),id(36)]);
    await pg.query(`INSERT INTO quotations (id,client_id,display_number,status,created_at)
      VALUES ($1,$2,'Q-REPORT-1','converted',NOW())`, [id(50),id(30)]);
    await pg.query(`INSERT INTO quote_versions (id,quotation_id,version,status,created_at)
      VALUES ($1,$2,1,'approved',NOW())`, [id(51),id(50)]);
    await pg.query(`INSERT INTO workshop_orders
      (id,approved_quote_version_id,display_number,status,accepted_scope,approved_at)
      VALUES ($1,$2,'WO-REPORT-1','delivered','{}'::jsonb,NOW())`, [id(52),id(51)]);
    await pg.query(`INSERT INTO invoices
      (id,document_number,kind,client_id,status,subtotal_piasters,discount_piasters,tax_piasters,total_piasters,created_at,issued_at)
      VALUES ($1,'INV-2026-CANCELLED-REPORT','sales',$2,'cancelled',100000,0,0,100000,'2026-12-03T10:00:00Z','2026-12-03T10:00:00Z')`,
    [id(53),id(30)]);
    await pg.query(`INSERT INTO invoice_versions (id,invoice_id,version,snapshot,changed_at,reason)
      VALUES ($1,$2,1,$3::jsonb,NOW(),'issued'),
             ($4,$2,2,$5::jsonb,NOW(),'cancelled')`,
    [id(54),id(53),JSON.stringify({ linkage: { workOrderId: id(52) } }),id(55),
      JSON.stringify({ linkage: { workOrderId: id(52) }, cancellation: { retainedPiasters: 60000 } })]);
    await pg.query(`INSERT INTO treasury_entries
      (id,direction,kind,amount_piasters,source_type,source_id,operation_id,occurred_at,posted_by,status)
      VALUES ($1,'in','receipt',40000,'test',$2,$3,'2026-12-08T10:00:00Z',$4,'posted'),
             ($5,'out','expense',20000,'test',$6,$7,'2026-12-09T10:00:00Z',$4,'posted')`,
    [id(37),id(31),id(38),null,id(39),id(40),id(41)]);

    const report = await getFinanceProfitabilityReport(pg, admin, { fromMonth: '2026-12', toMonth: '2026-12' });
    assert.deepEqual(report.profitAndLoss, {
      revenuePiasters: 100000, expensePiasters: 30000, netProfitPiasters: 70000,
      profitMarginPercent: 70, markupOnCostPercent: 233.33
    });
    assert.deepEqual(report.treasury, { inflowPiasters: 40000, outflowPiasters: 20000, netMovementPiasters: 20000 });
    assert.deepEqual(report.receivables, {
      invoicedPiasters: 100000, allocatedPiasters: 40000,
      remainingPiasters: 60000, customerCreditPiasters: 0
    });
    assert.equal(report.costCenters.length, 1);
    assert.equal(report.costCenters[0].profitBeforeAdminPiasters, 70000);
    assert.equal(report.costCenters[0].markupOnCostPercent, 233.33);
    const cancelledOrder = report.orderProfitability.find((row) => row.workshopOrderId === id(52));
    assert.equal(cancelledOrder.revenuePiasters, 60000);

    await assert.rejects(
      getFinanceProfitabilityReport(pg, { ...admin, permissionCodes: ['payroll.manage'] }),
      (error) => error.code === 'FINANCE_REPORT_FORBIDDEN'
    );
    await assert.rejects(
      getFinanceProfitabilityReport(pg, admin, { fromMonth: '2027-01', toMonth: '2026-12' }),
      (error) => error.code === 'FINANCE_REPORT_RANGE_INVALID'
    );
    await assert.rejects(
      getFinanceProfitabilityReport(pg, admin, { fromMonth: '2026-13' }),
      (error) => error.code === 'FINANCE_REPORT_MONTH_INVALID'
    );
  } finally {
    await pg.close();
  }
});
