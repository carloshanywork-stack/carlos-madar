import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

// R2 acceptance: accrual and disbursement are separate events; advances settle
// only through the payroll lines that deducted them; one cash payout per run.

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-r2-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'r2.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.NODE_ENV = 'test';

const [{ app }, { db }, { initializeDatabase }, employees] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/employees/service.js'),
]);

const adminPassword = 'r2-test-admin-password';
initializeDatabase({ initialAdminPassword: adminPassword });

const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'admin', password: adminPassword }),
});
const adminCookie = (loginResponse.headers.getSetCookie?.()[0] ?? loginResponse.headers.get('set-cookie'))?.split(';', 1)[0];
assert.ok(adminCookie);

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie: adminCookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function cashBalance() {
  return Number(db.prepare(`SELECT COALESCE(SUM(CASE WHEN kind = 'income' THEN amount_cents ELSE -amount_cents END), 0) AS balance
    FROM treasury_entries`).get().balance);
}
function payrollEntryCount(month) {
  return db.prepare("SELECT COUNT(*) c FROM treasury_entries WHERE category = 'صرف رواتب' AND reference = ?")
    .get(`Payroll ${month}`).c;
}

db.prepare(`INSERT INTO treasury_entries (kind, category, amount_cents, reference) VALUES ('income', 'seed', 500000000, 'seed')`).run();

const active1 = Number(db.prepare(`INSERT INTO employees (name, department, base_salary_cents, active, can_login)
  VALUES ('موظف أول', 'Workshop', 260000, 1, 0)`).run().lastInsertRowid);
const active2 = Number(db.prepare(`INSERT INTO employees (name, department, base_salary_cents, active, can_login)
  VALUES ('موظف ثانٍ', 'Workshop', 260000, 1, 0)`).run().lastInsertRowid);
const inactive = Number(db.prepare(`INSERT INTO employees (name, department, base_salary_cents, active, can_login)
  VALUES ('موظف متوقف', 'Workshop', 260000, 0, 0)`).run().lastInsertRowid);
// Advance for the inactive employee, recorded while they were still employed.
function directAdvance(employeeId, month, amountCents) {
  const entry = Number(db.prepare(`INSERT INTO treasury_entries (kind, category, amount_cents, reference)
    VALUES ('expense', 'سلفة راتب', ?, ?)`).run(amountCents, `advance ${employeeId} ${month}`).lastInsertRowid);
  return Number(db.prepare(`INSERT INTO employee_salary_advances (employee_id, month_year, amount_cents, treasury_entry_id)
    VALUES (?, ?, ?, ?)`).run(employeeId, month, amountCents, entry).lastInsertRowid);
}
directAdvance(inactive, '2026-12', 30000);

test('approval does not move cash and binds advances to payroll lines', () => {
  const e1Advance = employees.createEmployeeAdvance(active1, { month: '2026-12', amountCents: 10000, notes: 'سلفة أولى' }, 1, db);
  const e2Advance = employees.createEmployeeAdvance(active2, { month: '2026-12', amountCents: 20000, notes: 'سلفة ثانية' }, 1, db);
  const beforeCash = cashBalance();
  const draft = employees.getPayroll('2026-12', db);
  assert.equal(draft.finalized, false);
  assert.ok(!draft.lines.some((line) => line.employee_id === inactive), 'inactive employee is excluded from the run');

  employees.finalizePayroll({ month: '2026-12' }, 1, db);

  const afterCash = cashBalance();
  assert.equal(afterCash, beforeCash, 'accrual must not change treasury cash');
  const run = db.prepare("SELECT * FROM payroll_runs WHERE month_year = '2026-12'").get();
  assert.equal(run.status, 'finalized');
  assert.equal(run.disbursed_at, null);
  assert.equal(run.disbursed_treasury_entry_id, null);

  const links = db.prepare('SELECT * FROM payroll_line_advances WHERE payroll_run_id = ? ORDER BY id').all(run.id);
  assert.equal(links.length, 2);
  assert.deepEqual(new Set(links.map((link) => link.advance_id)), new Set([e1Advance.id, e2Advance.id]));
  assert.equal(links.reduce((sum, link) => sum + Number(link.amount_cents), 0), Number(run.total_advances_cents));

  const state = employees.getPayroll('2026-12', db);
  assert.equal(state.finalized, true);
  assert.equal(state.disbursed, false);
  assert.equal(state.needs_reconciliation, false);

  // inactive employee's advance was never deducted and must stay open
  assert.equal(db.prepare('SELECT settled_at FROM employee_salary_advances WHERE id = ?').get(e1Advance.id).settled_at, null);
});

