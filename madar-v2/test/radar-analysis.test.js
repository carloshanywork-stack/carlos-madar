import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initializeDatabase } from '../server/database/init.js';
import { analyzeTrackingPoints, getSupervisorRadar, getSupervisorRepRouteRange } from '../server/modules/supervisor/service.js';

function createDatabase() {
  const database = new Database(':memory:');
  database.pragma('foreign_keys = ON');
  initializeDatabase({ database });
  database.prepare(`INSERT INTO settings (key, value) VALUES ('timezone', 'Africa/Cairo')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
  return database;
}

function addRep(database, id, username = `radar-${id}`) {
  database.prepare(`INSERT INTO users (id, username, full_name, role, active, is_online, password_hash)
    VALUES (?, ?, ?, 'rep', 1, 0, 'synthetic-test-hash')`).run(id, username, `مندوب اختبار ${id}`);
}

test('radar analysis reports quality, merges stops, and breaks gaps, jumps, sessions, and invalid observations', () => {
  const rows = [
    { id: 1, duty_session_id: 1, latitude: 30, longitude: 31, accuracy: 8, speed: 1, recorded_at: '2026-12-01T20:00:00Z' },
    { id: 2, duty_session_id: 1, latitude: 30, longitude: 31.001, accuracy: 8, speed: 2, recorded_at: '2026-12-01T20:05:00Z' },
    { id: 3, duty_session_id: 1, latitude: 30, longitude: 31.0011, accuracy: null, speed: 0, recorded_at: '2026-12-01T20:10:00Z' },
    { id: 4, duty_session_id: 1, latitude: 30, longitude: 31.0011, accuracy: 17, speed: 0, recorded_at: '2026-12-01T20:12:00Z' },
    { id: 5, duty_session_id: 1, latitude: 30, longitude: 31.0012, accuracy: 8, speed: 1, recorded_at: '2026-12-01T20:14:00Z' },
    { id: 6, duty_session_id: 1, latitude: 30, longitude: 31.002, accuracy: 8, speed: 1, recorded_at: '2026-12-01T20:35:00Z' },
    { id: 7, duty_session_id: 1, latitude: 31, longitude: 32, accuracy: 8, speed: 1, recorded_at: '2026-12-01T20:40:00Z' },
    { id: 8, duty_session_id: 2, latitude: 31, longitude: 32, accuracy: 8, speed: 0, recorded_at: '2026-12-01T20:45:00Z' },
    { id: 9, duty_session_id: 2, latitude: 30, longitude: 31, accuracy: 8, speed: 1, recorded_at: 'not-a-time' },
    { id: 10, duty_session_id: 2, latitude: 91, longitude: 31, accuracy: 8, speed: 1, recorded_at: '2026-12-01T20:46:00Z' },
    { id: 11, duty_session_id: 1, latitude: 30, longitude: 31.001, accuracy: 8, speed: 2, recorded_at: '2026-12-01T20:05:00Z' },
  ];
  const result = analyzeTrackingPoints(rows, { timeZone: 'Africa/Cairo' });

  assert.equal(result.quality.duplicateCount, 1);
  assert.equal(result.quality.invalidLocationCount, 1);
  assert.equal(result.quality.rejectedByReason.invalid_timestamp, 1);
  assert.equal(result.quality.excludedAccuracyCount, 1);
  assert.equal(result.quality.unknownAccuracyCount, 1);
  assert.equal(result.quality.gapCount, 1);
  assert.equal(result.quality.impossibleJumpCount, 1);
  assert.equal(result.segments.length, 4);
  assert.ok(result.summary.distanceKm < 2, 'distance must omit the large impossible jump');
  assert.equal(result.speedSummary.method, 'reported_speed_samples');
  assert.equal(result.speedSummary.movingAverageMethod, 'distance_over_observed_movement_time');
  assert.equal(result.speedSummary.movingAverageKmh, result.summary.movingAverageKmh);
  assert.ok(result.stops.some((stop) => stop.source === 'inferred'));
});

test('route range keeps Cairo midnight and empty dates separate, and attaches a maintenance site only within stop time and distance', () => {
  const database = createDatabase();
  addRep(database, 701);
  database.prepare(`INSERT INTO rep_duty_sessions (id, rep_user_id, started_at, ended_at)
    VALUES (7101, 701, '2026-12-01T21:45:00.000Z', '2026-12-01T22:44:00.000Z'),
           (7102, 701, '2026-12-01T22:44:00.000Z', '2026-12-02T01:20:00.000Z')`).run();
  const addPoint = database.prepare(`INSERT INTO rep_gps_points
    (user_id, duty_session_id, work_date, latitude, longitude, accuracy, speed, recorded_at)
    VALUES (701, ?, ?, 30, ?, 8, ?, ?)`);
  const points = [
    [7101, '2026-12-01', 31.2000, 1.0, '2026-12-01T21:50:00.000Z'],
    [7101, '2026-12-01', 31.2001, 0, '2026-12-01T21:55:00.000Z'],
    [7101, '2026-12-01', 31.2002, 0, '2026-12-01T21:59:00.000Z'],
    [7101, '2026-12-01', 31.2002, 0, '2026-12-01T21:59:30.000Z'],
    [7101, '2026-12-02', 31.2003, 1.0, '2026-12-01T22:05:00.000Z'],
    [7101, '2026-12-02', 31.2020, 1.0, '2026-12-01T22:10:00.000Z'],
    [7101, '2026-12-02', 31.2030, 1.0, '2026-12-01T22:30:00.000Z'],
    [7101, '2026-12-02', 31.2040, 1.0, '2026-12-01T22:35:00.000Z'],
    [7101, '2026-12-02', 32.9000, 1.0, '2026-12-01T22:40:00.000Z'],
    [7102, '2026-12-02', 32.9000, 0, '2026-12-01T22:45:00.000Z'],
    [7102, '2026-12-02', 32.9010, 1.0, '2026-12-02T00:10:00.000Z'],
  ];
  for (const [sessionId, date, longitude, speed, at] of points) addPoint.run(sessionId, date, longitude, speed, at);

  const storedAt = '2026-12-01T21:59:00.000Z';
  database.prepare(`INSERT INTO rep_location_breadcrumbs
    (user_id, duty_session_id, work_date, latitude, longitude, accuracy, speed, recorded_at,
     is_stop, stop_duration_minutes, stop_name, stop_arrived_at, stop_departed_at)
    VALUES (701, 7101, '2026-12-01', 30, 31.2002, 8, 0, ?, 1, 5, 'توقف محفوظ',
      '2026-12-01T21:55:00.000Z', '2026-12-01T21:59:30.000Z')`).run(storedAt);
  database.prepare(`INSERT INTO rep_location_breadcrumbs
    (user_id, duty_session_id, work_date, latitude, longitude, accuracy, speed, recorded_at,
     is_stop, stop_duration_minutes, stop_name, stop_arrived_at, stop_departed_at)
    VALUES (701, 7101, '2026-12-01', 30, 31.2002, 8, 0, '2026-12-01T21:59:30.000Z', 1, 5, 'توقف محفوظ',
      '2026-12-01T21:55:00.000Z', '2026-12-01T21:59:30.000Z')`).run();

  database.prepare(`INSERT INTO machines (id, code, name_ar, area, latitude, longitude)
    VALUES (7201, 'DEMO-MACHINE', 'ماكينة اختبار', 'منطقة تجريبية', 30, 31.2002)`).run();
  const addVisit = database.prepare(`INSERT INTO rep_visits
    (id, visit_uuid, rep_user_id, machine_id, order_code, machine_code, region_name, payload_sha256,
     status, captured_at, location_json, staging_path, final_path)
    VALUES (?, ?, 701, 7201, 'DEMO-ORDER', 'DEMO-MACHINE', 'تجريبي', ?, 'completed', ?, ?, 'stage/demo', 'final/demo')`);
  addVisit.run(7301, 'radar-stop-match', 'a'.repeat(64), '2026-12-01T21:58:00.000Z', JSON.stringify({ latitude: 30, longitude: 31.2002 }));
  addVisit.run(7302, 'radar-stop-time-miss', 'b'.repeat(64), '2026-12-01T21:54:00.000Z', JSON.stringify({ latitude: 30, longitude: 31.2002 }));
  database.prepare(`INSERT INTO rep_location_breadcrumbs
    (user_id, work_date, latitude, longitude, accuracy, speed, recorded_at)
    VALUES (701, '2026-12-01', 30, 31, 8, 0, 'not-a-timestamp')`).run();

  const route = getSupervisorRepRouteRange(701, { from: '2026-12-01', to: '2026-12-03' }, database);
  assert.equal(route.analyticsVersion, 'radar-analysis-1');
  assert.equal(route.days.length, 3);
  assert.equal(route.days[0].polyline.length, 4);
  assert.equal(route.days[1].dataStatus, 'observed');
  assert.equal(route.days[2].dataStatus, 'no_data');
  assert.equal(route.summary.noDataDays, 1);
  assert.ok(route.summary.distanceKm > 0);
  assert.ok(route.days[0].stops.some((stop) => stop.name === 'توقف محفوظ' && stop.visitUuid === 'radar-stop-match'));
  assert.equal(route.days[0].stops.length, 1, 'stored and inferred overlapping stops should collapse to one');
  assert.ok(route.days[1].quality.gapCount >= 1);
  assert.equal(route.days[1].quality.impossibleJumpCount, 1);
  assert.equal(route.days[0].quality.invalidTimestampCount, 1);
  assert.equal(route.days[0].segments[0].businessDate, '2026-12-01');
  assert.equal(route.days[1].segments[0].businessDate, '2026-12-02');
});

test('radar exposes duty, signal, and motion separately and does not infer onsite from pending review', () => {
  const database = createDatabase();
  const now = new Date();
  addRep(database, 801);
  database.prepare(`INSERT INTO employees (id, user_id, name, department)
    VALUES (8101, 801, 'مندوب اختبار', 'Maintenance')`).run();
  const startedAt = new Date(now.valueOf() - 10 * 60_000).toISOString();
  const pointAt = new Date(now.valueOf() - 30_000).toISOString();
  database.prepare(`INSERT INTO rep_duty_sessions (id, rep_user_id, started_at)
    VALUES (8201, 801, ?)`).run(startedAt);
  database.prepare(`INSERT INTO rep_gps_points
    (user_id, duty_session_id, work_date, latitude, longitude, accuracy, speed, recorded_at)
    VALUES (801, 8201, ?, 30, 31, 8, 0, ?)`).run(pointAt.slice(0, 10), pointAt);
  database.prepare(`INSERT INTO rep_visits
    (id, visit_uuid, rep_user_id, order_code, machine_code, region_name, payload_sha256, status,
     captured_at, staging_path, final_path, created_at)
    VALUES (8301, 'pending-review-demo', 801, 'DEMO-ORDER', 'DEMO-MACHINE', 'تجريبي', ?, 'completed', ?, 'stage/demo', 'final/demo', ?)`)
    .run('c'.repeat(64), pointAt, pointAt);
  database.prepare("INSERT INTO rep_visit_reviews (visit_id, status) VALUES (8301, 'pending')").run();

  const rep = getSupervisorRadar(database, now).representatives.find((entry) => entry.id === 801);
  assert.equal(rep.onDuty, true);
  assert.equal(rep.dutyStatus, 'on_duty');
  assert.equal(rep.signalStatus, 'fresh');
  assert.equal(rep.speedKmh, null, 'legacy zero speed has no explicit reading evidence');
  assert.equal(rep.motionStatus, 'unknown');
  assert.equal(rep.status, 'active');
  assert.equal(rep.pendingReview, 1);
  assert.notEqual(rep.status, 'onsite');
});
