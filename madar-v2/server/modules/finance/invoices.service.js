import { createHash } from 'node:crypto';
import { env } from '../../config/env.js';
import { db } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import {
  allowOnlyKeys,
  HttpError,
  nonNegativeInteger,
  optionalText,
  positiveId,
  requireObject,
  requireText,
} from '../http.js';
import { assertCashAvailable, insertTreasuryEntry, MAX_SAFE_CENTS, toSafeCents } from './treasury.service.js';
import { postSalesInvoiceJournal, postSalesReceiptJournal } from './ledger.service.js';
import {
  assertOperationalLedgerEventReady,
  isOperationalLedgerEnabled,
  postOperationalLedgerEvent,
} from './operational-ledger.service.js';

const PURCHASE_CATEGORY = 'مشتريات خامات ومواد';
const RECEIPT_CATEGORY = 'تحصيل مبيعات';
const MAX_QUANTITY = 1_000_000_000_000;
const INVOICE_KINDS = ['sales', 'purchase', 'other_expense'];
const SETTLEMENT_OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function settlementOperation(body, actorId, operationType, invoiceId, amountCents, notes) {
  const operationId = body.operationId;
  if (operationId === undefined) return null;
  if (typeof operationId !== 'string' || !SETTLEMENT_OPERATION_ID_PATTERN.test(operationId)) {
    throw new HttpError(400, 'operationId must be a UUID v4.');
  }
  if (!Number.isSafeInteger(actorId) || actorId < 1) {
    throw new HttpError(401, 'An authenticated finance actor is required for idempotent settlement.');
  }
  const payload = JSON.stringify({ operationType, invoiceId, amountCents, notes: notes ?? null });
  return {
    operationId: operationId.toLowerCase(),
    actorId,
    operationType,
    invoiceId,
    payloadSha256: createHash('sha256').update(payload).digest('hex'),
  };
}

// Every settlement should carry a client-owned retry identifier. Without one
// the server cannot distinguish a network retry from a genuine second payment,
// so a lost response could take the money twice. Enforcing that is opt-in
// (MADAR_FINANCE_REQUIRE_OPERATION_ID=1) because released desktop builds older
// than 2.4.x legitimately omit it, and phase4-finance.test.js pins that legacy
// contract. The rejection happens after the invoice/amount checks so legacy
// callers keep receiving the same business errors (404/409) as before.
function requireSettlementOperation(operation, database = db) {
  if (operation) return operation;
  if (!env.financeRequireSettlementOperationId && !isOperationalLedgerEnabled(database)) return null;
  throw new HttpError(400,
    'operationId is required to record a settlement. Resend the request with a UUID v4 operationId and reuse the same value on retry.',
    { apiCode: 'FINANCE_OPERATION_ID_REQUIRED' });
}

/**
 * Read back one settlement the authenticated actor already recorded. Clients use
 * this after a lost response (or an operationId conflict) to find out whether
 * the money actually moved before starting a new attempt. Strictly actor-scoped:
 * another actor's operation is indistinguishable from a missing one.
 */
export function getSettlementOperation(operationIdInput, actorId = null, database = db) {
  if (!Number.isSafeInteger(actorId) || actorId < 1) {
    throw new HttpError(401, 'An authenticated finance actor is required.');
  }
  if (typeof operationIdInput !== 'string' || !SETTLEMENT_OPERATION_ID_PATTERN.test(operationIdInput)) {
    throw new HttpError(400, 'operationId must be a UUID v4.');
  }
  const operationId = operationIdInput.toLowerCase();
  const row = database.prepare(`
    SELECT operation_type, invoice_id, response_json, created_at
    FROM finance_settlement_operations
    WHERE operation_id = ? AND actor_id = ?
  `).get(operationId, actorId);
  if (!row) {
    throw new HttpError(404, 'Settlement operation was not found.', {
      apiCode: 'FINANCE_OPERATION_NOT_FOUND',
    });
  }
  const response = JSON.parse(row.response_json);
  const treasuryEntry = response?.treasuryEntry ?? null;
  return {
    operationId,
    operationType: row.operation_type,
    invoiceId: Number(row.invoice_id),
    amountCents: treasuryEntry?.amount_cents ?? null,
    treasuryEntryId: treasuryEntry?.id ?? null,
    invoice: response?.invoice ?? null,
    recordedAt: row.created_at,
  };
}

function replaySettlement(database, operation) {
  if (!operation) return null;
  const existing = database.prepare(`
    SELECT actor_id, operation_type, invoice_id, payload_sha256, response_json
    FROM finance_settlement_operations WHERE operation_id = ?
  `).get(operation.operationId);
  if (!existing) return null;
  if (Number(existing.actor_id) !== operation.actorId
      || existing.operation_type !== operation.operationType
      || Number(existing.invoice_id) !== operation.invoiceId
      || existing.payload_sha256 !== operation.payloadSha256) {
    throw new HttpError(409, 'operationId was already used for different financial content or by another actor.', {
      apiCode: 'FINANCE_OPERATION_ID_CONFLICT',
    });
  }
  return { ...JSON.parse(existing.response_json), idempotent: true };
}

