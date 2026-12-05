import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from 'bcryptjs';
import test, { after, before } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-workshop-archive-access-'));
Object.assign(process.env, {
  MADAR_V2_DATABASE_PATH: join(temporaryDirectory, 'data', 'acceptance.sqlite'),
  MADAR_V2_DATA_DIR: join(temporaryDirectory, 'data'),
  MADAR_V2_STORAGE_ROOT: join(temporaryDirectory, 'storage'),
  MADAR_V2_BACKUP_ROOT: join(temporaryDirectory, 'backups'),
  MADAR_V2_JWT_SECRET: 'workshop-archive-access-test-secret-longer-than-32-bytes',
  MADAR_INITIAL_ADMIN_PASSWORD: 'Synthetic-admin-2026',
  MADAR_REP_MIN_SUPPORTED_VERSION_CODE: '0',
  NODE_ENV: 'test',
});

const [{ app }, { db }, { initializeDatabase }, warehouse] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/warehouse/service.js'),
]);

let server;
let baseUrl;
const cookies = {};
let archivedOrderId;
let legacyOrderId;

function cookieValue(response) {
  return (response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie'))?.split(';', 1)[0];
}

async function login(username, password) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(response.status, 200, `login failed for ${username}`);
  return cookieValue(response);
}

async function request(path, { method = 'GET', body, actor = 'admin' } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      cookie: cookies[actor],
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

before(async () => {
  initializeDatabase({ initialAdminPassword: process.env.MADAR_INITIAL_ADMIN_PASSWORD });
  const addUser = db.prepare('INSERT INTO users (username, password_hash, full_name, role) VALUES (?, ?, ?, ?)');
  addUser.run('synthetic-finance', bcrypt.hashSync('Finance-test-2026', 4), 'Finance Test', 'finance');
  addUser.run('synthetic-sales', bcrypt.hashSync('Sales-test-2026', 4), 'Sales Test', 'sales');
  addUser.run('synthetic-operations', bcrypt.hashSync('Operations-test-2026', 4), 'Operations Test', 'operations');

  const clientId = Number(db.prepare("INSERT INTO clients (code, name) VALUES ('CLI-TEST-MFG1001', 'عميل اختبار MFG-1001')")
    .run().lastInsertRowid);
  const invoiceId = Number(db.prepare(`INSERT INTO invoices
    (code, kind, client_id, subtotal_cents, tax_cents, total_cents, remaining_cents, payment_status, status)
    VALUES ('INV-TEST-MFG1001', 'sales', ?, 120000, 0, 120000, 120000, 'unpaid', 'approved')`)
    .run(clientId).lastInsertRowid);
  const orderResult = db.prepare(`INSERT INTO workshop_orders
    (order_code, client_id, product_name, description, machine_type, status, sale_price_cents,
      sales_invoice_id, delivered_at, archive_month)
    VALUES ('MFG-1001', ?, 'لوحة أكريليك اختبار', 'بيانات اصطناعية لشاشة الأرشيف', 'laser',
      'delivered_archived', 120000, ?, '2026-12-05 12:00:00', '2026-12')`)
    .run(clientId, invoiceId);
  archivedOrderId = Number(orderResult.lastInsertRowid);
  db.prepare('UPDATE invoices SET workshop_order_id = ? WHERE id = ?').run(archivedOrderId, invoiceId);
  db.prepare(`INSERT INTO sales_invoice_lines
    (invoice_id, line_number, description, quantity, unit, unit_price_cents, line_total_cents)
    VALUES (?, 1, 'لوحة اختبار MFG-1001', 1, 'قطعة', 120000, 120000)`)
    .run(invoiceId);
  legacyOrderId = Number(db.prepare(`INSERT INTO workshop_orders
    (order_code, client_id, product_name, machine_type, status, delivered_at, archive_month)
    VALUES ('MFG-1001-LEGACY', ?, 'أمر تاريخي بلا فاتورة', 'manual', 'delivered_archived', '2025-11-01 09:00:00', '2025-11')`)
    .run(clientId).lastInsertRowid);

  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  cookies.admin = await login('admin', 'Synthetic-admin-2026');
  cookies.finance = await login('synthetic-finance', 'Finance-test-2026');
  cookies.sales = await login('synthetic-sales', 'Sales-test-2026');
  cookies.operations = await login('synthetic-operations', 'Operations-test-2026');
});

test('MFG-1001 archived details are readable, while linked invoice data stays finance-only and read-only', async () => {
  const beforeInvoices = db.prepare("SELECT COUNT(*) AS count FROM invoices WHERE code = 'INV-TEST-MFG1001'").get().count;
  const salesOrderResponse = await request(`/api/workshop/orders/${archivedOrderId}`, { actor: 'sales' });
  assert.equal(salesOrderResponse.status, 200);
  const salesOrder = await salesOrderResponse.json();
  assert.equal(salesOrder.order_code, 'MFG-1001');
  assert.equal(salesOrder.status, 'delivered_archived');
  assert.equal('salesInvoice' in salesOrder, false);

  const forbidden = await request(`/api/workshop/orders/${archivedOrderId}/invoice`, { actor: 'sales' });
  assert.equal(forbidden.status, 403);

  const allowed = await request(`/api/workshop/orders/${archivedOrderId}/invoice`, { actor: 'finance' });
  assert.equal(allowed.status, 200);
  const invoice = await allowed.json();
  assert.equal(invoice.code, 'INV-TEST-MFG1001');
  assert.equal(invoice.salesLines[0].description, 'لوحة اختبار MFG-1001');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM invoices WHERE code = 'INV-TEST-MFG1001'").get().count, beforeInvoices);
});

test('template management follows workshop mutation roles and keeps its saved version', async () => {
  const payload = {
    label: 'قالب MFG-1001 اختبار',
    payload: { family: 'sheet', kerfMm: 3, rotationAllowed: false, parts: [{ name: 'واجهة', materialCode: 'MFG-ACR', widthMm: 400, heightMm: 250, quantity: 1 }] },
  };
  const denied = await request('/api/workshop/job-templates', { method: 'POST', body: payload, actor: 'sales' });
  assert.equal(denied.status, 403);

  const created = await request('/api/workshop/job-templates', { method: 'POST', body: payload, actor: 'operations' });
  assert.equal(created.status, 201);
  const saved = await created.json();
  const listed = await request('/api/workshop/job-templates/manage', { actor: 'operations' });
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).templates.find((entry) => entry.code === saved.code).payload.parts[0].name, 'واجهة');
});

