import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import {
  createMonthlyMaintenanceCycle,
  finishMaintenanceVisit,
  publishMaintenanceArea,
  reopenMaintenanceCard,
  startMaintenanceVisit
} from '../../src/maintenance/cycle-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

function adminActor(userId, entityId = randomUUID(), entityType = 'maintenance_order') {
  return { role: 'admin', requiredPermission: 'maintenance.manage', userId, operationId: randomUUID(), entityId, entityType };
}

function repActor(userId, employeeId, deviceId, entityId = randomUUID()) {
  return {
    role: 'rep', requiredPermission: 'visit.create', appCode: 'rep-android', entityType: 'visit',
    userId, employeeId, deviceId, operationId: randomUUID(), entityId
  };
}

test('maintenance cycles and area publication are CIB-only, idempotent, and month-aware', async () => {
  const db = new PGlite();
  try {
    for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));

    const ids = Object.fromEntries([
      'department', 'adminEmployee', 'adminUser', 'repEmployee', 'repUser', 'secondRepEmployee', 'secondRepUser',
      'adminRole', 'repRole', 'cibClient', 'otherClient', 'area', 'otherArea', 'site', 'otherSite',
      'machine1', 'machine2', 'machine3', 'cycleDecember', 'cycleJanuary', 'repDevice',
      'reasonCategory', 'reason', 'reasonVersion', 'actionType'
    ].map((name) => [name, randomUUID()]));
    await db.query('INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1, $2, $3, NOW(), NOW())',
      [ids.department, 'MAINT-OPS', 'Synthetic maintenance']);
    await db.query(`
      INSERT INTO employees (id, department_id, employee_code, full_name, start_date, status, created_at, updated_at) VALUES
        ($1, $2, 'ADM-1', 'Synthetic admin', CURRENT_DATE, 'active', NOW(), NOW()),
        ($3, $2, 'REP-1', 'Synthetic rep', CURRENT_DATE, 'active', NOW(), NOW()),
        ($4, $2, 'REP-2', 'Synthetic second rep', CURRENT_DATE, 'active', NOW(), NOW())
    `, [ids.adminEmployee, ids.department, ids.repEmployee, ids.secondRepEmployee]);
    await db.query(`
      INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at) VALUES
        ($1, $2, 'synthetic.admin', 'synthetic.admin', 'synthetic-only', 'active', NOW(), NOW()),
        ($3, $4, 'synthetic.rep', 'synthetic.rep', 'synthetic-only', 'active', NOW(), NOW()),
        ($5, $6, 'synthetic.rep2', 'synthetic.rep2', 'synthetic-only', 'active', NOW(), NOW())
    `, [ids.adminUser, ids.adminEmployee, ids.repUser, ids.repEmployee, ids.secondRepUser, ids.secondRepEmployee]);
    await db.query("INSERT INTO roles (id, code, name) VALUES ($1, 'admin', 'Admin'), ($2, 'rep', 'Rep')", [ids.adminRole, ids.repRole]);
    await db.query(`
      INSERT INTO user_roles (user_id, role_id, app_code, valid_from) VALUES
        ($1, $2, 'rep-android', NOW() - INTERVAL '1 minute'),
        ($3, $2, 'rep-android', NOW() - INTERVAL '1 minute')
    `, [ids.repUser, ids.repRole, ids.secondRepUser]);
    await db.query(`
      INSERT INTO app_access (user_id, app_code, enabled, changed_at) VALUES
        ($1, 'rep-android', TRUE, NOW()), ($2, 'rep-android', TRUE, NOW())
    `, [ids.repUser, ids.secondRepUser]);
    await db.query(`
      INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_at, created_at)
      VALUES ($1, $2, 'rep-android', 'android', 'synthetic-rep-installation', 'approved', NOW(), NOW())
    `, [ids.repDevice, ids.repUser]);
    await db.query(`
      INSERT INTO clients (id, client_code, name, status, created_at, updated_at) VALUES
        ($1, 'CIB', 'Synthetic CIB client', 'active', NOW(), NOW()),
        ($2, 'OTHER', 'Synthetic non-maintenance client', 'active', NOW(), NOW())
    `, [ids.cibClient, ids.otherClient]);
    await db.query(`
      INSERT INTO areas (id, client_id, name, normalized_name, status, created_at, updated_at) VALUES
        ($1, $2, 'Airport', 'airport', 'active', NOW(), NOW()),
        ($3, $4, 'Other area', 'other area', 'active', NOW(), NOW())
    `, [ids.area, ids.cibClient, ids.otherArea, ids.otherClient]);
    await db.query(`
      INSERT INTO sites (id, area_id, name, created_at, updated_at) VALUES
        ($1, $2, 'Airport terminal', NOW(), NOW()),
        ($3, $4, 'Other site', NOW(), NOW())
    `, [ids.site, ids.area, ids.otherSite, ids.otherArea]);
    await db.query(`
      INSERT INTO machines (id, client_id, site_id, code, status, effective_month, created_at, updated_at) VALUES
        ($1, $4, $5, 'ATM-A', 'active', NULL, NOW(), NOW()),
        ($2, $4, $5, 'ATM-B', 'active', '2026-12', NOW(), NOW()),
        ($3, $4, $5, 'ATM-C', 'active', '2027-01', NOW(), NOW())
    `, [ids.machine1, ids.machine2, ids.machine3, ids.cibClient, ids.site]);

    await assert.rejects(
      createMonthlyMaintenanceCycle(db, adminActor(ids.adminUser, randomUUID(), 'maintenance_cycle'), { clientId: ids.otherClient, month: '2026-12' }),
      (error) => error?.code === 'MAINTENANCE_CIB_CLIENT_REQUIRED'
    );
    const cycleActor = adminActor(ids.adminUser, ids.cycleDecember, 'maintenance_cycle');
    const firstCycle = await createMonthlyMaintenanceCycle(db, cycleActor, { clientId: ids.cibClient, month: '2026-12' });
    assert.equal(firstCycle.duplicate, false);
    const cycleReplay = await createMonthlyMaintenanceCycle(db, adminActor(ids.adminUser, ids.cycleDecember, 'maintenance_cycle'), { clientId: ids.cibClient, month: '2026-12' });
    assert.equal(cycleReplay.duplicate, true);
    assert.equal(cycleReplay.cycleId, ids.cycleDecember);
    await assert.rejects(
      createMonthlyMaintenanceCycle(db, adminActor(ids.adminUser, randomUUID(), 'maintenance_cycle'), { clientId: ids.cibClient, month: '2026-12' }),
      (error) => error?.code === 'MAINTENANCE_CYCLE_EXISTS'
    );

    const firstPublishActor = adminActor(ids.adminUser);
    const firstPublish = await publishMaintenanceArea(db, firstPublishActor, {
      cycleId: ids.cycleDecember,
      areaId: ids.area,
      repEmployeeId: ids.repEmployee,
      note: 'Synthetic access notes'
    });
    assert.equal(firstPublish.createdCount, 2);
    assert.equal(firstPublish.reusedCount, 0);
    assert.equal(firstPublish.machineCount, 2);
    assert.equal(firstPublish.orderId, firstPublishActor.entityId);
    await assert.rejects(
      publishMaintenanceArea(db, adminActor(ids.adminUser), {
        cycleId: ids.cycleDecember, areaId: ids.area, repEmployeeId: ids.repEmployee, note: 'Synthetic access notes'
      }),
      (error) => error?.code === 'MAINTENANCE_ORDER_EXISTS'
    );

    await db.query("INSERT INTO reason_categories (id, code, label, status) VALUES ($1, 'ACCESS', 'Access', 'active')", [ids.reasonCategory]);
    await db.query("INSERT INTO reasons (id, category_id, code, status) VALUES ($1, $2, 'SITE_ACCESS', 'active')", [ids.reason, ids.reasonCategory]);
    await db.query("INSERT INTO reason_versions (id, reason_id, version, label, effective_at) VALUES ($1, $2, 1, 'Synthetic access reason', NOW() - INTERVAL '1 day')", [ids.reasonVersion, ids.reason]);
    await db.query("INSERT INTO action_types (id, code, label, status) VALUES ($1, 'REQUEST_PERMIT', 'Request permit', 'active')", [ids.actionType]);
    const firstCardId = (await db.query('SELECT id FROM maintenance_cards WHERE order_id=$1 ORDER BY machine_id LIMIT 1', [firstPublish.orderId])).rows[0].id;
    const firstVisitActor = repActor(ids.repUser, ids.repEmployee, ids.repDevice);
    const startedVisit = await startMaintenanceVisit(db, firstVisitActor, { cardId: firstCardId });
    assert.equal(startedVisit.visitId, firstVisitActor.entityId);
    await assert.rejects(
      startMaintenanceVisit(db, repActor(ids.repUser, ids.repEmployee, ids.repDevice), { cardId: firstCardId }),
      (error) => error?.code === 'VISIT_ALREADY_ACTIVE'
    );
    await assert.rejects(
      finishMaintenanceVisit(db, repActor(ids.repUser, ids.repEmployee, ids.repDevice, startedVisit.visitId), {
        visitId: startedVisit.visitId, outcome: 'completed', reasons: []
      }),
      (error) => error?.code === 'VISIT_REASON_REQUIRED'
    );
    await assert.rejects(
      finishMaintenanceVisit(db, repActor(ids.repUser, ids.repEmployee, ids.repDevice), {
        visitId: startedVisit.visitId, outcome: 'completed', reasons: [{ reasonVersionId: ids.reasonVersion }]
      }),
      (error) => error?.code === 'VISIT_ENTITY_MISMATCH'
    );
    const finishedVisit = await finishMaintenanceVisit(db, repActor(ids.repUser, ids.repEmployee, ids.repDevice, startedVisit.visitId), {
      visitId: startedVisit.visitId,
      outcome: 'no_access',
      permitRequired: true,
      reasons: [{ reasonVersionId: ids.reasonVersion, actionTypeId: ids.actionType }],
      publicReason: 'Entrance unavailable',
      privateNote: 'Arrange gate permit for next visit'
    });
    assert.equal(finishedVisit.cardStatus, 'deferred');
    assert.equal(finishedVisit.permitRequired, true);
    assert.deepEqual((await db.query('SELECT outcome, public_reason, private_note FROM visits WHERE id=$1', [startedVisit.visitId])).rows[0], {
      outcome: 'no_access', public_reason: 'Entrance unavailable', private_note: 'Arrange gate permit for next visit'
    });
    const followUp = await db.query('SELECT source_month, due_month, follow_up_text, status FROM follow_ups WHERE source_visit_id=$1', [startedVisit.visitId]);
    assert.deepEqual(followUp.rows[0], {
      source_month: '2026-12', due_month: '2027-01', follow_up_text: 'Arrange gate permit for next visit', status: 'pending_admin'
    });
    const visitAudit = await db.query("SELECT after_data::text AS after_data FROM audit_log WHERE action='maintenance.visit.finished' AND entity_id=$1", [startedVisit.visitId]);
    assert.doesNotMatch(visitAudit.rows[0].after_data, /Arrange gate permit/);

    const secondVisitActor = repActor(ids.repUser, ids.repEmployee, ids.repDevice);
    const secondVisit = await startMaintenanceVisit(db, secondVisitActor, { cardId: firstCardId });
    assert.notEqual(secondVisit.visitId, startedVisit.visitId);
    const completedVisit = await finishMaintenanceVisit(db, repActor(ids.repUser, ids.repEmployee, ids.repDevice, secondVisit.visitId), {
      visitId: secondVisit.visitId,
      outcome: 'completed',
      reasons: [{ reasonVersionId: ids.reasonVersion }]
    });
    assert.equal(completedVisit.cardStatus, 'completed');
    assert.equal(completedVisit.permitRequired, false);
    const reopened = await reopenMaintenanceCard(db, adminActor(ids.adminUser, firstCardId, 'maintenance_card'), {
      cardId: firstCardId,
      reason: 'Synthetic review requested a new visit'
    });
    assert.equal(reopened.cardStatus, 'assigned');
    assert.equal(reopened.orderStatus, 'reopened');
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM visits WHERE card_id=$1', [firstCardId])).rows[0].count, 2);

    const repeated = await publishMaintenanceArea(db, adminActor(ids.adminUser, firstPublish.orderId), {
      cycleId: ids.cycleDecember,
      areaId: ids.area,
      repEmployeeId: ids.repEmployee,
      note: 'Synthetic access notes'
    });
    assert.equal(repeated.orderId, firstPublish.orderId);
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.createdCount, 0);
    assert.equal(repeated.reusedCount, 2);

    const decemberMachine4 = randomUUID();
    await db.query(`
      INSERT INTO machines (id, client_id, site_id, code, status, effective_month, created_at, updated_at)
      VALUES ($1, $2, $3, 'ATM-D', 'active', '2026-12', NOW(), NOW())
    `, [decemberMachine4, ids.cibClient, ids.site]);
    const addedCurrentMonth = await publishMaintenanceArea(db, adminActor(ids.adminUser, firstPublish.orderId), {
      cycleId: ids.cycleDecember,
      areaId: ids.area,
      repEmployeeId: ids.repEmployee,
      note: 'Synthetic access notes'
    });
    assert.equal(addedCurrentMonth.createdCount, 1);
    assert.equal(addedCurrentMonth.reusedCount, 2);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM maintenance_cards')).rows[0].count, 3);

    await assert.rejects(
      publishMaintenanceArea(db, adminActor(ids.adminUser, firstPublish.orderId), {
        cycleId: ids.cycleDecember, areaId: ids.area, repEmployeeId: ids.secondRepEmployee, note: 'Changed rep'
      }),
      (error) => error?.code === 'MAINTENANCE_AREA_ALREADY_ASSIGNED'
    );
    await assert.rejects(
      publishMaintenanceArea(db, adminActor(ids.adminUser), {
        cycleId: ids.cycleDecember, areaId: ids.otherArea, repEmployeeId: ids.repEmployee, note: ''
      }),
      (error) => error?.code === 'MAINTENANCE_AREA_CLIENT_MISMATCH'
    );
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM maintenance_orders')).rows[0].count, 1);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM order_assignments WHERE unassigned_at IS NULL')).rows[0].count, 1);

    const januaryActor = adminActor(ids.adminUser, ids.cycleJanuary, 'maintenance_cycle');
    const januaryCycle = await createMonthlyMaintenanceCycle(db, januaryActor, { clientId: ids.cibClient, month: '2027-01' });
    assert.equal(januaryCycle.cycleId, ids.cycleJanuary);
    const januaryPublished = await publishMaintenanceArea(db, adminActor(ids.adminUser), {
      cycleId: ids.cycleJanuary, areaId: ids.area, repEmployeeId: ids.repEmployee, note: 'January synthetic route'
    });
    assert.equal(januaryPublished.createdCount, 4);
    assert.equal(januaryPublished.machineCount, 4);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM maintenance_cycles')).rows[0].count, 2);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM maintenance_cards')).rows[0].count, 7);
  } finally {
    await db.close();
  }
});
