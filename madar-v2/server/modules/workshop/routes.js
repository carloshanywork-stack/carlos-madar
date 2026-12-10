import { Router } from 'express';
import { db } from '../../database/connection.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import { recordAudit } from '../audit.js';
import { setOrderArchiveMonth } from '../archive-period.js';
import { requireAdmin, requireFinanceOrAdmin, requireRoles, requireSupervisorOrAdmin, isFinanceOrAdmin } from '../auth/authorization.js';
import { safeOriginalName, asyncHandler, HttpError } from '../http.js';
import { resolveStorageFile } from '../storage.js';
import { memoryUpload } from '../upload.js';
import { requestActorId } from '../actor.js';
import { requireWorkshopMutationAccess, requireProcurementMutationAccess } from '../auth/authorization.js';
import { financeAware as roleAware } from '../visibility.js';
import { getInvoice } from '../finance/invoices.service.js';
import { getInvoiceNeon } from '../finance/neon-invoices.js';
import {
  createWorkshopOrder,
  getWorkshopDesign,
  getWorkshopOrder,
  getWorkshopOrderTraveler,
  listWorkshopOrders,
  cancelProductionPreparation,
  saveWorkshopDesign,
  saveProductionPreparation,
  startWorkshopProduction,
  transitionWorkshopToDelivered,
  transitionWorkshopToReady,
} from './service.js';
import { getWorkshopOrderCosting, getWorkshopProfitabilitySummary } from './costing.js';
import { getWorkshopOrderCostingNeon, getWorkshopOrderTraceNeon } from './neon-costing.js';
import {
  createWorkshopOrderNeon,
  createWorkshopQuotationNeon,
  estimateWorkshopQuotationNeon,
  approveWorkshopQuotationNeon,
  rejectWorkshopQuotationNeon,
  convertWorkshopQuotationToOrderNeon,
  cancelWorkshopProductionPreparationNeon,
  confirmWorkshopCutPlanOffcutsNeon,
  confirmWorkshopCutPlanReturnsNeon,
  createWorkshopJobTemplateNeon,
  createWorkshopJobTemplateVersionNeon,
  createWorkshopRecipeNeon,
  createWorkshopRecipeVersionNeon,
  deactivateWorkshopJobTemplateNeon,
  deactivateWorkshopRecipeNeon,
  duplicateWorkshopJobTemplateNeon,
  duplicateWorkshopRecipeNeon,
  deliverWorkshopOrderNeon,
  downloadWorkshopDesignFileNeon,
  getWorkshopCostingRatesNeon,
  getWorkshopCutPlanOffcutStatusNeon,
  getWorkshopOrderNeon,
  getWorkshopOrderTravelerNeon,
  getWorkshopProfitabilitySummaryNeon,
  getWorkshopQuotationNeon,
  listTechnicianJobsNeon,
  listWorkshopJobTemplatesNeon,
  listWorkshopOrdersNeon,
  listWorkshopQuotationsNeon,
  listWorkshopRecipesNeon,
  logWorkshopStageActionNeon,
  markWorkshopOrderReadyNeon,
  setWorkshopArchiveMonthNeon,
  submitWorkshopOrderForQaNeon,
  submitWorkshopQualityInspectionNeon,
  saveWorkshopProductionPreparationNeon,
  startWorkshopProductionNeon,
  updateWorkshopCostingRatesNeon,
  uploadWorkshopDesignFileNeon,
} from './neon-workshop.js';
import { pgExecutor } from '../../database/neon-executor.js';
import {
  approveQuotation,
  calculateSignageJobEstimate,
  convertQuotationToWorkshopOrder,
  createQuotation,
  getQuotation,
  listQuotations,
  rejectQuotation,
} from './quotations.service.js';
import { calculateCutPlanning } from './cut-planning.service.js';
import {
  createWorkshopJobTemplate,
  createWorkshopJobTemplateVersion,
  createWorkshopRecipe,
  createWorkshopRecipeVersion,
  deactivateWorkshopJobTemplate,
  deactivateWorkshopRecipe,
  duplicateWorkshopJobTemplate,
  duplicateWorkshopRecipe,
  listWorkshopJobTemplates,
  listWorkshopRecipes,
} from './job-templates.service.js';
import { getWorkshopCostingRates, updateWorkshopCostingRates } from './piece-costing.service.js';
import {
  confirmWorkshopCutPlanOffcuts,
  confirmWorkshopCutPlanReturns,
  getWorkshopCutPlanOffcutStatus,
} from './cut-offcut-issue.service.js';
import {
  listTechnicianJobs,
  logStageAction,
  submitOrderQualityInspection,
} from './technician.service.js';
import {
  createPurchaseRequest,
  listPurchaseRequests,
  createPurchaseOrder,
  approvePurchaseOrder,
  readPurchaseOrder,
  listPurchaseOrders,
  createGoodsReceipt,
  readGoodsReceipt,
  listGoodsReceipts,
  getWorkshopOrderTrace,
  cashPurchase,
} from './procurement.service.js';
import {
  approvePurchaseOrderNeon,
  cashPurchaseNeon,
  createGoodsReceiptNeon,
  createPurchaseOrderNeon,
  createPurchaseRequestNeon,
  listGoodsReceiptsNeon,
  listPurchaseOrdersNeon,
  listPurchaseRequestsNeon,
  readGoodsReceiptNeon,
  readPurchaseOrderNeon,
} from './neon-procurement.js';

