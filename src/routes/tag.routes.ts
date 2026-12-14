import { Router } from 'express';
import * as ctrl from '../controllers/taxonomy.controller';
import { requireAuth, requirePermission } from '../middleware/auth';
import { idParams, validate } from '../middleware/validate';
import { slugParams } from '../validators/article.validator';
import { tagSchema, updateTagSchema } from '../validators/taxonomy.validator';

const router = Router();
const managers = [requireAuth, requirePermission('tags.manage')];

router.get('/slug/:slug', validate({ params: slugParams }), ctrl.getPublicTag);
router.get('/', requireAuth, ctrl.listTags);
router.post('/', ...managers, validate({ body: tagSchema }), ctrl.createTag);
router.put('/:id', ...managers, validate({ params: idParams, body: updateTagSchema }), ctrl.updateTag);
router.delete('/:id', ...managers, validate({ params: idParams }), ctrl.deleteTag);

export default router;
