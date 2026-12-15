import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function requireMaintenanceAdmin(actor, expectedEntityType) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'maintenance.manage'
      || actor.entityType !== expectedEntityType
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.operationId ?? '')
      || !UUID_RE.test(actor.entityId ?? '')) {
    throw new DomainError('MAINTENANCE_FORBIDDEN', 403, 'إدارة الصيانة متاحة للأدمن المعتمد فقط.');
  }
}

function requireMaintenanceRep(actor) {
  if (!actor || actor.role !== 'rep' || actor.requiredPermission !== 'visit.create'
      || actor.entityType !== 'visit' || actor.appCode !== 'rep-android' || !UUID_RE.test(actor.userId ?? '')
      || !UUID_RE.test(actor.deviceId ?? '')
      || !UUID_RE.test(actor.operationId ?? '') || !UUID_RE.test(actor.entityId ?? '')) {
    throw new DomainError('MAINTENANCE_FORBIDDEN', 403, 'تسجيل الزيارة متاح للمندوب المعتمد فقط.');
  }
}

async function resolveRepEmployee(tx, userId) {
  const result = await tx.query(`
    SELECT e.id
    FROM users u JOIN employees e ON e.id=u.employee_id
    WHERE u.id=$1 AND u.status='active' AND u.deleted_at IS NULL
      AND e.status='active' AND e.deleted_at IS NULL
    FOR SHARE OF u, e
  `, [userId]);
  if (!result.rows[0]) throw new DomainError('MAINTENANCE_FORBIDDEN', 403, 'حساب المندوب أو ملف الموظف غير نشط.');
  return result.rows[0].id;
}

function requireAdapter(db) {
  if (!db || typeof db.transaction !== 'function') {
    throw new TypeError('maintenance database adapter requires transaction(callback)');
  }
}

function requireUuid(value, code, message) {
  if (!UUID_RE.test(value ?? '')) throw new DomainError(code, 400, message);
  return value;
}

