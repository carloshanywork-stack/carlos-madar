const EARTH_RADIUS_METERS = 6_371_000;

function validPoint(point) {
  return point
    && Number.isFinite(point.latitude)
    && point.latitude >= -90 && point.latitude <= 90
    && Number.isFinite(point.longitude)
    && point.longitude >= -180 && point.longitude <= 180;
}

export function distanceMetersBetweenPoints(a, b) {
  if (!validPoint(a) || !validPoint(b)) return Number.POSITIVE_INFINITY;
  const toRadians = (degrees) => degrees * Math.PI / 180;
  const latitudeDelta = toRadians(b.latitude - a.latitude);
  const longitudeDelta = toRadians(b.longitude - a.longitude);
  const latitudeA = toRadians(a.latitude);
  const latitudeB = toRadians(b.latitude);
  const haversine = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(latitudeA) * Math.cos(latitudeB) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(haversine)));
}

export function splitGpsTrackSegments(points, maximumGapSeconds = 300) {
  const segments = [];
  let segment = [];
  let previousAt = null;
  for (const point of points ?? []) {
    if (!validPoint(point)) continue;
    const observedAt = Date.parse(point.observedAt);
    if (!Number.isFinite(observedAt)) continue;
    if (previousAt !== null && (observedAt - previousAt) / 1000 > maximumGapSeconds) {
      if (segment.length) segments.push(segment);
      segment = [];
    }
    segment.push(point);
    previousAt = observedAt;
  }
  if (segment.length) segments.push(segment);
  return segments;
}

export function collapseStationaryGpsJitter(points, minimumDistanceMeters = 12) {
  if (!Number.isFinite(minimumDistanceMeters) || minimumDistanceMeters <= 0) {
    throw new RangeError('minimumDistanceMeters must be a positive finite number');
  }
  const result = [];
  for (const point of points ?? []) {
    if (!validPoint(point)) continue;
    const previous = result.at(-1);
    if (!previous || distanceMetersBetweenPoints(previous, point) >= minimumDistanceMeters) {
      result.push(point);
    }
  }
  return result;
}
