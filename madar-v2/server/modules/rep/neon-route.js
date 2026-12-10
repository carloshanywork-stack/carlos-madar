import { randomUUID } from 'node:crypto';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { allowOnlyKeys, HttpError, positiveId, requireObject } from '../http.js';
import { buildRepRoute, hasUniversalAccess, regionKey, repRouteQueries } from './route-projection.js';
import { actionUuid, normalizeRepLocation, repFacingReviewStatus, validateMachineGeofence } from './service.js';

function neonQuery(sql) {
  let index = 0;
  return sql.replace(/IN \(SELECT value FROM json_each\(\?\)\)/g, '= ANY(?::bigint[])')
    .replace(/datetime\(visit\.created_at\)/g, 'visit.created_at')
    .replace(/(machine\.(?:area|code)) COLLATE NOCASE/g, 'lower($1)')
    .replace(/AS (reasonId|quantityProvenance)\b/g, 'AS "$1"')
    .replace(/\?/g, () => '$' + (++index));
}

export async function listRepLocationConfirmationsNeon(repId, executor = pgExecutor, cardIds = null) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(`
    SELECT request.id, request.action_uuid, request.machine_id, request.card_id, request.rep_user_id,
      request.location_json, request.status, machine.code, machine.name_ar,
      machine.latitude, machine.longitude, machine.is_location_locked, representative.full_name AS representative_name,
      review.review_note, review.created_at AS reviewed_at
    FROM machine_correction_requests request
    JOIN machines machine ON machine.id = request.machine_id
    JOIN users representative ON representative.id = request.rep_user_id
    LEFT JOIN LATERAL (
      SELECT review_note, created_at FROM machine_correction_reviews WHERE correction_id = request.id ORDER BY id DESC LIMIT 1
    ) review ON true
    WHERE request.request_type = 'location_confirmation' AND request.rep_user_id = $1
      AND ($2::bigint[] IS NULL OR request.card_id = ANY($2))
    ORDER BY request.id DESC`, [positiveId(repId, 'repId'), cardIds]);
  return rows.map((row) => ({
    id: Number(row.id), requestId: Number(row.id), correctionId: Number(row.id), actionUuid: row.action_uuid,
    machineId: Number(row.machine_id), cardId: row.card_id == null ? null : Number(row.card_id), repId: Number(row.rep_user_id),
    machineCode: row.code, machineName: row.name_ar, representativeName: row.representative_name,
    proposedLocation: JSON.parse(row.location_json), status: row.status,
    reviewNote: row.review_note ?? null, reviewedAt: toIsoString(row.reviewed_at),
    approvedLocation: Number(row.is_location_locked) === 1 && row.latitude !== null && row.longitude !== null
      ? { latitude: Number(row.latitude), longitude: Number(row.longitude) } : null,
  }));
}

export async function getRepTodayRouteNeon(rep, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const assignedRegions = rep.assignedRegions ?? [];
  const allowedRegions = new Set(Array.isArray(assignedRegions) ? assignedRegions.map(regionKey) : []);
  const rows = await executor.query(neonQuery(repRouteQueries.cards), [rep.id]);
  const cards = rows.filter((row) => hasUniversalAccess(assignedRegions) || allowedRegions.has(regionKey(row.region_name)))
    .map((row) => ({ ...row, is_location_locked: Number(row.is_location_locked), archived_at: toIsoString(row.archived_at) }));
  if (!cards.length) {
    return { success: true, summary: { totalMachines: 0, completed: 0, pending: 0, pendingReview: 0, progress: 0 }, regions: [] };
  }
  const cardIds = cards.map((row) => Number(row.card_id));
  const machineIds = [...new Set(cards.map((row) => Number(row.machine_id)))];
  const read = (name, params = [cardIds]) => executor.query(neonQuery(repRouteQueries[name]), params);
  const [locationRequests, visitReviews, latestVisitLines, legacyCardLines, manualReviewRows, correctionRows, leaseRows] = await Promise.all([
    listRepLocationConfirmationsNeon(rep.id, executor, cardIds),
    read('visitReviews'), read('latestVisitLines'), read('legacyCardLines'), read('manualReviews'),
    read('correctionPendingMachineIds', [machineIds]), read('activeWorkByCard', [cardIds, Date.now()]),
  ]);
  return buildRepRoute(rep, cards, { locationRequests, visitReviews, latestVisitLines, legacyCardLines, manualReviewRows, correctionRows, leaseRows });
}

export async function getRepVisitReviewStatusNeon(rep, visitUuidInput, executor = pgExecutor) {
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  if (executor === pgExecutor) await ensureNeonSchema();
  const visitUuid = String(visitUuidInput ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visitUuid)) {
    throw new HttpError(404, 'Visit was not found.');
  }
  const row = await executor.queryOne(`SELECT visit.visit_uuid, visit.status AS visit_status,
      review.status AS review_status, review.review_source, review.review_note, review.reviewed_at
    FROM rep_visits visit LEFT JOIN rep_visit_reviews review ON review.visit_id = visit.id
    WHERE visit.visit_uuid = $1 AND visit.rep_user_id = $2`, [visitUuid, rep.id]);
  if (!row) throw new HttpError(404, 'Visit was not found.');
  return {
    success: true,
    visitUuid: row.visit_uuid,
    status: row.visit_status === 'receiving' ? 'processing'
      : row.visit_status === 'failed' ? 'failed' : repFacingReviewStatus(row.review_status),
    reviewSource: row.review_status ? (row.review_source ?? 'supervisor') : null,
    reviewNote: row.review_note ?? null,
    reviewedAt: toIsoString(row.reviewed_at),
  };
}

