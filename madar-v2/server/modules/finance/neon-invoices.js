import { createHash } from 'node:crypto';
import { env } from '../../config/env.js';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { recordAuditAsync } from '../audit.js';
import {
  HttpError,
  allowOnlyKeys,
  nonNegativeInteger,
  optionalText,
  positiveId,
  requireObject,
  requireText,
} from '../http.js';
import {
  assertCashAvailableNeon,
  insertTreasuryEntryNeon,
} from './neon-treasury.js';
import {
  postOperationalLedgerEventNeon,
  assertOperationalLedgerEventReadyNeon,
  isOperationalLedgerEnabledNeon,
} from './neon-operational-ledger.js';
import {
  postSalesInvoiceJournalNeon,
  postSalesReceiptJournalNeon,
} from './neon-ledger.js';

const MAX_SAFE_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_QUANTITY = 1_000_000_000_000;
const INVOICE_KINDS = ['sales', 'purchase', 'other_expense'];
const PURCHASE_CATEGORY = 'مشتريات خامات ومواد';
const RECEIPT_CATEGORY = 'تحصيل مبيعات';
const OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function safeCents(value, label) {
  const cents = BigInt(value);
  if (cents < 0n || cents > MAX_SAFE_CENTS) {
    throw new HttpError(400, `${label} exceeds the safe integer-cents range.`);
  }
  return Number(cents);
}

function dateOnly(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? '').slice(0, 10);
}

function mapInvoice(row) {
  if (!row) return null;
  return {
    ...row,
    created_at: toIsoString(row.created_at),
  };
}

async function readInvoice(id, executor) {
  const invoice = await executor.queryOne(`
    SELECT invoice.*, client.code AS client_code, client.name AS client_name,
      workshop_order.order_code AS workshop_order_code
    FROM invoices invoice
    LEFT JOIN clients client ON client.id = invoice.client_id
    LEFT JOIN workshop_orders workshop_order ON workshop_order.id = invoice.workshop_order_id
    WHERE invoice.id = $1
  `, [id]);
  if (!invoice) throw new HttpError(404, 'Invoice was not found.');
  const [items, salesLines] = await Promise.all([
    executor.query(`
      SELECT id, line_number, material_id, material_code, material_name,
        unit, quantity, unit_cost_cents, line_total_cents
      FROM invoice_items WHERE invoice_id = $1 ORDER BY line_number
    `, [id]),
    executor.query(`
      SELECT id, line_number, description, quantity, unit, unit_price_cents, line_total_cents
      FROM sales_invoice_lines WHERE invoice_id = $1 ORDER BY line_number
    `, [id]),
  ]);
  return { ...mapInvoice(invoice), items, salesLines };
}

function makeOperation(body, actorId, operationType, invoiceId, amountCents, notes) {
  if (body.operationId === undefined) return null;
  if (typeof body.operationId !== 'string' || !OPERATION_ID_PATTERN.test(body.operationId)) {
    throw new HttpError(400, 'operationId must be a UUID v4.');
  }
  if (!Number.isSafeInteger(actorId) || actorId < 1) {
    throw new HttpError(401, 'An authenticated finance actor is required for idempotent settlement.');
  }
  const payload = JSON.stringify({ operationType, invoiceId, amountCents, notes: notes ?? null });
  return {
    operationId: body.operationId.toLowerCase(),
    actorId,
    operationType,
    invoiceId,
    payloadSha256: createHash('sha256').update(payload).digest('hex'),
  };
}

async function replaySettlement(operation, executor) {
  if (!operation) return null;
  const existing = await executor.queryOne(`
    SELECT actor_id, operation_type, invoice_id, payload_sha256, response_json
    FROM finance_settlement_operations WHERE operation_id = $1
  `, [operation.operationId]);
  if (!existing) return null;
  if (Number(existing.actor_id) !== operation.actorId
      || existing.operation_type !== operation.operationType
      || Number(existing.invoice_id) !== operation.invoiceId
      || existing.payload_sha256 !== operation.payloadSha256) {
    throw new HttpError(409, 'operationId was already used for different financial content or by another actor.', {
      apiCode: 'FINANCE_OPERATION_ID_CONFLICT',
    });
  }
  const response = typeof existing.response_json === 'string'
    ? JSON.parse(existing.response_json)
    : existing.response_json;
  return { ...response, idempotent: true };
}

