import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { createSalesInvoiceForQuotationOrderNeon, createSalesInvoiceForWorkshopOrderNeon, getInvoiceNeon } from '../finance/neon-invoices.js';
import { calendarDate, summarizeWorkshopProfitability } from './costing-calculation.js';
import { getWorkshopOrderCostingNeon } from './neon-costing.js';
import { calculateSignageJobEstimate } from './quotations.service.js';
import { readCutPlanInputsNeon, saveCutSnapshotNeon } from './neon-cut-snapshots.js';
import { issueMaterialNeon, releaseReservationNeon, reserveMaterialNeon } from '../warehouse/neon-warehouse.js';
import { cleanRecipePayload, normalizePayload, rowToTemplate } from './job-templates.service.js';
import { deleteFromGDrive, downloadFromGDrive, isGDriveConfigured, uploadToGDrive } from '../gdrive-storage.js';
import { allowOnlyKeys, HttpError, isoDate, nonNegativeInteger, optionalText, positiveId, requireObject, requireText } from '../http.js';

const WORKSHOP_STATUSES = ['in_production', 'ready', 'delivered_archived'];
const ARCHIVE_MONTH_PATTERN = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/;
const MACHINE_TYPES = ['cnc_router', 'laser', 'both', 'manual'];
const QUOTATION_STATUSES = ['draft', 'pending_approval', 'approved', 'rejected', 'converted_to_order'];
const PRODUCTION_GATE_VERSION = process.env.MADAR_WORKSHOP_PRODUCTION_GATE === '1' ? 1 : 0;
const STAGE_NAMES = ['design_cam', 'cnc_laser', 'bending_assembly', 'wiring_led', 'finishing', 'qa_inspection', 'site_installation'];
const STAGE_ACTIONS = ['start', 'pause', 'complete'];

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
    `SELECT o.id, o.order_code, o.product_name, o.status, o.target_delivery_date
     FROM workshop_orders o LEFT JOIN product_quotations q ON q.id = o.quotation_id
     WHERE o.deleted_at IS NULL AND o.order_code NOT LIKE 'DEMO-%'
       AND COALESCE(q.quotation_code, '') NOT LIKE 'DEMO-%'
     ORDER BY o.id DESC`,
  );
  const summaries = [];
  for (let start = 0; start < orders.length; start += 8) {
    const batch = orders.slice(start, start + 8);
    summaries.push(...await Promise.all(batch.map((order) => getWorkshopOrderCostingNeon(order.id, executor))));
  }
  const readyOrders = orders.filter((order) => ['ready', 'delivered_archived'].includes(order.status) && order.target_delivery_date);
  const readinessRows = readyOrders.length ? await executor.query(
    `SELECT order_record.target_delivery_date, readiness.ready_at FROM workshop_orders order_record
    JOIN LATERAL (
      SELECT MAX(created_at) AS ready_at FROM (
        SELECT created_at FROM audit_log WHERE entity_type = 'workshop_order'
          AND entity_id = order_record.id::text AND action = 'ready'
        UNION ALL
        SELECT created_at FROM workshop_quality_inspections WHERE order_id = order_record.id AND decision = 'approved'
      ) events
    ) readiness ON readiness.ready_at IS NOT NULL
    WHERE order_record.id = ANY($1::bigint[])`, [readyOrders.map((order) => order.id)],
  ) : [];
  const timezone = readinessRows.length ? (await executor.queryOne("SELECT value FROM settings WHERE key = 'timezone'"))?.value : undefined;
  const readyOnTimeCount = readinessRows.filter((row) => calendarDate(toIsoString(row.ready_at), timezone)
    <= String(row.target_delivery_date).slice(0, 10)).length;
  return summarizeWorkshopProfitability(summaries, readinessRows, readyOnTimeCount);
}

function integerIdArray(value, label) {
  if (!Array.isArray(value)) throw new HttpError(400, `${label} must be an array.`);
  return Array.from(new Set(value.map((item, idx) => positiveId(item, `${label}[${idx}]`))));
}

export async function getWorkshopOrderNeon(orderId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const order = await executor.queryOne(
    `SELECT order_record.*, client.code AS client_code, client.name AS client_name
     FROM workshop_orders order_record
     JOIN clients client ON client.id = order_record.client_id
     WHERE order_record.id = $1 AND order_record.deleted_at IS NULL`,
    [id],
  );
  if (!order) throw new HttpError(404, 'Workshop order was not found.');

  const [technicians, designFiles, materialConsumption, offcuts, client, salesInvoice] = await Promise.all([
    executor.query(
      `SELECT employee.id, employee.name, employee.job_title, employee.department
       FROM workshop_order_technicians assigned
       JOIN employees employee ON employee.id = assigned.employee_id
       WHERE assigned.order_id = $1
       ORDER BY LOWER(employee.name), employee.id`,
      [id],
    ),
    executor.query(
      `SELECT id, order_id, original_name, stored_path, extension, byte_size, created_at
       FROM workshop_design_files WHERE order_id = $1 ORDER BY id`,
      [id],
    ),
    executor.query(
      `SELECT movement.id, movement.material_id, movement.offcut_id,
          material.code AS material_code,
          COALESCE(material.name, offcut.name) AS material_name,
          COALESCE(material.unit, offcut.unit) AS unit,
          movement.kind, movement.quantity, movement.warehouse, movement.reference, movement.notes, movement.created_at,
          movement.design_file_id, design_file.original_name AS design_file_name
       FROM inventory_movements movement
       LEFT JOIN materials material ON material.id = movement.material_id
       LEFT JOIN secondary_warehouse_offcuts offcut ON offcut.id = movement.offcut_id
       LEFT JOIN workshop_design_files design_file ON design_file.id = movement.design_file_id
       WHERE movement.source_type = 'workshop_order' AND movement.source_id = $1 AND movement.kind IN ('issue', 'return')
       ORDER BY movement.id`,
      [String(id)],
    ),
    executor.query(
      `SELECT offcut.*, material.code AS material_code, material.name AS material_name
       FROM secondary_warehouse_offcuts offcut
       LEFT JOIN materials material ON material.id = offcut.material_id
       WHERE offcut.origin_workshop_order_id = $1
       ORDER BY offcut.id`,
      [id],
    ),
    executor.queryOne(
      'SELECT id, code, name, contact_name, phone, email, primary_color, secondary_color, logo_path FROM clients WHERE id = $1',
      [Number(order.client_id)],
    ),
    order.sales_invoice_id === null
      ? Promise.resolve(null)
      : executor.queryOne(
          `SELECT id, code, kind, total_cents, paid_total_cents, remaining_cents, payment_status, status, created_at
           FROM invoices WHERE id = $1`,
          [Number(order.sales_invoice_id)],
        ),
  ]);

  return {
    ...order,
    id: Number(order.id),
    client_id: Number(order.client_id),
    quotation_id: order.quotation_id === null ? null : Number(order.quotation_id),
    sale_price_cents: Number(order.sale_price_cents ?? 0),
    sales_invoice_id: order.sales_invoice_id === null ? null : Number(order.sales_invoice_id),
    delivered_at: toIsoString(order.delivered_at),
    created_at: toIsoString(order.created_at),
    updated_at: toIsoString(order.updated_at),
    client: client ? { ...client, id: Number(client.id) } : null,
    technicians: technicians.map((t) => ({ ...t, id: Number(t.id) })),
    designFiles: designFiles.map((f) => ({
      ...f,
      id: Number(f.id),
      order_id: Number(f.order_id),
      byte_size: Number(f.byte_size ?? 0),
      created_at: toIsoString(f.created_at),
      download_url: `/api/workshop/designs/${f.id}/download`,
    })),
    materialConsumption: materialConsumption.map((m) => ({
      ...m,
      id: Number(m.id),
      quantity: Number(m.quantity),
      created_at: toIsoString(m.created_at),
    })),
    offcuts: offcuts.map((o) => ({
      ...o,
      id: Number(o.id),
      quantity: Number(o.quantity),
      created_at: toIsoString(o.created_at),
    })),
    salesInvoice: salesInvoice ? { ...salesInvoice, id: Number(salesInvoice.id) } : null,
    productionPreparation: Number(order.production_gate_version) === 1
      ? await getProductionPreparationNeon(id, order.quotation_id, executor)
      : null,
  };
}

async function getProductionPreparationNeon(orderId, quotationId, executor) {
  const [preparation, materials, offcuts, snapshot] = await Promise.all([
    executor.queryOne(
      `SELECT approved_design_file_id AS "designFileId", materials_mode AS "materialsMode",
          cut_snapshot_id AS "cutSnapshotId"
       FROM workshop_production_preparations WHERE order_id = $1`,
      [orderId],
    ),
    executor.query(
      `SELECT requirement.material_id AS "materialId", requirement.required_quantity AS quantity,
          material.code AS "materialCode", material.name AS "materialName"
       FROM workshop_production_material_requirements requirement
       JOIN materials material ON material.id = requirement.material_id
       WHERE requirement.order_id = $1 ORDER BY requirement.material_id`,
      [orderId],
    ),
    executor.query(
      `SELECT requirement.offcut_id AS "offcutId", requirement.required_quantity AS quantity,
          requirement.design_file_id AS "designFileId", requirement.cut_snapshot_id AS "cutSnapshotId",
          requirement.reservation_id AS "reservationId", reservation.status AS "reservationStatus",
          offcut.tag_code AS "tagCode", offcut.name, offcut.material_kind AS "materialKind",
          offcut.dimensions, offcut.valuation_status AS "valuationStatus"
       FROM workshop_production_offcut_requirements requirement
       JOIN inventory_reservations reservation ON reservation.id = requirement.reservation_id
       JOIN secondary_warehouse_offcuts offcut ON offcut.id = requirement.offcut_id
       WHERE requirement.order_id = $1 ORDER BY requirement.offcut_id`,
      [orderId],
    ),
    quotationId === null
      ? Promise.resolve(null)
      : executor.queryOne(
          `SELECT id, stale FROM quotation_cut_snapshots
           WHERE quotation_id = $1 AND kind = 'approval'
           ORDER BY version_number DESC LIMIT 1`,
          [quotationId],
        ),
  ]);
  return {
    ...(preparation ?? { designFileId: null, materialsMode: 'unset', cutSnapshotId: snapshot?.id ?? null }),
    materials,
    offcuts,
    plannedOffcuts: [],
    cutPlanStale: Number(snapshot?.stale ?? 0) === 1,
  };
}

export async function createWorkshopOrderNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['clientId', 'productName', 'description', 'machineType', 'targetDeliveryDate', 'salePriceCents', 'technicianIds']);
  const clientId = positiveId(body.clientId, 'clientId');
  const productName = requireText(body.productName, 'productName', { maxLength: 300 });
  const description = optionalText(body.description, 'description', { maxLength: 10000 });
  if (!MACHINE_TYPES.includes(body.machineType)) {
    throw new HttpError(400, `machineType must be one of: ${MACHINE_TYPES.join(', ')}.`);
  }
  const targetDeliveryDate = isoDate(body.targetDeliveryDate, 'targetDeliveryDate');
  const salePriceCents = nonNegativeInteger(body.salePriceCents, 'salePriceCents');
  const technicianIds = integerIdArray(body.technicianIds ?? [], 'technicianIds');

  const id = await withTransaction(executor, async (tx) => {
    const client = await tx.queryOne('SELECT id FROM clients WHERE id = $1 AND deleted_at IS NULL', [clientId]);
    if (!client) throw new HttpError(404, 'Active client was not found.');
    if (technicianIds.length) {
      const placeholders = technicianIds.map((_, index) => `$${index + 1}`).join(', ');
      const technicians = await tx.query(
        `SELECT id, department FROM employees
         WHERE id IN (${placeholders}) AND active = 1 AND deleted_at IS NULL`,
        technicianIds,
      );
      if (technicians.length !== technicianIds.length) {
        throw new HttpError(400, 'All assigned technicians must exist and be active.');
      }
      if (technicians.some((technician) => technician.department !== 'Workshop')) {
        throw new HttpError(400, 'Workshop technicians must belong to the Workshop department.');
      }
    }
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtext('madar:workshop-order-code')) AS locked");
    const orderCodes = await tx.query("SELECT order_code FROM workshop_orders WHERE order_code ~ '^MFG-[0-9]+$'");
    const largest = orderCodes.reduce((maximum, row) => {
      const match = /^MFG-(\d+)$/.exec(row.order_code);
      return match ? Math.max(maximum, Number(match[1])) : maximum;
    }, 1000);
    const orderCode = `MFG-${String(largest + 1).padStart(4, '0')}`;
    const inserted = await tx.queryOne(
      `INSERT INTO workshop_orders
         (order_code, client_id, product_name, description, machine_type,
          target_delivery_date, sale_price_cents, created_by, production_gate_version, production_started_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL)
       RETURNING id`,
      [orderCode, clientId, productName, description, body.machineType, targetDeliveryDate, salePriceCents, actorId, PRODUCTION_GATE_VERSION],
    );
    const orderId = Number(inserted.id);
    for (const techId of technicianIds) {
      await tx.execute('INSERT INTO workshop_order_technicians (order_id, employee_id) VALUES ($1, $2)', [orderId, techId]);
    }
    await recordAuditAsync({
      tx, actorId, action: 'create', entityType: 'workshop_order', entityId: orderId,
      newValues: { order_code: orderCode, client_id: clientId, product_name: productName, machine_type: body.machineType, sale_price_cents: salePriceCents, technician_ids: technicianIds },
    });
    return orderId;
  });

  return getWorkshopOrderNeon(id, executor);
}

