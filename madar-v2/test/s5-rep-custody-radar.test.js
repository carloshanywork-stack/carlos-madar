import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';
import { createCustodyOperationId, custodyQueueKey, readCustodyOutbox, writeCustodyOutbox } from '../client/src/modules/rep/custody-outbox.js';

const root = mkdtempSync(join(tmpdir(), 'madar-v2-s5-custody-'));
process.env.MADAR_V2_DATABASE_PATH = join(root, 'test.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(root, 'storage');
process.env.MADAR_V2_DATA_DIR = join(root, 'data');
process.env.MADAR_V2_OFFLINE_MAP_PATH = join(root, 'missing-map.mbtiles');
process.env.MADAR_V2_OFFLINE_MAPS_DIR = '';
process.env.STORAGE_MOUNT_PATH = '';
process.env.NODE_ENV = 'test';
process.env.COOKIE_SECURE = 'false';
process.env.GOOGLE_MAPS_API_KEY = '';
process.env.MADAR_V2_JWT_SECRET = 's5-custody-test-secret-at-least-32-bytes-long';

const [{ app }, { db }, { initializeDatabase }, maintenance] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/maintenance/service.js'),
]);

initializeDatabase({ initialAdminPassword: 'S5-Admin-Password-2026!' });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

async function request(path, cookie, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: response.status,
    body: await response.json().catch(() => null),
    cookie: response.headers.getSetCookie?.()[0]?.split(';')[0] ?? response.headers.get('set-cookie')?.split(';')[0] ?? '',
  };
}

async function createRep(username) {
  const created = await request('/api/users', (await login('admin', 'S5-Admin-Password-2026!')).cookie, {
    username, full_name: `S5 ${username}`, role: 'rep', assignedRegions: ['القاهرة'], password: 'S5-Rep-Password-2026!',
  });
  assert.equal(created.status, 201);
  const signedIn = await login(username, 'S5-Rep-Password-2026!');
  return { id: Number(created.body.id), cookie: signedIn.cookie };
}

async function login(username, password) {
  return request('/api/auth/login', null, { username, password });
}

const admin = await login('admin', 'S5-Admin-Password-2026!');
assert.equal(admin.status, 200);
const rep = await createRep(`rep-${randomUUID().slice(0, 8)}`);
const otherRep = await createRep(`rep-${randomUUID().slice(0, 8)}`);

const clientId = Number(db.prepare("INSERT INTO clients (code, name) VALUES (?, 'S5 عميل')")
  .run(`S5-${randomUUID().slice(0, 8)}`).lastInsertRowid);
const orderId = Number(db.prepare(`INSERT INTO maintenance_orders (order_code, client_id, area, status)
  VALUES (?, ?, 'القاهرة', 'in_progress')`).run(`S5-M-${randomUUID().slice(0, 6)}`, clientId).lastInsertRowid);
db.prepare('INSERT INTO maintenance_order_reps (order_id, user_id) VALUES (?, ?)').run(orderId, rep.id);
const machineId = Number(db.prepare('INSERT INTO machines (code, name_ar, area) VALUES (?, ?, ?)')
  .run(`S5-${randomUUID().slice(0, 6)}`, 'ماكينة اختبار عهدة', 'القاهرة').lastInsertRowid);
const cardId = Number(db.prepare('INSERT INTO maintenance_cards (order_id, machine_id) VALUES (?, ?)')
  .run(orderId, machineId).lastInsertRowid);
const materialId = Number(db.prepare(`INSERT INTO materials (code, name, unit, stock, unit_cost_cents)
  VALUES (?, 'فلتر اختبار', 'piece', 20, 100)`).run(`S5-${randomUUID().slice(0, 6)}`).lastInsertRowid);
const employeeId = Number(db.prepare('SELECT id FROM employees WHERE user_id = ?').get(rep.id)?.id);
assert.ok(employeeId > 0, 'rep profile migration links an employee');
maintenance.issueMaintenanceConsumable(orderId, { materialId, employeeId, cardId, quantity: 5 }, rep.id, db);

