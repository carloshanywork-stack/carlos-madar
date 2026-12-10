import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import {
  allowOnlyKeys,
  HttpError,
  optionalText,
  positiveId,
  requireObject,
} from '../http.js';

const MAX_QUANTITY = 1_000_000_000_000;

function countedQuantity(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_QUANTITY) {
    throw new HttpError(400, `${label} must be a non-negative finite quantity.`);
  }
  return value;
}

async function findSessionNeon(sessionId, executor) {
  const id = positiveId(sessionId, 'stockCountId');
  const session = await executor.queryOne('SELECT * FROM stock_count_sessions WHERE id = $1', [id]);
  if (!session) throw new HttpError(404, 'Stock-count session was not found.');
  return {
    ...session,
    id: Number(session.id),
    started_by: session.started_by === null ? null : Number(session.started_by),
    closed_by: session.closed_by === null ? null : Number(session.closed_by),
    started_at: toIsoString(session.started_at),
    closed_at: toIsoString(session.closed_at),
  };
}

async function readSessionNeon(sessionId, executor) {
  const session = await findSessionNeon(sessionId, executor);
  const [main, offcuts] = await Promise.all([
    executor.query(
      `SELECT line.id AS line_id, line.material_id, material.code AS material_code,
         material.name AS material_name, material.unit, line.snapshot_quantity,
         line.system_quantity_at_reconcile, line.counted_quantity, line.variance_quantity
       FROM stock_count_lines line
       JOIN materials material ON material.id = line.material_id
       WHERE line.session_id = $1 AND line.item_type = 'main'
       ORDER BY lower(material.code), material.id`,
      [session.id],
    ),
    executor.query(
      `SELECT line.id AS line_id, line.offcut_id, offcut.material_id,
         material.code AS material_code, offcut.name, offcut.dimensions, offcut.unit,
         offcut.origin_workshop_order_id, order_record.order_code AS origin_workshop_order_code,
         line.snapshot_quantity, line.system_quantity_at_reconcile,
         line.counted_quantity, line.variance_quantity
       FROM stock_count_lines line
       JOIN secondary_warehouse_offcuts offcut ON offcut.id = line.offcut_id
       LEFT JOIN materials material ON material.id = offcut.material_id
       LEFT JOIN workshop_orders order_record ON order_record.id = offcut.origin_workshop_order_id
       WHERE line.session_id = $1 AND line.item_type = 'offcut'
       ORDER BY offcut.id`,
      [session.id],
    ),
  ]);
  return {
    ...session,
    lines: {
      main: main.map((r) => ({
        ...r,
        line_id: Number(r.line_id),
        material_id: Number(r.material_id),
        snapshot_quantity: Number(r.snapshot_quantity),
        system_quantity_at_reconcile: r.system_quantity_at_reconcile === null ? null : Number(r.system_quantity_at_reconcile),
        counted_quantity: r.counted_quantity === null ? null : Number(r.counted_quantity),
        variance_quantity: r.variance_quantity === null ? null : Number(r.variance_quantity),
      })),
      offcuts: offcuts.map((r) => ({
        ...r,
        line_id: Number(r.line_id),
        offcut_id: Number(r.offcut_id),
        material_id: r.material_id === null ? null : Number(r.material_id),
        origin_workshop_order_id: r.origin_workshop_order_id === null ? null : Number(r.origin_workshop_order_id),
        snapshot_quantity: Number(r.snapshot_quantity),
        system_quantity_at_reconcile: r.system_quantity_at_reconcile === null ? null : Number(r.system_quantity_at_reconcile),
        counted_quantity: r.counted_quantity === null ? null : Number(r.counted_quantity),
        variance_quantity: r.variance_quantity === null ? null : Number(r.variance_quantity),
      })),
    },
  };
}

