import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZipArchive } from 'archiver';
import bcrypt from 'bcryptjs';
import sharp from 'sharp';
import yauzl from 'yauzl';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-multi-area-'));
const storageRoot = join(temporaryDirectory, 'storage');
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'test.sqlite');
process.env.MADAR_V2_DATA_DIR = join(temporaryDirectory, 'data');
process.env.MADAR_V2_STORAGE_ROOT = storageRoot;
process.env.MADAR_V2_BACKUP_ROOT = join(temporaryDirectory, 'Backups');
process.env.NODE_ENV = 'test';

const [{ app }, { db }, { initializeDatabase }, {
  recoverMaintenanceCardDeletions,
  recoverMaintenanceMachineDecommissions,
  recoverUnmatchedMaintenanceFolderDeletions,
  recoverTestMockPurges,
}, { buildMaintenanceDocx, buildMaintenancePptx }] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/maintenance/service.js'),
  import('../server/modules/maintenance/export.js'),
]);

const adminPassword = 'multi-area-admin-password';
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
const cookie = (login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie'))?.split(';', 1)[0];
assert.ok(cookie);

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

async function request(path, options = {}, requestCookie = cookie) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { ...(options.headers ?? {}), cookie: requestCookie },
  });
  const contentType = response.headers.get('content-type') ?? '';
  const body = contentType.includes('application/json')
    ? await response.json()
    : Buffer.from(await response.arrayBuffer());
  return { response, body };
}