function purchaseInvoiceOperation(body, actorId, supplier, employeeId, items, notes) {
  if (body.operationId === undefined) return null;
  if (typeof body.operationId !== 'string' || !SETTLEMENT_OPERATION_ID_PATTERN.test(body.operationId)) {
    throw new HttpError(400, 'operationId must be a UUID v4.');
  }
  if (!Number.isSafeInteger(actorId) || actorId < 1) {
    throw new HttpError(401, 'An authenticated finance actor is required for idempotent purchase invoices.');
  }
  const payload = JSON.stringify({ supplier, employeeId, items, notes: notes ?? null });
  return {
    operationId: body.operationId.toLowerCase(),
    actorId,
    payloadSha256: createHash('sha256').update(payload).digest('hex'),
  };
}

function replayPurchaseInvoiceOperation(database, operation) {
  if (!operation) return null;
  const existing = database.prepare(`
    SELECT actor_id, payload_sha256, invoice_id
    FROM finance_purchase_invoice_operations WHERE operation_id = ?
  `).get(operation.operationId);
  if (!existing) return null;
  if (Number(existing.actor_id) !== operation.actorId
      || existing.payload_sha256 !== operation.payloadSha256) {
    throw new HttpError(409, 'operationId was already used for different purchase invoice content or by another actor.', {
      apiCode: 'FINANCE_OPERATION_ID_CONFLICT',
    });
  }
  return { invoiceId: Number(existing.invoice_id), idempotent: true };
}

export function getPurchaseInvoiceOperation(operationIdInput, actorId = null, database = db) {
  if (!Number.isSafeInteger(actorId) || actorId < 1) {
    throw new HttpError(401, 'An authenticated finance actor is required.');
  }
  if (typeof operationIdInput !== 'string' || !SETTLEMENT_OPERATION_ID_PATTERN.test(operationIdInput)) {
    throw new HttpError(400, 'operationId must be a UUID v4.');
  }
  const row = database.prepare(`
    SELECT invoice_id, created_at FROM finance_purchase_invoice_operations
    WHERE operation_id = ? AND actor_id = ?
  `).get(operationIdInput.toLowerCase(), actorId);
  if (!row) {
    throw new HttpError(404, 'Purchase invoice operation was not found.', {
      apiCode: 'FINANCE_OPERATION_NOT_FOUND',
    });
  }
  return {
    operationId: operationIdInput.toLowerCase(),
    invoice: getInvoice(Number(row.invoice_id), database),
    recordedAt: row.created_at,
  };
}

function positiveQuantity(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_QUANTITY) {
    throw new HttpError(400, `${label} must be a positive finite quantity.`);
  }
  return value;
}

function decimalRational(value) {
  const [coefficient, exponentText] = value.toString().toLowerCase().split('e');
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  const [whole, fractional = ''] = coefficient.split('.');
  let numerator = BigInt(`${whole}${fractional}`);
  const decimalPlaces = fractional.length - exponent;
  if (decimalPlaces < 0) {
    numerator *= 10n ** BigInt(-decimalPlaces);
    return { numerator, denominator: 1n };
  }
  return { numerator, denominator: 10n ** BigInt(decimalPlaces) };
}

function calculateLineTotalCents(item) {
  const { numerator, denominator } = decimalRational(item.quantity);
  const product = numerator * BigInt(item.unitCostCents);
  if (product % denominator !== 0n) {
    throw new HttpError(400, 'Purchase line total must resolve to an integer number of cents.');
  }
  return toSafeCents(product / denominator, 'Purchase line total');
}

export function calculateRoundedLineTotalCents(quantity, unitCostCents, label = 'Purchase line total') {
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0) {
    throw new HttpError(400, 'Purchase quantity must be a positive finite number.');
  }
  if (!Number.isSafeInteger(unitCostCents) || unitCostCents < 0) {
    throw new HttpError(400, 'Purchase unit cost must be a non-negative safe integer number of cents.');
  }
  const { numerator, denominator } = decimalRational(quantity);
  const product = numerator * BigInt(unitCostCents);
  const roundedCents = (product + denominator / 2n) / denominator;
  if (roundedCents > MAX_SAFE_CENTS) {
    throw new HttpError(400, `${label} exceeds the safe integer-cents range.`);
  }
  return Number(roundedCents);
}

