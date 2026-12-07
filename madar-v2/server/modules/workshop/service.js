import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { db } from '../../database/connection.js';
import { archiveMonth, addArchiveMonthFilter } from '../archive-period.js';
import { recordAudit } from '../audit.js';
import { insertSalesInvoiceForWorkshopOrder } from '../finance/invoices.service.js';
import {
  allowOnlyKeys,
  HttpError,
  integerIdArray,
  isoDate,
  nonNegativeInteger,
  optionalText,
  positiveId,
  requireObject,
  requireText,
  safeOriginalName,
} from '../http.js';
import { removeStorageFile, storageDirectory, writeStorageFile } from '../storage.js';
import { releaseReservation, reserveMaterial } from '../warehouse/service.js';

const WORKSHOP_STATUSES = ['in_production', 'ready', 'delivered_archived'];
const MACHINE_TYPES = ['cnc_router', 'laser', 'both', 'manual'];
const DESIGN_EXTENSIONS = new Set(['.dxf', '.cdr', '.ai', '.pdf']);
export const WORKSHOP_PRODUCTION_GATE_VERSION = process.env.MADAR_WORKSHOP_PRODUCTION_GATE === '1' ? 1 : 0;

function findWorkshopOrder(orderId, database = db) {
  const id = positiveId(orderId, 'orderId');
  const order = database.prepare(`
    SELECT order_record.*, client.code AS client_code, client.storage_code AS client_storage_code,
      client.name AS client_name, creator.full_name AS created_by_name
    FROM workshop_orders AS order_record
    JOIN clients AS client ON client.id = order_record.client_id
    LEFT JOIN users AS creator ON creator.id = order_record.created_by
    WHERE order_record.id = ? AND order_record.deleted_at IS NULL
  `).get(id);
  if (!order) throw new HttpError(404, 'Workshop order was not found.');
  return order;
}

function nextOrderCode(database) {
  const orderCodes = database.prepare("SELECT order_code FROM workshop_orders WHERE order_code GLOB 'MFG-[0-9]*'").all();
  const largest = orderCodes.reduce((maximum, row) => {
    const match = /^MFG-(\d+)$/.exec(row.order_code);
    return match ? Math.max(maximum, Number(match[1])) : maximum;
  }, 1000);
  return `MFG-${String(largest + 1).padStart(4, '0')}`;
}

function assertActiveClient(clientId, database) {
  if (!database.prepare('SELECT 1 FROM clients WHERE id = ? AND deleted_at IS NULL').get(clientId)) {
    throw new HttpError(404, 'Active client was not found.');
  }
}

function assertActiveTechnicians(technicianIds, database) {
  if (!technicianIds.length) return;
  const placeholders = technicianIds.map(() => '?').join(', ');
  const employees = database.prepare(`
    SELECT id, department FROM employees
    WHERE id IN (${placeholders}) AND active = 1 AND deleted_at IS NULL
  `).all(...technicianIds);
  if (employees.length !== technicianIds.length) {
    throw new HttpError(400, 'All assigned technicians must exist and be active.');
  }
  if (employees.some((employee) => employee.department !== 'Workshop')) {
    throw new HttpError(400, 'Workshop technicians must belong to the Workshop department.');
  }
}

export function listWorkshopOrders(status, database = db, filters = {}) {
  if (!WORKSHOP_STATUSES.includes(status)) {
    throw new HttpError(400, `status is required and must be one of: ${WORKSHOP_STATUSES.join(', ')}.`);
  }
  const conditions = ['order_record.status = ?', 'order_record.deleted_at IS NULL'];
  const parameters = [status];
  addArchiveMonthFilter(conditions, parameters, filters.month);
  return database.prepare(`
    SELECT order_record.id, order_record.order_code, order_record.client_id, order_record.quotation_id,
      client.code AS client_code, client.name AS client_name,
      order_record.product_name, order_record.description, order_record.machine_type,
      order_record.status, order_record.inventory_mode, order_record.production_gate_version, order_record.production_started_at,
      order_record.target_delivery_date, order_record.sale_price_cents,
      order_record.delivered_at, order_record.archive_month, order_record.created_at, order_record.updated_at,
      (SELECT COUNT(*) FROM workshop_order_technicians assigned WHERE assigned.order_id = order_record.id) AS technician_count,
      (SELECT GROUP_CONCAT(employee.name, '، ') FROM workshop_order_technicians assigned
        JOIN employees employee ON employee.id = assigned.employee_id
        WHERE assigned.order_id = order_record.id AND employee.active = 1 AND employee.deleted_at IS NULL) AS technician_names,
      (SELECT COUNT(*) FROM workshop_design_files design WHERE design.order_id = order_record.id) AS design_file_count,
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
      (SELECT COUNT(*) FROM workshop_production_material_requirements requirement
        WHERE requirement.order_id = order_record.id AND
          COALESCE((SELECT SUM(reservation.reserved_quantity) FROM inventory_reservations reservation
            WHERE reservation.workshop_order_id = order_record.id AND reservation.material_id = requirement.material_id
              AND reservation.status = 'active'), 0) < requirement.required_quantity) AS missing_material_reservations,
      (SELECT COUNT(*) FROM workshop_production_offcut_requirements requirement
        LEFT JOIN inventory_reservations reservation ON reservation.id = requirement.reservation_id
        WHERE requirement.order_id = order_record.id AND (reservation.id IS NULL OR reservation.status <> 'active'
          OR reservation.reserved_quantity < requirement.required_quantity
          OR reservation.workshop_order_id <> order_record.id
          OR reservation.design_file_id IS NOT requirement.design_file_id
          OR reservation.cut_snapshot_id IS NOT requirement.cut_snapshot_id)) AS missing_offcut_reservations,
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
    ORDER BY order_record.created_at DESC, order_record.id DESC
  `).all(...parameters).map((order) => {
    let installationRequired = order.latest_stage_name === 'site_installation';
    let finishingRequired = false;
    if (order.quotation_id) {
      const snapshot = database.prepare(`SELECT id, payload_json FROM quotation_cut_snapshots
        WHERE quotation_id = ? AND kind = 'approval' ORDER BY version_number DESC LIMIT 1`).get(order.quotation_id);
      if (snapshot) {
        try {
          const inputs = JSON.parse(snapshot.payload_json).inputs ?? {};
          installationRequired ||= inputs.comparison?.installEnabled === true;
          finishingRequired = Number(inputs.comparison?.finishingQuantity ?? 0) > 0
            || (Array.isArray(inputs.itemLines) && inputs.itemLines.some((line) => Boolean(line.part?.finish ?? line.finish)));
        } catch {
          // A malformed historical snapshot remains viewable without inferred operations.
        }
      }
    }
    return { ...order, installation_required: installationRequired, finishing_required: finishingRequired };
  });
}

