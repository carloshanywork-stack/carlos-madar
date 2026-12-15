import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { appendDutyGpsPoints, listDutyGpsPlayback, startDutySession, stopDutySession } from '../../src/maintenance/gps-session-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

async function setup() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  const ids = Object.fromEntries(['department', 'employee', 'user', 'device', 'session'].map((name) => [name, randomUUID()]));
  await db.query("INSERT INTO departments (id,code,name,created_at,updated_at) VALUES ($1,'OPS','تشغيل',NOW(),NOW())", [ids.department]);
  await db.query(`INSERT INTO employees (id,department_id,employee_code,full_name,status,created_at,updated_at)
    VALUES ($1,$2,'REP-GPS','مندوب تجريبي','active',NOW(),NOW())`, [ids.employee, ids.department]);
  await db.query(`INSERT INTO users (id,employee_id,login,login_key,password_hash,status,created_at,updated_at)
    VALUES ($1,$2,'gps.rep','gps.rep','synthetic-only','active',NOW(),NOW())`, [ids.user, ids.employee]);
  await db.query(`INSERT INTO devices (id,owner_user_id,app_code,platform,installation_id,status,approved_at,created_at)
    VALUES ($1,$2,'rep-android','android','gps-synthetic-device','approved',NOW(),NOW())`, [ids.device, ids.user]);
  await db.query("INSERT INTO app_access (user_id,app_code,enabled,changed_at) VALUES ($1,'rep-android',TRUE,NOW())", [ids.user]);
  const actor = (entityId = ids.session, operationId = randomUUID(), deviceId = ids.device) => ({
    role: 'rep', requiredPermission: 'visit.create', appCode: 'rep-android', entityType: 'duty_session',
    userId: ids.user, deviceId, operationId, entityId
  });
  return { db, ids, actor };
}

test('duty GPS opens and closes once, accepts delayed points only inside duty, and deduplicates device events', async () => {
  const { db, ids, actor } = await setup();
  try {
    const start = new Date(Date.now() - 180000);
    const at = (seconds) => new Date(start.getTime() + seconds * 1000).toISOString();
    const startOperation = randomUUID();
    const startActor = actor(ids.session, startOperation);
    const opened = await startDutySession(db, startActor, {
      startedAt: at(0), startedOffline: true,
      startPoint: { latitude: 30.0444, longitude: 31.2357, accuracyMeters: 12, source: 'gps' }
    });
    assert.equal(opened.dutyStatus, 'open');
    assert.equal((await startDutySession(db, startActor, { startedAt: at(0), startedOffline: true,
      startPoint: { latitude: 30.0444, longitude: 31.2357, accuracyMeters: 12, source: 'gps' } })).duplicate, true);

    const validPoint = { eventId: randomUUID(), observedAt: at(55), latitude: 30.045, longitude: 31.236,
      accuracyMeters: 18, source: 'gps' };
    const beforeStop = await appendDutyGpsPoints(db, actor(ids.session), { dutySessionId: ids.session, points: [validPoint] });
    assert.equal(beforeStop.acceptedCount, 1);
    const stopActor = actor(ids.session);
    const stopRequest = {
      dutySessionId: ids.session, endedAt: at(120), closedOffline: true
    };
    const closed = await stopDutySession(db, stopActor, stopRequest);
    assert.equal(closed.dutyStatus, 'closed');
    assert.equal((await stopDutySession(db, stopActor, stopRequest)).duplicate, true);

    const delayed = await appendDutyGpsPoints(db, actor(ids.session), { dutySessionId: ids.session, points: [validPoint] });
    assert.equal(delayed.duplicateCount, 1);
    const late = { eventId: randomUUID(), observedAt: at(121), latitude: 30.046, longitude: 31.237, source: 'gps' };
    const afterStop = await appendDutyGpsPoints(db, actor(ids.session), { dutySessionId: ids.session, points: [late] });
    assert.equal(afterStop.rejectedCount, 1);
    assert.equal(afterStop.receipts[0].rejectReason, 'AFTER_SIGN_OUT');
    const manual = { eventId: randomUUID(), observedAt: at(100), latitude: 30.046, longitude: 31.237, source: 'manual_correction' };
    const manualResult = await appendDutyGpsPoints(db, actor(ids.session), { dutySessionId: ids.session, points: [manual] });
    assert.equal(manualResult.receipts[0].rejectReason, 'MANUAL_SOURCE_FORBIDDEN');

    const pointCount = await db.query('SELECT COUNT(*)::int AS count FROM gps_points WHERE duty_session_id=$1', [ids.session]);
    assert.equal(pointCount.rows[0].count, 2);
    const sessionResult = await db.query('SELECT status,started_offline,closed_offline,end_event_id FROM duty_sessions WHERE id=$1', [ids.session]);
    assert.equal(sessionResult.rows[0].status, 'closed');
    assert.equal(sessionResult.rows[0].started_offline, true);
    assert.equal(sessionResult.rows[0].closed_offline, true);
    const serviceDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(start);
    const playback = await listDutyGpsPlayback(db, { role: 'admin', userId: randomUUID(), permissionCodes: ['maintenance.manage'] }, { serviceDate });
    assert.equal(playback.sessions[0].trackingState, 'closed');
  } finally {
    await db.close();
  }
});

test('GPS playback is admin-only, distinguishes gaps from stops, and reports straight-line distance as an estimate', async () => {
  const { db, ids, actor } = await setup();
  try {
    const start = new Date(Date.now() - 600000);
    const at = (seconds) => new Date(start.getTime() + seconds * 1000).toISOString();
    await startDutySession(db, actor(), { startedAt: at(0), startedOffline: false });
    const points = [
      { eventId: randomUUID(), observedAt: at(10), latitude: 30.0444, longitude: 31.2357, accuracyMeters: 10, source: 'gps' },
      { eventId: randomUUID(), observedAt: at(420), latitude: 30.0544, longitude: 31.2457, accuracyMeters: 12, source: 'gps' }
    ];
    await appendDutyGpsPoints(db, actor(), { dutySessionId: ids.session, points });
    const admin = { role: 'admin', userId: randomUUID(), permissionCodes: ['maintenance.manage'] };
    const date = start.toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
    const playback = await listDutyGpsPlayback(db, admin, { serviceDate: date, employeeId: ids.employee });
    assert.equal(playback.sessions.length, 1);
    assert.equal(playback.sessions[0].points.length, 2);
    assert.equal(playback.sessions[0].trackingState, 'signal_gap');
    assert.ok(playback.sessions[0].estimatedDistanceMeters > 0);
    assert.equal(playback.sessions[0].distanceMethod, 'haversine_between_accurate_samples_not_road_distance');
    await assert.rejects(() => listDutyGpsPlayback(db, { ...admin, role: 'rep' }, { serviceDate: date }),
      (error) => error?.code === 'GPS_READ_FORBIDDEN');
    await assert.rejects(() => listDutyGpsPlayback(db, admin, { serviceDate: '2026-99-99' }),
      (error) => error?.code === 'GPS_FILTER_INVALID');
    await assert.rejects(() => startDutySession(db, actor(randomUUID()), { startedAt: at(0), startedOffline: false }),
      (error) => error?.code === 'GPS_DUTY_ALREADY_OPEN');
  } finally {
    await db.close();
  }
});