async function approvedCutOffcutsNeon(order, executor) {
  if (!order.quotation_id) return { snapshot: null, offcuts: [] };
  const snapshot = await executor.queryOne(`
    SELECT id, stale, payload_json FROM quotation_cut_snapshots
    WHERE quotation_id = $1 AND kind = 'approval' ORDER BY version_number DESC LIMIT 1
  `, [Number(order.quotation_id)]);
  if (!snapshot) return { snapshot: null, offcuts: [] };
  const payload = JSON.parse(snapshot.payload_json);
  const stock = payload.inputs?.stockSnapshot ?? {};
  const sheetSources = [
    ...(Array.isArray(stock.sources) ? stock.sources : []),
    ...(Array.isArray(stock.sheets) ? stock.sheets : []),
    ...(Array.isArray(stock.remnants) ? stock.remnants : []),
  ];
  const planned = new Map();
  for (const source of payload.plan?.actual?.cutPlan?.sources ?? []) {
    if (source.kind !== 'remnant') continue;
    const input = sheetSources[Number(source.index)];
    const offcutId = Number(input?.sourceId ?? input?.id ?? /^OFFCUT-(\d+)$/i.exec(String(input?.barcode ?? ''))?.[1]);
    const quantity = Number(source.unitsIssued ?? 0);
    if (!Number.isSafeInteger(offcutId) || offcutId < 1 || !Number.isSafeInteger(quantity) || quantity < 1) continue;
    const current = planned.get(offcutId) ?? { offcutId, quantity: 0,
      materialCode: String(input.code ?? source.code ?? ''), dimensions: String(input.snapshotDimensions ?? ''), coveredParts: [] };
    current.quantity += quantity;
    for (const placement of payload.plan?.actual?.cutPlan?.placements ?? []) {
      if (Number(placement.sourceIndex) === Number(source.index) && placement.sourceKind === 'remnant') {
        current.coveredParts.push({ code: placement.partCode, widthMm: placement.widthMm, heightMm: placement.heightMm });
      }
    }
    planned.set(offcutId, current);
  }
  for (const bar of payload.plan?.actual?.profilePlan?.bars ?? []) {
    if (bar.sourceType !== 'remnant') continue;
    const source = (Array.isArray(stock.profiles) ? stock.profiles : [])
      .find((entry) => Number(entry.sourceId ?? entry.id) === Number(bar.sourceId));
    const offcutId = Number(source?.sourceId ?? source?.id);
    if (!Number.isSafeInteger(offcutId) || offcutId < 1) continue;
    const current = planned.get(offcutId) ?? { offcutId, quantity: 0,
      materialCode: String(bar.code ?? source?.code ?? ''), dimensions: String(source?.snapshotDimensions ?? ''), coveredParts: [] };
    current.quantity += 1;
    current.coveredParts.push(...(bar.parts ?? []).map((part) => ({ code: part.code, lengthMm: part.lengthMm })));
    planned.set(offcutId, current);
  }
  const offcuts = [];
  for (const item of planned.values()) {
    const live = await executor.queryOne(`
      SELECT tag_code, name, dimensions, valuation_status, quantity,
        COALESCE((SELECT SUM(reserved_quantity) FROM inventory_reservations
          WHERE offcut_id = $1 AND status = 'active'), 0) AS reserved_quantity
      FROM secondary_warehouse_offcuts WHERE id = $1
    `, [item.offcutId]);
    offcuts.push({ ...item, tagCode: live?.tag_code ?? `OFFCUT-${item.offcutId}`,
      name: live?.name ?? item.materialCode, dimensions: live?.dimensions ?? item.dimensions,
      valuationStatus: live?.valuation_status ?? 'review_required',
      availableQuantity: live ? Math.max(0, Number(live.quantity) - Number(live.reserved_quantity)) : 0 });
  }
  offcuts.sort((a, b) => a.offcutId - b.offcutId);
  return { snapshot, offcuts };
}

function cutPlanOffcutRequests(snapshot) {
  const inputs = snapshot.payload?.inputs ?? {};
  const actual = snapshot.payload?.plan?.actual;
  if (!actual) return [];
  const stock = inputs.stockSnapshot ?? {};
  const sources = [
    ...(Array.isArray(stock.sources) ? stock.sources : []),
    ...(Array.isArray(stock.sheets) ? stock.sheets : []),
    ...(Array.isArray(stock.remnants) ? stock.remnants : []),
  ];
  const profiles = Array.isArray(stock.profiles) ? stock.profiles : [];
  const requests = new Map();
  const add = (planned, source, kind, returns = []) => {
    const id = Number(source?.sourceId ?? source?.id ?? /^OFFCUT-(\d+)$/i.exec(String(source?.barcode ?? ''))?.[1]);
    if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(409, 'The approved cut plan is missing an offcut identity; recalculate it before execution.', { apiCode: 'CUT_PLAN_OFFCUT_IDENTITY_MISSING' });
    const units = kind === 'profile' ? 1 : Number(planned.unitsIssued ?? 0);
    if (!Number.isSafeInteger(units) || units < 1) return;
    const rawValue = planned.unitValueCents ?? source.unitValueCents;
    const unitValueCents = rawValue == null ? NaN : Number(rawValue);
    if (!Number.isSafeInteger(unitValueCents) || unitValueCents < 0
        || (unitValueCents === 0 && !String(source.priceReason ?? planned.priceReason ?? '').trim())) {
      throw new HttpError(409, `The approved offcut ${id} has no documented book value; its valuation must be reconciled before issue.`, { apiCode: 'CUT_PLAN_OFFCUT_VALUATION_REQUIRED' });
    }
    const request = requests.get(id) ?? {
      offcutId: id, tagCode: String(source.tagCode ?? `OFFCUT-${id}`), code: String(source.code ?? planned.code ?? ''),
      snapshotDimensions: String(source.snapshotDimensions ?? ''), materialKind: String(source.materialKind ?? (kind === 'profile' ? 'profile' : 'sheet')),
      dimensions: source.dimensions ?? null,
      lengthMm: Number(source.lengthMm ?? (kind === 'profile' ? source.profile?.lengthMm : source.dimensions?.heightMm) ?? 0) || null,
      widthMm: Number(source.widthMm ?? source.dimensions?.widthMm ?? 0) || null,
      sectionWidthMm: Number(source.sectionWidthMm ?? source.profile?.sectionWidthMm ?? 0) || null,
      sectionHeightMm: Number(source.sectionHeightMm ?? source.profile?.sectionHeightMm ?? 0) || null,
      sourceWorkshopOrderId: source.sourceWorkshopOrderId ?? null, availableQuantity: Number(source.availableQuantity),
      unitValueCents, thicknessMicrons: source.thicknessMicrons ?? null, color: source.color ?? null, units: 0, returns: [],
    };
    if (request.code !== String(source.code ?? planned.code ?? '') || request.snapshotDimensions !== String(source.snapshotDimensions ?? '')
        || Number(request.sourceWorkshopOrderId ?? 0) !== Number(source.sourceWorkshopOrderId ?? 0)
        || request.unitValueCents !== unitValueCents || request.materialKind !== String(source.materialKind ?? (kind === 'profile' ? 'profile' : 'sheet'))) {
      throw new HttpError(409, `The approved cut plan contains conflicting snapshots for offcut ${id}; recalculate it.`, { apiCode: 'CUT_PLAN_OFFCUT_SNAPSHOT_CONFLICT' });
    }
    request.units += units;
    request.returns.push(...returns);
    requests.set(id, request);
  };
  for (const planned of actual.cutPlan?.sources ?? []) {
    if (planned.kind === 'remnant') add(planned, sources[Number(planned.index)], 'sheet', Array.isArray(planned.remnants) ? planned.remnants : []);
  }
  for (const bar of actual.profilePlan?.bars ?? []) {
    if (bar.sourceType !== 'remnant') continue;
    add({ ...bar, unitsIssued: 1 }, profiles.find((entry) => Number(entry.sourceId ?? entry.id) === Number(bar.sourceId)), 'profile');
  }
  return [...requests.values()].sort((a, b) => a.offcutId - b.offcutId);
}

async function approvedSnapshotForOrderNeon(orderId, executor) {
  const order = await executor.queryOne(`SELECT id, order_code, quotation_id, client_id, status, inventory_mode,
      production_gate_version, production_started_at FROM workshop_orders
    WHERE id = $1 AND deleted_at IS NULL`, [orderId]);
  if (!order) throw new HttpError(404, 'Workshop order was not found.');
  if (!order.quotation_id) throw new HttpError(409, 'This workshop order is not linked to an approved quotation.');
  const row = await executor.queryOne(`SELECT id, quotation_id, version_number, stale, override_reason, payload_json
    FROM quotation_cut_snapshots WHERE quotation_id = $1 AND kind = 'approval' ORDER BY version_number DESC LIMIT 1`, [order.quotation_id]);
  if (!row) throw new HttpError(409, 'The quotation has no approved cut-plan snapshot to issue.');
  return { order, snapshot: { ...row, payload: JSON.parse(row.payload_json) } };
}

function cutPlanIssueUuid(value) {
  const bytes = createHash('sha256').update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function cutPlanIssueAlreadyRecorded(operationId, executor) {
  return Boolean(await executor.queryOne('SELECT 1 FROM inventory_issue_operations WHERE operation_id = $1', [operationId]));
}

async function cutPlanPreparationReservation(order, snapshot, request, executor) {
  if (Number(order.production_gate_version) !== 1) return null;
  return executor.queryOne(`SELECT requirement.reservation_id, requirement.required_quantity,
      reservation.status, reservation.reserved_quantity, reservation.design_file_id, reservation.cut_snapshot_id,
      preparation.approved_design_file_id, preparation.cut_snapshot_id AS preparation_cut_snapshot_id
    FROM workshop_production_offcut_requirements requirement
    JOIN inventory_reservations reservation ON reservation.id = requirement.reservation_id
    JOIN workshop_production_preparations preparation ON preparation.order_id = requirement.order_id
    WHERE requirement.order_id = $1 AND requirement.offcut_id = $2
      AND requirement.cut_snapshot_id = $3 AND reservation.workshop_order_id = $1`,
  [Number(order.id), request.offcutId, Number(snapshot.id)]);
}

export async function saveWorkshopProductionPreparationNeon(orderId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['designFileId', 'materialsMode', 'materials', 'offcuts']);
  const designFileId = positiveId(body.designFileId, 'designFileId');
  if (!['required', 'none'].includes(body.materialsMode)) throw new HttpError(400, 'materialsMode must be required or none.');
  if (!Array.isArray(body.materials)) throw new HttpError(400, 'materials must be an array.');
  const rawOffcuts = body.offcuts ?? [];
  if (!Array.isArray(rawOffcuts)) throw new HttpError(400, 'offcuts must be an array.');
  const offcuts = rawOffcuts.map((value, index) => {
    const entry = requireObject(value, `offcuts[${index}]`);
    allowOnlyKeys(entry, ['offcutId', 'quantity']);
    const quantity = Number(entry.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) throw new HttpError(400, `offcuts[${index}].quantity must be positive.`);
    return { offcutId: positiveId(entry.offcutId, `offcuts[${index}].offcutId`), quantity };
  });
  if (body.materialsMode === 'required' && !body.materials.length && !offcuts.length) {
    throw new HttpError(400, 'Add at least one new-material or offcut requirement.');
  }
  if (body.materialsMode === 'none' && (body.materials.length || offcuts.length)) {
    throw new HttpError(400, 'Materials and offcuts must be empty when materialsMode is none.');
  }
  const materials = body.materials.map((value, index) => {
    const entry = requireObject(value, `materials[${index}]`);
    allowOnlyKeys(entry, ['materialId', 'quantity']);
    const quantity = Number(entry.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) throw new HttpError(400, `materials[${index}].quantity must be positive.`);
    return { materialId: positiveId(entry.materialId, `materials[${index}].materialId`), quantity };
  });
  if (new Set(materials.map((item) => item.materialId)).size !== materials.length) {
    throw new HttpError(400, 'Duplicate material requirements are not allowed.');
  }

  return withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT id, quotation_id, client_id, inventory_mode, production_gate_version, production_started_at FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id]);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (Number(order.production_gate_version) !== 1 || order.production_started_at) {
      throw new HttpError(409, 'Production preparation can only be changed before production starts.');
    }
    const catalogOnly = order.inventory_mode === 'catalog_only';
    if (catalogOnly && (body.materialsMode !== 'none' || materials.length || offcuts.length)) {
      throw new HttpError(409, 'Catalog-only workshop orders do not accept stock requirements or offcut reservations.');
    }
    const materialsMode = catalogOnly ? 'none' : body.materialsMode;
    const latestDesign = await tx.queryOne('SELECT id FROM workshop_design_files WHERE order_id = $1 ORDER BY id DESC LIMIT 1', [id]);
    if (!latestDesign || Number(latestDesign.id) !== designFileId) {
      throw new HttpError(409, 'The approved design must be the latest file for this order.');
    }
    const { snapshot, offcuts: plannedOffcuts } = catalogOnly ? { snapshot: null, offcuts: [] } : await approvedCutOffcutsNeon(order, tx);
    if (!catalogOnly && snapshot?.stale === 1) throw new HttpError(409, 'The approved cut plan is stale; refresh and reapprove it before preparing production.');
    const expected = plannedOffcuts.map(({ offcutId, quantity }) => ({ offcutId, quantity }));
    if (!catalogOnly && JSON.stringify(offcuts.slice().sort((a, b) => a.offcutId - b.offcutId)) !== JSON.stringify(expected)) {
      throw new HttpError(409, 'Preparation offcuts must exactly match the latest approved cut-plan identities and quantities.', { apiCode: 'PREPARATION_OFFCUT_PLAN_MISMATCH' });
    }
    for (const item of materials) {
      if (!await tx.queryOne('SELECT 1 FROM materials WHERE id = $1 AND active = 1 AND deleted_at IS NULL', [item.materialId])) {
        throw new HttpError(400, 'A required material is inactive or unavailable.');
      }
    }
    await tx.execute(`
      INSERT INTO workshop_production_preparations
        (order_id, approved_design_file_id, materials_mode, cut_snapshot_id, updated_by, updated_at)
      VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
      ON CONFLICT (order_id) DO UPDATE SET approved_design_file_id = EXCLUDED.approved_design_file_id,
        materials_mode = EXCLUDED.materials_mode, cut_snapshot_id = EXCLUDED.cut_snapshot_id,
        updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP
    `, [id, designFileId, materialsMode, snapshot?.id ?? null, actorId]);
    const oldReservations = catalogOnly ? [] : await tx.query(`
      SELECT requirement.reservation_id, reservation.status FROM workshop_production_offcut_requirements requirement
      LEFT JOIN inventory_reservations reservation ON reservation.id = requirement.reservation_id
      WHERE requirement.order_id = $1
    `, [id]);
    for (const reservation of oldReservations) {
      if (reservation.status === 'active') await releaseReservationNeon(reservation.reservation_id, actorId, tx);
    }
    await tx.execute('DELETE FROM workshop_production_offcut_requirements WHERE order_id = $1', [id]);
    await tx.execute('DELETE FROM workshop_production_material_requirements WHERE order_id = $1', [id]);
    for (const item of materials) {
      await tx.execute('INSERT INTO workshop_production_material_requirements (order_id, material_id, required_quantity) VALUES ($1, $2, $3)', [id, item.materialId, item.quantity]);
    }
    const reservations = [];
    for (const item of offcuts) {
      const reservation = await reserveMaterialNeon({ workshopOrderId: id, offcutId: item.offcutId, warehouse: 'secondary',
        quantity: item.quantity, operationId: randomUUID(), designFileId, cutSnapshotId: Number(snapshot.id) }, actorId, tx);
      await tx.execute(`INSERT INTO workshop_production_offcut_requirements
        (order_id, offcut_id, reservation_id, design_file_id, cut_snapshot_id, required_quantity)
        VALUES ($1, $2, $3, $4, $5, $6)`, [id, item.offcutId, reservation.id, designFileId, Number(snapshot.id), item.quantity]);
      reservations.push(reservation);
    }
    await recordAuditAsync({ tx, actorId, action: 'save_production_preparation', entityType: 'workshop_order', entityId: id,
      newValues: { design_file_id: designFileId, cut_snapshot_id: snapshot?.id ?? null,
        materials_mode: materialsMode, materials, offcuts: offcuts.map((item) => ({ ...item })) } });
    return { success: true, orderId: id, designFileId, cutSnapshotId: snapshot?.id ?? null, materialsMode, materials, offcuts, reservations };
  });
}

