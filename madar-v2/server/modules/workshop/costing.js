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

const CLOSEOUT_LINE_LABELS = Object.freeze({
  materials: 'الخامات الجديدة والبواقي',
  machine: 'تشغيل الماكينات',
  finishing: 'التشطيب',
  transport: 'النقل',
  installation: 'التركيب',
  other: 'بنود تشغيل أخرى',
});

function centsValue(value) {
  if (value === null || value === undefined || value === '') return null;
  const amount = Number(value);
  return Number.isSafeInteger(amount) ? amount : null;
}

function sqliteUtcMillis(value) {
  if (!value) return NaN;
  const source = String(value);
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(source) ? source : `${source.replace(' ', 'T')}Z`);
}

function appCalendarDate(value, database) {
  const millis = sqliteUtcMillis(value);
  if (!Number.isFinite(millis)) return null;
  const zone = database.prepare("SELECT value FROM settings WHERE key = 'timezone'").get()?.value ?? 'Africa/Cairo';
  const parts = new Map(new Intl.DateTimeFormat('en', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(millis)).map((part) => [part.type, part.value]));
  return `${parts.get('year')}-${parts.get('month')}-${parts.get('day')}`;
}

function sumCents(values) {
  if (values.some((value) => value === null)) return null;
  const sum = values.reduce((total, value) => total + value, 0);
  return Number.isSafeInteger(sum) ? sum : null;
}

function snapshotLines(payload, sideName) {
  const plan = payload?.plan;
  const breakdown = plan?.breakdown?.[sideName];
  const side = plan?.[sideName];
  if (!breakdown || !side) {
    return { lines: Object.keys(CLOSEOUT_LINE_LABELS).map((code) => ({
      code, label: CLOSEOUT_LINE_LABELS[code], amountCents: null, status: 'incomplete', source: 'approved-snapshot-missing-breakdown',
    })), totalCents: null, laborCents: null };
  }

  const services = Array.isArray(breakdown.services) ? breakdown.services : [];
  const extraCodes = new Set([...(payload.inputs?.extraCosts ?? []).map((item) => item.code), ...services.map((item) => item.code)]);
  const serviceAmount = (code) => services.find((item) => item.code === code)?.amountCents;
  const serviceTotal = centsValue(breakdown.servicesCents);
  const materialCost = sumCents([
    centsValue(breakdown.materialNetCents), centsValue(breakdown.shortagesCents),
    centsValue(breakdown.purchaseTaxCents), centsValue(side.profilePlan?.purchaseCostCents),
  ]);
  const machineCost = sumCents([
    centsValue(breakdown.equipmentCents), centsValue(breakdown.powerCents),
    centsValue(breakdown.overheadCents), extraCodes.has('machine-operation') ? centsValue(serviceAmount('machine-operation') ?? 0) : 0,
  ]);
  const finishingCost = extraCodes.has('finishing') ? centsValue(serviceAmount('finishing') ?? 0) : 0;
  const transportCost = extraCodes.has('transport') ? centsValue(serviceAmount('transport') ?? 0) : 0;
  const installationCost = extraCodes.has('installation') ? centsValue(serviceAmount('installation') ?? 0) : 0;
  const excludedCodes = new Set(['machine-operation', 'finishing', 'transport', 'installation']);
  const unclassifiedServices = services.filter((service) => !excludedCodes.has(service.code))
    .map((service) => centsValue(service.amountCents));
  const knownSubtotal = sumCents([materialCost, machineCost, finishingCost, transportCost, installationCost,
    centsValue(breakdown.consumablesCents), ...unclassifiedServices]);
  const beforeWages = centsValue(breakdown.costCents) === null || centsValue(breakdown.laborCents) === null
    ? null : centsValue(breakdown.costCents) - centsValue(breakdown.laborCents);
  const otherResidual = beforeWages === null || knownSubtotal === null ? null : beforeWages - knownSubtotal;
  const otherCost = sumCents([centsValue(breakdown.consumablesCents), ...unclassifiedServices, otherResidual]);
  const applicable = {
    materials: (payload.inputs?.itemLines?.length ?? 0) + (payload.inputs?.profileLines?.length ?? 0) > 0,
    machine: (payload.inputs?.plannedOperations?.length ?? 0) > 0 || extraCodes.has('machine-operation')
      || Number(breakdown.equipmentCents ?? 0) > 0 || Number(breakdown.powerCents ?? 0) > 0,
    finishing: Number(payload.inputs?.comparison?.finishingQuantity ?? 0) > 0 || extraCodes.has('finishing'),
    transport: extraCodes.has('transport') || payload.inputs?.comparison?.manualTransportCostCents !== undefined
      || payload.inputs?.comparison?.estimatedTransportCostCents !== undefined,
    installation: payload.inputs?.comparison?.installEnabled === true || extraCodes.has('installation'),
    other: (payload.inputs?.extraCosts ?? []).some((item) => !excludedCodes.has(item.code))
      || Number(breakdown.consumablesCents ?? 0) > 0 || (otherResidual ?? 0) > 0,
  };
  const values = { materials: materialCost, machine: machineCost, finishing: finishingCost,
    transport: transportCost, installation: installationCost, other: otherCost };
  const lines = Object.keys(CLOSEOUT_LINE_LABELS).map((code) => {
    const amountCents = values[code];
    return {
      code, label: CLOSEOUT_LINE_LABELS[code], amountCents,
      status: amountCents === null ? 'incomplete' : applicable[code] ? 'confirmed-estimate' : 'not_applicable',
      source: 'quotation_cut_snapshots',
      ...(code === 'materials' ? { offcutBookValueCents: centsValue(side.offcutBookValueCents) } : {}),
    };
  });
  const totalCents = lines.some((line) => line.status === 'incomplete')
    ? null : sumCents(lines.filter((line) => line.status !== 'not_applicable').map((line) => line.amountCents));
  return { lines, totalCents, laborCents: centsValue(breakdown.laborCents), plannedCostCents: centsValue(breakdown.costCents) };
}

