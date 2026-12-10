import { randomUUID } from 'node:crypto';
import { validVisitPhotoCounts } from '../../../shared/visit-photo-policy.js';
import { pgExecutor, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { deleteFromGDrive, isGDriveConfigured, uploadToGDrive } from '../gdrive-storage.js';
import { HttpError } from '../http.js';
import {
  assertVisitCardAvailable, assertVisitCardRegion, assertVisitLines, getLocalDateParts, MAX_SELF_APPROVED_VISITS_PER_DAY,
  normalizeVisitInput, prepareVisitImage, repBusinessDayRange, repFacingReviewStatus, requireVisitOwner,
  safeStorageSegment, selfApprovalReasons, visitPayloadHash, visitPhotoFiles,
} from './service.js';
import { parsePhotoList } from './route-projection.js';

const drive = {
  async put(path, buffer) {
    if (!isGDriveConfigured()) throw new HttpError(503, 'Google Drive storage is not configured for visit photos.');
    return uploadToGDrive(path, buffer, 'image/jpeg');
  },
  remove: deleteFromGDrive,
};
const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

async function readVisitCard(tx, rep, visit) {
  if (await tx.queryOne('SELECT 1 FROM machine_correction_rename_operations LIMIT 1')) {
    throw new HttpError(409, 'A machine-folder recovery is pending. Restart the server before uploading field visits.');
  }
  const card = await tx.queryOne(`SELECT card.id AS card_id, card.order_id, card.machine_id,
    card.before_photos_json, card.after_photos_json, card.notes AS card_notes, card.status AS card_status,
    work_order.order_code, work_order.area AS order_area, work_order.status AS order_status,
    client.deleted_at AS client_deleted_at, machine.code AS machine_code, machine.name_ar AS machine_name_ar,
    machine.area AS machine_area, machine.area_name, machine.latitude, machine.longitude, machine.is_location_locked,
    machine.geofence_radius_meters, machine.active AS machine_active, machine.deleted_at AS machine_deleted_at,
    EXISTS (SELECT 1 FROM machine_correction_requests correction WHERE correction.machine_id = machine.id
      AND correction.status = 'pending' AND correction.request_type = 'machine_identity') AS correction_pending
    FROM maintenance_cards card
    JOIN maintenance_orders work_order ON work_order.id = card.order_id
    JOIN clients client ON client.id = work_order.client_id
    JOIN machines machine ON machine.id = card.machine_id
    WHERE card.id = $1 AND card.deleted_at IS NULL AND work_order.deleted_at IS NULL
    FOR UPDATE OF card FOR SHARE OF work_order, client, machine`, [visit.cardId]);
  assertVisitCardAvailable(card);
  if (!await tx.queryOne('SELECT 1 FROM maintenance_order_reps WHERE order_id = $1 AND user_id = $2 FOR SHARE',
    [card.order_id, rep.id])) {
    throw new HttpError(403, 'This work order is not assigned to your account.');
  }
  assertVisitCardRegion(rep, visit, card);
  const reasons = visit.reasonIds.length ? await tx.query(`SELECT id, name, category, action_meaning, active, is_countable, unit
    FROM maintenance_reasons WHERE id = ANY($1::bigint[]) FOR SHARE`, [visit.reasonIds]) : [];
  const activeIds = new Set(reasons.filter((reason) => Number(reason.active) === 1).map((reason) => Number(reason.id)));
  if (visit.reasonIds.some((id) => !activeIds.has(id))) {
    throw new HttpError(409, 'One or more selected maintenance reasons are no longer active. Refresh the reasons and try again.');
  }
  assertVisitLines(visit, reasons);
  if (Number(card.is_location_locked) !== 1 || !Number.isFinite(card.latitude) || !Number.isFinite(card.longitude)) {
    if (!await tx.queryOne(`SELECT 1 FROM machine_correction_requests
      WHERE machine_id = $1 AND request_type = 'location_confirmation' AND status = 'pending' LIMIT 1`, [card.machine_id])) {
      throw new HttpError(409, 'يلزم تثبيت موقع الماكينة قبل رفع صور الزيارة.');
    }
  }
  return { card, reasons };
}

async function assertVisitNotAlreadySubmitted(tx, card, rep) {
  const manual = await tx.queryOne('SELECT status FROM maintenance_card_photo_reviews WHERE card_id = $1', [card.card_id]);
  if (['pending', 'approved'].includes(manual?.status)) {
    throw new HttpError(409, 'This machine has system-uploaded photos pending review or already approved. Keep your local visit and refresh the route.');
  }
  const last = await tx.queryOne(`SELECT review.status FROM rep_visits visit JOIN rep_visit_reviews review ON review.visit_id = visit.id
    WHERE visit.card_id = $1 AND visit.status = 'completed' ORDER BY visit.id DESC LIMIT 1`, [card.card_id]);
  if ((card.card_status === 'completed' || card.order_status === 'review') && last?.status !== 'reshoot' && manual?.status !== 'reshoot') {
    throw new HttpError(409, 'This machine is completed or waiting for approval. Refresh the route.');
  }
  const lease = await tx.queryOne(`SELECT rep_user_id FROM rep_machine_work_leases
    WHERE card_id = $1 AND expires_at_ms > $2`, [card.card_id, Date.now()]);
  if (lease && Number(lease.rep_user_id) !== Number(rep.id)) {
    throw new HttpError(409, 'Another representative is working on this machine. Keep your local visit and retry after review.');
  }
  const submitted = await tx.queryOne(`SELECT 1 FROM rep_visits visit JOIN rep_visit_reviews review ON review.visit_id = visit.id
    WHERE visit.card_id = $1 AND visit.status = 'completed' AND review.status IN ('pending','approved') LIMIT 1`, [card.card_id]);
  if (submitted && !['reshoot', 'empty'].includes(manual?.status)) {
    throw new HttpError(409, 'This machine was already submitted. Refresh the route.');
  }
}

async function visitResult(tx, row, idempotent) {
  const [review, counts, lines] = await Promise.all([
    tx.queryOne('SELECT status, review_source, reason_codes_json FROM rep_visit_reviews WHERE visit_id = $1', [row.id]),
    tx.query('SELECT phase, count(*)::int AS count FROM rep_visit_photos WHERE visit_id = $1 GROUP BY phase', [row.id]),
    tx.query(`SELECT reason_id AS "reasonId", reason_label_snapshot AS label, category_snapshot AS category,
      action_meaning_snapshot AS "actionMeaning", quantity, unit_snapshot AS unit, quantity_provenance AS "quantityProvenance"
      FROM rep_visit_lines WHERE visit_id = $1 ORDER BY id`, [row.id]),
  ]);
  const photoCounts = Object.fromEntries(counts.map(({ phase, count }) => [phase, Number(count)]));
  return { success: true, status: repFacingReviewStatus(review?.status), visitUuid: row.visit_uuid,
    cardId: Number(row.card_id), workOrderId: Number(row.order_id), machineCode: row.machine_code,
    reviewSource: review?.review_source ?? 'supervisor', reasonCodes: parsePhotoList(review?.reason_codes_json).filter((code) => typeof code === 'string'),
    beforePhotoCount: photoCounts.before ?? 0, afterPhotoCount: photoCounts.after ?? 0,
    maintenanceLines: lines.map((line) => ({ ...line, reasonId: Number(line.reasonId), quantity: Number(line.quantity) })), idempotent };
}

async function readVisitTimezone(tx) {
  const timezone = (await tx.queryOne("SELECT value FROM settings WHERE key = 'timezone'"))?.value;
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone || 'Africa/Cairo' }); return timezone || 'Africa/Cairo'; }
  catch { return 'Africa/Cairo'; }
}

