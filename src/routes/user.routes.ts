import { Router } from 'express';
import * as ctrl from '../controllers/user.controller';
import { requireAuth, requirePermission } from '../middleware/auth';
import { idParams, validate } from '../middleware/validate';
import { createUserSchema, updateUserSchema, userListQuery } from '../validators/auth.validator';

const router = Router();
router.use(requireAuth);

router.get('/options', ctrl.listStaffOptions);
router.get('/', requirePermission('users.view'), validate({ query: userListQuery }), ctrl.listUsers);
router.post('/', requirePermission('users.manage'), validate({ body: createUserSchema }), ctrl.createUser);
router.put('/:id', requirePermission('users.manage'), validate({ params: idParams, body: updateUserSchema }), ctrl.updateUser);
router.delete('/:id', requirePermission('users.manage'), validate({ params: idParams }), ctrl.deleteUser);

export default router;
