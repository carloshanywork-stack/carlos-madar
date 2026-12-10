import { Router } from 'express';
import { requestActorId } from '../actor.js';
import { db } from '../../database/connection.js';
import { queryOne } from '../../database/neon-connection.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import { requireAdmin, requireFinanceOrAdmin, requireRoles } from '../auth/authorization.js';
import { asyncHandler } from '../http.js';
import { publishOperationsEvent } from '../operations-events.js';
import { buildMonthlyAttendanceWorkbook } from './attendance-export.js';
import {
  createEmployee,
  createEmployeeAdvance,
  createPayrollAdjustment,
  deactivateEmployee,
  finalizePayroll, disbursePayroll, reconcilePayrollAdvances,
  getAttendance,
  getMonthlyAttendance,
  getPayroll,
  issueEmployeeTool,
  listEmployees,
  listEmployeeTools,
  returnEmployeeTool,
  saveAttendance,
  saveMonthlyAttendance,
  markAllPresent,
  updateEmployee,
} from './service.js';
import {
  createEmployeeAdvanceNeon,
  createEmployeeNeon,
  createPayrollAdjustmentNeon,
  deactivateEmployeeNeon,
  disbursePayrollNeon,
  finalizePayrollNeon,
  getAttendanceNeon,
  getMonthlyAttendanceNeon,
  getPayrollNeon,
  issueEmployeeToolNeon,
  listEmployeesNeon,
  listEmployeeToolsNeon,
  markAllPresentNeon,
  reconcilePayrollAdvancesNeon,
  returnEmployeeToolNeon,
  saveAttendanceNeon,
  saveMonthlyAttendanceNeon,
  updateEmployeeNeon,
} from './neon-employees.js';
import { revokeDailyAttendance } from './attendance.js';
import { getEmployeeLinkedUserIdNeon, revokeDailyAttendanceNeon } from './neon-attendance.js';

const router = Router();

router.get('/', asyncHandler(async (req, res) => {
  const includeAll = req.query.all === '1';
  const employees = isNeonEnabled()
    ? await listEmployeesNeon(req.query.department, undefined, {
      includeInactive: includeAll,
      includeLoginUsers: includeAll,
    })
    : listEmployees(req.query.department, undefined, {
      includeInactive: includeAll,
      includeLoginUsers: includeAll,
    });
  if (req.user?.role === 'admin') {
    res.json(employees);
    return;
  }
  res.json(employees.map((employee) => {
    const { base_salary_cents, monthly_salary_cents, daily_rate_cents, ...publicEmployee } = employee;
    return publicEmployee;
  }));
}));
router.post('/', requireAdmin, asyncHandler(async (req, res) => {
  const created = isNeonEnabled()
    ? await createEmployeeNeon(req.body, requestActorId(req))
    : createEmployee(req.body, requestActorId(req));
  res.status(201).json(created);
}));
router.patch('/:id', requireAdmin, asyncHandler(async (req, res) => {
  const updated = isNeonEnabled()
    ? await updateEmployeeNeon(req.params.id, req.body, requestActorId(req))
    : updateEmployee(req.params.id, req.body, requestActorId(req));
  res.json(updated);
}));
router.delete('/:id', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await deactivateEmployeeNeon(req.params.id, requestActorId(req))
    : deactivateEmployee(req.params.id, requestActorId(req));
  res.json(result);
}));

router.get('/attendance', asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await getAttendanceNeon(req.query.date) : getAttendance(req.query.date));
}));
router.get('/attendance/monthly', asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await getMonthlyAttendanceNeon(req.query.month) : getMonthlyAttendance(req.query.month));
}));
const requireAttendanceMutationAccess = requireRoles(
  ['admin', 'supervisor', 'operations'],
  'صلاحية المشرف أو العمليات أو مدير النظام مطلوبة لتعديل الحضور.',
);
const requireToolsMutationAccess = requireRoles(
  ['admin', 'operations', 'purchasing'],
  'صلاحية المشتريات أو العمليات أو مدير النظام مطلوبة لصرف أو إرجاع الأدوات.',
);

