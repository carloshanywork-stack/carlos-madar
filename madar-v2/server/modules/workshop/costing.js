import { calculateWorkshopOrderCosting, calendarDate, isWorkshopCloseoutSnapshot, summarizeWorkshopProfitability, workshopCostQueries } from './costing-calculation.js';
import { db } from '../../database/connection.js';
import { HttpError, positiveId, nonNegativeInteger } from '../http.js';

export function setWorkshopOverheadRate(input, database = db) {
  const yearMonth = String(input.yearMonth || input.year_month || '').trim();
  if (!/^\d{4}-\d{2}$/.test(yearMonth)) {
    throw new HttpError(400, 'yearMonth must be in YYYY-MM format (e.g. 2026-10).');
  }
  const hourlyRateCents = nonNegativeInteger(input.hourlyRateCents ?? input.hourly_rate_cents, 'hourlyRateCents');
  const rentAllocationCents = input.rentAllocationCents !== undefined || input.rent_allocation_cents !== undefined
    ? nonNegativeInteger(input.rentAllocationCents ?? input.rent_allocation_cents, 'rentAllocationCents')
    : 0;
  const notes = input.notes ? String(input.notes).slice(0, 500) : null;

  database.prepare(`
    INSERT INTO workshop_overhead_rates (year_month, hourly_rate_cents, rent_allocation_cents, notes, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(year_month) DO UPDATE SET
      hourly_rate_cents = excluded.hourly_rate_cents,
      rent_allocation_cents = excluded.rent_allocation_cents,
      notes = excluded.notes,
      updated_at = CURRENT_TIMESTAMP
  `).run(yearMonth, hourlyRateCents, rentAllocationCents, notes);

  return database.prepare('SELECT * FROM workshop_overhead_rates WHERE year_month = ?').get(yearMonth);
}

export function getWorkshopOverheadRate(yearMonth, database = db) {
  const ym = String(yearMonth || '').trim();
  const row = database.prepare('SELECT * FROM workshop_overhead_rates WHERE year_month = ?').get(ym);
  if (row) return row;
  return {
    year_month: ym,
    hourly_rate_cents: 20000,
    rent_allocation_cents: 0,
    is_default: true,
  };
}

export function listWorkshopOverheadRates(database = db) {
  return database.prepare('SELECT * FROM workshop_overhead_rates ORDER BY year_month DESC').all();
}

function appCalendarDate(value, database) {
  const timezone = database.prepare("SELECT value FROM settings WHERE key = 'timezone'").get()?.value;
  return calendarDate(value, timezone);
}

function latestWorkshopReadiness(orderId, database) {
  return database.prepare(workshopCostQueries.readiness).get(orderId, orderId) ?? null;
}

export function getWorkshopOrderCosting(orderId, database = db) {
  const id = positiveId(orderId, 'orderId');
  const order = database.prepare(workshopCostQueries.cost_order).get(id);
  if (!order) throw new HttpError(404, 'Workshop order was not found.');
  const invoiceSummary = database.prepare(workshopCostQueries.cost_invoiceSummary).get(id);
  const movements = database.prepare(workshopCostQueries.cost_movements).all(id);
  let stageLogs;
  const overheadRates = new Map();
  try {
    stageLogs = database.prepare(workshopCostQueries.cost_stageLogs).all(id);
    for (const log of stageLogs) {
      const logMonth = (log.created_at || new Date().toISOString()).slice(0, 7);
      if (!overheadRates.has(logMonth)) overheadRates.set(logMonth, database.prepare(workshopCostQueries.cost_rateRow).get(logMonth));
    }
  } catch {
    stageLogs = null;
  }
  let approvedQuote;
  let closeoutData;
  if (order.quotation_id) {
    try { approvedQuote = database.prepare(workshopCostQueries.cost_snapshot).get(order.quotation_id); } catch { /* Legacy variance can be unavailable. */ }
    const snapshot = database.prepare(workshopCostQueries.close_snapshot).get(order.quotation_id);
    if (isWorkshopCloseoutSnapshot(snapshot)) {
      closeoutData = {
        snapshot,
        rawMovements: database.prepare(workshopCostQueries.close_rawMovements).all(order.id),
        stageLogs: database.prepare(workshopCostQueries.close_stageLogs).all(order.id),
        serviceExpenseRows: database.prepare(workshopCostQueries.close_serviceExpenseRows).all(order.id),
        noExpenseRows: database.prepare(workshopCostQueries.close_noExpenseRows).all(order.id),
        approvedQuote: database.prepare(workshopCostQueries.close_approvedQuote).get(order.quotation_id),
        startAndEstimate: database.prepare(workshopCostQueries.close_startAndEstimate).get(order.quotation_id),
        readiness: ['ready', 'delivered_archived'].includes(order.status) ? latestWorkshopReadiness(id, database) : null,
        timezone: database.prepare("SELECT value FROM settings WHERE key = 'timezone'").get()?.value,
      };
    }
  }
  return calculateWorkshopOrderCosting({ order, invoiceSummary, movements, stageLogs, overheadRates, approvedQuote, closeoutData });
}

/**
 * Generates an executive profitability report across all non-deleted workshop orders.
 */
export function getWorkshopProfitabilitySummary(database = db) {
  const orders = database.prepare(`
    SELECT o.id, o.order_code, o.product_name, o.status, o.sale_price_cents
    FROM workshop_orders o LEFT JOIN product_quotations q ON q.id = o.quotation_id
    WHERE o.deleted_at IS NULL AND o.order_code NOT LIKE 'DEMO-%'
      AND COALESCE(q.quotation_code, '') NOT LIKE 'DEMO-%'
    ORDER BY o.id DESC
  `).all();

  const summaries = orders.map((o) => getWorkshopOrderCosting(o.id, database));
  const readinessOrders = database.prepare(`SELECT order_record.id, order_record.target_delivery_date
    FROM workshop_orders order_record LEFT JOIN product_quotations quotation ON quotation.id = order_record.quotation_id
    WHERE order_record.deleted_at IS NULL AND order_record.status IN ('ready', 'delivered_archived')
      AND order_record.target_delivery_date IS NOT NULL AND order_record.order_code NOT LIKE 'DEMO-%'
      AND COALESCE(quotation.quotation_code, '') NOT LIKE 'DEMO-%'`).all();
  const readinessRows = readinessOrders.map((order) => ({
    target_delivery_date: order.target_delivery_date,
    ready_at: latestWorkshopReadiness(order.id, database)?.created_at ?? null,
  })).filter((row) => row.ready_at);
  const readyOnTimeCount = readinessRows.filter((row) => appCalendarDate(row.ready_at, database)
    <= String(row.target_delivery_date).slice(0, 10)).length;
  return summarizeWorkshopProfitability(summaries, readinessRows, readyOnTimeCount);
}