export async function getInvoiceNeon(invoiceId, executor = pgExecutor) {
  return readInvoice(positiveId(invoiceId, 'invoiceId'), executor);
}

/** Create or reuse the unpaid sales invoice issued when a ready workshop order is delivered. */
export async function createSalesInvoiceForWorkshopOrderNeon(workshopOrderId, actorId = null, executor = pgExecutor) {
  const orderId = positiveId(workshopOrderId, 'workshopOrderId');
  const result = await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne(`
      SELECT id, order_code, client_id, sale_price_cents, status, sales_invoice_id
      FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL FOR UPDATE
    `, [orderId]);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (order.sales_invoice_id !== null) return { invoiceId: Number(order.sales_invoice_id), created: false };
    const existing = await tx.queryOne(`
      SELECT id FROM invoices WHERE workshop_order_id = $1 AND kind = 'sales' AND deleted_at IS NULL
    `, [orderId]);
    if (existing) return { invoiceId: Number(existing.id), created: false };
    if (order.status !== 'ready') throw new HttpError(409, 'Only ready workshop orders can be invoiced on delivery.');

    const totalCents = nonNegativeInteger(order.sale_price_cents, 'sale_price_cents');
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtext('madar:invoice-code')) AS locked");
    const code = await nextInvoiceCode('INV', tx);
    const inserted = await tx.queryOne(`
      INSERT INTO invoices
        (code, kind, client_id, workshop_order_id, subtotal_cents, tax_cents,
         total_cents, paid_total_cents, remaining_cents, payment_status,
         status, notes, created_by)
      VALUES ($1, 'sales', $2, $3, $4, 0, $4, 0, $4, 'unpaid', 'approved', $5, $6)
      RETURNING id, created_at
    `, [code, Number(order.client_id), orderId, totalCents,
      `Automated invoice for workshop order ${order.order_code}`, actorId]);
    const invoiceId = Number(inserted.id);
    await recordAuditAsync({ tx, actorId, action: 'create_sales_invoice', entityType: 'invoice', entityId: invoiceId,
      newValues: { code, client_id: Number(order.client_id), workshop_order_id: orderId,
        total_cents: totalCents, paid_total_cents: 0, remaining_cents: totalCents, payment_status: 'unpaid' } });
    if (totalCents > 0) {
      await postSalesInvoiceJournalNeon({
        invoiceId, code, totalCents, taxCents: 0,
        entryDate: dateOnly(inserted.created_at), actorId, executor: tx,
      });
    }
    return { invoiceId, created: true };
  });
  return { invoice: await readInvoice(result.invoiceId, executor), created: result.created };
}

