import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { seedSystemAuthorization } from '../../src/auth/authorization-seed.mjs';
import { createSession, hashPassword, resolveBearerPrincipal } from '../../src/auth/sessions.mjs';
import { createV3OperationDispatcher } from '../../src/sync/v3-operation-dispatcher.mjs';
import {
  exportPayrollCostCenterExcel,
  exportPayrollPayslipExcel,
  exportPayrollRunExcel,
  getPayrollCostCenterReport,
  getPayrollEmployeeFile,
  getPayrollPayslip,
  getPayrollRunReport,
  renderPayrollCostCenterPdf,
  renderPayrollPayslipPdf,
  renderPayrollRunPdf
} from '../../src/payroll/payroll-admin-service.mjs';

const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

const ids = {
  deptAdm: '22000000-0000-4000-8000-000000000001',
  deptOps: '22000000-0000-4000-8000-000000000002',
  ccAdm: '22000000-0000-4000-8000-000000000011',
  ccOps: '22000000-0000-4000-8000-000000000012',
  adminEmp: '22000000-0000-4000-8000-000000000021',
  workerEmp: '22000000-0000-4000-8000-000000000022',
  adminUser: '22000000-0000-4000-8000-000000000031',
  adminDevice: '22000000-0000-4000-8000-000000000032',
  period: '22000000-0000-4000-8000-000000000041',
  acctExpense: '22000000-0000-4000-8000-000000000051',
  acctPayable: '22000000-0000-4000-8000-000000000052',
  acctCash: '22000000-0000-4000-8000-000000000053',
  acctAdvances: '22000000-0000-4000-8000-000000000054'
};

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

async function setupPayroll(pg) {
  const pwHash = await hashPassword('PayrollAdmin!12345');
  await pg.query("INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1,'ADM','الإدارة',NOW(),NOW()),($2,'OPS','الورشة',NOW(),NOW())", [ids.deptAdm, ids.deptOps]);
  await pg.query("INSERT INTO cost_centers (id, code, name, department_id, active) VALUES ($1,'CC-ADM','الإدارة',$3,TRUE),($2,'CC-OPS','الورشة',$4,TRUE)", [ids.ccAdm, ids.ccOps, ids.deptAdm, ids.deptOps]);
  await pg.query("INSERT INTO employees (id, department_id, employee_code, full_name, start_date, status, created_at, updated_at) VALUES ($1,$2,'ADM-1','مدير الرواتب','2025-01-01','active',NOW(),NOW()),($3,$4,'OPS-1','فني ورشة','2025-01-01','active',NOW(),NOW())", [ids.adminEmp, ids.deptAdm, ids.workerEmp, ids.deptOps]);
  await pg.query("INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at) VALUES ($1,$2,'payadmin','payadmin',$3,'active',NOW(),NOW())", [ids.adminUser, ids.adminEmp, pwHash]);
  await pg.query("INSERT INTO app_access (user_id, app_code, enabled, changed_at) VALUES ($1,'web',TRUE,NOW())", [ids.adminUser]);
  await pg.query("INSERT INTO user_roles (user_id, role_id, app_code, valid_from) SELECT $1, id, 'web', NOW() - INTERVAL '1 minute' FROM roles WHERE code='admin'", [ids.adminUser]);
  await pg.query("INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_at, created_at) VALUES ($1,$2,'web','web','web-payroll-admin-1','approved',NOW(),NOW())", [ids.adminDevice, ids.adminUser]);
  await pg.query("INSERT INTO accounting_periods (id, month, status, created_at) VALUES ($1,'2026-12','open',NOW())", [ids.period]);
  await pg.query("INSERT INTO accounts (id, code, name, account_type, active, created_at) VALUES ($1,'5100','مصروف الرواتب','expense',TRUE,NOW()),($2,'2300','رواتب مستحقة','liability',TRUE,NOW()),($3,'1000','خزنة التشغيل','asset',TRUE,NOW()),($4,'1200','سلف الموظفين','asset',TRUE,NOW())", [ids.acctExpense, ids.acctPayable, ids.acctCash, ids.acctAdvances]);
  await pg.query("INSERT INTO account_mappings (id, mapping_key, account_id, approved, updated_at) VALUES ($1,'payroll_expense',$5,TRUE,NOW()),($2,'payroll_payable',$6,TRUE,NOW()),($3,'treasury_cash',$7,TRUE,NOW()),($4,'employee_advances',$8,TRUE,NOW())", [
    '22000000-0000-4000-8000-000000000061', '22000000-0000-4000-8000-000000000062',
    '22000000-0000-4000-8000-000000000063', '22000000-0000-4000-8000-000000000064',
    ids.acctExpense, ids.acctPayable, ids.acctCash, ids.acctAdvances
  ]);
  await pg.query(`INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
    VALUES ('22000000-0000-4000-8000-000000000071','in','test_opening',5000000,'test','22000000-0000-4000-8000-000000000072','22000000-0000-4000-8000-000000000073',NOW(),$1,'posted')`, [ids.adminUser]);
  const login = await createSession(pg, {
    login: 'payadmin', password: 'PayrollAdmin!12345', appCode: 'web',
    installationId: 'web-payroll-admin-1', platform: 'web'
  });
  const principal = await resolveBearerPrincipal(pg, { headers: { authorization: 'Bearer ' + login.accessToken } });
  return { principal, dispatch: createV3OperationDispatcher(pg) };
}