test('rep custody outbox keeps the same UUID and payload after a lost response', () => {
  const records = new Map();
  const storage = {
    getItem: (key) => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
  };
  const queueKey = custodyQueueKey(27);
  const operation = { operationId: createCustodyOperationId(), action: 'consume', orderId: 9, cardId: 3, materialId: 4, quantity: 2 };
  assert.match(operation.operationId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(writeCustodyOutbox(storage, queueKey, [operation]), true);
  const afterConnectionLoss = readCustodyOutbox(storage, queueKey);
  assert.deepEqual(afterConnectionLoss, [operation]);
  assert.equal(writeCustodyOutbox(storage, queueKey, afterConnectionLoss), true);
  assert.deepEqual(readCustodyOutbox(storage, queueKey), [operation]);
  assert.deepEqual(readCustodyOutbox(storage, `${queueKey}:other-rep`), []);
});

test('rep reads only assigned custody and uses fixed identity from the authenticated session', async () => {
  const response = await request('/api/rep/custody', rep.cookie);
  assert.equal(response.status, 200);
  assert.equal(response.body.items.length, 1);
  assert.equal(response.body.items[0].orderId, orderId);
  assert.equal(response.body.items[0].cardId, cardId);
  assert.equal(response.body.items[0].availableQuantity, 5);
  assert.equal((await request('/api/rep/custody', otherRep.cookie)).body.items.length, 0);
  const spoofed = await request('/api/rep/custody/sync', rep.cookie, {
    operationId: randomUUID(), action: 'consume', orderId, cardId, materialId, quantity: 1, repUserId: otherRep.id,
  });
  assert.equal(spoofed.status, 400);
});

test('consume retry is idempotent, payload conflict is rejected, and it reduces only assigned balance', async () => {
  const operationId = randomUUID();
  const payload = { operationId, action: 'consume', orderId, cardId, materialId, quantity: 2 };
  const movementsBefore = db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE source_type = 'maintenance_custody'").get().count;
  const first = await request('/api/rep/custody/sync', rep.cookie, payload);
  assert.equal(first.status, 201);
  assert.equal(first.body.remainingQuantity, 3);
  const retry = await request('/api/rep/custody/sync', rep.cookie, payload);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.idempotent, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM rep_custody_operations WHERE operation_id = ?').get(operationId).count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE source_type = 'maintenance_custody'").get().count, movementsBefore);
  const conflict = await request('/api/rep/custody/sync', rep.cookie, { ...payload, quantity: 1 });
  assert.equal(conflict.status, 409);
  const foreignRetry = await request('/api/rep/custody/sync', otherRep.cookie, payload);
  assert.equal(foreignRetry.status, 409);
  const balance = await request('/api/rep/custody', rep.cookie);
  assert.equal(balance.body.items[0].availableQuantity, 3);
  const unassignedOrder = Number(db.prepare(`INSERT INTO maintenance_orders (order_code, client_id, area, status)
    VALUES (?, ?, 'القاهرة', 'in_progress')`).run(`S5-U-${randomUUID().slice(0, 6)}`, clientId).lastInsertRowid);
  const blocked = await request('/api/rep/custody/sync', otherRep.cookie, {
    operationId: randomUUID(), action: 'consume', orderId: unassignedOrder, materialId, quantity: 1,
  });
  assert.equal(blocked.status, 404);
});

test('return restores warehouse once and cannot exceed custody left after consumption', async () => {
  const beforeStock = db.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock;
  const returnsBefore = db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE source_type = 'maintenance_custody' AND kind = 'return'").get().count;
  const failedOperationId = randomUUID();
  db.exec(`CREATE TRIGGER fail_s5_rep_custody_return BEFORE INSERT ON audit_log
    WHEN NEW.action = 'rep_custody_return'
    BEGIN SELECT RAISE(ABORT, 'isolated S5 audit failure'); END;`);
  const failedReturn = await request('/api/rep/custody/sync', rep.cookie, {
    operationId: failedOperationId, action: 'return', orderId, cardId, materialId, quantity: 0.5,
  });
  db.exec('DROP TRIGGER fail_s5_rep_custody_return;');
  assert.equal(failedReturn.status, 500);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock, beforeStock);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM rep_custody_operations WHERE operation_id = ?').get(failedOperationId).count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE source_type = 'maintenance_custody' AND kind = 'return'").get().count, returnsBefore);

  const operationId = randomUUID();
  const payload = { operationId, action: 'return', orderId, cardId, materialId, quantity: 1 };
  const first = await request('/api/rep/custody/sync', rep.cookie, payload);
  assert.equal(first.status, 201);
  assert.ok(first.body.movementId > 0);
  const retry = await request('/api/rep/custody/sync', rep.cookie, payload);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.idempotent, true);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock, beforeStock + 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inventory_movements WHERE source_type = 'maintenance_custody' AND kind = 'return'").get().count, 1);
  const overReturn = await request('/api/rep/custody/sync', rep.cookie, {
    operationId: randomUUID(), action: 'return', orderId, cardId, materialId, quantity: 3,
  });
  assert.equal(overReturn.status, 409);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id = ?').get(materialId).stock, beforeStock + 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM invoices').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM workshop_orders').get().count, 0);
});

