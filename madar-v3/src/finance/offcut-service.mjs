import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import { allocateWorkshopOffcutCost } from './workshop-material-service.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONEY_MAX = 9_223_372_036_854_775_807n;
const DIMENSION_SCALE = 1_000_000n;

function requireAdmin(actor) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'finance.manage'
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.operationId ?? '') || !UUID_RE.test(actor.entityId ?? '')) {
    throw new DomainError('OFFCUT_FORBIDDEN', 403, 'إدارة بواقي الألواح متاحة للأدمن المعتمد فقط.');
  }
}

function requireAdapter(db) {
  if (!db || typeof db.transaction !== 'function') throw new TypeError('offcut database adapter requires transaction(callback)');
}

function uuid(value, field) {
  if (!UUID_RE.test(value ?? '')) throw new DomainError('OFFCUT_INPUT_INVALID', 400, 'بيانات الباقي محتاجة مراجعة.', { fieldNames: [field] });
  return value;
}

function text(value, field, { required = false, max = 200 } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new DomainError('OFFCUT_INPUT_INVALID', 400, 'بيانات الباقي محتاجة مراجعة.', { fieldNames: [field] });
    return null;
  }
  if (typeof value !== 'string' || value.trim().length < (required ? 2 : 1) || value.length > max) {
    throw new DomainError('OFFCUT_INPUT_INVALID', 400, 'بيانات الباقي محتاجة مراجعة.', { fieldNames: [field] });
  }
  return value.trim();
}

function dimension(value, field) {
  if (typeof value !== 'string') throw new DomainError('OFFCUT_DIMENSION_INVALID', 400, 'الأبعاد لازم تتكتب بالمليمتر لحد ست خانات عشرية.', { fieldNames: [field] });
  const match = /^(0|[1-9]\d{0,11})(?:\.(\d{1,6}))?$/.exec(value);
  if (!match) throw new DomainError('OFFCUT_DIMENSION_INVALID', 400, 'الأبعاد لازم تتكتب بالمليمتر لحد ست خانات عشرية.', { fieldNames: [field] });
  const scaled = BigInt(match[1]) * DIMENSION_SCALE + BigInt((match[2] ?? '').padEnd(6, '0') || '0');
  if (scaled <= 0n) throw new DomainError('OFFCUT_DIMENSION_INVALID', 400, 'كل ضلع لازم يكون أكبر من صفر.', { fieldNames: [field] });
  return scaled;
}