async function publishWorkChange(tx, type, repId, cardId, orderId) {
  const recipients = await tx.query('SELECT user_id FROM maintenance_order_reps WHERE order_id = $1 ORDER BY user_id', [orderId]);
  const recipientUserIds = recipients.map((row) => Number(row.user_id));
  await tx.execute(`INSERT INTO operations_events(event_type, payload_json, occurred_at, publication_key)
    VALUES ($1,$2,CURRENT_TIMESTAMP,$3)`, [type, JSON.stringify({ userId: repId, cardId, recipientUserIds }), randomUUID()]);
  return recipientUserIds;
}

export async function claimRepMachineWorkNeon(rep, cardIdValue, input, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const repId = positiveId(rep.id, 'repId');
  const cardId = positiveId(cardIdValue, 'cardId');
  const body = requireObject(input, 'work claim');
  allowOnlyKeys(body, ['visitUuid', 'location', 'reclaim']);
  const visitUuid = actionUuid(body.visitUuid, 'visitUuid');
  const location = normalizeRepLocation(body.location);
  const age = Date.now() - Date.parse(location.updatedAt);
  if (location.isMock || age > 300000 || age < -60000 || location.accuracy > 120) {
    throw new HttpError(400, 'A recent accurate GPS position is required to start work.');
  }
  return withTransaction(executor, async (tx) => {
    await tx.queryOne('SELECT id FROM maintenance_cards WHERE id = $1 FOR UPDATE', [cardId]);
    const route = await getRepTodayRouteNeon(rep, tx);
    const card = route.regions.flatMap((region) => region.machines).find((machine) => machine.cardId === cardId);
    if (!card) throw new HttpError(403, 'This machine is not on your assigned route.');
    if (!card.canVisit) throw new HttpError(409, 'This machine is already in progress or completed. Refresh the route.');
    const machine = await tx.queryOne(`SELECT latitude, longitude, is_location_locked, geofence_radius_meters
      FROM machines WHERE id = $1 FOR SHARE`, [card.machineId]);
    validateMachineGeofence(machine, location);
    const previous = await tx.queryOne('SELECT * FROM rep_machine_work_leases WHERE card_id = $1', [cardId]);
    const now = Date.now();
    const active = previous && Number(previous.expires_at_ms) > now;
    if (active && Number(previous.rep_user_id) !== repId) {
      throw new HttpError(409, 'Another representative is working on this machine.');
    }
    if (active && previous.visit_uuid !== visitUuid) {
      const visit = await tx.queryOne('SELECT status FROM rep_visits WHERE visit_uuid = $1', [previous.visit_uuid]);
      if (visit?.status === 'completed') throw new HttpError(409, 'This machine already has a completed visit.');
      if (body.reclaim !== true) throw new HttpError(409, 'You already have an active work lease on this machine with a different visit UUID.');
    }
    const expiresAtMs = now + 30 * 60 * 1000;
    await tx.execute(`INSERT INTO rep_machine_work_leases (card_id, rep_user_id, visit_uuid, expires_at_ms)
      VALUES ($1,$2,$3,$4) ON CONFLICT(card_id) DO UPDATE SET rep_user_id = EXCLUDED.rep_user_id,
      visit_uuid = EXCLUDED.visit_uuid, expires_at_ms = EXCLUDED.expires_at_ms, updated_at = CURRENT_TIMESTAMP`,
    [cardId, repId, visitUuid, expiresAtMs]);
    await tx.execute(`UPDATE users SET is_online = 1,
      last_location_json = CASE WHEN last_location_json IS NULL
        OR (last_location_json::jsonb ->> 'updatedAt')::timestamptz <= $2::timestamptz THEN $3 ELSE last_location_json END
      WHERE id = $1 AND role = 'rep' AND active = 1 AND deleted_at IS NULL`,
    [repId, location.updatedAt, JSON.stringify({ clientPointId: null, latitude: location.latitude,
      longitude: location.longitude, accuracy: location.accuracy, speed: Math.max(0, location.speed ?? 0), updatedAt: location.updatedAt })]);
    const idempotent = Boolean(active && previous.visit_uuid === visitUuid);
    const recipientUserIds = idempotent
      ? (await tx.query('SELECT user_id FROM maintenance_order_reps WHERE order_id = $1 ORDER BY user_id', [card.workOrderId]))
        .map((row) => Number(row.user_id))
      : await publishWorkChange(tx, 'rep.machine.work-started', repId, cardId, card.workOrderId);
    return { success: true, status: 'in_progress', cardId, visitUuid,
      expiresAt: new Date(expiresAtMs).toISOString(), recipientUserIds, idempotent };
  });
}

export async function releaseRepMachineWorkNeon(rep, cardIdValue, input, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const cardId = positiveId(cardIdValue, 'cardId');
  const repId = positiveId(rep.id, 'repId');
  const body = requireObject(input, 'work release');
  allowOnlyKeys(body, ['visitUuid']);
  const visitUuid = actionUuid(body.visitUuid, 'visitUuid');
  return withTransaction(executor, async (tx) => {
    const card = await tx.queryOne('SELECT order_id FROM maintenance_cards WHERE id = $1 FOR UPDATE', [cardId]);
    const removed = await tx.execute('DELETE FROM rep_machine_work_leases WHERE card_id = $1 AND rep_user_id = $2 AND visit_uuid = $3',
      [cardId, repId, visitUuid]);
    if (!removed.rowCount) return { success: true, released: false, recipientUserIds: [] };
    const recipientUserIds = await publishWorkChange(tx, 'rep.machine.work-ended', repId, cardId, card.order_id);
    return { success: true, released: true, recipientUserIds };
  });
}
