import { createHash } from 'node:crypto';
import { db } from '../../database/connection.js';
import { allowOnlyKeys, HttpError, positiveId, requireObject } from '../http.js';
import { issueMaterial } from '../warehouse/service.js';

function uuidForOperation(value) {
  const bytes = createHash('sha256').update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sourceEntries(inputs) {
  const stock = inputs?.stockSnapshot ?? {};
  return [
    ...(Array.isArray(stock.sources) ? stock.sources : []),
    ...(Array.isArray(stock.sheets) ? stock.sheets : []),
    ...(Array.isArray(stock.remnants) ? stock.remnants : []),
  ];
}

function offcutIdOf(source) {
  const value = source?.sourceId ?? source?.id
    ?? /^OFFCUT-(\d+)$/i.exec(String(source?.barcode ?? ''))?.[1];
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function offcutIssueRequests(snapshot) {
  const inputs = snapshot.payload?.inputs ?? {};
  const actual = snapshot.payload?.plan?.actual;
  if (!actual) return [];
  const sourceInputs = sourceEntries(inputs);
  const profileInputs = Array.isArray(inputs.stockSnapshot?.profiles) ? inputs.stockSnapshot.profiles : [];
  const requests = new Map();

  const addRequest = (planned, source, kind, returns = []) => {
    const offcutId = offcutIdOf(source);
    if (!offcutId) {
      throw new HttpError(409, 'The approved cut plan is missing an offcut identity; recalculate it before execution.', {
        apiCode: 'CUT_PLAN_OFFCUT_IDENTITY_MISSING',
      });
    }
    const units = kind === 'profile' ? 1 : Number(planned.unitsIssued ?? 0);
    if (!Number.isSafeInteger(units) || units < 1) return;
    const rawValue = planned.unitValueCents ?? source.unitValueCents;
    const unitValueCents = rawValue === undefined || rawValue === null ? NaN : Number(rawValue);
    if (!Number.isSafeInteger(unitValueCents) || unitValueCents < 0
        || (unitValueCents === 0 && !String(source.priceReason ?? planned.priceReason ?? '').trim())) {
      throw new HttpError(409, `The approved offcut ${offcutId} has no documented book value; its valuation must be reconciled before issue.`, {
        apiCode: 'CUT_PLAN_OFFCUT_VALUATION_REQUIRED',
      });
    }
    const request = requests.get(offcutId) ?? {
      offcutId,
      tagCode: String(source.tagCode ?? `OFFCUT-${offcutId}`),
      code: String(source.code ?? planned.code ?? ''),
      snapshotDimensions: String(source.snapshotDimensions ?? ''),
      materialKind: String(source.materialKind ?? (kind === 'profile' ? 'profile' : 'sheet')),
      dimensions: source.dimensions ?? null,
      lengthMm: Number(source.lengthMm ?? (kind === 'profile' ? source.profile?.lengthMm : source.dimensions?.heightMm) ?? 0) || null,
      widthMm: Number(source.widthMm ?? source.dimensions?.widthMm ?? 0) || null,
      sectionWidthMm: Number(source.sectionWidthMm ?? source.profile?.sectionWidthMm ?? 0) || null,
      sectionHeightMm: Number(source.sectionHeightMm ?? source.profile?.sectionHeightMm ?? 0) || null,
      sourceWorkshopOrderId: source.sourceWorkshopOrderId ?? null,
      sourceWorkshopOrderCode: source.sourceWorkshopOrderCode ?? null,
      availableQuantity: Number(source.availableQuantity),
      unitValueCents,
      priceReason: source.priceReason ?? planned.priceReason ?? null,
      thicknessMicrons: source.thicknessMicrons ?? null,
      color: source.color ?? null,
      units: 0,
      returns: [],
    };
    if (request.code !== String(source.code ?? planned.code ?? '')
        || request.snapshotDimensions !== String(source.snapshotDimensions ?? '')
        || Number(request.sourceWorkshopOrderId ?? 0) !== Number(source.sourceWorkshopOrderId ?? 0)
        || request.unitValueCents !== unitValueCents || request.materialKind !== String(source.materialKind ?? (kind === 'profile' ? 'profile' : 'sheet'))) {
      throw new HttpError(409, `The approved cut plan contains conflicting snapshots for offcut ${offcutId}; recalculate it.`, {
        apiCode: 'CUT_PLAN_OFFCUT_SNAPSHOT_CONFLICT',
      });
    }
    request.units += units;
    request.returns.push(...returns);
    requests.set(offcutId, request);
  };

  for (const planned of actual.cutPlan?.sources ?? []) {
    if (planned.kind !== 'remnant') continue;
    addRequest(planned, sourceInputs[Number(planned.index)], 'sheet', Array.isArray(planned.remnants) ? planned.remnants : []);
  }
  for (const bar of actual.profilePlan?.bars ?? []) {
    if (bar.sourceType !== 'remnant') continue;
    const source = profileInputs.find((entry) => Number(entry.sourceId ?? entry.id) === Number(bar.sourceId));
    addRequest({ ...bar, unitsIssued: 1 }, source, 'profile');
  }
  return [...requests.values()].sort((a, b) => a.offcutId - b.offcutId);
}

function approvedSnapshotForOrder(orderId, database) {
  const order = database.prepare(`
    SELECT id, order_code, quotation_id, status, inventory_mode, production_gate_version, production_started_at
    FROM workshop_orders WHERE id = ? AND deleted_at IS NULL
  `).get(orderId);
  if (!order) throw new HttpError(404, 'Workshop order was not found.');
  if (!order.quotation_id) throw new HttpError(409, 'This workshop order is not linked to an approved quotation.');
  const snapshot = database.prepare(`
    SELECT id, quotation_id, version_number, stale, override_reason, payload_json
    FROM quotation_cut_snapshots
    WHERE quotation_id = ? AND kind = 'approval'
    ORDER BY version_number DESC LIMIT 1
  `).get(order.quotation_id);
  if (!snapshot) throw new HttpError(409, 'The quotation has no approved cut-plan snapshot to issue.');
  return {
    order,
    snapshot: { ...snapshot, payload: JSON.parse(snapshot.payload_json) },
  };
}

function inventoryIssueOperationExists(operationId, database) {
  return Boolean(database.prepare('SELECT 1 FROM inventory_issue_operations WHERE operation_id = ?').get(operationId));
}

function validateOffcutSnapshot(request, order, database) {
  const live = database.prepare(`
    SELECT offcut.id, offcut.dimensions, offcut.quantity, offcut.unit, offcut.unit_cost_cents, offcut.status,
      offcut.is_scrap, offcut.material_id, offcut.is_customer_owned, offcut.client_id,
      offcut.material_kind, offcut.length_mm, offcut.width_mm, offcut.section_width_mm,
      offcut.section_height_mm, offcut.thickness_microns AS offcut_thickness_microns,
      offcut.color AS offcut_color, offcut.valuation_status, offcut.valuation_reason,
      offcut.origin_workshop_order_id,
      offcut.location, offcut.finish AS offcut_finish, material.code AS material_code,
      material.thickness_microns, material.color, material.finish AS material_finish
    FROM secondary_warehouse_offcuts offcut
    LEFT JOIN materials material ON material.id = offcut.material_id
    WHERE offcut.id = ?
  `).get(request.offcutId);
  const conflict = (message, apiCode = 'CUT_PLAN_OFFCUT_STALE') => {
    throw new HttpError(409, message, { apiCode });
  };
  if (!live || live.status !== 'available' || live.is_scrap === 1) {
    conflict(`Offcut ${request.offcutId} is no longer available; recalculate the cut plan.`);
  }
  if (live.valuation_status !== 'documented' || live.material_kind !== request.materialKind) {
    conflict(`Offcut ${request.offcutId} identity or documented valuation changed; review the preparation.`, 'OFFCUT_REVIEW_REQUIRED');
  }
  if (live.material_code !== request.code
      || !request.snapshotDimensions
      || live.dimensions !== request.snapshotDimensions
      || Number(live.origin_workshop_order_id ?? 0) !== Number(request.sourceWorkshopOrderId ?? 0)
      || Number(live.quantity) !== request.availableQuantity
      || Number(live.unit_cost_cents ?? 0) !== request.unitValueCents) {
    conflict(`Offcut ${request.offcutId} changed after preview; recalculate the cut plan before issue.`);
  }
  if (request.units > Number(live.quantity)) {
    conflict(`Offcut ${request.offcutId} no longer has the approved quantity; recalculate the cut plan.`);
  }
  if (request.thicknessMicrons !== null && request.thicknessMicrons !== undefined
      && Number(live.thickness_microns ?? 0) !== Number(request.thicknessMicrons)) {
    conflict(`Offcut ${request.offcutId} thickness no longer matches the approved material; recalculate the cut plan.`);
  }
  if (request.color !== null && request.color !== undefined
      && String(live.offcut_color ?? live.color ?? '').trim().toLocaleLowerCase() !== String(request.color).trim().toLocaleLowerCase()) {
    conflict(`Offcut ${request.offcutId} color no longer matches the approved material; recalculate the cut plan.`);
  }
  if (request.materialKind === 'sheet'
      && (Number(live.width_mm) !== Number(request.widthMm) || Number(live.length_mm) !== Number(request.lengthMm))) {
    conflict(`Offcut ${request.offcutId} structured dimensions changed after preparation; recalculate the cut plan.`);
  }
  if (request.materialKind === 'profile'
      && (Number(live.length_mm) !== Number(request.lengthMm)
        || Number(live.section_width_mm) !== Number(request.sectionWidthMm)
        || Number(live.section_height_mm) !== Number(request.sectionHeightMm))) {
    conflict(`Profile offcut ${request.offcutId} changed after preparation; recalculate the cut plan.`);
  }
  if (live.material_id === null) conflict(`Offcut ${request.offcutId} has no linked material for the approved cut plan.`);
  return live;
}

function preparationReservation(order, snapshot, request, database) {
  if (order.production_gate_version !== 1) return null;
  return database.prepare(`SELECT requirement.reservation_id, requirement.required_quantity,
      reservation.status, reservation.reserved_quantity,
      reservation.design_file_id, reservation.cut_snapshot_id,
      preparation.approved_design_file_id, preparation.cut_snapshot_id AS preparation_cut_snapshot_id
    FROM workshop_production_offcut_requirements requirement
    JOIN inventory_reservations reservation ON reservation.id = requirement.reservation_id
    JOIN workshop_production_preparations preparation ON preparation.order_id = requirement.order_id
    WHERE requirement.order_id = ? AND requirement.offcut_id = ?
      AND requirement.cut_snapshot_id = ? AND reservation.workshop_order_id = ?
  `).get(order.id, request.offcutId, snapshot.id, order.id);
}

export function getWorkshopCutPlanOffcutStatus(orderId, database = db) {
  const id = positiveId(orderId, 'orderId');
  const orderRow = database.prepare('SELECT id, inventory_mode FROM workshop_orders WHERE id = ? AND deleted_at IS NULL').get(id);
  if (!orderRow) throw new HttpError(404, 'Workshop order was not found.');
  if (orderRow.inventory_mode === 'catalog_only') {
    return {
      orderId: id,
      inventoryMode: 'catalog_only',
      snapshotId: null,
      plannedOffcutCount: 0,
      plannedUnits: 0,
      issuedOffcutCount: 0,
      allIssued: false,
      plannedReturns: [],
      allReturnsMeasured: false,
      allReturnsConfirmed: false,
      returnsAwaitingValuation: false,
      canConfirm: false,
      canConfirmReturns: false,
    };
  }
  const { order, snapshot } = approvedSnapshotForOrder(id, database);
  const requests = offcutIssueRequests(snapshot);
  const operationIds = requests.map((request) => uuidForOperation(`workshop-order:${id}:cut-snapshot:${snapshot.id}:offcut:${request.offcutId}`));
  const issuedCount = operationIds.filter((operationId) => inventoryIssueOperationExists(operationId, database)).length;
  const activeReservations = requests.map((request) => preparationReservation(order, snapshot, request, database));
  const reservationsReady = order.production_gate_version !== 1 || activeReservations.every((reservation, index) => (
    reservation?.status === 'active' && Number(reservation.reserved_quantity) >= requests[index].units
      && Number(reservation.required_quantity) === requests[index].units
      && Number(reservation.cut_snapshot_id) === snapshot.id
      && Number(reservation.preparation_cut_snapshot_id) === snapshot.id
      && Number(reservation.design_file_id) === Number(reservation.approved_design_file_id)
  ));
  const returnOperations = requests.map((request) => database.prepare(`SELECT operation_id FROM workshop_cut_return_operations
    WHERE order_id = ? AND cut_snapshot_id = ? AND source_offcut_id = ?`).get(id, snapshot.id, request.offcutId));
  const allReturnsMeasured = requests.length > 0 && returnOperations.every(Boolean);
  return {
    orderId: id,
    snapshotId: snapshot.id,
    plannedOffcutCount: requests.length,
    plannedUnits: requests.reduce((total, request) => total + request.units, 0),
    issuedOffcutCount: issuedCount,
    allIssued: requests.length > 0 && issuedCount === requests.length,
    plannedReturns: requests.map((request) => ({ offcutId: request.offcutId, tagCode: `OFFCUT-${request.offcutId}`,
      code: request.code, materialKind: request.materialKind, expected: request.returns.map(({ widthMm, heightMm }) => ({ widthMm, heightMm })) })),
    allReturnsMeasured,
    allReturnsConfirmed: allReturnsMeasured,
    returnsAwaitingValuation: allReturnsMeasured,
    canConfirm: requests.length > 0 && issuedCount === 0 && reservationsReady && order.status === 'in_production'
      && (order.production_gate_version !== 1 || Boolean(order.production_started_at)),
    canConfirmReturns: requests.length > 0 && issuedCount === requests.length && !allReturnsMeasured && order.status === 'in_production',
  };
}

export function confirmWorkshopCutPlanOffcuts(orderId, actorId = null, database = db) {
  const id = positiveId(orderId, 'orderId');
  return database.transaction(() => {
    const { order, snapshot } = approvedSnapshotForOrder(id, database);
    if (order.inventory_mode === 'catalog_only') {
      throw new HttpError(409, 'Catalog-only workshop orders cannot consume or return stock.', {
        apiCode: 'CATALOG_ONLY_ORDER_NO_STOCK_MOVEMENTS',
      });
    }
    if (order.status !== 'in_production'
        || (order.production_gate_version === 1 && !order.production_started_at)) {
      throw new HttpError(409, 'Workshop production must be active before confirming the approved cut plan.');
    }
    if (snapshot.stale === 1) {
      throw new HttpError(409, 'The approved cut plan is stale; recalculate and approve it before issue.', {
        apiCode: 'CUT_PLAN_STALE',
      });
    }
    const requests = offcutIssueRequests(snapshot);
    if (!requests.length) {
      throw new HttpError(409, 'The approved cut plan does not include reusable warehouse offcuts.');
    }
    const operationIds = requests.map((request) => uuidForOperation(`workshop-order:${id}:cut-snapshot:${snapshot.id}:offcut:${request.offcutId}`));
    const existingCount = operationIds.filter((operationId) => inventoryIssueOperationExists(operationId, database)).length;
    if (existingCount > 0 && existingCount !== requests.length) {
      throw new HttpError(409, 'A partial cut-plan issue record exists. Reconcile the warehouse movements before retrying.', {
        apiCode: 'CUT_PLAN_OFFCUT_ISSUE_PARTIAL',
      });
    }
    if (existingCount === requests.length) {
      const replayed = requests.map((request, index) => issueMaterial({
        workshopOrderId: id,
        sourceWarehouse: 'secondary',
        offcutId: request.offcutId,
        quantity: request.units,
        notes: `Approved cut snapshot ${snapshot.id} offcut issue.`,
        operationId: operationIds[index],
        reservationId: preparationReservation(order, snapshot, request, database)?.reservation_id ?? undefined,
      }, actorId, database));
      return { success: true, orderId: id, snapshotId: snapshot.id, idempotent: true, issues: replayed, returnedOffcuts: [] };
    }

    const reservations = requests.map((request) => preparationReservation(order, snapshot, request, database));
    if (order.production_gate_version === 1 && reservations.some((reservation, index) => (
      !reservation || reservation.status !== 'active'
        || Number(reservation.required_quantity) !== requests[index].units
        || Number(reservation.reserved_quantity) < requests[index].units
        || Number(reservation.cut_snapshot_id) !== snapshot.id
        || Number(reservation.preparation_cut_snapshot_id) !== snapshot.id
        || Number(reservation.design_file_id) !== Number(reservation.approved_design_file_id)
    ))) {
      throw new HttpError(409, 'The offcut reservation no longer matches the approved drawing and cut-plan version.', {
        apiCode: 'OFFCUT_RESERVATION_STALE',
      });
    }
    const liveOffcuts = requests.map((request) => validateOffcutSnapshot(request, order, database));
    const issues = requests.map((request, index) => issueMaterial({
      workshopOrderId: id,
      sourceWarehouse: 'secondary',
      offcutId: request.offcutId,
      quantity: request.units,
      notes: `Approved cut snapshot ${snapshot.id} offcut issue.`,
      operationId: operationIds[index],
      reservationId: reservations[index]?.reservation_id ?? undefined,
    }, actorId, database));
    return { success: true, orderId: id, snapshotId: snapshot.id, idempotent: false, issues, returnedOffcuts: [] };
  }).immediate();
}

export function confirmWorkshopCutPlanReturns(orderId, input, actorId = null, database = db) {
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['returns']);
  if (!Array.isArray(body.returns)) throw new HttpError(400, 'returns must be an array.');
  const actualReturns = body.returns.map((value, index) => {
    const entry = requireObject(value, `returns[${index}]`);
    allowOnlyKeys(entry, ['offcutId', 'remnants']);
    const offcutId = positiveId(entry.offcutId, `returns[${index}].offcutId`);
    if (!Array.isArray(entry.remnants)) throw new HttpError(400, `returns[${index}].remnants must be an array.`);
    const remnants = entry.remnants.map((raw, remnantIndex) => {
      const remnant = requireObject(raw, `returns[${index}].remnants[${remnantIndex}]`);
      allowOnlyKeys(remnant, ['widthMm', 'heightMm']);
      const widthMm = Number(remnant.widthMm);
      const heightMm = Number(remnant.heightMm);
      if (!Number.isSafeInteger(widthMm) || widthMm < 1 || !Number.isSafeInteger(heightMm) || heightMm < 1) {
        throw new HttpError(400, `returns[${index}].remnants[${remnantIndex}] dimensions must be positive integer millimeters.`);
      }
      return { widthMm, heightMm };
    });
    return { offcutId, remnants };
  }).sort((a, b) => a.offcutId - b.offcutId);
  if (new Set(actualReturns.map((entry) => entry.offcutId)).size !== actualReturns.length) {
    throw new HttpError(400, 'Each source offcut can appear once in returns.');
  }

  return database.transaction(() => {
    const { order, snapshot } = approvedSnapshotForOrder(id, database);
    if (order.inventory_mode === 'catalog_only') {
      throw new HttpError(409, 'Catalog-only workshop orders cannot consume or return stock.', {
        apiCode: 'CATALOG_ONLY_ORDER_NO_STOCK_MOVEMENTS',
      });
    }
    if (order.status !== 'in_production') throw new HttpError(409, 'Workshop production must be active before recording actual cut remnants.');
    if (snapshot.stale === 1) throw new HttpError(409, 'The approved cut plan is stale; refresh it before recording remnants.');
    const requests = offcutIssueRequests(snapshot);
    if (!requests.length || actualReturns.length !== requests.length
        || requests.some((request, index) => request.offcutId !== actualReturns[index].offcutId)) {
      throw new HttpError(409, 'Actual remnant rows must identify every offcut in the approved issue plan.', {
        apiCode: 'CUT_PLAN_RETURN_IDENTITY_MISMATCH',
      });
    }
    const issueIds = requests.map((request) => uuidForOperation(`workshop-order:${id}:cut-snapshot:${snapshot.id}:offcut:${request.offcutId}`));
    if (issueIds.some((operationId) => !inventoryIssueOperationExists(operationId, database))) {
      throw new HttpError(409, 'Issue every reserved offcut before recording its actual remnants.', {
        apiCode: 'CUT_PLAN_OFFCUT_ISSUE_REQUIRED',
      });
    }
    const preparation = database.prepare(`SELECT approved_design_file_id FROM workshop_production_preparations
      WHERE order_id = ?`).get(id);
    const returned = [];
    for (let index = 0; index < requests.length; index += 1) {
      const request = requests[index];
      const actual = actualReturns[index];
      const operationId = uuidForOperation(`workshop-order:${id}:cut-snapshot:${snapshot.id}:actual-return:${request.offcutId}`);
      const payloadSha256 = createHash('sha256').update(JSON.stringify(actual)).digest('hex');
      const existing = database.prepare(`SELECT payload_sha256, response_json FROM workshop_cut_return_operations
        WHERE order_id = ? AND cut_snapshot_id = ? AND source_offcut_id = ?`).get(id, snapshot.id, request.offcutId);
      if (existing) {
        if (existing.payload_sha256 !== payloadSha256) throw new HttpError(409, 'Actual remnants were already recorded with different dimensions.', {
          apiCode: 'CUT_PLAN_RETURN_ALREADY_RECORDED',
        });
        returned.push({ ...JSON.parse(existing.response_json), idempotent: true });
        continue;
      }
      if (request.materialKind !== 'sheet' && actual.remnants.length) {
        throw new HttpError(409, 'This profile remainder has no approved reusable-remnant threshold; record no return until reviewed.');
      }
      const sourceArea = Number(request.widthMm) * Number(request.lengthMm);
      const plannedArea = request.returns.reduce((total, remnant) => total + Number(remnant.widthMm) * Number(remnant.heightMm), 0);
      let actualArea = 0;
      for (const remnant of actual.remnants) {
        if (remnant.widthMm > request.widthMm || remnant.heightMm > request.lengthMm) {
          throw new HttpError(409, `Actual remainder from ${request.tagCode} exceeds the reserved source dimensions.`);
        }
        actualArea += remnant.widthMm * remnant.heightMm;
      }
      if (actualArea > plannedArea || !Number.isSafeInteger(sourceArea) || sourceArea < 1) {
        throw new HttpError(409, `Actual reusable area from ${request.tagCode} exceeds the approved cut plan.`, {
          apiCode: 'CUT_PLAN_RETURN_EXCEEDS_APPROVED_PLAN',
        });
      }
      const live = database.prepare(`SELECT offcut.*, material.code AS material_code,
          material.thickness_microns AS material_thickness_microns, material.color AS material_color,
          material.finish AS material_finish
        FROM secondary_warehouse_offcuts offcut
        LEFT JOIN materials material ON material.id = offcut.material_id WHERE offcut.id = ?`).get(request.offcutId);
      if (!live || live.material_code !== request.code || live.material_kind !== request.materialKind
          || live.valuation_status !== 'documented'
          || Number(live.width_mm ?? 0) !== Number(request.widthMm ?? 0)
          || Number(live.length_mm ?? 0) !== Number(request.lengthMm ?? 0)
          || Number(live.unit_cost_cents ?? 0) !== request.unitValueCents) {
        throw new HttpError(409, `Source ${request.tagCode} changed before actual remnants were confirmed.`, {
          apiCode: 'CUT_PLAN_OFFCUT_STALE',
        });
      }
      const actualRecords = actual.remnants.map((remnant, remnantIndex) => ({
        line: remnantIndex + 1,
        widthMm: remnant.widthMm,
        lengthMm: remnant.heightMm,
        materialKind: 'sheet',
        parentOffcutId: request.offcutId,
        sourceDesignFileId: preparation?.approved_design_file_id ?? null,
        sourceCutSnapshotId: snapshot.id,
        valuationStatus: 'review_required',
      }));
      const response = { orderId: id, snapshotId: snapshot.id, sourceOffcutId: request.offcutId,
        tagCode: request.tagCode, measuredRemnants: actualRecords, actual,
        pendingWarehouseReturn: actualRecords.length > 0,
        valuationStatus: actualRecords.length > 0 ? 'review_required' : 'not_applicable', idempotent: false };
      database.prepare(`INSERT INTO workshop_cut_return_operations
        (operation_id, order_id, cut_snapshot_id, source_offcut_id, payload_sha256, response_json)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(operationId, id, snapshot.id, request.offcutId, payloadSha256, JSON.stringify(response));
      returned.push(response);
    }
    return { success: true, orderId: id, snapshotId: snapshot.id, idempotent: returned.every((entry) => entry.idempotent), results: returned };
  }).immediate();
}