export async function createSalesInvoiceForQuotationOrderNeon({ workshopOrderId, quotationId, subtotalCents, taxCents = 0, notes = null }, actorId = null, executor = pgExecutor) {
  const orderId = positiveId(workshopOrderId, 'workshopOrderId');
  const quoteId = positiveId(quotationId, 'quotationId');
  const subtotal = nonNegativeInteger(subtotalCents, 'subtotalCents');
  const tax = nonNegativeInteger(taxCents, 'taxCents');
  const total = subtotal + tax;
  if (!Number.isSafeInteger(total)) throw new HttpError(400, 'Invoice total exceeds the safe integer range.');
  const invoiceId = await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne(`SELECT id,order_code,client_id,product_name,sales_invoice_id
      FROM workshop_orders WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`, [orderId]);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (order.sales_invoice_id !== null) return Number(order.sales_invoice_id);
    const existing = await tx.queryOne(`SELECT id FROM invoices WHERE workshop_order_id=$1 AND kind='sales' AND deleted_at IS NULL`, [orderId]);
    if (existing) return Number(existing.id);
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtext('madar:invoice-code')) AS locked");
    const code = await nextInvoiceCode('INV', tx);
    const inserted = await tx.queryOne(`INSERT INTO invoices
      (code,kind,client_id,workshop_order_id,quotation_id,subtotal_cents,tax_cents,total_cents,
       paid_total_cents,remaining_cents,payment_status,status,notes,created_by)
      VALUES($1,'sales',$2,$3,$4,$5,$6,$7,0,$7,'unpaid','approved',$8,$9) RETURNING id,created_at`,
    [code, Number(order.client_id), orderId, quoteId, subtotal, tax, total,
      notes ?? `Automated invoice for quotation ${quoteId}`, actorId]);
    const id = Number(inserted.id);
    await tx.execute(`INSERT INTO sales_invoice_lines(invoice_id,line_number,description,quantity,unit,unit_price_cents,line_total_cents)
      VALUES($1,1,$2,1,'مشروع',$3,$3)`, [id, order.product_name, subtotal]);
    await tx.execute('UPDATE workshop_orders SET sales_invoice_id=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2', [id, orderId]);
    await recordAuditAsync({ tx, actorId, action: 'create_sales_invoice', entityType: 'invoice', entityId: id,
      newValues: { code, client_id: Number(order.client_id), workshop_order_id: orderId, quotation_id: quoteId,
        subtotal_cents: subtotal, tax_cents: tax, total_cents: total, paid_total_cents: 0,
        remaining_cents: total, payment_status: 'unpaid' } });
    if (total > 0) await postSalesInvoiceJournalNeon({ invoiceId: id, code, totalCents: total, taxCents: tax,
      entryDate: dateOnly(inserted.created_at), actorId, executor: tx });
    return id;
  });
  return readInvoice(invoiceId, executor);
}

export async function listInvoicesNeon(kind, executor = pgExecutor) {
  if (kind !== undefined && !INVOICE_KINDS.includes(kind)) {
    throw new HttpError(400, `kind must be one of: ${INVOICE_KINDS.join(', ')}.`);
  }
  const rows = await executor.query(`
    SELECT invoice.id, invoice.code, invoice.kind, invoice.client_id,
      client.code AS client_code, client.name AS client_name,
      invoice.workshop_order_id, workshop_order.order_code AS workshop_order_code,
      invoice.supplier, invoice.employee_id, invoice.subtotal_cents,
      invoice.tax_cents, invoice.total_cents, invoice.paid_total_cents,
      invoice.remaining_cents, invoice.payment_status, invoice.status,
      invoice.notes, invoice.created_by, invoice.created_at
    FROM invoices invoice
    LEFT JOIN clients client ON client.id = invoice.client_id
    LEFT JOIN workshop_orders workshop_order ON workshop_order.id = invoice.workshop_order_id
    WHERE invoice.deleted_at IS NULL AND ($1::text IS NULL OR invoice.kind = $1)
    ORDER BY invoice.created_at DESC, invoice.id DESC
  `, [kind ?? null]);
  return rows.map(mapInvoice);
}

export async function getSettlementOperationNeon(operationIdInput, actorId = null, executor = pgExecutor) {
  if (!Number.isSafeInteger(actorId) || actorId < 1) throw new HttpError(401, 'An authenticated finance actor is required.');
  if (typeof operationIdInput !== 'string' || !OPERATION_ID_PATTERN.test(operationIdInput)) {
    throw new HttpError(400, 'operationId must be a UUID v4.');
  }
  const operationId = operationIdInput.toLowerCase();
  const row = await executor.queryOne(`
    SELECT operation_type, invoice_id, response_json, created_at
    FROM finance_settlement_operations
    WHERE operation_id = $1 AND actor_id = $2
  `, [operationId, actorId]);
  if (!row) throw new HttpError(404, 'Settlement operation was not found.', { apiCode: 'FINANCE_OPERATION_NOT_FOUND' });
  const response = typeof row.response_json === 'string' ? JSON.parse(row.response_json) : row.response_json;
  return {
    operationId,
    operationType: row.operation_type,
    invoiceId: Number(row.invoice_id),
    amountCents: response?.treasuryEntry?.amount_cents ?? null,
    treasuryEntryId: response?.treasuryEntry?.id ?? null,
    invoice: response?.invoice ?? null,
    recordedAt: toIsoString(row.created_at),
  };
}

