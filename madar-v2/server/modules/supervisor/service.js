import XLSX from 'xlsx-js-style';
import { db as defaultDatabase } from '../../database/connection.js';
import { HttpError, allowOnlyKeys, optionalText, positiveId, requireObject, requireText } from '../http.js';
import { resolveStorageFile } from '../storage.js';
import { recordAudit } from '../audit.js';
import { getPendingCardPhotoReviews, reviewCardPhotos } from '../maintenance/photo-review.js';
import { calculateDistanceMeters } from '../rep/service.js';

const DEFAULT_TIME_ZONE = 'Africa/Cairo';
const MAX_SPEED_METERS_PER_SECOND = 200 / 3.6;
const MAX_TRACKING_ACCURACY_METERS = 15;
const MAX_TRACKING_GAP_MS = 15 * 60 * 1000;
const MAX_PLAUSIBLE_SPEED_KMH = 200;
const CURRENT_SPEED_MAX_AGE_MS = 2 * 60 * 1000;

function getTimeZone(database) {
  const configured = database.prepare("SELECT value FROM settings WHERE key = 'timezone'").get()?.value;
  try {
    if (typeof configured === 'string' && configured.trim()) {
      new Intl.DateTimeFormat('en-US', { timeZone: configured }).format(new Date());
      return configured;
    }
  } catch { /* Use the ERP default if a setting is invalid. */ }
  return DEFAULT_TIME_ZONE;
}

function dayRange(day, database) {
  const timeZone = getTimeZone(database);
  let parts;
  if (day !== undefined) {
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, 'day must be formatted YYYY-MM-DD.');
    const parsed = new Date(`${day}T12:00:00.000Z`);
    if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== day) throw new HttpError(400, 'day must be a valid calendar date.');
    const [year, month, date] = day.split('-').map(Number);
    parts = { year, month, day: date };
  } else {
    const values = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date());
    const parsed = Object.fromEntries(values.filter((part) => part.type !== 'literal').map(({ type, value }) => [type, Number(value)]));
    parts = { year: parsed.year, month: parsed.month, day: parsed.day };
  }

  const midnight = (dateParts) => {
    const desiredUtc = Date.UTC(dateParts.year, dateParts.month - 1, dateParts.day);
    let timestamp = desiredUtc;
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const values = formatter.formatToParts(new Date(timestamp));
      const local = Object.fromEntries(values.filter((part) => part.type !== 'literal').map(({ type, value }) => [type, Number(value)]));
      const represented = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
      const correction = desiredUtc - represented;
      timestamp += correction;
      if (!correction) break;
    }
    return new Date(timestamp);
  };
  const nextDate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
  const next = { year: nextDate.getUTCFullYear(), month: nextDate.getUTCMonth() + 1, day: nextDate.getUTCDate() };
  return {
    start: midnight(parts).toISOString(),
    end: midnight(next).toISOString(),
    day: `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`,
  };
}

function parseJson(value, fallback = null) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function haversineKm(left, right) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitudeDifference = radians(right.latitude - left.latitude);
  const longitudeDifference = radians(right.longitude - left.longitude);
  const a = Math.sin(latitudeDifference / 2) ** 2
    + Math.cos(radians(left.latitude)) * Math.cos(radians(right.latitude)) * Math.sin(longitudeDifference / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function formatSpeedKmh(speed) {
  const value = Number(speed);
  return Number.isFinite(value) && value >= 0 && value <= MAX_SPEED_METERS_PER_SECOND
    ? Math.round(value * 36) / 10 : null;
}

function businessDateFor(timestamp, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal')
    .map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function rounded(value, places = 3) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function routePoint(row, index, timeZone) {
  const recordedAt = row.recorded_at ?? row.captured_at;
  const timestampMs = Date.parse(recordedAt);
  if (!Number.isFinite(timestampMs)) return { rejected: 'invalid_timestamp' };
  const latitude = Number(row.latitude);
  const longitude = Number(row.longitude);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    return { rejected: 'invalid_location' };
  }
  const accuracy = row.accuracy === null || row.accuracy === undefined ? null : Number(row.accuracy);
  if (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0)) return { rejected: 'invalid_accuracy' };
  if (accuracy !== null && accuracy > MAX_TRACKING_ACCURACY_METERS) return { rejected: 'poor_accuracy' };
  const speed = row.speed === null || row.speed === undefined ? null : Number(row.speed);
  return {
    point: {
      id: Number(row.id ?? index),
      latitude,
      longitude,
      accuracy,
      precision: accuracy === null ? 'unknown' : 'reported',
      speed: Number.isFinite(speed) && speed >= 0 ? speed : null,
      speedKmh: speed > 0 ? formatSpeedKmh(speed) : null,
      dutySessionId: row.duty_session_id === null || row.duty_session_id === undefined
        ? null : Number(row.duty_session_id),
      recordedAt,
      timestampMs,
      businessDate: businessDateFor(timestampMs, timeZone),
    },
  };
}

function distanceMeters(left, right) {
  return haversineKm(left, right) * 1000;
}

function detectStopsFromSegments(segments) {
  const stops = [];
  for (const segment of segments) {
    let points = [];
    const finish = () => {
      if (points.length < 2) return;
      const first = points[0];
      const last = points.at(-1);
      const durationMinutes = Math.round((last.timestampMs - first.timestampMs) / 60000);
      if (durationMinutes >= 3) {
        stops.push({
          latitude: rounded(points.reduce((sum, point) => sum + point.latitude, 0) / points.length, 7),
          longitude: rounded(points.reduce((sum, point) => sum + point.longitude, 0) / points.length, 7),
          arrivedAt: first.recordedAt,
          departedAt: last.recordedAt,
          durationMinutes,
          name: `توقف (${durationMinutes} دقيقة)`,
          source: 'inferred',
        });
      }
    };
    for (const point of segment.points) {
      const anchor = points[0];
      const previous = points.at(-1);
      const gap = previous ? point.timestampMs - previous.timestampMs : 0;
      if (points.length && (gap > MAX_TRACKING_GAP_MS || distanceMeters(anchor, point) > 60)) {
        finish();
        points = [];
      }
      points.push(point);
    }
    finish();
  }
  return stops;
}

function mergeStops(storedStops, inferredStops) {
  const stored = storedStops.map((stop) => ({ ...stop, source: 'stored' }));
  const inferred = inferredStops.filter((candidate) => !stored.some((saved) => {
    const overlap = Math.min(Date.parse(candidate.departedAt), Date.parse(saved.departedAt))
      - Math.max(Date.parse(candidate.arrivedAt), Date.parse(saved.arrivedAt));
    return overlap > 0 && distanceMeters(candidate, saved) <= 60;
  }));
  return [...stored, ...inferred].sort((left, right) => Date.parse(left.arrivedAt) - Date.parse(right.arrivedAt));
}

function intervalOverlapSeconds(startMs, endMs, stop) {
  const overlapMs = Math.min(endMs, Date.parse(stop.departedAt)) - Math.max(startMs, Date.parse(stop.arrivedAt));
  return Math.max(0, overlapMs / 1000);
}

