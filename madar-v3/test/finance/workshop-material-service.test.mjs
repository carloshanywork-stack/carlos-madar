import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { allocateWorkshopMaterialCost, createWorkshopMaterialPurchase } from '../../src/finance/workshop-material-service.mjs';
import { createManualOffcut, reserveOffcut } from '../../src/finance/offcut-service.mjs';
import { confirmOffcutCut } from '../../src/workshop/offcut-cut-service.mjs';
import { postOffcutCutCost } from '../../src/workshop/offcut-cost-review-service.mjs';
import { getInventoryOverview } from '../../src/finance/inventory-query-service.mjs';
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
    admin: randomUUID(), worker: randomUUID(), department: randomUUID(), employee: randomUUID(), material: randomUUID(), offcutWarehouse: randomUUID(),
    quote: randomUUID(), quoteVersion: randomUUID(), quoteItem: randomUUID(), order: randomUUID(),
    costCenter: randomUUID(), treasury: randomUUID(), custodyAdvance: randomUUID(), inventory: randomUUID(), unallocated: randomUUID(), consumption: randomUUID(),
    cashCustody: randomUUID(), treasuryMapping: randomUUID(), advanceMapping: randomUUID(), unallocatedMapping: randomUUID(), consumptionMapping: randomUUID()
  };
  await db.query("INSERT INTO users (id, login, login_key, password_hash, status, created_at, updated_at) VALUES ($1,'workshop.admin','workshop.admin','synthetic-only','active',NOW(),NOW())", [ids.admin]);
  await db.query("INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1,'WORKSHOP','Workshop',NOW(),NOW())", [ids.department]);
  await db.query("INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at) VALUES ($1,$2,'WS-1','Synthetic Workshop Employee','active',NOW(),NOW())", [ids.employee, ids.department]);
  await db.query("INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at) VALUES ($1,$2,'workshop.worker','workshop.worker','synthetic-only','active',NOW(),NOW())", [ids.worker, ids.employee]);
  await db.query("INSERT INTO materials (id, code, name, unit, status, created_at, updated_at) VALUES ($1,'ACRYLIC-SHEET','Acrylic sheet','piece','active',NOW(),NOW())", [ids.material]);
  await db.query("INSERT INTO quotations (id, display_number, status, created_at) VALUES ($1,'Q-WS-1','approved',NOW())", [ids.quote]);
  await db.query("INSERT INTO quote_versions (id, quotation_id, version, status, created_at) VALUES ($1,$2,1,'approved',NOW())", [ids.quoteVersion, ids.quote]);
  await db.query("INSERT INTO quote_items (id, quote_version_id, description, quantity, selling_price_piasters, display_position) VALUES ($1,$2,'Synthetic sign',1,50000,0)", [ids.quoteItem, ids.quoteVersion]);
  await db.query("INSERT INTO item_components (id, quote_item_id, material_id, dimensions, quantity, unit, display_position) VALUES ($1,$2,$3,'{}',1,'piece',0)", [randomUUID(), ids.quoteItem, ids.material]);
  await db.query("INSERT INTO workshop_orders (id, approved_quote_version_id, responsible_employee_id, display_number, status, accepted_scope, approved_at) VALUES ($1,$2,$3,'WO-WS-1','approved','{}',NOW())", [ids.order, ids.quoteVersion, ids.employee]);
  await db.query("INSERT INTO warehouses (id, code, name, kind, active) VALUES ($1,'WS-OFFCUTS','Workshop offcuts','offcuts',TRUE)", [ids.offcutWarehouse]);
  await db.query("INSERT INTO cost_centers (id, code, name, active) VALUES ($1,'WORKSHOP','Workshop',TRUE)", [ids.costCenter]);
  await db.query("INSERT INTO custody_accounts (id, employee_id, kind, status, opened_at, operation_id) VALUES ($1,$2,'cash','active',NOW(),$3)", [ids.cashCustody, ids.employee, randomUUID()]);
  await db.query(`INSERT INTO accounts (id, code, name, account_type, active, created_at) VALUES
    ($1,'WS-TREASURY','Treasury cash','asset',TRUE,NOW()),($2,'WS-ADVANCE','Employee advances','asset',TRUE,NOW()),
    ($3,'WS-INVENTORY','Inventory materials','asset',TRUE,NOW()),($4,'WS-UNALLOCATED','Workshop materials unallocated','asset',TRUE,NOW()),
    ($5,'WS-CONSUMPTION','Workshop consumption','expense',TRUE,NOW())`,
  [ids.treasury, ids.custodyAdvance, ids.inventory, ids.unallocated, ids.consumption]);
  await db.query(`INSERT INTO account_mappings (id, mapping_key, account_id, approved, updated_at) VALUES
    ($1,'treasury_cash',$2,TRUE,NOW()),($3,'employee_custody_advances',$4,TRUE,NOW()),
    ($5,'inventory_materials',$6,TRUE,NOW()),($7,'workshop_materials_unallocated',$8,TRUE,NOW()),
    ($9,'workshop_material_consumption',$10,TRUE,NOW())`,
  [ids.treasuryMapping, ids.treasury, ids.advanceMapping, ids.custodyAdvance, randomUUID(), ids.inventory,
    ids.unallocatedMapping, ids.unallocated, ids.consumptionMapping, ids.consumption]);
  await db.query("INSERT INTO accounting_periods (id, month, status, created_at) VALUES ($1,'2026-12','open',NOW())", [randomUUID()]);
  await db.query("INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, status) VALUES ($1,'in','synthetic_opening',50000,'test',$2,$3,NOW(),'posted')", [randomUUID(), randomUUID(), randomUUID()]);
  await db.query("INSERT INTO custody_movements (id, custody_account_id, direction, amount_piasters, source_type, source_id, operation_id, occurred_at, created_by) VALUES ($1,$2,'in',5000,'synthetic_opening',$3,$4,NOW(),$5)", [randomUUID(), ids.cashCustody, randomUUID(), randomUUID(), ids.admin]);
  return { db, ids };
}

