import { AIUsageLogModel } from '../../../models';
import { ApiError } from '../../../utils/ApiError';
import { generateJson, resolveProviderModel } from '../aiProviders';
import { estimateCost, priceFor, reserveGeneration, type AutomationSettingsDoc } from '../settings';
import type { LicensedCandidate } from './licensed';

/**
 * Relevance check for licensed photos. Keyword overlap alone is not enough (e.g. "government portal" matched a
 * photo of a college gate), so before a photo is used the newsroom's text model looks at the story and the
 * candidates' own titles/descriptions and picks one that genuinely fits — or none.
 *
 * It is a normal AI call: it counts against the daily AI-call limit and the daily/monthly budget. When the check
 * cannot run (AI off, limit reached, provider error) NO licensed photo is used: the image stays pending.
 */

const SYSTEM = `KHAREELAAL_IMAGE_RELEVANCE
You choose a file photo for a Hindi news story. You only see text descriptions of candidate photos.
Pick a candidate ONLY if it plainly shows the story's subject or setting (same kind of place, object or activity),
so readers would not be misled. Reject photos of a different place type, a different institution, a named person,
an unrelated event, logos, maps, documents or screenshots. Prefer generic scenes over identifiable individuals.
When in doubt, choose none. Reply with JSON only: {"choice": <candidate number or 0 for none>, "reason": "<short English reason>"}`;

export interface RelevanceVerdict {
  index: number; // -1 = none
  reason: string;
  model: string;
  costUsd: number;
}

export async function judgeRelevance(
  settings: AutomationSettingsDoc,
  story: { headline: string; brief: string; category: string; location: string },
  candidates: LicensedCandidate[],
): Promise<RelevanceVerdict> {
  if (!settings.aiGenerationEnabled) throw new ApiError(409, 'AI generation is switched off, so photo relevance cannot be checked.', 'AI_GENERATION_OFF');
  const { provider, model } = resolveProviderModel(settings.aiProvider as any, settings.aiModel);
  const list = candidates
    .slice(0, 6)
    .map((c, i) => `${i + 1}. ${c.title.replace(/\.(jpe?g|png|webp)$/i, '')} — ${c.matchText.replace(/\s+/g, ' ').slice(0, 260)}`)
    .join('\n');
  const user = `Story headline (English): ${story.headline || '-'}\nWhat image would fit: ${story.brief || '-'}\nSection: ${story.category || '-'}\nPlace: ${story.location || '-'}\n\nCandidates:\n${list}`;
  const price = priceFor(settings, provider, model) || { inputPerMillion: 5, outputPerMillion: 20 };
  const { release } = await reserveGeneration(settings, estimateCost(price, Math.ceil((SYSTEM.length + user.length) / 2.5), 200));
  let result;
  try {
    result = await generateJson(provider, model, SYSTEM, user, 200);
  } catch (err) {
    await release();
    await AIUsageLogModel.create({ action: 'image_relevance', model, provider, success: false, errorCode: (err as any)?.code || 'ERROR', errorMessage: (err as Error).message.slice(0, 500) }).catch(() => undefined);
    throw err;
  }
  const costUsd = result.providerCostUsd ?? estimateCost(price, result.usage.promptTokens, result.usage.completionTokens);
  await AIUsageLogModel.create({ action: 'image_relevance', model: result.model, provider, ...result.usage, durationMs: result.durationMs, success: true, costUsd, costSource: result.providerCostUsd !== undefined ? 'provider' : 'estimated' }).catch(() => undefined);
  const data = (result.data || {}) as { choice?: unknown; reason?: unknown };
  const n = Number(data.choice);
  const index = Number.isInteger(n) && n >= 1 && n <= Math.min(6, candidates.length) ? n - 1 : -1;
  return { index, reason: String(data.reason || '').slice(0, 300), model: result.model, costUsd };
}