export async function getPurchaseInvoiceOperationNeon(operationIdInput, actorId = null, executor = pgExecutor) {
  if (!Number.isSafeInteger(actorId) || actorId < 1) throw new HttpError(401, 'An authenticated finance actor is required.');
  if (typeof operationIdInput !== 'string' || !OPERATION_ID_PATTERN.test(operationIdInput)) {
    throw new HttpError(400, 'operationId must be a UUID v4.');
  }
  const operationId = operationIdInput.toLowerCase();
  const row = await executor.queryOne(`
    SELECT invoice_id, created_at FROM finance_purchase_invoice_operations
    WHERE operation_id = $1 AND actor_id = $2
  `, [operationId, actorId]);
  if (!row) throw new HttpError(404, 'Purchase invoice operation was not found.', { apiCode: 'FINANCE_OPERATION_NOT_FOUND' });
  return { operationId, invoice: await readInvoice(Number(row.invoice_id), executor), recordedAt: toIsoString(row.created_at) };
}

function normalizePurchaseItems(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 200) {
    throw new HttpError(400, 'items must contain between 1 and 200 purchase lines.');
  }
  const seen = new Set();
  let total = 0n;
  const items = value.map((row, index) => {
    const item = requireObject(row, `items[${index}]`);
    allowOnlyKeys(item, ['materialId', 'quantity', 'unitCostCents']);
    const materialId = positiveId(item.materialId, `items[${index}].materialId`);
    if (seen.has(materialId)) throw new HttpError(400, 'A material can appear only once per purchase invoice.');
    seen.add(materialId);
    const quantity = item.quantity;
    if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw new HttpError(400, `items[${index}].quantity must be a positive whole-unit main-warehouse quantity.`);
    }
    const unitCostCents = nonNegativeInteger(item.unitCostCents, `items[${index}].unitCostCents`);
    const lineTotalCents = safeCents(BigInt(quantity) * BigInt(unitCostCents), 'Purchase line total');
    total += BigInt(lineTotalCents);
    if (total > MAX_SAFE_CENTS) throw new HttpError(400, 'Purchase invoice total exceeds the safe integer-cents range.');
    return { materialId, quantity, unitCostCents, lineTotalCents };
  });
  if (total < 1n) throw new HttpError(400, 'Purchase invoice total must be greater than zero.');
  return { items, totalCents: Number(total) };
}

