import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { applyOperation } from '../../src/sync/operation-engine.mjs';
import { pullOperationOutcomes } from '../../src/sync/change-feed-service.mjs';
import { createOperationDispatcher } from '../../src/sync/operation-dispatcher.mjs';
import { DomainError, toApiError } from '../../src/core/api-errors.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaPaths = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
].map((name) => resolve(root, 'db/design', name));

const ids = Object.freeze({
  department: '10000000-0000-4000-8000-000000000001',
  employee: '10000000-0000-4000-8000-000000000002',
  user: '10000000-0000-4000-8000-000000000003',
  role: '10000000-0000-4000-8000-000000000004',
  permission: '10000000-0000-4000-8000-000000000005',
  extraPermission: '10000000-0000-4000-8000-000000000000',
  device: '10000000-0000-4000-8000-000000000006',
  session: '10000000-0000-4000-8000-000000000007',
  client: '10000000-0000-4000-8000-000000000008',
  machine: '10000000-0000-4000-8000-000000000009'
});

const principal = Object.freeze({
  userId: ids.user,
  employeeId: ids.employee,
  deviceId: ids.device,
  sessionId: ids.session,
  appCode: 'rep-android',
  role: 'rep',
  permissionCodes: ['machine.audit', 'machine.update'],
  online: false
});

function envelope(operationId, overrides = {}) {
  return {
    operationId,
    entityType: 'machine',
    entityId: ids.machine,
    baseVersion: 1,
    schemaVersion: 1,
    occurredAt: '2026-12-13T10:00:00.000Z',
    ...overrides
  };
}