export async function startWorkshopProductionNeon(orderId, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  return withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT * FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id]);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (Number(order.production_gate_version) !== 1) throw new HttpError(409, 'Order does not use the production readiness gate.');
    if (order.production_started_at) return { success: true, orderId: id, startedAt: toIsoString(order.production_started_at), alreadyStarted: true };
    const blockers = [];
    const preparation = await tx.queryOne('SELECT approved_design_file_id, materials_mode, cut_snapshot_id FROM workshop_production_preparations WHERE order_id = $1', [id]);
    const latest = await tx.queryOne('SELECT id FROM workshop_design_files WHERE order_id = $1 ORDER BY id DESC LIMIT 1', [id]);
    if (!latest || Number(preparation?.approved_design_file_id ?? 0) !== Number(latest.id)) blockers.push('LATEST_DESIGN_NOT_APPROVED');
    if (order.status !== 'in_production') blockers.push('ORDER_NOT_IN_PRODUCTION');
    if (!await tx.queryOne(`SELECT 1 FROM workshop_order_technicians t JOIN employees e ON e.id = t.employee_id
      WHERE t.order_id = $1 AND e.active = 1 AND e.deleted_at IS NULL LIMIT 1`, [id])) blockers.push('ACTIVE_TECHNICIAN_REQUIRED');
    const catalogOnly = order.inventory_mode === 'catalog_only';
    if (!preparation || preparation.materials_mode === 'unset' || (catalogOnly && preparation.materials_mode !== 'none')) blockers.push('MATERIALS_DECISION_REQUIRED');
    if (!catalogOnly && preparation?.materials_mode === 'required') {
      const requirements = await tx.query('SELECT material_id, required_quantity FROM workshop_production_material_requirements WHERE order_id = $1', [id]);
      if (!requirements.length && !await tx.queryOne('SELECT 1 FROM workshop_production_offcut_requirements WHERE order_id = $1 LIMIT 1', [id])) blockers.push('MATERIAL_REQUIREMENTS_MISSING');
      for (const requirement of requirements) {
        const material = await tx.queryOne('SELECT stock, active, deleted_at FROM materials WHERE id = $1', [requirement.material_id]);
        const reservations = await tx.queryOne(`SELECT COALESCE(SUM(reserved_quantity), 0) AS quantity FROM inventory_reservations
          WHERE workshop_order_id = $1 AND material_id = $2 AND status = 'active'`, [id, Number(requirement.material_id)]);
        if (!material || Number(material.active) !== 1 || material.deleted_at
            || Number(material.stock) < Number(requirement.required_quantity)
            || Number(reservations.quantity) < Number(requirement.required_quantity)) blockers.push('MATERIAL_RESERVATION_INSUFFICIENT');
      }
    }
    const { snapshot, offcuts: plannedOffcuts } = catalogOnly ? { snapshot: null, offcuts: [] } : await approvedCutOffcutsNeon(order, tx);
    if (!catalogOnly && Number(snapshot?.stale ?? 0) === 1) blockers.push('CUT_PLAN_STALE');
    if (!catalogOnly && Number(preparation?.cut_snapshot_id ?? 0) !== Number(snapshot?.id ?? 0)) blockers.push('CUT_PLAN_SNAPSHOT_CHANGED');
    const reserved = await tx.query(`
      SELECT requirement.offcut_id, requirement.required_quantity, requirement.design_file_id, requirement.cut_snapshot_id,
        reservation.status AS reservation_status, reservation.reserved_quantity,
        reservation.workshop_order_id AS reservation_order_id, reservation.design_file_id AS reservation_design_file_id,
        reservation.cut_snapshot_id AS reservation_cut_snapshot_id, offcut.quantity AS stock_quantity,
        offcut.status AS offcut_status, offcut.material_kind, offcut.valuation_status, offcut.is_scrap,
        offcut.is_customer_owned, offcut.client_id
      FROM workshop_production_offcut_requirements requirement
      JOIN inventory_reservations reservation ON reservation.id = requirement.reservation_id
      JOIN secondary_warehouse_offcuts offcut ON offcut.id = requirement.offcut_id
      WHERE requirement.order_id = $1 ORDER BY requirement.offcut_id
    `, [id]);
    if (!catalogOnly && reserved.length !== plannedOffcuts.length) blockers.push('OFFCUT_RESERVATIONS_INSUFFICIENT');
    for (const planned of (catalogOnly ? [] : plannedOffcuts)) {
      const requirement = reserved.find((entry) => Number(entry.offcut_id) === planned.offcutId);
      if (!requirement || requirement.reservation_status !== 'active'
          || Number(requirement.reserved_quantity) < planned.quantity
          || Number(requirement.required_quantity) !== planned.quantity
          || Number(requirement.reservation_order_id) !== id
          || Number(requirement.design_file_id) !== Number(latest?.id)
          || Number(requirement.cut_snapshot_id) !== Number(snapshot?.id)
          || Number(requirement.reservation_design_file_id) !== Number(latest?.id)
          || Number(requirement.reservation_cut_snapshot_id) !== Number(snapshot?.id)
          || requirement.offcut_status !== 'available' || requirement.material_kind === 'unknown'
          || requirement.valuation_status !== 'documented' || Number(requirement.is_scrap) === 1
          || Number(requirement.stock_quantity) < planned.quantity
          || (Number(requirement.is_customer_owned) === 1 && Number(requirement.client_id ?? 0) !== Number(order.client_id))) {
        blockers.push('OFFCUT_RESERVATIONS_INSUFFICIENT');
      }
    }
    if (blockers.length) throw new HttpError(409, 'Workshop order is waiting for production readiness.', { apiCode: 'PRODUCTION_NOT_READY' });
    const startedAt = new Date().toISOString();
    await tx.execute('UPDATE workshop_orders SET production_started_at = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [startedAt, id]);
    await recordAuditAsync({ tx, actorId, action: 'start_production', entityType: 'workshop_order', entityId: id,
      newValues: { production_started_at: startedAt } });
    return { success: true, orderId: id, startedAt, alreadyStarted: false };
  });
}

export async function cancelWorkshopProductionPreparationNeon(orderId, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  return withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT id, production_gate_version, production_started_at FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id]);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (Number(order.production_gate_version) !== 1 || order.production_started_at) {
      throw new HttpError(409, 'Production preparation can only be canceled before production starts.');
    }
    const active = await tx.query("SELECT id FROM inventory_reservations WHERE workshop_order_id = $1 AND status = 'active' ORDER BY id", [id]);
    for (const reservation of active) await releaseReservationNeon(reservation.id, actorId, tx);
    await tx.execute('DELETE FROM workshop_production_offcut_requirements WHERE order_id = $1', [id]);
    await tx.execute('DELETE FROM workshop_production_material_requirements WHERE order_id = $1', [id]);
    await tx.execute(`UPDATE workshop_production_preparations
      SET approved_design_file_id = NULL, cut_snapshot_id = NULL, materials_mode = 'unset',
          updated_by = $1, updated_at = CURRENT_TIMESTAMP WHERE order_id = $2`, [actorId, id]);
    await recordAuditAsync({ tx, actorId, action: 'cancel_production_preparation', entityType: 'workshop_order', entityId: id,
      newValues: { materials_mode: 'unset', released_reservations: active.map((row) => Number(row.id)) } });
    return { success: true, orderId: id, releasedReservations: active.length };
  });
}

export async function getWorkshopCutPlanOffcutStatusNeon(orderId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const orderRow = await executor.queryOne('SELECT id, inventory_mode FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL', [id]);
  if (!orderRow) throw new HttpError(404, 'Workshop order was not found.');
  if (orderRow.inventory_mode === 'catalog_only') return {
    orderId: id, inventoryMode: 'catalog_only', snapshotId: null, plannedOffcutCount: 0, plannedUnits: 0,
    issuedOffcutCount: 0, allIssued: false, plannedReturns: [], allReturnsMeasured: false,
    allReturnsConfirmed: false, returnsAwaitingValuation: false, canConfirm: false, canConfirmReturns: false,
  };
  const { order, snapshot } = await approvedSnapshotForOrderNeon(id, executor);
  const requests = cutPlanOffcutRequests(snapshot);
  const operationIds = requests.map((request) => cutPlanIssueUuid(`workshop-order:${id}:cut-snapshot:${snapshot.id}:offcut:${request.offcutId}`));
  const issueStates = await Promise.all(operationIds.map((operationId) => cutPlanIssueAlreadyRecorded(operationId, executor)));
  const issuedCount = issueStates.filter(Boolean).length;
  const reservations = await Promise.all(requests.map((request) => cutPlanPreparationReservation(order, snapshot, request, executor)));
  const reservationsReady = Number(order.production_gate_version) !== 1 || reservations.every((reservation, index) => (
    reservation?.status === 'active' && Number(reservation.reserved_quantity) >= requests[index].units
      && Number(reservation.required_quantity) === requests[index].units
      && Number(reservation.cut_snapshot_id) === Number(snapshot.id)
      && Number(reservation.preparation_cut_snapshot_id) === Number(snapshot.id)
      && Number(reservation.design_file_id) === Number(reservation.approved_design_file_id)
  ));
  const returnOperations = await Promise.all(requests.map((request) => executor.queryOne(
    'SELECT operation_id FROM workshop_cut_return_operations WHERE order_id = $1 AND cut_snapshot_id = $2 AND source_offcut_id = $3',
    [id, Number(snapshot.id), request.offcutId],
  )));
  const allReturnsMeasured = requests.length > 0 && returnOperations.every(Boolean);
  const latestOrder = await executor.queryOne('SELECT status, production_started_at FROM workshop_orders WHERE id = $1', [id]);
  return {
    orderId: id, snapshotId: Number(snapshot.id), plannedOffcutCount: requests.length,
    plannedUnits: requests.reduce((total, request) => total + request.units, 0),
    issuedOffcutCount: issuedCount, allIssued: requests.length > 0 && issuedCount === requests.length,
    plannedReturns: requests.map((request) => ({ offcutId: request.offcutId, tagCode: request.tagCode, code: request.code,
      materialKind: request.materialKind, expected: request.returns.map((item) => ({ widthMm: item.widthMm, heightMm: item.heightMm })) })),
    allReturnsMeasured, allReturnsConfirmed: allReturnsMeasured, returnsAwaitingValuation: allReturnsMeasured,
    canConfirm: requests.length > 0 && issuedCount === 0 && reservationsReady && latestOrder.status === 'in_production'
      && (Number(order.production_gate_version) !== 1 || Boolean(latestOrder.production_started_at)),
    canConfirmReturns: requests.length > 0 && issuedCount === requests.length && !allReturnsMeasured && latestOrder.status === 'in_production',
  };
}

async function validateCutPlanOffcutSnapshotNeon(request, order, executor) {
  const live = await executor.queryOne(`
    SELECT offcut.id, offcut.dimensions, offcut.quantity, offcut.unit, offcut.unit_cost_cents, offcut.status,
      offcut.is_scrap, offcut.material_id, offcut.is_customer_owned, offcut.client_id,
      offcut.material_kind, offcut.length_mm, offcut.width_mm, offcut.section_width_mm,
      offcut.section_height_mm, offcut.thickness_microns AS offcut_thickness_microns,
      offcut.color AS offcut_color, offcut.valuation_status, offcut.valuation_reason,
      offcut.origin_workshop_order_id, offcut.location, offcut.finish AS offcut_finish,
      material.code AS material_code, material.thickness_microns, material.color, material.finish AS material_finish
    FROM secondary_warehouse_offcuts offcut LEFT JOIN materials material ON material.id = offcut.material_id
    WHERE offcut.id = $1
  `, [request.offcutId]);
  const conflict = (message, apiCode = 'CUT_PLAN_OFFCUT_STALE') => {
    throw new HttpError(409, message, { apiCode });
  };
  if (!live || live.status !== 'available' || Number(live.is_scrap) === 1) conflict(`Offcut ${request.offcutId} is no longer available; recalculate the cut plan.`);
  if (live.valuation_status !== 'documented' || live.material_kind !== request.materialKind) conflict(`Offcut ${request.offcutId} identity or documented valuation changed; review the preparation.`, 'OFFCUT_REVIEW_REQUIRED');
  if (live.material_code !== request.code || !request.snapshotDimensions || live.dimensions !== request.snapshotDimensions
      || Number(live.origin_workshop_order_id ?? 0) !== Number(request.sourceWorkshopOrderId ?? 0)
      || Number(live.quantity) !== request.availableQuantity || Number(live.unit_cost_cents ?? 0) !== request.unitValueCents) {
    conflict(`Offcut ${request.offcutId} changed after preview; recalculate the cut plan before issue.`);
  }
  if (request.units > Number(live.quantity)) conflict(`Offcut ${request.offcutId} no longer has the approved quantity; recalculate the cut plan.`);
  if (request.thicknessMicrons != null && Number(live.thickness_microns ?? 0) !== Number(request.thicknessMicrons)) conflict(`Offcut ${request.offcutId} thickness no longer matches the approved material; recalculate the cut plan.`);
  if (request.color != null && String(live.offcut_color ?? live.color ?? '').trim().toLocaleLowerCase() !== String(request.color).trim().toLocaleLowerCase()) {
    conflict(`Offcut ${request.offcutId} color no longer matches the approved material; recalculate the cut plan.`);
  }
  if (request.materialKind === 'sheet' && (Number(live.width_mm) !== Number(request.widthMm) || Number(live.length_mm) !== Number(request.lengthMm))) {
    conflict(`Offcut ${request.offcutId} structured dimensions changed after preparation; recalculate the cut plan.`);
  }
  if (request.materialKind === 'profile' && (Number(live.length_mm) !== Number(request.lengthMm)
      || Number(live.section_width_mm) !== Number(request.sectionWidthMm) || Number(live.section_height_mm) !== Number(request.sectionHeightMm))) {
    conflict(`Profile offcut ${request.offcutId} changed after preparation; recalculate the cut plan.`);
  }
  if (live.material_id === null) conflict(`Offcut ${request.offcutId} has no linked material for the approved cut plan.`);
  return live;
}

