import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { orderStopsByStraightLine, proposeRemainingMaintenanceRoute } from '../../src/maintenance/route-proposal-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

async function setup() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  const ids = Object.fromEntries([
    'department', 'employee', 'rep', 'adminEmployee', 'admin', 'device', 'client', 'area', 'site1', 'site2', 'site3',
    'machine1', 'machine2', 'machine3', 'machine4', 'machine5', 'cycle', 'order', 'assignment', 'session',
    'card1', 'card2', 'card3', 'card4', 'card5'
  ].map((name) => [name, randomUUID()]));
  await db.query("INSERT INTO departments (id,code,name,created_at,updated_at) VALUES ($1,'OPS','تشغيل',NOW(),NOW())", [ids.department]);
  await db.query(`INSERT INTO employees (id,department_id,employee_code,full_name,status,created_at,updated_at) VALUES
    ($1,$2,'REP-ROUTE','مندوب مسار','active',NOW(),NOW()),($3,$2,'ADM-ROUTE','أدمن مسار','active',NOW(),NOW())`,
  [ids.employee, ids.department, ids.adminEmployee]);
  await db.query(`INSERT INTO users (id,employee_id,login,login_key,password_hash,status,created_at,updated_at) VALUES
    ($1,$2,'route.rep','route.rep','synthetic-only','active',NOW(),NOW()),
    ($3,$4,'route.admin','route.admin','synthetic-only','active',NOW(),NOW())`, [ids.rep, ids.employee, ids.admin, ids.adminEmployee]);
  await db.query(`INSERT INTO devices (id,owner_user_id,app_code,platform,installation_id,status,approved_at,created_at)
    VALUES ($1,$2,'rep-android','android','route-device','approved',NOW(),NOW())`, [ids.device, ids.rep]);
  await db.query("INSERT INTO app_access (user_id,app_code,enabled,changed_at) VALUES ($1,'rep-android',TRUE,NOW())", [ids.rep]);
  await db.query(`INSERT INTO clients (id,client_code,name,status,created_at,updated_at)
    VALUES ($1,'CIB','عميل مسار','active',NOW(),NOW())`, [ids.client]);
  await db.query(`INSERT INTO areas (id,client_id,name,normalized_name,status,created_at,updated_at)
    VALUES ($1,$2,'منطقة','منطقة','active',NOW(),NOW())`, [ids.area, ids.client]);
  await db.query(`INSERT INTO sites (id,area_id,name,latitude,longitude,created_at,updated_at) VALUES
    ($1,$2,'مول أول',30.05,31.24,NOW(),NOW()),
    ($3,$2,'موقع ثانٍ',NULL,NULL,NOW(),NOW()),
    ($4,$2,'بدون إحداثيات',NULL,NULL,NOW(),NOW())`, [ids.site1, ids.area, ids.site2, ids.site3]);
  await db.query(`INSERT INTO machines (id,client_id,site_id,code,latitude,longitude,status,created_at,updated_at) VALUES
    ($1,$2,$3,'ATM-1',30.051,31.241,'active',NOW(),NOW()),
    ($4,$2,$3,'ATM-2',30.052,31.242,'active',NOW(),NOW()),
    ($5,$2,$6,'ATM-3',30.06,31.25,'active',NOW(),NOW()),
    ($7,$2,$8,'ATM-4',NULL,NULL,'active',NOW(),NOW()),
    ($9,$2,$10,'ATM-5',30.07,31.26,'active',NOW(),NOW())`,
  [ids.machine1, ids.client, ids.site1, ids.machine2, ids.machine3, ids.site2, ids.machine4, ids.site3, ids.machine5, ids.site2]);
  await db.query(`INSERT INTO maintenance_cycles (id,client_id,month,status,created_at) VALUES ($1,$2,'2026-11','in_progress',NOW())`, [ids.cycle, ids.client]);
  await db.query(`INSERT INTO maintenance_orders (id,cycle_id,status,created_at) VALUES ($1,$2,'assigned',NOW())`, [ids.order, ids.cycle]);
  await db.query('INSERT INTO order_areas (order_id,area_id) VALUES ($1,$2)', [ids.order, ids.area]);
  await db.query(`INSERT INTO order_assignments (id,order_id,employee_id,assigned_at,status)
    VALUES ($1,$2,$3,NOW(),'assigned')`, [ids.assignment, ids.order, ids.employee]);
  await db.query(`INSERT INTO maintenance_cards (id,order_id,machine_id,status,permit_required,created_at,updated_at) VALUES
    ($1,$2,$3,'pending',FALSE,NOW(),NOW()),($4,$2,$5,'deferred',FALSE,NOW(),NOW()),
    ($6,$2,$7,'in_progress',FALSE,NOW(),NOW()),($8,$2,$9,'assigned',FALSE,NOW(),NOW()),
    ($10,$2,$11,'completed',FALSE,NOW(),NOW())`,
  [ids.card1, ids.order, ids.machine1, ids.card2, ids.machine2, ids.card3, ids.machine3, ids.card4, ids.machine4, ids.card5, ids.machine5]);
  const startedAt = new Date(Date.now() - 60000).toISOString();
  await db.query(`INSERT INTO duty_sessions (id,employee_id,device_id,started_at,status,start_event_id)
    VALUES ($1,$2,$3,$4,'open',$5)`, [ids.session, ids.employee, ids.device, startedAt, randomUUID()]);
  await db.query(`INSERT INTO gps_points (id,duty_session_id,device_id,event_id,observed_at,latitude,longitude,accuracy_meters,source,created_at)
    VALUES ($1,$2,$3,$4,$5,30.0444,31.2357,10,'gps',NOW())`,
  [randomUUID(), ids.session, ids.device, randomUUID(), startedAt]);
  const admin = { userId: ids.admin, role: 'admin', permissionCodes: ['maintenance.manage'] };
  return { db, ids, admin };
}

