import { createHash, randomUUID } from 'node:crypto';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { deleteFromGDrive, downloadFromGDrive, isGDriveConfigured, uploadToGDrive } from '../gdrive-storage.js';
import { compressFieldImage } from '../upload.js';
import { HttpError, allowOnlyKeys, optionalText, positiveId, requireObject } from '../http.js';
import { actionUuid, calculateDistanceMeters, normalizeRepLocation } from './service.js';
import { hasUniversalAccess, regionKey } from './route-projection.js';

const MAX_FIELD_CONFIRMATION_ACCURACY_METERS = 100;
const locationEvidenceStorage = {
  put: uploadToGDrive,
  remove: deleteFromGDrive,
  async get(path) { return (await downloadFromGDrive(path)).buffer; },
};

function payloadHash(payload, evidenceBuffer = null) {
  const hash = createHash('sha256').update(JSON.stringify(payload));
  if (evidenceBuffer?.length) hash.update('\0evidence\0').update(evidenceBuffer);
  return hash.digest('hex');
}

function sameAction(existing, repId, machineId, hash) {
  if (Number(existing.rep_user_id) !== Number(repId) || Number(existing.machine_id) !== Number(machineId)
      || existing.payload_sha256 !== hash) {
    throw new HttpError(409, 'This action UUID was already used with different content.');
  }
}

async function findAssignedRepMachine(rep, machineId, cardId, tx) {
  const row = await tx.queryOne(`SELECT machine.id AS machine_id,machine.code AS machine_code,machine.name_ar AS machine_name_ar,
      machine.area AS machine_area,machine.area_name,machine.latitude,machine.longitude,machine.is_location_locked,
      machine.geofence_radius_meters,machine.active AS machine_active,machine.deleted_at AS machine_deleted_at,
      EXISTS(SELECT 1 FROM machine_correction_requests correction WHERE correction.machine_id=machine.id
        AND correction.status='pending' AND correction.request_type='machine_identity') AS correction_pending,
      card.id AS card_id,card.order_id,card.status AS card_status,card.deleted_at AS card_deleted_at,
      order_record.order_code,order_record.area AS order_area,order_record.status AS order_status,
      order_record.deleted_at AS order_deleted_at,client.deleted_at AS client_deleted_at
    FROM machines machine JOIN maintenance_cards card ON card.machine_id=machine.id
    JOIN maintenance_orders order_record ON order_record.id=card.order_id
    JOIN clients client ON client.id=order_record.client_id
    WHERE machine.id=$1 AND card.id=$2`, [machineId, cardId]);
  if (!row || Number(row.machine_active) !== 1 || row.machine_deleted_at !== null || row.card_deleted_at !== null
      || row.card_status === 'excluded' || row.order_deleted_at !== null
      || ['archived', 'review'].includes(row.order_status) || row.client_deleted_at !== null) {
    throw new HttpError(409, 'This machine is no longer available on the active route. Refresh the route and try again.');
  }
  if (row.correction_pending) {
    throw new HttpError(409, 'A wrong-machine report is awaiting administrator review. This machine is paused until the review is complete.');
  }
  if (!await tx.queryOne('SELECT 1 FROM maintenance_order_reps WHERE order_id=$1 AND user_id=$2', [row.order_id, rep.id])) {
    throw new HttpError(403, 'This work order is not assigned to your account.');
  }
  const assignedRegions = Array.isArray(rep.assignedRegions) ? rep.assignedRegions : [];
  if (!hasUniversalAccess(assignedRegions) && !assignedRegions.map(regionKey).includes(regionKey(row.machine_area))) {
    throw new HttpError(403, 'This machine is outside your assigned regions.');
  }
  const orderAreas = String(row.order_area ?? '').split(/[،,]/).map(regionKey).filter(Boolean);
  if (orderAreas.length && !orderAreas.includes(regionKey(row.machine_area))) {
    throw new HttpError(403, 'This machine is outside the work order regions.');
  }
  return row;
}