export function requireWorkshopOrFinanceAccess(req, res, next) {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication is required.' });
    return;
  }
  const role = req.user.role;
  const permissions = Array.isArray(req.user.permissions) ? req.user.permissions : [];
  if (
    role === 'admin' ||
    role === 'operations' ||
    isFinanceOrAdmin(req) ||
    permissions.includes('manage_finance') ||
    permissions.includes('manage_workshop')
  ) {
    next();
    return;
  }
  res.status(403).json({ error: 'صلاحية العمليات أو المالية أو مدير النظام مطلوبة للشراء النقدي المباشر.' });
}

const router = Router();
const designUpload = memoryUpload({
  maxBytes: 40 * 1024 * 1024,
  extensions: ['.dxf', '.cdr', '.ai', '.pdf'],
}).fields([
  { name: 'file', maxCount: 1 },
  { name: 'design', maxCount: 1 },
]);

router.get('/job-templates', asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) { res.json({ templates: await listWorkshopJobTemplatesNeon() }); return; }
  try {
    res.json({ templates: listWorkshopJobTemplates() });
  } catch (error) { next(error); }
}));

router.get('/job-templates/manage', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) { res.json({ templates: await listWorkshopJobTemplatesNeon({ includeInactive: true }) }); return; }
  try {
    res.json({ templates: listWorkshopJobTemplates({ includeInactive: true }) });
  } catch (error) { next(error); }
}));

router.post('/job-templates', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) { res.status(201).json(await createWorkshopJobTemplateNeon(req.body, requestActorId(req))); return; }
  try { res.status(201).json(createWorkshopJobTemplate(req.body, requestActorId(req))); }
  catch (error) { next(error); }
}));

router.post('/job-templates/:code/duplicate', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) { res.status(201).json(await duplicateWorkshopJobTemplateNeon(req.params.code, req.body, requestActorId(req))); return; }
  try { res.status(201).json(duplicateWorkshopJobTemplate(req.params.code, req.body, requestActorId(req))); }
  catch (error) { next(error); }
}));

router.post('/job-templates/:code/versions', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) { res.status(201).json(await createWorkshopJobTemplateVersionNeon(req.params.code, req.body, requestActorId(req))); return; }
  try { res.status(201).json(createWorkshopJobTemplateVersion(req.params.code, req.body, requestActorId(req))); }
  catch (error) { next(error); }
}));

router.post('/job-templates/:code/deactivate', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) { res.json(await deactivateWorkshopJobTemplateNeon(req.params.code, requestActorId(req))); return; }
  try { res.json(deactivateWorkshopJobTemplate(req.params.code, requestActorId(req))); }
  catch (error) { next(error); }
}));

const requireQuotationCreationAccess = requireRoles(
  ['admin', 'supervisor', 'operations', 'sales', 'finance', 'accountant'],
  'صلاحيات التسعير أو المبيعات أو العمليات أو الإدارة المالية مطلوبة لإنشاء عروض الأسعار.',
);
const requireQuotationDecisionAccess = requireRoles(
  ['admin', 'supervisor', 'operations', 'finance', 'accountant'],
  'صلاحيات الإدارة أو المشرف أو العمليات أو المالية مطلوبة لاعتماد أو رفض عروض الأسعار.',
);
const requireWorkshopExecutionAccess = requireRoles(
  ['admin', 'supervisor', 'operations', 'technician'],
  'صلاحية الورشة أو العمليات أو المشرف أو مدير النظام مطلوبة لتسجيل مراحل التشغيل.',
);
const requireWorkshopAnalyticsAccess = requireRoles(
  ['admin', 'supervisor', 'operations', 'finance', 'accountant'],
  'صلاحية المتابعة أو الإدارة مطلوبة لعرض تقارير وتكاليف أوامر الورشة.',
);

router.get('/costing-rates', asyncHandler(async (req, res, next) => {
  const rates = isNeonEnabled() ? await getWorkshopCostingRatesNeon() : getWorkshopCostingRates();
  res.json(roleAware(rates, req));
}));