async function approvalOutcome(tx, repId, visit, card, before, after, timezone) {
  const representative = await tx.queryOne(`SELECT can_self_approve_visits, full_name FROM users
    WHERE id = $1 AND role = 'rep' AND active = 1 AND deleted_at IS NULL FOR UPDATE`, [repId]);
  if (!representative) throw new HttpError(403, 'Field representative access is required.');
  const reasons = [];
  if (Number(representative.can_self_approve_visits) !== 1) reasons.push('PERMISSION_DISABLED');
  else {
    const { start, end } = repBusinessDayRange(timezone);
    const approved = await tx.queryOne(`SELECT COUNT(*)::int AS count FROM rep_visit_reviews review
      JOIN rep_visits visit ON visit.id = review.visit_id WHERE visit.rep_user_id = $1 AND review.status = 'approved'
        AND review.review_source = 'self_approval' AND review.reviewed_at >= $2 AND review.reviewed_at < $3`,
    [repId, start, end]);
    if (Number(approved.count) >= MAX_SELF_APPROVED_VISITS_PER_DAY) reasons.push('DAILY_LIMIT');
  }
  const exception = await tx.queryOne(`SELECT 1 FROM rep_machine_location_change_requests
    WHERE machine_id = $1 AND (visit_uuid = $2 OR action_uuid = $2) LIMIT 1`, [card.machine_id, visit.visitUuid]);
  const reasonCodes = selfApprovalReasons(visit, card, before, after, reasons, Boolean(exception));
  return { representative, reasonCodes, approved: !reasonCodes.length };
}

