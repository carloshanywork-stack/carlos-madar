import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-([0-2]\d|3[01])$/;
const MAX_BATCH = 500;
const MAX_POINT_FUTURE_MS = 5 * 60 * 1000;
const SIGNAL_GAP_SECONDS = 300;

function requireAdapter(db) {
  if (!db || (typeof db.transaction !== 'function' && typeof db.query !== 'function')) {
    throw new TypeError('GPS database adapter requires transaction(callback) or active query()');
  }
}

function runInTx(db, fn) {
  return typeof db.transaction === 'function' ? db.transaction(fn) : fn(db);
}

function requireRep(actor) {
  if (!actor || actor.role !== 'rep' || actor.requiredPermission !== 'visit.create' || actor.appCode !== 'rep-android'
      || actor.entityType !== 'duty_session' || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.deviceId ?? '')
      || !UUID_RE.test(actor.operationId ?? '') || !UUID_RE.test(actor.entityId ?? '')) {
    throw new DomainError('GPS_FORBIDDEN', 403, 'تسجيل التتبع متاح للمندوب المعتمد فقط.');
  }
}

function requireAdmin(principal) {
  if (!principal || principal.role !== 'admin' || !UUID_RE.test(principal.userId ?? '')
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('maintenance.manage')) {
    throw new DomainError('GPS_READ_FORBIDDEN', 403, 'قراءة مسارات GPS متاحة لأدمن الصيانة فقط.');
  }
}

function validInstant(value) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function validServiceDate(value) {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function strictObject(value, allowed, code, message) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new DomainError(code, 400, message);
  }
}

async function resolveRepSessionOwner(tx, actor) {
  const result = await tx.query(`
    SELECT e.id AS employee_id, d.id AS device_id
    FROM users u
    JOIN employees e ON e.id=u.employee_id AND e.status='active' AND e.deleted_at IS NULL
    JOIN devices d ON d.owner_user_id=u.id AND d.id=$2 AND d.app_code='rep-android' AND d.status='approved'
    JOIN app_access aa ON aa.user_id=u.id AND aa.app_code='rep-android' AND aa.enabled=TRUE
    WHERE u.id=$1 AND u.status='active' AND u.deleted_at IS NULL
    FOR SHARE OF u, e, d
  `, [actor.userId, actor.deviceId]);
  if (!result.rows[0]) throw new DomainError('GPS_DEVICE_FORBIDDEN', 403, 'الجهاز أو حساب المندوب غير نشط أو غير معتمد.');
  return result.rows[0];
}

async function insertPoint(tx, session, actor, point) {
  strictObject(point, ['eventId', 'observedAt', 'latitude', 'longitude', 'accuracyMeters', 'source'], 'GPS_POINT_INVALID', 'نقطة GPS تحتوي على حقول غير مدعومة.');
  if (!UUID_RE.test(point.eventId ?? '')) throw new DomainError('GPS_EVENT_INVALID', 400, 'معرّف نقطة GPS غير صالح.');
  const priorReceipt = await tx.query('SELECT state, reject_reason FROM gps_receipts WHERE device_id=$1 AND event_id=$2', [actor.deviceId, point.eventId]);
  if (priorReceipt.rows[0]) return { eventId: point.eventId, state: priorReceipt.rows[0].state, rejectReason: priorReceipt.rows[0].reject_reason, duplicate: true };
  const existingPoint = await tx.query('SELECT id FROM gps_points WHERE device_id=$1 AND event_id=$2', [actor.deviceId, point.eventId]);
  if (existingPoint.rows[0]) {
    await tx.query(`INSERT INTO gps_receipts (id,device_id,event_id,point_id,received_at,state,reject_reason)
      VALUES ($1,$2,$3,$4,NOW(),'duplicate',NULL) ON CONFLICT (device_id,event_id) DO NOTHING`,
    [randomUUID(), actor.deviceId, point.eventId, existingPoint.rows[0].id]);
    return { eventId: point.eventId, state: 'duplicate', rejectReason: null, duplicate: true };
  }

  const observedAt = validInstant(point.observedAt);
  let rejection = null;
  if (!observedAt || observedAt.getTime() > Date.now() + MAX_POINT_FUTURE_MS
      || observedAt.getTime() < new Date(session.started_at).getTime()) rejection = 'OUTSIDE_DUTY';
  else if (session.ended_at && observedAt.getTime() > new Date(session.ended_at).getTime()) rejection = 'AFTER_SIGN_OUT';
  else if (!Number.isFinite(point.latitude) || point.latitude < -90 || point.latitude > 90
      || !Number.isFinite(point.longitude) || point.longitude < -180 || point.longitude > 180
      || (point.accuracyMeters !== undefined && point.accuracyMeters !== null
        && (!Number.isFinite(point.accuracyMeters) || point.accuracyMeters < 0 || point.accuracyMeters > 100000))) rejection = 'INVALID_POINT';
  else if (!['gps', 'network'].includes(point.source)) rejection = 'MANUAL_SOURCE_FORBIDDEN';

  if (rejection) {
    await tx.query(`INSERT INTO gps_receipts (id,device_id,event_id,received_at,state,reject_reason)
      VALUES ($1,$2,$3,NOW(),'rejected',$4)`, [randomUUID(), actor.deviceId, point.eventId, rejection]);
    return { eventId: point.eventId, state: 'rejected', rejectReason: rejection, duplicate: false };
  }

  const pointId = randomUUID();
  await tx.query(`INSERT INTO gps_points
    (id,duty_session_id,device_id,event_id,observed_at,latitude,longitude,accuracy_meters,source,created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())`,
  [pointId, session.id, actor.deviceId, point.eventId, observedAt.toISOString(), point.latitude, point.longitude,
    point.accuracyMeters ?? null, point.source]);
  await tx.query(`INSERT INTO gps_receipts (id,device_id,event_id,point_id,received_at,state,reject_reason)
    VALUES ($1,$2,$3,$4,NOW(),'accepted',NULL)`, [randomUUID(), actor.deviceId, point.eventId, pointId]);
  return { eventId: point.eventId, state: 'accepted', rejectReason: null, duplicate: false };
}

