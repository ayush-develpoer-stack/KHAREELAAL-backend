import { Router } from 'express';
import * as ctrl from '../controllers/scheduler.controller';
import { requireAuth, requirePermission } from '../middleware/auth';
import { idParams, validate } from '../middleware/validate';

const router = Router();
router.use(requireAuth, requirePermission('scheduler.view'));

router.get('/status', ctrl.schedulerStatus);
router.get('/jobs', ctrl.listJobs);
router.post('/jobs/:id/retry', requirePermission('scheduler.manage'), validate({ params: idParams }), ctrl.retryJob);
router.post('/run', requirePermission('scheduler.manage'), ctrl.runSchedulerNow);

export default router;