router.put('/costing-rates', requireFinanceOrAdmin, asyncHandler(async (req, res, next) => {
  const rates = isNeonEnabled()
    ? await updateWorkshopCostingRatesNeon(req.body, requestActorId(req))
    : updateWorkshopCostingRates(req.body, requestActorId(req));
  res.json(roleAware(rates, req));
}));

router.get('/recipes', asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) { res.json({ recipes: await listWorkshopRecipesNeon() }); return; }
  try { res.json({ recipes: listWorkshopRecipes() }); }
  catch (error) { next(error); }
}));

router.get('/recipes/manage', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) { res.json({ recipes: await listWorkshopRecipesNeon({ includeInactive: true }) }); return; }
  try { res.json({ recipes: listWorkshopRecipes({ includeInactive: true }) }); }
  catch (error) { next(error); }
}));

router.post('/recipes', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) { res.status(201).json(await createWorkshopRecipeNeon(req.body, requestActorId(req))); return; }
  try { res.status(201).json(createWorkshopRecipe(req.body, requestActorId(req))); }
  catch (error) { next(error); }
}));

router.post('/recipes/:code/versions', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) { res.status(201).json(await createWorkshopRecipeVersionNeon(req.params.code, req.body, requestActorId(req))); return; }
  try { res.status(201).json(createWorkshopRecipeVersion(req.params.code, req.body, requestActorId(req))); }
  catch (error) { next(error); }
}));

router.post('/recipes/:code/duplicate', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) { res.status(201).json(await duplicateWorkshopRecipeNeon(req.params.code, req.body, requestActorId(req))); return; }
  try { res.status(201).json(duplicateWorkshopRecipe(req.params.code, req.body, requestActorId(req))); }
  catch (error) { next(error); }
}));

router.post('/recipes/:code/deactivate', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) { res.json(await deactivateWorkshopRecipeNeon(req.params.code, requestActorId(req))); return; }
  try { res.json(deactivateWorkshopRecipe(req.params.code, requestActorId(req))); }
  catch (error) { next(error); }
}));

// --- Quotations & Product Cost Calculator ---
router.get('/quotations', (req, res, next) => {
  try {
    const result = isNeonEnabled()
      ? listWorkshopQuotationsNeon(req.query)
      : listQuotations(undefined, req.query);
    Promise.resolve(result).then((rows) => res.json(roleAware(rows, req))).catch(next);
  } catch (error) {
    next(error);
  }
});

router.post('/quotations/estimate-preview', asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    res.json(roleAware(await estimateWorkshopQuotationNeon(req.body), req));
    return;
  }
  const result = calculateSignageJobEstimate(
    req.body.productType,
    req.body.specifications,
    req.body.targetMargin,
    {
      pricingMode: req.body.pricingMode,
      manualNetSalePriceCents: req.body.manualNetSalePriceCents,
      cutPlan: req.body.cutPlan,
      calculator: req.body.calculator,
      salesTaxRateBps: req.body.salesTaxRateBps,
      clientId: req.body.clientId,
    },
  );
  res.json(roleAware(result, req));
}));

router.post('/cut-plan/preview', (req, res, next) => {
  try {
    // Pure deterministic calculation; no reservations, movements, invoices, or audit rows are written.
    res.json(roleAware(calculateCutPlanning(req.body ?? {}), req));
  } catch (error) {
    next(error);
  }
});

router.post('/quotations', requireQuotationCreationAccess, (req, res, next) => {
  if (isNeonEnabled()) { createWorkshopQuotationNeon(req.body, requestActorId(req)).then((value) => res.status(201).json(roleAware(value, req))).catch(next); return; }
  try {
    res.status(201).json(roleAware(createQuotation(req.body, requestActorId(req)), req));
  } catch (error) {
    next(error);
  }
});

router.get('/quotations/:id', (req, res, next) => {
  try {
    const result = isNeonEnabled() ? getWorkshopQuotationNeon(req.params.id) : getQuotation(req.params.id);
    Promise.resolve(result).then((quotation) => res.json(roleAware(quotation, req))).catch(next);
  } catch (error) {
    next(error);
  }
});

router.post('/quotations/:id/approve', requireQuotationDecisionAccess, (req, res, next) => {
  if (isNeonEnabled()) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const unknown = Object.keys(body).find((key) => !['cutPlan', 'overrideReason', 'cutPlanOverrideReason', 'taxRateBps'].includes(key));
    if (unknown) { next(new HttpError(400, `Unsupported approval field: ${unknown}.`)); return; }
    approveWorkshopQuotationNeon(req.params.id, { ...body, overrideReason: body.overrideReason ?? body.cutPlanOverrideReason }, requestActorId(req))
      .then((value) => res.json(roleAware(value, req))).catch(next);
    return;
  }
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const unknown = Object.keys(body).find((key) => !['cutPlan', 'overrideReason', 'cutPlanOverrideReason', 'taxRateBps'].includes(key));
    if (unknown) throw new HttpError(400, `Unsupported approval field: ${unknown}.`);
    res.json(roleAware(approveQuotation(req.params.id, {
      actorId: requestActorId(req),
      cutPlan: body.cutPlan,
      overrideReason: body.overrideReason ?? body.cutPlanOverrideReason,
      taxRateBps: body.taxRateBps,
    }), req));
  } catch (error) {
    next(error);
  }
});

