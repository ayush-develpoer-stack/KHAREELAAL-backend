import { z } from 'zod';
import { env } from '../../config/env';
import { AIUsageLogModel, type AiProvider, type SocialPlatform } from '../../models';
import { logger } from '../../utils/logger';
import { generateJson, resolveProviderModel } from '../newsAutomation/aiProviders';
import { detectSensitivity } from '../newsAutomation/sensitivity';
import { estimateCost, getAutomationSettings, priceFor, reserveGeneration } from '../newsAutomation/settings';

/** The article fields social content is built from (published articles only). */
export interface SocialArticle {
  _id: unknown;
  title: string;
  subtitle?: string;
  excerpt?: string;
  slug: string;
  status: string;
  publishedAt?: Date | null;
  isTestData?: boolean;
  aiGenerated?: boolean;
  featuredImage?: { url?: string; alt?: string; license?: string } | null;
  category?: { name?: string; englishName?: string } | null;
  tags?: { name?: string }[] | null;
  en?: { title?: string; subtitle?: string; excerpt?: string; status?: string } | null;
  ai?: { sensitivity?: string[] | null; requiresEditorVerification?: boolean | null } | null;
  contentText?: string;
}

export interface PlatformContent {
  caption: string;
  hashtags: string[];
  link: string;
  imageUrl: string;
  imageText: string;
}

const MAX_TAGS: Record<SocialPlatform, number> = { facebook: 5, instagram: 12, linkedin: 5 };

/** "Madhya Pradesh" → "MadhyaPradesh", "मध्य प्रदेश" → "मध्यप्रदेश". Letters, marks and digits only. */
export function toHashtag(value: string): string {
  return String(value || '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '')
    .slice(0, 40);
}

export function uniqueHashtags(values: string[], max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    const tag = toHashtag(v);
    if (tag.length < 2 || /^\d+$/.test(tag)) continue;
    const k = tag.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(tag);
    if (out.length >= max) break;
  }
  return out;
}

/** English only when the English edition has been reviewed; otherwise the Hindi original. */
export function pickLanguage(article: SocialArticle, preferred: 'hi' | 'en'): 'hi' | 'en' {
  return preferred === 'en' && article.en?.status === 'reviewed' && article.en?.title ? 'en' : 'hi';
}

export function articleLink(article: SocialArticle, lang: 'hi' | 'en', platform: SocialPlatform): string {
  return `${env.publicSiteUrl}/${lang}/news/${encodeURIComponent(article.slug)}?utm_source=${platform}&utm_medium=social&utm_campaign=auto`;
}

/**
 * Image for social posts: the article's own featured image only (never an image from a news
 * source). Agency images are excluded because agency licences often do not cover social media.
 * Instagram needs JPEG: Cloudinary images are delivered as a 1080×1080 JPEG; other images are used
 * only when they are already .jpg/.jpeg.
 */