export async function confirmWorkshopCutPlanOffcutsNeon(orderId, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  return withTransaction(executor, async (tx) => {
    const { order, snapshot } = await approvedSnapshotForOrderNeon(id, tx);
    if (order.inventory_mode === 'catalog_only') throw new HttpError(409, 'Catalog-only workshop orders cannot consume or return stock.', { apiCode: 'CATALOG_ONLY_ORDER_NO_STOCK_MOVEMENTS' });
    if (order.status !== 'in_production' || (Number(order.production_gate_version) === 1 && !order.production_started_at)) {
      throw new HttpError(409, 'Workshop production must be active before confirming the approved cut plan.');
    }
    if (Number(snapshot.stale) === 1) throw new HttpError(409, 'The approved cut plan is stale; recalculate and approve it before issue.', { apiCode: 'CUT_PLAN_STALE' });
    const requests = cutPlanOffcutRequests(snapshot);
    if (!requests.length) throw new HttpError(409, 'The approved cut plan does not include reusable warehouse offcuts.');
    const operationIds = requests.map((request) => cutPlanIssueUuid(`workshop-order:${id}:cut-snapshot:${snapshot.id}:offcut:${request.offcutId}`));
    const existing = await Promise.all(operationIds.map((operationId) => cutPlanIssueAlreadyRecorded(operationId, tx)));
    const existingCount = existing.filter(Boolean).length;
    if (existingCount > 0 && existingCount !== requests.length) throw new HttpError(409, 'A partial cut-plan issue record exists. Reconcile the warehouse movements before retrying.', { apiCode: 'CUT_PLAN_OFFCUT_ISSUE_PARTIAL' });
    if (existingCount === requests.length) {
      const replayed = [];
      for (let index = 0; index < requests.length; index += 1) {
        const reservation = await cutPlanPreparationReservation(order, snapshot, requests[index], tx);
        replayed.push(await issueMaterialNeon({ workshopOrderId: id, sourceWarehouse: 'secondary',
          offcutId: requests[index].offcutId, quantity: requests[index].units,
          notes: `Approved cut snapshot ${snapshot.id} offcut issue.`, operationId: operationIds[index],
          reservationId: reservation?.reservation_id ?? undefined }, actorId, tx));
      }
      return { success: true, orderId: id, snapshotId: Number(snapshot.id), idempotent: true, issues: replayed, returnedOffcuts: [] };
    }
    const reservations = await Promise.all(requests.map((request) => cutPlanPreparationReservation(order, snapshot, request, tx)));
    if (Number(order.production_gate_version) === 1 && reservations.some((reservation, index) => (
      !reservation || reservation.status !== 'active' || Number(reservation.required_quantity) !== requests[index].units
        || Number(reservation.reserved_quantity) < requests[index].units || Number(reservation.cut_snapshot_id) !== Number(snapshot.id)
        || Number(reservation.preparation_cut_snapshot_id) !== Number(snapshot.id)
        || Number(reservation.design_file_id) !== Number(reservation.approved_design_file_id)
    ))) throw new HttpError(409, 'The offcut reservation no longer matches the approved drawing and cut-plan version.', { apiCode: 'OFFCUT_RESERVATION_STALE' });
    const live = await Promise.all(requests.map((request) => validateCutPlanOffcutSnapshotNeon(request, order, tx)));
    const issues = [];
    for (let index = 0; index < requests.length; index += 1) {
      const request = requests[index];
      issues.push(await issueMaterialNeon({ workshopOrderId: id, sourceWarehouse: 'secondary', offcutId: request.offcutId,
        quantity: request.units, notes: `Approved cut snapshot ${snapshot.id} offcut issue.`, operationId: operationIds[index],
        reservationId: reservations[index]?.reservation_id ?? undefined }, actorId, tx));
    }
    return { success: true, orderId: id, snapshotId: Number(snapshot.id), idempotent: existingCount === requests.length,
      issues, returnedOffcuts: [] };
  });
}

export async function confirmWorkshopCutPlanReturnsNeon(orderId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id=positiveId(orderId,'orderId'); const body=requireObject(input); allowOnlyKeys(body,['returns']);
  if(!Array.isArray(body.returns)) throw new HttpError(400,'returns must be an array.');
  const actual=body.returns.map((value,index)=>{
    const row=requireObject(value,`returns[${index}]`); allowOnlyKeys(row,['offcutId','remnants']);
    if(!Array.isArray(row.remnants)) throw new HttpError(400,`returns[${index}].remnants must be an array.`);
    return {offcutId:positiveId(row.offcutId,`returns[${index}].offcutId`),remnants:row.remnants.map((raw,j)=>{
      const remnant=requireObject(raw,`returns[${index}].remnants[${j}]`); allowOnlyKeys(remnant,['widthMm','heightMm']);
      const widthMm=Number(remnant.widthMm),heightMm=Number(remnant.heightMm);
      if(!Number.isSafeInteger(widthMm)||widthMm<1||!Number.isSafeInteger(heightMm)||heightMm<1) throw new HttpError(400,`returns[${index}].remnants[${j}] dimensions must be positive integer millimeters.`);
      return {widthMm,heightMm};
    })};
  }).sort((a,b)=>a.offcutId-b.offcutId);
  if(new Set(actual.map((item)=>item.offcutId)).size!==actual.length) throw new HttpError(400,'Each source offcut can appear once in returns.');
  return withTransaction(executor,async(tx)=>{
    await tx.queryOne('SELECT pg_advisory_xact_lock(hashtext($1)) AS locked', [`madar:workshop-cut-return:${id}`]);
    const {order,snapshot}=await approvedSnapshotForOrderNeon(id,tx);
    if(order.inventory_mode==='catalog_only') throw new HttpError(409,'Catalog-only workshop orders cannot consume or return stock.',{apiCode:'CATALOG_ONLY_ORDER_NO_STOCK_MOVEMENTS'});
    if(order.status!=='in_production') throw new HttpError(409,'Workshop production must be active before recording actual cut remnants.');
    if(Number(snapshot.stale)===1) throw new HttpError(409,'The approved cut plan is stale; refresh it before recording remnants.');
    const requests=cutPlanOffcutRequests(snapshot);
    if(!requests.length||actual.length!==requests.length||requests.some((item,i)=>item.offcutId!==actual[i].offcutId)) throw new HttpError(409,'Actual remnant rows must identify every offcut in the approved issue plan.',{apiCode:'CUT_PLAN_RETURN_IDENTITY_MISMATCH'});
    const prep=await tx.queryOne('SELECT approved_design_file_id FROM workshop_production_preparations WHERE order_id=$1',[id]);
    const results=[];
    for(let i=0;i<requests.length;i+=1){
      const request=requests[i], measured=actual[i];
      const issueId=cutPlanIssueUuid(`workshop-order:${id}:cut-snapshot:${snapshot.id}:offcut:${request.offcutId}`);
      if(!await cutPlanIssueAlreadyRecorded(issueId,tx)) throw new HttpError(409,'Issue every reserved offcut before recording its actual remnants.',{apiCode:'CUT_PLAN_OFFCUT_ISSUE_REQUIRED'});
      const operationId=cutPlanIssueUuid(`workshop-order:${id}:cut-snapshot:${snapshot.id}:actual-return:${request.offcutId}`);
      const payloadSha256=createHash('sha256').update(JSON.stringify(measured)).digest('hex');
      const previous=await tx.queryOne('SELECT payload_sha256,response_json FROM workshop_cut_return_operations WHERE order_id=$1 AND cut_snapshot_id=$2 AND source_offcut_id=$3 FOR UPDATE',[id,Number(snapshot.id),request.offcutId]);
      if(previous){if(previous.payload_sha256!==payloadSha256) throw new HttpError(409,'Actual remnants were already recorded with different dimensions.',{apiCode:'CUT_PLAN_RETURN_ALREADY_RECORDED'});results.push({...JSON.parse(previous.response_json),idempotent:true});continue;}
      if(request.materialKind!=='sheet'&&measured.remnants.length) throw new HttpError(409,'This profile remainder has no approved reusable-remnant threshold; record no return until reviewed.');
      const sourceArea=Number(request.widthMm)*Number(request.lengthMm);
      const approvedArea=request.returns.reduce((sum,r)=>sum+Number(r.widthMm)*Number(r.heightMm),0);
      let actualArea=0;
      for(const remnant of measured.remnants){if(remnant.widthMm>request.widthMm||remnant.heightMm>request.lengthMm) throw new HttpError(409,`Actual remainder from ${request.tagCode} exceeds the reserved source dimensions.`);actualArea+=remnant.widthMm*remnant.heightMm;}
      if(actualArea>approvedArea||!Number.isSafeInteger(sourceArea)||sourceArea<1) throw new HttpError(409,`Actual reusable area from ${request.tagCode} exceeds the approved cut plan.`,{apiCode:'CUT_PLAN_RETURN_EXCEEDS_APPROVED_PLAN'});
      await tx.queryOne('SELECT id FROM secondary_warehouse_offcuts WHERE id=$1 FOR UPDATE',[request.offcutId]);
      const live=await tx.queryOne(`SELECT offcut.*,material.code AS material_code,material.thickness_microns AS material_thickness_microns,
        material.color AS material_color,material.finish AS material_finish FROM secondary_warehouse_offcuts offcut
        LEFT JOIN materials material ON material.id=offcut.material_id WHERE offcut.id=$1`,[request.offcutId]);
      if(!live||live.material_code!==request.code||live.material_kind!==request.materialKind||live.valuation_status!=='documented'
        ||Number(live.width_mm??0)!==Number(request.widthMm??0)||Number(live.length_mm??0)!==Number(request.lengthMm??0)
        ||Number(live.unit_cost_cents??0)!==request.unitValueCents) throw new HttpError(409,`Source ${request.tagCode} changed before actual remnants were confirmed.`,{apiCode:'CUT_PLAN_OFFCUT_STALE'});
      const measuredRemnants=measured.remnants.map((r,index)=>({line:index+1,widthMm:r.widthMm,lengthMm:r.heightMm,materialKind:'sheet',parentOffcutId:request.offcutId,
        sourceDesignFileId:prep?.approved_design_file_id??null,sourceCutSnapshotId:Number(snapshot.id),valuationStatus:'review_required'}));
      const response={orderId:id,snapshotId:Number(snapshot.id),sourceOffcutId:request.offcutId,tagCode:request.tagCode,measuredRemnants,actual:measured,
        pendingWarehouseReturn:measuredRemnants.length>0,valuationStatus:measuredRemnants.length?'review_required':'not_applicable',idempotent:false};
      await tx.execute(`INSERT INTO workshop_cut_return_operations(operation_id,order_id,cut_snapshot_id,source_offcut_id,payload_sha256,response_json)
        VALUES($1,$2,$3,$4,$5,$6)`,[operationId,id,Number(snapshot.id),request.offcutId,payloadSha256,JSON.stringify(response)]);
      results.push(response);
    }
    return {success:true,orderId:id,snapshotId:Number(snapshot.id),idempotent:results.every((result)=>result.idempotent),results};
  });
}

export async function markWorkshopOrderReadyNeon(orderId, input = {}, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input ?? {});
  allowOnlyKeys(body, ['offcuts']);
  const offcuts = body.offcuts ?? [];
  if (!Array.isArray(offcuts) || offcuts.length > 100) throw new HttpError(400, 'offcuts must be an array containing at most 100 items.');
  const normalizedOffcuts = offcuts.map((value, index) => {
    const offcut = requireObject(value, `offcuts[${index}]`);
    allowOnlyKeys(offcut, ['name', 'dimensions', 'quantity', 'unit', 'materialId']);
    if (typeof offcut.quantity !== 'number' || !Number.isFinite(offcut.quantity) || offcut.quantity <= 0) {
      throw new HttpError(400, `offcuts[${index}].quantity must be a positive number.`);
    }
    return {
      name: requireText(offcut.name, `offcuts[${index}].name`, { maxLength: 200 }),
      dimensions: requireText(offcut.dimensions, `offcuts[${index}].dimensions`, { maxLength: 200 }),
      quantity: offcut.quantity,
      unit: requireText(offcut.unit, `offcuts[${index}].unit`, { maxLength: 50 }),
      materialId: offcut.materialId == null ? null : positiveId(offcut.materialId, `offcuts[${index}].materialId`),
    };
  });
  await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT id, status, production_gate_version, production_started_at FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (order.status !== 'in_production') throw new HttpError(409, 'Only in-production workshop orders can be marked ready.');
    if (Number(order.production_gate_version) === 1 && !order.production_started_at) {
      throw new HttpError(409, 'Workshop order is waiting for production readiness.');
    }
    if (Number(order.production_gate_version) === 1) {
      const inspection = await tx.queryOne('SELECT decision FROM workshop_quality_inspections WHERE order_id = $1 ORDER BY id DESC LIMIT 1', [id]);
      if (inspection?.decision !== 'approved') {
        throw new HttpError(409, 'The latest quality inspection must be approved before the order can move to ready.', {
          apiCode: 'QUALITY_INSPECTION_NOT_APPROVED',
        });
      }
    }
    for (const offcut of normalizedOffcuts) {
      if (offcut.materialId !== null) {
        const material = await tx.queryOne('SELECT 1 FROM materials WHERE id = $1 AND active = 1 AND deleted_at IS NULL', [offcut.materialId]);
        if (!material) throw new HttpError(400, 'offcut materialId must reference an active material.');
      }
    }
    await tx.execute("UPDATE workshop_orders SET status = 'ready', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id]);
    const offcutIds = [];
    for (const offcut of normalizedOffcuts) {
      const inserted = await tx.queryOne(
        `INSERT INTO secondary_warehouse_offcuts
          (material_id, name, dimensions, quantity, unit, origin_workshop_order_id, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'available') RETURNING id`,
        [offcut.materialId, offcut.name, offcut.dimensions, offcut.quantity, offcut.unit, id],
      );
      offcutIds.push(Number(inserted.id));
    }
    await recordAuditAsync({ tx, actorId, action: 'ready', entityType: 'workshop_order', entityId: id,
      oldValues: { status: order.status }, newValues: { status: 'ready', offcut_ids: offcutIds } });
  });
  return getWorkshopOrderNeon(id, executor);
}