test('legacy archived orders without invoices stay readable without generating one, and material direction stays role-protected', async () => {
  const invoiceCount = db.prepare("SELECT COUNT(*) AS count FROM invoices WHERE kind = 'sales'").get().count;
  const legacyResponse = await request(`/api/workshop/orders/${legacyOrderId}`, { actor: 'sales' });
  assert.equal(legacyResponse.status, 200);
  const legacy = await legacyResponse.json();
  assert.equal(legacy.order_code, 'MFG-1001-LEGACY');
  assert.equal('salesInvoice' in legacy, false);

  const missingInvoice = await request(`/api/workshop/orders/${legacyOrderId}/invoice`, { actor: 'finance' });
  assert.equal(missingInvoice.status, 404);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM invoices WHERE kind = 'sales'").get().count, invoiceCount);

  const material = warehouse.createMaterial({
    code: 'MFG-DIRECTION-ACCESS', name: 'اختبار اتجاه النقشة', unit: 'sheet', minStock: 0,
    unitCostCents: 1000, initialStock: 1,
    dimensions: { widthMm: 1000, heightMm: 500, thicknessMm: 5 },
  }, 1);
  const denied = await request(`/api/warehouse/materials/${material.id}/face-orientation`, {
    method: 'PATCH', body: { faceOrientation: 'fixed' }, actor: 'sales',
  });
  assert.equal(denied.status, 403);
  const saved = await request(`/api/warehouse/materials/${material.id}/face-orientation`, {
    method: 'PATCH', body: { faceOrientation: 'fixed' }, actor: 'operations',
  });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).face_orientation, 'fixed');
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});
