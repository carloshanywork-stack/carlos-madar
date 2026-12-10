import { pgExecutor, withTransaction } from '../../database/neon-executor.js';
import { recordAuditAsync } from '../audit.js';
import { assertCashAvailableNeon, insertTreasuryEntryNeon } from '../finance/neon-treasury.js';
import { getMaintenanceOrderNeon } from './neon-maintenance.js';
import { HttpError, allowOnlyKeys, nonNegativeInteger, optionalText, positiveId, requireObject } from '../http.js';

async function lockMaintenanceOrder(orderId, executor) {
  const order = await executor.queryOne(`SELECT id,order_code,status,petty_cash_disbursed_cents
    FROM maintenance_orders WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`, [orderId]);
  if (!order) throw new HttpError(404, 'Maintenance order was not found.');
  return order;
}

export async function issueMaintenanceConsumableNeon(orderIdValue, input, actorId = null, executor = pgExecutor) {
  const orderId = positiveId(orderIdValue, 'orderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['materialId', 'quantity', 'employeeId', 'cardId', 'notes']);
  const materialId = positiveId(body.materialId, 'materialId');
  const quantity = Number(body.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new HttpError(400, 'quantity must be a positive number.');
  const employeeId = body.employeeId === undefined || body.employeeId === null ? null : positiveId(body.employeeId, 'employeeId');
  const cardId = body.cardId === undefined || body.cardId === null ? null : positiveId(body.cardId, 'cardId');
  const notes = optionalText(body.notes, 'notes', { maxLength: 1000 });

  return withTransaction(executor, async (tx) => {
    const order = await lockMaintenanceOrder(orderId, tx);
    if (order.status === 'archived') throw new HttpError(409, 'Archived maintenance orders cannot receive consumables.');
    const material = await tx.queryOne(`SELECT id,stock,unit_cost_cents FROM materials
      WHERE id=$1 AND active=1 AND deleted_at IS NULL FOR UPDATE`, [materialId]);
    if (!material) throw new HttpError(404, 'Active material was not found.');
    const updated = await tx.execute('UPDATE materials SET stock=stock-$1 WHERE id=$2 AND stock >= $1', [quantity, materialId]);
    if (updated.rowCount === 0) throw new HttpError(409, 'Insufficient material stock for consumable issue.');
    const tag = `card:${cardId ?? 'order'} emp:${employeeId ?? 'none'}${notes ? ` ${notes}` : ''}`;
    const movement = await tx.queryOne(`INSERT INTO inventory_movements
      (material_id,kind,quantity,warehouse,unit_cost_cents,reference,source_type,source_id,notes,created_by)
      VALUES($1,'issue',$2,'main',$3,$4,'maintenance_custody',$5,$6,$7) RETURNING id`,
    [materialId, quantity, Number(material.unit_cost_cents), order.order_code, orderId, tag, actorId]);
    const movementId = Number(movement.id);
    await recordAuditAsync({ tx, actorId, action: 'issue_consumable', entityType: 'maintenance_order', entityId: orderId,
      newValues: { movement_id: movementId, material_id: materialId, quantity, card_id: cardId, employee_id: employeeId } });
    return { movementId, orderId, materialId, quantity, cardId, employeeId };
  });
}

export async function returnMaintenanceConsumableNeon(orderIdValue, input, actorId = null, executor = pgExecutor) {
  const orderId = positiveId(orderIdValue, 'orderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['materialId', 'quantity', 'employeeId', 'cardId', 'notes', 'movementId']);
  const materialId = positiveId(body.materialId, 'materialId');
  const quantity = Number(body.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new HttpError(400, 'quantity must be a positive number.');
  const employeeId = body.employeeId === undefined || body.employeeId === null ? null : positiveId(body.employeeId, 'employeeId');
  const cardId = body.cardId === undefined || body.cardId === null ? null : positiveId(body.cardId, 'cardId');
  const notes = optionalText(body.notes, 'notes', { maxLength: 1000 });

  return withTransaction(executor, async (tx) => {
    const order = await lockMaintenanceOrder(orderId, tx);
    const material = await tx.queryOne('SELECT id,unit_cost_cents FROM materials WHERE id=$1 FOR UPDATE', [materialId]);
    if (!material) throw new HttpError(404, 'Material was not found.');
    const movements = (await tx.query(`SELECT kind,quantity,notes FROM inventory_movements
      WHERE source_type='maintenance_custody' AND source_id=$1 AND material_id=$2 AND kind IN ('issue','return')`,
    [orderId, materialId])).filter((row) => {
      const expected = `card:${cardId ?? 'order'} emp:${employeeId ?? 'none'}`;
      return row.notes === expected || String(row.notes ?? '').startsWith(`${expected} `);
    });
    const issued = movements.reduce((sum, row) => sum + (row.kind === 'issue' ? Number(row.quantity) : 0), 0);
    const returned = movements.reduce((sum, row) => sum + (row.kind === 'return' ? Number(row.quantity) : 0), 0);
    const consumed = Number((await tx.queryOne(`SELECT COALESCE(SUM(quantity),0) AS quantity FROM rep_custody_operations
      WHERE order_id=$1 AND card_id IS NOT DISTINCT FROM $2 AND material_id=$3
        AND employee_id IS NOT DISTINCT FROM $4 AND action='consume'`, [orderId, cardId, materialId, employeeId])).quantity);
    const remaining = issued - returned - consumed;
    if (quantity > remaining + 1e-9) throw new HttpError(409, `Cannot return more than issued-not-returned (${remaining}).`);
    await tx.execute('UPDATE materials SET stock=stock+$1 WHERE id=$2', [quantity, materialId]);
    const tag = `card:${cardId ?? 'order'} emp:${employeeId ?? 'none'}${notes ? ` ${notes}` : ''}`;
    const movement = await tx.queryOne(`INSERT INTO inventory_movements
      (material_id,kind,quantity,warehouse,unit_cost_cents,reference,source_type,source_id,notes,created_by)
      VALUES($1,'return',$2,'main',$3,$4,'maintenance_custody',$5,$6,$7) RETURNING id`,
    [materialId, quantity, Number(material.unit_cost_cents ?? 0), order.order_code, orderId, tag, actorId]);
    const movementId = Number(movement.id);
    await recordAuditAsync({ tx, actorId, action: 'return_consumable', entityType: 'maintenance_order', entityId: orderId,
      newValues: { movement_id: movementId, material_id: materialId, quantity, card_id: cardId, employee_id: employeeId } });
    return { movementId, orderId, materialId, quantity, remainingAfter: remaining - quantity, cardId, employeeId };
  });
}

export async function disburseMaintenanceCustodyNeon(orderIdValue, input, actorId = null, executor = pgExecutor) {
  const orderId = positiveId(orderIdValue, 'orderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['amountCents', 'notes']);
  const amountCents = nonNegativeInteger(body.amountCents, 'amountCents');
  if (amountCents < 1) throw new HttpError(400, 'amountCents must be greater than zero.');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });

  return withTransaction(executor, async (tx) => {
    const order = await lockMaintenanceOrder(orderId, tx);
    if (order.status !== 'in_progress') {
      throw new HttpError(409, 'Maintenance custody can only be advanced while the order is in progress.');
    }
    const currentAmount = Number(order.petty_cash_disbursed_cents);
    if (!Number.isSafeInteger(currentAmount + amountCents)) {
      throw new HttpError(400, 'Maintenance custody exceeds the safe integer-cents range.');
    }
    // Serialize cash debits against every treasury writer, including the generic finance endpoint.
    await tx.execute('LOCK TABLE treasury_entries IN EXCLUSIVE MODE');
    await assertCashAvailableNeon(amountCents, tx);
    const nextAmount = currentAmount + amountCents;
    const treasuryEntryId = await insertTreasuryEntryNeon({ executor: tx, kind: 'expense',
      category: 'عهدة نقدية صيانة', amountCents, maintenanceOrderId: orderId,
      reference: order.order_code, notes, actorId });
    await tx.execute(`UPDATE maintenance_orders SET petty_cash_disbursed_cents=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2`,
      [nextAmount, orderId]);
    await recordAuditAsync({ tx, actorId, action: 'custody_advance', entityType: 'maintenance_order', entityId: orderId,
      oldValues: { petty_cash_disbursed_cents: currentAmount },
      newValues: { petty_cash_disbursed_cents: nextAmount, advance_cents: amountCents, treasury_entry_id: treasuryEntryId } });
    return getMaintenanceOrderNeon(orderId, tx);
  });
}
