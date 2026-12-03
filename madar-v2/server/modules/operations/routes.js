import { Router } from 'express';
import { getOperationsTasks } from './tasks.js';

const router = Router();

router.get('/tasks', (req, res) => {
  res.json({ tasks: getOperationsTasks(req.user) });
});

export default router;