export function createWorkshopOrder(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, [
    'clientId', 'productName', 'description', 'machineType', 'targetDeliveryDate',
    'salePriceCents', 'technicianIds',
  ]);
  const clientId = positiveId(body.clientId, 'clientId');
  const productName = requireText(body.productName, 'productName', { maxLength: 300 });
  const description = optionalText(body.description, 'description', { maxLength: 10000 });
  if (!MACHINE_TYPES.includes(body.machineType)) {
    throw new HttpError(400, `machineType must be one of: ${MACHINE_TYPES.join(', ')}.`);
  }
  const targetDeliveryDate = isoDate(body.targetDeliveryDate, 'targetDeliveryDate');
  const salePriceCents = nonNegativeInteger(body.salePriceCents, 'salePriceCents');
  const technicianIds = integerIdArray(body.technicianIds, 'technicianIds');

  const id = database.transaction(() => {
    assertActiveClient(clientId, database);
    assertActiveTechnicians(technicianIds, database);
    const orderCode = nextOrderCode(database);
    const result = database.prepare(`
      INSERT INTO workshop_orders
        (order_code, client_id, product_name, description, machine_type,
         target_delivery_date, sale_price_cents, created_by, production_gate_version, production_started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      orderCode,
      clientId,
      productName,
      description,
      body.machineType,
      targetDeliveryDate,
      salePriceCents,
      actorId,
      WORKSHOP_PRODUCTION_GATE_VERSION,
    );
    const orderId = Number(result.lastInsertRowid);
    const assign = database.prepare(`
      INSERT INTO workshop_order_technicians (order_id, employee_id) VALUES (?, ?)
    `);
    for (const technicianId of technicianIds) assign.run(orderId, technicianId);
    recordAudit({
      database,
      actorId,
      action: 'create',
      entityType: 'workshop_order',
      entityId: orderId,
      newValues: {
        order_code: orderCode,
        client_id: clientId,
        product_name: productName,
        machine_type: body.machineType,
        sale_price_cents: salePriceCents,
        technician_ids: technicianIds,
      },
    });
    return orderId;
  }).immediate();

  return getWorkshopOrder(id, database);
}

function approvedCutOffcuts(order, database) {
  if (!order.quotation_id) return { snapshot: null, offcuts: [] };
  const row = database.prepare(`SELECT id, stale, payload_json FROM quotation_cut_snapshots
    WHERE quotation_id = ? AND kind = 'approval' ORDER BY version_number DESC LIMIT 1`).get(order.quotation_id);
  if (!row) return { snapshot: null, offcuts: [] };
  const payload = JSON.parse(row.payload_json);
  const inputs = payload.inputs ?? {};
  const stock = inputs.stockSnapshot ?? {};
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
    const current = planned.get(offcutId) ?? {
      offcutId, quantity: 0, materialCode: String(input.code ?? source.code ?? ''),
      dimensions: String(input.snapshotDimensions ?? ''), coveredParts: [],
    };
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
    const source = (Array.isArray(stock.profiles) ? stock.profiles : []).find((entry) => Number(entry.sourceId ?? entry.id) === Number(bar.sourceId));
    const offcutId = Number(source?.sourceId ?? source?.id);
    if (!Number.isSafeInteger(offcutId) || offcutId < 1) continue;
    const current = planned.get(offcutId) ?? {
      offcutId, quantity: 0, materialCode: String(bar.code ?? source?.code ?? ''),
      dimensions: String(source?.snapshotDimensions ?? ''), coveredParts: [],
    };
    current.quantity += 1;
    current.coveredParts.push(...(bar.parts ?? []).map((part) => ({ code: part.code, lengthMm: part.lengthMm })));
    planned.set(offcutId, current);
  }
  const offcuts = [...planned.values()].map((item) => {
    const live = database.prepare(`SELECT tag_code, name, dimensions, valuation_status, quantity,
        COALESCE((SELECT SUM(reserved_quantity) FROM inventory_reservations
          WHERE offcut_id = ? AND status = 'active'), 0) AS reserved_quantity
      FROM secondary_warehouse_offcuts WHERE id = ?`).get(item.offcutId, item.offcutId);
    return { ...item, tagCode: live?.tag_code ?? `OFFCUT-${item.offcutId}`, name: live?.name ?? item.materialCode,
      dimensions: live?.dimensions ?? item.dimensions, valuationStatus: live?.valuation_status ?? 'review_required',
      availableQuantity: live ? Math.max(0, Number(live.quantity) - Number(live.reserved_quantity)) : 0 };
  }).sort((a, b) => a.offcutId - b.offcutId);
  return { snapshot: row, offcuts };
}

export function saveProductionPreparation(orderId, input, actorId, database = db) {
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['designFileId', 'materialsMode', 'materials', 'offcuts']);
  const designFileId = positiveId(body.designFileId, 'designFileId');
  const requestedMaterialsMode = body.materialsMode;
  if (!['required', 'none'].includes(requestedMaterialsMode)) {
    throw new HttpError(400, 'materialsMode must be required or none.');
  }
  if (!Array.isArray(body.materials)) throw new HttpError(400, 'materials must be an array.');
  const rawOffcuts = body.offcuts ?? [];
  if (!Array.isArray(rawOffcuts)) throw new HttpError(400, 'offcuts must be an array.');
  const offcuts = rawOffcuts.map((value, index) => {
    const entry = requireObject(value, `offcuts[${index}]`);
    allowOnlyKeys(entry, ['offcutId', 'quantity']);
    const offcutId = positiveId(entry.offcutId, `offcuts[${index}].offcutId`);
    const requestedQuantity = Number(entry.quantity);
    if (!Number.isFinite(requestedQuantity) || requestedQuantity <= 0) throw new HttpError(400, `offcuts[${index}].quantity must be positive.`);
    return { offcutId, quantity: requestedQuantity };
  });
  if (requestedMaterialsMode === 'required' && body.materials.length === 0 && offcuts.length === 0) {
    throw new HttpError(400, 'Add at least one new-material or offcut requirement.');
  }
  if (requestedMaterialsMode === 'none' && (body.materials.length !== 0 || offcuts.length !== 0)) {
    throw new HttpError(400, 'Materials and offcuts must be empty when materialsMode is none.');
  }
  const materials = body.materials.map((item, index) => {
    const entry = requireObject(item, `materials[${index}]`);
    allowOnlyKeys(entry, ['materialId', 'quantity']);
    const materialId = positiveId(entry.materialId, `materials[${index}].materialId`);
    const quantity = Number(entry.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new HttpError(400, `materials[${index}].quantity must be positive.`);
    }
    return { materialId, quantity };
  });
  if (new Set(materials.map((item) => item.materialId)).size !== materials.length) {
    throw new HttpError(400, 'Duplicate material requirements are not allowed.');
  }

  return database.transaction(() => {
    const order = findWorkshopOrder(id, database);
    if (order.production_gate_version !== 1 || order.production_started_at) {
      throw new HttpError(409, 'Production preparation can only be changed before production starts.');
    }
    const catalogOnly = order.inventory_mode === 'catalog_only';
    if (catalogOnly && (requestedMaterialsMode !== 'none' || materials.length || offcuts.length)) {
      throw new HttpError(409, 'Catalog-only workshop orders do not accept stock requirements or offcut reservations.');
    }
    const materialsMode = catalogOnly ? 'none' : requestedMaterialsMode;
    const design = database.prepare(`
      SELECT id FROM workshop_design_files WHERE order_id = ? ORDER BY id DESC LIMIT 1
    `).get(id);
    if (!design || Number(design.id) !== designFileId) {
      throw new HttpError(409, 'The approved design must be the latest file for this order.');
    }
    const { snapshot: cutSnapshot, offcuts: plannedOffcuts } = catalogOnly
      ? { snapshot: null, offcuts: [] }
      : approvedCutOffcuts(order, database);
    if (!catalogOnly && cutSnapshot?.stale === 1) throw new HttpError(409, 'The approved cut plan is stale; refresh and reapprove it before preparing production.');
    const expectedOffcuts = plannedOffcuts.map((item) => ({ offcutId: item.offcutId, quantity: item.quantity }));
    if (!catalogOnly && JSON.stringify(offcuts.slice().sort((a, b) => a.offcutId - b.offcutId)) !== JSON.stringify(expectedOffcuts)) {
      throw new HttpError(409, 'Preparation offcuts must exactly match the latest approved cut-plan identities and quantities.', {
        apiCode: 'PREPARATION_OFFCUT_PLAN_MISMATCH',
      });
    }
    const activeMaterial = database.prepare(
      'SELECT 1 FROM materials WHERE id = ? AND active = 1 AND deleted_at IS NULL'
    );
    for (const item of materials) {
      if (!activeMaterial.get(item.materialId)) throw new HttpError(400, 'A required material is inactive or unavailable.');
    }
    database.prepare(`
      INSERT INTO workshop_production_preparations
        (order_id, approved_design_file_id, materials_mode, cut_snapshot_id, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(order_id) DO UPDATE SET approved_design_file_id = excluded.approved_design_file_id,
        materials_mode = excluded.materials_mode, cut_snapshot_id = excluded.cut_snapshot_id, updated_by = excluded.updated_by,
        updated_at = CURRENT_TIMESTAMP
    `).run(id, designFileId, materialsMode, cutSnapshot?.id ?? null, actorId);
    const oldReservations = catalogOnly ? [] : database.prepare(`SELECT requirement.reservation_id
      FROM workshop_production_offcut_requirements requirement WHERE requirement.order_id = ?`).all(id);
    for (const requirement of oldReservations) {
      const existingReservation = database.prepare('SELECT status FROM inventory_reservations WHERE id = ?').get(requirement.reservation_id);
      if (existingReservation?.status === 'active') releaseReservation(requirement.reservation_id, actorId, database);
    }
    database.prepare('DELETE FROM workshop_production_offcut_requirements WHERE order_id = ?').run(id);
    database.prepare('DELETE FROM workshop_production_material_requirements WHERE order_id = ?').run(id);
    const insertRequirement = database.prepare(`
      INSERT INTO workshop_production_material_requirements (order_id, material_id, required_quantity)
      VALUES (?, ?, ?)
    `);
    for (const item of materials) insertRequirement.run(id, item.materialId, item.quantity);
    const insertOffcut = database.prepare(`INSERT INTO workshop_production_offcut_requirements
      (order_id, offcut_id, reservation_id, design_file_id, cut_snapshot_id, required_quantity)
      VALUES (?, ?, ?, ?, ?, ?)`);
    const reservations = [];
    for (const item of offcuts) {
      const reservation = reserveMaterial({
        workshopOrderId: id, offcutId: item.offcutId, warehouse: 'secondary', quantity: item.quantity,
        operationId: randomUUID(), designFileId, cutSnapshotId: cutSnapshot.id,
      }, actorId, database);
      insertOffcut.run(id, item.offcutId, reservation.id, designFileId, cutSnapshot.id, item.quantity);
      reservations.push(reservation);
    }
    return { success: true, orderId: id, designFileId, cutSnapshotId: cutSnapshot?.id ?? null, materialsMode, materials, offcuts, reservations };
  }).immediate();
}

export function startWorkshopProduction(orderId, actorId, database = db) {
  const id = positiveId(orderId, 'orderId');
  return database.transaction(() => {
    const order = findWorkshopOrder(id, database);
    if (order.production_gate_version !== 1) throw new HttpError(409, 'Order does not use the production readiness gate.');
    if (order.production_started_at) return { success: true, orderId: id, startedAt: order.production_started_at, alreadyStarted: true };
    const blockers = [];
    const prep = database.prepare(`SELECT approved_design_file_id, materials_mode, cut_snapshot_id
      FROM workshop_production_preparations WHERE order_id = ?`).get(id);
    const latest = database.prepare('SELECT id FROM workshop_design_files WHERE order_id = ? ORDER BY id DESC LIMIT 1').get(id);
    if (!latest || Number(prep?.approved_design_file_id) !== Number(latest.id)) blockers.push('LATEST_DESIGN_NOT_APPROVED');
    if (order.status !== 'in_production') blockers.push('ORDER_NOT_IN_PRODUCTION');
    if (!database.prepare(`SELECT 1 FROM workshop_order_technicians t JOIN employees e ON e.id=t.employee_id
      WHERE t.order_id=? AND e.active=1 AND e.deleted_at IS NULL LIMIT 1`).get(id)) blockers.push('ACTIVE_TECHNICIAN_REQUIRED');
    const catalogOnly = order.inventory_mode === 'catalog_only';
    if (!prep || prep.materials_mode === 'unset' || (catalogOnly && prep.materials_mode !== 'none')) blockers.push('MATERIALS_DECISION_REQUIRED');
    if (!catalogOnly && prep?.materials_mode === 'required') {
      const requirements = database.prepare('SELECT material_id, required_quantity FROM workshop_production_material_requirements WHERE order_id=?').all(id);
      if (!requirements.length && !database.prepare('SELECT 1 FROM workshop_production_offcut_requirements WHERE order_id=? LIMIT 1').get(id)) {
        blockers.push('MATERIAL_REQUIREMENTS_MISSING');
      }
      for (const requirement of requirements) {
        const stock = database.prepare(`SELECT stock, active, deleted_at FROM materials WHERE id=?`).get(requirement.material_id);
        const reservations = database.prepare(`SELECT COALESCE(SUM(reserved_quantity),0) AS quantity FROM inventory_reservations
          WHERE workshop_order_id=? AND material_id=? AND status='active'`).get(id, requirement.material_id);
        if (!stock || stock.active !== 1 || stock.deleted_at || Number(stock.stock) < requirement.required_quantity ||
            Number(reservations.quantity) < requirement.required_quantity) blockers.push('MATERIAL_RESERVATION_INSUFFICIENT');
      }
    }
    const { snapshot: approvedSnapshot, offcuts: plannedOffcuts } = catalogOnly
      ? { snapshot: null, offcuts: [] }
      : approvedCutOffcuts(order, database);
    if (!catalogOnly && approvedSnapshot?.stale === 1) blockers.push('CUT_PLAN_STALE');
    if (!catalogOnly && Number(prep?.cut_snapshot_id ?? 0) !== Number(approvedSnapshot?.id ?? 0)) blockers.push('CUT_PLAN_SNAPSHOT_CHANGED');
    const reservedOffcuts = database.prepare(`SELECT requirement.offcut_id, requirement.required_quantity,
        requirement.design_file_id, requirement.cut_snapshot_id, requirement.reservation_id,
        reservation.status AS reservation_status, reservation.reserved_quantity,
        reservation.workshop_order_id AS reservation_order_id,
        reservation.design_file_id AS reservation_design_file_id, reservation.cut_snapshot_id AS reservation_cut_snapshot_id,
        offcut.quantity AS stock_quantity, offcut.status AS offcut_status, offcut.material_kind,
        offcut.valuation_status, offcut.is_scrap, offcut.is_customer_owned, offcut.client_id
      FROM workshop_production_offcut_requirements requirement
      JOIN inventory_reservations reservation ON reservation.id = requirement.reservation_id
      JOIN secondary_warehouse_offcuts offcut ON offcut.id = requirement.offcut_id
      WHERE requirement.order_id = ? ORDER BY requirement.offcut_id`).all(id);
    if (!catalogOnly && reservedOffcuts.length !== plannedOffcuts.length) blockers.push('OFFCUT_RESERVATIONS_INSUFFICIENT');
    for (const planned of catalogOnly ? [] : plannedOffcuts) {
      const requirement = reservedOffcuts.find((entry) => Number(entry.offcut_id) === planned.offcutId);
      if (!requirement || requirement.reservation_status !== 'active'
          || Number(requirement.reserved_quantity) < planned.quantity
          || Number(requirement.required_quantity) !== planned.quantity
          || Number(requirement.reservation_order_id) !== id
          || Number(requirement.design_file_id) !== Number(latest?.id)
          || Number(requirement.cut_snapshot_id) !== Number(approvedSnapshot?.id)
          || Number(requirement.reservation_design_file_id) !== Number(latest?.id)
          || Number(requirement.reservation_cut_snapshot_id) !== Number(approvedSnapshot?.id)
          || requirement.offcut_status !== 'available' || requirement.material_kind === 'unknown'
          || requirement.valuation_status !== 'documented' || requirement.is_scrap === 1
          || Number(requirement.stock_quantity) < planned.quantity
          || (requirement.is_customer_owned === 1 && Number(requirement.client_id ?? 0) !== Number(order.client_id))) {
        blockers.push('OFFCUT_RESERVATIONS_INSUFFICIENT');
      }
    }
    if (blockers.length) {
      throw new HttpError(409, 'Workshop order is waiting for production readiness.', {
        apiCode: 'PRODUCTION_NOT_READY',
      });
    }
    const startedAt = new Date().toISOString();
    database.prepare('UPDATE workshop_orders SET production_started_at=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(startedAt, id);
    recordAudit({ database, actorId, action: 'start_production', entityType: 'workshop_order', entityId: id,
      newValues: { production_started_at: startedAt } });
    return { success: true, orderId: id, startedAt, alreadyStarted: false };
  }).immediate();
}

export function cancelProductionPreparation(orderId, actorId = null, database = db) {
  const id = positiveId(orderId, 'orderId');
  return database.transaction(() => {
    const order = findWorkshopOrder(id, database);
    if (order.production_gate_version !== 1 || order.production_started_at) {
      throw new HttpError(409, 'Production preparation can only be canceled before production starts.');
    }
    const active = database.prepare(`SELECT id FROM inventory_reservations
      WHERE workshop_order_id = ? AND status = 'active' ORDER BY id`).all(id);
    for (const reservation of active) releaseReservation(reservation.id, actorId, database);
    database.prepare('DELETE FROM workshop_production_offcut_requirements WHERE order_id = ?').run(id);
    database.prepare('DELETE FROM workshop_production_material_requirements WHERE order_id = ?').run(id);
    database.prepare(`UPDATE workshop_production_preparations
      SET approved_design_file_id = NULL, cut_snapshot_id = NULL, materials_mode = 'unset',
          updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE order_id = ?`).run(actorId, id);
    recordAudit({ database, actorId, action: 'cancel_production_preparation', entityType: 'workshop_order', entityId: id,
      newValues: { materials_mode: 'unset', released_reservations: active.map((reservation) => reservation.id) } });
    return { success: true, orderId: id, releasedReservations: active.length };
  }).immediate();
}

export function getWorkshopOrderTraveler(orderId, database = db) {
  const id = positiveId(orderId, 'orderId');
  const order = database.prepare(`SELECT order_record.id, order_record.order_code, order_record.quotation_id,
      order_record.product_name, order_record.description, order_record.machine_type, order_record.status,
      order_record.inventory_mode, order_record.production_gate_version, order_record.production_started_at, order_record.target_delivery_date,
      client.name AS client_name
    FROM workshop_orders order_record JOIN clients client ON client.id = order_record.client_id
    WHERE order_record.id = ? AND order_record.deleted_at IS NULL`).get(id);
  if (!order) throw new HttpError(404, 'Workshop order was not found.');
  const technicians = database.prepare(`SELECT employee.name FROM workshop_order_technicians assigned
    JOIN employees employee ON employee.id = assigned.employee_id
    WHERE assigned.order_id = ? AND employee.active = 1 AND employee.deleted_at IS NULL
    ORDER BY employee.name COLLATE NOCASE, employee.id`).all(id).map((employee) => employee.name);
  const designFile = database.prepare(`SELECT id, original_name, created_at FROM workshop_design_files
    WHERE order_id = ? ORDER BY id DESC LIMIT 1`).get(id) ?? null;
  let inputs = {};
  let planned = {};
  let snapshotId = null;
  let snapshotVersion = null;
  let snapshotStale = false;
  if (order.quotation_id) {
    const snapshot = database.prepare(`SELECT id, version_number, stale, payload_json FROM quotation_cut_snapshots
      WHERE quotation_id = ? AND kind = 'approval' ORDER BY version_number DESC LIMIT 1`).get(order.quotation_id);
    if (snapshot) {
      try {
        const payload = JSON.parse(snapshot.payload_json);
        inputs = payload.inputs ?? {};
        planned = payload.plan?.actual ?? {};
        snapshotId = snapshot.id;
        snapshotVersion = snapshot.version_number;
        snapshotStale = snapshot.stale === 1;
      } catch {
        inputs = {};
      }
    }
  }
  const itemLines = (Array.isArray(inputs.itemLines) ? inputs.itemLines : []).map((line) => {
    const part = line.part ?? line;
    return {
      name: String(part.name ?? part.code ?? 'قطعة'), code: String(part.code ?? ''),
      widthMm: Number(part.widthMm ?? 0) || null, heightMm: Number(part.heightMm ?? 0) || null,
      quantity: Number(line.quantity ?? part.quantity ?? 1), finish: String(part.finish ?? ''),
      color: String(part.color ?? ''), thicknessMm: Number(part.thicknessMm ?? 0) || null,
    };
  });
  const profileLines = (Array.isArray(inputs.profileLines) ? inputs.profileLines : []).map((line) => {
    const part = line.part ?? line;
    return {
      name: String(part.name ?? part.code ?? 'قطاع'), code: String(part.code ?? ''),
      lengthMm: Number(part.lengthMm ?? line.lengthMm ?? 0) || null,
      quantity: Number(line.quantity ?? part.quantity ?? 1),
      sectionWidthMm: Number(part.sectionWidthMm ?? 0) || null,
      sectionHeightMm: Number(part.sectionHeightMm ?? 0) || null,
      thicknessMm: Number(part.thicknessMm ?? 0) || null,
      color: String(part.color ?? ''), finish: String(part.finish ?? ''),
    };
  });
  const cutPlacements = (planned.cutPlan?.placements ?? []).map((placement) => ({
    partCode: placement.partCode, sourceCode: placement.sourceCode,
    widthMm: placement.widthMm, heightMm: placement.heightMm,
    xMm: placement.xMm, yMm: placement.yMm, rotation: placement.rotation,
  }));
  const sheetSources = (planned.cutPlan?.sources ?? []).map((source) => ({
    code: source.code, kind: source.kind, widthMm: source.widthMm, heightMm: source.heightMm,
    units: source.unitsIssued, placementCount: source.placements?.length ?? 0,
    remnants: (source.remnants ?? []).map((remnant) => ({ widthMm: remnant.widthMm, heightMm: remnant.heightMm })),
    scrapCount: source.scrap?.length ?? 0,
  }));
  const profileBars = (planned.profilePlan?.bars ?? []).map((bar) => ({
    code: bar.code, sourceType: bar.sourceType, stockLengthMm: bar.stockLengthMm,
    remainingLengthMm: bar.remainingLengthMm,
    parts: (bar.parts ?? []).map((part) => ({ code: part.code, lengthMm: part.lengthMm, kerfMm: part.kerfMm })),
  }));
  const stageLogs = database.prepare(`SELECT log.stage_name, log.action, log.duration_minutes, log.notes,
      log.created_at, employee.name AS employee_name FROM workshop_stage_logs log
    JOIN employees employee ON employee.id = log.employee_id WHERE log.order_id = ? ORDER BY log.id`).all(id);
  const latestInspection = database.prepare(`SELECT decision, defect_category, notes, created_at
    FROM workshop_quality_inspections WHERE order_id = ? ORDER BY id DESC LIMIT 1`).get(id) ?? null;
  const preparation = order.production_gate_version === 1
    ? database.prepare(`SELECT approved_design_file_id, materials_mode, cut_snapshot_id
      FROM workshop_production_preparations WHERE order_id = ?`).get(id)
    : null;
  const blockers = [];
  if (order.production_gate_version === 1 && !order.production_started_at) {
    const latestDesignId = Number(designFile?.id ?? 0);
    if (!preparation || Number(preparation.approved_design_file_id ?? 0) !== latestDesignId) blockers.push('يلزم اعتماد أحدث رسم في تجهيز الإنتاج.');
    const catalogOnly = order.inventory_mode === 'catalog_only';
    if (!preparation || preparation.materials_mode === 'unset' || (catalogOnly && preparation.materials_mode !== 'none')) blockers.push('يلزم اعتماد الرسم وحفظ أمر الإنتاج دون حجز مخزون.');
    const requirementCount = database.prepare(`SELECT
        (SELECT COUNT(*) FROM workshop_production_material_requirements WHERE order_id = ?) +
        (SELECT COUNT(*) FROM workshop_production_offcut_requirements WHERE order_id = ?) AS count`).get(id, id).count;
    if (!catalogOnly && preparation?.materials_mode === 'required' && requirementCount === 0) blockers.push('لم تُسجل بنود الخامات المطلوبة.');
    if (!catalogOnly && (snapshotStale || Number(preparation?.cut_snapshot_id ?? 0) !== Number(snapshotId ?? 0))) {
      blockers.push('يلزم تحديث لقطة خطة القص.');
    }
    const missingMaterials = database.prepare(`SELECT COUNT(*) AS count
      FROM workshop_production_material_requirements requirement
      WHERE requirement.order_id = ? AND COALESCE((SELECT SUM(reservation.reserved_quantity)
        FROM inventory_reservations reservation WHERE reservation.workshop_order_id = ?
          AND reservation.material_id = requirement.material_id AND reservation.status = 'active'), 0) < requirement.required_quantity`).get(id, id).count;
    const missingOffcuts = database.prepare(`SELECT COUNT(*) AS count
      FROM workshop_production_offcut_requirements requirement
      LEFT JOIN inventory_reservations reservation ON reservation.id = requirement.reservation_id
      WHERE requirement.order_id = ? AND (reservation.id IS NULL OR reservation.status <> 'active'
        OR reservation.reserved_quantity < requirement.required_quantity
        OR reservation.workshop_order_id <> requirement.order_id
        OR reservation.design_file_id IS NOT requirement.design_file_id
        OR reservation.cut_snapshot_id IS NOT requirement.cut_snapshot_id)`).get(id).count;
    if (!catalogOnly && missingMaterials) blockers.push('حجوزات الخامات لا تغطي الكمية المطلوبة.');
    if (!catalogOnly && missingOffcuts) blockers.push('حجوزات البواقي لا تطابق الخطة المعتمدة.');
  }
  return {
    order, technicians, designFile: designFile ? {
      ...designFile,
      approved: order.production_gate_version !== 1 || Number(preparation?.approved_design_file_id ?? 0) === Number(designFile.id),
      downloadPath: `/api/workshop/designs/${designFile.id}/download`,
    } : null,
    approvedCutPlan: snapshotVersion ? {
      version: snapshotVersion, items: itemLines, profiles: profileLines,
      placements: cutPlacements, sheetSources, profileBars,
      operations: (inputs.plannedOperations ?? []).map((operation) => ({ code: operation.code, minutes: operation.minutes })),
      finishing: {
        name: String(inputs.comparison?.finishingName ?? ''),
        quantity: Number(inputs.comparison?.finishingQuantity ?? 0),
        unit: String(inputs.comparison?.finishingUnit ?? ''),
        instructions: itemLines.map((item) => item.finish).filter(Boolean),
      },
      installationRequired: inputs.comparison?.installEnabled === true,
    } : null,
    stageLogs, latestInspection, blockers,
  };
}

export function getWorkshopOrder(orderId, database = db) {
  const order = findWorkshopOrder(orderId, database);
  const technicians = database.prepare(`
    SELECT employee.id, employee.name, employee.job_title, employee.department
    FROM workshop_order_technicians assigned
    JOIN employees employee ON employee.id = assigned.employee_id
    WHERE assigned.order_id = ?
    ORDER BY employee.name COLLATE NOCASE, employee.id
  `).all(order.id);
  const designFiles = database.prepare(`
    SELECT id, order_id, original_name, stored_path, extension, byte_size, created_at
    FROM workshop_design_files WHERE order_id = ? ORDER BY id
  `).all(order.id).map((file) => ({
    ...file,
    download_url: `/api/workshop/designs/${file.id}/download`,
  }));
  const materialConsumption = database.prepare(`
    SELECT movement.id, movement.material_id, movement.offcut_id,
      material.code AS material_code,
      COALESCE(material.name, offcut.name) AS material_name,
      COALESCE(material.unit, offcut.unit) AS unit,
      movement.kind, movement.quantity, movement.warehouse, movement.reference, movement.notes, movement.created_at,
      movement.design_file_id, design_file.original_name AS design_file_name
    FROM inventory_movements movement
    LEFT JOIN materials material ON material.id = movement.material_id
    LEFT JOIN secondary_warehouse_offcuts offcut ON offcut.id = movement.offcut_id
    LEFT JOIN workshop_design_files design_file ON design_file.id = movement.design_file_id
    WHERE movement.source_type = 'workshop_order' AND movement.source_id = ? AND movement.kind IN ('issue', 'return')
    ORDER BY movement.id
  `).all(order.id);
  const offcuts = database.prepare(`
    SELECT offcut.*, material.code AS material_code, material.name AS material_name
    FROM secondary_warehouse_offcuts offcut
    LEFT JOIN materials material ON material.id = offcut.material_id
    WHERE offcut.origin_workshop_order_id = ?
    ORDER BY offcut.id
  `).all(order.id);
  const client = database.prepare(`
    SELECT id, code, name, contact_name, phone, email, primary_color, secondary_color, logo_path
    FROM clients WHERE id = ?
  `).get(order.client_id);
  const salesInvoice = order.sales_invoice_id === null
    ? null
    : database.prepare(`
      SELECT id, code, kind, total_cents, paid_total_cents, remaining_cents,
        payment_status, status, created_at
      FROM invoices WHERE id = ?
    `).get(order.sales_invoice_id);
  const publicOrder = { ...order };
  delete publicOrder.client_storage_code;
  const preparation = order.production_gate_version === 1
    ? database.prepare(`
      SELECT approved_design_file_id AS designFileId, materials_mode AS materialsMode,
        cut_snapshot_id AS cutSnapshotId
      FROM workshop_production_preparations WHERE order_id = ?
    `).get(order.id)
    : null;
  const approvedPlan = order.production_gate_version === 1 ? approvedCutOffcuts(order, database) : { snapshot: null, offcuts: [] };
  const productionPreparation = order.production_gate_version === 1 ? {
    ...(preparation ?? { designFileId: null, materialsMode: 'unset', cutSnapshotId: approvedPlan.snapshot?.id ?? null }),
    materials: database.prepare(`
      SELECT requirement.material_id AS materialId, requirement.required_quantity AS quantity,
        material.code AS materialCode, material.name AS materialName
      FROM workshop_production_material_requirements requirement
      JOIN materials material ON material.id = requirement.material_id
      WHERE requirement.order_id = ? ORDER BY requirement.material_id
    `).all(order.id),
    offcuts: database.prepare(`SELECT requirement.offcut_id AS offcutId,
        requirement.required_quantity AS quantity, requirement.design_file_id AS designFileId,
        requirement.cut_snapshot_id AS cutSnapshotId, requirement.reservation_id AS reservationId,
        reservation.status AS reservationStatus, offcut.tag_code AS tagCode, offcut.name,
        offcut.material_kind AS materialKind, offcut.dimensions, offcut.valuation_status AS valuationStatus
      FROM workshop_production_offcut_requirements requirement
      JOIN inventory_reservations reservation ON reservation.id = requirement.reservation_id
      JOIN secondary_warehouse_offcuts offcut ON offcut.id = requirement.offcut_id
      WHERE requirement.order_id = ? ORDER BY requirement.offcut_id`).all(order.id),
    plannedOffcuts: approvedPlan.offcuts,
    cutPlanStale: approvedPlan.snapshot?.stale === 1,
  } : null;
  return { ...publicOrder, client, technicians, designFiles, materialConsumption, offcuts, salesInvoice, productionPreparation };
}

export async function saveWorkshopDesign(orderId, file, actorId = null, database = db) {
  const id = positiveId(orderId, 'orderId');
  if (!file?.buffer?.length) throw new HttpError(400, 'A vector design file is required.');
  const order = findWorkshopOrder(id, database);
  if (order.status === 'delivered_archived') throw new HttpError(409, 'Delivered workshop orders are read-only.');
  const extension = extname(file.originalname).toLowerCase();
  if (!DESIGN_EXTENSIONS.has(extension)) throw new HttpError(400, 'Unsupported design extension.');
  const originalName = safeOriginalName(file.originalname);
  const storedPath = `${storageDirectory('Workshop', 'Orders', String(order.id), 'designs')}/${randomUUID()}${extension}`;
  const savedFile = await writeStorageFile(storedPath, file.buffer);
  try {
    const fileId = database.transaction(() => {
      const current = findWorkshopOrder(id, database);
      if (current.status === 'delivered_archived'
          || (current.production_gate_version === 1 && current.status !== 'in_production')) {
        throw new HttpError(409, 'A new design cannot be uploaded after this order has passed production.');
      }
      const result = database.prepare(`
        INSERT INTO workshop_design_files (order_id, original_name, stored_path, extension, byte_size)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, originalName, storedPath, extension, file.buffer.length);
      const newId = Number(result.lastInsertRowid);
      if (current.production_gate_version === 1) {
        database.prepare(`UPDATE workshop_orders SET production_started_at = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`).run(id);
      }
      recordAudit({
        database,
        actorId,
        action: 'design_upload',
        entityType: 'workshop_order',
        entityId: id,
        newValues: { design_file_id: newId, original_name: originalName, stored_path: storedPath },
      });
      return newId;
    })();
    return database.prepare(`
      SELECT id, order_id, original_name, stored_path, extension, byte_size, created_at
      FROM workshop_design_files WHERE id = ?
    `).get(fileId);
  } catch (error) {
    await removeStorageFile(savedFile.absolutePath);
    throw error;
  }
}

