import { Router } from 'express';
import * as ctrl from '../controllers/taxonomy.controller';
import { requireAuth, requirePermission } from '../middleware/auth';
import { idParams, validate } from '../middleware/validate';
import { slugParams } from '../validators/article.validator';
import { authorSchema, updateAuthorSchema } from '../validators/taxonomy.validator';

const router = Router();

router.get('/slug/:slug', validate({ params: slugParams }), ctrl.getPublicAuthor);
router.get('/', requireAuth, ctrl.listAuthors);
router.post('/', requireAuth, requirePermission('authors.manage'), validate({ body: authorSchema }), ctrl.createAuthor);
router.put('/:id', requireAuth, requirePermission('authors.manage'), validate({ params: idParams, body: updateAuthorSchema }), ctrl.updateAuthor);
router.delete('/:id', requireAuth, requirePermission('authors.manage'), validate({ params: idParams }), ctrl.deleteAuthor);

export default router;
