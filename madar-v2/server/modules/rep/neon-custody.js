import { createHash } from 'node:crypto';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, allowOnlyKeys, optionalText, positiveId, requireObject, requireText } from '../http.js';

function operationUuid(value) {
  const uuid = requireText(value, 'operationId', { maxLength: 36 }).toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid)) {
    throw new HttpError(400, 'operationId must be a valid UUID.');
  }
  return uuid;
}

function parseCustodyTag(notes) {
  const match = /^card:(order|\d+) emp:(none|\d+)(?: |$)/.exec(String(notes ?? ''));
  return match ? {
    cardId: match[1] === 'order' ? null : Number(match[1]),
    employeeId: match[2] === 'none' ? null : Number(match[2]),
  } : null;
}

async function employeeForRep(repUserId, executor) {
  const row = await executor.queryOne(`SELECT id FROM employees
    WHERE user_id = $1 AND active = 1 AND deleted_at IS NULL ORDER BY id LIMIT 1`, [repUserId]);
  return row ? Number(row.id) : null;
}

async function custodyBalance({ repUserId, employeeId, orderId, cardId, materialId }, executor) {
  const rows = await executor.query(`SELECT kind, quantity, notes FROM inventory_movements
    WHERE source_type = 'maintenance_custody' AND source_id = $1 AND material_id = $2
      AND kind IN ('issue', 'return')`, [orderId, materialId]);
  const movements = rows.filter((row) => {
    const tag = parseCustodyTag(row.notes);
    return tag?.employeeId === employeeId && tag.cardId === cardId;
  });
  const issued = movements.reduce((sum, row) => sum + (row.kind === 'issue' ? Number(row.quantity) : 0), 0);
  const returned = movements.reduce((sum, row) => sum + (row.kind === 'return' ? Number(row.quantity) : 0), 0);
  const consumed = Number((await executor.queryOne(`SELECT COALESCE(SUM(quantity), 0) AS quantity
    FROM rep_custody_operations WHERE rep_user_id = $1 AND order_id = $2
      AND card_id IS NOT DISTINCT FROM $3 AND material_id = $4 AND employee_id = $5 AND action = 'consume'`,
  [repUserId, orderId, cardId, materialId, employeeId])).quantity);
  return Math.max(0, issued - returned - consumed);
}

export async function getRepMaintenanceCustodyNeon(rep, executor = pgExecutor) {
  const repUserId = positiveId(rep?.id, 'repId');
  const employeeId = await employeeForRep(repUserId, executor);
  if (!employeeId) return { success: true, items: [] };

  const movements = await executor.query(`SELECT movement.source_id AS "orderId", order_record.order_code AS "orderCode",
      movement.material_id AS "materialId", material.name AS "materialName", material.unit,
      movement.notes, movement.kind, movement.quantity, movement.created_at AS "createdAt"
    FROM inventory_movements movement
    JOIN maintenance_order_reps assignment ON assignment.order_id = movement.source_id AND assignment.user_id = $1
    JOIN maintenance_orders order_record ON order_record.id = movement.source_id
    JOIN materials material ON material.id = movement.material_id
    WHERE movement.source_type = 'maintenance_custody' AND movement.kind IN ('issue', 'return')
      AND order_record.deleted_at IS NULL`, [repUserId]);
  const groups = new Map();
  for (const movement of movements) {
    const tag = parseCustodyTag(movement.notes);
    if (tag?.employeeId !== employeeId) continue;
    const key = `${movement.orderId}:${tag.cardId ?? 'order'}:${movement.materialId}`;
    const current = groups.get(key) ?? {
      orderId: Number(movement.orderId), orderCode: movement.orderCode,
      cardId: tag.cardId, materialId: Number(movement.materialId),
      materialName: movement.materialName, unit: movement.unit,
      issuedQuantity: 0, returnedQuantity: 0, lastMovementAt: toIsoString(movement.createdAt),
    };
    if (movement.kind === 'issue') current.issuedQuantity += Number(movement.quantity);
    else current.returnedQuantity += Number(movement.quantity);
    const createdAt = toIsoString(movement.createdAt);
    if (String(createdAt) > String(current.lastMovementAt)) current.lastMovementAt = createdAt;
    groups.set(key, current);
  }

  const items = [];
  for (const item of groups.values()) {
    const consumedQuantity = Number((await executor.queryOne(`SELECT COALESCE(SUM(quantity), 0) AS quantity
      FROM rep_custody_operations WHERE rep_user_id = $1 AND order_id = $2
        AND card_id IS NOT DISTINCT FROM $3 AND material_id = $4 AND employee_id = $5 AND action = 'consume'`,
    [repUserId, item.orderId, item.cardId, item.materialId, employeeId])).quantity);
    const availableQuantity = Math.max(0, item.issuedQuantity - item.returnedQuantity - consumedQuantity);
    if (availableQuantity > 1e-9) items.push({ ...item, consumedQuantity, availableQuantity });
  }
  items.sort((left, right) => left.orderCode.localeCompare(right.orderCode, 'ar')
    || left.materialName.localeCompare(right.materialName, 'ar'));
  return { success: true, items };
}

