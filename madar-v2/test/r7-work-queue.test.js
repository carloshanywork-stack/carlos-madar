import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'madar-v2-r7-tasks-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  MADAR_V2_JWT_SECRET: 'isolated-madar-r7-task-secret-2026',
  MADAR_V2_DATABASE_PATH: join(root, 'data', 'r7.sqlite'),
  MADAR_V2_STORAGE_ROOT: join(root, 'storage'),
  MADAR_V2_BACKUP_ROOT: join(root, 'backups'),
});

const [{ db }, { initializeDatabase }, { getOperationsTasks }] = await Promise.all([
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/operations/tasks.js'),
]);
initializeDatabase({ initialAdminPassword: 'r7-task-admin-password' });

const clientId = Number(db.prepare("INSERT INTO clients (code, name) VALUES ('R7-C', 'R7 client')")
  .run().lastInsertRowid);
const materialId = Number(db.prepare(`INSERT INTO materials (code, name, unit, stock, min_stock)
  VALUES ('R7-M', 'R7 material', 'piece', 0, 0)`).run().lastInsertRowid);
db.prepare(`INSERT INTO product_quotations (quotation_code, client_id, title, product_type, status)
  VALUES ('Q-R7', ?, 'Pending R7', 'custom_signage', 'pending_approval')`).run(clientId);
db.prepare(`INSERT INTO maintenance_orders (order_code, client_id, status)
  VALUES ('MNT-R7', ?, 'in_progress')`).run(clientId);
db.prepare(`INSERT INTO purchase_requests (request_code, material_id, requested_quantity, status)
  VALUES ('PR-R7', ?, 2, 'draft')`).run(materialId);
db.prepare(`INSERT INTO invoices (code, kind, client_id, total_cents, remaining_cents, payment_status, status)
  VALUES ('INV-R7', 'sales', ?, 5000, 5000, 'unpaid', 'approved')`).run(clientId);

after(() => {
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

test('the work queue exposes only tasks mapped to each role and keeps admin as an aggregate view', () => {
  const taskSources = (role) => new Set(getOperationsTasks({ role }, db).map((task) => task.source));
  assert.ok(taskSources('sales').has('quotation'));
  assert.ok(!taskSources('sales').has('invoice_settlement'));
  assert.ok(taskSources('finance').has('invoice_settlement'));
  assert.ok(!taskSources('finance').has('purchase_request'));
  assert.ok(taskSources('purchasing').has('purchase_request'));
  assert.ok(taskSources('operations').has('maintenance_active'));
  const admin = taskSources('admin');
  for (const source of ['quotation', 'invoice_settlement', 'purchase_request', 'maintenance_active']) {
    assert.ok(admin.has(source), `administrator task list includes ${source}`);
  }
});
