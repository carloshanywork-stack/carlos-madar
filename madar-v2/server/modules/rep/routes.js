import { Router } from 'express';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import rateLimit from 'express-rate-limit';
import { env } from '../../config/env.js';
import { db } from '../../database/connection.js';
import { asyncHandler, allowOnlyKeys, HttpError, requireObject, requireText } from '../http.js';
import { diskUploadMany, memoryUpload } from '../upload.js';
import { ensureStorageDirectory, removeStorageFile } from '../storage.js';
import { getOperationsReplayCursor, getOperationsReplayCursorNeon, getOperationsEventsAfter, getOperationsEventsAfterNeon, publishOperationsEvent, subscribeOperationsEvents } from '../operations-events.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import { getRepMaintenanceCustodyNeon, syncRepMaintenanceCustodyNeon } from './neon-custody.js';
import { syncRepVisitNeon } from './neon-visit-sync.js';
import { claimRepMachineWorkNeon, getRepVisitReviewStatusNeon, listRepLocationConfirmationsNeon,
  releaseRepMachineWorkNeon } from './neon-route.js';
import { confirmRepMachineLocationNeon, getRepMachineLocationChangeEvidenceNeon,
  listRepMachineLocationChangeRequestsNeon, submitRepMachineLocationChangeNeon } from './neon-location.js';
import { submitRepMachineCorrectionNeon } from './neon-machine-corrections.js';
import { loginRateLimiter } from '../auth/login-rate-limit.js';
import { getOfflineMapPackCatalog, getOfflineMapPackManifest, readOfflineMapPackTile } from '../supervisor/offline-map-packs.js';
import {
  clockInForRep,
  clockOutForRep,
  getTodayAttendanceForRep,
  recordRepMockLocationAttempt,
  requestOvertimeForRep,
  cancelOvertimeRequestForRep,
  syncRepAttendanceAction,
} from '../employees/attendance.js';
import {
  clockInForRepNeon,
  clockOutForRepNeon,
  getTodayAttendanceForRepNeon,
  recordRepMockLocationAttemptNeon,
  requestOvertimeForRepNeon,
  cancelOvertimeRequestForRepNeon,
  syncRepAttendanceActionNeon,
} from '../employees/neon-attendance.js';
import {
  enrollNativeDeviceSession,
  rotateNativeDeviceSession,
  revokeDeviceSession,
} from '../auth/device-session.js';
import {
  enrollNativeDeviceSessionNeon,
  rotateNativeDeviceSessionNeon,
  revokeDeviceSessionNeon,
} from '../auth/neon-device-session.js';
import {
  authenticateRepUser,
  authCookieOptions,
  REP_ACCOUNT_DISABLED_MESSAGE,
  requireActiveRep,
  requireAuthentication,
} from '../auth/service.js';
import { authenticateRepUserNeon } from '../auth/neon-service.js';
import {
  claimRepMachineWork,
  releaseRepMachineWork,
  getRepFaultReasons,
  getRepTodayRoute,
  getRepVisitReviewStatus,
  confirmRepMachineLocation,
  recordRepDeviceHeartbeat,
  listLocationConfirmations,
  submitRepMachineLocationChange,
  listRepMachineLocationChangeRequests,
  getMyRepMachineLocationChangeEvidence,
  requireRepUsername,
  submitRepMachineCorrection,
  syncRepLocationPing,
  syncRepTracking,
  syncRepVisit,
} from './service.js';
import {
  getRepFaultReasonsNeon,
  getRepTodayRouteNeon,
  syncRepLocationPingNeon,
  syncRepTrackingNeon,
  recordRepDeviceHeartbeatNeon,
} from './neon-rep.js';
import { createRepBugReport, downloadRepBugAttachment, listMyRepBugReports } from './support.js';
import { recordAutomaticDiagnostic } from './automatic-diagnostics.js';
import { createRepBugReportNeon, downloadRepBugAttachmentNeon, listMyRepBugReportsNeon,
  recordAutomaticDiagnosticNeon } from './neon-support.js';
import { getRepMaintenanceCustody, syncRepMaintenanceCustody } from './custody.js';

