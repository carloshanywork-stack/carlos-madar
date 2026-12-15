import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import {
  acceptWorkshopOrder,
  completeWorkshopOrder,
  completeWorkshopStage,
  confirmWorkshopDelivery,
  listWorkerOrders,
  pauseWorkshopSession,
  resumeWorkshopSession,
  startWorkshopSession,
  startWorkshopStage,
  submitWorkshopExtraCost
} from '../../src/workshop/work-order-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql', 'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql', 'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

async function createTarget() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  const userId = randomUUID(); const deviceId = randomUUID(); const employeeId = randomUUID();
  const quoteId = randomUUID(); const quoteVersionId = randomUUID(); const orderId = randomUUID();
  await db.query(`INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1,'WORKSHOP','Workshop',NOW(),NOW())`, [randomUUID()]);
  const departmentId = (await db.query("SELECT id FROM departments WHERE code='WORKSHOP'")).rows[0].id;
  await db.query(`INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at)
    VALUES ($1,$2,'W-001','Synthetic Worker','active',NOW(),NOW())`, [employeeId, departmentId]);
  await db.query(`INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at)
    VALUES ($1,$2,'workshop-worker','workshop-worker','synthetic-hash','active',NOW(),NOW())`, [userId, employeeId]);
  await db.query(`INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_by, approved_at, created_at)
    VALUES ($1,$2,'windows','windows','synthetic-workshop-device','approved',$2,NOW(),NOW())`, [deviceId, userId]);
  await db.query(`INSERT INTO quotations (id, display_number, status, created_at) VALUES ($1,'Q-ORDER-1','approved',NOW())`, [quoteId]);
  await db.query(`INSERT INTO quote_versions (id, quotation_id, version, status, created_at, created_by)
    VALUES ($1,$2,1,'approved',NOW(),$3)`, [quoteVersionId, quoteId, userId]);
  const itemId = randomUUID(); const materialId = randomUUID();
  await db.query(`INSERT INTO quote_items (id, quote_version_id, description, quantity, selling_price_piasters, display_position)
    VALUES ($1,$2,'حامل تجريبي',1.5000,700000,0)`, [itemId, quoteVersionId]);
  await db.query(`INSERT INTO materials (id, code, name, unit, status, created_at, updated_at)
    VALUES ($1,'SHEET-TEST','لوح تجريبي','sheet','active',NOW(),NOW())`, [materialId]);
  await db.query(`INSERT INTO item_components (id, quote_item_id, material_id, dimensions, quantity, unit, display_position)
    VALUES ($1,$2,$3,$4::jsonb,1,'sheet',0)`, [randomUUID(), itemId, materialId,
      JSON.stringify({ widthMm: 100, lengthMm: 200, unitPricePiasters: 999_999_999 })]);
  await db.query(`INSERT INTO workshop_orders (id, approved_quote_version_id, responsible_employee_id, display_number, status, accepted_scope, approved_at)
    VALUES ($1,$2,NULL,'WO-TEST-1','queued',$3::jsonb,NOW())`, [orderId, quoteVersionId, JSON.stringify({ stageNames: ['design', 'cut'], workNotes: 'مقاس تجريبي' })]);
  return { db, userId, deviceId, employeeId, orderId };
}

function actor(target, { role = 'operations', entityType = 'workshop_order', appCode = 'windows', operationId = randomUUID() } = {}) {
  return { userId: target.userId, deviceId: target.deviceId, employeeId: target.employeeId,
    role, appCode, permissionCodes: ['workshop.production'], requiredPermission: 'workshop.production',
    operationId, entityType, entityId: target.orderId };
}

const execute = (db, handler, operationActor, input) => db.transaction((tx) => handler(tx, operationActor, input));

