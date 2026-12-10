import { pgExecutor, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, positiveId, requireText } from '../http.js';
import { parseCibImportRows } from './service.js';

function haversineMeters(lat1, lon1, lat2, lon2) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const dLat = radians(lat2 - lat1);
  const dLon = radians(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function sourceName(value) {
  return requireText(value, 'source', { maxLength: 80 });
}

export async function previewCibSitesImportNeon(fileBuffer, { source = 'cib_official' } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const parsed = parseCibImportRows(fileBuffer);
  const machines = (await executor.query(`SELECT id,code,name_ar,name_en,area,latitude,longitude,is_location_locked
    FROM machines WHERE active=1 AND deleted_at IS NULL`)).map((machine) => ({
    ...machine, id: Number(machine.id), latitude: machine.latitude === null ? null : Number(machine.latitude),
    longitude: machine.longitude === null ? null : Number(machine.longitude),
  }));
  const byCode = new Map(machines.map((machine) => [String(machine.code).trim().toLowerCase(), machine]));
  const preview = parsed.map((row) => {
    if (!row.valid) return { ...row, matchStatus: 'invalid', autoLinkedMachine: null, suggestedMatches: [] };
    const codeKey = (row.machineCode || row.externalId || '').trim().toLowerCase();
    const confirmed = codeKey ? byCode.get(codeKey) : null;
    if (confirmed) {
      const distanceMeters = confirmed.latitude !== null && confirmed.longitude !== null
        ? Math.round(haversineMeters(row.latitude, row.longitude, confirmed.latitude, confirmed.longitude)) : null;
      return { ...row, matchStatus: 'confirmed_id', autoLinkedMachine: {
        id: confirmed.id, code: confirmed.code, name_ar: confirmed.name_ar,
        isLocationLocked: Number(confirmed.is_location_locked) === 1, distanceMeters,
      }, suggestedMatches: [] };
    }
    const rowNorm = row.nameAr.normalize('NFKC').toLowerCase();
    const suggestedMatches = machines.filter((machine) => machine.latitude !== null && machine.longitude !== null)
      .map((machine) => {
        const distanceMeters = Math.round(haversineMeters(row.latitude, row.longitude, machine.latitude, machine.longitude));
        const machineNorm = String(machine.name_ar ?? '').normalize('NFKC').toLowerCase();
        const nameMatch = machineNorm.includes(rowNorm.slice(0, 6)) || rowNorm.includes(machineNorm.slice(0, 6));
        return { id: machine.id, code: machine.code, name_ar: machine.name_ar, distanceMeters, nameMatch };
      }).filter((machine) => machine.distanceMeters <= 500 || (machine.nameMatch && machine.distanceMeters <= 2000))
      .sort((left, right) => left.distanceMeters - right.distanceMeters).slice(0, 3);
    return { ...row, matchStatus: suggestedMatches.length ? 'suggested' : 'unmatched', autoLinkedMachine: null, suggestedMatches };
  });
  return { source, totalRows: preview.length, validRows: preview.filter((row) => row.valid).length,
    invalidRows: preview.filter((row) => !row.valid).length,
    confirmedCount: preview.filter((row) => row.matchStatus === 'confirmed_id').length,
    suggestedCount: preview.filter((row) => row.matchStatus === 'suggested').length, preview };
}

export async function commitCibSitesImportNeon(rows, { source = 'cib_official', actorId = null } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (!Array.isArray(rows) || !rows.length) throw new HttpError(400, 'لا توجد صفوف صالحة للاستيراد.');
  const safeSource = sourceName(source);
  return withTransaction(executor, async (tx) => {
    const machines = await tx.query('SELECT id,code FROM machines WHERE active=1 AND deleted_at IS NULL');
    const byCode = new Map(machines.map((machine) => [String(machine.code).trim().toLowerCase(), Number(machine.id)]));
    let importedCount = 0;
    let linkedCount = 0;
    for (const row of rows) {
      if (!row || !row.nameAr || !Number.isFinite(Number(row.latitude)) || !Number.isFinite(Number(row.longitude))) continue;
      const latitude = Number(row.latitude);
      const longitude = Number(row.longitude);
      if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) continue;
      const nameAr = requireText(String(row.nameAr).trim(), 'nameAr', { maxLength: 240 });
      const externalId = row.externalId ? String(row.externalId).trim() : null;
      const siteType = row.siteType === 'branch' ? 'branch' : 'atm';
      const verifiedAt = row.verifiedAt ? String(row.verifiedAt).trim() : new Date().toISOString().slice(0, 10);
      let existing = externalId
        ? await tx.queryOne('SELECT id FROM cib_public_sites WHERE source=$1 AND external_id=$2 FOR UPDATE', [safeSource, externalId])
        : null;
      if (!existing) existing = await tx.queryOne(`SELECT id FROM cib_public_sites
        WHERE name_ar=$1 AND latitude=$2 AND longitude=$3 FOR UPDATE`, [nameAr, latitude, longitude]);
      let site;
      if (existing) {
        site = await tx.queryOne(`UPDATE cib_public_sites SET external_id=COALESCE($1,external_id),site_type=$2,
          name_ar=$3,name_en=$4,governorate=$5,address=$6,latitude=$7,longitude=$8,verified_at=$9,updated_at=CURRENT_TIMESTAMP
          WHERE id=$10 RETURNING id`, [externalId, siteType, nameAr, row.nameEn ?? null, row.governorate ?? null,
          row.address ?? null, latitude, longitude, verifiedAt, existing.id]);
      } else {
        site = await tx.queryOne(`INSERT INTO cib_public_sites
          (external_id,source,site_type,name_ar,name_en,governorate,address,latitude,longitude,verified_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
          ON CONFLICT (name_ar,latitude,longitude) DO UPDATE SET
            external_id=COALESCE(EXCLUDED.external_id,cib_public_sites.external_id),
            source=EXCLUDED.source,site_type=EXCLUDED.site_type,name_en=EXCLUDED.name_en,
            governorate=EXCLUDED.governorate,address=EXCLUDED.address,verified_at=EXCLUDED.verified_at,
            updated_at=CURRENT_TIMESTAMP
          RETURNING id`, [externalId, safeSource, siteType, nameAr, row.nameEn ?? null, row.governorate ?? null,
          row.address ?? null, latitude, longitude, verifiedAt]);
      }
      const siteId = Number(site.id);
      importedCount += 1;
      const codeKey = String(row.machineCode || externalId || '').trim().toLowerCase();
      const machineId = codeKey ? byCode.get(codeKey) : null;
      if (machineId) {
        await tx.execute(`INSERT INTO cib_site_machine_links(site_id,machine_id,match_method,created_by)
          VALUES($1,$2,'external_id',$3) ON CONFLICT(site_id,machine_id) DO NOTHING`, [siteId, machineId, actorId]);
        linkedCount += 1;
      }
    }
    await recordAuditAsync({ tx, actorId, action: 'import_cib_public_sites', entityType: 'cib_public_site',
      entityId: safeSource, newValues: { source: safeSource, imported_count: importedCount, linked_count: linkedCount } });
    return { ok: true, importedCount, linkedCount };
  });
}