export async function startDutySession(db, actor, request) {
  requireRep(actor);
  requireAdapter(db);
  strictObject(request, ['startedAt', 'startedOffline', 'startPoint'], 'GPS_DUTY_INPUT_INVALID', 'بيانات بداية الدوام غير صالحة.');
  const startedAt = validInstant(request.startedAt);
  if (!startedAt || startedAt.getTime() > Date.now() + MAX_POINT_FUTURE_MS || typeof request.startedOffline !== 'boolean') {
    throw new DomainError('GPS_DUTY_INPUT_INVALID', 400, 'وقت أو حالة بداية الدوام غير صالحة.');
  }
  return runInTx(db, async (tx) => {
    const owner = await resolveRepSessionOwner(tx, actor);
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`madar_v3_duty_employee:${owner.employee_id}`]);
    const existing = await tx.query(`SELECT id,status,started_at,start_event_id FROM duty_sessions WHERE employee_id=$1 AND status='open' FOR UPDATE`, [owner.employee_id]);
    if (existing.rows[0]) {
      if (existing.rows[0].id === actor.entityId && existing.rows[0].start_event_id === actor.operationId) {
        return Object.freeze({ status: 'applied', duplicate: true, entityVersion: 1, dutySessionId: actor.entityId, dutyStatus: 'open' });
      }
      throw new DomainError('GPS_DUTY_ALREADY_OPEN', 409, 'فيه جلسة دوام وتتبع مفتوحة للمندوب بالفعل.');
    }
    const closedReplay = await tx.query('SELECT id,start_event_id FROM duty_sessions WHERE id=$1 OR start_event_id=$2', [actor.entityId, actor.operationId]);
    if (closedReplay.rows[0]) {
      if (closedReplay.rows[0].id === actor.entityId && closedReplay.rows[0].start_event_id === actor.operationId) {
        return Object.freeze({ status: 'applied', duplicate: true, entityVersion: 1, dutySessionId: actor.entityId, dutyStatus: 'closed' });
      }
      throw new DomainError('GPS_DUTY_EVENT_REUSED', 409, 'معرّف بداية الدوام مستخدم في جلسة أخرى.');
    }
    await tx.query(`INSERT INTO duty_sessions (id,employee_id,device_id,started_at,status,start_event_id,started_offline)
      VALUES ($1,$2,$3,$4,'open',$5,$6)`, [actor.entityId, owner.employee_id, owner.device_id, startedAt.toISOString(), actor.operationId, request.startedOffline]);
    if (request.startPoint !== undefined && request.startPoint !== null) {
      const pointResult = await insertPoint(tx, { id: actor.entityId, started_at: startedAt, ended_at: null }, actor,
        { ...request.startPoint, eventId: actor.operationId, observedAt: request.startPoint.observedAt ?? startedAt.toISOString() });
      if (pointResult.state === 'rejected') throw new DomainError('GPS_START_POINT_INVALID', 400, 'نقطة بداية التتبع غير صالحة.');
    }
    await tx.query(`INSERT INTO audit_log (id,actor_id,device_id,operation_id,action,entity_type,entity_id,occurred_at,after_data)
      VALUES ($1,$2,$3,$4,'gps.duty.started','duty_session',$5,NOW(),$6::jsonb)`,
    [randomUUID(), actor.userId, actor.deviceId, actor.operationId, actor.entityId,
      JSON.stringify({ employeeId: owner.employee_id, startedAt: startedAt.toISOString(), startedOffline: request.startedOffline, hasStartPoint: Boolean(request.startPoint) })]);
    return Object.freeze({ status: 'applied', duplicate: false, entityVersion: 1, dutySessionId: actor.entityId, dutyStatus: 'open' });
  });
}

