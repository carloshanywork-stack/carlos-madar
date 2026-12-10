import { createHash } from 'node:crypto';
import { pgExecutor, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { assertCashAvailableNeon, getCashBalanceCentsNeon, insertTreasuryEntryNeon } from '../finance/neon-treasury.js';
import { calculateRoundedLineTotalCents } from '../finance/invoices.service.js';
import { HttpError, allowOnlyKeys, isoDate, nonNegativeInteger, optionalText, positiveId, requireObject, requireText } from '../http.js';

function positiveNumber(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new HttpError(400, `${label} must be a positive number.`);
  return number;
}

async function nextCode(prefix, table, column, tx) {
  const ym = new Date().toISOString().slice(0, 7).replace('-', '');
  await tx.queryOne('SELECT pg_advisory_xact_lock(hashtext($1)) AS locked', [`${table}:${ym}`]);
  const last = await tx.queryOne(`SELECT ${column} AS code FROM ${table} WHERE ${column} LIKE $1 ORDER BY id DESC LIMIT 1`, [`${prefix}-${ym}-%`]);
  const seq = last?.code ? Math.max(1, (Number(last.code.split('-').at(-1)) || 0) + 1) : 1;
  return `${prefix}-${ym}-${String(seq).padStart(4, '0')}`;
}

async function readPurchaseOrder(id, tx) {
  const po = await tx.queryOne(`SELECT po.*, wo.order_code AS workshop_order_code FROM purchase_orders po
    LEFT JOIN workshop_orders wo ON wo.id = po.workshop_order_id WHERE po.id = $1`, [id]);
  if (!po) throw new HttpError(404, 'Purchase order was not found.');
  const [items, receipts] = await Promise.all([
    tx.query(`SELECT poi.*, m.code AS material_code, m.name AS material_name, m.unit AS material_unit
      FROM purchase_order_items poi JOIN materials m ON m.id = poi.material_id
      WHERE poi.purchase_order_id = $1 ORDER BY poi.id`, [id]),
    tx.query('SELECT * FROM goods_receipts WHERE purchase_order_id = $1 ORDER BY id DESC', [id]),
  ]);
  return { ...po, id: Number(po.id), items, receipts };
}

export async function createPurchaseRequestNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input); allowOnlyKeys(body, ['workshopOrderId', 'materialId', 'requestedQuantity', 'notes']);
  const orderId = body.workshopOrderId ? positiveId(body.workshopOrderId, 'workshopOrderId') : null;
  const materialId = positiveId(body.materialId, 'materialId');
  const quantity = positiveNumber(body.requestedQuantity, 'requestedQuantity');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  return withTransaction(executor, async (tx) => {
    if (!await tx.queryOne('SELECT id FROM materials WHERE id = $1 AND active = 1 AND deleted_at IS NULL', [materialId])) throw new HttpError(404, 'Active material was not found.');
    if (orderId && !await tx.queryOne('SELECT id FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL', [orderId])) throw new HttpError(404, 'Workshop order was not found.');
    const code = await nextCode('PR', 'purchase_requests', 'request_code', tx);
    const row = await tx.queryOne(`INSERT INTO purchase_requests (request_code, workshop_order_id, material_id, requested_quantity, status, notes, created_by)
      VALUES ($1,$2,$3,$4,'draft',$5,$6) RETURNING *`, [code, orderId, materialId, quantity, notes, actorId]);
    await recordAuditAsync({ tx, actorId, action: 'create_purchase_request', entityType: 'purchase_request', entityId: row.id, newValues: row });
    return row;
  });
}

export async function listPurchaseRequestsNeon({ workshopOrderId = null, status = null } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const params = []; const conditions = [];
  if (workshopOrderId) { params.push(positiveId(workshopOrderId, 'workshopOrderId')); conditions.push(`pr.workshop_order_id = $${params.length}`); }
  if (status) { params.push(String(status)); conditions.push(`pr.status = $${params.length}`); }
  return executor.query(`SELECT pr.*, m.code AS material_code, m.name AS material_name, m.unit AS material_unit, wo.order_code AS workshop_order_code
    FROM purchase_requests pr JOIN materials m ON m.id = pr.material_id LEFT JOIN workshop_orders wo ON wo.id = pr.workshop_order_id
    ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY pr.id DESC`, params);
}

