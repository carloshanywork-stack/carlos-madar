import { validVisitPhotoCounts } from '../../../shared/visit-photo-policy.js';
import { previousTrackingReceipt, persistTrackingPoint, trackingSessionForPoint } from './tracking-ledger.js';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { db } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import { publishOperationsEvent, enqueueOperationsEvent } from '../operations-events.js';
import { allowOnlyKeys, HttpError, optionalText, positiveId, requireObject, requireText } from '../http.js';
import { compressFieldImage } from '../upload.js';
import { withMachineStorageLock } from '../maintenance/deletion-lock.js';
import { resolveMonthDirectory } from '../maintenance/photo-routing.js';
import {
  ensureStorageDirectory,
  getStorageRoot,
  listStorageFiles,
  moveStorageFile,
  removeStorageFile,
  removeStorageDirectory,
  resolveStorageFile,
  storageDirectory,
  writeStorageFile,
} from '../storage.js';

const DEFAULT_TIME_ZONE = 'Africa/Cairo';
const MAX_TRACK_POINT_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_FIELD_CONFIRMATION_ACCURACY_METERS = 100;
// Policy cap for unattended self-approval. Visits beyond the cap stay pending
// for supervisor review; the limit can be tuned per installation.
const DEFAULT_SELF_APPROVAL_DAILY_LIMIT = 20;
const MAX_SELF_APPROVED_VISITS_PER_DAY = (() => {
  const configured = Number(process.env.MADAR_REP_SELF_APPROVAL_DAILY_LIMIT);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_SELF_APPROVAL_DAILY_LIMIT;
})();

function regionKey(value) {
  return String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase('ar');
}

function hasUniversalAccess(assignedRegions) {
  if (!Array.isArray(assignedRegions) || assignedRegions.length === 0) return true;
  return assignedRegions.some((region) => ['*', 'all', 'الكل'].includes(regionKey(region)));
}

function parsePhotoList(value) {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function compareArabic(left, right) {
  return left.localeCompare(right, 'ar', { numeric: true, sensitivity: 'base' });
}

function actionUuid(value, label = 'actionUuid') {
  const uuid = requireText(value, label, { maxLength: 36 }).toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid)) {
    throw new HttpError(400, `${label} must be a valid UUID.`);
  }
  return uuid;
}

function normalizeRepLocation(value, label = 'location') {
  const point = requireObject(value, label);
  allowOnlyKeys(point, ['latitude', 'longitude', 'accuracy', 'updatedAt', 'speed', 'isMock', 'is_mock', 'mocked', 'mock_flag']);
  const { latitude, longitude, accuracy } = point;
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180
    || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000) {
    throw new HttpError(400, `${label} must contain valid latitude, longitude, and accuracy values.`);
  }
  const updatedAt = requireText(point.updatedAt, `${label}.updatedAt`, { maxLength: 64 });
  const captured = new Date(updatedAt);
  if (Number.isNaN(captured.valueOf())) throw new HttpError(400, `${label}.updatedAt must be a valid date and time.`);
  for (const flag of ['isMock', 'is_mock', 'mocked', 'mock_flag']) {
    if (point[flag] !== undefined && typeof point[flag] !== 'boolean') {
      throw new HttpError(400, `${label}.${flag} must be a boolean when provided.`);
    }
  }
  const isMock = point.isMock === true || point.is_mock === true || point.mocked === true || point.mock_flag === true;
  return {
    latitude,
    longitude,
    accuracy,
    ...(point.speed !== undefined && point.speed !== null && typeof point.speed === 'number' && Number.isFinite(point.speed) ? { speed: point.speed } : {}),
    updatedAt: captured.toISOString(),
    ...(isMock ? { isMock: true } : {}),
  };
}

function safeStorageSegment(value, fallback = 'unknown') {
  const cleaned = String(value ?? '').normalize('NFKC').trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .slice(0, 120);
  return cleaned || fallback;
}

export function calculateDistanceMeters(latitude1, longitude1, latitude2, longitude2) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitudeDifference = radians(latitude2 - latitude1);
  const longitudeDifference = radians(longitude2 - longitude1);
  const a = Math.sin(latitudeDifference / 2) ** 2
    + Math.cos(radians(latitude1)) * Math.cos(radians(latitude2)) * Math.sin(longitudeDifference / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function validateMachineGeofence(machine, location) {
  if (!location) throw new HttpError(400, 'يلزم تفعيل GPS وإرسال الموقع الحالي قبل رفع صور الزيارة.');
  const radius = Math.max(1, Number(machine.geofence_radius_meters) || 50);
  if (Number(machine.is_location_locked) !== 1
    || !Number.isFinite(machine.latitude) || !Number.isFinite(machine.longitude)) {
    throw new HttpError(409, 'يلزم تثبيت موقع الماكينة من الإدارة قبل التصوير؛ لا يمكن اعتماد أول زيارة كمرجع جغرافي.');
  }
  const distance = calculateDistanceMeters(location.latitude, location.longitude, machine.latitude, machine.longitude);
  const effectiveDistance = Math.max(0, distance - location.accuracy);
  if (effectiveDistance > radius) {
    throw new HttpError(403, `أنت خارج نطاق الماكينة (المسافة الفعالة: ${Math.round(effectiveDistance)} متر، المسموح: ${radius} متر).`);
  }
  return { distanceMeters: distance, effectiveDistanceMeters: effectiveDistance, radiusMeters: radius };
}

function getTimeZone(database) {
  const configured = database.prepare("SELECT value FROM settings WHERE key = 'timezone'").get()?.value;
  if (typeof configured === 'string' && configured.trim()) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: configured }).format(new Date());
      return configured;
    } catch {
      // A damaged setting should not prevent route sync; use the ERP's default zone.
    }
  }
  return DEFAULT_TIME_ZONE;
}

function getLocalDateParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map(({ type, value }) => [type, Number(value)]));
}

function zonedMidnightUtc({ year, month, day }, timeZone) {
  const desiredUtc = Date.UTC(year, month - 1, day);
  let timestamp = desiredUtc;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  // Correct the UTC guess by the offset observed in the selected business zone.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(timestamp))
      .filter((part) => part.type !== 'literal')
      .map(({ type, value }) => [type, Number(value)]));
    const representedUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const correction = desiredUtc - representedUtc;
    timestamp += correction;
    if (correction === 0) break;
  }
  return new Date(timestamp);
}

function getBusinessDayRange(database, now = new Date()) {
  const timeZone = getTimeZone(database);
  const today = getLocalDateParts(now, timeZone);
  const tomorrowDate = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
  const tomorrow = {
    year: tomorrowDate.getUTCFullYear(),
    month: tomorrowDate.getUTCMonth() + 1,
    day: tomorrowDate.getUTCDate(),
  };
  return {
    start: zonedMidnightUtc(today, timeZone).toISOString(),
    end: zonedMidnightUtc(tomorrow, timeZone).toISOString(),
  };
}