export async function createMonthlyMaintenanceCycle(db, actor, request) {
  requireMaintenanceAdmin(actor, 'maintenance_cycle');
  requireAdapter(db);
  const clientId = requireUuid(request?.clientId, 'MAINTENANCE_CLIENT_INVALID', 'اختار عميل الصيانة الصحيح.');
  if (typeof request?.month !== 'string' || !MONTH_RE.test(request.month)) {
    throw new DomainError('MAINTENANCE_MONTH_INVALID', 400, 'شهر الصيانة لازم يكون بصيغة YYYY-MM.');
  }

  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['madar_v3_maintenance_cycle:' + clientId + ':' + request.month]);
    const client = await tx.query(`
      SELECT id FROM clients
      WHERE id=$1 AND client_code='CIB' AND status='active' AND deleted_at IS NULL
      FOR SHARE
    `, [clientId]);
    if (!client.rows[0]) {
      throw new DomainError('MAINTENANCE_CIB_CLIENT_REQUIRED', 409, 'دورة الصيانة متاحة لعميل CIB النشط فقط.');
    }

    const existing = await tx.query(`
      SELECT id, status, version FROM maintenance_cycles
      WHERE client_id=$1 AND month=$2 FOR UPDATE
    `, [clientId, request.month]);
    if (existing.rows[0]) {
      if (existing.rows[0].id !== actor.entityId) {
        throw new DomainError('MAINTENANCE_CYCLE_EXISTS', 409, 'دورة الشهر موجودة بمعرّف مختلف؛ استخدم معرّفها الحالي.');
      }
      return Object.freeze({ status: 'applied', duplicate: true, cycleId: existing.rows[0].id, cycleStatus: existing.rows[0].status, entityVersion: existing.rows[0].version });
    }

    const cycleId = actor.entityId;
    await tx.query(`
      INSERT INTO maintenance_cycles (id, client_id, month, status, created_at, created_by, version)
      VALUES ($1, $2, $3, 'open', NOW(), $4, 1)
    `, [cycleId, clientId, request.month, actor.userId]);
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1, $2, $3, 'maintenance.cycle.created', 'maintenance_cycle', $4, NOW(), $5::jsonb)
    `, [randomUUID(), actor.userId, actor.operationId, cycleId, JSON.stringify({ clientId, month: request.month })]);
    return Object.freeze({ status: 'applied', duplicate: false, cycleId, cycleStatus: 'open', entityVersion: 1 });
  });
}

export async function publishMaintenanceArea(db, actor, request) {
  requireMaintenanceAdmin(actor, 'maintenance_order');
  requireAdapter(db);
  const cycleId = requireUuid(request?.cycleId, 'MAINTENANCE_CYCLE_INVALID', 'دورة الصيانة غير صالحة.');
  const areaId = requireUuid(request?.areaId, 'MAINTENANCE_AREA_INVALID', 'اختار المنطقة الصحيحة.');
  const repEmployeeId = requireUuid(request?.repEmployeeId, 'MAINTENANCE_REP_INVALID', 'اختار مندوبًا صالحًا.');
  const note = request?.note === undefined ? '' : request.note;
  if (typeof note !== 'string' || note.trim().length > 2000) {
    throw new DomainError('MAINTENANCE_NOTE_INVALID', 400, 'ملاحظة التكليف لازم تكون نصًا واضحًا وبحد أقصى 2000 حرف.');
  }
  const normalizedNote = note.trim();

  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['madar_v3_maintenance_publish:' + cycleId]);
    const cycleResult = await tx.query(`
      SELECT mc.id, mc.client_id, mc.month, mc.status
      FROM maintenance_cycles mc JOIN clients c ON c.id=mc.client_id
      WHERE mc.id=$1 AND c.client_code='CIB' AND c.status='active' AND c.deleted_at IS NULL
      FOR UPDATE OF mc
    `, [cycleId]);
    const cycle = cycleResult.rows[0];
    if (!cycle || !['open', 'in_progress'].includes(cycle.status)) {
      throw new DomainError('MAINTENANCE_CYCLE_NOT_OPEN', 409, 'دورة الصيانة غير متاحة للنشر.');
    }

    const areaResult = await tx.query(`
      SELECT id FROM areas
      WHERE id=$1 AND client_id=$2 AND status='active' AND deleted_at IS NULL
      FOR SHARE
    `, [areaId, cycle.client_id]);
    if (!areaResult.rows[0]) {
      throw new DomainError('MAINTENANCE_AREA_CLIENT_MISMATCH', 409, 'المنطقة مش تابعة لعميل دورة الصيانة النشط.');
    }

    const representative = await tx.query(`
      SELECT e.id
      FROM employees e
      JOIN users u ON u.employee_id=e.id AND u.status='active' AND u.deleted_at IS NULL
      JOIN user_roles ur ON ur.user_id=u.id AND ur.app_code='rep-android'
        AND ur.valid_from<=NOW() AND ur.revoked_at IS NULL
      JOIN roles r ON r.id=ur.role_id AND r.code='rep'
      JOIN app_access aa ON aa.user_id=u.id AND aa.app_code='rep-android' AND aa.enabled=TRUE
      WHERE e.id=$1 AND e.status='active' AND e.deleted_at IS NULL
      FOR SHARE OF e, u
    `, [repEmployeeId]);
    if (!representative.rows[0]) {
      throw new DomainError('MAINTENANCE_REP_NOT_AVAILABLE', 409, 'المندوب غير نشط أو غير مخول لتطبيق المندوب.');
    }

    const orderResult = await tx.query(`
      SELECT mo.id, mo.status, mo.version
      FROM maintenance_orders mo
      JOIN order_areas oa ON oa.order_id=mo.id
      WHERE mo.cycle_id=$1 AND oa.area_id=$2 AND mo.deleted_at IS NULL
      ORDER BY mo.created_at, mo.id
      FOR UPDATE OF mo
    `, [cycleId, areaId]);
    let order = orderResult.rows[0] ?? null;
    const newOrder = !order;
    if (order && order.id !== actor.entityId) {
      throw new DomainError('MAINTENANCE_ORDER_EXISTS', 409, 'طلب المنطقة موجود بمعرّف مختلف؛ استخدم معرّفه الحالي.');
    }
    if (newOrder) {
      order = { id: actor.entityId, status: 'assigned', version: 1 };
      await tx.query(`
        INSERT INTO maintenance_orders (id, cycle_id, status, opened_at, created_at, created_by, version)
        VALUES ($1, $2, 'assigned', NOW(), NOW(), $3, 1)
      `, [order.id, cycleId, actor.userId]);
      await tx.query('INSERT INTO order_areas (order_id, area_id, display_position) VALUES ($1, $2, 0)', [order.id, areaId]);
    } else if (!['assigned', 'in_progress', 'reopened'].includes(order.status)) {
      throw new DomainError('MAINTENANCE_ORDER_NOT_PUBLISHABLE', 409, 'الطلب الحالي مقفول أو محتاج مراجعة قبل إعادة النشر.');
    }

    const activeAssignment = await tx.query(`
      SELECT employee_id, reason FROM order_assignments
      WHERE order_id=$1 AND unassigned_at IS NULL AND status IN ('assigned', 'accepted')
      ORDER BY assigned_at DESC LIMIT 1 FOR UPDATE
    `, [order.id]);
    if (activeAssignment.rows[0] && activeAssignment.rows[0].employee_id !== repEmployeeId) {
      throw new DomainError('MAINTENANCE_AREA_ALREADY_ASSIGNED', 409, 'المنطقة مسندة لمندوب آخر؛ استخدم إجراء إعادة إسناد موثق.');
    }
    if (activeAssignment.rows[0] && (activeAssignment.rows[0].reason ?? '') !== normalizedNote) {
      throw new DomainError('MAINTENANCE_ASSIGNMENT_NOTE_CONFLICT', 409, 'ملاحظة التكليف مختلفة؛ راجع النسخة الحالية قبل تعديلها.');
    }
    let assignmentCreated = false;
    if (!activeAssignment.rows[0]) {
      await tx.query(`
        INSERT INTO order_assignments
          (id, order_id, employee_id, assigned_by, assigned_at, status, reason)
        VALUES ($1, $2, $3, $4, NOW(), 'assigned', $5)
      `, [randomUUID(), order.id, repEmployeeId, actor.userId, normalizedNote || null]);
      assignmentCreated = true;
    }

    const machines = await tx.query(`
      SELECT m.id
      FROM machines m
      JOIN sites s ON s.id=m.site_id
      WHERE s.area_id=$1 AND m.client_id=$2 AND m.status='active' AND m.deleted_at IS NULL
        AND (m.effective_month IS NULL OR m.effective_month <= $3)
      ORDER BY m.id
      FOR UPDATE OF m
    `, [areaId, cycle.client_id, cycle.month]);
    const cycleCards = await tx.query(`
      SELECT mc.machine_id, mc.order_id
      FROM maintenance_cards mc
      JOIN maintenance_orders mo ON mo.id=mc.order_id
      WHERE mo.cycle_id=$1 AND mc.deleted_at IS NULL
      FOR UPDATE OF mc
    `, [cycleId]);
    const existingMachineIds = new Set(cycleCards.rows.map((row) => row.machine_id));
    let createdCount = 0;
    let reusedCount = 0;
    for (const machine of machines.rows) {
      if (existingMachineIds.has(machine.id)) {
        reusedCount += 1;
        continue;
      }
      await tx.query(`
        INSERT INTO maintenance_cards (id, order_id, machine_id, status, permit_required, created_at, updated_at, version)
        VALUES ($1, $2, $3, 'assigned', FALSE, NOW(), NOW(), 1)
      `, [randomUUID(), order.id, machine.id]);
      existingMachineIds.add(machine.id);
      createdCount += 1;
    }

    if (cycle.status === 'open') {
      await tx.query("UPDATE maintenance_cycles SET status='in_progress', version=version+1 WHERE id=$1", [cycleId]);
    }
    const changed = newOrder || assignmentCreated || createdCount > 0;
    if (!newOrder && changed) {
      await tx.query('UPDATE maintenance_orders SET version=version+1 WHERE id=$1', [order.id]);
    }
    const currentOrder = await tx.query('SELECT version FROM maintenance_orders WHERE id=$1', [order.id]);
    if (changed) {
      await tx.query(`
        INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
        VALUES ($1, $2, $3, 'maintenance.area.published', 'maintenance_order', $4, NOW(), $5::jsonb)
      `, [randomUUID(), actor.userId, actor.operationId, order.id, JSON.stringify({ cycleId, areaId, repEmployeeId, createdCount, reusedCount })]);
    }
    return Object.freeze({
      status: 'applied',
      duplicate: !changed,
      orderId: order.id,
      cycleId,
      areaId,
      repEmployeeId,
      createdCount,
      reusedCount,
      machineCount: machines.rows.length,
      entityVersion: currentOrder.rows[0].version
    });
  });
}

function validateReasons(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 10) {
    throw new DomainError('VISIT_REASON_REQUIRED', 400, 'اختار سببًا واحدًا على الأقل للزيارة.');
  }
  const seen = new Set();
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)
        || !UUID_RE.test(item.reasonVersionId ?? '')
        || (item.actionTypeId !== undefined && item.actionTypeId !== null && !UUID_RE.test(item.actionTypeId))) {
      throw new DomainError('VISIT_REASON_INVALID', 400, 'أسباب الزيارة مش بصيغة صالحة.');
    }
    if (seen.has(item.reasonVersionId)) throw new DomainError('VISIT_REASON_INVALID', 400, 'ما تكررش سبب الزيارة.');
    seen.add(item.reasonVersionId);
    return { reasonVersionId: item.reasonVersionId, actionTypeId: item.actionTypeId ?? null, displayPosition: index };
  });
}

function optionalVisitText(value, fieldName) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 2000) {
    throw new DomainError('VISIT_TEXT_INVALID', 400, 'نص الزيارة لازم يكون واضحًا وبحد أقصى 2000 حرف.', { fieldNames: [fieldName] });
  }
  return value.trim() || null;
}

export async function startMaintenanceVisit(db, actor, request) {
  requireMaintenanceRep(actor);
  requireAdapter(db);
  const cardId = requireUuid(request?.cardId, 'MAINTENANCE_CARD_INVALID', 'كارت الصيانة غير صالح.');

  return db.transaction(async (tx) => {
    const repEmployeeId = await resolveRepEmployee(tx, actor.userId);
    const cardResult = await tx.query(`
      SELECT mc.id, mc.status
      FROM maintenance_cards mc
      JOIN maintenance_orders mo ON mo.id=mc.order_id
      JOIN order_assignments oa ON oa.order_id=mo.id
      WHERE mc.id=$1 AND mc.deleted_at IS NULL AND mo.deleted_at IS NULL
        AND oa.employee_id=$2 AND oa.unassigned_at IS NULL AND oa.status IN ('assigned', 'accepted')
      FOR UPDATE OF mc, mo
    `, [cardId, repEmployeeId]);
    const card = cardResult.rows[0];
    if (!card) throw new DomainError('MAINTENANCE_ASSIGNMENT_REQUIRED', 403, 'الكارت مش مسند لحساب المندوب الحالي.');
    if (['completed', 'cancelled'].includes(card.status)) {
      throw new DomainError('MAINTENANCE_CARD_CLOSED', 409, 'الكارت مكتمل أو ملغي؛ يلزم قرار أدمن لإعادة فتحه.');
    }
    const activeVisit = await tx.query(`
      SELECT id FROM visits WHERE card_id=$1 AND ended_at IS NULL AND outcome='in_progress'
      FOR UPDATE
    `, [cardId]);
    if (activeVisit.rows[0]) throw new DomainError('VISIT_ALREADY_ACTIVE', 409, 'فيه زيارة مفتوحة للكارت ده بالفعل.');

    const visitId = actor.entityId;
    await tx.query(`
      INSERT INTO visits (id, card_id, rep_employee_id, started_at, outcome, source_operation_id, created_at)
      VALUES ($1, $2, $3, NOW(), 'in_progress', $4, NOW())
    `, [visitId, cardId, repEmployeeId, actor.operationId]);
    const cardUpdate = await tx.query(`
      UPDATE maintenance_cards SET status='in_progress', updated_at=NOW(), version=version+1
      WHERE id=$1 RETURNING version
    `, [cardId]);
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1, $2, $3, $4, 'maintenance.visit.started', 'visit', $5, NOW(), $6::jsonb)
    `, [randomUUID(), actor.userId, actor.deviceId, actor.operationId, visitId, JSON.stringify({ cardId })]);
    return Object.freeze({ status: 'applied', duplicate: false, visitId, cardId, outcome: 'in_progress', entityVersion: 1, cardVersion: cardUpdate.rows[0].version });
  });
}