const router = Router();
const syncVisitUpload = diskUploadMany({
  maxBytes: 3 * 1024 * 1024,
  files: 50,
  extensions: ['.jpg', '.jpeg', '.webp'],
  destination: async () => {
    if (!isNeonEnabled()) return ensureStorageDirectory('.incoming');
    const directory = join(tmpdir(), 'madar-visit-incoming');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return directory;
  },
});
const machineCorrectionUpload = memoryUpload({
  maxBytes: 4 * 1024 * 1024,
  extensions: ['.jpg', '.jpeg', '.png', '.webp'],
}).single('evidence');
const supportReportUpload = memoryUpload({
  maxBytes: 4 * 1024 * 1024,
  extensions: ['.jpg', '.jpeg', '.png', '.webp'],
}).single('attachment');

const supportWriteLimiter = rateLimit({
  windowMs: 10 * 60_000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'تم تجاوز الحد المسموح لإرسال البلاغات. حاول مرة أخرى بعد قليل.' },
});
const diagnosticWriteLimiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  keyGenerator: (req) => `rep-diagnostic-${req.user.id}`,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
});
const locationChangeLimiter = rateLimit({
  windowMs: 60 * 60_000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'تم تجاوز الحد المسموح لطلبات تغيير الموقع. حاول مرة أخرى لاحقاً.' },
});

function setSessionCookie(req, res, token) {
  res.cookie(env.authCookieName, token, {
    ...authCookieOptions(req),
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

router.post('/login', loginRateLimiter, asyncHandler(async (req, res) => {
  const body = requireObject(req.body);
  allowOnlyKeys(body, ['username', 'password', 'deviceId', 'deviceName', 'appVersion']);
  const username = requireText(body.username, 'Username', { minLength: 1, maxLength: 64 });
  if (typeof body.password !== 'string' || !body.password || body.password.length > 1024) {
    throw new HttpError(400, 'Username and password are required.');
  }

  const result = isNeonEnabled()
    ? await authenticateRepUserNeon(username, body.password)
    : authenticateRepUser(username, body.password, db);
  if (result?.disabled) {
    res.clearCookie(env.authCookieName, authCookieOptions(req));
    res.status(403).json({ success: false, message: REP_ACCOUNT_DISABLED_MESSAGE });
    return;
  }
  if (!result) {
    res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
    return;
  }

  setSessionCookie(req, res, result.token);
  const response = { success: true, rep: result.user };
  const isNative = req.get('x-madar-native-client') === 'android' || Boolean(body.deviceId);
  if (isNative) {
    response.token = result.token;
    if (body.deviceId && typeof body.deviceId === 'string') {
      const serverOrigin = `${req.protocol}://${req.get('host') || 'localhost'}`;
      const enrollment = isNeonEnabled()
        ? await enrollNativeDeviceSessionNeon({
            user: result.user,
            deviceId: body.deviceId,
            deviceName: body.deviceName,
            appVersion: body.appVersion,
            serverOrigin,
          })
        : enrollNativeDeviceSession({
            user: result.user,
            deviceId: body.deviceId,
            deviceName: body.deviceName,
            appVersion: body.appVersion,
            serverOrigin,
            database: db,
          });
      response.token = enrollment.token;
      response.refreshToken = enrollment.refreshToken;
      response.offlineLease = enrollment.offlineLease;
      response.deviceSessionId = enrollment.deviceSessionId;
      response.policy = enrollment.policy;
    }
  }
  res.json(response);
}));

const refreshRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'تم تجاوز الحد المسموح لطلبات تجديد الجلسة. حاول مرة أخرى بعد دقيقة.' },
});

router.post('/refresh', refreshRateLimiter, asyncHandler(async (req, res) => {
  const body = requireObject(req.body);
  allowOnlyKeys(body, ['deviceId', 'refreshToken']);
  const deviceId = requireText(body.deviceId, 'deviceId', { minLength: 1, maxLength: 128 });
  const refreshToken = requireText(body.refreshToken, 'refreshToken', { minLength: 16, maxLength: 128 });

  const serverOrigin = `${req.protocol}://${req.get('host') || 'localhost'}`;
  const rotation = isNeonEnabled()
    ? await rotateNativeDeviceSessionNeon({
        deviceId,
        refreshToken,
        serverOrigin,
      })
    : rotateNativeDeviceSession({
        deviceId,
        refreshToken,
        serverOrigin,
        database: db,
      });

  setSessionCookie(req, res, rotation.token);
  res.json(rotation);
}));

