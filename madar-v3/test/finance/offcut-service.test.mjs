import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createManualOffcut, releaseOffcutReservation, reserveOffcut } from '../../src/finance/offcut-service.mjs';
import { confirmOffcutCut } from '../../src/workshop/offcut-cut-service.mjs';
import { getOffcutCandidates } from '../../src/finance/inventory-query-service.mjs';
import { getV3OperationRegistry } from '../../src/sync/v3-operation-dispatcher.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql', 'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql', 'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

function actor(userId, entityId = randomUUID(), operationId = randomUUID(), role = 'admin') {
  return { userId, entityId, operationId, role, requiredPermission: 'finance.manage' };
}

async function seedDatabase() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  const ids = {
    admin: randomUUID(), opsUser: randomUUID(), material: randomUUID(), warehouse: randomUUID(), invalidWarehouse: randomUUID(),
    department: randomUUID(), employee: randomUUID(), quotation: randomUUID(), quoteVersion: randomUUID(),
    quoteItem: randomUUID(), order: randomUUID(), operation: randomUUID()
  };
  await db.query("INSERT INTO users (id, login, login_key, password_hash, status, created_at, updated_at) VALUES ($1,'offcut.admin','offcut.admin','synthetic-only','active',NOW(),NOW())", [ids.admin]);
  await db.query("INSERT INTO materials (id, code, name, unit, status, created_at, updated_at) VALUES ($1,'SHEET-1','Synthetic sheet','piece','active',NOW(),NOW())", [ids.material]);
  await db.query("INSERT INTO warehouses (id, code, name, kind, active) VALUES ($1,'OFFCUTS','Offcuts','offcuts',TRUE),($2,'MAINT','Maintenance','maintenance_stock',TRUE)", [ids.warehouse, ids.invalidWarehouse]);
  await db.query("INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1,'WORKSHOP','Workshop',NOW(),NOW())", [ids.department]);
  await db.query("INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at) VALUES ($1,$2,'WORKER-1','Synthetic Worker','active',NOW(),NOW())", [ids.employee, ids.department]);
  await db.query("INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at) VALUES ($1,$2,'offcut.worker','offcut.worker','synthetic-only','active',NOW(),NOW())", [ids.opsUser, ids.employee]);
  await db.query("INSERT INTO quotations (id, display_number, status, created_at) VALUES ($1,'Q-TEST-1','approved',NOW())", [ids.quotation]);
  await db.query("INSERT INTO quote_versions (id, quotation_id, version, status, created_at) VALUES ($1,$2,1,'approved',NOW())", [ids.quoteVersion, ids.quotation]);
  await db.query("INSERT INTO quote_items (id, quote_version_id, description, quantity, selling_price_piasters, display_position) VALUES ($1,$2,'Synthetic sheet work',1,10000,0)", [ids.quoteItem, ids.quoteVersion]);
  await db.query("INSERT INTO item_components (id, quote_item_id, material_id, dimensions, quantity, unit, display_position) VALUES ($1,$2,$3,'{}',1,'piece',0)", [randomUUID(), ids.quoteItem, ids.material]);
  await db.query("INSERT INTO workshop_orders (id, approved_quote_version_id, responsible_employee_id, display_number, status, accepted_scope, approved_at) VALUES ($1,$2,$3,'WO-TEST-1','approved','{}',NOW())", [ids.order, ids.quoteVersion, ids.employee]);
  return { db, ids };
}

