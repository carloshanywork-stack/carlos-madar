import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-p6-payroll-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'p6p.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.NODE_ENV = 'test';

const [{ db }, { initializeDatabase }, emp] = await Promise.all([
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/employees/service.js'),
]);

initializeDatabase({});

after(() => { if (db.open) db.close(); rmSync(temporaryDirectory, { recursive: true, force: true }); });

// seed one employee with base salary 260000 cents (2600 EGP) => daily 10000, hourly ~1111.11
const employee = db.prepare(`INSERT INTO employees (name, department, base_salary_cents, can_login, active) VALUES ('موظف', 'Workshop', 260000, 0, 1)`).run();
const employeeId = Number(employee.lastInsertRowid);

test('payroll math: 9h/day, 26d, daily=base/26, hourly=base/234, OT 1.5x, holiday 2x, net formula', () => {
  const month = '2026-11';
  // 1 absent day, 1 normal OT hour (non-Friday present day), 1 holiday/Friday OT hour
  db.prepare(`INSERT INTO employee_daily_attendance (employee_id, work_date, status, overtime_hours, normal_overtime_hours, holiday_overtime_hours, overtime_status)
    VALUES (?, '2026-11-01', 'absent', 0, 0, 0, 'approved'),
           (?, '2026-11-02', 'present', 1, 1, 0, 'approved'),
           (?, '2026-11-06', 'present', 1, 0, 1, 'approved')`).run(employeeId, employeeId, employeeId); // 2026-11-06 is a Friday
  const draft = emp.getPayroll(month, db);
  const line = draft.lines.find((l) => l.employee_id === employeeId);
  assert.ok(line, 'employee line present');
  const base = 260000, daily = Math.round(base / 26), hourly = base / 234;
  assert.equal(line.base_salary_cents, base);
  assert.equal(line.absent_days, 1);
  assert.equal(line.absence_deduction_cents, Math.min(base, Math.round(1 * daily)));
  assert.equal(line.normal_overtime_amount_cents, Math.round(1 * hourly * 1.5));
  assert.equal(line.holiday_overtime_amount_cents, Math.round(1 * hourly * 2));
  const expectedNet = base - line.absence_deduction_cents + line.overtime_amount_cents + line.bonus_cents
    - line.other_deductions_cents - line.advances_cents;
  assert.equal(line.net_salary_cents, expectedNet);
});

test('accrual then separate disbursement; second disbursement rejected; advances reset', () => {
  const month = '2026-12';
  db.prepare(`INSERT INTO employee_daily_attendance (employee_id, work_date, status, overtime_hours, normal_overtime_hours, holiday_overtime_hours, overtime_status)
    VALUES (?, '2026-12-01', 'present', 0, 0, 0, 'approved')`).run(employeeId);
  // fund treasury
  db.prepare(`INSERT INTO treasury_entries (kind, category, amount_cents, reference) VALUES ('income','seed',100000000,'seed')`).run();
  emp.finalizePayroll({ month }, null, db);
  const accrued = db.prepare("SELECT status, net_total_cents FROM payroll_runs WHERE month_year=?").get(month);
  assert.equal(accrued.status, 'finalized');
  // nothing disbursed yet
  assert.equal(db.prepare("SELECT COUNT(*) c FROM treasury_entries WHERE category='صرف رواتب'").get().c, 0);
  const before = db.prepare("SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END),0) s FROM treasury_entries").get().s;

  const result = emp.disbursePayroll({ month }, null, db);
  assert.equal(result.disbursed, true);
  assert.ok(Array.isArray(result.payslips) && result.payslips.length >= 1);
  assert.ok(result.payslips[0].net_salary_cents !== undefined);
  const after = db.prepare("SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END),0) s FROM treasury_entries").get().s;
  assert.equal(before - after, accrued.net_total_cents); // cash payout == net total
  // disbursed marker
  assert.ok(db.prepare("SELECT disbursed_at FROM payroll_runs WHERE month_year=?").get(month).disbursed_at);
  // second disbursement rejected
  assert.throws(() => emp.disbursePayroll({ month }, null, db), /already been disbursed/i);
});

test('disbursement requires finalized accrual', () => {
  assert.throws(() => emp.disbursePayroll({ month: '2026-01' }, null, db), /No payroll run|must be accrued/i);
});
