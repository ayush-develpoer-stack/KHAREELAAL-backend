import { Router } from 'express';
import * as ctrl from '../controllers/taxonomy.controller';
import { requireAuth, requirePermission } from '../middleware/auth';
import { idParams, validate } from '../middleware/validate';
import { slugParams } from '../validators/article.validator';
import { categorySchema, reorderCategoriesSchema, updateCategorySchema } from '../validators/taxonomy.validator';

const router = Router();

router.get('/', ctrl.listPublicCategories);
router.get('/admin/all', requireAuth, ctrl.listAdminCategories);
router.get('/slug/:slug', validate({ params: slugParams }), ctrl.getPublicCategory);
router.post('/', requireAuth, requirePermission('categories.manage'), validate({ body: categorySchema }), ctrl.createCategory);
router.put('/reorder', requireAuth, requirePermission('categories.manage'), validate({ body: reorderCategoriesSchema }), ctrl.reorderCategories);
router.put('/:id', requireAuth, requirePermission('categories.manage'), validate({ params: idParams, body: updateCategorySchema }), ctrl.updateCategory);
router.delete('/:id', requireAuth, requirePermission('categories.manage'), validate({ params: idParams }), ctrl.deleteCategory);

export default router;
