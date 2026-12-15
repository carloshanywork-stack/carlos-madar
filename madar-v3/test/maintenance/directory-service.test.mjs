import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import {
  changeDirectoryMachineCode,
  changeDirectoryMachineSite,
  createDirectoryArea,
  createDirectoryClient,
  createDirectoryMachine,
  createDirectorySite
} from '../../src/maintenance/directory-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const userId = '30000000-0000-4000-8000-000000000001';

async function createTarget() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  await db.query(`
    INSERT INTO users (id, login, login_key, password_hash, status, created_at, updated_at)
    VALUES ($1, 'synthetic-directory-admin', 'synthetic-directory-admin', 'test-hash', 'active', NOW(), NOW())
  `, [userId]);
  return db;
}

function actor(entityId, baseVersion = null) {
  return {
    userId,
    role: 'admin',
    requiredPermission: 'directory.manage',
    operationId: randomUUID(),
    entityId,
    baseVersion
  };
}

test('maintenance directory separates same-named areas by client and records machine identity history', async () => {
  const db = await createTarget();
  const execute = (handler, operationActor, payload) => db.transaction((tx) => handler(tx, operationActor, payload));
  try {
    const clientAId = randomUUID();
    const clientBId = randomUUID();
    await assert.rejects(
      execute(createDirectoryClient, { ...actor(randomUUID()), role: 'rep' }, { clientCode: 'NO-ACCESS', name: 'مندوب غير مصرح' }),
      (error) => error.code === 'FORBIDDEN'
    );
    await execute(createDirectoryClient, actor(clientAId), { clientCode: 'cib-a', name: 'عميل تجريبي أ' });
    await execute(createDirectoryClient, actor(clientBId), { clientCode: 'cib-b', name: 'عميل تجريبي ب' });

    const areaAId = randomUUID();
    const areaBId = randomUUID();
    await execute(createDirectoryArea, actor(areaAId), { clientId: clientAId, name: '  North  Zone ' });
    await execute(createDirectoryArea, actor(areaBId), { clientId: clientBId, name: 'North Zone' });
    await assert.rejects(
      execute(createDirectoryArea, actor(randomUUID()), { clientId: clientAId, name: 'north zone' }),
      (error) => error.code === 'AREA_ALREADY_EXISTS'
    );

    const siteAId = randomUUID();
    const siteA2Id = randomUUID();
    const siteBId = randomUUID();
    await execute(createDirectorySite, actor(siteAId), { areaId: areaAId, name: 'Branch', latitude: 30.1, longitude: 31.2 });
    await execute(createDirectorySite, actor(siteA2Id), { areaId: areaAId, name: 'Second Branch' });
    await execute(createDirectorySite, actor(siteBId), { areaId: areaBId, name: 'Branch' });
    await assert.rejects(
      execute(createDirectorySite, actor(randomUUID()), { areaId: areaAId, name: 'branch' }),
      (error) => error.code === 'SITE_ALREADY_EXISTS'
    );

    const machineId = randomUUID();
    await execute(createDirectoryMachine, actor(machineId), {
      clientId: clientAId, siteId: siteAId, code: 'atm-100', nameAr: 'ماكينة 100', latitude: 30.1, longitude: 31.2
    });
    await assert.rejects(
      execute(createDirectoryMachine, actor(randomUUID()), { clientId: clientAId, siteId: siteBId, code: 'ATM-200' }),
      (error) => error.code === 'SITE_CLIENT_MISMATCH'
    );

    const codeChange = await execute(changeDirectoryMachineCode, actor(machineId, 1), { newCode: 'atm-101', reason: 'تصحيح كود تجريبي' });
    assert.equal(codeChange.entityVersion, 2);
    await assert.rejects(
      execute(changeDirectoryMachineCode, actor(machineId, 1), { newCode: 'ATM-102', reason: 'تغيير قديم' }),
      (error) => error.code === 'MACHINE_VERSION_CONFLICT'
    );
    const siteChange = await execute(changeDirectoryMachineSite, actor(machineId, 2), { siteId: siteA2Id, reason: 'نقل موقع تجريبي' });
    assert.equal(siteChange.entityVersion, 3);
    await assert.rejects(
      execute(changeDirectoryMachineSite, actor(machineId, 3), { siteId: siteBId, reason: 'موقع لعميل مختلف' }),
      (error) => error.code === 'SITE_CLIENT_MISMATCH'
    );

    const history = await db.query('SELECT field_name, old_value, new_value, reason FROM machine_history WHERE machine_id=$1 ORDER BY effective_at, id', [machineId]);
    assert.deepEqual(history.rows, [
      { field_name: 'code', old_value: 'ATM-100', new_value: 'ATM-101', reason: 'تصحيح كود تجريبي' },
      { field_name: 'site_id', old_value: siteAId, new_value: siteA2Id, reason: 'نقل موقع تجريبي' }
    ]);
    const finalMachine = await db.query('SELECT code, site_id, version FROM machines WHERE id=$1', [machineId]);
    assert.deepEqual(finalMachine.rows[0], { code: 'ATM-101', site_id: siteA2Id, version: 3 });

    await db.query('UPDATE areas SET deleted_at=NOW(), updated_at=NOW() WHERE id=$1', [areaAId]);
    const replacementAreaId = randomUUID();
    await execute(createDirectoryArea, actor(replacementAreaId), { clientId: clientAId, name: 'north zone' });
    await assert.rejects(
      execute(createDirectorySite, actor(randomUUID()), { areaId: areaAId, name: 'Site under deleted area' }),
      (error) => error.code === 'AREA_NOT_ACTIVE'
    );
  } finally {
    await db.close();
  }
});