export function nextInvoiceCode(prefix, database) {
  const rows = database.prepare('SELECT code FROM invoices WHERE code GLOB ?').all(`${prefix}-[0-9]*`);
  const largest = rows.reduce((maximum, row) => {
    const match = new RegExp(`^${prefix}-(\\d+)$`).exec(row.code);
    return match ? Math.max(maximum, Number(match[1])) : maximum;
  }, 1000);
  return `${prefix}-${String(largest + 1).padStart(4, '0')}`;
}

export function getInvoice(invoiceId, database = db) {
  const id = positiveId(invoiceId, 'invoiceId');
  const invoice = database.prepare(`
    SELECT invoice.*, client.code AS client_code, client.name AS client_name,
      workshop_order.order_code AS workshop_order_code
    FROM invoices invoice
    LEFT JOIN clients client ON client.id = invoice.client_id
    LEFT JOIN workshop_orders workshop_order ON workshop_order.id = invoice.workshop_order_id
    WHERE invoice.id = ?
  `).get(id);
  if (!invoice) throw new HttpError(404, 'Invoice was not found.');
  const items = database.prepare(`
    SELECT id, line_number, material_id, material_code, material_name,
      unit, quantity, unit_cost_cents, line_total_cents
    FROM invoice_items WHERE invoice_id = ? ORDER BY line_number
  `).all(invoice.id);
  const salesLines = database.prepare(`
    SELECT id, line_number, description, quantity, unit, unit_price_cents, line_total_cents
    FROM sales_invoice_lines WHERE invoice_id = ? ORDER BY line_number
  `).all(invoice.id);
  return { ...invoice, items, salesLines };
}

function assertActiveEmployee(employeeId, database) {
  if (employeeId === null) return;
  if (!database.prepare('SELECT 1 FROM employees WHERE id = ? AND active = 1 AND deleted_at IS NULL').get(employeeId)) {
    throw new HttpError(404, 'Active employee was not found.');
  }
}

function normalizePurchaseItems(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 200) {
    throw new HttpError(400, 'items must contain between 1 and 200 purchase lines.');
  }
  const seenMaterialIds = new Set();
  let total = 0n;
  const items = value.map((row, index) => {
    const item = requireObject(row, `items[${index}]`);
    allowOnlyKeys(item, ['materialId', 'quantity', 'unitCostCents']);
    const materialId = positiveId(item.materialId, `items[${index}].materialId`);
    if (seenMaterialIds.has(materialId)) {
      throw new HttpError(400, 'A material can appear only once per purchase invoice.');
    }
    seenMaterialIds.add(materialId);
    const purchaseQuantity = positiveQuantity(item.quantity, `items[${index}].quantity`);
    if (!Number.isInteger(purchaseQuantity)) {
      throw new HttpError(400, `items[${index}].quantity must be a whole-unit main-warehouse quantity.`);
    }
    const normalized = {
      materialId,
      quantity: purchaseQuantity,
      unitCostCents: nonNegativeInteger(item.unitCostCents, `items[${index}].unitCostCents`),
    };
    normalized.lineTotalCents = calculateLineTotalCents(normalized);
    total += BigInt(normalized.lineTotalCents);
    if (total > MAX_SAFE_CENTS) throw new HttpError(400, 'Purchase invoice total exceeds the safe integer-cents range.');
    return normalized;
  });
  if (total <= 0n) throw new HttpError(400, 'Purchase invoice total must be greater than zero.');
  return { items, totalCents: Number(total) };
}

export function listInvoices(kind, database = db) {
  if (kind !== undefined && !INVOICE_KINDS.includes(kind)) {
    throw new HttpError(400, `kind must be one of: ${INVOICE_KINDS.join(', ')}.`);
  }
  const filter = kind === undefined ? '' : 'AND invoice.kind = ?';
  const parameters = kind === undefined ? [] : [kind];
  return database.prepare(`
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
    WHERE invoice.deleted_at IS NULL ${filter}
    ORDER BY invoice.created_at DESC, invoice.id DESC
  `).all(...parameters);
}