test('workshop purchases update actual price without sheet stock and cost allocations consume the unallocated pool once', async (t) => {
  const { db, ids } = await seedDatabase();
  t.after(() => db.close());
  const registry = getV3OperationRegistry();
  assert.equal(registry['workshop.material-purchase.create']?.requiredPermission, 'finance.manage');
  assert.equal(registry['workshop.material-cost.allocate']?.requiredPermission, 'finance.manage');
  assert.equal(registry['workshop.offcut.cost.post']?.requiredPermission, 'finance.manage');

  const treasuryPurchaseActor = actor(ids.admin);
  const treasuryPurchase = {
    materialId: ids.material, quantity: '2', unit: 'piece', totalPiasters: '10000',
    purchaseDate: '2026-12-14', paidFrom: 'treasury', reason: 'Synthetic workshop sheet purchase'
  };
  const purchase = await createWorkshopMaterialPurchase(db, treasuryPurchaseActor, treasuryPurchase);
  assert.equal(purchase.totalPiasters, '10000');
  assert.equal(purchase.unitCostPiasters, '5000');
  assert.equal(purchase.unallocatedPiasters, '10000');
  assert.equal(purchase.stockQuantityChanged, false);
  assert.equal((await createWorkshopMaterialPurchase(db, treasuryPurchaseActor, treasuryPurchase)).duplicate, true);
  await assert.rejects(createWorkshopMaterialPurchase(db, treasuryPurchaseActor, { ...treasuryPurchase, totalPiasters: '10001' }),
    (error) => error.code === 'WORKSHOP_MATERIAL_OPERATION_ID_REUSED');
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM stock_movements')).rows[0].count, 0);
  assert.equal((await db.query("SELECT SUM(amount_piasters)::text AS amount FROM treasury_entries WHERE direction='out'")).rows[0].amount, '10000');
  assert.equal((await db.query("SELECT price_piasters::text AS price FROM material_prices WHERE material_id=$1 AND price_kind='actual'", [ids.material])).rows[0].price, '5000');

  const allocationActor = actor(ids.admin);
  const allocationRequest = {
    purchaseId: purchase.purchaseId, workshopOrderId: ids.order, quantity: '0.5',
    allocationDate: '2026-12-14', costCenterId: ids.costCenter, reason: 'Synthetic consumed half sheet'
  };
  const firstAllocation = await allocateWorkshopMaterialCost(db, allocationActor, allocationRequest);
  assert.equal(firstAllocation.amountPiasters, '2500');
  assert.equal(firstAllocation.unallocatedPiasters, '7500');
  assert.equal((await allocateWorkshopMaterialCost(db, allocationActor, allocationRequest)).duplicate, true);
  await assert.rejects(allocateWorkshopMaterialCost(db, allocationActor, { ...allocationRequest, costCenterId: null }),
    (error) => error.code === 'WORKSHOP_COST_OPERATION_ID_REUSED');
  await assert.rejects(allocateWorkshopMaterialCost(db, actor(ids.admin), { ...allocationRequest, quantity: '1.6' }),
    (error) => error.code === 'WORKSHOP_QUANTITY_UNALLOCATED_INSUFFICIENT');

  const finalAllocation = await allocateWorkshopMaterialCost(db, actor(ids.admin), { ...allocationRequest, quantity: '1.5', reason: 'Synthetic remainder consumed' });
  assert.equal(finalAllocation.amountPiasters, '7500');
  assert.equal(finalAllocation.unallocatedPiasters, '0');
  assert.equal((await db.query('SELECT SUM(amount_piasters)::text AS total FROM workshop_material_cost_allocations WHERE purchase_id=$1', [purchase.purchaseId])).rows[0].total, '10000');

  const custodyPurchase = await createWorkshopMaterialPurchase(db, actor(ids.admin), {
    materialId: ids.material, quantity: '1', unit: 'piece', totalPiasters: '3600',
    purchaseDate: '2026-12-14', paidFrom: 'custody', custodyAccountId: ids.cashCustody, reason: 'Synthetic purchase from employee cash custody'
  });
  assert.equal(custodyPurchase.stockQuantityChanged, false);
  assert.equal((await db.query(`SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END),0)::text AS balance
    FROM custody_movements WHERE custody_account_id=$1 AND material_id IS NULL`, [ids.cashCustody])).rows[0].balance, '1400');
  assert.equal((await db.query("SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END),0)::text AS balance FROM treasury_entries WHERE status='posted'")).rows[0].balance, '40000');

  const offcutPurchase = await createWorkshopMaterialPurchase(db, actor(ids.admin), {
    materialId: ids.material, quantity: '1', unit: 'piece', totalPiasters: '10000',
    purchaseDate: '2026-12-14', paidFrom: 'treasury', reason: 'Synthetic board allocated to a usable remainder'
  });
  const offcut = await createManualOffcut(db, actor(ids.admin), {
    materialId: ids.material, warehouseId: ids.offcutWarehouse, widthMm: '100', lengthMm: '200', thicknessMm: '18',
    bookValuePiasters: '5000', sourcePurchaseId: offcutPurchase.purchaseId, sourceQuantity: '0.5',
    quality: 'usable', reason: 'Half of a synthetic purchased sheet remains usable', color: 'clear', orientation: 'grain-long'
  });
  assert.equal(offcut.sourcePurchaseId, offcutPurchase.purchaseId);
  assert.equal((await db.query(`SELECT SUM(amount_piasters)::text AS value FROM workshop_material_cost_allocations
    WHERE purchase_id=$1 AND status='posted'`, [offcutPurchase.purchaseId])).rows[0].value, '5000');
  await db.query("UPDATE workshop_orders SET status='in_progress' WHERE id=$1", [ids.order]);
  const reservation = await reserveOffcut(db, actor(ids.admin), {
    offcutId: offcut.offcutId, workshopOrderId: ids.order, requiredWidthMm: '50', requiredLengthMm: '100',
    requiredThicknessMm: '18', expectedVersion: 1
  });
  const worker = { userId: ids.worker, employeeId: ids.employee, entityId: reservation.allocationId,
    operationId: randomUUID(), role: 'operations', requiredPermission: 'workshop.production' };
  const cutRequest = { allocationId: reservation.allocationId, actualWidthMm: '50', actualLengthMm: '100',
    actualRotation: false, remainderDisposition: 'usable', remainderSide: 'right', expectedVersion: 2 };
  const cut = await confirmOffcutCut(db, worker, cutRequest);
  assert.equal(cut.costStatus, 'pending');
  assert.equal(Object.hasOwn(cut, 'consumedValuePiasters'), false);
  const cutConfirmationId = (await db.query('SELECT id FROM offcut_cut_confirmations WHERE allocation_id=$1', [reservation.allocationId])).rows[0].id;
  const reviewActor = actor(ids.admin, cutConfirmationId);
  const reviewRequest = { confirmationId: cutConfirmationId };
  const postedCost = await postOffcutCutCost(db, reviewActor, reviewRequest);
  assert.equal(postedCost.costStatus, 'posted');
  assert.equal((await postOffcutCutCost(db, reviewActor, reviewRequest)).duplicate, true);
  const activeAllocations = await db.query(`SELECT allocation_kind, SUM(amount_piasters)::text AS amount, SUM(quantity)::text AS quantity
    FROM workshop_material_cost_allocations WHERE purchase_id=$1 AND status='posted' GROUP BY allocation_kind ORDER BY allocation_kind`, [offcutPurchase.purchaseId]);
  assert.deepEqual(activeAllocations.rows.map((row) => [row.allocation_kind, row.amount, row.quantity]), [
    ['consumption', '2500', '0.2500'], ['offcut', '2500', '0.2500']
  ]);
  assert.equal((await db.query('SELECT cost_status FROM offcut_cut_confirmations WHERE id=$1', [cutConfirmationId])).rows[0].cost_status, 'posted');

  const overview = await getInventoryOverview(db, { role: 'admin', appCode: 'web', online: true,
    permissionCodes: ['finance.manage'], userId: ids.admin, deviceId: randomUUID() });
  const listedPurchase = overview.workshopMaterialPurchases.find((row) => row.id === purchase.purchaseId);
  assert.equal(listedPurchase.allocatedPiasters, '10000');
  assert.equal(listedPurchase.unallocatedPiasters, '0');
  assert.equal(overview.offcutCutConfirmations.find((row) => row.id === cutConfirmationId).costStatus, 'posted');
  const journal = await db.query(`SELECT SUM(jl.debit_piasters)::text AS debits, SUM(jl.credit_piasters)::text AS credits
    FROM journal_entries je JOIN journal_lines jl ON jl.journal_entry_id=je.id
    WHERE je.source_type IN ('workshop_material_purchase','workshop_material_consumption')`);
  assert.equal(journal.rows[0].debits, journal.rows[0].credits);
});
