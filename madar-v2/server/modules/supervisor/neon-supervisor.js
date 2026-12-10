import { pgExecutor, toIsoString } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { HttpError, positiveId } from '../http.js';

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
  const rows = await executor.query(
    `SELECT rv.id, rv.visit_uuid, rv.rep_user_id, rv.order_id, rv.card_id, rv.machine_id,
       rv.order_code, rv.machine_code, rv.region_name, rv.status, rv.machine_condition,
       rv.notes, rv.captured_at, rv.before_path, rv.after_path,
       u.full_name AS rep_name, COALESCE(rvr.status, 'pending') AS review_status
     FROM rep_visits rv
     JOIN users u ON u.id = rv.rep_user_id
     LEFT JOIN rep_visit_reviews rvr ON rvr.visit_id = rv.id
     WHERE rv.status = 'completed' AND COALESCE(rvr.status, 'pending') = 'pending'
     ORDER BY rv.captured_at DESC, rv.id DESC
     LIMIT 200`,
  );
  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    rep_user_id: Number(r.rep_user_id),
    order_id: r.order_id === null ? null : Number(r.order_id),
    card_id: r.card_id === null ? null : Number(r.card_id),
    machine_id: r.machine_id === null ? null : Number(r.machine_id),
    captured_at: toIsoString(r.captured_at),
  }));
}

export async function listLocationConfirmationsNeon({ status = 'pending' } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const allowed = ['pending', 'approved', 'rejected', 'all'];
  if (!allowed.includes(status)) throw new HttpError(400, `status must be one of: ${allowed.join(', ')}.`);
  const where = status === 'all' ? '' : 'WHERE r.status = $1';
  const params = status === 'all' ? [] : [status];
  const rows = await executor.query(
    `SELECT r.*, m.code AS machine_code, m.name_ar AS machine_name_ar, u.full_name AS rep_name
     FROM rep_machine_location_change_requests r
     JOIN machines m ON m.id = r.machine_id
     JOIN users u ON u.id = r.rep_user_id
     ${where}
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT 200`,
    params,
  );
  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    machine_id: Number(r.machine_id),
    rep_user_id: Number(r.rep_user_id),
    created_at: toIsoString(r.created_at),
    reviewed_at: toIsoString(r.reviewed_at),
  }));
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