function photoPath(finalPath, visitUuid, phase, ordinal) {
  const directory = phase === 'before' ? 'Before' : 'After';
  return `${finalPath}/${directory}/${visitUuid}_${String(ordinal + 1).padStart(4, '0')}.jpg`;
}

async function finishVisit(tx, rep, visit, card, catalog, row, photos, outcome) {
  const { representative, approved, reasonCodes } = outcome;
  const status = approved ? 'approved' : 'pending';
  const reviewSource = approved ? 'self_approval' : 'supervisor';
  const before = photos.filter((photo) => photo.phase === 'before');
  const after = photos.filter((photo) => photo.phase === 'after');
  for (const photo of photos) {
    await tx.execute(`INSERT INTO rep_visit_photos(visit_id,phase,ordinal,stored_path,captured_at)
      VALUES($1,$2,$3,$4,$5)`, [row.id, photo.phase, photo.ordinal, photo.storedPath, photo.capturedAt]);
  }
  for (const line of visit.maintenanceLines) {
    const reason = catalog.find((entry) => Number(entry.id) === line.reasonId);
    await tx.execute(`INSERT INTO rep_visit_lines(visit_id,reason_id,reason_label_snapshot,category_snapshot,
      action_meaning_snapshot,quantity,unit_snapshot,quantity_provenance) VALUES($1,$2,$3,$4,$5,$6,$7,'user_entered')
      ON CONFLICT(visit_id,reason_id) DO NOTHING`,
    [row.id, line.reasonId, reason.name, reason.category, reason.action_meaning, line.quantity, reason.unit]);
  }
  await tx.execute(`UPDATE rep_visits SET status='completed',before_path=$2,after_path=$3,
    failure_message=NULL,updated_at=CURRENT_TIMESTAMP,completed_at=CURRENT_TIMESTAMP WHERE id=$1`,
  [row.id, before[0]?.storedPath ?? null, after[0]?.storedPath ?? null]);
  await tx.execute(`INSERT INTO rep_visit_reviews(visit_id,status,review_source,reason_codes_json,reviewed_by,reviewed_at)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(visit_id) DO UPDATE SET status=EXCLUDED.status, review_note=NULL,
    review_source=EXCLUDED.review_source,reason_codes_json=EXCLUDED.reason_codes_json,
    reviewed_by=EXCLUDED.reviewed_by,reviewed_at=EXCLUDED.reviewed_at`,
  [row.id, status, reviewSource, JSON.stringify(reasonCodes), approved ? rep.id : null, approved ? new Date().toISOString() : null]);
  await tx.execute('DELETE FROM rep_machine_work_leases WHERE card_id = $1', [card.card_id]);
  await tx.execute("UPDATE maintenance_card_photo_reviews SET status='superseded' WHERE card_id=$1 AND status IN ('reshoot','empty')", [card.card_id]);
  const notes = String(visit.notes ?? '').trim();
  if (notes) {
    await tx.execute('UPDATE maintenance_cards SET notes=$2,updated_at=CURRENT_TIMESTAMP WHERE id=$1', [card.card_id, notes]);
    await tx.execute(`INSERT INTO machine_notes_history(machine_id,card_id,order_id,author_id,author_name,author_role,note)
      VALUES($1,$2,$3,$4,$5,'rep',$6)`, [card.machine_id, card.card_id, card.order_id, rep.id, representative.full_name ?? 'مندوب ميداني', notes]);
    await recordAuditAsync({ tx, actorId: rep.id, action: 'update_notes', entityType: 'maintenance_card', entityId: card.card_id,
      oldValues: { notes: card.card_notes ?? '' }, newValues: { notes, visit_uuid: visit.visitUuid } });
  } else {
    await tx.execute('UPDATE maintenance_cards SET updated_at=CURRENT_TIMESTAMP WHERE id=$1', [card.card_id]);
  }
  if (visit.location) {
    const { latitude, longitude, accuracy, speed, updatedAt } = visit.location;
    await tx.execute(`UPDATE users SET is_online=1,last_location_json=CASE WHEN last_location_json IS NULL
      OR (last_location_json::jsonb ->> 'updatedAt')::timestamptz <= $2::timestamptz THEN $3 ELSE last_location_json END WHERE id=$1`,
    [rep.id, updatedAt, JSON.stringify({ clientPointId: null, latitude, longitude, accuracy, speed: Math.max(0, speed ?? 0), updatedAt })]);
  }
  await recordAuditAsync({ tx, actorId: rep.id, action: 'create', entityType: 'rep_visit', entityId: row.id,
    newValues: { visit_uuid: visit.visitUuid, machine_code: visit.machineCode, region_name: visit.regionName,
      machine_condition: visit.machineCondition, card_id: visit.cardId, reason_ids: visit.reasonIds, notes: visit.notes,
      captured_at: visit.capturedAt, before_captured_at: visit.beforeCapturedAt, after_captured_at: visit.afterCapturedAt,
      before_photo_count: before.length, after_photo_count: after.length, location: visit.location,
      review_status: status, review_source: reviewSource, reason_codes: reasonCodes } });
  const photoAudit = ({ storedPath, capturedAt }) => ({ path: storedPath, captured_at: capturedAt });
  await recordAuditAsync({ tx, actorId: rep.id, action: 'rep_photos_attached', entityType: 'maintenance_card', entityId: card.card_id,
    oldValues: { before_photo_count: parsePhotoList(card.before_photos_json).length, after_photo_count: parsePhotoList(card.after_photos_json).length },
    newValues: { visit_uuid: visit.visitUuid, rep_user_id: rep.id, before: before.map(photoAudit), after: after.map(photoAudit),
      review_status: status, review_source: reviewSource, reason_codes: reasonCodes } });
  const assignments = await tx.query('SELECT user_id FROM maintenance_order_reps WHERE order_id=$1', [card.order_id]);
  await tx.execute(`INSERT INTO operations_events(event_type,payload_json,occurred_at,publication_key)
    VALUES('rep.visit.submitted',$1,CURRENT_TIMESTAMP,$2)`, [JSON.stringify({
    userId: rep.id, visitUuid: visit.visitUuid, status: repFacingReviewStatus(status), reasonCodes,
    recipientUserIds: assignments.map(({ user_id }) => Number(user_id)),
  }), randomUUID()]);
}