export function analyzeTrackingPoints(rows, { timeZone = DEFAULT_TIME_ZONE, storedStops = [] } = {}) {
  const rejectedCounts = {
    invalid_timestamp: 0,
    invalid_location: 0,
    invalid_accuracy: 0,
    poor_accuracy: 0,
    duplicate: 0,
  };
  const normalized = [];
  rows.forEach((row, index) => {
    const result = routePoint(row, index, timeZone);
    if (result.rejected) rejectedCounts[result.rejected] += 1;
    else normalized.push(result.point);
  });
  normalized.sort((left, right) => left.timestampMs - right.timestampMs || left.id - right.id);

  const deduplicated = [];
  const seenTimestamps = new Set();
  for (const point of normalized) {
    const identity = String(point.timestampMs);
    if (seenTimestamps.has(identity)) {
      rejectedCounts.duplicate += 1;
      continue;
    }
    seenTimestamps.add(identity);
    deduplicated.push(point);
  }

  const segments = [];
  const gaps = [];
  let current = null;
  let distanceKm = 0;
  const intervals = [];
  const beginSegment = (point, reason) => {
    current = { dutySessionId: point.dutySessionId, businessDate: point.businessDate, startReason: reason, points: [point] };
    segments.push(current);
  };
  for (const point of deduplicated) {
    if (!current) {
      beginSegment(point, 'start');
      continue;
    }
    const previous = current.points.at(-1);
    const elapsedMs = point.timestampMs - previous.timestampMs;
    let reason = null;
    let type = null;
    if (point.dutySessionId !== current.dutySessionId) {
      reason = 'duty_session_boundary';
      type = 'session_boundary';
    } else if (point.businessDate !== current.businessDate) {
      reason = 'business_day_boundary';
      type = 'business_day_boundary';
    } else if (elapsedMs > MAX_TRACKING_GAP_MS) {
      reason = 'signal_gap';
      type = 'signal_gap';
    } else {
      const stepKm = haversineKm(previous, point);
      const speedKmh = elapsedMs > 0 ? stepKm / (elapsedMs / 3_600_000) : Number.POSITIVE_INFINITY;
      if (elapsedMs <= 0 || speedKmh > MAX_PLAUSIBLE_SPEED_KMH) {
        reason = 'impossible_jump';
        type = 'impossible_jump';
      } else {
        distanceKm += stepKm;
        intervals.push({ startMs: previous.timestampMs, endMs: point.timestampMs, distanceKm: stepKm });
        current.points.push(point);
      }
    }
    if (reason) {
      gaps.push({
        type,
        reason,
        startedAt: previous.recordedAt,
        endedAt: point.recordedAt,
        durationMinutes: rounded(Math.max(0, elapsedMs) / 60000, 1),
        observed: false,
      });
      beginSegment(point, reason);
    }
  }

  const inferredStops = detectStopsFromSegments(segments);
  const stops = mergeStops(storedStops, inferredStops);
  let movingSeconds = 0;
  for (const interval of intervals) {
    if (interval.distanceKm <= 0) continue;
    const elapsed = Math.max(0, (interval.endMs - interval.startMs) / 1000);
    const stopped = stops.reduce((sum, stop) => sum + intervalOverlapSeconds(interval.startMs, interval.endMs, stop), 0);
    movingSeconds += Math.max(0, elapsed - stopped);
  }
  const acceptedPoints = segments.flatMap((segment) => segment.points);
  const speeds = acceptedPoints.map((point) => point.speed)
    .filter((speed) => Number.isFinite(speed) && speed > 0 && speed <= MAX_SPEED_METERS_PER_SECOND);
  const receivedCount = rows.length;
  const acceptedCount = acceptedPoints.length;
  const stopMinutes = stops.reduce((sum, stop) => sum + Math.max(0, Number(stop.durationMinutes) || 0), 0);
  const hasData = acceptedCount > 0;
  const movingAverageKmh = movingSeconds > 0 ? distanceKm / (movingSeconds / 3600) : null;
  const summary = {
    dataStatus: hasData ? 'observed' : 'no_data',
    distanceKm: hasData ? rounded(distanceKm) : null,
    movingAverageKmh: movingAverageKmh === null ? null : rounded(movingAverageKmh, 1),
    movingTimeSeconds: hasData ? Math.round(movingSeconds) : null,
    movingTimeMinutes: hasData ? rounded(movingSeconds / 60, 1) : null,
    stoppedTimeMinutes: hasData ? stopMinutes : null,
    stopCount: hasData ? stops.length : null,
  };
  return {
    normalizedPoints: acceptedPoints,
    segments,
    gaps,
    stops,
    summary,
    speedSummary: {
      averageKmh: speeds.length
        ? formatSpeedKmh(speeds.reduce((sum, speed) => sum + speed, 0) / speeds.length)
        : null,
      maxKmh: speeds.length ? formatSpeedKmh(Math.max(...speeds)) : null,
      sampleCount: speeds.length,
      method: 'reported_speed_samples',
      movingAverageKmh: summary.movingAverageKmh,
      movingAverageMethod: 'distance_over_observed_movement_time',
    },
    quality: {
      receivedPoints: receivedCount,
      acceptedPoints: acceptedCount,
      rejectedPoints: Object.values(rejectedCounts).reduce((sum, value) => sum + value, 0),
      excludedAccuracyCount: rejectedCounts.poor_accuracy,
      unknownAccuracyCount: acceptedPoints.filter((point) => point.precision === 'unknown').length,
      duplicateCount: rejectedCounts.duplicate,
      invalidLocationCount: rejectedCounts.invalid_location,
      invalidAccuracyCount: rejectedCounts.invalid_accuracy,
      impossibleJumpCount: gaps.filter((gap) => gap.type === 'impossible_jump').length,
      gapCount: gaps.filter((gap) => gap.type === 'signal_gap').length,
      gapMinutes: rounded(gaps.filter((gap) => gap.type === 'signal_gap')
        .reduce((sum, gap) => sum + gap.durationMinutes, 0), 1),
      coveragePercent: receivedCount ? rounded(acceptedCount / receivedCount * 100, 1) : null,
      rejectedByReason: rejectedCounts,
    },
  };
}

