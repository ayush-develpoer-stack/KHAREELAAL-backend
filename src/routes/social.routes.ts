import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import * as ctrl from '../controllers/social.controller';
import { requireAuth, requirePermission } from '../middleware/auth';
import { idParams, validate } from '../middleware/validate';
import {
  confirmSchema,
  connectSchema,
  enableSchema,
  markPublishedSchema,
  pageQuery,
  platformParams,
  postsQuery,
  postUpdateSchema,
  socialSettingsSchema,
} from '../validators/social.validator';

const router = Router();
const params = validate({ params: idParams });

/** Calls that reach Facebook / Instagram / LinkedIn: keep them rare per user. */
const platformLimiter = rateLimit({
  windowMs: 10 * 60_000,
  limit: 30,
  keyGenerator: (req) => `social:${req.user?.id}`,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many social media requests. Please wait a few minutes.' } },
});

router.use(requireAuth, requirePermission('social.view'));

router.get('/overview', ctrl.overview);
router.get('/posts', validate({ query: postsQuery }), ctrl.posts);
router.get('/posts/:id', params, ctrl.post);
router.get('/articles', validate({ query: pageQuery }), ctrl.articles);

// Editors: captions, approval, publishing, retries.
router.post('/articles/:id/posts', requirePermission('social.publish'), params, ctrl.createForArticle);
router.patch('/posts/:id', requirePermission('social.publish'), validate({ params: idParams, body: postUpdateSchema }), ctrl.updatePost);
router.post('/posts/:id/regenerate', requirePermission('social.publish'), params, ctrl.regenerate);
router.post('/posts/:id/approve', requirePermission('social.publish'), params, ctrl.approve);
router.post('/posts/:id/publish', requirePermission('social.publish'), platformLimiter, validate({ params: idParams, body: confirmSchema }), ctrl.publishNow);
router.post('/posts/:id/retry', requirePermission('social.publish'), validate({ params: idParams, body: confirmSchema }), ctrl.retry);
router.post('/posts/:id/cancel', requirePermission('social.publish'), params, ctrl.cancel);
router.post('/posts/:id/mark-published', requirePermission('social.publish'), validate({ params: idParams, body: markPublishedSchema }), ctrl.markPublished);

// Administrators: accounts and settings.
router.get('/settings', requirePermission('social.manage'), ctrl.settings);
router.patch('/settings', requirePermission('social.manage'), validate({ body: socialSettingsSchema }), ctrl.updateSettings);
router.get('/accounts', ctrl.accounts);
router.post('/accounts/:platform/connect', requirePermission('social.manage'), platformLimiter, validate({ params: platformParams, body: connectSchema }), ctrl.connect);
router.post('/accounts/:platform/connect-server', requirePermission('social.manage'), platformLimiter, validate({ params: platformParams }), ctrl.connectServer);
router.post('/accounts/:platform/disconnect', requirePermission('social.manage'), validate({ params: platformParams }), ctrl.disconnect);
router.post('/accounts/:platform/enabled', requirePermission('social.manage'), validate({ params: platformParams, body: enableSchema }), ctrl.setEnabled);
router.post('/accounts/:platform/check', requirePermission('social.manage'), platformLimiter, validate({ params: platformParams }), ctrl.check);

export default router;
