import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import { issueAutoNumberedSalesInvoice, ensureWalkInClient } from '../finance/sales-invoice-service.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WORKER_APPS = new Set(['windows']);
const STAGES = new Set(['design', 'cut', 'assembly', 'finishing', 'packaging']);
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

function cairoToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

function validApprovalDate(value, field = 'invoiceDate') {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    throw new DomainError('WORKSHOP_EXTRA_COST_DATE_INVALID', 400, 'تاريخ اعتماد المصروف الإضافي غير صالح.', { fieldNames: [field] });
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new DomainError('WORKSHOP_EXTRA_COST_DATE_INVALID', 400, 'تاريخ اعتماد المصروف الإضافي غير صالح.', { fieldNames: [field] });
  }
  return value;
}

function requireEntity(actor, entityType = 'workshop_order') {
  if (!actor || actor.entityType !== entityType || !UUID_RE.test(actor.operationId ?? '')
      || !UUID_RE.test(actor.entityId ?? '')) throw new DomainError('WORKSHOP_OPERATION_INVALID', 400, 'بيانات عملية الورشة مش صالحة.');
}

function requireWorker(actor) {
  requireEntity(actor);
  if (!actor || actor.role !== 'operations' || actor.requiredPermission !== 'workshop.production'
      || !actor.employeeId || !UUID_RE.test(actor.employeeId) || !UUID_RE.test(actor.userId ?? '')
      || !UUID_RE.test(actor.deviceId ?? '') || !WORKER_APPS.has(actor.appCode)) {
    throw new DomainError('WORKSHOP_FORBIDDEN', 403, 'إجراءات الإنتاج متاحة لموظف الورشة المعتمد فقط.');
  }
}

function requireAdmin(actor) {
  requireEntity(actor);
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'workshop.production'
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.deviceId ?? '')
      || !['web', 'windows', 'admin-android'].includes(actor.appCode)) {
    throw new DomainError('WORKSHOP_FORBIDDEN', 403, 'مراجعة وتسليم أوامر الورشة متاح للأدمن المعتمد فقط.');
  }
}

async function requireEmployee(tx, employeeId) {
  const result = await tx.query("SELECT id FROM employees WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR SHARE", [employeeId]);
  if (!result.rows[0]) throw new DomainError('WORKER_INACTIVE', 409, 'ملف العامل غير نشط؛ مش ممكن تنفيذ أمر الورشة.');
}