router.post('/quotations/:id/reject', requireQuotationDecisionAccess, (req, res, next) => {
  if (isNeonEnabled()) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const unknown = Object.keys(body).find((key) => !['reason'].includes(key));
    if (unknown) { next(new HttpError(400, `Unsupported rejection field: ${unknown}.`)); return; }
    rejectWorkshopQuotationNeon(req.params.id, { reason: body.reason }, requestActorId(req))
      .then((value) => res.json(roleAware(value, req))).catch(next);
    return;
  }
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const unknown = Object.keys(body).find((key) => !['reason'].includes(key));
    if (unknown) throw new HttpError(400, `Unsupported rejection field: ${unknown}.`);
    res.json(roleAware(rejectQuotation(req.params.id, {
      reason: body.reason,
      actorId: requestActorId(req),
    }), req));
  } catch (error) {
    next(error);
  }
});

router.post('/quotations/:id/convert-to-order', requireWorkshopMutationAccess, (req, res, next) => {
  if (isNeonEnabled()) {
    convertWorkshopQuotationToOrderNeon(req.params.id, req.body, requestActorId(req))
      .then((result) => res.status(result.alreadyConverted ? 200 : 201).json(roleAware(result, req))).catch(next);
    return;
  }
  try {
    const result = convertQuotationToWorkshopOrder(req.params.id, req.body, requestActorId(req));
    res.status(result.alreadyConverted ? 200 : 201).json(roleAware(result, req));
  } catch (error) {
    next(error);
  }
});

router.post('/orders/convert', requireWorkshopMutationAccess, (req, res, next) => {
  if (isNeonEnabled()) {
    const quotationId = req.body?.quotationId ?? req.body?.quotation_id;
    convertWorkshopQuotationToOrderNeon(quotationId, req.body, requestActorId(req))
      .then((result) => res.status(result.alreadyConverted ? 200 : 201).json(roleAware(result, req))).catch(next);
    return;
  }
  try {
    const quotationId = req.body?.quotationId ?? req.body?.quotation_id;
    const result = convertQuotationToWorkshopOrder(quotationId, req.body, requestActorId(req));
    res.status(result.alreadyConverted ? 200 : 201).json(roleAware(result, req));
  } catch (error) {
    next(error);
  }
});

// --- Technician Workbench Endpoints ---
router.get('/technician/jobs', asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    res.json(roleAware(await listTechnicianJobsNeon(req.user), req));
    return;
  }
  try {
    res.json(roleAware(listTechnicianJobs(req.user), req));
  } catch (error) {
    throw error;
  }
}));

router.post('/orders/:id/stage-log', requireWorkshopExecutionAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    if (req.user?.role === 'technician') {
      const employee = await pgExecutor.queryOne('SELECT id FROM employees WHERE user_id = $1 AND active = 1 AND deleted_at IS NULL', [req.user.id]);
      const assigned = employee && await pgExecutor.queryOne(
        'SELECT 1 FROM workshop_order_technicians WHERE order_id = $1 AND employee_id = $2', [req.params.id, employee.id],
      );
      if (!assigned) throw new HttpError(403, 'Technicians can only log time for assigned jobs.');
    }
    res.status(201).json(roleAware(await logWorkshopStageActionNeon(req.params.id, req.user, req.body), req));
    return;
  }
  try {
    if (req.user && req.user.role === 'technician') {
      const emp = db.prepare('SELECT id FROM employees WHERE user_id = ? AND active = 1 AND deleted_at IS NULL').get(req.user.id);
      if (!emp) {
        res.status(403).json({ error: 'User is not registered as an active workshop employee.' });
        return;
      }
      const isAssigned = db.prepare('SELECT 1 FROM workshop_order_technicians WHERE order_id = ? AND employee_id = ?').get(req.params.id, emp.id);
      if (!isAssigned) {
        res.status(403).json({ error: 'Technicians can only log time for assigned jobs.' });
        return;
      }
    }
    res.status(201).json(roleAware(logStageAction(req.params.id, req.user, req.body), req));
  } catch (error) {
    throw error;
  }
}));

