import { Router } from 'express';
import * as ctrl from '../controllers/media.controller';
import { requireAuth, requirePermission } from '../middleware/auth';
import { uploadLimiter } from '../middleware/rateLimit';
import { imageUpload, verifyImageSignature } from '../middleware/upload';
import { idParams, validate } from '../middleware/validate';
import { mediaListQuery, mediaUpdateSchema, uploadFieldsSchema } from '../validators/taxonomy.validator';

const router = Router();
router.use(requireAuth, requirePermission('media.upload'));

router.get('/', validate({ query: mediaListQuery }), ctrl.listMedia);
router.post('/', uploadLimiter, imageUpload.single('file'), verifyImageSignature, validate({ body: uploadFieldsSchema }), ctrl.uploadMedia);
router.post('/embed/parse', ctrl.parseEmbed);
router.get('/:id/usage', validate({ params: idParams }), ctrl.mediaUsage);
router.put('/:id', validate({ params: idParams, body: mediaUpdateSchema }), ctrl.updateMedia);
router.put('/:id/file', uploadLimiter, validate({ params: idParams }), imageUpload.single('file'), verifyImageSignature, ctrl.replaceMedia);
router.delete('/:id', validate({ params: idParams }), ctrl.deleteMedia);

export default router;
