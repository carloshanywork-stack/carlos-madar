import { pgExecutor, toIsoString } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { HttpError, positiveId } from '../http.js';
import { calculateWorkshopOrderCosting, isWorkshopCloseoutSnapshot, workshopCostQueries } from './costing-calculation.js';

function sql(key) {
  let index = 0;
  return workshopCostQueries[key].replace(/\?/g, () => '$' + (++index));
}

function normalizeRows(rows, numberFields, dateFields = []) {
  return rows.map((row) => ({
    ...row,
    ...Object.fromEntries(numberFields.map((key) => [key, row[key] == null ? null : Number(row[key])])),
    ...Object.fromEntries(dateFields.map((key) => [key, toIsoString(row[key])])),
  }));
}

export async function getWorkshopOrderCostingNeon(orderId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const row = await executor.queryOne(sql('cost_order'), [id]);
  if (!row) throw new HttpError(404, 'Workshop order was not found.');
  const order = { ...row, id: Number(row.id) };
  const quoteIds = order.quotation_id ? [order.quotation_id] : [];
  const [invoiceSummary, rawMovements, rawLogs, approvedQuote, snapshot] = await Promise.all([
    executor.queryOne(sql('cost_invoiceSummary'), [id]),
    executor.query(sql('cost_movements'), [id]),
    executor.query(sql('cost_stageLogs'), [id]),
    quoteIds.length ? executor.queryOne(sql('cost_snapshot'), quoteIds) : null,
    quoteIds.length ? executor.queryOne(sql('close_snapshot'), quoteIds) : null,
  ]);
  const movements = normalizeRows(rawMovements,
    ['movement_id', 'material_id', 'offcut_id', 'stamped_unit_cost_cents'], ['issued_at']);
  const stageLogs = normalizeRows(rawLogs, ['id', 'duration_minutes', 'technician_hourly_rate_cents'], ['created_at']);
  const months = [...new Set(stageLogs.map((log) => log.created_at?.slice(0, 7)).filter(Boolean))];
  const rates = months.length ? await executor.query(
    'SELECT year_month, hourly_rate_cents FROM workshop_overhead_rates WHERE year_month = ANY($1::text[])', [months],
  ) : [];
  const overheadRates = new Map(rates.map((rate) => [rate.year_month, rate]));
  let closeoutData;
  if (isWorkshopCloseoutSnapshot(snapshot)) {
    const [closeMovements, expenses, confirmations, startAndEstimate, readiness, timezone] = await Promise.all([
      executor.query(sql('close_rawMovements'), [id]),
      executor.query(sql('close_serviceExpenseRows'), [id]),
      executor.query(sql('close_noExpenseRows'), [id]),
      executor.queryOne(sql('close_startAndEstimate'), quoteIds),
      ['ready', 'delivered_archived'].includes(order.status)
        ? executor.queryOne(sql('readiness'), [String(id), id])
        : null,
      executor.queryOne("SELECT value FROM settings WHERE key = 'timezone'"),
    ]);
    closeoutData = {
      snapshot: normalizeRows([snapshot], ['id', 'version_number', 'created_by'], ['created_at'])[0],
      rawMovements: normalizeRows(closeMovements, ['id', 'material_id', 'offcut_id'], ['created_at']),
      stageLogs,
      serviceExpenseRows: normalizeRows(expenses, ['link_id', 'treasury_entry_id', 'created_by'], ['expense_at', 'linked_at']),
      noExpenseRows: normalizeRows(confirmations, ['id', 'confirmed_by'], ['created_at']),
      approvedQuote,
      startAndEstimate: startAndEstimate && normalizeRows([startAndEstimate], [], ['estimate_started_at', 'first_estimate_at'])[0],
      readiness: readiness && normalizeRows([readiness], ['actor_id'], ['created_at'])[0],
      timezone: timezone?.value,
    };
  }
  return calculateWorkshopOrderCosting({ order, invoiceSummary, movements, stageLogs, overheadRates, approvedQuote, closeoutData });
}

