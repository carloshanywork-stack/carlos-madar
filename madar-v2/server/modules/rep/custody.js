import { createHash } from 'node:crypto';
import { db } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import { HttpError, allowOnlyKeys, optionalText, positiveId, requireObject, requireText } from '../http.js';
import { issueMaintenanceConsumable, returnMaintenanceConsumable } from '../maintenance/service.js';

function operationUuid(value) {
  const uuid = requireText(value, 'operationId', { maxLength: 36 }).toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid)) {
    throw new HttpError(400, 'operationId must be a valid UUID.');
  }
  return uuid;
}

function parseCustodyTag(notes) {
  const match = /^card:(order|\d+) emp:(none|\d+)(?: |$)/.exec(String(notes ?? ''));
  return match ? { cardId: match[1] === 'order' ? null : Number(match[1]), employeeId: match[2] === 'none' ? null : Number(match[2]) } : null;
}

function employeeForRep(repUserId, database) {
  return database.prepare(`SELECT id FROM employees WHERE user_id = ? AND active = 1 AND deleted_at IS NULL`).get(repUserId)?.id ?? null;
}

function assignedOrder(repUserId, orderId, database) {
  return database.prepare(`SELECT order_record.id, order_record.order_code, order_record.status
    FROM maintenance_orders order_record
    JOIN maintenance_order_reps assignment ON assignment.order_id = order_record.id AND assignment.user_id = ?
    WHERE order_record.id = ? AND order_record.deleted_at IS NULL`).get(repUserId, orderId) ?? null;
}

function custodyBalance({ repUserId, employeeId, orderId, cardId, materialId }, database) {
  const movements = database.prepare(`SELECT kind, quantity, notes FROM inventory_movements
    WHERE source_type = 'maintenance_custody' AND source_id = ? AND material_id = ? AND kind IN ('issue', 'return')`)
    .all(orderId, materialId)
    .filter((movement) => {
      const tag = parseCustodyTag(movement.notes);
      return tag?.employeeId === employeeId && tag.cardId === cardId;
    });
  const issued = movements.reduce((sum, movement) => sum + (movement.kind === 'issue' ? Number(movement.quantity) : 0), 0);
  const returned = movements.reduce((sum, movement) => sum + (movement.kind === 'return' ? Number(movement.quantity) : 0), 0);
  const consumed = Number(database.prepare(`SELECT COALESCE(SUM(quantity), 0) AS quantity
    FROM rep_custody_operations
    WHERE rep_user_id = ? AND order_id = ? AND card_id IS ? AND material_id = ? AND employee_id = ? AND action = 'consume'`)
    .get(repUserId, orderId, cardId, materialId, employeeId).quantity);
  return Math.max(0, issued - returned - consumed);
}

export function getRepMaintenanceCustody(rep, database = db) {
  const repUserId = positiveId(rep?.id, 'repId');
  const employeeId = employeeForRep(repUserId, database);
  if (!employeeId) return { success: true, items: [] };

  const movements = database.prepare(`SELECT movement.source_id AS orderId, order_record.order_code AS orderCode,
      movement.material_id AS materialId, material.name AS materialName, material.unit AS unit,
      movement.notes, movement.kind, movement.quantity, movement.created_at AS createdAt
    FROM inventory_movements movement
    JOIN maintenance_order_reps assignment ON assignment.order_id = movement.source_id AND assignment.user_id = ?
    JOIN maintenance_orders order_record ON order_record.id = movement.source_id
    JOIN materials material ON material.id = movement.material_id
    WHERE movement.source_type = 'maintenance_custody' AND movement.kind IN ('issue', 'return')
      AND order_record.deleted_at IS NULL`).all(repUserId);
  const groups = new Map();
  for (const movement of movements) {
    const tag = parseCustodyTag(movement.notes);
    if (tag?.employeeId !== employeeId) continue;
    const key = `${movement.orderId}:${tag.cardId ?? 'order'}:${movement.materialId}`;
    const current = groups.get(key) ?? {
      orderId: Number(movement.orderId), orderCode: movement.orderCode,
      cardId: tag.cardId, materialId: Number(movement.materialId),
      materialName: movement.materialName, unit: movement.unit,
      issuedQuantity: 0, returnedQuantity: 0, lastMovementAt: movement.createdAt,
    };
    if (movement.kind === 'issue') current.issuedQuantity += Number(movement.quantity);
    else current.returnedQuantity += Number(movement.quantity);
    if (String(movement.createdAt) > String(current.lastMovementAt)) current.lastMovementAt = movement.createdAt;
    groups.set(key, current);
  }

  const items = [...groups.values()].map((item) => {
    const consumedQuantity = Number(database.prepare(`SELECT COALESCE(SUM(quantity), 0) AS quantity
      FROM rep_custody_operations WHERE rep_user_id = ? AND order_id = ? AND card_id IS ?
        AND material_id = ? AND employee_id = ? AND action = 'consume'`)
      .get(repUserId, item.orderId, item.cardId, item.materialId, employeeId).quantity);
    return { ...item, consumedQuantity,
      availableQuantity: Math.max(0, item.issuedQuantity - item.returnedQuantity - consumedQuantity) };
  }).filter((item) => item.availableQuantity > 1e-9)
    .sort((left, right) => left.orderCode.localeCompare(right.orderCode, 'ar') || left.materialName.localeCompare(right.materialName, 'ar'));
  return { success: true, items };
}

