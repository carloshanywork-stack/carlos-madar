import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'madar-v2-n8n-'));
process.env.NODE_ENV = 'test';
process.env.MADAR_V2_DATABASE_PATH = join(root, 'data', 'n8n.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(root, 'storage');
process.env.MADAR_V2_BACKUP_ROOT = join(root, 'backups');
process.env.MADAR_V2_JWT_SECRET = 'isolated-madar-n8n-test-secret-2026';

const [{ db }, { initializeDatabase }, { publishOperationsEvent }, { flushN8nEventDeliveries }] = await Promise.all([
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/operations-events.js'),
  import('../server/modules/operations/n8n-delivery.js'),
]);
initializeDatabase({ initialAdminPassword: 'r7-n8n-admin-password' });

const deliveries = [];
const acceptedDeliveries = new Map();
let returnStatus = 503;
const receiver = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const delivery = {
    method: request.method,
    key: request.headers['idempotency-key'],
    payload: JSON.parse(Buffer.concat(chunks).toString('utf8')),
  };
  deliveries.push(delivery);
  if (returnStatus >= 200 && returnStatus < 300 && !acceptedDeliveries.has(delivery.key)) {
    acceptedDeliveries.set(delivery.key, delivery.payload);
  }
  response.writeHead(returnStatus, { 'content-type': 'application/json' });
  response.end('{}');
});
receiver.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => {
  receiver.once('listening', resolve);
  receiver.once('error', reject);
});

after(async () => {
  await new Promise((resolve) => receiver.close(resolve));
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

test('n8n delivery retries failures, uses a stable idempotency key, and does not resend confirmed events', async () => {
  const event = publishOperationsEvent('maintenance.changed', { recipientUserIds: [17], revision: 3 }, db);
  const webhookUrl = `http://127.0.0.1:${receiver.address().port}/webhook`;

  const failed = await flushN8nEventDeliveries({ database: db, webhookUrl, retryBaseMs: 1 });
  assert.deepEqual(failed, { enabled: true, delivered: 0, retried: 1 });
  const pending = db.prepare('SELECT attempts, delivered_at, last_error FROM n8n_event_deliveries WHERE event_id = ?').get(event.id);
  assert.equal(pending.attempts, 1);
  assert.equal(pending.delivered_at, null);
  assert.equal(pending.last_error, 'n8n returned HTTP 503');

  // A failed notification channel must not be part of the sale or archive transaction.
  const { insertSalesInvoiceForWorkshopOrder } = await import('../server/modules/finance/invoices.service.js');
  const { archiveMaintenanceOrder } = await import('../server/modules/maintenance/service.js');
  const salesClientId = Number(db.prepare("INSERT INTO clients (code, name) VALUES ('N8N-SALE', 'n8n isolation sale')")
    .run().lastInsertRowid);
  const orderId = Number(db.prepare(`INSERT INTO workshop_orders
    (order_code, client_id, product_name, machine_type, status, sale_price_cents)
    VALUES ('N8N-SALE-ORDER', ?, 'Synthetic sale', 'manual', 'ready', 12345)`)
    .run(salesClientId).lastInsertRowid);
  const invoice = insertSalesInvoiceForWorkshopOrder(orderId, null, db);
  assert.equal(invoice.total_cents, 12345);
  assert.ok(db.prepare("SELECT 1 FROM journal_entries WHERE source_key = ?").get(`sales_invoice:${invoice.id}`));

  const maintenanceClientId = Number(db.prepare("INSERT INTO clients (code, name) VALUES ('N8N-ARCHIVE', 'n8n isolation archive')")
    .run().lastInsertRowid);
  const maintenanceOrderId = Number(db.prepare(`INSERT INTO maintenance_orders (order_code, client_id, status)
    VALUES ('N8N-ARCHIVE-ORDER', ?, 'review')`).run(maintenanceClientId).lastInsertRowid);
  const archived = archiveMaintenanceOrder(maintenanceOrderId, {
    warrantyPeriodMonths: 3,
    actualExpensesCents: 0,
    archiveMonth: '2026-12',
  }, null, db);
  assert.equal(archived.order.status, 'archived');
  assert.equal(deliveries.length, 1, 'business writes do not wait for the unavailable webhook');

  returnStatus = 200;
  await new Promise((resolve) => setTimeout(resolve, 5));
  const retried = await flushN8nEventDeliveries({ database: db, webhookUrl, retryBaseMs: 1 });
  assert.deepEqual(retried, { enabled: true, delivered: 1, retried: 0 });
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0].key, `madar-operations-event-${event.id}`);
  assert.equal(deliveries[1].key, deliveries[0].key);
  assert.equal(deliveries[1].payload.details.revision, 3);
  assert.equal(db.prepare('SELECT attempts, delivered_at FROM n8n_event_deliveries WHERE event_id = ?').get(event.id).attempts, 2);
  assert.equal(acceptedDeliveries.size, 1, 'the resumed channel accepts the event exactly once by idempotency key');
  assert.equal(acceptedDeliveries.get(`madar-operations-event-${event.id}`).details.revision, 3);

  const replay = await flushN8nEventDeliveries({ database: db, webhookUrl });
  assert.deepEqual(replay, { enabled: true, delivered: 0, retried: 0 });
  assert.equal(deliveries.length, 2);
  assert.equal(acceptedDeliveries.size, 1);
});

test('n8n delivery is disabled by default and when explicitly turned off', async () => {
  const event = publishOperationsEvent('maintenance.changed', { revision: 4 }, db);
  const disabled = await flushN8nEventDeliveries({ database: db, webhookUrl: null });
  assert.deepEqual(disabled, { enabled: false, delivered: 0, retried: 0 });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM n8n_event_deliveries WHERE event_id = ?').get(event.id).c, 0);
});
