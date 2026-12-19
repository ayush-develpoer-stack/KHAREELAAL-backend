import Anthropic from '@anthropic-ai/sdk';
import { env } from '../../config/env';
import type { AiProvider } from '../../models';
import { ApiError } from '../../utils/ApiError';
import { logger } from '../../utils/logger';
import { chatJson } from '../openrouter.service';
import { freeModelFor, freeOnly, providerAllowed } from '../freeAi';

/**
 * One interface over the AI providers the newsroom may use for automated drafts.
 * Keys come only from backend environment variables; nothing here is ever sent to the browser,
 * and error messages never include keys or full request URLs.
 */

export interface ProviderInfo {
  provider: AiProvider;
  label: string;
  configured: boolean;
  envVar: string;
  defaultModel: string;
  /** Zero-budget mode: only free models of this provider are used. */
  free?: boolean;
}

export function listProviders(): ProviderInfo[] {
  return [
    { provider: 'openrouter', label: freeOnly() ? 'OpenRouter — free models only (":free")' : 'OpenRouter (existing configuration; Claude, GPT and Gemini models)', configured: env.openRouterConfigured, envVar: 'OPENROUTER_API_KEY', defaultModel: freeOnly() ? env.OPENROUTER_FREE_MODEL : env.OPENROUTER_MODEL, free: freeOnly() || undefined },
    { provider: 'anthropic', label: 'Claude API (Anthropic, direct)', configured: Boolean(env.ANTHROPIC_API_KEY), envVar: 'ANTHROPIC_API_KEY', defaultModel: 'claude-opus-5-5' },
    { provider: 'openai', label: 'OpenAI API (direct)', configured: Boolean(env.OPENAI_API_KEY), envVar: 'OPENAI_API_KEY', defaultModel: env.OPENAI_MODEL },
    { provider: 'gemini', label: 'Gemini API (Google, direct)', configured: Boolean(env.GEMINI_API_KEY), envVar: 'GEMINI_API_KEY', defaultModel: env.GEMINI_MODEL },
  ];
}

export function resolveProviderModel(provider: AiProvider, model?: string | null): { provider: AiProvider; model: string } {
  const info = listProviders().find((p) => p.provider === provider);
  if (!info) throw new ApiError(400, `Unknown AI provider "${provider}"`, 'AI_PROVIDER_UNKNOWN');
  // Zero budget: paid providers are never called (no silent paid fallback either).
  if (!providerAllowed(provider)) throw new ApiError(402, `${info.label} is a paid API and AI_FREE_ONLY is on: it is never called.`, 'AI_PAID_PROVIDER_BLOCKED');
  if (!info.configured) throw new ApiError(503, `The AI provider "${info.label}" is not configured. Set ${info.envVar} on the server.`, 'AI_NOT_CONFIGURED');
  const chosen = (model || '').trim() || info.defaultModel;
  return { provider, model: provider === 'openrouter' ? freeModelFor(chosen) : chosen };
}

export interface GenerateResult {
  data: unknown;
  model: string;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
  /** Provider-reported cost (OpenRouter only); otherwise estimated by the caller from the price table. */
  providerCostUsd?: number;
  durationMs: number;
}

export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
  }
  throw new ApiError(502, 'The AI response could not be read. Please try again.', 'AI_INVALID_RESPONSE');
}

function httpError(provider: string, status: number, retryAfter?: string | null): ApiError {
  switch (status) {
    case 400:
      return new ApiError(502, `${provider} rejected the request (400). Check the model name in AI News Automation settings.`, 'AI_BAD_REQUEST');
    case 401:
    case 403:
      return new ApiError(502, `${provider}: the API key is invalid or not authorised.`, 'AI_AUTH_ERROR');
    case 402:
      return new ApiError(402, `${provider}: the account has insufficient credits.`, 'AI_INSUFFICIENT_CREDITS');
    case 404:
      return new ApiError(502, `${provider}: the selected model is not available.`, 'AI_MODEL_NOT_FOUND');
    case 408:
    case 504:
      return new ApiError(504, `${provider} did not respond in time.`, 'AI_TIMEOUT');
    case 429:
      return new ApiError(429, `${provider} rate limit reached${retryAfter ? ` (retry after ${retryAfter}s)` : ''}.`, 'AI_RATE_LIMITED');
    default:
      return new ApiError(502, `${provider} has a temporary problem (${status}).`, 'AI_UPSTREAM_ERROR');
  }
}

