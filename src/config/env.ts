import path from 'node:path';
import fs from 'node:fs';
import dotenv from 'dotenv';
import { z } from 'zod';

/**
 * Load environment files in priority order:
 *   .env.<NODE_ENV>.local → .env.<NODE_ENV> → .env.local → .env
 * The first file that gives a key a NON-EMPTY value wins; an empty line such as
 * `CLOUDINARY_API_KEY=` in .env.development no longer hides the real value in .env.
 * Values already present in process.env always win.
 */
const nodeEnv = process.env.NODE_ENV || 'development';
const root = path.resolve(__dirname, '..', '..');
const fromFiles: Record<string, string> = {};
for (const file of [`.env.${nodeEnv}.local`, `.env.${nodeEnv}`, '.env.local', '.env']) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) continue;
  for (const [key, value] of Object.entries(dotenv.parse(fs.readFileSync(full)))) {
    if (fromFiles[key] === undefined || (fromFiles[key] === '' && value !== '')) fromFiles[key] = value;
  }
}
for (const [key, value] of Object.entries(fromFiles)) {
  // A variable set in the real environment wins even when empty (tests use that to disable providers).
  if (process.env[key] === undefined) process.env[key] = value;
}

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  FRONTEND_URL: z.string().default('http://localhost:3000'),
  /** Demo (sample) advertisements are hidden in production unless this is 'true'. */
  ADS_DEMO_IN_PRODUCTION: z.string().optional(),
  /** Origin(s) of the separate admin dashboard, comma-separated. */
  ADMIN_URL: z.string().default('http://localhost:3001'),
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  COOKIE_SECURE: optionalString,
  TRUST_PROXY: z.coerce.number().int().min(0).default(1),

  OPENROUTER_API_KEY: optionalString,
  OPENROUTER_MODEL: z.string().default('openai/gpt-4o-mini'),
  OPENROUTER_BASE_URL: z.string().url().default('https://openrouter.ai/api/v1'),
  OPENROUTER_TIMEOUT_MS: z.coerce.number().int().positive().default(120000),

  /* News automation — optional direct AI providers (OpenRouter above remains the default). */
  ANTHROPIC_API_KEY: optionalString,
  OPENAI_API_KEY: optionalString,
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
  /** OpenAI-compatible endpoint (default: OpenAI). Server configuration only; never settable from the admin. */
  OPENAI_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
  /** Zero-budget mode: only verified-free AI models are ever called (see services/freeAi.ts). Default ON. */
  AI_FREE_ONLY: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  /** Free OpenRouter models (ids ending in ":free"), verified 2026-12-19: $0 price, Hindi JSON output works. */
  OPENROUTER_FREE_MODEL: z.string().default('nvidia/nemotron-3.5-super-vl:free'),
  OPENROUTER_FREE_FALLBACK_MODELS: z.string().default('prime-intellect/intellect-4:free,google/gemma-4-31b-it:free'),
  /** Set true only for a Google AI Studio key on a project WITHOUT billing (free tier). */
  GEMINI_FREE_TIER: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  /* Featured images: AI illustration models and licensed photo libraries (all optional). */
  OPENROUTER_IMAGE_MODEL: z.string().default('google/gemini-nano-banana-2.1'),
  OPENAI_IMAGE_MODEL: z.string().default('gpt-image-1'),
  PEXELS_API_KEY: optionalString,
  PIXABAY_API_KEY: optionalString,
  IMAGE_HTTP_TIMEOUT_MS: z.coerce.number().int().min(2000).max(180000).default(25000),
  WIKIMEDIA_API_URL: z.string().url().default('https://commons.wikimedia.org/w/api.php'),
  PEXELS_API_URL: z.string().url().default('https://api.pexels.com/v1/search'),
  PIXABAY_API_URL: z.string().url().default('https://pixabay.com/api/'),
  /** Built-in official source catalog sync from the worker (set false to disable, e.g. in tests). */
  SOURCE_CATALOG_AUTO_SYNC: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  GEMINI_API_KEY: optionalString,
  GEMINI_MODEL: z.string().default('gemini-2.5-flash'),
  AI_PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().default(180000),
  /** In-process news worker (checks every minute; fetch cadence comes from the admin settings). */
  NEWS_AUTOMATION_WORKER_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  /** How often the in-process worker checks for due work (ms). The fetch interval itself is an admin setting. */
  NEWS_AUTOMATION_TICK_MS: z.coerce.number().int().min(5000).max(3600000).default(60000),
  /** Secret for POST /api/news-automation/cron/tick (external scheduler, e.g. Render Cron Job). Min 32 chars. */
  NEWS_AUTOMATION_CRON_SECRET: optionalString,

  /* Social media automation (official APIs only). Tokens are stored encrypted with this secret. */
  /** 32+ random characters. Required before any social account can be connected. Changing it disconnects all accounts. */
  SOCIAL_TOKEN_SECRET: optionalString,
  META_GRAPH_BASE_URL: z.string().url().default('https://graph.facebook.com'),
  META_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v26.0'),
  /** Optional: lets the server read token expiry (debug_token). Never sent to the browser. */
  META_APP_ID: optionalString,
  META_APP_SECRET: optionalString,
  /**
   * Optional server-side Meta credentials for "Connect using server credentials" in the admin panel.
   * META_ACCESS_TOKEN may be a Page token or a user token (exchanged for a long-lived Page token when
   * the app id/secret are set). It is only read on the server, encrypted into the database on
   * connect, and never sent to the browser. The IDs pin which Page / Instagram account is accepted.
   */
  META_ACCESS_TOKEN: optionalString,
  /** Numeric ids. A malformed value never stops the server: it is reported as invalid and ignored. */
  FACEBOOK_PAGE_ID: optionalString,
  INSTAGRAM_ACCOUNT_ID: optionalString,
  /** Server-level kill switches. Unset or "true" = the admin switch decides; "false" = never publish there. */
  FACEBOOK_PUBLISHING_ENABLED: optionalString,
  INSTAGRAM_PUBLISHING_ENABLED: optionalString,
  /** Tests only (NODE_ENV=test): fetch Instagram images for the pre-check from this origin instead of res.cloudinary.com. */
  SOCIAL_TEST_IMAGE_ORIGIN: optionalString,
  LINKEDIN_API_BASE_URL: z.string().url().default('https://api.linkedin.com'),
  /** LinkedIn Marketing API version (YYYYMM). LinkedIn retires versions after about a year. */
  LINKEDIN_API_VERSION: z.string().regex(/^\d{6}$/).default('202611'),
  SOCIAL_HTTP_TIMEOUT_MS: z.coerce.number().int().min(2000).max(120000).default(20000),
  /** Public website address used in social links (default: the first FRONTEND_URL). */
  PUBLIC_SITE_URL: optionalString,
  /** Shared secret for the website's POST /api/revalidate (instant updates). Min 32 chars; unset = time-based refresh only. */
  REVALIDATE_SECRET: optionalString,
  /** Optional override of the revalidation endpoint (default: PUBLIC_SITE_URL + /api/revalidate). */
  REVALIDATE_URL: optionalString,

  CLOUDINARY_CLOUD_NAME: optionalString,
  CLOUDINARY_API_KEY: optionalString,
  CLOUDINARY_API_SECRET: optionalString,
  CLOUDINARY_FOLDER: z.string().default('khareelaal'),
  /** Development only: store images on local disk when Cloudinary is not configured. Never used in production. */
  LOCAL_UPLOADS_ENABLED: z.enum(['true', 'false']).optional(),
  LOCAL_UPLOADS_DIR: z.string().default('.data/uploads'),
  /** Address browsers use to reach this API directly (for local upload URLs). */
  PUBLIC_API_URL: z.string().optional(),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(5),

  SCHEDULER_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().min(5000).default(30000),

  RESEND_API_KEY: optionalString,
  RESEND_BASE_URL: z.string().url().default('https://api.resend.com'),
  NEWSLETTER_FROM_EMAIL: optionalString,
  NEWSLETTER_FROM_NAME: z.string().default('KHAREELAAL'),
  /** Minimum gap between Resend API calls (Resend applies a per-team requests-per-second limit). */
  RESEND_MIN_INTERVAL_MS: z.coerce.number().int().min(100).default(600),
  /** Upper bound of recipients one campaign may reach (protects the account's sending quota). */
  NEWSLETTER_MAX_RECIPIENTS: z.coerce.number().int().positive().default(5000),

  /** Rotates the privacy-preserving visitor hash; defaults to a value derived from JWT_SECRET. */
  ANALYTICS_SALT: optionalString,

  ADMIN_NAME: optionalString,
  ADMIN_EMAIL: optionalString,
  ADMIN_PASSWORD: optionalString,
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('❌ Invalid environment configuration:');
  for (const issue of parsed.error.issues) console.error(`   - ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}

const raw = parsed.data;

function splitOrigins(value: string): string[] {
  return value.split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);
}

/** Development only: http://localhost:3001 and http://127.0.0.1:3001 are the same app; accept both. */
function withLoopbackAliases(origins: string[]): string[] {
  if (raw.NODE_ENV === 'production') return origins;
  const out = new Set(origins);
  for (const o of origins) {
    if (/^https?:\/\/localhost(:|$)/.test(o)) out.add(o.replace('//localhost', '//127.0.0.1'));
    if (/^https?:\/\/127\.0\.0\.1(:|$)/.test(o)) out.add(o.replace('//127.0.0.1', '//localhost'));
  }
  return [...out];
}

export const env = {
  ...raw,
  isProduction: raw.NODE_ENV === 'production',
  adsDemoInProduction: raw.ADS_DEMO_IN_PRODUCTION === 'true',
  /** Comma-separated list allowed, e.g. "https://site.com,https://www.site.com" */
  frontendOrigins: splitOrigins(raw.FRONTEND_URL),
  adminOrigins: splitOrigins(raw.ADMIN_URL),
  /** Every browser origin allowed to call the API (public site + admin dashboard). */
  allowedOrigins: withLoopbackAliases([...new Set([...splitOrigins(raw.FRONTEND_URL), ...splitOrigins(raw.ADMIN_URL)])]),
  resendConfigured: Boolean(raw.RESEND_API_KEY && raw.NEWSLETTER_FROM_EMAIL),
  cookieSecure: raw.COOKIE_SECURE ? raw.COOKIE_SECURE === 'true' : raw.NODE_ENV === 'production',
  cloudinaryConfigured: Boolean(raw.CLOUDINARY_CLOUD_NAME && raw.CLOUDINARY_API_KEY && raw.CLOUDINARY_API_SECRET),
  openRouterConfigured: Boolean(raw.OPENROUTER_API_KEY),
  socialTokenSecret: raw.SOCIAL_TOKEN_SECRET && raw.SOCIAL_TOKEN_SECRET.length >= 32 ? raw.SOCIAL_TOKEN_SECRET : undefined,
  /** false only when the server explicitly forbids publishing on that platform. */
  socialPublishingAllowed: {
    facebook: !/^(false|0|no|off)$/i.test(raw.FACEBOOK_PUBLISHING_ENABLED || ''),
    instagram: !/^(false|0|no|off)$/i.test(raw.INSTAGRAM_PUBLISHING_ENABLED || ''),
    linkedin: true,
  } as Record<'facebook' | 'instagram' | 'linkedin', boolean>,
  publicSiteUrl: (raw.PUBLIC_SITE_URL || splitOrigins(raw.FRONTEND_URL)[0] || 'http://localhost:3000').replace(/\/$/, ''),
  newsCronSecret: raw.NEWS_AUTOMATION_CRON_SECRET && raw.NEWS_AUTOMATION_CRON_SECRET.length >= 32 ? raw.NEWS_AUTOMATION_CRON_SECRET : undefined,
  revalidateSecret: raw.REVALIDATE_SECRET && raw.REVALIDATE_SECRET.length >= 32 ? raw.REVALIDATE_SECRET : undefined,
  revalidateUrl: (raw.REVALIDATE_URL || `${(raw.PUBLIC_SITE_URL || splitOrigins(raw.FRONTEND_URL)[0] || 'http://localhost:3000').replace(/\/$/, '')}/api/revalidate`).replace(/\/$/, ''),
  /**
   * Local-disk image storage: development (and tests that opt in) only, and only while Cloudinary is
   * not configured. Hard-off in production whatever the variable says.
   */
  localUploadsEnabled:
    raw.NODE_ENV !== 'production' &&
    !(raw.CLOUDINARY_CLOUD_NAME && raw.CLOUDINARY_API_KEY && raw.CLOUDINARY_API_SECRET) &&
    (raw.LOCAL_UPLOADS_ENABLED ? raw.LOCAL_UPLOADS_ENABLED === 'true' : raw.NODE_ENV === 'development'),
  /** Static /uploads is served outside production (also for demo images from npm run seed:demo). */
  serveLocalUploads: raw.NODE_ENV !== 'production',
  publicApiUrl: (raw.PUBLIC_API_URL || `http://localhost:${raw.PORT}`).replace(/\/$/, ''),
};

export type Env = typeof env;

/** Name reported by / and /api/health. */
export const SERVICE_NAME = 'khareelaal-api';
