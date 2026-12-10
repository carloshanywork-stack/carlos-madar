import { getOfflineMapStatus, readOfflineMapPackTile } from './offline-map-packs.js';
import { env } from '../../config/env.js';
import { Router } from 'express';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { asyncHandler, HttpError } from '../http.js';
import { requestActorId } from '../actor.js';
import { reviewCardPhotos } from '../maintenance/photo-review.js';
import { reviewCardPhotosNeon } from '../maintenance/neon-photo-review.js';
import { approveRepVisitsTogetherNeon, reviewRepVisitNeon } from './neon-visit-review.js';
import { getApprovedVisitsReportDataNeon } from './neon-approved-visits.js';
import { readOfflineMapTile } from './offline-tiles.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import { getFromGDrive, isGDriveConfigured } from '../gdrive-storage.js';
import { pipeline } from 'node:stream/promises';
import {
  getOperationsReplayCursor,
  getOperationsReplayCursorNeon,
  getOperationsEventsAfter,
  getOperationsEventsAfterNeon,
  publishOperationsEvent,
  subscribeOperationsEvents,
} from '../operations-events.js';
import {
  getPendingVisitReviewsNeon,
  getSupervisorVisitPhotoPathNeon,
  getSupervisorRadarNeon,
  getSupervisorRepRouteNeon,
  listLocationConfirmationsNeon,
  reviewRepMachineLocationCorrectionNeon,
} from './neon-supervisor.js';
import { approveRepMachineLocationCorrection, rejectRepMachineLocationCorrection, listLocationConfirmations } from '../rep/service.js';
import {
  buildApprovedVisitsWorkbook,
  getPendingVisitReviews,
  getSupervisorRadar,
  getSupervisorRepRoute,
  getSupervisorRepRouteRange,
  getSupervisorVisitPhoto,
  reviewRepVisit,
  approveRepVisitsTogether,
} from './service.js';

const router = Router();

router.use((req, res, next) => {
  if (!['admin', 'supervisor'].includes(req.user?.role)) {
    res.status(403).json({ error: 'Administrator or supervisor access is required for supervisor radar and visit review.' });
    return;
  }
  next();
});

// Use the same verified national pack as the representative client.
router.get('/map/overview/:z/:x/:y', (req, res, next) => {
  try {
    const tile = readOfflineMapPackTile('all-egypt', req.params.z, req.params.x, req.params.y);
    if (!tile) return res.status(204).end();
    return res.set({ 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff',
      'Content-Type': tile.contentType }).send(tile.data);
  } catch (error) {
    return next(error);
  }
});

router.get('/map/status', (_req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  if (isNeonEnabled()) {
    res.json({
      available: false,
      cloudMode: true,
      packs: [],
      googleMapsConfigured: Boolean(env.googleMapsApiKey),
    });
    return;
  }
  res.json({ ...getOfflineMapStatus(), googleMapsConfigured: Boolean(env.googleMapsApiKey) });
});

router.get('/map/tiles/:z/:x/:y', (req, res, next) => {
  try {
    let tile = null;
    for (const packId of ['all-egypt', 'greater-cairo', 'delta-canal', 'alexandria-coast', 'upper-egypt', 'sinai-red-sea', 'western-desert']) {
      try {
        tile = readOfflineMapPackTile(packId, req.params.z, req.params.x, req.params.y);
        if (tile) break;
      } catch { /* Try next regional pack */ }
    }
    if (!tile) {
      tile = readOfflineMapTile(req.params.z, req.params.x, req.params.y);
    }
    if (!tile) {
      res.status(204).end();
      return;
    }
    res.set({
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': tile.contentType,
    }).status(200).send(tile.data);
  } catch (error) {
    next(error);
  }
});

router.get('/events', asyncHandler(async (req, res) => {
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
    res.write(`${Number.isSafeInteger(eventId) ? `id: ${eventId}\n` : ''}event: operations\ndata: ${JSON.stringify(event)}\n\n`);
    if (event.type === 'system.shutdown') res.end();
  };
  const replayEvents = isNeonEnabled()
    ? await getOperationsEventsAfterNeon(safeCursor, { limit: 10_000 })
    : getOperationsEventsAfter(safeCursor, { limit: 10_000 });
  for (const event of replayEvents) dispatch(event);

  const unsubscribe = subscribeOperationsEvents(dispatch);
  const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 25_000);
  heartbeat.unref?.();
  const close = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  res.once('close', close);
  res.once('error', close);
}));

router.get('/radar', asyncHandler(async (_req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json(isNeonEnabled() ? await getSupervisorRadarNeon() : getSupervisorRadar());
}));

router.get('/reps/:id/route', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  const { date, from, to } = req.query;
  if (isNeonEnabled()) {
    res.json(await getSupervisorRepRouteNeon(req.params.id, date ?? from));
    return;
  }
  if (from !== undefined || to !== undefined) {
    res.json(getSupervisorRepRouteRange(req.params.id, { from, to }, undefined));
    return;
  }
  res.json(getSupervisorRepRoute(req.params.id, date));
}));

router.get('/location-confirmations', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store' });
  const status = req.query.status ?? 'pending';
  const requests = isNeonEnabled()
    ? await listLocationConfirmationsNeon({ status })
    : listLocationConfirmations({ status });
  res.json({ success: true, requests });
}));