export async function syncRepVisitNeon(rep, input, files, executor = pgExecutor, photoStorage = drive) {
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  if (executor === pgExecutor) await ensureNeonSchema();
  const visit = normalizeVisitInput(input);
  const before = visitPhotoFiles(files, 'before');
  const after = visitPhotoFiles(files, 'after');
  if (!validVisitPhotoCounts(visit.photoPolicyVersion, before.length, after.length)) {
    throw new HttpError(400, 'Invalid visit photo counts: policy 2 requires 1–20 Before and 1–20 After photos; legacy visits require exactly three Before and up to three After.');
  }
  if (visit.beforeCapturedAt.length !== before.length || visit.afterCapturedAt.length !== after.length) {
    throw new HttpError(400, 'Each uploaded photo must have a matching capture timestamp.');
  }
  const payloadHash = await visitPayloadHash(rep.id, visit, before, after);
  return withTransaction(executor, async (tx) => {
    await tx.queryOne('SELECT pg_advisory_xact_lock(hashtext($1)) AS locked', [`madar:rep-visit:${visit.visitUuid}`]);
    const existing = await tx.queryOne('SELECT * FROM rep_visits WHERE visit_uuid = $1 FOR UPDATE', [visit.visitUuid]);
    if (existing) {
      requireVisitOwner(existing, rep.id, payloadHash);
      if (existing.status === 'completed') return visitResult(tx, existing, true);
      if (existing.status === 'receiving') {
        return { success: false, status: 'processing', visitUuid: visit.visitUuid, retryAfterMs: 1500 };
      }
    }
    const { card, reasons } = await readVisitCard(tx, rep, visit);
    await assertVisitNotAlreadySubmitted(tx, card, rep);
    const timezone = await readVisitTimezone(tx);
    const { year, month } = getLocalDateParts(new Date(visit.capturedAt), timezone);
    const finalPath = ['Areas', year, months[month - 1], safeStorageSegment(card.machine_area || 'Unassigned Area'),
      safeStorageSegment(`${card.machine_code}_${card.machine_name_ar || ''}`), safeStorageSegment(card.order_code || `order_${card.order_id}`)].join('/');
    const row = existing ?? await tx.queryOne(`INSERT INTO rep_visits(visit_uuid,rep_user_id,order_id,card_id,machine_id,
      order_code,machine_code,region_name,payload_sha256,status,machine_condition,reason_ids_json,notes,captured_at,
      before_captured_at,after_captured_at,location_json,staging_path,final_path)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'receiving',$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
    [visit.visitUuid, rep.id, card.order_id, card.card_id, card.machine_id, card.order_code, card.machine_code, card.machine_area,
      payloadHash, visit.machineCondition, JSON.stringify(visit.reasonIds), visit.notes, visit.capturedAt,
      visit.beforeCapturedAt[0], visit.afterCapturedAt[0] ?? null, visit.location ? JSON.stringify(visit.location) : null,
      `.madar-recovery/rep-visits/${visit.visitUuid}`, finalPath]);
    if (existing) {
      if (Number(existing.card_id) !== Number(card.card_id) || Number(existing.machine_id) !== Number(card.machine_id)
          || Number(existing.order_id) !== Number(card.order_id)) {
        throw new HttpError(409, 'The maintenance card changed while the visit was uploading.');
      }
      await tx.execute('UPDATE rep_visits SET final_path=$2 WHERE id=$1', [row.id, finalPath]);
    }
    const photos = [];
    const uploaded = [];
    try {
      for (const [phase, phaseFiles, timestamps] of [['before', before, visit.beforeCapturedAt], ['after', after, visit.afterCapturedAt]]) {
        for (const [ordinal, file] of phaseFiles.entries()) {
          const buffer = await prepareVisitImage(file, `${phase} ${ordinal + 1}`);
          const storedPath = photoPath(finalPath, visit.visitUuid, phase, ordinal);
          uploaded.push(storedPath);
          await photoStorage.put(storedPath, buffer);
          photos.push({ phase, ordinal, storedPath, capturedAt: timestamps[ordinal] });
        }
      }
      const outcome = await approvalOutcome(tx, rep.id, visit, card, before, after, timezone);
      await finishVisit(tx, rep, visit, card, reasons, row, photos, outcome);
      return await visitResult(tx, row, false);
    } catch (error) {
      // The transaction still owns the visit UUID here. A concurrent retry cannot publish these paths during cleanup.
      for (const path of uploaded) {
        try { await photoStorage.remove(path); } catch (cleanupError) { console.error('Visit photo cleanup failed:', cleanupError.message); }
      }
      throw error;
    }
  });
}
