import { AIUsageLogModel, AutomationCounterModel, AutomationSettingsModel, type AiProvider } from '../../models';
import { ApiError } from '../../utils/ApiError';

/**
 * Starting price table (USD per 1M tokens). These are defaults only: prices change, so the admin
 * edits them in AI News Automation → Settings. Budgets are enforced against this table whenever
 * a provider does not report the real cost.
 */
export const DEFAULT_PRICING = [
  { provider: 'anthropic', model: 'claude-opus-5-5', inputPerMillion: 4, outputPerMillion: 20 },
  { provider: 'anthropic', model: 'claude-sonnet-5-5', inputPerMillion: 2, outputPerMillion: 10 },
  { provider: 'anthropic', model: 'claude-haiku-5-5', inputPerMillion: 0.1, outputPerMillion: 0.5 },
  { provider: 'openrouter', model: 'anthropic/claude-sonnet-5-5', inputPerMillion: 2, outputPerMillion: 10 },
  { provider: 'openrouter', model: 'openai/gpt-4o-mini', inputPerMillion: 0.15, outputPerMillion: 0.6 },
  { provider: 'openai', model: 'gpt-4o-mini', inputPerMillion: 0.15, outputPerMillion: 0.6 },
] as const;

export async function getAutomationSettings() {
  const existing = await AutomationSettingsModel.findOne({ key: 'news' });
  if (existing) return existing;
  try {
    return await AutomationSettingsModel.create({ key: 'news', modelPricing: DEFAULT_PRICING.map((p) => ({ ...p })) });
  } catch (err: any) {
    if (err?.code === 11000) return (await AutomationSettingsModel.findOne({ key: 'news' }))!;
    throw err;
  }
}
export type AutomationSettingsDoc = Awaited<ReturnType<typeof getAutomationSettings>>;

/** Calendar day / month in India (the newsroom's time zone), e.g. "2026-12-15" / "2026-12". */
export function istDay(date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
export function istDayStart(date = new Date()): Date {
  return new Date(`${istDay(date)}T00:00:00+05:30`);
}
export function istMonthStart(date = new Date()): Date {
  return new Date(`${istDay(date).slice(0, 7)}-01T00:00:00+05:30`);
}

export function priceFor(settings: AutomationSettingsDoc, provider: AiProvider, model: string) {
  // Free OpenRouter models cost nothing (verified $0 catalogue price; calls also report usage.cost = 0).
  if (provider === 'openrouter' && /:free$/.test(model)) return { provider, model, inputPerMillion: 0, outputPerMillion: 0 };
  const list = (settings.modelPricing || []) as { provider: string; model: string; inputPerMillion: number; outputPerMillion: number }[];
  return list.find((p) => p.provider === provider && p.model === model) || list.find((p) => p.provider === provider && model.startsWith(p.model)) || null;
}

export function estimateCost(price: { inputPerMillion: number; outputPerMillion: number }, promptTokens: number, completionTokens: number) {
  return (promptTokens * price.inputPerMillion + completionTokens * price.outputPerMillion) / 1_000_000;
}

export async function spentUsd(since: Date): Promise<number> {
  const [row] = await AIUsageLogModel.aggregate([
    { $match: { action: { $in: ['news_draft', 'social_caption', 'image_relevance'] }, createdAt: { $gte: since } } },
    { $group: { _id: null, total: { $sum: '$costUsd' } } },
  ]);
  return row?.total || 0;
}

export async function usageSnapshot(settings: AutomationSettingsDoc) {
  const counter = await AutomationCounterModel.findOne({ key: `gen:${istDay()}` }).lean();
  const [today, month] = await Promise.all([spentUsd(istDayStart()), spentUsd(istMonthStart())]);
  return {
    generationsToday: counter?.count || 0,
    maxGenerationsPerDay: settings.maxGenerationsPerDay,
    spentTodayUsd: Math.round(today * 10000) / 10000,
    dailyBudgetUsd: settings.dailyBudgetUsd,
    spentMonthUsd: Math.round(month * 10000) / 10000,
    monthlyBudgetUsd: settings.monthlyBudgetUsd,
  };
}

/**
 * Reserves one generation against the daily limit and checks the worst-case cost of the call
 * against the daily and monthly budgets. Throws a clear LIMIT_REACHED error instead of exceeding a
 * limit. Call `release()` if the call is not made after all.
 */
export async function reserveGeneration(settings: AutomationSettingsDoc, worstCaseUsd: number) {
  const key = `gen:${istDay()}`;
  const max = settings.maxGenerationsPerDay;
  if (max <= 0) throw new ApiError(429, 'AI generation limit: the daily maximum is set to 0.', 'LIMIT_REACHED');
  try {
    // Atomic: only increments while count < max. When the limit is reached the filter does not match
    // and the upsert collides with the existing key (E11000) → limit reached.
    await AutomationCounterModel.findOneAndUpdate({ key, count: { $lt: max } }, { $inc: { count: 1 } }, { upsert: true, new: true });
  } catch (err: any) {
    if (err?.code === 11000) throw new ApiError(429, `Daily AI generation limit reached (${max}). Raise it in AI News Automation → Settings or wait until tomorrow (IST).`, 'LIMIT_REACHED');
    throw err;
  }
  const release = () => AutomationCounterModel.updateOne({ key, count: { $gt: 0 } }, { $inc: { count: -1 } }).then(() => undefined);
  try {
    // A free model costs nothing: only the daily call count applies (a ₹0 budget must not block free calls).
    if (worstCaseUsd <= 0) return { release };
    const [today, month] = await Promise.all([spentUsd(istDayStart()), spentUsd(istMonthStart())]);
    if (today + worstCaseUsd > settings.dailyBudgetUsd) {
      throw new ApiError(429, `Daily AI budget would be exceeded ($${today.toFixed(4)} spent of $${settings.dailyBudgetUsd}; this draft may cost up to $${worstCaseUsd.toFixed(4)}).`, 'LIMIT_REACHED');
    }
    if (month + worstCaseUsd > settings.monthlyBudgetUsd) {
      throw new ApiError(429, `Monthly AI budget would be exceeded ($${month.toFixed(4)} spent of $${settings.monthlyBudgetUsd}; this draft may cost up to $${worstCaseUsd.toFixed(4)}).`, 'LIMIT_REACHED');
    }
  } catch (err) {
    await release();
    throw err;
  }
  return { release };
}