export function getRepTodayRoute(rep, database = db) {
  const assignedRegions = Array.isArray(rep?.assignedRegions) ? rep.assignedRegions : [];
  const isUniversal = hasUniversalAccess(rep?.assignedRegions);
  const assignedByKey = new Map(assignedRegions.map((name) => [regionKey(name), name]));

  const cards = database.prepare(`
    SELECT order_record.id AS order_id, order_record.order_code, order_record.status AS order_status,
      order_record.archived_at,
      card.id AS card_id, card.status AS card_status, card.before_photos_json, card.after_photos_json,
      card.reason_id, card.reason_ids_json,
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
  `).all(rep.id).filter((row) => isUniversal || assignedByKey.has(regionKey(row.region_name)));
  if (!cards.length) {
    return { success: true, summary: { totalMachines: 0, completed: 0, pending: 0, pendingReview: 0, progress: 0 }, regions: [] };
  }
  const routeCardIds = JSON.stringify(cards.map((row) => row.card_id));
  const routeMachineIds = JSON.stringify([...new Set(cards.map((row) => row.machine_id))]);
  const locationRequests = listLocationConfirmations({ repId: rep.id, status: 'all', routeCardIds }, database);
  const latestLocationByCard = new Map();
  for (const request of locationRequests) {
    if (!latestLocationByCard.has(request.cardId)) latestLocationByCard.set(request.cardId, request);
  }

  const visitReviews = database.prepare(`
    SELECT visit.card_id, visit.rep_user_id, review.status AS review_status, review.review_note, visit.visit_uuid
    FROM rep_visits visit
    JOIN rep_visit_reviews review ON review.visit_id = visit.id
    WHERE visit.card_id IN (SELECT value FROM json_each(?)) AND visit.status = 'completed'
    ORDER BY datetime(visit.created_at) DESC, visit.id DESC
  `).all(routeCardIds);
  // Preserve distinguishable historical/default quantities for reshoots.
  // Prefer the most recent representative visit snapshot, then existing card
  // lines; do not create a client-side quantity when neither exists.
  const latestVisitLines = database.prepare(`
    SELECT visit.card_id, line.reason_id AS reasonId, line.reason_label_snapshot AS label,
      line.quantity, line.unit_snapshot AS unit, line.quantity_provenance AS quantityProvenance
    FROM rep_visits visit JOIN rep_visit_lines line ON line.visit_id = visit.id
    WHERE visit.card_id IN (SELECT value FROM json_each(?)) AND visit.status = 'completed' AND visit.id = (
      SELECT MAX(previous.id) FROM rep_visits previous
      WHERE previous.card_id = visit.card_id AND previous.status = 'completed'
    )
    ORDER BY visit.card_id, line.id
  `).all(routeCardIds);
  const latestVisitLinesByCard = new Map();
  for (const line of latestVisitLines) {
    const cardId = Number(line.card_id);
    if (!latestVisitLinesByCard.has(cardId)) latestVisitLinesByCard.set(cardId, []);
    latestVisitLinesByCard.get(cardId).push({
      reasonId: Number(line.reasonId), label: line.label, quantity: Number(line.quantity),
      unit: line.unit, quantityProvenance: line.quantityProvenance,
    });
  }
  const legacyCardLines = database.prepare(`
    SELECT card_id, reason_id AS reasonId, reason_label_snapshot AS label,
      quantity, unit_snapshot AS unit, quantity_provenance AS quantityProvenance
    FROM maintenance_card_lines WHERE card_id IN (SELECT value FROM json_each(?)) ORDER BY card_id, id
  `).all(routeCardIds);
  const legacyLinesByCard = new Map();
  for (const line of legacyCardLines) {
    const cardId = Number(line.card_id);
    if (!legacyLinesByCard.has(cardId)) legacyLinesByCard.set(cardId, []);
    legacyLinesByCard.get(cardId).push({
      reasonId: Number(line.reasonId), label: line.label, quantity: Number(line.quantity),
      unit: line.unit, quantityProvenance: line.quantityProvenance,
    });
  }
  const cardInspectionDetails = database.prepare(`
    SELECT detail.card_id, detail.reason_id AS reasonId, detail.action_type_id AS actionTypeId,
      COALESCE(action.name, detail.action_snapshot, 'غير مسجّل') AS actionName,
      detail.part_snapshot AS part, detail.note
    FROM maintenance_card_inspection_details detail
    LEFT JOIN maintenance_action_types action ON action.id = detail.action_type_id
    WHERE detail.card_id IN (SELECT value FROM json_each(?))
    ORDER BY detail.card_id, detail.id
  `).all(routeCardIds);
  const inspectionDetailsByCard = new Map();
  for (const detail of cardInspectionDetails) {
    const cardId = Number(detail.card_id);
    if (!inspectionDetailsByCard.has(cardId)) inspectionDetailsByCard.set(cardId, []);
    inspectionDetailsByCard.get(cardId).push({
      reasonId: Number(detail.reasonId),
      actionTypeId: detail.actionTypeId === null ? null : Number(detail.actionTypeId),
      actionName: detail.actionName || 'غير مسجّل',
      part: detail.part ?? null,
      note: detail.note ?? null,
    });
  }
  const reviewByCard = new Map();
  for (const visit of visitReviews) {
    if (!reviewByCard.has(Number(visit.card_id))) reviewByCard.set(Number(visit.card_id), visit);
  }
  const manualReviews = new Map(database.prepare(`SELECT card_id, status, review_note FROM maintenance_card_photo_reviews
    WHERE card_id IN (SELECT value FROM json_each(?)) AND status IN ('pending', 'approved', 'reshoot', 'empty')`)
    .all(routeCardIds).map((row) => [Number(row.card_id), row]));
  const correctionPendingMachineIds = new Set(database.prepare(`
    SELECT DISTINCT machine_id FROM machine_correction_requests
    WHERE status = 'pending' AND request_type = 'machine_identity'
      AND machine_id IN (SELECT value FROM json_each(?))
  `).all(routeMachineIds).map((row) => Number(row.machine_id)));
  const activeWorkByCard = new Map(database.prepare(`
    SELECT card_id, rep_user_id, visit_uuid, expires_at_ms FROM rep_machine_work_leases
    WHERE card_id IN (SELECT value FROM json_each(?)) AND expires_at_ms > ?
  `).all(routeCardIds, Date.now()).map((row) => [Number(row.card_id), row]));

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
    const cardReasonIds = parsePhotoList(row.reason_ids_json)
      .map((value) => Number(value))
      .filter((value) => Number.isSafeInteger(value) && value > 0);
    if (!cardReasonIds.length && Number.isSafeInteger(Number(row.reason_id)) && Number(row.reason_id) > 0) {
      cardReasonIds.push(Number(row.reason_id));
    }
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
      reasonIds: [...new Set(cardReasonIds)],
      maintenanceLines: latestVisitLinesByCard.get(Number(row.card_id))
        ?? legacyLinesByCard.get(Number(row.card_id)) ?? [],
      inspectionItems: inspectionDetailsByCard.get(Number(row.card_id)) ?? [],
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

export function claimRepMachineWork(rep, cardIdValue, input, database = db) {
  const cardId = positiveId(cardIdValue, 'cardId');
  const body = requireObject(input, 'work claim');
  allowOnlyKeys(body, ['visitUuid', 'location', 'reclaim']);
  const visitUuid = actionUuid(body.visitUuid, 'visitUuid');
  const location = normalizeRepLocation(body.location);
  const locationAgeMs = Date.now() - Date.parse(location.updatedAt);
  if (location.isMock === true || locationAgeMs > 5 * 60 * 1000 || locationAgeMs < -60 * 1000 || location.accuracy > 120) {
    throw new HttpError(400, 'A recent accurate GPS position is required to start work.');
  }
  const result = database.transaction(() => {
    const route = getRepTodayRoute(rep, database);
    const card = route.regions.flatMap((region) => region.machines)
      .find((machine) => machine.cardId === cardId);
    if (!card) throw new HttpError(403, 'This machine is not on your assigned route.');
    if (!card.canVisit) throw new HttpError(409, 'This machine is already in progress or completed. Refresh the route.');
    const machine = database.prepare(`
      SELECT latitude, longitude, is_location_locked, geofence_radius_meters
      FROM machines WHERE id = ?
    `).get(card.machineId);
    validateMachineGeofence(machine, location);
    recordRepLocationSignal(database, rep.id, location);
    const previous = database.prepare('SELECT * FROM rep_machine_work_leases WHERE card_id = ?').get(cardId);
    const now = Date.now();
    if (previous && previous.expires_at_ms > now) {
      if (Number(previous.rep_user_id) !== Number(rep.id)) {
        throw new HttpError(409, 'Another representative is working on this machine.');
      }
      if (previous.visit_uuid !== visitUuid) {
        const completedOldVisit = database.prepare('SELECT id, status FROM rep_visits WHERE visit_uuid = ?').get(previous.visit_uuid);
        if (completedOldVisit && completedOldVisit.status === 'completed') {
          throw new HttpError(409, 'This machine already has a completed visit.');
        }
        if (body.reclaim !== true) {
          throw new HttpError(409, 'You already have an active work lease on this machine with a different visit UUID.');
        }
      }
    }
    database.prepare(`
      INSERT INTO rep_machine_work_leases (card_id, rep_user_id, visit_uuid, expires_at_ms)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(card_id) DO UPDATE SET rep_user_id = excluded.rep_user_id,
        visit_uuid = excluded.visit_uuid, expires_at_ms = excluded.expires_at_ms,
        updated_at = CURRENT_TIMESTAMP
    `).run(cardId, rep.id, visitUuid, now + 30 * 60 * 1000);
    const recipients = database.prepare(`
      SELECT user_id FROM maintenance_order_reps WHERE order_id = ?
    `).all(card.workOrderId).map((row) => Number(row.user_id));
    if (!(previous && Number(previous.rep_user_id) === Number(rep.id) && previous.visit_uuid === visitUuid && previous.expires_at_ms > now)) {
      enqueueOperationsEvent('rep.machine.work-started', { userId: rep.id, cardId, recipientUserIds: recipients }, database);
    }
    return {
      success: true, status: 'in_progress', cardId, visitUuid,
      expiresAt: new Date(now + 30 * 60 * 1000).toISOString(),
      recipientUserIds: recipients,
      idempotent: Boolean(previous && Number(previous.rep_user_id) === Number(rep.id)
        && previous.visit_uuid === visitUuid && previous.expires_at_ms > now)
    };
  }).immediate();
  return result;
}

export function releaseRepMachineWork(rep, cardIdValue, input, database = db) {
  const cardId = positiveId(cardIdValue, 'cardId');
  const body = requireObject(input, 'work release');
  allowOnlyKeys(body, ['visitUuid']);
  const visitUuid = actionUuid(body.visitUuid, 'visitUuid');
  return database.transaction(() => {
    const current = database.prepare('SELECT rep_user_id, visit_uuid FROM rep_machine_work_leases WHERE card_id = ?').get(cardId);
    if (!current || Number(current.rep_user_id) !== Number(rep.id) || current.visit_uuid !== visitUuid) {
      return { success: true, released: false, recipientUserIds: [] };
    }
    const recipients = database.prepare(`
      SELECT assignment.user_id FROM maintenance_order_reps assignment
      JOIN maintenance_cards card ON card.order_id = assignment.order_id
      WHERE card.id = ?
    `).all(cardId).map((row) => Number(row.user_id));
    database.prepare('DELETE FROM rep_machine_work_leases WHERE card_id = ?').run(cardId);
    enqueueOperationsEvent('rep.machine.work-ended', { userId: rep.id, cardId, recipientUserIds: recipients }, database);
    return { success: true, released: true, recipientUserIds: recipients };
  }).immediate();
}

function normalizeVisitInput(input) {
  const body = requireObject(input, 'visit');
  allowOnlyKeys(body, [
    'visitUuid', 'cardId', 'machineCode', 'regionName', 'machineCondition', 'reasonIds', 'maintenanceLines', 'inspectionItems', 'notes',
    'capturedAt', 'beforeCapturedAt', 'afterCapturedAt', 'location', 'photoPolicyVersion',
  ]);
  const visitUuid = requireText(body.visitUuid, 'visitUuid', { maxLength: 36 });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(visitUuid)) {
    throw new HttpError(400, 'visitUuid must be a valid UUID.');
  }
  const cardId = positiveId(body.cardId, 'cardId');
  const machineCode = requireText(body.machineCode, 'machineCode', { maxLength: 64 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(machineCode)) {
    throw new HttpError(400, 'machineCode contains unsupported characters.');
  }
  const regionName = requireText(body.regionName, 'regionName', { maxLength: 160 });
  const machineCondition = body.machineCondition ?? 'working';
  if (!['working', 'faulty', 'preventive_maintenance'].includes(machineCondition)) {
    throw new HttpError(400, 'machineCondition must be working, faulty, or preventive_maintenance.');
  }
  let explicitReasonIds = [];
  if (body.reasonIds !== undefined && body.reasonIds !== null) {
    if (!Array.isArray(body.reasonIds) || body.reasonIds.length > 50) {
      throw new HttpError(400, 'reasonIds must be an array containing at most 50 reason IDs.');
    }
    explicitReasonIds = body.reasonIds.map((id, index) => positiveId(id, `reasonIds[${index}]`));
  }
  let maintenanceLines = [];
  if (body.maintenanceLines !== undefined) {
    if (!Array.isArray(body.maintenanceLines)) throw new HttpError(400, 'maintenanceLines must be an array.');
    const seenLineReasons = new Set();
    maintenanceLines = body.maintenanceLines.map((rawLine, index) => {
      const line = requireObject(rawLine, `maintenanceLines[${index}]`);
      // Existing Android APKs send unit as catalog/display metadata. The server
      // snapshots the configured reason unit below, so omit this hint from the
      // canonical visit payload/hash while remaining backward compatible.
      allowOnlyKeys(line, ['reasonId', 'quantity', 'unit']);
      const reasonId = positiveId(line.reasonId, `maintenanceLines[${index}].reasonId`);
      if (seenLineReasons.has(reasonId)) throw new HttpError(400, `Duplicate maintenance line for reason ${reasonId}.`);
      seenLineReasons.add(reasonId);
      if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
        throw new HttpError(400, `maintenanceLines[${index}].quantity must be a positive whole number.`);
      }
      return { reasonId, quantity: line.quantity };
    });
    maintenanceLines.sort((left, right) => left.reasonId - right.reasonId);
  }
  let inspectionItems;
  if (body.inspectionItems !== undefined) {
    if (!Array.isArray(body.inspectionItems) || body.inspectionItems.length > 50) {
      throw new HttpError(400, 'inspectionItems must be an array containing at most 50 items.');
    }
    const seenInspectionReasons = new Set();
    inspectionItems = body.inspectionItems.map((rawItem, index) => {
      const item = requireObject(rawItem, `inspectionItems[${index}]`);
      allowOnlyKeys(item, ['reasonId', 'actionTypeId', 'part', 'note']);
      const reasonId = positiveId(item.reasonId, `inspectionItems[${index}].reasonId`);
      if (seenInspectionReasons.has(reasonId)) {
        throw new HttpError(400, `Duplicate inspection item for reason ${reasonId}.`);
      }
      seenInspectionReasons.add(reasonId);
      const actionTypeId = item.actionTypeId === undefined || item.actionTypeId === null || item.actionTypeId === ''
        ? null : positiveId(item.actionTypeId, `inspectionItems[${index}].actionTypeId`);
      const part = item.part === undefined || item.part === null
        ? null : optionalText(item.part, `inspectionItems[${index}].part`, { maxLength: 200 });
      const note = item.note === undefined || item.note === null
        ? null : optionalText(item.note, `inspectionItems[${index}].note`, { maxLength: 3000 });
      return { reasonId, actionTypeId, part, note };
    });
    inspectionItems.sort((left, right) => left.reasonId - right.reasonId);
  }
  const reasonIds = [
    ...new Set([
      ...explicitReasonIds,
      ...maintenanceLines.map((line) => line.reasonId),
      ...(inspectionItems ?? []).map((item) => item.reasonId),
    ]),
  ];
  const notes = optionalText(body.notes, 'notes', { maxLength: 10000 });
  const capturedAt = requireText(body.capturedAt, 'capturedAt', { maxLength: 64 });
  const capturedDate = new Date(capturedAt);
  if (Number.isNaN(capturedDate.valueOf())) throw new HttpError(400, 'capturedAt must be a valid date and time.');

  const location = body.location === undefined || body.location === null
    ? null
    : normalizeRepLocation(body.location);

  return {
    ...(body.photoPolicyVersion === undefined ? {} : { photoPolicyVersion: body.photoPolicyVersion }),
    visitUuid: visitUuid.toLowerCase(),
    cardId,
    machineCode,
    regionName,
    machineCondition,
    reasonIds,
    maintenanceLines,
    ...(inspectionItems === undefined ? {} : { inspectionItems }),
    notes,
    capturedAt: capturedDate.toISOString(),
    beforeCapturedAt: parseCapturedTimestamps(body.beforeCapturedAt, capturedDate, 'beforeCapturedAt'),
    afterCapturedAt: parseCapturedTimestamps(body.afterCapturedAt, capturedDate, 'afterCapturedAt', { optional: true }),
    location,
  };
}

function parseCapturedTimestamps(value, fallback, field, { optional = false } = {}) {
  const values = value === undefined || value === null || value === ''
    ? (optional ? [] : [fallback.toISOString()])
    : Array.isArray(value) ? value : [value];
  if (values.length > 20) throw new HttpError(400, `${field} must contain no more than twenty timestamps.`);
  if (!values.length && !optional) throw new HttpError(400, `${field} must include a timestamp for every photo.`);
  return values.map((item, index) => {
    const text = requireText(item, `${field}[${index}]`, { maxLength: 64 });
    const date = new Date(text);
    if (Number.isNaN(date.valueOf())) throw new HttpError(400, `${field}[${index}] must be a valid date and time.`);
    return date.toISOString();
  });
}

async function prepareVisitImage(file, label) {
  const imageBuffer = file?.buffer?.length ? file.buffer
    : typeof file?.path === 'string' ? await readFile(file.path) : null;
  if (!imageBuffer?.length) throw new HttpError(400, `A ${label} photo is required.`);
  try {
    const compressed = await compressFieldImage(imageBuffer);
    if (!['jpeg', 'webp'].includes(compressed.format)) {
      throw new HttpError(400, `${label} photo must be a valid JPEG or WebP image.`);
    }
    return compressed.buffer;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, `${label} photo could not be decoded.`);
  }
}

function visitPhotoFiles(files, phase) {
  const plural = files?.[`${phase}Photos`];
  if (Array.isArray(plural)) return plural;
  const singular = files?.[`${phase}Photo`];
  if (Array.isArray(singular)) return singular;
  return singular ? [singular] : [];
}

async function visitPayloadHash(repId, visit, beforePhotos, afterPhotos) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify({ repId, ...visit }));
  for (const [phase, photos] of [['before', beforePhotos], ['after', afterPhotos]]) {
    hash.update(`\0${phase}:${photos.length}\0`);
    for (const [index, photo] of photos.entries()) {
      const size = Number(photo.size ?? photo.buffer?.length);
      if (!Number.isSafeInteger(size) || size < 1) throw new HttpError(400, `${phase} photo ${index + 1} is empty or invalid.`);
      hash.update(`\0${phase}:${index}:${size}\0`);
      if (photo.buffer?.length) {
        hash.update(photo.buffer);
      } else if (typeof photo.path === 'string') {
        for await (const chunk of createReadStream(photo.path)) hash.update(chunk);
      } else {
        throw new HttpError(400, `${phase} photo ${index + 1} is missing.`);
      }
    }
  }
  return hash.digest('hex');
}

function visitResult(row, database = db, { idempotent = false, processing = false } = {}) {
  if (processing) {
    return { success: false, status: 'processing', visitUuid: row.visit_uuid, retryAfterMs: 1500 };
  }
  const review = database.prepare(`SELECT status, review_source, reason_codes_json
    FROM rep_visit_reviews WHERE visit_id = ?`).get(row.id);
  const reviewStatus = review?.status ?? 'pending';
  let reasonCodes = [];
  try {
    const parsed = JSON.parse(review?.reason_codes_json ?? '[]');
    if (Array.isArray(parsed)) reasonCodes = parsed.filter((value) => typeof value === 'string');
  } catch { /* Legacy rows may not have a reason-code payload. */ }
  const photoCounts = database.prepare(`
    SELECT phase, COUNT(*) AS count FROM rep_visit_photos WHERE visit_id = ? GROUP BY phase
  `).all(row.id);
  const counts = Object.fromEntries(photoCounts.map((item) => [item.phase, Number(item.count)]));
  const maintenanceLines = database.prepare(`SELECT reason_id AS reasonId,
      reason_label_snapshot AS label, category_snapshot AS category,
      action_meaning_snapshot AS actionMeaning, quantity, unit_snapshot AS unit,
      quantity_provenance AS quantityProvenance
    FROM rep_visit_lines WHERE visit_id = ? ORDER BY id`).all(row.id).map((line) => ({
    ...line, reasonId: Number(line.reasonId), quantity: Number(line.quantity),
  }));
  const inspectionItems = database.prepare(`SELECT reason_id AS reasonId,
      reason_label_snapshot AS reasonLabel, category_snapshot AS category,
      category_group_id AS categoryGroupId, action_type_id AS actionTypeId,
      action_snapshot AS actionName, part_snapshot AS part, note
    FROM rep_visit_inspection_details WHERE visit_id = ? ORDER BY id`).all(row.id).map((item) => ({
    ...item,
    reasonId: Number(item.reasonId),
    categoryGroupId: item.categoryGroupId === null ? null : Number(item.categoryGroupId),
    actionTypeId: item.actionTypeId === null ? null : Number(item.actionTypeId),
  }));
  return {
    success: true,
    status: repFacingReviewStatus(reviewStatus),
    visitUuid: row.visit_uuid,
    cardId: Number(row.card_id),
    workOrderId: Number(row.order_id),
    machineCode: row.machine_code,
    reviewSource: review?.review_source ?? 'supervisor',
    reasonCodes,
    beforePhotoCount: counts.before ?? 0,
    afterPhotoCount: counts.after ?? 0,
    maintenanceLines,
    inspectionItems,
    idempotent,
  };
}

function repFacingReviewStatus(reviewStatus) {
  return reviewStatus === 'approved' ? 'approved' : reviewStatus === 'reshoot' ? 'reshoot_requested' : 'pending_review';
}

/**
 * Review decision for one uploaded visit, scoped to the authenticated representative.
 * A visit belonging to another representative is indistinguishable from a missing one.
 */