export async function getWorkshopOrderTraceNeon(orderId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'workshopOrderId');
  const order = await executor.queryOne(`SELECT wo.*, c.name AS client_name, c.code AS client_code
    FROM workshop_orders wo JOIN clients c ON c.id = wo.client_id
    WHERE wo.id = $1 AND wo.deleted_at IS NULL`, [id]);
  if (!order) throw new HttpError(404, 'Workshop order was not found.');

  const quotationId = order.quotation_id;
  const [quotation, snapshot, reservations, purchaseRequests, purchaseOrders, bills, stageLogs,
    inspections, materialMovements, salesInvoice, costing] = await Promise.all([
    quotationId ? executor.queryOne('SELECT * FROM product_quotations WHERE id = $1', [quotationId]) : null,
    quotationId ? executor.queryOne(`SELECT * FROM quotation_snapshots WHERE quotation_id = $1
      ORDER BY version_number DESC LIMIT 1`, [quotationId]) : null,
    executor.query(`SELECT r.*, m.code AS material_code, m.name AS material_name
      FROM inventory_reservations r LEFT JOIN materials m ON m.id = r.material_id
      WHERE r.workshop_order_id = $1 ORDER BY r.id`, [id]),
    executor.query(`SELECT pr.*, m.code AS material_code, m.name AS material_name
      FROM purchase_requests pr JOIN materials m ON m.id = pr.material_id WHERE pr.workshop_order_id = $1 ORDER BY pr.id`, [id]),
    executor.query('SELECT * FROM purchase_orders WHERE workshop_order_id = $1 ORDER BY id', [id]),
    executor.query(`SELECT * FROM invoices WHERE workshop_order_id = $1 AND kind = 'purchase'
      AND deleted_at IS NULL ORDER BY id`, [id]),
    executor.query(`SELECT log.*, e.name AS employee_name FROM workshop_stage_logs log JOIN employees e ON e.id = log.employee_id
      WHERE log.order_id = $1 ORDER BY log.id`, [id]),
    executor.query(`SELECT inspection.*, u.full_name AS inspector_name FROM workshop_quality_inspections inspection
      JOIN users u ON u.id = inspection.inspector_user_id WHERE inspection.order_id = $1 ORDER BY inspection.id`, [id]),
    executor.query(`SELECT im.*, m.code AS material_code, m.name AS material_name
      FROM inventory_movements im LEFT JOIN materials m ON m.id = im.material_id
      WHERE im.source_id = $1 AND im.source_type = 'workshop_order' ORDER BY im.id`, [id]),
    executor.queryOne(`SELECT * FROM invoices WHERE workshop_order_id = $1 AND kind = 'sales'
      AND deleted_at IS NULL ORDER BY id LIMIT 1`, [id]),
    getWorkshopOrderCostingNeon(id, executor),
  ]);
  if (snapshot?.snapshot_payload_json) {
    try { snapshot.payload = JSON.parse(snapshot.snapshot_payload_json); }
    catch { snapshot.payload = null; }
  }
  const poIds = purchaseOrders.map((po) => po.id);
  const invoiceIds = bills.map((invoice) => invoice.id);
  if (salesInvoice) invoiceIds.push(salesInvoice.id);
  const [items, receipts, payments] = await Promise.all([
    poIds.length ? executor.query(`SELECT i.*, m.code AS material_code, m.name AS material_name
      FROM purchase_order_items i JOIN materials m ON m.id = i.material_id
      WHERE i.purchase_order_id = ANY($1::bigint[]) ORDER BY i.id`, [poIds]) : [],
    poIds.length ? executor.query('SELECT * FROM goods_receipts WHERE purchase_order_id = ANY($1::bigint[]) ORDER BY id', [poIds]) : [],
    invoiceIds.length ? executor.query('SELECT * FROM treasury_entries WHERE invoice_id = ANY($1::bigint[]) ORDER BY id', [invoiceIds]) : [],
  ]);
  for (const po of purchaseOrders) {
    po.items = items.filter((item) => String(item.purchase_order_id) === String(po.id));
    po.receipts = receipts.filter((receipt) => String(receipt.purchase_order_id) === String(po.id));
  }
  const paymentsFor = (invoice) => payments.filter((payment) => String(payment.invoice_id) === String(invoice.id));
  const supplierInvoices = bills.map((invoice) => ({ ...invoice, payments: paymentsFor(invoice) }));
  return {
    order, quotation, snapshot, reservations,
    procurement: { requests: purchaseRequests, purchaseOrders, supplierInvoices },
    production: { stageLogs, inspections, materialMovements },
    salesAndTreasury: { salesInvoice, customerReceipts: salesInvoice ? paymentsFor(salesInvoice) : [] },
    costing, costingVariance: costing.variance, quotationSnapshot: snapshot, purchaseRequests, purchaseOrders,
    matchedInvoices: supplierInvoices, stageLogs, qaInspections: inspections, offcutCredits: costing.offcutCreditsCents ?? 0,
  };
}