router.post('/device/revoke', requireAuthentication, asyncHandler(async (req, res) => {
  const body = req.body ? requireObject(req.body) : {};
  const deviceSessionId = body.deviceSessionId || req.get('x-device-session-id') || null;
  if (isNeonEnabled()) {
    await revokeDeviceSessionNeon({
      deviceSessionId,
      userId: req.user?.id ? Number(req.user.id) : null,
      reason: 'rep_logout',
    });
  } else {
    revokeDeviceSession({
      deviceSessionId,
      userId: req.user?.id ? Number(req.user.id) : null,
      reason: 'rep_logout',
      database: db,
    });
  }
  res.json({ success: true, message: 'Device session revoked.' });
}));

router.get('/map/packs', requireAuthentication, (_req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  if (isNeonEnabled()) {
    res.json({ success: true, packs: [] });
    return;
  }
  res.json({ success: true, packs: getOfflineMapPackCatalog() });
});

router.get('/map/packs/:packId/manifest', requireAuthentication, (req, res, next) => {
  try {
    res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
    if (isNeonEnabled()) throw new HttpError(404, 'Offline map packs are not available in the Neon cloud runtime.');
    res.json({ success: true, pack: getOfflineMapPackManifest(req.params.packId) });
  } catch (error) {
    next(error);
  }
});

router.get('/map/tiles/:packId/:z/:x/:y', requireAuthentication, (req, res, next) => {
  try {
    if (isNeonEnabled()) {
      res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' }).status(204).end();
      return;
    }
    const tile = readOfflineMapPackTile(req.params.packId, req.params.z, req.params.x, req.params.y);
    if (!tile) {
      res.status(204).end();
      return;
    }
    res.set({
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': tile.contentType,
    }).status(200).send(tile.data);
  } catch (error) {
    next(error);
  }
});

router.use(requireActiveRep);

router.get('/custody', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json(isNeonEnabled() ? await getRepMaintenanceCustodyNeon(req.user) : getRepMaintenanceCustody(req.user, db));
}));

router.post('/custody/sync', asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await syncRepMaintenanceCustodyNeon(req.user, req.body)
    : syncRepMaintenanceCustody(req.user, req.body, db);
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.status(result.idempotent ? 200 : 201).json(result);
}));

router.get('/events', asyncHandler(async (req, res) => {
  const repId = Number(req.user.id);
  const cursor = Number(req.get('Last-Event-ID') ?? req.query.lastEventId ?? 0);
  const replay = isNeonEnabled()
    ? await getOperationsReplayCursorNeon(cursor)
    : getOperationsReplayCursor(cursor);
  const safeCursor = replay.cursor;
  res.status(200).set({
    'Cache-Control': 'private, no-cache, no-transform',
    Connection: 'keep-alive',
    'Content-Type': 'text/event-stream; charset=utf-8',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  res.write('retry: 3000\n\n');
  if (replay.reconcile) res.write('event: operations\ndata: {"type":"system.reconcile-required","cursorReset":true}\n\n');
  let lastEventId = safeCursor;
  const dispatch = (event) => {
    const eventId = event.id == null ? NaN : Number(event.id);
    if (Number.isSafeInteger(eventId) && eventId <= lastEventId) return;
    if (Number.isSafeInteger(eventId)) lastEventId = eventId;
    if (event.type === 'system.shutdown') {
      res.write(`${Number.isSafeInteger(eventId) ? `id: ${eventId}\n` : ''}event: operations\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
      return;
    }
    const recipients = Array.isArray(event.recipientUserIds) ? event.recipientUserIds.map(Number) : [];
    const isDirectRecipient = Number(event.userId) === repId;
    if (!recipients.includes(repId) && !isDirectRecipient) return;
    res.write(`${Number.isSafeInteger(eventId) ? `id: ${eventId}\n` : ''}event: operations\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const backlog = isNeonEnabled()
    ? await getOperationsEventsAfterNeon(safeCursor, { limit: 10_000 })
    : getOperationsEventsAfter(safeCursor, { limit: 10_000 });
  for (const event of backlog) dispatch(event);
  const unsubscribe = subscribeOperationsEvents((event) => {
    dispatch(event);
  });
  const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 25_000);
  heartbeat.unref?.();
  const close = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  res.once('close', close);
  res.once('error', close);
}));

router.post('/device-heartbeat', asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await recordRepDeviceHeartbeatNeon(req.user, req.body)
    : recordRepDeviceHeartbeat(req.user, req.body, db);
  res.json(result);
}));

router.get('/attendance/today', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  const data = isNeonEnabled()
    ? await getTodayAttendanceForRepNeon(req.user.id)
    : getTodayAttendanceForRep(req.user.id);
  res.json({ success: true, ...data });
}));