export function syncRepMaintenanceCustody(rep, input, database = db) {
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

  return database.transaction(() => {
    const existing = database.prepare('SELECT rep_user_id, payload_sha256, response_json FROM rep_custody_operations WHERE operation_id = ?')
      .get(operationId);
    if (existing) {
      if (Number(existing.rep_user_id) !== repUserId || existing.payload_sha256 !== payloadSha256) {
        throw new HttpError(409, 'operationId is already bound to a different representative or payload.');
      }
      return { ...JSON.parse(existing.response_json), idempotent: true };
    }

    const employeeId = employeeForRep(repUserId, database);
    if (!employeeId) throw new HttpError(409, 'No active employee profile is linked to this representative.');
    const order = assignedOrder(repUserId, orderId, database);
    if (!order) throw new HttpError(404, 'Assigned maintenance order was not found.');
    if (order.status === 'archived') throw new HttpError(409, 'Archived maintenance orders cannot change custody.');
    if (cardId !== null && !database.prepare(`SELECT 1 FROM maintenance_cards
      WHERE id = ? AND order_id = ? AND deleted_at IS NULL`).get(cardId, orderId)) {
      throw new HttpError(404, 'Maintenance card was not found on this order.');
    }
    const material = database.prepare('SELECT id FROM materials WHERE id = ? AND active = 1 AND deleted_at IS NULL').get(materialId);
    if (!material) throw new HttpError(404, 'Active material was not found.');

    const availableQuantity = custodyBalance({ repUserId, employeeId, orderId, cardId, materialId }, database);
    if (quantity > availableQuantity + 1e-9) {
      throw new HttpError(409, `Quantity exceeds assigned custody available (${availableQuantity}).`);
    }

    let movementId = null;
    if (action === 'return') {
      const returned = returnMaintenanceConsumable(orderId,
        { materialId, quantity, employeeId, cardId, notes: `rep-operation:${operationId}${notes ? ` ${notes}` : ''}` },
        repUserId, database);
      movementId = returned.movementId;
    }

    const response = {
      success: true, operationId, action, orderId, orderCode: order.order_code,
      cardId, materialId, quantity, movementId,
      remainingQuantity: action === 'consume' ? availableQuantity - quantity : availableQuantity - quantity,
    };
    database.prepare(`INSERT INTO rep_custody_operations
      (operation_id, rep_user_id, action, payload_sha256, order_id, card_id, material_id,
        employee_id, quantity, movement_id, response_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(operationId, repUserId, action, payloadSha256, orderId, cardId, materialId,
        employeeId, quantity, movementId, JSON.stringify(response));
    recordAudit({ database, actorId: repUserId, action: `rep_custody_${action}`, entityType: 'maintenance_order', entityId: orderId,
      newValues: { operation_id: operationId, card_id: cardId, material_id: materialId, quantity, movement_id: movementId } });
    return response;
  }).immediate();
}

export function getRepCustodyBalanceForTest(input, database = db) {
  return custodyBalance(input, database);
}
