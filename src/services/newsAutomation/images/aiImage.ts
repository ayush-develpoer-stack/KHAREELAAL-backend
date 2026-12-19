import { env } from '../../../config/env';
import { ApiError } from '../../../utils/ApiError';
import { FetchError, safeFetch } from '../safeFetch';

/**
 * AI featured illustrations. Server-side only: keys never reach the browser.
 *
 *   openrouter  POST {OPENROUTER_BASE_URL}/chat/completions with `modalities` (image models listed at
 *               https://openrouter.ai/models?output_modalities=image). Uses the existing OPENROUTER_API_KEY;
 *               OpenRouter requires a paid balance of at least $1 for image output (HTTP 402 otherwise).
 *   openai      POST {OPENAI_BASE_URL}/images/generations (OPENAI_API_KEY, model OPENAI_IMAGE_MODEL).
 *
 * The prompt always asks for a clearly illustrative editorial artwork — never a photo-realistic scene that could
 * pass as documentary evidence, never identifiable real people, text, logos or watermarks.
 */

export type AiImageProvider = 'openrouter' | 'openai';

export interface AiImageResult {
  buffer: Buffer;
  mime: string;
  model: string;
  costUsd: number;
  costSource: 'provider' | 'estimated';
  durationMs: number;
}

/** Topics for which the illustration shows objects/symbols only, no human figures at all. */
const NO_PEOPLE_TOPICS = new Set(['crime', 'disaster', 'communal', 'legal', 'allegations', 'national_security', 'health', 'viral_claim', 'elections', 'politics']);