async function nextInvoiceCode(prefix, executor) {
  const rows = await executor.query('SELECT code FROM invoices WHERE code LIKE $1', [`${prefix}-%`]);
  const largest = rows.reduce((max, row) => {
    const match = new RegExp(`^${prefix}-(\\d+)$`).exec(row.code);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 1000);
  return `${prefix}-${String(largest + 1).padStart(4, '0')}`;
}

export async function createPurchaseInvoiceNeon(input, actorId = null, executor = pgExecutor) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['supplier', 'employeeId', 'items', 'notes', 'operationId']);
  const supplier = requireText(body.supplier, 'supplier', { maxLength: 200 });
  const employeeId = body.employeeId == null ? null : positiveId(body.employeeId, 'employeeId');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  const { items, totalCents } = normalizePurchaseItems(body.items);
  if (body.operationId !== undefined && (typeof body.operationId !== 'string' || !OPERATION_ID_PATTERN.test(body.operationId))) {
    throw new HttpError(400, 'operationId must be a UUID v4.');
  }
  if (body.operationId !== undefined && (!Number.isSafeInteger(actorId) || actorId < 1)) {
    throw new HttpError(401, 'An authenticated finance actor is required for idempotent purchase invoices.');
  }
  const operationId = body.operationId?.toLowerCase() ?? null;
  const payloadSha256 = operationId
    ? createHash('sha256').update(JSON.stringify({ supplier, employeeId, items, notes: notes ?? null })).digest('hex')
    : null;

  const result = await withTransaction(executor, async (tx) => {
    if (operationId) {
      const existing = await tx.queryOne(`
        SELECT actor_id, payload_sha256, invoice_id FROM finance_purchase_invoice_operations
        WHERE operation_id = $1
      `, [operationId]);
      if (existing) {
        if (Number(existing.actor_id) !== actorId || existing.payload_sha256 !== payloadSha256) {
          throw new HttpError(409, 'operationId was already used for different purchase invoice content or by another actor.', {
            apiCode: 'FINANCE_OPERATION_ID_CONFLICT',
          });
        }
        return { invoiceId: Number(existing.invoice_id), idempotent: true };
      }
    }
    const entryDate = new Date().toISOString().slice(0, 10);
    await assertOperationalLedgerEventReadyNeon('supplier_invoice', entryDate, tx);
    if (employeeId !== null && !await tx.queryOne(
      'SELECT 1 FROM employees WHERE id = $1 AND active = 1 AND deleted_at IS NULL',
      [employeeId],
    )) throw new HttpError(404, 'Active employee was not found.');

    const code = await nextInvoiceCode('PUR', tx);
    const inserted = await tx.queryOne(`
      INSERT INTO invoices
        (code, kind, supplier, employee_id, subtotal_cents, tax_cents,
         total_cents, paid_total_cents, remaining_cents, payment_status,
         status, notes, created_by)
      VALUES ($1, 'purchase', $2, $3, $4, 0, $4, 0, $4, 'unpaid', 'approved', $5, $6)
      RETURNING id, created_at
    `, [code, supplier, employeeId, totalCents, notes, actorId]);
    const invoiceId = Number(inserted.id);
    const auditItems = [];
    for (const [index, item] of items.entries()) {
      const material = await tx.queryOne(`
        SELECT id, code, name, unit, stock FROM materials
        WHERE id = $1 AND active = 1 AND deleted_at IS NULL FOR UPDATE
      `, [item.materialId]);
      if (!material) throw new HttpError(404, `Active material ${item.materialId} was not found.`);
      if (!Number.isInteger(Number(material.stock))) {
        throw new HttpError(409, `Main stock for ${material.code} has a fractional legacy balance; reconcile a physical stock count before receiving more.`);
      }
      const oldStock = Number(material.stock);
      const newStock = oldStock + item.quantity;
      if (!Number.isFinite(newStock) || newStock > MAX_QUANTITY) {
        throw new HttpError(400, `Purchase quantity would exceed stock capacity for ${material.code}.`);
      }
      await tx.execute(`
        INSERT INTO invoice_items
          (invoice_id, line_number, material_id, material_code, material_name, unit,
           quantity, unit_cost_cents, line_total_cents)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      `, [invoiceId, index + 1, Number(material.id), material.code, material.name, material.unit,
        item.quantity, item.unitCostCents, item.lineTotalCents]);
      await tx.execute('UPDATE materials SET stock = $1, unit_cost_cents = $2 WHERE id = $3',
        [newStock, item.unitCostCents, Number(material.id)]);
      const movement = await tx.queryOne(`
        INSERT INTO inventory_movements
          (material_id, kind, quantity, warehouse, reference, source_type, source_id, notes, created_by)
        VALUES ($1, 'purchase', $2, 'main', $3, 'manual', $4, $5, $6)
        RETURNING id
      `, [Number(material.id), item.quantity, code, invoiceId, `Supplier: ${supplier}`, actorId]);
      auditItems.push({
        material_id: Number(material.id), material_code: material.code, previous_stock: oldStock,
        quantity: item.quantity, new_stock: newStock, unit_cost_cents: item.unitCostCents,
        line_total_cents: item.lineTotalCents, movement_id: Number(movement.id),
      });
    }
    await recordAuditAsync({
      tx, actorId, action: 'purchase_invoice', entityType: 'invoice', entityId: invoiceId,
      newValues: {
        code, kind: 'purchase', supplier, total_cents: totalCents, paid_total_cents: 0,
        remaining_cents: totalCents, payment_status: 'unpaid', items: auditItems,
      },
    });
    await postOperationalLedgerEventNeon({
      eventKey: 'supplier_invoice', sourceId: invoiceId, sourceKey: `supplier_invoice:${invoiceId}`,
      entryDate: dateOnly(inserted.created_at), description: `فاتورة مورد ${code}`,
      actorId, amounts: { amountCents: totalCents },
    }, tx);
    if (operationId) {
      await tx.execute(`
        INSERT INTO finance_purchase_invoice_operations (operation_id, actor_id, payload_sha256, invoice_id)
        VALUES ($1, $2, $3, $4)
      `, [operationId, actorId, payloadSha256, invoiceId]);
    }
    return { invoiceId, idempotent: false };
  });
  return { ...await readInvoice(result.invoiceId, executor), ...(result.idempotent ? { idempotent: true } : {}) };
}