export function getRepVisitReviewStatus(rep, visitUuidInput, database = db) {
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  const visitUuid = String(visitUuidInput ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visitUuid)) {
    throw new HttpError(404, 'Visit was not found.');
  }
  const row = database.prepare(`
    SELECT visit.visit_uuid, visit.status AS visit_status,
      review.status AS review_status, review.review_source,
      review.review_note, review.reviewed_at
    FROM rep_visits visit
    LEFT JOIN rep_visit_reviews review ON review.visit_id = visit.id
    WHERE visit.visit_uuid = ? AND visit.rep_user_id = ?
  `).get(visitUuid, rep.id);
  if (!row) throw new HttpError(404, 'Visit was not found.');
  return {
    success: true,
    visitUuid: row.visit_uuid,
    status: row.visit_status === 'receiving' ? 'processing'
      : row.visit_status === 'failed' ? 'failed'
      : repFacingReviewStatus(row.review_status),
    reviewSource: row.review_status ? (row.review_source ?? 'supervisor') : null,
    reviewNote: row.review_note ?? null,
    reviewedAt: row.reviewed_at ?? null,
  };
}

function findVisit(visitUuid, database) {
  return database.prepare('SELECT * FROM rep_visits WHERE visit_uuid = ?').get(visitUuid);
}

function requireVisitOwner(existing, repId, payloadHash) {
  if (Number(existing.rep_user_id) !== Number(repId) || existing.payload_sha256 !== payloadHash) {
    throw new HttpError(409, 'This visit UUID was already used with different content.');
  }
}

function assertNoPendingMachineCorrectionRename(database) {
  if (database.prepare('SELECT 1 FROM machine_correction_rename_operations LIMIT 1').get()) {
    throw new HttpError(409, 'A machine-folder recovery is pending. Restart the server before uploading field visits.');
  }
}

function findRepVisitCard(rep, visit, database) {
  const card = database.prepare(`
    SELECT card.id AS card_id, card.order_id, card.machine_id, card.before_photos_json,
      card.after_photos_json, card.reason_id, card.reason_ids_json, card.notes AS card_notes,
      card.status AS card_status, order_record.order_code, order_record.area AS order_area,
      order_record.status AS order_status,
      client.code AS client_code, client.deleted_at AS client_deleted_at,
       machine.code AS machine_code, machine.name_ar AS machine_name_ar, machine.area AS machine_area,
       machine.area_name, machine.latitude, machine.longitude, machine.is_location_locked,
       machine.geofence_radius_meters, machine.active AS machine_active,
       machine.deleted_at AS machine_deleted_at,
       EXISTS (SELECT 1 FROM machine_correction_requests correction
         WHERE correction.machine_id = machine.id AND correction.status = 'pending'
           AND correction.request_type = 'machine_identity') AS correction_pending
    FROM maintenance_cards card
    JOIN maintenance_orders order_record ON order_record.id = card.order_id
    JOIN clients client ON client.id = order_record.client_id
    JOIN machines machine ON machine.id = card.machine_id
    WHERE card.id = ? AND card.deleted_at IS NULL AND order_record.deleted_at IS NULL
  `).get(visit.cardId);
  if (!card || card.client_deleted_at || card.machine_deleted_at || !card.machine_active
    || card.card_status === 'excluded' || card.order_status === 'archived' || card.order_status === 'review') {
    throw new HttpError(409, 'This machine visit is no longer available on the active route.');
  }
  if (card.correction_pending) {
    throw new HttpError(409, 'A wrong-machine report is awaiting administrator review. Visits stay paused until it is resolved.');
  }
  if (!database.prepare(`
    SELECT 1 FROM maintenance_order_reps WHERE order_id = ? AND user_id = ?
  `).get(card.order_id, rep.id)) {
    throw new HttpError(403, 'This work order is not assigned to your account.');
  }
  if (!hasUniversalAccess(rep.assignedRegions)) {
    const assigned = new Set(rep.assignedRegions.map(regionKey));
    if (!assigned.has(regionKey(card.machine_area))) {
      throw new HttpError(403, 'This machine is outside your assigned regions.');
    }
  }
  const orderAreas = String(card.order_area ?? '').split(/[،,]/).map(regionKey).filter(Boolean);
  if (orderAreas.length && !orderAreas.includes(regionKey(card.machine_area))) {
    throw new HttpError(403, 'This machine is outside the work order regions.');
  }
  const submittedRegion = regionKey(visit.regionName);
  // Older Android clients saved the route's display area in their offline queue.
  const matchesRegion = submittedRegion === regionKey(card.machine_area)
    || (Boolean(card.area_name) && submittedRegion === regionKey(card.area_name));
  if (!matchesRegion
    || visit.machineCode.normalize('NFKC').toLocaleLowerCase('en-US')
    !== card.machine_code.normalize('NFKC').toLocaleLowerCase('en-US')) {
    throw new HttpError(409, 'The selected machine changed since this route was downloaded. Refresh the route and try again.');
  }
  if (visit.reasonIds.length) {
    const placeholders = visit.reasonIds.map(() => '?').join(',');
    const rows = database.prepare(`SELECT id, active FROM maintenance_reasons WHERE id IN (${placeholders})`)
      .all(...visit.reasonIds);
    const activeIds = new Set(rows.filter((row) => row.active).map((row) => Number(row.id)));
    if (visit.reasonIds.some((id) => !activeIds.has(id))) {
      throw new HttpError(409, 'One or more selected maintenance reasons are no longer active. Refresh the reasons and try again.');
    }
  }
  const actionIds = [...new Set((visit.inspectionItems ?? [])
    .map((item) => item.actionTypeId)
    .filter((id) => id !== null))];
  if (actionIds.length) {
    const placeholders = actionIds.map(() => '?').join(',');
    const activeActions = new Set(
      database.prepare(`SELECT id FROM maintenance_action_types WHERE active = 1 AND id IN (${placeholders})`)
        .all(...actionIds)
        .map((row) => Number(row.id)),
    );
    if (actionIds.some((id) => !activeActions.has(id))) {
      throw new HttpError(409, 'One or more selected maintenance actions are no longer active. Refresh and try again.');
    }
  }
  const configuredReasons = visit.reasonIds.length
    ? database.prepare(`SELECT id, name, category, action_meaning, is_countable, unit
      FROM maintenance_reasons WHERE id IN (${visit.reasonIds.map(() => '?').join(',')})`).all(...visit.reasonIds)
    : [];
  const countableIds = new Set(configuredReasons.filter((reason) => reason.is_countable).map((reason) => Number(reason.id)));
  const submittedIds = new Set(visit.maintenanceLines.map((line) => line.reasonId));
  for (const line of visit.maintenanceLines) {
    if (!countableIds.has(line.reasonId)) throw new HttpError(400, `Reason ${line.reasonId} is not a selected countable maintenance item.`);
  }
  for (const reasonId of countableIds) {
    if (!submittedIds.has(reasonId)) {
      throw new HttpError(visit.maintenanceLines.length ? 400 : 426,
        `This maintenance reason requires an explicitly entered quantity. Update the application and provide a quantity for reason ${reasonId}.`,
        { apiCode: visit.maintenanceLines.length ? 'MAINTENANCE_QUANTITY_REQUIRED' : 'MAINTENANCE_STRUCTURED_LINES_REQUIRED' });
    }
  }
  if (Number(card.is_location_locked) !== 1
    || !Number.isFinite(card.latitude) || !Number.isFinite(card.longitude)) {
    const pendingConfirmation = database.prepare(`
      SELECT 1 FROM machine_correction_requests
      WHERE machine_id = ? AND request_type = 'location_confirmation' AND status = 'pending'
      LIMIT 1
    `).get(card.machine_id);
    if (!pendingConfirmation) {
      throw new HttpError(409, 'يلزم تثبيت موقع الماكينة قبل رفع صور الزيارة.');
    }
  }
  return card;
}

function evaluateSelfApproval(repId, visit, machine, beforePhotos, afterPhotos, database) {
  const reasons = [];
  const representative = database.prepare(`SELECT can_self_approve_visits FROM users
    WHERE id = ? AND role = 'rep' AND active = 1 AND deleted_at IS NULL`).get(repId);
  if (Number(representative?.can_self_approve_visits) !== 1) {
    reasons.push('PERMISSION_DISABLED');
  } else {
    const { start: dayStart, end: dayEnd } = getBusinessDayRange(database);
    const selfApprovedToday = database.prepare(`
      SELECT COUNT(*) AS count
      FROM rep_visit_reviews review
      JOIN rep_visits visit ON visit.id = review.visit_id
      WHERE visit.rep_user_id = ? AND review.status = 'approved'
        AND review.review_source = 'self_approval'
        AND review.reviewed_at >= ? AND review.reviewed_at < ?
    `).get(repId, dayStart, dayEnd).count;
    if (selfApprovedToday >= MAX_SELF_APPROVED_VISITS_PER_DAY) reasons.push('DAILY_LIMIT');
  }

  if (Number(machine.is_location_locked) !== 1
    || !Number.isFinite(machine.latitude) || !Number.isFinite(machine.longitude)) {
    reasons.push('MACHINE_LOCATION_NOT_CONFIRMED');
  }

  const location = visit.location;
  if (!location) {
    reasons.push('GPS_UNAVAILABLE');
  } else {
    const ageMs = Date.now() - Date.parse(location.updatedAt);
    if (ageMs > 5 * 60 * 1000 || ageMs < -60 * 1000) reasons.push('STALE_FIX');
    if (location.accuracy > MAX_FIELD_CONFIRMATION_ACCURACY_METERS) reasons.push('GPS_INACCURATE');
    // This is a conservative client-reported signal, not Android hardware attestation.
    if (location.isMock === true) reasons.push('MOCK_LOCATION');
    if (Number(machine.is_location_locked) === 1
      && Number.isFinite(machine.latitude) && Number.isFinite(machine.longitude)) {
      const distance = calculateDistanceMeters(location.latitude, location.longitude, machine.latitude, machine.longitude);
      const effectiveDistance = Math.max(0, distance - location.accuracy);
      const radius = Math.max(1, Number(machine.geofence_radius_meters) || 50);
      if (effectiveDistance > radius) {
        const machineId = machine.machine_id ?? machine.id;
        const hasLocationException = database.prepare(`
          SELECT 1 FROM rep_machine_location_change_requests
          WHERE machine_id = ? AND (visit_uuid = ? OR action_uuid = ?)
          LIMIT 1
        `).get(machineId, visit.visitUuid, visit.visitUuid);
        if (hasLocationException) {
          reasons.push('LOCATION_EXCEPTION_PENDING');
        } else {
          reasons.push('OUTSIDE_GEOFENCE');
        }
      }
    }
  }

  if (!validVisitPhotoCounts(visit.photoPolicyVersion, beforePhotos.length, afterPhotos.length)) {
    reasons.push('REQUIRED_PHOTOS_MISSING');
  }
  return [...new Set(reasons)];
}

function findAssignedRepMachine(rep, machineId, cardId, database) {
  const id = positiveId(machineId, 'machineId');
  const selectedCardId = positiveId(cardId, 'cardId');
  const machine = database.prepare(`
    SELECT machine.id AS machine_id, machine.code AS machine_code, machine.name_ar AS machine_name_ar,
      machine.area AS machine_area, machine.area_name, machine.latitude, machine.longitude,
      machine.is_location_locked, machine.geofence_radius_meters, machine.active AS machine_active,
      machine.deleted_at AS machine_deleted_at,
      EXISTS (SELECT 1 FROM machine_correction_requests correction
        WHERE correction.machine_id = machine.id AND correction.status = 'pending'
          AND correction.request_type = 'machine_identity') AS correction_pending,
      card.id AS card_id, card.order_id,
      card.status AS card_status, card.deleted_at AS card_deleted_at,
      order_record.order_code, order_record.area AS order_area, order_record.status AS order_status,
      order_record.deleted_at AS order_deleted_at, client.deleted_at AS client_deleted_at
    FROM machines machine
    JOIN maintenance_cards card ON card.machine_id = machine.id
    JOIN maintenance_orders order_record ON order_record.id = card.order_id
    JOIN clients client ON client.id = order_record.client_id
    WHERE machine.id = ? AND card.id = ?
  `).get(id, selectedCardId);
  if (!machine || machine.machine_active !== 1 || machine.machine_deleted_at !== null
    || machine.card_deleted_at !== null || machine.card_status === 'excluded'
    || machine.order_deleted_at !== null || machine.order_status === 'archived' || machine.order_status === 'review' || machine.client_deleted_at !== null) {
    throw new HttpError(409, 'This machine is no longer available on the active route. Refresh the route and try again.');
  }
  if (machine.correction_pending) {
    throw new HttpError(409, 'A wrong-machine report is awaiting administrator review. This machine is paused until the review is complete.');
  }
  if (!database.prepare('SELECT 1 FROM maintenance_order_reps WHERE order_id = ? AND user_id = ?')
    .get(machine.order_id, rep.id)) {
    throw new HttpError(403, 'This work order is not assigned to your account.');
  }
  if (!hasUniversalAccess(rep.assignedRegions)) {
    const assigned = new Set(rep.assignedRegions.map(regionKey));
    if (!assigned.has(regionKey(machine.machine_area))) {
      throw new HttpError(403, 'This machine is outside your assigned regions.');
    }
  }
  const orderAreas = String(machine.order_area ?? '').split(/[،,]/).map(regionKey).filter(Boolean);
  if (orderAreas.length && !orderAreas.includes(regionKey(machine.machine_area))) {
    throw new HttpError(403, 'This machine is outside the work order regions.');
  }
  return machine;
}

function actionPayloadHash(payload, evidenceBuffer = null) {
  const hash = createHash('sha256').update(JSON.stringify(payload));
  if (evidenceBuffer?.length) hash.update('\0evidence\0').update(evidenceBuffer);
  return hash.digest('hex');
}

function requireSameAction(existing, repId, machineId, payloadHash) {
  if (Number(existing.rep_user_id) !== Number(repId)
    || Number(existing.machine_id) !== Number(machineId)
    || existing.payload_sha256 !== payloadHash) {
    throw new HttpError(409, 'This action UUID was already used with different content.');
  }
}

function mapConfirmedMachine(row) {
  return {
    id: Number(row.id),
    machine_id: Number(row.id),
    code: row.code,
    latitude: row.latitude === null ? null : Number(row.latitude),
    longitude: row.longitude === null ? null : Number(row.longitude),
    is_location_locked: Number(row.is_location_locked),
    geofence_radius_meters: Number(row.geofence_radius_meters) || 50,
    area_name: row.area_name,
  };
}

