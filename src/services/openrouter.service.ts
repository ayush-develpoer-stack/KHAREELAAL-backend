import { env } from '../config/env';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';
import { freeModelChain, freeModelFor, freeOnly, isDailyFreeQuotaMessage } from './freeAi';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatResult<T = unknown> {
  data: T;
  rawText: string;
  model: string;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
  durationMs: number;
  /** Actual cost in USD when OpenRouter reports it (usage accounting); undefined otherwise. */
  costUsd?: number;
}

/** Output cap for free (zero-cost) reasoning models. */
const FREE_MIN_OUTPUT_TOKENS = 16000;

/** Thrown by this service; carries a stable code for logging & UI messages. */
export class AiServiceError extends ApiError {}

function extractJson(text: string): unknown {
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
        /* fallthrough */
      }
    }
  }
  throw new AiServiceError(502, 'The AI response could not be read. Please try again.', 'AI_INVALID_RESPONSE');
}

/**
 * Server-side OpenRouter client (OpenAI-compatible Chat Completions API).
 * The API key never leaves the backend.
 */
export async function chatJson<T = unknown>(
  messages: ChatMessage[],
  options: { model?: string; temperature?: number; maxTokens?: number } = {},
): Promise<ChatResult<T>> {
  if (!env.openRouterConfigured) {
    throw new AiServiceError(503, 'The AI service is not configured. Set OPENROUTER_API_KEY on the server.', 'AI_NOT_CONFIGURED');
  }
  // Zero-budget rule: a paid model id is never sent; free fallbacks are routed by OpenRouter itself.
  const model = freeModelFor(options.model || env.OPENROUTER_MODEL);
  const models = freeOnly() ? freeModelChain(model) : [model];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), env.OPENROUTER_TIMEOUT_MS);
  const started = Date.now();

  let response: Response;
  try {
    response = await fetch(`${env.OPENROUTER_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json',
        // Optional attribution headers recommended by OpenRouter.
        'HTTP-Referer': env.frontendOrigins[0] || 'http://localhost:3000',
        'X-Title': 'Newsroom AI Assistant',
      },
      body: JSON.stringify({
        model,
        ...(models.length > 1 ? { models } : {}),
        messages,
        temperature: options.temperature ?? 0.4,
        // Free models cost nothing per token; most are reasoning models whose hidden thinking counts toward the
        // output cap, so allow more room and ask for brief reasoning (otherwise long drafts come back empty).
        max_tokens: freeOnly() ? Math.max(options.maxTokens ?? 4000, FREE_MIN_OUTPUT_TOKENS) : (options.maxTokens ?? 4000),
        ...(freeOnly() ? { reasoning: { effort: 'low' } } : {}),
        response_format: { type: 'json_object' },
        // Ask OpenRouter to report the real cost of the call (used for budget tracking).
        usage: { include: true },
      }),
    });
  } catch (err: any) {
    clearTimeout(timeout);
    if (err?.name === 'AbortError') {
      throw new AiServiceError(504, 'The AI service did not respond in time. Please try again.', 'AI_TIMEOUT');
    }
    logger.error('OpenRouter network error', err);
    throw new AiServiceError(502, 'Could not connect to the AI service.', 'AI_NETWORK_ERROR');
  }
  clearTimeout(timeout);

  const bodyText = await response.text();
  let body: any = null;
  try {
    body = bodyText ? JSON.parse(bodyText) : null;
  } catch {
    /* non-JSON error pages */
  }

  if (!response.ok) {
    const upstreamMessage: string = body?.error?.message || bodyText.slice(0, 300);
    logger.warn(`OpenRouter ${response.status}: ${upstreamMessage}`);
    switch (response.status) {
      case 400:
        throw new AiServiceError(502, `The AI request was rejected: ${upstreamMessage}`, 'AI_BAD_REQUEST');
      case 401:
      case 403:
        throw new AiServiceError(502, 'The AI service API key is invalid or not authorised.', 'AI_AUTH_ERROR');
      case 402:
        throw new AiServiceError(402, 'The OpenRouter account does not have enough credits.', 'AI_INSUFFICIENT_CREDITS');
      case 404:
        throw new AiServiceError(502, `AI model "${model}" is not available. Check OPENROUTER_MODEL.`, 'AI_MODEL_NOT_FOUND');
      case 408:
        throw new AiServiceError(504, 'The AI service did not respond in time.', 'AI_TIMEOUT');
      case 429: {
        if (isDailyFreeQuotaMessage(upstreamMessage)) throw new AiServiceError(429, `The daily free AI allowance is used up: ${upstreamMessage}`, 'AI_FREE_QUOTA_EXHAUSTED');
        const retryAfter = response.headers.get('retry-after');
        throw new AiServiceError(429, `AI service rate limit reached. Please try again ${retryAfter ? `in ${retryAfter} seconds` : 'shortly'}.`, 'AI_RATE_LIMITED');
      }
      default:
        throw new AiServiceError(502, 'The AI service has a temporary problem. Please try again.', 'AI_UPSTREAM_ERROR');
    }
  }

  // OpenRouter can return 200 with an error object (e.g. provider failure mid-stream).
  if (body?.error) {
    throw new AiServiceError(502, `AI service error: ${body.error.message || 'unknown'}`, 'AI_UPSTREAM_ERROR');
  }
  const choice = body?.choices?.[0];
  const rawText: string = choice?.message?.content ?? '';
  if (!rawText) {
    const finish = String(choice?.finish_reason || '');
    const reasoning = body?.usage?.completion_tokens_details?.reasoning_tokens;
    const detail = `finish_reason=${finish || 'none'}, completion_tokens=${body?.usage?.completion_tokens ?? '?'}, reasoning_tokens=${reasoning ?? '?'}, model=${body?.model || model}`;
    if (finish === 'length') throw new AiServiceError(502, `The AI ran out of output room before answering (${detail}).`, 'AI_TRUNCATED');
    throw new AiServiceError(502, `The AI returned an empty response (${detail}). Please try again.`, 'AI_EMPTY_RESPONSE');
  }
  if (choice?.finish_reason === 'length') {
    logger.warn('OpenRouter response truncated (finish_reason=length)');
  }
  // Defence in depth: a free call must report zero cost. Anything else is logged loudly.
  if (freeOnly() && typeof body?.usage?.cost === 'number' && body.usage.cost > 0) {
    logger.error(`AI_FREE_ONLY: OpenRouter reported a non-zero cost (${body.usage.cost}) for model ${body?.model || model}. Check the free model list.`);
  }

  return {
    data: extractJson(rawText) as T,
    rawText,
    model: body?.model || model,
    usage: {
      promptTokens: body?.usage?.prompt_tokens ?? 0,
      completionTokens: body?.usage?.completion_tokens ?? 0,
      totalTokens: body?.usage?.total_tokens ?? 0,
    },
    durationMs: Date.now() - started,
    costUsd: typeof body?.usage?.cost === 'number' ? body.usage.cost : undefined,
  };
}
