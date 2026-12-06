import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import bcrypt from 'bcryptjs';

const tempDir = mkdtempSync(join(tmpdir(), 'madar-v2-sec-'));
process.env.MADAR_V2_DATABASE_PATH = join(tempDir, 'data', 'sec.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(tempDir, 'storage');
process.env.NODE_ENV = 'test';
process.env.MADAR_REP_MIN_SUPPORTED_VERSION_CODE = '0';

const [{ app }, { db }, init] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
]);

init.initializeDatabase({ initialAdminPassword: 'Security-Admin-Password-2026!' });

const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

async function loginAs(username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie');
  return setCookie.split(';')[0];
}

function createRoleUser(username, role, password) {
  const hash = bcrypt.hashSync(password, 4);
  db.prepare(`INSERT INTO users (username, password_hash, full_name, role, active)
    VALUES (?, ?, ?, ?, 1)`).run(username, hash, `${role} user`, role);
}

const adminCookie = await loginAs('admin', 'Security-Admin-Password-2026!');
createRoleUser('sec_purchasing', 'purchasing', 'Sec-Pass-1234!');
createRoleUser('sec_sales', 'sales', 'Sec-Pass-1234!');
createRoleUser('sec_ops', 'operations', 'Sec-Pass-1234!');

const purchasingCookie = await loginAs('sec_purchasing', 'Sec-Pass-1234!');
const salesCookie = await loginAs('sec_sales', 'Sec-Pass-1234!');
const opsCookie = await loginAs('sec_ops', 'Sec-Pass-1234!');

test('RBAC blocks unauthorized roles on clients, employees, and maintenance mutation endpoints', async () => {
  // Clients: purchasing cannot create/update/delete; sales can create
  const deniedClient = await fetch(`${baseUrl}/api/clients`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: purchasingCookie },
    body: JSON.stringify({ code: 'C-SEC-1', name: 'Blocked Client' }),
  });
  assert.equal(deniedClient.status, 403);

  const allowedClient = await fetch(`${baseUrl}/api/clients`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: salesCookie },
    body: JSON.stringify({ name: 'Allowed Client' }),
  });
  assert.equal(allowedClient.status, 201);
  const client = await allowedClient.json();

  const deniedClientDelete = await fetch(`${baseUrl}/api/clients/${client.id}`, {
    method: 'DELETE',
    headers: { Cookie: purchasingCookie },
  });
  assert.equal(deniedClientDelete.status, 403);

  // Employees: purchasing & sales cannot mark all present; sales cannot issue tools
  const deniedAttendance = await fetch(`${baseUrl}/api/employees/attendance/mark-all-present`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: purchasingCookie },
    body: JSON.stringify({ date: '2026-12-05' }),
  });
  assert.equal(deniedAttendance.status, 403);

  const deniedTools = await fetch(`${baseUrl}/api/employees/1/tools`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: salesCookie },
    body: JSON.stringify({ toolName: 'Drill' }),
  });
  assert.equal(deniedTools.status, 403);

  // Maintenance: sales & purchasing cannot create machines or orders; operations can
  const deniedMachine = await fetch(`${baseUrl}/api/maintenance/machines`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: salesCookie },
    body: JSON.stringify({ code: 'SEC-M-1', name_ar: 'ماكينة', area: 'القاهرة' }),
  });
  assert.equal(deniedMachine.status, 403);

  const allowedMachine = await fetch(`${baseUrl}/api/maintenance/machines`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: opsCookie },
    body: JSON.stringify({ code: 'SEC-M-1', name_ar: 'ماكينة', area: 'القاهرة' }),
  });
  assert.equal(allowedMachine.status, 201);
  const machine = await allowedMachine.json();

  const deniedDeactivate = await fetch(`${baseUrl}/api/maintenance/machines/${machine.id}`, {
    method: 'DELETE',
    headers: { Cookie: purchasingCookie },
  });
  assert.equal(deniedDeactivate.status, 403);

  const deniedOrder = await fetch(`${baseUrl}/api/maintenance/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: salesCookie },
    body: JSON.stringify({ clientId: client.id, area: 'القاهرة' }),
  });
  assert.equal(deniedOrder.status, 403);

  const allowedOrder = await fetch(`${baseUrl}/api/maintenance/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ clientId: client.id, area: 'القاهرة', machineIds: [machine.id] }),
  });
  assert.notEqual(allowedOrder.status, 403);
});

