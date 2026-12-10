import { pgExecutor } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { HttpError, positiveId, requireText } from '../http.js';
import { listAreasNeon } from './neon-maintenance.js';

const AREA_DELIMITER = /[،,]/;

function normalizeAreas(value) {
  const values = Array.isArray(value) ? value : [value];
  const result = [];
  const seen = new Set();
  for (const item of values) {
    if (typeof item !== 'string') throw new HttpError(400, 'area must contain text values.');
    for (const part of item.split(AREA_DELIMITER)) {
      const area = part.trim();
      if (!area) continue;
      requireText(area, 'area', { maxLength: 160 });
      const key = area.normalize('NFKC').toLocaleLowerCase('ar');
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(area);
      if (result.length > 50) throw new HttpError(400, 'No more than 50 areas may be selected.');
    }
  }
  return result;
}

function photoPaths(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '[]') : value;
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string' && item.trim()) : [];
  } catch {
    return [];
  }
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const dLat = radians(lat2 - lat1);
  const dLon = radians(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function addMapFilters(input, clauses, params, { includeLocationStatus = false } = {}) {
  if (input.clientId !== undefined && input.clientId !== '') {
    const clientId = positiveId(input.clientId, 'clientId');
    params.push(clientId);
    clauses.push(`EXISTS (SELECT 1 FROM client_machines cm JOIN clients c ON c.id=cm.client_id
      WHERE cm.machine_id=machine.id AND cm.active=1 AND c.deleted_at IS NULL AND c.id=$${params.length})`);
  } else if (input.clientCode !== undefined && input.clientCode !== '') {
    const clientCode = requireText(input.clientCode, 'clientCode', { maxLength: 64 });
    params.push(clientCode);
    clauses.push(`EXISTS (SELECT 1 FROM client_machines cm JOIN clients c ON c.id=cm.client_id
      WHERE cm.machine_id=machine.id AND cm.active=1 AND c.deleted_at IS NULL AND c.code=$${params.length})`);
  }

  if (input.area !== undefined && input.area !== '') {
    const areas = normalizeAreas(input.area);
    if (!areas.length) throw new HttpError(400, 'area must not be blank.');
    params.push(areas);
    clauses.push(`machine.area = ANY($${params.length}::text[])`);
  }
  if (input.search !== undefined && input.search !== '') {
    const term = `%${requireText(input.search, 'search', { maxLength: 160 })}%`;
    params.push(term);
    const parameter = `$${params.length}`;
    clauses.push(`(machine.code ILIKE ${parameter} OR machine.name_ar ILIKE ${parameter}
      OR COALESCE(machine.name_en,'') ILIKE ${parameter} OR machine.area ILIKE ${parameter}
      OR EXISTS (SELECT 1 FROM machine_correction_requests correction
        WHERE correction.machine_id=machine.id AND correction.status='pending'
          AND (correction.reported_code ILIKE ${parameter} OR correction.reported_name ILIKE ${parameter})))`);
  }
  if (includeLocationStatus) {
    const status = input.locationStatus ?? 'all';
    if (!['all', 'located', 'unlocated', 'pending_correction'].includes(status)) {
      throw new HttpError(400, 'locationStatus must be all, located, unlocated, or pending_correction.');
    }
    if (status === 'located') clauses.push('machine.is_location_locked=1 AND machine.latitude IS NOT NULL AND machine.longitude IS NOT NULL');
    if (status === 'unlocated') clauses.push('(machine.is_location_locked!=1 OR machine.latitude IS NULL OR machine.longitude IS NULL)');
    if (status === 'pending_correction') clauses.push(`EXISTS (SELECT 1 FROM machine_correction_requests correction
      WHERE correction.machine_id=machine.id AND correction.status='pending')`);
  }
}

export async function getMachineMapNeon(input = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const machineClauses = ['machine.active=1', 'machine.deleted_at IS NULL'];
  const machineParams = [];
  addMapFilters(input, machineClauses, machineParams, { includeLocationStatus: true });
  const baseClauses = ['machine.active=1', 'machine.deleted_at IS NULL'];
  const baseParams = [];
  addMapFilters(input, baseClauses, baseParams);

  const machines = await executor.query(`SELECT machine.id,machine.code,machine.name_ar,machine.name_en,machine.area,
      machine.area_name,machine.latitude,machine.longitude,machine.is_location_locked,machine.geofence_radius_meters,
      (SELECT COUNT(*) FROM machine_correction_requests correction WHERE correction.machine_id=machine.id
        AND correction.status='pending') AS pending_correction_count,
      correction.reported_code AS correction_reported_code, correction.reported_name AS correction_reported_name,
      CASE WHEN correction.location_json IS NOT NULL THEN (correction.location_json::jsonb ->> 'latitude')::double precision END AS correction_latitude,
      CASE WHEN correction.location_json IS NOT NULL THEN (correction.location_json::jsonb ->> 'longitude')::double precision END AS correction_longitude,
      latest_visit.captured_at AS latest_visit_at,latest_visit.order_code AS latest_visit_order_code,
      representative.full_name AS latest_visit_representative
    FROM machines machine
    LEFT JOIN LATERAL (SELECT reported_code,reported_name,location_json FROM machine_correction_requests correction_row
      WHERE correction_row.machine_id=machine.id AND correction_row.status='pending'
      ORDER BY correction_row.created_at DESC,correction_row.id DESC LIMIT 1) correction ON TRUE
    LEFT JOIN LATERAL (SELECT captured_at,order_code,rep_user_id FROM rep_visits visit
      WHERE visit.machine_id=machine.id AND visit.status='completed'
      ORDER BY visit.captured_at DESC,visit.id DESC LIMIT 1) latest_visit ON TRUE
    LEFT JOIN users representative ON representative.id=latest_visit.rep_user_id
    WHERE ${machineClauses.join(' AND ')}
    ORDER BY machine.area, machine.name_ar, machine.id`, machineParams);
  const mappedMachines = machines.map((machine) => ({
    ...machine,
    id: Number(machine.id),
    latitude: machine.latitude === null ? null : Number(machine.latitude),
    longitude: machine.longitude === null ? null : Number(machine.longitude),
    correction_latitude: machine.correction_latitude === null ? null : Number(machine.correction_latitude),
    correction_longitude: machine.correction_longitude === null ? null : Number(machine.correction_longitude),
    is_location_locked: Number(machine.is_location_locked) === 1,
    geofence_radius_meters: Number(machine.geofence_radius_meters) || 50,
    pending_correction_count: Number(machine.pending_correction_count) || 0,
    latest_visit: machine.latest_visit_at ? {
      captured_at: machine.latest_visit_at,
      order_code: machine.latest_visit_order_code,
      representative_name: machine.latest_visit_representative,
    } : null,
  }));

  const counts = await executor.queryOne(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN machine.is_location_locked=1 AND machine.latitude IS NOT NULL AND machine.longitude IS NOT NULL THEN 1 ELSE 0 END) AS located,
      SUM(CASE WHEN machine.is_location_locked!=1 OR machine.latitude IS NULL OR machine.longitude IS NULL THEN 1 ELSE 0 END) AS unlocated,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM machine_correction_requests correction WHERE correction.machine_id=machine.id
        AND correction.status='pending') THEN 1 ELSE 0 END) AS pending_correction
    FROM machines machine WHERE ${baseClauses.join(' AND ')}`, baseParams);
  const govRows = await executor.query(`SELECT COALESCE(NULLIF(TRIM(machine.area),''),'غير محدد') AS governorate,
      COUNT(*) AS total,
      SUM(CASE WHEN machine.is_location_locked=1 AND machine.latitude IS NOT NULL AND machine.longitude IS NOT NULL THEN 1 ELSE 0 END) AS located,
      SUM(CASE WHEN machine.is_location_locked!=1 OR machine.latitude IS NULL OR machine.longitude IS NULL THEN 1 ELSE 0 END) AS unlocated
    FROM machines machine WHERE ${baseClauses.join(' AND ')}
    GROUP BY COALESCE(NULLIF(TRIM(machine.area),''),'غير محدد') ORDER BY total DESC, governorate`, baseParams);

  let publicSites = [];
  try {
    const siteClauses = [];
    const siteParams = [];
    if (input.area !== undefined && input.area !== '') {
      const areas = normalizeAreas(input.area);
      siteParams.push(areas);
      siteClauses.push(`COALESCE(site.governorate,'') = ANY($${siteParams.length}::text[])`);
    }
    if (input.search !== undefined && input.search !== '') {
      const term = `%${requireText(input.search, 'search', { maxLength: 160 })}%`;
      siteParams.push(term);
      siteClauses.push(`(site.name_ar ILIKE $${siteParams.length} OR COALESCE(site.name_en,'') ILIKE $${siteParams.length}
        OR COALESCE(site.external_id,'') ILIKE $${siteParams.length} OR COALESCE(site.address,'') ILIKE $${siteParams.length})`);
    }
    const siteRows = await executor.query(`SELECT site.* FROM cib_public_sites site
      ${siteClauses.length ? `WHERE ${siteClauses.join(' AND ')}` : ''}
      ORDER BY site.governorate,site.name_ar,site.id`, siteParams);
    const links = await executor.query(`SELECT link.site_id,link.machine_id,link.match_method,
        machine.code AS machine_code,machine.name_ar AS machine_name_ar,machine.area AS machine_area,
        machine.latitude AS machine_latitude,machine.longitude AS machine_longitude,machine.is_location_locked,
        site.latitude AS site_latitude,site.longitude AS site_longitude
      FROM cib_site_machine_links link JOIN machines machine ON machine.id=link.machine_id AND machine.deleted_at IS NULL
      JOIN cib_public_sites site ON site.id=link.site_id`);
    const linksBySite = new Map();
    for (const link of links) {
      const siteId = Number(link.site_id);
      const rows = linksBySite.get(siteId) ?? [];
      const latitude = link.machine_latitude === null ? null : Number(link.machine_latitude);
      const longitude = link.machine_longitude === null ? null : Number(link.machine_longitude);
      rows.push({ machineId: Number(link.machine_id), machineCode: link.machine_code, machineName: link.machine_name_ar,
        machineArea: link.machine_area, matchMethod: link.match_method, latitude, longitude,
        isLocationLocked: Number(link.is_location_locked) === 1,
        distanceMeters: latitude !== null && longitude !== null
          ? Math.round(haversineMeters(Number(link.site_latitude), Number(link.site_longitude), latitude, longitude)) : null });
      linksBySite.set(siteId, rows);
    }
    publicSites = siteRows.map((site) => ({ ...site, id: Number(site.id), latitude: Number(site.latitude),
      longitude: Number(site.longitude), linkedMachines: linksBySite.get(Number(site.id)) ?? [] }));
  } catch {
    publicSites = [];
  }

  const publicCountByGov = new Map();
  for (const site of publicSites) {
    const governorate = String(site.governorate || 'غير محدد').trim() || 'غير محدد';
    publicCountByGov.set(governorate, (publicCountByGov.get(governorate) ?? 0) + 1);
  }
  return {
    machines: mappedMachines,
    publicSites,
    areas: await listAreasNeon(executor),
    counts: Object.fromEntries(Object.entries(counts ?? {}).map(([key, value]) => [key, Number(value) || 0])),
    governorateCoverage: govRows.map((row) => ({ governorate: row.governorate, total: Number(row.total) || 0,
      located: Number(row.located) || 0, unlocated: Number(row.unlocated) || 0,
      publicSitesCount: publicCountByGov.get(row.governorate) ?? 0 })),
    locationStatus: input.locationStatus ?? 'all',
  };
}

export async function getMachineLatestPhotosNeon(machineIdValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const machineId = positiveId(Number(machineIdValue), 'machineId');
  if (!await executor.queryOne('SELECT id FROM machines WHERE id=$1 AND deleted_at IS NULL', [machineId])) {
    throw new HttpError(404, 'الماكينة غير موجودة.');
  }
  const card = await executor.queryOne(`SELECT card.id AS card_id,card.order_id,card.before_photos_json,card.after_photos_json,
      card.updated_at,card.created_at,order_record.order_code,order_record.status AS order_status
    FROM maintenance_cards card JOIN maintenance_orders order_record ON order_record.id=card.order_id
    WHERE card.machine_id=$1 AND card.deleted_at IS NULL AND order_record.deleted_at IS NULL
    ORDER BY CASE WHEN (card.before_photos_json!='[]' OR card.after_photos_json!='[]') THEN 0 ELSE 1 END,
      COALESCE(card.updated_at,card.created_at) DESC,card.id DESC LIMIT 1`, [machineId]);
  if (!card) return { machineId, hasPhotos: false, beforeThumbnailUrls: [], afterThumbnailUrls: [], beforePhotoUrls: [], afterPhotoUrls: [] };
  const beforePhotos = photoPaths(card.before_photos_json);
  const afterPhotos = photoPaths(card.after_photos_json);
  const photoUrl = (phase, path, thumbnail = false) => `/api/maintenance/orders/${card.order_id}/cards/${card.card_id}/photos/${phase}/${encodeURIComponent(path.split('/').at(-1))}${thumbnail ? '/thumbnail' : ''}`;
  return {
    machineId, cardId: Number(card.card_id), orderId: Number(card.order_id), orderCode: card.order_code,
    orderStatus: card.order_status, capturedAt: card.updated_at || card.created_at,
    hasPhotos: beforePhotos.length > 0 || afterPhotos.length > 0,
    beforeThumbnailUrls: beforePhotos.map((path) => photoUrl('before', path, true)),
    afterThumbnailUrls: afterPhotos.map((path) => photoUrl('after', path, true)),
    beforePhotoUrls: beforePhotos.map((path) => photoUrl('before', path)),
    afterPhotoUrls: afterPhotos.map((path) => photoUrl('after', path)),
  };
}