export async function linkCibSiteToMachineNeon(siteIdValue, machineIdValue, matchMethod = 'manual', actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const siteId = positiveId(Number(siteIdValue), 'siteId');
  const machineId = positiveId(Number(machineIdValue), 'machineId');
  if (!['external_id', 'suggested_accepted', 'manual'].includes(matchMethod)) throw new HttpError(400, 'Invalid matchMethod.');
  return withTransaction(executor, async (tx) => {
    if (!await tx.queryOne('SELECT id FROM cib_public_sites WHERE id=$1', [siteId])) throw new HttpError(404, 'موقع CIB العام غير موجود.');
    if (!await tx.queryOne('SELECT id FROM machines WHERE id=$1 AND deleted_at IS NULL', [machineId])) throw new HttpError(404, 'الماكينة غير موجودة.');
    await tx.execute(`INSERT INTO cib_site_machine_links(site_id,machine_id,match_method,created_by)
      VALUES($1,$2,$3,$4) ON CONFLICT(site_id,machine_id) DO UPDATE SET match_method=EXCLUDED.match_method`,
    [siteId, machineId, matchMethod, actorId]);
    await recordAuditAsync({ tx, actorId, action: 'link_cib_site_machine', entityType: 'cib_site_machine_link',
      entityId: `${siteId}:${machineId}`, newValues: { site_id: siteId, machine_id: machineId, match_method: matchMethod } });
    return { ok: true, siteId, machineId, matchMethod };
  });
}
