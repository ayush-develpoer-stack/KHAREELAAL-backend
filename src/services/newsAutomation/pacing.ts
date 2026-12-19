/**
 * Pacing for automatic drafting: spreads the free daily AI allowance over the whole IST day instead of
 * spending it in a burst right after the 00:05 reset.
 *
 * Pure functions (no database): the worker feeds in the numbers, so the rules are unit-tested directly.
 *
 * Three rules, all must allow a draft:
 *  1. Daily limit: calls used today < maxPerDay (the hard limit in reserveGeneration still applies).
 *  2. Minimum gap: at least `minMinutesBetweenPublishes` since the last AUTO-PUBLISHED article. A held or
 *     rejected draft does not start the gap, so the next cycle can try the next story straight away.
 *  3. Spread: calls used so far today <= the share of the day that has passed (+ a small burst), so held
 *     drafts cannot burn the whole allowance by the afternoon.
 */

/** The daily counter resets at IST midnight; drafting restarts 5 minutes later (matches the limit requeue). */
export const RESET_OFFSET_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
/** Calls allowed above the even-spread line (lets a held draft be followed by the next story at once). */
export const SPREAD_BURST = 2;

export type PacingReason = 'ok' | 'disabled' | 'daily_limit' | 'min_gap' | 'spread';

export interface PacingInput {
  now: Date;
  /** Start of the current IST day (00:00 IST). */
  dayStart: Date;
  maxAiCallsPerCycle: number;
  minMinutesBetweenPublishes: number;
  spreadAcrossDay: boolean;
  maxPerDay: number;
  usedToday: number;
  lastAutoPublishAt: Date | null;
}

export interface PacingPlan {
  /** AI drafting calls this cycle may make (0 = none). */
  slots: number;
  reason: PacingReason;
  /** Earliest time the next automatic draft may start (null = now / unknown). */
  nextDraftAt: Date | null;
}

export function nextResetAt(dayStart: Date): Date {
  return new Date(dayStart.getTime() + DAY_MS + RESET_OFFSET_MS);
}

/** Calls the even-spread rule allows by `now` (before the daily cap). */
export function spreadAllowance(now: Date, dayStart: Date, maxPerDay: number): number {
  const windowStart = dayStart.getTime() + RESET_OFFSET_MS;
  const windowMs = DAY_MS - RESET_OFFSET_MS;
  const elapsed = Math.min(windowMs, Math.max(0, now.getTime() - windowStart));
  return Math.floor((maxPerDay * elapsed) / windowMs) + SPREAD_BURST;
}

export function planDrafting(i: PacingInput): PacingPlan {
  const perCycle = Math.max(0, Math.floor(i.maxAiCallsPerCycle));
  if (perCycle === 0 || i.maxPerDay <= 0) return { slots: 0, reason: 'disabled', nextDraftAt: null };

  const remaining = Math.max(0, i.maxPerDay - i.usedToday);
  if (remaining === 0) return { slots: 0, reason: 'daily_limit', nextDraftAt: nextResetAt(i.dayStart) };

  const gapMs = Math.max(0, i.minMinutesBetweenPublishes) * 60_000;
  if (gapMs > 0 && i.lastAutoPublishAt) {
    const until = i.lastAutoPublishAt.getTime() + gapMs;
    if (until > i.now.getTime()) return { slots: 0, reason: 'min_gap', nextDraftAt: new Date(until) };
  }

  let slots = Math.min(perCycle, remaining);
  if (i.spreadAcrossDay) {
    const spreadLeft = spreadAllowance(i.now, i.dayStart, i.maxPerDay) - i.usedToday;
    if (spreadLeft <= 0) {
      // Time at which the allowance reaches usedToday + 1.
      const windowMs = DAY_MS - RESET_OFFSET_MS;
      const needed = i.usedToday + 1 - SPREAD_BURST;
      const at = i.dayStart.getTime() + RESET_OFFSET_MS + Math.ceil((needed * windowMs) / i.maxPerDay);
      return { slots: 0, reason: 'spread', nextDraftAt: new Date(Math.max(at, i.now.getTime())) };
    }
    slots = Math.min(slots, spreadLeft);
  }
  return { slots, reason: 'ok', nextDraftAt: null };
}

export const PUBLISH_STALE_HOURS = 3;

/**
 * For the external monitor: true when no automatic article was published for 3 hours although the
 * system should be publishing (not paused, auto-publish on, daily limit not used up, not just after the reset).
 */
export function publishStale(i: {
  now: Date;
  dayStart: Date;
  lastAutoPublishAt: Date | null;
  limitReached: boolean;
  active: boolean;
}): boolean {
  if (!i.active || i.limitReached) return false;
  const staleMs = PUBLISH_STALE_HOURS * 3600_000;
  // Right after the reset, give the new day 3 hours before complaining.
  if (i.now.getTime() - (i.dayStart.getTime() + RESET_OFFSET_MS) < staleMs) return false;
  return !i.lastAutoPublishAt || i.now.getTime() - i.lastAutoPublishAt.getTime() > staleMs;
}