export function createPurchaseInvoice(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['supplier', 'employeeId', 'items', 'notes', 'operationId']);
  const supplier = requireText(body.supplier, 'supplier', { maxLength: 200 });
  const employeeId = body.employeeId === undefined || body.employeeId === null
    ? null
    : positiveId(body.employeeId, 'employeeId');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  const { items, totalCents } = normalizePurchaseItems(body.items);
  const operation = purchaseInvoiceOperation(body, actorId, supplier, employeeId, items, notes);
  if (isOperationalLedgerEnabled(database)) requireSettlementOperation(operation, database);

  const result = database.transaction(() => {
    const replay = replayPurchaseInvoiceOperation(database, operation);
    if (replay) return replay;
    const entryDate = new Date().toISOString().slice(0, 10);
    assertOperationalLedgerEventReady('supplier_invoice', entryDate, database);
    assertActiveEmployee(employeeId, database);
    const invoiceCode = nextInvoiceCode('PUR', database);
    const invoiceResult = database.prepare(`
      INSERT INTO invoices
        (code, kind, supplier, employee_id, subtotal_cents, tax_cents,
         total_cents, paid_total_cents, remaining_cents, payment_status,
         status, notes, created_by)
      VALUES (?, 'purchase', ?, ?, ?, 0, ?, 0, ?, 'unpaid', 'approved', ?, ?)
    `).run(invoiceCode, supplier, employeeId, totalCents, totalCents, totalCents, notes, actorId);
    const id = Number(invoiceResult.lastInsertRowid);
    const getMaterial = database.prepare(`
      SELECT id, code, name, unit, stock FROM materials
      WHERE id = ? AND active = 1 AND deleted_at IS NULL
    `);
    const insertLine = database.prepare(`
      INSERT INTO invoice_items
        (invoice_id, line_number, material_id, material_code, material_name,
         unit, quantity, unit_cost_cents, line_total_cents)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updateMaterial = database.prepare('UPDATE materials SET stock = ?, unit_cost_cents = ? WHERE id = ?');
    const insertMovement = database.prepare(`
      INSERT INTO inventory_movements
        (material_id, kind, quantity, warehouse, reference, source_type, source_id, notes, created_by)
      VALUES (?, 'purchase', ?, 'main', ?, 'manual', ?, ?, ?)
    `);
    const auditItems = [];
    for (const [index, item] of items.entries()) {
      const material = getMaterial.get(item.materialId);
      if (!material) throw new HttpError(404, `Active material ${item.materialId} was not found.`);
      if (!Number.isInteger(material.stock)) {
        throw new HttpError(409, `Main stock for ${material.code} has a fractional legacy balance; reconcile a physical stock count before receiving more.`);
      }
      const nextStock = material.stock + item.quantity;
      if (!Number.isFinite(nextStock) || nextStock > MAX_QUANTITY) {
        throw new HttpError(400, `Purchase quantity would exceed stock capacity for ${material.code}.`);
      }
      insertLine.run(
        id,
        index + 1,
        material.id,
        material.code,
        material.name,
        material.unit,
        item.quantity,
        item.unitCostCents,
        item.lineTotalCents,
      );
      updateMaterial.run(nextStock, item.unitCostCents, material.id);
      const movementId = Number(insertMovement.run(
        material.id,
        item.quantity,
        invoiceCode,
        id,
        `Supplier: ${supplier}`,
        actorId,
      ).lastInsertRowid);
      auditItems.push({
        material_id: material.id,
        material_code: material.code,
        previous_stock: material.stock,
        quantity: item.quantity,
        new_stock: nextStock,
        unit_cost_cents: item.unitCostCents,
        line_total_cents: item.lineTotalCents,
        movement_id: movementId,
      });
    }

    recordAudit({
      database,
      actorId,
      action: 'purchase_invoice',
      entityType: 'invoice',
      entityId: id,
      newValues: {
        code: invoiceCode,
        kind: 'purchase',
        supplier,
        total_cents: totalCents,
        paid_total_cents: 0,
        remaining_cents: totalCents,
        payment_status: 'unpaid',
        items: auditItems,
      },
    });
    const invoiceDate = database.prepare('SELECT date(created_at) AS entry_date FROM invoices WHERE id = ?').get(id).entry_date;
    postOperationalLedgerEvent({
      eventKey: 'supplier_invoice',
      sourceId: id,
      sourceKey: 'supplier_invoice:' + id,
      entryDate: invoiceDate,
      description: 'فاتورة مورد ' + invoiceCode,
      actorId,
      amounts: { amountCents: totalCents },
    }, database);
    if (operation) {
      database.prepare(`
        INSERT INTO finance_purchase_invoice_operations
          (operation_id, actor_id, payload_sha256, invoice_id)
        VALUES (?, ?, ?, ?)
      `).run(operation.operationId, operation.actorId, operation.payloadSha256, id);
    }
    return { invoiceId: id, idempotent: false };
  }).immediate();

  return {
    ...getInvoice(result.invoiceId, database),
    ...(result.idempotent ? { idempotent: true } : {}),
  };
}

export function createMatchedPurchaseInvoice(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['purchaseOrderId', 'goodsReceiptId', 'supplier', 'notes', 'operationId', 'items']);
  const purchaseOrderId = positiveId(body.purchaseOrderId, 'purchaseOrderId');
  const goodsReceiptId = body.goodsReceiptId ? positiveId(body.goodsReceiptId, 'goodsReceiptId') : null;
  const po = database.prepare(`
    SELECT id, po_code, supplier, workshop_order_id, status, total_cents
    FROM purchase_orders WHERE id = ?
  `).get(purchaseOrderId);
  if (!po) throw new HttpError(404, 'Purchase order was not found.');
  if (!['approved', 'partially_received', 'received'].includes(po.status)) {
    throw new HttpError(409, `Invoices can only be matched to approved or received purchase orders (current: ${po.status}).`);
  }

  if (goodsReceiptId) {
    const gr = database.prepare('SELECT id, purchase_order_id FROM goods_receipts WHERE id = ?').get(goodsReceiptId);
    if (!gr || gr.purchase_order_id !== purchaseOrderId) {
      throw new HttpError(404, 'Goods receipt was not found for this purchase order.');
    }
  }

  const existing = database.prepare(`
    SELECT id FROM invoices
    WHERE purchase_order_id = ? AND kind = 'purchase' AND deleted_at IS NULL
  `).get(purchaseOrderId);
  if (existing) {
    return getInvoice(existing.id, database);
  }

  const supplier = requireText(body.supplier ?? po.supplier, 'supplier', { maxLength: 200 });
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });

  const poItems = database.prepare(`
    SELECT poi.*, m.code AS material_code, m.name AS material_name, m.unit
    FROM purchase_order_items AS poi
    JOIN materials AS m ON m.id = poi.material_id
    WHERE poi.purchase_order_id = ?
    ORDER BY poi.id ASC
  `).all(purchaseOrderId);

  if (!poItems.length) throw new HttpError(400, 'Purchase order has no items to invoice.');

  const totalCentsBigInt = poItems.reduce((total, item) => {
    const quantity = item.received_quantity > 0 ? item.received_quantity : item.quantity;
    const lineTotal = calculateRoundedLineTotalCents(quantity, item.unit_cost_cents, 'Matched purchase invoice total');
    const nextTotal = total + BigInt(lineTotal);
    if (nextTotal > MAX_SAFE_CENTS) {
      throw new HttpError(400, 'Matched purchase invoice total exceeds the safe integer-cents range.');
    }
    return nextTotal;
  }, 0n);
  const totalCents = Number(totalCentsBigInt);

  const invoiceId = database.transaction(() => {
    const concurrent = database.prepare(`
      SELECT id FROM invoices
      WHERE purchase_order_id = ? AND kind = 'purchase' AND deleted_at IS NULL
    `).get(purchaseOrderId);
    if (concurrent) return Number(concurrent.id);
    assertOperationalLedgerEventReady('supplier_invoice', new Date().toISOString().slice(0, 10), database);
    const invoiceCode = nextInvoiceCode('PUR', database);
    const invoiceResult = database.prepare(`
      INSERT INTO invoices
        (code, kind, supplier, purchase_order_id, goods_receipt_id, workshop_order_id, subtotal_cents, tax_cents,
         total_cents, paid_total_cents, remaining_cents, payment_status,
         status, notes, created_by)
      VALUES (?, 'purchase', ?, ?, ?, ?, ?, 0, ?, 0, ?, 'unpaid', 'approved', ?, ?)
    `).run(invoiceCode, supplier, po.id, goodsReceiptId, po.workshop_order_id, totalCents, totalCents, totalCents, notes, actorId);
    const id = Number(invoiceResult.lastInsertRowid);

    const insertLine = database.prepare(`
      INSERT INTO invoice_items
        (invoice_id, line_number, material_id, material_code, material_name,
         unit, quantity, unit_cost_cents, line_total_cents)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const auditItems = [];
    for (const [index, item] of poItems.entries()) {
      const billedQty = item.received_quantity > 0 ? item.received_quantity : item.quantity;
      const lineTotal = calculateRoundedLineTotalCents(billedQty, item.unit_cost_cents);
      insertLine.run(
        id,
        index + 1,
        item.material_id,
        item.material_code,
        item.material_name,
        item.unit,
        billedQty,
        item.unit_cost_cents,
        lineTotal,
      );
      auditItems.push({
        material_id: item.material_id,
        material_code: item.material_code,
        quantity: billedQty,
        unit_cost_cents: item.unit_cost_cents,
        line_total_cents: lineTotal,
      });
    }

    recordAudit({
      database,
      actorId,
      action: 'purchase_invoice',
      entityType: 'invoice',
      entityId: id,
      newValues: {
        code: invoiceCode,
        kind: 'purchase',
        purchase_order_id: po.id,
        workshop_order_id: po.workshop_order_id,
        supplier,
        total_cents: totalCents,
        paid_total_cents: 0,
        remaining_cents: totalCents,
        payment_status: 'unpaid',
        items: auditItems,
      },
    });

    const invoiceDate = database.prepare('SELECT date(created_at) AS entry_date FROM invoices WHERE id = ?').get(id).entry_date;
    postOperationalLedgerEvent({
      eventKey: 'supplier_invoice',
      sourceId: id,
      sourceKey: 'supplier_invoice:' + id,
      entryDate: invoiceDate,
      description: 'فاتورة مورد ' + invoiceCode,
      actorId,
      amounts: { amountCents: totalCents },
    }, database);
    return id;
  }).immediate();

  return getInvoice(invoiceId, database);
}