function mapConfirmedMachine(row) {
  return {
    id: Number(row.id), machine_id: Number(row.id), code: row.code,
    latitude: row.latitude == null ? null : Number(row.latitude), longitude: row.longitude == null ? null : Number(row.longitude),
    is_location_locked: Number(row.is_location_locked), geofence_radius_meters: Number(row.geofence_radius_meters) || 50,
    area_name: row.area_name,
  };
}

async function getLocationConfirmation(correctionId, repId, tx) {
  const row = await tx.queryOne(`SELECT request.id,request.action_uuid,request.machine_id,request.card_id,request.rep_user_id,
      request.location_json,request.status,machine.code,machine.name_ar,machine.latitude,machine.longitude,
      machine.is_location_locked,representative.full_name AS representative_name,review.review_note,review.created_at AS reviewed_at
    FROM machine_correction_requests request JOIN machines machine ON machine.id=request.machine_id
    JOIN users representative ON representative.id=request.rep_user_id
    LEFT JOIN LATERAL (SELECT review_note,created_at FROM machine_correction_reviews
      WHERE correction_id=request.id ORDER BY id DESC LIMIT 1) review ON true
    WHERE request.id=$1 AND request.request_type='location_confirmation' AND ($2::bigint IS NULL OR request.rep_user_id=$2)`,
  [correctionId, repId]);
  if (!row) return null;
  return {
    id: Number(row.id), requestId: Number(row.id), correctionId: Number(row.id), actionUuid: row.action_uuid,
    machineId: Number(row.machine_id), cardId: row.card_id == null ? null : Number(row.card_id), repId: Number(row.rep_user_id),
    machineCode: row.code, machineName: row.name_ar, representativeName: row.representative_name,
    proposedLocation: JSON.parse(row.location_json), status: row.status, reviewNote: row.review_note ?? null,
    reviewedAt: toIsoString(row.reviewed_at),
    approvedLocation: Number(row.is_location_locked) === 1 && row.latitude != null && row.longitude != null
      ? { latitude: Number(row.latitude), longitude: Number(row.longitude) } : null,
  };
}

