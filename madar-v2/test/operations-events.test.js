import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-operations-events-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'events.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.NODE_ENV = 'test';
process.env.COOKIE_SECURE = 'false';

const [{ db }, { initializeDatabase }, operationsEvents] = await Promise.all([
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/operations-events.js'),
]);
initializeDatabase({ initialAdminPassword: 'Operations-events-test-password!' });
const { getOperationsEventsAfter, publishOperationsEvent, subscribeOperationsEvents } = operationsEvents;

after(() => {
  db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

test('operations events fan out after publication and unsubscribe cleanly', () => {
  const existingEvents = getOperationsEventsAfter(0, { limit: 10_000 });
  const cursor = existingEvents.at(-1)?.id ?? 0;
  const received = [];
  const unsubscribe = subscribeOperationsEvents((event) => received.push(event));
  const published = publishOperationsEvent('rep.tracking.updated', {
    userId: 42,
    acceptedPoints: 3,
    type: 'attempted-override',
  });
  assert.deepEqual(getOperationsEventsAfter(cursor), [published]);
  unsubscribe();
  const publishedAfterUnsubscribe = publishOperationsEvent('rep.visit.submitted', { visitUuid: 'test-visit' });

  assert.equal(received.length, 1);
  assert.equal(received[0], published);
  assert.equal(published.type, 'rep.tracking.updated');
  assert.equal(published.userId, 42);
  assert.equal(published.acceptedPoints, 3);
  assert.ok(published.id);
  assert.ok(Number.isFinite(Date.parse(published.occurredAt)));
  assert.deepEqual(getOperationsEventsAfter(cursor), [published, publishedAfterUnsubscribe]);
});

test('a failed event subscriber cannot prevent delivery to other subscribers', () => {
  let delivered = false;
  const unsubscribe = subscribeOperationsEvents(() => { throw new Error('synthetic closed connection'); });
  const unsubscribeHealthy = subscribeOperationsEvents(() => { delivered = true; });

  assert.doesNotThrow(() => publishOperationsEvent('attendance.changed', { employeeId: 8 }));
  unsubscribe();
  unsubscribeHealthy();
  assert.equal(delivered, true);
});

test('failed SQLite publication is durably retried with a numeric cursor and no invented replay ID',()=>{
 const delivered=[];const unsubscribe=subscribeOperationsEvents(event=>delivered.push(event));
 db.exec("CREATE TRIGGER fail_operations_insert BEFORE INSERT ON operations_events BEGIN SELECT RAISE(ABORT,'isolated event write failure'); END");
 const control=publishOperationsEvent('rep.visit.submitted',{userId:77,visitUuid:'outbox-fixture'});
 assert.equal(control.id,null);assert.equal(control.type,'system.reconcile-required');
 db.exec('DROP TRIGGER fail_operations_insert');
 assert.equal(operationsEvents.flushPendingOperationsEvents().delivered,1);
 const event=delivered.find(item=>item.type==='rep.visit.submitted');assert.ok(Number.isSafeInteger(event.id));
 assert.equal(operationsEvents.flushPendingOperationsEvents().delivered,0);
 assert.equal(delivered.filter(item=>item.type==='rep.visit.submitted').length,1);
 unsubscribe();
});
test('cursor reconciliation resets a cursor from a future or restored database',()=>{
 assert.deepEqual(operationsEvents.getOperationsReplayCursor(Number.MAX_SAFE_INTEGER),{cursor:0,reconcile:true});
 assert.deepEqual(operationsEvents.getOperationsReplayCursor(0),{cursor:0,reconcile:false});
});

test('maintenance invalidations coalesce to the latest recipients and are consumed exactly once', () => {
  const clientId = Number(db.prepare("INSERT INTO clients (code, name) VALUES ('OUTBOX-CLIENT', 'Outbox fixture')")
    .run().lastInsertRowid);
  const orderId = Number(db.prepare("INSERT INTO maintenance_orders (order_code, client_id) VALUES ('OUTBOX-MNT', ?)")
    .run(clientId).lastInsertRowid);
  const repId = Number(db.prepare(`INSERT INTO users (username, password_hash, full_name, role, active)
    VALUES ('outbox-rep', 'fixture-hash', 'Outbox Rep', 'rep', 1)`).run().lastInsertRowid);

  // The table trigger coalesces these repeated invalidations under one durable key.
  db.prepare("UPDATE maintenance_orders SET notes = 'first' WHERE id = ?").run(orderId);
  db.prepare("UPDATE maintenance_orders SET notes = 'latest' WHERE id = ?").run(orderId);
  const pending = db.prepare("SELECT payload_json FROM operations_event_outbox WHERE publication_key = 'maintenance.reconcile'").get();
  assert.deepEqual(JSON.parse(pending.payload_json).recipientUserIds, [repId]);

  const delivered = operationsEvents.flushPendingOperationsEvents();
  assert.equal(delivered.delivered, 1);
  const event = db.prepare(`SELECT payload_json FROM operations_events
    WHERE event_type = 'maintenance.changed' ORDER BY event_id DESC LIMIT 1`).get();
  assert.deepEqual(JSON.parse(event.payload_json).recipientUserIds, [repId]);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM operations_event_outbox WHERE publication_key = 'maintenance.reconcile'").get().c, 0);
  assert.equal(operationsEvents.flushPendingOperationsEvents().delivered, 0);
});

test('two live connections receive an invalidation queued while the previous key is consumed', () => {
  const clientId = Number(db.prepare("INSERT INTO clients (code, name) VALUES ('OUTBOX-RACE-CLIENT', 'Outbox race fixture')")
    .run().lastInsertRowid);
  const orderId = Number(db.prepare("INSERT INTO maintenance_orders (order_code, client_id) VALUES ('OUTBOX-RACE-MNT', ?)")
    .run(clientId).lastInsertRowid);
  const firstRepId = Number(db.prepare(`INSERT INTO users (username, password_hash, full_name, role, active)
    VALUES ('outbox-race-rep-a', 'fixture-hash', 'Outbox Race Rep A', 'rep', 1)`).run().lastInsertRowid);
  db.prepare("UPDATE maintenance_orders SET notes = 'before consume' WHERE id = ?").run(orderId);

  const firstConnection = [];
  const secondConnection = [];
  const unsubscribeFirst = subscribeOperationsEvents((event) => firstConnection.push(event));
  const unsubscribeSecond = subscribeOperationsEvents((event) => secondConnection.push(event));

  db.exec(`CREATE TEMP TABLE outbox_race_guard (armed INTEGER NOT NULL);
    INSERT INTO outbox_race_guard (armed) VALUES (1);
    CREATE TEMP TRIGGER enqueue_latest_during_consume AFTER DELETE ON operations_event_outbox
    WHEN OLD.publication_key = 'maintenance.reconcile' AND (SELECT armed FROM outbox_race_guard) = 1
    BEGIN
      UPDATE outbox_race_guard SET armed = 0;
      INSERT INTO users (username, password_hash, full_name, role, active)
        VALUES ('outbox-race-rep-b', 'fixture-hash', 'Outbox Race Rep B', 'rep', 1);
      UPDATE maintenance_orders SET notes = 'latest during consume' WHERE id = ${orderId};
    END;`);

  try {
    const result = operationsEvents.flushPendingOperationsEvents();
    assert.equal(result.delivered, 2, 'the newly coalesced key must be consumed after the first transaction');
    const secondRepId = Number(db.prepare("SELECT id FROM users WHERE username = 'outbox-race-rep-b'").get().id);
    const expectedRecipients = db.prepare("SELECT id FROM users WHERE role = 'rep' AND active = 1 AND deleted_at IS NULL ORDER BY id")
      .all().map((row) => Number(row.id));
    for (const connection of [firstConnection, secondConnection]) {
      const maintenanceEvents = connection.filter((event) => event.type === 'maintenance.changed');
      assert.equal(maintenanceEvents.length, 2, 'both live connections receive both committed invalidations');
      assert.ok(maintenanceEvents.at(-1).recipientUserIds.includes(firstRepId));
      assert.ok(maintenanceEvents.at(-1).recipientUserIds.includes(secondRepId));
      assert.deepEqual(maintenanceEvents.at(-1).recipientUserIds, expectedRecipients);
    }
    assert.equal(db.prepare("SELECT COUNT(*) c FROM operations_event_outbox WHERE publication_key = 'maintenance.reconcile'").get().c, 0);
    assert.equal(operationsEvents.flushPendingOperationsEvents().delivered, 0);
  } finally {
    unsubscribeFirst();
    unsubscribeSecond();
    db.exec('DROP TRIGGER IF EXISTS enqueue_latest_during_consume; DROP TABLE IF EXISTS outbox_race_guard;');
  }
});