router.post('/attendance/overtime-request', asyncHandler(async (req, res) => {
  const request = isNeonEnabled()
    ? await requestOvertimeForRepNeon(req.user.id, req.body)
    : requestOvertimeForRep(req.user.id, req.body);
  publishOperationsEvent('overtime.requested', {
    requestId: request.id,
    employeeId: request.employee_id,
    workDate: request.work_date,
    reason: request.reason,
    userId: req.user.id,
    recipientUserIds: [req.user.id],
  });
  res.status(201).json({ success: true, request });
}));

router.post('/attendance/overtime-request/cancel', asyncHandler(async (req, res) => {
  const request = isNeonEnabled()
    ? await cancelOvertimeRequestForRepNeon(req.user.id)
    : cancelOvertimeRequestForRep(req.user.id);
  publishOperationsEvent('overtime.reviewed', {
    requestId: request.id,
    employeeId: request.employee_id,
    workDate: request.work_date,
    decision: 'cancelled',
    userId: req.user.id,
    recipientUserIds: [req.user.id],
  });
  res.json({ success: true, request });
}));

router.post('/attendance/clock-in', asyncHandler(async (req, res) => {
  const attendance = isNeonEnabled()
    ? await clockInForRepNeon(req.user.id, req.body)
    : clockInForRep(req.user.id, req.body);
  publishOperationsEvent('attendance.changed', {
    userId: req.user.id,
    action: attendance.clock_out_time ? 'out' : 'in',
    employeeId: attendance.employee_id,
    workDate: attendance.work_date,
  });
  res.status(201).json({ success: true, attendance });
}));

router.post('/attendance/clock-out', asyncHandler(async (req, res) => {
  const attendance = isNeonEnabled()
    ? await clockOutForRepNeon(req.user.id, req.body)
    : clockOutForRep(req.user.id, req.body);
  publishOperationsEvent('attendance.changed', {
    userId: req.user.id,
    action: attendance.clock_out_time ? 'out' : 'in',
    employeeId: attendance.employee_id,
    workDate: attendance.work_date,
  });
  if (attendance.overtime_status === 'pending' && Number(attendance.overtime_hours) > 0) {
    publishOperationsEvent('overtime.pending', {
      userId: req.user.id,
      employeeId: attendance.employee_id,
      employeeName: attendance.name,
      workDate: attendance.work_date,
      overtimeHours: Number(attendance.overtime_hours),
    });
  }
  res.json({ success: true, attendance });
}));

router.post('/attendance/sync', asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await syncRepAttendanceActionNeon(req.user.id, req.body)
    : syncRepAttendanceAction(req.user.id, req.body);
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json(result);
}));

router.post('/attendance/mock-location', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  const result = isNeonEnabled()
    ? await recordRepMockLocationAttemptNeon(req.user.id, req.body)
    : recordRepMockLocationAttempt(req.user.id, req.body);
  res.json(result);
}));

router.get('/today-route', asyncHandler(async (req, res) => {
  // Native clients already authenticate this request with the active rep
  // session. Keep the legacy query parameter optional for older web clients,
  // but never let it select another user's route.
  if (req.query.username !== undefined) requireRepUsername(req.query.username, req.user.username);
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json(isNeonEnabled() ? await getRepTodayRouteNeon(req.user) : getRepTodayRoute(req.user));
}));