function roundedLineTotal(quantity, unitCostCents) {
  if (!Number.isFinite(Number(quantity)) || Number(quantity) <= 0) {
    throw new HttpError(400, 'Purchase quantity must be a positive finite number.');
  }
  const quantityText = String(quantity).toLowerCase();
  const [coefficient, exponentText] = quantityText.split('e');
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  const [whole, fractional = ''] = coefficient.split('.');
  let numerator = BigInt(`${whole}${fractional}`) * BigInt(unitCostCents);
  const scale = fractional.length - exponent;
  const denominator = scale > 0 ? 10n ** BigInt(scale) : 1n;
  if (scale < 0) numerator *= 10n ** BigInt(-scale);
  return safeCents((numerator + denominator / 2n) / denominator, 'Matched purchase invoice total');
}

export async function createMatchedPurchaseInvoiceNeon(input, actorId = null, executor = pgExecutor) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['purchaseOrderId', 'goodsReceiptId', 'supplier', 'notes', 'operationId', 'items']);
  const purchaseOrderId = positiveId(body.purchaseOrderId, 'purchaseOrderId');
  const goodsReceiptId = body.goodsReceiptId ? positiveId(body.goodsReceiptId, 'goodsReceiptId') : null;
  const supplierOverride = body.supplier == null ? null : requireText(body.supplier, 'supplier', { maxLength: 200 });
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });

  const invoiceId = await withTransaction(executor, async (tx) => {
    const po = await tx.queryOne(`
      SELECT id, po_code, supplier, workshop_order_id, status
      FROM purchase_orders WHERE id = $1 FOR UPDATE
    `, [purchaseOrderId]);
    if (!po) throw new HttpError(404, 'Purchase order was not found.');
    if (!['approved', 'partially_received', 'received'].includes(po.status)) {
      throw new HttpError(409, `Invoices can only be matched to approved or received purchase orders (current: ${po.status}).`);
    }
    if (goodsReceiptId) {
      const gr = await tx.queryOne('SELECT id, purchase_order_id FROM goods_receipts WHERE id = $1', [goodsReceiptId]);
      if (!gr || Number(gr.purchase_order_id) !== purchaseOrderId) {
        throw new HttpError(404, 'Goods receipt was not found for this purchase order.');
      }
    }
    const existing = await tx.queryOne(`
      SELECT id FROM invoices WHERE purchase_order_id = $1 AND kind = 'purchase' AND deleted_at IS NULL
    `, [purchaseOrderId]);
    if (existing) return Number(existing.id);
    const supplier = supplierOverride ?? po.supplier;
    const poItems = await tx.query(`
      SELECT poi.*, material.code AS material_code, material.name AS material_name, material.unit
      FROM purchase_order_items poi
      JOIN materials material ON material.id = poi.material_id
      WHERE poi.purchase_order_id = $1 ORDER BY poi.id
    `, [purchaseOrderId]);
    if (!poItems.length) throw new HttpError(400, 'Purchase order has no items to invoice.');
    const lineItems = poItems.map((item) => {
      const quantity = Number(item.received_quantity) > 0 ? Number(item.received_quantity) : Number(item.quantity);
      const unitCostCents = Number(item.unit_cost_cents);
      return {
        materialId: Number(item.material_id), materialCode: item.material_code,
        materialName: item.material_name, unit: item.unit, quantity, unitCostCents,
        lineTotalCents: roundedLineTotal(quantity, unitCostCents),
      };
    });
    const totalCents = safeCents(lineItems.reduce((sum, item) => sum + BigInt(item.lineTotalCents), 0n),
      'Matched purchase invoice total');
    const entryDate = new Date().toISOString().slice(0, 10);
    await assertOperationalLedgerEventReadyNeon('supplier_invoice', entryDate, tx);
    const code = await nextInvoiceCode('PUR', tx);
    const inserted = await tx.queryOne(`
      INSERT INTO invoices
        (code, kind, supplier, purchase_order_id, goods_receipt_id, workshop_order_id,
         subtotal_cents, tax_cents, total_cents, paid_total_cents, remaining_cents,
         payment_status, status, notes, created_by)
      VALUES ($1, 'purchase', $2, $3, $4, $5, $6, 0, $6, 0, $6, 'unpaid', 'approved', $7, $8)
      RETURNING id, created_at
    `, [code, supplier, purchaseOrderId, goodsReceiptId, po.workshop_order_id, totalCents, notes, actorId]);
    const id = Number(inserted.id);
    for (const [index, item] of lineItems.entries()) {
      await tx.execute(`
        INSERT INTO invoice_items
          (invoice_id, line_number, material_id, material_code, material_name, unit,
           quantity, unit_cost_cents, line_total_cents)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      `, [id, index + 1, item.materialId, item.materialCode, item.materialName, item.unit,
        item.quantity, item.unitCostCents, item.lineTotalCents]);
    }
    await recordAuditAsync({
      tx, actorId, action: 'purchase_invoice', entityType: 'invoice', entityId: id,
      newValues: {
        code, kind: 'purchase', purchase_order_id: purchaseOrderId,
        workshop_order_id: po.workshop_order_id, supplier, total_cents: totalCents,
        paid_total_cents: 0, remaining_cents: totalCents, payment_status: 'unpaid',
        items: lineItems.map(({ materialId, materialCode, quantity, unitCostCents, lineTotalCents }) => ({
          material_id: materialId, material_code: materialCode, quantity,
          unit_cost_cents: unitCostCents, line_total_cents: lineTotalCents,
        })),
      },
    });
    await postOperationalLedgerEventNeon({
      eventKey: 'supplier_invoice', sourceId: id, sourceKey: `supplier_invoice:${id}`,
      entryDate: dateOnly(inserted.created_at), description: `فاتورة مورد ${code}`,
      actorId, amounts: { amountCents: totalCents },
    }, tx);
    return id;
  });
  return readInvoice(invoiceId, executor);
}

