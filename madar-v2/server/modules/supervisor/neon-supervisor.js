import { randomUUID } from 'node:crypto';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, allowOnlyKeys, optionalText, positiveId, requireObject } from '../http.js';
import { normalizeRepLocation } from '../rep/service.js';
import { projectRepVisitReviews } from './service.js';
import { getPendingCardPhotoReviewsNeon } from '../maintenance/neon-photo-review.js';

export async function getSupervisorRadarNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const [reps, recentVisits, openDuties] = await Promise.all([
    executor.query(
      `SELECT id, username, full_name, active, is_online, assigned_regions_json, last_location_json
       FROM users
       WHERE role = 'rep' AND deleted_at IS NULL
       ORDER BY is_online DESC, lower(full_name), id`,
    ),
    executor.query(
      `SELECT rv.id, rv.visit_uuid, rv.rep_user_id, rv.order_code, rv.machine_code,
         rv.region_name, rv.status, rv.machine_condition, rv.captured_at, rv.completed_at,
         u.full_name AS rep_name, COALESCE(rvr.status, 'pending') AS review_status
       FROM rep_visits rv
       JOIN users u ON u.id = rv.rep_user_id
       LEFT JOIN rep_visit_reviews rvr ON rvr.visit_id = rv.id
       ORDER BY rv.captured_at DESC, rv.id DESC
       LIMIT 100`,
    ),
    executor.query(
      `SELECT id, rep_user_id, started_at, start_location_json
       FROM rep_duty_sessions
       WHERE ended_at IS NULL`,
    ),
  ]);

  const dutyByRep = new Map(openDuties.map((d) => [Number(d.rep_user_id), d]));
  const representatives = reps.map((rep) => {
    const id = Number(rep.id);
    let assignedRegions = [];
    let lastLocation = null;
    try {
      const parsed = JSON.parse(rep.assigned_regions_json ?? '[]');
      if (Array.isArray(parsed)) assignedRegions = parsed;
    } catch { /* ignore */ }
    try {
      const parsed = rep.last_location_json ? JSON.parse(rep.last_location_json) : null;
      if (parsed && typeof parsed === 'object') lastLocation = parsed;
    } catch { /* ignore */ }
    const duty = dutyByRep.get(id);
    return {
      id,
      username: rep.username,
      fullName: rep.full_name,
      active: Number(rep.active ?? 0),
      isOnline: Boolean(rep.is_online),
      onDuty: Boolean(duty),
      dutyStartedAt: duty ? toIsoString(duty.started_at) : null,
      assignedRegions,
      lastLocation,
    };
  });

  return {
    representatives,
    recentVisits: recentVisits.map((v) => ({
      ...v,
      id: Number(v.id),
      rep_user_id: Number(v.rep_user_id),
      captured_at: toIsoString(v.captured_at),
      completed_at: toIsoString(v.completed_at),
    })),
    generatedAt: new Date().toISOString(),
  };
}

export async function getPendingVisitReviewsNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const officeReviews = await getPendingCardPhotoReviewsNeon(executor);
  const visits = await executor.query(`SELECT visit.*, rep.full_name AS rep_name, machine.name_ar AS machine_name,
      client.address, review.review_note
    FROM rep_visits visit JOIN rep_visit_reviews review ON review.visit_id = visit.id
    JOIN users rep ON rep.id = visit.rep_user_id
    LEFT JOIN machines machine ON machine.id = visit.machine_id
    LEFT JOIN maintenance_orders work_order ON work_order.id = visit.order_id
    LEFT JOIN clients client ON client.id = work_order.client_id
    WHERE visit.status = 'completed' AND review.status = 'pending' ORDER BY visit.captured_at, visit.id`);
  if (!visits.length) return officeReviews;
  const ids = visits.map(({ id }) => id);
  const [reasonNames, photos, maintenanceLines] = await Promise.all([
    executor.query('SELECT id, name FROM maintenance_reasons WHERE active = 1'),
    executor.query(`SELECT visit_id, phase, ordinal, stored_path, captured_at FROM rep_visit_photos
      WHERE visit_id = ANY($1::bigint[]) ORDER BY visit_id, phase, ordinal, id`, [ids]),
    executor.query('SELECT * FROM rep_visit_lines WHERE visit_id = ANY($1::bigint[]) ORDER BY visit_id, id', [ids]),
  ]);
  const repReviews = projectRepVisitReviews(visits.map((visit) => ({ ...visit,
    created_at: toIsoString(visit.created_at), captured_at: toIsoString(visit.captured_at),
    before_captured_at: toIsoString(visit.before_captured_at), after_captured_at: toIsoString(visit.after_captured_at),
  })), reasonNames, photos.map((photo) => ({ ...photo, captured_at: toIsoString(photo.captured_at) })), maintenanceLines);
  return [...repReviews, ...officeReviews]
    .sort((left, right) => String(left.capturedAt).localeCompare(String(right.capturedAt)) || left.id - right.id);
}