function json(method, body) {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

test('test mock order creates and assigns an isolated visit; geofence reset clears and audits the machine location', async () => {
  const repId = Number(db.prepare(`INSERT INTO users (username, password_hash, full_name, role)
    VALUES (?, ?, ?, 'rep')`).run(`mock-rep-${randomUUID()}`, bcrypt.hashSync('test-rep-password', 4), 'Mock Test Rep').lastInsertRowid);
  const created = await request('/api/maintenance/orders/test-mock', json('POST', { representativeId: repId, regionName: 'QA North' }));
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  assert.match(created.body.order_code, /^MN-TEST-[A-F0-9]{32}$/);
  assert.equal(created.body.cards.length, 1);
  assert.equal(created.body.cards[0].machine_code, created.body.order_code.replace('MN-TEST-', 'TEST-ATM-'));
  assert.equal(created.body.representatives.some((rep) => Number(rep.id) === repId), true);
  const machineId = Number(created.body.cards[0].machine_id);
  db.prepare('UPDATE machines SET latitude = 30.1, longitude = 31.2, is_location_locked = 1 WHERE id = ?').run(machineId);
  const reset = await request(`/api/maintenance/machines/${machineId}/reset-location`, json('POST', {}));
  assert.equal(reset.response.status, 200, JSON.stringify(reset.body));
  assert.equal(reset.body.machine.latitude, null);
  assert.equal(reset.body.machine.longitude, null);
  assert.equal(reset.body.machine.is_location_locked, 0);
  assert.equal(reset.body.machine.geofence_radius_meters, 50);
  assert.equal(db.prepare(`SELECT action FROM audit_log WHERE entity_type = 'machine' AND entity_id = ? ORDER BY id DESC LIMIT 1`).get(String(machineId)).action, 'RESET_MACHINE_LOCATION');
});

test('deleting one isolated training order permanently removes its machine, visit, photos, and files without affecting another', async () => {
  const repId = Number(db.prepare(`INSERT INTO users (username, password_hash, full_name, role)
    VALUES (?, ?, ?, 'rep')`).run(`purge-rep-${randomUUID()}`, bcrypt.hashSync('test-rep-password', 4), 'Purge Test Rep').lastInsertRowid);
  const first = await request('/api/maintenance/orders/test-mock', json('POST', { representativeId: repId, regionName: 'QA Training' }));
  const second = await request('/api/maintenance/orders/test-mock', json('POST', { representativeId: repId, regionName: 'QA Training' }));
  assert.equal(first.response.status, 201);
  assert.equal(second.response.status, 201);
  const orderId = first.body.id;
  const machineId = first.body.cards[0].machine_id;
  const machineCode = first.body.cards[0].machine_code;
  assert.notEqual(machineCode, second.body.cards[0].machine_code);
  const machineFolder = join(storageRoot, 'Machines', machineCode);
  mkdirSync(machineFolder, { recursive: true });
  writeFileSync(join(machineFolder, 'training.jpg'), 'training-photo');
  const visitUuid = randomUUID();
  const finalPath = `Areas/2026/nov/QA Training/${machineCode}_ماكينة تجريبية لاختبار التطبيق/${first.body.order_code}`;
  const finalFolder = join(storageRoot, finalPath);
  mkdirSync(join(finalFolder, 'Before'), { recursive: true });
  writeFileSync(join(finalFolder, 'Before', `${visitUuid}_0001.jpg`), 'visit-photo');
  db.prepare('UPDATE maintenance_cards SET before_photos_json = ? WHERE id = ?')
    .run(JSON.stringify([`${finalPath}/Before/${visitUuid}_0001.jpg`]), first.body.cards[0].id);
  const visitId = Number(db.prepare(`INSERT INTO rep_visits
    (visit_uuid, rep_user_id, order_id, card_id, machine_id, order_code, machine_code, region_name,
     payload_sha256, status, captured_at, staging_path, final_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'QA Training', ?, 'completed', ?, ?, ?)`).run(
    visitUuid, repId, orderId, first.body.cards[0].id, machineId, first.body.order_code, machineCode,
    'a'.repeat(64), '2026-11-13T09:00:00.000Z', `.madar-recovery/rep-visits/${visitUuid}`, finalPath,
  ).lastInsertRowid);
  db.prepare(`INSERT INTO rep_visit_photos (visit_id, phase, ordinal, stored_path, captured_at)
    VALUES (?, 'before', 0, ?, ?)`).run(visitId, `${finalPath}/Before/${visitUuid}_0001.jpg`, '2026-11-13T09:00:00.000Z');
  const anonymous = await fetch(`${baseUrl}/api/maintenance/orders/${orderId}/test-mock`, { method: 'DELETE' });
  assert.equal(anonymous.status, 401);
  const testClientId = Number(db.prepare("SELECT id FROM clients WHERE code = 'C-TEST'").get().id);
  const otherOrderId = Number(db.prepare(`INSERT INTO maintenance_orders (order_code, client_id, area, notes)
    VALUES (?, ?, 'QA Training', 'Non-test order')`).run(`MN-REAL-${randomUUID()}`, testClientId).lastInsertRowid);
  const sharedCardId = Number(db.prepare('INSERT INTO maintenance_cards (order_id, machine_id) VALUES (?, ?)')
    .run(otherOrderId, machineId).lastInsertRowid);
  const sharedRejected = await request(`/api/maintenance/orders/${orderId}/test-mock`, { method: 'DELETE' });
  assert.equal(sharedRejected.response.status, 409);
  assert.ok(db.prepare('SELECT id FROM machines WHERE id = ?').get(machineId));
  assert.equal(existsSync(machineFolder), true);
  db.prepare('DELETE FROM maintenance_cards WHERE id = ?').run(sharedCardId);
  db.prepare('DELETE FROM maintenance_orders WHERE id = ?').run(otherOrderId);
  const deleted = await request(`/api/maintenance/orders/${orderId}/test-mock`, { method: 'DELETE' });
  assert.equal(deleted.response.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.permanentlyDeleted, true);
  assert.equal(deleted.body.cleanupPending, false);
  for (const [table, column, id] of [
    ['maintenance_orders', 'id', orderId], ['machines', 'id', machineId],
    ['maintenance_cards', 'order_id', orderId], ['rep_visits', 'id', visitId],
    ['rep_visit_photos', 'visit_id', visitId], ['client_machines', 'machine_id', machineId],
  ]) assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = ?`).get(id).count, 0, table);
  assert.equal(existsSync(machineFolder), false);
  assert.equal(existsSync(finalFolder), false);
  assert.ok(db.prepare('SELECT id FROM maintenance_orders WHERE id = ?').get(second.body.id));
  assert.ok(db.prepare('SELECT id FROM machines WHERE id = ?').get(second.body.cards[0].machine_id));
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  assert.equal(db.prepare("SELECT action FROM audit_log WHERE entity_type = 'maintenance_order' AND entity_id = ? ORDER BY id DESC LIMIT 1")
    .get(String(orderId)).action, 'purge_test_mock_order');
  assert.deepEqual(await recoverTestMockPurges(db), { recoveredCount: 0 });
});

test('prepared test purge restores staged files and makes the order visible again after interruption', async () => {
  const repId = Number(db.prepare("SELECT id FROM users WHERE role = 'rep' AND active = 1 ORDER BY id LIMIT 1").get().id);
  const created = await request('/api/maintenance/orders/test-mock', json('POST', { representativeId: repId }));
  assert.equal(created.response.status, 201);
  const machineCode = created.body.cards[0].machine_code;
  const machineFolder = join(storageRoot, 'Machines', machineCode);
  mkdirSync(machineFolder, { recursive: true });
  writeFileSync(join(machineFolder, 'training.jpg'), 'training-photo');
  const operationId = randomUUID();
  const stage = join(storageRoot, '.madar-recovery', 'test-mock-purges', operationId);
  mkdirSync(stage, { recursive: true });
  db.transaction(() => {
    db.prepare("UPDATE maintenance_orders SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?").run(created.body.id);
    db.prepare(`INSERT INTO test_mock_purge_operations (operation_id, order_id, order_code, targets_json, state)
      VALUES (?, ?, ?, ?, 'prepared')`).run(operationId, created.body.id, created.body.order_code,
      JSON.stringify({ orders: [{ id: created.body.id, orderCode: created.body.order_code, deletedAt: null }],
        targets: [{ path: `Machines/${machineCode}`, kind: 'directory' }] }));
  }).immediate();
  renameSync(machineFolder, join(stage, 'item-0'));
  assert.deepEqual(await recoverTestMockPurges(db), { recoveredCount: 1 });
  assert.equal(readFileSync(join(machineFolder, 'training.jpg'), 'utf8'), 'training-photo');
  assert.equal(db.prepare('SELECT deleted_at FROM maintenance_orders WHERE id = ?').get(created.body.id).deleted_at, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM test_mock_purge_operations WHERE operation_id = ?').get(operationId).count, 0);
});

test('legacy shared test machine purge removes all linked test orders including previously hidden ones', async () => {
  const repId = Number(db.prepare("SELECT id FROM users WHERE role = 'rep' AND active = 1 ORDER BY id LIMIT 1").get().id);
  const other = await request('/api/maintenance/orders/test-mock', json('POST', { representativeId: repId }));
  assert.equal(other.response.status, 201);
  const clientId = Number(db.prepare("SELECT id FROM clients WHERE code = 'C-TEST'").get().id);
  const machineId = Number(db.prepare(`INSERT INTO machines (code, name_ar, name_en, area)
    VALUES ('TEST-ATM-44', 'ماكينة تجريبية لاختبار التطبيق', 'Test ATM', 'Legacy Training')`).run().lastInsertRowid);
  db.prepare('INSERT INTO client_machines (client_id, machine_id, site_area) VALUES (?, ?, ?)')
    .run(clientId, machineId, 'Legacy Training');
  const orderIds = [];
  for (let index = 0; index < 2; index += 1) {
    const orderCode = `MN-TEST-${randomUUID().slice(0, 8).toUpperCase()}`;
    const orderId = Number(db.prepare(`INSERT INTO maintenance_orders (order_code, client_id, area, notes)
      VALUES (?, ?, 'Legacy Training', 'Test order for mobile representative workflow')`).run(orderCode, clientId).lastInsertRowid);
    db.prepare('INSERT INTO maintenance_cards (order_id, machine_id) VALUES (?, ?)').run(orderId, machineId);
    orderIds.push(orderId);
  }
  db.prepare('UPDATE maintenance_orders SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?').run(orderIds[1]);
  const folder = join(storageRoot, 'Machines', 'TEST-ATM-44');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'legacy.jpg'), 'training-photo');
  const oldVisitUuid = randomUUID();
  const oldVisitFolder = 'Areas/Legacy Training/2026/11/TEST-ATM-999_ماكينة تجريبية لاختبار التطبيق';
  mkdirSync(join(storageRoot, oldVisitFolder, 'Before'), { recursive: true });
  writeFileSync(join(storageRoot, oldVisitFolder, 'Before', `${oldVisitUuid}_0001.jpg`), 'old-photo');
  const firstCardId = Number(db.prepare('SELECT id FROM maintenance_cards WHERE order_id = ?').get(orderIds[0]).id);
  db.prepare('UPDATE maintenance_cards SET before_photos_json = ? WHERE id = ?')
    .run(JSON.stringify([`${oldVisitFolder}/Before/${oldVisitUuid}_0001.jpg`]), firstCardId);
  db.prepare(`INSERT INTO rep_visits
    (visit_uuid, rep_user_id, order_id, card_id, machine_id, order_code, machine_code, region_name,
     payload_sha256, status, captured_at, staging_path, final_path)
    VALUES (?, ?, ?, ?, ?, ?, 'TEST-ATM-999', 'Legacy Training', ?, 'completed', ?, ?, ?)`).run(
    oldVisitUuid, repId, orderIds[0], firstCardId, machineId,
    db.prepare('SELECT order_code FROM maintenance_orders WHERE id = ?').get(orderIds[0]).order_code,
    'b'.repeat(64), '2026-11-13T09:00:00.000Z', `.madar-recovery/rep-visits/${oldVisitUuid}`, oldVisitFolder,
  );
  const deleted = await request(`/api/maintenance/orders/${orderIds[0]}/test-mock`, { method: 'DELETE' });
  assert.equal(deleted.response.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.deletedOrderCount, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_orders WHERE id IN (?, ?)').get(...orderIds).count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM machines WHERE id = ?').get(machineId).count, 0);
  assert.equal(existsSync(folder), false);
  assert.equal(existsSync(join(storageRoot, oldVisitFolder)), false);
  assert.ok(db.prepare('SELECT id FROM maintenance_orders WHERE id = ?').get(other.body.id));
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('failed test purge transaction restores staged files and keeps the training order usable', async () => {
  const repId = Number(db.prepare("SELECT id FROM users WHERE role = 'rep' AND active = 1 ORDER BY id LIMIT 1").get().id);
  const created = await request('/api/maintenance/orders/test-mock', json('POST', { representativeId: repId }));
  assert.equal(created.response.status, 201);
  const machineId = created.body.cards[0].machine_id;
  const folder = join(storageRoot, 'Machines', created.body.cards[0].machine_code);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'keep.jpg'), 'must-survive');
  db.exec(`CREATE TRIGGER test_mock_purge_fail_delete BEFORE DELETE ON machines
    WHEN OLD.id = ${Number(machineId)} BEGIN SELECT RAISE(ABORT, 'injected purge failure'); END;`);
  try {
    const failed = await request(`/api/maintenance/orders/${created.body.id}/test-mock`, { method: 'DELETE' });
    assert.equal(failed.response.status, 500);
    assert.equal(readFileSync(join(folder, 'keep.jpg'), 'utf8'), 'must-survive');
    assert.ok(db.prepare('SELECT id FROM machines WHERE id = ?').get(machineId));
    assert.equal(db.prepare('SELECT deleted_at FROM maintenance_orders WHERE id = ?').get(created.body.id).deleted_at, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM test_mock_purge_operations').get().count, 0);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  } finally {
    db.exec('DROP TRIGGER test_mock_purge_fail_delete');
  }
});

test('committed test purge recovery finishes deleting staged files after interruption', async () => {
  const operationId = randomUUID();
  const stage = join(storageRoot, '.madar-recovery', 'test-mock-purges', operationId);
  mkdirSync(join(stage, 'item-0'), { recursive: true });
  writeFileSync(join(stage, 'item-0', 'old-photo.jpg'), 'already-deleted-training-photo');
  const missingOrderId = 9_000_000;
  assert.equal(db.prepare('SELECT id FROM maintenance_orders WHERE id = ?').get(missingOrderId), undefined);
  db.prepare(`INSERT INTO test_mock_purge_operations (operation_id, order_id, order_code, targets_json, state)
    VALUES (?, ?, ?, ?, 'committed')`).run(operationId, missingOrderId, 'MN-TEST-INTERRUPTED',
    JSON.stringify({ orders: [{ id: missingOrderId, orderCode: 'MN-TEST-INTERRUPTED', deletedAt: null }],
      targets: [{ path: 'Machines/TEST-ATM-INTERRUPTED', kind: 'directory' }] }));
  assert.deepEqual(await recoverTestMockPurges(db), { recoveredCount: 1 });
  assert.equal(existsSync(stage), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM test_mock_purge_operations WHERE operation_id = ?')
    .get(operationId).count, 0);
});

test('machine-directory purge removes a training machine even when its only order was hidden earlier', async () => {
  const repId = Number(db.prepare("SELECT id FROM users WHERE role = 'rep' AND active = 1 ORDER BY id LIMIT 1").get().id);
  const created = await request('/api/maintenance/orders/test-mock', json('POST', { representativeId: repId }));
  assert.equal(created.response.status, 201);
  const machineId = created.body.cards[0].machine_id;
  db.prepare('UPDATE maintenance_orders SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?').run(created.body.id);
  const result = await request(`/api/maintenance/machines/${machineId}/test-mock`, { method: 'DELETE' });
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.deletedOrderCount, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_orders WHERE id = ?').get(created.body.id).count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM machines WHERE id = ?').get(machineId).count, 0);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

function assertNoCache(response) {
  const cacheControl = response.headers.get('cache-control') ?? '';
  for (const directive of ['private', 'no-cache', 'no-store', 'must-revalidate']) {
    assert.ok(cacheControl.includes(directive), `cache-control must include ${directive}; got ${cacheControl}`);
  }
  assert.equal(response.headers.get('pragma'), 'no-cache');
  assert.equal(response.headers.get('expires'), '0');
}

function readZipImageDimensions(buffer, directory) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (openError, zipfile) => {
      if (openError) return reject(openError);
      const dimensions = [];
      zipfile.once('error', reject);
      zipfile.on('entry', (entry) => {
        if (!entry.fileName.startsWith(directory) || !/\.(?:jpe?g|png|webp)$/i.test(entry.fileName)) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (streamError, stream) => {
          if (streamError) return reject(streamError);
          const chunks = [];
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.once('error', reject);
          stream.once('end', async () => {
            try {
              dimensions.push(await sharp(Buffer.concat(chunks)).metadata());
              zipfile.readEntry();
            } catch (error) {
              reject(error);
            }
          });
        });
      });
      zipfile.once('end', () => resolve(dimensions));
      zipfile.readEntry();
    });
  });
}

function createZip(entries) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const archive = new ZipArchive({ zlib: { level: 1 } });
    archive.on('data', (chunk) => chunks.push(chunk));
    archive.once('error', reject);
    archive.once('end', () => resolve(Buffer.concat(chunks)));
    for (const [name, contents] of entries) archive.append(contents, { name });
    archive.finalize();
  });
}

test('maintenance orders accept multiple areas and use every selected area for population, matching, and filtering', async () => {
  const clientId = Number(db.prepare('INSERT INTO clients (code, name) VALUES (?, ?)').run('C-MULTI-AREA', 'Multi Area Client').lastInsertRowid);
  const insertMachine = db.prepare('INSERT INTO machines (code, name_ar, area) VALUES (?, ?, ?)');
  const northMachine = Number(insertMachine.run('NORTH-AREA-01', 'ماكينة الشمال', 'North').lastInsertRowid);
  const southMachine = Number(insertMachine.run('SOUTH-AREA-01', 'ماكينة الجنوب', 'South').lastInsertRowid);
  const outsideMachine = Number(insertMachine.run('OUTSIDE-AREA-01', 'ماكينة خارج المناطق', 'West').lastInsertRowid);

  const arrayOrder = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: ['North', 'South', ' north '],
    employeeIds: [],
    autoPopulateAreaMachines: true,
  }));
  assert.equal(arrayOrder.response.status, 201, JSON.stringify(arrayOrder.body));
  const ordersList = await request('/api/maintenance/orders?status=in_progress');
  assert.equal(ordersList.response.status, 200);
  assertNoCache(ordersList.response);
  const orderDetail = await request(`/api/maintenance/orders/${arrayOrder.body.id}`);
  assert.equal(orderDetail.response.status, 200);
  assertNoCache(orderDetail.response);
  assert.equal(arrayOrder.body.area, 'North، South');
  assert.deepEqual(new Set(arrayOrder.body.cards.map((card) => card.machine_id)), new Set([northMachine, southMachine]));
  assert.equal(arrayOrder.body.cards.some((card) => card.machine_id === outsideMachine), false);
  const initialProgress = await request(`/api/maintenance/orders/${arrayOrder.body.id}/trip-progress`);
  assert.equal(initialProgress.response.status, 200);
  assert.deepEqual(initialProgress.body, {
    percent: 0,
    processed: 0,
    total: 0,
    stage: 'بانتظار بدء فحص مجلد الرحلة...',
  });

  const areaFilteredMachines = await request('/api/maintenance/machines?area=North%2C%20South&limit=100');
  assert.equal(areaFilteredMachines.response.status, 200);
  assert.deepEqual(new Set(areaFilteredMachines.body.machines.map((machine) => machine.area)), new Set(['North', 'South']));
  assert.equal(areaFilteredMachines.body.total, 2);

  const legacyAreaOrder = await request('/api/maintenance/orders', json('POST', {
    clientId,
    area: 'North, South، North',
    employeeIds: [],
    autoPopulateAreaMachines: false,
  }));
  assert.equal(legacyAreaOrder.response.status, 201, JSON.stringify(legacyAreaOrder.body));
  assert.equal(legacyAreaOrder.body.area, 'North، South');

  const populatedSouth = await request(`/api/maintenance/orders/${legacyAreaOrder.body.id}/populate-area`, json('POST', { area: 'South' }));
  assert.equal(populatedSouth.response.status, 200, JSON.stringify(populatedSouth.body));
  assert.equal(populatedSouth.body.addedCount, 1);
  const addedNorth = await request(`/api/maintenance/orders/${legacyAreaOrder.body.id}/cards`, json('POST', { machineId: northMachine }));
  assert.equal(addedNorth.response.status, 201, JSON.stringify(addedNorth.body));

  const tripPhoto = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#357a68' } }).png().toBuffer();
  const tripZip = await createZip([
    ['Unknown Field Site/Before/before.png', tripPhoto],
    ['Unknown Field Site/After/after.png', tripPhoto],
  ]);
  const tripForm = new FormData();
  tripForm.append('file', new Blob([tripZip], { type: 'application/zip' }), 'multi-area-trip.zip');
  const processed = await request(`/api/maintenance/orders/${legacyAreaOrder.body.id}/process-folder`, {
    method: 'POST',
    body: tripForm,
  });
  assert.equal(processed.response.status, 200, JSON.stringify(processed.body));
  assert.equal(processed.body.unmatchedFolderCount, 1);
  const completedProgress = await request(`/api/maintenance/orders/${legacyAreaOrder.body.id}/trip-progress`);
  assert.equal(completedProgress.response.status, 200);
  assert.equal(completedProgress.body.percent, 100);
  assert.equal(completedProgress.body.processed, completedProgress.body.total);
  assert.match(completedProgress.body.stage, /اكتمل/);

  const candidates = processed.body.order.unmatched_machine_candidates;
  assert.ok(candidates.some((machine) => machine.id === northMachine));
  assert.ok(candidates.some((machine) => machine.id === southMachine));
  assert.equal(candidates.some((machine) => machine.id === outsideMachine), false);

  const unmatchedFolder = processed.body.order.unmatched_folders[0];
  const outsideBind = await request(`/api/maintenance/orders/${legacyAreaOrder.body.id}/unmatched/${unmatchedFolder.id}/bind`, json('POST', { machineId: outsideMachine }));
  assert.equal(outsideBind.response.status, 400);

  const southBind = await request(`/api/maintenance/orders/${legacyAreaOrder.body.id}/unmatched/${unmatchedFolder.id}/bind`, json('POST', { machineId: southMachine }));
  assert.equal(southBind.response.status, 200, JSON.stringify(southBind.body));
  assert.equal(southBind.body.machineCode, 'SOUTH-AREA-01');

  const invalidAreas = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: 'North, South',
    employeeIds: [],
  }));
  assert.equal(invalidAreas.response.status, 400);

  const progressFolder = join(storageRoot, 'Areas', 'North', 'Progress Trip');
  for (const folder of ['Unknown Progress A', 'Unknown Progress B']) {
    const beforeFolder = join(progressFolder, folder, 'Before');
    mkdirSync(beforeFolder, { recursive: true });
    for (let index = 0; index < 90; index += 1) {
      writeFileSync(join(beforeFolder, `photo-${String(index).padStart(3, '0')}.png`), tripPhoto);
    }
  }

  const processingPromise = request(`/api/maintenance/orders/${legacyAreaOrder.body.id}/process-folder`, json('POST', {
    folderPath: 'Areas/North/Progress Trip',
  }));
  let intermediateProgress = null;
  const progressDeadline = Date.now() + 8000;
  while (!intermediateProgress && Date.now() < progressDeadline) {
    const progress = await request(`/api/maintenance/orders/${legacyAreaOrder.body.id}/trip-progress`);
    if (progress.body.total > 0 && progress.body.processed > 0 && progress.body.percent > 0 && progress.body.percent < 100) {
      intermediateProgress = progress.body;
    } else {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.ok(intermediateProgress, 'the progress endpoint should report a live in-progress scan');
  assert.deepEqual(Object.keys(intermediateProgress).sort(), ['percent', 'processed', 'stage', 'total']);
  assert.ok(intermediateProgress.processed <= intermediateProgress.total);
  assert.ok(intermediateProgress.stage);

  const storageProcessed = await processingPromise;
  assert.equal(storageProcessed.response.status, 200, JSON.stringify(storageProcessed.body));
  const storageCompletedProgress = await request(`/api/maintenance/orders/${legacyAreaOrder.body.id}/trip-progress`);
  assert.equal(storageCompletedProgress.body.percent, 100);
  assert.equal(storageCompletedProgress.body.processed, storageCompletedProgress.body.total);
});

test('admins can edit archived card reasons, notes, and machine codes while photo edits stay blocked', async () => {
  const clientCode = 'ARCHIVED-CARD-EDIT-CLIENT';
  const clientId = Number(db.prepare('INSERT INTO clients (code, name) VALUES (?, ?)')
    .run(clientCode, 'Archived Card Edit Client').lastInsertRowid);
  const machineResponse = await request('/api/maintenance/machines', json('POST', {
    code: 'ARCHIVED-CARD-EDIT-01',
    name_ar: 'ماكينة اختبار تعديل بطاقة مؤرشفة',
    area: 'Archived Card Edit Area',
  }));
  assert.equal(machineResponse.response.status, 201, JSON.stringify(machineResponse.body));
  const orderResponse = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: ['Archived Card Edit Area'],
    employeeIds: [],
    autoPopulateAreaMachines: true,
  }));
  assert.equal(orderResponse.response.status, 201, JSON.stringify(orderResponse.body));
  const card = orderResponse.body.cards.find((item) => item.machine_id === machineResponse.body.id);
  assert.ok(card);
  const createReason = async (name, config = {}) => {
    const result = await request('/api/maintenance/reasons', json('POST', { name, ...config }));
    assert.equal(result.response.status, 201, JSON.stringify(result.body));
    return result.body.id;
  };
  const removedReasonId = await createReason('سبب أرشيفي سيُزال');
  const keptReasonId = await createReason('سبب أرشيفي باقٍ');
  const addedReasonId = await createReason('سبب أرشيفي جديد', {
    category: 'spotlights_transformers', actionMeaning: 'executed_work', countable: true, unit: 'piece',
  });
  const initialUpdate = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    reasonIds: [removedReasonId, keptReasonId],
    notes: 'ملاحظة قبل الأرشفة',
  }));
  assert.equal(initialUpdate.response.status, 200, JSON.stringify(initialUpdate.body));

  db.prepare("UPDATE maintenance_orders SET status = 'archived', archived_at = '2026-11-05 12:00:00' WHERE id = ?")
    .run(orderResponse.body.id);
  const missingCount = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    reasonIds: [keptReasonId, addedReasonId], notes: 'محاولة بدون كمية',
  }));
  assert.equal(missingCount.response.status, 426);
  assert.equal(missingCount.body.code, 'MAINTENANCE_STRUCTURED_LINES_REQUIRED');
  const fractionalCount = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    reasonIds: [keptReasonId, addedReasonId], maintenanceLines: [{ reasonId: addedReasonId, quantity: 1.5 }],
  }));
  assert.equal(fractionalCount.response.status, 400);
  const archivedUpdate = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    reasonIds: [keptReasonId, addedReasonId],
    maintenanceLines: [{ reasonId: addedReasonId, quantity: 4, unit: 'piece' }],
    notes: 'ملاحظة فنية محدّثة بعد الأرشفة',
  }));
  assert.equal(archivedUpdate.response.status, 200, JSON.stringify(archivedUpdate.body));
  assert.deepEqual(archivedUpdate.body.reason_ids, [keptReasonId, addedReasonId]);
  assert.equal(archivedUpdate.body.notes, 'ملاحظة فنية محدّثة بعد الأرشفة');
  assert.equal(archivedUpdate.body.reason_id, keptReasonId);
  assert.equal(archivedUpdate.body.maintenance_lines[0].quantity, 4);
  assert.equal(archivedUpdate.body.maintenance_lines[0].quantityProvenance, 'user_entered');
  assert.equal(archivedUpdate.body.maintenance_lines[0].unit, 'piece', 'the persisted unit comes from the server catalog');
  const refreshedOrder = await request(`/api/maintenance/orders/${orderResponse.body.id}`);
  const refreshedCard = refreshedOrder.body.cards.find((item) => item.id === card.id);
  assert.deepEqual(refreshedCard.reason_ids, [keptReasonId, addedReasonId]);
  assert.equal(refreshedCard.maintenance_lines[0].quantity, 4, 'the entered quantity survives a fresh authoritative read');
  assert.equal(refreshedCard.maintenance_lines[0].unit, 'piece');
  const unjustifiedCorrection = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    maintenanceLines: [{ reasonId: addedReasonId, quantity: 5 }],
  }));
  assert.equal(unjustifiedCorrection.response.status, 400);
  assert.equal(unjustifiedCorrection.body.code, 'MAINTENANCE_QUANTITY_JUSTIFICATION_REQUIRED');
  const correctedQuantity = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    maintenanceLines: [{ reasonId: addedReasonId, quantity: 5, justification: 'مطابقة مع محضر العمل' }],
  }));
  assert.equal(correctedQuantity.response.status, 200, JSON.stringify(correctedQuantity.body));
  assert.equal(correctedQuantity.body.maintenance_lines[0].quantity, 5);
  assert.equal(correctedQuantity.body.maintenance_lines[0].quantityProvenance, 'admin_correction');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'correct_quantity' AND entity_type = 'maintenance_card_line'").get().count, 1);

  const updatedMachineCode = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    machineCode: 'ARCHIVED-CARD-EDIT-01-RENAMED',
  }));
  assert.equal(updatedMachineCode.response.status, 200, JSON.stringify(updatedMachineCode.body));
  assert.equal(updatedMachineCode.body.machine_code, 'ARCHIVED-CARD-EDIT-01-RENAMED');
  const rejectedBeforePhotos = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    beforePhotos: [],
  }));
  assert.equal(rejectedBeforePhotos.response.status, 409);
  const rejectedAfterPhotos = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    afterPhotos: [],
  }));
  assert.equal(rejectedAfterPhotos.response.status, 409);

  assert.equal(db.prepare('SELECT code FROM machines WHERE id = ?').get(machineResponse.body.id).code, 'ARCHIVED-CARD-EDIT-01-RENAMED');
  const storedCard = db.prepare('SELECT reason_id, reason_ids_json, notes FROM maintenance_cards WHERE id = ?').get(card.id);
  assert.equal(storedCard.reason_id, keptReasonId);
  assert.deepEqual(JSON.parse(storedCard.reason_ids_json), [keptReasonId, addedReasonId]);
  assert.equal(storedCard.notes, 'ملاحظة فنية محدّثة بعد الأرشفة');
});

test('duplicate trip folders keep the first machine match and route later folders to review without merging photos', async () => {
  const clientId = Number(db.prepare('INSERT INTO clients (code, name) VALUES (?, ?)').run('C-DUPLICATE-FOLDERS', 'Duplicate Folder Client').lastInsertRowid);
  const machineId = Number(db.prepare(`
    INSERT INTO machines (code, name_ar, name_en, area) VALUES (?, ?, ?, ?)
  `).run('DUNES-DUP-01', 'فرع ديونز', 'Dunes Branch', 'Duplicate Area').lastInsertRowid);
  const order = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: ['Duplicate Area'],
    employeeIds: [],
    autoPopulateAreaMachines: false,
  }));
  assert.equal(order.response.status, 201, JSON.stringify(order.body));
  assert.equal(order.body.cards.length, 0);

  const photo = await sharp({ create: { width: 24, height: 18, channels: 3, background: '#ba542c' } }).png().toBuffer();
  const tripZip = await createZip([
    ['فرع ديونز/Before/before.png', photo],
    ['DUNES-DUP-01/After/after.png', photo],
  ]);
  const tripForm = new FormData();
  tripForm.append('file', new Blob([tripZip], { type: 'application/zip' }), 'duplicate-match-trip.zip');
  const processed = await request(`/api/maintenance/orders/${order.body.id}/process-folder`, {
    method: 'POST',
    body: tripForm,
  });
  assert.equal(processed.response.status, 200, JSON.stringify(processed.body));
  assert.equal(processed.body.matchedMachineCount, 1);
  assert.equal(processed.body.unmatchedFolderCount, 1);
  assert.deepEqual(processed.body.duplicateWarnings, [{
    machineId,
    machineName: 'فرع ديونز',
    originalFolder: 'فرع ديونز',
    duplicateFolder: 'DUNES-DUP-01',
  }]);

  const card = processed.body.order.cards.find((candidate) => candidate.machine_id === machineId);
  assert.ok(card);
  assert.equal(card.before_photos.length, 1);
  assert.equal(card.after_photos.length, 0);
  const thumbnail = await request(card.before_thumbnail_urls[0]);
  assert.equal(thumbnail.response.status, 200, JSON.stringify(thumbnail.body));
  assert.equal(thumbnail.response.headers.get('content-type'), 'image/webp');
  assertNoCache(thumbnail.response);
  assert.deepEqual((await sharp(thumbnail.body).metadata()).format, 'webp');
  const originalPhoto = await request(card.before_photo_urls[0]);
  assert.equal(originalPhoto.response.status, 200);
  assertNoCache(originalPhoto.response);
  const [duplicateFolder] = processed.body.order.unmatched_folders;
  assert.equal(duplicateFolder.folder_name, 'DUNES-DUP-01');
  assert.equal(duplicateFolder.is_duplicate, true);
  assert.equal(duplicateFolder.duplicate_of_folder, 'فرع ديونز');
  assert.equal(duplicateFolder.duplicate_machine_id, machineId);
  assert.equal(duplicateFolder.before_photos.length, 0);
  assert.equal(duplicateFolder.after_photos.length, 1);
});

test('maintenance card decommission stages files, rolls them back on database failure, audits, and deactivates the machine', async () => {
  const clientCode = 'DECOMMISSION-CARD-CLIENT';
  const clientId = Number(db.prepare('INSERT INTO clients (code, name) VALUES (?, ?)').run(clientCode, 'Decommission Test Client').lastInsertRowid);
  const area = 'Decommission North';
  const machineCode = 'DECOMMISSION-CARD-01';
  const machineName = 'ماكينة اختبار الإزالة';
  const machineResponse = await request('/api/maintenance/machines', json('POST', {
    code: machineCode,
    name_ar: machineName,
    area,
  }));
  assert.equal(machineResponse.response.status, 201, JSON.stringify(machineResponse.body));
  const orderResponse = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: [area],
    employeeIds: [],
    autoPopulateAreaMachines: true,
  }));
  assert.equal(orderResponse.response.status, 201, JSON.stringify(orderResponse.body));
  const card = orderResponse.body.cards.find((item) => item.machine_id === machineResponse.body.id);
  assert.ok(card);

  const archivePrefix = `Clients/${clientCode}/Archived_Orders/${orderResponse.body.order_code}/${machineCode}`;
  const activePrefix = `clients/${clientCode}/maintenance/${orderResponse.body.order_code}/${machineCode}`;
  const areaFolderPath = `Areas/${area}/${machineCode} — ${machineName}`;
  const beforePhotoPath = `${archivePrefix}/Before/archive-photo.png`;
  const afterPhotoPath = `${activePrefix}/after/active-photo.png`;
  for (const [path, contents] of [
    [beforePhotoPath, 'archived-photo'],
    [afterPhotoPath, 'active-photo'],
    [`${areaFolderPath}/Before/source-photo.png`, 'area-source-photo'],
    [`Machines/${machineCode}/machine.txt`, 'machine-folder'],
  ]) {
    const segments = path.split('/');
    mkdirSync(join(storageRoot, ...segments.slice(0, -1)), { recursive: true });
    writeFileSync(join(storageRoot, ...segments), contents);
  }
  db.prepare(`
    UPDATE maintenance_cards
    SET before_photos_json = ?, after_photos_json = ?
    WHERE id = ?
  `).run(JSON.stringify([beforePhotoPath]), JSON.stringify([afterPhotoPath]), card.id);

  db.exec(`
    CREATE TRIGGER fail_maintenance_card_decommission
    BEFORE UPDATE OF deleted_at ON maintenance_cards
    WHEN OLD.id = ${card.id}
    BEGIN SELECT RAISE(ABORT, 'forced card decommission failure'); END;
  `);
  const failedDelete = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, { method: 'DELETE' });
  assert.equal(failedDelete.response.status, 500);
  assert.equal(db.prepare('SELECT deleted_at FROM maintenance_cards WHERE id = ?').get(card.id).deleted_at, null);
  assert.ok(existsSync(join(storageRoot, ...archivePrefix.split('/'))));
  assert.ok(existsSync(join(storageRoot, ...activePrefix.split('/'))));
  assert.ok(existsSync(join(storageRoot, ...areaFolderPath.split('/'))));
  assert.ok(existsSync(join(storageRoot, 'Machines', machineCode)));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_card_deletion_operations').get().count, 0);
  db.exec('DROP TRIGGER fail_maintenance_card_decommission');

  db.exec(`
    CREATE TRIGGER fail_machine_decommission_after_card_update
    BEFORE UPDATE OF active ON machines
    WHEN OLD.id = ${machineResponse.body.id}
    BEGIN SELECT RAISE(ABORT, 'forced machine decommission failure'); END;
  `);
  const failedMachineUpdate = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, { method: 'DELETE' });
  assert.equal(failedMachineUpdate.response.status, 500);
  assert.equal(db.prepare('SELECT deleted_at FROM maintenance_cards WHERE id = ?').get(card.id).deleted_at, null);
  assert.equal(db.prepare('SELECT active, deleted_at FROM machines WHERE id = ?').get(machineResponse.body.id).active, 1);
  assert.ok(existsSync(join(storageRoot, ...archivePrefix.split('/'))));
  assert.ok(existsSync(join(storageRoot, ...activePrefix.split('/'))));
  assert.ok(existsSync(join(storageRoot, ...areaFolderPath.split('/'))));
  assert.ok(existsSync(join(storageRoot, 'Machines', machineCode)));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_card_deletion_operations').get().count, 0);
  db.exec('DROP TRIGGER fail_machine_decommission_after_card_update');

  const deleted = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, { method: 'DELETE' });
  assert.equal(deleted.response.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.deleted, true);
  assert.equal(deleted.body.machineId, machineResponse.body.id);
  assert.ok(db.prepare('SELECT deleted_at FROM maintenance_cards WHERE id = ?').get(card.id).deleted_at);
  const refreshedOrder = await request(`/api/maintenance/orders/${orderResponse.body.id}`);
  assert.equal(refreshedOrder.body.cards.some((item) => item.id === card.id), false);
  for (const path of [archivePrefix, activePrefix, areaFolderPath, `Machines/${machineCode}`]) {
    assert.equal(existsSync(join(storageRoot, ...path.split('/'))), false, `${path} should be removed after commit`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_card_deletion_operations').get().count, 0);
  const audit = db.prepare(`
    SELECT action, entity_type, entity_id, old_values_json, new_values_json
    FROM audit_log WHERE entity_type = 'maintenance_card' AND entity_id = ?
    ORDER BY id DESC LIMIT 1
  `).get(card.id);
  assert.equal(audit.action, 'decommission');
  assert.equal(audit.entity_type, 'maintenance_card');
  assert.equal(audit.entity_id, card.id);
  assert.equal(JSON.parse(audit.old_values_json).machine_code, machineCode);
  assert.ok(JSON.parse(audit.new_values_json).deleted_at);

  const machine = db.prepare('SELECT active, deleted_at FROM machines WHERE id = ?').get(machineResponse.body.id);
  assert.equal(machine.active, 0);
  assert.ok(machine.deleted_at);
  const machineAudit = db.prepare(`
    SELECT action, old_values_json, new_values_json
    FROM audit_log WHERE entity_type = 'machine' AND entity_id = ?
    ORDER BY id DESC LIMIT 1
  `).get(machineResponse.body.id);
  assert.equal(machineAudit.action, 'decommission');
  assert.equal(JSON.parse(machineAudit.old_values_json).code, machineCode);
  assert.equal(JSON.parse(machineAudit.new_values_json).active, 0);
  assert.deepEqual(await recoverMaintenanceCardDeletions(), { recoveredCount: 0 });
});

test('maintenance card photos can be moved or deleted without losing files on DB failure', async () => {
  const clientCode = 'PHOTO-PHASE-CLIENT';
  const clientId = Number(db.prepare('INSERT INTO clients (code, name) VALUES (?, ?)').run(clientCode, 'Photo Phase Client').lastInsertRowid);
  const area = 'Photo Phase North';
  const machineResponse = await request('/api/maintenance/machines', json('POST', {
    code: 'PHOTO-PHASE-01',
    name_ar: 'ماكينة اختبار الصور',
    area,
  }));
  assert.equal(machineResponse.response.status, 201, JSON.stringify(machineResponse.body));
  const orderResponse = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: [area],
    employeeIds: [],
    autoPopulateAreaMachines: true,
  }));
  assert.equal(orderResponse.response.status, 201, JSON.stringify(orderResponse.body));
  const card = orderResponse.body.cards.find((item) => item.machine_id === machineResponse.body.id);
  assert.ok(card);

  const photoBytes = await sharp({
    create: { width: 32, height: 24, channels: 3, background: '#496b52' },
  }).png().toBuffer();
  async function uploadPhoto(phase, index) {
    const form = new FormData();
    form.append('photo', new Blob([photoBytes], { type: 'image/png' }), `${phase}-${index}.png`);
    const result = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/${phase}`, {
      method: 'POST',
      body: form,
    });
    assert.equal(result.response.status, 201, JSON.stringify(result.body));
    return result.body;
  }

  const beforePhotos = [];
  for (let index = 0; index < 4; index += 1) beforePhotos.push(await uploadPhoto('before', index));
  const afterPhoto = await uploadPhoto('after', 0);
  const movedPhoto = beforePhotos[0];
  const movedFilename = movedPhoto.path.split('/').at(-1);
  const movedStoredPath = movedPhoto.path.replace(/\/before\//i, '/After/');
  db.prepare("UPDATE maintenance_cards SET status = 'completed' WHERE id = ?").run(card.id);

  // Unrelated edits should not revalidate paths left in the old phase by earlier move operations.
  db.prepare('UPDATE maintenance_cards SET after_photos_json = ? WHERE id = ?')
    .run(JSON.stringify([beforePhotos[1].path]), card.id);
  const notesOnlyUpdate = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    notes: 'Card update without photo changes.',
  }));
  assert.equal(notesOnlyUpdate.response.status, 200, JSON.stringify(notesOnlyUpdate.body));
  const restoreAfterPhotos = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    afterPhotos: [afterPhoto.path],
  }));
  assert.equal(restoreAfterPhotos.response.status, 200, JSON.stringify(restoreAfterPhotos.body));

  const fullPhaseMove = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/move`, json('POST', {
    fromPhase: 'after',
    toPhase: 'before',
    filename: afterPhoto.path.split('/').at(-1),
  }));
  assert.equal(fullPhaseMove.response.status, 400);
  assert.equal(db.prepare('SELECT status FROM maintenance_cards WHERE id = ?').get(card.id).status, 'pending');

  const moved = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/move`, json('POST', {
    fromPhase: 'before',
    toPhase: 'after',
    filename: movedFilename,
  }));
  assert.equal(moved.response.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.status, 'pending');
  assert.equal(moved.body.path, movedStoredPath);
  assert.equal(existsSync(join(storageRoot, ...movedPhoto.path.split('/'))), false, 'the old phase path should no longer exist');
  assert.equal(existsSync(join(storageRoot, ...movedStoredPath.split('/'))), true, 'moving a photo should relocate its file');
  assert.ok(moved.body.path.toLowerCase().includes('/after/'), 'the stored path should reflect the destination phase');
  const movedDownload = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/after/${encodeURIComponent(movedFilename)}`);
  assert.equal(movedDownload.response.status, 200);
  const movedMetadata = await sharp(movedDownload.body).metadata();
  assert.equal(movedMetadata.format, 'jpeg');
  assert.equal(movedMetadata.width, 32);
  assert.equal(movedMetadata.height, 24);

  const deletedMovedPhoto = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/after/${encodeURIComponent(movedFilename)}`, {
    method: 'DELETE',
  });
  assert.equal(deletedMovedPhoto.response.status, 200, JSON.stringify(deletedMovedPhoto.body));
  assert.equal(existsSync(join(storageRoot, ...movedStoredPath.split('/'))), true, 'soft deletion must retain the source during the undo window');
  assert.equal(db.prepare('SELECT status FROM maintenance_cards WHERE id = ?').get(card.id).status, 'pending');
  assert.equal(Number.isInteger(deletedMovedPhoto.body.deletionId), true);
  const restoredMovedPhoto = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/undo`, json('POST', {}));
  assert.equal(restoredMovedPhoto.response.status, 200, JSON.stringify(restoredMovedPhoto.body));
  assert.equal(existsSync(join(storageRoot, ...movedStoredPath.split('/'))), true, 'undo must keep and restore the original file');
  assert.ok(JSON.parse(db.prepare('SELECT after_photos_json FROM maintenance_cards WHERE id = ?').get(card.id).after_photos_json).includes(movedStoredPath));

  const afterFilename = afterPhoto.path.split('/').at(-1);
  const deletedLastAfterPhoto = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/after/${encodeURIComponent(afterFilename)}`, {
    method: 'DELETE',
  });
  assert.equal(deletedLastAfterPhoto.response.status, 200, JSON.stringify(deletedLastAfterPhoto.body));
  assert.equal(deletedLastAfterPhoto.body.status, 'pending');
  assert.equal(db.prepare('SELECT status FROM maintenance_cards WHERE id = ?').get(card.id).status, 'pending');

  const retainedPhoto = beforePhotos[1];
  const retainedFilename = retainedPhoto.path.split('/').at(-1);
  db.exec(`
    CREATE TRIGGER fail_maintenance_photo_update
    BEFORE UPDATE OF before_photos_json, after_photos_json ON maintenance_cards
    WHEN OLD.id = ${card.id}
    BEGIN SELECT RAISE(ABORT, 'forced photo update failure'); END;
  `);
  const failedDelete = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/before/${encodeURIComponent(retainedFilename)}`, {
    method: 'DELETE',
  });
  assert.equal(failedDelete.response.status, 500);
  assert.equal(existsSync(join(storageRoot, ...retainedPhoto.path.split('/'))), true, 'the file must remain when its database update fails');
  assert.ok(JSON.parse(db.prepare('SELECT before_photos_json FROM maintenance_cards WHERE id = ?').get(card.id).before_photos_json).includes(retainedPhoto.path));
  db.exec('DROP TRIGGER fail_maintenance_photo_update');

  db.prepare("UPDATE maintenance_orders SET status = 'archived' WHERE id = ?").run(orderResponse.body.id);
  const archivedMove = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/move`, json('POST', {
    fromPhase: 'before',
    toPhase: 'after',
    filename: retainedFilename,
  }));
  const archivedMovedPath = retainedPhoto.path.replace(/\\/g, '/').replace(/\/before\//i, '/after/');
  assert.equal(archivedMove.response.status, 409);
  assert.equal(existsSync(join(storageRoot, ...retainedPhoto.path.split('/'))), true, 'archived move keeps the source photo in place');
  assert.equal(existsSync(join(storageRoot, ...archivedMovedPath.split('/'))), false, 'archived move must not create a destination photo');
  assert.ok(JSON.parse(db.prepare('SELECT before_photos_json FROM maintenance_cards WHERE id = ?').get(card.id).before_photos_json).includes(retainedPhoto.path));

  const archivedDelete = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/before/${encodeURIComponent(retainedFilename)}`, {
    method: 'DELETE',
  });
  assert.equal(archivedDelete.response.status, 409);
  assert.equal(existsSync(join(storageRoot, ...retainedPhoto.path.split('/'))), true, 'archived deletion must preserve the original photo');
  assert.ok(JSON.parse(db.prepare('SELECT before_photos_json FROM maintenance_cards WHERE id = ?').get(card.id).before_photos_json).includes(retainedPhoto.path));

  const moveAudit = db.prepare(`
    SELECT action, old_values_json, new_values_json
    FROM audit_log WHERE entity_type = 'maintenance_card' AND entity_id = ? AND action = 'photo_move'
    ORDER BY id DESC LIMIT 1
  `).get(card.id);
  assert.equal(moveAudit.action, 'photo_move');
  assert.equal(JSON.parse(moveAudit.old_values_json).fromPhase, 'before');
  assert.equal(JSON.parse(moveAudit.new_values_json).status, 'pending');
  const deleteAudit = db.prepare(`
    SELECT action, old_values_json FROM audit_log
    WHERE entity_type = 'maintenance_card' AND entity_id = ? AND action = 'photo_delete'
    ORDER BY id DESC LIMIT 1
  `).get(card.id);
  assert.equal(deleteAudit.action, 'photo_delete');
  assert.equal(JSON.parse(deleteAudit.old_values_json).phase, 'after');
  assert.equal(JSON.parse(deleteAudit.old_values_json).photo, afterPhoto.path);
});

test('maintenance photo rotation is audited metadata applied to viewer, thumbnails, and exports without changing source bytes', async () => {
  const clientId = Number(db.prepare('INSERT INTO clients (code, name) VALUES (?, ?)')
    .run('PHOTO-ROTATION-CLIENT', 'Photo Rotation Client').lastInsertRowid);
  const machineResponse = await request('/api/maintenance/machines', json('POST', {
    code: 'PHOTO-ROTATION-01',
    name_ar: 'ماكينة اختبار الاتجاه',
    area: 'Photo Rotation Area',
  }));
  assert.equal(machineResponse.response.status, 201, JSON.stringify(machineResponse.body));
  const orderResponse = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: ['Photo Rotation Area'],
    employeeIds: [],
    autoPopulateAreaMachines: true,
  }));
  assert.equal(orderResponse.response.status, 201, JSON.stringify(orderResponse.body));
  const card = orderResponse.body.cards.find((item) => item.machine_id === machineResponse.body.id);
  assert.ok(card);
  const targetOrder = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: ['Photo Rotation Area'],
    employeeIds: [],
    autoPopulateAreaMachines: false,
  }));
  assert.equal(targetOrder.response.status, 201, JSON.stringify(targetOrder.body));
  const targetCardResponse = await request(`/api/maintenance/orders/${targetOrder.body.id}/cards`, json('POST', {
    machineId: machineResponse.body.id,
  }));
  assert.equal(targetCardResponse.response.status, 201, JSON.stringify(targetCardResponse.body));
  const targetCard = targetCardResponse.body;
  const reasonId = Number(db.prepare('INSERT INTO maintenance_reasons (name) VALUES (?)')
    .run('اختبار أسباب الصيانة').lastInsertRowid);

  const operationsUsername = `photo-rotation-ops-${randomUUID()}`;
  const operationsPassword = 'rotation-operations-password';
  db.prepare(`INSERT INTO users (username, password_hash, full_name, role)
    VALUES (?, ?, ?, 'operations')`)
    .run(operationsUsername, bcrypt.hashSync(operationsPassword, 4), 'Photo Rotation Operations');
  const operationsLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: operationsUsername, password: operationsPassword }),
  });
  assert.equal(operationsLogin.status, 200);
  const operationsCookie = (operationsLogin.headers.getSetCookie?.()[0] ?? operationsLogin.headers.get('set-cookie'))?.split(';', 1)[0];
  assert.ok(operationsCookie);

  const purchasingUsername = `photo-rotation-purchasing-${randomUUID()}`;
  const purchasingPassword = 'rotation-purchasing-password';
  db.prepare(`INSERT INTO users (username, password_hash, full_name, role)
    VALUES (?, ?, ?, 'purchasing')`)
    .run(purchasingUsername, bcrypt.hashSync(purchasingPassword, 4), 'Photo Rotation Purchasing');
  const purchasingLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: purchasingUsername, password: purchasingPassword }),
  });
  assert.equal(purchasingLogin.status, 200);
  const purchasingCookie = (purchasingLogin.headers.getSetCookie?.()[0] ?? purchasingLogin.headers.get('set-cookie'))?.split(';', 1)[0];
  assert.ok(purchasingCookie);

  const imageBytes = await sharp({
    create: { width: 32, height: 24, channels: 3, background: '#2277aa' },
  }).jpeg().toBuffer();
  const form = new FormData();
  form.append('photo', new Blob([imageBytes], { type: 'image/jpeg' }), 'rotation-source.jpg');
  const upload = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/before`, {
    method: 'POST',
    body: form,
  });
  assert.equal(upload.response.status, 201, JSON.stringify(upload.body));
  const filename = upload.body.path.split('/').at(-1);
  const absoluteSourcePath = join(storageRoot, ...upload.body.path.split('/'));
  const originalStoredBytes = readFileSync(absoluteSourcePath);
  const photoUrl = `/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/before/${encodeURIComponent(filename)}`;
  const rotationUrl = '/api/maintenance/photos/rotate';
  const tagTargets = await request(`/api/maintenance/orders/${orderResponse.body.id}/photos/tag-targets`, {}, operationsCookie);
  assert.equal(tagTargets.response.status, 200);
  assert.ok(tagTargets.body.orders.some((item) => item.id === targetOrder.body.id
    && item.cards.some((target) => target.id === targetCard.id)));

  const operationsOrder = await request(`/api/maintenance/orders/${orderResponse.body.id}`, {}, operationsCookie);
  assert.equal(operationsOrder.body.canEditReasons, true);
  const updatedReasons = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    reasonIds: [reasonId],
  }), operationsCookie);
  assert.equal(updatedReasons.response.status, 200, JSON.stringify(updatedReasons.body));
  assert.deepEqual(updatedReasons.body.reason_ids, [reasonId]);
  const deniedReasonEdit = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}`, json('PATCH', {
    reasonIds: [],
  }), purchasingCookie);
  assert.equal(deniedReasonEdit.response.status, 403);

  const initialPhoto = await request(photoUrl);
  assert.equal(initialPhoto.response.status, 200);
  assert.deepEqual(await sharp(initialPhoto.body).metadata().then(({ width, height }) => ({ width, height })), { width: 32, height: 24 });
  const thumbnailUrl = `${photoUrl}/thumbnail`;
  const initialThumbnail = await request(thumbnailUrl);
  assert.equal(initialThumbnail.response.status, 200);
  assertNoCache(initialThumbnail.response);
  assert.deepEqual(await sharp(initialThumbnail.body).metadata().then(({ width, height }) => ({ width, height })), { width: 32, height: 24 });

  const invalidRotation = await request(rotationUrl, json('POST', {
    orderId: orderResponse.body.id, cardId: card.id, phase: 'before', filename, angle: 45,
  }));
  assert.equal(invalidRotation.response.status, 400);
  const deniedRotation = await request(rotationUrl, json('POST', {
    orderId: orderResponse.body.id, cardId: card.id, phase: 'before', filename, angle: 90,
  }), purchasingCookie);
  assert.equal(deniedRotation.response.status, 403);

  const savedRotation = await request(rotationUrl, json('POST', {
    orderId: orderResponse.body.id, cardId: card.id, phase: 'before', filename, angle: 90,
  }), operationsCookie);
  assert.equal(savedRotation.response.status, 200, JSON.stringify(savedRotation.body));
  assert.equal(savedRotation.body.success, true);
  assert.equal(savedRotation.body.angle, 90);
  assert.equal(savedRotation.body.filename, filename);
  assert.equal(typeof savedRotation.body.rotatedAt, 'number');
  assert.equal(typeof savedRotation.body.rotatedPath, 'string');
  assert.deepEqual(readFileSync(absoluteSourcePath), originalStoredBytes, 'rotation must not modify archived/source file bytes');
  const rotatedAbsolutePath = join(storageRoot, ...savedRotation.body.rotatedPath.split('/'));
  assert.deepEqual(await sharp(readFileSync(rotatedAbsolutePath)).metadata().then(({ format, width, height }) => ({ format, width, height })), {
    format: 'jpeg', width: 24, height: 32,
  }, 'rotation writes a durable upright JPEG derivative while retaining the archived source');
  db.prepare("UPDATE maintenance_cards SET status = 'completed' WHERE id = ?").run(card.id);

  const rotatedPhoto = await request(photoUrl);
  assert.equal(rotatedPhoto.response.status, 200);
  assert.equal(rotatedPhoto.response.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(await sharp(rotatedPhoto.body).metadata().then(({ width, height }) => ({ width, height })), { width: 24, height: 32 });
  const rotatedThumbnail = await request(thumbnailUrl);
  assert.equal(rotatedThumbnail.response.status, 200);
  assert.deepEqual(await sharp(rotatedThumbnail.body).metadata().then(({ format, width, height }) => ({ format, width, height })), {
    format: 'webp', width: 24, height: 32,
  });

  const rotatedOrder = await request(`/api/maintenance/orders/${orderResponse.body.id}`);
  const rotatedCard = rotatedOrder.body.cards.find((item) => item.id === card.id);
  assert.deepEqual(rotatedCard.before_photo_rotations, [90]);
  assert.deepEqual(rotatedCard.reason_ids, [reasonId]);
  const audit = db.prepare(`
    SELECT actor_id, action, old_values_json, new_values_json
    FROM audit_log
    WHERE entity_type = 'maintenance_card' AND entity_id = ? AND action = 'rotate_maintenance_photo'
    ORDER BY id DESC LIMIT 1
  `).get(card.id);
  assert.equal(audit.actor_id, Number(db.prepare('SELECT id FROM users WHERE username = ?').get(operationsUsername).id));
  assert.deepEqual(JSON.parse(audit.old_values_json), { phase: 'before', filename, rotation: 0 });
  assert.deepEqual(JSON.parse(audit.new_values_json), {
    phase: 'before',
    filename,
    rotation: 90,
    rotation_delta: 90,
    rotated_path: savedRotation.body.rotatedPath,
  });

  const pptx = await buildMaintenancePptx(orderResponse.body.id, db);
  const pptxDimensions = await readZipImageDimensions(pptx.buffer, 'ppt/media/');
  assert.ok(pptxDimensions.some(({ width, height }) => width === 24 && height === 32), 'PPTX embeds the saved orientation');
  const docx = await buildMaintenanceDocx(orderResponse.body.id, db);
  const docxDimensions = await readZipImageDimensions(docx.buffer, 'word/media/');
  assert.ok(docxDimensions.some(({ width, height }) => width === 24 && height === 32), 'DOCX embeds the saved orientation');

  const afterPhoto = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/move`, json('POST', {
    fromPhase: 'before', toPhase: 'after', filename,
  }), operationsCookie);
  assert.equal(afterPhoto.response.status, 200, JSON.stringify(afterPhoto.body));
  assert.equal(db.prepare(`SELECT angle FROM maintenance_card_photo_rotations
    WHERE card_id = ? AND phase = 'after' AND filename = ?`).get(card.id, filename).angle, 90);
  const movedPhoto = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/after/${encodeURIComponent(filename)}`);
  assert.deepEqual(await sharp(movedPhoto.body).metadata().then(({ width, height }) => ({ width, height })), { width: 24, height: 32 });

  const retaggedPhoto = await request(`/api/maintenance/orders/${orderResponse.body.id}/cards/${card.id}/photos/move`, json('POST', {
    fromPhase: 'after',
    toPhase: 'before',
    filename,
    targetOrderId: targetOrder.body.id,
    targetCardId: targetCard.id,
  }), operationsCookie);
  assert.equal(retaggedPhoto.response.status, 200, JSON.stringify(retaggedPhoto.body));
  assert.equal(retaggedPhoto.body.orderId, targetOrder.body.id);
  assert.equal(retaggedPhoto.body.cardId, targetCard.id);
  const reassignedSourcePath = join(storageRoot, ...retaggedPhoto.body.path.split('/'));
  assert.equal(readFileSync(reassignedSourcePath).equals(originalStoredBytes), true, 'reassignment preserves the archived source image bytes');
  const reassignedRotation = db.prepare(`SELECT card_id, phase, angle, rotated_path FROM maintenance_card_photo_rotations
    WHERE card_id = ? AND phase = 'before' AND filename = ?`).get(targetCard.id, filename);
  assert.equal(reassignedRotation.angle, 90);
  const clientStorageCode = db.prepare('SELECT storage_code FROM clients WHERE id = ?').get(clientId).storage_code;
  assert.ok(reassignedRotation.rotated_path.startsWith(`clients/${clientStorageCode}/maintenance/${targetOrder.body.order_code}/`));
  const reassignedPhoto = await request(`/api/maintenance/orders/${targetOrder.body.id}/cards/${targetCard.id}/photos/before/${encodeURIComponent(filename)}`);
  assert.equal(reassignedPhoto.response.status, 200);
  assert.deepEqual(await sharp(reassignedPhoto.body).metadata().then(({ width, height }) => ({ width, height })), { width: 24, height: 32 });

  const secondRotation = await request(rotationUrl, json('POST', {
    orderId: targetOrder.body.id, cardId: targetCard.id, phase: 'before', filename, angle: 90,
  }), operationsCookie);
  assert.equal(secondRotation.response.status, 200, JSON.stringify(secondRotation.body));
  assert.equal(secondRotation.body.angle, 180);
  const fullyRotatedPhoto = await request(`/api/maintenance/orders/${targetOrder.body.id}/cards/${targetCard.id}/photos/before/${encodeURIComponent(filename)}`);
  assert.deepEqual(await sharp(fullyRotatedPhoto.body).metadata().then(({ width, height }) => ({ width, height })), { width: 32, height: 24 });
  assert.equal(readFileSync(reassignedSourcePath).equals(originalStoredBytes), true, 'repeated rotation still reads and retains the archived source bytes');
});

test('maintenance card startup recovery restores staged folders for an uncommitted deletion', async () => {
  const clientCode = 'CARD-RECOVERY-CLIENT';
  const clientId = Number(db.prepare('INSERT INTO clients (code, name) VALUES (?, ?)').run(clientCode, 'Card Recovery Client').lastInsertRowid);
  const machineCode = 'CARD-RECOVERY-01';
  const machineResponse = await request('/api/maintenance/machines', json('POST', {
    code: machineCode,
    name_ar: 'ماكينة استعادة الكارت',
    area: 'Recovery North',
  }));
  assert.equal(machineResponse.response.status, 201, JSON.stringify(machineResponse.body));
  const orderResponse = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: ['Recovery North'],
    employeeIds: [],
    autoPopulateAreaMachines: true,
  }));
  assert.equal(orderResponse.response.status, 201, JSON.stringify(orderResponse.body));
  const card = orderResponse.body.cards.find((item) => item.machine_id === machineResponse.body.id);
  assert.ok(card);

  const originalPath = join(storageRoot, 'Machines', machineCode);
  writeFileSync(join(originalPath, 'recovery-marker.txt'), 'restore me');
  const operationId = randomUUID();
  const stageDirectory = join(storageRoot, '.madar-recovery', 'maintenance-card-deletions', operationId);
  mkdirSync(stageDirectory, { recursive: true });
  renameSync(originalPath, join(stageDirectory, 'item-0'));
  db.prepare(`
    INSERT INTO maintenance_card_deletion_operations (operation_id, card_id, order_id, targets_json, state)
    VALUES (?, ?, ?, ?, 'prepared')
  `).run(operationId, card.id, orderResponse.body.id, JSON.stringify([
    { path: `Machines/${machineCode}`, kind: 'directory' },
  ]));

  assert.deepEqual(await recoverMaintenanceCardDeletions(), { recoveredCount: 1 });
  assert.equal(existsSync(join(originalPath, 'recovery-marker.txt')), true);
  assert.equal(existsSync(stageDirectory), false);
  assert.equal(db.prepare('SELECT deleted_at FROM maintenance_cards WHERE id = ?').get(card.id).deleted_at, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_card_deletion_operations').get().count, 0);
});

test('missing trip machine without a card is decommissioned with staged folder cleanup', async () => {
  const clientCode = 'MISSING-MACHINE-CLIENT';
  const clientId = Number(db.prepare('INSERT INTO clients (code, name) VALUES (?, ?)').run(clientCode, 'Missing Machine Client').lastInsertRowid);
  const machineCode = 'MISSING-MACHINE-01';
  const machineResponse = await request('/api/maintenance/machines', json('POST', {
    code: machineCode,
    name_ar: 'ماكينة غير موجودة بالموقع',
    area: 'Missing North',
  }));
  assert.equal(machineResponse.response.status, 201, JSON.stringify(machineResponse.body));
  const orderResponse = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: ['Missing North'],
    employeeIds: [],
    autoPopulateAreaMachines: false,
  }));
  assert.equal(orderResponse.response.status, 201, JSON.stringify(orderResponse.body));
  assert.equal(orderResponse.body.cards.length, 0);

  const directories = [
    `Machines/${machineCode}`,
    `clients/${clientCode}/maintenance/${orderResponse.body.order_code}/${machineCode}`,
    `Clients/${clientCode}/Archived_Orders/${orderResponse.body.order_code}/${machineCode}`,
    `Areas/Missing North/${machineCode} — ماكينة غير موجودة بالموقع`,
    `Areas/Missing North/2026/11/${machineCode}_ماكينة غير موجودة بالموقع`,
  ];
  for (const directory of directories) {
    const absolute = join(storageRoot, ...directory.split('/'));
    mkdirSync(absolute, { recursive: true });
    writeFileSync(join(absolute, 'folder-marker.txt'), 'retain until commit');
  }

  db.exec(`
    CREATE TRIGGER fail_machine_decommission
    BEFORE UPDATE OF active ON machines
    WHEN OLD.id = ${machineResponse.body.id}
    BEGIN SELECT RAISE(ABORT, 'forced machine decommission failure'); END;
  `);
  const failed = await request(`/api/maintenance/orders/${orderResponse.body.id}/machines/${machineResponse.body.id}`, { method: 'DELETE' });
  assert.equal(failed.response.status, 500);
  for (const directory of directories) assert.equal(existsSync(join(storageRoot, ...directory.split('/'))), true);
  assert.equal(db.prepare('SELECT active, deleted_at FROM machines WHERE id = ?').get(machineResponse.body.id).active, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_machine_decommission_operations').get().count, 0);
  db.exec('DROP TRIGGER fail_machine_decommission');

  const decommissioned = await request(`/api/maintenance/orders/${orderResponse.body.id}/machines/${machineResponse.body.id}`, { method: 'DELETE' });
  assert.equal(decommissioned.response.status, 200, JSON.stringify(decommissioned.body));
  assert.equal(decommissioned.body.active, 0);
  for (const directory of directories) assert.equal(existsSync(join(storageRoot, ...directory.split('/'))), false);
  assert.ok(db.prepare('SELECT deleted_at FROM machines WHERE id = ?').get(machineResponse.body.id).deleted_at);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_machine_decommission_operations').get().count, 0);
});

test('machine decommission startup recovery restores folders before the DB commit', async () => {
  const clientCode = 'MACHINE-RECOVERY-CLIENT';
  const clientId = Number(db.prepare('INSERT INTO clients (code, name) VALUES (?, ?)').run(clientCode, 'Machine Recovery Client').lastInsertRowid);
  const machineCode = 'MACHINE-RECOVERY-01';
  const machineResponse = await request('/api/maintenance/machines', json('POST', {
    code: machineCode,
    name_ar: 'ماكينة استعادة الإزالة',
    area: 'Machine Recovery North',
  }));
  assert.equal(machineResponse.response.status, 201, JSON.stringify(machineResponse.body));
  const orderResponse = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: ['Machine Recovery North'],
    employeeIds: [],
    autoPopulateAreaMachines: false,
  }));
  assert.equal(orderResponse.response.status, 201, JSON.stringify(orderResponse.body));

  const originalPath = join(storageRoot, 'Machines', machineCode);
  mkdirSync(originalPath, { recursive: true });
  writeFileSync(join(originalPath, 'recovery-marker.txt'), 'restore machine folder');
  const operationId = randomUUID();
  const stageDirectory = join(storageRoot, '.madar-recovery', 'maintenance-machine-decommissions', operationId);
  mkdirSync(stageDirectory, { recursive: true });
  renameSync(originalPath, join(stageDirectory, 'item-0'));
  db.prepare(`
    INSERT INTO maintenance_machine_decommission_operations (operation_id, machine_id, order_id, targets_json, state)
    VALUES (?, ?, ?, ?, 'prepared')
  `).run(operationId, machineResponse.body.id, orderResponse.body.id, JSON.stringify([
    { path: `Machines/${machineCode}`, kind: 'directory' },
  ]));

  assert.deepEqual(await recoverMaintenanceMachineDecommissions(), { recoveredCount: 1 });
  assert.equal(existsSync(join(originalPath, 'recovery-marker.txt')), true);
  assert.equal(existsSync(stageDirectory), false);
  const machine = db.prepare('SELECT active, deleted_at FROM machines WHERE id = ?').get(machineResponse.body.id);
  assert.equal(machine.active, 1);
  assert.equal(machine.deleted_at, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_machine_decommission_operations').get().count, 0);
});

test('unmatched-folder purge stages archive/source directories, rolls back failures, deletes rows, and audits', async () => {
  const clientCode = 'UNMATCHED-PURGE-CLIENT';
  const clientId = Number(db.prepare('INSERT INTO clients (code, name) VALUES (?, ?)').run(clientCode, 'Unmatched Purge Client').lastInsertRowid);
  const orderResponse = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: ['Purge North'],
    employeeIds: [],
    autoPopulateAreaMachines: false,
  }));
  assert.equal(orderResponse.response.status, 201, JSON.stringify(orderResponse.body));

  const folderName = 'Unknown Compressor';
  const sourceName = 'Areas/Purge Source';
  const archiveDirectory = `Clients/${clientCode}/Archived_Orders/${orderResponse.body.order_code}/Unmatched/${folderName}`;
  const sourceDirectory = `${sourceName}/ ${folderName}`;
  const beforePhoto = `${archiveDirectory}/Before/before.png`;
  const afterPhoto = `${archiveDirectory}/After/after.png`;
  for (const [path, contents] of [
    [beforePhoto, 'before-photo'],
    [afterPhoto, 'after-photo'],
    [`${sourceDirectory}/Before/source-before.png`, 'source-before'],
    [`${sourceDirectory}/After/source-after.png`, 'source-after'],
  ]) {
    const segments = path.split('/');
    mkdirSync(join(storageRoot, ...segments.slice(0, -1)), { recursive: true });
    writeFileSync(join(storageRoot, ...segments), contents);
  }
  const folderId = Number(db.prepare(`
    INSERT INTO maintenance_unmatched_folders
      (order_id, folder_name, source_name, before_photos_json, after_photos_json)
    VALUES (?, ?, ?, ?, ?)
  `).run(orderResponse.body.id, folderName, sourceName, JSON.stringify([beforePhoto]), JSON.stringify([afterPhoto])).lastInsertRowid);

  db.exec(`
    CREATE TRIGGER fail_unmatched_folder_purge
    BEFORE DELETE ON maintenance_unmatched_folders
    WHEN OLD.id = ${folderId}
    BEGIN SELECT RAISE(ABORT, 'forced unmatched folder purge failure'); END;
  `);
  const failed = await request(`/api/maintenance/orders/${orderResponse.body.id}/unmatched/${folderId}`, { method: 'DELETE' });
  assert.equal(failed.response.status, 500);
  assert.equal(db.prepare('SELECT status FROM maintenance_unmatched_folders WHERE id = ?').get(folderId).status, 'pending');
  assert.equal(existsSync(join(storageRoot, ...archiveDirectory.split('/'))), true);
  assert.equal(existsSync(join(storageRoot, ...sourceDirectory.split('/'))), true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_unmatched_folder_deletion_operations').get().count, 0);
  db.exec('DROP TRIGGER fail_unmatched_folder_purge');

  const deleted = await request(`/api/maintenance/orders/${orderResponse.body.id}/unmatched/${folderId}`, { method: 'DELETE' });
  assert.equal(deleted.response.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.deleted, true);
  assert.equal(deleted.body.folderName, folderName);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_unmatched_folders WHERE id = ?').get(folderId).count, 0);
  assert.equal(existsSync(join(storageRoot, ...archiveDirectory.split('/'))), false);
  assert.equal(existsSync(join(storageRoot, ...sourceDirectory.split('/'))), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_unmatched_folder_deletion_operations').get().count, 0);
  const audit = db.prepare(`
    SELECT action, entity_type, entity_id, old_values_json, new_values_json
    FROM audit_log WHERE action = 'delete_unmatched_folder' AND entity_type = 'maintenance_unmatched_folder' AND entity_id = ?
    ORDER BY id DESC LIMIT 1
  `).get(folderId);
  assert.equal(audit.action, 'delete_unmatched_folder');
  assert.equal(audit.entity_type, 'maintenance_unmatched_folder');
  assert.equal(audit.entity_id, folderId);
  assert.deepEqual(JSON.parse(audit.old_values_json), {
    folder_name: folderName,
    source_name: sourceName,
    before_count: 1,
    after_count: 1,
  });
  assert.equal(audit.new_values_json, null);
});

test('unmatched-folder startup recovery restores prepared purges and completes committed purges', async () => {
  const clientCode = 'UNMATCHED-RECOVERY-CLIENT';
  const clientId = Number(db.prepare('INSERT INTO clients (code, name) VALUES (?, ?)').run(clientCode, 'Unmatched Recovery Client').lastInsertRowid);
  const orderResponse = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: ['Purge Recovery North'],
    employeeIds: [],
    autoPopulateAreaMachines: false,
  }));
  assert.equal(orderResponse.response.status, 201, JSON.stringify(orderResponse.body));

  const createFixture = (folderName, sourceName) => {
    const archiveDirectory = `Clients/${clientCode}/Archived_Orders/${orderResponse.body.order_code}/Unmatched/${folderName}`;
    const sourceDirectory = `${sourceName}/${folderName}`;
    mkdirSync(join(storageRoot, ...archiveDirectory.split('/')), { recursive: true });
    mkdirSync(join(storageRoot, ...sourceDirectory.split('/')), { recursive: true });
    writeFileSync(join(storageRoot, ...archiveDirectory.split('/'), 'photo.png'), folderName);
    writeFileSync(join(storageRoot, ...sourceDirectory.split('/'), 'source.png'), folderName);
    const folderId = Number(db.prepare(`
      INSERT INTO maintenance_unmatched_folders (order_id, folder_name, source_name)
      VALUES (?, ?, ?)
    `).run(orderResponse.body.id, folderName, sourceName).lastInsertRowid);
    const targets = [
      { path: archiveDirectory, kind: 'directory' },
      { path: sourceDirectory, kind: 'directory' },
    ];
    return { folderId, folderName, sourceName, archiveDirectory, sourceDirectory, targets };
  };
  const stageFixture = (fixture, state) => {
    const operationId = randomUUID();
    const stageDirectory = join(storageRoot, '.madar-recovery', 'maintenance-unmatched-folder-deletions', operationId);
    mkdirSync(stageDirectory, { recursive: true });
    for (const [index, target] of fixture.targets.entries()) {
      const source = join(storageRoot, ...target.path.split('/'));
      renameSync(source, join(stageDirectory, `item-${index}`));
    }
    db.prepare(`
      INSERT INTO maintenance_unmatched_folder_deletion_operations
        (operation_id, folder_id, order_id, client_code, order_code, folder_name, source_name, targets_json, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      operationId,
      fixture.folderId,
      orderResponse.body.id,
      clientCode,
      orderResponse.body.order_code,
      fixture.folderName,
      fixture.sourceName,
      JSON.stringify(fixture.targets),
      state,
    );
    return { operationId, stageDirectory };
  };

  const preparedFixture = createFixture('Prepared Unknown', 'Areas/Prepared Purge');
  const preparedStage = stageFixture(preparedFixture, 'prepared');
  const committedFixture = createFixture('Committed Unknown', 'Areas/Committed Purge');
  const committedStage = stageFixture(committedFixture, 'committed');
  db.prepare('DELETE FROM maintenance_unmatched_folders WHERE id = ?').run(committedFixture.folderId);
  db.prepare(`
    INSERT INTO audit_log (action, entity_type, entity_id, old_values_json, new_values_json)
    VALUES ('delete_unmatched_folder', 'maintenance_unmatched_folder', ?, '{}', NULL)
  `).run(committedFixture.folderId);

  assert.deepEqual(await recoverUnmatchedMaintenanceFolderDeletions(), { recoveredCount: 2 });
  assert.equal(existsSync(join(storageRoot, ...preparedFixture.archiveDirectory.split('/'))), true);
  assert.equal(existsSync(join(storageRoot, ...preparedFixture.sourceDirectory.split('/'))), true);
  assert.equal(existsSync(preparedStage.stageDirectory), false);
  assert.equal(db.prepare('SELECT status FROM maintenance_unmatched_folders WHERE id = ?').get(preparedFixture.folderId).status, 'pending');
  assert.equal(existsSync(join(storageRoot, ...committedFixture.archiveDirectory.split('/'))), false);
  assert.equal(existsSync(join(storageRoot, ...committedFixture.sourceDirectory.split('/'))), false);
  assert.equal(existsSync(committedStage.stageDirectory), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM maintenance_unmatched_folder_deletion_operations').get().count, 0);
});