export async function deliverWorkshopOrderNeon(orderId, input = {}, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input ?? {});
  allowOnlyKeys(body, ['archiveMonth']);
  const archiveMonth = body.archiveMonth == null || body.archiveMonth === ''
    ? null
    : String(body.archiveMonth).trim();
  if (archiveMonth !== null && !ARCHIVE_MONTH_PATTERN.test(archiveMonth)) {
    throw new HttpError(400, 'archiveMonth must use YYYY-MM with a valid month.');
  }

  const invoice = await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne(
      'SELECT id, status, delivered_at, archive_month, sales_invoice_id FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
      [id],
    );
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (order.status !== 'ready') throw new HttpError(409, 'Only ready workshop orders can be delivered and archived.');
    const issued = await createSalesInvoiceForWorkshopOrderNeon(id, actorId, tx);
    await tx.execute(
      `UPDATE workshop_orders
       SET status = 'delivered_archived', sales_invoice_id = $1,
           delivered_at = CURRENT_TIMESTAMP, archive_month = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [issued.invoice.id, archiveMonth, id],
    );
    await recordAuditAsync({ tx, actorId, action: 'delivered_archive', entityType: 'workshop_order', entityId: id,
      oldValues: { status: order.status, delivered_at: toIsoString(order.delivered_at),
        archive_month: order.archive_month, sales_invoice_id: order.sales_invoice_id === null ? null : Number(order.sales_invoice_id) },
      newValues: { status: 'delivered_archived', archive_month: archiveMonth,
        sales_invoice_id: issued.invoice.id, invoice_code: issued.invoice.code } });
    return issued.invoice;
  });
  return { order: await getWorkshopOrderNeon(id, executor), invoice };
}

export async function uploadWorkshopDesignFileNeon(orderId, file, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  if (!file?.buffer?.length) throw new HttpError(400, 'A design file is required.');
  const order = await executor.queryOne(
    `SELECT o.id, o.order_code, c.code AS client_code
     FROM workshop_orders o JOIN clients c ON c.id = o.client_id
     WHERE o.id = $1 AND o.deleted_at IS NULL`,
    [id],
  );
  if (!order) throw new HttpError(404, 'Workshop order was not found.');

  const extension = extname(file.originalname || '').toLowerCase() || '.bin';
  const storedPath = `Clients/${order.client_code}/Workshop/${order.order_code}/designs/${randomUUID()}${extension}`;
  if (isGDriveConfigured()) {
    await uploadToGDrive(storedPath, file.buffer, file.mimetype || 'application/octet-stream');
  }
  try {
    const inserted = await withTransaction(executor, async (tx) => {
      const row = await tx.queryOne(
        `INSERT INTO workshop_design_files (order_id, original_name, stored_path, extension, byte_size, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [id, file.originalname || 'design', storedPath, extension, file.size ?? file.buffer.length, actorId],
      );
      await recordAuditAsync({ tx, actorId, action: 'upload_design', entityType: 'workshop_design_file', entityId: Number(row.id), newValues: { order_id: id, stored_path: storedPath } });
      return row;
    });
    return {
      ...inserted,
      id: Number(inserted.id),
      order_id: Number(inserted.order_id),
      byte_size: Number(inserted.byte_size ?? 0),
      created_at: toIsoString(inserted.created_at),
      download_url: `/api/workshop/designs/${inserted.id}/download`,
    };
  } catch (error) {
    if (isGDriveConfigured()) await deleteFromGDrive(storedPath).catch(() => {});
    throw error;
  }
}

export async function downloadWorkshopDesignFileNeon(fileId, executor = pgExecutor,
  storage = { configured: isGDriveConfigured, download: downloadFromGDrive }) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(fileId, 'fileId');
  const row = await executor.queryOne('SELECT * FROM workshop_design_files WHERE id = $1', [id]);
  if (!row) throw new HttpError(404, 'Design file was not found.');
  if (!storage.configured()) throw new HttpError(404, 'Cloud storage is not configured for design files.');
  const buffer = (await storage.download(row.stored_path)).buffer;
  return {
    buffer,
    original_name: row.original_name,
    extension: row.extension,
  };
}

export async function getWorkshopCostingRatesNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const row = await executor.queryOne('SELECT * FROM workshop_costing_rates WHERE id = 1');
  if (!row) return {
    laborCentsPerHour: 10000, machineCentsPerHour: 20000, powerCentsPerKwh: 0,
    powerIncludedInMachineRate: true, monthlyOverheadCents: 0, monthlyCapacityHours: 160,
    defaultTransportCents: null, defaultTaxRateBps: 0, updatedAt: null,
  };
  return {
    laborCentsPerHour: Number(row.labor_cents_per_hour),
    machineCentsPerHour: Number(row.machine_cents_per_hour),
    powerCentsPerKwh: Number(row.power_cents_per_kwh),
    powerIncludedInMachineRate: Number(row.power_included_in_machine_rate) === 1,
    monthlyOverheadCents: Number(row.monthly_overhead_cents),
    monthlyCapacityHours: Number(row.monthly_capacity_hours),
    defaultTransportCents: row.default_transport_cents === null ? null : Number(row.default_transport_cents),
    defaultTaxRateBps: Number(row.default_tax_rate_bps ?? 0),
    updatedAt: toIsoString(row.updated_at),
  };
}

export async function updateWorkshopCostingRatesNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['laborCentsPerHour', 'machineCentsPerHour', 'powerCentsPerKwh',
    'powerIncludedInMachineRate', 'monthlyOverheadCents', 'monthlyCapacityHours',
    'defaultTransportCents', 'defaultTaxRateBps']);
  const current = await getWorkshopCostingRatesNeon(executor);
  const labor = body.laborCentsPerHour === undefined ? current.laborCentsPerHour : nonNegativeInteger(body.laborCentsPerHour, 'laborCentsPerHour');
  const machine = body.machineCentsPerHour === undefined ? current.machineCentsPerHour : nonNegativeInteger(body.machineCentsPerHour, 'machineCentsPerHour');
  const power = body.powerCentsPerKwh === undefined ? current.powerCentsPerKwh : nonNegativeInteger(body.powerCentsPerKwh, 'powerCentsPerKwh');
  const included = body.powerIncludedInMachineRate === undefined ? current.powerIncludedInMachineRate : Boolean(body.powerIncludedInMachineRate);
  const overhead = body.monthlyOverheadCents === undefined ? current.monthlyOverheadCents : nonNegativeInteger(body.monthlyOverheadCents, 'monthlyOverheadCents');
  const capacity = body.monthlyCapacityHours === undefined ? current.monthlyCapacityHours : Number(body.monthlyCapacityHours);
  if (!Number.isFinite(capacity) || capacity < 0) throw new HttpError(400, 'monthlyCapacityHours must be a non-negative number.');
  const transport = body.defaultTransportCents === undefined ? current.defaultTransportCents
    : body.defaultTransportCents === null || body.defaultTransportCents === '' ? null : nonNegativeInteger(body.defaultTransportCents, 'defaultTransportCents');
  const tax = body.defaultTaxRateBps === undefined ? current.defaultTaxRateBps : nonNegativeInteger(body.defaultTaxRateBps, 'defaultTaxRateBps');
  if (tax > 10000) throw new HttpError(400, 'defaultTaxRateBps must not exceed 10000.');
  const updated = await withTransaction(executor, async (tx) => {
    await tx.execute(`
      INSERT INTO workshop_costing_rates
        (id, labor_cents_per_hour, machine_cents_per_hour, power_cents_per_kwh,
         power_included_in_machine_rate, monthly_overhead_cents, monthly_capacity_hours,
         default_transport_cents, default_tax_rate_bps, updated_by, updated_at)
      VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP)
      ON CONFLICT (id) DO UPDATE SET labor_cents_per_hour = EXCLUDED.labor_cents_per_hour,
        machine_cents_per_hour = EXCLUDED.machine_cents_per_hour, power_cents_per_kwh = EXCLUDED.power_cents_per_kwh,
        power_included_in_machine_rate = EXCLUDED.power_included_in_machine_rate, monthly_overhead_cents = EXCLUDED.monthly_overhead_cents,
        monthly_capacity_hours = EXCLUDED.monthly_capacity_hours, default_transport_cents = EXCLUDED.default_transport_cents,
        default_tax_rate_bps = EXCLUDED.default_tax_rate_bps, updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP
    `, [labor, machine, power, included ? 1 : 0, overhead, capacity, transport, tax, actorId]);
    await recordAuditAsync({ tx, actorId, action: 'update_workshop_costing_rates', entityType: 'workshop_costing_rates', entityId: 1,
      oldValues: current, newValues: { laborCentsPerHour: labor, machineCentsPerHour: machine, powerCentsPerKwh: power,
        powerIncludedInMachineRate: included, monthlyOverheadCents: overhead, monthlyCapacityHours: capacity,
        defaultTransportCents: transport, defaultTaxRateBps: tax } });
    return getWorkshopCostingRatesNeon(tx);
  });
  return updated;
}

function normalizeTemplateRow(row) {
  if (!row) return null;
  return rowToTemplate({ ...row, version_number: Number(row.version_number), active: Number(row.active), created_by: row.created_by === null ? null : Number(row.created_by) });
}

async function saveWorkshopTemplateVersionNeon({ code, label, payload, version, actorId, action, templateKind }, executor) {
  await executor.execute('UPDATE workshop_job_templates SET active = 0 WHERE template_code = $1', [code]);
  const row = await executor.queryOne(`
    INSERT INTO workshop_job_templates
      (template_code, version_number, label, payload_json, template_kind, active, created_by, updated_by)
    VALUES ($1, $2, $3, $4, $5, 1, $6, $6) RETURNING *
  `, [code, version, label, JSON.stringify(payload), templateKind, actorId]);
  await recordAuditAsync({ tx: executor, actorId, action,
    entityType: templateKind === 'product_recipe' ? 'workshop_recipe' : 'workshop_job_template', entityId: Number(row.id),
    newValues: { code, version, label, payload, templateKind } });
  return normalizeTemplateRow(row);
}

async function createWorkshopTemplateNeon(input, actorId, kind, executor) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['label', 'payload']);
  const label = requireText(body.label, 'label', { maxLength: 120 });
  const payload = kind === 'product_recipe' ? cleanRecipePayload(body.payload) : normalizePayload(body.payload);
  const code = `${kind === 'product_recipe' ? 'RCP' : 'JOB'}-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
  return withTransaction(executor, (tx) => saveWorkshopTemplateVersionNeon({ code, label, payload, version: 1, actorId, action: 'create', templateKind: kind }, tx));
}

export async function listWorkshopJobTemplatesNeon({ includeInactive = false } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(`SELECT template_code, version_number, label, payload_json, active, created_by, created_at, updated_at
    FROM workshop_job_templates WHERE template_kind = 'cut_template' ${includeInactive ? '' : 'AND active = 1'}
    ORDER BY lower(label), template_code, version_number DESC`);
  const latest = new Map();
  for (const row of rows) if (!latest.has(row.template_code)) latest.set(row.template_code, normalizeTemplateRow(row));
  return [...latest.values()].filter((row) => includeInactive || row.active);
}

export async function createWorkshopJobTemplateNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return createWorkshopTemplateNeon(input, actorId, 'cut_template', executor);
}

async function duplicateWorkshopTemplateNeon(codeValue, input, actorId, kind, executor) {
  const code = requireText(codeValue, kind === 'product_recipe' ? 'recipe code' : 'template code', { maxLength: 64 });
  const body = requireObject(input);
  allowOnlyKeys(body, ['label']);
  const source = await executor.queryOne(`SELECT * FROM workshop_job_templates WHERE template_code = $1 AND template_kind = $2 ORDER BY version_number DESC LIMIT 1`, [code, kind]);
  if (!source) throw new HttpError(404, kind === 'product_recipe' ? 'Workshop recipe was not found.' : 'Workshop job template was not found.');
  const label = requireText(body.label, 'label', { maxLength: 120 });
  const payload = kind === 'product_recipe' ? cleanRecipePayload(JSON.parse(source.payload_json)) : normalizePayload(JSON.parse(source.payload_json));
  const duplicateCode = `${kind === 'product_recipe' ? 'RCP' : 'JOB'}-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
  return withTransaction(executor, (tx) => saveWorkshopTemplateVersionNeon({ code: duplicateCode, label, payload, version: 1,
    actorId, action: 'duplicate', templateKind: kind }, tx));
}

export async function duplicateWorkshopJobTemplateNeon(code, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return duplicateWorkshopTemplateNeon(code, input, actorId, 'cut_template', executor);
}

async function createWorkshopTemplateVersionNeon(codeValue, input, actorId, kind, executor) {
  const code = requireText(codeValue, kind === 'product_recipe' ? 'recipe code' : 'template code', { maxLength: 64 });
  const body = requireObject(input);
  allowOnlyKeys(body, ['label', 'payload']);
  const current = await executor.queryOne(`SELECT * FROM workshop_job_templates WHERE template_code = $1 AND template_kind = $2 ORDER BY version_number DESC LIMIT 1`, [code, kind]);
  if (!current) throw new HttpError(404, kind === 'product_recipe' ? 'Workshop recipe was not found.' : 'Workshop job template was not found.');
  if (Number(current.active) !== 1) throw new HttpError(409, kind === 'product_recipe'
    ? 'An inactive recipe cannot be versioned.'
    : 'An inactive template cannot be versioned. Duplicate it to create a new active template.');
  const label = requireText(body.label ?? current.label, 'label', { maxLength: 120 });
  const parsed = JSON.parse(current.payload_json);
  const payload = kind === 'product_recipe' ? cleanRecipePayload(body.payload ?? parsed) : normalizePayload(body.payload ?? parsed);
  return withTransaction(executor, (tx) => saveWorkshopTemplateVersionNeon({ code, label, payload,
    version: Number(current.version_number) + 1, actorId, action: 'create_version', templateKind: kind,
  }, tx));
}

export async function createWorkshopJobTemplateVersionNeon(code, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return createWorkshopTemplateVersionNeon(code, input, actorId, 'cut_template', executor);
}

async function deactivateWorkshopTemplateNeon(codeValue, actorId, kind, executor) {
  const code = requireText(codeValue, kind === 'product_recipe' ? 'recipe code' : 'template code', { maxLength: 64 });
  return withTransaction(executor, async (tx) => {
    const rows = await tx.query('SELECT * FROM workshop_job_templates WHERE template_code = $1 AND template_kind = $2 AND active = 1 ORDER BY version_number DESC', [code, kind]);
    if (!rows.length) throw new HttpError(404, kind === 'product_recipe' ? 'Active workshop recipe was not found.' : 'Active workshop job template was not found.');
    await tx.execute('UPDATE workshop_job_templates SET active = 0, updated_by = $1, updated_at = CURRENT_TIMESTAMP WHERE template_code = $2 AND template_kind = $3', [actorId, code, kind]);
    await recordAuditAsync({ tx, actorId, action: 'deactivate', entityType: kind === 'product_recipe' ? 'workshop_recipe' : 'workshop_job_template', entityId: Number(rows[0].id),
      oldValues: { code, activeVersions: rows.map((row) => Number(row.version_number)) }, newValues: { code, active: false } });
    return normalizeTemplateRow(await tx.queryOne('SELECT * FROM workshop_job_templates WHERE template_code = $1 AND template_kind = $2 ORDER BY version_number DESC LIMIT 1', [code, kind]));
  });
}

export async function deactivateWorkshopJobTemplateNeon(code, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return deactivateWorkshopTemplateNeon(code, actorId, 'cut_template', executor);
}

