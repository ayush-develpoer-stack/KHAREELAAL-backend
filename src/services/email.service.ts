import { env } from '../config/env';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';

/**
 * Minimal Resend client (https://resend.com/docs/api-reference). The API key never leaves
 * the backend. Calls are serialised with a minimum gap (RESEND_MIN_INTERVAL_MS) so bulk
 * sends stay inside Resend's per-team request rate limit.
 */

/** Resend accepts at most 100 emails per batch request. */
export const RESEND_BATCH_LIMIT = 100;

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text?: string;
  headers?: Record<string, string>;
  replyTo?: string;
}

export function assertEmailConfigured() {
  if (!env.resendConfigured) {
    throw ApiError.unavailable('The email service is not configured. Set RESEND_API_KEY and NEWSLETTER_FROM_EMAIL on the server.', 'EMAIL_NOT_CONFIGURED');
  }
}

function fromAddress() {
  return `${env.NEWSLETTER_FROM_NAME} <${env.NEWSLETTER_FROM_EMAIL}>`;
}

let queue: Promise<unknown> = Promise.resolve();
let lastCallAt = 0;

/** Serialises every Resend call and keeps the configured gap between them. */
function throttled<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    const wait = lastCallAt + env.RESEND_MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCallAt = Date.now();
    return fn();
  });
  queue = run.catch(() => undefined);
  return run;
}

async function call<T>(path: string, body: unknown, idempotencyKey?: string): Promise<T> {
  return throttled(async () => {
    let attempt = 0;
    // Retry only on 429 / 5xx, with backoff; never retry validation errors.
    for (;;) {
      attempt += 1;
      const res = await fetch(`${env.RESEND_BASE_URL.replace(/\/$/, '')}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
      }).catch((err) => {
        logger.error('Resend network error', err);
        throw ApiError.unavailable('Could not connect to the email service', 'EMAIL_NETWORK_ERROR');
      });
      const json: any = await res.json().catch(() => null);
      if (res.ok) return json as T;
      const message = json?.message || json?.error?.message || `HTTP ${res.status}`;
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        const retryAfter = Number(res.headers.get('retry-after')) || attempt * 2;
        logger.warn(`Resend ${res.status}, retrying in ${retryAfter}s: ${message}`);
        await new Promise((r) => setTimeout(r, retryAfter * 1000));
        continue;
      }
      logger.warn(`Resend ${res.status}: ${message}`);
      if (res.status === 401 || res.status === 403) throw ApiError.unavailable('The Resend API key is invalid or the domain is not verified', 'EMAIL_AUTH');
      if (res.status === 429) throw new ApiError(429, 'Email sending limit reached. Please try again later.', 'EMAIL_RATE_LIMITED');
      throw new ApiError(502, `The email could not be sent: ${message}`, 'EMAIL_SEND_FAILED');
    }
  });
}

function toPayload(m: EmailMessage) {
  return {
    from: fromAddress(),
    to: [m.to],
    subject: m.subject,
    html: m.html,
    ...(m.text ? { text: m.text } : {}),
    ...(m.headers ? { headers: m.headers } : {}),
    ...(m.replyTo ? { reply_to: m.replyTo } : {}),
  };
}

export async function sendEmail(message: EmailMessage, idempotencyKey?: string): Promise<{ id: string }> {
  assertEmailConfigured();
  return call<{ id: string }>('/emails', toPayload(message), idempotencyKey);
}

/** Sends up to 100 individual emails in one request. Returns the accepted message IDs. */
export async function sendBatch(messages: EmailMessage[], idempotencyKey?: string): Promise<string[]> {
  assertEmailConfigured();
  if (messages.length > RESEND_BATCH_LIMIT) throw new Error(`Batch larger than ${RESEND_BATCH_LIMIT}`);
  if (!messages.length) return [];
  const res = await call<{ data?: { id: string }[] }>('/emails/batch', messages.map(toPayload), idempotencyKey);
  return (res?.data || []).map((d) => d.id);
}

/** Fire-and-forget transactional mail (submission receipts etc.): failures are only logged. */
export function sendEmailQuietly(message: EmailMessage) {
  if (!env.resendConfigured) return;
  sendEmail(message).catch((err) => logger.warn(`Transactional email to a reader failed: ${(err as Error).message}`));
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Simple branded wrapper used by every email (inline styles: email clients ignore <style>). */
export function emailLayout(opts: { title: string; bodyHtml: string; footerHtml?: string; siteName: string; siteUrl: string }) {
  return `<!doctype html><html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(opts.title)}</title></head>
<body style="margin:0;background:#f6f1e7;font-family:'Noto Sans Devanagari',Mukta,Arial,sans-serif;color:#171717">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f6f1e7;padding:24px 0"><tr><td align="center">
<table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:8px;overflow:hidden;border:1px solid #e8e1d5">
<tr><td style="background:#c8102e;padding:16px 24px;border-bottom:4px solid #f5b800"><a href="${escapeHtml(opts.siteUrl)}" style="color:#ffffff;font-size:22px;font-weight:700;text-decoration:none">${escapeHtml(opts.siteName)}</a></td></tr>
<tr><td style="padding:24px;font-size:16px;line-height:1.7">${opts.bodyHtml}</td></tr>
<tr><td style="padding:16px 24px;background:#fffdf7;border-top:1px solid #e8e1d5;font-size:12px;color:#666666;line-height:1.6">${opts.footerHtml || ''}</td></tr>
</table></td></tr></table></body></html>`;
}
