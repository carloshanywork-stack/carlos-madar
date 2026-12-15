import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { seedSystemAuthorization } from '../../src/auth/authorization-seed.mjs';
import { createFirstAdmin, getFirstAdminSetupStatus } from '../../src/auth/first-admin-setup.mjs';
import { createSession, resolveBearerPrincipal } from '../../src/auth/sessions.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

test('first V3 admin setup is one-time, provisions only the local web device, and supports login', async () => {
  const db = new PGlite();
  try {
    for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
    const seed = await seedSystemAuthorization(db);
    assert.deepEqual(seed, { roles: 3, permissions: 16, admin_grants: 16 });
    assert.equal((await db.query(`
      SELECT 1 FROM role_permissions rp
      JOIN roles r ON r.id=rp.role_id
      JOIN permissions p ON p.id=rp.permission_id
      WHERE r.code='rep' AND p.code='file.upload'
    `)).rows.length, 1);
    assert.equal((await db.query(`
      SELECT 1 FROM role_permissions rp
      JOIN roles r ON r.id=rp.role_id
      JOIN permissions p ON p.id=rp.permission_id
      WHERE r.code='rep' AND p.code='maintenance.work.read'
    `)).rows.length, 1);
    assert.equal((await db.query(`
      SELECT 1 FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id
      WHERE r.code='operations' AND p.code='workshop.production'
    `)).rows.length, 1);
    assert.deepEqual(await getFirstAdminSetupStatus(db), { setupRequired: true });

    const input = {
      login: ' V3.Admin ',
      password: 'synthetic-first-admin-password',
      passwordConfirmation: 'synthetic-first-admin-password',
      installationId: 'synthetic-web-installation'
    };
    await assert.rejects(() => createFirstAdmin(db, { ...input, passwordConfirmation: 'different-password' }),
      (error) => error.code === 'INVALID_FIRST_ADMIN_SETUP');

    const created = await createFirstAdmin(db, input);
    assert.deepEqual(created, { status: 'created' });
    assert.deepEqual(await getFirstAdminSetupStatus(db), { setupRequired: false });
    await assert.rejects(() => createFirstAdmin(db, input), (error) => error.code === 'FIRST_ADMIN_ALREADY_CONFIGURED');

    const login = await createSession(db, {
      login: 'v3.admin', password: input.password, appCode: 'web', platform: 'web', installationId: input.installationId
    });
    assert.equal(login.status, 'authenticated');
    const principal = await resolveBearerPrincipal(db, { headers: { authorization: `Bearer ${login.accessToken}` } });
    assert.equal(principal.role, 'admin');
    assert.ok(principal.permissionCodes.includes('directory.manage'));
    assert.ok(principal.permissionCodes.includes('devices.manage'));
    assert.ok(principal.permissionCodes.includes('users.manage'));
    assert.ok(principal.permissionCodes.includes('conflicts.manage'));
    assert.deepEqual((await db.query('SELECT status, app_code, platform FROM devices WHERE owner_user_id=$1', [login.userId])).rows,
      [{ status: 'approved', app_code: 'web', platform: 'web' }]);
    assert.equal((await db.query('SELECT action FROM audit_log WHERE actor_id=$1', [login.userId])).rows[0].action, 'auth.first_admin.created');
  } finally {
    await db.close();
  }
});


