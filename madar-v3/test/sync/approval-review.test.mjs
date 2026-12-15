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
import { decideAdminApproval, listAdminApprovals } from '../../src/sync/approval-review-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = ['POSTGRES-SCHEMA-DRAFT.sql', 'POSTGRES-FINANCE-DRAFT.sql', 'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql', 'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'];
const input = { login: 'synthetic.approval.admin', password: 'synthetic-approval-admin-password', passwordConfirmation: 'synthetic-approval-admin-password', installationId: 'synthetic-approval-admin-web' };
const clientId = '423e4567-e89b-42d3-a456-426614174099';
const machineId = '523e4567-e89b-42d3-a456-426614174099';

async function prepare() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  await seedSystemAuthorization(db);
  await createFirstAdmin(db, input);
  await db.query("INSERT INTO clients (id, client_code, name, status, created_at, updated_at) VALUES ($1, 'SYN-CLIENT', 'عميل اختباري', 'active', NOW(), NOW())", [clientId]);
  await db.query("INSERT INTO machines (id, client_id, code, status, created_at, updated_at) VALUES ($1, $2, 'M-01', 'active', NOW(), NOW())", [machineId, clientId]);
  const session = await createSession(db, { login: input.login, password: input.password, appCode: 'web', platform: 'web', installationId: input.installationId });
  const principal = await resolveBearerPrincipal(db, { headers: { authorization: 'Bearer ' + session.accessToken } });
  return { db, principal };
}

function operation(operationId, newCode, baseVersion = 1) {
  return {
    operationId, entityType: 'machine', entityId: machineId, baseVersion,
    schemaVersion: 1, occurredAt: '2026-12-14T08:00:00.000Z',
    wrapped: { command: 'directory.machine.code.change', data: { newCode, reason: 'Synthetic representative correction' } }
  };
}

test('admin approvals apply once, preserve stale requests, and update receipts, pull, and audit atomically', async () => {
  const { db, principal } = await prepare();
  try {
    const first = operation('623e4567-e89b-42d3-a456-426614174099', 'M-02');
    const second = operation('723e4567-e89b-42d3-a456-426614174099', 'M-03');
    const third = operation('823e4567-e89b-42d3-a456-426614174099', 'M-04', 2);
    for (const item of [first, second, third]) {
      await applyOperation(db, principal, item, item.wrapped, 'directory.manage', async () => ({
        status: 'pending_admin', requiredPermission: 'directory.manage', expectedVersion: 1
      }));
    }
    const page = await listAdminApprovals(db, principal);
    assert.equal(page.approvals.length, 3);
    assert.equal(page.approvals[0].command, 'directory.machine.code.change');
    assert.equal(page.approvals[0].reason, 'Synthetic representative correction');
    assert.equal(Object.hasOwn(page.approvals[0], 'payload'), false);

    const approved = await decideAdminApproval(db, principal, first.operationId, { decision: 'approved', reason: 'موافقة صناعية بعد المراجعة' });
    assert.deepEqual(approved, { status: 'resolved', decision: 'approved', entityVersion: 2 });
    assert.deepEqual((await db.query('SELECT code, version FROM machines WHERE id=$1', [machineId])).rows[0], { code: 'M-02', version: 2 });
    assert.equal((await decideAdminApproval(db, principal, first.operationId, { decision: 'approved', reason: 'إعادة الإرسال' })).duplicate, true);

    const stale = await decideAdminApproval(db, principal, second.operationId, { decision: 'approved', reason: 'نسخة لم تعد سارية' });
    assert.deepEqual(stale, { status: 'resolved', decision: 'stale', entityVersion: null });
    assert.equal((await db.query('SELECT state FROM approval_requests WHERE id=$1', [second.operationId])).rows[0].state, 'stale');
    const rejected = await decideAdminApproval(db, principal, third.operationId, { decision: 'rejected', reason: 'رفض صناعي بعد المراجعة' });
    assert.deepEqual(rejected, { status: 'resolved', decision: 'rejected', entityVersion: null });
    assert.deepEqual((await db.query('SELECT result_state, response FROM sync_receipts WHERE operation_id=$1', [first.operationId])).rows[0].result_state, 'applied');
    assert.equal((await db.query('SELECT response FROM sync_receipts WHERE operation_id=$1', [second.operationId])).rows[0].response.errorCode, 'APPROVAL_STALE');
    assert.equal((await db.query('SELECT result_state FROM sync_pull_events WHERE operation_id=$1', [second.operationId])).rows[0].result_state, 'rejected');
    assert.deepEqual((await db.query("SELECT action FROM audit_log WHERE entity_type='approval' ORDER BY action")).rows.map((row) => row.action), ['approval.approved', 'approval.rejected', 'approval.stale']);
  } finally {
    await db.close();
  }
});

test('approval review requires an online web admin with the database permission', async () => {
  const db = { async query() { throw new Error('database should not be queried'); } };
  await assert.rejects(() => listAdminApprovals(db, { role: 'rep', appCode: 'rep-android', permissionCodes: ['sync.pull'] }), (error) => error.code === 'FORBIDDEN');
  await assert.rejects(() => decideAdminApproval(db, { role: 'admin', appCode: 'web', permissionCodes: [] }, machineId, {}), (error) => error.code === 'FORBIDDEN');
});
