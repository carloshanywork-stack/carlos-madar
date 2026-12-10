import { Router } from 'express';
import { requestActorId } from '../actor.js';
import { publishOperationsEvent } from '../operations-events.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import { asyncHandler } from '../http.js';
import { createStaffMember, listStaff, updateStaffMember } from './staff-service.js';
import { createStaffMemberNeon, listStaffNeon, updateStaffMemberNeon } from './neon-staff.js';

const router = Router();

router.use((req, res, next) => {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Administrator access is required to manage staff.' });
    return;
  }
  next();
});

router.get('/', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  const rows = isNeonEnabled() ? await listStaffNeon(req.query.category) : listStaff(req.query.category);
  res.json(rows);
}));

router.post('/', asyncHandler(async (req, res) => {
  const staff = isNeonEnabled()
    ? await createStaffMemberNeon(req.body, requestActorId(req))
    : await createStaffMember(req.body, requestActorId(req));
  publishOperationsEvent('staff.changed', { employeeId: staff.id, userId: staff.user_id, action: 'created' });
  res.status(201).json(staff);
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  const staff = isNeonEnabled()
    ? await updateStaffMemberNeon(req.params.id, req.body, requestActorId(req))
    : await updateStaffMember(req.params.id, req.body, requestActorId(req));
  publishOperationsEvent('staff.changed', { employeeId: staff.id, userId: staff.user_id, action: 'updated' });
  res.json(staff);
}));

export default router;
