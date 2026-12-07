import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-follow-ups-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'follow-ups.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.MADAR_V2_JWT_SECRET = 'madar-v2-test-only-jwt-key-not-for-production-2026';
process.env.NODE_ENV = 'test';
process.env.COOKIE_SECURE = 'false';

const [
  { app },
  { db },
  { initializeDatabase, migrateMaintenanceCardFollowUps },
  { syncEmployeeForUser },
  { flushPendingOperationsEvents },
  followUps,
  { operationNotification },
] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/employees/user-sync.js'),
  import('../server/modules/operations-events.js'),
  import('../server/modules/maintenance/follow-ups.js'),
  import('../shared/operation-notifications.js'),
]);

initializeDatabase({ initialAdminPassword: 'Follow-ups-test-password-2026!' });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

function createLinkedUser(username, fullName, role = 'rep') {
  const passwordHash = db.prepare("SELECT password_hash FROM users WHERE username = 'admin'").get().password_hash;
  const userId = Number(db.prepare(`INSERT INTO users (username, password_hash, full_name, role)
    VALUES (?, ?, ?, ?)`).run(username, passwordHash, fullName, role).lastInsertRowid);
  const user = db.prepare('SELECT id, username, full_name, role, active, deleted_at, created_at FROM users WHERE id = ?').get(userId);
  const employeeId = syncEmployeeForUser(db, user);
  return { userId, employeeId };
}