export async function confirmRepMachineLocationNeon(rep, machineIdValue, input, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  const body = requireObject(input);
  allowOnlyKeys(body, ['actionUuid', 'cardId', 'location', 'allowPendingReview']);
  if (body.allowPendingReview !== undefined && typeof body.allowPendingReview !== 'boolean') {
    throw new HttpError(400, 'allowPendingReview must be a boolean when provided.');
  }
  const uuid = actionUuid(body.actionUuid);
  const cardId = positiveId(body.cardId, 'cardId');
  const machineId = positiveId(machineIdValue, 'machineId');
  const location = normalizeRepLocation(body.location);
  if (location.isMock === true) throw new HttpError(400, 'Mocked GPS locations cannot confirm a machine position.');
  if (location.accuracy > MAX_FIELD_CONFIRMATION_ACCURACY_METERS) {
    throw new HttpError(400, `GPS accuracy must be ${MAX_FIELD_CONFIRMATION_ACCURACY_METERS} metres or better before confirming a machine location.`);
  }
  const ageMs = Date.now() - Date.parse(location.updatedAt);
  const isFresh = ageMs <= 5 * 60_000 && ageMs >= -60_000;
  if (!isFresh && (body.allowPendingReview !== true || ageMs < -60_000 || ageMs > 30 * 24 * 60 * 60_000)) {
    throw new HttpError(400, 'A current GPS reading is required for first location confirmation.');
  }
  const status = isFresh ? 'approved' : 'pending';
  const hash = payloadHash({ repId: Number(rep.id), machineId, cardId, location });
  const existing = await executor.queryOne('SELECT id,action_uuid,rep_user_id,machine_id,payload_sha256,request_type,status FROM machine_correction_requests WHERE action_uuid=$1', [uuid]);
  if (existing) {
    if (existing.request_type !== 'location_confirmation') throw new HttpError(409, 'This action UUID was already used for a different machine correction.');
    sameAction(existing, rep.id, machineId, hash);
    const machine = await executor.queryOne('SELECT id,code,latitude,longitude,is_location_locked,geofence_radius_meters,area_name FROM machines WHERE id=$1', [machineId]);
    return { success: true, idempotent: true, correctionId: Number(existing.id), verificationId: Number(existing.id),
      status: existing.status, machine: mapConfirmedMachine(machine), proposedLocation: location,
      locationConfirmation: await getLocationConfirmation(existing.id, Number(rep.id), executor) };
  }
  const result = await withTransaction(executor, async (tx) => {
    const assignedMachine = await findAssignedRepMachine(rep, machineId, cardId, tx);
    const current = await tx.queryOne(`SELECT id,code,name_ar,latitude,longitude,is_location_locked,geofence_radius_meters,
      area_name,active,deleted_at FROM machines WHERE id=$1 FOR UPDATE`, [machineId]);
    if (!current || Number(current.active) !== 1 || current.deleted_at !== null) throw new HttpError(404, 'Active machine was not found.');
    if (Number(current.is_location_locked) === 1) {
      throw new HttpError(409, 'This machine location has already been confirmed. Submit a correction for administrator review if it is wrong.');
    }
    if (current.latitude !== null || current.longitude !== null) {
      throw new HttpError(409, 'Existing machine coordinates require administrator review before changing the location.');
    }
    const assigned = await tx.queryOne(`SELECT 1 FROM maintenance_order_reps assignment
      JOIN maintenance_cards card ON card.order_id=assignment.order_id
      JOIN maintenance_orders order_record ON order_record.id=card.order_id
      WHERE assignment.order_id=$1 AND assignment.user_id=$2 AND card.id=$3 AND card.machine_id=$4
        AND card.deleted_at IS NULL AND card.status!='excluded' AND order_record.deleted_at IS NULL
        AND order_record.status='in_progress' FOR SHARE OF assignment,card,order_record`,
    [assignedMachine.order_id, rep.id, cardId, machineId]);
    if (!assigned) throw new HttpError(409, 'The machine assignment changed. Refresh the route and try again.');
    if (await tx.queryOne(`SELECT id FROM machine_correction_requests WHERE machine_id=$1
      AND request_type='location_confirmation' AND status='pending' LIMIT 1`, [machineId])) {
      throw new HttpError(409, 'An earlier location proposal is pending; resolve it before confirming another position.');
    }
    await tx.queryOne(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [uuid]);
    const repeated = await tx.queryOne('SELECT id,action_uuid,rep_user_id,machine_id,payload_sha256,request_type,status FROM machine_correction_requests WHERE action_uuid=$1', [uuid]);
    if (repeated) {
      if (repeated.request_type !== 'location_confirmation') throw new HttpError(409, 'This action UUID was already used for a different machine correction.');
      sameAction(repeated, rep.id, machineId, hash);
      return { success: true, idempotent: true, correctionId: Number(repeated.id), verificationId: Number(repeated.id), status: repeated.status,
        machine: mapConfirmedMachine(current), proposedLocation: location,
        locationConfirmation: await getLocationConfirmation(repeated.id, Number(rep.id), tx) };
    }
    const inserted = await tx.queryOne(`INSERT INTO machine_correction_requests
      (action_uuid,payload_sha256,rep_user_id,machine_id,card_id,request_type,reported_code,reported_name,location_json,captured_at,status)
      VALUES($1,$2,$3,$4,$5,'location_confirmation',$6,$7,$8,$9,$10) RETURNING id`,
    [uuid, hash, rep.id, machineId, cardId, current.code, current.name_ar, JSON.stringify(location), location.updatedAt, status]);
    const correctionId = Number(inserted.id);
    await tx.execute(`UPDATE users SET is_online=1,last_location_json=CASE WHEN last_location_json IS NULL
      OR (last_location_json::jsonb->>'updatedAt')::timestamptz <= $1::timestamptz THEN $2 ELSE last_location_json END
      WHERE id=$3 AND role='rep' AND active=1 AND deleted_at IS NULL`, [location.updatedAt, JSON.stringify({
      clientPointId: null, latitude: location.latitude, longitude: location.longitude, accuracy: location.accuracy,
      speed: Number(location.speed) || 0, updatedAt: location.updatedAt,
    }), rep.id]);
    if (status === 'approved') {
      const locked = await tx.execute(`UPDATE machines SET latitude=$1,longitude=$2,is_location_locked=1,
        geofence_radius_meters=50,area_name=COALESCE(NULLIF(trim(area_name),''),area)
        WHERE id=$3 AND is_location_locked=0 AND latitude IS NULL AND longitude IS NULL AND active=1 AND deleted_at IS NULL`,
      [location.latitude, location.longitude, machineId]);
      if (locked.rowCount !== 1) throw new HttpError(409, 'The machine location changed before it could be confirmed.');
      await tx.execute('UPDATE machine_correction_requests SET resolved_machine_id=$1 WHERE id=$2', [machineId, correctionId]);
      await tx.execute(`INSERT INTO machine_correction_reviews(correction_id,action,resolved_machine_id,actor_user_id,approved_code)
        VALUES($1,'approved',$2,$3,$4)`, [correctionId, machineId, rep.id, current.code]);
    }
    await recordAuditAsync({ tx, actorId: rep.id,
      action: status === 'approved' ? 'machine_location_self_confirmed' : 'machine_location_pending_review',
      entityType: 'machine_correction_request', entityId: correctionId,
      oldValues: { latitude: current.latitude, longitude: current.longitude, is_location_locked: current.is_location_locked },
      newValues: { request_type: 'location_confirmation', latitude: location.latitude, longitude: location.longitude,
        accuracy: location.accuracy, status, card_id: cardId, captured_at: location.updatedAt } });
    const updated = await tx.queryOne('SELECT id,code,latitude,longitude,is_location_locked,geofence_radius_meters,area_name FROM machines WHERE id=$1', [machineId]);
    return { success: true, idempotent: false, correctionId, verificationId: correctionId, status,
      machine: mapConfirmedMachine(updated), proposedLocation: location,
      locationConfirmation: await getLocationConfirmation(correctionId, Number(rep.id), tx) };
  });
  return result;
}