export async function listLocationConfirmationsNeon({ status = 'pending' } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const allowed = ['pending', 'approved', 'rejected', 'all'];
  if (!allowed.includes(status)) throw new HttpError(400, `status must be one of: ${allowed.join(', ')}.`);
  const where = status === 'all' ? '' : 'AND r.status = $1';
  const params = status === 'all' ? [] : [status];
  const rows = await executor.query(
    `SELECT r.id, r.action_uuid, r.machine_id, r.card_id, r.rep_user_id, r.location_json, r.status,
       m.code, m.name_ar, m.latitude, m.longitude, m.is_location_locked, u.full_name AS representative_name,
       review.review_note, review.created_at AS reviewed_at
     FROM machine_correction_requests r
     JOIN machines m ON m.id = r.machine_id
     JOIN users u ON u.id = r.rep_user_id
     LEFT JOIN LATERAL (
       SELECT review_note, created_at FROM machine_correction_reviews
       WHERE correction_id = r.id ORDER BY id DESC LIMIT 1
     ) review ON true
     WHERE r.request_type = 'location_confirmation' ${where}
     ORDER BY r.id DESC`,
    params,
  );
  return rows.map((r) => ({
    id: Number(r.id), requestId: Number(r.id), correctionId: Number(r.id), actionUuid: r.action_uuid,
    machineId: Number(r.machine_id), cardId: r.card_id == null ? null : Number(r.card_id), repId: Number(r.rep_user_id),
    machineCode: r.code, machineName: r.name_ar, representativeName: r.representative_name,
    proposedLocation: JSON.parse(r.location_json), status: r.status,
    reviewNote: r.review_note ?? null, reviewedAt: toIsoString(r.reviewed_at),
    approvedLocation: Number(r.is_location_locked) === 1 && r.latitude !== null && r.longitude !== null
      ? { latitude: Number(r.latitude), longitude: Number(r.longitude) } : null,
  }));
}

function mapConfirmedMachine(row) {
  return {
    id: Number(row.id), machine_id: Number(row.id), code: row.code,
    latitude: row.latitude === null ? null : Number(row.latitude),
    longitude: row.longitude === null ? null : Number(row.longitude),
    is_location_locked: Number(row.is_location_locked),
    geofence_radius_meters: Number(row.geofence_radius_meters) || 50,
    area_name: row.area_name,
  };
}

