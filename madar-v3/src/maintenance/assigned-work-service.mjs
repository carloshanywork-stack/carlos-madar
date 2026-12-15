import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_PAGE_SIZE = 100;
const CARD_STATUSES = new Set(['pending', 'assigned', 'in_progress', 'visited', 'deferred']);
const ORDER_STATUSES = new Set(['assigned', 'in_progress', 'reopened']);

function invalidFilter() {
  return new DomainError('INVALID_ASSIGNED_WORK_FILTER', 400, 'فلتر مهام الصيانة غير صالح.');
}

function invalidRecord() {
  return new DomainError('ASSIGNED_WORK_RECORD_INVALID', 503, 'فيه بطاقة صيانة غير مكتملة.');
}

function requireRep(principal) {
  if (!principal || principal.role !== 'rep' || principal.appCode !== 'rep-android'
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('maintenance.work.read')) {
    throw new DomainError('FORBIDDEN', 403, 'قائمة مهام الصيانة متاحة للمندوب المصرح فقط.');
  }
  if (!UUID_RE.test(principal.userId ?? '')) {
    throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول من جهاز مندوب معتمد.');
  }
}

function projectCoordinate(value, maximum) {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < -maximum || parsed > maximum) throw invalidRecord();
  return parsed;
}

function projectDate(value) {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw invalidRecord();
  return parsed.toISOString();
}

function projectItem(row) {
  if (!UUID_RE.test(row.cardId ?? '') || !UUID_RE.test(row.orderId ?? '')
      || !UUID_RE.test(row.cycleId ?? '') || !UUID_RE.test(row.clientId ?? '')
      || !UUID_RE.test(row.areaId ?? '') || !UUID_RE.test(row.machineId ?? '')
      || (row.siteId !== null && !UUID_RE.test(row.siteId ?? ''))
      || !Number.isSafeInteger(row.cardVersion) || row.cardVersion < 1
      || !Number.isSafeInteger(row.orderVersion) || row.orderVersion < 1
      || !Number.isSafeInteger(row.machineVersion) || row.machineVersion < 1
      || !CARD_STATUSES.has(row.cardStatus) || !ORDER_STATUSES.has(row.orderStatus)
      || typeof row.permitRequired !== 'boolean'
      || !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(row.month ?? '')
      || typeof row.clientCode !== 'string' || typeof row.clientName !== 'string'
      || typeof row.areaName !== 'string' || typeof row.machineCode !== 'string'
      || (row.machineNameAr !== null && typeof row.machineNameAr !== 'string')
      || (row.machineNameEn !== null && typeof row.machineNameEn !== 'string')
      || (row.siteName !== null && typeof row.siteName !== 'string')
      || (row.siteAddress !== null && typeof row.siteAddress !== 'string')
      || (row.activeVisitId !== null && !UUID_RE.test(row.activeVisitId ?? ''))) {
    throw invalidRecord();
  }

  const siteCoordinates = row.siteId === null ? { latitude: null, longitude: null } : {
    latitude: projectCoordinate(row.siteLatitude, 90),
    longitude: projectCoordinate(row.siteLongitude, 180)
  };
  const machineCoordinates = {
    latitude: projectCoordinate(row.machineLatitude, 90),
    longitude: projectCoordinate(row.machineLongitude, 180)
  };

  return Object.freeze({
    cardId: row.cardId,
    cardVersion: row.cardVersion,
    cardStatus: row.cardStatus,
    permitRequired: row.permitRequired,
    orderId: row.orderId,
    orderVersion: row.orderVersion,
    orderStatus: row.orderStatus,
    cycleId: row.cycleId,
    month: row.month,
    client: Object.freeze({ id: row.clientId, code: row.clientCode, name: row.clientName }),
    area: Object.freeze({ id: row.areaId, name: row.areaName }),
    site: row.siteId === null ? null : Object.freeze({
      id: row.siteId,
      name: row.siteName,
      address: row.siteAddress,
      latitude: siteCoordinates.latitude,
      longitude: siteCoordinates.longitude
    }),
    machine: Object.freeze({
      id: row.machineId,
      code: row.machineCode,
      nameAr: row.machineNameAr,
      nameEn: row.machineNameEn,
      status: row.machineStatus,
      version: row.machineVersion,
      latitude: machineCoordinates.latitude,
      longitude: machineCoordinates.longitude
    }),
    activeVisit: row.activeVisitId === null ? null : Object.freeze({
      id: row.activeVisitId,
      startedAt: projectDate(row.activeVisitStartedAt)
    })
  });
}