export async function createPurchaseOrderNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input); allowOnlyKeys(body, ['supplier', 'workshopOrderId', 'expectedDate', 'notes', 'items']);
  const supplier = requireText(body.supplier, 'supplier', { maxLength: 200 });
  const orderId = body.workshopOrderId ? positiveId(body.workshopOrderId, 'workshopOrderId') : null;
  const expected = body.expectedDate ? isoDate(body.expectedDate, 'expectedDate') : null;
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  if (!Array.isArray(body.items) || !body.items.length) throw new HttpError(400, 'items must be a non-empty array of purchase order items.');
  const lines = body.items.map((line, i) => {
    const materialId = positiveId(line.materialId, `items[${i}].materialId`);
    const quantity = positiveNumber(line.quantity, `items[${i}].quantity`);
    const cost = nonNegativeInteger(line.unitCostCents, `items[${i}].unitCostCents`);
    const total = Math.round(quantity * cost);
    if (!Number.isSafeInteger(total)) throw new HttpError(400, 'Purchase order total exceeds the safe integer-cents range.');
    return { materialId, quantity, cost, total, requestId: line.purchaseRequestId ? positiveId(line.purchaseRequestId, `items[${i}].purchaseRequestId`) : null };
  });
  return withTransaction(executor, async (tx) => {
    if (orderId && !await tx.queryOne('SELECT id FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL', [orderId])) throw new HttpError(404, 'Workshop order was not found.');
    for (const line of lines) {
      if (!await tx.queryOne('SELECT id FROM materials WHERE id = $1 AND active = 1 AND deleted_at IS NULL', [line.materialId])) throw new HttpError(404, 'Active material was not found.');
      if (line.requestId && !await tx.queryOne("SELECT id FROM purchase_requests WHERE id = $1 AND status = 'draft'", [line.requestId])) throw new HttpError(409, 'Purchase request is not available for conversion.');
    }
    const total = lines.reduce((sum, line) => sum + line.total, 0);
    if (!Number.isSafeInteger(total)) throw new HttpError(400, 'Purchase order total exceeds the safe integer-cents range.');
    const code = await nextCode('PO', 'purchase_orders', 'po_code', tx);
    const po = await tx.queryOne(`INSERT INTO purchase_orders (po_code,supplier,workshop_order_id,status,expected_date,total_cents,notes,created_by)
      VALUES ($1,$2,$3,'draft',$4,$5,$6,$7) RETURNING *`, [code, supplier, orderId, expected, total, notes, actorId]);
    for (const line of lines) {
      await tx.execute(`INSERT INTO purchase_order_items (purchase_order_id,material_id,purchase_request_id,quantity,unit_cost_cents,line_total_cents,received_quantity)
        VALUES ($1,$2,$3,$4,$5,$6,0)`, [po.id, line.materialId, line.requestId, line.quantity, line.cost, line.total]);
      if (line.requestId) await tx.execute("UPDATE purchase_requests SET status = 'converted_to_po' WHERE id = $1", [line.requestId]);
    }
    await recordAuditAsync({ tx, actorId, action: 'create_purchase_order', entityType: 'purchase_order', entityId: po.id,
      newValues: { poCode: code, supplier, workshopOrderId: orderId, totalCents: total, itemsCount: lines.length } });
    return readPurchaseOrder(Number(po.id), tx);
  });
}

export async function approvePurchaseOrderNeon(idValue, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(idValue, 'purchaseOrderId');
  return withTransaction(executor, async (tx) => {
    const po = await tx.queryOne('SELECT id,status FROM purchase_orders WHERE id = $1 FOR UPDATE', [id]);
    if (!po) throw new HttpError(404, 'Purchase order was not found.');
    if (po.status !== 'draft') throw new HttpError(409, `Only draft purchase orders can be approved (current: ${po.status}).`);
    await tx.execute("UPDATE purchase_orders SET status='approved',approved_by=$1,approved_at=CURRENT_TIMESTAMP WHERE id=$2", [actorId, id]);
    await recordAuditAsync({ tx, actorId, action: 'approve_purchase_order', entityType: 'purchase_order', entityId: id });
    return readPurchaseOrder(id, tx);
  });
}