export async function reviewRepMachineLocationCorrectionNeon(correctionIdValue, input, actorIdValue, decision, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(correctionIdValue, 'correctionId');
  const actorId = positiveId(actorIdValue, 'actorId');
  if (!['approved', 'rejected'].includes(decision)) throw new HttpError(400, 'decision must be approved or rejected.');
  const body = requireObject(input ?? {});
  allowOnlyKeys(body, ['note']);
  const reviewNote = optionalText(body.note, 'note', { maxLength: 2000 });
  const outcome = await withTransaction(executor, async (tx) => {
    const reviewer = await tx.queryOne('SELECT role FROM users WHERE id=$1 AND active=1 AND deleted_at IS NULL', [actorId]);
    if (reviewer?.role !== 'admin') throw new HttpError(403, 'Administrator access is required.');
    const correction = await tx.queryOne(`SELECT id, machine_id, rep_user_id, location_json, status, request_type
      FROM machine_correction_requests WHERE id=$1 FOR UPDATE`, [id]);
    if (!correction || correction.request_type !== 'location_confirmation') {
      throw new HttpError(404, 'Machine location confirmation was not found.');
    }
    if (correction.status !== 'pending') {
      const review = await tx.queryOne('SELECT review_note FROM machine_correction_reviews WHERE correction_id=$1 ORDER BY id DESC LIMIT 1', [id]);
      if (correction.status !== decision || (review?.review_note ?? null) !== (reviewNote ?? null)) {
        throw new HttpError(409, 'This location confirmation already has a different review decision.');
      }
      const machine = await tx.queryOne('SELECT * FROM machines WHERE id=$1', [correction.machine_id]);
      return { success: true, idempotent: true, correctionId: id, status: decision, machine: mapConfirmedMachine(machine) };
    }
    const machine = await tx.queryOne(`SELECT id,code,latitude,longitude,is_location_locked,geofence_radius_meters,
      area_name,active,deleted_at FROM machines WHERE id=$1 FOR UPDATE`, [correction.machine_id]);
    if (!machine || Number(machine.active) !== 1 || machine.deleted_at !== null) {
      throw new HttpError(409, 'The machine attached to this location confirmation is no longer active.');
    }
    if (decision === 'approved' && Number(machine.is_location_locked) === 1) {
      throw new HttpError(409, 'The machine location was already locked by another approved action.');
    }
    let proposedLocation;
    try { proposedLocation = normalizeRepLocation(JSON.parse(correction.location_json)); }
    catch { throw new HttpError(409, 'The proposed machine location is invalid and cannot be approved.'); }
    if (proposedLocation.accuracy > 100) {
      throw new HttpError(409, 'The proposed machine location no longer meets the GPS accuracy requirement.');
    }
    if (decision === 'approved') {
      const changed = await tx.execute(`UPDATE machines SET latitude=$1,longitude=$2,is_location_locked=1,
        geofence_radius_meters=50,area_name=COALESCE(NULLIF(trim(area_name),''),area)
        WHERE id=$3 AND is_location_locked=0 AND active=1 AND deleted_at IS NULL`,
      [proposedLocation.latitude, proposedLocation.longitude, machine.id]);
      if (changed.rowCount !== 1) throw new HttpError(409, 'The machine location changed before the confirmation could be approved.');
    }
    await tx.execute(`UPDATE machine_correction_requests SET status=$1,resolved_machine_id=$2,updated_at=CURRENT_TIMESTAMP
      WHERE id=$3 AND status='pending'`, [decision, decision === 'approved' ? machine.id : null, id]);
    await tx.execute(`INSERT INTO machine_correction_reviews
      (correction_id,action,resolved_machine_id,review_note,actor_user_id,approved_code)
      VALUES($1,$2,$3,$4,$5,$6)`, [id, decision, decision === 'approved' ? machine.id : null, reviewNote, actorId, machine.code]);
    const updated = await tx.queryOne(`SELECT id,code,latitude,longitude,is_location_locked,geofence_radius_meters,area_name
      FROM machines WHERE id=$1`, [machine.id]);
    await recordAuditAsync({ tx, actorId, action: `machine_location_confirmation_${decision}`,
      entityType: 'machine_correction_request', entityId: id,
      oldValues: { latitude: machine.latitude, longitude: machine.longitude, is_location_locked: machine.is_location_locked,
        status: correction.status },
      newValues: { machine_id: Number(machine.id), latitude: updated.latitude, longitude: updated.longitude,
        is_location_locked: updated.is_location_locked, geofence_radius_meters: updated.geofence_radius_meters,
        status: decision, review_note: reviewNote } });
    await tx.execute(`INSERT INTO operations_events(event_type,payload_json,occurred_at,publication_key)
      VALUES('rep.machine.location-reviewed',$1,CURRENT_TIMESTAMP,$2)`,
    [JSON.stringify({ userId: Number(correction.rep_user_id), machineId: Number(machine.id), correctionId: id, status: decision }), randomUUID()]);
    return { success: true, idempotent: false, correctionId: id, status: decision,
      repId: Number(correction.rep_user_id), machine: mapConfirmedMachine(updated) };
  });
  outcome.locationConfirmation = (await listLocationConfirmationsNeon({ status: 'all' }, executor)).find((item) => item.id === id);
  return outcome;
}

export async function getSupervisorRepRouteNeon(repIdValue, dateValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const repId = positiveId(repIdValue, 'repId');
  const date = typeof dateValue === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateValue)
    ? dateValue
    : new Date().toISOString().slice(0, 10);
  const points = await executor.query(
    `SELECT id, latitude, longitude, accuracy, speed, recorded_at, is_stop, stop_duration_minutes, stop_name
     FROM rep_location_breadcrumbs
     WHERE user_id = $1 AND work_date = $2
     ORDER BY recorded_at, id`,
    [repId, date],
  );
  return {
    repId,
    date,
    points: points.map((p) => ({
      ...p,
      id: Number(p.id),
      latitude: Number(p.latitude),
      longitude: Number(p.longitude),
      accuracy: Number(p.accuracy ?? 0),
      speed: Number(p.speed ?? 0),
      is_stop: Number(p.is_stop ?? 0),
      stop_duration_minutes: Number(p.stop_duration_minutes ?? 0),
      recorded_at: toIsoString(p.recorded_at),
    })),
  };
}
export async function getSupervisorVisitPhotoPathNeon(visitIdInput, phase, ordinalInput, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const visitId = positiveId(Number(visitIdInput), 'visitId');
  if (!['before', 'after'].includes(phase)) throw new HttpError(400, 'phase must be before or after.');
  const ordinal = ordinalInput == null ? null : positiveId(Number(ordinalInput), 'ordinal') - 1;
  const row = await executor.queryOne(`SELECT visit.before_path, visit.after_path, photo.stored_path
    FROM rep_visits visit JOIN rep_visit_reviews review ON review.visit_id = visit.id
    LEFT JOIN LATERAL (SELECT stored_path FROM rep_visit_photos
      WHERE visit_id = visit.id AND phase = $2 AND ($3::bigint IS NULL OR ordinal = $3)
      ORDER BY ordinal, id LIMIT 1) photo ON true
    WHERE visit.id = $1 AND visit.status = 'completed'`, [visitId, phase, ordinal]);
  const path = row?.stored_path ?? (ordinal === null ? row?.[`${phase}_path`] : null);
  if (!path) throw new HttpError(404, 'Visit photo was not found.');
  return path;
}
