export function regionKey(value) {
  return String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase('ar');
}

export function hasUniversalAccess(assignedRegions) {
  if (!Array.isArray(assignedRegions) || assignedRegions.length === 0) return true;
  return assignedRegions.some((region) => ['*', 'all', 'الكل'].includes(regionKey(region)));
}

export function parsePhotoList(value) {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function compareArabic(left, right) {
  return left.localeCompare(right, 'ar', { numeric: true, sensitivity: 'base' });
}

export const repRouteQueries = {
  cards: `
    SELECT order_record.id AS order_id, order_record.order_code, order_record.status AS order_status,
      order_record.archived_at,
      card.id AS card_id, card.status AS card_status, card.before_photos_json, card.after_photos_json,
      machine.id AS machine_id, machine.code AS machine_code,
      machine.name_ar AS machine_name_ar, machine.area AS region_name,
      machine.area_name, machine.latitude, machine.longitude, machine.is_location_locked,
      machine.geofence_radius_meters,
      client.name AS client_name, client.address AS client_address
    FROM maintenance_orders order_record
    JOIN maintenance_order_reps assignment
      ON assignment.order_id = order_record.id AND assignment.user_id = ?
    JOIN clients client ON client.id = order_record.client_id
    JOIN maintenance_cards card ON card.order_id = order_record.id
    JOIN machines machine ON machine.id = card.machine_id
    WHERE order_record.deleted_at IS NULL
      AND client.deleted_at IS NULL
      AND card.deleted_at IS NULL
      AND card.status != 'excluded'
      AND machine.active = 1 AND machine.deleted_at IS NULL
      AND order_record.status = 'in_progress'
    ORDER BY machine.area COLLATE NOCASE, machine.code COLLATE NOCASE,
      order_record.created_at DESC, order_record.id DESC, card.id DESC
  `,
  visitReviews: `
    SELECT visit.card_id, visit.rep_user_id, review.status AS review_status, review.review_note, visit.visit_uuid
    FROM rep_visits visit
    JOIN rep_visit_reviews review ON review.visit_id = visit.id
    WHERE visit.card_id IN (SELECT value FROM json_each(?)) AND visit.status = 'completed'
    ORDER BY datetime(visit.created_at) DESC, visit.id DESC
  `,
  latestVisitLines: `
    SELECT visit.card_id, line.reason_id AS reasonId, line.reason_label_snapshot AS label,
      line.quantity, line.unit_snapshot AS unit, line.quantity_provenance AS quantityProvenance
    FROM rep_visits visit JOIN rep_visit_lines line ON line.visit_id = visit.id
    WHERE visit.card_id IN (SELECT value FROM json_each(?)) AND visit.status = 'completed' AND visit.id = (
      SELECT MAX(previous.id) FROM rep_visits previous
      WHERE previous.card_id = visit.card_id AND previous.status = 'completed'
    )
    ORDER BY visit.card_id, line.id
  `,
  legacyCardLines: `
    SELECT card_id, reason_id AS reasonId, reason_label_snapshot AS label,
      quantity, unit_snapshot AS unit, quantity_provenance AS quantityProvenance
    FROM maintenance_card_lines WHERE card_id IN (SELECT value FROM json_each(?)) ORDER BY card_id, id
  `,
  manualReviews: `SELECT card_id, status, review_note FROM maintenance_card_photo_reviews
    WHERE card_id IN (SELECT value FROM json_each(?)) AND status IN ('pending', 'approved', 'reshoot', 'empty')`,
  correctionPendingMachineIds: `
    SELECT DISTINCT machine_id FROM machine_correction_requests
    WHERE status = 'pending' AND request_type = 'machine_identity'
      AND machine_id IN (SELECT value FROM json_each(?))
  `,
  activeWorkByCard: `
    SELECT card_id, rep_user_id, visit_uuid, expires_at_ms FROM rep_machine_work_leases
    WHERE card_id IN (SELECT value FROM json_each(?)) AND expires_at_ms > ?
  `,
};

export function buildRepRoute(rep, cards, { locationRequests, visitReviews, latestVisitLines, legacyCardLines, manualReviewRows, correctionRows, leaseRows }) {
  const assignedRegions = Array.isArray(rep?.assignedRegions) ? rep.assignedRegions : [];
  const isUniversal = hasUniversalAccess(assignedRegions);
  const assignedByKey = new Map(assignedRegions.map((name) => [regionKey(name), name]));

  const latestLocationByCard = new Map();
  for (const request of locationRequests) {
    if (!latestLocationByCard.has(request.cardId)) latestLocationByCard.set(request.cardId, request);
  }

  // Preserve distinguishable historical/default quantities for reshoots.
  // Prefer the most recent representative visit snapshot, then existing card
  // lines; do not create a client-side quantity when neither exists.
  const latestVisitLinesByCard = new Map();
  for (const line of latestVisitLines) {
    const cardId = Number(line.card_id);
    if (!latestVisitLinesByCard.has(cardId)) latestVisitLinesByCard.set(cardId, []);
    latestVisitLinesByCard.get(cardId).push({
      reasonId: Number(line.reasonId), label: line.label, quantity: Number(line.quantity),
      unit: line.unit, quantityProvenance: line.quantityProvenance,
    });
  }
  const legacyLinesByCard = new Map();
  for (const line of legacyCardLines) {
    const cardId = Number(line.card_id);
    if (!legacyLinesByCard.has(cardId)) legacyLinesByCard.set(cardId, []);
    legacyLinesByCard.get(cardId).push({
      reasonId: Number(line.reasonId), label: line.label, quantity: Number(line.quantity),
      unit: line.unit, quantityProvenance: line.quantityProvenance,
    });
  }
  const reviewByCard = new Map();
  for (const visit of visitReviews) {
    if (!reviewByCard.has(Number(visit.card_id))) reviewByCard.set(Number(visit.card_id), visit);
  }
  const manualReviews = new Map(manualReviewRows.map((row) => [Number(row.card_id), row]));
  const correctionPendingMachineIds = new Set(correctionRows.map((row) => Number(row.machine_id)));
  const activeWorkByCard = new Map(leaseRows.map((row) => [Number(row.card_id), row]));

  const regionsByKey = new Map();
  let totalMachines = 0;
  let completed = 0;
  let pendingReview = 0;
  for (const row of cards) {
    const regionName = isUniversal
      ? (row.area_name || row.region_name || 'المنطقة العامة')
      : assignedByKey.get(regionKey(row.region_name));
    const groupKey = regionKey(regionName) || regionKey('المنطقة العامة');
    const beforePhotos = parsePhotoList(row.before_photos_json);
    const afterPhotos = parsePhotoList(row.after_photos_json);
    const manualReview = manualReviews.get(Number(row.card_id));
    const latestVisit = manualReview ? null : reviewByCard.get(Number(row.card_id));
    const correctionPending = correctionPendingMachineIds.has(Number(row.machine_id));
    const activeWork = activeWorkByCard.get(Number(row.card_id));
    // Only the representative who owns the work can see it while it is claimed
    // or after submission. The server still checks the lease on every write.
    if (activeWork && Number(activeWork.rep_user_id) !== Number(rep.id)) continue;
    if (latestVisit && Number(latestVisit.rep_user_id) !== Number(rep.id)) continue;
    const isCompleted = row.order_status === 'archived' || (manualReview
      ? manualReview.status === 'approved' : latestVisit ? latestVisit.review_status === 'approved' : row.card_status === 'completed');
    const reviewStatus = manualReview?.status === 'empty' ? null : manualReview?.status ?? latestVisit?.review_status ?? null;
    const needsReshoot = reviewStatus === 'reshoot';
    const isSubmitted = isCompleted || reviewStatus === 'pending'
      || (!needsReshoot && (row.order_status === 'review' || (!latestVisit && !manualReview && (beforePhotos.length > 0 || afterPhotos.length > 0))));
    const workStatus = isCompleted ? 'done' : isSubmitted ? 'pending_review' : activeWork ? 'in_progress' : 'available';
    if (!regionsByKey.has(groupKey)) regionsByKey.set(groupKey, { regionName, machines: [] });
    regionsByKey.get(groupKey).machines.push({
      machineCode: row.machine_code,
      machineId: Number(row.machine_id),
      arabicName: row.machine_name_ar,
      workOrderId: Number(row.order_id),
      workOrderCode: row.order_code,
      workOrderStatus: row.order_status,
      archivedAt: row.archived_at ?? null,
      clientName: row.client_name,
      address: row.client_address ?? '',
      areaName: row.area_name || row.region_name || 'المنطقة العامة',
      visitRegionName: row.region_name,
      maintenanceLines: latestVisitLinesByCard.get(Number(row.card_id))
        ?? legacyLinesByCard.get(Number(row.card_id)) ?? [],
      isCompleted,
      isSubmitted,
      workStatus,
      workOwnerId: workStatus === 'in_progress' ? Number(activeWork.rep_user_id) : null,
      workVisitUuid: workStatus === 'in_progress' && Number(activeWork.rep_user_id) === Number(rep.id)
        ? activeWork.visit_uuid : null,
      workClaimExpiresAt: workStatus === 'in_progress' && Number(activeWork.rep_user_id) === Number(rep.id)
        ? new Date(Number(activeWork.expires_at_ms)).toISOString() : null,
      reviewStatus: reviewStatus ?? (isSubmitted && !isCompleted ? 'pending' : null),
      reviewNote: needsReshoot ? (manualReview?.review_note ?? latestVisit?.review_note) : null,
      correctionPending,
      locationConfirmation: latestLocationByCard.get(Number(row.card_id)) ?? null,
      approvedLocation: row.is_location_locked === 1 && row.latitude !== null && row.longitude !== null
        ? { latitude: Number(row.latitude), longitude: Number(row.longitude) } : null,
      cardId: Number(row.card_id),
      canVisit: row.order_status !== 'archived' && !isCompleted && !isSubmitted && !correctionPending
        && (!activeWork || Number(activeWork.rep_user_id) === Number(rep.id)),
      latitude: row.latitude === null ? null : Number(row.latitude),
      longitude: row.longitude === null ? null : Number(row.longitude),
      isLocationLocked: Number(row.is_location_locked) === 1,
      geofenceRadiusMeters: Number(row.geofence_radius_meters) || 50,
    });
    totalMachines += 1;
    if (isCompleted) completed += 1;
    if (isSubmitted && !isCompleted) pendingReview += 1;
  }

  const regions = [...regionsByKey.values()]
    .map((region) => ({
      ...region,
      machines: region.machines.sort((left, right) => compareArabic(left.machineCode, right.machineCode)
        || compareArabic(left.workOrderCode, right.workOrderCode)),
    }))
    .sort((left, right) => compareArabic(left.regionName, right.regionName));
  const pending = totalMachines - completed;

  return {
    success: true,
    summary: {
      totalMachines,
      completed,
      pending,
      pendingReview,
      progress: totalMachines ? Math.floor((completed / totalMachines) * 100) : 0,
    },
    regions,
  };
}