export function buildImagePrompt(input: { subject: string; category?: string; location?: string; sensitivity?: string[]; aspectRatio: string }): string {
  const noPeople = (input.sensitivity || []).some((s) => NO_PEOPLE_TOPICS.has(s));
  const subject = input.subject
    .replace(/["“”]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
  return [
    `Editorial illustration for a Hindi news website article about: ${subject}.`,
    input.category ? `Section: ${input.category}.` : '',
    input.location ? `Setting: ${input.location}, India — suggest the place through generic architecture or landscape, not landmarks with signage.` : '',
    'Style: clean modern digital illustration (semi-flat, painterly shading), muted professional news palette, clearly an illustration and NOT a photograph.',
    noPeople
      ? 'Show symbolic objects or places only. No people, no faces, no bodies, no blood, no weapons in use, no damage that looks like real evidence.'
      : 'If people appear they must be small, anonymous, generic figures (no recognisable faces, no real public figures, no politicians, no uniforms with insignia).',
    'Absolutely no text, letters, numbers, captions, logos, flags with emblems, watermarks or signatures anywhere in the image.',
    `Composition for a ${input.aspectRatio} landscape featured image with the main subject centred, safe to crop to 1200x630.`,
  ]
    .filter(Boolean)
    .join(' ');
}

const SIGNATURES: [string, (b: Buffer) => boolean][] = [
  ['image/png', (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47],
  ['image/jpeg', (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['image/webp', (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP'],
];

/** Real image bytes (by magic number), at least 10 KB. Returns the MIME type or null. */
export function sniffImage(buffer: Buffer): string | null {
  if (!buffer || buffer.length < 10_000) return null;
  return SIGNATURES.find(([, test]) => test(buffer))?.[0] || null;
}

function httpFail(provider: string, status: number, body: string): ApiError {
  const msg = (() => {
    try {
      const j = JSON.parse(body);
      return String(j?.error?.message || j?.message || '').slice(0, 300);
    } catch {
      return '';
    }
  })();
  if (status === 401 || status === 403) return new ApiError(503, `${provider}: the API key was refused (${status}). ${msg}`.trim(), 'IMAGE_AUTH');
  if (status === 402) return new ApiError(503, `${provider}: insufficient credit for image generation (402). ${msg}`.trim(), 'IMAGE_NO_CREDIT');
  if (status === 404) return new ApiError(400, `${provider}: image model not found (404). ${msg}`.trim(), 'IMAGE_MODEL_NOT_FOUND');
  if (status === 400) return new ApiError(400, `${provider}: request rejected (400). ${msg}`.trim(), 'IMAGE_BAD_REQUEST');
  if (status === 429) return new ApiError(429, `${provider}: rate limit reached (429).`, 'IMAGE_RATE_LIMITED');
  return new ApiError(502, `${provider}: temporary error (${status}).`, 'IMAGE_UPSTREAM_ERROR');
}

async function timed(url: string, init: RequestInit, provider: string): Promise<Response> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), Math.max(env.IMAGE_HTTP_TIMEOUT_MS, 90_000));
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err: any) {
    if (err?.name === 'AbortError') throw new ApiError(504, `${provider}: image generation timed out.`, 'IMAGE_TIMEOUT');
    throw new ApiError(502, `${provider}: could not connect.`, 'IMAGE_NETWORK_ERROR');
  } finally {
    clearTimeout(t);
  }
}

async function decodeImageUrl(url: string, provider: string): Promise<Buffer> {
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    return Buffer.from(url.slice(comma + 1), 'base64');
  }
  try {
    const res = await safeFetch(url, { timeoutMs: env.IMAGE_HTTP_TIMEOUT_MS, maxBytes: 20 * 1024 * 1024, headers: { Accept: 'image/*' } });
    if (res.status !== 200) throw new ApiError(502, `${provider}: the generated image could not be downloaded (${res.status}).`, 'IMAGE_DOWNLOAD_FAILED');
    return res.buffer;
  } catch (err) {
    if (err instanceof FetchError) throw new ApiError(502, `${provider}: the generated image could not be downloaded (${err.code}).`, 'IMAGE_DOWNLOAD_FAILED');
    throw err;
  }
}

/** Image-only models reject a text modality; multimodal (Gemini-type) models need both. */
function modalitiesFor(model: string): string[] {
  return /gemini|nano-banana|gpt-5|gpt-4o/i.test(model) ? ['image', 'text'] : ['image'];
}

async function generateOpenRouter(model: string, prompt: string, aspectRatio: string): Promise<AiImageResult> {
  if (!env.OPENROUTER_API_KEY) throw new ApiError(503, 'OpenRouter is not configured (OPENROUTER_API_KEY).', 'IMAGE_NOT_CONFIGURED');
  const started = Date.now();
  const res = await timed(
    `${env.OPENROUTER_BASE_URL}/chat/completions`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json', 'HTTP-Referer': env.publicSiteUrl, 'X-Title': 'KHAREELAAL newsroom images' },
      body: JSON.stringify({ model, modalities: modalitiesFor(model), image_config: { aspect_ratio: aspectRatio }, usage: { include: true }, messages: [{ role: 'user', content: prompt }] }),
    },
    'OpenRouter',
  );
  const body = await res.text();
  if (!res.ok) throw httpFail('OpenRouter', res.status, body);
  let j: any;
  try {
    j = JSON.parse(body);
  } catch {
    throw new ApiError(502, 'OpenRouter returned invalid JSON for the image request.', 'IMAGE_INVALID_RESPONSE');
  }
  const url: string = j?.choices?.[0]?.message?.images?.[0]?.image_url?.url || '';
  if (!url) {
    const refusal = String(j?.choices?.[0]?.message?.content || j?.choices?.[0]?.finish_reason || '').slice(0, 200);
    throw new ApiError(502, `OpenRouter returned no image${refusal ? ` (${refusal})` : ''}.`, 'IMAGE_EMPTY');
  }
  const buffer = await decodeImageUrl(url, 'OpenRouter');
  const mime = sniffImage(buffer);
  if (!mime) throw new ApiError(502, 'OpenRouter returned data that is not a valid image.', 'IMAGE_INVALID');
  const cost = Number(j?.usage?.cost);
  return { buffer, mime, model: String(j?.model || model), costUsd: Number.isFinite(cost) ? cost : NaN, costSource: Number.isFinite(cost) ? 'provider' : 'estimated', durationMs: Date.now() - started };
}

const OPENAI_SIZE: Record<string, string> = { '16:9': '1536x1024', '3:2': '1536x1024', '4:3': '1536x1024', '1:1': '1024x1024' };
/** Approximate list prices (USD) per 1536x1024 image, used only for the budget when no cost is reported. */
const OPENAI_ESTIMATE: Record<string, number> = { low: 0.016, medium: 0.063, high: 0.25 };

async function generateOpenAI(model: string, prompt: string, aspectRatio: string, quality: 'standard' | 'high'): Promise<AiImageResult> {
  if (!env.OPENAI_API_KEY) throw new ApiError(503, 'OpenAI is not configured (OPENAI_API_KEY).', 'IMAGE_NOT_CONFIGURED');
  const started = Date.now();
  const q = quality === 'high' ? 'medium' : 'low';
  const res = await timed(
    `${env.OPENAI_BASE_URL}/images/generations`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt, n: 1, size: OPENAI_SIZE[aspectRatio] || '1536x1024', quality: q }),
    },
    'OpenAI',
  );
  const body = await res.text();
  if (!res.ok) throw httpFail('OpenAI', res.status, body);
  let j: any;
  try {
    j = JSON.parse(body);
  } catch {
    throw new ApiError(502, 'OpenAI returned invalid JSON for the image request.', 'IMAGE_INVALID_RESPONSE');
  }
  const item = j?.data?.[0];
  const buffer = item?.b64_json ? Buffer.from(item.b64_json, 'base64') : item?.url ? await decodeImageUrl(item.url, 'OpenAI') : Buffer.alloc(0);
  const mime = sniffImage(buffer);
  if (!mime) throw new ApiError(502, 'OpenAI returned no valid image.', 'IMAGE_INVALID');
  return { buffer, mime, model, costUsd: OPENAI_ESTIMATE[q], costSource: 'estimated', durationMs: Date.now() - started };
}

export function defaultImageModel(provider: AiImageProvider): string {
  return provider === 'openai' ? env.OPENAI_IMAGE_MODEL : env.OPENROUTER_IMAGE_MODEL;
}

export function aiImageProviderConfigured(provider: AiImageProvider): boolean {
  if (env.AI_FREE_ONLY) return false;
  return provider === 'openai' ? Boolean(env.OPENAI_API_KEY) : Boolean(env.OPENROUTER_API_KEY);
}

export async function generateAiImage(provider: AiImageProvider, model: string, prompt: string, opts: { aspectRatio: string; quality: 'standard' | 'high' }): Promise<AiImageResult> {
  // Zero budget: no image model is free (OpenRouter image output needs paid credit; OpenAI is paid).
  if (env.AI_FREE_ONLY) throw new ApiError(402, 'AI illustrations are paid on every available provider and AI_FREE_ONLY is on: none are generated.', 'IMAGE_PAID_BLOCKED');
  return provider === 'openai' ? generateOpenAI(model, prompt, opts.aspectRatio, opts.quality) : generateOpenRouter(model, prompt, opts.aspectRatio);
}
