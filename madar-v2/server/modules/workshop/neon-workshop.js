import { pgExecutor, toIsoString } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { HttpError } from '../http.js';

const WORKSHOP_STATUSES = ['in_production', 'ready', 'delivered_archived'];
const ARCHIVE_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export async function listWorkshopOrdersNeon(status, executor = pgExecutor, filters = {}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (!WORKSHOP_STATUSES.includes(status)) {
    throw new HttpError(400, `status is required and must be one of: ${WORKSHOP_STATUSES.join(', ')}.`);
  }
  const conditions = ['order_record.status = $1', 'order_record.deleted_at IS NULL'];
  const parameters = [status];
  if (filters.month !== undefined && filters.month !== null && filters.month !== '') {
    const month = String(filters.month).trim();
    if (!ARCHIVE_MONTH_PATTERN.test(month)) throw new HttpError(400, 'month must use YYYY-MM format.');
    parameters.push(month);
    conditions.push(`order_record.archive_month = $${parameters.length}`);
  }

  const rows = await executor.query(
    `SELECT order_record.id, order_record.order_code, order_record.client_id, order_record.quotation_id,
       client.code AS client_code, client.name AS client_name,
       order_record.product_name, order_record.description, order_record.machine_type,
       order_record.status, order_record.inventory_mode, order_record.production_gate_version, order_record.production_started_at,
       order_record.target_delivery_date, order_record.sale_price_cents,
       order_record.delivered_at, order_record.archive_month, order_record.created_at, order_record.updated_at,
       (SELECT COUNT(*)::int FROM workshop_order_technicians assigned WHERE assigned.order_id = order_record.id) AS technician_count,
       (SELECT string_agg(employee.name, '، ') FROM workshop_order_technicians assigned
         JOIN employees employee ON employee.id = assigned.employee_id
         WHERE assigned.order_id = order_record.id AND employee.active = 1 AND employee.deleted_at IS NULL) AS technician_names,
       (SELECT COUNT(*)::int FROM workshop_design_files design WHERE design.order_id = order_record.id) AS design_file_count,
       (SELECT MAX(design.id) FROM workshop_design_files design WHERE design.order_id = order_record.id) AS latest_design_id,
       (SELECT preparation.approved_design_file_id FROM workshop_production_preparations preparation
         WHERE preparation.order_id = order_record.id) AS preparation_design_id,
       (SELECT preparation.materials_mode FROM workshop_production_preparations preparation
         WHERE preparation.order_id = order_record.id) AS preparation_materials_mode,
       (SELECT preparation.cut_snapshot_id FROM workshop_production_preparations preparation
         WHERE preparation.order_id = order_record.id) AS preparation_cut_snapshot_id,
       (SELECT snapshot.id FROM quotation_cut_snapshots snapshot
         WHERE snapshot.quotation_id = order_record.quotation_id AND snapshot.kind = 'approval'
         ORDER BY snapshot.version_number DESC LIMIT 1) AS approved_cut_snapshot_id,
       (SELECT snapshot.stale FROM quotation_cut_snapshots snapshot
         WHERE snapshot.quotation_id = order_record.quotation_id AND snapshot.kind = 'approval'
         ORDER BY snapshot.version_number DESC LIMIT 1) AS approved_cut_snapshot_stale,
       (SELECT CASE WHEN preparation.materials_mode = 'required'
           AND NOT EXISTS (SELECT 1 FROM workshop_production_material_requirements requirement
             WHERE requirement.order_id = order_record.id)
           AND NOT EXISTS (SELECT 1 FROM workshop_production_offcut_requirements requirement
             WHERE requirement.order_id = order_record.id) THEN 1 ELSE 0 END
         FROM workshop_production_preparations preparation WHERE preparation.order_id = order_record.id) AS missing_material_requirements,
       (SELECT COUNT(*)::int FROM workshop_production_material_requirements requirement
         WHERE requirement.order_id = order_record.id AND
           COALESCE((SELECT SUM(reservation.reserved_quantity) FROM inventory_reservations reservation
             WHERE reservation.workshop_order_id = order_record.id AND reservation.material_id = requirement.material_id
               AND reservation.status = 'active'), 0) < requirement.required_quantity) AS missing_material_reservations,
       (SELECT COUNT(*)::int FROM workshop_production_offcut_requirements requirement
         LEFT JOIN inventory_reservations reservation ON reservation.id = requirement.reservation_id
         WHERE requirement.order_id = order_record.id AND (reservation.id IS NULL OR reservation.status <> 'active'
           OR reservation.reserved_quantity < requirement.required_quantity
           OR reservation.workshop_order_id <> order_record.id
           OR reservation.design_file_id IS DISTINCT FROM requirement.design_file_id
           OR reservation.cut_snapshot_id IS DISTINCT FROM requirement.cut_snapshot_id)) AS missing_offcut_reservations,
       (SELECT log.stage_name FROM workshop_stage_logs log WHERE log.order_id = order_record.id ORDER BY log.id DESC LIMIT 1) AS latest_stage_name,
       (SELECT log.action FROM workshop_stage_logs log WHERE log.order_id = order_record.id ORDER BY log.id DESC LIMIT 1) AS latest_stage_action,
       (SELECT employee.name FROM workshop_stage_logs log JOIN employees employee ON employee.id = log.employee_id
         WHERE log.order_id = order_record.id ORDER BY log.id DESC LIMIT 1) AS latest_stage_owner,
       (SELECT log.created_at FROM workshop_stage_logs log WHERE log.order_id = order_record.id ORDER BY log.id DESC LIMIT 1) AS latest_stage_at,
       (SELECT log.notes FROM workshop_stage_logs log WHERE log.order_id = order_record.id ORDER BY log.id DESC LIMIT 1) AS latest_stage_notes,
       (SELECT inspection.decision FROM workshop_quality_inspections inspection
         WHERE inspection.order_id = order_record.id ORDER BY inspection.id DESC LIMIT 1) AS latest_quality_decision,
       (SELECT inspection.notes FROM workshop_quality_inspections inspection
         WHERE inspection.order_id = order_record.id ORDER BY inspection.id DESC LIMIT 1) AS latest_quality_notes,
       (SELECT inspection.created_at FROM workshop_quality_inspections inspection
         WHERE inspection.order_id = order_record.id ORDER BY inspection.id DESC LIMIT 1) AS latest_quality_at,
       (SELECT movement.kind FROM inventory_movements movement
         WHERE movement.source_type = 'workshop_order' AND movement.source_id = order_record.id
         ORDER BY movement.id DESC LIMIT 1) AS latest_movement_kind,
       (SELECT movement.notes FROM inventory_movements movement
         WHERE movement.source_type = 'workshop_order' AND movement.source_id = order_record.id
         ORDER BY movement.id DESC LIMIT 1) AS latest_movement_notes,
       (SELECT movement.created_at FROM inventory_movements movement
         WHERE movement.source_type = 'workshop_order' AND movement.source_id = order_record.id
         ORDER BY movement.id DESC LIMIT 1) AS latest_movement_at
     FROM workshop_orders AS order_record
     JOIN clients AS client ON client.id = order_record.client_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY order_record.created_at DESC, order_record.id DESC`,
    parameters,
  );

  const quotationIds = [...new Set(rows.map((r) => r.quotation_id).filter(Boolean).map(Number))];
  const snapshotByQuotation = new Map();
  if (quotationIds.length) {
    const snapshots = await executor.query(
      `SELECT DISTINCT ON (quotation_id) quotation_id, id, payload_json
       FROM quotation_cut_snapshots
       WHERE quotation_id = ANY($1::bigint[]) AND kind = 'approval'
       ORDER BY quotation_id, version_number DESC`,
      [quotationIds],
    );
    for (const s of snapshots) snapshotByQuotation.set(Number(s.quotation_id), s);
  }

  return rows.map((order) => {
    let installationRequired = order.latest_stage_name === 'site_installation';
    let finishingRequired = false;
    const snapshot = order.quotation_id ? snapshotByQuotation.get(Number(order.quotation_id)) : null;
    if (snapshot) {
      try {
        const inputs = JSON.parse(snapshot.payload_json).inputs ?? {};
        installationRequired ||= inputs.comparison?.installEnabled === true;
        finishingRequired = Number(inputs.comparison?.finishingQuantity ?? 0) > 0
          || (Array.isArray(inputs.itemLines) && inputs.itemLines.some((line) => Boolean(line.part?.finish ?? line.finish)));
      } catch {
        // Ignore malformed snapshot
      }
    }
    return {
      ...order,
      id: Number(order.id),
      client_id: Number(order.client_id),
      quotation_id: order.quotation_id === null ? null : Number(order.quotation_id),
      sale_price_cents: Number(order.sale_price_cents ?? 0),
      technician_count: Number(order.technician_count ?? 0),
      design_file_count: Number(order.design_file_count ?? 0),
      delivered_at: toIsoString(order.delivered_at),
      created_at: toIsoString(order.created_at),
      updated_at: toIsoString(order.updated_at),
      latest_stage_at: toIsoString(order.latest_stage_at),
      latest_quality_at: toIsoString(order.latest_quality_at),
      latest_movement_at: toIsoString(order.latest_movement_at),
      installation_required: installationRequired,
      finishing_required: finishingRequired,
    };
  });
}

export async function getWorkshopProfitabilitySummaryNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const orders = await executor.query(
    `SELECT o.id, o.order_code, o.product_name, o.status, o.sale_price_cents
     FROM workshop_orders o LEFT JOIN product_quotations q ON q.id = o.quotation_id
     WHERE o.deleted_at IS NULL AND o.order_code NOT LIKE 'DEMO-%'
       AND COALESCE(q.quotation_code, '') NOT LIKE 'DEMO-%'
     ORDER BY o.id DESC`,
  );
  const totalRevenueCents = orders.reduce((sum, o) => sum + Number(o.sale_price_cents ?? 0), 0);
  return {
    totalOrders: orders.length,
    totalRevenueCents,
    totalMaterialCostCents: 0,
    totalLaborCostCents: 0,
    totalMachineCostCents: 0,
    totalCostCents: 0,
    totalProfitCents: totalRevenueCents,
    overallMarginPercent: totalRevenueCents > 0 ? 100 : null,
    estimated: { orderCount: 0, netSalesCents: 0, costCents: 0, profitCents: 0 },
    realized: { orderCount: 0, netSalesCents: 0, costCents: 0, profitCents: 0 },
    reportBasis: 'legacy job-costing includes recorded worker pay; current approved workshop-cost-compare orders are reported separately before worker pay',
    productionMetrics: {
      basis: 'approved workshop-cost-compare snapshots; operating cost before worker pay; excludes DEMO documents',
      sampleCount: 0,
      estimatePreparation: { sampleCount: 0, measuredSampleCount: 0, unavailableSampleCount: 0, averageSeconds: null },
      estimateVsActual: { sampleCount: 0, incompleteSampleCount: 0, totalVarianceCents: 0 },
      offcutSavings: { sampleCount: 0, totalCents: 0 },
      onTimeReadiness: { sampleCount: 0, onTimeCount: 0, percent: null },
    },
    orders: orders.map((o) => ({
      orderId: Number(o.id),
      orderCode: o.order_code,
      productName: o.product_name,
      status: o.status,
      salePriceCents: Number(o.sale_price_cents ?? 0),
      totalCostCents: 0,
    })),
  };
}
