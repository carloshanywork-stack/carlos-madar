import { DomainError } from '../core/api-errors.mjs';
import { proposeRectangularCutPlan, renderRectangularCutPreviewSvg } from './rectangular-cut-planner.mjs';

const ADMIN_APPS = new Set(['web', 'windows', 'admin-android']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function proposeWorkshopCutPlan(db, principal, input) {
  if (!principal || principal.role !== 'admin' || !ADMIN_APPS.has(principal.appCode)
      || (principal.appCode === 'admin-android' && principal.online !== true)
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('workshop.production')
      || !UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw new DomainError('FORBIDDEN', 403, 'اقتراح رص الألواح متاح لأدمن الورشة المعتمد فقط.');
  }
  if (!db || typeof db.transaction !== 'function') throw new TypeError('cut plan service requires an injected database adapter');
  const parts = Array.isArray(input?.parts) ? input.parts : [];
  const sheets = Array.isArray(input?.sheets) ? input.sheets : [];
  const offcuts = Array.isArray(input?.offcuts) ? input.offcuts : [];
  const materialIds = [...new Set(parts.map((part) => part?.materialId).filter((id) => UUID_RE.test(id ?? ''))
    .concat(sheets.map((source) => source?.materialId).filter((id) => UUID_RE.test(id ?? '')))
    .concat(offcuts.map((source) => source?.materialId).filter((id) => UUID_RE.test(id ?? ''))))];
  const offcutIds = [...new Set(offcuts.map((source) => source?.id).filter((id) => UUID_RE.test(id ?? '')))];
  await db.transaction(async (tx) => {
    if (materialIds.length) {
      const materials = await tx.query("SELECT id FROM materials WHERE id=ANY($1::uuid[]) AND status='active'", [materialIds]);
      const active = new Set(materials.rows.map((row) => row.id));
      if (materialIds.some((id) => !active.has(id))) throw new DomainError('CUT_PLAN_MATERIAL_UNAVAILABLE', 409, 'فيه خامة مش موجودة أو غير نشطة في كتالوج V3.');
    }
    if (offcutIds.length) {
      const result = await tx.query(`
        SELECT id, material_id, width::text AS width_mm, length::text AS length_mm,
          thickness_mm::text AS thickness_mm, shape->>'geometry' AS geometry, status, quality
        FROM offcuts WHERE id=ANY($1::uuid[]) AND status='available' AND quality='usable' FOR SHARE
      `, [offcutIds]);
      const available = new Map(result.rows.map((row) => [row.id, row]));
      for (const requestOffcut of offcuts) {
        const actual = available.get(requestOffcut.id);
        if (!actual || actual.geometry !== 'rectangle' || actual.material_id !== requestOffcut.materialId
            || Number(actual.width_mm) !== requestOffcut.widthMm || Number(actual.length_mm) !== requestOffcut.lengthMm
            || (actual.thickness_mm === null ? null : Number(actual.thickness_mm)) !== (requestOffcut.thicknessMm ?? null)) {
          throw new DomainError('CUT_PLAN_OFFCUT_STALE', 409, 'الباقي بقى غير متاح أو مقاسه اتغير؛ حدّث القائمة وأعد الاقتراح.');
        }
      }
    }
  });
  const plan = proposeRectangularCutPlan(input);
  return Object.freeze({
    ...plan,
    previewOnly: true,
    offcutAvailabilityChecked: true,
    sheetStockVerified: false,
    previewMayBeStale: plan.sheets.some((sheet) => sheet.sourceType === 'offcut'),
    previews: Object.freeze(plan.sheets.map((_, index) => renderRectangularCutPreviewSvg(plan, index)))
  });
}