export function getWorkshopDesign(fileId, database = db) {
  const id = positiveId(fileId, 'fileId');
  const file = database.prepare(`
    SELECT design.id, design.order_id, design.original_name, design.stored_path,
      design.extension, design.byte_size, order_record.order_code,
      client.storage_code AS client_storage_code
    FROM workshop_design_files design
    JOIN workshop_orders order_record ON order_record.id = design.order_id
    JOIN clients client ON client.id = order_record.client_id
    WHERE design.id = ? AND order_record.deleted_at IS NULL
  `).get(id);
  if (!file) throw new HttpError(404, 'Workshop design file was not found.');
  const canonicalPrefix = `${storageDirectory('Workshop', 'Orders', String(file.order_id), 'designs')}/`;
  const legacyPrefix = `${storageDirectory('clients', file.client_storage_code, 'workshop', file.order_code, 'designs')}/`;
  if (!file.stored_path.startsWith(canonicalPrefix) && !file.stored_path.startsWith(legacyPrefix)) {
    throw new HttpError(403, 'Workshop design is outside its order storage directory.');
  }
  return file;
}

function normalizeOffcuts(input, database) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 100) {
    throw new HttpError(400, 'offcuts must be an array containing at most 100 items.');
  }
  return input.map((value, index) => {
    const offcut = requireObject(value, `offcuts[${index}]`);
    allowOnlyKeys(offcut, ['name', 'dimensions', 'quantity', 'unit', 'materialId']);
    if (typeof offcut.quantity !== 'number' || !Number.isFinite(offcut.quantity) || offcut.quantity <= 0) {
      throw new HttpError(400, `offcuts[${index}].quantity must be a positive number.`);
    }
    const materialId = offcut.materialId === undefined || offcut.materialId === null
      ? null
      : positiveId(offcut.materialId, `offcuts[${index}].materialId`);
    if (materialId !== null && !database.prepare('SELECT 1 FROM materials WHERE id = ? AND active = 1 AND deleted_at IS NULL').get(materialId)) {
      throw new HttpError(400, `offcuts[${index}].materialId must reference an active material.`);
    }
    return {
      name: requireText(offcut.name, `offcuts[${index}].name`, { maxLength: 200 }),
      dimensions: requireText(offcut.dimensions, `offcuts[${index}].dimensions`, { maxLength: 200 }),
      quantity: offcut.quantity,
      unit: requireText(offcut.unit, `offcuts[${index}].unit`, { maxLength: 50 }),
      materialId,
    };
  });
}

