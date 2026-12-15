import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { seedSystemAuthorization } from '../../src/auth/authorization-seed.mjs';
import { createFirstAdmin } from '../../src/auth/first-admin-setup.mjs';
import { createSession, resolveBearerPrincipal } from '../../src/auth/sessions.mjs';
import { applyOperation } from '../../src/sync/operation-engine.mjs';
import { decideAdminConflict, listAdminConflicts } from '../../src/sync/conflict-review-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const input = {
  login: 'synthetic.conflict.admin',
  password: 'synthetic-conflict-admin-password',
  passwordConfirmation: 'synthetic-conflict-admin-password',
  installationId: 'synthetic-conflict-admin-web'
};
const clientId = '423e4567-e89b-42d3-a456-426614174099';
const machineId = '523e4567-e89b-42d3-a456-426614174099';
const otherClientId = '923e4567-e89b-42d3-a456-426614174099';
const areaId = 'a23e4567-e89b-42d3-a456-426614174099';
const otherAreaId = 'b23e4567-e89b-42d3-a456-426614174099';
const siteId = 'c23e4567-e89b-42d3-a456-426614174099';
const otherSiteId = 'd23e4567-e89b-42d3-a456-426614174099';

async function prepare() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  await seedSystemAuthorization(db);
  await createFirstAdmin(db, input);
  await db.query(
    "INSERT INTO clients (id, client_code, name, status, created_at, updated_at) VALUES ($1, 'SYN-CLIENT', 'عميل اختباري', 'active', NOW(), NOW())",
    [clientId]
  );
  await db.query(
    "INSERT INTO machines (id, client_id, code, status, created_at, updated_at) VALUES ($1, $2, 'M-01', 'active', NOW(), NOW())",
    [machineId, clientId]
  );
  const session = await createSession(db, {
    login: input.login, password: input.password, appCode: 'web',
    platform: 'web', installationId: input.installationId
  });
  const principal = await resolveBearerPrincipal(db, { headers: { authorization: 'Bearer ' + session.accessToken } });
  return { db, principal };
}

function operation(operationId, machineVersion = 1) {
  return {
    operationId, entityType: 'machine', entityId: machineId,
    baseVersion: machineVersion, schemaVersion: 1, occurredAt: '2026-12-14T08:00:00.000Z'
  };
}

test('admin conflict review projects safe values, applies a current-version decision, and updates receipt plus pull', async () => {
  const { db, principal } = await prepare();
  try {
    const op = operation('623e4567-e89b-42d3-a456-426614174099');
    const wrapped = { command: 'directory.machine.code.change', data: { newCode: 'M-02', reason: 'Synthetic representative correction' } };
    const original = await applyOperation(db, principal, op, wrapped, 'directory.manage', async () => ({
      status: 'conflict', currentVersion: 1, currentValue: { code: 'M-01' }, proposedValue: { newCode: 'M-02' }
    }));
    assert.equal(original.status, 'conflict');

    const page = await listAdminConflicts(db, principal);
    assert.equal(page.conflicts.length, 1);
    assert.equal(page.conflicts[0].command, 'directory.machine.code.change');
    assert.deepEqual(page.conflicts[0].currentValue, { code: 'M-01' });
    assert.deepEqual(page.conflicts[0].proposedValue, { code: 'M-02' });
    assert.equal(page.conflicts[0].reviewable, true);
    assert.equal(Object.hasOwn(page.conflicts[0], 'payload'), false);

    const resolved = await decideAdminConflict(db, principal, op.operationId, {
      decision: 'accepted_proposed', reason: 'موافقة تجريبية بعد مراجعة الفرق'
    });
    assert.deepEqual(resolved, { status: 'resolved', decision: 'accepted_proposed', entityVersion: 2 });
    assert.deepEqual((await db.query('SELECT code, version FROM machines WHERE id=$1', [machineId])).rows[0], { code: 'M-02', version: 2 });
    const receipt = await db.query('SELECT result_state, response FROM sync_receipts WHERE operation_id=$1', [op.operationId]);
    assert.equal(receipt.rows[0].result_state, 'applied');
    assert.equal(receipt.rows[0].response.status, 'applied');
    const feed = await db.query('SELECT cursor::text AS cursor, result_state, entity_version FROM sync_pull_events WHERE operation_id=$1', [op.operationId]);
    assert.deepEqual(feed.rows[0], { cursor: '2', result_state: 'applied', entity_version: 2 });
    const duplicate = await decideAdminConflict(db, principal, op.operationId, {
      decision: 'accepted_proposed', reason: 'إعادة إرسال القرار'
    });
    assert.equal(duplicate.duplicate, true);
    await assert.rejects(
      () => decideAdminConflict(db, principal, op.operationId, { decision: 'rejected', reason: 'قرار مختلف' }),
      (error) => error.code === 'CONFLICT_ALREADY_RESOLVED'
    );
  } finally {
    await db.close();
  }
});