export function getSupervisorRadar(database = defaultDatabase, now = new Date()) {
  const todayRange = dayRange(undefined, database);
  const timeZone = getTimeZone(database);
  const { start, end } = todayRange;
  const reps = database.prepare(`
    SELECT user.id, user.username, user.full_name, user.assigned_regions_json, user.is_online,
      user.last_location_json, employee.phone,
      session.id AS duty_session_id, session.started_at AS duty_started_at
    FROM users user
    LEFT JOIN employees employee ON employee.user_id = user.id AND employee.deleted_at IS NULL
    LEFT JOIN rep_duty_sessions session ON session.rep_user_id = user.id AND session.ended_at IS NULL
    WHERE user.role = 'rep' AND user.deleted_at IS NULL
    ORDER BY user.active DESC, user.full_name COLLATE NOCASE, user.id
  `).all();
  const todayApproved = database.prepare(`
    SELECT visit.rep_user_id, COUNT(*) AS count
    FROM rep_visits visit JOIN rep_visit_reviews review ON review.visit_id = visit.id
    WHERE review.status = 'approved' AND datetime(visit.created_at) >= datetime(?) AND datetime(visit.created_at) < datetime(?)
    GROUP BY visit.rep_user_id
  `).all(start, end);
  const approvedByRep = new Map(todayApproved.map((row) => [Number(row.rep_user_id), Number(row.count)]));
  const todayPending = database.prepare(`
    SELECT visit.rep_user_id, COUNT(*) AS count
    FROM rep_visits visit JOIN rep_visit_reviews review ON review.visit_id = visit.id
    WHERE review.status = 'pending' AND datetime(visit.created_at) >= datetime(?) AND datetime(visit.created_at) < datetime(?)
    GROUP BY visit.rep_user_id
  `).all(start, end);
  const pendingByRep = new Map(todayPending.map((row) => [Number(row.rep_user_id), Number(row.count)]));

  const result = reps.map((rep) => {
    const points = database.prepare(`
      SELECT point.id, point.latitude, point.longitude, point.accuracy, point.speed,
        point.duty_session_id, point.recorded_at AS captured_at
      FROM rep_tracking_breadcrumbs point
      WHERE point.user_id = ? AND datetime(point.recorded_at) >= datetime(?) AND datetime(point.recorded_at) < datetime(?)
      ORDER BY datetime(point.recorded_at), point.id
    `).all(rep.id, start, end);
    const tracking = analyzeTrackingPoints(points, { timeZone });
    const savedLocation = parseJson(rep.last_location_json);
    const validSavedLocation = savedLocation && (savedLocation.accuracy === null || savedLocation.accuracy === undefined || Number(savedLocation.accuracy) <= 15) ? savedLocation : null;
    const latestPoint = tracking.normalizedPoints.at(-1);
    const savedLocationTime = validSavedLocation?.updatedAt ? new Date(validSavedLocation.updatedAt).valueOf() : Number.NEGATIVE_INFINITY;
    const latestPointTime = latestPoint?.timestampMs ?? Number.NEGATIVE_INFINITY;
    const useLatestPoint = latestPoint && latestPointTime > savedLocationTime;
    const location = useLatestPoint
      ? { latitude: latestPoint.latitude, longitude: latestPoint.longitude, accuracy: latestPoint.accuracy, precision: latestPoint.precision, updatedAt: latestPoint.recordedAt }
      : (validSavedLocation ?? savedLocation);
    const lastSignal = location?.updatedAt ?? null;
    const staleMs = lastSignal ? now.valueOf() - new Date(lastSignal).valueOf() : Number.POSITIVE_INFINITY;
    const activeAttendance = database.prepare(`
      SELECT 1 FROM employee_daily_attendance attendance
      JOIN employees employee ON employee.id = attendance.employee_id
      WHERE employee.user_id = ? AND attendance.clock_in_time IS NOT NULL AND attendance.clock_out_time IS NULL
      LIMIT 1
    `).get(rep.id);
    const onDuty = Boolean(rep.duty_session_id || activeAttendance);
    const signalStatus = !lastSignal ? 'none'
      : staleMs <= 5 * 60 * 1000 ? 'fresh'
        : staleMs <= 30 * 60 * 1000 ? 'delayed' : 'stale';
    const presenceTracked = onDuty || Boolean(rep.is_online);
    const status = !presenceTracked || signalStatus === 'none' || signalStatus === 'stale' ? 'offline'
      : signalStatus === 'fresh' ? 'active' : 'stationary';
    const speedPoint = latestPoint?.dutySessionId === Number(rep.duty_session_id) ? latestPoint : null;
    const speedAgeMs = speedPoint ? now.valueOf() - speedPoint.timestampMs : Number.POSITIVE_INFINITY;
    // Stored zero values predate an explicit speed-presence flag; only positive readings are evidence.
    const speedKmh = onDuty && speedAgeMs >= 0 && speedAgeMs <= CURRENT_SPEED_MAX_AGE_MS
      && (speedPoint.accuracy === null || speedPoint.accuracy <= MAX_TRACKING_ACCURACY_METERS)
      ? speedPoint.speedKmh : null;
    const latestStop = tracking.stops.at(-1);
    const motionStatus = speedKmh !== null ? (speedKmh > 0 ? 'moving' : 'stationary')
      : latestStop && Date.parse(latestStop.departedAt) >= (latestPoint?.timestampMs ?? 0) - MAX_TRACKING_GAP_MS
        ? 'stationary' : 'unknown';
    const trail = tracking.normalizedPoints.map((point) => ({
      latitude: point.latitude, longitude: point.longitude, accuracy: point.accuracy,
      precision: point.precision, updatedAt: point.recordedAt,
    }));
    return {
      id: Number(rep.id), username: rep.username, fullName: rep.full_name, phone: rep.phone ?? '',
      assignedRegions: parseJson(rep.assigned_regions_json, []).filter((region) => typeof region === 'string'),
      onDuty, dutyStatus: onDuty ? 'on_duty' : 'off_duty', signalStatus, motionStatus,
      status, lastSignal, lastLocation: location && Number.isFinite(Number(location.latitude)) ? location : null,
      completedToday: approvedByRep.get(Number(rep.id)) ?? 0,
      pendingReview: pendingByRep.get(Number(rep.id)) ?? 0,
      dutyStartedAt: rep.duty_started_at,
      speedKmh,
      speedCapturedAt: speedKmh === null ? null : speedPoint.recordedAt,
      averageSpeedKmh: tracking.speedSummary.averageKmh,
      movingAverageKmh: tracking.summary.movingAverageKmh,
      speedSampleCount: tracking.speedSummary.sampleCount,
      distanceKm: tracking.summary.distanceKm ?? 0,
      todaySummary: tracking.summary,
      trackingQuality: tracking.quality,
      trail,
    };
  });
  return { success: true, generatedAt: now.toISOString(), businessDate: todayRange.day, representatives: result };
}

function buildRepDayRoute(repId, day, database) {
  const { start, end } = dayRange(day, database);
  const timeZone = getTimeZone(database);
  const points = database.prepare(`SELECT id, latitude, longitude, accuracy, speed,
      duty_session_id, recorded_at
    FROM rep_tracking_breadcrumbs
    WHERE user_id = ?
      AND datetime(recorded_at) >= datetime(?) AND datetime(recorded_at) < datetime(?)
    ORDER BY datetime(recorded_at), id`).all(repId, start, end);
  const stopRows = database.prepare(`SELECT stop_arrived_at AS arrived_at,
      stop_departed_at AS departed_at, MAX(stop_duration_minutes) AS duration_minutes,
      stop_name, AVG(latitude) AS latitude, AVG(longitude) AS longitude
    FROM rep_tracking_breadcrumbs
    WHERE user_id = ?
      AND datetime(recorded_at) >= datetime(?) AND datetime(recorded_at) < datetime(?)
      AND is_stop = 1 AND stop_arrived_at IS NOT NULL
      AND (accuracy IS NULL OR accuracy <= ?)
    GROUP BY stop_arrived_at, stop_departed_at, stop_name
    ORDER BY datetime(stop_arrived_at)`).all(repId, start, end, MAX_TRACKING_ACCURACY_METERS);
  const visitedRows = database.prepare(`SELECT visit.visit_uuid, visit.machine_code, machine.name_ar AS machine_name,
      visit.region_name, visit.captured_at, review.status AS review_status,
      visit.location_json, machine.latitude AS machine_latitude, machine.longitude AS machine_longitude
    FROM rep_visits visit
    LEFT JOIN rep_visit_reviews review ON review.visit_id = visit.id
    LEFT JOIN machines machine ON machine.id = visit.machine_id
    WHERE visit.rep_user_id = ? AND datetime(visit.captured_at) >= datetime(?)
      AND datetime(visit.captured_at) < datetime(?)
    ORDER BY datetime(visit.captured_at), visit.id`).all(repId, start, end);
  const storedStops = stopRows.map((stop) => ({
    latitude: Number(stop.latitude),
    longitude: Number(stop.longitude),
    arrivedAt: stop.arrived_at,
    departedAt: stop.departed_at,
    durationMinutes: Number(stop.duration_minutes) || Math.max(0, Math.round((Date.parse(stop.departed_at) - Date.parse(stop.arrived_at)) / 60000)),
    name: stop.stop_name || 'توقف مسجل',
  }));
  const tracking = analyzeTrackingPoints(points, { timeZone, storedStops });
  const visitedMachines = visitedRows.map((visit) => {
    const location = parseJson(visit.location_json, {});
    const rawLatitude = location.latitude ?? visit.machine_latitude;
    const rawLongitude = location.longitude ?? visit.machine_longitude;
    const latitude = rawLatitude === null || rawLatitude === undefined ? null : Number(rawLatitude);
    const longitude = rawLongitude === null || rawLongitude === undefined ? null : Number(rawLongitude);
    return {
      visitUuid: visit.visit_uuid,
      machineCode: visit.machine_code,
      machineName: visit.machine_name ?? '',
      regionName: visit.region_name,
      capturedAt: visit.captured_at,
      reviewStatus: visit.review_status ?? 'pending',
      latitude: Number.isFinite(latitude) ? latitude : null,
      longitude: Number.isFinite(longitude) ? longitude : null,
    };
  });

  const stops = tracking.stops.map((stop) => {
    const arrivedMs = Date.parse(stop.arrivedAt);
    const departedMs = Date.parse(stop.departedAt);
    const nearbyVisit = visitedMachines.find((visit) => {
      const visitMs = Date.parse(visit.capturedAt);
      return visit.latitude !== null && visit.longitude !== null
        && Number.isFinite(visitMs) && visitMs >= arrivedMs && visitMs <= departedMs
        && calculateDistanceMeters(stop.latitude, stop.longitude, visit.latitude, visit.longitude) <= 120;
    });
    return {
      latitude: stop.latitude,
      longitude: stop.longitude,
      arrivedAt: stop.arrivedAt,
      departedAt: stop.departedAt,
      durationMinutes: stop.durationMinutes,
      name: stop.name || (nearbyVisit ? `موقع ماكينة ${nearbyVisit.machineCode}` : 'نقطة توقف'),
      source: stop.source,
      ...(nearbyVisit ? { visitUuid: nearbyVisit.visitUuid, machineCode: nearbyVisit.machineCode } : {}),
    };
  });
  const segments = tracking.segments.map((segment, index) => ({
    index,
    dutySessionId: segment.dutySessionId,
    businessDate: segment.businessDate,
    breakReason: segment.startReason,
    points: segment.points.map((point) => ({
      latitude: point.latitude,
      longitude: point.longitude,
      accuracy: point.accuracy,
      precision: point.precision,
      speed: point.speed,
      speedKmh: point.speedKmh,
      recordedAt: point.recordedAt,
    })),
  }));
  const invalidTimeCount = Number(database.prepare(`SELECT COUNT(*) AS count
    FROM rep_tracking_breadcrumbs WHERE user_id = ? AND julianday(recorded_at) IS NULL`).get(repId)?.count ?? 0);
  const invalidLocationCount = Number(database.prepare(`SELECT COUNT(*) AS count
    FROM rep_tracking_breadcrumbs WHERE user_id = ?
      AND datetime(recorded_at) >= datetime(?) AND datetime(recorded_at) < datetime(?)
      AND (latitude IS NULL OR latitude NOT BETWEEN -90 AND 90
        OR longitude IS NULL OR longitude NOT BETWEEN -180 AND 180)`).get(repId, start, end)?.count ?? 0);
  const polyline = segments.flatMap((segment) => segment.points.map((point) => ({ ...point, segmentIndex: segment.index })));

  return {
    date: day,
    dataStatus: tracking.summary.dataStatus,
    polyline,
    segments,
    gaps: tracking.gaps,
    summary: tracking.summary,
    quality: {
      ...tracking.quality,
      invalidTimestampCount: invalidTimeCount,
      invalidTimestampScope: 'all_time_unassignable',
      invalidLocationCount: Math.max(invalidLocationCount, tracking.quality.invalidLocationCount),
      definition: 'coveragePercent is accepted received points divided by received in-range points; unknown accuracy is retained and reported separately. Invalid timestamps are counted across all history because they cannot be assigned to a requested date.',
    },
    speedSummary: tracking.speedSummary,
    visitedMachines,
    stops,
  };
}

