import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createCustodySettlementDraft, postCustodySettlement } from '../../src/finance/custody-settlement-service.mjs';
import { getV3OperationRegistry } from '../../src/sync/v3-operation-dispatcher.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql', 'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql', 'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

function actor(userId, entityId = randomUUID(), operationId = randomUUID()) {
  return { userId, entityId, operationId, role: 'admin', requiredPermission: 'finance.manage' };
}

async function seedDatabase() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  const ids = {
    admin: randomUUID(), department: randomUUID(), employee: randomUUID(), material: randomUUID(), material2: randomUUID(),
    maintenanceWarehouse: randomUUID(), cashAccount: randomUUID(), materialAccount: randomUUID(),
    cashCustody: randomUUID(), advanceAccount: randomUUID(), inventoryAccount: randomUUID(),
    cashCode: randomUUID(), treasuryMapping: randomUUID(), advanceMapping: randomUUID(), inventoryMapping: randomUUID()
  };
  const custodyWarehouse = randomUUID();
  Object.assign(ids, { custodyWarehouse });
  await db.query("INSERT INTO users (id, login, login_key, password_hash, status, created_at, updated_at) VALUES ($1,'custody.admin','custody.admin','synthetic-only','active',NOW(),NOW())", [ids.admin]);
  await db.query("INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1,'SETTLE','Settlement',NOW(),NOW())", [ids.department]);
  await db.query("INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at) VALUES ($1,$2,'SET-1','Settlement Employee','active',NOW(),NOW())", [ids.employee, ids.department]);
  await db.query("INSERT INTO materials (id, code, name, unit, status, created_at, updated_at) VALUES ($1,'SET-WIRE','Wire','meter','active',NOW(),NOW())", [ids.material]);
  await db.query("INSERT INTO materials (id, code, name, unit, status, created_at, updated_at) VALUES ($1,'SET-CONNECTOR','Connector','piece','active',NOW(),NOW())", [ids.material2]);
  await db.query(`INSERT INTO warehouses (id, code, name, kind, active) VALUES
    ($1,'SET-MAINT','Maintenance','maintenance_stock',TRUE),($2,'SET-CUSTODY','Employee materials','custody',TRUE)`, [ids.maintenanceWarehouse, ids.custodyWarehouse]);
  await db.query(`INSERT INTO custody_accounts (id, employee_id, kind, status, opened_at, operation_id, warehouse_id) VALUES
    ($1,$3,'cash','active',NOW(),$4,NULL),($2,$3,'material','active',NOW(),$5,$6)`,
  [ids.cashAccount, ids.materialAccount, ids.employee, randomUUID(), randomUUID(), ids.custodyWarehouse]);
  await db.query(`INSERT INTO accounts (id, code, name, account_type, active, created_at) VALUES
    ($1,'SET-CASH','Treasury cash','asset',TRUE,NOW()),($2,'SET-ADV','Employee advances','asset',TRUE,NOW()),
    ($3,'SET-INV','Inventory','asset',TRUE,NOW())`, [ids.cashCode, ids.advanceAccount, ids.inventoryAccount]);
  await db.query(`INSERT INTO account_mappings (id, mapping_key, account_id, approved, updated_at) VALUES
    ($1,'treasury_cash',$2,TRUE,NOW()),($3,'employee_custody_advances',$4,TRUE,NOW()),($5,'inventory_materials',$6,TRUE,NOW())`,
  [ids.treasuryMapping, ids.cashCode, ids.advanceMapping, ids.advanceAccount, ids.inventoryMapping, ids.inventoryAccount]);
  await db.query("INSERT INTO accounting_periods (id, month, status, created_at) VALUES ($1,'2026-12','open',NOW())", [randomUUID()]);
  await db.query(`INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, status)
    VALUES ($1,'in','synthetic_opening',100000,'test',$2,$3,NOW(),'posted')`, [randomUUID(), randomUUID(), randomUUID()]);
  await db.query(`INSERT INTO custody_movements (id, custody_account_id, direction, amount_piasters, source_type, source_id, operation_id, occurred_at, created_by)
    VALUES ($1,$2,'in',10000,'test',$3,$4,NOW(),$5)`, [randomUUID(), ids.cashAccount, randomUUID(), randomUUID(), ids.admin]);
  await db.query(`INSERT INTO stock_movements (id, material_id, warehouse_id, movement_kind, quantity_delta, amount_piasters, source_type, source_id, operation_id, occurred_at, created_by)
    VALUES ($1,$2,$3,'purchase',10,10000,'test',$4,$5,NOW(),$6),($7,$2,$8,'transfer',10,10000,'test',$4,$9,NOW(),$6),
      ($10,$11,$3,'purchase',3,3000,'test',$4,$12,NOW(),$6),($13,$11,$8,'transfer',3,3000,'test',$4,$14,NOW(),$6)`,
  [randomUUID(), ids.material, ids.maintenanceWarehouse, randomUUID(), randomUUID(), ids.admin, randomUUID(), ids.custodyWarehouse, randomUUID(),
    randomUUID(), ids.material2, randomUUID(), randomUUID(), randomUUID()]);
  await db.query(`INSERT INTO custody_movements (id, custody_account_id, material_id, direction, quantity, amount_piasters, source_type, source_id, operation_id, occurred_at, created_by)
    VALUES ($1,$2,$3,'in',10,10000,'test',$4,$5,NOW(),$6),($7,$2,$8,'in',3,3000,'test',$4,$9,NOW(),$6)`,
  [randomUUID(), ids.materialAccount, ids.material, randomUUID(), randomUUID(), ids.admin, randomUUID(), ids.material2, randomUUID()]);
  return { db, ids };
}