test('disbursement pays once, settles only deducted advances, and rejects a repeat', async () => {
  const run = db.prepare("SELECT * FROM payroll_runs WHERE month_year = '2026-12'").get();
  const beforeCash = cashBalance();

  const paid = await api('/api/employees/payroll/disburse', { method: 'POST', body: { month: '2026-12' } });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.disbursed, true);
  assert.equal(paid.body.payslips.length, db.prepare("SELECT COUNT(*) c FROM payroll_lines WHERE run_id = ?").get(run.id).c);

  const afterCash = cashBalance();
  assert.equal(beforeCash - afterCash, Number(run.net_total_cents), 'cash decreases exactly by the net total');
  assert.equal(payrollEntryCount('2026-12'), 1);

  const updatedRun = db.prepare("SELECT * FROM payroll_runs WHERE month_year = '2026-12'").get();
  assert.ok(updatedRun.disbursed_at);
  const entry = db.prepare('SELECT * FROM treasury_entries WHERE id = ?').get(updatedRun.disbursed_treasury_entry_id);
  assert.equal(entry.reference, 'Payroll 2026-12');
  assert.equal(Number(entry.amount_cents), Number(run.net_total_cents));

  // settled only the two advances that were deducted; the outside advance stays open
  const settled = db.prepare('SELECT COUNT(*) c FROM employee_salary_advances WHERE month_year = ? AND settled_at IS NOT NULL')
    .get('2026-12').c;
  assert.equal(settled, 2);
  assert.equal(db.prepare(`SELECT settled_at FROM employee_salary_advances WHERE employee_id = ?`).get(inactive).settled_at, null);

  // repeat request after a lost response must not pay twice
  const repeat = await api('/api/employees/payroll/disburse', { method: 'POST', body: { month: '2026-12' } });
  assert.equal(repeat.status, 409);
  assert.equal(payrollEntryCount('2026-12'), 1);
  assert.equal(cashBalance(), afterCash);

  // reloaded state matches badge, payslip and treasury movement
  const state = employees.getPayroll('2026-12', db);
  assert.equal(state.disbursed, true);
  assert.equal(state.disbursed_treasury_entry_id, updatedRun.disbursed_treasury_entry_id);
  assert.equal(state.totals.net_total_cents, Number(run.net_total_cents));
});

