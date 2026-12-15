import crypto from 'node:crypto';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';

/**
 * Social access tokens are stored encrypted (AES-256-GCM). The key is derived from
 * SOCIAL_TOKEN_SECRET, which lives only in the server environment. Without it, no account can be
 * connected and stored tokens cannot be read (they fail closed: publishing reports NOT_CONFIGURED).
 */
function key(): Buffer {
  if (!env.socialTokenSecret) {
    throw new ApiError(503, 'Social media is not configured on the server: set SOCIAL_TOKEN_SECRET (32+ characters) in the backend environment.', 'SOCIAL_NOT_CONFIGURED');
  }
  return crypto.createHash('sha256').update(`khareelaal-social:${env.socialTokenSecret}`).digest();
}

export function socialCryptoReady(): boolean {
  return Boolean(env.socialTokenSecret);
}

export function encryptToken(token: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}

export function decryptToken(blob: string): string {
  const [version, iv, tag, data] = String(blob || '').split('.');
  if (version !== 'v1' || !iv || !tag || !data) throw new ApiError(409, 'No access token is stored for this account. Connect it again.', 'SOCIAL_NOT_CONNECTED');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  } catch (err) {
    if (err instanceof ApiError) throw err;
    // Wrong key (SOCIAL_TOKEN_SECRET changed) or tampered data.
    throw new ApiError(409, 'The stored access token cannot be read (the server secret changed). Connect the account again.', 'SOCIAL_TOKEN_UNREADABLE');
  }
}
