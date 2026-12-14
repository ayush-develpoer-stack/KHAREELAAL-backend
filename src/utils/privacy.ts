import crypto from 'node:crypto';
import { env } from '../config/env';

const SALT = env.ANALYTICS_SALT || crypto.createHash('sha256').update(`analytics:${env.JWT_SECRET}`).digest('hex');

/** One-way, salted hash. Used for IPs and visitor IDs so no raw identifier is stored. */
export function privacyHash(value: string, scope = ''): string {
  return crypto.createHmac('sha256', SALT).update(`${scope}|${value}`).digest('hex').slice(0, 32);
}

export function randomToken(bytes = 24): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
