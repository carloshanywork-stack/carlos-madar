import { pgExecutor, toIsoString } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { HttpError, positiveId } from '../http.js';

function haversineMeters(lat1, lon1, lat2, lon2) {
  const toRad = (degrees) => degrees * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function parseObject(value) {
  try { const parsed = typeof value === 'string' ? JSON.parse(value) : value; return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; }
  catch { return {}; }
}

export async function getMachineOrCardRouteNeon({
  machineId: machineIdValue = null, orderId = null, cardId: cardIdValue = null,
  repId: repIdValue = null, dutySessionId: dutySessionIdValue = null,
  from = null, to = null, visitId: visitIdValue = null,
} = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  let machineId = machineIdValue ? positiveId(machineIdValue, 'machineId') : null;
  const cardId = cardIdValue ? positiveId(cardIdValue, 'cardId') : null;
  if (cardId) {
    const card = await executor.queryOne(`SELECT id,machine_id,order_id FROM maintenance_cards
      WHERE id=$1 AND deleted_at IS NULL`, [cardId]);
    if (!card) throw new HttpError(404, 'Maintenance card was not found.');
    machineId = Number(card.machine_id);
  }
  if (!machineId) throw new HttpError(400, 'A valid machineId or cardId is required to query a maintenance route.');
  const machine = await executor.queryOne(`SELECT id,code,name_ar,name_en,area,area_name,latitude,longitude,
      is_location_locked,geofence_radius_meters FROM machines WHERE id=$1 AND deleted_at IS NULL`, [machineId]);
  if (!machine) throw new HttpError(404, 'Machine was not found.');
  machine.id = Number(machine.id);

  let coordinateStatus = 'missing';
  let finalLat = null;
  let finalLng = null;
  if (machine.latitude !== null && machine.longitude !== null
      && Number.isFinite(Number(machine.latitude)) && Number.isFinite(Number(machine.longitude))) {
    coordinateStatus = Number(machine.is_location_locked) === 1 ? 'approved' : 'unverified';
    finalLat = Number(machine.latitude);
    finalLng = Number(machine.longitude);
  } else {
    const correction = await executor.queryOne(`SELECT location_json FROM machine_correction_requests
      WHERE machine_id=$1 AND status='pending' ORDER BY created_at DESC,id DESC LIMIT 1`, [machineId]);
    const location = parseObject(correction?.location_json);
    if (Number.isFinite(location.latitude) && Number.isFinite(location.longitude)) {
      coordinateStatus = 'proposed';
      finalLat = Number(location.latitude);
      finalLng = Number(location.longitude);
    }
  }

  const visitId = visitIdValue ? positiveId(visitIdValue, 'visitId') : null;
  let visit;
  if (visitId) {
    visit = await executor.queryOne(`SELECT id,visit_uuid,rep_user_id,order_id,card_id,machine_id,captured_at,location_json
      FROM rep_visits WHERE id=$1 AND status='completed'`, [visitId]);
  } else if (cardId) {
    visit = await executor.queryOne(`SELECT id,visit_uuid,rep_user_id,order_id,card_id,machine_id,captured_at,location_json
      FROM rep_visits WHERE card_id=$1 AND status='completed' ORDER BY captured_at DESC,id DESC LIMIT 1`, [cardId]);
  } else {
    visit = await executor.queryOne(`SELECT id,visit_uuid,rep_user_id,order_id,card_id,machine_id,captured_at,location_json
      FROM rep_visits WHERE machine_id=$1 AND status='completed' ORDER BY captured_at DESC,id DESC LIMIT 1`, [machineId]);
  }
  if (visit) {
    for (const key of ['id', 'rep_user_id', 'order_id', 'card_id', 'machine_id']) {
      if (visit[key] !== null && visit[key] !== undefined) visit[key] = Number(visit[key]);
    }
    visit.captured_at = toIsoString(visit.captured_at);
  }
  const capturedLocation = parseObject(visit?.location_json);
  const arrivalPoint = Number.isFinite(capturedLocation.latitude) && Number.isFinite(capturedLocation.longitude)
    ? { latitude: Number(capturedLocation.latitude), longitude: Number(capturedLocation.longitude),
      accuracy: Number.isFinite(capturedLocation.accuracy) ? Number(capturedLocation.accuracy) : null,
      capturedAt: visit.captured_at } : null;

  const targetRepId = repIdValue ? positiveId(repIdValue, 'repId') : (visit?.rep_user_id ?? null);
  let repUser = null;
  let dutySession = null;
  if (targetRepId) {
    repUser = await executor.queryOne('SELECT id,username,full_name,role FROM users WHERE id=$1', [targetRepId]);
    if (repUser) repUser.id = Number(repUser.id);
    if (dutySessionIdValue) {
      const dutySessionId = positiveId(dutySessionIdValue, 'dutySessionId');
      dutySession = await executor.queryOne(`SELECT id,started_at,ended_at FROM rep_duty_sessions
        WHERE id=$1 AND rep_user_id=$2`, [dutySessionId, targetRepId]);
    } else if (visit?.captured_at) {
      dutySession = await executor.queryOne(`SELECT id,started_at,ended_at FROM rep_duty_sessions
        WHERE rep_user_id=$1 AND started_at <= $2::timestamptz
          AND (ended_at IS NULL OR ended_at >= $2::timestamptz)
        ORDER BY started_at DESC LIMIT 1`, [targetRepId, visit.captured_at]);
      if (!dutySession) {
        dutySession = await executor.queryOne(`SELECT id,started_at,ended_at FROM rep_duty_sessions
          WHERE rep_user_id=$1 AND started_at::date=$2::timestamptz::date ORDER BY started_at DESC LIMIT 1`,
        [targetRepId, visit.captured_at]);
      }
    }
  }
  if (dutySession) {
    dutySession.id = Number(dutySession.id);
    dutySession.started_at = toIsoString(dutySession.started_at);
    dutySession.ended_at = toIsoString(dutySession.ended_at);
  }

  let queryStart = from;
  let queryEnd = to;
  if (!queryStart || !queryEnd) {
    if (dutySession) {
      queryStart ||= dutySession.started_at;
      queryEnd ||= (dutySession.ended_at || new Date(new Date(dutySession.started_at).getTime() + 18 * 3600 * 1000).toISOString());
    } else if (visit?.captured_at) {
      queryStart ||= new Date(new Date(visit.captured_at).getTime() - 3 * 3600 * 1000).toISOString();
      queryEnd ||= new Date(new Date(visit.captured_at).getTime() + 3600 * 1000).toISOString();
    }
  }

  const limitations = [];
  let rawBreadcrumbs = [];
  if (targetRepId && queryStart && queryEnd) {
    rawBreadcrumbs = await executor.query(`SELECT id,user_id,duty_session_id,latitude,longitude,accuracy,speed,
        recorded_at,is_stop,stop_name FROM rep_tracking_breadcrumbs
      WHERE user_id=$1 AND recorded_at >= $2::timestamptz AND recorded_at <= $3::timestamptz
        AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180
      ORDER BY recorded_at ASC,id ASC LIMIT 1000`, [targetRepId, queryStart, queryEnd]);
  } else if (!targetRepId) {
    limitations.push('لم تُسجل أي زيارات ميدانية سابقة لهذه الماكينة للتعرف على المندوب.');
  }
  if (rawBreadcrumbs.length >= 1000) limitations.push('تم تقييد نقاط المسار بأقصى سعة مسموحة (1000 نقطة).');

  const segments = [];
  let currentSegment = [];
  let totalDistanceMeters = 0;
  let totalMovingSeconds = 0;
  let previousPoint = null;
  for (const raw of rawBreadcrumbs) {
    const point = {
      pointId: `pt-${raw.id}`, latitude: Number(raw.latitude), longitude: Number(raw.longitude),
      accuracyMeters: raw.accuracy !== null && raw.accuracy !== undefined ? Math.round(Number(raw.accuracy)) : null,
      speedKph: raw.speed !== null && raw.speed !== undefined ? Math.round(Number(raw.speed) * 36) / 10 : null,
      recordedAt: toIsoString(raw.recorded_at), dutySessionId: raw.duty_session_id == null ? null : Number(raw.duty_session_id),
      isStop: Number(raw.is_stop) === 1, stopName: raw.stop_name || null,
    };
    if (previousPoint) {
      const dtMs = new Date(point.recordedAt).getTime() - new Date(previousPoint.recordedAt).getTime();
      const distance = haversineMeters(previousPoint.latitude, previousPoint.longitude, point.latitude, point.longitude);
      const dtSeconds = Math.max(1, dtMs / 1000);
      const speedMps = distance / dtSeconds;
      const split = dtMs > 30 * 60 * 1000 || point.dutySessionId !== previousPoint.dutySessionId
        || (speedMps > 41.67 && distance > 200);
      if (split) {
        if (currentSegment.length) segments.push({ segmentId: `seg-${segments.length + 1}`, points: currentSegment });
        currentSegment = [];
      } else {
        totalDistanceMeters += distance;
        totalMovingSeconds += dtSeconds;
      }
    }
    currentSegment.push(point);
    previousPoint = point;
  }
  if (currentSegment.length) segments.push({ segmentId: `seg-${segments.length + 1}`, points: currentSegment });
  const allPoints = segments.flatMap((segment) => segment.points);
  const averageSpeedKph = totalMovingSeconds > 0 ? (totalDistanceMeters / 1000) / (totalMovingSeconds / 3600) : 0;
  return {
    machine: { id: machine.id, code: machine.code, nameAr: machine.name_ar, nameEn: machine.name_en,
      area: machine.area, areaName: machine.area_name, coordinateStatus,
      isLocationLocked: coordinateStatus === 'approved', is_location_locked: coordinateStatus === 'approved',
      latitude: finalLat, longitude: finalLng,
      geofenceRadiusMeters: Number(machine.geofence_radius_meters) || 50 },
    context: { orderId: visit?.order_id ?? (orderId ? Number(orderId) : null),
      cardId: visit?.card_id ?? cardId, machineId: machine.id, representativeId: repUser?.id ?? null,
      representativeName: repUser?.full_name ?? null, dutySessionId: dutySession?.id ?? null,
      visitId: visit?.id ?? null, visitCapturedAt: visit?.captured_at ?? null },
    arrivalPoint, segments,
    summary: { hasRoute: allPoints.length > 0, pointCount: allPoints.length, segmentCount: segments.length,
      startedAt: allPoints[0]?.recordedAt ?? null, endedAt: allPoints.at(-1)?.recordedAt ?? null,
      distanceMeters: Math.round(totalDistanceMeters), totalDistanceKm: Math.round((totalDistanceMeters / 1000) * 10) / 10,
      averageSpeedKph: Math.round(averageSpeedKph * 10) / 10, averageSpeedKmh: Math.round(averageSpeedKph * 10) / 10 },
    limitations,
  };
}