function formatDimension(value) {
  const whole = value / DIMENSION_SCALE;
  const fraction = (value % DIMENSION_SCALE).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function formatArea(areaScaled) {
  const whole = areaScaled / 100_000_000n;
  const fraction = (areaScaled % 100_000_000n).toString().padStart(8, '0');
  return `${whole}.${fraction}`;
}

function money(value) {
  let amount;
  if (Number.isSafeInteger(value) && value >= 0) amount = BigInt(value);
  else if (typeof value === 'string' && /^(0|[1-9]\d{0,18})$/.test(value)) amount = BigInt(value);
  else throw new DomainError('OFFCUT_VALUE_INVALID', 400, 'قيمة الباقي لازم تتسجل بالقروش كرقم صحيح.');
  if (amount <= 0n || amount > MONEY_MAX) throw new DomainError('OFFCUT_VALUE_REQUIRED', 400, 'الباقي لازم يحتفظ بتكلفته الأصلية الموجبة.');
  return amount;
}

async function recordAudit(tx, actor, action, entityType, entityId, afterData) {
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
    VALUES ($1,$2,$3,$4,$5,$6,NOW(),$7::jsonb)
  `, [randomUUID(), actor.userId, actor.operationId, action, entityType, entityId, JSON.stringify(afterData)]);
}

function sameStoredRequest(stored, expected, actor) {
  return stored?.id === actor.entityId && Object.entries(expected).every(([key, value]) => stored[key] === value);
}

export async function createManualOffcut(db, actor, request) {
  requireAdmin(actor); requireAdapter(db);
  const allowed = new Set(['materialId', 'warehouseId', 'widthMm', 'lengthMm', 'thicknessMm', 'bookValuePiasters', 'quality', 'reason', 'color', 'orientation', 'sourcePurchaseId', 'sourceQuantity']);
  if (!request || typeof request !== 'object' || Object.keys(request).some((key) => !allowed.has(key))) {
    throw new DomainError('OFFCUT_INPUT_INVALID', 400, 'بيانات الباقي ناقصة أو فيها حقول غير معروفة.');
  }
  const materialId = uuid(request?.materialId, 'materialId');
  const warehouseId = uuid(request?.warehouseId, 'warehouseId');
  const width = dimension(request?.widthMm, 'widthMm');
  const length = dimension(request?.lengthMm, 'lengthMm');
  const requestedThickness = request?.thicknessMm == null || request.thicknessMm === '' ? null : dimension(request.thicknessMm, 'thicknessMm');
  const bookValue = money(request?.bookValuePiasters);
  const sourcePurchaseId = request.sourcePurchaseId == null || request.sourcePurchaseId === '' ? null : uuid(request.sourcePurchaseId, 'sourcePurchaseId');
  const sourceQuantity = request.sourceQuantity == null || request.sourceQuantity === '' ? null : request.sourceQuantity;
  if ((sourcePurchaseId && (typeof sourceQuantity !== 'string' || !/^(0|[1-9]\d{0,13})(?:\.\d{1,4})?$/.test(sourceQuantity)))
      || (!sourcePurchaseId && sourceQuantity !== null)) {
    throw new DomainError('OFFCUT_SOURCE_QUANTITY_INVALID', 400, 'اربط الباقي بشراء الورشة وحدد كمية المصدر بدقة، أو اترك الاثنين فارغين.');
  }
  const quality = request?.quality ?? 'usable';
  if (!['usable', 'limited'].includes(quality)) throw new DomainError('OFFCUT_QUALITY_INVALID', 400, 'الباقي اليدوي لازم يكون صالحًا أو محدود الصلاحية.');
  const reason = text(request?.reason, 'reason', { required: true, max: 500 });
  const color = text(request?.color, 'color', { max: 80 });
  const orientation = text(request?.orientation, 'orientation', { max: 80 });
  const expected = { material_id: materialId, warehouse_id: warehouseId, width: formatDimension(width), length: formatDimension(length),
    thickness_mm: requestedThickness === null ? null : formatDimension(requestedThickness),
    book_value_piasters: bookValue.toString(), quality, reason, color, orientation,
    source_purchase_id: sourcePurchaseId, source_quantity: sourcePurchaseId ? sourceQuantity : null };
  return db.transaction(async (tx) => {
    const prior = (await tx.query(`
      SELECT id, material_id, warehouse_id, width::text AS width, length::text AS length,
             book_value_piasters::text AS book_value_piasters, quality, source_purchase_id
      FROM offcuts WHERE operation_id=$1
    `, [actor.operationId])).rows[0];
    if (prior) {
      const audit = (await tx.query("SELECT after_data FROM audit_log WHERE operation_id=$1 AND action='inventory.offcut.create'", [actor.operationId])).rows[0]?.after_data;
      const stored = { ...prior, width: formatDimension(dimension(prior.width, 'width')), length: formatDimension(dimension(prior.length, 'length')), ...(audit ?? {}) };
      if (!sameStoredRequest(stored, expected, actor)) throw new DomainError('OFFCUT_OPERATION_ID_REUSED', 409, 'معرّف إدخال الباقي مستخدم بتفاصيل مختلفة.');
      return Object.freeze({ status: 'applied', duplicate: true, offcutId: prior.id, entityVersion: 1 });
    }
    const material = await tx.query("SELECT id, thickness::text AS thickness FROM materials WHERE id=$1 AND status='active' FOR SHARE", [materialId]);
    if (!material.rows[0]) throw new DomainError('OFFCUT_MATERIAL_INACTIVE', 409, 'الخامة غير نشطة أو مش موجودة.');
    const catalogThickness = material.rows[0].thickness === null ? null : dimension(material.rows[0].thickness, 'material.thickness');
    if (catalogThickness !== null && requestedThickness !== null && catalogThickness !== requestedThickness) {
      throw new DomainError('OFFCUT_THICKNESS_MISMATCH', 409, 'السُمك المسجل لا يطابق سُمك الخامة في الكتالوج.');
    }
    const thickness = requestedThickness ?? catalogThickness;
    const warehouse = await tx.query("SELECT id FROM warehouses WHERE id=$1 AND kind='offcuts' AND active=TRUE FOR SHARE", [warehouseId]);
    if (!warehouse.rows[0]) throw new DomainError('OFFCUT_WAREHOUSE_INVALID', 409, 'اختار مخزن بواقي نشطًا.');
    const areaScaled = (width * length + 5_000n) / 10_000n;
    if (areaScaled <= 0n || areaScaled >= 10n ** 24n) throw new DomainError('OFFCUT_AREA_INVALID', 400, 'مساحة الباقي خارج الحد المسموح.');
    const area = formatArea(areaScaled);
    const shape = { dimensionUnit: 'mm', geometry: 'rectangle', color, orientation };
    await tx.query(`
      INSERT INTO offcuts (id, material_id, origin_type, origin_id, width, length, thickness_mm, shape, remaining_area,
        book_value_piasters, quality, warehouse_id, status, created_at, version, operation_id, created_by, source_purchase_id)
      VALUES ($1,$2,'manual_import',$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,'available',NOW(),1,$3,$12,$13)
    `, [actor.entityId, materialId, actor.operationId, formatDimension(width), formatDimension(length),
      thickness === null ? null : formatDimension(thickness), JSON.stringify(shape), area, bookValue.toString(), quality, warehouseId, actor.userId, sourcePurchaseId]);
    if (sourcePurchaseId) await allocateWorkshopOffcutCost(tx, { actor, purchaseId: sourcePurchaseId, materialId, offcutId: actor.entityId,
      sourceQuantity, amountPiasters: bookValue.toString(), reason });
    await recordAudit(tx, actor, 'inventory.offcut.create', 'offcut', actor.entityId, { ...expected, dimension_unit: 'mm' });
    return Object.freeze({ status: 'applied', duplicate: false, offcutId: actor.entityId, areaSquareMm: area,
      sourcePurchaseId, bookValuePiasters: bookValue.toString(), entityVersion: 1 });
  });
}

function fits(requiredWidth, requiredLength, offcutWidth, offcutLength, allowRotation) {
  const direct = requiredWidth <= offcutWidth && requiredLength <= offcutLength;
  const rotated = allowRotation && requiredLength <= offcutWidth && requiredWidth <= offcutLength;
  return direct || rotated;
}

export async function reserveOffcut(db, actor, request) {
  requireAdmin(actor); requireAdapter(db);
  const offcutId = uuid(request?.offcutId, 'offcutId');
  const workshopOrderId = uuid(request?.workshopOrderId, 'workshopOrderId');
  const requiredWidth = dimension(request?.requiredWidthMm, 'requiredWidthMm');
  const requiredLength = dimension(request?.requiredLengthMm, 'requiredLengthMm');
  const requiredThickness = request?.requiredThicknessMm == null || request.requiredThicknessMm === ''
    ? null : dimension(request.requiredThicknessMm, 'requiredThicknessMm');
  if (request?.allowRotation !== undefined && typeof request.allowRotation !== 'boolean') {
    throw new DomainError('OFFCUT_ROTATION_INVALID', 400, 'اختيار تدوير اللوح لازم يكون نعم أو لا.');
  }
  const allowRotation = request?.allowRotation === true;
  if (!Number.isSafeInteger(request?.expectedVersion) || request.expectedVersion < 1) {
    throw new DomainError('OFFCUT_VERSION_INVALID', 400, 'نسخة الباقي مطلوبة قبل الحجز.');
  }
  const cutPlanId = request?.cutPlanId == null ? null : uuid(request.cutPlanId, 'cutPlanId');
  const expected = { offcut_id: offcutId, workshop_order_id: workshopOrderId, cut_plan_id: cutPlanId,
    required_width_mm: formatDimension(requiredWidth), required_length_mm: formatDimension(requiredLength), allow_rotation: allowRotation,
    required_thickness_mm: requiredThickness === null ? null : formatDimension(requiredThickness), expected_version: request.expectedVersion };
  return db.transaction(async (tx) => {
    const prior = (await tx.query(`
      SELECT id, offcut_id, workshop_order_id, cut_plan_id, status FROM offcut_allocations WHERE operation_id=$1
    `, [actor.operationId])).rows[0];
    if (prior) {
      const audit = (await tx.query("SELECT after_data FROM audit_log WHERE operation_id=$1 AND action='inventory.offcut.reserve'", [actor.operationId])).rows[0]?.after_data;
      const stored = { ...prior, ...(audit ?? {}) };
      if (!sameStoredRequest(stored, expected, actor)) throw new DomainError('OFFCUT_OPERATION_ID_REUSED', 409, 'معرّف حجز الباقي مستخدم بتفاصيل مختلفة.');
      return Object.freeze({ status: 'applied', duplicate: true, allocationId: prior.id, offcutId, entityVersion: audit?.entity_version ?? null });
    }
    const offcut = (await tx.query(`
      SELECT id, material_id, width::text AS width, length::text AS length, thickness_mm::text AS "thicknessMm",
             shape, quality, status, version, warehouse_id
      FROM offcuts WHERE id=$1 FOR UPDATE
    `, [offcutId])).rows[0];
    if (!offcut || offcut.status !== 'available') throw new DomainError('OFFCUT_UNAVAILABLE', 409, 'الباقي لم يعد متاحًا؛ راجع البدائل المتاحة قبل تغيير السعر.');
    if (offcut.version !== request.expectedVersion) throw new DomainError('OFFCUT_VERSION_CONFLICT', 409, 'الباقي اتغير؛ حدّث القائمة قبل الحجز.');
    if (offcut.quality !== 'usable' || offcut.shape?.dimensionUnit !== 'mm' || offcut.shape?.geometry !== 'rectangle') {
      throw new DomainError('OFFCUT_SHAPE_UNSUPPORTED', 409, 'الباقي محدود أو أبعاده غير معتمدة للحجز الآلي.');
    }
    if (requiredThickness !== null && (offcut.thicknessMm === null || dimension(offcut.thicknessMm, 'offcut.thicknessMm') !== requiredThickness)) {
      throw new DomainError('OFFCUT_THICKNESS_MISMATCH', 409, 'سُمك الباقي لا يطابق سُمك الجزء المطلوب.');
    }
    const width = dimension(offcut.width, 'offcut.width'); const length = dimension(offcut.length, 'offcut.length');
    if (!fits(requiredWidth, requiredLength, width, length, allowRotation)) throw new DomainError('OFFCUT_DOES_NOT_FIT', 409, 'المقاس المطلوب لا يدخل في الباقي بالأبعاد المعتمدة.');
    if (cutPlanId) {
      const plan = await tx.query(`
        SELECT cp.id FROM cut_plans cp JOIN cut_sheets cs ON cs.cut_plan_id=cp.id
        WHERE cp.id=$1 AND cp.workshop_order_id=$2 AND cp.status IN ('proposed','selected') AND cs.material_id=$3
        LIMIT 1 FOR SHARE OF cp
      `, [cutPlanId, workshopOrderId, offcut.material_id]);
      if (!plan.rows[0]) throw new DomainError('OFFCUT_ORDER_MATERIAL_MISMATCH', 409, 'خامة الباقي لا تطابق خامة خطة القص والأمر.');
    } else {
      const order = await tx.query(`
        SELECT wo.id FROM workshop_orders wo
        JOIN quote_items qi ON qi.quote_version_id=wo.approved_quote_version_id
        JOIN item_components ic ON ic.quote_item_id=qi.id AND ic.material_id=$2
        JOIN quote_versions qv ON qv.id=wo.approved_quote_version_id AND qv.status='approved'
        WHERE wo.id=$1 AND wo.status IN ('approved','queued','in_progress','quality_review','ready')
        LIMIT 1 FOR SHARE OF wo
      `, [workshopOrderId, offcut.material_id]);
      if (!order.rows[0]) throw new DomainError('OFFCUT_ORDER_MATERIAL_MISMATCH', 409, 'الأمر غير مفتوح أو خامة الباقي مش ضمن مكوناته المعتمدة.');
    }
    const warehouse = await tx.query("SELECT id FROM warehouses WHERE id=$1 AND kind='offcuts' AND active=TRUE FOR SHARE", [offcut.warehouse_id]);
    if (!warehouse.rows[0]) throw new DomainError('OFFCUT_WAREHOUSE_INVALID', 409, 'مخزن البواقي غير نشط.');
    await tx.query(`
      INSERT INTO offcut_allocations (id, offcut_id, cut_plan_id, workshop_order_id, planned_width, planned_length,
        allow_rotation, quantity, status, operation_id, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,1,'reserved',$8,NOW())
    `, [actor.entityId, offcutId, cutPlanId, workshopOrderId, formatDimension(requiredWidth), formatDimension(requiredLength),
      allowRotation, actor.operationId]);
    const updated = await tx.query(`
      UPDATE offcuts SET status='reserved', version=version+1 WHERE id=$1 AND version=$2 AND status='available'
      RETURNING version
    `, [offcutId, offcut.version]);
    if (!updated.rows[0]) throw new DomainError('OFFCUT_VERSION_CONFLICT', 409, 'الباقي اتغير قبل الحفظ؛ حدّث القائمة.');
    await recordAudit(tx, actor, 'inventory.offcut.reserve', 'offcut_allocation', actor.entityId, { ...expected, entity_version: updated.rows[0].version });
    return Object.freeze({ status: 'applied', duplicate: false, allocationId: actor.entityId, offcutId, entityVersion: updated.rows[0].version });
  });
}

export async function releaseOffcutReservation(db, actor, request) {
  requireAdmin(actor); requireAdapter(db);
  const allocationId = uuid(request?.allocationId, 'allocationId');
  const reason = text(request?.reason, 'reason', { required: true, max: 500 });
  return db.transaction(async (tx) => {
    const priorAudit = (await tx.query("SELECT after_data FROM audit_log WHERE operation_id=$1 AND action='inventory.offcut.release'", [actor.operationId])).rows[0]?.after_data;
    if (priorAudit) {
      if (priorAudit.allocation_id !== allocationId || priorAudit.reason !== reason) throw new DomainError('OFFCUT_OPERATION_ID_REUSED', 409, 'معرّف تحرير الحجز مستخدم بتفاصيل مختلفة.');
      return Object.freeze({ status: 'applied', duplicate: true, allocationId, entityVersion: priorAudit.entity_version ?? null });
    }
    const allocation = (await tx.query(`
      SELECT oa.id, oa.offcut_id, oa.status AS allocation_status, o.status AS offcut_status, o.version
      FROM offcut_allocations oa JOIN offcuts o ON o.id=oa.offcut_id WHERE oa.id=$1 FOR UPDATE OF oa,o
    `, [allocationId])).rows[0];
    if (!allocation || allocation.allocation_status !== 'reserved' || allocation.offcut_status !== 'reserved') {
      throw new DomainError('OFFCUT_RESERVATION_NOT_ACTIVE', 409, 'الحجز غير نشط أو سبق استهلاكه؛ ما اتغيرش شيء.');
    }
    await tx.query("UPDATE offcut_allocations SET status='released' WHERE id=$1 AND status='reserved'", [allocationId]);
    const updated = await tx.query("UPDATE offcuts SET status='available', version=version+1 WHERE id=$1 AND status='reserved' RETURNING version", [allocation.offcut_id]);
    if (!updated.rows[0]) throw new DomainError('OFFCUT_VERSION_CONFLICT', 409, 'حالة الباقي اتغيرت؛ لم يتم تحرير الحجز.');
    await recordAudit(tx, actor, 'inventory.offcut.release', 'offcut_allocation', allocationId, {
      allocation_id: allocationId, offcut_id: allocation.offcut_id, reason, entity_version: updated.rows[0].version
    });
    return Object.freeze({ status: 'applied', duplicate: false, allocationId, entityVersion: updated.rows[0].version });
  });
}