export function transitionWorkshopToReady(orderId, input, actorId = null, database = db) {
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input ?? {});
  allowOnlyKeys(body, ['offcuts']);
  const offcuts = normalizeOffcuts(body.offcuts, database);
  database.transaction(() => {
    const order = findWorkshopOrder(id, database);
    if (order.status !== 'in_production') throw new HttpError(409, 'Only in-production workshop orders can be marked ready.');
    if (order.production_gate_version === 1 && !order.production_started_at) {
      throw new HttpError(409, 'Workshop order is waiting for production readiness.');
    }
    if (order.production_gate_version === 1) {
      const latestInspection = database.prepare(`
        SELECT decision FROM workshop_quality_inspections WHERE order_id = ? ORDER BY id DESC LIMIT 1
      `).get(id);
      if (latestInspection?.decision !== 'approved') {
        throw new HttpError(409, 'The latest quality inspection must be approved before the order can move to ready.', {
          apiCode: 'QUALITY_INSPECTION_NOT_APPROVED',
        });
      }
    }
    database.prepare(`
      UPDATE workshop_orders SET status = 'ready', updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(id);
    const insertOffcut = database.prepare(`
      INSERT INTO secondary_warehouse_offcuts
        (material_id, name, dimensions, quantity, unit, origin_workshop_order_id, status)
      VALUES (?, ?, ?, ?, ?, ?, 'available')
    `);
    const createdOffcuts = [];
    for (const offcut of offcuts) {
      const result = insertOffcut.run(
        offcut.materialId,
        offcut.name,
        offcut.dimensions,
        offcut.quantity,
        offcut.unit,
        id,
      );
      createdOffcuts.push(Number(result.lastInsertRowid));
    }
    recordAudit({
      database,
      actorId,
      action: 'ready',
      entityType: 'workshop_order',
      entityId: id,
      oldValues: { status: order.status },
      newValues: { status: 'ready', offcut_ids: createdOffcuts },
    });
    return createdOffcuts;
  }).immediate();
  return getWorkshopOrder(id, database);
}

export function transitionWorkshopToDelivered(orderId, input = {}, actorId = null, database = db) {
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input ?? {});
  allowOnlyKeys(body, ['archiveMonth']);
  const selectedMonth = archiveMonth(body.archiveMonth);
  const invoice = database.transaction(() => {
    const order = findWorkshopOrder(id, database);
    if (order.status !== 'ready') throw new HttpError(409, 'Only ready workshop orders can be delivered and archived.');
    const salesInvoice = insertSalesInvoiceForWorkshopOrder(id, actorId, database);
    database.prepare(`
      UPDATE workshop_orders
      SET status = 'delivered_archived', sales_invoice_id = ?,
        delivered_at = CURRENT_TIMESTAMP, archive_month = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(salesInvoice.id, selectedMonth, id);
    recordAudit({
      database,
      actorId,
      action: 'delivered_archive',
      entityType: 'workshop_order',
      entityId: id,
      oldValues: { status: order.status, delivered_at: order.delivered_at, archive_month: order.archive_month, sales_invoice_id: order.sales_invoice_id },
      newValues: { status: 'delivered_archived', archive_month: selectedMonth, sales_invoice_id: salesInvoice.id, invoice_code: salesInvoice.code },
    });
    return salesInvoice;
  }).immediate();
  return { order: getWorkshopOrder(id, database), invoice };
}
