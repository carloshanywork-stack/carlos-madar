import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import { calculateWorkshopPrice } from './pricing-calculator.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ADMIN_APPS = new Set(['web', 'windows', 'admin-android']);
const SAFE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function forbidden() {
  return new DomainError('FORBIDDEN', 403, 'حفظ نسخ التسعير متاح للأدمن المعتمد فقط.');
}

function requireAdmin(principal) {
  if (!principal || principal.role !== 'admin' || !ADMIN_APPS.has(principal.appCode)
      || (principal.appCode === 'admin-android' && principal.online !== true)
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('finance.manage')
      || !UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) throw forbidden();
}

function invalid(field, message = 'بيانات نسخة التسعير مش صالحة.') {
  return new DomainError('QUOTE_PRICING_INPUT_INVALID', 400, message, { fieldNames: [field] });
}

function requireAdapter(db) {
  if (!db || typeof db.query !== 'function' || typeof db.transaction !== 'function') throw new TypeError('quote pricing requires an injected database adapter');
}

function validComponentDetail(detail) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)
      || Object.keys(detail).some((key) => !['dimensions', 'partCount'].includes(key))) return false;
  if (detail.dimensions !== undefined) {
    if (!detail.dimensions || typeof detail.dimensions !== 'object' || Array.isArray(detail.dimensions)
        || Object.keys(detail.dimensions).length > 20 || Object.keys(detail.dimensions).some((key) => !SAFE_KEY_RE.test(key))) return false;
    if (Object.values(detail.dimensions).some((value) => !((typeof value === 'string' && value.length <= 120)
        || (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean'))) return false;
  }
  return detail.partCount === undefined || (Number.isSafeInteger(detail.partCount) && detail.partCount >= 1 && detail.partCount <= 1_000_000);
}

function parseRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw invalid('request');
  const allowed = new Set(['operationId', 'quotationId', 'displayNumber', 'clientId', 'description', 'pricingInput', 'componentDetails', 'referenceDecision', 'selectedMaterialIds', 'revisionReason']);
  if (Object.keys(request).some((key) => !allowed.has(key))) throw invalid('request', 'فيه بيانات غير معروفة في طلب حفظ نسخة التسعير.');
  if (!UUID_RE.test(request.operationId ?? '')) throw invalid('operationId');
  if (request.quotationId !== undefined && !UUID_RE.test(request.quotationId)) throw invalid('quotationId');
  if (request.clientId !== undefined && request.clientId !== null && !UUID_RE.test(request.clientId)) throw invalid('clientId');
  if (request.quotationId === undefined) {
    if (typeof request.displayNumber !== 'string' || !request.displayNumber.trim() || request.displayNumber.length > 64) throw invalid('displayNumber');
    if (/[\u0000-\u001f\u007f]/.test(request.displayNumber)) throw invalid('displayNumber');
    if (request.referenceDecision !== undefined || request.selectedMaterialIds !== undefined || request.revisionReason !== undefined) throw invalid('referenceDecision');
  } else if (request.displayNumber !== undefined || request.clientId !== undefined) {
    throw invalid('quotationId', 'بيانات العميل ورقم العرض تتحدد عند إنشاء العرض فقط.');
  }
  if (typeof request.description !== 'string' || !request.description.trim() || request.description.length > 500) throw invalid('description');
  if (!request.pricingInput || typeof request.pricingInput !== 'object' || Array.isArray(request.pricingInput)) throw invalid('pricingInput');
  if (request.componentDetails !== undefined && (!Array.isArray(request.componentDetails) || request.componentDetails.length !== request.pricingInput.materials?.length)) throw invalid('componentDetails');
  if (request.componentDetails?.some((detail) => !validComponentDetail(detail))) throw invalid('componentDetails');
  if (request.quotationId !== undefined && !['keep_current', 'use_latest_all', 'use_latest_selected', 'manual'].includes(request.referenceDecision)) throw invalid('referenceDecision', 'لما تغيّر عرضًا قديمًا لازم تحدد الاحتفاظ أو نطاق تحديث السعر المرجعي.');
  if (request.referenceDecision === 'use_latest_selected' && (!Array.isArray(request.selectedMaterialIds) || request.selectedMaterialIds.length === 0
      || request.selectedMaterialIds.length > 100 || request.selectedMaterialIds.some((id) => !UUID_RE.test(id))
      || new Set(request.selectedMaterialIds).size !== request.selectedMaterialIds.length)) throw invalid('selectedMaterialIds');
  if (request.referenceDecision !== undefined && request.referenceDecision !== 'use_latest_selected' && request.selectedMaterialIds !== undefined) throw invalid('selectedMaterialIds');
  if (request.quotationId !== undefined && request.referenceDecision !== 'keep_current'
      && (typeof request.revisionReason !== 'string' || !request.revisionReason.trim() || request.revisionReason.length > 500)) throw invalid('revisionReason');
  if (request.revisionReason !== undefined && (typeof request.revisionReason !== 'string' || request.revisionReason.length > 500)) throw invalid('revisionReason');
  return request;
}

function hashRequest(request) {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

async function latestQuoteVersion(tx, quotationId) {
  const result = await tx.query(`
    SELECT q.id AS quotation_id, q.display_number, q.status AS quotation_status,
      qv.id AS version_id, qv.version, qv.status AS version_status,
      cs.id AS snapshot_id, cs.input_snapshot, cs.total_cost_piasters::text AS total_cost_piasters
    FROM quotations q
    JOIN quote_versions qv ON qv.quotation_id=q.id
    LEFT JOIN cost_snapshots cs ON cs.id=qv.selected_cost_snapshot_id
    WHERE q.id=$1 ORDER BY qv.version DESC LIMIT 1
  `, [quotationId]);
  return result.rows[0] ?? null;
}

async function latestReferencePrices(tx, materialIds) {
  if (materialIds.length === 0) return new Map();
  const result = await tx.query(`
    SELECT DISTINCT ON (material_id) material_id, price_piasters::text AS price_piasters, unit
    FROM material_prices
    WHERE material_id=ANY($1::uuid[]) AND price_kind='reference' AND effective_to IS NULL
    ORDER BY material_id, effective_from DESC, id DESC
  `, [materialIds]);
  return new Map(result.rows.map((row) => [row.material_id, row]));
}

async function applyReferenceDecision(tx, request) {
  const input = structuredClone(request.pricingInput);
  const materials = input.materials;
  if (!Array.isArray(materials) || materials.some((line) => !UUID_RE.test(line?.materialId ?? ''))) {
    throw invalid('pricingInput.materials', 'حفظ العرض محتاج خامات معرّفة في كتالوج V3.');
  }
  const componentDetails = request.componentDetails ?? materials.map(() => ({}));
  const materialIds = [...new Set(materials.map((line) => line.materialId))];
  if (request.referenceDecision === 'use_latest_selected' && request.selectedMaterialIds.some((id) => !materialIds.includes(id))) throw invalid('selectedMaterialIds');
  const references = request.referenceDecision === 'use_latest_all' || request.referenceDecision === 'use_latest_selected'
    ? await latestReferencePrices(tx, materialIds) : new Map();
  const selected = request.referenceDecision === 'use_latest_all'
    ? new Set(materialIds)
    : new Set(request.referenceDecision === 'use_latest_selected' ? request.selectedMaterialIds : []);
  const changed = [];
  for (const [index, material] of materials.entries()) {
    const detail = componentDetails[index] ?? {};
    if (!selected.has(material.materialId)) continue;
    const current = references.get(material.materialId);
    if (!current) throw new DomainError('QUOTE_REFERENCE_PRICE_MISSING', 409, 'مفيش سعر مرجعي فعال لخامة مطلوبة؛ سجّل مرجعًا يدويًا أو احتفظ بالقيمة القديمة.');
    const oldPrice = String(material.referenceUnitPricePiasters);
    if (current.unit !== undefined && !UUID_RE.test(material.materialId)) throw invalid(`pricingInput.materials.${index}.materialId`);
    material.referenceUnitPricePiasters = current.price_piasters;
    changed.push({ materialId: material.materialId, oldPricePiasters: oldPrice, newPricePiasters: current.price_piasters });
    detail.referencePriceSource = 'latest-approved-reference';
  }
  return { pricingInput: input, componentDetails, referenceChanges: changed, sourceReferencePrices: Object.fromEntries(references) };
}

function resultFromStored(row) {
  const after = row.after_data && typeof row.after_data === 'object' ? row.after_data : JSON.parse(row.after_data ?? '{}');
  if (!after?.result || typeof after.result !== 'object') throw new DomainError('QUOTE_PRICING_RECEIPT_INVALID', 503, 'سجل تكرار نسخة التسعير غير مكتمل.');
  return Object.freeze({ ...after.result, duplicate: true });
}

export async function previewQuoteReferenceChanges(db, principal, quotationId) {
  requireAdmin(principal);
  requireAdapter(db);
  if (!UUID_RE.test(quotationId ?? '')) throw invalid('quotationId');
  const latest = await latestQuoteVersion(db, quotationId);
  if (!latest?.snapshot_id || !latest.input_snapshot?.pricingInput) throw new DomainError('QUOTE_PRICING_SNAPSHOT_MISSING', 404, 'مفيش نسخة تكلفة محفوظة للعرض ده.');
  const previous = latest.input_snapshot.pricingInput;
  const refs = await latestReferencePrices(db, previous.materials.map((line) => line.materialId).filter((id) => UUID_RE.test(id ?? '')));
  const changed = previous.materials.flatMap((line) => {
    const current = refs.get(line.materialId);
    if (!current || current.price_piasters === String(line.referenceUnitPricePiasters)) return [];
    return [{ materialId: line.materialId, oldPricePiasters: String(line.referenceUnitPricePiasters), latestPricePiasters: current.price_piasters, unit: current.unit }];
  });
  const repricedInput = structuredClone(previous);
  for (const line of repricedInput.materials) {
    const current = refs.get(line.materialId);
    if (current) line.referenceUnitPricePiasters = current.price_piasters;
  }
  const latestCalculation = calculateWorkshopPrice(repricedInput);
  const oldCalculation = latest.input_snapshot.calculation;
  return Object.freeze({
    quotationId: latest.quotation_id,
    displayNumber: latest.display_number,
    latestVersion: latest.version,
    currentSnapshotId: latest.snapshot_id,
    currentPricingCostPiasters: String(oldCalculation?.pricingCostPiasters ?? latest.total_cost_piasters),
    latestReferencePricingCostPiasters: latestCalculation.pricingCostPiasters,
    impactPiasters: (BigInt(latestCalculation.pricingCostPiasters) - BigInt(oldCalculation?.pricingCostPiasters ?? latest.total_cost_piasters)).toString(),
    changedMaterials: Object.freeze(changed),
    decisions: Object.freeze(['keep_current', 'use_latest_all', 'use_latest_selected', 'manual'])
  });
}

export async function saveWorkshopQuotePricing(db, principal, rawRequest) {
  requireAdmin(principal);
  requireAdapter(db);
  const request = parseRequest(rawRequest);
  const requestHash = hashRequest(request);
  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [request.operationId]);
    const prior = await tx.query(`
      SELECT after_data FROM audit_log WHERE operation_id=$1 AND action='pricing.quote-version.save' LIMIT 1
    `, [request.operationId]);
    if (prior.rows.length) {
      const data = prior.rows[0].after_data && typeof prior.rows[0].after_data === 'object' ? prior.rows[0].after_data : JSON.parse(prior.rows[0].after_data ?? '{}');
      if (data.requestHash !== requestHash) throw new DomainError('QUOTE_PRICING_OPERATION_REUSED', 409, 'معرّف حفظ نسخة التسعير مستخدم بطلب مختلف.');
      return resultFromStored(prior.rows[0]);
    }

    let quote;
    let versionNumber = 1;
    let applied = { pricingInput: request.pricingInput, componentDetails: request.componentDetails ?? request.pricingInput.materials?.map(() => ({})), referenceChanges: [], sourceReferencePrices: {} };
    if (request.quotationId) {
      quote = await tx.query('SELECT id, display_number, status, version FROM quotations WHERE id=$1 FOR UPDATE', [request.quotationId]);
      if (!quote.rows.length) throw new DomainError('QUOTATION_NOT_FOUND', 404, 'العرض المطلوب مش موجود.');
      quote = quote.rows[0];
      if (['cancelled', 'rejected', 'expired'].includes(quote.status)) throw new DomainError('QUOTATION_NOT_REOPENABLE', 409, 'العرض الملغي أو المرفوض أو المنتهي لا يقبل نسخة جديدة.');
      const latest = await latestQuoteVersion(tx, quote.id);
      if (!latest) throw new DomainError('QUOTE_VERSION_MISSING', 409, 'العرض ما عندوش نسخة تسعير محفوظة.');
      versionNumber = Number(quote.version) + 1;
      if (request.referenceDecision === 'keep_current') {
        if (!latest.snapshot_id || !latest.input_snapshot?.calculation) throw new DomainError('QUOTE_PRICING_SNAPSHOT_MISSING', 409, 'النسخة الحالية ما فيهاش snapshot تسعير مكتمل.');
        const result = Object.freeze({ quotationId: quote.id, displayNumber: quote.display_number, version: Number(latest.version), versionId: latest.version_id, costSnapshotId: latest.snapshot_id, status: latest.version_status, calculation: latest.input_snapshot.calculation, keptCurrent: true, duplicate: false });
        await tx.query(`
          INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
          VALUES ($1,$2,$3,$4,'pricing.quote-version.save','quotation', $5,NOW(),$6::jsonb)
        `, [randomUUID(), principal.userId, principal.deviceId, request.operationId, quote.id, JSON.stringify({ requestHash, result })]);
        return result;
      }
      applied = await applyReferenceDecision(tx, request);
      if (request.componentDetails === undefined) {
        const priorMaterials = latest.input_snapshot?.pricingInput?.materials ?? [];
        const nextMaterials = applied.pricingInput.materials ?? [];
        if (priorMaterials.length === nextMaterials.length
            && priorMaterials.every((line, index) => line.materialId === nextMaterials[index].materialId)) {
          applied.componentDetails = latest.input_snapshot?.componentDetails ?? applied.componentDetails;
        }
      }
    } else {
      const clientId = request.clientId ?? null;
      if (clientId) {
        const client = await tx.query("SELECT id FROM clients WHERE id=$1 AND status='active' AND deleted_at IS NULL", [clientId]);
        if (!client.rows.length) throw new DomainError('QUOTE_CLIENT_UNAVAILABLE', 409, 'العميل غير موجود أو غير نشط.');
      }
      if (!Array.isArray(request.pricingInput.materials) || request.pricingInput.materials.some((line) => !UUID_RE.test(line?.materialId ?? ''))) {
        throw invalid('pricingInput.materials', 'حفظ العرض محتاج خامات معرّفة في كتالوج V3.');
      }
    }

    const calculation = calculateWorkshopPrice(applied.pricingInput);
    const materialIds = applied.pricingInput.materials.map((line) => line.materialId);
    const catalog = await tx.query('SELECT id, unit, status FROM materials WHERE id=ANY($1::uuid[])', [materialIds]);
    const catalogById = new Map(catalog.rows.map((row) => [row.id, row]));
    if (materialIds.some((id) => !catalogById.has(id) || catalogById.get(id).status !== 'active')) throw new DomainError('QUOTE_MATERIAL_UNAVAILABLE', 409, 'فيه خامة غير نشطة أو مش موجودة في كتالوج V3.');
    for (const change of applied.referenceChanges) {
      const source = applied.sourceReferencePrices[change.materialId];
      if (!source) throw new DomainError('QUOTE_REFERENCE_PRICE_MISSING', 409, 'تعذر إثبات مصدر السعر المرجعي الجديد.');
      if (source.unit !== catalogById.get(change.materialId).unit) throw new DomainError('QUOTE_REFERENCE_UNIT_MISMATCH', 409, 'وحدة السعر المرجعي مختلفة عن وحدة الخامة المسجلة.');
    }

    if (!request.quotationId) {
      const quotationId = randomUUID();
      try {
        await tx.query(`
          INSERT INTO quotations (id, client_id, display_number, status, created_by, created_at, version)
          VALUES ($1,$2,$3,'draft',$4,NOW(),1)
        `, [quotationId, request.clientId ?? null, request.displayNumber.trim(), principal.userId]);
      } catch (error) {
        if (error?.code === '23505') throw new DomainError('QUOTATION_NUMBER_EXISTS', 409, 'رقم العرض مستخدم بالفعل.');
        throw error;
      }
      quote = { id: quotationId, display_number: request.displayNumber.trim(), status: 'draft', version: 1 };
    } else {
      const latest = await latestQuoteVersion(tx, quote.id);
      if (latest && ['draft', 'presented'].includes(latest.version_status)) {
        await tx.query("UPDATE quote_versions SET status='superseded' WHERE id=$1", [latest.version_id]);
      }
      await tx.query("UPDATE quotations SET status='draft', version=$2 WHERE id=$1", [quote.id, versionNumber]);
    }

    const versionId = randomUUID();
    await tx.query(`
      INSERT INTO quote_versions (id, quotation_id, version, status, chosen_multiplier, chosen_margin_piasters, created_at, created_by)
      VALUES ($1,$2,$3,'draft',$4,$5,NOW(),$6)
    `, [versionId, quote.id, versionNumber, calculation.multiplier, BigInt(calculation.finalPricePiasters) >= BigInt(calculation.proposedPricePiasters)
      ? (BigInt(calculation.finalPricePiasters) - BigInt(calculation.proposedPricePiasters)).toString() : null, principal.userId]);
    const itemId = randomUUID();
    await tx.query(`
      INSERT INTO quote_items (id, quote_version_id, description, quantity, selling_price_piasters, display_position)
      VALUES ($1,$2,$3,1,$4,0)
    `, [itemId, versionId, request.description.trim(), calculation.finalPricePiasters]);
    for (const [index, material] of applied.pricingInput.materials.entries()) {
      const detail = applied.componentDetails[index] ?? {};
      const dimensions = { ...(detail.dimensions ?? {}) };
      if (detail.partCount !== undefined) dimensions.partCount = detail.partCount;
      await tx.query(`
        INSERT INTO item_components (id, quote_item_id, material_id, dimensions, quantity, unit, display_position)
        VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7)
      `, [randomUUID(), itemId, material.materialId, JSON.stringify(dimensions), material.quantity, catalogById.get(material.materialId).unit, index]);
    }
    if (calculation.packagingEstimate) {
      for (const roll of calculation.packagingEstimate.rolls) {
        await tx.query(`
          INSERT INTO packaging_lines (id, quote_version_id, description, quantity, unit_cost_piasters, manual_override, override_reason, display_position)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        `, [randomUUID(), versionId,
          `${roll.kind === 'bubble' ? 'فقاعات' : 'استرتش'} · ${roll.requiredLengthMeters} م${roll.manualOverride ? ' · تعديل يدوي' : ` · ${roll.pricePerMeterPiasters} قرش/م`}`,
          '1', roll.finalCostPiasters, roll.manualOverride, roll.manualOverrideReason, calculation.packagingEstimate.rolls.indexOf(roll)]);
      }
    }
    const snapshotId = randomUUID();
    const snapshot = {
      pricingInput: applied.pricingInput,
      calculation,
      referenceDecision: request.referenceDecision ?? 'initial',
      revisionReason: request.revisionReason ?? null,
      referenceChanges: applied.referenceChanges,
      sourceReferencePrices: applied.sourceReferencePrices,
      componentDetails: applied.componentDetails,
      savedItem: { description: request.description.trim(), quantity: '1', materialIds }
    };
    await tx.query(`
      INSERT INTO cost_snapshots (id, quote_version_id, formula_version, input_snapshot, total_cost_piasters, calculated_at, calculated_by)
      VALUES ($1,$2,$3,$4::jsonb,$5,NOW(),$6)
    `, [snapshotId, versionId, calculation.formulaVersion, JSON.stringify(snapshot), calculation.actualCostPiasters, principal.userId]);
    await tx.query('UPDATE quote_versions SET selected_cost_snapshot_id=$2 WHERE id=$1', [versionId, snapshotId]);
    const result = Object.freeze({ quotationId: quote.id, displayNumber: quote.display_number, version: versionNumber, versionId, costSnapshotId: snapshotId, status: 'draft', calculation, referenceChanges: applied.referenceChanges, keptCurrent: false, duplicate: false });
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1,$2,$3,$4,'pricing.quote-version.save','quotation',$5,NOW(),$6::jsonb)
    `, [randomUUID(), principal.userId, principal.deviceId, request.operationId, quote.id, JSON.stringify({ requestHash, result })]);
    return result;
  });
}
