import { Router } from 'express';
import { isNeonEnabled } from '../../database/neon-init.js';
import { asyncHandler } from '../http.js';
import {
  dismissNotification,
  dismissNotificationNeon,
  listNotificationsForUser,
  listNotificationsForUserNeon,
  markAllNotificationsRead,
  markAllNotificationsReadNeon,
  markNotificationRead,
  markNotificationReadNeon,
} from './service.js';

const router = Router();

router.use((_req, res, next) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  next();
});

router.get('/', asyncHandler(async (req, res) => {
  const payload = isNeonEnabled()
    ? await listNotificationsForUserNeon(req.user.id)
    : listNotificationsForUser(req.user.id);
  res.json({ success: true, ...payload });
}));

router.post('/read-all', asyncHandler(async (req, res) => {
  const payload = isNeonEnabled()
    ? await markAllNotificationsReadNeon(req.user.id)
    : markAllNotificationsRead(req.user.id);
  res.json({ success: true, ...payload });
}));

router.post('/:id/read', asyncHandler(async (req, res) => {
  const payload = isNeonEnabled()
    ? await markNotificationReadNeon(req.user.id, req.params.id)
    : markNotificationRead(req.user.id, req.params.id);
  res.json({ success: true, ...payload });
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const payload = isNeonEnabled()
    ? await dismissNotificationNeon(req.user.id, req.params.id)
    : dismissNotification(req.user.id, req.params.id);
  res.json({ success: true, ...payload });
}));

router.post('/:id/dismiss', asyncHandler(async (req, res) => {
  const payload = isNeonEnabled()
    ? await dismissNotificationNeon(req.user.id, req.params.id)
    : dismissNotification(req.user.id, req.params.id);
  res.json({ success: true, ...payload });
}));

export default router;