export function insertSalesInvoiceForWorkshopOrder(workshopOrderId, actorId = null, database = db) {
  const id = positiveId(workshopOrderId, 'workshopOrderId');
  const order = database.prepare(`
    SELECT id, order_code, client_id, sale_price_cents, status, sales_invoice_id
    FROM workshop_orders WHERE id = ? AND deleted_at IS NULL
  `).get(id);
  if (!order) throw new HttpError(404, 'Workshop order was not found.');
  // Delivering an order whose invoice was already issued at quotation approval
  // must reuse that document instead of creating a second one.
  if (order.sales_invoice_id !== null) return getInvoice(order.sales_invoice_id, database);
  const existing = database.prepare(`
    SELECT id FROM invoices WHERE workshop_order_id = ? AND kind = 'sales' AND deleted_at IS NULL
  `).get(id);
  if (existing) return getInvoice(existing.id, database);
  if (order.status !== 'ready') throw new HttpError(409, 'Only ready workshop orders can be invoiced on delivery.');
  const totalCents = nonNegativeInteger(order.sale_price_cents, 'sale_price_cents');
  const code = nextInvoiceCode('INV', database);
  const invoiceId = database.transaction(() => {
    const result = database.prepare(`
      INSERT INTO invoices
        (code, kind, client_id, workshop_order_id, subtotal_cents, tax_cents,
         total_cents, paid_total_cents, remaining_cents, payment_status,
         status, notes, created_by)
      VALUES (?, 'sales', ?, ?, ?, 0, ?, 0, ?, 'unpaid', 'approved', ?, ?)
    `).run(
      code,
      order.client_id,
      order.id,
      totalCents,
      totalCents,
      totalCents,
      `Automated invoice for workshop order ${order.order_code}`,
      actorId,
    );
    const id = Number(result.lastInsertRowid);
    recordAudit({
      database,
      actorId,
      action: 'create_sales_invoice',
      entityType: 'invoice',
      entityId: id,
      newValues: {
        code,
        client_id: order.client_id,
        workshop_order_id: order.id,
        total_cents: totalCents,
        paid_total_cents: 0,
        remaining_cents: totalCents,
        payment_status: 'unpaid',
      },
    });
    if (totalCents > 0) {
      // Same transaction as the invoice: a missing mapping or an unbalanced
      // entry rolls the invoice back instead of leaving it unposted.
      postSalesInvoiceJournal({
        database,
        invoiceId: id,
        code,
        totalCents,
        entryDate: database.prepare('SELECT date(created_at) AS entry_date FROM invoices WHERE id = ?').get(id).entry_date,
        actorId,
      });
    }
    return id;
  })();
  return getInvoice(invoiceId, database);
}

