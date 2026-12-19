import { env } from '../config/env';
import { logger } from '../utils/logger';

/**
 * Zero-budget guard (AI_FREE_ONLY, default ON).
 *
 * Only models that cost nothing may be called:
 *   - OpenRouter models whose id ends in ":free" (verified $0 prompt + completion price on the OpenRouter catalogue;
 *     every call also reports usage.cost, which is checked to be 0).
 *   - Gemini direct only when the owner confirms the key is a free-tier AI Studio key (GEMINI_FREE_TIER=true).
 * Paid providers (Claude API, OpenAI) are refused outright. A paid OpenRouter model id is never called: the free
 * default model is used instead and the substitution is logged. Fallbacks are free models only.
 */

export function isFreeOpenRouterModel(model: string): boolean {
  return /:free$/.test((model || '').trim());
}

export function freeOnly(): boolean {
  return env.AI_FREE_ONLY;
}

export function providerAllowed(provider: string): boolean {
  if (!freeOnly()) return true;
  if (provider === 'openrouter') return true;
  if (provider === 'gemini') return env.GEMINI_FREE_TIER;
  return false;
}

const warned = new Set<string>();
/** The model to use for an OpenRouter call under the zero-budget rule. */
export function freeModelFor(requested: string | undefined): string {
  const model = (requested || '').trim();
  if (!freeOnly()) return model || env.OPENROUTER_MODEL;
  if (model && isFreeOpenRouterModel(model)) return model;
  if (model && !warned.has(model)) {
    warned.add(model);
    logger.warn(`AI_FREE_ONLY: paid model "${model}" replaced by the free model "${env.OPENROUTER_FREE_MODEL}" (no paid calls are made).`);
  }
  return env.OPENROUTER_FREE_MODEL;
}

/** Primary + free fallbacks (OpenRouter "models" routing: the next one is tried when one is rate-limited). */
export function freeModelChain(primary: string): string[] {
  const list = [primary, ...env.OPENROUTER_FREE_FALLBACK_MODELS.split(',').map((s) => s.trim())].filter((m) => m && isFreeOpenRouterModel(m));
  return [...new Set(list)].slice(0, 3);
}

/** Next reset of OpenRouter's daily free-model allowance (UTC midnight). */
export function nextFreeQuotaReset(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 5));
}

/** OpenRouter's message when the account's daily free-model requests are used up. */
export function isDailyFreeQuotaMessage(message: string): boolean {
  return /free-models-per-day|per[- ]day|daily (free )?limit/i.test(message || '');
}
