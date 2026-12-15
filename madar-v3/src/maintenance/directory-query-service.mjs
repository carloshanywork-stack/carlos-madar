import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIRECTORY_APPS = new Set(['web', 'windows', 'admin-android']);
const MAX_PAGE_SIZE = 100;

function invalidFilter() {
  return new DomainError('INVALID_DIRECTORY_FILTER', 400, 'فلتر دليل الصيانة مش صالح.');
}

const QUERIES = Object.freeze({
  clients: `
    SELECT id, client_code AS "clientCode", name, name_ar AS "nameAr", name_en AS "nameEn", status, version
    FROM clients
    WHERE deleted_at IS NULL
      AND $1::uuid IS NULL AND $2::uuid IS NULL
      AND ($3::text IS NULL OR name ILIKE '%' || $3 || '%' OR client_code ILIKE '%' || $3 || '%')
      AND ($4::uuid IS NULL OR id > $4)
    ORDER BY id LIMIT $5
  `,
  areas: `
    SELECT a.id, a.client_id AS "clientId", c.client_code AS "clientCode", c.name AS "clientName",
           a.name, a.status, a.version
    FROM areas a JOIN clients c ON c.id=a.client_id
    WHERE a.deleted_at IS NULL AND c.deleted_at IS NULL
      AND ($1::uuid IS NULL OR a.client_id=$1)
      AND $2::uuid IS NULL
      AND ($3::text IS NULL OR a.name ILIKE '%' || $3 || '%' OR c.name ILIKE '%' || $3 || '%')
      AND ($4::uuid IS NULL OR a.id > $4)
    ORDER BY a.id LIMIT $5
  `,
  sites: `
    SELECT s.id, s.area_id AS "areaId", a.name AS "areaName", a.client_id AS "clientId",
           c.client_code AS "clientCode", c.name AS "clientName", s.name, s.latitude, s.longitude,
           s.address, s.version
    FROM sites s JOIN areas a ON a.id=s.area_id JOIN clients c ON c.id=a.client_id
    WHERE a.deleted_at IS NULL AND c.deleted_at IS NULL
      AND ($1::uuid IS NULL OR a.client_id=$1) AND ($2::uuid IS NULL OR s.area_id=$2)
      AND ($3::text IS NULL OR s.name ILIKE '%' || $3 || '%' OR a.name ILIKE '%' || $3 || '%')
      AND ($4::uuid IS NULL OR s.id > $4)
    ORDER BY s.id LIMIT $5
  `,
  machines: `
    SELECT m.id, m.client_id AS "clientId", c.client_code AS "clientCode", c.name AS "clientName",
           m.site_id AS "siteId", s.name AS "siteName", a.id AS "areaId", a.name AS "areaName",
           m.code, m.name_ar AS "nameAr", m.name_en AS "nameEn", m.status, m.latitude, m.longitude,
           m.effective_month AS "effectiveMonth", m.version
    FROM machines m JOIN clients c ON c.id=m.client_id
      LEFT JOIN sites s ON s.id=m.site_id LEFT JOIN areas a ON a.id=s.area_id
    WHERE m.deleted_at IS NULL AND c.deleted_at IS NULL AND (a.id IS NULL OR a.deleted_at IS NULL)
      AND ($1::uuid IS NULL OR m.client_id=$1) AND ($2::uuid IS NULL OR a.id=$2)
      AND ($3::text IS NULL OR m.code ILIKE '%' || $3 || '%' OR m.name_ar ILIKE '%' || $3 || '%' OR m.name_en ILIKE '%' || $3 || '%')
      AND ($4::uuid IS NULL OR m.id > $4)
    ORDER BY m.id LIMIT $5
  `
});

export async function listMaintenanceDirectory(db, principal, filters = {}) {
  if (!db || typeof db.query !== 'function') throw new TypeError('database adapter must provide query(sql, params)');
  if (!principal || principal.role !== 'admin' || !DIRECTORY_APPS.has(principal.appCode)
      || (principal.appCode === 'admin-android' && principal.online !== true)
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('directory.manage')) {
    throw new DomainError('FORBIDDEN', 403, 'مش مسموح بعرض دليل الصيانة.');
  }
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw invalidFilter();
  if (Object.keys(filters).some((key) => !['entity', 'clientId', 'areaId', 'search', 'cursor', 'limit'].includes(key))) throw invalidFilter();

  const { entity, clientId = null, areaId = null, search = null, cursor = null } = filters;
  const limit = filters.limit === undefined ? 50 : filters.limit;
  if (!Object.hasOwn(QUERIES, entity)
      || (clientId !== null && !UUID_RE.test(clientId))
      || (areaId !== null && !UUID_RE.test(areaId))
      || (search !== null && (typeof search !== 'string' || !search.trim() || search.length > 120))
      || (cursor !== null && !UUID_RE.test(cursor))
      || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE
      || (entity === 'clients' && (clientId !== null || areaId !== null))
      || (entity === 'areas' && areaId !== null)) {
    throw invalidFilter();
  }

  const result = await db.query(QUERIES[entity], [clientId, areaId, search?.trim() ?? null, cursor, limit + 1]);
  const hasMore = result.rows.length > limit;
  const items = hasMore ? result.rows.slice(0, limit) : result.rows;
  return Object.freeze({
    entity,
    items: Object.freeze(items),
    nextCursor: hasMore ? items.at(-1)?.id ?? null : null,
    hasMore
  });
}
