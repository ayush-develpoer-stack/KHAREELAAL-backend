import { Router } from 'express';
import * as ctrl from '../controllers/article.controller';
import { requireAuth, requireAnyPermission, requirePermission } from '../middleware/auth';
import { idParams, validate } from '../middleware/validate';
import {
  adminListQuery,
  approveSchema,
  createArticleSchema,
  flagsSchema,
  noteSchema,
  publicListQuery,
  publishSchema,
  reasonSchema,
  scheduleSchema,
  slugParams,
  updateArticleSchema, assignSchema } from '../validators/article.validator';

const router = Router();

/* ---- Public (published content only) ---- */
router.get('/', validate({ query: publicListQuery }), ctrl.listPublic);
router.get('/home', ctrl.homepage);
router.get('/slug/:slug', validate({ params: slugParams }), ctrl.getBySlug);
// View counting moved to POST /api/analytics/view (privacy-preserving, deduplicated).

/* ---- Dashboard. Fine-grained ownership/status rules live in the services. ---- */
const params = validate({ params: idParams });
router.use('/admin', requireAuth);
router.get('/admin/list', validate({ query: adminListQuery }), ctrl.listAdmin);
router.get('/admin/:id', params, ctrl.getOne);
router.get('/admin/:id/history', params, ctrl.history);

router.post('/', requireAuth, requirePermission('articles.create'), validate({ body: createArticleSchema }), ctrl.create);
router.put('/:id', requireAuth, requireAnyPermission('articles.edit_own', 'articles.edit_any'), validate({ params: idParams, body: updateArticleSchema }), ctrl.update);
router.patch('/:id/flags', requireAuth, requirePermission('articles.flags'), validate({ params: idParams, body: flagsSchema }), ctrl.setFlags);
router.delete('/:id', requireAuth, requirePermission('articles.delete'), params, ctrl.remove);
router.post('/:id/translation/review', requireAuth, requirePermission('articles.review'), params, ctrl.reviewTranslation);

// Workflow
router.post('/:id/submit', requireAuth, requirePermission('articles.submit'), validate({ params: idParams, body: noteSchema }), ctrl.submit);
router.post('/:id/start-review', requireAuth, requirePermission('articles.review'), params, ctrl.startReview);
router.post('/:id/request-changes', requireAuth, requirePermission('articles.review'), validate({ params: idParams, body: reasonSchema }), ctrl.requestChanges);
router.post('/:id/reject', requireAuth, requirePermission('articles.review'), validate({ params: idParams, body: reasonSchema }), ctrl.reject);
router.post('/:id/editor-approve', requireAuth, requirePermission('articles.review'), validate({ params: idParams, body: noteSchema }), ctrl.editorApprove);
router.post('/:id/approve', requireAuth, requirePermission('articles.approve'), validate({ params: idParams, body: approveSchema }), ctrl.adminApprove);
router.post('/:id/publish', requireAuth, requirePermission('articles.publish'), validate({ params: idParams, body: publishSchema }), ctrl.publish);
router.post('/:id/unpublish', requireAuth, requirePermission('articles.publish'), validate({ params: idParams, body: noteSchema }), ctrl.unpublish);
router.post('/:id/archive', requireAuth, requirePermission('articles.publish'), params, ctrl.archive);
router.post('/:id/restore', requireAuth, requirePermission('articles.publish'), params, ctrl.restore);
router.post('/:id/schedule', requireAuth, requirePermission('articles.publish'), validate({ params: idParams, body: scheduleSchema }), ctrl.schedule);
router.post('/:id/unschedule', requireAuth, requirePermission('articles.publish'), params, ctrl.unschedule);
router.post('/:id/assign', requireAuth, requirePermission('articles.approve'), validate({ params: idParams, body: assignSchema }), ctrl.assign);

export default router;