export async function startStockCountNeon(input = {}, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input ?? {});
  allowOnlyKeys(body, ['notes']);
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  const sessionId = await withTransaction(executor, async (tx) => {
    const row = await tx.queryOne(
      'INSERT INTO stock_count_sessions (notes, started_by) VALUES ($1, $2) RETURNING id',
      [notes, actorId],
    );
    const id = Number(row.id);
    await tx.execute(
      `INSERT INTO stock_count_lines (session_id, item_type, material_id, snapshot_quantity)
       SELECT $1, 'main', id, stock FROM materials WHERE active = 1 AND deleted_at IS NULL`,
      [id],
    );
    await tx.execute(
      `INSERT INTO stock_count_lines (session_id, item_type, offcut_id, snapshot_quantity)
       SELECT $1, 'offcut', id, quantity FROM secondary_warehouse_offcuts WHERE status = 'available'`,
      [id],
    );
    const [mRow, oRow] = await Promise.all([
      tx.queryOne("SELECT COUNT(*)::int AS count FROM stock_count_lines WHERE session_id = $1 AND item_type = 'main'", [id]),
      tx.queryOne("SELECT COUNT(*)::int AS count FROM stock_count_lines WHERE session_id = $1 AND item_type = 'offcut'", [id]),
    ]);
    await recordAuditAsync({
      tx,
      actorId,
      action: 'start',
      entityType: 'stock_count',
      entityId: String(id),
      newValues: {
        status: 'open',
        material_count: Number(mRow?.count ?? 0),
        offcut_count: Number(oRow?.count ?? 0),
      },
    });
    return id;
  });
  return readSessionNeon(sessionId, executor);
}

function normalizeCountArray(items, idKey, label, { wholeUnits = false } = {}) {
  if (!Array.isArray(items)) throw new HttpError(400, `${label} must be an array.`);
  const seen = new Set();
  return items.map((item, index) => {
    const row = requireObject(item, `${label}[${index}]`);
    allowOnlyKeys(row, [idKey, 'countedQuantity']);
    const id = positiveId(row[idKey], `${label}[${index}].${idKey}`);
    if (seen.has(id)) throw new HttpError(400, `${label} cannot contain duplicate IDs.`);
    seen.add(id);
    const count = countedQuantity(row.countedQuantity, `${label}[${index}].countedQuantity`);
    if (wholeUnits && !Number.isInteger(count)) {
      throw new HttpError(400, `${label}[${index}].countedQuantity must be a whole-unit main-warehouse count.`);
    }
    return { id, countedQuantity: count };
  });
}

function assertCompleteCount(inputRows, sessionRows, label) {
  const expected = new Set(sessionRows.map((row) => Number(row.item_id)));
  for (const row of inputRows) {
    if (!expected.has(row.id)) throw new HttpError(400, `${label} contains an item not included in this stock count.`);
  }
  if (inputRows.length !== expected.size) {
    throw new HttpError(400, `${label} must include every item captured when the stock count started.`);
  }
  return new Map(inputRows.map((row) => [row.id, row.countedQuantity]));
}

async function writeVarianceMovementNeon(tx, { item, kind, quantity, actorId, sessionId, notes }) {
  const row = await tx.queryOne(
    `INSERT INTO inventory_movements
      (material_id, offcut_id, kind, quantity, warehouse, reference,
       source_type, source_id, notes, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, 'stock_count', $7, $8, $9)
     RETURNING id`,
    [
      item.materialId ?? null,
      item.offcutId ?? null,
      kind,
      quantity,
      item.warehouse,
      `Stock count #${sessionId}`,
      sessionId,
      notes,
      actorId,
    ],
  );
  return Number(row.id);
}