test('accepting the current value closes a conflict without changing the entity and emits a rejection receipt', async () => {
  const { db, principal } = await prepare();
  try {
    const op = operation('723e4567-e89b-42d3-a456-426614174099');
    await applyOperation(db, principal, op, {
      command: 'directory.machine.code.change', data: { newCode: 'M-99', reason: 'Synthetic old code' }
    }, 'directory.manage', async () => ({
      status: 'conflict', currentVersion: 1, currentValue: { code: 'M-01' }, proposedValue: { newCode: 'M-99' }
    }));
    const result = await decideAdminConflict(db, principal, op.operationId, {
      decision: 'accepted_current', reason: 'الإبقاء على القيمة الحالية في تجربة V3'
    });
    assert.deepEqual(result, { status: 'resolved', decision: 'accepted_current', entityVersion: 1 });
    assert.deepEqual((await db.query('SELECT code, version FROM machines WHERE id=$1', [machineId])).rows[0], { code: 'M-01', version: 1 });
    const receipt = await db.query('SELECT result_state, response FROM sync_receipts WHERE operation_id=$1', [op.operationId]);
    assert.equal(receipt.rows[0].result_state, 'rejected');
    assert.equal(receipt.rows[0].response.errorCode, 'CONFLICT_RESOLVED_TO_CURRENT');
    assert.equal((await db.query('SELECT result_state FROM sync_pull_events WHERE operation_id=$1', [op.operationId])).rows[0].result_state, 'rejected');
  } finally {
    await db.close();
  }
});

test('site conflict merges stay inside the machine client and failed decisions remain open', async () => {
  const { db, principal } = await prepare();
  try {
    await db.query("INSERT INTO clients (id, client_code, name, status, created_at, updated_at) VALUES ($1, 'SYN-OTHER', 'عميل آخر', 'active', NOW(), NOW())", [otherClientId]);
    await db.query("INSERT INTO areas (id, client_id, name, normalized_name, status, created_at, updated_at) VALUES ($1, $2, 'منطقة أولى', 'area-one', 'active', NOW(), NOW()), ($3, $4, 'منطقة أخرى', 'area-other', 'active', NOW(), NOW())", [areaId, clientId, otherAreaId, otherClientId]);
    await db.query("INSERT INTO sites (id, area_id, name, created_at, updated_at) VALUES ($1, $2, 'موقع العميل', NOW(), NOW()), ($3, $4, 'موقع العميل الآخر', NOW(), NOW())", [siteId, areaId, otherSiteId, otherAreaId]);
    const op = operation('e23e4567-e89b-42d3-a456-426614174099');
    await applyOperation(db, principal, op, {
      command: 'directory.machine.site.change', data: { siteId, reason: 'تصحيح موقع صناعي' }
    }, 'directory.manage', async () => ({
      status: 'conflict', currentVersion: 1, currentValue: { siteId: null }, proposedValue: { siteId }
    }));
    const page = await listAdminConflicts(db, principal);
    assert.equal(page.conflicts[0].clientId, clientId);
    await assert.rejects(
      () => decideAdminConflict(db, principal, op.operationId, {
        decision: 'merged', reason: 'اختيار موقع غير تابع للعميل', mergeValue: { siteId: otherSiteId }
      }),
      (error) => error.code === 'SITE_CLIENT_MISMATCH'
    );
    assert.equal((await db.query('SELECT state FROM conflicts WHERE id=$1', [op.operationId])).rows[0].state, 'pending');
    const resolved = await decideAdminConflict(db, principal, op.operationId, {
      decision: 'merged', reason: 'دمج على موقع تابع للعميل', mergeValue: { siteId }
    });
    assert.equal(resolved.status, 'resolved');
    assert.equal((await db.query('SELECT site_id, version FROM machines WHERE id=$1', [machineId])).rows[0].site_id, siteId);
  } finally {
    await db.close();
  }
});

test('conflict details and decisions require the online web admin permission', async () => {
  const db = { async query() { throw new Error('database should not be queried'); } };
  await assert.rejects(
    () => listAdminConflicts(db, { role: 'rep', appCode: 'rep-android', permissionCodes: ['sync.pull'] }),
    (error) => error.code === 'FORBIDDEN'
  );
  await assert.rejects(
    () => decideAdminConflict(db, { role: 'admin', appCode: 'web', permissionCodes: [] }, machineId, {}),
    (error) => error.code === 'FORBIDDEN'
  );
});