test('unmatched-folder purge rejects archived and bound folders without deleting ZIP sources', async () => {
  const clientCode = 'UNMATCHED-PURGE-ZIP-CLIENT';
  const clientId = Number(db.prepare('INSERT INTO clients (code, name) VALUES (?, ?)').run(clientCode, 'Unmatched ZIP Client').lastInsertRowid);
  const orderResponse = await request('/api/maintenance/orders', json('POST', {
    clientId,
    areas: ['ZIP Purge North'],
    employeeIds: [],
    autoPopulateAreaMachines: false,
  }));
  assert.equal(orderResponse.response.status, 201, JSON.stringify(orderResponse.body));

  const folderName = 'ZIP Unknown';
  const sourceName = 'maintenance-trip.zip';
  const archiveDirectory = `Clients/${clientCode}/Archived_Orders/${orderResponse.body.order_code}/Unmatched/${folderName}`;
  const photoPath = `${archiveDirectory}/Before/photo.png`;
  mkdirSync(join(storageRoot, ...archiveDirectory.split('/'), 'Before'), { recursive: true });
  writeFileSync(join(storageRoot, ...photoPath.split('/')), 'zip-photo');
  const zipPath = join(storageRoot, sourceName);
  writeFileSync(zipPath, 'original-zip');
  const folderId = Number(db.prepare(`
    INSERT INTO maintenance_unmatched_folders
      (order_id, folder_name, source_name, before_photos_json)
    VALUES (?, ?, ?, ?)
  `).run(orderResponse.body.id, folderName, sourceName, JSON.stringify([photoPath])).lastInsertRowid);

  db.prepare("UPDATE maintenance_orders SET status = 'archived' WHERE id = ?").run(orderResponse.body.id);
  const archivedDelete = await request(`/api/maintenance/orders/${orderResponse.body.id}/unmatched/${folderId}`, { method: 'DELETE' });
  assert.equal(archivedDelete.response.status, 409);
  assert.equal(db.prepare('SELECT status FROM maintenance_unmatched_folders WHERE id = ?').get(folderId).status, 'pending');
  assert.equal(existsSync(join(storageRoot, ...archiveDirectory.split('/'))), true);
  assert.equal(existsSync(zipPath), true);

  db.prepare("UPDATE maintenance_orders SET status = 'in_progress' WHERE id = ?").run(orderResponse.body.id);
  const deleted = await request(`/api/maintenance/orders/${orderResponse.body.id}/unmatched/${folderId}`, { method: 'DELETE' });
  assert.equal(deleted.response.status, 200, JSON.stringify(deleted.body));
  assert.equal(existsSync(join(storageRoot, ...archiveDirectory.split('/'))), false);
  assert.equal(existsSync(zipPath), true, 'the original ZIP source must not be deleted');

  const boundFolderId = Number(db.prepare(`
    INSERT INTO maintenance_unmatched_folders (order_id, folder_name, source_name, status)
    VALUES (?, 'Already Bound', ?, 'bound')
  `).run(orderResponse.body.id, sourceName).lastInsertRowid);
  const boundDelete = await request(`/api/maintenance/orders/${orderResponse.body.id}/unmatched/${boundFolderId}`, { method: 'DELETE' });
  assert.equal(boundDelete.response.status, 404);
  assert.equal(db.prepare('SELECT status FROM maintenance_unmatched_folders WHERE id = ?').get(boundFolderId).status, 'bound');
});