test('HTTP responses include security headers and install.ps1 rejects invalid Host headers', async () => {
  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');
  assert.equal(health.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.match(health.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);

  const badInstallStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/download/desktop/install.ps1',
      method: 'GET',
      headers: { Host: 'evil.example/path' },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(badInstallStatus, 400);
});

test('RBAC guards workshop quotations, costing rates, maintenance custody/consumables, and variadic requireRole', async () => {
  createRoleUser('sec_supervisor', 'supervisor', 'Sec-Pass-1234!');
  const supervisorCookie = await loginAs('sec_supervisor', 'Sec-Pass-1234!');

  const clientRes = await fetch(`${baseUrl}/api/clients`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ name: 'RBAC Quote Client' }),
  });
  assert.equal(clientRes.status, 201);
  const client = await clientRes.json();

  // Purchasing cannot create quotations; sales cannot approve/reject quotations; operations cannot overwrite costing rates
  const deniedQuoteCreate = await fetch(`${baseUrl}/api/workshop/quotations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: purchasingCookie },
    body: JSON.stringify({ clientId: client.id, title: 'Blocked Quote', productType: 'custom_signage', specifications: { materialCostCents: 10000 } }),
  });
  assert.equal(deniedQuoteCreate.status, 403);

  const allowedQuoteCreate = await fetch(`${baseUrl}/api/workshop/quotations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: salesCookie },
    body: JSON.stringify({ clientId: client.id, title: 'Sales Quote', productType: 'custom_signage', specifications: { materialCostCents: 10000 } }),
  });
  assert.equal(allowedQuoteCreate.status, 201);
  const quote = await allowedQuoteCreate.json();

  const deniedApproveSales = await fetch(`${baseUrl}/api/workshop/quotations/${quote.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: salesCookie },
    body: JSON.stringify({}),
  });
  assert.equal(deniedApproveSales.status, 403);

  const deniedApprovePurchasing = await fetch(`${baseUrl}/api/workshop/quotations/${quote.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: purchasingCookie },
    body: JSON.stringify({}),
  });
  assert.equal(deniedApprovePurchasing.status, 403);

  const deniedRejectSales = await fetch(`${baseUrl}/api/workshop/quotations/${quote.id}/reject`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: salesCookie },
    body: JSON.stringify({ reason: 'test' }),
  });
  assert.equal(deniedRejectSales.status, 403);

  const deniedOpsRatesUpdate = await fetch(`${baseUrl}/api/workshop/costing-rates`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: opsCookie },
    body: JSON.stringify({ laborCentsPerHour: 123 }),
  });
  assert.equal(deniedOpsRatesUpdate.status, 403);

  // Maintenance variadic requireRole allows operations & supervisor on latest-photos; custody & consumables enforce RBAC
  const machineRow = db.prepare("SELECT id FROM machines WHERE code = 'SEC-M-1'").get();
  assert.ok(machineRow);
  const supPhotos = await fetch(`${baseUrl}/api/maintenance/machines/${machineRow.id}/latest-photos`, {
    headers: { Cookie: supervisorCookie },
  });
  assert.equal(supPhotos.status, 200);
  const opsPhotos = await fetch(`${baseUrl}/api/maintenance/machines/${machineRow.id}/latest-photos`, {
    headers: { Cookie: opsCookie },
  });
  assert.equal(opsPhotos.status, 200);

  let maintOrderRow = db.prepare('SELECT id FROM maintenance_orders ORDER BY id DESC LIMIT 1').get();
  if (!maintOrderRow) {
    const insertedOrder = db.prepare(`
      INSERT INTO maintenance_orders (order_code, client_id, area, status)
      VALUES ('MNT-SEC-1', ?, 'القاهرة', 'in_progress')
    `).run(client.id);
    maintOrderRow = { id: Number(insertedOrder.lastInsertRowid) };
  }
  const deniedCustodyOps = await fetch(`${baseUrl}/api/maintenance/orders/${maintOrderRow.id}/custody-advance`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: opsCookie },
    body: JSON.stringify({ amountCents: 100 }),
  });
  assert.equal(deniedCustodyOps.status, 403);

  const deniedConsumableSales = await fetch(`${baseUrl}/api/maintenance/orders/${maintOrderRow.id}/consumables/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: salesCookie },
    body: JSON.stringify({ materialId: 1, quantity: 1 }),
  });
  assert.equal(deniedConsumableSales.status, 403);

  const deniedMaintStatusSales = await fetch(`${baseUrl}/api/maintenance/orders/${maintOrderRow.id}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: salesCookie },
    body: JSON.stringify({}),
  });
  assert.equal(deniedMaintStatusSales.status, 403);
});