test('two simultaneous disbursement requests produce one payout', async () => {
  db.prepare(`INSERT INTO employee_daily_attendance (employee_id, work_date, status) VALUES (?, '2026-11-02', 'present')`)
    .run(active1);
  employees.finalizePayroll({ month: '2026-11' }, 1, db);
  const beforeCash = cashBalance();
  const [first, second] = await Promise.all([
    api('/api/employees/payroll/disburse', { method: 'POST', body: { month: '2026-11' } }),
    api('/api/employees/payroll/disburse', { method: 'POST', body: { month: '2026-11' } }),
  ]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  assert.equal(payrollEntryCount('2026-11'), 1);
  assert.ok(cashBalance() < beforeCash);
});

test('insufficient cash rolls back the whole disbursement', async () => {
  const expensive = Number(db.prepare(`INSERT INTO employees (name, department, base_salary_cents, active, can_login)
    VALUES ('موظف مكلف', 'Workshop', 900000000, 1, 0)`).run().lastInsertRowid);
  db.prepare(`INSERT INTO employee_daily_attendance (employee_id, work_date, status) VALUES (?, '2026-10-02', 'present')`)
    .run(expensive);
  employees.finalizePayroll({ month: '2026-10' }, 1, db);
  const beforeCash = cashBalance();
  const beforeEntries = db.prepare('SELECT COUNT(*) c FROM treasury_entries').get().c;

  const result = await api('/api/employees/payroll/disburse', { method: 'POST', body: { month: '2026-10' } });
  assert.equal(result.status, 409);
  assert.equal(cashBalance(), beforeCash);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM treasury_entries').get().c, beforeEntries);
  assert.equal(db.prepare("SELECT COALESCE(disbursed_at, '') FROM payroll_runs WHERE month_year = '2026-10'").get()["COALESCE(disbursed_at, '')"], '');
});

test('historical run without advance binding is blocked until explicit reconciliation', async () => {
  const month = '2026-08';
  const advanceId = directAdvance(active1, month, 5000);
  const runId = Number(db.prepare(`INSERT INTO payroll_runs (month_year, total_base_cents, total_overtime_cents,
      total_deductions_cents, total_bonus_cents, total_advances_cents, net_total_cents, status)
    VALUES (?, 260000, 0, 5000, 0, 5000, 255000, 'finalized')`).run(month).lastInsertRowid);
  db.prepare(`INSERT INTO payroll_lines (run_id, employee_id, base_salary_cents, present_days, absent_days,
      overtime_hours, overtime_amount_cents, deductions_cents, net_salary_cents, advances_cents)
    VALUES (?, ?, 260000, 1, 0, 0, 0, 5000, 255000, 5000)`).run(runId, active1);

  const state = employees.getPayroll(month, db);
  assert.equal(state.needs_reconciliation, true, 'legacy run is flagged for reconciliation');

  const blocked = await api('/api/employees/payroll/disburse', { method: 'POST', body: { month } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code ?? null, 'PAYROLL_RECONCILIATION_REQUIRED');

  const reconciled = await api('/api/employees/payroll/reconcile', {
    method: 'POST', body: { month, reason: 'مطابقة كشف تاريخي قبل الصرف' },
  });
  assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
  assert.equal(reconciled.body.boundAdvances, 1);
  assert.equal(employees.getPayroll(month, db).needs_reconciliation, false);

  const paid = await api('/api/employees/payroll/disburse', { method: 'POST', body: { month } });
  assert.equal(paid.status, 200);
  assert.ok(db.prepare('SELECT settled_at FROM employee_salary_advances WHERE id = ?').get(advanceId).settled_at);

  // reconciliation is not offered again after binding
  const again = await api('/api/employees/payroll/reconcile', { method: 'POST', body: { month, reason: 'x' } });
  assert.equal(again.status, 409);
});

test('database refuses dangling or duplicated treasury links', () => {
  assert.throws(() => db.prepare(`UPDATE payroll_runs SET disbursed_treasury_entry_id = 999999 WHERE month_year = '2026-11'`).run(),
    /existing treasury entry/i);
  const entryId = db.prepare("SELECT disbursed_treasury_entry_id FROM payroll_runs WHERE month_year = '2026-12'").get().disbursed_treasury_entry_id;
  assert.throws(() => db.prepare(`UPDATE payroll_runs SET disbursed_treasury_entry_id = ? WHERE month_year = '2026-11'`).run(entryId),
    /UNIQUE|does not belong/i);
});

test('an advance cannot be settled without a payroll line binding', () => {
  const orphan = directAdvance(active2, '2026-05', 7000);
  assert.throws(() => db.prepare('UPDATE employee_salary_advances SET settled_at = CURRENT_TIMESTAMP WHERE id = ?').run(orphan),
    /approved payroll line/i);
});