test('payroll salary history, adjustments, run lifecycle, partial payments, final settlement, and reports', async () => {
  const pg = new PGlite();
  try {
    for (const file of schemaFiles) await pg.exec(await readFile(resolve('db/design', file), 'utf8'));
    await seedSystemAuthorization(pg);
    const target = await setupPayroll(pg);

    // 1. Salary history approval (idempotent)
    const salary1 = await target.dispatch(target.principal, [op('payroll.salary.approve', 'salary_history', '22000000-0000-4000-8000-000000000101', {
      employeeId: ids.adminEmp, effectiveMonth: '2026-12', basicPiasters: 600000, reason: 'عقد سنوي'
    }, '22000000-0000-4000-8000-000000000111')]);
    assert.equal(salary1.results[0].response?.status, 'applied', JSON.stringify(salary1.results[0]));
    assert.equal(salary1.results[0].response.details.duplicate, false);
    const salary1dup = await target.dispatch(target.principal, [op('payroll.salary.approve', 'salary_history', '22000000-0000-4000-8000-000000000102', {
      employeeId: ids.adminEmp, effectiveMonth: '2026-12', basicPiasters: 600000
    }, '22000000-0000-4000-8000-000000000112')]);
    assert.equal(salary1dup.results[0].response.details.duplicate, true);
    assert.equal(salary1dup.results[0].response.details.salaryHistoryId, '22000000-0000-4000-8000-000000000101');
    const salaryConflict = await target.dispatch(target.principal, [op('payroll.salary.approve', 'salary_history', '22000000-0000-4000-8000-000000000103', {
      employeeId: ids.adminEmp, effectiveMonth: '2026-12', basicPiasters: 700000
    }, '22000000-0000-4000-8000-000000000113')]);
    assert.equal(salaryConflict.results[0].response?.status, 'rejected');
    assert.equal(salaryConflict.results[0].response?.errorCode, 'SALARY_HISTORY_EXISTS');

    const salary2 = await target.dispatch(target.principal, [op('payroll.salary.approve', 'salary_history', '22000000-0000-4000-8000-000000000104', {
      employeeId: ids.workerEmp, effectiveMonth: '2026-12', basicPiasters: 500000
    }, '22000000-0000-4000-8000-000000000114')]);
    assert.equal(salary2.results[0].response?.status, 'applied');

    // 2. Adjustments: bonus, overtime, absence; correction rejected for manual review
    const bonus = await target.dispatch(target.principal, [op('payroll.adjustment.record', 'payroll_adjustment', '22000000-0000-4000-8000-000000000121', {
      employeeId: ids.workerEmp, adjustmentDate: '2026-12-10', kind: 'bonus', amountPiasters: 30000, reason: 'مكافأة أداء'
    }, '22000000-0000-4000-8000-000000000131')]);
    assert.equal(bonus.results[0].response?.status, 'applied', JSON.stringify(bonus.results[0]));
    const overtime = await target.dispatch(target.principal, [op('payroll.adjustment.record', 'payroll_adjustment', '22000000-0000-4000-8000-000000000122', {
      employeeId: ids.workerEmp, adjustmentDate: '2026-12-11', kind: 'overtime', hours: 9, reason: 'ساعات إضافية معتمدة'
    }, '22000000-0000-4000-8000-000000000132')]);
    assert.equal(overtime.results[0].response?.status, 'applied', JSON.stringify(overtime.results[0]));
    const absence = await target.dispatch(target.principal, [op('payroll.adjustment.record', 'payroll_adjustment', '22000000-0000-4000-8000-000000000123', {
      employeeId: ids.workerEmp, adjustmentDate: '2026-12-12', kind: 'absence', days: 1.5, reason: 'غياب بإذن'
    }, '22000000-0000-4000-8000-000000000133')]);
    assert.equal(absence.results[0].response?.status, 'applied', JSON.stringify(absence.results[0]));
    const correction = await target.dispatch(target.principal, [op('payroll.adjustment.record', 'payroll_adjustment', '22000000-0000-4000-8000-000000000124', {
      employeeId: ids.workerEmp, adjustmentDate: '2026-12-13', kind: 'correction', amountPiasters: 1000, reason: 'تصحيح'
    }, '22000000-0000-4000-8000-000000000134')]);
    assert.equal(correction.results[0].response?.status, 'rejected');
    assert.equal(correction.results[0].response?.errorCode, 'PAYROLL_CORRECTION_MANUAL_REVIEW');

    // 3. Prepare run
    const runId = '22000000-0000-4000-8000-000000000141';
    const prepare = await target.dispatch(target.principal, [op('payroll.run.prepare', 'payroll_run', runId, { month: '2026-12' }, '22000000-0000-4000-8000-000000000151')]);
    assert.equal(prepare.results[0].response?.status, 'applied', JSON.stringify(prepare.results[0]));
    const linesRes = await pg.query("SELECT l.id, l.employee_id, l.basic_piasters, l.additions_piasters, l.deductions_piasters, l.net_piasters FROM payroll_lines l JOIN payroll_runs r ON r.id=l.payroll_run_id WHERE r.month='2026-12' ORDER BY l.basic_piasters DESC");
    assert.equal(linesRes.rows.length, 2);
    const adminLine = linesRes.rows.find((row) => row.employee_id === ids.adminEmp);
    const workerLine = linesRes.rows.find((row) => row.employee_id === ids.workerEmp);
    assert.equal(Number(adminLine.net_piasters), 600000);
    assert.equal(Number(workerLine.basic_piasters), 500000);
    // 500000 base - 25000 absence (3 half-days) + 16667 overtime (9h) + 30000 bonus = 521667
    assert.equal(Number(workerLine.additions_piasters), 46667);
    assert.equal(Number(workerLine.deductions_piasters), 25000);
    assert.equal(Number(workerLine.net_piasters), 521667);

    // 4. Run report before approval
    const preparedReport = await getPayrollRunReport(pg, target.principal, runId);
    assert.equal(preparedReport.run.status, 'prepared');
    assert.equal(preparedReport.run.totalNetPiasters, 1121667);
    assert.equal(preparedReport.lines.length, 2);
    const reportPdf = await renderPayrollRunPdf(pg, target.principal, runId);
    assert.equal(reportPdf.bytes.subarray(0, 5).toString('ascii'), '%PDF-');
    const reportXlsx = await exportPayrollRunExcel(pg, target.principal, runId);
    assert.equal(reportXlsx.bytes[0], 0x50);
    assert.equal(reportXlsx.bytes[1], 0x4b);

    // 5. Approve run
    const approve = await target.dispatch(target.principal, [op('payroll.run.approve', 'payroll_run', runId, { payrollRunId: runId }, '22000000-0000-4000-8000-000000000161')]);
    assert.equal(approve.results[0].response?.status, 'applied', JSON.stringify(approve.results[0]));

    // 6. Partial payment on worker line, final settlement for remainder
    const partial = await target.dispatch(target.principal, [op('payroll.payment.create', 'payroll_payment', '22000000-0000-4000-8000-000000000171', {
      payrollLineId: workerLine.id, amountPiasters: 200000
    }, '22000000-0000-4000-8000-000000000181')]);
    assert.equal(partial.results[0].response?.status, 'applied', JSON.stringify(partial.results[0]));
    const afterPartial = await getPayrollRunReport(pg, target.principal, runId);
    assert.equal(afterPartial.run.status, 'partially_paid');
    const workerAfterPartial = afterPartial.lines.find((line) => line.employeeId === ids.workerEmp);
    assert.equal(workerAfterPartial.paidPiasters, 200000);
    assert.equal(workerAfterPartial.remainingPiasters, 321667);

    const settlementId = '22000000-0000-4000-8000-000000000191';
    const settle = await target.dispatch(target.principal, [op('payroll.line.settle', 'payroll_settlement', settlementId, {
      payrollLineId: workerLine.id, amountPiasters: 321667, notes: 'تسوية نهائية بعد تصفية السلف'
    }, '22000000-0000-4000-8000-000000000192')]);
    assert.equal(settle.results[0].response?.status, 'applied', JSON.stringify(settle.results[0]));
    assert.equal(settle.results[0].response.details.settledPiasters, 321667);
    assert.equal(settle.results[0].response.details.remainingPiasters, 0);
    assert.equal(settle.results[0].response.details.runStatus, 'partially_paid');

    const settleAgain = await target.dispatch(target.principal, [op('payroll.line.settle', 'payroll_settlement', '22000000-0000-4000-8000-000000000193', {
      payrollLineId: workerLine.id, amountPiasters: 1
    }, '22000000-0000-4000-8000-000000000194')]);
    assert.equal(settleAgain.results[0].response?.status, 'rejected');
    assert.equal(settleAgain.results[0].response?.errorCode, 'PAYROLL_LINE_ALREADY_SETTLED');

    const payAdmin = await target.dispatch(target.principal, [op('payroll.payment.create', 'payroll_payment', '22000000-0000-4000-8000-000000000172', {
      payrollLineId: adminLine.id, amountPiasters: 600000
    }, '22000000-0000-4000-8000-000000000182')]);
    assert.equal(payAdmin.results[0].response?.status, 'applied', JSON.stringify(payAdmin.results[0]));
    const paidReport = await getPayrollRunReport(pg, target.principal, runId);
    assert.equal(paidReport.run.status, 'paid');
    assert.ok(paidReport.lines.every((line) => line.remainingPiasters === 0));

    // 7. Payslip + employee file + cost center report + exports
    const payslip = await getPayrollPayslip(pg, target.principal, ids.workerEmp, '2026-12');
    assert.equal(payslip.netPiasters, 521667);
    assert.equal(payslip.paidPiasters, 200000);
    assert.equal(payslip.settledPiasters, 321667);
    assert.equal(payslip.remainingPiasters, 0);
    assert.equal(payslip.breakdown.bonusPiasters, 30000);
    assert.equal(payslip.breakdown.overtimePiasters, 16667);
    assert.equal(payslip.breakdown.absenceDeductionPiasters, 25000);
    const payslipPdf = await renderPayrollPayslipPdf(pg, target.principal, ids.workerEmp, '2026-12');
    assert.equal(payslipPdf.bytes.subarray(0, 5).toString('ascii'), '%PDF-');
    const payslipXlsx = await exportPayrollPayslipExcel(pg, target.principal, ids.workerEmp, '2026-12');
    assert.equal(payslipXlsx.bytes[0], 0x50);

    const employeeFile = await getPayrollEmployeeFile(pg, target.principal, ids.workerEmp);
    assert.equal(employeeFile.employee.fullName, 'فني ورشة');
    assert.equal(employeeFile.salaryHistory.length, 1);
    assert.equal(employeeFile.salaryHistory[0].basicPiasters, 500000);
    assert.equal(employeeFile.adjustments.length, 3);
    assert.equal(employeeFile.payrollLines.length, 1);
    assert.equal(employeeFile.settlements.length, 1);
    assert.equal(employeeFile.settlements[0].settledPiasters, 321667);

    const costCenters = await getPayrollCostCenterReport(pg, target.principal, { month: '2026-12' });
    assert.equal(costCenters.costCenters.length, 2);
    assert.equal(costCenters.totals.netPiasters, 1121667);
    assert.equal(costCenters.totals.employeeCount, 2);
    const ccPdf = await renderPayrollCostCenterPdf(pg, target.principal, { month: '2026-12' });
    assert.equal(ccPdf.bytes.subarray(0, 5).toString('ascii'), '%PDF-');
    const ccXlsx = await exportPayrollCostCenterExcel(pg, target.principal, { month: '2026-12' });
    assert.equal(ccXlsx.bytes[1], 0x4b);

    // 8. Balanced journals + audit trail
    const journal = await pg.query('SELECT SUM(debit_piasters)::bigint AS d, SUM(credit_piasters)::bigint AS c FROM journal_lines');
    assert.equal(journal.rows[0].d, journal.rows[0].c);
    const audit = await pg.query("SELECT action, COUNT(*)::int AS c FROM audit_log GROUP BY action ORDER BY action");
    const actions = Object.fromEntries(audit.rows.map((row) => [row.action, row.c]));
    assert.equal(actions['payroll.salary.approved'], 2);
    assert.equal(actions['payroll.adjustment.recorded'], 3);
    assert.equal(actions['payroll.run.prepared'], 1);
    assert.equal(actions['payroll.run.approved'], 1);
    assert.equal(actions['payroll.line.settled'], 1);
    assert.equal(actions['payroll.payment'], 2);
  } finally {
    await pg.close();
  }
});