export async function listWorkshopRecipesNeon({ includeInactive = false } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(`SELECT template_code, version_number, label, payload_json, active, created_by, created_at, updated_at
    FROM workshop_job_templates WHERE template_kind = 'product_recipe' ${includeInactive ? '' : 'AND active = 1'}
    ORDER BY lower(label), template_code, version_number DESC`);
  const latest = new Map();
  for (const row of rows) if (!latest.has(row.template_code)) latest.set(row.template_code, normalizeTemplateRow(row));
  return [...latest.values()].filter((row) => includeInactive || row.active);
}

export async function createWorkshopRecipeNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return createWorkshopTemplateNeon(input, actorId, 'product_recipe', executor);
}

export async function createWorkshopRecipeVersionNeon(code, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return createWorkshopTemplateVersionNeon(code, input, actorId, 'product_recipe', executor);
}

export async function duplicateWorkshopRecipeNeon(code, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return duplicateWorkshopTemplateNeon(code, input, actorId, 'product_recipe', executor);
}

export async function deactivateWorkshopRecipeNeon(code, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return deactivateWorkshopTemplateNeon(code, actorId, 'product_recipe', executor);
}

export async function listWorkshopQuotationsNeon(filters = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const params = [];
  const where = ['q.deleted_at IS NULL'];
  if (filters.clientId) {
    params.push(positiveId(filters.clientId, 'clientId'));
    where.push(`q.client_id = $${params.length}`);
  }
  const status = filters.status;
  if (QUOTATION_STATUSES.includes(status)) {
    params.push(status);
    where.push(`q.status = $${params.length}`);
  }
  const rows = await executor.query(
    `SELECT q.*, c.code AS client_code, c.name AS client_name
     FROM product_quotations q
     LEFT JOIN clients c ON c.id = q.client_id
     WHERE ${where.join(' AND ')}
     ORDER BY q.id DESC`,
    params,
  );
  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    client_id: r.client_id === null ? null : Number(r.client_id),
    quoted_price_cents: Number(r.quoted_price_cents ?? 0),
    specifications: JSON.parse(r.specifications_json || '{}'),
    created_at: toIsoString(r.created_at),
    updated_at: toIsoString(r.updated_at),
  }));
}

async function readPieceDataNeon(input, executor) {
  const calculator = requireObject(input, 'calculator');
  let recipe;
  if (calculator.recipeCode) {
    const code = requireText(calculator.recipeCode, 'recipe code', { maxLength: 64 });
    const version = calculator.recipeVersion ? positiveId(calculator.recipeVersion, 'recipe version') : null;
    recipe = normalizeTemplateRow(await executor.queryOne(`SELECT * FROM workshop_job_templates
      WHERE template_code = $1 AND template_kind = 'product_recipe' AND ($2::bigint IS NULL OR version_number = $2)
      ORDER BY version_number DESC LIMIT 1`, [code, version]));
    if (!recipe) throw new HttpError(404, 'Workshop recipe was not found.');
  }
  const codes = new Set();
  for (const key of ['cutComponents', 'consumables']) {
    const lines = calculator[key] ?? recipe?.payload?.[key];
    if (!Array.isArray(lines)) continue;
    for (const line of lines) {
      const code = String(line?.materialCode ?? '').trim();
      if (code) codes.add(code);
    }
  }
  const [materials, ratesOverride] = await Promise.all([
    codes.size ? executor.query(`SELECT * FROM materials WHERE code = ANY($1::text[]) AND active = 1 AND deleted_at IS NULL`, [[...codes]]) : [],
    getWorkshopCostingRatesNeon(executor),
  ]);
  const referencesByMaterial = new Map(await Promise.all(materials.map(async (material) => {
    const refs = material.catalog_id
      ? await executor.query(`SELECT grade_label, list_key, effective_date, price_cents, price_unit
        FROM material_catalog_reference_prices WHERE catalog_id = $1 ORDER BY effective_date DESC, id DESC`, [material.catalog_id])
      : await executor.query(`SELECT list_key, effective_date, grade_1_price_cents, grade_2_price_cents, grade_3_price_cents, price_unit
        FROM material_reference_prices WHERE material_id = $1 ORDER BY effective_date DESC, id DESC`, [material.id]);
    return [Number(material.id), refs];
  })));
  return { recipe, ratesOverride, referencesByMaterial, materialsByCode: new Map(materials.map((material) => [
    material.code, { ...material, thickness_microns: material.thickness_microns == null ? null : Number(material.thickness_microns) },
  ])) };
}

export async function estimateWorkshopQuotationNeon(input, executor = pgExecutor, {
  requireCostReady = false, preparedCutPlan,
} = {}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const { productType, specifications = {}, targetMargin, pricingMode, manualNetSalePriceCents, salesTaxRateBps } = requireObject(input);
  const cutPlan = input.cutPlan ?? specifications?.cutPlan;
  const pieceData = productType === 'piece_calculator' ? await readPieceDataNeon(input.calculator ?? specifications, executor) : undefined;
  let materialsById;
  const hydratedCutPlan = preparedCutPlan ?? (input.cutPlan?.comparison
    ? await readCutPlanInputsNeon(input.cutPlan, input.clientId, executor) : undefined);
  if (productType === 'dimension_pricing' && !hydratedCutPlan) {
    const materials = Array.isArray(specifications?.materials) ? specifications.materials : [];
    const ids = [...new Set([...materials.map((item) => Number(item?.materialId ?? item?.id)), Number(cutPlan?.materialId)])]
      .filter((id) => Number.isSafeInteger(id) && id > 0);
    const rows = ids.length ? await executor.query(`SELECT id, code, name, unit, unit_cost_cents, width_mm,
      height_mm FROM materials WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL`, [ids]) : [];
    materialsById = new Map(rows.map((row) => [Number(row.id), row]));
  }
  return calculateSignageJobEstimate(productType, specifications, targetMargin, {
    pricingMode, manualNetSalePriceCents, salesTaxRateBps, cutPlan: input.cutPlan, hydratedCutPlan, materialsById, requireCostReady,
    pieceData, calculator: input.calculator, clientId: input.clientId,
  });
}

export async function createWorkshopQuotationNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['clientId', 'title', 'productType', 'specifications', 'targetMargin', 'pricingMode',
    'manualNetSalePriceCents', 'salesTaxRateBps', 'cutPlan', 'calculator', 'cutPlanOverrideReason', 'preparationDurationSeconds']);
  const clientId = positiveId(body.clientId, 'clientId');
  const title = requireText(body.title, 'title', { maxLength: 300 });
  const productType = body.productType ?? 'channel_letters';
  const specs = body.specifications ? requireObject(body.specifications, 'specifications') : {};
  const targetMargin = body.targetMargin !== undefined ? Number(body.targetMargin) : 0.25;
  const pricingMode = body.pricingMode ?? (body.manualNetSalePriceCents !== undefined ? 'manual' : 'margin');
  const preparationDurationSeconds = body.preparationDurationSeconds === undefined
    ? null : nonNegativeInteger(body.preparationDurationSeconds, 'preparationDurationSeconds');
  const overrideReason = optionalText(body.cutPlanOverrideReason, 'cutPlanOverrideReason', { maxLength: 1000 });
  const preparedCutPlan = body.cutPlan === undefined ? undefined : await readCutPlanInputsNeon(body.cutPlan, clientId, executor);
  const estimate = await estimateWorkshopQuotationNeon({
    ...body, productType, specifications: specs, targetMargin, pricingMode,
  }, executor, { requireCostReady: true, preparedCutPlan: preparedCutPlan?.comparison ? preparedCutPlan : undefined });
  const hasManualPrice = pricingMode === 'manual' && body.manualNetSalePriceCents !== undefined
    && body.manualNetSalePriceCents !== null && body.manualNetSalePriceCents !== '';
  const netSalePriceCents = hasManualPrice
    ? nonNegativeInteger(body.manualNetSalePriceCents, 'manualNetSalePriceCents') : estimate.netSalePriceCents;
  const taxRateBps = body.salesTaxRateBps === undefined ? estimate.salesTaxRateBps : Number(body.salesTaxRateBps);
  if (!Number.isSafeInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10000) {
    throw new HttpError(400, 'salesTaxRateBps must be an integer between 0 and 10000.');
  }
  const salesTaxCents = Math.floor((netSalePriceCents * taxRateBps + 5000) / 10000);
  const grossTotalCents = netSalePriceCents + salesTaxCents;
  const actualProfitCents = netSalePriceCents - estimate.totalCostCents;
  const actualMargin = netSalePriceCents > 0 ? actualProfitCents / netSalePriceCents : 0;
  const status = actualMargin < 0.20 ? 'pending_approval' : 'draft';
  const databaseProductType = ['dimension_pricing', 'piece_calculator'].includes(productType) ? 'custom_signage' : productType;
  const normalizedTargetMargin = Math.min(0.99, Math.max(0, Number.isFinite(targetMargin) ? targetMargin : 0));
  const frozenSpecs = {
    ...specs,
    __estimateSnapshot: {
      productType, inventoryMode: productType === 'piece_calculator' ? 'catalog_only' : 'tracked',
      productCount: estimate.productCount ?? 1, recipe: estimate.recipe ?? null, pricingMode: estimate.pricingMode,
      targetMargin: estimate.targetMargin, materialCostCents: estimate.materialCostCents,
      referenceMaterialCostCents: estimate.referenceMaterialCostCents ?? estimate.materialCostCents,
      consumablesCostCents: estimate.consumablesCostCents ?? 0, finishingCostCents: estimate.finishingCostCents,
      machineCostCents: estimate.machineCostCents, powerCostCents: estimate.powerCostCents ?? 0,
      laborCostCents: estimate.laborCostCents, laborHours: estimate.laborHours ?? 0,
      outsourcedCostCents: estimate.outsourcedCostCents, transportCostCents: estimate.transportCostCents,
      installCostCents: estimate.installCostCents, overheadCostCents: estimate.overheadCostCents,
      referenceTotalCostCents: estimate.referenceTotalCostCents ?? estimate.totalCostCents,
      actualTotalCostCents: estimate.actualTotalCostCents ?? estimate.totalCostCents,
      totalCostCents: estimate.totalCostCents, offcutSavingsCents: estimate.offcutSavingsCents ?? 0,
      netSalePriceCents, salesTaxRateBps: taxRateBps, salesTaxCents, grossTotalCents,
      expectedProfitCents: actualProfitCents, perProduct: estimate.perProduct ?? null,
      lineSources: estimate.lineSources ?? null, ratesSnapshot: estimate.ratesSnapshot ?? null,
      breakdown: estimate.breakdown,
    },
  };
  return withTransaction(executor, async (tx) => {
    if (!await tx.queryOne('SELECT id FROM clients WHERE id=$1 AND deleted_at IS NULL', [clientId])) {
      throw new HttpError(404, 'Active client was not found.');
    }
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtext('madar:quotation-code')) AS locked");
    const rows = await tx.query("SELECT quotation_code FROM product_quotations WHERE quotation_code LIKE 'QUO-%'");
    const largest = rows.reduce((max, row) => {
      const match = /^QUO-(\d+)$/.exec(row.quotation_code);
      return match ? Math.max(max, Number(match[1])) : max;
    }, 1000);
    const quotationCode = `QUO-${String(largest + 1).padStart(4, '0')}`;
    const dbTargetMargin = normalizedTargetMargin;
    const row = await tx.queryOne(`INSERT INTO product_quotations
      (quotation_code,client_id,title,product_type,specifications_json,target_margin,estimated_cost_cents,
       net_sale_price_cents,tax_cents,sales_tax_rate_bps,gross_total_cents,status,created_by,estimate_started_at,inventory_mode)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
        CASE WHEN $14::bigint IS NULL THEN NULL ELSE CURRENT_TIMESTAMP - ($14 * INTERVAL '1 second') END,$15)
      RETURNING id`, [quotationCode, clientId, title, databaseProductType, JSON.stringify(frozenSpecs), dbTargetMargin,
      estimate.totalCostCents, netSalePriceCents, salesTaxCents, taxRateBps, grossTotalCents, status, actorId,
      preparationDurationSeconds, productType === 'piece_calculator' ? 'catalog_only' : 'tracked']);
    if (estimate.recipe?.code) {
      await tx.execute('UPDATE product_quotations SET recipe_code=$1, recipe_version=$2 WHERE id=$3',
        [estimate.recipe.code, estimate.recipe.version, row.id]);
    }
    const cutPlan = preparedCutPlan ?? estimate.cutPlan;
    if (cutPlan) {
      await saveCutSnapshotNeon({ quotationId: Number(row.id), kind: 'estimate', inputs: cutPlan,
        clientId, actorId, overrideReason, previousInputs: preparedCutPlan }, tx);
    }
    await recordAuditAsync({ tx, actorId, action: 'create_quotation', entityType: 'product_quotation', entityId: row.id,
      newValues: { quotation_code: quotationCode, client_id: clientId, title, product_type: databaseProductType,
        estimated_cost_cents: estimate.totalCostCents, net_sale_price_cents: netSalePriceCents,
        sales_tax_rate_bps: taxRateBps, gross_total_cents: grossTotalCents, status } });
    return getWorkshopQuotationNeon(Number(row.id), tx);
  });
}