router.post('/orders/:id/qa-submit', requireWorkshopExecutionAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    res.json(await submitWorkshopOrderForQaNeon(req.params.id, req.user, req.body));
    return;
  }
  try {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication is required.' });
      return;
    }
    const orderId = Number(req.params.id);
    const order = db.prepare('SELECT id, order_code, status, production_gate_version, production_started_at FROM workshop_orders WHERE id = ? AND deleted_at IS NULL').get(orderId);
    if (!order) {
      res.status(404).json({ error: 'Workshop order was not found.' });
      return;
    }
    if (order.production_gate_version === 1 && !order.production_started_at) {
      res.status(409).json({ error: 'Workshop order is waiting for production readiness.' });
      return;
    }
    if (order.status !== 'in_production') {
      res.status(409).json({ error: 'Only workshop orders in production can be submitted for quality inspection.' });
      return;
    }

    let employeeId = null;
    let hourlyRateCents = 10000;
    if (req.user.role === 'technician') {
      const emp = db.prepare('SELECT id, base_salary_cents FROM employees WHERE user_id = ? AND active = 1 AND deleted_at IS NULL').get(req.user.id);
      if (!emp) {
        res.status(403).json({ error: 'User is not registered as an active workshop employee.' });
        return;
      }
      const isAssigned = db.prepare('SELECT 1 FROM workshop_order_technicians WHERE order_id = ? AND employee_id = ?').get(orderId, emp.id);
      if (!isAssigned) {
        res.status(403).json({ error: 'Technicians can only submit QA for assigned jobs.' });
        return;
      }
      employeeId = emp.id;
      if (emp.base_salary_cents > 0) hourlyRateCents = Math.round(emp.base_salary_cents / 208);
    } else {
      const emp = db.prepare("SELECT id, base_salary_cents FROM employees WHERE (user_id = ? OR department = 'Workshop') AND active = 1 AND deleted_at IS NULL LIMIT 1").get(req.user.id);
      if (emp) {
        employeeId = emp.id;
        if (emp.base_salary_cents > 0) hourlyRateCents = Math.round(emp.base_salary_cents / 208);
      }
    }

    const notes = req.body?.notes ? String(req.body.notes).slice(0, 1000) : 'تم إرسال الأمر لفحص الجودة النهائي';

    if (employeeId) {
      db.prepare(`
        INSERT INTO workshop_stage_logs
          (order_id, employee_id, stage_name, action, duration_minutes, technician_hourly_rate_cents, notes)
        VALUES (?, ?, 'qa_inspection', 'complete', 0, ?, ?)
      `).run(orderId, employeeId, hourlyRateCents, notes);
    }

    recordAudit({
      database: db,
      actorId: req.user.id,
      action: 'qa_submit',
      entityType: 'workshop_order',
      entityId: orderId,
      newValues: { order_id: orderId, notes },
    });

    res.json({
      success: true,
      orderId,
      orderCode: order.order_code,
      status: order.status,
      message: 'تم إرسال الأمر بنجاح لمراجعة واعتماد الجودة.',
    });
  } catch (error) {
    throw error;
  }
}));

router.post('/orders/:id/qa-review', requireSupervisorOrAdmin, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    res.json(roleAware(await submitWorkshopQualityInspectionNeon(req.params.id, req.user, req.body), req));
    return;
  }
  try {
    if (req.user && req.user.role === 'technician') {
      res.status(403).json({ error: 'Technicians cannot approve quality inspections; supervisor or admin access required.' });
      return;
    }
    res.json(roleAware(submitOrderQualityInspection(req.params.id, req.user, req.body), req));
  } catch (error) {
    throw error;
  }
}));

// --- Existing Workshop Orders ---
router.get('/orders', asyncHandler(async (req, res, next) => {
  if (req.user && req.user.role === 'technician') {
    res.status(403).json({ error: 'Technicians can only access assigned jobs via /api/workshop/technician/jobs.' });
    return;
  }
  const orders = isNeonEnabled()
    ? await listWorkshopOrdersNeon(req.query.status, undefined, { month: req.query.month })
    : listWorkshopOrders(req.query.status, undefined, { month: req.query.month });
  res.json(roleAware(orders, req));
}));

router.patch('/orders/:id/archive-month', requireAdmin, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    res.json(await setWorkshopArchiveMonthNeon(req.params.id, req.body, requestActorId(req)));
    return;
  }
  try { res.json(setOrderArchiveMonth('workshop', req.params.id, req.body, requestActorId(req))); }
  catch (error) { throw error; }
}));

router.post('/orders', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    res.status(201).json(roleAware(await createWorkshopOrderNeon(req.body, requestActorId(req)), req));
    return;
  }
  try {
    res.status(201).json(roleAware(createWorkshopOrder(req.body, requestActorId(req)), req));
  } catch (error) {
    throw error;
  }
}));

