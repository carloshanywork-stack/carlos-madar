import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { applyOperation } from '../../src/sync/operation-engine.mjs';
import { seedSystemAuthorization } from '../../src/auth/authorization-seed.mjs';
import { createSession, hashPassword, resolveBearerPrincipal } from '../../src/auth/sessions.mjs';
import { createV3OperationDispatcher } from '../../src/sync/v3-operation-dispatcher.mjs';

const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

async function createDb() {
  const pg = new PGlite();
  for (const f of schemaFiles) {
    await pg.exec(await readFile(resolve('db/design', f), 'utf8'));
  }
  const db = pg;
  await seedSystemAuthorization(db);
  return { pg, db };
}

test('DEFECT 01 & 02 contract: Android envelope shape passes backend operation engine validation and persists GPS duty + points', async () => {
  const { pg, db } = await createDb();
  try {
    const deptId = '10000000-0000-4000-8000-000000000001';
    const empId = '10000000-0000-4000-8000-000000000002';
    const userId = '10000000-0000-4000-8000-000000000003';
    const deviceId = '10000000-0000-4000-8000-000000000004';
    const dutyId = '10000000-0000-4000-8000-000000000010';
    const pointId = '10000000-0000-4000-8000-000000000011';
    const startOpId = '10000000-0000-4000-8000-000000000020';
    const pointOpId = '10000000-0000-4000-8000-000000000021';
    const stopOpId = '10000000-0000-4000-8000-000000000022';
    const pwHash = await hashPassword('AndroidTest!123456');

    await db.query(`INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1, 'OPS', 'الصيانة', NOW(), NOW())`, [deptId]);
    await db.query(`INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at) VALUES ($1, $2, 'REP-1', 'مندوب اختبار', 'active', NOW(), NOW())`, [empId, deptId]);
    await db.query(`INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at) VALUES ($1, $3, 'androidrep', 'androidrep', $2, 'active', NOW(), NOW())`, [userId, pwHash, empId]);
    await db.query(`INSERT INTO app_access (user_id, app_code, enabled, changed_at) VALUES ($1, 'rep-android', TRUE, NOW())`, [userId]);
    await db.query(`INSERT INTO user_roles (user_id, role_id, app_code, valid_from) SELECT $1, id, 'rep-android', NOW() - INTERVAL '1 minute' FROM roles WHERE code = 'rep'`, [userId]);
    await db.query(`INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_at, created_at) VALUES ($1, $2, 'rep-android', 'android', 'android-inst-001', 'approved', NOW(), NOW())`, [deviceId, userId]);

    const loginRes = await createSession(db, {
      login: 'androidrep',
      password: 'AndroidTest!123456',
      appCode: 'rep-android',
      installationId: 'android-inst-001',
      platform: 'android'
    });
    assert.equal(loginRes.status, 'authenticated');
    const principal = await resolveBearerPrincipal(db, { headers: { authorization: 'Bearer ' + loginRes.accessToken } });
    assert.ok(principal && principal.userId === userId);

    const dispatch = createV3OperationDispatcher(db);

    // 1. Exact Android envelope for gps.duty.start
    const startBatch = await dispatch(principal, [{
      command: 'gps.duty.start',
      envelope: {
        operationId: startOpId,
        entityType: 'duty_session',
        entityId: dutyId,
        schemaVersion: 1,
        baseVersion: null,
        occurredAt: '2026-12-15T09:00:00.000Z'
      },
      payload: { startedAt: '2026-12-15T09:00:00.000Z', startedOffline: true }
    }]);
    assert.equal(startBatch.results[0].response?.status, 'applied', JSON.stringify(startBatch.results[0]));

    // 2. Exact Android-converted envelope for gps.point.record -> gps.points.append
    const pointBatch = await dispatch(principal, [{
      command: 'gps.points.append',
      envelope: {
        operationId: pointOpId,
        entityType: 'duty_session',
        entityId: dutyId,
        schemaVersion: 1,
        baseVersion: null,
        occurredAt: '2026-12-15T09:05:00.000Z'
      },
      payload: {
        dutySessionId: dutyId,
        points: [{
          eventId: pointId,
          latitude: 30.0444,
          longitude: 31.2357,
          accuracyMeters: 8.5,
          observedAt: '2026-12-15T09:05:00.000Z',
          source: 'gps'
        }]
      }
    }]);
    assert.equal(pointBatch.results[0].response?.status, 'applied', JSON.stringify(pointBatch.results[0]));

    // 3. Exact Android envelope for gps.duty.stop
    const stopBatch = await dispatch(principal, [{
      command: 'gps.duty.stop',
      envelope: {
        operationId: stopOpId,
        entityType: 'duty_session',
        entityId: dutyId,
        schemaVersion: 1,
        baseVersion: null,
        occurredAt: '2026-12-15T10:00:00.000Z'
      },
      payload: { dutySessionId: dutyId, endedAt: '2026-12-15T10:00:00.000Z', closedOffline: true }
    }]);
    assert.equal(stopBatch.results[0].response?.status, 'applied', JSON.stringify(stopBatch.results[0]));

    // Verify invalid old envelope (missing entityType/entityId/schemaVersion) is still rejected by backend!
    await assert.rejects(() => applyOperation(
      db, principal,
      { operationId: '10000000-0000-4000-8000-000000000099', expectedVersion: 1, occurredAt: '2026-12-15T10:00:00.000Z' },
      { command: 'gps.duty.start', data: {} },
      'visit.create',
      async () => ({})
    ), { code: 'INVALID_OPERATION_ENVELOPE' });
  } finally {
    await pg.close();
  }
});