function latestWorkshopReadiness(orderId, database) {
  return database.prepare(`SELECT actor_id, created_at FROM (
      SELECT actor_id, created_at FROM audit_log
        WHERE entity_type = 'workshop_order' AND entity_id = ? AND action = 'ready'
      UNION ALL
      SELECT inspector_user_id AS actor_id, created_at FROM workshop_quality_inspections
        WHERE order_id = ? AND decision = 'approved'
    ) ORDER BY created_at DESC LIMIT 1`).get(orderId, orderId) ?? null;
}

function makeWorkshopCostCloseout(order, invoiceSummary, database) {
  if (!order.quotation_id) return null;
  const snapshot = database.prepare(`SELECT id, version_number, payload_json, created_by, created_at
    FROM quotation_cut_snapshots WHERE quotation_id = ? AND kind = 'approval'
    ORDER BY version_number DESC LIMIT 1`).get(order.quotation_id);
  if (!snapshot) return null;
  let payload;
  try { payload = JSON.parse(snapshot.payload_json); } catch { return null; }
  if (!String(payload.algorithmVersion ?? '').startsWith('workshop-cost-compare.')) return null;

  const reference = snapshotLines(payload, 'reference');
  const estimate = snapshotLines(payload, 'actual');
  const inputs = payload.inputs ?? {};
  const rawMovements = database.prepare(`SELECT movement.id, movement.kind, movement.quantity,
      movement.unit_cost_cents, movement.created_at, movement.notes,
      movement.material_id, movement.offcut_id,
      COALESCE(material.code, offcut.tag_code, 'مخزون') AS code,
      COALESCE(material.name, offcut.name, 'خامة') AS name
    FROM inventory_movements movement
    LEFT JOIN materials material ON material.id = movement.material_id
    LEFT JOIN secondary_warehouse_offcuts offcut ON offcut.id = movement.offcut_id
    WHERE movement.source_type = 'workshop_order' AND movement.source_id = ?
      AND movement.kind IN ('issue', 'return', 'offcut_return')
    ORDER BY movement.id`).all(order.id);
  const issueMovements = rawMovements.filter((movement) => movement.kind === 'issue');
  const returnMovements = rawMovements.filter((movement) => movement.kind !== 'issue');
  const materialExpected = estimate.lines.find((line) => line.code === 'materials')?.status !== 'not_applicable';
  const movementAmounts = rawMovements.map((movement) => {
    const unitCost = centsValue(movement.unit_cost_cents);
    if (unitCost === null || unitCost < 0) return null;
    const lineAmount = Math.round(Number(movement.quantity) * unitCost);
    return Number.isSafeInteger(lineAmount) ? lineAmount : null;
  });
  let actualMaterialAmount = null;
  let actualMaterialStatus = materialExpected ? 'incomplete' : 'not_applicable';
  const allMovementCostsKnown = rawMovements.length > 0 && movementAmounts.every((amount) => amount !== null);
  if (allMovementCostsKnown && issueMovements.length > 0) {
    const issued = rawMovements.reduce((sum, movement, index) => movement.kind === 'issue' ? sum + movementAmounts[index] : sum, 0);
    const returned = rawMovements.reduce((sum, movement, index) => movement.kind !== 'issue' ? sum + movementAmounts[index] : sum, 0);
    if (returned <= issued && Number.isSafeInteger(issued - returned)) {
      actualMaterialAmount = issued - returned;
      actualMaterialStatus = 'confirmed-issue-movements';
    }
  }
  const actualLines = {
    materials: {
      code: 'materials', label: CLOSEOUT_LINE_LABELS.materials, amountCents: actualMaterialAmount,
      status: actualMaterialStatus,
      sourceIds: rawMovements.map((movement) => movement.id),
      sources: rawMovements.map((movement) => ({ id: movement.id, kind: movement.kind, code: movement.code, name: movement.name, createdAt: movement.created_at })),
      ...(actualMaterialAmount === null ? { reason: 'توجد حركة صرف أو إرجاع بلا قيمة دفترية موثقة.' } : {}),
    },
  };

  const stageLogs = database.prepare(`SELECT id, stage_name, action, duration_minutes, created_at
    FROM workshop_stage_logs WHERE order_id = ? ORDER BY id`).all(order.id);
  const machineEstimate = estimate.lines.find((line) => line.code === 'machine');
  const machineExpected = machineEstimate?.status !== 'not_applicable';
  let machineAmount = null;
  let machineStatus = machineExpected ? 'incomplete' : 'not_applicable';
  let machineSourceIds = [];
  const machineMode = inputs.comparison?.machinePricingMode;
  const cncLogs = stageLogs.filter((log) => log.stage_name === 'cnc_laser');
  if (!machineExpected) {
    machineAmount = 0;
  } else if (machineMode === 'time') {
    const minutes = cncLogs.reduce((sum, log) => sum + Number(log.duration_minutes || 0), 0);
    const rate = centsValue(inputs.rateSnapshot?.provenance?.machine?.valueCentsPerHour
      ?? inputs.rateSnapshot?.equipmentCentsPerHour);
    if (minutes > 0 && rate !== null && rate > 0) {
      machineAmount = Math.round(minutes * rate / 60);
      machineStatus = 'confirmed-machine-time';
      machineSourceIds = cncLogs.filter((log) => Number(log.duration_minutes) > 0).map((log) => log.id);
    }
  } else if (machineMode === 'operation') {
    const completed = cncLogs.filter((log) => log.action === 'complete');
    const operationRate = centsValue(inputs.comparison?.machineOperationCostCents
      ?? inputs.rateSnapshot?.provenance?.machine?.valueCentsPerOperation);
    if (completed.length === 1 && operationRate !== null && operationRate > 0) {
      machineAmount = operationRate;
      machineStatus = 'confirmed-machine-operation';
      machineSourceIds = completed.map((log) => log.id);
    }
  }
  actualLines.machine = {
    code: 'machine', label: CLOSEOUT_LINE_LABELS.machine, amountCents: machineAmount,
    status: machineStatus, sourceIds: machineSourceIds,
    ...(machineAmount === null ? { reason: 'يلزم سجل زمن أو عملية ماكينة ومعدلها المعتمد.' } : {}),
  };

  const estimateByCode = new Map(estimate.lines.map((line) => [line.code, line]));
  const serviceExpenseRows = database.prepare(`SELECT link.id AS link_id, link.category, link.treasury_entry_id,
      link.created_at AS linked_at, entry.amount_cents, entry.reference, entry.notes,
      entry.created_at AS expense_at, entry.created_by, creator.full_name AS created_by_name
    FROM workshop_service_expense_links link
    JOIN treasury_entries entry ON entry.id = link.treasury_entry_id
    LEFT JOIN users creator ON creator.id = entry.created_by
    WHERE link.workshop_order_id = ? AND link.reversed_at IS NULL
    ORDER BY entry.created_at, link.id`).all(order.id);
  const noExpenseRows = database.prepare(`SELECT id, category, confirmed_by, created_at
    FROM workshop_service_no_expense_confirmations
    WHERE workshop_order_id = ? AND revoked_at IS NULL`).all(order.id);
  for (const code of ['finishing', 'transport', 'installation', 'other']) {
    const planned = estimateByCode.get(code);
    const applicable = planned?.status !== 'not_applicable';
    if (['finishing', 'transport', 'installation'].includes(code)) {
      const expenses = serviceExpenseRows.filter((row) => row.category === code);
      const noExpense = noExpenseRows.find((row) => row.category === code);
      if (expenses.length) {
        const amountCents = sumCents(expenses.map((row) => centsValue(row.amount_cents)));
        actualLines[code] = {
          code, label: CLOSEOUT_LINE_LABELS[code], amountCents,
          status: amountCents === null ? 'incomplete' : 'confirmed-service-expenses',
          sourceIds: expenses.map((row) => row.treasury_entry_id),
          sources: expenses.map((row) => ({
            linkId: row.link_id, treasuryEntryId: row.treasury_entry_id,
            amountCents: centsValue(row.amount_cents), reference: row.reference,
            notes: row.notes, createdAt: row.expense_at, linkedAt: row.linked_at,
            createdByUserId: row.created_by, createdByName: row.created_by_name,
          })),
          ...(amountCents === null ? { reason: 'تعذر جمع قيم سندات المصروف الفعلية ضمن نطاق الأعداد الآمنة.' } : {}),
        };
      } else if (noExpense) {
        actualLines[code] = {
          code, label: CLOSEOUT_LINE_LABELS[code], amountCents: 0,
          status: 'confirmed-no-expense', sourceIds: [],
          confirmation: { id: noExpense.id, confirmedByUserId: noExpense.confirmed_by, confirmedAt: noExpense.created_at },
        };
      } else {
        actualLines[code] = {
          code, label: CLOSEOUT_LINE_LABELS[code], amountCents: applicable ? null : 0,
          status: applicable ? 'incomplete' : 'not_applicable', sourceIds: [],
          ...(applicable ? { reason: 'لا يوجد سند مصروف فعلي أو تأكيد مالي بعدم وجود مصروف.' } : {}),
        };
      }
      continue;
    }
    actualLines[code] = {
      code, label: CLOSEOUT_LINE_LABELS[code], amountCents: applicable ? null : 0,
      status: applicable ? 'incomplete' : 'not_applicable', sourceIds: [],
      ...(applicable ? { reason: 'لا يوجد مستند مصروف فعلي أو سجل تشغيل مؤكد لهذا البند.' } : {}),
    };
  }
  const actualOrderedLines = Object.keys(CLOSEOUT_LINE_LABELS).map((code) => actualLines[code]);
  const missing = actualOrderedLines.filter((line) => line.status === 'incomplete').map((line) => line.code);
  const closed = order.status === 'ready' || order.status === 'delivered_archived';
  const actualComplete = closed && missing.length === 0;
  const actualTotalCents = actualComplete
    ? sumCents(actualOrderedLines.filter((line) => line.status !== 'not_applicable').map((line) => line.amountCents))
    : null;
  const approvedQuote = database.prepare(`SELECT snapshot_payload_json FROM quotation_snapshots
    WHERE quotation_id = ? ORDER BY version_number DESC LIMIT 1`).get(order.quotation_id);
  let approvedQuoteNetCents = null;
  let approvedAt = null;
  let approvedByUserId = snapshot.created_by ?? null;
  if (approvedQuote) {
    try {
      const approvedPayload = JSON.parse(approvedQuote.snapshot_payload_json);
      approvedQuoteNetCents = centsValue(approvedPayload.netSalePriceCents);
      approvedAt = approvedPayload.approvedAt ?? null;
      approvedByUserId = approvedPayload.approvedBy ?? approvedByUserId;
    } catch { /* Keep the source snapshot visible with unavailable summary values. */ }
  }
  const invoiceNetSalesCents = Number(invoiceSummary.invoice_count) > 0
    ? Number(invoiceSummary.invoiced_net_sales_cents) : null;
  const invoiceCollectedCents = Number(invoiceSummary.invoice_count) > 0
    ? Number(invoiceSummary.invoice_paid_cents) : null;
  const invoiceRemainingCents = Number(invoiceSummary.invoice_count) > 0
    ? Number(invoiceSummary.invoice_remaining_cents) : null;
  const startAndEstimate = database.prepare(`SELECT quotation.estimate_started_at,
      (SELECT MIN(snapshot.created_at) FROM quotation_cut_snapshots snapshot
        WHERE snapshot.quotation_id = quotation.id AND snapshot.kind = 'estimate') AS first_estimate_at
    FROM product_quotations quotation WHERE quotation.id = ?`).get(order.quotation_id);
  const startMs = sqliteUtcMillis(startAndEstimate?.estimate_started_at);
  const estimateMs = sqliteUtcMillis(startAndEstimate?.first_estimate_at);
  const quotePreparationSeconds = Number.isFinite(startMs) && Number.isFinite(estimateMs)
    ? Math.max(0, Math.round((estimateMs - startMs) / 1000)) : null;
  const readiness = (order.status === 'ready' || order.status === 'delivered_archived')
    ? latestWorkshopReadiness(order.id, database)
    : null;
  const offcutSources = [
    ...(payload.plan?.actual?.cutPlan?.sources ?? []).filter((source) => source.kind === 'remnant' && Number(source.unitsIssued) > 0),
    ...(payload.plan?.actual?.profilePlan?.bars ?? []).filter((bar) => bar.sourceType === 'remnant'),
  ];
  return {
    enabled: true,
    basis: 'workshop-operating-cost-before-worker-pay',
    reportVersion: payload.algorithmVersion,
    snapshot: { id: snapshot.id, version: snapshot.version_number, approvedAt, approvedByUserId, createdAt: snapshot.created_at },
    reference: { lines: reference.lines, totalCents: reference.totalCents },
    estimate: {
      lines: estimate.lines, totalCents: estimate.totalCents,
      suggestedNetPriceCents: centsValue(payload.plan?.pricing?.referenceSalePriceCents),
      approvedQuoteNetCents,
      workerPayExcludedCents: estimate.laborCents,
    },
    actual: {
      lines: actualOrderedLines, totalCents: actualTotalCents, complete: actualComplete, closed,
      status: actualComplete ? 'complete' : missing.length ? 'incomplete' : 'open', missing,
      workerPayExcluded: true,
    },
    invoiceNetSalesCents,
    invoiceCollectedCents,
    invoiceRemainingCents,
    operatingResultCents: actualComplete && invoiceNetSalesCents !== null ? invoiceNetSalesCents - actualTotalCents : null,
    operatingMarginBps: actualComplete && invoiceNetSalesCents > 0
      ? Math.round(((invoiceNetSalesCents - actualTotalCents) / invoiceNetSalesCents) * 10000) : null,
    estimateToActualVarianceCents: actualComplete && estimate.totalCents !== null ? actualTotalCents - estimate.totalCents : null,
    offcutSavingsCents: offcutSources.length ? centsValue(payload.plan?.netSavingsCents) : null,
    offcutSample: offcutSources.length > 0,
    quotePreparationSeconds,
    readiness: readiness ? { actorId: readiness.actor_id, readyAt: readiness.created_at, onTime: order.target_delivery_date
      ? appCalendarDate(readiness.created_at, database) <= String(order.target_delivery_date).slice(0, 10) : null } : null,
  };
}