test('maintenance follow-ups keep internal reminders separate from reportable inspection data', async () => {
  const adminId = Number(db.prepare("SELECT id FROM users WHERE username = 'admin'").get().id);
  const assignee = createLinkedUser('followup-rep', 'موظف المتابعة', 'rep');
  const otherUser = createLinkedUser('followup-other', 'مستخدم آخر', 'supervisor');
  const clientId = Number(db.prepare(`INSERT INTO clients (code, name, storage_code)
    VALUES ('FOLLOWUP-CLIENT', 'عميل متابعة', 'FOLLOWUP-CLIENT')`).run().lastInsertRowid);
  const machineId = Number(db.prepare(`INSERT INTO machines (code, name_ar, area)
    VALUES ('FOLLOWUP-MACHINE', 'ماكينة متابعة', 'منطقة الاختبار')`).run().lastInsertRowid);
  const orderId = Number(db.prepare(`INSERT INTO maintenance_orders (order_code, client_id, area, status)
    VALUES ('FOLLOWUP-ORDER', ?, 'منطقة الاختبار', 'in_progress')`).run(clientId).lastInsertRowid);
  const cardId = Number(db.prepare(`INSERT INTO maintenance_cards (order_id, machine_id, status, notes)
    VALUES (?, ?, 'completed', 'ملاحظة عامة لا تدخل التقرير')`).run(orderId, machineId).lastInsertRowid);

  const created = followUps.createMaintenanceCardFollowUp(orderId, cardId, {
    note: 'مراجعة المحول الشهر القادم', dueDate: '2026-12-07', employeeId: assignee.employeeId,
  }, adminId, { role: 'admin', database: db });
  assert.equal(created.status, 'open');
  assert.equal(created.employeeName, 'موظف المتابعة');
  assert.equal(created.canManage, true);
  assert.equal(created.canComplete, true);
  const anonymousOrder = await fetch(`${baseUrl}/api/maintenance/orders/${orderId}`);
  assert.equal(anonymousOrder.status, 401, 'order and follow-up details require authentication');
  const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Follow-ups-test-password-2026!' }),
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = (adminLogin.headers.getSetCookie?.()[0] ?? adminLogin.headers.get('set-cookie'))?.split(';', 1)[0];
  assert.ok(adminCookie);
  const orderResponse = await fetch(`${baseUrl}/api/maintenance/orders/${orderId}`, { headers: { cookie: adminCookie } });
  assert.equal(orderResponse.status, 200);
  const orderPayload = await orderResponse.json();
  assert.equal(orderPayload.cards[0].follow_ups[0].canManage, true,
    'the order response includes follow-up permissions so collapsed cards do not trigger a request per card');
  const initialCardFollowUps = followUps.decorateMaintenanceCardFollowUps([{
    assignedUserId: assignee.userId, status: 'open', dueDate: '2026-12-06',
  }], { actorId: assignee.userId, role: 'rep', orderStatus: 'in_progress', now: new Date('2026-12-07T08:00:00.000Z') });
  assert.equal(initialCardFollowUps[0].canComplete, true);
  assert.equal(initialCardFollowUps[0].overdue, true);
  assert.equal(followUps.decorateMaintenanceCardFollowUps([{
    assignedUserId: assignee.userId, status: 'open', dueDate: '2026-12-08',
  }], { actorId: otherUser.userId, role: 'supervisor', orderStatus: 'in_progress' })[0].canComplete, false);
  assert.throws(() => followUps.createMaintenanceCardFollowUp(orderId, cardId, {
    note: 'غير مصرح', dueDate: '2026-12-08', employeeId: assignee.employeeId,
  }, otherUser.userId, { role: 'supervisor', database: db }), /Administrator or Operations/);
  assert.throws(() => followUps.updateMaintenanceCardFollowUp(orderId, cardId, created.id, {
    note: 'تعديل من غير الإدارة',
  }, assignee.userId, { role: 'rep', database: db }), /Administrator or Operations/);
  assert.equal(followUps.listMaintenanceCardFollowUps(orderId, cardId, {
    actorId: otherUser.userId, role: 'supervisor', database: db,
  })[0].canComplete, false);
  assert.equal(followUps.listMaintenanceCardFollowUps(orderId, cardId, {
    actorId: assignee.userId, role: 'rep', database: db,
  })[0].canComplete, true);

  const order = db.prepare('SELECT id, status FROM maintenance_orders WHERE id = ?').get(orderId);
  assert.equal(order.status, 'in_progress');
  const beforeNine = followUps.dispatchDueMaintenanceFollowUpReminders(db, new Date('2026-12-07T06:59:00.000Z'));
  assert.equal(beforeNine, 0, 'A due-today reminder waits until 09:00 in Africa/Cairo.');
  assert.equal(followUps.dispatchDueMaintenanceFollowUpReminders(db, new Date('2026-12-07T07:00:00.000Z')), 1);
  assert.equal(followUps.dispatchDueMaintenanceFollowUpReminders(db, new Date('2026-12-07T07:01:00.000Z')), 0,
    'A reminder is emitted only once for the same due-date/assignee generation.');
  const firstEvent = db.prepare(`SELECT event_type, payload_json FROM operations_event_outbox
    WHERE event_type = 'maintenance.followup.due' ORDER BY occurred_at DESC LIMIT 1`).get();
  assert.ok(firstEvent);
  const notice = operationNotification({ id: 40, type: firstEvent.event_type, ...JSON.parse(firstEvent.payload_json) });
  assert.equal(notice.href, `/maintenance/${orderId}?card=${cardId}&followUp=${created.id}`);
  assert.match(notice.text, /موظف المتابعة/);

  followUps.updateMaintenanceCardFollowUp(orderId, cardId, created.id, { dueDate: '2026-12-08' }, adminId, { role: 'admin', database: db });
  assert.equal(db.prepare('SELECT reminder_sent_at FROM maintenance_card_follow_ups WHERE id = ?').get(created.id).reminder_sent_at, null,
    'Changing the due date starts a new reminder generation.');
  assert.equal(followUps.dispatchDueMaintenanceFollowUpReminders(db, new Date('2026-12-09T08:30:00.000Z')), 1,
    'A restart after the due date catches up overdue open reminders.');
  flushPendingOperationsEvents(db);
  const persistedNotices = db.prepare(`SELECT user_id, event_type, href FROM user_notifications
    WHERE event_type = 'maintenance.followup.due' ORDER BY user_id`).all();
  assert.equal(persistedNotices.length, 4, 'Both the assignee and administrator receive one inbox row per reminder generation.');
  assert.ok(persistedNotices.every((row) => row.href === notice.href));

  const completed = followUps.completeMaintenanceCardFollowUp(orderId, cardId, created.id, assignee.userId, { role: 'rep', database: db });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.canReopen, true);
  const reopened = followUps.reopenMaintenanceCardFollowUp(orderId, cardId, created.id, assignee.userId, { role: 'rep', database: db });
  assert.equal(reopened.status, 'open');
  const cancelled = followUps.cancelMaintenanceCardFollowUp(orderId, cardId, created.id, adminId, { role: 'admin', database: db });
  assert.equal(cancelled.status, 'cancelled');
  assert.throws(() => followUps.completeMaintenanceCardFollowUp(orderId, cardId, created.id, assignee.userId, { role: 'rep', database: db }), /ليست مفتوحة/);

  const orderWithFollowUps = followUps.listMaintenanceCardFollowUps(orderId, cardId, { actorId: adminId, role: 'admin', database: db });
  assert.equal(orderWithFollowUps[0].note, 'مراجعة المحول الشهر القادم');
  assert.ok(db.prepare(`SELECT 1 FROM audit_log WHERE entity_type = 'maintenance_card_follow_up'
    AND entity_id = ? AND action = 'maintenance_follow_up_cancelled'`).get(created.id));
  const migrationCount = db.prepare(`SELECT COUNT(*) AS count FROM schema_migrations
    WHERE version = '20261207-maintenance-card-follow-ups'`).get().count;
  migrateMaintenanceCardFollowUps(db);
  assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM schema_migrations
    WHERE version = '20261207-maintenance-card-follow-ups'`).get().count, migrationCount,
  'The additive migration is safe to rerun and keeps existing follow-up rows.');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_card_follow_ups WHERE id = ?').get(created.id).count, 1);
  db.prepare('DELETE FROM maintenance_orders WHERE id = ?').run(orderId);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_card_follow_ups WHERE id = ?').get(created.id).count, 0,
    'hard-purging an order also removes its card follow-ups without leaving foreign-key orphans');
});
