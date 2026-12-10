import { recordAuditAsync } from '../audit.js';
import { HttpError } from '../http.js';
import { calculateCutPlanning, ALGORITHM_VERSION } from './cut-planning.service.js';
import { calculateWorkshopCostComparison } from './cost-comparison.service.js';
import {
  collectSourceEntries, compareCutPlanExpectations, cutExpectations, cutPlanMaterialSql, cutPlanOffcutSql,
  fingerprint, hydrateCutPlanInputs, pickCutInputs,
} from './quotations.service.js';

function offcutId(source) {
  return Number(source.sourceId ?? source.id ?? /^OFFCUT-(\d+)$/.exec(String(source.barcode ?? ''))?.[1]);
}

function isOffcut(source) {
  return source.kind === 'remnant' || source.sourceType === 'remnant';
}

export async function readCutPlanInputsNeon(input, clientId, executor) {
  const cutPlan = pickCutInputs(input);
  if (!cutPlan.comparison) return cutPlan;
  const sources = collectSourceEntries(cutPlan.stockSnapshot);
  const ids = [...new Set(sources.filter(isOffcut).map(offcutId).filter((id) => Number.isSafeInteger(id) && id > 0))];
  const [materials, offcuts] = await Promise.all([
    executor.query(cutPlanMaterialSql),
    ids.length ? executor.query(cutPlanOffcutSql.replace('offcut.id = ?', 'offcut.id = ANY($1::bigint[])'), [ids]) : [],
  ]);
  for (const material of materials) {
    material.cost_cents = Number(material.cost_cents);
    if (material.thickness_microns != null) material.thickness_microns = Number(material.thickness_microns);
  }
  const byId = new Map(offcuts.map((row) => [Number(row.id), {
    ...row, unit_cost_cents: Number(row.unit_cost_cents), is_scrap: Number(row.is_scrap),
    is_customer_owned: Number(row.is_customer_owned),
    thickness_microns: row.thickness_microns == null ? null : Number(row.thickness_microns),
    offcut_thickness_microns: row.offcut_thickness_microns == null ? null : Number(row.offcut_thickness_microns),
  }]));
  return hydrateCutPlanInputs(cutPlan, materials, (id) => byId.get(id), clientId);
}

export async function saveCutSnapshotNeon({ quotationId, kind, inputs, clientId, actorId, overrideReason, previousInputs }, tx) {
  const frozenInputs = await readCutPlanInputsNeon(inputs, clientId, tx);
  const expectations = cutExpectations(frozenInputs);
  const codes = [...new Set([...Object.keys(expectations.prices), ...Object.keys(expectations.availability)])];
  const rows = codes.length ? await tx.query(`SELECT code, COALESCE(weighted_average_cost_cents,unit_cost_cents,0) AS cost_cents,
    stock, reserved_stock FROM materials WHERE code = ANY($1::text[]) AND active = 1 AND deleted_at IS NULL`, [codes]) : [];
  const live = Object.fromEntries(rows.map((row) => [row.code, {
    priceCents: Number(row.cost_cents), availableQuantity: Number(row.stock) - Number(row.reserved_stock),
  }]));
  const comparison = compareCutPlanExpectations(expectations, live);
  if (previousInputs) {
    const previousOffcuts = new Map(collectSourceEntries(previousInputs.stockSnapshot).filter(isOffcut)
      .map((source) => [offcutId(source), source]));
    for (const source of collectSourceEntries(frozenInputs.stockSnapshot).filter(isOffcut)) {
      const old = previousOffcuts.get(offcutId(source));
      if (old && Number(source.availableQuantity) < Number(old.availableQuantity)) {
        comparison.details.changedAvailability.push({
          code: source.tagCode ?? String(offcutId(source)),
          expectedQuantity: Number(old.availableQuantity), actualQuantity: Number(source.availableQuantity),
        });
        comparison.stale = true;
      }
    }
  }
  if (comparison.stale && !overrideReason) {
    throw new HttpError(409, 'The displayed cut estimate no longer matches the live price or availability; refresh the preview.', {
      apiCode: 'QUOTATION_ESTIMATE_STALE', details: comparison.details,
    });
  }
  const plan = frozenInputs.comparison
    ? { ...calculateWorkshopCostComparison(frozenInputs), inputFingerprint: fingerprint(frozenInputs) }
    : calculateCutPlanning(frozenInputs);
  const payload = { savedAt: new Date().toISOString(), algorithmVersion: plan.algorithmVersion ?? ALGORITHM_VERSION,
    inputFingerprint: plan.inputFingerprint, inputs: frozenInputs, expectations, plan };
  const { version } = await tx.queryOne(`SELECT COALESCE(MAX(version_number),0)::int + 1 AS version
    FROM quotation_cut_snapshots WHERE quotation_id = $1`, [quotationId]);
  const priceFingerprint = fingerprint(expectations.prices);
  const stockFingerprint = fingerprint(expectations.availability);
  await tx.execute(`INSERT INTO quotation_cut_snapshots
    (quotation_id,version_number,kind,algorithm_version,input_fingerprint,price_fingerprint,stock_fingerprint,stale,
      stale_details_json,override_reason,payload_json,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
  [quotationId, version, kind, payload.algorithmVersion, payload.inputFingerprint, priceFingerprint, stockFingerprint,
    comparison.stale ? 1 : 0, comparison.stale ? JSON.stringify(comparison.details) : null, overrideReason, JSON.stringify(payload), actorId]);
  if (comparison.stale) {
    await recordAuditAsync({ tx, actorId, action: 'override_stale_quotation_estimate', entityType: 'product_quotation',
      entityId: quotationId, oldValues: { price_fingerprint: priceFingerprint, stock_fingerprint: stockFingerprint },
      newValues: { reason: overrideReason, details: comparison.details } });
  }
  return version;
}
