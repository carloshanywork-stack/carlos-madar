import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { listMaintenanceDirectory } from '../../src/maintenance/directory-query-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const principal = { role: 'admin', appCode: 'web', online: false, permissionCodes: ['directory.manage'] };

test('maintenance directory read supports scoped filters, allowlisted fields, and stable keyset pages', async () => {
  const db = new PGlite();
  try {
    for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
    const ids = Object.fromEntries(['clientA', 'clientB', 'areaA', 'areaB', 'siteA', 'siteB', 'machineA', 'machineB'].map((name) => [name, randomUUID()]));
    await db.query(`
      INSERT INTO clients (id, client_code, name, status, created_at, updated_at) VALUES
        ($1, 'READ-A', 'Reader client A', 'active', NOW(), NOW()),
        ($2, 'READ-B', 'Reader client B', 'active', NOW(), NOW())
    `, [ids.clientA, ids.clientB]);
    await db.query(`
      INSERT INTO areas (id, client_id, name, normalized_name, status, created_at, updated_at) VALUES
        ($1, $3, 'North', 'north', 'active', NOW(), NOW()),
        ($2, $4, 'North', 'north', 'active', NOW(), NOW())
    `, [ids.areaA, ids.areaB, ids.clientA, ids.clientB]);
    await db.query(`
      INSERT INTO sites (id, area_id, name, created_at, updated_at) VALUES
        ($1, $3, 'Main Site', NOW(), NOW()),
        ($2, $4, 'Main Site', NOW(), NOW())
    `, [ids.siteA, ids.siteB, ids.areaA, ids.areaB]);
    await db.query(`
      INSERT INTO machines (id, client_id, site_id, code, name_ar, maintenance_note, status, created_at, updated_at) VALUES
        ($1, $3, $4, 'ATM-READ-1', 'ماكينة القراءة', 'private internal text', 'active', NOW(), NOW()),
        ($2, $5, $6, 'ATM-READ-2', 'ماكينة تانية', 'other internal text', 'active', NOW(), NOW())
    `, [ids.machineA, ids.machineB, ids.clientA, ids.siteA, ids.clientB, ids.siteB]);

    const firstClientPage = await listMaintenanceDirectory(db, principal, { entity: 'clients', limit: 1 });
    assert.equal(firstClientPage.items.length, 1);
    assert.equal(firstClientPage.hasMore, true);
    assert.ok(firstClientPage.nextCursor);
    assert.equal(Object.hasOwn(firstClientPage.items[0], 'phone'), false);
    const secondClientPage = await listMaintenanceDirectory(db, principal, {
      entity: 'clients', limit: 1, cursor: firstClientPage.nextCursor
    });
    assert.equal(secondClientPage.items.length, 1);
    assert.notEqual(secondClientPage.items[0].id, firstClientPage.items[0].id);

    const areas = await listMaintenanceDirectory(db, principal, { entity: 'areas', clientId: ids.clientA });
    assert.deepEqual(areas.items.map((item) => item.id), [ids.areaA]);
    const sites = await listMaintenanceDirectory(db, principal, { entity: 'sites', areaId: ids.areaB });
    assert.deepEqual(sites.items.map((item) => item.id), [ids.siteB]);
    const machines = await listMaintenanceDirectory(db, principal, {
      entity: 'machines', clientId: ids.clientA, areaId: ids.areaA, search: 'READ-1'
    });
    assert.deepEqual(machines.items.map((item) => item.id), [ids.machineA]);
    assert.equal(Object.hasOwn(machines.items[0], 'maintenance_note'), false);

    await assert.rejects(() => listMaintenanceDirectory(db, { ...principal, role: 'rep' }, { entity: 'clients' }), (error) => error.code === 'FORBIDDEN');
    await assert.rejects(() => listMaintenanceDirectory(db, { ...principal, permissionCodes: [] }, { entity: 'clients' }), (error) => error.code === 'FORBIDDEN');
    await assert.rejects(() => listMaintenanceDirectory(db, principal, { entity: 'clients', extra: 'x' }), (error) => error.code === 'INVALID_DIRECTORY_FILTER');
    await assert.rejects(() => listMaintenanceDirectory(db, principal, { entity: 'clients', limit: 101 }), (error) => error.code === 'INVALID_DIRECTORY_FILTER');
  } finally {
    await db.close();
  }
});