router.post('/orders/:id/designs', requireWorkshopMutationAccess, designUpload, asyncHandler(async (req, res, next) => {
  const files = [...(req.files?.file ?? []), ...(req.files?.design ?? [])];
  if (files.length !== 1) {
    res.status(400).json({ error: 'Upload exactly one vector file using the file field.' });
    return;
  }
  const result = isNeonEnabled()
    ? await uploadWorkshopDesignFileNeon(req.params.id, files[0], requestActorId(req))
    : await saveWorkshopDesign(req.params.id, files[0], requestActorId(req));
  res.status(201).json(result);
}));

router.put('/orders/:id/production-preparation', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    res.json(roleAware(await saveWorkshopProductionPreparationNeon(req.params.id, req.body, requestActorId(req)), req));
    return;
  }
  try {
    res.json(roleAware(saveProductionPreparation(req.params.id, req.body, requestActorId(req)), req));
  } catch (error) {
    throw error;
  }
}));

router.post('/orders/:id/start-production', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    res.json(roleAware(await startWorkshopProductionNeon(req.params.id, requestActorId(req)), req));
    return;
  }
  try {
    res.json(roleAware(startWorkshopProduction(req.params.id, requestActorId(req)), req));
  } catch (error) {
    throw error;
  }
}));

router.post('/orders/:id/cancel-production-preparation', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    res.json(roleAware(await cancelWorkshopProductionPreparationNeon(req.params.id, requestActorId(req)), req));
    return;
  }
  try {
    res.json(roleAware(cancelProductionPreparation(req.params.id, requestActorId(req)), req));
  } catch (error) {
    throw error;
  }
}));

router.get('/orders/:id/cut-plan-offcuts', asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    if (req.user?.role === 'technician') {
      const employee = await pgExecutor.queryOne('SELECT id FROM employees WHERE user_id = $1 AND active = 1 AND deleted_at IS NULL', [req.user.id]);
      const assigned = employee && await pgExecutor.queryOne(
        'SELECT 1 FROM workshop_order_technicians WHERE order_id = $1 AND employee_id = $2', [req.params.id, employee.id],
      );
      if (!assigned) throw new HttpError(403, 'Technicians can only access their assigned jobs.');
    }
    res.json(await getWorkshopCutPlanOffcutStatusNeon(req.params.id));
    return;
  }
  try {
    if (req.user?.role === 'technician') {
      const employee = db.prepare('SELECT id FROM employees WHERE user_id = ? AND active = 1 AND deleted_at IS NULL').get(req.user.id);
      const assigned = employee && db.prepare('SELECT 1 FROM workshop_order_technicians WHERE order_id = ? AND employee_id = ?')
        .get(req.params.id, employee.id);
      if (!assigned) {
        res.status(403).json({ error: 'Technicians can only access their assigned jobs.' });
        return;
      }
    }
    res.json(getWorkshopCutPlanOffcutStatus(req.params.id));
  } catch (error) {
    throw error;
  }
}));

router.post('/orders/:id/confirm-cut-plan-offcuts', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    res.json(await confirmWorkshopCutPlanOffcutsNeon(req.params.id, requestActorId(req)));
    return;
  }
  try {
    res.json(confirmWorkshopCutPlanOffcuts(req.params.id, requestActorId(req)));
  } catch (error) {
    throw error;
  }
}));

router.post('/orders/:id/confirm-cut-plan-returns', requireWorkshopMutationAccess, (req, res, next) => {
  if (isNeonEnabled()) { confirmWorkshopCutPlanReturnsNeon(req.params.id, req.body, requestActorId(req)).then((value) => res.json(value)).catch(next); return; }
  try {
    res.json(roleAware(confirmWorkshopCutPlanReturns(req.params.id, req.body, requestActorId(req)), req));
  } catch (error) {
    next(error);
  }
});

router.post('/orders/:id/ready', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    res.json(roleAware(await markWorkshopOrderReadyNeon(req.params.id, req.body, requestActorId(req)), req));
    return;
  }
  try {
    res.json(roleAware(transitionWorkshopToReady(req.params.id, req.body, requestActorId(req)), req));
  } catch (error) {
    throw error;
  }
}));

router.post('/orders/:id/deliver', requireWorkshopMutationAccess, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    res.json(roleAware(await deliverWorkshopOrderNeon(req.params.id, req.body, requestActorId(req)), req));
    return;
  }
  try {
    res.json(roleAware(transitionWorkshopToDelivered(req.params.id, req.body, requestActorId(req)), req));
  } catch (error) {
    throw error;
  }
}));

