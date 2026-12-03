import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-business-targets-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'business-targets.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.MADAR_V2_DATA_DIR = join(temporaryDirectory, 'data');
process.env.MADAR_V2_JWT_SECRET = 'business-targets-isolated-test-secret-2026';
process.env.NODE_ENV = 'test';
process.env.COOKIE_SECURE = 'false';

const [{ app }, { db }, { initializeDatabase }] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
]);

const adminPassword = 'business-targets-test-admin';
initializeDatabase({ initialAdminPassword: adminPassword });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const login = await fetch(`${baseUrl}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'admin', password: adminPassword }),
});
assert.equal(login.status, 200);
const authCookie = (login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie'))?.split(';', 1)[0];
assert.ok(authCookie);

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

async function request(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { ...(options.headers ?? {}), cookie: authCookie },
  });
  return { response, body: await response.json() };
}

function post(body) {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

test('monthly target API has no invented values and returns independently effective-dated targets', async () => {
  const before = await request('/api/finance/business-targets?month=2026-04');
  assert.equal(before.response.status, 200);
  assert.deepEqual(before.body.current, {
    month: '2026-04',
    salesTargetCents: null,
    salesTargetEffectiveMonth: null,
    fixedExpenseBudgetCents: null,
    fixedExpenseEffectiveMonth: null,
    missing: ['sales_target', 'fixed_expense_budget'],
  });

  const initial = await request('/api/finance/business-targets', post({
    month: '2026-04', salesTargetCents: 1_250_000, fixedExpenseBudgetCents: 400_000, notes: 'approved isolated fixture',
  }));
  assert.equal(initial.response.status, 201, JSON.stringify(initial.body));
  const partial = await request('/api/finance/business-targets', post({ month: '2026-06', salesTargetCents: 1_500_000 }));
  assert.equal(partial.response.status, 201, JSON.stringify(partial.body));

  const effective = await request('/api/finance/business-targets?month=2026-07');
  assert.equal(effective.body.current.salesTargetCents, 1_500_000);
  assert.equal(effective.body.current.salesTargetEffectiveMonth, '2026-06');
  assert.equal(effective.body.current.fixedExpenseBudgetCents, 400_000);
  assert.equal(effective.body.current.fixedExpenseEffectiveMonth, '2026-04');
  assert.deepEqual(effective.body.current.missing, []);
  assert.equal(effective.body.history.length, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = '20261202-monthly-business-targets'").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'set_monthly_business_targets'").get().count, 2);
});

test('monthly target API rejects invalid months, empty changes, and unapproved fields', async () => {
  const badMonth = await request('/api/finance/business-targets?month=2026-13');
  assert.equal(badMonth.response.status, 400);
  const empty = await request('/api/finance/business-targets', post({ month: '2026-08' }));
  assert.equal(empty.response.status, 400);
  const unknown = await request('/api/finance/business-targets', post({ month: '2026-08', salesTargetCents: 10, profitMargin: 0.4 }));
  assert.equal(unknown.response.status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM monthly_business_targets').get().count, 2);
});
