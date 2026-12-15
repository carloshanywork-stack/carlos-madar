import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { listAssignedMaintenanceWork } from '../../src/maintenance/assigned-work-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const id = (value) => `50000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const principal = {
  userId: id(3),
  role: 'rep',
  appCode: 'rep-android',
  permissionCodes: ['maintenance.work.read']
};

async function seed(db) {
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  await db.query("INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1, 'FIELD', 'Synthetic field work', NOW(), NOW())", [id(1)]);
  await db.query(`
    INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at) VALUES
      ($1, $3, 'REP-A', 'Synthetic rep A', 'active', NOW(), NOW()),
      ($2, $3, 'REP-B', 'Synthetic rep B', 'active', NOW(), NOW())
  `, [id(2), id(4), id(1)]);
  await db.query(`
    INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at) VALUES
      ($1, $3, 'rep.a', 'rep.a', 'synthetic-only', 'active', NOW(), NOW()),
      ($2, $4, 'rep.b', 'rep.b', 'synthetic-only', 'active', NOW(), NOW())
  `, [id(3), id(5), id(2), id(4)]);
  await db.query(`
    INSERT INTO clients (id, client_code, name, contact_name, phone, email, notes, status, created_at, updated_at) VALUES
      ($1, 'SYNTH-C', 'Synthetic client', 'PRIVATE-CONTACT-TRAP', 'PRIVATE-PHONE-TRAP',
       'private-email-trap@example.invalid', 'PRIVATE-NOTES-TRAP', 'active', NOW(), NOW()),
      ($2, 'SYNTH-X', 'FOREIGN-CLIENT-NAME-TRAP', 'FOREIGN-CONTACT-TRAP', 'FOREIGN-PHONE-TRAP',
       'foreign-email-trap@example.invalid', 'FOREIGN-NOTES-TRAP', 'active', NOW(), NOW())
  `, [id(6), id(24)]);
  await db.query("INSERT INTO areas (id, client_id, name, normalized_name, status, created_at, updated_at) VALUES ($1, $2, 'Synthetic area', 'synthetic area', 'active', NOW(), NOW())", [id(7), id(6)]);
  await db.query("INSERT INTO areas (id, client_id, name, normalized_name, status, created_at, updated_at) VALUES ($1, $2, 'FOREIGN-AREA-NAME-TRAP', 'foreign area trap', 'active', NOW(), NOW())", [id(25), id(24)]);
  await db.query("INSERT INTO sites (id, area_id, name, latitude, longitude, address, created_at, updated_at) VALUES ($1, $2, 'Synthetic site', 30.044400, 31.235700, 'Synthetic site address', NOW(), NOW())", [id(8), id(7)]);
  await db.query("INSERT INTO sites (id, area_id, name, address, created_at, updated_at) VALUES ($1, $2, 'FOREIGN-SITE-NAME-TRAP', 'FOREIGN-SITE-ADDRESS-TRAP', NOW(), NOW())", [id(26), id(25)]);
  await db.query(`
    INSERT INTO machines (id, client_id, site_id, code, name_ar, name_en, status, latitude, longitude, created_at, updated_at) VALUES
      ($1, $4, $5, 'ATM-001', 'ماكينة تجريبية ١', 'Synthetic ATM 1', 'active', 30.044500, 31.235800, NOW(), NOW()),
      ($2, $4, $5, 'ATM-002', 'ماكينة تجريبية ٢', 'Synthetic ATM 2', 'active', NULL, NULL, NOW(), NOW()),
      ($3, $4, $5, 'ATM-003', 'ماكينة تجريبية ٣', 'Synthetic ATM 3', 'active', NULL, NULL, NOW(), NOW()),
      ($6, $4, $7, 'ATM-004', 'ماكينة تجريبية ٤', 'Synthetic ATM 4', 'active', NULL, NULL, NOW(), NOW())
  `, [id(9), id(10), id(11), id(6), id(8), id(27), id(26)]);
  await db.query("INSERT INTO maintenance_cycles (id, client_id, month, status, created_at) VALUES ($1, $2, '2026-12', 'in_progress', NOW())", [id(12), id(6)]);
  await db.query(`
    INSERT INTO maintenance_orders (id, cycle_id, status, opened_at, created_at) VALUES
      ($1, $6, 'assigned', NOW(), NOW()), ($2, $6, 'in_progress', NOW(), NOW()),
      ($3, $6, 'assigned', NOW(), NOW()), ($4, $6, 'assigned', NOW(), NOW()),
      ($5, $6, 'assigned', NOW(), NOW())
  `, [id(13), id(14), id(15), id(28), id(31), id(12)]);
  await db.query(`
    INSERT INTO order_areas (order_id, area_id, display_position) VALUES
      ($1, $6, 0), ($2, $6, 0), ($3, $6, 0), ($4, $6, 0), ($5, $7, 0)
  `, [id(13), id(14), id(15), id(28), id(31), id(7), id(25)]);
  await db.query(`
    INSERT INTO order_assignments (id, order_id, employee_id, assigned_at, status, reason) VALUES
      ($1, $6, $11, NOW(), 'accepted', 'PRIVATE-ASSIGNMENT-TRAP'),
      ($2, $7, $11, NOW(), 'assigned', 'PRIVATE-ASSIGNMENT-TRAP'),
      ($3, $8, $12, NOW(), 'assigned', 'PRIVATE-OTHER-REP-TRAP'),
      ($4, $9, $11, NOW(), 'assigned', 'FOREIGN-ASSIGNMENT-TRAP'),
      ($5, $10, $11, NOW(), 'assigned', 'FOREIGN-AREA-ASSIGNMENT-TRAP')
  `, [id(16), id(17), id(18), id(29), id(32), id(13), id(14), id(15), id(28), id(31), id(2), id(4)]);
  await db.query(`
    INSERT INTO maintenance_cards (id, order_id, machine_id, status, created_at, updated_at) VALUES
      ($1, $6, $11, 'in_progress', NOW(), NOW()),
      ($2, $7, $12, 'visited', NOW(), NOW()),
      ($3, $8, $13, 'assigned', NOW(), NOW()),
      ($4, $9, $14, 'assigned', NOW(), NOW()),
      ($5, $10, $14, 'assigned', NOW(), NOW())
  `, [id(19), id(20), id(21), id(30), id(33), id(13), id(14), id(15), id(28), id(31), id(9), id(10), id(11), id(27)]);
  await db.query(`
    INSERT INTO visits (id, card_id, rep_employee_id, started_at, outcome, source_operation_id, created_at)
    VALUES ($1, $2, $3, NOW() - INTERVAL '3 minutes', 'in_progress', $4, NOW())
  `, [id(22), id(19), id(2), id(23)]);
}

