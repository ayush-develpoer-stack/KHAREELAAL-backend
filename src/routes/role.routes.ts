import { Router, type Request, type Response } from 'express';
import { PERMISSIONS } from '../config/permissions';
import { requireAuth, requireAnyPermission, requirePermission } from '../middleware/auth';
import { idParams, validate } from '../middleware/validate';
import { recordAudit } from '../services/audit.service';
import * as rbac from '../services/rbac.service';
import { sendSuccess } from '../utils/response';
import { createRoleSchema, updateRoleSchema } from '../validators/auth.validator';

const actor = (req: Request) => ({ id: req.user!.id, roleLevel: req.user!.roleLevel, permissions: req.user!.permissions });

export const roleRouter = Router();
roleRouter.use(requireAuth);
// Anyone who manages users needs the role list to pick a role.
roleRouter.get('/', requireAnyPermission('users.view', 'roles.manage'), async (_req: Request, res: Response) => {
  sendSuccess(res, await rbac.listRoles());
});
roleRouter.post('/', requirePermission('roles.manage'), validate({ body: createRoleSchema }), async (req: Request, res: Response) => {
  const role = await rbac.createRole(req.body, actor(req));
  await recordAudit(req, 'role.create', 'Role', String(role._id), { key: role.key, permissions: role.permissions });
  sendSuccess(res, role, 201);
});
roleRouter.put('/:id', requirePermission('roles.manage'), validate({ params: idParams, body: updateRoleSchema }), async (req: Request, res: Response) => {
  const role = await rbac.updateRole(String(req.params.id), req.body, actor(req));
  await recordAudit(req, 'role.update', 'Role', String(role._id), { key: role.key, permissions: role.permissions });
  sendSuccess(res, role);
});
roleRouter.delete('/:id', requirePermission('roles.manage'), validate({ params: idParams }), async (req: Request, res: Response) => {
  await rbac.deleteRole(String(req.params.id));
  await recordAudit(req, 'role.delete', 'Role', String(req.params.id));
  sendSuccess(res, { deleted: true });
});

export const permissionRouter = Router();
permissionRouter.get('/', requireAuth, requireAnyPermission('users.view', 'roles.manage'), (_req: Request, res: Response) => {
  sendSuccess(res, Object.entries(PERMISSIONS).map(([key, p]) => ({ key, ...p })));
});
