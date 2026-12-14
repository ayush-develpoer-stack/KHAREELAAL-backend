import { Router } from 'express';
import * as ctrl from '../controllers/ai.controller';
import { requireAuth, requirePermission } from '../middleware/auth';
import { aiLimiter } from '../middleware/rateLimit';
import { validate } from '../middleware/validate';
import { generateArticleSchema, regenerateFieldSchema, translateSchema } from '../validators/ai.validator';

const router = Router();
router.use(requireAuth);

router.get('/usage', requirePermission('ai.stats'), ctrl.aiUsage);
router.post('/translate', requirePermission('articles.translate'), aiLimiter, validate({ body: translateSchema }), ctrl.aiTranslate);
router.use(requirePermission('ai.use'));

router.get('/status', ctrl.aiStatus);
router.post('/generate', aiLimiter, validate({ body: generateArticleSchema }), ctrl.aiGenerate);
router.post('/regenerate', aiLimiter, validate({ body: regenerateFieldSchema }), ctrl.aiRegenerate);

export default router;