export async function syncRepMaintenanceCustodyNeon(rep, input, executor = pgExecutor) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['operationId', 'action', 'orderId', 'cardId', 'materialId', 'quantity', 'notes']);
  const repUserId = positiveId(rep?.id, 'repId');
  const operationId = operationUuid(body.operationId);
  const action = requireText(body.action, 'action', { maxLength: 16 }).toLowerCase();
  if (!['consume', 'return'].includes(action)) throw new HttpError(400, 'action must be consume or return.');
  const orderId = positiveId(body.orderId, 'orderId');
  const cardId = body.cardId === undefined || body.cardId === null ? null : positiveId(body.cardId, 'cardId');
  const materialId = positiveId(body.materialId, 'materialId');
  const quantity = Number(body.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new HttpError(400, 'quantity must be a positive number.');
  const notes = optionalText(body.notes, 'notes', { maxLength: 1000 });
  const payload = { action, orderId, cardId, materialId, quantity, notes };
  const payloadSha256 = createHash('sha256').update(JSON.stringify(payload)).digest('hex');

  return withTransaction(executor, async (tx) => {
    const existing = await tx.queryOne(`SELECT rep_user_id, payload_sha256, response_json
      FROM rep_custody_operations WHERE operation_id = $1`, [operationId]);
    if (existing) {
      if (Number(existing.rep_user_id) !== repUserId || existing.payload_sha256 !== payloadSha256) {
        throw new HttpError(409, 'operationId is already bound to a different representative or payload.');
      }
      return { ...JSON.parse(existing.response_json), idempotent: true };
    }

    const employeeId = await employeeForRep(repUserId, tx);
    if (!employeeId) throw new HttpError(409, 'No active employee profile is linked to this representative.');
    const order = await tx.queryOne(`SELECT order_record.id, order_record.order_code, order_record.status
      FROM maintenance_orders order_record
      JOIN maintenance_order_reps assignment ON assignment.order_id = order_record.id AND assignment.user_id = $1
      WHERE order_record.id = $2 AND order_record.deleted_at IS NULL FOR UPDATE OF order_record`, [repUserId, orderId]);
    if (!order) throw new HttpError(404, 'Assigned maintenance order was not found.');
    if (order.status === 'archived') throw new HttpError(409, 'Archived maintenance orders cannot change custody.');
    if (cardId !== null && !await tx.queryOne(`SELECT 1 FROM maintenance_cards
      WHERE id = $1 AND order_id = $2 AND deleted_at IS NULL`, [cardId, orderId])) {
      throw new HttpError(404, 'Maintenance card was not found on this order.');
    }
    const material = await tx.queryOne(`SELECT id, stock, unit_cost_cents FROM materials
      WHERE id = $1 AND active = 1 AND deleted_at IS NULL FOR UPDATE`, [materialId]);
    if (!material) throw new HttpError(404, 'Active material was not found.');

    const availableQuantity = await custodyBalance({ repUserId, employeeId, orderId, cardId, materialId }, tx);
    if (quantity > availableQuantity + 1e-9) {
      throw new HttpError(409, `Quantity exceeds assigned custody available (${availableQuantity}).`);
    }

    let movementId = null;
    if (action === 'return') {
      const issueRows = await tx.query(`SELECT kind, quantity, notes FROM inventory_movements
        WHERE source_type = 'maintenance_custody' AND source_id = $1 AND material_id = $2
          AND kind IN ('issue', 'return')`, [orderId, materialId]);
      const matched = issueRows.filter((row) => {
        const tag = parseCustodyTag(row.notes);
        return tag?.employeeId === employeeId && tag.cardId === cardId;
      });
      const issued = matched.reduce((sum, row) => sum + (row.kind === 'issue' ? Number(row.quantity) : 0), 0);
      const returned = matched.reduce((sum, row) => sum + (row.kind === 'return' ? Number(row.quantity) : 0), 0);
      const consumed = Number((await tx.queryOne(`SELECT COALESCE(SUM(quantity), 0) AS quantity
        FROM rep_custody_operations WHERE order_id = $1 AND card_id IS NOT DISTINCT FROM $2
          AND material_id = $3 AND employee_id = $4 AND action = 'consume'`, [orderId, cardId, materialId, employeeId])).quantity);
      const remaining = issued - returned - consumed;
      if (quantity > remaining + 1e-9) throw new HttpError(409, `Cannot return more than issued-not-returned (${remaining}).`);

      const movement = await tx.queryOne(`INSERT INTO inventory_movements
        (material_id, kind, quantity, warehouse, unit_cost_cents, reference, source_type, source_id, notes, created_by)
        VALUES ($1, 'return', $2, 'main', $3, $4, 'maintenance_custody', $5, $6, $7) RETURNING id`,
      [materialId, quantity, Number(material.unit_cost_cents ?? 0), order.order_code, orderId,
        `card:${cardId ?? 'order'} emp:${employeeId} rep-operation:${operationId}${notes ? ` ${notes}` : ''}`, repUserId]);
      movementId = Number(movement.id);
      await tx.execute('UPDATE materials SET stock = stock + $1 WHERE id = $2', [quantity, materialId]);
      await recordAuditAsync({ tx, actorId: repUserId, action: 'return_consumable', entityType: 'maintenance_order', entityId: orderId,
        newValues: { movement_id: movementId, material_id: materialId, quantity, card_id: cardId, employee_id: employeeId } });
    }

    const response = {
      success: true, operationId, action, orderId, orderCode: order.order_code,
      cardId, materialId, quantity, movementId,
      remainingQuantity: availableQuantity - quantity,
    };
    await tx.execute(`INSERT INTO rep_custody_operations
      (operation_id, rep_user_id, action, payload_sha256, order_id, card_id, material_id,
        employee_id, quantity, movement_id, response_json)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [operationId, repUserId, action, payloadSha256, orderId, cardId, materialId,
      employeeId, quantity, movementId, JSON.stringify(response)]);
    await recordAuditAsync({ tx, actorId: repUserId, action: `rep_custody_${action}`, entityType: 'maintenance_order', entityId: orderId,
      newValues: { operation_id: operationId, card_id: cardId, material_id: materialId, quantity, movement_id: movementId } });
    return response;
  });
}