async function audit(tx, actor, action, afterData, entityType = 'workshop_order') {
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
    VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),$8::jsonb)
  `, [randomUUID(), actor.userId, actor.deviceId, actor.operationId, action, entityType, actor.entityId, JSON.stringify(afterData)]);
}

export async function listWorkerOrders(db, principal) {
  if (!principal || principal.role !== 'operations'
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('workshop.production')
      || !UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')
      || !principal.employeeId || !UUID_RE.test(principal.employeeId)
      || !WORKER_APPS.has(principal.appCode)) {
    throw new DomainError('WORKSHOP_FORBIDDEN', 403, 'قائمة أوامر التنفيذ متاحة لموظف الورشة أو الأدمن المعتمد فقط.');
  }
  if (!db || typeof db.query !== 'function') throw new TypeError('worker order list requires a database query adapter');
  const result = await db.query(`
    SELECT wo.id, wo.display_number, wo.status, wo.version,
      wo.responsible_employee_id AS employee_id,
      COALESCE(wo.accepted_scope->'stageNames','[]'::jsonb) AS stage_names,
      COALESCE(jsonb_agg(jsonb_build_object('description',qi.description,'quantity',qi.quantity::text,
        'components',COALESCE((SELECT jsonb_agg(jsonb_build_object('materialCode',m.code,'materialName',m.name,'dimensions',ic.dimensions)
          ORDER BY ic.display_position) FROM item_components ic JOIN materials m ON m.id=ic.material_id WHERE ic.quote_item_id=qi.id),'[]'::jsonb))
        ORDER BY qi.display_position) FILTER (WHERE qi.id IS NOT NULL),'[]'::jsonb) AS items,
      COALESCE((SELECT SUM(EXTRACT(EPOCH FROM (COALESCE(ws.ended_at,NOW())-ws.started_at)))
        FROM work_sessions ws WHERE ws.workshop_order_id=wo.id AND ws.status IN ('running','paused','ended')),0)::bigint AS work_seconds,
      EXISTS(SELECT 1 FROM work_sessions ws WHERE ws.workshop_order_id=wo.id AND ws.status='running') AS timer_running
    FROM workshop_orders wo
    JOIN quote_versions qv ON qv.id=wo.approved_quote_version_id AND qv.status='approved'
    LEFT JOIN quote_items qi ON qi.quote_version_id=qv.id
    WHERE wo.status IN ('approved','queued','in_progress','quality_review','ready')
      AND (wo.responsible_employee_id IS NULL OR wo.responsible_employee_id=$1 OR wo.status='queued')
    GROUP BY wo.id ORDER BY CASE wo.status WHEN 'in_progress' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, wo.approved_at, wo.display_number
  `, [principal.employeeId]);
  return Object.freeze(result.rows.map((row) => {
    const items = row.items.map((item) => Object.freeze({
      description: item.description,
      quantity: item.quantity,
      components: Object.freeze((item.components ?? []).map((component) => {
        const dimensions = component.dimensions && typeof component.dimensions === 'object' && !Array.isArray(component.dimensions)
          ? Object.fromEntries(['widthMm', 'lengthMm', 'thicknessMm', 'partCount', 'dimensionUnit']
            .filter((key) => Object.hasOwn(component.dimensions, key))
            .map((key) => [key, component.dimensions[key]]))
          : {};
        return Object.freeze({ materialCode: component.materialCode, materialName: component.materialName, dimensions: Object.freeze(dimensions) });
      }))
    }));
    const stageNames = Array.isArray(row.stage_names) ? row.stage_names.filter((stage) => STAGES.has(stage)) : [];
    return Object.freeze({
      id: row.id, displayNumber: row.display_number, status: row.status, version: Number(row.version),
      assignedToCurrentWorker: row.employee_id === principal.employeeId,
      items: Object.freeze(items), stageNames: Object.freeze(stageNames),
      workSeconds: Number(row.work_seconds), timerRunning: row.timer_running
    });
  }));
}

export async function acceptWorkshopOrder(tx, actor) {
  requireWorker(actor);
  await requireEmployee(tx, actor.employeeId);
  const result = await tx.query('SELECT id, status, responsible_employee_id FROM workshop_orders WHERE id=$1 FOR UPDATE', [actor.entityId]);
  const order = result.rows[0];
  if (!order || !['approved', 'queued'].includes(order.status)) throw new DomainError('WORKSHOP_ORDER_UNAVAILABLE', 409, 'أمر الورشة مش متاح للاستلام.');
  if (order.responsible_employee_id && order.responsible_employee_id !== actor.employeeId && order.status !== 'queued') {
    throw new DomainError('WORKSHOP_ORDER_ASSIGNED', 409, 'أمر الورشة متسلم لعامل تاني.');
  }
  await tx.query(`UPDATE workshop_orders SET responsible_employee_id=$2,status='in_progress',version=version+1 WHERE id=$1`, [actor.entityId, actor.employeeId]);
  await audit(tx, actor, 'workshop.order.accepted', { employeeId: actor.employeeId, previousEmployeeId: order.responsible_employee_id });
  return Object.freeze({ status: 'applied', entityVersion: Number((await tx.query('SELECT version FROM workshop_orders WHERE id=$1', [actor.entityId])).rows[0].version) });
}

async function assignedOrder(tx, actor, { allowReady = false } = {}) {
  const result = await tx.query('SELECT id, status, responsible_employee_id, accepted_scope FROM workshop_orders WHERE id=$1 FOR UPDATE', [actor.entityId]);
  const order = result.rows[0];
  const allowed = allowReady ? ['in_progress', 'quality_review', 'ready'] : ['in_progress'];
  if (!order || order.responsible_employee_id !== actor.employeeId || !allowed.includes(order.status)) {
    throw new DomainError('WORKSHOP_ORDER_NOT_ASSIGNED', 409, 'أمر الورشة مش مسند للعامل الحالي أو حالته لا تسمح.');
  }
  return order;
}

export async function startWorkshopSession(tx, actor) {
  requireWorker(actor);
  const order = await assignedOrder(tx, actor);
  const running = await tx.query("SELECT id FROM work_sessions WHERE workshop_order_id=$1 AND status='running' FOR UPDATE", [actor.entityId]);
  if (running.rows.length) throw new DomainError('WORKSHOP_TIMER_ALREADY_RUNNING', 409, 'فيه مؤقت شغال بالفعل للأمر ده.');
  const sessionId = randomUUID();
  await tx.query(`INSERT INTO work_sessions (id, workshop_order_id, employee_id, started_at, status, operation_id)
    VALUES ($1,$2,$3,NOW(),'running',$4)`, [sessionId, actor.entityId, actor.employeeId, actor.operationId]);
  await audit(tx, actor, 'workshop.session.started', { sessionId, status: 'running' }, 'work_session');
  return Object.freeze({ status: 'applied', sessionId, entityVersion: Number(order.version ?? 1) });
}

export async function pauseWorkshopSession(tx, actor) {
  requireWorker(actor);
  await assignedOrder(tx, actor);
  const result = await tx.query("SELECT id FROM work_sessions WHERE workshop_order_id=$1 AND employee_id=$2 AND status='running' FOR UPDATE", [actor.entityId, actor.employeeId]);
  if (!result.rows[0]) throw new DomainError('WORKSHOP_TIMER_NOT_RUNNING', 409, 'مافيش مؤقت شغال للعامل ده على الأمر.');
  await tx.query("UPDATE work_sessions SET status='paused',ended_at=NOW() WHERE id=$1", [result.rows[0].id]);
  await audit(tx, actor, 'workshop.session.paused', { sessionId: result.rows[0].id, status: 'paused' }, 'work_session');
  return Object.freeze({ status: 'applied', sessionId: result.rows[0].id, entityVersion: 1 });
}

export async function resumeWorkshopSession(tx, actor) {
  requireWorker(actor);
  await assignedOrder(tx, actor);
  const running = await tx.query("SELECT id FROM work_sessions WHERE workshop_order_id=$1 AND status='running' FOR UPDATE", [actor.entityId]);
  if (running.rows.length) throw new DomainError('WORKSHOP_TIMER_ALREADY_RUNNING', 409, 'فيه مؤقت شغال بالفعل للأمر ده.');
  const paused = await tx.query("SELECT id FROM work_sessions WHERE workshop_order_id=$1 AND employee_id=$2 AND status='paused' ORDER BY ended_at DESC LIMIT 1 FOR UPDATE", [actor.entityId, actor.employeeId]);
  if (!paused.rows[0]) throw new DomainError('WORKSHOP_TIMER_NOT_PAUSED', 409, 'مافيش جلسة متوقفة للعامل ده عشان يستأنفها.');
  const sessionId = randomUUID();
  await tx.query(`INSERT INTO work_sessions (id, workshop_order_id, employee_id, started_at, status, operation_id)
    VALUES ($1,$2,$3,NOW(),'running',$4)`, [sessionId, actor.entityId, actor.employeeId, actor.operationId]);
  await audit(tx, actor, 'workshop.session.resumed', { previousSessionId: paused.rows[0].id, sessionId }, 'work_session');
  return Object.freeze({ status: 'applied', sessionId, entityVersion: 1 });
}

function validateStageName(value) {
  if (typeof value !== 'string' || !STAGES.has(value)) throw new DomainError('WORKSHOP_STAGE_INVALID', 400, 'مرحلة الإنتاج مش معتمدة.');
  return value;
}

export async function startWorkshopStage(tx, actor, request) {
  requireWorker(actor);
  const stageName = validateStageName(request?.stageName);
  const order = await assignedOrder(tx, actor);
  const allowed = Array.isArray(order.accepted_scope?.stageNames) ? order.accepted_scope.stageNames : [];
  if (!allowed.includes(stageName)) throw new DomainError('WORKSHOP_STAGE_OUT_OF_SCOPE', 409, 'المرحلة دي مش ضمن نطاق التصنيع المعتمد.');
  const latest = await tx.query(`SELECT action FROM stage_logs WHERE workshop_order_id=$1 AND stage_name=$2
    ORDER BY occurred_at DESC, id DESC LIMIT 1 FOR UPDATE`, [actor.entityId, stageName]);
  if (latest.rows[0] && !['completed', 'reopened'].includes(latest.rows[0].action)) {
    throw new DomainError('WORKSHOP_STAGE_ALREADY_ACTIVE', 409, 'المرحلة دي بدأت بالفعل ولسه ما خلصتش.');
  }
  await tx.query(`INSERT INTO stage_logs (id, workshop_order_id, employee_id, stage_name, action, occurred_at, operation_id)
    VALUES ($1,$2,$3,$4,'started',NOW(),$5)`, [randomUUID(), actor.entityId, actor.employeeId, stageName, actor.operationId]);
  await audit(tx, actor, 'workshop.stage.started', { stageName }, 'stage_log');
  return Object.freeze({ status: 'applied', entityVersion: Number(order.version ?? 1) });
}

export async function completeWorkshopStage(tx, actor, request) {
  requireWorker(actor);
  const stageName = validateStageName(request?.stageName);
  const order = await assignedOrder(tx, actor);
  const allowed = Array.isArray(order.accepted_scope?.stageNames) ? order.accepted_scope.stageNames : [];
  if (!allowed.includes(stageName)) throw new DomainError('WORKSHOP_STAGE_OUT_OF_SCOPE', 409, 'المرحلة دي مش ضمن نطاق التصنيع المعتمد.');
  const latest = await tx.query(`SELECT action FROM stage_logs WHERE workshop_order_id=$1 AND stage_name=$2
    ORDER BY occurred_at DESC, id DESC LIMIT 1 FOR UPDATE`, [actor.entityId, stageName]);
  if (!latest.rows[0] || !['started', 'resumed'].includes(latest.rows[0].action)) {
    throw new DomainError('WORKSHOP_STAGE_NOT_ACTIVE', 409, 'ابدأ المرحلة قبل تسجيل انتهائها.');
  }
  await tx.query(`INSERT INTO stage_logs (id, workshop_order_id, employee_id, stage_name, action, occurred_at, operation_id)
    VALUES ($1,$2,$3,$4,'completed',NOW(),$5)`, [randomUUID(), actor.entityId, actor.employeeId, stageName, actor.operationId]);
  await audit(tx, actor, 'workshop.stage.completed', { stageName }, 'stage_log');
  return Object.freeze({ status: 'applied', entityVersion: Number(order.version ?? 1) });
}

export async function completeWorkshopOrder(tx, actor) {
  requireWorker(actor);
  const order = await assignedOrder(tx, actor);
  const running = await tx.query("SELECT id FROM work_sessions WHERE workshop_order_id=$1 AND status='running' FOR UPDATE", [actor.entityId]);
  if (running.rows.length) throw new DomainError('WORKSHOP_TIMER_ACTIVE', 409, 'وقّف المؤقت قبل إنهاء التصنيع.');
  const requiredStages = Array.isArray(order.accepted_scope?.stageNames) ? order.accepted_scope.stageNames : [];
  if (!requiredStages.length || requiredStages.some((stage) => !STAGES.has(stage))) {
    throw new DomainError('WORKSHOP_STAGE_SCOPE_REQUIRED', 409, 'الأدمن لازم يثبت مراحل التصنيع المطلوبة في النطاق المعتمد.');
  }
  for (const stage of requiredStages) {
    const latest = await tx.query(`SELECT action FROM stage_logs WHERE workshop_order_id=$1 AND stage_name=$2
      ORDER BY occurred_at DESC, id DESC LIMIT 1`, [actor.entityId, stage]);
    if (latest.rows[0]?.action !== 'completed') throw new DomainError('WORKSHOP_STAGES_INCOMPLETE', 409, 'فيه مراحل تصنيع لسه ما اتسجلش انتهاؤها.');
  }
  const updated = await tx.query("UPDATE workshop_orders SET status='ready',version=version+1 WHERE id=$1 AND status='in_progress' RETURNING version", [actor.entityId]);
  if (!updated.rows[0]) throw new DomainError('WORKSHOP_ORDER_STATE_CHANGED', 409, 'حالة أمر الورشة اتغيرت.');
  await audit(tx, actor, 'workshop.order.ready', { employeeId: actor.employeeId, completedStages: requiredStages });
  return Object.freeze({ status: 'applied', entityVersion: Number(updated.rows[0].version) });
}

export async function submitWorkshopExtraCost(tx, actor, request) {
  requireWorker(actor);
  if (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).some((key) => !['category', 'amountPiasters'].includes(key))
      || typeof request.category !== 'string' || request.category.trim().length < 2 || request.category.length > 80
      || !Number.isSafeInteger(request.amountPiasters) || request.amountPiasters < 0) {
    throw new DomainError('WORKSHOP_EXTRA_COST_INVALID', 400, 'بيانات المصروف الإضافي مش صالحة.');
  }
  await assignedOrder(tx, actor, { allowReady: true });
  await tx.query(`INSERT INTO order_extra_costs (id, workshop_order_id, category, amount_piasters, entered_by, occurred_at, operation_id)
    VALUES ($1,$2,$3,$4,$5,NOW(),$6)`, [randomUUID(), actor.entityId, request.category.trim(), request.amountPiasters, actor.userId, actor.operationId]);
  await audit(tx, actor, 'workshop.extra-cost.submitted', { category: request.category.trim(), amountPiasters: request.amountPiasters, pendingAdminReview: true }, 'order_extra_cost');
  return Object.freeze({ status: 'applied', entityVersion: 1 });
}

export async function approveWorkshopExtraCost(tx, actor, request) {
  requireEntity(actor, 'order_extra_cost');
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'finance.manage'
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.deviceId ?? '')
      || !['web', 'windows', 'admin-android'].includes(actor.appCode)) {
    throw new DomainError('WORKSHOP_FORBIDDEN', 403, 'اعتماد المصروفات الإضافية متاح للأدمن المالي المعتمد فقط.');
  }
  if (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).some((key) => !['extraCostId', 'customerSharePiasters', 'invoiceDate', 'dueDate'].includes(key))) {
    throw new DomainError('WORKSHOP_EXTRA_COST_INVALID', 400, 'بيانات اعتماد المصروف الإضافي مش صالحة.');
  }
  const extraCostId = request.extraCostId ?? actor.entityId;
  if (!UUID_RE.test(extraCostId ?? '') || extraCostId !== actor.entityId) {
    throw new DomainError('WORKSHOP_EXTRA_COST_INVALID', 400, 'معرّف المصروف الإضافي غير صالح.');
  }
  const customerSharePiasters = request.customerSharePiasters === undefined ? 0 : request.customerSharePiasters;
  if (!Number.isSafeInteger(customerSharePiasters) || customerSharePiasters < 0) {
    throw new DomainError('WORKSHOP_EXTRA_COST_INVALID', 400, 'نصيب العميل لازم يكون مبلغًا صحيحًا غير سالب.');
  }
  const invoiceDate = request.invoiceDate === undefined ? cairoToday() : validApprovalDate(request.invoiceDate, 'invoiceDate');
  const dueDate = request.dueDate === undefined || request.dueDate === null ? null : validApprovalDate(request.dueDate, 'dueDate');
  if (dueDate && dueDate < invoiceDate) {
    throw new DomainError('WORKSHOP_EXTRA_COST_DATE_INVALID', 400, 'تاريخ الاستحقاق ما ينفعش يسبق تاريخ الاعتماد.', { fieldNames: ['dueDate'] });
  }

  const costRes = await tx.query(`
    SELECT oec.id, oec.workshop_order_id, oec.category, oec.amount_piasters::text AS amount_piasters,
      oec.approved_by, oec.occurred_at,
      wo.display_number AS work_order_number, wo.status AS order_status,
      qv.id AS quote_version_id, q.id AS quotation_id, q.display_number AS quotation_number, q.client_id
    FROM order_extra_costs oec
    JOIN workshop_orders wo ON wo.id=oec.workshop_order_id
    JOIN quote_versions qv ON qv.id=wo.approved_quote_version_id
    JOIN quotations q ON q.id=qv.quotation_id
    WHERE oec.id=$1
    FOR UPDATE OF oec, wo
  `, [extraCostId]);
  const cost = costRes.rows[0];
  if (!cost) throw new DomainError('WORKSHOP_EXTRA_COST_NOT_FOUND', 404, 'المصروف الإضافي مش موجود.');
  const amountPiasters = Number(cost.amount_piasters);
  if (customerSharePiasters > amountPiasters) {
    throw new DomainError('WORKSHOP_EXTRA_COST_SPLIT_INVALID', 400, 'نصيب العميل ما ينفعش يزيد على قيمة المصروف الإضافي.');
  }
  if (cost.order_status === 'cancelled') {
    throw new DomainError('WORKSHOP_ORDER_CANCELLED', 409, 'أمر الورشة ملغي؛ مش ممكن اعتماد مصروف إضافي عليه.');
  }

  if (cost.approved_by) {
    const auditRes = await tx.query(`
      SELECT after_data FROM audit_log
      WHERE entity_type='order_extra_cost' AND entity_id=$1 AND action='workshop.extra-cost.approved'
      ORDER BY occurred_at DESC LIMIT 1
    `, [extraCostId]);
    const previous = auditRes.rows[0]?.after_data ?? {};
    const invoiceId = previous.additionalInvoiceId ?? null;
    let documentNumber = previous.additionalInvoiceDocumentNumber ?? null;
    if (invoiceId && !documentNumber) {
      const invoiceRes = await tx.query('SELECT document_number FROM invoices WHERE id=$1', [invoiceId]);
      documentNumber = invoiceRes.rows[0]?.document_number ?? null;
    }
    if (Number(previous.customerSharePiasters ?? 0) === customerSharePiasters) {
      const details = {
        status: 'applied', duplicate: true, entityVersion: 1, extraCostId,
        workOrderId: cost.workshop_order_id, workOrderNumber: cost.work_order_number,
        amountPiasters: Number(previous.amountPiasters ?? amountPiasters),
        companySharePiasters: Number(previous.companySharePiasters ?? amountPiasters - customerSharePiasters),
        customerSharePiasters: Number(previous.customerSharePiasters ?? customerSharePiasters),
        costLoadedPiasters: Number(previous.amountPiasters ?? amountPiasters),
        profitImpactPiasters: -(Number(previous.companySharePiasters ?? amountPiasters - customerSharePiasters)),
        additionalInvoiceId: invoiceId, additionalInvoiceDocumentNumber: documentNumber,
        additionalInvoicePdfPath: invoiceId ? `/api/v3/sales/invoices/${invoiceId}/pdf` : null
      };
      return Object.freeze({ ...details, details });
    }
    throw new DomainError('WORKSHOP_EXTRA_COST_ALREADY_APPROVED', 409, 'المصروف الإضافي معتمد بالفعل بتوزيع مختلف؛ اعمل تسوية منفصلة.');
  }

  const companySharePiasters = amountPiasters - customerSharePiasters;
  let additionalInvoiceId = null;
  let additionalInvoiceDocumentNumber = null;
  if (customerSharePiasters > 0) {
    const clientId = cost.client_id ?? await ensureWalkInClient(tx);
    if (!cost.client_id) await tx.query('UPDATE quotations SET client_id=$2 WHERE id=$1', [cost.quotation_id, clientId]);
    const invoice = await issueAutoNumberedSalesInvoice(tx, actor, {
      invoiceDate, dueDate, clientId,
      items: [{ description: `تكلفة إضافية معتمدة — ${cost.category}`, quantity: '1.0000', unitPricePiasters: customerSharePiasters }]
    }, {
      source: 'extra_cost',
      quotationId: cost.quotation_id,
      quoteVersionId: cost.quote_version_id,
      workOrderId: cost.workshop_order_id,
      extraCostId
    });
    additionalInvoiceId = invoice.invoiceId;
    additionalInvoiceDocumentNumber = invoice.documentNumber;
  }

  await tx.query('UPDATE order_extra_costs SET approved_by=$2 WHERE id=$1', [extraCostId, actor.userId]);
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, before_data, after_data)
    VALUES ($1,$2,$3,$4,'workshop.extra-cost.approved','order_extra_cost',$5,NOW(),$6::jsonb,$7::jsonb)
  `, [randomUUID(), actor.userId, actor.deviceId, actor.operationId, extraCostId,
    JSON.stringify({ approvedBy: null }),
    JSON.stringify({
      workOrderId: cost.workshop_order_id, amountPiasters,
      customerSharePiasters, companySharePiasters, costLoadedPiasters: amountPiasters,
      profitImpactPiasters: -companySharePiasters,
      additionalInvoiceId, additionalInvoiceDocumentNumber,
      invoiceIncreasePiasters: customerSharePiasters,
      costRecoveryFromCustomerPiasters: customerSharePiasters,
      chargeMode: customerSharePiasters === 0 ? 'company' : (companySharePiasters === 0 ? 'customer' : 'split')
    })]);
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
    VALUES ($1,$2,$3,$4,'workshop.order.cost-impact','workshop_order',$5,NOW(),$6::jsonb)
  `, [randomUUID(), actor.userId, actor.deviceId, actor.operationId, cost.workshop_order_id,
    JSON.stringify({
      extraCostId, amountPiasters, customerSharePiasters, companySharePiasters,
      profitImpactPiasters: -companySharePiasters, additionalInvoiceId
    })]);

  const details = {
    status: 'applied', duplicate: false, entityVersion: 1, extraCostId,
    workOrderId: cost.workshop_order_id, workOrderNumber: cost.work_order_number,
    amountPiasters, companySharePiasters, customerSharePiasters,
    costLoadedPiasters: amountPiasters,
    profitImpactPiasters: -companySharePiasters,
    chargeMode: customerSharePiasters === 0 ? 'company' : (companySharePiasters === 0 ? 'customer' : 'split'),
    additionalInvoiceId, additionalInvoiceDocumentNumber,
    additionalInvoicePdfPath: additionalInvoiceId ? `/api/v3/sales/invoices/${additionalInvoiceId}/pdf` : null
  };
  return Object.freeze({ ...details, details });
}

export async function confirmWorkshopDelivery(tx, actor, request) {
  requireAdmin(actor);
  if (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).some((key) => !['deliveredQuantity', 'customerAccepted'].includes(key))
      || typeof request.customerAccepted !== 'boolean') {
    throw new DomainError('WORKSHOP_DELIVERY_INVALID', 400, 'بيانات تأكيد التسليم مش صالحة.');
  }
  const quantity = typeof request.deliveredQuantity === 'number' ? String(request.deliveredQuantity) : request.deliveredQuantity;
  if (typeof quantity !== 'string' || !/^\d{1,10}(?:\.\d{1,4})?$/.test(quantity) || Number(quantity) < 0) {
    throw new DomainError('WORKSHOP_DELIVERY_INVALID', 400, 'كمية التسليم لازم تكون غير سالبة وبحد أقصى أربع منازل عشرية.');
  }
  const orderResult = await tx.query("SELECT id,status,responsible_employee_id FROM workshop_orders WHERE id=$1 FOR UPDATE", [actor.entityId]);
  const order = orderResult.rows[0];
  if (!order || order.status !== 'ready') throw new DomainError('WORKSHOP_ORDER_NOT_READY', 409, 'أمر الورشة لازم يكون جاهز قبل التسليم.');
  const deliveryId = randomUUID();
  await tx.query(`INSERT INTO deliveries (id, workshop_order_id, delivered_by, accepted_by, delivered_at, accepted_at, delivered_quantity, operation_id)
    VALUES ($1,$2,$3,$4,NOW(),CASE WHEN $5 THEN NOW() ELSE NULL END,$6,$7)`,
  [deliveryId, actor.entityId, actor.userId, request.customerAccepted ? actor.userId : null, request.customerAccepted, quantity, actor.operationId]);
  const updated = await tx.query("UPDATE workshop_orders SET status='delivered',version=version+1 WHERE id=$1 AND status='ready' RETURNING version", [actor.entityId]);
  if (!updated.rows[0]) throw new DomainError('WORKSHOP_ORDER_STATE_CHANGED', 409, 'حالة أمر الورشة اتغيرت.');
  await audit(tx, actor, 'workshop.order.delivered', { deliveryId, deliveredQuantity: quantity, customerAccepted: request.customerAccepted, paymentRecordedSeparately: true }, 'delivery');
  return Object.freeze({ status: 'applied', deliveryId, entityVersion: Number(updated.rows[0].version) });
}