test('machine creation restores matching soft-deleted and inactive codes, audits changes, and rejects active duplicates', async () => {
  const softDeleted = await request('/api/maintenance/machines', json('POST', {
    code: 'RESTORE-SOFT-DELETE-01',
    name_ar: 'ماكينة قبل الاستعادة',
    name_en: 'Before Restore',
    area: 'North',
  }));
  assert.equal(softDeleted.response.status, 201, JSON.stringify(softDeleted.body));
  const softDeletedId = softDeleted.body.id;

  const deactivated = await request(`/api/maintenance/machines/${softDeletedId}`, { method: 'DELETE' });
  assert.equal(deactivated.response.status, 200, JSON.stringify(deactivated.body));
  const restoreSoftDeleted = await request('/api/maintenance/machines', json('POST', {
    code: 'restore-soft-delete-01',
    name_ar: 'ماكينة مستعادة',
    name_en: 'Restored Machine',
    area: 'South',
  }));
  assert.equal(restoreSoftDeleted.response.status, 201, JSON.stringify(restoreSoftDeleted.body));
  assert.equal(restoreSoftDeleted.body.id, softDeletedId);
  assert.equal(restoreSoftDeleted.body.code, 'RESTORE-SOFT-DELETE-01');
  assert.equal(restoreSoftDeleted.body.name_ar, 'ماكينة مستعادة');
  assert.equal(restoreSoftDeleted.body.name_en, 'Restored Machine');
  assert.equal(restoreSoftDeleted.body.area, 'South');
  assert.equal(restoreSoftDeleted.body.active, 1);
  assert.equal(db.prepare('SELECT deleted_at FROM machines WHERE id = ?').get(softDeletedId).deleted_at, null);

  const inactive = await request('/api/maintenance/machines', json('POST', {
    code: 'RESTORE-INACTIVE-01',
    name_ar: 'ماكينة غير نشطة',
    area: 'North',
  }));
  assert.equal(inactive.response.status, 201, JSON.stringify(inactive.body));
  db.prepare('UPDATE machines SET active = 0 WHERE id = ?').run(inactive.body.id);
  const restoreInactive = await request('/api/maintenance/machines', json('POST', {
    code: 'RESTORE-INACTIVE-01',
    name_ar: 'ماكينة عادت للعمل',
    area: 'South',
  }));
  assert.equal(restoreInactive.response.status, 201, JSON.stringify(restoreInactive.body));
  assert.equal(restoreInactive.body.id, inactive.body.id);
  assert.equal(restoreInactive.body.active, 1);
  assert.equal(restoreInactive.body.name_ar, 'ماكينة عادت للعمل');

  const audit = db.prepare(`
    SELECT action, entity_type, entity_id, old_values_json, new_values_json
    FROM audit_log
    WHERE entity_type = 'machine' AND entity_id = ? AND action = 'restore_and_update'
    ORDER BY id DESC LIMIT 1
  `).get(softDeletedId);
  assert.equal(audit.action, 'restore_and_update');
  assert.equal(audit.entity_type, 'machine');
  assert.equal(audit.entity_id, softDeletedId);
  assert.equal(JSON.parse(audit.old_values_json).active, 0);
  assert.ok(JSON.parse(audit.old_values_json).deleted_at);
  assert.deepEqual(JSON.parse(audit.new_values_json), {
    code: 'restore-soft-delete-01',
    nameAr: 'ماكينة مستعادة',
    nameEn: 'Restored Machine',
    area: 'South',
    active: 1,
    deleted_at: null,
  });

  const activeCollision = await request('/api/maintenance/machines', json('POST', {
    code: 'RESTORE-SOFT-DELETE-01',
    name_ar: 'اسم لا يجب حفظه',
    area: 'West',
  }));
  assert.equal(activeCollision.response.status, 409);
  assert.equal(activeCollision.body.error, 'الماكينة بكود (RESTORE-SOFT-DELETE-01) مسجلة ونشطة بالفعل باسم "ماكينة مستعادة". يمكنك تعديلها من الجدول.');
  assert.equal(db.prepare('SELECT name_ar, area FROM machines WHERE id = ?').get(softDeletedId).name_ar, 'ماكينة مستعادة');
});