router.post('/machines/:cardId/start-work', asyncHandler(async (req, res) => {
  const result = isNeonEnabled() ? await claimRepMachineWorkNeon(req.user, req.params.cardId, req.body)
    : claimRepMachineWork(req.user, req.params.cardId, req.body);
  res.set({ 'Cache-Control': 'private, no-store' });
  res.json(result);
}));

router.post('/machines/:cardId/stop-work', asyncHandler(async (req, res) => {
  const result = isNeonEnabled() ? await releaseRepMachineWorkNeon(req.user, req.params.cardId, req.body)
    : releaseRepMachineWork(req.user, req.params.cardId, req.body);
  res.set({ 'Cache-Control': 'private, no-store' });
  res.json(result);
}));

router.get('/location-confirmations', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store' });
  const requests = isNeonEnabled() ? await listRepLocationConfirmationsNeon(req.user.id)
    : listLocationConfirmations({ repId: req.user.id, status: 'all' });
  res.json({ success: true, requests });
}));

router.get('/location-change-requests', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  const requests = isNeonEnabled()
    ? await listRepMachineLocationChangeRequestsNeon({ repId: req.user.id, status: 'all' })
    : listRepMachineLocationChangeRequests({ repId: req.user.id, status: 'all' });
  res.json({ success: true, requests });
}));

router.get('/location-change-requests/:requestId/evidence', asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    const file = await getRepMachineLocationChangeEvidenceNeon(req.params.requestId, req.user.id);
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Type': file.contentType })
      .send(file.bytes);
    return;
  }
  const file = await getMyRepMachineLocationChangeEvidence(req.params.requestId, req.user.id);
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Type': file.contentType }).sendFile(file.absolutePath);
}));

router.post('/machines/:machineId/location-change-requests', locationChangeLimiter, machineCorrectionUpload, asyncHandler(async (req, res) => {
  let input;
  try { input = JSON.parse(req.body?.request ?? ''); }
  catch { throw new HttpError(400, 'request must contain valid JSON.'); }
  const result = isNeonEnabled()
    ? await submitRepMachineLocationChangeNeon(req.user, req.params.machineId, input, req.file)
    : await submitRepMachineLocationChange(req.user, req.params.machineId, input, req.file);
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.status(result.idempotent ? 200 : 201).json(result);
}));

router.get('/support/reports', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json({ success: true, reports: isNeonEnabled()
    ? await listMyRepBugReportsNeon(req.user.id)
    : listMyRepBugReports(req.user.id) });
}));

router.post('/support/diagnostics', diagnosticWriteLimiter, asyncHandler(async (req, res) => {
  const report = isNeonEnabled()
    ? await recordAutomaticDiagnosticNeon(req.user, req.body)
    : await recordAutomaticDiagnostic(req.user, req.body);
  res.set('Cache-Control', 'private, no-store').status(report.idempotent ? 200 : 201).json({ success: true, report });
}));

router.get('/support/reports/:reportId/attachments/:attachmentId', asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    const file = await downloadRepBugAttachmentNeon(req.params.reportId, req.params.attachmentId, { repId: req.user.id });
    return res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Type': file.content_type, 'Content-Length': String(file.byte_size) }).attachment(file.original_name).send(file.bytes);
  }
  const file = await downloadRepBugAttachment(req.params.reportId, req.params.attachmentId, db, req.user.id);
  res.set({
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': file.content_type,
    'Content-Length': String(file.byte_size),
  }).attachment(file.original_name).sendFile(file.absolutePath);
}));

router.post('/support/reports', supportWriteLimiter, supportReportUpload, asyncHandler(async (req, res) => {
  let report;
  try { report = typeof req.body?.report === 'string' ? JSON.parse(req.body.report) : req.body; }
  catch { throw new HttpError(400, 'report must contain valid JSON.'); }
  const result = isNeonEnabled()
    ? await createRepBugReportNeon(req.user, report, req.file)
    : await createRepBugReport(req.user, report, req.file);
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.status(result.idempotent ? 200 : 201).json({ success: true, report: result });
}));

router.post('/machines/:machineId/confirm-location', asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await confirmRepMachineLocationNeon(req.user, req.params.machineId, req.body)
    : confirmRepMachineLocation(req.user, req.params.machineId, req.body);
  if (!result.idempotent) {
    const eventName = result.status === 'pending' ? 'rep.machine.location-requested' : 'rep.machine.location-reviewed';
    publishOperationsEvent(eventName, {
      userId: req.user.id, machineId: result.machine.id, machineCode: result.machine.code,
      correctionId: result.correctionId, status: result.status,
    });
  }
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.status(result.idempotent ? 200 : 201).json(result);
}));