async function timedFetch(url: string, init: RequestInit, provider: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.AI_PROVIDER_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err: any) {
    if (err?.name === 'AbortError') throw new ApiError(504, `${provider} did not respond in time.`, 'AI_TIMEOUT');
    throw new ApiError(502, `Could not connect to ${provider}.`, 'AI_NETWORK_ERROR');
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- Anthropic (official SDK) ---------------- */

let anthropicClient: Anthropic | null = null;
function anthropic(): Anthropic {
  if (!anthropicClient) anthropicClient = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, timeout: env.AI_PROVIDER_TIMEOUT_MS, maxRetries: 2 });
  return anthropicClient;
}

/** Models that accept output_config.effort. */
const EFFORT_MODELS = /^claude-(fable-5|mythos-5|opus-5|sonnet-5|haiku-5-5|opus-4-[678])/;
/** Models that accept server-side refusal fallbacks (fallbacks: "default"). */
const FALLBACK_MODELS = /^claude-(fable-5-[12]|mythos-5-[12]|opus-5-5|opus-5$|sonnet-5-5)/;

async function callAnthropic(model: string, system: string, user: string, maxTokens: number): Promise<GenerateResult> {
  const started = Date.now();
  const params: Anthropic.Beta.MessageCreateParamsStreaming | any = {
    model,
    max_tokens: maxTokens,
    system,
    messages: [{ role: 'user', content: user }],
  };
  if (EFFORT_MODELS.test(model)) params.output_config = { effort: 'medium' };
  if (FALLBACK_MODELS.test(model)) {
    params.betas = ['server-side-fallback-2026-07-01'];
    params.fallbacks = 'default';
  }
  let message: Anthropic.Beta.BetaMessage;
  try {
    // Streaming avoids HTTP timeouts on long bilingual drafts; finalMessage() returns the complete response.
    message = await anthropic().beta.messages.stream(params).finalMessage();
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) throw httpError('Claude API', 429, err.headers?.get?.('retry-after'));
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) throw httpError('Claude API', 401);
    if (err instanceof Anthropic.NotFoundError) throw httpError('Claude API', 404);
    if (err instanceof Anthropic.BadRequestError) throw httpError('Claude API', 400);
    if (err instanceof Anthropic.APIConnectionTimeoutError) throw httpError('Claude API', 504);
    if (err instanceof Anthropic.APIError) throw httpError('Claude API', err.status ?? 502);
    logger.warn(`Claude API call failed: ${(err as Error)?.name}`);
    throw new ApiError(502, 'Could not connect to the Claude API.', 'AI_NETWORK_ERROR');
  }
  if (message.stop_reason === 'refusal') throw new ApiError(422, 'The Claude API declined to draft this story.', 'AI_REFUSED');
  if (message.stop_reason === 'max_tokens') throw new ApiError(502, 'The AI response was cut off (max tokens). Try again or shorten the story input.', 'AI_TRUNCATED');
  const text = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  if (!text.trim()) throw new ApiError(502, 'The AI returned an empty response.', 'AI_EMPTY_RESPONSE');
  const input = message.usage.input_tokens + (message.usage.cache_creation_input_tokens || 0) + (message.usage.cache_read_input_tokens || 0);
  return {
    data: extractJson(text),
    model: message.model || model,
    usage: { promptTokens: input, completionTokens: message.usage.output_tokens, totalTokens: input + message.usage.output_tokens },
    durationMs: Date.now() - started,
  };
}