test('map settings expose only key availability and radar retains recent, stale, and absent location states', async () => {
  const mapStatus = await request('/api/supervisor/map/status', admin.cookie);
  assert.equal(mapStatus.status, 200);
  assert.equal(mapStatus.body.googleMapsConfigured, false);
  assert.equal(JSON.stringify(mapStatus.body).includes('API key'), false);

  const recentAt = new Date(Date.now() - 60_000).toISOString();
  const staleAt = new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString();
  db.prepare('UPDATE users SET last_location_json = ? WHERE id = ?')
    .run(JSON.stringify({ latitude: 30.04, longitude: 31.23, accuracy: 8, updatedAt: recentAt }), rep.id);
  db.prepare('UPDATE users SET last_location_json = ? WHERE id = ?')
    .run(JSON.stringify({ latitude: 30.05, longitude: 31.24, accuracy: 42, updatedAt: staleAt }), otherRep.id);
  const radar = await request('/api/supervisor/radar', admin.cookie);
  const representatives = radar.body.representatives;
  const recent = representatives.find((item) => item.id === rep.id);
  const stale = representatives.find((item) => item.id === otherRep.id);
  assert.equal(recent.lastLocation.updatedAt, recentAt);
  assert.equal(recent.lastLocation.accuracy, 8);
  assert.equal(stale.lastLocation.updatedAt, staleAt);
  assert.equal(stale.lastLocation.accuracy, 42);
  db.prepare('UPDATE users SET last_location_json = NULL WHERE id = ?').run(otherRep.id);
  const radarWithoutLocation = await request('/api/supervisor/radar', admin.cookie);
  assert.equal(radarWithoutLocation.body.representatives.find((item) => item.id === otherRep.id).lastLocation, null);
  assert.equal(readFileSync(new URL('../client/src/modules/supervisor/SupervisorRadarMap.jsx', import.meta.url), 'utf8')
    .includes('https://www.google.com/maps?q='), true);
});

test('supervisor rep route supports ?date= and inclusive ?from=&to= up to 31 days with Cairo midnight boundaries', async () => {
  // 2026-12-01T21:59:59Z is 2026-12-01 23:59:59 in Africa/Cairo (UTC+2)
  // 2026-12-01T22:00:00Z is 2026-12-02 00:00:00 in Africa/Cairo (UTC+2)
  db.prepare(`INSERT INTO rep_location_breadcrumbs (user_id, work_date, latitude, longitude, accuracy, speed, recorded_at)
    VALUES (?, '2026-12-01', 30.0444, 31.2357, 8, 25, '2026-12-01T21:59:59.000Z'),
           (?, '2026-12-02', 30.0500, 31.2400, 8, 30, '2026-12-01T22:00:00.000Z'),
           (?, '2026-12-03', 30.0600, 31.2500, 8, 20, '2026-12-03T10:00:00.000Z')`)
    .run(rep.id, rep.id, rep.id);

  // Single day preserves original shape
  const single = await request(`/api/supervisor/reps/${rep.id}/route?date=2026-12-01`, admin.cookie);
  assert.equal(single.status, 200);
  assert.equal(single.body.date, '2026-12-01');
  assert.equal(single.body.polyline.length, 1);
  assert.equal(single.body.polyline[0].recordedAt, '2026-12-01T21:59:59.000Z');

  // 7-day inclusive range with empty days
  const rangeRes = await fetch(`${baseUrl}/api/supervisor/reps/${rep.id}/route?from=2026-12-01&to=2026-12-07`, {
    headers: { Cookie: admin.cookie },
  });
  assert.equal(rangeRes.status, 200);
  const cc = rangeRes.headers.get('cache-control') ?? '';
  assert.ok(cc.includes('private') && cc.includes('no-store'));
  const rangeBody = await rangeRes.json();
  assert.equal(rangeBody.from, '2026-12-01');
  assert.equal(rangeBody.to, '2026-12-07');
  assert.equal(rangeBody.days.length, 7);
  assert.deepEqual(rangeBody.days.map((d) => d.date), [
    '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07',
  ]);
  assert.equal(rangeBody.days[0].polyline.length, 1);
  assert.equal(rangeBody.days[1].polyline.length, 1);
  assert.equal(rangeBody.days[1].polyline[0].recordedAt, '2026-12-01T22:00:00.000Z');
  assert.equal(rangeBody.days[2].polyline.length, 1);
  assert.equal(rangeBody.days[3].polyline.length, 0);

  // >31 days rejected
  const tooLong = await request(`/api/supervisor/reps/${rep.id}/route?from=2026-11-01&to=2026-12-05`, admin.cookie);
  assert.equal(tooLong.status, 400);

  // Unauthorized role rejected
  const repForbidden = await request(`/api/supervisor/reps/${rep.id}/route?from=2026-12-01&to=2026-12-07`, rep.cookie);
  assert.equal(repForbidden.status, 403);
});
