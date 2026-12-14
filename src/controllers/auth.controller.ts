import type { Request, Response } from 'express';
import {
  AUTH_COOKIE,
  CSRF_COOKIE,
  SESSION_MAX_AGE_MS,
  clearSessionCookies,
  sessionCookieBase as baseCookie,
  signToken,
} from '../middleware/auth';
import { generateCsrfToken } from '../middleware/csrf';
import { UserModel } from '../models';
import * as authService from '../services/auth.service';
import { expandPermissions, hasPermission, resolveRole } from '../services/rbac.service';
import { ApiError } from '../utils/ApiError';
import { sendSuccess } from '../utils/response';

function setSessionCookies(res: Response, token: string) {
  res.cookie(AUTH_COOKIE, token, { ...baseCookie(), httpOnly: true, maxAge: SESSION_MAX_AGE_MS });
  // Readable by the dashboard JS so it can echo it in the X-CSRF-Token header.
  res.cookie(CSRF_COOKIE, generateCsrfToken(), { ...baseCookie(), httpOnly: false, maxAge: SESSION_MAX_AGE_MS });
}

/** Strips credentials and internal security counters from a lean user document. */
export function publicUser(user: Record<string, any>) {
  const { passwordHash: _p, failedLoginAttempts: _f, lockUntil: _l, tokenVersion: _t, __v: _v, ...safe } = user;
  return safe;
}

async function sessionPayload(user: Record<string, any>) {
  const role = await resolveRole(user.role);
  return {
    user: publicUser(user),
    role: { key: role.key, name: role.name, level: role.level },
    permissions: expandPermissions(role.permissions),
  };
}

export async function login(req: Request, res: Response) {
  const user = await authService.authenticate(req.body.email, req.body.password);
  const role = await resolveRole(user.role);
  if (!hasPermission(role.permissions, 'dashboard.access')) {
    throw ApiError.forbidden('This account does not have dashboard access');
  }
  setSessionCookies(res, signToken(String(user._id), user.tokenVersion ?? 0));
  sendSuccess(res, await sessionPayload(user.toObject()));
}

export async function logout(_req: Request, res: Response) {
  clearSessionCookies(res);
  sendSuccess(res, { loggedOut: true });
}

export async function me(req: Request, res: Response) {
  const user = await UserModel.findById(req.user!.id).lean();
  if (!user) throw ApiError.unauthorized();
  // Re-issue the CSRF cookie if it was cleared while the session is still valid.
  if (!req.cookies?.[CSRF_COOKIE]) {
    res.cookie(CSRF_COOKIE, generateCsrfToken(), { ...baseCookie(), httpOnly: false, maxAge: SESSION_MAX_AGE_MS });
  }
  sendSuccess(res, await sessionPayload(user));
}

export async function changePassword(req: Request, res: Response) {
  const user = await authService.changePassword(req.user!.id, req.body.currentPassword, req.body.newPassword);
  setSessionCookies(res, signToken(String(user._id), user.tokenVersion ?? 0));
  sendSuccess(res, { changed: true });
}
