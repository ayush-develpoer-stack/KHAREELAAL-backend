import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import { ApiError } from '../utils/ApiError';
import { AUTH_COOKIE, CSRF_COOKIE, CSRF_HEADER } from './auth';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Public, anonymous endpoints of the website. Their handlers never read the session, so a CSRF
 * token protects nothing there (anyone may call them without a cookie). They are exempt because
 * the website does not send the token: otherwise a staff member who is signed in to the dashboard
 * on the same host (cookies are not separated by port, e.g. localhost:3000 / :3001) would get
 * 403 CSRF_INVALID on view beacons, newsletter sign-up and news submission.
 * Paths are relative to the /api mount; exact match only.
 */
const PUBLIC_POST_PATHS = new Set([
  '/analytics/track',
  '/newsletter/subscribe',
  '/newsletter/confirm',
  '/newsletter/unsubscribe',
  '/newsletter/unsubscribe/one-click',
  '/submissions',
  '/submissions/track/resubmit',
  '/ads/impression',
]);

export function generateCsrfToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function timingSafeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/**
 * Double-submit CSRF protection for cookie-authenticated requests.
 * The session cookie is HttpOnly + SameSite=Lax; in addition, any state-changing request
 * that carries a session must echo the (readable) CSRF cookie in the X-CSRF-Token header,
 * and, when an Origin header is present, it must be one of the allowed frontend origins.
 */
export function csrfProtection(req: Request, _res: Response, next: NextFunction) {
  if (SAFE_METHODS.has(req.method)) return next();
  if (!req.cookies?.[AUTH_COOKIE]) return next(); // unauthenticated requests are handled by requireAuth
  if (req.method === 'POST' && PUBLIC_POST_PATHS.has(req.path.replace(/\/+$/, '') || '/')) return next();

  const origin = req.get('origin');
  if (origin && !env.allowedOrigins.includes(origin.replace(/\/$/, ''))) {
    return next(ApiError.forbidden('अनुरोध का स्रोत अमान्य है'));
  }
  const cookieToken = req.cookies?.[CSRF_COOKIE];
  const headerToken = req.get(CSRF_HEADER);
  if (!cookieToken || !headerToken || !timingSafeEqual(String(cookieToken), String(headerToken))) {
    return next(new ApiError(403, 'सुरक्षा टोकन अमान्य है। पृष्ठ रीफ़्रेश करके पुनः प्रयास करें।', 'CSRF_INVALID'));
  }
  next();
}
