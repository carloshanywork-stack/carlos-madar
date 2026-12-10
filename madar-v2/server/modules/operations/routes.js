import { Router } from 'express';
import { asyncHandler } from '../http.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import { getOperationsTasks } from './tasks.js';
import { getOperationsTasksNeon } from './neon-tasks.js';

const router = Router();

router.get('/tasks', asyncHandler(async (req, res) => {
  const tasks = isNeonEnabled()
    ? await getOperationsTasksNeon(req.user)
    : getOperationsTasks(req.user);
  res.json({ tasks });
}));

export default router;