export async function submitRepMachineLocationChangeNeon(rep, machineIdValue, input, evidenceFile, executor = pgExecutor,
  fileStorage = locationEvidenceStorage) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  const body = requireObject(input, 'location change request');
  allowOnlyKeys(body, ['actionUuid', 'cardId', 'location', 'note', 'visitUuid', 'actualConfirmedLocation', 'allowPendingReview']);
  if (body.allowPendingReview !== undefined && typeof body.allowPendingReview !== 'boolean') {
    throw new HttpError(400, 'allowPendingReview must be a boolean when provided.');
  }
  const uuid = actionUuid(body.actionUuid);
  const cardId = positiveId(body.cardId, 'cardId');
  const machineId = positiveId(machineIdValue, 'machineId');
  const location = normalizeRepLocation(body.location);
  if (location.isMock === true) throw new HttpError(400, 'Mocked GPS locations cannot request a machine location change.');
  if (location.accuracy > MAX_FIELD_CONFIRMATION_ACCURACY_METERS) {
    throw new HttpError(400, `GPS accuracy must be ${MAX_FIELD_CONFIRMATION_ACCURACY_METERS} metres or better.`);
  }
  const ageMs = Date.now() - Date.parse(location.updatedAt);
  if (ageMs < -60_000 || (ageMs > 5 * 60_000 && (body.allowPendingReview !== true || ageMs > 30 * 24 * 60 * 60_000))) {
    throw new HttpError(400, 'A current GPS reading is required.');
  }
  const note = optionalText(body.note, 'note', { maxLength: 2000 });
  const visitUuid = body.visitUuid ? String(body.visitUuid).trim() : null;
  const actualConfirmedLocation = body.actualConfirmedLocation ? normalizeRepLocation(body.actualConfirmedLocation) : location;
  let evidence = null;
  if (evidenceFile) {
    if (!Buffer.isBuffer(evidenceFile.buffer) || !evidenceFile.buffer.length) throw new HttpError(400, 'Location evidence is empty or invalid.');
    try { evidence = await compressFieldImage(evidenceFile.buffer, { width: 1600, height: 1600, quality: 78 }); }
    catch { throw new HttpError(400, 'Location evidence must be a valid JPEG, PNG, or WebP image.'); }
  }
  const hash = payloadHash({ repId: Number(rep.id), machineId, cardId, location, note, visitUuid, actualConfirmedLocation,
    evidenceSha256: evidence ? createHash('sha256').update(evidence.buffer).digest('hex') : null });
  const existing = await executor.queryOne(`SELECT id,rep_user_id,machine_id,payload_sha256,status FROM rep_machine_location_change_requests
    WHERE action_uuid=$1`, [uuid]);
  if (existing) {
    sameAction(existing, rep.id, machineId, hash);
    return { success: true, idempotent: true, requestId: Number(existing.id), status: existing.status };
  }
  if (visitUuid) {
    const existingVisit = await executor.queryOne(`SELECT id,rep_user_id,machine_id,status FROM rep_machine_location_change_requests WHERE visit_uuid=$1`, [visitUuid]);
    if (existingVisit && Number(existingVisit.rep_user_id) === Number(rep.id) && Number(existingVisit.machine_id) === machineId) {
      return { success: true, idempotent: true, requestId: Number(existingVisit.id), status: existingVisit.status };
    }
  }
  const machine = await withTransaction(executor, async (tx) => findAssignedRepMachine(rep, machineId, cardId, tx));
  if (Number(machine.is_location_locked) !== 1 || !Number.isFinite(Number(machine.latitude)) || !Number.isFinite(Number(machine.longitude))) {
    throw new HttpError(409, 'Only a previously confirmed machine position can be changed through this approval workflow.');
  }
  if (evidence && fileStorage === locationEvidenceStorage && !isGDriveConfigured()) {
    throw new HttpError(503, 'Google Drive storage is not configured for location evidence.');
  }
  const path = evidence ? `RepSupport/LocationEvidence/${uuid}-${hash.slice(0, 16)}.jpg` : null;
  if (evidence) await fileStorage.put(path, evidence.buffer, 'image/jpeg');
  try {
    const result = await withTransaction(executor, async (tx) => {
      await tx.queryOne('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [uuid]);
      const replay = await tx.queryOne('SELECT id,rep_user_id,machine_id,payload_sha256,status FROM rep_machine_location_change_requests WHERE action_uuid=$1', [uuid]);
      if (replay) {
        sameAction(replay, rep.id, machineId, hash);
        return { success: true, idempotent: true, requestId: Number(replay.id), status: replay.status };
      }
      const assigned = await findAssignedRepMachine(rep, machineId, cardId, tx);
      const current = await tx.queryOne(`SELECT latitude,longitude,is_location_locked FROM machines
        WHERE id=$1 AND active=1 AND deleted_at IS NULL FOR UPDATE`, [machineId]);
      if (!current || Number(current.is_location_locked) !== 1 || Number(current.latitude) !== Number(assigned.latitude)
          || Number(current.longitude) !== Number(assigned.longitude)) {
        throw new HttpError(409, 'The machine location changed; refresh and submit a new request.');
      }
      if (!visitUuid && await tx.queryOne(`SELECT 1 FROM rep_machine_location_change_requests
        WHERE machine_id=$1 AND status='pending' AND visit_uuid IS NULL LIMIT 1`, [machineId])) {
        throw new HttpError(409, 'A location change request is already awaiting administrator review.');
      }
      const distance = calculateDistanceMeters(location.latitude, location.longitude, Number(current.latitude), Number(current.longitude));
      const inserted = await tx.queryOne(`INSERT INTO rep_machine_location_change_requests
        (action_uuid,payload_sha256,rep_user_id,machine_id,card_id,visit_uuid,old_latitude,old_longitude,
         actual_confirmed_latitude,actual_confirmed_longitude,proposed_latitude,proposed_longitude,gps_accuracy,distance_meters,
         captured_at,note,evidence_path,evidence_content_type)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
      [uuid, hash, rep.id, machineId, cardId, visitUuid, current.latitude, current.longitude,
        actualConfirmedLocation.latitude, actualConfirmedLocation.longitude, location.latitude, location.longitude,
        location.accuracy, distance, location.updatedAt, note, path, evidence ? 'image/jpeg' : null]);
      const requestId = Number(inserted.id);
      await recordAuditAsync({ tx, actorId: rep.id, action: 'created', entityType: 'rep_machine_location_change', entityId: requestId,
        newValues: { machine_id: machineId, card_id: cardId, visit_uuid: visitUuid,
          old_latitude: current.latitude, old_longitude: current.longitude,
          actual_confirmed_latitude: actualConfirmedLocation.latitude, actual_confirmed_longitude: actualConfirmedLocation.longitude,
          proposed_latitude: location.latitude, proposed_longitude: location.longitude, gps_accuracy: location.accuracy,
          distance_meters: distance, evidence_attached: Boolean(path), status: 'pending' } });
      await tx.execute(`INSERT INTO operations_events(event_type,payload_json,occurred_at,publication_key)
        VALUES('rep.machine.location-change-requested',$1,CURRENT_TIMESTAMP,$2)`,
      [JSON.stringify({ userId: Number(rep.id), machineId, requestId }), randomUUID()]);
      return { success: true, idempotent: false, requestId, status: 'pending' };
    });
    return result;
  } catch (error) {
    if (path) { try { await fileStorage.remove(path); } catch { /* Keep the request failure primary. */ } }
    throw error;
  }
}

export async function getRepMachineLocationChangeEvidenceNeon(requestIdValue, repIdValue = null, executor = pgExecutor,
  fileStorage = locationEvidenceStorage) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const requestId = positiveId(requestIdValue, 'requestId');
  const repId = repIdValue == null ? null : positiveId(repIdValue, 'repId');
  const row = await executor.queryOne(`SELECT evidence_path,evidence_content_type FROM rep_machine_location_change_requests
    WHERE id=$1 AND evidence_path IS NOT NULL AND ($2::bigint IS NULL OR rep_user_id=$2)`, [requestId, repId]);
  if (!row) throw new HttpError(404, 'Location evidence was not found.');
  return { bytes: await fileStorage.get(row.evidence_path), contentType: row.evidence_content_type };
}

export async function listRepMachineLocationChangeRequestsNeon({ status = 'pending', repId = null } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (!['pending', 'approved', 'rejected', 'exception_only', 'all'].includes(status)) throw new HttpError(400, 'Invalid request status.');
  const id = repId == null ? null : positiveId(repId, 'repId');
  const rows = await executor.query(`SELECT request.*,machine.code AS machine_code,machine.name_ar AS machine_name,
      machine.latitude AS current_machine_latitude,machine.longitude AS current_machine_longitude,
      representative.full_name AS representative_name,reviewer.full_name AS reviewer_name,order_record.order_code
    FROM rep_machine_location_change_requests request
    JOIN machines machine ON machine.id=request.machine_id JOIN users representative ON representative.id=request.rep_user_id
    JOIN maintenance_cards card ON card.id=request.card_id JOIN maintenance_orders order_record ON order_record.id=card.order_id
    LEFT JOIN users reviewer ON reviewer.id=request.reviewer_user_id
    WHERE ($1='all' OR request.status=$1) AND ($2::bigint IS NULL OR request.rep_user_id=$2)
    ORDER BY request.id DESC`, [status, id]);
  const requests = [];
  for (const row of rows) {
    let visitPhotos = [];
    if (row.visit_uuid) {
      const visit = await executor.queryOne(`SELECT id,before_path,after_path,before_captured_at,after_captured_at,captured_at
        FROM rep_visits WHERE visit_uuid=$1`, [row.visit_uuid]);
      if (visit) {
        const photos = await executor.query(`SELECT phase,ordinal,captured_at FROM rep_visit_photos
          WHERE visit_id=$1 ORDER BY phase DESC,ordinal ASC`, [visit.id]);
        if (photos.length) visitPhotos = photos.map((photo) => ({
          id: `vphoto-${photo.phase}-${photo.ordinal}`,
          url: `/api/supervisor/visits/${visit.id}/photos/${photo.phase}/${Number(photo.ordinal) + 1}`,
          phase: photo.phase === 'before' ? 'قبل الصيانة' : 'بعد الصيانة',
          phaseLabel: photo.phase === 'before' ? 'قبل الصيانة' : 'بعد الصيانة', capturedAt: toIsoString(photo.captured_at),
        }));
        else {
          if (visit.before_path) visitPhotos.push({ id: 'vphoto-before-0', url: `/api/supervisor/visits/${visit.id}/photos/before/1`,
            phase: 'قبل الصيانة', phaseLabel: 'قبل الصيانة', capturedAt: toIsoString(visit.before_captured_at ?? visit.captured_at) });
          if (visit.after_path) visitPhotos.push({ id: 'vphoto-after-0', url: `/api/supervisor/visits/${visit.id}/photos/after/1`,
            phase: 'بعد الصيانة', phaseLabel: 'بعد الصيانة', capturedAt: toIsoString(visit.after_captured_at ?? visit.captured_at) });
        }
      }
    }
    const oldLatitude = row.old_latitude == null ? null : Number(row.old_latitude);
    const oldLongitude = row.old_longitude == null ? null : Number(row.old_longitude);
    const currentLatitude = row.current_machine_latitude == null ? null : Number(row.current_machine_latitude);
    const currentLongitude = row.current_machine_longitude == null ? null : Number(row.current_machine_longitude);
    requests.push({ id: Number(row.id), requestId: Number(row.id), actionUuid: row.action_uuid,
      visitUuid: row.visit_uuid ?? null, representativeId: Number(row.rep_user_id), representativeName: row.representative_name,
      machineId: Number(row.machine_id), machineCode: row.machine_code, machineName: row.machine_name,
      cardId: Number(row.card_id), orderCode: row.order_code, status: row.status,
      oldLocation: oldLatitude == null || oldLongitude == null ? null : { latitude: oldLatitude, longitude: oldLongitude },
      actualConfirmedLocation: row.actual_confirmed_latitude == null || row.actual_confirmed_longitude == null ? null
        : { latitude: Number(row.actual_confirmed_latitude), longitude: Number(row.actual_confirmed_longitude) },
      currentMachineLocation: currentLatitude == null || currentLongitude == null ? null
        : { latitude: currentLatitude, longitude: currentLongitude },
      hasLocationChanged: oldLatitude != null && oldLongitude != null && currentLatitude != null && currentLongitude != null
        && (Math.abs(currentLatitude - oldLatitude) > 0.000001 || Math.abs(currentLongitude - oldLongitude) > 0.000001),
      proposedLocation: { latitude: Number(row.proposed_latitude), longitude: Number(row.proposed_longitude), accuracy: Number(row.gps_accuracy) },
      distanceMeters: Number(row.distance_meters), capturedAt: toIsoString(row.captured_at), note: row.note,
      hasEvidence: Boolean(row.evidence_path), reviewerName: row.reviewer_name, reviewNote: row.review_note,
      visitPhotos, createdAt: toIsoString(row.created_at), reviewedAt: toIsoString(row.reviewed_at) });
  }
  return requests;
}

export async function reviewRepMachineLocationChangeNeon(requestIdValue, input, actorIdValue, decision, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const requestId = positiveId(requestIdValue, 'requestId');
  const actorId = positiveId(actorIdValue, 'actorId');
  if (!['approved', 'rejected', 'exception_only'].includes(decision)) throw new HttpError(400, 'Invalid location change decision.');
  const body = requireObject(input ?? {});
  allowOnlyKeys(body, ['note']);
  const note = optionalText(body.note, 'note', { maxLength: 2000 });
  return withTransaction(executor, async (tx) => {
    const reviewer = await tx.queryOne('SELECT role FROM users WHERE id=$1 AND active=1 AND deleted_at IS NULL', [actorId]);
    if (reviewer?.role !== 'admin') throw new HttpError(403, 'Administrator access is required.');
    const request = await tx.queryOne('SELECT * FROM rep_machine_location_change_requests WHERE id=$1 FOR UPDATE', [requestId]);
    if (!request) throw new HttpError(404, 'Location change request was not found.');
    if (request.status !== 'pending') {
      if (request.status === decision && (request.review_note ?? null) === (note ?? null)) {
        return { repId: Number(request.rep_user_id), machineId: Number(request.machine_id), requestId, status: decision, idempotent: true };
      }
      throw new HttpError(409, 'This location change request has already been reviewed.');
    }
    const machine = await tx.queryOne(`SELECT id,latitude,longitude,is_location_locked,geofence_radius_meters
      FROM machines WHERE id=$1 AND active=1 AND deleted_at IS NULL FOR UPDATE`, [request.machine_id]);
    if (!machine) throw new HttpError(409, 'The machine is no longer active.');
    if (decision === 'approved') {
      if (Number(machine.is_location_locked) !== 1 || Number(machine.latitude) !== Number(request.old_latitude)
          || Number(machine.longitude) !== Number(request.old_longitude)) {
        throw new HttpError(409, 'The machine location changed since this request was submitted.');
      }
      const changed = await tx.execute(`UPDATE machines SET latitude=$1,longitude=$2,is_location_locked=1
        WHERE id=$3 AND is_location_locked=1 AND latitude=$4 AND longitude=$5 AND active=1 AND deleted_at IS NULL`,
      [request.proposed_latitude, request.proposed_longitude, request.machine_id, request.old_latitude, request.old_longitude]);
      if (changed.rowCount !== 1) throw new HttpError(409, 'The machine location changed before approval could be applied.');
    }
    await tx.execute(`UPDATE rep_machine_location_change_requests SET status=$1,reviewer_user_id=$2,review_note=$3,
      reviewed_at=CURRENT_TIMESTAMP WHERE id=$4 AND status='pending'`, [decision, actorId, note, requestId]);
    await recordAuditAsync({ tx, actorId, action: `location_change_${decision}`, entityType: 'machine', entityId: request.machine_id,
      oldValues: { latitude: request.old_latitude, longitude: request.old_longitude, request_status: request.status },
      newValues: { latitude: decision === 'approved' ? request.proposed_latitude : machine.latitude,
        longitude: decision === 'approved' ? request.proposed_longitude : machine.longitude,
        request_status: decision, request_id: requestId, review_note: note } });
    await tx.execute(`INSERT INTO operations_events(event_type,payload_json,occurred_at,publication_key)
      VALUES('rep.machine.location-change-reviewed',$1,CURRENT_TIMESTAMP,$2)`,
    [JSON.stringify({ userId: Number(request.rep_user_id), machineId: Number(request.machine_id), requestId, status: decision }), randomUUID()]);
    return { repId: Number(request.rep_user_id), machineId: Number(request.machine_id), requestId, status: decision, idempotent: false };
  });
}