test('offcuts keep dimension and book value, then reserve/release atomically and idempotently', async (t) => {
  const { db, ids } = await seedDatabase();
  t.after(() => db.close());

  const registry = getV3OperationRegistry();
  for (const command of ['inventory.offcut.create', 'inventory.offcut.reserve', 'inventory.offcut.release']) {
    assert.equal(registry[command]?.requiredPermission, 'finance.manage');
  }
  assert.equal(registry['workshop.offcut.confirm-cut']?.requiredPermission, 'workshop.production');

  const createActor = actor(ids.admin);
  const createRequest = {
    materialId: ids.material, warehouseId: ids.warehouse, widthMm: '100.000001', lengthMm: '200', thicknessMm: '18',
    bookValuePiasters: '2500', quality: 'usable', reason: 'Imported synthetic remainder', color: 'white', orientation: 'grain-long'
  };
  const created = await createManualOffcut(db, createActor, createRequest);
  assert.equal(created.areaSquareMm, '20000.00020000');
  assert.equal((await createManualOffcut(db, createActor, createRequest)).duplicate, true);
  await assert.rejects(createManualOffcut(db, createActor, { ...createRequest, bookValuePiasters: '2501' }),
    (error) => error.code === 'OFFCUT_OPERATION_ID_REUSED');
  await assert.rejects(createManualOffcut(db, actor(ids.admin), { ...createRequest, warehouseId: ids.invalidWarehouse }),
    (error) => error.code === 'OFFCUT_WAREHOUSE_INVALID');
  await assert.rejects(createManualOffcut(db, actor(ids.admin), { ...createRequest, bookValuePiasters: '0' }),
    (error) => error.code === 'OFFCUT_VALUE_REQUIRED');
  await assert.rejects(createManualOffcut(db, actor(ids.admin, randomUUID(), randomUUID(), 'rep'), createRequest),
    (error) => error.code === 'OFFCUT_FORBIDDEN');

  const financePrincipal = { role: 'admin', appCode: 'web', online: true, permissionCodes: ['finance.manage'], userId: ids.admin, deviceId: randomUUID() };
  const rotatedCandidates = await getOffcutCandidates(db, financePrincipal, {
    materialId: ids.material, widthMm: '150', lengthMm: '100', thicknessMm: '18', allowRotation: true
  });
  assert.deepEqual(rotatedCandidates.candidates.map((item) => item.id), [created.offcutId]);
  assert.equal((await getOffcutCandidates(db, financePrincipal, {
    materialId: ids.material, widthMm: '150', lengthMm: '100', allowRotation: false
  })).candidates.length, 0);

  const failedFitActor = actor(ids.admin);
  await assert.rejects(reserveOffcut(db, failedFitActor, {
    offcutId: created.offcutId, workshopOrderId: ids.order, requiredWidthMm: '250', requiredLengthMm: '250', expectedVersion: 1
  }), (error) => error.code === 'OFFCUT_DOES_NOT_FIT');
  assert.equal((await db.query('SELECT status, version FROM offcuts WHERE id=$1', [created.offcutId])).rows[0].status, 'available');

  const reserveActor = actor(ids.admin);
  const reserveRequest = {
    offcutId: created.offcutId, workshopOrderId: ids.order,
    requiredWidthMm: '150', requiredLengthMm: '100', requiredThicknessMm: '18', allowRotation: true, expectedVersion: 1
  };
  const reserved = await reserveOffcut(db, reserveActor, reserveRequest);
  assert.equal(reserved.entityVersion, 2);
  assert.equal((await reserveOffcut(db, reserveActor, reserveRequest)).duplicate, true);
  assert.equal((await getOffcutCandidates(db, financePrincipal, {
    materialId: ids.material, widthMm: '150', lengthMm: '100', allowRotation: true
  })).candidates.length, 0);
  await assert.rejects(reserveOffcut(db, actor(ids.admin), { ...reserveRequest, expectedVersion: 2 }),
    (error) => error.code === 'OFFCUT_UNAVAILABLE');
  assert.equal((await db.query('SELECT status, version FROM offcuts WHERE id=$1', [created.offcutId])).rows[0].status, 'reserved');
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM offcut_allocations WHERE offcut_id=$1 AND status='reserved'", [created.offcutId])).rows[0].count, 1);

  const releaseActor = actor(ids.admin, reserved.allocationId);
  const releaseRequest = { allocationId: reserved.allocationId, reason: 'Order cancelled before cutting' };
  assert.equal((await releaseOffcutReservation(db, releaseActor, releaseRequest)).entityVersion, 3);
  assert.equal((await releaseOffcutReservation(db, releaseActor, releaseRequest)).duplicate, true);
  await assert.rejects(releaseOffcutReservation(db, actor(ids.admin), { ...releaseRequest, reason: 'Different reason' }),
    (error) => error.code === 'OFFCUT_RESERVATION_NOT_ACTIVE');
  assert.equal((await db.query('SELECT status, version FROM offcuts WHERE id=$1', [created.offcutId])).rows[0].status, 'available');
  assert.equal((await getOffcutCandidates(db, financePrincipal, {
    materialId: ids.material, widthMm: '150', lengthMm: '100', allowRotation: true
  })).candidates.length, 1);
  assert.equal((await db.query('SELECT status FROM offcut_allocations WHERE id=$1', [reserved.allocationId])).rows[0].status, 'released');
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM audit_log WHERE action LIKE 'inventory.offcut.%'")).rows[0].count, 3);

  const cutOffcut = await createManualOffcut(db, actor(ids.admin), {
    materialId: ids.material, warehouseId: ids.warehouse, widthMm: '100', lengthMm: '200', thicknessMm: '18',
    bookValuePiasters: '3000', quality: 'usable', reason: 'Second synthetic remainder', color: 'white', orientation: 'grain-long'
  });
  const cutAllocation = await reserveOffcut(db, actor(ids.admin), {
    offcutId: cutOffcut.offcutId, workshopOrderId: ids.order, requiredWidthMm: '50', requiredLengthMm: '150',
    requiredThicknessMm: '18', expectedVersion: 1
  });
  await db.query("UPDATE workshop_orders SET status='in_progress' WHERE id=$1", [ids.order]);
  const workerActor = {
    userId: ids.opsUser, employeeId: ids.employee, role: 'operations', requiredPermission: 'workshop.production',
    operationId: randomUUID(), entityId: cutAllocation.allocationId
  };
  const cutRequest = {
    allocationId: cutAllocation.allocationId, actualWidthMm: '50', actualLengthMm: '150',
    actualRotation: false, remainderDisposition: 'usable', remainderSide: 'right', expectedVersion: 2
  };
  const cut = await confirmOffcutCut(db, workerActor, cutRequest);
  assert.equal(cut.remainderWidthMm, '50');
  assert.equal(cut.remainderLengthMm, '200');
  assert.equal(cut.entityVersion, 3);
  assert.equal(Object.hasOwn(cut, 'remainderValuePiasters'), false);
  assert.equal((await confirmOffcutCut(db, workerActor, cutRequest)).duplicate, true);
  const costSplit = (await db.query(`SELECT consumed_value_piasters::text AS consumed, remainder_value_piasters::text AS remainder,
    remainder_offcut_id FROM offcut_cut_confirmations WHERE allocation_id=$1`, [cutAllocation.allocationId])).rows[0];
  assert.equal(BigInt(costSplit.consumed) + BigInt(costSplit.remainder), 3000n);
  const remainder = (await db.query('SELECT width::text AS width, length::text AS length, book_value_piasters::text AS value, status FROM offcuts WHERE id=$1', [costSplit.remainder_offcut_id])).rows[0];
  assert.equal(remainder.width, '50.000000');
  assert.equal(remainder.length, '200.000000');
  assert.equal(remainder.value, '1500');
  assert.equal(remainder.status, 'available');
  await assert.rejects(confirmOffcutCut(db, { ...workerActor, operationId: randomUUID(), entityId: randomUUID() }, cutRequest),
    (error) => error.code === 'OFFCUT_CUT_ENTITY_MISMATCH');
});