export async function listPurchaseOrdersNeon({ workshopOrderId = null, status = null } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const params = []; const conditions = [];
  if (workshopOrderId) { params.push(positiveId(workshopOrderId, 'workshopOrderId')); conditions.push(`po.workshop_order_id=$${params.length}`); }
  if (status) { params.push(String(status)); conditions.push(`po.status=$${params.length}`); }
  return executor.query(`SELECT po.*, wo.order_code AS workshop_order_code, COUNT(poi.id)::int AS items_count FROM purchase_orders po
    LEFT JOIN workshop_orders wo ON wo.id=po.workshop_order_id LEFT JOIN purchase_order_items poi ON poi.purchase_order_id=po.id
    ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} GROUP BY po.id,wo.order_code ORDER BY po.id DESC`, params);
}

export async function readPurchaseOrderNeon(idValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return readPurchaseOrder(positiveId(idValue, 'purchaseOrderId'), executor);
}

async function readGoodsReceipt(id, tx) {
  const receipt = await tx.queryOne(`SELECT gr.*, po.po_code,po.supplier,po.workshop_order_id FROM goods_receipts gr
    JOIN purchase_orders po ON po.id=gr.purchase_order_id WHERE gr.id=$1`, [id]);
  if (!receipt) throw new HttpError(404, 'Goods receipt was not found.');
  const items = await tx.query(`SELECT gri.*,m.code AS material_code,m.name AS material_name,m.unit AS material_unit
    FROM goods_receipt_items gri JOIN materials m ON m.id=gri.material_id WHERE gri.goods_receipt_id=$1 ORDER BY gri.id`, [id]);
  return { ...receipt, items };
}