export async function listAssignedMaintenanceWork(db, principal, filters = {}) {
  if (!db || typeof db.query !== 'function') throw new TypeError('database adapter must provide query(sql, params)');
  requireRep(principal);
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)
      || Object.keys(filters).some((key) => !['cursor', 'limit'].includes(key))) throw invalidFilter();

  const cursor = filters.cursor ?? null;
  const limit = filters.limit === undefined ? 50 : filters.limit;
  if ((cursor !== null && !UUID_RE.test(cursor))
      || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw invalidFilter();

  const result = await db.query(`
    SELECT mc.id AS "cardId", mc.version AS "cardVersion", mc.status AS "cardStatus",
           mc.permit_required AS "permitRequired",
           mo.id AS "orderId", mo.version AS "orderVersion", mo.status AS "orderStatus",
           cyc.id AS "cycleId", cyc.month,
           c.id AS "clientId", c.client_code AS "clientCode", c.name AS "clientName",
           assigned_area.id AS "areaId", assigned_area.name AS "areaName",
           s.id AS "siteId", s.name AS "siteName", s.address AS "siteAddress",
           s.latitude::text AS "siteLatitude", s.longitude::text AS "siteLongitude",
           m.id AS "machineId", m.code AS "machineCode", m.name_ar AS "machineNameAr",
           m.name_en AS "machineNameEn", m.status AS "machineStatus", m.version AS "machineVersion",
           m.latitude::text AS "machineLatitude", m.longitude::text AS "machineLongitude",
           active_visit.id AS "activeVisitId", active_visit.started_at::text AS "activeVisitStartedAt"
    FROM users u
    JOIN employees e ON e.id=u.employee_id AND e.status='active' AND e.deleted_at IS NULL
    JOIN order_assignments assignment ON assignment.employee_id=e.id
      AND assignment.unassigned_at IS NULL AND assignment.status IN ('assigned', 'accepted')
    JOIN maintenance_orders mo ON mo.id=assignment.order_id AND mo.deleted_at IS NULL
      AND mo.status IN ('assigned', 'in_progress', 'reopened')
    JOIN maintenance_cycles cyc ON cyc.id=mo.cycle_id AND cyc.status IN ('open', 'in_progress')
    JOIN clients c ON c.id=cyc.client_id AND c.deleted_at IS NULL
    JOIN maintenance_cards mc ON mc.order_id=mo.id AND mc.deleted_at IS NULL
      AND mc.status IN ('pending', 'assigned', 'in_progress', 'visited', 'deferred')
    JOIN machines m ON m.id=mc.machine_id AND m.client_id=c.id AND m.deleted_at IS NULL
    JOIN LATERAL (
      SELECT oa.area_id
      FROM order_areas oa
      WHERE oa.order_id=mo.id
      ORDER BY oa.display_position, oa.area_id
      LIMIT 1
    ) order_area ON TRUE
    JOIN areas assigned_area ON assigned_area.id=order_area.area_id
      AND assigned_area.client_id=c.id AND assigned_area.deleted_at IS NULL
    LEFT JOIN sites s ON s.id=m.site_id AND EXISTS (
      SELECT 1 FROM areas site_area
      WHERE site_area.id=s.area_id AND site_area.client_id=c.id AND site_area.deleted_at IS NULL
    )
    LEFT JOIN LATERAL (
      SELECT v.id, v.started_at
      FROM visits v
      WHERE v.card_id=mc.id AND v.rep_employee_id=e.id AND v.ended_at IS NULL AND v.outcome='in_progress'
      ORDER BY v.started_at DESC, v.id
      LIMIT 1
    ) active_visit ON TRUE
    WHERE u.id=$1 AND u.status='active' AND u.deleted_at IS NULL
      AND ($2::uuid IS NULL OR mc.id>$2::uuid)
    ORDER BY mc.id
    LIMIT $3
  `, [principal.userId, cursor, limit + 1]);

  const hasMore = result.rows.length > limit;
  const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
  const items = rows.map(projectItem);
  return Object.freeze({
    items: Object.freeze(items),
    nextCursor: hasMore ? items.at(-1)?.cardId ?? null : null,
    hasMore
  });
}
