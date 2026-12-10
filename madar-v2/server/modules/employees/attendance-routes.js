import { Router } from 'express';
import { requestActorId } from '../actor.js';
import { asyncHandler, allowOnlyKeys, positiveId, requireObject } from '../http.js';
import { publishOperationsEvent } from '../operations-events.js';
import { requireFinanceOrAdmin } from '../auth/authorization.js';
import { db } from '../../database/connection.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import {
  clockInForEmployee,
  clockOutForEmployee,
  cancelDailyAttendance,
  getAttendanceBusinessDate,
  getAttendanceBusinessTimeZone,
  getOverdueAttendance,
  listOvertimeRequests,
  listPendingOvertime,
  reviewOvertime,
  reviewOvertimeRequest,
} from './attendance.js';
import {
  clockInForEmployeeNeon,
  clockOutForEmployeeNeon,
  cancelDailyAttendanceNeon,
  getAttendanceBusinessDateNeon,
  getAttendanceBusinessTimeZoneNeon,
  getEmployeeLinkedUserIdNeon,
  getOverdueAttendanceNeon,
  listOvertimeRequestsNeon,
  listPendingOvertimeNeon,
  reviewOvertimeNeon,
  reviewOvertimeRequestNeon,
} from './neon-attendance.js';

const router = Router();

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Administrator access is required.' });
    return;
  }
  next();
}

router.get('/pending-overtime', requireFinanceOrAdmin, asyncHandler(async (_req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json({ records: isNeonEnabled() ? await listPendingOvertimeNeon() : listPendingOvertime() });
}));

router.get('/overtime-requests', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  const status = req.query.status ?? 'pending';
  res.json({
    success: true,
    requests: isNeonEnabled() ? await listOvertimeRequestsNeon(status) : listOvertimeRequests(status),
  });
}));

router.post('/overtime-requests/:id/approve', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const body = requireObject(req.body ?? {});
  allowOnlyKeys(body, ['note']);
  const request = isNeonEnabled()
    ? await reviewOvertimeRequestNeon(req.params.id, 'approved', requestActorId(req), undefined, { note: body.note })
    : reviewOvertimeRequest(req.params.id, 'approved', requestActorId(req), undefined, { note: body.note });
  publishOperationsEvent('overtime.reviewed', {
    requestId: request.id,
    employeeId: request.employee_id,
    employeeName: request.employee_name,
    workDate: request.work_date,
    decision: 'approved',
    userId: request.requested_by,
    recipientUserIds: [Number(request.requested_by)],
  });
  res.set({ 'Cache-Control': 'private, no-store' });
  res.json({ success: true, request });
}));

router.post('/overtime-requests/:id/reject', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const body = requireObject(req.body ?? {});
  allowOnlyKeys(body, ['note']);
  const request = isNeonEnabled()
    ? await reviewOvertimeRequestNeon(req.params.id, 'rejected', requestActorId(req), undefined, { note: body.note })
    : reviewOvertimeRequest(req.params.id, 'rejected', requestActorId(req), undefined, { note: body.note });
  publishOperationsEvent('overtime.reviewed', {
    requestId: request.id,
    employeeId: request.employee_id,
    employeeName: request.employee_name,
    workDate: request.work_date,
    decision: 'rejected',
    userId: request.requested_by,
    recipientUserIds: [Number(request.requested_by)],
  });
  res.set({ 'Cache-Control': 'private, no-store' });
  res.json({ success: true, request });
}));

router.get('/today', requireAdmin, asyncHandler(async (_req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  const now = new Date();
  if (isNeonEnabled()) {
    res.json({
      date: await getAttendanceBusinessDateNeon(undefined, now),
      timeZone: await getAttendanceBusinessTimeZoneNeon(),
      asOf: now.toISOString(),
      overdue: await getOverdueAttendanceNeon(undefined, now),
    });
    return;
  }
  res.json({
    date: getAttendanceBusinessDate(undefined, now),
    timeZone: getAttendanceBusinessTimeZone(),
    asOf: now.toISOString(),
    overdue: getOverdueAttendance(undefined, now),
  });
}));