test('custody settlement drafts review partial cash/material returns and post once without closing the account', async (t) => {
  const { db, ids } = await seedDatabase();
  t.after(() => db.close());
  const registry = getV3OperationRegistry();
  assert.equal(registry['custody.settlement.create']?.requiredPermission, 'finance.manage');
  assert.equal(registry['custody.settlement.post']?.requiredPermission, 'finance.manage');

  const cashDraftActor = actor(ids.admin);
  const cashDraftRequest = { custodyAccountId: ids.cashAccount, settlementDate: '2026-12-14', cashAmountPiasters: '2500', lines: [], notes: 'Partial cash return' };
  const cashDraft = await createCustodySettlementDraft(db, cashDraftActor, cashDraftRequest);
  assert.equal(cashDraft.status, 'applied');
  assert.equal((await createCustodySettlementDraft(db, cashDraftActor, cashDraftRequest)).duplicate, true);
  assert.equal((await db.query(`SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END),0)::text AS balance
    FROM custody_movements WHERE custody_account_id=$1`, [ids.cashAccount])).rows[0].balance, '10000');

  const materialDraftActor = actor(ids.admin);
  const materialDraftRequest = { custodyAccountId: ids.materialAccount, settlementDate: '2026-12-14', cashAmountPiasters: '0',
    lines: [{ materialId: ids.material, warehouseId: ids.maintenanceWarehouse, quantity: '4' },
      { materialId: ids.material2, warehouseId: ids.maintenanceWarehouse, quantity: '2' }] };
  const materialDraft = await createCustodySettlementDraft(db, materialDraftActor, materialDraftRequest);
  assert.equal(materialDraft.lines[0].amountPiasters, '4000');
  await assert.rejects(createCustodySettlementDraft(db, actor(ids.admin), {
    ...materialDraftRequest, lines: [{ ...materialDraftRequest.lines[0], quantity: '11' }]
  }), (error) => error.code === 'CUSTODY_MATERIAL_INSUFFICIENT');

  const cashPostActor = actor(ids.admin, cashDraft.settlementId);
  const cashPost = await postCustodySettlement(db, cashPostActor, { settlementId: cashDraft.settlementId });
  assert.equal(cashPost.accountClosed, false);
  assert.equal((await postCustodySettlement(db, cashPostActor, { settlementId: cashDraft.settlementId })).duplicate, true);
  const cashState = await db.query(`SELECT ca.status, COALESCE(SUM(CASE WHEN cm.direction='in' THEN cm.amount_piasters ELSE -cm.amount_piasters END),0)::text AS balance
    FROM custody_accounts ca JOIN custody_movements cm ON cm.custody_account_id=ca.id WHERE ca.id=$1 GROUP BY ca.status`, [ids.cashAccount]);
  assert.equal(cashState.rows[0].status, 'active');
  assert.equal(cashState.rows[0].balance, '7500');

  const materialPostActor = actor(ids.admin, materialDraft.settlementId);
  await postCustodySettlement(db, materialPostActor, { settlementId: materialDraft.settlementId });
  const materialPosition = await db.query(`SELECT SUM(quantity_delta)::text AS quantity,
    SUM(CASE WHEN quantity_delta>0 THEN amount_piasters ELSE -amount_piasters END)::text AS value
    FROM stock_movements WHERE material_id=$1 AND warehouse_id=$2`, [ids.material, ids.custodyWarehouse]);
  assert.equal(materialPosition.rows[0].quantity, '6.0000');
  assert.equal(materialPosition.rows[0].value, '6000');
  const returned = await db.query(`SELECT SUM(quantity_delta)::text AS quantity,
    SUM(CASE WHEN quantity_delta>0 THEN amount_piasters ELSE -amount_piasters END)::text AS value
    FROM stock_movements WHERE material_id=$1 AND warehouse_id=$2`, [ids.material, ids.maintenanceWarehouse]);
  assert.equal(returned.rows[0].quantity, '14.0000');
  assert.equal(returned.rows[0].value, '14000');
  const returnedSecond = await db.query(`SELECT SUM(quantity_delta)::text AS quantity,
    SUM(CASE WHEN quantity_delta>0 THEN amount_piasters ELSE -amount_piasters END)::text AS value
    FROM stock_movements WHERE material_id=$1 AND warehouse_id=$2`, [ids.material2, ids.maintenanceWarehouse]);
  assert.equal(returnedSecond.rows[0].quantity, '5.0000');
  assert.equal(returnedSecond.rows[0].value, '5000');
  assert.equal((await db.query('SELECT status FROM custody_accounts WHERE id=$1', [ids.materialAccount])).rows[0].status, 'active');
  assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM journal_entries WHERE source_type='custody_settlement'")).rows[0].count, 1);
});