async function recordSettlement(invoiceIdInput, input, actorId, operationType, executor) {
  const id = positiveId(invoiceIdInput, 'invoiceId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['amountCents', 'notes', 'operationId']);
  const amountCents = nonNegativeInteger(body.amountCents, 'amountCents');
  if (amountCents < 1) throw new HttpError(400, 'amountCents must be greater than zero.');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  const operation = makeOperation(body, actorId, operationType, id, amountCents, notes);

  return withTransaction(executor, async (tx) => {
    const replay = await replaySettlement(operation, tx);
    if (replay) return replay;
    const invoice = await tx.queryOne(`
      SELECT id, code, kind, status, supplier, employee_id, total_cents, paid_total_cents, remaining_cents
      FROM invoices WHERE id = $1 AND deleted_at IS NULL FOR UPDATE
    `, [id]);
    if (!invoice) throw new HttpError(404, 'Invoice was not found.');
    const expectedKind = operationType === 'purchase_payment' ? 'purchase' : 'sales';
    const noun = operationType === 'purchase_payment' ? 'Payments' : 'Receipts';
    if (invoice.kind !== expectedKind || invoice.status !== 'approved') {
      throw new HttpError(409, `${noun} can only be applied to approved ${expectedKind} invoices.`);
    }
    const remaining = BigInt(invoice.remaining_cents);
    if (BigInt(amountCents) > remaining) {
      throw new HttpError(409, `${operationType === 'purchase_payment' ? 'Payment' : 'Receipt'} amount cannot exceed the invoice remaining balance.`);
    }
    if (!operation && (env.financeRequireSettlementOperationId || await isOperationalLedgerEnabledNeon(tx))) {
      throw new HttpError(400,
        'operationId is required to record a settlement. Resend the request with a UUID v4 operationId and reuse the same value on retry.',
        { apiCode: 'FINANCE_OPERATION_ID_REQUIRED' });
    }
    const paid = BigInt(invoice.paid_total_cents) + BigInt(amountCents);
    if (paid > MAX_SAFE_CENTS || paid > BigInt(invoice.total_cents)) {
      throw new HttpError(400, 'Settlement would exceed the invoice total or safe integer-cents range.');
    }
    if (operationType === 'purchase_payment') {
      await assertOperationalLedgerEventReadyNeon('supplier_payment', new Date().toISOString().slice(0, 10), tx);
      await assertCashAvailableNeon(amountCents, tx);
    }
    const remainingCents = BigInt(invoice.total_cents) - paid;
    const paymentStatus = remainingCents === 0n ? 'paid' : 'partial';
    await tx.execute(`
      UPDATE invoices SET paid_total_cents = $1, remaining_cents = $2, payment_status = $3 WHERE id = $4
    `, [Number(paid), Number(remainingCents), paymentStatus, id]);
    const treasuryEntryId = await insertTreasuryEntryNeon({
      executor: tx,
      kind: operationType === 'purchase_payment' ? 'expense' : 'income',
      category: operationType === 'purchase_payment' ? PURCHASE_CATEGORY : RECEIPT_CATEGORY,
      amountCents, invoiceId: id,
      employeeId: operationType === 'purchase_payment' ? (invoice.employee_id === null ? null : Number(invoice.employee_id)) : null,
      reference: invoice.code,
      notes: notes ?? (operationType === 'purchase_payment' ? invoice.supplier : null),
      actorId,
    });
    const treasuryEntry = await tx.queryOne('SELECT * FROM treasury_entries WHERE id = $1', [treasuryEntryId]);
    const entryDate = dateOnly(treasuryEntry.created_at);
    if (operationType === 'purchase_payment') {
      await postOperationalLedgerEventNeon({
        eventKey: 'supplier_payment', sourceId: treasuryEntryId,
        sourceKey: `supplier_payment:treasury:${treasuryEntryId}`,
        entryDate, description: `سداد فاتورة مورد ${invoice.code}`, actorId,
        amounts: { amountCents },
      }, tx);
    } else {
      await postSalesReceiptJournalNeon({
        invoiceId: id, code: invoice.code, amountCents, treasuryEntryId, entryDate, actorId, executor: tx,
      });
    }
    await recordAuditAsync({
      tx, actorId,
      action: operationType,
      entityType: 'invoice',
      entityId: id,
      oldValues: {
        paid_total_cents: Number(invoice.paid_total_cents),
        remaining_cents: Number(invoice.remaining_cents),
        payment_status: Number(invoice.paid_total_cents) === 0 ? 'unpaid' : 'partial',
      },
      newValues: {
        paid_total_cents: Number(paid), remaining_cents: Number(remainingCents),
        payment_status: paymentStatus, treasury_entry_id: treasuryEntryId,
      },
    });
    const response = { invoice: await readInvoice(id, tx), treasuryEntry };
    if (operation) {
      await tx.execute(`
        INSERT INTO finance_settlement_operations
          (operation_id, actor_id, operation_type, invoice_id, payload_sha256, response_json)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, [operation.operationId, operation.actorId, operation.operationType, operation.invoiceId,
        operation.payloadSha256, JSON.stringify(response)]);
    }
    return response;
  });
}

export async function recordPurchasePaymentNeon(invoiceId, input, actorId = null, executor = pgExecutor) {
  return recordSettlement(invoiceId, input, actorId, 'purchase_payment', executor);
}

export async function recordSalesReceiptNeon(invoiceId, input, actorId = null, executor = pgExecutor) {
  return recordSettlement(invoiceId, input, actorId, 'sales_receipt', executor);
}