/**
 * Create the sales invoice for a workshop order that was already linked to an
 * approved quotation. Used inside the approval transaction, so a failure here
 * rolls the order back with it. Returns the existing invoice on retry.
 */
export function createSalesInvoiceForQuotationOrder(
  { workshopOrderId, quotationId, subtotalCents, taxCents = 0, notes = null, actorId = null },
  database = db,
) {
  const orderId = positiveId(workshopOrderId, 'workshopOrderId');
  const quoteId = positiveId(quotationId, 'quotationId');
  const order = database.prepare(`
    SELECT id, order_code, client_id, product_name, sales_invoice_id FROM workshop_orders WHERE id = ? AND deleted_at IS NULL
  `).get(orderId);
  if (!order) throw new HttpError(404, 'Workshop order was not found.');
  if (order.sales_invoice_id !== null) return getInvoice(order.sales_invoice_id, database);
  const existing = database.prepare(`
    SELECT id FROM invoices WHERE workshop_order_id = ? AND kind = 'sales' AND deleted_at IS NULL
  `).get(orderId);
  if (existing) return getInvoice(existing.id, database);

  const subtotal = nonNegativeInteger(subtotalCents, 'subtotalCents');
  const tax = nonNegativeInteger(taxCents, 'taxCents');
  const total = subtotal + tax;
  if (!Number.isSafeInteger(total)) throw new HttpError(400, 'Invoice total exceeds the safe integer range.');
  const code = nextInvoiceCode('INV', database);
  const invoiceId = database.transaction(() => {
    const result = database.prepare(`
      INSERT INTO invoices
        (code, kind, client_id, workshop_order_id, quotation_id, subtotal_cents, tax_cents,
         total_cents, paid_total_cents, remaining_cents, payment_status, status, notes, created_by)
      VALUES (?, 'sales', ?, ?, ?, ?, ?, ?, 0, ?, 'unpaid', 'approved', ?, ?)
    `).run(
      code, order.client_id, orderId, quoteId, subtotal, tax, total, total, notes, actorId,
    );
    const id = Number(result.lastInsertRowid);
    database.prepare(`INSERT INTO sales_invoice_lines
      (invoice_id, line_number, description, quantity, unit, unit_price_cents, line_total_cents)
      VALUES (?, 1, ?, 1, 'مشروع', ?, ?)`).run(id, order.product_name, subtotal, subtotal);
    database.prepare('UPDATE workshop_orders SET sales_invoice_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(id, orderId);
    recordAudit({
      database,
      actorId,
      action: 'create_sales_invoice',
      entityType: 'invoice',
      entityId: id,
      newValues: {
        code, client_id: order.client_id, workshop_order_id: orderId, quotation_id: quoteId,
        subtotal_cents: subtotal, tax_cents: tax, total_cents: total,
        paid_total_cents: 0, remaining_cents: total, payment_status: 'unpaid',
      },
    });
    if (total > 0) {
      if (tax > 0) {
        const mapping = database.prepare(`SELECT m.account_id FROM account_mappings m
          JOIN accounts a ON a.id = m.account_id
          WHERE m.mapping_key = 'tax_payable' AND m.approved = 1 AND a.active = 1`).get();
        if (!mapping) {
          throw new HttpError(409, 'Sales tax requires an approved tax_payable account mapping before invoices can be issued.', {
            apiCode: 'VAT_MAPPING_NOT_APPROVED',
          });
        }
      }
      postSalesInvoiceJournal({
        database,
        invoiceId: id,
        code,
        totalCents: total,
        taxCents: tax,
        entryDate: database.prepare('SELECT date(created_at) AS entry_date FROM invoices WHERE id = ?').get(id).entry_date,
        actorId,
      });
    }
    return id;
  })();
  return getInvoice(invoiceId, database);
}

export function recordPurchasePayment(invoiceId, input, actorId = null, database = db) {
  const id = positiveId(invoiceId, 'invoiceId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['amountCents', 'notes', 'operationId']);
  const amountCents = nonNegativeInteger(body.amountCents, 'amountCents');
  if (amountCents < 1) throw new HttpError(400, 'amountCents must be greater than zero.');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  const operation = settlementOperation(body, actorId, 'purchase_payment', id, amountCents, notes);

  const result = database.transaction(() => {
    const replay = replaySettlement(database, operation);
    if (replay) return replay;
    const invoice = database.prepare(`
      SELECT id, code, kind, status, supplier, employee_id,
        total_cents, paid_total_cents, remaining_cents
      FROM invoices WHERE id = ? AND deleted_at IS NULL
    `).get(id);
    if (!invoice) throw new HttpError(404, 'Invoice was not found.');
    if (invoice.kind !== 'purchase' || invoice.status !== 'approved') {
      throw new HttpError(409, 'Payments can only be applied to approved purchase invoices.');
    }
    if (amountCents > invoice.remaining_cents) {
      throw new HttpError(409, 'Payment amount cannot exceed the invoice remaining balance.');
    }
    requireSettlementOperation(operation, database);
    assertOperationalLedgerEventReady('supplier_payment', new Date().toISOString().slice(0, 10), database);
    const paidCents = BigInt(invoice.paid_total_cents) + BigInt(amountCents);
    if (paidCents > MAX_SAFE_CENTS || paidCents > BigInt(invoice.total_cents)) {
      throw new HttpError(400, 'Payment would exceed the invoice total or safe integer-cents range.');
    }
    assertCashAvailable(amountCents, database);
    const remainingCents = BigInt(invoice.total_cents) - paidCents;
    const paymentStatus = remainingCents === 0n ? 'paid' : paidCents === 0n ? 'unpaid' : 'partial';
    database.prepare(`
      UPDATE invoices
      SET paid_total_cents = ?, remaining_cents = ?, payment_status = ?
      WHERE id = ?
    `).run(Number(paidCents), Number(remainingCents), paymentStatus, id);
    const treasuryEntryId = insertTreasuryEntry({
      database,
      kind: 'expense',
      category: PURCHASE_CATEGORY,
      amountCents,
      invoiceId: id,
      employeeId: invoice.employee_id,
      reference: invoice.code,
      notes: notes ?? invoice.supplier,
      actorId,
    });
    const paymentDate = database.prepare('SELECT date(created_at) AS entry_date FROM treasury_entries WHERE id = ?')
      .get(treasuryEntryId).entry_date;
    postOperationalLedgerEvent({
      eventKey: 'supplier_payment',
      sourceId: treasuryEntryId,
      sourceKey: 'supplier_payment:treasury:' + treasuryEntryId,
      entryDate: paymentDate,
      description: 'سداد فاتورة مورد ' + invoice.code,
      actorId,
      amounts: { amountCents },
    }, database);
    recordAudit({
      database,
      actorId,
      action: 'purchase_payment',
      entityType: 'invoice',
      entityId: id,
      oldValues: {
        paid_total_cents: invoice.paid_total_cents,
        remaining_cents: invoice.remaining_cents,
        payment_status: invoice.remaining_cents === invoice.total_cents ? 'unpaid' : 'partial',
      },
      newValues: {
        paid_total_cents: Number(paidCents),
        remaining_cents: Number(remainingCents),
        payment_status: paymentStatus,
        treasury_entry_id: treasuryEntryId,
      },
    });
    const response = {
      invoice: getInvoice(id, database),
      treasuryEntry: database.prepare('SELECT * FROM treasury_entries WHERE id = ?').get(treasuryEntryId),
    };
    if (operation) {
      database.prepare(`
        INSERT INTO finance_settlement_operations
          (operation_id, actor_id, operation_type, invoice_id, payload_sha256, response_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(operation.operationId, operation.actorId, operation.operationType, operation.invoiceId,
        operation.payloadSha256, JSON.stringify(response));
    }
    return response;
  }).immediate();

  return result;
}

export function recordSalesReceipt(invoiceId, input, actorId = null, database = db) {
  const id = positiveId(invoiceId, 'invoiceId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['amountCents', 'notes', 'operationId']);
  const amountCents = nonNegativeInteger(body.amountCents, 'amountCents');
  if (amountCents < 1) throw new HttpError(400, 'amountCents must be greater than zero.');
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  const operation = settlementOperation(body, actorId, 'sales_receipt', id, amountCents, notes);

  const result = database.transaction(() => {
    const replay = replaySettlement(database, operation);
    if (replay) return replay;
    const invoice = database.prepare(`
      SELECT id, code, kind, status, total_cents, paid_total_cents, remaining_cents
      FROM invoices WHERE id = ? AND deleted_at IS NULL
    `).get(id);
    if (!invoice) throw new HttpError(404, 'Invoice was not found.');
    if (invoice.kind !== 'sales' || invoice.status !== 'approved') {
      throw new HttpError(409, 'Receipts can only be applied to approved sales invoices.');
    }
    if (amountCents > invoice.remaining_cents) {
      throw new HttpError(409, 'Receipt amount cannot exceed the invoice remaining balance.');
    }
    requireSettlementOperation(operation, database);
    const paidCents = BigInt(invoice.paid_total_cents) + BigInt(amountCents);
    if (paidCents > MAX_SAFE_CENTS || paidCents > BigInt(invoice.total_cents)) {
      throw new HttpError(400, 'Receipt would exceed the invoice total or safe integer-cents range.');
    }
    const remainingCents = BigInt(invoice.total_cents) - paidCents;
    const paymentStatus = remainingCents === 0n ? 'paid' : paidCents === 0n ? 'unpaid' : 'partial';
    database.prepare(`
      UPDATE invoices
      SET paid_total_cents = ?, remaining_cents = ?, payment_status = ?
      WHERE id = ?
    `).run(Number(paidCents), Number(remainingCents), paymentStatus, id);
    const treasuryEntryId = insertTreasuryEntry({
      database,
      kind: 'income',
      category: RECEIPT_CATEGORY,
      amountCents,
      invoiceId: id,
      reference: invoice.code,
      notes,
      actorId,
    });
    recordAudit({
      database,
      actorId,
      action: 'sales_receipt',
      entityType: 'invoice',
      entityId: id,
      oldValues: {
        paid_total_cents: invoice.paid_total_cents,
        remaining_cents: invoice.remaining_cents,
        payment_status: invoice.remaining_cents === invoice.total_cents ? 'unpaid' : 'partial',
      },
      newValues: {
        paid_total_cents: Number(paidCents),
        remaining_cents: Number(remainingCents),
        payment_status: paymentStatus,
        treasury_entry_id: treasuryEntryId,
      },
    });
    postSalesReceiptJournal({
      database,
      invoiceId: id,
      code: invoice.code,
      amountCents,
      treasuryEntryId,
      entryDate: database.prepare('SELECT date(created_at) AS entry_date FROM treasury_entries WHERE id = ?')
        .get(treasuryEntryId).entry_date,
      actorId,
    });
    const response = {
      invoice: getInvoice(id, database),
      treasuryEntry: database.prepare('SELECT * FROM treasury_entries WHERE id = ?').get(treasuryEntryId),
    };
    if (operation) {
      database.prepare(`
        INSERT INTO finance_settlement_operations
          (operation_id, actor_id, operation_type, invoice_id, payload_sha256, response_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(operation.operationId, operation.actorId, operation.operationType, operation.invoiceId,
        operation.payloadSha256, JSON.stringify(response));
    }
    return response;
  }).immediate();

  return result;
}