router.get('/designs/:fileId/download', asyncHandler(async (req, res, next) => {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication is required to download design files.' });
    return;
  }
  if (isNeonEnabled()) {
    const metadata = await pgExecutor.queryOne('SELECT id, order_id, original_name FROM workshop_design_files WHERE id = $1', [req.params.fileId]);
    if (!metadata) throw new HttpError(404, 'Design file was not found.');
    if (req.user.role === 'technician') {
      const employee = await pgExecutor.queryOne(
        'SELECT id FROM employees WHERE user_id = $1 AND active = 1 AND deleted_at IS NULL', [req.user.id],
      );
      const assigned = employee && await pgExecutor.queryOne(
        'SELECT 1 FROM workshop_order_technicians WHERE order_id = $1 AND employee_id = $2', [metadata.order_id, employee.id],
      );
      if (!assigned) throw new HttpError(403, 'Technicians can only download drawings for assigned jobs.');
    }
    const file = await downloadWorkshopDesignFileNeon(req.params.fileId);
    res.set('X-Content-Type-Options', 'nosniff');
    res.attachment(safeOriginalName(file.original_name));
    res.send(file.buffer);
    return;
  }
  const file = getWorkshopDesign(req.params.fileId);
  if (req.user.role === 'technician') {
    const emp = db.prepare('SELECT id FROM employees WHERE user_id = ? AND active = 1 AND deleted_at IS NULL').get(req.user.id);
    if (!emp) {
      res.status(403).json({ error: 'User is not registered as an active workshop employee.' });
      return;
    }
    const isAssigned = db.prepare('SELECT 1 FROM workshop_order_technicians WHERE order_id = ? AND employee_id = ?').get(file.order_id, emp.id);
    if (!isAssigned) {
      res.status(403).json({ error: 'Technicians can only download drawings for assigned jobs.' });
      return;
    }
  }
  const absolutePath = await resolveStorageFile(file.stored_path);
  res.set('X-Content-Type-Options', 'nosniff');
  res.download(absolutePath, safeOriginalName(file.original_name), (error) => {
    if (error && !res.headersSent) next(error);
  });
}));

router.get('/profitability', requireWorkshopAnalyticsAccess, asyncHandler(async (req, res, next) => {
  const summary = isNeonEnabled()
    ? await getWorkshopProfitabilitySummaryNeon()
    : getWorkshopProfitabilitySummary();
  res.json(roleAware(summary, req));
}));

router.get('/orders/:id/costing', requireWorkshopAnalyticsAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled() ? await getWorkshopOrderCostingNeon(req.params.id) : getWorkshopOrderCosting(req.params.id);
  res.json(roleAware(result, req));
}));

router.get('/orders/:id/trace', requireWorkshopAnalyticsAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled() ? await getWorkshopOrderTraceNeon(req.params.id) : getWorkshopOrderTrace(req.params.id);
  res.json(roleAware(result, req));
}));

router.get('/orders/:id/traveler', (req, res, next) => {
  try {
    if (isNeonEnabled()) {
      getWorkshopOrderTravelerNeon(req.params.id).then((traveler) => {
        if (req.user?.role === 'technician') {
          return pgExecutor.queryOne('SELECT id FROM employees WHERE user_id=$1 AND active=1 AND deleted_at IS NULL', [req.user.id])
            .then((employee) => employee && pgExecutor.queryOne('SELECT 1 FROM workshop_order_technicians WHERE order_id=$1 AND employee_id=$2', [req.params.id, employee.id]))
            .then((assigned) => {
              if (!assigned) return res.status(403).json({ error: 'Technicians can only access the traveler for their assigned jobs.' });
              return res.json(traveler);
            });
        }
        return res.json(traveler);
      }).catch(next);
      return;
    }
    if (req.user?.role === 'technician') {
      const employee = db.prepare('SELECT id FROM employees WHERE user_id = ? AND active = 1 AND deleted_at IS NULL').get(req.user.id);
      const assigned = employee && db.prepare('SELECT 1 FROM workshop_order_technicians WHERE order_id = ? AND employee_id = ?')
        .get(req.params.id, employee.id);
      if (!assigned) {
        res.status(403).json({ error: 'Technicians can only access the traveler for their assigned jobs.' });
        return;
      }
    }
    res.json(getWorkshopOrderTraveler(req.params.id));
  } catch (error) {
    next(error);
  }
});

// --- Procurement & Goods Receipts ---
router.post('/procurement/requests', requireProcurementMutationAccess, (req, res, next) => {
  if (isNeonEnabled()) { createPurchaseRequestNeon(req.body, requestActorId(req)).then((value) => res.status(201).json(value)).catch(next); return; }
  try {
    res.status(201).json(createPurchaseRequest(req.body, requestActorId(req)));
  } catch (error) {
    next(error);
  }
});

router.get('/procurement/requests', (req, res, next) => {
  if (isNeonEnabled()) { listPurchaseRequestsNeon(req.query).then((value) => res.json(value)).catch(next); return; }
  try {
    res.json(listPurchaseRequests(req.query));
  } catch (error) {
    next(error);
  }
});

router.post('/procurement/orders', requireProcurementMutationAccess, (req, res, next) => {
  if (isNeonEnabled()) { createPurchaseOrderNeon(req.body, requestActorId(req)).then((value) => res.status(201).json(value)).catch(next); return; }
  try {
    res.status(201).json(createPurchaseOrder(req.body, requestActorId(req)));
  } catch (error) {
    next(error);
  }
});