function nextMonth(month) {
  const [year, monthNumber] = month.split('-').map(Number);
  const next = monthNumber === 12 ? { year: year + 1, month: 1 } : { year, month: monthNumber + 1 };
  return `${String(next.year).padStart(4, '0')}-${String(next.month).padStart(2, '0')}`;
}

export async function finishMaintenanceVisit(db, actor, request) {
  requireMaintenanceRep(actor);
  requireAdapter(db);
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new DomainError('VISIT_INPUT_INVALID', 400, 'بيانات إنهاء الزيارة مش بصيغة صالحة.');
  }
  const visitId = requireUuid(request?.visitId, 'VISIT_INVALID', 'الزيارة غير صالحة.');
  if (visitId !== actor.entityId) throw new DomainError('VISIT_ENTITY_MISMATCH', 409, 'معرّف الزيارة لا يطابق العملية.');
  if (!['completed', 'deferred', 'no_access', 'cancelled'].includes(request?.outcome)) {
    throw new DomainError('VISIT_OUTCOME_INVALID', 400, 'نتيجة الزيارة محتاجة اختيارًا صالحًا.');
  }
  const reasons = validateReasons(request.reasons);
  const publicReason = optionalVisitText(request.publicReason, 'publicReason');
  const privateNote = optionalVisitText(request.privateNote, 'privateNote');
  if (request.outcome === 'no_access' && typeof request.permitRequired !== 'boolean') {
    throw new DomainError('VISIT_PERMIT_DECISION_REQUIRED', 400, 'حدد هل الزيارة محتاجة تصريح دخول.');
  }
  if (request.outcome !== 'no_access' && request.permitRequired === true) {
    throw new DomainError('VISIT_PERMIT_OUTCOME_INVALID', 400, 'التصريح مطلوب مع نتيجة عدم الدخول فقط.');
  }

  return db.transaction(async (tx) => {
    const repEmployeeId = await resolveRepEmployee(tx, actor.userId);
    const visitResult = await tx.query(`
      SELECT v.id, v.card_id, v.rep_employee_id, v.started_at, v.ended_at, v.outcome, mc.order_id,
             cyc.month
      FROM visits v
      JOIN maintenance_cards mc ON mc.id=v.card_id
      JOIN maintenance_orders mo ON mo.id=mc.order_id
      JOIN maintenance_cycles cyc ON cyc.id=mo.cycle_id
      WHERE v.id=$1 AND v.rep_employee_id=$2
      FOR UPDATE OF v, mc
    `, [visitId, repEmployeeId]);
    const visit = visitResult.rows[0];
    if (!visit) throw new DomainError('VISIT_NOT_FOUND', 404, 'الزيارة مش موجودة للمندوب الحالي.');
    if (visit.ended_at) throw new DomainError('VISIT_ALREADY_ENDED', 409, 'الزيارة انتهت بالفعل.');
    if (visit.outcome !== 'in_progress') throw new DomainError('VISIT_STATE_INVALID', 409, 'الزيارة مش في حالة تسمح بإنهائها.');
    const activeAssignment = await tx.query(`
      SELECT id FROM order_assignments
      WHERE order_id=$1 AND employee_id=$2 AND unassigned_at IS NULL AND status IN ('assigned', 'accepted')
      FOR UPDATE
    `, [visit.order_id, repEmployeeId]);
    if (!activeAssignment.rows[0]) throw new DomainError('MAINTENANCE_ASSIGNMENT_REQUIRED', 403, 'إسناد المندوب انتهى قبل إنهاء الزيارة.');

    const reasonIds = reasons.map((reason) => reason.reasonVersionId);
    const validReasons = await tx.query(`
      SELECT rv.id FROM reason_versions rv
      JOIN reasons r ON r.id=rv.reason_id AND r.status='active'
      WHERE rv.id=ANY($1::uuid[]) AND rv.effective_at<=NOW()
      FOR SHARE OF rv, r
    `, [reasonIds]);
    if (validReasons.rows.length !== reasons.length) {
      throw new DomainError('VISIT_REASON_INACTIVE', 409, 'سبب الزيارة اتوقف أو لسه مش ساري.');
    }
    const actionTypeIds = [...new Set(reasons.map((reason) => reason.actionTypeId).filter(Boolean))];
    if (actionTypeIds.length > 0) {
      const validActions = await tx.query("SELECT id FROM action_types WHERE id=ANY($1::uuid[]) AND status='active' FOR SHARE", [actionTypeIds]);
      if (validActions.rows.length !== actionTypeIds.length) {
        throw new DomainError('VISIT_ACTION_INACTIVE', 409, 'إجراء الزيارة اتوقف أو غير متاح.');
      }
    }

    await tx.query(`
      UPDATE visits SET ended_at=NOW(), outcome=$2, public_reason=$3, private_note=$4
      WHERE id=$1
    `, [visitId, request.outcome, publicReason, privateNote]);
    for (const reason of reasons) {
      await tx.query(`
        INSERT INTO visit_reasons (visit_id, reason_version_id, action_type_id, display_position)
        VALUES ($1, $2, $3, $4)
      `, [visitId, reason.reasonVersionId, reason.actionTypeId, reason.displayPosition]);
    }

    const cardStatus = request.outcome === 'completed'
      ? 'completed'
      : request.outcome === 'no_access'
        ? 'deferred'
        : request.outcome === 'deferred'
          ? 'visited'
          : 'assigned';
    const permitRequired = request.outcome === 'no_access' ? request.permitRequired : false;
    const cardUpdate = await tx.query(`
      UPDATE maintenance_cards SET status=$2, permit_required=$3, updated_at=NOW(), version=version+1
      WHERE id=$1 RETURNING version
    `, [visit.card_id, cardStatus, permitRequired]);
    if (privateNote && request.outcome !== 'cancelled') {
      await tx.query(`
        INSERT INTO follow_ups
          (id, machine_id, source_visit_id, source_month, due_month, follow_up_text, status, created_at, version)
        SELECT $1, mc.machine_id, v.id, $2, $3, $4, 'pending_admin', NOW(), 1
        FROM maintenance_cards mc JOIN visits v ON v.card_id=mc.id
        WHERE mc.id=$5 AND v.id=$6
      `, [randomUUID(), visit.month, nextMonth(visit.month), privateNote, visit.card_id, visitId]);
    }
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1, $2, $3, $4, 'maintenance.visit.finished', 'visit', $5, NOW(), $6::jsonb)
    `, [randomUUID(), actor.userId, actor.deviceId, actor.operationId, visitId,
      JSON.stringify({ outcome: request.outcome, reasonCount: reasons.length, permitRequired })]);
    return Object.freeze({ status: 'applied', duplicate: false, visitId, cardId: visit.card_id, outcome: request.outcome, cardStatus, permitRequired, entityVersion: 1, cardVersion: cardUpdate.rows[0].version });
  });
}

export async function reopenMaintenanceCard(db, actor, request) {
  requireMaintenanceAdmin(actor, 'maintenance_card');
  requireAdapter(db);
  const cardId = requireUuid(request?.cardId, 'MAINTENANCE_CARD_INVALID', 'كارت الصيانة غير صالح.');
  if (cardId !== actor.entityId) throw new DomainError('MAINTENANCE_CARD_ENTITY_MISMATCH', 409, 'معرّف الكارت لا يطابق العملية.');
  const reason = optionalVisitText(request?.reason, 'reason');
  if (!reason) throw new DomainError('MAINTENANCE_REOPEN_REASON_REQUIRED', 400, 'اكتب سبب إعادة فتح الكارت.');

  return db.transaction(async (tx) => {
    const result = await tx.query(`
      SELECT mc.id, mc.order_id, mc.status, mc.permit_required
      FROM maintenance_cards mc
      WHERE mc.id=$1 AND mc.deleted_at IS NULL
      FOR UPDATE
    `, [cardId]);
    const card = result.rows[0];
    if (!card) throw new DomainError('MAINTENANCE_CARD_NOT_FOUND', 404, 'كارت الصيانة مش موجود.');
    const order = await tx.query('SELECT id, status FROM maintenance_orders WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [card.order_id]);
    if (!order.rows[0]) throw new DomainError('MAINTENANCE_ORDER_NOT_FOUND', 404, 'طلب الصيانة مش موجود.');
    if (card.status === 'cancelled') throw new DomainError('MAINTENANCE_CARD_CANCELLED', 409, 'الكارت الملغي لا يمكن إعادة فتحه.');
    const cardUpdate = await tx.query(`
      UPDATE maintenance_cards SET status='assigned', permit_required=FALSE, updated_at=NOW(), version=version+1
      WHERE id=$1 RETURNING version
    `, [cardId]);
    await tx.query(`
      UPDATE maintenance_orders SET status='reopened', reopen_reason=$2, closed_at=NULL, version=version+1
      WHERE id=$1
    `, [card.order_id, reason]);
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, before_data, after_data)
      VALUES ($1, $2, $3, 'maintenance.card.reopened', 'maintenance_card', $4, NOW(), $5::jsonb, $6::jsonb)
    `, [randomUUID(), actor.userId, actor.operationId, cardId,
      JSON.stringify({ status: card.status, permitRequired: card.permit_required }),
      JSON.stringify({ status: 'assigned', reason })]);
    return Object.freeze({ status: 'applied', duplicate: false, cardId, orderId: card.order_id, cardStatus: 'assigned', orderStatus: 'reopened', entityVersion: cardUpdate.rows[0].version });
  });
}