async function issueQuotationDocumentsNeon(quote, { actorId, taxRateBps, machineType, targetDeliveryDate, technicianIds, description }, executor) {
  const existingOrder = await executor.queryOne(`SELECT id,order_code,sales_invoice_id FROM workshop_orders
    WHERE quotation_id=$1 AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`, [quote.id]);
  if (existingOrder) {
    const invoiceId = existingOrder.sales_invoice_id
      ?? (await executor.queryOne("SELECT id FROM invoices WHERE workshop_order_id=$1 AND kind='sales' AND deleted_at IS NULL", [existingOrder.id]))?.id;
    return { order: existingOrder, invoice: invoiceId ? await getInvoiceNeon(Number(invoiceId), executor) : null };
  }
  const rate = taxRateBps === undefined ? Number(quote.sales_tax_rate_bps ?? 0) : Number(taxRateBps);
  if (!Number.isSafeInteger(rate) || rate < 0 || rate > 10000) throw new HttpError(400, 'taxRateBps must be an integer between 0 and 10000.');
  const subtotal = nonNegativeInteger(quote.net_sale_price_cents, 'net_sale_price_cents');
  const tax = Math.floor((subtotal * rate + 5000) / 10000);
  const total = subtotal + tax;
  if (!Number.isSafeInteger(total)) throw new HttpError(400, 'Invoice total exceeds the safe integer range.');
  const machine = machineType ?? (quote.product_type === 'channel_letters' ? 'both' : 'cnc_router');
  if (!MACHINE_TYPES.includes(machine)) throw new HttpError(400, `machineType must be one of: ${MACHINE_TYPES.join(', ')}.`);
  const deliveryDate = targetDeliveryDate ? isoDate(targetDeliveryDate, 'targetDeliveryDate')
    : new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const techIds = Array.isArray(technicianIds) ? [...new Set(technicianIds.map((id) => positiveId(id, 'technicianIds[]')))] : [];
  for (const techId of techIds) {
    if (!await executor.queryOne('SELECT id FROM employees WHERE id=$1 AND active=1 AND deleted_at IS NULL', [techId])) {
      throw new HttpError(404, `Active workshop technician ${techId} was not found.`);
    }
  }
  await executor.queryOne("SELECT pg_advisory_xact_lock(hashtext('madar:workshop-order-code')) AS locked");
  const codes = await executor.query("SELECT order_code FROM workshop_orders WHERE order_code LIKE 'MFG-%'");
  const largest = codes.reduce((max, row) => {
    const match = /^MFG-(\d+)$/.exec(row.order_code);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 1000);
  const orderCode = `MFG-${String(largest + 1).padStart(4, '0')}`;
  const issueModeRow = await executor.queryOne("SELECT value FROM settings WHERE key='quotation_issue_documents'");
  const issueMode = issueModeRow?.value === '1';
  const order = await executor.queryOne(`INSERT INTO workshop_orders
    (order_code,client_id,quotation_id,product_name,description,machine_type,target_delivery_date,sale_price_cents,
     status,created_by,production_gate_version,production_started_at,billing_mode,inventory_mode)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'in_production',$9,$10,NULL,$11,$12) RETURNING *`,
  [orderCode, Number(quote.client_id), Number(quote.id), quote.title,
    description || `Generated from quotation ${quote.quotation_code}`, machine, deliveryDate,
    issueMode ? total : subtotal, actorId, PRODUCTION_GATE_VERSION,
    issueMode ? 'approval_issue' : 'legacy_delivery', quote.inventory_mode ?? 'tracked']);
  for (const techId of techIds) {
    await executor.execute('INSERT INTO workshop_order_technicians(order_id,employee_id) VALUES($1,$2)', [order.id, techId]);
  }
  await executor.execute(`UPDATE product_quotations SET status='converted_to_order',sales_tax_rate_bps=$1,tax_cents=$2,
    gross_total_cents=$3,approved_by=COALESCE(approved_by,$4),approved_at=COALESCE(approved_at,CURRENT_TIMESTAMP),
    updated_at=CURRENT_TIMESTAMP WHERE id=$5`, [rate, tax, total, actorId, quote.id]);
  let invoice = null;
  if (issueMode) {
    invoice = await createSalesInvoiceForQuotationOrderNeon({ workshopOrderId: Number(order.id), quotationId: Number(quote.id),
      subtotalCents: subtotal, taxCents: tax, notes: `Automated invoice for quotation ${quote.quotation_code}` }, actorId, executor);
  }
  await recordAuditAsync({ tx: executor, actorId, action: 'issue_quotation_documents', entityType: 'product_quotation', entityId: Number(quote.id),
    newValues: { order_id: Number(order.id), order_code: orderCode, invoice_id: invoice?.id ?? null,
      invoice_code: invoice?.code ?? null, subtotal_cents: subtotal, tax_cents: tax, total_cents: total,
      billing_mode: issueMode ? 'approval_issue' : 'legacy_delivery' } });
  const freshOrder = await getWorkshopOrderNeon(Number(order.id), executor);
  return { order: freshOrder, invoice };
}

export async function rejectWorkshopQuotationNeon(idValue, { reason = null } = {}, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(idValue, 'quotationId');
  const note = optionalText(reason, 'reason', { maxLength: 1000 });
  return withTransaction(executor, async (tx) => {
    const quote = await tx.queryOne('SELECT id,status FROM product_quotations WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [id]);
    if (!quote) throw new HttpError(404, 'Quotation was not found.');
    if (quote.status === 'rejected') return getWorkshopQuotationNeon(id, tx);
    if (quote.status === 'approved' || quote.status === 'converted_to_order') throw new HttpError(409, 'An approved or converted quotation cannot be rejected.');
    await tx.execute("UPDATE product_quotations SET status='rejected',updated_at=CURRENT_TIMESTAMP WHERE id=$1", [id]);
    await recordAuditAsync({ tx, actorId, action: 'reject_quotation', entityType: 'product_quotation', entityId: id,
      oldValues: { status: quote.status }, newValues: { status: 'rejected', reason: note } });
    return getWorkshopQuotationNeon(id, tx);
  });
}

export async function approveWorkshopQuotationNeon(idValue, options = {}, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(idValue, 'quotationId');
  const overrideReason = optionalText(options.overrideReason ?? options.cutPlanOverrideReason, 'overrideReason', { maxLength: 1000 });
  return withTransaction(executor, async (tx) => {
    const quote = await tx.queryOne('SELECT * FROM product_quotations WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [id]);
    if (!quote) throw new HttpError(404, 'Quotation was not found.');
    if (quote.status === 'converted_to_order') return getWorkshopQuotationNeon(id, tx);
    if (quote.status === 'rejected') throw new HttpError(409, 'Cannot approve a rejected quotation.');
    const issueMode=(await tx.queryOne("SELECT value FROM settings WHERE key='quotation_issue_documents'"))?.value==='1';
    let cutPlanVersion = null;
    if (quote.status !== 'approved' || (issueMode && options.cutPlan !== undefined)) {
      const stored = await tx.queryOne(`SELECT payload_json FROM quotation_cut_snapshots WHERE quotation_id=$1
        ORDER BY CASE kind WHEN 'estimate' THEN 0 ELSE 1 END,version_number DESC LIMIT 1`, [id]);
      const previousInputs = stored ? JSON.parse(stored.payload_json).inputs : null;
      const inputs = options.cutPlan ?? previousInputs;
      if (inputs || options.cutPlan !== undefined) {
        cutPlanVersion = await saveCutSnapshotNeon({ quotationId: id, kind: 'approval', inputs, clientId: Number(quote.client_id),
          actorId, overrideReason, previousInputs: options.cutPlan === undefined ? previousInputs : null }, tx);
      }
    }
    if (quote.status !== 'approved') {
      const payload = JSON.stringify({ quotationId:id,code:quote.quotation_code,clientId:Number(quote.client_id),title:quote.title,
        productType:quote.product_type,specifications:JSON.parse(quote.specifications_json || '{}'),targetMargin:Number(quote.target_margin),
        estimatedCostCents:Number(quote.estimated_cost_cents),netSalePriceCents:Number(quote.net_sale_price_cents),
        approvedAt:new Date().toISOString(),approvedBy:actorId,cutPlanVersion });
      const hash=createHash('sha256').update(payload).digest('hex');
      const seq=await tx.queryOne('SELECT COALESCE(MAX(version_number),0)::int+1 AS next FROM quotation_snapshots WHERE quotation_id=$1',[id]);
      await tx.execute(`INSERT INTO quotation_snapshots(quotation_id,version_number,snapshot_payload_json,snapshot_hash)
        VALUES($1,$2,$3,$4)`,[id,Number(seq.next),payload,hash]);
      await tx.execute("UPDATE product_quotations SET status='approved',approved_by=$1,approved_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$2",[actorId,id]);
      await recordAuditAsync({tx,actorId,action:'approve_quotation',entityType:'product_quotation',entityId:id,
        newValues:{status:'approved',version:Number(seq.next),snapshot_hash:hash,stale_override:Boolean(overrideReason)}});
    }
    if (!issueMode) return getWorkshopQuotationNeon(id, tx);
    const freshQuote=await tx.queryOne('SELECT * FROM product_quotations WHERE id=$1',[id]);
    const documents=await issueQuotationDocumentsNeon(freshQuote,{actorId,taxRateBps:options.taxRateBps,
      machineType:options.machineType,targetDeliveryDate:options.targetDeliveryDate,
      technicianIds:options.technicianIds,description:options.description},tx);
    return {...await getWorkshopQuotationNeon(id,tx),documents};
  });
}

export async function convertWorkshopQuotationToOrderNeon(idValue, input = {}, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body=requireObject(input); allowOnlyKeys(body,['targetDeliveryDate','technicianIds','machineType','description','quotationId','quotation_id','taxRateBps']);
  const id=positiveId(idValue ?? body.quotationId ?? body.quotation_id,'quotationId');
  return withTransaction(executor,async(tx)=>{
    const existing=await tx.queryOne('SELECT id,order_code FROM workshop_orders WHERE quotation_id=$1 AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',[id]);
    if(existing)return {success:true,orderId:Number(existing.id),id:Number(existing.id),orderCode:existing.order_code,alreadyConverted:true};
    const quote=await tx.queryOne('SELECT * FROM product_quotations WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[id]);
    if(!quote)throw new HttpError(404,'Quotation was not found.');
    if(quote.status!=='approved')throw new HttpError(409,'Only approved quotations can be converted into workshop production orders.');
    const docs=await issueQuotationDocumentsNeon(quote,{actorId,taxRateBps:body.taxRateBps,machineType:body.machineType,
      targetDeliveryDate:body.targetDeliveryDate,technicianIds:body.technicianIds,description:body.description},tx);
    return {success:true,orderId:Number(docs.order.id),id:Number(docs.order.id),orderCode:docs.order.order_code,
      quotationCode:quote.quotation_code,...(docs.invoice?{invoice:docs.invoice,documents:docs}:{} )};
  });
}

export async function getWorkshopQuotationNeon(idValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(idValue, 'quotationId');
  const row = await executor.queryOne(
    `SELECT q.*, c.code AS client_code, c.name AS client_name
     FROM product_quotations q
     LEFT JOIN clients c ON c.id = q.client_id
     WHERE q.id = $1 AND q.deleted_at IS NULL`,
    [id],
  );
  if (!row) throw new HttpError(404, 'Quotation was not found.');
  const [snapshots, cutSnapshots, order] = await Promise.all([
    executor.query(
      `SELECT id, quotation_id, version_number, snapshot_hash, created_at
       FROM quotation_snapshots WHERE quotation_id = $1 ORDER BY version_number DESC`, [id],
    ),
    executor.query(
      `SELECT id, quotation_id, version_number, kind, algorithm_version,
          input_fingerprint, price_fingerprint, stock_fingerprint, stale, stale_details_json,
          override_reason, payload_json, created_by, created_at
       FROM quotation_cut_snapshots WHERE quotation_id = $1 ORDER BY version_number DESC`, [id],
    ),
    executor.queryOne(
      `SELECT id, order_code, status, billing_mode, inventory_mode, sale_price_cents, sales_invoice_id
       FROM workshop_orders WHERE quotation_id = $1 AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`, [id],
    ),
  ]);
  let documents = null;
  if (order) {
    let invoice = order.sales_invoice_id === null ? null : await executor.queryOne(
      'SELECT * FROM invoices WHERE id = $1', [Number(order.sales_invoice_id)],
    );
    if (!invoice) invoice = await executor.queryOne(
      `SELECT * FROM invoices WHERE workshop_order_id = $1 AND kind = 'sales' AND deleted_at IS NULL LIMIT 1`, [Number(order.id)],
    );
    const salesLines = invoice
      ? await executor.query(
          `SELECT id, line_number, description, quantity, unit, unit_price_cents, line_total_cents
           FROM sales_invoice_lines WHERE invoice_id = $1 ORDER BY line_number`, [Number(invoice.id)],
        )
      : [];
    documents = { order: { ...order, id: Number(order.id), sale_price_cents: Number(order.sale_price_cents ?? 0) },
      invoice: invoice ? { ...invoice, ...await getInvoiceNeon(invoice.id, executor), salesLines } : null };
  }
  return {
    ...row,
    id: Number(row.id),
    client_id: row.client_id === null ? null : Number(row.client_id),
    quoted_price_cents: Number(row.quoted_price_cents ?? 0),
    specifications: JSON.parse(row.specifications_json || '{}'),
    created_at: toIsoString(row.created_at),
    updated_at: toIsoString(row.updated_at),
    snapshots: snapshots.map((snapshot) => ({ ...snapshot, id: Number(snapshot.id), quotation_id: Number(snapshot.quotation_id) })),
    cutSnapshots: cutSnapshots.map((snapshot) => ({
      id: Number(snapshot.id), quotationId: Number(snapshot.quotation_id), versionNumber: Number(snapshot.version_number),
      kind: snapshot.kind, algorithmVersion: snapshot.algorithm_version, inputFingerprint: snapshot.input_fingerprint,
      priceFingerprint: snapshot.price_fingerprint, stockFingerprint: snapshot.stock_fingerprint,
      stale: Number(snapshot.stale) === 1,
      staleDetails: snapshot.stale_details_json ? JSON.parse(snapshot.stale_details_json) : null,
      overrideReason: snapshot.override_reason, createdAt: toIsoString(snapshot.created_at),
      payload: JSON.parse(snapshot.payload_json),
    })),
    documents,
  };
}

export async function setWorkshopArchiveMonthNeon(orderId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['archiveMonth']);
  if (!Object.hasOwn(body, 'archiveMonth')) throw new HttpError(400, 'archiveMonth is required; use null to clear it.');
  const archiveMonth = body.archiveMonth === null ? null : String(body.archiveMonth).trim();
  if (archiveMonth !== null && !ARCHIVE_MONTH_PATTERN.test(archiveMonth)) {
    throw new HttpError(400, 'archiveMonth must use YYYY-MM with a valid year and month.');
  }
  await withTransaction(executor, async (tx) => {
    const actor = await tx.queryOne('SELECT role FROM users WHERE id = $1 AND active = 1 AND deleted_at IS NULL', [actorId]);
    if (actor?.role !== 'admin') throw new HttpError(403, 'Administrator access is required to change archive months.');
    const order = await tx.queryOne(
      'SELECT id, status, archive_month FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL', [id],
    );
    if (!order) throw new HttpError(404, 'Archived workshop order was not found.');
    if (order.status !== 'delivered_archived') throw new HttpError(409, 'Only archived orders can be assigned an archive month.');
    if (order.archive_month !== archiveMonth) {
      await tx.execute('UPDATE workshop_orders SET archive_month = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [archiveMonth, id]);
      await recordAuditAsync({ tx, actorId, action: 'set_archive_month', entityType: 'workshop_order', entityId: id,
        oldValues: { archive_month: order.archive_month }, newValues: { archive_month: archiveMonth } });
    }
  });
  return getWorkshopOrderNeon(id, executor);
}

async function resolveWorkshopEmployeeNeon(user, executor) {
  if (!user?.id) throw new HttpError(401, 'Authentication required.');
  const employee = await executor.queryOne(`
    SELECT id, name, department, job_title, base_salary_cents
    FROM employees WHERE user_id = $1 AND active = 1 AND deleted_at IS NULL
  `, [user.id]);
  if (employee) return employee;
  if (['admin', 'operations'].includes(user.role)) {
    const fallback = await executor.queryOne(`
      SELECT id, name, department, job_title, base_salary_cents
      FROM employees WHERE department = 'Workshop' AND active = 1 AND deleted_at IS NULL LIMIT 1
    `);
    if (fallback) return fallback;
  }
  throw new HttpError(403, 'User is not registered as an active workshop employee.');
}

export async function listTechnicianJobsNeon(user, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (!user?.id) throw new HttpError(401, 'Authentication required.');
  const isManager = ['admin', 'operations'].includes(user.role);
  const employee = await executor.queryOne(
    'SELECT id FROM employees WHERE user_id = $1 AND active = 1 AND deleted_at IS NULL', [user.id],
  );
  if (!employee && !isManager) throw new HttpError(403, 'User is not registered as a workshop employee.');
  const orders = await executor.query(`
    SELECT o.id, o.order_code, o.product_name, o.description, o.machine_type,
      o.status, o.target_delivery_date, o.created_at, c.name AS client_name, c.code AS client_code
    FROM workshop_orders o JOIN clients c ON c.id = o.client_id
    ${employee && !isManager ? 'JOIN workshop_order_technicians ot ON ot.order_id = o.id' : ''}
    WHERE o.deleted_at IS NULL AND o.status <> 'delivered_archived'
      ${employee && !isManager ? 'AND ot.employee_id = $1' : ''}
    ORDER BY o.target_delivery_date ASC, o.id DESC
  `, employee && !isManager ? [Number(employee.id)] : []);
  return Promise.all(orders.map(async (order) => {
    const [designs, stages, materials, inspections] = await Promise.all([
      executor.query('SELECT id, original_name, extension, byte_size, created_at FROM workshop_design_files WHERE order_id = $1 ORDER BY id', [order.id]),
      executor.query(`SELECT s.*, e.name AS employee_name FROM workshop_stage_logs s
        JOIN employees e ON e.id = s.employee_id WHERE s.order_id = $1 ORDER BY s.id DESC`, [order.id]),
      executor.query(`SELECT im.id, im.quantity, im.warehouse, im.created_at,
          COALESCE(m.name, ofc.name) AS material_name, COALESCE(m.unit, ofc.unit) AS unit
        FROM inventory_movements im LEFT JOIN materials m ON m.id = im.material_id
        LEFT JOIN secondary_warehouse_offcuts ofc ON ofc.id = im.offcut_id
        WHERE im.source_type = 'workshop_order' AND im.source_id = $1 AND im.kind = 'issue' ORDER BY im.id`, [String(order.id)]),
      executor.query(`SELECT i.*, u.full_name AS inspector_name FROM workshop_quality_inspections i
        JOIN users u ON u.id = i.inspector_user_id WHERE i.order_id = $1 ORDER BY i.id DESC`, [order.id]),
    ]);
    return {
      ...order, id: Number(order.id),
      designs: designs.map((file) => ({ ...file, id: Number(file.id), download_url: `/api/workshop/designs/${file.id}/download` })),
      stages, materials, inspections,
      currentActiveStage: stages.find((stage) => stage.action === 'start') ?? null,
    };
  }));
}

export async function logWorkshopStageActionNeon(orderId, user, input, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['stageName', 'action', 'durationMinutes', 'notes']);
  if (!STAGE_NAMES.includes(body.stageName)) throw new HttpError(400, `stageName must be one of: ${STAGE_NAMES.join(', ')}.`);
  if (!STAGE_ACTIONS.includes(body.action)) throw new HttpError(400, `action must be one of: ${STAGE_ACTIONS.join(', ')}.`);
  const durationMinutes = body.durationMinutes === undefined ? 0 : nonNegativeInteger(body.durationMinutes, 'durationMinutes');
  const notes = optionalText(body.notes, 'notes', { maxLength: 1000 });
  const employee = await resolveWorkshopEmployeeNeon(user, executor);
  const hourlyRateCents = Number(employee.base_salary_cents) > 0 ? Math.round(Number(employee.base_salary_cents) / 208) : 10000;
  const result = await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT id, production_gate_version, production_started_at FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (Number(order.production_gate_version) === 1 && !order.production_started_at) {
      throw new HttpError(409, 'Workshop order is waiting for production readiness.');
    }
    const row = await tx.queryOne(`
      INSERT INTO workshop_stage_logs
        (order_id, employee_id, stage_name, action, duration_minutes, technician_hourly_rate_cents, notes)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *
    `, [id, Number(employee.id), body.stageName, body.action, durationMinutes, hourlyRateCents, notes]);
    await recordAuditAsync({ tx, actorId: user.id, action: 'log_workshop_stage', entityType: 'workshop_order', entityId: id,
      newValues: { stage_log_id: Number(row.id), stage_name: body.stageName, action: body.action, duration_minutes: durationMinutes } });
    return row;
  });
  return { ...result, id: Number(result.id), order_id: Number(result.order_id), employee_id: Number(result.employee_id) };
}

export async function submitWorkshopQualityInspectionNeon(orderId, user, input = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  if (!user?.id) throw new HttpError(401, 'Authentication is required.');
  const body = requireObject(input);
  allowOnlyKeys(body, ['decision', 'defectCategory', 'notes', 'photoPaths']);
  if (!['approved', 'rework_required'].includes(body.decision)) throw new HttpError(400, 'decision must be approved or rework_required.');
  const defectCategory = optionalText(body.defectCategory, 'defectCategory', { maxLength: 100 });
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });
  const photoPaths = Array.isArray(body.photoPaths) ? body.photoPaths : [];
  const inspection = await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT id, production_gate_version, production_started_at FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (Number(order.production_gate_version) === 1 && !order.production_started_at) {
      throw new HttpError(409, 'Workshop order is waiting for production readiness.');
    }
    const row = await tx.queryOne(`
      INSERT INTO workshop_quality_inspections
        (order_id, inspector_user_id, decision, defect_category, notes, photo_paths_json)
      VALUES ($1, $2, $3, $4, $5, $6) RETURNING *
    `, [id, user.id, body.decision, defectCategory, notes, JSON.stringify(photoPaths)]);
    await tx.execute("UPDATE workshop_orders SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
      [body.decision === 'approved' ? 'ready' : 'in_production', id]);
    await recordAuditAsync({ tx, actorId: user.id, action: 'quality_inspection', entityType: 'workshop_order', entityId: id,
      newValues: { inspection_id: Number(row.id), decision: body.decision, defect_category: defectCategory } });
    return row;
  });
  const inspector = await executor.queryOne('SELECT full_name AS inspector_name FROM users WHERE id = $1', [user.id]);
  return { ...inspection, id: Number(inspection.id), order_id: Number(inspection.order_id), inspector_name: inspector?.inspector_name ?? null };
}