router.post('/attendance/monthly', requireAttendanceMutationAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await saveMonthlyAttendanceNeon(req.body, requestActorId(req))
    : saveMonthlyAttendance(req.body, requestActorId(req));
  publishOperationsEvent('attendance.changed', { month: result.month, actorId: requestActorId(req) });
  res.json(result);
}));
router.post('/attendance/mark-all-present', requireAttendanceMutationAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await markAllPresentNeon(req.body?.date, requestActorId(req))
    : markAllPresent(req.body?.date, requestActorId(req));
  publishOperationsEvent('attendance.changed', { workDate: result.date, actorId: requestActorId(req) });
  res.json(result);
}));
router.get('/attendance/export-monthly', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const month = req.query.month;
  const preloaded = isNeonEnabled() ? await getMonthlyAttendanceNeon(month) : null;
  const workbook = buildMonthlyAttendanceWorkbook(month, undefined, preloaded);
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="attendance-${month}.xlsx"; filename*=UTF-8''${encodeURIComponent(`كشف-الحضور-${month}.xlsx`)}`,
    'Cache-Control': 'private, no-store',
  }).send(workbook);
}));
router.post('/attendance', requireAttendanceMutationAccess, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await saveAttendanceNeon(req.body, requestActorId(req))
    : saveAttendance(req.body, requestActorId(req));
  publishOperationsEvent('attendance.changed', { workDate: req.body?.date, actorId: requestActorId(req) });
  res.json(result);
}));

router.post('/:id/attendance/revoke', requireAdmin, asyncHandler(async (req, res) => {
  const attendance = isNeonEnabled()
    ? await revokeDailyAttendanceNeon(req.params.id, requestActorId(req))
    : revokeDailyAttendance(req.params.id, requestActorId(req));
  const linkedUserId = isNeonEnabled()
    ? await getEmployeeLinkedUserIdNeon(attendance.employee_id)
    : db.prepare('SELECT user_id FROM employees WHERE id = ?').get(attendance.employee_id)?.user_id;
  publishOperationsEvent('attendance.changed', {
    employeeId: attendance.employee_id,
    workDate: attendance.work_date,
    action: 'revoked',
    actorId: requestActorId(req),
    ...(linkedUserId ? { userId: Number(linkedUserId), recipientUserIds: [Number(linkedUserId)] } : {}),
  });
  res.set({ 'Cache-Control': 'private, no-store' }).json({ success: true, attendance });
}));

router.get('/payroll', requireAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await getPayrollNeon(req.query.month) : getPayroll(req.query.month));
}));
router.post('/payroll/finalize', requireAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await finalizePayrollNeon(req.body, requestActorId(req)) : finalizePayroll(req.body, requestActorId(req)));
}));
router.post('/payroll/disburse', requireAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await disbursePayrollNeon(req.body, requestActorId(req)) : disbursePayroll(req.body, requestActorId(req)));
}));
router.post('/payroll/reconcile', requireAdmin, asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await reconcilePayrollAdvancesNeon(req.body, requestActorId(req)) : reconcilePayrollAdvances(req.body, requestActorId(req)));
}));
router.post('/:id/advances', requireAdmin, asyncHandler(async (req, res) => {
  const advance = isNeonEnabled()
    ? await createEmployeeAdvanceNeon(req.params.id, req.body, requestActorId(req))
    : createEmployeeAdvance(req.params.id, req.body, requestActorId(req));
  publishOperationsEvent('payroll.changed', { employeeId: Number(req.params.id), month: advance.month_year, actorId: requestActorId(req) });
  res.status(201).json(advance);
}));
router.post('/:id/payroll-adjustments', requireAdmin, asyncHandler(async (req, res) => {
  const adjustment = isNeonEnabled()
    ? await createPayrollAdjustmentNeon(req.params.id, req.body, requestActorId(req))
    : createPayrollAdjustment(req.params.id, req.body, requestActorId(req));
  publishOperationsEvent('payroll.changed', { employeeId: Number(req.params.id), month: adjustment.month_year, actorId: requestActorId(req) });
  res.status(201).json(adjustment);
}));

router.get('/:id/tools', asyncHandler(async (req, res) => {
  res.json(isNeonEnabled() ? await listEmployeeToolsNeon(req.params.id) : listEmployeeTools(req.params.id));
}));
router.post('/:id/tools', requireToolsMutationAccess, asyncHandler(async (req, res) => {
  const created = isNeonEnabled()
    ? await issueEmployeeToolNeon(req.params.id, req.body, requestActorId(req))
    : issueEmployeeTool(req.params.id, req.body, requestActorId(req));
  res.status(201).json(created);
}));
router.post('/tools/:toolId/return', requireToolsMutationAccess, asyncHandler(async (req, res) => {
  const returned = isNeonEnabled()
    ? await returnEmployeeToolNeon(req.params.toolId, requestActorId(req))
    : returnEmployeeTool(req.params.toolId, requestActorId(req));
  res.json(returned);
}));

export default router;