/**
 * Calculates the exact Job Costing (COGS), labor, machine time, offcut credits,
 * and profitability/variance analysis for a workshop order.
 */
export function getWorkshopOrderCosting(orderId, database = db) {
  const id = positiveId(orderId, 'orderId');
  const order = database.prepare(`
    SELECT o.id, o.order_code, o.product_name, o.client_id, o.status, o.machine_type,
      o.target_delivery_date, o.sale_price_cents, o.quotation_id, o.created_at, o.delivered_at,
      c.name as client_name
    FROM workshop_orders o
    LEFT JOIN clients c ON c.id = o.client_id
    WHERE o.id = ? AND o.deleted_at IS NULL
  `).get(id);

  if (!order) throw new HttpError(404, 'Workshop order was not found.');
  const invoiceSummary = database.prepare(`SELECT COUNT(*) AS invoice_count,
      CAST(COALESCE(SUM(subtotal_cents), 0) AS TEXT) AS invoiced_net_sales_cents,
      CAST(COALESCE(SUM(paid_total_cents), 0) AS TEXT) AS invoice_paid_cents,
      CAST(COALESCE(SUM(remaining_cents), 0) AS TEXT) AS invoice_remaining_cents
    FROM invoices WHERE workshop_order_id = ? AND kind = 'sales' AND status = 'approved' AND deleted_at IS NULL`)
    .get(id);

  // Fetch all inventory movements linked to this workshop order
  const movements = database.prepare(`
    SELECT
      im.id as movement_id, im.material_id, im.offcut_id, im.kind, im.quantity, im.warehouse,
      im.created_at as issued_at,
      im.unit_cost_cents as stamped_unit_cost_cents,
      COALESCE(m.name, ofc.name, 'خامة ورشة') as material_name,
      COALESCE(m.code, 'OFC') as material_code,
      COALESCE(m.unit, ofc.unit, 'قطعة') as unit
    FROM inventory_movements im
    LEFT JOIN materials m ON m.id = im.material_id
    LEFT JOIN secondary_warehouse_offcuts ofc ON ofc.id = im.offcut_id
    WHERE im.source_type = 'workshop_order' AND im.source_id = ? AND im.kind IN ('issue', 'return', 'offcut_return')
    ORDER BY im.id ASC
  `).all(id);

  let grossMaterialCostCents = 0;
  let rawOffcutCreditsCents = 0;
  let movementCostsComplete = true;
  const processedMovements = movements.map((item) => {
    const unitCost = centsValue(item.stamped_unit_cost_cents);
    const lineCost = unitCost === null || !Number.isFinite(Number(item.quantity))
      ? null : Math.round(Number(item.quantity) * unitCost);
    const isReturn = item.kind === 'return' || item.kind === 'offcut_return';

    if (lineCost === null) {
      movementCostsComplete = false;
    } else if (isReturn) {
      rawOffcutCreditsCents += lineCost;
    } else {
      grossMaterialCostCents += lineCost;
    }

    return {
      ...item,
      total_cost_cents: lineCost === null ? null : isReturn ? -lineCost : lineCost,
      is_return: isReturn,
    };
  });

  // Credit source job once, capped at gross issue cost
  const offcutCreditsCents = movementCostsComplete ? Math.min(rawOffcutCreditsCents, grossMaterialCostCents) : null;
  const materialCostCents = movementCostsComplete ? Math.max(0, grossMaterialCostCents - offcutCreditsCents) : null;

  // Calculate actual labor and machine hours from workshop_stage_logs
  let laborCostCents = 0;
  let machineCostCents = 0;
  let totalLaborMinutes = 0;
  let totalMachineMinutes = 0;
  let stageCostsComplete = true;
  const monthlyOverheadAllocations = [];

  try {
    const stageLogs = database.prepare(`
      SELECT id, stage_name, action, duration_minutes, technician_hourly_rate_cents, created_at
      FROM workshop_stage_logs
      WHERE order_id = ?
      ORDER BY id ASC
    `).all(id);

    for (const log of stageLogs) {
      const minutes = Number(log.duration_minutes || 0);
      const rateCents = Number(log.technician_hourly_rate_cents || 10000); // 100 EGP/hr fallback
      const logMonth = (log.created_at || new Date().toISOString()).slice(0, 7);

      const rateRow = database.prepare(`
        SELECT hourly_rate_cents, rent_allocation_cents
        FROM workshop_overhead_rates
        WHERE year_month = ?
      `).get(logMonth);
      const periodMachineRateCents = rateRow ? Number(rateRow.hourly_rate_cents) : 20000;

      if (log.stage_name === 'cnc_laser' && minutes > 0) {
        totalMachineMinutes += minutes;
        const stageMachineCost = Math.round((minutes / 60) * periodMachineRateCents);
        machineCostCents += stageMachineCost;
        monthlyOverheadAllocations.push({
          stageLogId: log.id,
          yearMonth: logMonth,
          stageName: log.stage_name,
          durationMinutes: minutes,
          hourlyRateCents: periodMachineRateCents,
          costCents: stageMachineCost,
        });
      } else if (minutes > 0) {
        totalLaborMinutes += minutes;
        laborCostCents += Math.round((minutes / 60) * rateCents);
      }
    }
  } catch {
    stageCostsComplete = false;
    monthlyOverheadAllocations.length = 0;
  }

  // Net actual cost
  const totalCostCents = materialCostCents === null || !stageCostsComplete
    ? null : Math.max(0, materialCostCents) + laborCostCents + machineCostCents;
  const salePriceCents = Number(order.sale_price_cents || 0);
  const grossProfitCents = totalCostCents === null ? null : salePriceCents - totalCostCents;
  const marginPercent = totalCostCents !== null && salePriceCents > 0
    ? Math.round((grossProfitCents / salePriceCents) * 1000) / 10
    : null;
  const markupPercent = totalCostCents !== null && totalCostCents > 0
    ? Math.round((grossProfitCents / totalCostCents) * 1000) / 10
    : null;

  // Check if linked to an approved quotation snapshot
  let variance = null;
  if (order.quotation_id) {
    try {
      const snapshot = database.prepare(`
        SELECT snapshot_payload_json FROM quotation_snapshots
        WHERE quotation_id = ?
        ORDER BY version_number DESC LIMIT 1
      `).get(order.quotation_id);

      if (snapshot && totalCostCents !== null) {
        const payload = JSON.parse(snapshot.snapshot_payload_json);
        const estimatedTotal = Number(payload.estimatedCostCents || 0);
        const estimatedPrice = Number(payload.netSalePriceCents || 0);
        const estimatedProfit = estimatedPrice - estimatedTotal;
        const estimatedMargin = estimatedPrice > 0 ? Math.round((estimatedProfit / estimatedPrice) * 1000) / 10 : 0;
        const varianceCents = totalCostCents - estimatedTotal;

        variance = {
          estimatedNetSalePriceCents: estimatedPrice,
          estimatedTotalCostCents: estimatedTotal,
          actualTotalCostCents: totalCostCents,
          varianceCents,
          estimatedProfitCents: estimatedProfit,
          actualProfitCents: grossProfitCents,
          estimatedMarginPercent: estimatedMargin,
          actualMarginPercent: marginPercent,
          grossMaterialCostCents,
          offcutCreditsCents,
          netMaterialCostCents: Math.max(0, materialCostCents),
          actualIssuedCostNetCents: Math.max(0, materialCostCents),
          laborCostCents,
          machineCostCents,
          overheadCostCents: machineCostCents,
          laborVarianceCents: laborCostCents - Number(payload.laborCostCents || 0),
          machineVarianceCents: machineCostCents - Number(payload.machineCostCents || 0),
          materialVarianceCents: Math.max(0, materialCostCents) - Number(payload.materialCostCents || 0),
          monthlyOverheadAllocations,
        };
      }
    } catch {
      // Snapshot parsing fallback
    }
  }

  const closeout = makeWorkshopCostCloseout(order, invoiceSummary, database);
  return {
    orderId: order.id,
    orderCode: order.order_code,
    productName: order.product_name,
    clientName: order.client_name,
    status: order.status,
    salePriceCents,
    invoicedNetSalesCents: Number(invoiceSummary.invoiced_net_sales_cents),
    salesInvoiceCount: Number(invoiceSummary.invoice_count),
    materialCostCents,
    grossMaterialCostCents: movementCostsComplete ? grossMaterialCostCents : null,
    actualIssuedCostNetCents: materialCostCents,
    offcutCreditsCents,
    laborCostCents: stageCostsComplete ? laborCostCents : null,
    machineCostCents: stageCostsComplete ? machineCostCents : null,
    overheadCostCents: stageCostsComplete ? machineCostCents : null,
    stageCostsComplete,
    monthlyOverheadAllocations,
    totalLaborMinutes: stageCostsComplete ? totalLaborMinutes : null,
    totalMachineMinutes: stageCostsComplete ? totalMachineMinutes : null,
    totalCostCents,
    grossProfitCents,
    marginPercent,
    markupPercent,
    materialsCount: processedMovements.length,
    materialsUsed: processedMovements,
    closeout,
    variance,
  };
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
  const legacySummaries = summaries.filter((order) => !order.closeout?.enabled);
  const productionSamples = summaries.filter((order) => order.closeout?.enabled);
  const estimates = legacySummaries.filter((order) => order.variance);
  const realized = legacySummaries.filter((order) => order.salesInvoiceCount > 0);
  const estimatedNetSalesCents = estimates.reduce((sum, order) => sum + order.variance.estimatedNetSalePriceCents, 0);
  const estimatedCostCents = estimates.reduce((sum, order) => sum + order.variance.estimatedTotalCostCents, 0);
  const invoicedNetSalesCents = realized.reduce((sum, order) => sum + order.invoicedNetSalesCents, 0);
  const realizedCostCents = sumCents(realized.map((order) => order.totalCostCents));
  const totalRevenueCents = legacySummaries.reduce((sum, o) => sum + o.salePriceCents, 0);
  const totalCostCents = sumCents(legacySummaries.map((order) => order.totalCostCents));
  const totalProfitCents = totalCostCents === null ? null : totalRevenueCents - totalCostCents;
  const overallMarginPercent = totalProfitCents !== null && totalRevenueCents > 0
    ? Math.round((totalProfitCents / totalRevenueCents) * 1000) / 10
    : null;
  const measuredPreparation = productionSamples.map((order) => order.closeout.quotePreparationSeconds)
    .filter((seconds) => Number.isSafeInteger(seconds));
  const actualComparisons = productionSamples.filter((order) => order.closeout.actual.complete
    && Number.isSafeInteger(order.closeout.estimateToActualVarianceCents));
  const offcutComparisons = productionSamples.filter((order) => order.closeout.offcutSample
    && Number.isSafeInteger(order.closeout.offcutSavingsCents));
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
  const productionMetrics = {
    basis: 'approved workshop-cost-compare snapshots; operating cost before worker pay; excludes DEMO documents',
    sampleCount: productionSamples.length,
    estimatePreparation: {
      sampleCount: productionSamples.length,
      measuredSampleCount: measuredPreparation.length,
      unavailableSampleCount: productionSamples.length - measuredPreparation.length,
      averageSeconds: measuredPreparation.length
        ? Math.round(measuredPreparation.reduce((sum, seconds) => sum + seconds, 0) / measuredPreparation.length) : null,
    },
    estimateVsActual: {
      sampleCount: actualComparisons.length,
      incompleteSampleCount: productionSamples.length - actualComparisons.length,
      totalVarianceCents: actualComparisons.reduce((sum, order) => sum + order.closeout.estimateToActualVarianceCents, 0),
    },
    offcutSavings: {
      sampleCount: offcutComparisons.length,
      totalCents: offcutComparisons.reduce((sum, order) => sum + order.closeout.offcutSavingsCents, 0),
    },
    onTimeReadiness: {
      sampleCount: readinessRows.length,
      onTimeCount: readyOnTimeCount,
      percent: readinessRows.length ? Math.round(readyOnTimeCount / readinessRows.length * 1000) / 10 : null,
    },
  };

  return {
    totalOrders: legacySummaries.length,
    totalRevenueCents,
    totalMaterialCostCents: sumCents(legacySummaries.map((order) => order.materialCostCents)),
    totalLaborCostCents: sumCents(legacySummaries.map((order) => order.laborCostCents)),
    totalMachineCostCents: sumCents(legacySummaries.map((order) => order.machineCostCents)),
    totalCostCents,
    totalProfitCents,
    overallMarginPercent,
    estimated: {
      orderCount: estimates.length,
      netSalesCents: estimatedNetSalesCents,
      costCents: estimatedCostCents,
      profitCents: estimatedNetSalesCents - estimatedCostCents,
    },
    realized: {
      orderCount: realized.length,
      netSalesCents: invoicedNetSalesCents,
      costCents: realizedCostCents,
      profitCents: realizedCostCents === null ? null : invoicedNetSalesCents - realizedCostCents,
    },
    reportBasis: 'legacy job-costing includes recorded worker pay; current approved workshop-cost-compare orders are reported separately before worker pay',
    productionMetrics,
    orders: summaries,
  };
}
