import type { CookieOptions, NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import type { PermissionKey } from '../config/permissions';
import { UserModel, type UserRole } from '../models';
import { hasPermission, resolveRole } from '../services/rbac.service';
import { ApiError } from '../utils/ApiError';

export const AUTH_COOKIE = 'kl_session';
export const CSRF_COOKIE = 'kl_csrf';
export const CSRF_HEADER = 'x-csrf-token';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  roleName: string;
  roleLevel: number;
  /** Raw permission keys of the role (may contain the "*" wildcard). */
  permissions: string[];
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

interface TokenPayload {
  sub: string;
  ver: number;
  iat?: number;
}

export const SESSION_MAX_AGE_MS = 7 * 24 * 3600_000;
/** Endpoints an account with a temporary password may still use (everything else answers 403). */
const ALLOWED_WHILE_PASSWORD_CHANGE_REQUIRED = new Set(['GET /api/auth/me', 'POST /api/auth/change-password']);

/** Sliding session: a token older than this is silently re-issued on the next request. */
const RENEW_AFTER_SECONDS = 24 * 3600;

export function signToken(userId: string, tokenVersion: number): string {
  return jwt.sign({ sub: userId, ver: tokenVersion } satisfies TokenPayload, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
    algorithm: 'HS256',
  });
}

/** Options shared by the session and CSRF cookies (clearCookie must match them). */
export function sessionCookieBase(): CookieOptions {
  return { secure: env.cookieSecure, sameSite: 'lax', path: '/' };
}

/** Removes the session and CSRF cookies (logout, or a session the server no longer accepts). */
export function clearSessionCookies(res: Response) {
  res.clearCookie(AUTH_COOKIE, { ...sessionCookieBase(), httpOnly: true });
  res.clearCookie(CSRF_COOKIE, { ...sessionCookieBase(), httpOnly: false });
}

/**
 * Verifies the session cookie and reloads the user so deactivation/password changes take effect immediately.
 * A cookie that is no longer accepted (expired, other JWT secret, user deleted or deactivated, password
 * changed) is removed in the 401 response. The cookie is HttpOnly, so the browser cannot remove it itself,
 * and the /admin route guard (which only checks that a cookie exists) would otherwise keep sending the
 * user from /admin/login back to the dashboard and never show the login form.
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.cookies?.[AUTH_COOKIE];
  if (!token) return next(ApiError.unauthorized());
  let payload: TokenPayload;
  try {
    payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }) as unknown as TokenPayload;
  } catch {
    clearSessionCookies(res);
    return next(ApiError.unauthorized('Your session has expired. Please sign in again.'));
  }
  const user = await UserModel.findById(payload.sub).lean();
  if (!user || !user.isActive || (user.tokenVersion ?? 0) !== payload.ver) {
    clearSessionCookies(res);
    return next(ApiError.unauthorized('Your session is invalid. Please sign in again.'));
  }
  const role = await resolveRole(user.role);
  // Public contributors (and any role without dashboard access) can never use staff endpoints.
  if (!hasPermission(role.permissions, 'dashboard.access')) {
    clearSessionCookies(res);
    return next(ApiError.forbidden('This account does not have dashboard access'));
  }
  if (user.mustChangePassword) {
    const route = `${req.method} ${(req.baseUrl + req.path).replace(/\/+$/, '')}`;
    if (!ALLOWED_WHILE_PASSWORD_CHANGE_REQUIRED.has(route)) {
      return next(new ApiError(403, 'Please change your temporary password before continuing.', 'PASSWORD_CHANGE_REQUIRED'));
    }
  }
  req.user = {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role,
    roleName: role.name,
    roleLevel: role.level,
    permissions: role.permissions,
  };
  if (payload.iat && Date.now() / 1000 - payload.iat > RENEW_AFTER_SECONDS) {
    res.cookie(AUTH_COOKIE, signToken(req.user.id, user.tokenVersion ?? 0), { ...sessionCookieBase(), httpOnly: true, maxAge: SESSION_MAX_AGE_MS });
  }
  next();
}

/** Every listed permission is required. Checked on the server for every protected route. */
export function requirePermission(...permissions: PermissionKey[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(ApiError.unauthorized());
    if (!permissions.every((p) => hasPermission(req.user!.permissions, p))) return next(ApiError.forbidden());
    next();
  };
}

/** At least one of the listed permissions is required. */
export function requireAnyPermission(...permissions: PermissionKey[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(ApiError.unauthorized());
    if (!permissions.some((p) => hasPermission(req.user!.permissions, p))) return next(ApiError.forbidden());
    next();
  };
}

export function can(req: Request, permission: PermissionKey): boolean {
  return Boolean(req.user && hasPermission(req.user.permissions, permission));
}

/**
 * True when the request carries a valid staff session. Used by analytics to leave out
 * newsroom traffic; never throws and never modifies the response.
 */
export async function hasStaffSession(req: Request): Promise<boolean> {
  const token = req.cookies?.[AUTH_COOKIE];
  if (!token) return false;
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }) as unknown as TokenPayload;
    const user = await UserModel.findById(payload.sub).select('isActive tokenVersion').lean();
    return Boolean(user?.isActive && (user.tokenVersion ?? 0) === payload.ver);
  } catch {
    return false;
  }
}