/* ---------------- OpenAI (REST) ---------------- */

async function callOpenAI(model: string, system: string, user: string, maxTokens: number): Promise<GenerateResult> {
  const started = Date.now();
  const res = await timedFetch(
    `${env.OPENAI_BASE_URL.replace(/\/+$/, '')}/chat/completions`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        max_completion_tokens: maxTokens,
        response_format: { type: 'json_object' },
      }),
    },
    'OpenAI',
  );
  const body: any = await res.json().catch(() => null);
  if (!res.ok) throw httpError('OpenAI', res.status, res.headers.get('retry-after'));
  const choice = body?.choices?.[0];
  if (choice?.finish_reason === 'length') throw new ApiError(502, 'The AI response was cut off (max tokens).', 'AI_TRUNCATED');
  const text: string = choice?.message?.content || '';
  if (!text) throw new ApiError(502, 'OpenAI returned an empty response.', 'AI_EMPTY_RESPONSE');
  return {
    data: extractJson(text),
    model: body?.model || model,
    usage: { promptTokens: body?.usage?.prompt_tokens ?? 0, completionTokens: body?.usage?.completion_tokens ?? 0, totalTokens: body?.usage?.total_tokens ?? 0 },
    durationMs: Date.now() - started,
  };
}

/* ---------------- Gemini (REST) ---------------- */

async function callGemini(model: string, system: string, user: string, maxTokens: number): Promise<GenerateResult> {
  const started = Date.now();
  if (!/^[a-z0-9.\-]+$/i.test(model)) throw new ApiError(400, 'Invalid Gemini model name', 'AI_BAD_REQUEST');
  const res = await timedFetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: { 'x-goog-api-key': env.GEMINI_API_KEY || '', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { responseMimeType: 'application/json', maxOutputTokens: maxTokens },
      }),
    },
    'Gemini',
  );
  const body: any = await res.json().catch(() => null);
  if (!res.ok) throw httpError('Gemini', res.status, res.headers.get('retry-after'));
  const cand = body?.candidates?.[0];
  if (cand?.finishReason === 'MAX_TOKENS') throw new ApiError(502, 'The AI response was cut off (max tokens).', 'AI_TRUNCATED');
  if (cand?.finishReason === 'SAFETY' || body?.promptFeedback?.blockReason) throw new ApiError(422, 'Gemini declined to draft this story.', 'AI_REFUSED');
  const text: string = (cand?.content?.parts || []).map((p: any) => p?.text || '').join('');
  if (!text) throw new ApiError(502, 'Gemini returned an empty response.', 'AI_EMPTY_RESPONSE');
  const m = body?.usageMetadata || {};
  return {
    data: extractJson(text),
    model,
    usage: { promptTokens: m.promptTokenCount ?? 0, completionTokens: m.candidatesTokenCount ?? 0, totalTokens: m.totalTokenCount ?? 0 },
    durationMs: Date.now() - started,
  };
}

/* ---------------- Dispatcher ---------------- */

export async function generateJson(provider: AiProvider, model: string, system: string, user: string, maxTokens: number): Promise<GenerateResult> {
  if (!providerAllowed(provider)) throw new ApiError(402, `${provider} is a paid API and AI_FREE_ONLY is on: it is never called.`, 'AI_PAID_PROVIDER_BLOCKED');
  switch (provider) {
    case 'openrouter': {
      const r = await chatJson([{ role: 'system', content: system }, { role: 'user', content: user }], { model, maxTokens, temperature: 0.3 });
      return { data: r.data, model: r.model, usage: r.usage, providerCostUsd: r.costUsd, durationMs: r.durationMs };
    }
    case 'anthropic':
      return callAnthropic(model, system, user, maxTokens);
    case 'openai':
      return callOpenAI(model, system, user, maxTokens);
    case 'gemini':
      return callGemini(model, system, user, maxTokens);
    default:
      throw new ApiError(400, 'Unknown AI provider', 'AI_PROVIDER_UNKNOWN');
  }
}
