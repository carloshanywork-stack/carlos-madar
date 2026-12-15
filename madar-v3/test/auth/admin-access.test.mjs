import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { seedSystemAuthorization } from '../../src/auth/authorization-seed.mjs';
import { createFirstAdmin } from '../../src/auth/first-admin-setup.mjs';
import { createAdminUser, listAdminDevices, listAdminUsers, listLinkableEmployees, changeAdminUserStatus } from '../../src/auth/admin-access-service.mjs';
import { createSession, resolveBearerPrincipal } from '../../src/auth/sessions.mjs';
import { applyDeviceDecision } from '../../src/auth/device-approval.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const adminInput = {
  login: 'synthetic.admin',
  password: 'synthetic-first-admin-password',
  passwordConfirmation: 'synthetic-first-admin-password',
  installationId: 'synthetic-admin-web-device'
};
const employeeId = '223e4567-e89b-42d3-a456-426614174099';

test('admin access provisions role-bound accounts, lists safe device data, and revokes disabled sessions', async () => {
  const db = new PGlite();
  try {
    for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
    await seedSystemAuthorization(db);
    await createFirstAdmin(db, adminInput);
    const adminSession = await createSession(db, {
      login: adminInput.login, password: adminInput.password, appCode: 'web',
      platform: 'web', installationId: adminInput.installationId
    });
    const admin = await resolveBearerPrincipal(db, { headers: { authorization: 'Bearer ' + adminSession.accessToken } });
    assert.equal(admin.role, 'admin');
    assert.ok(admin.permissionCodes.includes('users.manage'));

    await db.query(
      "INSERT INTO employees (id, employee_code, full_name, status, created_at, updated_at) VALUES ($1, 'SYN-REP-01', 'مندوب اختباري', 'active', NOW(), NOW())",
      [employeeId]
    );
    const addedAdmin = await createAdminUser(db, admin, {
      login: 'synthetic.admin.two', password: 'synthetic-second-admin-password',
      passwordConfirmation: 'synthetic-second-admin-password', role: 'admin', employeeId: ''
    });
    assert.equal(addedAdmin.status, 'created');
    const addedAdminApps = await db.query('SELECT app_code FROM app_access WHERE user_id=$1 AND enabled=TRUE ORDER BY app_code', [addedAdmin.userId]);
    assert.deepEqual(addedAdminApps.rows.map((row) => row.app_code), ['admin-android', 'rep-android', 'web', 'windows']);
    const adminAudit = await db.query('SELECT after_data FROM audit_log WHERE entity_id=$1', [addedAdmin.userId]);
    assert.equal(JSON.stringify(adminAudit.rows[0].after_data).includes('synthetic-second-admin-password'), false);
    const linkable = await listLinkableEmployees(db, admin, { search: 'SYN-REP' });
    assert.deepEqual(linkable.employees, [{ id: employeeId, employeeCode: 'SYN-REP-01', fullName: 'مندوب اختباري', departmentName: null }]);
    const created = await createAdminUser(db, admin, {
      login: ' synthetic.rep ', password: 'synthetic-rep-password-123',
      passwordConfirmation: 'synthetic-rep-password-123', role: 'rep', employeeId
    });
    assert.equal(created.status, 'created');
    const assigned = await db.query(
      "SELECT r.code AS role, ur.app_code, aa.enabled FROM user_roles ur JOIN roles r ON r.id=ur.role_id JOIN app_access aa USING(user_id, app_code) WHERE ur.user_id=$1",
      [created.userId]
    );
    assert.deepEqual(assigned.rows, [{ role: 'rep', app_code: 'rep-android', enabled: true }]);

    const repPending = await createSession(db, {
      login: 'synthetic.rep', password: 'synthetic-rep-password-123', appCode: 'rep-android',
      platform: 'android', installationId: 'synthetic-rep-device'
    });
    assert.equal(repPending.status, 'device_pending');
    await db.transaction(async (tx) => applyDeviceDecision(tx, {
      ...admin, entityId: repPending.deviceId, operationId: '323e4567-e89b-42d3-a456-426614174099'
    }, { decision: 'approved', reason: 'Synthetic device approval' }));
    const repSession = await createSession(db, {
      login: 'synthetic.rep', password: 'synthetic-rep-password-123', appCode: 'rep-android',
      platform: 'android', installationId: 'synthetic-rep-device'
    });
    assert.equal(repSession.status, 'authenticated');
    const repPrincipal = await resolveBearerPrincipal(db, { headers: { authorization: 'Bearer ' + repSession.accessToken } });
    assert.equal(repPrincipal.role, 'rep');

    const devices = await listAdminDevices(db, admin, { status: 'approved', limit: 20 });
    const repDevice = devices.devices.find((device) => device.ownerUserId === created.userId);
    assert.equal(repDevice.status, 'approved');
    assert.equal(Object.hasOwn(repDevice, 'installationId'), false);
    assert.equal(devices.devices.some((device) => Object.hasOwn(device, 'passwordHash')), false);

    const firstPage = await listAdminUsers(db, admin, { role: 'rep', limit: 1 });
    assert.equal(firstPage.users.length, 1);
    assert.equal(firstPage.users[0].roleLabel[0], 'مندوب');
    assert.equal(Object.hasOwn(firstPage.users[0], 'password_hash'), false);
    const disabled = await changeAdminUserStatus(db, admin, created.userId, {
      status: 'disabled', reason: 'إيقاف تجريبي', baseVersion: firstPage.users[0].version
    });
    assert.deepEqual(disabled, { status: 'changed', version: 2 });
    assert.equal(await resolveBearerPrincipal(db, { headers: { authorization: 'Bearer ' + repSession.accessToken } }), null);
    assert.equal((await listAdminUsers(db, admin, { status: 'disabled' })).users[0].status, 'disabled');
    await assert.rejects(
      () => createSession(db, {
        login: 'synthetic.rep', password: 'synthetic-rep-password-123', appCode: 'rep-android',
        platform: 'android', installationId: 'synthetic-rep-device'
      }),
      (error) => error.status === 401
    );
    await assert.rejects(
      () => changeAdminUserStatus(db, admin, admin.userId, {
        status: 'disabled', reason: 'Synthetic self-disable', baseVersion: 1
      }),
      (error) => error.code === 'CANNOT_DISABLE_SELF'
    );
  } finally {
    await db.close();
  }
});

test('admin access checks role, permission, and strict filters before reading data', async () => {
  const db = { async query() { throw new Error('database should not be queried'); } };
  const admin = { role: 'admin', appCode: 'web', permissionCodes: ['users.manage', 'devices.manage'] };
  await assert.rejects(() => listAdminUsers(db, { ...admin, role: 'rep' }), (error) => error.code === 'FORBIDDEN');
  await assert.rejects(() => listAdminDevices(db, { ...admin, permissionCodes: [] }), (error) => error.code === 'FORBIDDEN');
  await assert.rejects(() => listAdminUsers(db, admin, { unexpected: true }), (error) => error.code === 'INVALID_ADMIN_USERS_FILTER');
  await assert.rejects(() => listAdminDevices(db, admin, { status: 'unknown' }), (error) => error.code === 'INVALID_ADMIN_DEVICES_FILTER');
});