/** An assigned representative can lock a machine's first, previously empty GPS position (or queue stale offline captures for supervisor review). */
export function confirmRepMachineLocation(rep, machineId, input, database = db) {
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  const body = requireObject(input);
  allowOnlyKeys(body, ['actionUuid', 'cardId', 'location', 'allowPendingReview']);
  if (body.allowPendingReview !== undefined && typeof body.allowPendingReview !== 'boolean') {
    throw new HttpError(400, 'allowPendingReview must be a boolean when provided.');
  }
  const allowPendingReview = body.allowPendingReview === true;
  const uuid = actionUuid(body.actionUuid);
  const cardId = positiveId(body.cardId, 'cardId');
  const location = normalizeRepLocation(body.location);
  if (location.isMock === true) throw new HttpError(400, 'Mocked GPS locations cannot confirm a machine position.');
  if (location.accuracy > MAX_FIELD_CONFIRMATION_ACCURACY_METERS) {
    throw new HttpError(400, `GPS accuracy must be ${MAX_FIELD_CONFIRMATION_ACCURACY_METERS} metres or better before confirming a machine location.`);
  }
  const id = positiveId(machineId, 'machineId');
  const payloadHash = actionPayloadHash({ repId: Number(rep.id), machineId: id, cardId, location });
  const existing = database.prepare(`SELECT id, action_uuid, rep_user_id, machine_id, payload_sha256
    FROM machine_correction_requests WHERE action_uuid = ?`).get(uuid);
  if (existing) {
    const request = database.prepare(`SELECT id, request_type, status FROM machine_correction_requests WHERE action_uuid = ?`).get(uuid);
    if (request.request_type !== 'location_confirmation') {
      throw new HttpError(409, 'This action UUID was already used for a different machine correction.');
    }
    requireSameAction(existing, rep.id, id, payloadHash);
    const machine = database.prepare('SELECT id, code, latitude, longitude, is_location_locked, geofence_radius_meters, area_name FROM machines WHERE id = ?').get(id);
    if (!machine) throw new HttpError(404, 'Machine was not found.');
    return {
      success: true, idempotent: true, correctionId: Number(request.id), verificationId: Number(request.id),
      status: request.status, machine: mapConfirmedMachine(machine), proposedLocation: location,
      locationConfirmation: listLocationConfirmations({ repId: rep.id, status: 'all' }, database).find((item) => item.id === request.id),
    };
  }

  const ageMs = Date.now() - Date.parse(location.updatedAt);
  const isFresh = ageMs <= 5 * 60 * 1000 && ageMs >= -60 * 1000;
  const maxOfflineAgeMs = 30 * 24 * 60 * 60 * 1000;
  if (!isFresh && (!allowPendingReview || ageMs < -60 * 1000 || ageMs > maxOfflineAgeMs)) {
    throw new HttpError(400, 'A current GPS reading is required for first location confirmation.');
  }
  const targetStatus = isFresh ? 'approved' : 'pending';

  const assignedMachine = findAssignedRepMachine(rep, id, cardId, database);
  return database.transaction(() => {
    const current = database.prepare(`SELECT id, code, name_ar, area, area_name, latitude, longitude,
      is_location_locked, geofence_radius_meters, active, deleted_at FROM machines WHERE id = ?`).get(id);
    if (!current || current.active !== 1 || current.deleted_at !== null) throw new HttpError(404, 'Active machine was not found.');
    if (Number(current.is_location_locked) === 1) {
      throw new HttpError(409, 'This machine location has already been confirmed. Submit a correction for administrator review if it is wrong.');
    }
    if (current.latitude !== null || current.longitude !== null) {
      throw new HttpError(409, 'Existing machine coordinates require administrator review before changing the location.');
    }
    const assigned = database.prepare(`SELECT 1 FROM maintenance_order_reps assignment
      JOIN maintenance_cards card ON card.order_id = assignment.order_id
      JOIN maintenance_orders order_record ON order_record.id = card.order_id
      WHERE assignment.order_id = ? AND assignment.user_id = ? AND card.id = ?
        AND card.machine_id = ? AND card.deleted_at IS NULL AND card.status != 'excluded'
        AND order_record.deleted_at IS NULL AND order_record.status = 'in_progress'`).get(
      assignedMachine.order_id,
      rep.id, cardId, id,
    );
    if (!assigned) throw new HttpError(409, 'The machine assignment changed. Refresh the route and try again.');
    const pendingLocation = database.prepare(`SELECT id FROM machine_correction_requests
      WHERE machine_id = ? AND request_type = 'location_confirmation' AND status = 'pending' LIMIT 1`).get(id);
    if (pendingLocation) {
      throw new HttpError(409, 'An earlier location proposal is pending; resolve it before confirming another position.');
    }

    const result = database.prepare(`INSERT INTO machine_correction_requests
      (action_uuid, payload_sha256, rep_user_id, machine_id, card_id, request_type,
       reported_code, reported_name, location_json, captured_at, status)
      VALUES (?, ?, ?, ?, ?, 'location_confirmation', ?, ?, ?, ?, ?)`).run(
      uuid, payloadHash, rep.id, id, cardId, current.code, current.name_ar,
      JSON.stringify(location), location.updatedAt, targetStatus,
    );
    const correctionId = Number(result.lastInsertRowid);
    recordRepLocationSignal(database, rep.id, location);
    if (targetStatus === 'approved') {
      const locked = database.prepare(`UPDATE machines SET latitude = ?, longitude = ?, is_location_locked = 1,
        geofence_radius_meters = 50, area_name = COALESCE(NULLIF(trim(area_name), ''), area)
        WHERE id = ? AND is_location_locked = 0 AND latitude IS NULL AND longitude IS NULL
          AND active = 1 AND deleted_at IS NULL`).run(location.latitude, location.longitude, id);
      if (locked.changes !== 1) throw new HttpError(409, 'The machine location changed before it could be confirmed.');
      database.prepare('UPDATE machine_correction_requests SET resolved_machine_id = ? WHERE id = ?').run(id, correctionId);
      database.prepare(`INSERT INTO machine_correction_reviews
        (correction_id, action, resolved_machine_id, actor_user_id, approved_code)
        VALUES (?, 'approved', ?, ?, ?)`).run(correctionId, id, rep.id, current.code);
    }
    recordAudit({
      database,
      actorId: rep.id,
      action: targetStatus === 'approved' ? 'machine_location_self_confirmed' : 'machine_location_pending_review',
      entityType: 'machine_correction_request',
      entityId: correctionId,
      oldValues: {
        latitude: current.latitude,
        longitude: current.longitude,
        is_location_locked: current.is_location_locked,
      },
      newValues: {
        request_type: 'location_confirmation',
        latitude: location.latitude,
        longitude: location.longitude,
        accuracy: location.accuracy,
        status: targetStatus,
        card_id: cardId,
        captured_at: location.updatedAt,
      },
    });
    return {
      success: true,
      idempotent: false,
      correctionId,
      verificationId: correctionId,
      status: targetStatus,
      machine: mapConfirmedMachine(database.prepare('SELECT * FROM machines WHERE id = ?').get(id)),
      proposedLocation: location,
      locationConfirmation: listLocationConfirmations({ repId: rep.id, status: 'all' }, database).find((item) => item.id === correctionId),
    };
  }).immediate();
}

export function listLocationConfirmations({ repId = null, status = 'pending', routeCardIds = null } = {}, database = db) {
  if (!['pending', 'approved', 'rejected', 'all'].includes(status)) throw new HttpError(400, 'Invalid review status.');
  const filters = ["request.request_type = 'location_confirmation'"];
  const params = [];
  if (repId !== null) { filters.push('request.rep_user_id = ?'); params.push(positiveId(repId, 'repId')); }
  if (status !== 'all') { filters.push('request.status = ?'); params.push(status); }
  if (routeCardIds !== null) { filters.push('request.card_id IN (SELECT value FROM json_each(?))'); params.push(routeCardIds); }
  return database.prepare(`SELECT request.id, request.action_uuid, request.machine_id, request.card_id,
      request.rep_user_id, request.location_json, request.status, machine.code, machine.name_ar,
      machine.latitude, machine.longitude, machine.is_location_locked,
      representative.full_name AS representative_name,
      review.review_note, review.created_at AS reviewed_at
    FROM machine_correction_requests request
    JOIN machines machine ON machine.id = request.machine_id
    JOIN users representative ON representative.id = request.rep_user_id
    LEFT JOIN machine_correction_reviews review ON review.id = (
      SELECT id FROM machine_correction_reviews WHERE correction_id = request.id ORDER BY id DESC LIMIT 1)
    WHERE ${filters.join(' AND ')} ORDER BY request.id DESC`).all(...params).map((row) => ({
    id: row.id, requestId: row.id, correctionId: row.id, actionUuid: row.action_uuid,
    machineId: row.machine_id, cardId: row.card_id, repId: row.rep_user_id,
    machineCode: row.code, machineName: row.name_ar, representativeName: row.representative_name,
    proposedLocation: JSON.parse(row.location_json), status: row.status,
    reviewNote: row.review_note ?? null, reviewedAt: row.reviewed_at ?? null,
    approvedLocation: row.is_location_locked === 1 && row.latitude !== null && row.longitude !== null
      ? { latitude: row.latitude, longitude: row.longitude } : null,
  }));
}

