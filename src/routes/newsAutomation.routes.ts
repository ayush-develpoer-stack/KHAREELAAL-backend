import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import * as ctrl from '../controllers/newsAutomation.controller';
import { requireAnyPermission, requireAuth, requirePermission } from '../middleware/auth';
import { aiLimiter } from '../middleware/rateLimit';
import { idParams, validate } from '../middleware/validate';
import {
  automationSettingsSchema,
  generateSchema,
  itemListQuery,
  reasonSchema,
  sourceSchema,
  sourceTestSchema,
  sourceUpdateSchema,
  verifySchema,
  logsQuery,
  catalogSyncSchema,
  imageGenerateSchema,
  imageListQuery,
  imageBackfillSchema,
  recheckSchema,
} from '../validators/newsAutomation.validator';

const router = Router();
const params = validate({ params: idParams });

/** External scheduler trigger: no session, shared secret, strict rate limit. */
const cronLimiter = rateLimit({ windowMs: 60_000, limit: 6, standardHeaders: 'draft-8', legacyHeaders: false, message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many cron calls' } } });
router.post('/cron/tick', cronLimiter, ctrl.cronTick);

/** Fetch tests/manual fetches hit external sites: keep them rare per user. */
const fetchLimiter = rateLimit({ windowMs: 10 * 60_000, limit: 30, keyGenerator: (req) => `u:${req.user?.id}`, standardHeaders: 'draft-8', legacyHeaders: false, message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many source fetches. Please wait a few minutes.' } } });

router.use(requireAuth, requirePermission('automation.view'));

router.get('/overview', ctrl.overview);
router.get('/items', validate({ query: itemListQuery }), ctrl.items);
router.get('/items/:id', params, ctrl.item);
router.post('/items/:id/generate', requirePermission('ai.use'), aiLimiter, validate({ params: idParams, body: generateSchema }), ctrl.generate);
router.post('/items/:id/regenerate', requirePermission('ai.use'), aiLimiter, validate({ params: idParams, body: generateSchema }), ctrl.regenerate);
router.post('/items/:id/retry', requirePermission('ai.use'), aiLimiter, params, ctrl.retry);
router.post('/items/:id/ignore', requireAnyPermission('articles.review', 'automation.manage'), validate({ params: idParams, body: reasonSchema }), ctrl.ignore);
router.post('/items/:id/restore', requireAnyPermission('articles.review', 'automation.manage'), params, ctrl.restore);
router.post('/articles/:id/verify', requirePermission('articles.review'), validate({ params: idParams, body: verifySchema }), ctrl.verifyArticle);

router.get('/sources', ctrl.listSources);
router.get('/sources/:id/logs', params, ctrl.sourceLogs);
router.post('/sources', requirePermission('automation.manage'), validate({ body: sourceSchema }), ctrl.createSource);
router.post('/sources/test', requirePermission('automation.manage'), fetchLimiter, validate({ body: sourceTestSchema }), ctrl.testSource);
router.put('/sources/:id', requirePermission('automation.manage'), validate({ params: idParams, body: sourceUpdateSchema }), ctrl.updateSource);
router.delete('/sources/:id', requirePermission('automation.manage'), params, ctrl.deleteSource);
router.post('/sources/:id/fetch', requirePermission('automation.manage'), fetchLimiter, params, ctrl.fetchSourceNow);
router.post('/sources/:id/test', requirePermission('automation.manage'), fetchLimiter, params, ctrl.testSavedSource);

router.get('/catalog', ctrl.catalog);
router.post('/catalog/sync', requirePermission('automation.manage'), fetchLimiter, validate({ body: catalogSyncSchema }), ctrl.syncSourceCatalog);

router.get('/images', validate({ query: imageListQuery }), ctrl.images);
router.post('/images/backfill', requirePermission('automation.manage'), validate({ body: imageBackfillSchema }), ctrl.backfillImages);
router.get('/articles/:id/images', params, ctrl.articleImages);
router.post('/articles/:id/image', requirePermission('ai.use'), requireAnyPermission('articles.review', 'automation.manage'), aiLimiter, validate({ params: idParams, body: imageGenerateSchema }), ctrl.generateArticleImage);

router.get('/settings', ctrl.getSettings);
router.put('/settings', requirePermission('automation.manage'), validate({ body: automationSettingsSchema }), ctrl.updateSettings);
router.get('/usage', ctrl.usage);
router.get('/logs', validate({ query: logsQuery }), ctrl.logs);
router.post('/run', requirePermission('automation.manage'), ctrl.runNow);
router.post('/auto-publish/recheck', requireAnyPermission('articles.review', 'automation.manage'), validate({ body: recheckSchema }), ctrl.recheckAutoPublish);

export default router;
