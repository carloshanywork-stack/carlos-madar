import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { resolveStaffHubTab } from '../client/src/modules/employees/staff-hub-tabs.js';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-s4-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 's4.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.MADAR_REP_APK_PATH = join(temporaryDirectory, 'madar-rep.apk');
process.env.STORAGE_MOUNT_PATH = '';
process.env.NODE_ENV = 'test';
process.env.COOKIE_SECURE = 'false';

const [{ app }, { db }, { initializeDatabase }, { clockInForEmployee, clockOutForEmployee }] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/employees/attendance.js'),
]);

const adminPassword = 's4-test-admin-password';
initializeDatabase({ initialAdminPassword: adminPassword });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;

async function login(username, password) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const setCookie = response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie');
  return { response, cookie: setCookie?.split(';', 1)[0] };
}

const adminLogin = await login('admin', adminPassword);
assert.equal(adminLogin.response.status, 200);
const adminCookie = adminLogin.cookie;
assert.ok(adminCookie);
const adminId = Number(db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id);

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

async function request(path, { method = 'GET', body, cookie = adminCookie } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function cashBalance() {
  return Number(db.prepare(`SELECT COALESCE(SUM(CASE WHEN kind = 'income' THEN amount_cents ELSE -amount_cents END), 0) AS balance
    FROM treasury_entries`).get().balance);
}

test('legacy employee links select the matching tab and keep restricted tabs admin-only', () => {
  assert.deepEqual(resolveStaffHubTab('staff', { isAdmin: true }), { section: 'employees', attendanceTab: 'live' });
  assert.deepEqual(resolveStaffHubTab('employees', { isAdmin: false }), { section: 'attendance', attendanceTab: 'live' });
  assert.deepEqual(resolveStaffHubTab('payroll', { isAdmin: true }), { section: 'payroll', attendanceTab: 'live' });
  assert.deepEqual(resolveStaffHubTab('payroll', { isAdmin: false }), { section: 'attendance', attendanceTab: 'live' });
  assert.deepEqual(resolveStaffHubTab('overtime', { isAdmin: false }), { section: 'attendance', attendanceTab: 'overtime' });
  assert.deepEqual(resolveStaffHubTab('monthly', { isAdmin: false }), { section: 'attendance', attendanceTab: 'monthly' });
});

test('supervisor attendance access is retained while staff directory and payroll APIs remain forbidden', async () => {
  const created = await request('/api/users', {
    method: 'POST',
    body: { username: 's4-supervisor', role: 'supervisor', full_name: 'مشرف اختبار', password: 's4-supervisor-password' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const supervisorLogin = await login('s4-supervisor', 's4-supervisor-password');
  assert.equal(supervisorLogin.response.status, 200);

  const attendance = await request('/api/employees/attendance?date=2026-11-16', { cookie: supervisorLogin.cookie });
  assert.equal(attendance.status, 200, JSON.stringify(attendance.body));
  assert.equal((await request('/api/staff', { cookie: supervisorLogin.cookie })).status, 403);
  assert.equal((await request('/api/employees/payroll?month=2026-11', { cookie: supervisorLogin.cookie })).status, 403);
});

test('overnight shift, approved overtime, payroll accrual, and single disbursement preserve state after reload', async () => {
  db.prepare(`INSERT INTO treasury_entries (kind, category, amount_cents, reference)
    VALUES ('income', 'S4 test seed', 20000000, 'S4 isolated opening cash')`).run();
  const employeeId = Number(db.prepare(`INSERT INTO employees (name, department, base_salary_cents, active, can_login)
    VALUES ('موظف وردية ليلية S4', 'Workshop', 260000, 1, 0)`).run().lastInsertRowid);

  const clockIn = clockInForEmployee(employeeId, adminId, db, { now: new Date('2026-11-16T19:00:00.000Z') });
  const clockOut = clockOutForEmployee(employeeId, adminId, db, { now: new Date('2026-11-16T23:00:00.000Z') });
  assert.equal(clockIn.work_date, '2026-11-16');
  assert.equal(clockOut.work_date, '2026-11-16');
  assert.equal(clockOut.total_hours, 4);
  assert.equal(clockOut.overtime_hours, 4);
  assert.equal(clockOut.overtime_status, 'pending');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM employee_daily_attendance WHERE employee_id = ?').get(employeeId).count, 1);

  const approved = await request(`/api/attendance/${clockOut.id}/approve-overtime`, { method: 'POST', body: {} });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.attendance.overtime_status, 'approved');

  const draft = await request('/api/employees/payroll?month=2026-11');
  const employeeLine = draft.body.lines.find((line) => line.employee_id === employeeId);
  assert.equal(employeeLine.overtime_hours, 4);
  const cashBeforeApproval = cashBalance();

  const finalized = await request('/api/employees/payroll/finalize', { method: 'POST', body: { month: '2026-11' } });
  assert.equal(finalized.status, 200, JSON.stringify(finalized.body));
  assert.equal(cashBalance(), cashBeforeApproval, 'payroll approval is accrual only');
  const run = db.prepare("SELECT * FROM payroll_runs WHERE month_year = '2026-11'").get();
  assert.equal(run.status, 'finalized');
  assert.equal(run.disbursed_at, null);

  const paid = await request('/api/employees/payroll/disburse', { method: 'POST', body: { month: '2026-11' } });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const cashAfterPayment = cashBalance();
  assert.equal(cashBeforeApproval - cashAfterPayment, Number(run.net_total_cents));
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM treasury_entries WHERE category = 'صرف رواتب' AND reference = 'Payroll 2026-11'").get().count, 1);

  const repeated = await request('/api/employees/payroll/disburse', { method: 'POST', body: { month: '2026-11' } });
  assert.equal(repeated.status, 409);
  assert.equal(cashBalance(), cashAfterPayment);
  const reloaded = await request('/api/employees/payroll?month=2026-11');
  assert.equal(reloaded.body.finalized, true);
  assert.equal(reloaded.body.disbursed, true);
  const reloadedRun = db.prepare("SELECT * FROM payroll_runs WHERE month_year = '2026-11'").get();
  assert.equal(reloaded.body.disbursed_treasury_entry_id, reloadedRun.disbursed_treasury_entry_id);
  assert.ok(reloadedRun.disbursed_at);
});
