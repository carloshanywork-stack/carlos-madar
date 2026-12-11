export function normalize(value) {
  return String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase('ar');
}

export function formatTime(value) {
  if (!value) return 'غير معروف';
  try {
    return new Intl.DateTimeFormat('ar-EG-u-nu-latn', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Cairo' }).format(new Date(value));
  } catch {
    return value;
  }
}

export function sessionHours(startValue, endValue, now = Date.now()) {
  if (!startValue) return 0;
  const start = Date.parse(startValue);
  const end = endValue ? Date.parse(endValue) : now;
  return Number.isFinite(start) && Number.isFinite(end) && end >= start
    ? (end - start) / 3_600_000
    : 0;
}

export function attendanceHours(record, now = Date.now()) {
  const total = sessionHours(record?.clock_in_time, record?.clock_out_time, now)
    + sessionHours(record?.overtime_clock_in_time, record?.overtime_clock_out_time, now);
  return Math.round(total * 100) / 100;
}

export function hasOpenAttendanceSession(record) {
  return Boolean((record?.clock_in_time && !record.clock_out_time)
    || (record?.overtime_clock_in_time && !record.overtime_clock_out_time));
}

const MAX_CLOCK_ACCURACY_METERS = 250;
const MAX_INDOOR_ACCURACY_METERS = 350;

export function currentBusinessDate() {
  const date = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date()).filter((part) => part.type !== 'literal').map(({ type, value }) => [type, value]));
  return `${date.year}-${date.month}-${date.day}`;
}

export function businessDateFor(value) {
  const date = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(value)).filter((part) => part.type !== 'literal').map(({ type, value: partValue }) => [type, partValue]));
  return `${date.year}-${date.month}-${date.day}`;
}

export function applyPendingAttendance(attendance, actions = []) {
  let current = attendance ? { ...attendance } : null;
  for (const item of [...actions].sort((left, right) => String(left.occurredAt).localeCompare(String(right.occurredAt)))) {
    const action = item.action ?? item.payload?.action;
    const occurredAt = item.occurredAt ?? item.payload?.occurredAt;
    const location = item.location ?? item.payload?.location;
    if (!['in', 'out'].includes(action) || !occurredAt) continue;
    const regularClosed = Boolean(current?.clock_in_time && current?.clock_out_time);
    if (action === 'in') {
      if (regularClosed) {
        current = {
          ...current,
          overtime_session_status: 'open',
          overtime_clock_in_time: occurredAt,
          overtime_clock_in_source: 'app',
          overtime_clock_in_lat: location?.latitude ?? null,
          overtime_clock_in_lng: location?.longitude ?? null,
          overtime_clock_in_accuracy: location?.accuracy ?? null,
          overtime_clock_in_location_at: location?.updatedAt ?? null,
          overtime_clock_in_biometric_verified: 1,
          overtime_clock_out_time: null,
          overtime_clock_out_source: null,
          overtime_session_hours: 0,
        };
      } else {
        current = {
          ...(current ?? {}),
          work_date: businessDateFor(occurredAt),
          status: 'present',
          clock_in_time: occurredAt,
          clock_in_source: 'app',
          clock_in_lat: location?.latitude ?? null,
          clock_in_lng: location?.longitude ?? null,
          clock_in_accuracy: location?.accuracy ?? null,
          clock_in_location_at: location?.updatedAt ?? null,
          clock_in_biometric_verified: 1,
          clock_out_time: null,
          clock_out_source: null,
        };
      }
    } else if (current?.overtime_clock_in_time && !current.overtime_clock_out_time) {
      current = {
        ...current,
        overtime_session_status: 'closed',
        overtime_clock_out_time: occurredAt,
        overtime_clock_out_source: 'app',
        overtime_clock_out_lat: location?.latitude ?? null,
        overtime_clock_out_lng: location?.longitude ?? null,
        overtime_clock_out_accuracy: location?.accuracy ?? null,
        overtime_clock_out_location_at: location?.updatedAt ?? null,
        overtime_clock_out_biometric_verified: 1,
      };
    } else if (current?.clock_in_time && !current.clock_out_time) {
      current = {
        ...current,
        clock_out_time: occurredAt,
        clock_out_source: 'app',
        clock_out_lat: location?.latitude ?? null,
        clock_out_lng: location?.longitude ?? null,
        clock_out_accuracy: location?.accuracy ?? null,
        clock_out_location_at: location?.updatedAt ?? null,
        clock_out_biometric_verified: 1,
      };
    }
  }
  return current;
}

export function formatGps(location) {
  if (!location) return 'الموقع غير متاح';
  return `${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)} · دقة ±${Math.round(location.accuracy)}م`;
}

export function queuedPhotos(visit, phase) {
  const photos = visit?.[`${phase}Photos`];
  if (Array.isArray(photos)) return photos;
  const legacyPhoto = visit?.[`${phase}Photo`];
  return legacyPhoto ? [legacyPhoto] : [];
}

export function visitSubmitted(machine) {
  return Boolean(machine.isCompleted || machine.isSubmitted);
}


export function updateRouteMachineCorrection(route, machineId) {
  if (!route?.regions) return route;
  return {
    ...route,
    regions: route.regions.map((region) => ({
      ...region,
      machines: region.machines.map((machine) => Number(machine.machineId) === Number(machineId)
        ? { ...machine, correctionPending: true, canVisit: false }
        : machine),
    })),
  };
}

export function createVisitUuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (crypto.getRandomValues) crypto.getRandomValues(bytes);
  else bytes.forEach((_value, index) => { bytes[index] = Math.floor(Math.random() * 256); });
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