export async function stopDutySession(db, actor, request) {
  requireRep(actor);
  requireAdapter(db);
  strictObject(request, ['dutySessionId', 'endedAt', 'closedOffline'], 'GPS_DUTY_INPUT_INVALID', 'بيانات إنهاء الدوام غير صالحة.');
  if (!UUID_RE.test(request.dutySessionId ?? '') || request.dutySessionId !== actor.entityId || typeof request.closedOffline !== 'boolean') {
    throw new DomainError('GPS_DUTY_INPUT_INVALID', 400, 'جلسة الدوام أو حالة الإنهاء غير صالحة.');
  }
  const endedAt = validInstant(request.endedAt);
  if (!endedAt || endedAt.getTime() > Date.now() + MAX_POINT_FUTURE_MS) throw new DomainError('GPS_DUTY_INPUT_INVALID', 400, 'وقت الانصراف غير صالح.');
  return runInTx(db, async (tx) => {
    const owner = await resolveRepSessionOwner(tx, actor);
    const result = await tx.query(`SELECT id,employee_id,device_id,started_at,ended_at,status,end_event_id
      FROM duty_sessions WHERE id=$1 FOR UPDATE`, [request.dutySessionId]);
    const session = result.rows[0];
    if (!session || session.employee_id !== owner.employee_id || session.device_id !== owner.device_id) {
      throw new DomainError('GPS_DUTY_NOT_FOUND', 404, 'جلسة الدوام مش تابعة للجهاز أو المندوب الحالي.');
    }
    if (session.status !== 'open') {
      if (session.end_event_id === actor.operationId && session.ended_at && new Date(session.ended_at).getTime() === endedAt.getTime()) {
        return Object.freeze({ status: 'applied', duplicate: true, entityVersion: 2, dutySessionId: session.id, dutyStatus: session.status });
      }
      throw new DomainError('GPS_DUTY_CLOSED', 409, 'جلسة التتبع انتهت بالفعل.');
    }
    if (endedAt.getTime() < new Date(session.started_at).getTime()) throw new DomainError('GPS_DUTY_TIME_INVALID', 409, 'وقت الانصراف يسبق بداية الدوام.');
    await tx.query(`UPDATE duty_sessions SET ended_at=$2,status='closed',end_event_id=$3,closed_offline=$4,version=version+1 WHERE id=$1`,
      [session.id, endedAt.toISOString(), actor.operationId, request.closedOffline]);
    await tx.query(`INSERT INTO audit_log (id,actor_id,device_id,operation_id,action,entity_type,entity_id,occurred_at,before_data,after_data)
      VALUES ($1,$2,$3,$4,'gps.duty.stopped','duty_session',$5,NOW(),$6::jsonb,$7::jsonb)`,
    [randomUUID(), actor.userId, actor.deviceId, actor.operationId, session.id,
      JSON.stringify({ status: session.status, endedAt: null }), JSON.stringify({ status: 'closed', endedAt: endedAt.toISOString(), closedOffline: request.closedOffline })]);
    return Object.freeze({ status: 'applied', duplicate: false, entityVersion: 2, dutySessionId: session.id, dutyStatus: 'closed' });
  });
}

export async function appendDutyGpsPoints(db, actor, request) {
  requireRep(actor);
  requireAdapter(db);
  strictObject(request, ['dutySessionId', 'points'], 'GPS_BATCH_INVALID', 'حزمة نقاط GPS غير صالحة.');
  if (!UUID_RE.test(request.dutySessionId ?? '') || request.dutySessionId !== actor.entityId
      || !Array.isArray(request.points) || request.points.length < 1 || request.points.length > MAX_BATCH) {
    throw new DomainError('GPS_BATCH_INVALID', 400, 'جلسة أو عدد نقاط GPS غير صالح.');
  }
  return runInTx(db, async (tx) => {
    const owner = await resolveRepSessionOwner(tx, actor);
    const result = await tx.query(`SELECT id,employee_id,device_id,started_at,ended_at,status,version
      FROM duty_sessions WHERE id=$1 FOR SHARE`, [request.dutySessionId]);
    const session = result.rows[0];
    if (!session || session.employee_id !== owner.employee_id || session.device_id !== owner.device_id) {
      throw new DomainError('GPS_DUTY_NOT_FOUND', 404, 'جلسة GPS مش تابعة للجهاز أو المندوب الحالي.');
    }
    const receipts = [];
    for (const point of request.points) receipts.push(await insertPoint(tx, session, actor, point));
    return Object.freeze({ status: 'applied', entityVersion: Number(session.version) || 1, dutySessionId: session.id, receipts: Object.freeze(receipts), acceptedCount: receipts.filter((item) => item.state === 'accepted').length,
      rejectedCount: receipts.filter((item) => item.state === 'rejected').length, duplicateCount: receipts.filter((item) => item.duplicate).length });
  });
}