export function getSupervisorRepRoute(repIdInput, dateInput, database = defaultDatabase) {
  const repId = positiveId(Number(repIdInput), 'repId');
  const day = dateInput ?? dayRange(undefined, database).day;
  const rep = database.prepare(`SELECT id, username, full_name FROM users
    WHERE id = ? AND role = 'rep' AND deleted_at IS NULL`).get(repId);
  if (!rep) throw new HttpError(404, 'Representative was not found.');

  const dayRoute = buildRepDayRoute(repId, day, database);
  return {
    success: true,
    analyticsVersion: 'radar-analysis-1',
    metricDefinitions: {
      distanceKm: 'sum of accepted adjacent-point distances; no link crosses sessions, business dates, gaps over 15 minutes, or jumps over 200 km/h.',
      movingAverageKmh: 'accepted distance divided by observed movement time after known stop intervals are removed.',
      coveragePercent: 'accepted received points divided by received in-range points; unknown accuracy is accepted but reported separately.',
    },
    representative: { id: Number(rep.id), username: rep.username, fullName: rep.full_name },
    ...dayRoute,
  };
}

function enumerateDateRange(fromDay, toDay) {
  const startMs = Date.parse(`${fromDay}T00:00:00.000Z`);
  const endMs = Date.parse(`${toDay}T00:00:00.000Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
    throw new HttpError(400, 'تاريخ البداية يجب أن يكون قبل أو مساويًا لتاريخ النهاية.');
  }
  const dayCount = Math.floor((endMs - startMs) / 86_400_000) + 1;
  if (dayCount > 31) {
    throw new HttpError(400, 'الحد الأقصى لنطاق المسار هو 31 يومًا.');
  }
  const dates = [];
  for (let i = 0; i < dayCount; i += 1) {
    dates.push(new Date(startMs + i * 86_400_000).toISOString().slice(0, 10));
  }
  return dates;
}

function aggregateRouteDays(days) {
  const observedDays = days.filter((day) => day.dataStatus === 'observed');
  const receivedPoints = days.reduce((sum, day) => sum + day.quality.receivedPoints, 0);
  const acceptedPoints = days.reduce((sum, day) => sum + day.quality.acceptedPoints, 0);
  const distanceKm = observedDays.reduce((sum, day) => sum + day.summary.distanceKm, 0);
  const movingTimeSeconds = observedDays.reduce((sum, day) => sum + day.summary.movingTimeSeconds, 0);
  const movingAverageKmh = movingTimeSeconds > 0 ? distanceKm / (movingTimeSeconds / 3600) : null;
  return {
    dataStatus: observedDays.length ? 'observed' : 'no_data',
    dataDays: observedDays.length,
    noDataDays: days.length - observedDays.length,
    distanceKm: observedDays.length ? rounded(distanceKm) : null,
    movingAverageKmh: movingAverageKmh === null ? null : rounded(movingAverageKmh, 1),
    movingTimeSeconds: observedDays.length ? movingTimeSeconds : null,
    movingTimeMinutes: observedDays.length ? rounded(movingTimeSeconds / 60, 1) : null,
    stoppedTimeMinutes: observedDays.length
      ? days.reduce((sum, day) => sum + (day.summary.stoppedTimeMinutes ?? 0), 0) : null,
    stopCount: observedDays.length ? days.reduce((sum, day) => sum + (day.summary.stopCount ?? 0), 0) : null,
    quality: {
      receivedPoints,
      acceptedPoints,
      rejectedPoints: days.reduce((sum, day) => sum + day.quality.rejectedPoints, 0),
      unknownAccuracyCount: days.reduce((sum, day) => sum + day.quality.unknownAccuracyCount, 0),
      excludedAccuracyCount: days.reduce((sum, day) => sum + day.quality.excludedAccuracyCount, 0),
      duplicateCount: days.reduce((sum, day) => sum + day.quality.duplicateCount, 0),
      impossibleJumpCount: days.reduce((sum, day) => sum + day.quality.impossibleJumpCount, 0),
      gapCount: days.reduce((sum, day) => sum + day.quality.gapCount, 0),
      gapMinutes: rounded(days.reduce((sum, day) => sum + day.quality.gapMinutes, 0), 1),
      coveragePercent: receivedPoints ? rounded(acceptedPoints / receivedPoints * 100, 1) : null,
      invalidTimestampCount: days[0]?.quality.invalidTimestampCount ?? 0,
    },
  };
}

export function getSupervisorRepRouteRange(repIdInput, { from, to } = {}, database = defaultDatabase) {
  const repId = positiveId(Number(repIdInput), 'repId');
  const today = dayRange(undefined, database).day;
  const fromDay = from ?? to ?? today;
  const toDay = to ?? from ?? today;
  dayRange(fromDay, database);
  dayRange(toDay, database);
  const dates = enumerateDateRange(fromDay, toDay);
  const rep = database.prepare(`SELECT id, username, full_name FROM users
    WHERE id = ? AND role = 'rep' AND deleted_at IS NULL`).get(repId);
  if (!rep) throw new HttpError(404, 'Representative was not found.');

  const days = dates.map((day) => buildRepDayRoute(repId, day, database));
  return {
    success: true,
    analyticsVersion: 'radar-analysis-1',
    metricDefinitions: {
      distanceKm: 'sum of accepted adjacent-point distances; no link crosses sessions, business dates, gaps over 15 minutes, or jumps over 200 km/h.',
      movingAverageKmh: 'aggregate accepted distance divided by aggregate observed movement time after known stop intervals are removed.',
      coveragePercent: 'accepted received points divided by received in-range points; unknown accuracy is accepted but reported separately.',
    },
    representative: { id: Number(rep.id), username: rep.username, fullName: rep.full_name },
    from: fromDay,
    to: toDay,
    summary: aggregateRouteDays(days),
    days,
  };
}

export function getPendingVisitReviews(database = defaultDatabase) {
  const visits = database.prepare(`
    SELECT visit.id, visit.visit_uuid, visit.rep_user_id, user.full_name AS rep_name,
      visit.order_id, visit.card_id, visit.machine_id, visit.order_code, visit.machine_code,
      visit.region_name, visit.machine_condition, visit.reason_ids_json, visit.notes, visit.captured_at,
      visit.before_captured_at, visit.after_captured_at, visit.before_path, visit.after_path,
      machine.name_ar AS machine_name, client.address AS address,
      review.status, review.review_note, visit.created_at
    FROM rep_visits visit
    JOIN rep_visit_reviews review ON review.visit_id = visit.id
    JOIN users user ON user.id = visit.rep_user_id
    LEFT JOIN machines machine ON machine.id = visit.machine_id
    LEFT JOIN maintenance_orders order_record ON order_record.id = visit.order_id
    LEFT JOIN clients client ON client.id = order_record.client_id
    WHERE visit.status = 'completed' AND review.status = 'pending'
    ORDER BY datetime(visit.created_at), visit.id
  `).all();
  const reasonNames = database.prepare('SELECT id, name FROM maintenance_reasons WHERE active = 1').all();
  const namesById = new Map(reasonNames.map((reason) => [Number(reason.id), reason.name]));
  const photoRows = database.prepare(`
    SELECT visit_id, phase, ordinal, stored_path, captured_at
    FROM rep_visit_photos WHERE visit_id IN (${visits.map(() => '?').join(',') || 'NULL'})
    ORDER BY visit_id, phase, ordinal, id
  `).all(...visits.map((visit) => visit.id));
  const lineRows = database.prepare(`
    SELECT visit_id, reason_id, reason_label_snapshot, category_snapshot,
      action_meaning_snapshot, quantity, unit_snapshot, quantity_provenance
    FROM rep_visit_lines WHERE visit_id IN (${visits.map(() => '?').join(',') || 'NULL'})
    ORDER BY visit_id, id
  `).all(...visits.map((visit) => visit.id));
  const linesByVisit = new Map();
  for (const line of lineRows) {
    const vid = Number(line.visit_id);
    if (!linesByVisit.has(vid)) linesByVisit.set(vid, []);
    linesByVisit.get(vid).push({
      reasonId: Number(line.reason_id),
      label: line.reason_label_snapshot,
      category: line.category_snapshot,
      actionMeaning: line.action_meaning_snapshot,
      quantity: Number(line.quantity),
      unit: line.unit_snapshot,
      quantityProvenance: line.quantity_provenance,
    });
  }
  const inspectionRows = database.prepare(`
    SELECT visit_id, reason_id, reason_label_snapshot, category_snapshot,
      category_group_id, action_type_id, action_snapshot, part_snapshot, note
    FROM rep_visit_inspection_details WHERE visit_id IN (${visits.map(() => '?').join(',') || 'NULL'})
    ORDER BY visit_id, id
  `).all(...visits.map((visit) => visit.id));
  const inspectionItemsByVisit = new Map();
  for (const item of inspectionRows) {
    const vid = Number(item.visit_id);
    if (!inspectionItemsByVisit.has(vid)) inspectionItemsByVisit.set(vid, []);
    inspectionItemsByVisit.get(vid).push({
      reasonId: Number(item.reason_id),
      reasonLabel: item.reason_label_snapshot,
      category: item.category_snapshot,
      categoryGroupId: item.category_group_id === null ? null : Number(item.category_group_id),
      actionTypeId: item.action_type_id === null ? null : Number(item.action_type_id),
      actionName: item.action_snapshot || 'غير مسجّل',
      part: item.part_snapshot ?? null,
      note: item.note ?? null,
    });
  }
  const photosByVisit = new Map();
  for (const photo of photoRows) {
    if (!photosByVisit.has(Number(photo.visit_id))) photosByVisit.set(Number(photo.visit_id), { before: [], after: [] });
    photosByVisit.get(Number(photo.visit_id))[photo.phase].push(photo);
  }
  const representativeReviews = visits.map((visit) => {
    const beforeMs = visit.before_captured_at ? new Date(visit.before_captured_at).valueOf() : NaN;
    const afterMs = visit.after_captured_at ? new Date(visit.after_captured_at).valueOf() : NaN;
    const storedPhotos = photosByVisit.get(Number(visit.id)) ?? { before: [], after: [] };
    const beforePhotos = storedPhotos.before.length ? storedPhotos.before : (visit.before_path ? [{ ordinal: 0, stored_path: visit.before_path, captured_at: visit.before_captured_at ?? visit.captured_at }] : []);
    const afterPhotos = storedPhotos.after.length ? storedPhotos.after : (visit.after_path ? [{ ordinal: 0, stored_path: visit.after_path, captured_at: visit.after_captured_at ?? visit.captured_at }] : []);
    const photoUrl = (phase, photo, index) => `/api/supervisor/visits/${visit.id}/photos/${phase}/${index + 1}`;
    return {
      id: Number(visit.id), visitUuid: visit.visit_uuid, repId: Number(visit.rep_user_id), repName: visit.rep_name,
      orderId: Number(visit.order_id), cardId: Number(visit.card_id), machineId: Number(visit.machine_id),
      orderCode: visit.order_code, machineCode: visit.machine_code, machineName: visit.machine_name ?? `ماكينة ${visit.machine_code}`,
      regionName: visit.region_name, address: visit.address ?? '', machineCondition: visit.machine_condition ?? 'working',
      reasonIds: parseJson(visit.reason_ids_json, []), reasonNames: parseJson(visit.reason_ids_json, []).map((id) => namesById.get(Number(id))).filter(Boolean),
      maintenanceLines: linesByVisit.get(Number(visit.id)) ?? [],
      maintenance_lines: linesByVisit.get(Number(visit.id)) ?? [],
      inspectionItems: inspectionItemsByVisit.get(Number(visit.id)) ?? [],
      notes: visit.notes ?? '', capturedAt: visit.captured_at,
      beforeCapturedAt: visit.before_captured_at, afterCapturedAt: visit.after_captured_at,
      siteDurationSeconds: Number.isFinite(beforeMs) && Number.isFinite(afterMs) && afterMs >= beforeMs
        ? Math.floor((afterMs - beforeMs) / 1000) : null,
      reviewNote: visit.review_note,
      beforePhotos: beforePhotos.map((photo, index) => ({
        url: photoUrl('before', photo, index), capturedAt: photo.captured_at ?? visit.before_captured_at ?? visit.captured_at,
      })),
      afterPhotos: afterPhotos.map((photo, index) => ({
        url: photoUrl('after', photo, index), capturedAt: photo.captured_at ?? visit.after_captured_at ?? visit.captured_at,
      })),
      beforePhotoUrl: photoUrl('before', beforePhotos[0], 0),
      afterPhotoUrl: afterPhotos.length ? photoUrl('after', afterPhotos[0], 0) : null,
      createdAt: visit.created_at,
    };
  });
  return [...representativeReviews, ...getPendingCardPhotoReviews(database)]
    .sort((left, right) => String(left.capturedAt).localeCompare(String(right.capturedAt)) || left.id - right.id);
}

export async function getSupervisorVisitPhoto(visitIdInput, phase, ordinalInput = null, database = defaultDatabase) {
  const visitId = positiveId(Number(visitIdInput), 'visitId');
  if (!['before', 'after'].includes(phase)) throw new HttpError(400, 'phase must be before or after.');
  const visit = database.prepare(`
    SELECT visit.before_path, visit.after_path, visit.before_captured_at, visit.after_captured_at, visit.captured_at
    FROM rep_visits visit
    JOIN rep_visit_reviews review ON review.visit_id = visit.id
    WHERE visit.id = ? AND visit.status = 'completed'
  `).get(visitId);
  if (!visit) throw new HttpError(404, 'Visit photo was not found.');
  let storedPath;
  if (ordinalInput !== null && ordinalInput !== undefined) {
    const ordinal = positiveId(Number(ordinalInput), 'ordinal') - 1;
    storedPath = database.prepare(`
      SELECT stored_path FROM rep_visit_photos WHERE visit_id = ? AND phase = ? AND ordinal = ?
    `).get(visitId, phase, ordinal)?.stored_path;
  } else {
    storedPath = database.prepare(`
      SELECT stored_path FROM rep_visit_photos WHERE visit_id = ? AND phase = ? ORDER BY ordinal, id LIMIT 1
    `).get(visitId, phase)?.stored_path ?? (phase === 'before' ? visit.before_path : visit.after_path);
  }
  if (!storedPath) throw new HttpError(404, 'Visit photo was not found.');
  return resolveStorageFile(storedPath);
}

export function reviewRepVisit(visitIdInput, input, actorId, database = defaultDatabase) {
  const visitId = positiveId(Number(visitIdInput), 'visitId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['action', 'note', 'maintenanceLines']);
  if (!['approve', 'reshoot'].includes(body.action)) throw new HttpError(400, 'action must be approve or reshoot.');
  const note = optionalText(body.note, 'note', { maxLength: 1000 });
  if (body.action === 'reshoot' && !note) throw new HttpError(400, 'A short note is required when requesting new photos.');
  return database.transaction(() => {
    const visit = database.prepare(`
      SELECT visit.*, review.status AS review_status, review.review_note AS previous_review_note,
        card.before_photos_json, card.after_photos_json, card.reason_id AS card_reason_id,
        card.reason_ids_json AS card_reason_ids_json,
        card.notes AS card_notes, card.status AS card_status,
        order_record.status AS order_status, order_record.deleted_at AS order_deleted_at,
        machine.deleted_at AS machine_deleted_at
      FROM rep_visits visit
      JOIN rep_visit_reviews review ON review.visit_id = visit.id
      LEFT JOIN maintenance_cards card ON card.id = visit.card_id
      LEFT JOIN maintenance_orders order_record ON order_record.id = visit.order_id
      LEFT JOIN machines machine ON machine.id = visit.machine_id
      WHERE visit.id = ? AND visit.status = 'completed'
    `).get(visitId);
    if (!visit) throw new HttpError(404, 'Field visit was not found.');
    if (visit.review_status !== 'pending') throw new HttpError(409, 'This visit has already been reviewed.');

    if (body.action === 'reshoot') {
      database.prepare(`
        UPDATE rep_visit_reviews SET status = 'reshoot', review_note = ?, reviewed_by = ?,
          reviewed_at = CURRENT_TIMESTAMP WHERE visit_id = ? AND status = 'pending'
      `).run(note, actorId, visitId);
      recordAudit({ database, actorId, action: 'request_reshoot', entityType: 'rep_visit', entityId: visitId,
        oldValues: { status: 'pending' }, newValues: { status: 'reshoot', note } });
      return { success: true, status: 'reshoot_requested', visitId, repUserId: Number(visit.rep_user_id) };
    }

    if (!visit.card_id || !visit.before_photos_json || !visit.after_photos_json || visit.order_deleted_at
        || visit.order_status === 'archived' || visit.card_status === 'excluded' || visit.machine_deleted_at) {
      throw new HttpError(409, 'The maintenance card is no longer available for approval.');
    }
    const beforePhotos = parseJson(visit.before_photos_json, []);
    const afterPhotos = parseJson(visit.after_photos_json, []);
    const oldReasonIds = parseJson(visit.card_reason_ids_json, []);
    const incomingReasons = parseJson(visit.reason_ids_json, []);
    const reasonIds = [...new Set([
      ...oldReasonIds.filter((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0).map(Number),
      ...(visit.card_reason_id ? [Number(visit.card_reason_id)] : []),
      ...incomingReasons.filter((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0).map(Number),
    ])];

    let supervisorLines = null;
    if (body.maintenanceLines !== undefined) {
      if (!Array.isArray(body.maintenanceLines)) throw new HttpError(400, 'maintenanceLines must be an array.');
      supervisorLines = new Map();
      for (const [index, rawLine] of body.maintenanceLines.entries()) {
        const line = requireObject(rawLine, `maintenanceLines[${index}]`);
        // Unit is catalog metadata; the persisted snapshot is server-owned.
        allowOnlyKeys(line, ['reasonId', 'quantity', 'unit', 'justification']);
        const lineReasonId = positiveId(line.reasonId, `maintenanceLines[${index}].reasonId`);
        if (supervisorLines.has(lineReasonId)) throw new HttpError(400, `Duplicate maintenance line for reason ${lineReasonId}.`);
        if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
          throw new HttpError(400, `maintenanceLines[${index}].quantity must be a positive whole number.`);
        }
        supervisorLines.set(lineReasonId, {
          quantity: line.quantity,
          justification: line.justification === undefined ? null : requireText(line.justification, `maintenanceLines[${index}].justification`, { maxLength: 1000 }),
        });
      }
    }

    const receivedPhotos = database.prepare(`
      SELECT phase, stored_path FROM rep_visit_photos WHERE visit_id = ? ORDER BY phase, ordinal, id
    `).all(visitId);
    const incomingBefore = receivedPhotos.filter((photo) => photo.phase === 'before').map((photo) => photo.stored_path);
    const incomingAfter = receivedPhotos.filter((photo) => photo.phase === 'after').map((photo) => photo.stored_path);
    if (!incomingBefore.length && visit.before_path) incomingBefore.push(visit.before_path);
    if (!incomingAfter.length && visit.after_path) incomingAfter.push(visit.after_path);
    const nextBefore = [...new Set([...beforePhotos, ...incomingBefore])];
    const nextAfter = [...new Set([...afterPhotos, ...incomingAfter])];
    // The submitted field comment is committed to the card and immutable
    // history during sync; approval updates photos/reasons only and must not
    // append or resurrect an older note over a newer comment.
    const notes = visit.card_notes;
    if (notes && notes.length > 10000) throw new HttpError(409, 'The maintenance-card notes are full.');
    const changed = database.prepare(`
      UPDATE maintenance_cards SET before_photos_json = ?, after_photos_json = ?,
        reason_ids_json = ?, reason_id = ?, notes = ?, status = 'completed', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND order_id = ? AND deleted_at IS NULL AND status != 'excluded'
    `).run(JSON.stringify(nextBefore), JSON.stringify(nextAfter), JSON.stringify(reasonIds), reasonIds[0] ?? null,
      notes, visit.card_id, visit.order_id);
    if (changed.changes !== 1) throw new HttpError(409, 'The maintenance card changed before approval.');

    const visitLines = database.prepare('SELECT * FROM rep_visit_lines WHERE visit_id = ?').all(visitId);
    const visitLinesByReason = new Map(visitLines.map((l) => [Number(l.reason_id), l]));
    const existingCardLines = database.prepare('SELECT * FROM maintenance_card_lines WHERE card_id = ?').all(visit.card_id);
    const existingCardLinesByReason = new Map(existingCardLines.map((l) => [Number(l.reason_id), l]));
    const countableReasons = reasonIds.length
      ? database.prepare(`SELECT id, name, category, action_meaning, is_countable, unit
        FROM maintenance_reasons WHERE id IN (${reasonIds.map(() => '?').join(',')})`).all(...reasonIds)
        .filter((r) => r.is_countable)
      : [];
    if (supervisorLines) {
      for (const lineReasonId of supervisorLines.keys()) {
        if (!countableReasons.some((r) => Number(r.id) === lineReasonId)) {
          throw new HttpError(400, `Reason ${lineReasonId} is not a selected countable maintenance item.`);
        }
      }
    }
    for (const reason of countableReasons) {
      const rid = Number(reason.id);
      const repLine = visitLinesByReason.get(rid);
      const supervisorLine = supervisorLines?.get(rid);
      const existingCardLine = existingCardLinesByReason.get(rid);

      // Pre-existing card line untouched by this visit or supervisor must not be overwritten
      if (!repLine && !supervisorLine && existingCardLine) {
        continue;
      }

      const baseline = repLine ?? existingCardLine;
      const quantity = supervisorLine?.quantity ?? baseline?.quantity ?? 1;
      const isCorrected = baseline && supervisorLine && Number(baseline.quantity) !== Number(supervisorLine.quantity);
      if (isCorrected) {
        if (!supervisorLine.justification) {
          throw new HttpError(400, `A correction justification is required for maintenance reason ${rid}.`, { apiCode: 'MAINTENANCE_QUANTITY_JUSTIFICATION_REQUIRED' });
        }
        recordAudit({
          database,
          actorId,
          action: 'correct_quantity',
          entityType: 'maintenance_card_line',
          entityId: baseline.id,
          oldValues: { quantity: baseline.quantity, provenance: baseline.quantity_provenance },
          newValues: { quantity, provenance: 'admin_correction', cardId: visit.card_id, reasonId: rid, justification: supervisorLine.justification },
        });
      }

      const provenance = isCorrected
        ? 'admin_correction'
        : (repLine ? (repLine.quantity_provenance ?? 'user_entered') : (supervisorLine ? 'admin_correction' : (existingCardLine?.quantity_provenance ?? 'legacy_default')));

      database.prepare(`
        INSERT INTO maintenance_card_lines
          (card_id, reason_id, reason_label_snapshot, category_snapshot, action_meaning_snapshot,
           quantity, unit_snapshot, quantity_provenance, created_by, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(card_id, reason_id) DO UPDATE SET
          quantity = excluded.quantity,
          quantity_provenance = excluded.quantity_provenance,
          updated_by = excluded.updated_by,
          updated_at = CURRENT_TIMESTAMP
      `).run(
        visit.card_id,
        rid,
        reason.name,
        reason.category,
        reason.action_meaning,
        quantity,
        reason.unit,
        provenance,
        visit.rep_user_id,
        actorId,
      );
    }

    const visitDetails = database.prepare('SELECT * FROM rep_visit_inspection_details WHERE visit_id = ?').all(visitId);
    const visitDetailsByReason = new Map(visitDetails.map((item) => [Number(item.reason_id), item]));
    const existingCardDetails = database.prepare('SELECT * FROM maintenance_card_inspection_details WHERE card_id = ?').all(visit.card_id);
    const existingCardDetailsByReason = new Map(existingCardDetails.map((item) => [Number(item.reason_id), item]));
    if (reasonIds.length) {
      const cardDetailReasons = database.prepare(`
        SELECT reason.id, reason.name, reason.category, reason.category_group_id,
          COALESCE(category.name, reason.category) AS category_label
        FROM maintenance_reasons reason
        LEFT JOIN maintenance_reason_categories category ON category.id = reason.category_group_id
        WHERE reason.id IN (${reasonIds.map(() => '?').join(',')})
      `).all(...reasonIds);
      const upsertDetail = database.prepare(`
        INSERT INTO maintenance_card_inspection_details (
          card_id, reason_id, reason_label_snapshot, category_snapshot, category_group_id,
          action_type_id, action_snapshot, part_snapshot, note, created_by, updated_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(card_id, reason_id) DO UPDATE SET
          action_type_id = excluded.action_type_id,
          action_snapshot = excluded.action_snapshot,
          part_snapshot = excluded.part_snapshot,
          note = excluded.note,
          updated_by = excluded.updated_by,
          updated_at = CURRENT_TIMESTAMP
      `);
      for (const reason of cardDetailReasons) {
        const rid = Number(reason.id);
        const repDetail = visitDetailsByReason.get(rid);
        const existingDetail = existingCardDetailsByReason.get(rid);
        // Preserve untouched card inspection details, matching maintenance_card_lines semantics.
        if (!repDetail && existingDetail) continue;
        upsertDetail.run(
          visit.card_id,
          rid,
          repDetail?.reason_label_snapshot ?? reason.name,
          repDetail?.category_snapshot ?? reason.category_label,
          repDetail?.category_group_id ?? reason.category_group_id ?? null,
          repDetail ? repDetail.action_type_id : null,
          repDetail?.action_snapshot ?? 'غير مسجّل',
          repDetail?.part_snapshot ?? null,
          repDetail?.note ?? null,
          visit.rep_user_id,
          actorId,
        );
      }
    }

    database.prepare(`
      UPDATE rep_visit_reviews SET status = 'approved', review_note = ?, reviewed_by = ?,
        reviewed_at = CURRENT_TIMESTAMP WHERE visit_id = ? AND status = 'pending'
    `).run(note, actorId, visitId);
    recordAudit({ database, actorId, action: 'photo_upload', entityType: 'maintenance_card', entityId: visit.card_id,
      oldValues: { before: beforePhotos, after: afterPhotos },
      newValues: { before: nextBefore, after: nextAfter, visit_uuid: visit.visit_uuid, captured_at: visit.captured_at } });
    recordAudit({ database, actorId, action: 'approve', entityType: 'rep_visit', entityId: visitId,
      oldValues: { status: 'pending', card_status: visit.card_status, reason_ids: oldReasonIds },
      newValues: { status: 'approved', card_status: 'completed', reason_ids: reasonIds, note } });
    return { success: true, status: 'approved', visitId, cardId: Number(visit.card_id), repUserId: Number(visit.rep_user_id) };
  }).immediate();
}

export function approveRepVisitsTogether(input, actorId, database = defaultDatabase) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['visitIds', 'cardReviews']);
  const rawVisits = body.visitIds ?? [], rawCards = body.cardReviews ?? [];
  if (!Array.isArray(rawVisits) || !Array.isArray(rawCards) || rawVisits.length + rawCards.length < 1 || rawVisits.length + rawCards.length > 100) {
    throw new HttpError(400, 'Select between 1 and 100 photo reviews.');
  }
  const visitIds = rawVisits.map((value, index) => positiveId(value, `visitIds[${index}]`));
  const cardReviews = rawCards.map((value) => {
    const item = requireObject(value); allowOnlyKeys(item, ['cardId', 'revision']);
    return { cardId: positiveId(item.cardId, 'cardId'), revision: positiveId(item.revision, 'revision') };
  });
  if (new Set(cardReviews.map((item) => item.cardId)).size !== cardReviews.length) throw new HttpError(400, 'Card photo reviews must not contain duplicates.');
  if (new Set(visitIds).size !== visitIds.length) throw new HttpError(400, 'visitIds must not contain duplicates.');
  const actor = positiveId(actorId, 'actorId');
  return database.transaction(() => {
    const reviewer = database.prepare("SELECT role FROM users WHERE id = ? AND active = 1 AND deleted_at IS NULL").get(actor);
    if (reviewer?.role !== 'admin') throw new HttpError(403, 'Administrator access is required.');
    const rows = database.prepare(`
      SELECT visit.id, visit.card_id, visit.rep_user_id, review.status
      FROM rep_visits visit JOIN rep_visit_reviews review ON review.visit_id = visit.id
      WHERE visit.id IN (${visitIds.map(() => '?').join(',') || 'NULL'}) AND visit.status = 'completed'
    `).all(...visitIds);
    if (rows.length !== visitIds.length) throw new HttpError(404, 'One or more visits were not found.');
    if (rows.some((row) => !['pending', 'approved'].includes(row.status))) {
      throw new HttpError(409, 'A visit needs reshooting or has another review state; no visits were approved.');
    }
    if (new Set([...rows.map((row) => Number(row.card_id)), ...cardReviews.map((item) => item.cardId)]).size !== rows.length + cardReviews.length) {
      throw new HttpError(409, 'Select only one visit per machine card in a bulk approval.');
    }
    const newlyApproved = rows.filter((row) => row.status === 'pending')
      .map((row) => reviewRepVisit(row.id, { action: 'approve' }, actor, database));
    const officeResults = cardReviews.map((item) => reviewCardPhotos(item.cardId, { action: 'approve', revision: item.revision }, actor, database));
    const newlyApprovedCards = officeResults.filter((result) => !result.idempotent);
    return { success: true, status: 'approved', approvedCount: newlyApproved.length + newlyApprovedCards.length,
      alreadyApprovedCount: rows.length - newlyApproved.length + officeResults.filter((result) => result.idempotent).length,
      visitIds, cardIds: cardReviews.map((item) => item.cardId), newlyApproved, newlyApprovedCards,
      idempotent: newlyApproved.length + newlyApprovedCards.length === 0 };
  }).immediate();
}

export function buildApprovedVisitsWorkbook(dayInput, database = defaultDatabase) {
  const range = dayRange(dayInput, database);
  const visits = database.prepare(`
    SELECT visit.id, visit.machine_code, machine.name_ar AS machine_name, visit.region_name,
      visit.order_code, user.full_name AS rep_name, visit.captured_at,
      visit.before_captured_at, visit.after_captured_at, visit.reason_ids_json, visit.notes
    FROM rep_visits visit
    JOIN rep_visit_reviews review ON review.visit_id = visit.id
    JOIN users user ON user.id = visit.rep_user_id
    LEFT JOIN machines machine ON machine.id = visit.machine_id
    WHERE review.status = 'approved' AND datetime(visit.created_at) >= datetime(?) AND datetime(visit.created_at) < datetime(?)
    ORDER BY visit.created_at, visit.id
  `).all(range.start, range.end);
  const arabicOrder = new Intl.Collator('ar', { numeric: true, sensitivity: 'base' });
  visits.sort((left, right) => arabicOrder.compare(left.region_name ?? '', right.region_name ?? '')
    || arabicOrder.compare(left.machine_name ?? left.machine_code, right.machine_name ?? right.machine_code)
    || arabicOrder.compare(left.machine_code, right.machine_code));
  const reasons = database.prepare('SELECT id, name FROM maintenance_reasons WHERE active = 1').all();
  const reasonsById = new Map(reasons.map((reason) => [Number(reason.id), reason.name]));
  const visitLines = visits.length ? database.prepare(`
    SELECT line.visit_id, line.reason_label_snapshot, line.quantity, line.unit_snapshot
    FROM rep_visit_lines line
    JOIN maintenance_reasons reason ON reason.id = line.reason_id AND reason.active = 1
    WHERE line.visit_id IN (${visits.map(() => '?').join(',')})
  `).all(...visits.map((v) => v.id)) : [];
  const linesByVisit = new Map();
  for (const line of visitLines) {
    const vid = Number(line.visit_id);
    if (!linesByVisit.has(vid)) linesByVisit.set(vid, []);
    linesByVisit.get(vid).push(line);
  }
  const rows = [
    [`زيارات الصيانة المعتمدة — ${range.day}`],
    ['هذا التقرير يشمل الزيارات التي اعتمدها المشرف فقط. مدة الموقع والمسافة تقديرية حسب أوقات GPS المسجلة.'],
    ['المنطقة', 'كود الماكينة', 'اسم الماكينة', 'أمر الصيانة', 'المندوب', 'وقت الزيارة', 'مدة الموقع (دقيقة)', 'أسباب الصيانة', 'القطع والكميات', 'ملاحظة'],
  ];
  for (const visit of visits) {
    const before = visit.before_captured_at ? new Date(visit.before_captured_at).valueOf() : NaN;
    const after = visit.after_captured_at ? new Date(visit.after_captured_at).valueOf() : NaN;
    const duration = Number.isFinite(before) && Number.isFinite(after) && after >= before ? Math.round((after - before) / 60000) : '';
    const visitReasons = parseJson(visit.reason_ids_json, []).map((id) => reasonsById.get(Number(id))).filter(Boolean).join('، ');
    const lines = linesByVisit.get(Number(visit.id)) || [];
    const itemsText = lines.map((l) => `${l.reason_label_snapshot} (العدد: ${l.quantity})`).join('، ') || '—';
    rows.push([visit.region_name, visit.machine_code, visit.machine_name ?? `ماكينة ${visit.machine_code}`,
      visit.order_code, visit.rep_name, visit.captured_at, duration, visitReasons, itemsText, visit.notes ?? '']);
  }
  rows.splice(2, 0, ['الإجمالي', visits.length]);
  const worksheet = XLSX.utils.aoa_to_sheet(rows);
  const lastColumn = rows[3].length - 1;
  worksheet['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: lastColumn } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: lastColumn } },
  ];
  worksheet['!cols'] = [
    { wch: 20 }, { wch: 16 }, { wch: 30 }, { wch: 20 }, { wch: 24 },
    { wch: 24 }, { wch: 18 }, { wch: 36 }, { wch: 36 }, { wch: 42 },
  ];
  worksheet['!rows'] = [{ hpt: 30 }, { hpt: 28 }, { hpt: 24 }, { hpt: 34 }];
  worksheet['!pageSetup'] = { paperSize: '9', orientation: 'landscape', fitToWidth: 1, fitToHeight: 0 };
  worksheet['!margins'] = { left: 0.25, right: 0.25, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 };
  worksheet['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 3, c: 0 }, e: { r: Math.max(3, rows.length - 1), c: lastColumn } }) };
  const titleStyle = { fill: { fgColor: { rgb: '0F766E' } }, font: { color: { rgb: 'FFFFFF' }, bold: true, sz: 16 }, alignment: { horizontal: 'right', vertical: 'center' } };
  const subtitleStyle = { fill: { fgColor: { rgb: 'E2E8F0' } }, font: { color: { rgb: '334155' }, italic: true }, alignment: { horizontal: 'right', vertical: 'center', wrapText: true } };
  const headerStyle = { fill: { fgColor: { rgb: '1E293B' } }, font: { color: { rgb: 'FFFFFF' }, bold: true }, alignment: { horizontal: 'center', vertical: 'center', wrapText: true } };
  for (let column = 0; column <= lastColumn; column += 1) {
    const title = worksheet[XLSX.utils.encode_cell({ r: 0, c: column })];
    const subtitle = worksheet[XLSX.utils.encode_cell({ r: 1, c: column })];
    const header = worksheet[XLSX.utils.encode_cell({ r: 3, c: column })];
    if (title) title.s = titleStyle;
    if (subtitle) subtitle.s = subtitleStyle;
    if (header) header.s = headerStyle;
  }
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'الزيارات المعتمدة');
  return XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer', cellStyles: true });
}