export async function submitWorkshopOrderForQaNeon(orderId, user, input = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  if (!user?.id) throw new HttpError(401, 'Authentication is required.');
  const body = requireObject(input);
  allowOnlyKeys(body, ['notes']);
  const notes = body.notes ? String(body.notes).slice(0, 1000) : 'تم إرسال الأمر لفحص الجودة النهائي';
  return withTransaction(executor, async (tx) => {
    const order = await tx.queryOne(`
      SELECT id, order_code, status, production_gate_version, production_started_at
      FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL
    `, [id]);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (Number(order.production_gate_version) === 1 && !order.production_started_at) {
      throw new HttpError(409, 'Workshop order is waiting for production readiness.');
    }
    if (order.status !== 'in_production') {
      throw new HttpError(409, 'Only workshop orders in production can be submitted for quality inspection.');
    }
    let employee = await tx.queryOne(`
      SELECT id, base_salary_cents FROM employees WHERE user_id = $1 AND active = 1 AND deleted_at IS NULL
    `, [user.id]);
    if (user.role === 'technician') {
      if (!employee) throw new HttpError(403, 'User is not registered as an active workshop employee.');
      if (!await tx.queryOne('SELECT 1 FROM workshop_order_technicians WHERE order_id = $1 AND employee_id = $2', [id, employee.id])) {
        throw new HttpError(403, 'Technicians can only submit QA for assigned jobs.');
      }
    } else if (!employee) {
      employee = await tx.queryOne("SELECT id, base_salary_cents FROM employees WHERE department = 'Workshop' AND active = 1 AND deleted_at IS NULL LIMIT 1");
    }
    if (employee) {
      const hourlyRateCents = Number(employee.base_salary_cents) > 0 ? Math.round(Number(employee.base_salary_cents) / 208) : 10000;
      await tx.execute(`
        INSERT INTO workshop_stage_logs
          (order_id, employee_id, stage_name, action, duration_minutes, technician_hourly_rate_cents, notes)
        VALUES ($1, $2, 'qa_inspection', 'complete', 0, $3, $4)
      `, [id, Number(employee.id), hourlyRateCents, notes]);
    }
    await recordAuditAsync({ tx, actorId: user.id, action: 'qa_submit', entityType: 'workshop_order', entityId: id,
      newValues: { order_id: id, notes } });
    return { success: true, orderId: id, orderCode: order.order_code, status: order.status,
      message: 'تم إرسال الأمر بنجاح لمراجعة واعتماد الجودة.' };
  });
}

export async function getWorkshopOrderTravelerNeon(orderId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const order = await getWorkshopOrderNeon(orderId, executor);
  const [stageLogs, latestInspection, snapshot] = await Promise.all([
    executor.query(`SELECT log.stage_name,log.action,log.duration_minutes,log.notes,log.created_at,employee.name AS employee_name
      FROM workshop_stage_logs log JOIN employees employee ON employee.id=log.employee_id
      WHERE log.order_id=$1 ORDER BY log.id`, [order.id]),
    executor.queryOne('SELECT decision,defect_category,notes,created_at FROM workshop_quality_inspections WHERE order_id=$1 ORDER BY id DESC LIMIT 1', [order.id]),
    order.quotation_id ? executor.queryOne(`SELECT id,version_number,stale,payload_json FROM quotation_cut_snapshots
      WHERE quotation_id=$1 AND kind='approval' ORDER BY version_number DESC LIMIT 1`, [order.quotation_id]) : null,
  ]);
  let inputs = {}; let plan = {};
  if (snapshot) { try { const data=JSON.parse(snapshot.payload_json); inputs=data.inputs ?? {}; plan=data.plan?.actual ?? {}; } catch { /* malformed historical snapshot */ } }
  const design = order.designFiles.at(-1) ?? null;
  const prep = order.productionPreparation;
  const blockers = [];
  if (Number(order.production_gate_version)===1 && !order.production_started_at) {
    if (!prep || Number(prep.designFileId ?? 0)!==Number(design?.id ?? 0)) blockers.push('يلزم اعتماد أحدث رسم في تجهيز الإنتاج.');
    const catalog=order.inventory_mode==='catalog_only';
    if (!prep || prep.materialsMode==='unset' || (catalog && prep.materialsMode!=='none')) blockers.push('يلزم اعتماد الرسم وحفظ أمر الإنتاج دون حجز مخزون.');
    if (!catalog && prep?.materialsMode==='required' && !prep.materials.length && !prep.offcuts.length) blockers.push('لم تُسجل بنود الخامات المطلوبة.');
    if (!catalog && (prep?.cutPlanStale || Number(prep?.cutSnapshotId ?? 0)!==Number(snapshot?.id ?? 0))) blockers.push('يلزم تحديث لقطة خطة القص.');
    if (!catalog && prep?.offcuts.some((o)=>o.reservationStatus!=='active')) blockers.push('حجوزات البواقي لا تطابق الخطة المعتمدة.');
  }
  const items=(inputs.itemLines ?? []).map((line)=>{const part=line.part ?? line;return {name:String(part.name ?? part.code ?? 'قطعة'),code:String(part.code ?? ''),widthMm:Number(part.widthMm ?? 0)||null,heightMm:Number(part.heightMm ?? 0)||null,quantity:Number(line.quantity ?? part.quantity ?? 1),finish:String(part.finish ?? ''),color:String(part.color ?? ''),thicknessMm:Number(part.thicknessMm ?? 0)||null};});
  const profiles=(inputs.profileLines ?? []).map((line)=>{const part=line.part ?? line;return {name:String(part.name ?? part.code ?? 'قطاع'),code:String(part.code ?? ''),lengthMm:Number(part.lengthMm ?? line.lengthMm ?? 0)||null,quantity:Number(line.quantity ?? part.quantity ?? 1),sectionWidthMm:Number(part.sectionWidthMm ?? 0)||null,sectionHeightMm:Number(part.sectionHeightMm ?? 0)||null,thicknessMm:Number(part.thicknessMm ?? 0)||null,color:String(part.color ?? ''),finish:String(part.finish ?? '')};});
  const source=plan.cutPlan?.sources ?? [];
  return {
    order:{id:order.id,order_code:order.order_code,quotation_id:order.quotation_id,product_name:order.product_name,description:order.description,machine_type:order.machine_type,status:order.status,inventory_mode:order.inventory_mode,production_gate_version:order.production_gate_version,production_started_at:order.production_started_at,target_delivery_date:order.target_delivery_date,client_name:order.client?.name},
    technicians:order.technicians.map((item)=>item.name),
    designFile:design ? {...design,approved:Number(order.production_gate_version)!==1 || Number(prep?.designFileId ?? 0)===Number(design.id),downloadPath:design.download_url}:null,
    approvedCutPlan:snapshot ? {version:Number(snapshot.version_number),items,profiles,
      placements:(plan.cutPlan?.placements ?? []).map((p)=>({partCode:p.partCode,sourceCode:p.sourceCode,widthMm:p.widthMm,heightMm:p.heightMm,xMm:p.xMm,yMm:p.yMm,rotation:p.rotation})),
      sheetSources:source.map((s)=>({code:s.code,kind:s.kind,widthMm:s.widthMm,heightMm:s.heightMm,units:s.unitsIssued,placementCount:s.placements?.length ?? 0,remnants:(s.remnants ?? []).map((r)=>({widthMm:r.widthMm,heightMm:r.heightMm})),scrapCount:s.scrap?.length ?? 0})),
      profileBars:(plan.profilePlan?.bars ?? []).map((b)=>({code:b.code,sourceType:b.sourceType,stockLengthMm:b.stockLengthMm,remainingLengthMm:b.remainingLengthMm,parts:(b.parts ?? []).map((p)=>({code:p.code,lengthMm:p.lengthMm,kerfMm:p.kerfMm}))})),
      operations:(inputs.plannedOperations ?? []).map((o)=>({code:o.code,minutes:o.minutes})),finishing:{name:String(inputs.comparison?.finishingName ?? ''),quantity:Number(inputs.comparison?.finishingQuantity ?? 0),unit:String(inputs.comparison?.finishingUnit ?? ''),instructions:items.map((i)=>i.finish).filter(Boolean)},installationRequired:inputs.comparison?.installEnabled===true}:null,
    stageLogs,latestInspection,blockers,
  };
}