router.get('/procurement/orders', (req, res, next) => {
  if (isNeonEnabled()) { listPurchaseOrdersNeon(req.query).then((value) => res.json(value)).catch(next); return; }
  try {
    res.json(listPurchaseOrders(req.query));
  } catch (error) {
    next(error);
  }
});

router.get('/procurement/orders/:id', (req, res, next) => {
  if (isNeonEnabled()) { readPurchaseOrderNeon(req.params.id).then((value) => res.json(value)).catch(next); return; }
  try {
    res.json(readPurchaseOrder(req.params.id));
  } catch (error) {
    next(error);
  }
});

router.post('/procurement/orders/:id/approve', requireProcurementMutationAccess, (req, res, next) => {
  if (isNeonEnabled()) { approvePurchaseOrderNeon(req.params.id, requestActorId(req)).then((value) => res.json(value)).catch(next); return; }
  try {
    res.json(approvePurchaseOrder(req.params.id, requestActorId(req)));
  } catch (error) {
    next(error);
  }
});

router.post('/procurement/receipts', requireProcurementMutationAccess, (req, res, next) => {
  if (isNeonEnabled()) { createGoodsReceiptNeon(req.body, requestActorId(req)).then((value) => res.status(201).json(value)).catch(next); return; }
  try {
    res.status(201).json(createGoodsReceipt(req.body, requestActorId(req)));
  } catch (error) {
    next(error);
  }
});

router.get('/procurement/receipts', (req, res, next) => {
  if (isNeonEnabled()) { listGoodsReceiptsNeon(req.query).then((value) => res.json(value)).catch(next); return; }
  try {
    res.json(listGoodsReceipts(req.query));
  } catch (error) {
    next(error);
  }
});

router.get('/procurement/receipts/:id', (req, res, next) => {
  if (isNeonEnabled()) { readGoodsReceiptNeon(req.params.id).then((value) => res.json(value)).catch(next); return; }
  try {
    res.json(readGoodsReceipt(req.params.id));
  } catch (error) {
    next(error);
  }
});

router.post('/procurement/cash-purchase', requireWorkshopOrFinanceAccess, (req, res, next) => {
  if (isNeonEnabled()) { cashPurchaseNeon(req.body, requestActorId(req)).then((value) => res.status(201).json(value)).catch(next); return; }
  try {
    res.status(201).json(cashPurchase(req.body, requestActorId(req)));
  } catch (error) {
    next(error);
  }
});

router.get('/orders/:id/invoice', requireFinanceOrAdmin, asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    const order = await pgExecutor.queryOne('SELECT sales_invoice_id FROM workshop_orders WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (!order.sales_invoice_id) throw new HttpError(404, 'No invoice is linked to this workshop order.');
    res.json(await getInvoiceNeon(order.sales_invoice_id));
    return;
  }
  try {
    const order = db.prepare('SELECT sales_invoice_id FROM workshop_orders WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (!order.sales_invoice_id) throw new HttpError(404, 'No invoice is linked to this workshop order.');
    res.json(getInvoice(order.sales_invoice_id));
  } catch (error) { throw error; }
}));

router.get('/orders/:id', asyncHandler(async (req, res, next) => {
  if (isNeonEnabled()) {
    if (req.user?.role === 'technician') {
      const employee = await pgExecutor.queryOne(
        'SELECT id FROM employees WHERE user_id = $1 AND active = 1 AND deleted_at IS NULL', [req.user.id],
      );
      const assigned = employee && await pgExecutor.queryOne(
        'SELECT 1 FROM workshop_order_technicians WHERE order_id = $1 AND employee_id = $2', [req.params.id, employee.id],
      );
      if (!assigned) throw new HttpError(403, 'Technicians can only access their assigned jobs.');
    }
    res.json(roleAware(await getWorkshopOrderNeon(req.params.id), req));
    return;
  }
  try {
    if (req.user && req.user.role === 'technician') {
      const emp = db.prepare('SELECT id FROM employees WHERE user_id = ? AND active = 1 AND deleted_at IS NULL').get(req.user.id);
      if (!emp) {
        res.status(403).json({ error: 'User is not registered as an active workshop employee.' });
        return;
      }
      const isAssigned = db.prepare('SELECT 1 FROM workshop_order_technicians WHERE order_id = ? AND employee_id = ?').get(req.params.id, emp.id);
      if (!isAssigned) {
        res.status(403).json({ error: 'Technicians can only access their assigned jobs.' });
        return;
      }
    }
    res.json(roleAware(getWorkshopOrder(req.params.id), req));
  } catch (error) {
    next(error);
  }
}));

export default router;
