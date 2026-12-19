import { env } from '../config/env';
import { ArticleModel, CategoryModel } from '../models';
import { logger } from '../utils/logger';

/**
 * Instant website updates: asks the Next.js site (POST /api/revalidate) to refresh the pages an article
 * appears on (homepage, latest, its categories, the article in both languages, sitemaps and RSS).
 *
 * Fire-and-forget by design: it never throws, never blocks publishing and gives up after a short timeout.
 * Without REVALIDATE_SECRET (or when the site is unreachable) the time-based refresh (60–600 s) still applies.
 */
const TIMEOUT_MS = 6000;

export interface RevalidatePayload {
  slugs: string[];
  categories: string[];
  reason: string;
}

export async function buildRevalidatePayload(articleId: string, reason: string, extraSlugs: string[] = []): Promise<RevalidatePayload | null> {
  const article = await ArticleModel.findById(articleId).select('slug category').lean();
  if (!article) return extraSlugs.length ? { slugs: extraSlugs, categories: [], reason } : null;
  const categories: string[] = [];
  const cat = article.category ? await CategoryModel.findById(article.category).select('slug parent').lean() : null;
  if (cat?.slug) categories.push(cat.slug);
  if (cat?.parent) {
    const parent = await CategoryModel.findById(cat.parent).select('slug').lean();
    if (parent?.slug) categories.push(parent.slug);
  }
  const slugs = [...new Set([article.slug, ...extraSlugs].filter((s): s is string => Boolean(s)))];
  return { slugs, categories, reason };
}

export async function sendRevalidate(payload: RevalidatePayload): Promise<boolean> {
  if (!env.revalidateSecret) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(env.revalidateUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-revalidate-secret': env.revalidateSecret },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!res.ok) logger.warn(`Revalidation (${payload.reason}) answered HTTP ${res.status}; the time-based refresh still applies.`);
    return res.ok;
  } catch (err) {
    logger.warn(`Revalidation (${payload.reason}) failed: ${(err as Error).message}; the time-based refresh still applies.`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Refreshes the website pages of one article. Never throws, never awaited by callers that publish. */
export function revalidateArticle(articleId: unknown, reason: string, extraSlugs: string[] = []): void {
  if (!env.revalidateSecret) return;
  void (async () => {
    try {
      const payload = await buildRevalidatePayload(String(articleId), reason, extraSlugs);
      if (payload) await sendRevalidate(payload);
    } catch (err) {
      logger.warn(`Revalidation (${reason}) could not be prepared: ${(err as Error).message}`);
    }
  })();
}