function haversineMeters(a, b) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const dLat = radians(b.latitude - a.latitude);
  const dLon = radians(b.longitude - a.longitude);
  const lat1 = radians(a.latitude);
  const lat2 = radians(b.latitude);
  const value = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

export async function listDutyGpsPlayback(db, principal, filters = {}) {
  requireAdmin(principal);
  if (Object.keys(filters).some((key) => !['serviceDate', 'employeeId'].includes(key))
      || !validServiceDate(filters.serviceDate)
      || (filters.employeeId !== undefined && !UUID_RE.test(filters.employeeId))) {
    throw new DomainError('GPS_FILTER_INVALID', 400, 'تاريخ أو مندوب تقرير المسار غير صالح.');
  }
  const result = await db.query(`
    SELECT ds.id, ds.employee_id, e.employee_code, e.full_name, ds.device_id, ds.started_at, ds.ended_at,
           ds.status, ds.started_offline, ds.closed_offline
    FROM duty_sessions ds JOIN employees e ON e.id=ds.employee_id
    WHERE ds.started_at >= ($1::date::timestamp AT TIME ZONE 'Africa/Cairo')
      AND ds.started_at < (($1::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'Africa/Cairo')
      AND ($2::uuid IS NULL OR ds.employee_id=$2)
    ORDER BY e.full_name, ds.started_at, ds.id LIMIT 100
  `, [filters.serviceDate, filters.employeeId ?? null]);
  const sessions = [];
  for (const row of result.rows) {
    const pointRows = await db.query(`SELECT event_id,observed_at,latitude::float8 AS latitude,longitude::float8 AS longitude,
        accuracy_meters::float8 AS accuracy_meters,source
      FROM gps_points WHERE duty_session_id=$1 ORDER BY observed_at,event_id LIMIT 20000`, [row.id]);
    const points = pointRows.rows.map((point) => ({ ...point, observedAt: point.observed_at }));
    let estimatedDistanceMeters = 0;
    const gaps = [];
    for (let index = 1; index < points.length; index += 1) {
      const before = new Date(points[index - 1].observedAt).getTime();
      const after = new Date(points[index].observedAt).getTime();
      const intervalSeconds = Math.max(0, Math.round((after - before) / 1000));
      if (intervalSeconds > SIGNAL_GAP_SECONDS) gaps.push({ from: points[index - 1].observedAt, to: points[index].observedAt, intervalSeconds });
      if ((points[index - 1].accuracy_meters ?? Infinity) <= 100 && (points[index].accuracy_meters ?? Infinity) <= 100) {
        estimatedDistanceMeters += haversineMeters(points[index - 1], points[index]);
      }
    }
    const lastPointAt = points.at(-1)?.observedAt ?? null;
    const trackingReference = row.ended_at ? new Date(row.ended_at).getTime() : Date.now();
    const ageSeconds = lastPointAt ? Math.max(0, Math.floor((trackingReference - new Date(lastPointAt).getTime()) / 1000)) : null;
    sessions.push(Object.freeze({
      dutySessionId: row.id,
      employee: { id: row.employee_id, code: row.employee_code, name: row.full_name },
      deviceId: row.device_id,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      status: row.status,
      startedOffline: row.started_offline,
      closedOffline: row.closed_offline,
      lastPointAt,
      pointAgeSeconds: ageSeconds,
      trackingState: points.length === 0 ? 'no_points'
        : ageSeconds > SIGNAL_GAP_SECONDS || gaps.length ? 'signal_gap'
          : row.status === 'open' ? 'points_available' : 'closed',
      estimatedDistanceMeters: Math.round(estimatedDistanceMeters),
      distanceMethod: 'haversine_between_accurate_samples_not_road_distance',
      gaps,
      points
    }));
  }
  return Object.freeze({ serviceDate: filters.serviceDate, sessions: Object.freeze(sessions) });
}