test('worker accepts one queued order, persists timer segments, and sees item specifications without pricing', async () => {
  const target = await createTarget();
  try {
    const worker = actor(target);
    const accepted = await execute(target.db, acceptWorkshopOrder, worker);
    assert.equal(accepted.status, 'applied');
    assert.equal((await target.db.query('SELECT responsible_employee_id,status FROM workshop_orders WHERE id=$1', [target.orderId])).rows[0].responsible_employee_id, target.employeeId);
    const visible = await listWorkerOrders(target.db, { ...worker, permissionCodes: ['workshop.production'] });
    assert.equal(visible.length, 1);
    assert.deepEqual(visible[0].items[0], {
      description: 'حامل تجريبي', quantity: '1.5000',
      components: [{ materialCode: 'SHEET-TEST', materialName: 'لوح تجريبي', dimensions: { widthMm: 100, lengthMm: 200 } }]
    });
    assert.equal('sellingPricePiasters' in visible[0].items[0], false);
    assert.equal('acceptedScope' in visible[0], false);
    await assert.rejects(listWorkerOrders(target.db, { ...worker, appCode: 'web' }), (error) => error.code === 'WORKSHOP_FORBIDDEN');

    const started = await execute(target.db, startWorkshopSession, actor(target));
    assert.equal(started.status, 'applied');
    await assert.rejects(execute(target.db, startWorkshopSession, actor(target)), (error) => error.code === 'WORKSHOP_TIMER_ALREADY_RUNNING');
    await execute(target.db, pauseWorkshopSession, actor(target));
    const resumed = await execute(target.db, resumeWorkshopSession, actor(target));
    assert.notEqual(resumed.sessionId, started.sessionId);
    const rows = await target.db.query("SELECT status, ended_at FROM work_sessions WHERE workshop_order_id=$1 ORDER BY started_at", [target.orderId]);
    assert.deepEqual(rows.rows.map((row) => row.status), ['paused', 'running']);
    assert.ok(rows.rows[0].ended_at);
  } finally { await target.db.close(); }
});

test('worker production stages are scope-limited and order completion requires stages and a stopped timer', async () => {
  const target = await createTarget();
  try {
    await execute(target.db, acceptWorkshopOrder, actor(target));
    await execute(target.db, startWorkshopSession, actor(target));
    await execute(target.db, startWorkshopStage, actor(target), { stageName: 'design' });
    await execute(target.db, completeWorkshopStage, actor(target), { stageName: 'design' });
    await execute(target.db, startWorkshopStage, actor(target), { stageName: 'cut' });
    await execute(target.db, completeWorkshopStage, actor(target), { stageName: 'cut' });
    await assert.rejects(execute(target.db, completeWorkshopStage, actor(target), { stageName: 'packaging' }), (error) => error.code === 'WORKSHOP_STAGE_OUT_OF_SCOPE');
    await assert.rejects(execute(target.db, completeWorkshopOrder, actor(target)), (error) => error.code === 'WORKSHOP_TIMER_ACTIVE');
    await execute(target.db, pauseWorkshopSession, actor(target));
    const completed = await execute(target.db, completeWorkshopOrder, actor(target));
    assert.equal(completed.status, 'applied');
    assert.equal((await target.db.query('SELECT status FROM workshop_orders WHERE id=$1', [target.orderId])).rows[0].status, 'ready');
    await execute(target.db, submitWorkshopExtraCost, actor(target), { category: 'مستهلكات', amountPiasters: 12_500 });
    const extra = (await target.db.query('SELECT amount_piasters, approved_by FROM order_extra_costs WHERE workshop_order_id=$1', [target.orderId])).rows[0];
    assert.equal(extra.amount_piasters, 12_500);
    assert.equal(extra.approved_by, null);
  } finally { await target.db.close(); }
});

test('only the admin confirms delivery and payment remains a separate operation', async () => {
  const target = await createTarget();
  try {
    await execute(target.db, acceptWorkshopOrder, actor(target));
    await execute(target.db, startWorkshopSession, actor(target));
    for (const stageName of ['design', 'cut']) {
      await execute(target.db, startWorkshopStage, actor(target), { stageName });
      await execute(target.db, completeWorkshopStage, actor(target), { stageName });
    }
    await execute(target.db, pauseWorkshopSession, actor(target));
    await execute(target.db, completeWorkshopOrder, actor(target));
    await assert.rejects(execute(target.db, confirmWorkshopDelivery, actor(target), { deliveredQuantity: '1.5', customerAccepted: true }), (error) => error.code === 'WORKSHOP_FORBIDDEN');
    const admin = actor(target, { role: 'admin', appCode: 'web' });
    const delivery = await execute(target.db, confirmWorkshopDelivery, admin, { deliveredQuantity: '1.5000', customerAccepted: true });
    assert.equal(delivery.status, 'applied');
    assert.equal((await target.db.query('SELECT status FROM workshop_orders WHERE id=$1', [target.orderId])).rows[0].status, 'delivered');
    assert.equal((await target.db.query('SELECT accepted_at IS NOT NULL AS accepted FROM deliveries WHERE id=$1', [delivery.deliveryId])).rows[0].accepted, true);
  } finally { await target.db.close(); }
});