test('route proposal groups a geocoded site, keeps individual machine locations separate, excludes completed cards and writes nothing', async () => {
  const { db, ids, admin } = await setup();
  try {
    const before = await db.query('SELECT COUNT(*)::int AS assignments FROM order_assignments');
    const proposal = await proposeRemainingMaintenanceRoute(db, admin, ids.session);
    const after = await db.query('SELECT COUNT(*)::int AS assignments FROM order_assignments');
    assert.equal(proposal.previewOnly, true);
    assert.equal(proposal.writesAssignments, false);
    assert.equal(proposal.routeMethod, 'nearest_site_by_haversine');
    assert.equal(proposal.distanceLabel, 'straight_line_estimate_not_driving_distance');
    assert.equal(proposal.stops.length, 2);
    assert.equal(proposal.stops.find((stop) => stop.siteId === ids.site1).machines.length, 2);
    assert.equal(proposal.stops.some((stop) => stop.machines.some((machine) => machine.cardId === ids.card5)), false);
    assert.equal(proposal.unplaced.length, 1);
    assert.equal(proposal.unplaced[0].cardId, ids.card4);
    assert.deepEqual(after.rows[0], before.rows[0]);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM route_plans')).rows[0].count, 0);
  } finally {
    await db.close();
  }
});

test('nearest-neighbor estimate is deterministic and refuses missing origins', () => {
  const origin = { latitude: 30.0, longitude: 31.0 };
  const stops = [
    { id: 'c', name: 'C', latitude: 30.03, longitude: 31.03 },
    { id: 'a', name: 'A', latitude: 30.001, longitude: 31.001 },
    { id: 'b', name: 'B', latitude: 30.02, longitude: 31.02 }
  ];
  const plan = orderStopsByStraightLine(origin, stops);
  assert.deepEqual(plan.stops.map((stop) => stop.id), ['a', 'b', 'c']);
  assert.ok(plan.estimatedStraightLineMeters > 0);
  assert.throws(() => orderStopsByStraightLine(null, stops), /valid origin/i);
});