router.post('/mark', requireAdmin, asyncHandler(async (req, res) => {
  const body = requireObject(req.body);
  allowOnlyKeys(body, ['employeeId']);
  const employeeId = positiveId(body.employeeId, 'employeeId');
  const attendance = isNeonEnabled()
    ? await clockInForEmployeeNeon(employeeId, requestActorId(req))
    : clockInForEmployee(employeeId, requestActorId(req));
  publishOperationsEvent('attendance.changed', {
    employeeId: attendance.employee_id,
    workDate: attendance.work_date,
    actorId: requestActorId(req),
  });
  res.status(201).json({ success: true, attendance });
}));

router.post('/clock-out', requireAdmin, asyncHandler(async (req, res) => {
  const body = requireObject(req.body);
  allowOnlyKeys(body, ['employeeId', 'clockOutLocal', 'adminNote']);
  const employeeId = positiveId(body.employeeId, 'employeeId');
  const attendance = isNeonEnabled()
    ? await clockOutForEmployeeNeon(employeeId, requestActorId(req), undefined, {
        clockOutLocal: body.clockOutLocal,
        adminNote: body.adminNote,
      })
    : clockOutForEmployee(employeeId, requestActorId(req), undefined, {
        clockOutLocal: body.clockOutLocal,
        adminNote: body.adminNote,
      });
  publishOperationsEvent('attendance.changed', {
    employeeId: attendance.employee_id,
    workDate: attendance.work_date,
    actorId: requestActorId(req),
  });
  if (attendance.overtime_status === 'pending' && Number(attendance.overtime_hours) > 0) {
    publishOperationsEvent('overtime.pending', {
      employeeId: attendance.employee_id,
      employeeName: attendance.name,
      workDate: attendance.work_date,
      overtimeHours: Number(attendance.overtime_hours),
    });
  }
  res.json({ success: true, attendance });
}));

router.post('/cancel', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const body = requireObject(req.body);
  allowOnlyKeys(body, ['employeeId', 'workDate']);
  const employeeId = positiveId(body.employeeId, 'employeeId');
  const attendance = isNeonEnabled()
    ? await cancelDailyAttendanceNeon(employeeId, body.workDate, requestActorId(req))
    : cancelDailyAttendance(employeeId, body.workDate, requestActorId(req));
  const linkedUserId = isNeonEnabled()
    ? await getEmployeeLinkedUserIdNeon(attendance.employee_id)
    : db.prepare('SELECT user_id FROM employees WHERE id = ?').get(attendance.employee_id)?.user_id;
  publishOperationsEvent('attendance.changed', {
    employeeId: attendance.employee_id,
    workDate: attendance.work_date,
    action: 'cancelled',
    actorId: requestActorId(req),
    ...(linkedUserId ? { userId: Number(linkedUserId), recipientUserIds: [Number(linkedUserId)] } : {}),
  });
  res.json({ success: true, attendance });
}));

router.post('/:id/approve-overtime', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const attendance = isNeonEnabled()
    ? await reviewOvertimeNeon(req.params.id, 'approved', requestActorId(req))
    : reviewOvertime(req.params.id, 'approved', requestActorId(req));
  publishOperationsEvent('overtime.reviewed', { attendanceId: attendance.id, decision: 'approved' });
  res.json({ success: true, attendance });
}));

router.post('/:id/reject-overtime', requireFinanceOrAdmin, asyncHandler(async (req, res) => {
  const attendance = isNeonEnabled()
    ? await reviewOvertimeNeon(req.params.id, 'rejected', requestActorId(req))
    : reviewOvertime(req.params.id, 'rejected', requestActorId(req));
  publishOperationsEvent('overtime.reviewed', { attendanceId: attendance.id, decision: 'rejected' });
  res.json({ success: true, attendance });
}));

export default router;