export async function createGoodsReceiptNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input); allowOnlyKeys(body, ['purchaseOrderId','notes','items','operationId']);
  const poId = positiveId(body.purchaseOrderId, 'purchaseOrderId');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  const op = body.operationId ?? null;
  if (op !== null && (typeof op !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(op))) throw new HttpError(400, 'operationId must be a UUID v4.');
  if (!Array.isArray(body.items) || !body.items.length) throw new HttpError(400, 'items must be a non-empty array of goods receipt items.');
  const items = body.items.map((item,i) => {
    const received = positiveNumber(item.quantityReceived ?? item.quantityAccepted, `items[${i}].quantityReceived`);
    const accepted = item.quantityAccepted === undefined ? received : Number(item.quantityAccepted);
    const rejected = item.quantityRejected === undefined ? Math.max(0,received-accepted) : Number(item.quantityRejected);
    if (!Number.isFinite(accepted) || !Number.isFinite(rejected) || accepted < 0 || rejected < 0 || accepted > received || accepted + rejected > received) throw new HttpError(400, `Accepted/rejected quantities are invalid for line ${i+1}.`);
    return { poItemId: positiveId(item.poItemId, `items[${i}].poItemId`), received, accepted, rejected, warehouse: item.warehouse === 'secondary' ? 'secondary' : 'main' };
  });
  const operationId = op?.toLowerCase() ?? null;
  const digest = operationId ? createHash('sha256').update(JSON.stringify({ purchaseOrderId: poId, notes: notes ?? null, items })).digest('hex') : null;
  return withTransaction(executor, async (tx) => {
    if (operationId) {
      const prior = await tx.queryOne('SELECT actor_id,payload_sha256,response_json FROM goods_receipt_operations WHERE operation_id=$1 FOR UPDATE', [operationId]);
      if (prior) {
        if (Number(prior.actor_id) !== Number(actorId) || prior.payload_sha256 !== digest) throw new HttpError(409, 'operationId was already used for different goods receipt content or by another actor.', { apiCode: 'GOODS_RECEIPT_OPERATION_ID_CONFLICT' });
        return { ...JSON.parse(prior.response_json), idempotent: true };
      }
    }
    const po = await tx.queryOne('SELECT id,po_code,status FROM purchase_orders WHERE id=$1 FOR UPDATE', [poId]);
    if (!po) throw new HttpError(404, 'Purchase order was not found.');
    if (!['approved','partially_received'].includes(po.status)) throw new HttpError(409, `Receipts can only be posted for approved or partially received purchase orders (current: ${po.status}).`);
    const receiptCode = await nextCode('GRN','goods_receipts','receipt_code',tx);
    const receipt = await tx.queryOne("INSERT INTO goods_receipts(receipt_code,purchase_order_id,status,received_by,notes) VALUES($1,$2,'confirmed',$3,$4) RETURNING id", [receiptCode,poId,actorId,notes]);
    for (const item of items) {
      const line = await tx.queryOne(`SELECT poi.*,m.code AS material_code,m.stock,m.weighted_average_cost_cents FROM purchase_order_items poi
        JOIN materials m ON m.id=poi.material_id WHERE poi.id=$1 AND poi.purchase_order_id=$2 FOR UPDATE`, [item.poItemId,poId]);
      if (!line) throw new HttpError(404, `Purchase order line ${item.poItemId} was not found on this PO.`);
      const outstanding = Number(line.quantity)-Number(line.received_quantity);
      if (item.accepted > outstanding) throw new HttpError(409, `Over-receipt prohibited: accepted quantity (${item.accepted}) exceeds remaining outstanding PO line quantity (${outstanding}).`);
      let movementId = null;
      if (item.accepted > 0) {
        const stock = Number(line.stock||0); const currentCost=Number(line.weighted_average_cost_cents??line.unit_cost_cents??0);
        const avg = Math.round(((stock*currentCost)+(item.accepted*Number(line.unit_cost_cents||0)))/(stock+item.accepted));
        await tx.execute('UPDATE materials SET stock=stock+$1,unit_cost_cents=$2,weighted_average_cost_cents=$2 WHERE id=$3',[item.accepted,avg,line.material_id]);
        const mov=await tx.queryOne(`INSERT INTO inventory_movements(material_id,kind,quantity,warehouse,unit_cost_cents,reference,source_type,source_id,notes,created_by)
          VALUES($1,'purchase',$2,$3,$4,$5,NULL,$6,$7,$8) RETURNING id`,[line.material_id,item.accepted,item.warehouse,line.unit_cost_cents,receiptCode,poId,`PO: ${po.po_code} - Receipt: ${receiptCode}`,actorId]);
        movementId=Number(mov.id);
        await tx.execute('UPDATE purchase_order_items SET received_quantity=received_quantity+$1 WHERE id=$2',[item.accepted,item.poItemId]);
      }
      await tx.execute(`INSERT INTO goods_receipt_items(goods_receipt_id,po_item_id,material_id,quantity_received,quantity_accepted,quantity_rejected,warehouse,inventory_movement_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[receipt.id,item.poItemId,line.material_id,item.received,item.accepted,item.rejected,item.warehouse,movementId]);
    }
    const remaining=await tx.queryOne('SELECT COUNT(*)::int AS n FROM purchase_order_items WHERE purchase_order_id=$1 AND received_quantity<quantity',[poId]);
    const fullyReceived=Number(remaining.n)===0;
    await tx.execute('UPDATE purchase_orders SET status=$1 WHERE id=$2',[fullyReceived?'received':'partially_received',poId]);
    await recordAuditAsync({tx,actorId,action:'create_goods_receipt',entityType:'goods_receipt',entityId:receipt.id,newValues:{receiptCode,purchaseOrderId:poId,fullyReceived}});
    const response=await readGoodsReceipt(Number(receipt.id),tx);
    if(operationId) await tx.execute('INSERT INTO goods_receipt_operations(operation_id,actor_id,payload_sha256,goods_receipt_id,response_json) VALUES($1,$2,$3,$4,$5)',[operationId,actorId,digest,receipt.id,JSON.stringify(response)]);
    return response;
  });
}

export async function readGoodsReceiptNeon(idValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return readGoodsReceipt(positiveId(idValue, 'goodsReceiptId'), executor);
}

export async function listGoodsReceiptsNeon({ purchaseOrderId = null } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const params = [];
  const where = purchaseOrderId
    ? (params.push(positiveId(purchaseOrderId, 'purchaseOrderId')), 'WHERE gr.purchase_order_id = $1')
    : '';
  return executor.query(`
    SELECT gr.*, po.po_code, po.supplier, po.workshop_order_id,
      COUNT(gri.id)::int AS items_count,
      COALESCE(SUM(gri.quantity_accepted), 0) AS total_accepted_quantity
    FROM goods_receipts gr
    JOIN purchase_orders po ON po.id = gr.purchase_order_id
    LEFT JOIN goods_receipt_items gri ON gri.goods_receipt_id = gr.id
    ${where}
    GROUP BY gr.id, po.po_code, po.supplier, po.workshop_order_id
    ORDER BY gr.id DESC
  `, params);
}

export async function cashPurchaseNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, [
    'supplier', 'supplierId', 'materialId', 'quantity', 'unitCostCents', 'warehouse', 'warehouseId',
    'notes', 'operationId', 'workshopOrderId',
  ]);
  const supplier = body.supplier
    ? requireText(body.supplier, 'supplier', { maxLength: 200 })
    : body.supplierId != null ? String(body.supplierId) : 'مورد نقدي مباشر';
  const materialId = positiveId(body.materialId, 'materialId');
  const quantity = positiveNumber(body.quantity, 'quantity');
  const unitCostCents = nonNegativeInteger(body.unitCostCents, 'unitCostCents');
  const totalCostCents = calculateRoundedLineTotalCents(quantity, unitCostCents, 'Cash purchase total');
  const warehouse = body.warehouseId === 'secondary' || body.warehouse === 'secondary' ? 'secondary' : 'main';
  const workshopOrderId = body.workshopOrderId ? positiveId(body.workshopOrderId, 'workshopOrderId') : null;
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  const rawOperation = body.operationId;
  if (rawOperation != null && (typeof rawOperation !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawOperation))) {
    throw new HttpError(400, 'operationId must be a UUID v4.');
  }
  const operationId = rawOperation?.toLowerCase() ?? null;
  const payloadSha256 = operationId
    ? createHash('sha256').update(JSON.stringify({
        operationType: 'cash_purchase', materialId, quantity, unitCostCents, warehouse, supplier, workshopOrderId,
      })).digest('hex')
    : null;

  return withTransaction(executor, async (tx) => {
    if (operationId) {
      const existing = await tx.queryOne(`SELECT actor_id, operation_type, invoice_id, payload_sha256, response_json
        FROM finance_settlement_operations WHERE operation_id = $1 FOR UPDATE`, [operationId]);
      if (existing) {
        if (existing.payload_sha256 !== payloadSha256) {
          throw new HttpError(409, 'operationId was already used for different financial content.', {
            apiCode: 'FINANCE_OPERATION_ID_CONFLICT',
          });
        }
        return { ...JSON.parse(existing.response_json), idempotent: true };
      }
    }

    const material = await tx.queryOne(`SELECT id, code, name, unit, stock, unit_cost_cents, weighted_average_cost_cents
      FROM materials WHERE id = $1 AND active = 1 AND deleted_at IS NULL FOR UPDATE`, [materialId]);
    if (!material) throw new HttpError(404, 'Active material was not found.');
    if (workshopOrderId && !await tx.queryOne(
      'SELECT id FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL', [workshopOrderId],
    )) throw new HttpError(404, 'Workshop order was not found.');

    const effectiveActorId = actorId ?? Number((await tx.queryOne('SELECT id FROM users ORDER BY id LIMIT 1'))?.id ?? 1);
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtext('madar:treasury-cash')) AS locked");
    await assertCashAvailableNeon(totalCostCents, tx);

    const poCode = await nextCode('PO', 'purchase_orders', 'po_code', tx);
    const po = await tx.queryOne(`INSERT INTO purchase_orders
      (po_code, supplier, workshop_order_id, status, expected_date, total_cents, notes, created_by, approved_by, approved_at)
      VALUES ($1, $2, $3, 'received', CURRENT_TIMESTAMP, $4, $5, $6, $6, CURRENT_TIMESTAMP) RETURNING id`,
    [poCode, supplier, workshopOrderId, totalCostCents, notes, effectiveActorId]);
    const poItem = await tx.queryOne(`INSERT INTO purchase_order_items
      (purchase_order_id, material_id, purchase_request_id, quantity, unit_cost_cents, line_total_cents, received_quantity)
      VALUES ($1, $2, NULL, $3, $4, $5, $3) RETURNING id`,
    [po.id, materialId, quantity, unitCostCents, totalCostCents]);

    const receiptCode = await nextCode('GRN', 'goods_receipts', 'receipt_code', tx);
    const receipt = await tx.queryOne(`INSERT INTO goods_receipts
      (receipt_code, purchase_order_id, status, received_by, notes)
      VALUES ($1, $2, 'confirmed', $3, $4) RETURNING id`, [receiptCode, po.id, effectiveActorId, notes]);
    const currentStock = Number(material.stock || 0);
    const currentCost = Number(material.weighted_average_cost_cents ?? material.unit_cost_cents ?? 0);
    const weightedAverage = currentStock + quantity > 0
      ? Math.round((currentStock * currentCost + quantity * unitCostCents) / (currentStock + quantity))
      : unitCostCents;
    await tx.execute(`UPDATE materials
      SET stock = stock + $1, unit_cost_cents = $2, weighted_average_cost_cents = $2 WHERE id = $3`,
    [quantity, weightedAverage, materialId]);

    const movement = await tx.queryOne(`INSERT INTO inventory_movements
      (material_id, kind, quantity, warehouse, unit_cost_cents, reference, source_type, source_id, notes, created_by)
      VALUES ($1, 'purchase', $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`, [
      materialId, quantity, warehouse, unitCostCents, receiptCode,
      workshopOrderId ? 'workshop_order' : 'manual', workshopOrderId,
      notes ?? `شراء نقدي مباشر: ${poCode}`, effectiveActorId,
    ]);
    await tx.execute(`INSERT INTO goods_receipt_items
      (goods_receipt_id, po_item_id, material_id, quantity_received, quantity_accepted, quantity_rejected, warehouse, inventory_movement_id)
      VALUES ($1, $2, $3, $4, $4, 0, $5, $6)`,
    [receipt.id, poItem.id, materialId, quantity, warehouse, movement.id]);

    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtext('madar:invoice-code:PUR')) AS locked");
    const priorCodes = await tx.query('SELECT code FROM invoices WHERE code LIKE $1', ['PUR-%']);
    const largestCode = priorCodes.reduce((max, row) => {
      const match = /^PUR-(\d+)$/.exec(row.code);
      return match ? Math.max(max, Number(match[1])) : max;
    }, 1000);
    const invoiceCode = `PUR-${String(largestCode + 1).padStart(4, '0')}`;
    const invoice = await tx.queryOne(`INSERT INTO invoices
      (code, kind, supplier, purchase_order_id, goods_receipt_id, workshop_order_id, subtotal_cents, tax_cents,
       total_cents, paid_total_cents, remaining_cents, payment_status, status, notes, created_by)
      VALUES ($1, 'purchase', $2, $3, $4, $5, $6, 0, $6, $6, 0, 'paid', 'approved', $7, $8) RETURNING id`,
    [invoiceCode, supplier, po.id, receipt.id, workshopOrderId, totalCostCents, notes, effectiveActorId]);
    await tx.execute(`INSERT INTO invoice_items
      (invoice_id, line_number, material_id, material_code, material_name, unit, quantity, unit_cost_cents, line_total_cents)
      VALUES ($1, 1, $2, $3, $4, $5, $6, $7, $8)`,
    [invoice.id, materialId, material.code, material.name, material.unit, quantity, unitCostCents, totalCostCents]);

    const treasuryEntryId = await insertTreasuryEntryNeon({
      executor: tx, kind: 'expense', category: 'مشتريات خامات ومواد', amountCents: totalCostCents,
      invoiceId: Number(invoice.id), reference: invoiceCode,
      notes: notes ?? `شراء نقدي مباشر: ${supplier}`, actorId: effectiveActorId,
    });
    await recordAuditAsync({
      tx, actorId: effectiveActorId, action: 'cash_purchase', entityType: 'goods_receipt', entityId: receipt.id,
      newValues: { poCode, receiptCode, invoiceCode, materialId, quantity, unitCostCents, totalCostCents, warehouse, treasuryEntryId },
    });

    const cashBalanceCents = await getCashBalanceCentsNeon(tx);
    const updated = await tx.queryOne('SELECT stock FROM materials WHERE id = $1', [materialId]);
    const response = {
      success: true, purchaseOrderId: Number(po.id), poCode, goodsReceiptId: Number(receipt.id), receiptCode,
      invoiceId: Number(invoice.id), invoiceCode, transactionId: treasuryEntryId, treasuryEntryId,
      newStock: Number(updated.stock), cashBalanceCents, materialId, quantity, unitCostCents, totalCostCents,
    };
    if (operationId) {
      await tx.execute(`INSERT INTO finance_settlement_operations
        (operation_id, actor_id, operation_type, invoice_id, payload_sha256, response_json)
        VALUES ($1, $2, 'purchase_payment', $3, $4, $5)`,
      [operationId, effectiveActorId, invoice.id, payloadSha256, JSON.stringify(response)]);
    }
    return response;
  });
}