export async function reconcileStockCountNeon(sessionId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(sessionId, 'stockCountId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['main', 'offcuts', 'notes']);
  const mainCounts = normalizeCountArray(body.main, 'materialId', 'main', { wholeUnits: true });
  const offcutCounts = normalizeCountArray(body.offcuts, 'offcutId', 'offcuts');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });

  const result = await withTransaction(executor, async (tx) => {
    const session = await findSessionNeon(id, tx);
    if (session.status !== 'open') throw new HttpError(409, 'This stock-count session has already been reconciled.');
    const [mainLines, offcutLines] = await Promise.all([
      tx.query(`SELECT id AS line_id, material_id AS item_id, snapshot_quantity FROM stock_count_lines WHERE session_id = $1 AND item_type = 'main' ORDER BY id`, [id]),
      tx.query(`SELECT id AS line_id, offcut_id AS item_id, snapshot_quantity FROM stock_count_lines WHERE session_id = $1 AND item_type = 'offcut' ORDER BY id`, [id]),
    ]);
    const mainById = assertCompleteCount(mainCounts, mainLines, 'main');
    const offcutsById = assertCompleteCount(offcutCounts, offcutLines, 'offcuts');
    const movements = [];
    const variances = [];

    for (const line of mainLines) {
      const itemId = Number(line.item_id);
      const material = await tx.queryOne('SELECT id, stock FROM materials WHERE id = $1', [itemId]);
      if (!material) throw new HttpError(409, `Material ${itemId} no longer exists; count cannot be reconciled.`);
      const counted = mainById.get(itemId);
      const current = Number(material.stock);
      const difference = counted - current;
      let movementId = null;
      if (difference !== 0) {
        movementId = await writeVarianceMovementNeon(tx, {
          item: { materialId: Number(material.id), warehouse: 'main' },
          kind: difference > 0 ? 'variance_gain' : 'variance_loss',
          quantity: Math.abs(difference),
          actorId,
          sessionId: id,
          notes,
        });
        movements.push(movementId);
      }
      await tx.execute('UPDATE materials SET stock = $1 WHERE id = $2', [counted, material.id]);
      await tx.execute(
        'UPDATE stock_count_lines SET system_quantity_at_reconcile = $1, counted_quantity = $2, variance_quantity = $3 WHERE id = $4',
        [current, counted, difference, line.line_id],
      );
      variances.push({ item_type: 'main', material_id: Number(material.id), variance_quantity: difference, movement_id: movementId });
    }

    for (const line of offcutLines) {
      const itemId = Number(line.item_id);
      const offcut = await tx.queryOne('SELECT id, material_id, quantity, status FROM secondary_warehouse_offcuts WHERE id = $1', [itemId]);
      if (!offcut) throw new HttpError(409, `Offcut ${itemId} no longer exists; count cannot be reconciled.`);
      const offcutId = Number(offcut.id);
      const current = offcut.status === 'available' ? Number(offcut.quantity) : 0;
      const counted = offcutsById.get(offcutId);
      const difference = counted - current;
      let movementId = null;
      if (difference !== 0) {
        movementId = await writeVarianceMovementNeon(tx, {
          item: { materialId: offcut.material_id ? Number(offcut.material_id) : null, offcutId, warehouse: 'secondary' },
          kind: difference > 0 ? 'variance_gain' : 'variance_loss',
          quantity: Math.abs(difference),
          actorId,
          sessionId: id,
          notes,
        });
        movements.push(movementId);
      }
      if (counted > 0) {
        await tx.execute(
          "UPDATE secondary_warehouse_offcuts SET quantity = $1, status = 'available', updated_at = NOW() WHERE id = $2",
          [counted, offcutId],
        );
      } else if (offcut.status === 'available') {
        await tx.execute(
          "UPDATE secondary_warehouse_offcuts SET status = 'variance_lost', updated_at = NOW() WHERE id = $1",
          [offcutId],
        );
      }
      await tx.execute(
        'UPDATE stock_count_lines SET system_quantity_at_reconcile = $1, counted_quantity = $2, variance_quantity = $3 WHERE id = $4',
        [current, counted, difference, line.line_id],
      );
      variances.push({ item_type: 'offcut', offcut_id: offcutId, variance_quantity: difference, movement_id: movementId });
    }

    await tx.execute(
      "UPDATE stock_count_sessions SET status = 'reconciled', closed_by = $1, closed_at = NOW() WHERE id = $2 AND status = 'open'",
      [actorId, id],
    );
    await recordAuditAsync({
      tx,
      actorId,
      action: 'reconcile',
      entityType: 'stock_count',
      entityId: String(id),
      oldValues: { status: 'open' },
      newValues: { status: 'reconciled', movement_ids: movements, variances },
    });
    return { movementIds: movements, variances };
  });

  return { session: await readSessionNeon(id, executor), movements: result.movementIds, variances: result.variances };
}
