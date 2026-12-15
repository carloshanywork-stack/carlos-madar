import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { applyDeviceDecision } from '../../src/auth/device-approval.mjs';
import { createSession, hashPassword, resolveBearerPrincipal, resolveSession, verifyPassword } from '../../src/auth/sessions.mjs';
import { DomainError } from '../../src/core/api-errors.mjs';
import { applyOperation } from '../../src/sync/operation-engine.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const ids = {
  department: '30000000-0000-4000-8000-000000000001',
  repEmployee: '30000000-0000-4000-8000-000000000002',
  repUser: '30000000-0000-4000-8000-000000000003',
  repRole: '30000000-0000-4000-8000-000000000004',
  repPermission: '30000000-0000-4000-8000-000000000005',
  adminEmployee: '30000000-0000-4000-8000-000000000006',
  adminUser: '30000000-0000-4000-8000-000000000007',
  adminRole: '30000000-0000-4000-8000-000000000008',
  adminPermission: '30000000-0000-4000-8000-000000000009',
  operatorEmployee: '30000000-0000-4000-8000-000000000010',
  operatorUser: '30000000-0000-4000-8000-000000000011',
  operatorRole: '30000000-0000-4000-8000-000000000012',
  operatorPermission: '30000000-0000-4000-8000-000000000013',
  adminDevice: '30000000-0000-4000-8000-000000000014',
  adminAuditPermission: '30000000-0000-4000-8000-000000000015'
};

async function seed(db) {
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  const repHash = await hashPassword('synthetic-rep-password');
  const adminHash = await hashPassword('synthetic-admin-password');
  const operatorHash = await hashPassword('synthetic-workshop-password');
  await db.query("INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1, 'AUTH', 'Synthetic Auth', NOW(), NOW())", [ids.department]);
  await db.query(`
    INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at) VALUES
      ($1, $2, 'REP-AUTH', 'Synthetic Rep', 'active', NOW(), NOW()),
      ($3, $2, 'ADMIN-AUTH', 'Synthetic Admin', 'active', NOW(), NOW()),
      ($4, $2, 'OPS-AUTH', 'Synthetic Workshop', 'active', NOW(), NOW())
  `, [ids.repEmployee, ids.department, ids.adminEmployee, ids.operatorEmployee]);
  await db.query(`
    INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at) VALUES
      ($1, $2, 'rep.one', 'rep.one', $3, 'active', NOW(), NOW()),
      ($4, $5, 'admin.one', 'admin.one', $6, 'active', NOW(), NOW()),
      ($7, $8, 'ops.one', 'ops.one', $9, 'active', NOW(), NOW())
  `, [ids.repUser, ids.repEmployee, repHash, ids.adminUser, ids.adminEmployee, adminHash, ids.operatorUser, ids.operatorEmployee, operatorHash]);
  await db.query(`
    INSERT INTO roles (id, code, name) VALUES
      ($1, 'rep', 'مندوب'), ($2, 'admin', 'أدمن'), ($3, 'operations', 'ورشة')
  `, [ids.repRole, ids.adminRole, ids.operatorRole]);
  await db.query(`
    INSERT INTO permissions (id, code, scope, action) VALUES
      ($1, 'visit.create', 'visit', 'create'),
      ($2, 'devices.manage', 'device', 'manage'),
      ($3, 'workshop.order.update', 'workshop', 'update'),
      ($4, 'audit.read', 'audit', 'read')
  `, [ids.repPermission, ids.adminPermission, ids.operatorPermission, ids.adminAuditPermission]);
  await db.query(`
    INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2), ($3, $4), ($3, $5), ($6, $7)
  `, [ids.repRole, ids.repPermission, ids.adminRole, ids.adminPermission, ids.adminAuditPermission, ids.operatorRole, ids.operatorPermission]);
  await db.query(`
    INSERT INTO user_roles (user_id, role_id, app_code, valid_from) VALUES
      ($1, $2, 'rep-android', NOW() - INTERVAL '1 minute'),
      ($3, $4, 'admin-android', NOW() - INTERVAL '1 minute'),
      ($5, $6, 'windows', NOW() - INTERVAL '1 minute')
  `, [ids.repUser, ids.repRole, ids.adminUser, ids.adminRole, ids.operatorUser, ids.operatorRole]);
  await db.query(`
    INSERT INTO app_access (user_id, app_code, enabled, changed_at) VALUES
      ($1, 'rep-android', TRUE, NOW()),
      ($2, 'admin-android', TRUE, NOW()),
      ($3, 'windows', TRUE, NOW())
  `, [ids.repUser, ids.adminUser, ids.operatorUser]);
  await db.query(`
    INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_at, created_at) VALUES
      ($1, $2, 'admin-android', 'android', 'synthetic-admin-device', 'approved', NOW(), NOW())
  `, [ids.adminDevice, ids.adminUser]);
}