test('assigned maintenance work is paged, actor-scoped, and limited to an explicit safe projection', async () => {
  const db = new PGlite();
  try {
    await seed(db);
    const first = await listAssignedMaintenanceWork(db, principal, { limit: 1 });
    assert.equal(first.hasMore, true);
    assert.equal(first.nextCursor, id(19));
    assert.equal(first.items.length, 1);
    assert.deepEqual(first.items[0], {
      cardId: id(19),
      cardVersion: 1,
      cardStatus: 'in_progress',
      permitRequired: false,
      orderId: id(13),
      orderVersion: 1,
      orderStatus: 'assigned',
      cycleId: id(12),
      month: '2026-12',
      client: { id: id(6), code: 'SYNTH-C', name: 'Synthetic client' },
      area: { id: id(7), name: 'Synthetic area' },
      site: {
        id: id(8), name: 'Synthetic site', address: 'Synthetic site address', latitude: 30.0444, longitude: 31.2357
      },
      machine: {
        id: id(9), code: 'ATM-001', nameAr: 'ماكينة تجريبية ١', nameEn: 'Synthetic ATM 1',
        status: 'active', version: 1, latitude: 30.0445, longitude: 31.2358
      },
      activeVisit: { id: id(22), startedAt: first.items[0].activeVisit.startedAt }
    });
    assert.ok(Number.isFinite(Date.parse(first.items[0].activeVisit.startedAt)));
    assert.doesNotMatch(JSON.stringify(first), /PRIVATE-CONTACT-TRAP|PRIVATE-PHONE-TRAP|private-email-trap|PRIVATE-NOTES-TRAP|PRIVATE-ASSIGNMENT-TRAP|PRIVATE-OTHER-REP-TRAP/);

    const second = await listAssignedMaintenanceWork(db, principal, { cursor: first.nextCursor, limit: 5 });
    assert.equal(second.hasMore, false);
    assert.equal(second.nextCursor, null);
    assert.deepEqual(second.items.map((item) => item.cardId), [id(20), id(30)]);
    assert.equal(second.items[0].activeVisit, null);
    assert.equal(second.items.some((item) => item.cardId === id(21)), false);
    assert.equal(second.items[1].site, null);
    assert.doesNotMatch(JSON.stringify(second), /FOREIGN-CLIENT-NAME-TRAP|FOREIGN-AREA-NAME-TRAP|FOREIGN-SITE-NAME-TRAP|FOREIGN-SITE-ADDRESS-TRAP|FOREIGN-ASSIGNMENT-TRAP|FOREIGN-AREA-ASSIGNMENT-TRAP/);
    assert.equal(second.items.some((item) => item.cardId === id(33)), false);
  } finally {
    await db.close();
  }
});

test('assigned maintenance work rejects wrong role, app, permission, and malformed filters before querying', async () => {
  const calls = [];
  const db = { async query(sql, params) { calls.push({ sql, params }); return { rows: [] }; } };
  await assert.rejects(() => listAssignedMaintenanceWork(db, { ...principal, role: 'admin' }), (error) => error.code === 'FORBIDDEN');
  await assert.rejects(() => listAssignedMaintenanceWork(db, { ...principal, appCode: 'windows' }), (error) => error.code === 'FORBIDDEN');
  await assert.rejects(() => listAssignedMaintenanceWork(db, { ...principal, permissionCodes: [] }), (error) => error.code === 'FORBIDDEN');
  await assert.rejects(() => listAssignedMaintenanceWork(db, { ...principal, userId: 'not-a-uuid' }), (error) => error.code === 'UNAUTHENTICATED');
  await assert.rejects(() => listAssignedMaintenanceWork(db, principal, { cursor: 'bad' }), (error) => error.code === 'INVALID_ASSIGNED_WORK_FILTER');
  await assert.rejects(() => listAssignedMaintenanceWork(db, principal, { limit: 101 }), (error) => error.code === 'INVALID_ASSIGNED_WORK_FILTER');
  await assert.rejects(() => listAssignedMaintenanceWork(db, principal, { role: 'admin' }), (error) => error.code === 'INVALID_ASSIGNED_WORK_FILTER');
  assert.deepEqual(calls, []);
});