/** Submit a correction to a previously approved machine position. Changes only take effect after Admin review. */
export async function submitRepMachineLocationChange(rep, machineId, input, evidenceFile, database = db) {
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  const body = requireObject(input, 'location change request');
  allowOnlyKeys(body, ['actionUuid', 'cardId', 'location', 'note', 'visitUuid', 'actualConfirmedLocation', 'allowPendingReview']);
  if (body.allowPendingReview !== undefined && typeof body.allowPendingReview !== 'boolean') {
    throw new HttpError(400, 'allowPendingReview must be a boolean when provided.');
  }
  const allowPendingReview = body.allowPendingReview === true;
  const uuid = actionUuid(body.actionUuid);
  const cardId = positiveId(body.cardId, 'cardId');
  const id = positiveId(machineId, 'machineId');
  const location = normalizeRepLocation(body.location);
  if (location.isMock === true) throw new HttpError(400, 'Mocked GPS locations cannot request a machine location change.');
  if (location.accuracy > MAX_FIELD_CONFIRMATION_ACCURACY_METERS) {
    throw new HttpError(400, `GPS accuracy must be ${MAX_FIELD_CONFIRMATION_ACCURACY_METERS} metres or better.`);
  }
  const ageMs = Date.now() - Date.parse(location.updatedAt);
  const maxOfflineAgeMs = 30 * 24 * 60 * 60 * 1000;
  if (ageMs < -60 * 1000 || (ageMs > 5 * 60 * 1000 && (!allowPendingReview || ageMs > maxOfflineAgeMs))) {
    throw new HttpError(400, 'A current GPS reading is required.');
  }
  const note = optionalText(body.note, 'note', { maxLength: 2000 });
  const visitUuid = body.visitUuid ? String(body.visitUuid).trim() : null;
  const actualConfirmedLocation = body.actualConfirmedLocation ? normalizeRepLocation(body.actualConfirmedLocation) : location;

  const machine = findAssignedRepMachine(rep, id, cardId, database);
  if (Number(machine.is_location_locked) !== 1
    || !Number.isFinite(machine.latitude) || !Number.isFinite(machine.longitude)) {
    throw new HttpError(409, 'Only a previously confirmed machine position can be changed through this approval workflow.');
  }

  let evidence = null;
  if (evidenceFile) {
    try { evidence = await compressFieldImage(evidenceFile.buffer, { width: 1600, height: 1600, quality: 78 }); }
    catch { throw new HttpError(400, 'Location evidence must be a valid JPEG, PNG, or WebP image.'); }
  }
  const payloadHash = actionPayloadHash({
    repId: Number(rep.id), machineId: id, cardId, location, note,
    visitUuid, actualConfirmedLocation,
    evidenceSha256: evidence ? createHash('sha256').update(evidence.buffer).digest('hex') : null,
  });

  const existing = database.prepare(`SELECT id, action_uuid, rep_user_id, machine_id, payload_sha256
    FROM rep_machine_location_change_requests WHERE action_uuid = ?`).get(uuid);
  if (existing) {
    if (Number(existing.rep_user_id) !== Number(rep.id) || Number(existing.machine_id) !== id || existing.payload_sha256 !== payloadHash) {
      throw new HttpError(409, 'This action UUID was already used with different content.');
    }
    return { success: true, idempotent: true, requestId: Number(existing.id), status: database.prepare('SELECT status FROM rep_machine_location_change_requests WHERE id = ?').get(existing.id).status };
  }

  if (visitUuid) {
    const existingVisitRequest = database.prepare(`SELECT id, action_uuid, rep_user_id, machine_id, payload_sha256
      FROM rep_machine_location_change_requests WHERE visit_uuid = ?`).get(visitUuid);
    if (existingVisitRequest) {
      if (Number(existingVisitRequest.rep_user_id) === Number(rep.id) && Number(existingVisitRequest.machine_id) === id) {
        return { success: true, idempotent: true, requestId: Number(existingVisitRequest.id), status: database.prepare('SELECT status FROM rep_machine_location_change_requests WHERE id = ?').get(existingVisitRequest.id).status };
      }
    }
  }

  const evidencePath = evidence ? storageDirectory('rep-support', 'location-evidence', `${uuid}.jpg`) : null;
  if (evidence) await writeStorageFile(evidencePath, evidence.buffer);
  try {
    const requestId = database.transaction(() => {
      const current = database.prepare(`SELECT latitude, longitude, is_location_locked FROM machines
        WHERE id = ? AND active = 1 AND deleted_at IS NULL`).get(id);
      if (!current || Number(current.is_location_locked) !== 1
        || current.latitude !== machine.latitude || current.longitude !== machine.longitude) {
        throw new HttpError(409, 'The machine location changed; refresh and submit a new request.');
      }
      if (!visitUuid && database.prepare(`SELECT 1 FROM rep_machine_location_change_requests
        WHERE machine_id = ? AND status = 'pending' AND visit_uuid IS NULL LIMIT 1`).get(id)) {
        throw new HttpError(409, 'A location change request is already awaiting administrator review.');
      }
      const result = database.prepare(`INSERT INTO rep_machine_location_change_requests
        (action_uuid, payload_sha256, rep_user_id, machine_id, card_id, visit_uuid, old_latitude, old_longitude,
         actual_confirmed_latitude, actual_confirmed_longitude, proposed_latitude, proposed_longitude,
         gps_accuracy, distance_meters, captured_at, note, evidence_path, evidence_content_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(uuid, payloadHash, rep.id, id, cardId, visitUuid, machine.latitude, machine.longitude,
          actualConfirmedLocation.latitude, actualConfirmedLocation.longitude,
          location.latitude, location.longitude, location.accuracy,
          calculateDistanceMeters(location.latitude, location.longitude, machine.latitude, machine.longitude),
          location.updatedAt, note, evidencePath, evidence ? 'image/jpeg' : null);
      const insertedId = Number(result.lastInsertRowid);
      recordAudit({
        database, actorId: rep.id, action: 'created', entityType: 'rep_machine_location_change', entityId: insertedId,
        newValues: {
          machine_id: id, card_id: cardId, visit_uuid: visitUuid,
          old_latitude: machine.latitude, old_longitude: machine.longitude,
          actual_confirmed_latitude: actualConfirmedLocation.latitude, actual_confirmed_longitude: actualConfirmedLocation.longitude,
          proposed_latitude: location.latitude, proposed_longitude: location.longitude, gps_accuracy: location.accuracy,
          distance_meters: calculateDistanceMeters(location.latitude, location.longitude, machine.latitude, machine.longitude),
          evidence_attached: Boolean(evidencePath), status: 'pending'
        }
      });
      return insertedId;
    }).immediate();
    publishOperationsEvent('rep.machine.location-change-requested', { userId: rep.id, machineId: id, requestId });
    return { success: true, idempotent: false, requestId, status: 'pending' };
  } catch (error) {
    if (evidencePath) {
      try { await removeStorageFile(await resolveStorageFile(evidencePath)); } catch { /* Ignore cleanup failure; the request itself is rolled back. */ }
    }
    throw error;
  }
}

/** Return evidence only to the representative who filed the request. */
export async function getMyRepMachineLocationChangeEvidence(requestIdValue, repIdValue, database = db) {
  const requestId = positiveId(requestIdValue, 'requestId');
  const repId = positiveId(repIdValue, 'repId');
  const owned = database.prepare(`SELECT 1 FROM rep_machine_location_change_requests
    WHERE id = ? AND rep_user_id = ?`).get(requestId, repId);
  if (!owned) throw new HttpError(404, 'Location evidence was not found.');
  return getRepMachineLocationChangeEvidence(requestId, database);
}

export function listRepMachineLocationChangeRequests({ status = 'pending', repId = null } = {}, database = db) {
  if (!['pending', 'approved', 'rejected', 'exception_only', 'all'].includes(status)) throw new HttpError(400, 'Invalid request status.');
  const clauses = [];
  const parameters = [];
  if (status !== 'all') { clauses.push('request.status = ?'); parameters.push(status); }
  if (repId !== null) { clauses.push('request.rep_user_id = ?'); parameters.push(positiveId(repId, 'repId')); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = database.prepare(`SELECT request.*, machine.code AS machine_code, machine.name_ar AS machine_name,
      machine.latitude AS current_machine_latitude, machine.longitude AS current_machine_longitude,
      representative.full_name AS representative_name, reviewer.full_name AS reviewer_name,
      order_record.order_code
    FROM rep_machine_location_change_requests request
    JOIN machines machine ON machine.id = request.machine_id
    JOIN users representative ON representative.id = request.rep_user_id
    JOIN maintenance_cards card ON card.id = request.card_id
    JOIN maintenance_orders order_record ON order_record.id = card.order_id
    LEFT JOIN users reviewer ON reviewer.id = request.reviewer_user_id
    ${where} ORDER BY request.id DESC`).all(...parameters);

  return rows.map((row) => {
    let visitPhotos = [];
    if (row.visit_uuid) {
      const visitRow = database.prepare('SELECT id, before_path, after_path, before_captured_at, after_captured_at, captured_at FROM rep_visits WHERE visit_uuid = ?').get(row.visit_uuid);
      if (visitRow) {
        const photoRows = database.prepare('SELECT phase, ordinal, stored_path, captured_at FROM rep_visit_photos WHERE visit_id = ? ORDER BY phase DESC, ordinal ASC').all(visitRow.id);
        if (photoRows.length) {
          visitPhotos = photoRows.map((p) => ({
            id: `vphoto-${p.phase}-${p.ordinal}`,
            url: `/api/supervisor/visits/${visitRow.id}/photos/${p.phase}/${p.ordinal + 1}`,
            phase: p.phase === 'before' ? 'قبل الصيانة' : 'بعد الصيانة',
            phaseLabel: p.phase === 'before' ? 'قبل الصيانة' : 'بعد الصيانة',
            capturedAt: p.captured_at,
          }));
        } else {
          if (visitRow.before_path) {
            visitPhotos.push({
              id: 'vphoto-before-0',
              url: `/api/supervisor/visits/${visitRow.id}/photos/before/1`,
              phase: 'قبل الصيانة',
              phaseLabel: 'قبل الصيانة',
              capturedAt: visitRow.before_captured_at ?? visitRow.captured_at,
            });
          }
          if (visitRow.after_path) {
            visitPhotos.push({
              id: 'vphoto-after-0',
              url: `/api/supervisor/visits/${visitRow.id}/photos/after/1`,
              phase: 'بعد الصيانة',
              phaseLabel: 'بعد الصيانة',
              capturedAt: visitRow.after_captured_at ?? visitRow.captured_at,
            });
          }
        }
      }
    }

    const hasLocationChanged = Boolean(
      row.old_latitude !== null && row.old_longitude !== null &&
      row.current_machine_latitude !== null && row.current_machine_longitude !== null &&
      (Math.abs(row.current_machine_latitude - row.old_latitude) > 0.000001 ||
       Math.abs(row.current_machine_longitude - row.old_longitude) > 0.000001)
    );

    return {
      id: Number(row.id), requestId: Number(row.id), actionUuid: row.action_uuid,
      visitUuid: row.visit_uuid ?? null,
      representativeId: Number(row.rep_user_id), representativeName: row.representative_name,
      machineId: Number(row.machine_id), machineCode: row.machine_code, machineName: row.machine_name,
      cardId: Number(row.card_id), orderCode: row.order_code, status: row.status,
      oldLocation: row.old_latitude === null || row.old_longitude === null ? null : { latitude: row.old_latitude, longitude: row.old_longitude },
      actualConfirmedLocation: row.actual_confirmed_latitude === null || row.actual_confirmed_longitude === null ? null : { latitude: row.actual_confirmed_latitude, longitude: row.actual_confirmed_longitude },
      currentMachineLocation: row.current_machine_latitude === null || row.current_machine_longitude === null ? null : { latitude: row.current_machine_latitude, longitude: row.current_machine_longitude },
      hasLocationChanged,
      proposedLocation: { latitude: row.proposed_latitude, longitude: row.proposed_longitude, accuracy: row.gps_accuracy },
      distanceMeters: row.distance_meters, capturedAt: row.captured_at, note: row.note,
      hasEvidence: Boolean(row.evidence_path), reviewerName: row.reviewer_name, reviewNote: row.review_note,
      visitPhotos,
      createdAt: row.created_at, reviewedAt: row.reviewed_at,
    };
  });
}

export async function reviewRepMachineLocationChange(requestIdValue, input, actorId, decision, database = db) {
  const requestId = positiveId(requestIdValue, 'requestId');
  const actor = positiveId(actorId, 'actorId');
  if (!['approved', 'rejected', 'exception_only'].includes(decision)) throw new HttpError(400, 'Invalid location change decision.');
  const body = requireObject(input ?? {});
  allowOnlyKeys(body, ['note']);
  const note = optionalText(body.note, 'note', { maxLength: 2000 });
  const outcome = database.transaction(() => {
    const reviewer = database.prepare(`SELECT role FROM users WHERE id = ? AND active = 1 AND deleted_at IS NULL`).get(actor);
    if (reviewer?.role !== 'admin') throw new HttpError(403, 'Administrator access is required.');
    const request = database.prepare('SELECT * FROM rep_machine_location_change_requests WHERE id = ?').get(requestId);
    if (!request) throw new HttpError(404, 'Location change request was not found.');
    if (request.status !== 'pending') {
      if (request.status === decision && (request.review_note ?? null) === (note ?? null)) {
        return {
          repId: Number(request.rep_user_id), machineId: Number(request.machine_id), requestId,
          status: decision, idempotent: true
        };
      }
      throw new HttpError(409, 'This location change request has already been reviewed.');
    }
    const machine = database.prepare(`SELECT id, latitude, longitude, is_location_locked, geofence_radius_meters
      FROM machines WHERE id = ? AND active = 1 AND deleted_at IS NULL`).get(request.machine_id);
    if (!machine) throw new HttpError(409, 'The machine is no longer active.');
    if (decision === 'approved') {
      if (Number(machine.is_location_locked) !== 1 || machine.latitude !== request.old_latitude || machine.longitude !== request.old_longitude) {
        throw new HttpError(409, 'The machine location changed since this request was submitted.');
      }
      const changed = database.prepare(`UPDATE machines SET latitude = ?, longitude = ?, is_location_locked = 1
        WHERE id = ? AND is_location_locked = 1 AND latitude = ? AND longitude = ? AND active = 1 AND deleted_at IS NULL`)
        .run(request.proposed_latitude, request.proposed_longitude, request.machine_id, request.old_latitude, request.old_longitude);
      if (changed.changes !== 1) throw new HttpError(409, 'The machine location changed before approval could be applied.');
    }
    database.prepare(`UPDATE rep_machine_location_change_requests SET status = ?, reviewer_user_id = ?,
      review_note = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'`)
      .run(decision, actor, note, requestId);
    recordAudit({
      database, actorId: actor, action: `location_change_${decision}`, entityType: 'machine', entityId: request.machine_id,
      oldValues: { latitude: request.old_latitude, longitude: request.old_longitude, request_status: request.status },
      newValues: {
        latitude: decision === 'approved' ? request.proposed_latitude : machine.latitude,
        longitude: decision === 'approved' ? request.proposed_longitude : machine.longitude,
        request_status: decision, request_id: requestId, review_note: note
      }
    });
    const repId = Number(request.rep_user_id);
    const machineId = Number(request.machine_id);
    enqueueOperationsEvent('rep.machine.location-change-reviewed', {
      userId: repId, machineId, requestId, status: decision,
    }, database);
    return { repId, machineId, requestId, status: decision, idempotent: false };
  }).immediate();
  return outcome;
}

export async function getRepMachineLocationChangeEvidence(requestIdValue, database = db) {
  const id = positiveId(requestIdValue, 'requestId');
  const row = database.prepare(`SELECT evidence_path, evidence_content_type FROM rep_machine_location_change_requests
    WHERE id = ? AND evidence_path IS NOT NULL`).get(id);
  if (!row) throw new HttpError(404, 'Location evidence was not found.');
  return { absolutePath: await resolveStorageFile(row.evidence_path), contentType: row.evidence_content_type };
}

export function approveRepMachineLocationCorrection(correctionId, input, actorId, database = db) {
  return reviewRepMachineLocationCorrection(correctionId, input, actorId, 'approved', database);
}

export function rejectRepMachineLocationCorrection(correctionId, input, actorId, database = db) {
  return reviewRepMachineLocationCorrection(correctionId, input, actorId, 'rejected', database);
}

function reviewRepMachineLocationCorrection(correctionId, input, actorId, decision, database) {
  const id = positiveId(correctionId, 'correctionId');
  const actor = positiveId(actorId, 'actorId');
  const body = requireObject(input ?? {});
  allowOnlyKeys(body, ['note']);
  const reviewNote = optionalText(body.note, 'note', { maxLength: 2000 });
  const result = database.transaction(() => {
    const reviewer = database.prepare("SELECT role FROM users WHERE id = ? AND active = 1 AND deleted_at IS NULL").get(actor);
    if (reviewer?.role !== 'admin') throw new HttpError(403, 'Administrator access is required.');
    const correction = database.prepare(`SELECT id, machine_id, rep_user_id, location_json, status, request_type
      FROM machine_correction_requests WHERE id = ?`).get(id);
    if (!correction || correction.request_type !== 'location_confirmation') {
      throw new HttpError(404, 'Machine location confirmation was not found.');
    }
    if (correction.status !== 'pending') {
      const review = database.prepare('SELECT review_note FROM machine_correction_reviews WHERE correction_id = ? ORDER BY id DESC LIMIT 1').get(id);
      if (correction.status !== decision || (review?.review_note ?? null) !== (reviewNote ?? null)) {
        throw new HttpError(409, 'This location confirmation already has a different review decision.');
      }
      const machine = database.prepare('SELECT * FROM machines WHERE id = ?').get(correction.machine_id);
      return { success: true, idempotent: true, correctionId: id, status: decision, machine: mapConfirmedMachine(machine) };
    }
    const machine = database.prepare(`SELECT id, code, latitude, longitude, is_location_locked,
      geofence_radius_meters, area_name, active, deleted_at FROM machines WHERE id = ?`).get(correction.machine_id);
    if (!machine || machine.active !== 1 || machine.deleted_at !== null) {
      throw new HttpError(409, 'The machine attached to this location confirmation is no longer active.');
    }
    if (decision === 'approved' && Number(machine.is_location_locked) === 1) {
      throw new HttpError(409, 'The machine location was already locked by another approved action.');
    }
    let proposedLocation;
    try { proposedLocation = normalizeRepLocation(JSON.parse(correction.location_json)); }
    catch { throw new HttpError(409, 'The proposed machine location is invalid and cannot be approved.'); }
    if (proposedLocation.accuracy > MAX_FIELD_CONFIRMATION_ACCURACY_METERS) {
      throw new HttpError(409, 'The proposed machine location no longer meets the GPS accuracy requirement.');
    }
    if (decision === 'approved') {
      const changed = database.prepare(`UPDATE machines SET latitude = ?, longitude = ?, is_location_locked = 1,
      geofence_radius_meters = 50, area_name = COALESCE(NULLIF(trim(area_name), ''), area)
      WHERE id = ? AND is_location_locked = 0 AND active = 1 AND deleted_at IS NULL`).run(
        proposedLocation.latitude, proposedLocation.longitude, machine.id,
      );
      if (changed.changes !== 1) throw new HttpError(409, 'The machine location changed before the confirmation could be approved.');
    }
    database.prepare(`UPDATE machine_correction_requests SET status = ?, resolved_machine_id = ?,
      updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'`).run(decision, decision === 'approved' ? machine.id : null, id);
    database.prepare(`INSERT INTO machine_correction_reviews
      (correction_id, action, resolved_machine_id, review_note, actor_user_id, approved_code)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, decision, decision === 'approved' ? machine.id : null, reviewNote, actor, machine.code);
    const updated = database.prepare(`SELECT id, code, latitude, longitude, is_location_locked,
      geofence_radius_meters, area_name FROM machines WHERE id = ?`).get(machine.id);
    recordAudit({
      database,
      actorId: actor,
      action: `machine_location_confirmation_${decision}`,
      entityType: 'machine_correction_request',
      entityId: id,
      oldValues: {
        latitude: machine.latitude,
        longitude: machine.longitude,
        is_location_locked: machine.is_location_locked,
        status: correction.status,
      },
      newValues: {
        machine_id: machine.id,
        latitude: updated.latitude,
        longitude: updated.longitude,
        is_location_locked: updated.is_location_locked,
        geofence_radius_meters: updated.geofence_radius_meters,
        status: decision,
        review_note: reviewNote,
      },
    });
    return { success: true, idempotent: false, correctionId: id, status: decision, repId: correction.rep_user_id, machine: mapConfirmedMachine(updated) };
  }).immediate();
  if (!result.idempotent) publishOperationsEvent('rep.machine.location-reviewed', {
    userId: result.repId, machineId: result.machine.id, correctionId: id, status: decision,
  }, database);
  result.locationConfirmation = listLocationConfirmations({ status: 'all' }, database).find((item) => item.id === id);
  return result;
}

/** Store a wrong-machine claim and optional original evidence without changing machine/card history. */
export async function submitRepMachineCorrection(rep, machineId, input, evidenceFile, database = db) {
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  const body = requireObject(input, 'correction');
  allowOnlyKeys(body, ['actionUuid', 'cardId', 'reportedCode', 'reportedName', 'note', 'location', 'capturedAt']);
  const uuid = actionUuid(body.actionUuid);
  const cardId = positiveId(body.cardId, 'cardId');
  const id = positiveId(machineId, 'machineId');
  const reportedCode = requireText(body.reportedCode, 'reportedCode', { maxLength: 64 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(reportedCode)) {
    throw new HttpError(400, 'reportedCode contains unsupported characters.');
  }
  const reportedName = requireText(body.reportedName, 'reportedName', { maxLength: 200 });
  const note = optionalText(body.note, 'note', { maxLength: 2000 });
  const location = normalizeRepLocation(body.location);
  const capturedAtText = body.capturedAt === undefined ? location.updatedAt : requireText(body.capturedAt, 'capturedAt', { maxLength: 64 });
  const capturedAt = new Date(capturedAtText);
  if (Number.isNaN(capturedAt.valueOf())) throw new HttpError(400, 'capturedAt must be a valid date and time.');

  let evidenceBuffer = null;
  let evidenceContentType = null;
  if (evidenceFile) {
    if (!Buffer.isBuffer(evidenceFile.buffer) || !evidenceFile.buffer.length) {
      throw new HttpError(400, 'The correction evidence photo is empty or invalid.');
    }
    let metadata;
    try {
      metadata = await sharp(evidenceFile.buffer, { failOn: 'error', limitInputPixels: 40_000_000 }).metadata();
    } catch {
      throw new HttpError(400, 'The correction evidence photo could not be decoded.');
    }
    const contentTypes = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
    evidenceContentType = contentTypes[metadata.format];
    if (!evidenceContentType || !metadata.width || !metadata.height) {
      throw new HttpError(400, 'Correction evidence must be a valid JPEG, PNG, or WebP image.');
    }
    evidenceBuffer = evidenceFile.buffer;
  }

  const payload = {
    repId: Number(rep.id), machineId: id, cardId, reportedCode, reportedName, note,
    location, capturedAt: capturedAt.toISOString(), evidenceContentType,
  };
  const payloadHash = actionPayloadHash(payload, evidenceBuffer);
  const existing = database.prepare(`SELECT id, action_uuid, rep_user_id, machine_id, payload_sha256
    FROM machine_correction_requests WHERE action_uuid = ?`).get(uuid);
  if (existing) {
    requireSameAction(existing, rep.id, id, payloadHash);
    return { success: true, idempotent: true, correctionId: Number(existing.id), status: 'pending' };
  }

  const machine = findAssignedRepMachine(rep, id, cardId, database);
  return database.transaction(() => {
    const assignmentStillActive = database.prepare(`SELECT 1 FROM maintenance_order_reps assignment
      JOIN maintenance_cards card ON card.order_id = assignment.order_id
      JOIN maintenance_orders order_record ON order_record.id = card.order_id
      WHERE assignment.order_id = ? AND assignment.user_id = ? AND card.id = ?
        AND card.machine_id = ? AND card.deleted_at IS NULL AND card.status != 'excluded'
        AND order_record.deleted_at IS NULL AND order_record.status = 'in_progress'`).get(
      machine.order_id, rep.id, cardId, id,
    );
    if (!assignmentStillActive) throw new HttpError(409, 'The machine assignment changed. Refresh the route and try again.');
    const result = database.prepare(`INSERT INTO machine_correction_requests
      (action_uuid, payload_sha256, rep_user_id, machine_id, card_id, reported_code, reported_name,
       note, evidence_data, evidence_content_type, location_json, captured_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      uuid, payloadHash, rep.id, id, cardId, reportedCode, reportedName, note,
      evidenceBuffer, evidenceContentType, JSON.stringify(location), capturedAt.toISOString(),
    );
    const correctionId = Number(result.lastInsertRowid);
    recordAudit({
      database,
      actorId: rep.id,
      action: 'create',
      entityType: 'machine_correction_request',
      entityId: correctionId,
      newValues: {
        machine_id: id,
        machine_code: machine.machine_code,
        card_id: cardId,
        order_code: machine.order_code,
        reported_code: reportedCode,
        reported_name: reportedName,
        note,
        location,
        captured_at: capturedAt.toISOString(),
        evidence_content_type: evidenceContentType,
        evidence_bytes: evidenceBuffer?.length ?? 0,
        status: 'pending',
      },
    });
    const candidates = database.prepare(`SELECT id FROM machines
      WHERE code = ? COLLATE NOCASE AND active = 1 AND deleted_at IS NULL`).all(reportedCode);
    return {
      success: true,
      idempotent: false,
      correctionId,
      status: 'pending',
      codeConflict: candidates.some((candidate) => Number(candidate.id) !== id),
    };
  }).immediate();
}

async function cleanupVisitFiles(row) {
  await removeStorageDirectory(row.staging_path);
  // Receiving rows created by the previous layout own a UUID-named directory.
  // Remove that isolated legacy directory, but never remove a shared order folder.
  if (row.final_path.split('/').at(-1)?.toLowerCase() === String(row.visit_uuid).toLowerCase()) {
    await removeStorageDirectory(row.final_path);
    return;
  }
  for (const [phase, directoryName] of [['before', 'Before'], ['after', 'After']]) {
    const phasePath = storageDirectory(row.final_path, directoryName);
    let storedFiles = [];
    try {
      storedFiles = await listStorageFiles(phasePath, { maxFiles: 10000 });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    const expectedName = new RegExp(`^${row.visit_uuid}_\\d{4}\\.jpg$`, 'i');
    for (const storedPath of storedFiles) {
      if (!expectedName.test(storedPath.split('/').at(-1))) continue;
      const absolutePath = await resolveStorageFile(storedPath);
      await removeStorageFile(absolutePath);
    }
  }
}

function createVisitReservation(rep, visit, payloadHash, card, stagingPath, finalPath, database) {
  return database.transaction(() => {
    const existing = findVisit(visit.visitUuid, database);
    if (existing) {
      requireVisitOwner(existing, rep.id, payloadHash);
      if (existing.status === 'completed') return { row: existing, kind: 'completed' };
      if (existing.status === 'receiving') return { row: existing, kind: 'processing' };
    }

    card = findRepVisitCard(rep, visit, database);
    const manualReview = database.prepare('SELECT status FROM maintenance_card_photo_reviews WHERE card_id = ?').get(card.card_id);
    if (['pending', 'approved'].includes(manualReview?.status)) {
      throw new HttpError(409, 'This machine has system-uploaded photos pending review or already approved. Keep your local visit and refresh the route.');
    }
    const lastReview = database.prepare(`SELECT review.status FROM rep_visits visit JOIN rep_visit_reviews review ON review.visit_id = visit.id
      WHERE visit.card_id = ? AND visit.status = 'completed' ORDER BY visit.id DESC LIMIT 1`).get(card.card_id);
    if ((card.card_status === 'completed' || card.order_status === 'review')
      && lastReview?.status !== 'reshoot' && manualReview?.status !== 'reshoot') {
      throw new HttpError(409, 'This machine is completed or waiting for approval. Refresh the route.');
    }
    const activeWork = database.prepare(`
      SELECT rep_user_id FROM rep_machine_work_leases
      WHERE card_id = ? AND expires_at_ms > ?
    `).get(card.card_id, Date.now());
    if (activeWork && Number(activeWork.rep_user_id) !== Number(rep.id)) {
      throw new HttpError(409, 'Another representative is working on this machine. Keep your local visit and retry after review.');
    }
    const submitted = database.prepare(`
      SELECT visit.visit_uuid FROM rep_visits visit
      JOIN rep_visit_reviews review ON review.visit_id = visit.id
      WHERE visit.card_id = ? AND visit.status = 'completed'
        AND review.status IN ('pending', 'approved')
      LIMIT 1
    `).get(card.card_id);
    if (submitted && !['reshoot', 'empty'].includes(manualReview?.status)) throw new HttpError(409, 'This machine was already submitted. Refresh the route.');

    if (existing) {
      persistRepVisitLines(visit, existing.id, database);
      persistRepVisitInspectionDetails(visit, existing.id, database);
      database.prepare(`
        UPDATE rep_visits SET status = 'receiving', failure_message = NULL,
          staging_path = ?, final_path = ?, before_path = NULL, after_path = NULL,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'failed'
      `).run(stagingPath, finalPath, existing.id);
      return { row: findVisit(visit.visitUuid, database), kind: 'reserved' };
    }

    const result = database.prepare(`
      INSERT INTO rep_visits (
        visit_uuid, rep_user_id, order_id, card_id, machine_id, order_code, machine_code,
        region_name, payload_sha256, status, machine_condition, reason_ids_json, notes, captured_at,
        before_captured_at, after_captured_at, location_json, staging_path, final_path
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'receiving', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      visit.visitUuid, rep.id, card.order_id, card.card_id, card.machine_id, card.order_code,
      card.machine_code, card.machine_area, payloadHash, visit.machineCondition, JSON.stringify(visit.reasonIds),
      visit.notes, visit.capturedAt, visit.beforeCapturedAt[0], visit.afterCapturedAt[0] ?? null,
      visit.location ? JSON.stringify(visit.location) : null,
      stagingPath, finalPath,
    );
    const visitId = Number(result.lastInsertRowid);
    persistRepVisitLines(visit, visitId, database);
    persistRepVisitInspectionDetails(visit, visitId, database);
    return { row: findVisit(visit.visitUuid, database), kind: 'reserved', id: visitId };
  }).immediate();
}

function persistRepVisitLines(visit, visitId, database) {
  const insert = database.prepare(`INSERT OR IGNORE INTO rep_visit_lines
    (visit_id, reason_id, reason_label_snapshot, category_snapshot, action_meaning_snapshot,
     quantity, unit_snapshot, quantity_provenance)
    SELECT ?, id, name, category, action_meaning, ?, unit, 'user_entered'
    FROM maintenance_reasons WHERE id = ? AND is_countable = 1`);
  for (const line of visit.maintenanceLines) insert.run(visitId, line.quantity, line.reasonId);
}

function persistRepVisitInspectionDetails(visit, visitId, database) {
  database.prepare('DELETE FROM rep_visit_inspection_details WHERE visit_id = ?').run(visitId);
  const items = visit.inspectionItems ?? [];
  if (!items.length) return;
  const selectReason = database.prepare(`
    SELECT reason.id, reason.name, reason.category, reason.category_group_id,
      COALESCE(category.name, reason.category) AS category_label
    FROM maintenance_reasons reason
    LEFT JOIN maintenance_reason_categories category ON category.id = reason.category_group_id
    WHERE reason.id = ?
  `);
  const selectAction = database.prepare('SELECT id, name FROM maintenance_action_types WHERE id = ?');
  const insert = database.prepare(`
    INSERT INTO rep_visit_inspection_details (
      visit_id, reason_id, reason_label_snapshot, category_snapshot, category_group_id,
      action_type_id, action_snapshot, part_snapshot, note
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const item of items) {
    const reason = selectReason.get(item.reasonId);
    if (!reason) continue;
    const action = item.actionTypeId ? selectAction.get(item.actionTypeId) : null;
    insert.run(
      visitId,
      reason.id,
      reason.name,
      reason.category_label,
      reason.category_group_id ?? null,
      action ? action.id : null,
      action?.name ?? 'غير مسجّل',
      item.part ?? null,
      item.note ?? null,
    );
  }
}

function recordReceivedVisit(rep, visit, visitId, photoRows, database) {
  return database.transaction(() => {
    // File preparation is asynchronous. Recheck access and the route before committing the visit.
    const machine = findRepVisitCard(rep, visit, database);
    const beforePhotos = photoRows.filter((photo) => photo.phase === 'before');
    const afterPhotos = photoRows.filter((photo) => photo.phase === 'after');
    const beforePath = beforePhotos[0]?.storedPath ?? null;
    const afterPath = afterPhotos[0]?.storedPath ?? null;
    const completion = database.prepare(`
      UPDATE rep_visits SET status = 'completed', before_path = ?, after_path = ?,
        before_captured_at = ?, after_captured_at = ?,
        failure_message = NULL, updated_at = CURRENT_TIMESTAMP, completed_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'receiving' AND card_id = ? AND order_id = ? AND machine_id = ?
    `).run(beforePath, afterPath, beforePhotos[0]?.capturedAt ?? null, afterPhotos[0]?.capturedAt ?? null,
      visitId, machine.card_id, machine.order_id, machine.machine_id);
    if (completion.changes !== 1) throw new HttpError(409, 'The maintenance card changed while the visit was uploading.');
    const insertPhoto = database.prepare(`
      INSERT INTO rep_visit_photos (visit_id, phase, ordinal, stored_path, captured_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const photo of photoRows) {
      insertPhoto.run(visitId, photo.phase, photo.ordinal, photo.storedPath, photo.capturedAt);
    }
    const approvalReasons = evaluateSelfApproval(rep.id, visit, machine, beforePhotos, afterPhotos, database);
    const reviewStatus = approvalReasons.length ? 'pending' : 'approved';
    database.prepare(`
      INSERT INTO rep_visit_reviews
        (visit_id, status, review_source, reason_codes_json, reviewed_by, reviewed_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(visit_id) DO UPDATE SET status = excluded.status, review_note = NULL,
        review_source = excluded.review_source, reason_codes_json = excluded.reason_codes_json,
        reviewed_by = excluded.reviewed_by, reviewed_at = excluded.reviewed_at
    `).run(
      visitId,
      reviewStatus,
      reviewStatus === 'approved' ? 'self_approval' : 'supervisor',
      JSON.stringify(approvalReasons),
      reviewStatus === 'approved' ? rep.id : null,
      reviewStatus === 'approved' ? new Date().toISOString() : null,
    );
    database.prepare('DELETE FROM rep_machine_work_leases WHERE card_id = ?').run(visit.cardId);
    database.prepare("UPDATE maintenance_card_photo_reviews SET status = 'superseded' WHERE card_id = ? AND status IN ('reshoot', 'empty')").run(visit.cardId);
    recordAudit({
      database,
      actorId: rep.id,
      action: 'create',
      entityType: 'rep_visit',
      entityId: visitId,
      newValues: {
        visit_uuid: visit.visitUuid,
        machine_code: visit.machineCode,
        region_name: visit.regionName,
        machine_condition: visit.machineCondition,
        card_id: visit.cardId,
        reason_ids: visit.reasonIds,
        notes: visit.notes,
        captured_at: visit.capturedAt,
        before_captured_at: visit.beforeCapturedAt,
        after_captured_at: visit.afterCapturedAt,
        before_photo_count: beforePhotos.length,
        after_photo_count: afterPhotos.length,
        location: visit.location,
        review_status: reviewStatus,
        review_source: reviewStatus === 'approved' ? 'self_approval' : 'supervisor',
        reason_codes: approvalReasons,
      },
    });
    if (visit.location) {
      recordRepLocationSignal(database, rep.id, visit.location, { insertBreadcrumb: false });
    }
    const receivedVisit = findVisit(visit.visitUuid, database);
    const card = database.prepare(`
      SELECT before_photos_json, after_photos_json, notes FROM maintenance_cards
      WHERE id = ? AND order_id = ? AND machine_id = ? AND deleted_at IS NULL
    `).get(receivedVisit.card_id, receivedVisit.order_id, receivedVisit.machine_id);
    if (!card) throw new HttpError(409, 'The maintenance card was removed while the visit was uploading.');
    const submittedNote = String(visit.notes ?? '').trim();
    if (submittedNote) {
      const user = database.prepare('SELECT full_name FROM users WHERE id = ? AND role = \'rep\'').get(rep.id);
      const noteUpdate = database.prepare(`
        UPDATE maintenance_cards SET notes = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND order_id = ? AND machine_id = ? AND deleted_at IS NULL
      `).run(submittedNote, receivedVisit.card_id, receivedVisit.order_id, receivedVisit.machine_id);
      if (noteUpdate.changes !== 1) throw new HttpError(409, 'The maintenance card changed while the visit was uploading.');
      database.prepare(`
        INSERT INTO machine_notes_history
          (machine_id, card_id, order_id, author_id, author_name, author_role, note)
        VALUES (?, ?, ?, ?, ?, 'rep', ?)
      `).run(receivedVisit.machine_id, receivedVisit.card_id, receivedVisit.order_id, rep.id,
        user?.full_name ?? 'مندوب ميداني', submittedNote);
      recordAudit({
        database,
        actorId: rep.id,
        action: 'update_notes',
        entityType: 'maintenance_card',
        entityId: receivedVisit.card_id,
        oldValues: { notes: card.notes ?? '' },
        newValues: { notes: submittedNote, visit_uuid: visit.visitUuid },
      });
    } else {
      database.prepare('UPDATE maintenance_cards SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(receivedVisit.card_id);
    }
    recordAudit({
      database,
      actorId: rep.id,
      action: 'rep_photos_attached',
      entityType: 'maintenance_card',
      entityId: receivedVisit.card_id,
      oldValues: {
        before_photo_count: parsePhotoList(card.before_photos_json).length,
        after_photo_count: parsePhotoList(card.after_photos_json).length,
      },
      newValues: {
        visit_uuid: visit.visitUuid,
        rep_user_id: rep.id,
        before: beforePhotos.map(({ storedPath, capturedAt }) => ({ path: storedPath, captured_at: capturedAt })),
        after: afterPhotos.map(({ storedPath, capturedAt }) => ({ path: storedPath, captured_at: capturedAt })),
        review_status: reviewStatus,
        review_source: reviewStatus === 'approved' ? 'self_approval' : 'supervisor',
        reason_codes: approvalReasons,
      },
    });
    const recipientUserIds = database.prepare('SELECT user_id FROM maintenance_order_reps WHERE order_id=?').all(receivedVisit.order_id).map(row => Number(row.user_id));
    enqueueOperationsEvent('rep.visit.submitted', {
      userId: rep.id,
      visitUuid: visit.visitUuid,
      status: reviewStatus === 'approved' ? 'approved' : 'pending_review',
      reasonCodes: approvalReasons,
      recipientUserIds,
    }, database);
    return findVisit(visit.visitUuid, database);
  }).immediate();
}

/** Receive an immutable versioned photo bundle; legacy queued contracts remain supported. */
export async function syncRepVisit(rep, input, files, database = db) {
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  const visit = normalizeVisitInput(input);
  const beforeFiles = visitPhotoFiles(files, 'before');
  const afterFiles = visitPhotoFiles(files, 'after');
  if (!validVisitPhotoCounts(visit.photoPolicyVersion, beforeFiles.length, afterFiles.length)) {
    throw new HttpError(400, 'Invalid visit photo counts: policy 2 requires 1–20 Before and 1–20 After photos; legacy visits require exactly three Before and up to three After.');
  }
  if (visit.beforeCapturedAt.length !== beforeFiles.length || visit.afterCapturedAt.length !== afterFiles.length) {
    throw new HttpError(400, 'Each uploaded photo must have a matching capture timestamp.');
  }
  const payloadHash = await visitPayloadHash(rep.id, visit, beforeFiles, afterFiles);
  assertNoPendingMachineCorrectionRename(database);

  let existing = findVisit(visit.visitUuid, database);
  if (existing) {
    requireVisitOwner(existing, rep.id, payloadHash);
    if (existing.status === 'completed') return visitResult(existing, database, { idempotent: true });
    if (existing.status === 'receiving') return visitResult(existing, database, { processing: true });
  }

  const initialCard = findRepVisitCard(rep, visit, database);
  return withMachineStorageLock(initialCard.machine_id, async () => {
    assertNoPendingMachineCorrectionRename(database);
    existing = findVisit(visit.visitUuid, database);
    if (existing) {
      requireVisitOwner(existing, rep.id, payloadHash);
      if (existing.status === 'completed') return visitResult(existing, database, { idempotent: true });
      if (existing.status === 'receiving') return visitResult(existing, database, { processing: true });
      await cleanupVisitFiles(existing);
    }

    const card = findRepVisitCard(rep, visit, database);
    const root = await getStorageRoot();
    const workDay = getLocalDateParts(new Date(visit.capturedAt), getTimeZone(database));
    const MONTH_ABBREVS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const yearFolder = String(workDay.year);
    const nominalMonth = MONTH_ABBREVS[workDay.month - 1] || 'JAN';
    const monthFolder = resolveMonthDirectory(yearFolder, nominalMonth, root);
    const machineArea = safeStorageSegment(card.machine_area || 'Unassigned Area');
    const machineFolder = safeStorageSegment(`${card.machine_code}_${card.machine_name_ar || ''}`);
    const orderKey = safeStorageSegment(card.order_code || `order_${card.order_id}`);
    const stagingPath = storageDirectory('.madar-recovery', 'rep-visits', visit.visitUuid);
    // Canonical routing: Areas/<YYYY>/<MMM>/<area>/<machine>/<stable-order-key>/
    const finalPath = storageDirectory('Areas', yearFolder, monthFolder, machineArea, machineFolder, orderKey);
    const reservation = createVisitReservation(rep, visit, payloadHash, card, stagingPath, finalPath, database);
    if (reservation.kind === 'completed') return visitResult(reservation.row, database, { idempotent: true });
    if (reservation.kind === 'processing') return visitResult(reservation.row, database, { processing: true });

    try {
      await ensureStorageDirectory('.madar-recovery', 'rep-visits', visit.visitUuid);
      const photoRows = [];
      for (const [phase, phaseFiles, capturedAtList] of [
        ['before', beforeFiles, visit.beforeCapturedAt],
        ['after', afterFiles, visit.afterCapturedAt],
      ]) {
        for (const [ordinal, file] of phaseFiles.entries()) {
          const buffer = await prepareVisitImage(file, `${phase} ${ordinal + 1}`);
          const filename = `${visit.visitUuid}_${String(ordinal + 1).padStart(4, '0')}.jpg`;
          const stagedPath = storageDirectory(stagingPath, phase, filename);
          const phaseDirectory = phase === 'before' ? 'Before' : 'After';
          const storedPath = storageDirectory(finalPath, phaseDirectory, filename);
          await writeStorageFile(stagedPath, buffer);
          photoRows.push({ phase, ordinal, stagedPath, storedPath, capturedAt: capturedAtList[ordinal] });
        }
      }
      await ensureStorageDirectory(finalPath, 'Before');
      if (afterFiles.length) await ensureStorageDirectory(finalPath, 'After');
      for (const photo of photoRows) await moveStorageFile(photo.stagedPath, photo.storedPath);
      await removeStorageDirectory(stagingPath);

      const completedVisit = recordReceivedVisit(rep, visit, reservation.row.id, photoRows, database);
      return visitResult(completedVisit, database);
    } catch (error) {
      try {
        await cleanupVisitFiles(reservation.row);
        database.prepare(`
          UPDATE rep_visits SET status = 'failed', failure_message = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'receiving'
        `).run(String(error.message ?? 'Visit ingestion failed').slice(0, 500), reservation.row.id);
      } catch (cleanupError) {
        // Keep the row in 'receiving'; startup recovery will finish cleanup before serving requests.
        console.error(`Rep visit ${visit.visitUuid} cleanup is pending: ${cleanupError.message}`);
      }
      throw error;
    }
  });
}

/** Roll back interrupted file/DB handoffs before the API starts accepting requests. */
function normalizeTrackPoint(value, label = 'location') {
  const point = requireObject(value, label);
  allowOnlyKeys(point, ['clientPointId', 'latitude', 'longitude', 'accuracy', 'speed', 'updatedAt', 'timestamp', 'isMock', 'mocked', 'is_mock', 'mock_flag']);
  for (const flag of ['isMock', 'mocked', 'is_mock', 'mock_flag']) {
    if (point[flag] !== undefined && typeof point[flag] !== 'boolean') {
      throw new HttpError(400, `${label}.${flag} must be a boolean.`);
    }
  }
  let clientPointId = null;
  if (point.clientPointId !== undefined && point.clientPointId !== null) {
    clientPointId = requireText(point.clientPointId, `${label}.clientPointId`, { maxLength: 120 });
    if (!/^[A-Za-z0-9][A-Za-z0-9:._-]*$/.test(clientPointId)) {
      throw new HttpError(400, `${label}.clientPointId contains unsupported characters.`);
    }
  }
  const { latitude, longitude, accuracy } = point;
  const speed = point.speed === undefined || point.speed === null ? 0 : point.speed;
  const rawTimestamp = point.updatedAt ?? (Number.isFinite(point.timestamp) ? new Date(point.timestamp).toISOString() : null);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180
    || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000
    || !Number.isFinite(speed) || speed < 0 || speed > 200) {
    throw new HttpError(400, `${label} must contain valid latitude, longitude, and accuracy values.`);
  }
  const updatedAt = requireText(rawTimestamp, `${label}.updatedAt`, { maxLength: 64 });
  const timestamp = new Date(updatedAt);
  if (Number.isNaN(timestamp.valueOf())) throw new HttpError(400, `${label}.updatedAt must be a valid date and time.`);
  if (point.isMock === true || point.mocked === true || point.is_mock === true || point.mock_flag === true) {
    throw new HttpError(400, 'Mock GPS locations cannot be synchronized.');
  }
  return { clientPointId, latitude, longitude, accuracy, speed, updatedAt: timestamp.toISOString() };
}

function businessDate(timestamp, database) {
  const parts = getLocalDateParts(new Date(timestamp), getTimeZone(database));
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

function refreshRepStops(userId, workDate, database) {
  const points = database.prepare(`SELECT id, latitude, longitude, accuracy, recorded_at
    FROM rep_location_breadcrumbs WHERE user_id = ? AND work_date = ?
    ORDER BY datetime(recorded_at), id`).all(userId, workDate);
  database.prepare(`UPDATE rep_location_breadcrumbs SET is_stop = 0, stop_duration_minutes = 0,
    stop_arrived_at = NULL, stop_departed_at = NULL WHERE user_id = ? AND work_date = ?`)
    .run(userId, workDate);

  const segments = [];
  let segment = [];
  const finishSegment = () => {
    if (segment.length < 2) return;
    const first = segment[0];
    const last = segment.at(-1);
    const durationMinutes = Math.floor((Date.parse(last.recorded_at) - Date.parse(first.recorded_at)) / 60000);
    if (durationMinutes >= 5) segments.push({ ids: segment.map((point) => point.id), first, last, durationMinutes });
  };

  for (const point of points) {
    const anchor = segment[0];
    const previous = segment.at(-1);
    const gap = previous ? Date.parse(point.recorded_at) - Date.parse(previous.recorded_at) : 0;
    const distance = anchor ? calculateDistanceMeters(
      anchor.latitude, anchor.longitude, point.latitude, point.longitude,
    ) : 0;
    const accuracyMargin = Math.max(Number(anchor?.accuracy ?? 0), Number(point.accuracy ?? 0));
    if (segment.length && (gap > 10 * 60 * 1000 || Math.max(0, distance - accuracyMargin) > 50)) {
      finishSegment();
      segment = [];
    }
    segment.push(point);
  }
  finishSegment();

  const markStop = database.prepare(`UPDATE rep_location_breadcrumbs SET is_stop = 1,
    stop_duration_minutes = ?, stop_arrived_at = ?, stop_departed_at = ? WHERE id = ?`);
  for (const stop of segments) {
    for (const id of stop.ids) {
      markStop.run(stop.durationMinutes, stop.first.recorded_at, stop.last.recorded_at, id);
    }
  }
  return segments.length;
}

export function recordRepLocationSignal(database, userId, rawLocation, { dutySessionId = null, insertBreadcrumb = false } = {}) {
  if (!rawLocation || typeof rawLocation !== 'object') return null;
  const latitude = Number(rawLocation.latitude);
  const longitude = Number(rawLocation.longitude);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    return null;
  }
  const accuracy = Number.isFinite(Number(rawLocation.accuracy)) && Number(rawLocation.accuracy) >= 0 ? Number(rawLocation.accuracy) : 10;
  const speed = Number.isFinite(Number(rawLocation.speed)) && Number(rawLocation.speed) >= 0 ? Number(rawLocation.speed) : 0;
  const rawTimestamp = rawLocation.updatedAt || rawLocation.captured_at || rawLocation.timestamp;
  const updatedAt = rawTimestamp && !Number.isNaN(new Date(rawTimestamp).valueOf())
    ? new Date(rawTimestamp).toISOString() : new Date().toISOString();
  const normalized = {
    clientPointId: rawLocation.clientPointId || null,
    latitude,
    longitude,
    accuracy,
    speed,
    updatedAt,
  };

  database.prepare(`
    UPDATE users SET is_online = 1,
      last_location_json = CASE
        WHEN last_location_json IS NULL OR datetime(json_extract(last_location_json, '$.updatedAt')) <= datetime(?)
          THEN ? ELSE last_location_json END
    WHERE id = ? AND role = 'rep' AND active = 1 AND deleted_at IS NULL
  `).run(updatedAt, JSON.stringify(normalized), userId);

  const openSession = database.prepare('SELECT id FROM rep_duty_sessions WHERE rep_user_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1').get(userId);
  const sessionId = dutySessionId || openSession?.id || null;

  if (insertBreadcrumb) {
    const workDate = businessDate(updatedAt, database);
    database.prepare(`
      INSERT OR IGNORE INTO rep_location_breadcrumbs
        (user_id, duty_session_id, work_date, latitude, longitude, accuracy, speed, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(userId, sessionId, workDate, latitude, longitude, accuracy, speed, updatedAt);

    if (sessionId) {
      persistTrackingPoint(database, userId, sessionId, workDate, normalized);
    }
  }

  publishOperationsEvent('rep.tracking.updated', {
    userId,
    onDuty: Boolean(sessionId),
  });

  return { sessionId, location: normalized };
}

/** Persist duty state and idempotent GPS breadcrumbs reported by a representative device. */
export function syncRepTracking(rep, input, database = db, { transitionDuty = true, restoreAttendanceDuty = false } = {}) {
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  const body = requireObject(input);
  allowOnlyKeys(body, ['onDuty', 'location', 'trail', 'is_mock', 'mock_flag']);
  if (typeof body.onDuty !== 'boolean') throw new HttpError(400, 'onDuty must be a boolean.');
  for (const flag of ['is_mock', 'mock_flag']) {
    if (body[flag] !== undefined && typeof body[flag] !== 'boolean') {
      throw new HttpError(400, `${flag} must be a boolean.`);
    }
  }
  const mockedPoint = [body.location, ...(Array.isArray(body.trail) ? body.trail : [])]
    .some((point) => point && (point.mocked === true || point.is_mock === true || point.mock_flag === true));
  if (body.is_mock === true || body.mock_flag === true || mockedPoint) {
    recordAudit({
      database,
      actorId: rep.id,
      action: 'mock_location_attempt',
      entityType: 'rep_tracking_security',
      entityId: rep.id,
      newValues: {
        is_mock: 1,
        mock_flag: 1,
        action: 'tracking',
        detected_at: new Date().toISOString(),
      },
    });
    throw new HttpError(400, 'Mock GPS locations cannot be synchronized. The attempt was recorded for review.');
  }
  const location = body.location == null ? null : normalizeTrackPoint(body.location);
  if (body.trail !== undefined && (!Array.isArray(body.trail) || body.trail.length > 500)) {
    throw new HttpError(400, 'trail must contain no more than 500 GPS points.');
  }
  const trail = (body.trail ?? []).map((point, index) => {
    try {
      return { point: normalizeTrackPoint(point, `trail[${index}]`), index };
    } catch (error) {
      const candidate = point && typeof point === 'object' && typeof point.clientPointId === 'string'
        && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,119}$/.test(point.clientPointId)
        ? point.clientPointId : null;
      return { error, index, clientPointId: candidate };
    }
  });
  const now = new Date().toISOString();
  const create = database.transaction(() => {
    let session = database.prepare(`
      SELECT id, started_at FROM rep_duty_sessions WHERE rep_user_id = ? AND ended_at IS NULL
    `).get(rep.id);
    if (restoreAttendanceDuty && !session) {
      const activeAttendance = database.prepare(`
        SELECT attendance.clock_in_time
        FROM employee_daily_attendance attendance
        JOIN employees employee ON employee.id = attendance.employee_id
        WHERE employee.user_id = ? AND attendance.clock_in_time IS NOT NULL AND attendance.clock_out_time IS NULL
        ORDER BY attendance.clock_in_time DESC, attendance.id DESC LIMIT 1
      `).get(rep.id);
      const start = Date.parse(activeAttendance?.clock_in_time);
      const freshPoint = [location, ...trail.map((entry) => entry.point)]
        .find((point) => {
          if (!point) return false;
          const captured = Date.parse(point.updatedAt);
          return captured >= start && captured <= Date.parse(now) + 5 * 60 * 1000
            && captured >= Date.parse(now) - 10 * 60 * 1000
            && previousTrackingReceipt(database, rep.id, point) === null;
        });
      if (freshPoint) {
        const startedAt = activeAttendance.clock_in_time;
        const result = database.prepare(`
          INSERT INTO rep_duty_sessions (rep_user_id, started_at, start_location_json)
          VALUES (?, ?, ?)
        `).run(rep.id, startedAt, JSON.stringify(freshPoint));
        session = { id: Number(result.lastInsertRowid), started_at: startedAt };
        recordAudit({
          database, actorId: rep.id, action: 'start_duty', entityType: 'rep_duty_session',
          entityId: session.id, newValues: { started_at: startedAt, auto_healed: true, from_gps: true }
        });
      }
    }
    if (transitionDuty && body.onDuty && !session) {
      const startedAt = location?.updatedAt ?? now;
      const result = database.prepare(`
        INSERT INTO rep_duty_sessions (rep_user_id, started_at, start_location_json)
        VALUES (?, ?, ?)
      `).run(rep.id, startedAt, location ? JSON.stringify(location) : null);
      session = { id: Number(result.lastInsertRowid), started_at: startedAt };
      recordAudit({
        database, actorId: rep.id, action: 'start_duty', entityType: 'rep_duty_session', entityId: session.id,
        newValues: { started_at: startedAt, location }
      });
    }
    let pointSessionId = session?.id ?? null;
    if (transitionDuty && !body.onDuty && session) {
      database.prepare(`
        UPDATE rep_duty_sessions SET ended_at = ?, end_location_json = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND ended_at IS NULL
      `).run(now, location ? JSON.stringify(location) : null, session.id);
      pointSessionId = session.id;
      recordAudit({
        database, actorId: rep.id, action: 'stop_duty', entityType: 'rep_duty_session', entityId: session.id,
        oldValues: { started_at: session.started_at }, newValues: { ended_at: now, location }
      });
      session = null;
    }

    const insertPoint = database.prepare(`
      INSERT OR IGNORE INTO rep_location_points
        (rep_user_id, duty_session_id, latitude, longitude, accuracy, captured_at)
      VALUES (?, ?, ?, ?, ?, ?)
  `);
    const insertBreadcrumb = database.prepare(`INSERT OR IGNORE INTO rep_location_breadcrumbs
      (user_id, duty_session_id, work_date, latitude, longitude, accuracy, speed, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    let acceptedPoints = 0;
    let duplicatePoints = 0;
    let rejectedPoints = 0;
    const pointResults = [];
    const changedDates = new Set();

    const recordResult = (clientPointId, status, reason, index = null) => {
      const result = {
        clientPointId: clientPointId ?? null,
        status,
        ...(index === null ? {} : { index }),
        ...(reason ? { reason } : {}),
      };
      pointResults.push(result);
      if (status === 'accepted') acceptedPoints += 1;
      else if (status === 'duplicate') duplicatePoints += 1;
      else rejectedPoints += 1;
      return result;
    };

    const storePoint = (point, clientPointId, index = null) => {
      const receipt = previousTrackingReceipt(database, rep.id, point);
      if (receipt === 'duplicate') return recordResult(clientPointId, 'duplicate', null, index);
      if (receipt === 'identity_conflict') return recordResult(clientPointId, 'rejected', 'identity_conflict', index);
      const ageMs = Date.now() - new Date(point.updatedAt).valueOf();
      if (ageMs > MAX_TRACK_POINT_AGE_MS) {
        return recordResult(clientPointId, 'rejected', 'older_than_retention', index);
      }
      if (ageMs < -5 * 60 * 1000) {
        return recordResult(clientPointId, 'rejected', 'future_timestamp', index);
      }
      const originalSessionId = trackingSessionForPoint(database, rep.id, point);
      if (originalSessionId === null) {
        return recordResult(clientPointId, 'rejected', 'no_duty_session', index);
      }
      const pointDate = businessDate(point.updatedAt, database);
      const canonicalInsert = persistTrackingPoint(database, rep.id, originalSessionId, pointDate, point);
      const legacyInsert = insertPoint.run(rep.id, originalSessionId, point.latitude, point.longitude,
        point.accuracy, point.updatedAt);
      const breadcrumbInsert = insertBreadcrumb.run(rep.id, originalSessionId, pointDate,
        point.latitude, point.longitude, point.accuracy, point.speed, point.updatedAt);
      if (canonicalInsert) {
        changedDates.add(pointDate);
        return recordResult(clientPointId, 'accepted', null, index);
      }
      return recordResult(clientPointId, 'duplicate', null, index);
    };

    for (const entry of trail) {
      if (entry.error) {
        recordResult(entry.clientPointId, 'rejected', 'invalid_point', entry.index);
        continue;
      }
      storePoint(entry.point, entry.point.clientPointId, entry.index);
    }

    let locationResult = null;
    if (location) {
      locationResult = storePoint(location, location.clientPointId ?? 'location');
    }

    const validTrailPoints = trail
      .filter((entry) => !entry.error && entry.point && Number.isFinite(entry.point.latitude) && Number.isFinite(entry.point.longitude))
      .map((entry) => entry.point)
      .sort((a, b) => new Date(b.updatedAt).valueOf() - new Date(a.updatedAt).valueOf());
    const latestSignal = location || validTrailPoints[0] || null;

    if (latestSignal) {
      database.prepare(`
        UPDATE users SET is_online = 1,
          last_location_json = CASE
            WHEN last_location_json IS NULL OR datetime(json_extract(last_location_json, '$.updatedAt')) <= datetime(?)
              THEN ? ELSE last_location_json END
        WHERE id = ? AND role = 'rep' AND active = 1 AND deleted_at IS NULL
      `).run(latestSignal.updatedAt, JSON.stringify(latestSignal), rep.id);
    }
    for (const workDate of changedDates) refreshRepStops(rep.id, workDate, database);
    return {
      onDuty: Boolean(session),
      acceptedPoints,
      duplicatePoints,
      rejectedPoints,
      points: pointResults,
      locationResult,
      sessionId: session ? Number(session.id) : null,
    };
  });
  return create.immediate();
}

/** Compatibility endpoint for a live location or a locally buffered trail batch. */
export function syncRepLocationPing(rep, input, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['onDuty', 'location', 'trail', 'is_mock', 'mock_flag']);
  return syncRepTracking(rep, { ...body, onDuty: body.onDuty ?? false }, database, {
    transitionDuty: false,
    restoreAttendanceDuty: true,
  });
}

export async function recoverRepVisitUploads(database = db) {
  const interrupted = database.prepare(`
    SELECT id, visit_uuid, staging_path, final_path
    FROM rep_visits WHERE status = 'receiving'
    ORDER BY id
  `).all();
  let recoveredCount = 0;
  for (const row of interrupted) {
    await cleanupVisitFiles(row);
    database.prepare(`
      UPDATE rep_visits SET status = 'failed', failure_message = 'Interrupted visit upload recovered at startup.',
        updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'receiving'
    `).run(row.id);
    recoveredCount += 1;
  }
  return { recoveredCount };
}

export function getRepFaultReasons(database = db) {
  const reasons = database.prepare(`
    SELECT reason.id, reason.name, reason.category,
      reason.category_group_id AS categoryGroupId,
      category.name AS categoryGroupName,
      reason.action_meaning AS actionMeaning,
      reason.is_countable AS countable, reason.unit
    FROM maintenance_reasons reason
    LEFT JOIN maintenance_reason_categories category ON category.id = reason.category_group_id
    WHERE reason.active = 1 AND COALESCE(category.active, 1) = 1
    ORDER BY COALESCE(category.name, reason.category) COLLATE NOCASE, reason.name COLLATE NOCASE, reason.id
  `).all();
  const categories = database.prepare(`
    SELECT id, name FROM maintenance_reason_categories
    WHERE active = 1
    ORDER BY id
  `).all();
  const actionTypes = database.prepare(`
    SELECT id, code, name FROM maintenance_action_types
    WHERE active = 1
    ORDER BY id
  `).all();
  return { success: true, reasons, categories, actionTypes };
}

export function requireRepUsername(queryValue, authenticatedUsername) {
  const username = requireText(queryValue, 'username', { maxLength: 64 });
  if (username.normalize('NFKC').toLocaleLowerCase('en-US')
    !== String(authenticatedUsername).normalize('NFKC').toLocaleLowerCase('en-US')) {
    throw new HttpError(403, 'A field representative may only request their own route.');
  }
  return username;
}

export function recordRepDeviceHeartbeat(rep, rawPayload, database) {
  const payload = requireObject(rawPayload, 'Payload must be an object.');
  const installationId = requireText(payload.installation_id || payload.installationId, 'Installation ID is required.');
  const appVersionName = String(payload.app_version_name || payload.appVersionName || 'unknown').trim();
  const appVersionCode = Number(payload.app_version_code || payload.appVersionCode) || 0;
  const deviceManufacturer = String(payload.device_manufacturer || payload.deviceManufacturer || 'unknown').trim();
  const deviceModel = String(payload.device_model || payload.deviceModel || 'unknown').trim();
  const osVersion = String(payload.os_version || payload.osVersion || 'unknown').trim();
  const apiLevel = Number(payload.api_level || payload.apiLevel) || 0;
  const locationProvider = payload.location_provider || payload.locationProvider ? String(payload.location_provider || payload.locationProvider).trim() : null;
  const hasFinePermission = payload.has_fine_permission ?? payload.hasFinePermission ? 1 : 0;
  const hasCoarsePermission = payload.has_coarse_permission ?? payload.hasCoarsePermission ? 1 : 0;
  const isGpsEnabled = payload.is_gps_enabled ?? payload.isGpsEnabled ? 1 : 0;
  const isNetworkEnabled = payload.is_network_enabled ?? payload.isNetworkEnabled ? 1 : 0;
  const clientTimestamp = Number(payload.client_timestamp || payload.clientTimestamp) || Date.now();
  const lastLocationError = payload.last_location_error || payload.lastLocationError ? String(payload.last_location_error || payload.lastLocationError).trim() : null;

  const clockOffsetMs = Date.now() - clientTimestamp;
  const clockMismatchDetected = Math.abs(clockOffsetMs) > 60_000 ? 1 : 0;

  database.prepare(`
    INSERT INTO rep_device_installations (
      installation_id, rep_user_id, app_version_name, app_version_code,
      device_manufacturer, device_model, os_version, api_level,
      location_provider, has_fine_permission, has_coarse_permission,
      is_gps_enabled, is_network_enabled, clock_offset_ms,
      clock_mismatch_detected, last_location_error, last_seen_at, updated_at
    ) VALUES (
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    )
    ON CONFLICT(installation_id, rep_user_id) DO UPDATE SET
      app_version_name = excluded.app_version_name,
      app_version_code = excluded.app_version_code,
      device_manufacturer = excluded.device_manufacturer,
      device_model = excluded.device_model,
      os_version = excluded.os_version,
      api_level = excluded.api_level,
      location_provider = excluded.location_provider,
      has_fine_permission = excluded.has_fine_permission,
      has_coarse_permission = excluded.has_coarse_permission,
      is_gps_enabled = excluded.is_gps_enabled,
      is_network_enabled = excluded.is_network_enabled,
      clock_offset_ms = excluded.clock_offset_ms,
      clock_mismatch_detected = excluded.clock_mismatch_detected,
      last_location_error = excluded.last_location_error,
      last_seen_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
  `).run(
    installationId, rep.id, appVersionName, appVersionCode,
    deviceManufacturer, deviceModel, osVersion, apiLevel,
    locationProvider, hasFinePermission, hasCoarsePermission,
    isGpsEnabled, isNetworkEnabled, clockOffsetMs,
    clockMismatchDetected, lastLocationError
  );

  const latestRelease = database.prepare(`SELECT version_code FROM apk_releases
    WHERE status = 'available' AND artifact_path = 'madar-rep-release.apk'
    ORDER BY version_code DESC LIMIT 1`).get();

  return {
    success: true,
    serverTime: Date.now(),
    clockOffsetMs,
    latestApkVersionCode: latestRelease?.version_code ?? null,
    message: 'تم تحديث بيانات تشخيص الجهاز بنجاح.',
  };
}