router.post('/corrections/:id/reject', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store' });
  res.json(isNeonEnabled()
    ? await reviewRepMachineLocationCorrectionNeon(req.params.id, req.body, requestActorId(req), 'rejected')
    : rejectRepMachineLocationCorrection(req.params.id, req.body, requestActorId(req)));
}));

router.post('/corrections/:id/approve', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store' });
  res.json(isNeonEnabled()
    ? await reviewRepMachineLocationCorrectionNeon(req.params.id, req.body, requestActorId(req), 'approved')
    : approveRepMachineLocationCorrection(req.params.id, req.body, requestActorId(req)));
}));

router.get('/qa/queue', asyncHandler(async (_req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  const visits = isNeonEnabled() ? await getPendingVisitReviewsNeon() : getPendingVisitReviews();
  res.json({ success: true, visits });
}));

const sendVisitPhoto = asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    const path = await getSupervisorVisitPhotoPathNeon(req.params.id, req.params.phase, req.params.ordinal);
    if (!isGDriveConfigured()) throw new HttpError(503, 'Google Drive storage is not configured for visit photos.');
    const file = await getFromGDrive(path);
    const etag = `"${createHash('sha256').update(JSON.stringify([path, file.size, file.modifiedTime])).digest('hex')}"`;
    if (req.headers['if-none-match'] === etag) {
      file.stream.destroy();
      return res.status(304).end();
    }
    res.set({ 'Cache-Control': 'private, no-cache, must-revalidate', ETag: etag,
      'X-Content-Type-Options': 'nosniff', 'Content-Type': 'image/jpeg', Vary: 'Accept' });
    if (file.modifiedTime) res.set('Last-Modified', new Date(file.modifiedTime).toUTCString());
    if (file.size > 0) res.set('Content-Length', String(file.size));
    await pipeline(file.stream, res);
    return;
  }
  const absolutePath = await getSupervisorVisitPhoto(req.params.id, req.params.phase, req.params.ordinal);
  const source = await stat(absolutePath);
  if (!source.isFile()) throw new HttpError(404, 'Photo was not found.');

  const etag = `"${createHash('sha256').update(`${absolutePath}\0${source.size}\0${source.mtimeMs}`).digest('hex')}"`;
  if (req.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }

  const contentType = req.params.phase === 'before' || req.params.phase === 'after' ? 'image/jpeg' : 'application/octet-stream';
  res.set({
    'Cache-Control': 'private, no-cache, must-revalidate',
    'ETag': etag,
    'Last-Modified': new Date(source.mtimeMs).toUTCString(),
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': contentType,
    'Vary': 'Accept',
  });
  res.send(await readFile(absolutePath));
});
router.get('/visits/:id/photos/:phase', sendVisitPhoto);
router.get('/visits/:id/photos/:phase/:ordinal', sendVisitPhoto);

router.post('/visits/:id/review', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store' });
  if (isNeonEnabled()) {
    return res.json(await reviewRepVisitNeon(req.params.id, req.body, requestActorId(req)));
  }
  const result = reviewRepVisit(req.params.id, req.body, requestActorId(req));
  publishOperationsEvent('rep.visit.reviewed', {
    userId: result.repUserId,
    visitId: result.visitId,
    status: result.status,
  });
  res.json(result);
}));

router.post('/card-photos/:id/review', asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await reviewCardPhotosNeon(req.params.id, req.body, requestActorId(req))
    : reviewCardPhotos(req.params.id, req.body, requestActorId(req));
  if (!isNeonEnabled() && !result.idempotent) {
    publishOperationsEvent('maintenance.changed', { cardId: result.cardId, status: result.status, recipientUserIds: result.recipientUserIds });
  }
  res.set({ 'Cache-Control': 'private, no-store' }).json(result);
}));

router.post('/visits/approve-all', asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await approveRepVisitsTogetherNeon(req.body, requestActorId(req))
    : approveRepVisitsTogether(req.body, requestActorId(req));
  if (!isNeonEnabled()) {
    for (const visit of result.newlyApproved) publishOperationsEvent('rep.visit.reviewed', {
      userId: visit.repUserId, visitId: visit.visitId, status: visit.status,
    });
    for (const card of result.newlyApprovedCards) publishOperationsEvent('maintenance.changed', {
      cardId: card.cardId, status: card.status, recipientUserIds: card.recipientUserIds,
    });
  }
  res.set({ 'Cache-Control': 'private, no-store' }).json(result);
}));

router.get('/reports/approved-visits.xlsx', asyncHandler(async (req, res) => {
  const day = req.query.day;
  if (day !== undefined && (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day))) {
    throw new HttpError(400, 'day must be formatted YYYY-MM-DD.');
  }
  const reportData = isNeonEnabled() ? await getApprovedVisitsReportDataNeon(day) : undefined;
  const buffer = buildApprovedVisitsWorkbook(day, undefined, { reportData });
  const filename = `Madar-Approved-Visits-${day || new Date().toISOString().slice(0, 10)}.xlsx`;
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(`زيارات-معتمدة-${day || 'اليوم'}.xlsx`)}`,
    'Cache-Control': 'private, no-store',
  }).send(buffer);
}));

export default router;