test('session authentication binds app, role, device approval, expiry, and server-side permissions', async (t) => {
  const db = new PGlite();
  let pendingRepDeviceId;
  let secondRepDeviceId;
  let adminPrincipal;
  let repAccessToken;
  try {
    await seed(db);

    await t.test('uses salted password hashes and refuses invalid policy inputs', async () => {
      const first = await hashPassword('synthetic-long-password');
      const second = await hashPassword('synthetic-long-password');
      assert.notEqual(first, second);
      assert.equal(await verifyPassword('synthetic-long-password', first), true);
      assert.equal(await verifyPassword('wrong-password', first), false);
      await assert.rejects(hashPassword('short'), (error) => error instanceof DomainError && error.code === 'PASSWORD_POLICY');
    });

    await t.test('limits repeated failures and clears the counter after a valid credential', async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await assert.rejects(createSession(db, {
          login: 'rep.one', password: 'incorrect-synthetic-password',
          appCode: 'rep-android', platform: 'android', installationId: 'synthetic-rep-device'
        }), (error) => error instanceof DomainError && error.code === 'LOGIN_REJECTED');
      }
      const repKeyHash = createHash('sha256').update('rep.one').digest('hex');
      const limited = await db.query('SELECT failure_count, locked_until > NOW() AS locked FROM auth_login_attempts WHERE login_key_hash=$1', [repKeyHash]);
      assert.deepEqual(limited.rows[0], { failure_count: 5, locked: true });

      await assert.rejects(createSession(db, {
        login: ' REP.ONE ', password: 'synthetic-rep-password',
        appCode: 'rep-android', platform: 'android', installationId: 'synthetic-rep-device'
      }), (error) => error instanceof DomainError && error.code === 'LOGIN_REJECTED');

      await db.query('UPDATE auth_login_attempts SET window_started_at=NOW()-INTERVAL \'16 minutes\', locked_until=NULL WHERE login_key_hash=$1', [repKeyHash]);
      const authenticated = await createSession(db, {
        login: 'rep.one', password: 'synthetic-rep-password',
        appCode: 'rep-android', platform: 'android', installationId: 'synthetic-rep-device'
      });
      assert.equal(authenticated.status, 'device_pending');
      assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM auth_login_attempts WHERE login_key_hash=$1', [repKeyHash])).rows[0].count, 0);
    });

    await t.test('stores only a hash for an unknown login and does not grow it during the lock window', async () => {
      const login = 'unknown.synthetic.rate';
      const loginKeyHash = createHash('sha256').update(login).digest('hex');
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await assert.rejects(createSession(db, {
          login, password: 'incorrect-synthetic-password',
          appCode: 'web', platform: 'web', installationId: 'synthetic-unknown-install'
        }), (error) => error instanceof DomainError && error.code === 'LOGIN_REJECTED');
      }
      await assert.rejects(createSession(db, {
        login, password: 'incorrect-synthetic-password',
        appCode: 'web', platform: 'web', installationId: 'synthetic-unknown-install'
      }), (error) => error instanceof DomainError && error.code === 'LOGIN_REJECTED');
      assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM auth_login_attempts WHERE login_key_hash=$1', [loginKeyHash])).rows[0].count, 1);

      await db.query(`UPDATE auth_login_attempts
        SET updated_at=NOW()-INTERVAL '16 minutes', locked_until=NULL
        WHERE login_key_hash=$1`, [loginKeyHash]);
      await assert.rejects(createSession(db, {
        login: 'unknown.synthetic.gc.trigger', password: 'incorrect-synthetic-password',
        appCode: 'web', platform: 'web', installationId: 'synthetic-gc-install'
      }), (error) => error instanceof DomainError && error.code === 'LOGIN_REJECTED');
      assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM auth_login_attempts WHERE login_key_hash=$1', [loginKeyHash])).rows[0].count, 0,
        'expired unknown-login hash is purged when a later login is attempted');
    });

    await t.test('requests a new device and does not issue a session before admin approval', async () => {
      const pending = await createSession(db, {
        login: ' Rep.One ',
        password: 'synthetic-rep-password',
        appCode: 'rep-android',
        platform: 'android',
        installationId: 'synthetic-rep-device'
      });
      assert.equal(pending.status, 'device_pending');
      const sessions = await db.query('SELECT COUNT(*)::int AS count FROM sessions WHERE user_id=$1', [ids.repUser]);
      assert.equal(sessions.rows[0].count, 0);
      const device = await db.query('SELECT status FROM devices WHERE id=$1', [pending.deviceId]);
      assert.equal(device.rows[0].status, 'pending');
      pendingRepDeviceId = pending.deviceId;

      const admin = await createSession(db, {
        login: 'admin.one',
        password: 'synthetic-admin-password',
        appCode: 'admin-android',
        platform: 'android',
        installationId: 'synthetic-admin-device'
      });
      adminPrincipal = await resolveBearerPrincipal(db, { headers: { authorization: `Bearer ${admin.accessToken}` } });
    });

    await t.test('creates a session only for the approved app device and resolves trusted role/permissions', async () => {
      const approvalOperation = {
        operationId: '40000000-0000-4000-8000-000000000001',
        entityType: 'device',
        entityId: pendingRepDeviceId,
        baseVersion: 1,
        schemaVersion: 1,
        occurredAt: '2026-12-13T10:00:00.000Z'
      };
      const approvalPayload = { decision: 'approved', reason: 'Synthetic first-device review' };
      const approval = await applyOperation(db, adminPrincipal, approvalOperation, approvalPayload, 'devices.manage', applyDeviceDecision);
      assert.equal(approval.status, 'applied');
      assert.equal(approval.entityVersion, 2);
      const approvalReplay = await applyOperation(db, adminPrincipal, approvalOperation, approvalPayload, 'devices.manage', applyDeviceDecision);
      assert.equal(approvalReplay.duplicate, true);
      const authenticated = await createSession(db, {
        login: 'rep.one',
        password: 'synthetic-rep-password',
        appCode: 'rep-android',
        platform: 'android',
        installationId: 'synthetic-rep-device'
      });
      assert.equal(authenticated.status, 'authenticated');
      repAccessToken = authenticated.accessToken;
      assert.match(authenticated.accessToken, /^[A-Za-z0-9_-]{43}$/);
      assert.equal('sessionId' in authenticated, false);
      const principal = await resolveBearerPrincipal(db, { headers: { authorization: `Bearer ${authenticated.accessToken}` } });
      assert.deepEqual(principal, {
        sessionId: principal.sessionId,
        userId: ids.repUser,
        employeeId: ids.repEmployee,
        deviceId: authenticated.deviceId,
        appCode: 'rep-android',
        role: 'rep',
        permissionCodes: ['visit.create'],
        online: false
      });
      const stored = await db.query('SELECT token_hash FROM sessions WHERE id=$1', [principal.sessionId]);
      assert.equal(stored.rows[0].token_hash, createHash('sha256').update(authenticated.accessToken).digest('hex'));
      assert.notEqual(stored.rows[0].token_hash, authenticated.accessToken);
      const bearer = await resolveBearerPrincipal(db, { headers: { authorization: `Bearer ${authenticated.accessToken}` } });
      assert.equal(bearer.userId, ids.repUser);
      assert.equal(await resolveBearerPrincipal(db, { headers: { authorization: 'Bearer 00000000-0000-4000-8000-000000000000' } }), null);
      await db.query("UPDATE employees SET status='inactive' WHERE id=$1", [ids.repEmployee]);
      assert.equal(await resolveBearerPrincipal(db, { headers: { authorization: `Bearer ${authenticated.accessToken}` } }), null);
      await db.query("UPDATE employees SET status='active' WHERE id=$1", [ids.repEmployee]);
      const audit = await db.query("SELECT COUNT(*)::int AS count FROM audit_log WHERE action='auth.login' AND actor_id=$1", [ids.repUser]);
      assert.equal(audit.rows[0].count, 1);
    });

    await t.test('enforces one approved representative phone and role-to-app boundaries', async () => {
      const second = await createSession(db, {
        login: 'rep.one',
        password: 'synthetic-rep-password',
        appCode: 'rep-android',
        platform: 'android',
        installationId: 'synthetic-rep-device-2'
      });
      assert.equal(second.status, 'device_pending');
      secondRepDeviceId = second.deviceId;
      const secondApproval = await applyOperation(db, adminPrincipal, {
        operationId: '40000000-0000-4000-8000-000000000002',
        entityType: 'device',
        entityId: second.deviceId,
        baseVersion: 1,
        schemaVersion: 1,
        occurredAt: '2026-12-13T10:01:00.000Z'
      }, { decision: 'approved', reason: 'Synthetic second-phone review' }, 'devices.manage', applyDeviceDecision);
      assert.equal(secondApproval.status, 'rejected');
      assert.equal(secondApproval.errorCode, 'REP_DEVICE_LIMIT');
      const stillPending = await db.query('SELECT status, version FROM devices WHERE id=$1', [second.deviceId]);
      assert.deepEqual(stillPending.rows[0], { status: 'pending', version: 1 });

      await assert.rejects(createSession(db, {
        login: 'ops.one',
        password: 'synthetic-workshop-password',
        appCode: 'rep-android',
        platform: 'android',
        installationId: 'synthetic-ops-device'
      }), (error) => error instanceof DomainError && error.status === 401);
    });

    await t.test('enforces admin Android online-only and revocation', async () => {
      const admin = await createSession(db, {
        login: 'admin.one',
        password: 'synthetic-admin-password',
        appCode: 'admin-android',
        platform: 'android',
        installationId: 'synthetic-admin-device'
      });
      assert.equal(admin.status, 'authenticated');
      const principal = await resolveBearerPrincipal(db, { headers: { authorization: `Bearer ${admin.accessToken}` } });
      assert.equal(principal.role, 'admin');
      assert.equal(principal.online, true);

      const rejection = await applyOperation(db, adminPrincipal, {
        operationId: '40000000-0000-4000-8000-000000000003',
        entityType: 'device', entityId: secondRepDeviceId,
        baseVersion: 1, schemaVersion: 1, occurredAt: '2026-12-13T10:02:00.000Z'
      }, { decision: 'rejected', reason: 'Synthetic device review rejected' }, 'devices.manage', applyDeviceDecision);
      assert.equal(rejection.status, 'applied');
      const rejectedDevice = await db.query("SELECT status, version FROM devices WHERE installation_id='synthetic-rep-device-2'");
      assert.deepEqual(rejectedDevice.rows[0], { status: 'blocked', version: 2 });

      const revocation = await applyOperation(db, adminPrincipal, {
        operationId: '40000000-0000-4000-8000-000000000004',
        entityType: 'device', entityId: pendingRepDeviceId,
        baseVersion: 2, schemaVersion: 1, occurredAt: '2026-12-13T10:03:00.000Z'
      }, { decision: 'revoked', reason: 'Synthetic replacement-device review' }, 'devices.manage', applyDeviceDecision);
      assert.equal(revocation.status, 'applied');
      assert.equal(await resolveBearerPrincipal(db, { headers: { authorization: `Bearer ${repAccessToken}` } }), null);
      const revokedDevice = await db.query('SELECT status, version FROM devices WHERE id=$1', [pendingRepDeviceId]);
      assert.deepEqual(revokedDevice.rows[0], { status: 'revoked', version: 3 });
      const revokedSessions = await db.query('SELECT COUNT(*)::int AS count FROM sessions WHERE device_id=$1 AND revoked_at IS NOT NULL', [pendingRepDeviceId]);
      assert.equal(revokedSessions.rows[0].count, 1);

      await db.query('UPDATE sessions SET revoked_at=NOW() WHERE id=$1', [principal.sessionId]);
      assert.equal(await resolveSession(db, principal.sessionId), null);
      assert.equal(await resolveBearerPrincipal(db, { headers: { authorization: `Bearer ${admin.accessToken}` } }), null);
      await db.query("UPDATE devices SET status='blocked' WHERE id=$1", [ids.adminDevice]);
      assert.equal(await resolveSession(db, admin.sessionId), null);
    });
  } finally {
    await db.close();
  }
});