router.post('/machines/:machineId/corrections', machineCorrectionUpload, asyncHandler(async (req, res) => {
  let correction;
  try {
    correction = JSON.parse(req.body?.correction ?? '');
  } catch {
    throw new HttpError(400, 'correction must contain valid JSON.');
  }
  const result = isNeonEnabled()
    ? await submitRepMachineCorrectionNeon(req.user, req.params.machineId, correction, req.file)
    : await submitRepMachineCorrection(req.user, req.params.machineId, correction, req.file);
  if (!result.idempotent) {
    publishOperationsEvent('rep.machine.correction-submitted', {
      userId: req.user.id,
      machineId: Number(req.params.machineId),
      correctionId: result.correctionId,
      reportedCode: correction.reportedCode,
      codeConflict: result.codeConflict,
    });
  }
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.status(result.idempotent ? 200 : 201).json(result);
}));

router.get('/fault-reasons', asyncHandler(async (_req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json(isNeonEnabled() ? await getRepFaultReasonsNeon() : getRepFaultReasons());
}));

router.get('/map/points', asyncHandler(async (req, res) => {
  const route = isNeonEnabled() ? await getRepTodayRouteNeon(req.user) : getRepTodayRoute(req.user);
  const points = route.regions.flatMap((region) => region.machines)
    .filter((machine) => Number.isFinite(machine.latitude) && Number.isFinite(machine.longitude))
    .map((machine) => ({
      cardId: machine.cardId,
      machineId: machine.machineId,
      machineCode: machine.machineCode,
      latitude: machine.latitude,
      longitude: machine.longitude,
      locationLocked: machine.isLocationLocked,
    }));
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' })
    .json({ success: true, points });
}));

router.post(['/tracking', '/track-location'], asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  const result = isNeonEnabled()
    ? await syncRepTrackingNeon(req.user, req.body)
    : syncRepTracking(req.user, req.body);
  publishOperationsEvent('rep.tracking.updated', {
    userId: req.user.id,
    acceptedPoints: result.acceptedPoints,
    onDuty: result.onDuty,
  });
  res.json({ success: true, ...result });
}));

router.post('/location-ping', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  const result = isNeonEnabled()
    ? await syncRepLocationPingNeon(req.user, req.body)
    : syncRepLocationPing(req.user, req.body);
  publishOperationsEvent('rep.tracking.updated', {
    userId: req.user.id,
    acceptedPoints: result.acceptedPoints,
    onDuty: result.onDuty,
  });
  res.json({ success: true, ...result });
}));

router.get('/visits/:visitUuid/review-status', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json(isNeonEnabled() ? await getRepVisitReviewStatusNeon(req.user, req.params.visitUuid)
    : getRepVisitReviewStatus(req.user, req.params.visitUuid));
}));

router.post('/sync-visit', syncVisitUpload.any(), asyncHandler(async (req, res) => {
  try {
    let visit;
    try {
      visit = JSON.parse(req.body?.visit ?? '');
    } catch {
      throw new HttpError(400, 'visit must contain valid JSON.');
    }
    const files = req.files ?? [];
    if (files.some((file) => !['beforePhoto', 'afterPhoto'].includes(file.fieldname))) {
      throw new HttpError(400, 'Visit photos must use beforePhoto or afterPhoto fields.');
    }
    const sync = isNeonEnabled() ? syncRepVisitNeon : syncRepVisit;
    const result = await sync(req.user, visit, {
      beforePhotos: files.filter((file) => file.fieldname === 'beforePhoto'),
      afterPhotos: files.filter((file) => file.fieldname === 'afterPhoto'),
    });
    res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
    res.status(result.status === 'processing' ? 202 : 200).json(result);
  } finally {
    await Promise.all((req.files ?? []).map((file) => (
      isNeonEnabled() ? rm(file.path, { force: true }) : removeStorageFile(file.path)
    ).catch(() => undefined)));
  }
}));

export default router;