function syntheticUuid(sequence) {
  return `11000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
}

async function seed(db) {
  for (const path of schemaPaths) await db.exec(await readFile(path, 'utf8'));
  await db.exec(`
    INSERT INTO departments (id, code, name, created_at, updated_at)
      VALUES ('${ids.department}', 'TEST', 'Synthetic', NOW(), NOW());
    INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at)
      VALUES ('${ids.employee}', '${ids.department}', 'SYN-1', 'Synthetic Operator', 'active', NOW(), NOW());
    INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at)
      VALUES ('${ids.user}', '${ids.employee}', 'synthetic-rep', 'synthetic-rep', 'test-hash', 'active', NOW(), NOW());
    INSERT INTO roles (id, code, name) VALUES ('${ids.role}', 'rep', 'مندوب');
    INSERT INTO permissions (id, code, scope, action) VALUES
      ('${ids.extraPermission}', 'machine.audit', 'machine', 'audit'),
      ('${ids.permission}', 'machine.update', 'machine', 'update');
    INSERT INTO role_permissions (role_id, permission_id) VALUES
      ('${ids.role}', '${ids.extraPermission}'), ('${ids.role}', '${ids.permission}');
    INSERT INTO user_roles (user_id, role_id, app_code, valid_from)
      VALUES ('${ids.user}', '${ids.role}', 'rep-android', NOW() - INTERVAL '1 minute');
    INSERT INTO app_access (user_id, app_code, enabled, changed_at)
      VALUES ('${ids.user}', 'rep-android', TRUE, NOW());
    INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_at, created_at)
      VALUES ('${ids.device}', '${ids.user}', 'rep-android', 'test', 'synthetic-install', 'approved', NOW(), NOW());
    INSERT INTO sessions (id, user_id, device_id, token_hash, issued_at, expires_at)
      VALUES ('${ids.session}', '${ids.user}', '${ids.device}', '${'a'.repeat(64)}', NOW() - INTERVAL '1 minute', NOW() + INTERVAL '1 day');
    INSERT INTO clients (id, client_code, name, status, created_at, updated_at)
      VALUES ('${ids.client}', 'SYN-CLIENT', 'Synthetic Client', 'active', NOW(), NOW());
    INSERT INTO machines (id, client_id, code, maintenance_note, status, created_at, updated_at)
      VALUES ('${ids.machine}', '${ids.client}', 'SYN-MACHINE', 'initial note', 'active', NOW(), NOW());
  `);
}

test('sync operation engine authenticates, applies once, and records safe outcomes in ephemeral PostgreSQL', async (t) => {
  const db = new PGlite();
  try {
    await seed(db);

    await t.test('applies a mutation once and replays the stored receipt', async () => {
      const operation = envelope('20000000-0000-4000-8000-000000000001');
      const payload = { maintenanceNote: 'synthetic update', status: 'active' };
      let handlerCalls = 0;
      const handler = async (tx, actor) => {
        handlerCalls += 1;
        assert.equal(actor.employeeId, ids.employee);
        const result = await tx.query(
          'UPDATE machines SET maintenance_note=$1, version=version+1 WHERE id=$2 AND version=$3 RETURNING version',
          [payload.maintenanceNote, ids.machine, operation.baseVersion]
        );
        assert.equal(result.rows.length, 1);
        return { status: 'applied', entityVersion: result.rows[0].version };
      };
      const first = await applyOperation(db, principal, operation, payload, 'machine.update', handler);
      const replay = await applyOperation(db, principal, operation, payload, 'machine.update', handler);
      assert.equal(first.status, 'applied');
      assert.equal(first.entityVersion, 2);
      assert.equal(replay.duplicate, true);
      assert.equal(handlerCalls, 1);
      assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM sync_pull_events WHERE operation_id=$1', [operation.operationId])).rows[0].count, 1);
      await db.query("UPDATE sync_receipts SET result_state='rejected' WHERE operation_id=$1", [operation.operationId]);
      await assert.rejects(
        applyOperation(db, principal, operation, payload, 'machine.update', handler),
        (error) => error instanceof DomainError && error.code === 'OPERATION_RECEIPT_MISSING' && error.status === 503
      );
      await db.query("UPDATE sync_receipts SET result_state='applied' WHERE operation_id=$1", [operation.operationId]);
      const machine = await db.query('SELECT maintenance_note, version FROM machines WHERE id=$1', [ids.machine]);
      assert.deepEqual(machine.rows[0], { maintenance_note: 'synthetic update', version: 2 });
    });

    await t.test('rejects a changed payload under a previously used operation id', async () => {
      const operation = envelope('20000000-0000-4000-8000-000000000001');
      await assert.rejects(
        applyOperation(db, principal, operation, { maintenanceNote: 'different' }, 'machine.update', async () => ({ status: 'applied', entityVersion: 3 })),
        (error) => error instanceof DomainError && error.code === 'OPERATION_ID_REUSED' && error.status === 409
      );
    });

    await t.test('rolls back partial domain writes for an accepted business rejection', async () => {
      const operation = envelope('20000000-0000-4000-8000-000000000002');
      const response = await applyOperation(db, principal, operation, { action: 'close' }, 'machine.update', async (tx) => {
        await tx.query('UPDATE machines SET maintenance_note=$1 WHERE id=$2', ['must rollback', ids.machine]);
        throw new DomainError('MACHINE_LOCKED', 409, 'الماكينة مقفولة.');
      });
      assert.deepEqual(response, {
        operationId: operation.operationId,
        entityType: 'machine',
        entityId: ids.machine,
        status: 'rejected',
        errorCode: 'MACHINE_LOCKED'
      });
      const machine = await db.query('SELECT maintenance_note FROM machines WHERE id=$1', [ids.machine]);
      assert.equal(machine.rows[0].maintenance_note, 'synthetic update');
    });

    await t.test('stores conflicts without returning entity values to the client', async () => {
      const operation = envelope('20000000-0000-4000-8000-000000000003', { baseVersion: 4 });
      const response = await applyOperation(db, principal, operation, { proposed: 'new value' }, 'machine.update', async () => ({
        status: 'conflict',
        currentVersion: 2,
        currentValue: { maintenanceNote: 'private current value' },
        proposedValue: { maintenanceNote: 'private proposed value' }
      }));
      assert.equal(response.status, 'conflict');
      assert.equal(response.conflictId, operation.operationId);
      assert.equal('currentValue' in response, false);
      assert.equal('proposedValue' in response, false);
      const saved = await db.query('SELECT current_value, proposed_value FROM conflicts WHERE operation_id=$1', [operation.operationId]);
      assert.deepEqual(saved.rows[0].current_value, { maintenanceNote: 'private current value' });
    });

    await t.test('records an explicit pending admin approval', async () => {
      const operation = envelope('20000000-0000-4000-8000-000000000004');
      const response = await applyOperation(db, principal, operation, { action: 'decommission' }, 'machine.update', async () => ({
        status: 'pending_admin',
        requiredPermission: 'machine.decommission.approve',
        expectedVersion: 2
      }));
      assert.equal(response.status, 'pending_admin');
      const approval = await db.query('SELECT required_permission, expected_version, state FROM approval_requests WHERE operation_id=$1', [operation.operationId]);
      assert.deepEqual(approval.rows[0], {
        required_permission: 'machine.decommission.approve',
        expected_version: 2,
        state: 'pending'
      });
    });

    await t.test('accepts concurrent work from ten separately authenticated representatives', async () => {
      const actors = [];
      const operationIds = [];
      for (let index = 0; index < 10; index += 1) {
        const ordinal = String(index + 1).padStart(2, '0');
        const employeeId = syntheticUuid(100 + index);
        const userId = syntheticUuid(200 + index);
        const deviceId = syntheticUuid(300 + index);
        const sessionId = syntheticUuid(400 + index);
        const machineId = syntheticUuid(500 + index);
        const operationId = syntheticUuid(600 + index);
        operationIds.push(operationId);
        await db.query(`
          INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at)
          VALUES ($1, $2, $3, $4, 'active', NOW(), NOW())
        `, [employeeId, ids.department, `CONC-${ordinal}`, `Synthetic rep ${ordinal}`]);
        await db.query(`
          INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at)
          VALUES ($1, $2, $3, $3, 'synthetic-hash', 'active', NOW(), NOW())
        `, [userId, employeeId, `synthetic.concurrent.rep.${ordinal}`]);
        await db.query(`
          INSERT INTO user_roles (user_id, role_id, app_code, valid_from)
          VALUES ($1, $2, 'rep-android', NOW() - INTERVAL '1 minute')
        `, [userId, ids.role]);
        await db.query(`
          INSERT INTO app_access (user_id, app_code, enabled, changed_at)
          VALUES ($1, 'rep-android', TRUE, NOW())
        `, [userId]);
        await db.query(`
          INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_at, created_at)
          VALUES ($1, $2, 'rep-android', 'test', $3, 'approved', NOW(), NOW())
        `, [deviceId, userId, `synthetic-concurrent-${ordinal}`]);
        await db.query(`
          INSERT INTO sessions (id, user_id, device_id, token_hash, issued_at, expires_at)
          VALUES ($1, $2, $3, $4, NOW(), NOW() + INTERVAL '1 day')
        `, [sessionId, userId, deviceId, String(index + 1).padStart(64, 'a')]);
        await db.query(`
          INSERT INTO machines (id, client_id, code, maintenance_note, status, created_at, updated_at)
          VALUES ($1, $2, $3, '', 'active', NOW(), NOW())
        `, [machineId, ids.client, `CONC-MACHINE-${ordinal}`]);
        actors.push({
          machineId,
          principal: Object.freeze({
            userId, employeeId, deviceId, sessionId,
            appCode: 'rep-android', role: 'rep',
            permissionCodes: ['machine.update', 'sync.pull'], online: false
          })
        });
      }

      const results = await Promise.all(actors.map(({ machineId, principal: actor }, index) => {
        const operation = envelope(operationIds[index], { entityId: machineId });
        const payload = { maintenanceNote: `concurrent synthetic rep ${index + 1}` };
        return applyOperation(db, actor, operation, payload, 'machine.update', async (tx, context) => {
          const updated = await tx.query(`
            UPDATE machines SET maintenance_note=$1, version=version+1
            WHERE id=$2 AND version=$3 RETURNING version
          `, [payload.maintenanceNote, context.entityId, context.baseVersion]);
          assert.equal(updated.rows.length, 1);
          return { status: 'applied', entityVersion: updated.rows[0].version };
        });
      }));

      assert.equal(results.length, 10);
      assert.ok(results.every((result) => result.status === 'applied' && result.entityVersion === 2));
      const actorPulls = await Promise.all(actors.map(({ principal: actor }, index) =>
        pullOperationOutcomes(db, actor, { cursor: '0', limit: 10 }).then((page) => ({ page, operationId: operationIds[index] }))));
      assert.ok(actorPulls.every(({ page, operationId }) => page.changes.length === 1
        && page.changes[0].operationId === operationId
        && page.changes[0].resultState === 'applied'
        && page.hasMore === false));

      const contendedMachineId = syntheticUuid(700);
      const contendedOperationIds = [syntheticUuid(701), syntheticUuid(702)];
      await db.query(`
        INSERT INTO machines (id, client_id, code, maintenance_note, status, created_at, updated_at)
        VALUES ($1, $2, 'CONC-MACHINE-SHARED', '', 'active', NOW(), NOW())
      `, [contendedMachineId, ids.client]);
      const contendedResults = await Promise.all(actors.slice(0, 2).map(({ principal: actor }, index) => {
        const operation = envelope(contendedOperationIds[index], { entityId: contendedMachineId, baseVersion: 1 });
        const payload = { maintenanceNote: `contending synthetic rep ${index + 1}` };
        return applyOperation(db, actor, operation, payload, 'machine.update', async (tx, context) => {
          const current = await tx.query('SELECT version, maintenance_note FROM machines WHERE id=$1 FOR UPDATE', [context.entityId]);
          if (current.rows[0]?.version !== context.baseVersion) {
            return {
              status: 'conflict',
              currentVersion: current.rows[0]?.version ?? 0,
              currentValue: { version: current.rows[0]?.version ?? 0 },
              proposedValue: { baseVersion: context.baseVersion, maintenanceNote: payload.maintenanceNote }
            };
          }
          const updated = await tx.query(
            'UPDATE machines SET maintenance_note=$1, version=version+1 WHERE id=$2 AND version=$3 RETURNING version',
            [payload.maintenanceNote, context.entityId, context.baseVersion]
          );
          assert.equal(updated.rows.length, 1);
          return { status: 'applied', entityVersion: updated.rows[0].version };
        });
      }));
      assert.deepEqual(contendedResults.map((result) => result.status).sort(), ['applied', 'conflict']);
      assert.equal(contendedResults.filter((result) => result.entityVersion === 2).length, 1);
      const sharedMachine = await db.query('SELECT version FROM machines WHERE id=$1', [contendedMachineId]);
      const contendedReceipts = await db.query(`
        SELECT result_state FROM sync_receipts WHERE operation_id IN ($1, $2) ORDER BY result_state
      `, contendedOperationIds);
      assert.equal(sharedMachine.rows[0].version, 2);
      assert.deepEqual(contendedReceipts.rows.map((row) => row.result_state), ['applied', 'conflict']);
      const placeholders = operationIds.map((_, index) => `$${index + 1}`).join(', ');
      const [receiptCount, eventCount, actorCount, updatedMachines] = await Promise.all([
        db.query(`SELECT COUNT(*)::int AS count FROM sync_receipts WHERE operation_id IN (${placeholders})`, operationIds),
        db.query(`SELECT COUNT(*)::int AS count FROM sync_pull_events WHERE operation_id IN (${placeholders})`, operationIds),
        db.query(`SELECT COUNT(DISTINCT actor_id)::int AS count FROM sync_operations WHERE operation_id IN (${placeholders})`, operationIds),
        db.query(`SELECT COUNT(*)::int AS count FROM machines WHERE code LIKE 'CONC-MACHINE-%' AND code <> 'CONC-MACHINE-SHARED' AND version=2`, [])
      ]);
      assert.equal(receiptCount.rows[0].count, 10);
      assert.equal(eventCount.rows[0].count, 10);
      assert.equal(actorCount.rows[0].count, 10);
      assert.equal(updatedMachines.rows[0].count, 10);
    });

    await t.test('rejects authority fields and non-JSON values before creating an operation', async () => {
      const authorityOperation = envelope('20000000-0000-4000-8000-000000000005');
      await assert.rejects(
        applyOperation(db, principal, authorityOperation, { nested: { Role: 'admin' } }, 'machine.update', async () => ({ status: 'applied', entityVersion: 1 })),
        (error) => error instanceof DomainError && error.code === 'CLIENT_AUTHORITY_FIELD'
      );
      const invalidOperation = envelope('20000000-0000-4000-8000-000000000006');
      await assert.rejects(
        applyOperation(db, principal, invalidOperation, { amount: Number.NaN }, 'machine.update', async () => ({ status: 'applied', entityVersion: 1 })),
        (error) => error instanceof DomainError && error.code === 'INVALID_OPERATION_PAYLOAD'
      );
      const cyclic = {};
      cyclic.self = cyclic;
      const cyclicOperation = envelope('20000000-0000-4000-8000-000000000010');
      await assert.rejects(
        applyOperation(db, principal, cyclicOperation, cyclic, 'machine.update', async () => ({ status: 'applied', entityVersion: 1 })),
        (error) => error instanceof DomainError && error.code === 'INVALID_OPERATION_PAYLOAD'
      );
      const sparseOperation = envelope('20000000-0000-4000-8000-000000000011');
      await assert.rejects(
        applyOperation(db, principal, sparseOperation, { items: Array(1) }, 'machine.update', async () => ({ status: 'applied', entityVersion: 1 })),
        (error) => error instanceof DomainError && error.code === 'INVALID_OPERATION_PAYLOAD'
      );
      const count = await db.query("SELECT COUNT(*)::int AS count FROM sync_operations WHERE operation_id IN ($1, $2, $3, $4)", [
        authorityOperation.operationId,
        invalidOperation.operationId,
        cyclicOperation.operationId,
        sparseOperation.operationId
      ]);
      assert.equal(count.rows[0].count, 0);
    });

    await t.test('rechecks server permissions, session, and device state against the database', async () => {
      const forbiddenPrincipal = { ...principal, permissionCodes: [...principal.permissionCodes, 'machine.delete'] };
      const forbiddenOperation = envelope('20000000-0000-4000-8000-000000000007');
      await assert.rejects(
        applyOperation(db, forbiddenPrincipal, forbiddenOperation, { action: 'delete' }, 'machine.delete', async () => ({ status: 'applied', entityVersion: 1 })),
        (error) => error instanceof DomainError && error.status === 403
      );

      const employeeOperation = envelope('20000000-0000-4000-8000-000000000013');
      await db.query("UPDATE employees SET status='inactive' WHERE id=$1", [ids.employee]);
      await assert.rejects(
        applyOperation(db, principal, employeeOperation, { action: 'update' }, 'machine.update', async () => ({ status: 'applied', entityVersion: 1 })),
        (error) => error instanceof DomainError && error.status === 401
      );
      await db.query("UPDATE employees SET status='active' WHERE id=$1", [ids.employee]);

      const sessionOperation = envelope('20000000-0000-4000-8000-000000000008');
      await db.query('UPDATE sessions SET revoked_at=NOW() WHERE id=$1', [ids.session]);
      await assert.rejects(
        applyOperation(db, principal, sessionOperation, { action: 'update' }, 'machine.update', async () => ({ status: 'applied', entityVersion: 1 })),
        (error) => error instanceof DomainError && error.status === 401
      );
      await db.query('UPDATE sessions SET revoked_at=NULL WHERE id=$1', [ids.session]);

      const deviceOperation = envelope('20000000-0000-4000-8000-000000000009');
      await db.query('UPDATE devices SET status=$2 WHERE id=$1', [ids.device, 'blocked']);
      await assert.rejects(
        applyOperation(db, principal, deviceOperation, { action: 'update' }, 'machine.update', async () => ({ status: 'applied', entityVersion: 1 })),
        (error) => error instanceof DomainError && error.status === 403
      );
      await db.query("UPDATE devices SET status='approved' WHERE id=$1", [ids.device]);
    });

    await t.test('dispatches only server-registered commands and binds the command into idempotency', async () => {
      let alternateHandlerCalled = false;
      const dispatch = createOperationDispatcher(db, {
        'machine.note.update': {
          requiredPermission: 'machine.update',
          handle: async (tx, actor, data) => {
            if (typeof data.maintenanceNote !== 'string' || data.maintenanceNote.length > 4000) {
              throw new DomainError('INVALID_NOTE', 400, 'الملاحظة غير صالحة.');
            }
            const current = await tx.query('SELECT version FROM machines WHERE id=$1', [actor.entityId]);
            if (current.rows[0]?.version !== actor.baseVersion) {
              return {
                status: 'conflict',
                currentVersion: current.rows[0]?.version ?? 0,
                currentValue: { version: current.rows[0]?.version ?? 0 },
                proposedValue: { version: actor.baseVersion, status: 'note_update' }
              };
            }
            const updated = await tx.query(
              'UPDATE machines SET maintenance_note=$1, version=version+1 WHERE id=$2 RETURNING version',
              [data.maintenanceNote, actor.entityId]
            );
            return { status: 'applied', entityVersion: updated.rows[0].version };
          }
        },
        'machine.note.clear': {
          requiredPermission: 'machine.update',
          handle: async () => {
            alternateHandlerCalled = true;
            return { status: 'applied', entityVersion: 4 };
          }
        }
      });
      const operation = envelope('20000000-0000-4000-8000-000000000012', { baseVersion: 2 });
      const request = [{ command: 'machine.note.update', envelope: operation, payload: { maintenanceNote: 'dispatcher synthetic note' } }];
      const first = await dispatch(principal, request);
      const duplicate = await dispatch(principal, request);
      assert.equal(first.results[0].response.status, 'applied');
      assert.equal(duplicate.results[0].response.duplicate, true);

      const changedCommand = await dispatch(principal, [{ ...request[0], command: 'machine.note.clear' }]);
      assert.equal(changedCommand.results[0].error.code, 'OPERATION_ID_REUSED');
      assert.equal(alternateHandlerCalled, false);

      const unsupported = await dispatch(principal, [{ command: 'machine.admin_override', envelope: operation, payload: {} }]);
      assert.equal(unsupported.results[0].error.code, 'UNSUPPORTED_OPERATION');
      assert.equal(unsupported.results[0].status, 422);
    });

    await t.test('sanitizes unexpected errors and allow-lists public details', async () => {
      const raw = new Error('secret database host and token');
      const safe = toApiError(raw, 'request-synthetic');
      assert.equal(safe.status, 500);
      assert.equal(JSON.stringify(safe).includes('secret database'), false);
      const known = toApiError(new DomainError('VERSION_CONFLICT', 409, 'الإصدار اتغير.', {
        currentVersion: 2,
        password: 'secret',
        payload: { token: 'secret' }
      }), 'request-synthetic');
      assert.deepEqual(known.body.error.details, { currentVersion: 2 });
      assert.equal(JSON.stringify(known).includes('secret'), false);
    });
  } finally {
    await db.close();
  }
});
