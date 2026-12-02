import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-p5-consumables-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'p5.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.NODE_ENV = 'test';

const [{ db }, { initializeDatabase }, maint] = await Promise.all([
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
  import('../server/modules/maintenance/service.js'),
]);

initializeDatabase({});
after(() => { if (db.open) db.close(); rmSync(temporaryDirectory, { recursive: true, force: true }); });

// seed client + material + maintenance order + card
const client = db.prepare(`INSERT INTO clients (code, name) VALUES ('C1','عميل')`).run();
const clientId = Number(client.lastInsertRowid);
const material = db.prepare(`INSERT INTO materials (code, name, unit, stock, unit_cost_cents) VALUES ('LED','LED module','piece',100,50)`).run();
const materialId = Number(material.lastInsertRowid);
const order = db.prepare(`INSERT INTO maintenance_orders (order_code, client_id, status) VALUES ('MNT-1', ?, 'in_progress')`).run(clientId);
const orderId = Number(order.lastInsertRowid);
const machine = db.prepare(`INSERT INTO machines (code, name_ar, area) VALUES ('M1','ماكينة','A')`).run();
const card = db.prepare(`INSERT INTO maintenance_cards (order_id, machine_id) VALUES (?, ?)`).run(orderId, Number(machine.lastInsertRowid));
const cardId = Number(card.lastInsertRowid);
const employee = db.prepare(`INSERT INTO employees (name, department, can_login, active) VALUES ('فني','Maintenance',0,1)`).run();
const employeeId = Number(employee.lastInsertRowid);

test('issue consumable reduces stock + records single movement linked to order/card/emp', () => {
  const r = maint.issueMaintenanceConsumable(orderId, { materialId, quantity: 3, employeeId, cardId }, null, db);
  assert.equal(r.quantity, 3);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id=?').get(materialId).stock, 97);
  const mv = db.prepare("SELECT * FROM inventory_movements WHERE source_type='maintenance_custody' AND kind='issue'").get();
  assert.equal(mv.source_id, orderId);
  assert.equal(mv.material_id, materialId);
  assert.ok(mv.notes.includes(`card:${cardId}`));
  assert.ok(mv.notes.includes(`emp:${employeeId}`));
});

test('cannot issue more than available stock (atomic last-unit guard)', () => {
  assert.throws(() => maint.issueMaintenanceConsumable(orderId, { materialId, quantity: 9999, employeeId, cardId }, null, db), /Insufficient/i);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id=?').get(materialId).stock, 97); // unchanged
});

test('return restores stock; cannot over-return beyond issued-not-returned', () => {
  const r = maint.returnMaintenanceConsumable(orderId, { materialId, quantity: 1, employeeId, cardId }, null, db);
  assert.equal(r.remainingAfter, 2);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id=?').get(materialId).stock, 98);
  assert.throws(() => maint.returnMaintenanceConsumable(orderId, { materialId, quantity: 5, employeeId, cardId }, null, db), /Cannot return more/i);
  assert.equal(db.prepare('SELECT stock FROM materials WHERE id=?').get(materialId).stock, 98);
});

test('consumable value is separate from cash petty custody', () => {
  const cashBefore = db.prepare("SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END),0) s FROM treasury_entries").get().s;
  maint.issueMaintenanceConsumable(orderId, { materialId, quantity: 1, employeeId, cardId }, null, db);
  const cashAfter = db.prepare("SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END),0) s FROM treasury_entries").get().s;
  assert.equal(cashAfter, cashBefore); // warehouse consumable != cash voucher
});