export function socialImage(article: SocialArticle, platform: SocialPlatform): string {
  const img = article.featuredImage;
  if (!img?.url || !/^https:\/\//i.test(img.url)) return '';
  if (img.license === 'agency') return '';
  if (platform !== 'instagram') return img.url;
  const m = img.url.match(/^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(.+)$/);
  if (m) return `${m[1]}c_fill,g_auto,w_1080,h_1080,f_jpg,q_85/${m[2].replace(/\.(png|webp|avif|gif)$/i, '.jpg')}`;
  return /\.jpe?g($|\?)/i.test(img.url) ? img.url : '';
}

/** Sensitive stories always need an editor before anything goes to social media. */
export function sensitivityOf(article: SocialArticle): string[] {
  const fromAi = (article.ai?.sensitivity || []).filter(Boolean) as string[];
  const text = [article.title, article.subtitle, article.excerpt, (article.contentText || '').slice(0, 4000)].join(' ');
  return [...new Set([...fromAi, ...detectSensitivity(text)])];
}

function texts(article: SocialArticle, lang: 'hi' | 'en') {
  const title = (lang === 'en' ? article.en?.title : article.title) || article.title;
  const summary = ((lang === 'en' ? article.en?.excerpt || article.en?.subtitle : article.excerpt || article.subtitle) || '').trim();
  return { title: title.trim(), summary };
}

export function templateContent(article: SocialArticle, platform: SocialPlatform, lang: 'hi' | 'en', defaultHashtags: string[]): PlatformContent {
  const { title, summary } = texts(article, lang);
  const link = articleLink(article, lang, platform);
  const hashtags = uniqueHashtags(
    [...defaultHashtags, article.category?.englishName && lang === 'en' ? article.category.englishName : article.category?.name || '', ...(article.tags || []).map((t) => t?.name || '')],
    MAX_TAGS[platform],
  );
  const readMore = lang === 'en' ? 'Read the full story' : 'पूरी खबर पढ़ें';
  let caption = [title, summary].filter(Boolean).join('\n\n');
  if (platform === 'instagram') caption += `\n\n${readMore}: ${link.split('?')[0]}`; // links are not clickable on Instagram
  if (platform === 'linkedin') caption += `\n\n${readMore}.`;
  return { caption: caption.slice(0, 1800), hashtags, link, imageUrl: socialImage(article, platform), imageText: title.slice(0, 90) };
}

/** Final text sent to Facebook / Instagram: caption + hashtags. */
export function composeText(caption: string, hashtags: string[]): string {
  const tags = hashtags.map((t) => `#${t}`).join(' ');
  return [caption.trim(), tags].filter(Boolean).join('\n\n').slice(0, 2200);
}

/* --------------------------------------------------------- AI captions ---- */

const aiSchema = z.object({
  imageText: z.string().max(120).optional().default(''),
  posts: z.record(z.string(), z.object({ caption: z.string().min(10).max(1800), hashtags: z.array(z.string()).max(15).default([]) })),
});

const SYSTEM = [
  'You write social media posts for KHAREELAAL, a Hindi news website.',
  'Rules: use ONLY the facts in the given headline and summary. Do not add names, numbers, quotes, claims or opinions.',
  'No clickbait, no exaggeration, no emojis that change the meaning, no misleading wording. Neutral news tone.',
  'Never present allegations as facts. Keep attributions ("police said", "according to the ministry") if present.',
  'Return JSON only.',
].join('\n');

/**
 * One AI call per article for all platforms (cheap: short input/output). Shares the automation
 * daily call cap and budget. Any failure → null, and the caller falls back to the template.
 */
export async function aiContent(
  article: SocialArticle,
  platforms: SocialPlatform[],
  lang: 'hi' | 'en',
): Promise<{ imageText: string; posts: Partial<Record<SocialPlatform, { caption: string; hashtags: string[] }>>; provider: string; model: string } | null> {
  const settings = await getAutomationSettings();
  let provider: AiProvider;
  let model: string;
  try {
    ({ provider, model } = resolveProviderModel(settings.aiProvider as AiProvider, settings.aiModel || ''));
  } catch (err) {
    logger.warn(`Social captions: AI provider unavailable (${(err as Error).message}); using the template.`);
    return null;
  }
  const price = priceFor(settings, provider, model);
  if (!price) {
    logger.warn(`Social captions: no price configured for ${provider}/${model}; using the template.`);
    return null;
  }
  const { title, summary } = texts(article, lang);
  const user = [
    `Language: ${lang === 'en' ? 'English' : 'Hindi (Devanagari)'}`,
    `Headline: ${title}`,
    `Summary: ${summary || '(none)'}`,
    `Platforms: ${platforms.join(', ')}`,
    'For each platform write a caption (facebook: 1-3 short sentences; instagram: 2-4 sentences; linkedin: 2-3 professional sentences) and 3-8 relevant hashtags without "#".',
    'Also give imageText: at most 8 words for a text overlay on the image.',
    'JSON shape: {"imageText": "...", "posts": {"facebook": {"caption": "...", "hashtags": ["..."]}, ...}}',
  ].join('\n');
  const maxOut = 900;
  let reservation: { release: () => Promise<void> };
  try {
    reservation = await reserveGeneration(settings, estimateCost(price, Math.ceil((SYSTEM.length + user.length) / 2.5), maxOut));
  } catch (err) {
    logger.warn(`Social captions: ${(err as Error).message} Using the template.`);
    return null;
  }
  try {
    const r = await generateJson(provider, model, SYSTEM, user, maxOut);
    const parsed = aiSchema.parse(r.data);
    const costUsd = r.providerCostUsd ?? estimateCost(price, r.usage.promptTokens, r.usage.completionTokens);
    await AIUsageLogModel.create({ action: 'social_caption', article: article._id as any, provider, model: r.model, ...r.usage, durationMs: r.durationMs, success: true, costUsd, costSource: r.providerCostUsd != null ? 'provider' : 'estimated' }).catch(() => undefined);
    const posts: Partial<Record<SocialPlatform, { caption: string; hashtags: string[] }>> = {};
    for (const p of platforms) if (parsed.posts[p]) posts[p] = parsed.posts[p];
    return { imageText: parsed.imageText || '', posts, provider, model: r.model };
  } catch (err) {
    await AIUsageLogModel.create({ action: 'social_caption', article: article._id as any, provider, model, success: false, errorCode: 'SOCIAL_AI_FAILED', errorMessage: (err as Error).message.slice(0, 500), costSource: '' }).catch(() => undefined);
    logger.warn(`Social captions: AI call failed (${(err as Error).message}); using the template.`);
    // The call was attempted; the reservation stays counted (a failing provider must not loop for free).
    void reservation;
    return null;
  }
}
