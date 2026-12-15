import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireAdmin(principal) {
  if (!principal || principal.role !== 'admin' || !UUID_RE.test(principal.userId ?? '')
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('maintenance.manage')) {
    throw new DomainError('ROUTE_PROPOSAL_FORBIDDEN', 403, 'اقتراح ترتيب الزيارات متاح لأدمن الصيانة فقط.');
  }
}

function validCoordinate(latitude, longitude) {
  return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
    && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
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

function stableStopCompare(left, right) {
  return left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
}

export function orderStopsByStraightLine(origin, stops) {
  if (!validCoordinate(origin?.latitude, origin?.longitude) || !Array.isArray(stops)) {
    throw new TypeError('valid origin coordinates and stops are required');
  }
  const remaining = stops.filter((stop) => validCoordinate(stop.latitude, stop.longitude)).map((stop) => ({ ...stop }));
  const ordered = [];
  let current = { latitude: origin.latitude, longitude: origin.longitude };
  let totalMeters = 0;
  while (remaining.length > 0) {
    remaining.sort((left, right) => {
      const distanceDifference = haversineMeters(current, left) - haversineMeters(current, right);
      return Math.abs(distanceDifference) > 0.5 ? distanceDifference : stableStopCompare(left, right);
    });
    const stop = remaining.shift();
    const legMeters = Math.round(haversineMeters(current, stop));
    ordered.push(Object.freeze({ ...stop, position: ordered.length, straightLineLegMeters: legMeters }));
    totalMeters += legMeters;
    current = stop;
  }
  return Object.freeze({ stops: Object.freeze(ordered), estimatedStraightLineMeters: totalMeters });
}

function groupAssignedCards(rows) {
  const stops = new Map();
  const unplaced = [];
  for (const row of rows) {
    const siteLatitude = row.site_latitude === null ? null : Number(row.site_latitude);
    const siteLongitude = row.site_longitude === null ? null : Number(row.site_longitude);
    const machineLatitude = row.machine_latitude === null ? null : Number(row.machine_latitude);
    const machineLongitude = row.machine_longitude === null ? null : Number(row.machine_longitude);
    const siteCoordinate = validCoordinate(siteLatitude, siteLongitude);
    const machineCoordinate = validCoordinate(machineLatitude, machineLongitude);
    const coordinateSource = siteCoordinate ? 'site' : machineCoordinate ? 'machine' : null;
    const latitude = siteCoordinate ? siteLatitude : machineCoordinate ? machineLatitude : null;
    const longitude = siteCoordinate ? siteLongitude : machineCoordinate ? machineLongitude : null;
    if (!coordinateSource) {
      unplaced.push(Object.freeze({ cardId: row.card_id, machineId: row.machine_id, machineCode: row.machine_code, reason: 'missing_coordinate_pair' }));
      continue;
    }
    // Without one verified site coordinate, keep machines as separate stops instead of averaging unrelated points.
    const stopId = siteCoordinate ? `site:${row.site_id}` : `machine:${row.machine_id}`;
    const stop = stops.get(stopId) ?? {
      id: stopId,
      siteId: row.site_id,
      name: siteCoordinate ? row.site_name : row.machine_code,
      latitude,
      longitude,
      coordinateSource,
      machines: []
    };
    stop.machines.push(Object.freeze({ cardId: row.card_id, machineId: row.machine_id, code: row.machine_code, status: row.card_status }));
    stops.set(stopId, stop);
  }
  return { stops: [...stops.values()].map((stop) => Object.freeze({ ...stop, machines: Object.freeze(stop.machines) })), unplaced };
}

export async function proposeRemainingMaintenanceRoute(db, principal, dutySessionId) {
  requireAdmin(principal);
  if (!UUID_RE.test(dutySessionId ?? '')) throw new DomainError('ROUTE_SESSION_INVALID', 400, 'جلسة الدوام المختارة غير صالحة.');
  const sessionResult = await db.query(`
    SELECT ds.id, ds.employee_id, e.employee_code, e.full_name, ds.status,
           origin.latitude::float8 AS origin_latitude, origin.longitude::float8 AS origin_longitude,
           origin.observed_at AS origin_at, origin.accuracy_meters::float8 AS origin_accuracy
    FROM duty_sessions ds
    JOIN employees e ON e.id=ds.employee_id
    LEFT JOIN LATERAL (
      SELECT latitude, longitude, observed_at, accuracy_meters FROM gps_points p
      WHERE p.duty_session_id=ds.id AND p.accuracy_meters IS NOT NULL AND p.accuracy_meters<=100
      ORDER BY p.observed_at DESC, p.event_id DESC LIMIT 1
    ) origin ON TRUE
    WHERE ds.id=$1
  `, [dutySessionId]);
  const session = sessionResult.rows[0];
  if (!session) throw new DomainError('ROUTE_SESSION_NOT_FOUND', 404, 'جلسة الدوام مش موجودة.');
  const cardsResult = await db.query(`
    SELECT mc.id AS card_id, mc.status AS card_status, m.id AS machine_id, m.code AS machine_code,
           m.latitude AS machine_latitude, m.longitude AS machine_longitude,
           s.id AS site_id, s.name AS site_name, s.latitude AS site_latitude, s.longitude AS site_longitude
    FROM order_assignments oa
    JOIN maintenance_orders mo ON mo.id=oa.order_id AND mo.deleted_at IS NULL
    JOIN maintenance_cards mc ON mc.order_id=mo.id AND mc.deleted_at IS NULL
    JOIN machines m ON m.id=mc.machine_id AND m.status='active'
    LEFT JOIN sites s ON s.id=m.site_id
    WHERE oa.employee_id=$1 AND oa.unassigned_at IS NULL AND oa.status IN ('assigned','accepted')
      AND mo.status IN ('assigned','in_progress','reopened')
      AND mc.status IN ('pending','assigned','in_progress','visited','deferred')
      AND (s.id IS NULL OR EXISTS (
        SELECT 1 FROM order_areas ar JOIN areas a ON a.id=ar.area_id AND a.status='active' AND a.deleted_at IS NULL
        WHERE ar.order_id=mo.id AND ar.area_id=s.area_id
      ))
    ORDER BY s.name, m.code, mc.id
  `, [session.employee_id]);
  const grouped = groupAssignedCards(cardsResult.rows);
  const hasOrigin = validCoordinate(session.origin_latitude, session.origin_longitude);
  const ordered = hasOrigin
    ? orderStopsByStraightLine({ latitude: session.origin_latitude, longitude: session.origin_longitude }, grouped.stops)
    : { stops: Object.freeze(grouped.stops.toSorted(stableStopCompare)), estimatedStraightLineMeters: null };
  return Object.freeze({
    dutySessionId: session.id,
    employee: Object.freeze({ id: session.employee_id, code: session.employee_code, name: session.full_name }),
    dutyStatus: session.status,
    previewOnly: true,
    writesAssignments: false,
    routeMethod: hasOrigin ? 'nearest_site_by_haversine' : 'alphabetical_without_origin',
    distanceLabel: hasOrigin ? 'straight_line_estimate_not_driving_distance' : 'origin_coordinate_unavailable',
    origin: hasOrigin ? Object.freeze({ latitude: session.origin_latitude, longitude: session.origin_longitude,
      observedAt: session.origin_at, accuracyMeters: session.origin_accuracy }) : null,
    stops: ordered.stops,
    unplaced: Object.freeze(grouped.unplaced),
    estimatedStraightLineMeters: ordered.estimatedStraightLineMeters
  });
}
