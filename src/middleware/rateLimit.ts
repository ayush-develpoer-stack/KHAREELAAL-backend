import { ipKeyGenerator, rateLimit, type Options } from 'express-rate-limit';
import type { Request, Response } from 'express';
import { localizeMessage, requestLang } from '../utils/i18n';

const message = (msg: string) => ({ success: false, error: { code: 'RATE_LIMITED', message: msg } });

/**
 * Rate-limit response with a public (Hindi) message, translated to English when the client asks for it
 * (X-Client-Lang: en) or the request comes from a staff session.
 */
const localizedHandler = (msg: string) => (req: Request, res: Response, _next: unknown, options: Options) => {
  res.status(options.statusCode).json(message(localizeMessage(msg, requestLang(req))));
};

/** General API limit per IP. */
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 1000,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: localizedHandler('बहुत अधिक अनुरोध। कृपया कुछ देर बाद प्रयास करें।'),
});

/** Brute-force protection for login. Successful logins don't count. */
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: message('Too many sign-in attempts. Please try again in 15 minutes.'),
});

const userKey = (req: Request) => (req.user?.id ? `u:${req.user.id}` : ipKeyGenerator(req.ip || ''));

/** AI calls are expensive: limit per authenticated user. */
export const aiLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 30,
  keyGenerator: userKey,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: message('AI request limit reached. Please try again in 10 minutes.'),
});

export const uploadLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 100,
  keyGenerator: userKey,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: message('Upload limit reached. Please try again shortly.'),
});

/** View counter: one counted hit per IP per article per window is enough for "popular". */
export const viewLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: false,
  legacyHeaders: false,
  message: message('Too many requests'),
});

/** Public news submissions: a handful per hour per IP (a daily cap is also enforced in the service). */
export const submissionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: localizedHandler('बहुत अधिक प्रयास। कृपया एक घंटे बाद खबर भेजें।'),
});

/** Tracking lookups: slows down guessing of codes/tokens. */
export const trackLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: localizedHandler('बहुत अधिक अनुरोध। कुछ देर बाद प्रयास करें।'),
});

/** Newsletter subscribe/confirm/unsubscribe. */
export const newsletterLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: localizedHandler('बहुत अधिक प्रयास। कृपया बाद में प्रयास करें।'),
});

/** Analytics beacons. Generous, but stops a single client from flooding the counters. */
export const analyticsLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: false,
  legacyHeaders: false,
  message: message('Too many requests'),
});

/** Ad impression/click beacons: generous for real readers, caps scripted floods (each hit is also deduplicated). */
export const adEventLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: localizedHandler('बहुत अधिक अनुरोध। कृपया कुछ देर बाद प्रयास करें।'),
});
