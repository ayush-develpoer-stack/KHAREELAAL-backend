import type { Request, Response } from 'express';
import { UserModel } from '../models';
import * as authService from '../services/auth.service';
import { assertCanManageRole, resolveRole, type Actor } from '../services/rbac.service';
import { ApiError } from '../utils/ApiError';
import { escapeRegex } from '../utils/slug';
import { sendSuccess } from '../utils/response';
import { publicUser } from './auth.controller';
import { recordAudit } from '../services/audit.service';

function actorOf(req: Request): Actor {
  return { id: req.user!.id, roleLevel: req.user!.roleLevel, permissions: req.user!.permissions };
}

export async function listUsers(req: Request, res: Response) {
  const q = req.validatedQuery || {};
  const filter: Record<string, unknown> = {};
  if (q.role) filter.role = q.role;
  if (q.status) filter.isActive = q.status === 'active';
  if (q.q) {
    const rx = { $regex: escapeRegex(q.q), $options: 'i' };
    filter.$or = [{ name: rx }, { email: rx }, { phone: rx }];
  }
  const users = await UserModel.find(filter).sort({ createdAt: 1 }).lean();
  sendSuccess(res, users.map(publicUser));
}

export async function createUser(req: Request, res: Response) {
  await assertCanManageRole(actorOf(req), req.body.role);
  const user = await authService.createUser(req.body, req.user!.id);
  await recordAudit(req, 'user.create', 'User', String(user._id), { email: user.email, role: user.role });
  sendSuccess(res, user.toJSON(), 201);
}

export async function updateUser(req: Request, res: Response) {
  const id = String(req.params.id);
  const { password, ...rest } = req.body as { password?: string; name?: string; role?: string; isActive?: boolean; phone?: string; designation?: string };
  if (id === req.user!.id && (rest.role !== undefined || rest.isActive === false)) {
    throw ApiError.badRequest('You cannot change your own role or status');
  }
  const target = await authService.ensureNotLastSuperAdmin(id, rest);
  if (id !== req.user!.id) {
    // Both the user's current role and the new one must be below the actor's level.
    await assertCanManageRole(actorOf(req), target.role);
    if (rest.role) await assertCanManageRole(actorOf(req), rest.role);
  }
  const update: Record<string, unknown> = { ...rest };
  const inc: Record<string, number> = {};
  if (password) {
    update.passwordHash = await authService.hashPassword(password);
    inc.tokenVersion = 1;
  }
  if (rest.isActive === false || rest.role) inc.tokenVersion = 1; // force re-login with the new permissions
  const user = await UserModel.findByIdAndUpdate(id, { $set: update, ...(Object.keys(inc).length ? { $inc: inc } : {}) }, { returnDocument: 'after', runValidators: true });
  if (!user) throw ApiError.notFound('User not found');
  await recordAudit(req, 'user.update', 'User', id, { fields: Object.keys(req.body).map((k) => (k === 'password' ? 'password(reset)' : k)) });
  sendSuccess(res, user.toJSON());
}

export async function deleteUser(req: Request, res: Response) {
  const id = String(req.params.id);
  if (id === req.user!.id) throw ApiError.badRequest('You cannot delete your own account');
  const target = await authService.ensureNotLastSuperAdmin(id, { deleting: true });
  await assertCanManageRole(actorOf(req), target.role);
  await UserModel.findByIdAndDelete(id);
  await recordAudit(req, 'user.delete', 'User', id, { email: target.email });
  sendSuccess(res, { deleted: true });
}

/** Lightweight list of staff for filters (any dashboard user). */
export async function listStaffOptions(_req: Request, res: Response) {
  const users = await UserModel.find({ isActive: true }).select('name role').sort({ name: 1 }).lean();
  sendSuccess(res, users);
}

export async function roleOf(req: Request, res: Response) {
  sendSuccess(res, await resolveRole(req.user!.role));
}
