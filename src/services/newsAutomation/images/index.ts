import sharp from 'sharp';
import { ArticleModel, AutomationCounterModel, CategoryModel, ImageAssetModel, MediaModel, NewsItemModel, NewsSourceModel } from '../../../models';
import type { ImageLicense } from '../../../models/shared';
import { ApiError } from '../../../utils/ApiError';
import { logger } from '../../../utils/logger';
import { uploadImageBuffer } from '../../cloudinary.service';
import { revalidateArticle } from '../../revalidate.service';
import { raiseAlert } from '../alerts';
import { FetchError, safeFetch } from '../safeFetch';
import { getAutomationSettings, istDay, istDayStart, istMonthStart, type AutomationSettingsDoc } from '../settings';
import { aiImageProviderConfigured, buildImagePrompt, defaultImageModel, generateAiImage, sniffImage, type AiImageProvider } from './aiImage';
import { judgeRelevance } from './relevance';
import { ImageSearchError, isRelevant, keywords, LICENSED_SEARCH, licensedProviderConfigured, relevance, type LicensedCandidate, type LicensedProvider } from './licensed';
import { env } from '../../../config/env';
import { CARD_CREDIT, renderNewsCard } from './newsCard';

/**
 * Featured images for automated drafts.
 *
 *   ensureFeaturedImage(articleId)  — called after every new automated draft (when images are enabled) and by the
 *                                     admin "Find / regenerate image" action.
 *
 * Order (stops at the first that works):
 *   1. source  — the story's own image, ONLY from a feed whose images may be reused (NASA, MyGov…), with credit
 *   2. licensed — Wikimedia Commons (CC0 / PD / CC BY / CC BY-SA, per-file check), Pexels, Pixabay (keys optional)
 *   3. ai      — AI illustration (paid; only when switched on)
 *   4. card    — branded KHAREELAAL news card drawn in code (always works, $0)
 *
 * Guarantees:
 *   - Every article gets an image: the news card is the last step.
 *   - Never replaces an image an editor placed (only empty images or images this service placed).
 *   - One job per article at a time (article-level lock in ai.imageJob), bounded attempts, no infinite retries.
 *   - Licensed photos only after a per-file licence check; anything unclear is skipped, never used.
 *   - AI images only when switched on, within their own daily count and daily/monthly budgets (separate from text).
 *   - If nothing suitable is found the image stays empty ("pending") — a risky image is never used.
 */

export type ImageMode = 'auto' | 'licensed' | 'ai';
export interface ImageOutcome {
  status: 'assigned' | 'pending' | 'off' | 'kept' | 'busy' | 'not_applicable';
  kind?: 'licensed' | 'ai' | 'source' | 'card';
  provider?: string;
  url?: string;
  message: string;
  attempts: { kind: string; provider: string; status: string; message: string }[];
}

const LOCK_STALE_MS = 10 * 60_000;
/** Photo search uses one AI relevance call; it is skipped (news card instead) when fewer AI calls than this are left today. */
export const IMAGE_JUDGE_RESERVE = 8;
/** Smallest source image that is used (smaller ones are icons or thumbnails). */
const SOURCE_MIN_WIDTH = 800;
const SOURCE_MIN_HEIGHT = 400;
/** Feed text naming a third party as the image owner: the publisher's own-image permission does not cover it. */
const THIRD_PARTY_CREDIT = /\b(esa|eso|jaxa|getty|reuters|afp|associated press|ap photo|shutterstock|alamy|pti|ani)\b|©|copyright/i;
/** Stock photos showing people are never used: a stranger must not stand in for a named person in the news. */
const STOCK_PEOPLE = /\b(man|men|woman|women|person|people|girl|girls|boy|boys|child|children|kid|kids|baby|portrait|face|selfie|businessman|businesswoman|couple|family|crowd|lady|gentleman|student|students|worker|workers|doctor|nurse|teacher|politician|model)\b/i;

export function stockShowsPeople(text: string): boolean {
  return STOCK_PEOPLE.test(text || '');
}
export function thirdPartyCredited(text: string): boolean {
  return THIRD_PARTY_CREDIT.test(text || '');
}

async function aiCallsLeftToday(settings: AutomationSettingsDoc): Promise<number> {
  const c = await AutomationCounterModel.findOne({ key: `gen:${istDay()}` }).select('count').lean();
  return settings.maxGenerationsPerDay - (c?.count || 0);
}
const DOWNLOAD_MAX_BYTES = 15 * 1024 * 1024;

/* ---------------- AI image limits (separate from text generation) ---------------- */

export async function aiImageSpentUsd(since: Date): Promise<number> {
  const [row] = await ImageAssetModel.aggregate([{ $match: { kind: 'ai', createdAt: { $gte: since } } }, { $group: { _id: null, total: { $sum: '$costUsd' } } }]);
  return row?.total || 0;
}

export async function imageUsageSnapshot(settings: AutomationSettingsDoc) {
  const counter = await AutomationCounterModel.findOne({ key: `img:${istDay()}` }).lean();
  const [today, month, failedToday, licensedToday] = await Promise.all([
    aiImageSpentUsd(istDayStart()),
    aiImageSpentUsd(istMonthStart()),
    ImageAssetModel.countDocuments({ status: 'failed', createdAt: { $gte: istDayStart() } }),
    ImageAssetModel.countDocuments({ kind: 'licensed', status: 'success', createdAt: { $gte: istDayStart() } }),
  ]);
  return {
    aiImagesToday: counter?.count || 0,
    maxAiImagesPerDay: settings.maxAiImagesPerDay,
    aiSpentTodayUsd: Math.round(today * 10000) / 10000,
    aiDailyBudgetUsd: settings.aiImageDailyBudgetUsd,
    aiSpentMonthUsd: Math.round(month * 10000) / 10000,
    aiMonthlyBudgetUsd: settings.aiImageMonthlyBudgetUsd,
    failedToday,
    licensedToday,
  };
}

async function reserveAiImage(settings: AutomationSettingsDoc) {
  const key = `img:${istDay()}`;
  const max = settings.maxAiImagesPerDay;
  if (max <= 0) throw new ApiError(429, 'AI image limit: the daily maximum is 0.', 'LIMIT_REACHED');
  try {
    await AutomationCounterModel.findOneAndUpdate({ key, count: { $lt: max } }, { $inc: { count: 1 } }, { upsert: true, new: true });
  } catch (err: any) {
    if (err?.code === 11000) throw new ApiError(429, `Daily AI image limit reached (${max}).`, 'LIMIT_REACHED');
    throw err;
  }
  const release = () => AutomationCounterModel.updateOne({ key, count: { $gt: 0 } }, { $inc: { count: -1 } }).then(() => undefined);
  try {
    const worst = settings.aiImageMaxCostUsd;
    const [today, month] = await Promise.all([aiImageSpentUsd(istDayStart()), aiImageSpentUsd(istMonthStart())]);
    if (today + worst > settings.aiImageDailyBudgetUsd) throw new ApiError(429, `Daily AI image budget would be exceeded ($${today.toFixed(3)} of $${settings.aiImageDailyBudgetUsd}).`, 'LIMIT_REACHED');
    if (month + worst > settings.aiImageMonthlyBudgetUsd) throw new ApiError(429, `Monthly AI image budget would be exceeded ($${month.toFixed(3)} of $${settings.aiImageMonthlyBudgetUsd}).`, 'LIMIT_REACHED');
  } catch (err) {
    await release();
    throw err;
  }
  return { release };
}

/* ---------------- helpers ---------------- */

type ArticleLean = {
  _id: unknown;
  title: string;
  status: string;
  location?: string;
  focusKeyword?: string;
  featuredImage?: { url?: string; publicId?: string } | null;
  category?: unknown;
  en?: { title?: string };
  ai?: { newsItem?: unknown; sensitivity?: string[]; imageSuggestion?: { alt?: string; caption?: string; brief?: string; searchTerms?: string }; imageJob?: { status?: string; attempts?: number; startedAt?: Date } };
};

/** Search-term sets to try, most specific first: AI keywords, then brief, then the English headline. */
export function searchQueries(a: Pick<ArticleLean, 'en' | 'ai' | 'location'>): string[][] {
  const s = a.ai?.imageSuggestion || {};
  // Each comma-separated phrase of the AI's keywords is its own query (Commons search ANDs every word).
  const phrases = (s.searchTerms || '').split(/[,;|]/).map((p) => keywords(p, 3)).filter((k) => k.length);
  const sets = [keywords(s.searchTerms || '', 4), ...phrases, keywords(`${s.brief || ''}`, 4), keywords(`${a.location || ''} ${a.en?.title || ''}`, 4)].slice(0, 6);
  const seen = new Set<string>();
  return sets.filter((k) => {
    const key = k.join(' ');
    if (k.length < 1 || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function download(url: string): Promise<{ buffer: Buffer; mime: string }> {
  let res;
  try {
    res = await safeFetch(url, { timeoutMs: env.IMAGE_HTTP_TIMEOUT_MS, maxBytes: DOWNLOAD_MAX_BYTES, headers: { Accept: 'image/jpeg,image/png,image/webp' } });
  } catch (err) {
    if (err instanceof FetchError) throw new ImageSearchError(`Download failed: ${err.message}`, err.code, ['TIMEOUT', 'NETWORK_ERROR'].includes(err.code));
    throw err;
  }
  if (res.status !== 200) throw new ImageSearchError(`Download failed (HTTP ${res.status})`, 'DOWNLOAD_FAILED', res.status >= 500 || res.status === 429);
  const mime = sniffImage(res.buffer);
  if (!mime) throw new ImageSearchError('The downloaded file is not a valid JPEG/PNG/WebP image', 'NOT_AN_IMAGE');
  return { buffer: res.buffer, mime };
}

async function store(article: ArticleLean, buffer: Buffer, meta: { alt: string; caption: string; credit: string; license: ImageLicense; licenseNote: string; originalName: string }) {
  const uploaded = await uploadImageBuffer(buffer, { folder: 'articles/featured' });
  await MediaModel.create({
    publicId: uploaded.publicId,
    url: uploaded.url,
    format: uploaded.format,
    width: uploaded.width,
    height: uploaded.height,
    bytes: uploaded.bytes,
    originalName: meta.originalName.slice(0, 300),
    alt: meta.alt.slice(0, 300),
    caption: meta.caption.slice(0, 500),
    credit: meta.credit.slice(0, 200),
    license: meta.license,
    licenseNote: meta.licenseNote.slice(0, 300),
    usage: 'featured',
  }).catch((err) => logger.warn(`Image service: media record not created: ${(err as Error).message}`));
  return uploaded;
}

/** Sets the featured image only if the article still has none, or still has the one this service placed. */
async function assign(articleId: string, expectedUrl: string | undefined, image: Record<string, unknown>, publicId: string): Promise<boolean> {
  const filter: Record<string, unknown> = { _id: articleId };
  if (expectedUrl) filter['featuredImage.url'] = expectedUrl;
  else filter.$or = [{ featuredImage: { $exists: false } }, { featuredImage: null }, { 'featuredImage.url': { $in: [null, ''] } }];
  const r = await ArticleModel.updateOne(filter, { $set: { featuredImage: image }, $addToSet: { imagePublicIds: publicId } });
  return r.modifiedCount === 1;
}

/* ---------------- main entry ---------------- */

export async function ensureFeaturedImage(
  articleId: string,
  opts: { trigger: 'automation' | 'manual'; mode?: ImageMode; actorId?: string; requireImage?: boolean } = { trigger: 'automation' },
): Promise<ImageOutcome> {
  const settings = await getAutomationSettings();
  const attempts: ImageOutcome['attempts'] = [];
  // requireImage (publishing): an image is made even when automatic images are switched off (news card at least).
  if (opts.trigger === 'automation' && !settings.imagesEnabled && !opts.requireImage) return { status: 'off', message: 'Automatic featured images are switched off.', attempts };

  const article = (await ArticleModel.findById(articleId).select('title status location focusKeyword featuredImage category en.title ai.newsItem ai.sensitivity ai.imageSuggestion ai.imageJob').lean()) as ArticleLean | null;
  if (!article) throw ApiError.notFound('Article not found');
  if (!article.ai?.newsItem) {
    // Articles written by the newsroom: only the news card (photo search needs the AI's English keywords).
    if (!opts.requireImage) return { status: 'not_applicable', message: 'Automatic images are only made for AI News Automation drafts.', attempts };
    if (article.featuredImage?.url) return { status: 'kept', message: 'The article already has an image.', attempts };
    const category = article.category ? await CategoryModel.findById(article.category).select('name').lean() : null;
    const r = await tryCard(articleId, article, (category as any)?.name || '', opts, attempts);
    return r ? { status: 'assigned', kind: 'card', provider: 'news-card', url: r.url, message: 'News card assigned.', attempts } : { status: 'pending', message: 'The news card could not be created.', attempts };
  }

  // Never overwrite an editor's image: only an empty slot or our own active asset may be replaced.
  const currentUrl = article.featuredImage?.url || '';
  if (currentUrl) {
    const ours = await ImageAssetModel.exists({ article: articleId, url: currentUrl, active: true });
    if (!ours) {
      if (opts.trigger === 'manual') throw new ApiError(409, 'This article already has an image placed by an editor. Remove it first to let the system choose one.', 'EDITOR_IMAGE');
      return { status: 'kept', message: 'An editor-chosen image is already set.', attempts };
    }
    if (opts.trigger === 'automation') return { status: 'kept', message: 'A featured image is already set.', attempts };
  }
  // Photo search attempts are bounded; the news card is still made after that.
  const searchExhausted = opts.trigger === 'automation' && (article.ai.imageJob?.attempts || 0) >= settings.maxImageAttempts;

  // Article-level lock (no two workers generating/downloading for one article → no duplicate charges).
  const now = new Date();
  const locked = await ArticleModel.findOneAndUpdate(
    { _id: articleId, $or: [{ 'ai.imageJob.status': { $ne: 'running' } }, { 'ai.imageJob.startedAt': { $lt: new Date(now.getTime() - LOCK_STALE_MS) } }] },
    { $set: { 'ai.imageJob.status': 'running', 'ai.imageJob.startedAt': now, 'ai.imageJob.updatedAt': now }, $inc: { 'ai.imageJob.attempts': 1 } },
    { new: true, projection: { _id: 1 } },
  );
  if (!locked) return { status: 'busy', message: 'An image is already being prepared for this article.', attempts };

  const mode: ImageMode = opts.mode || 'auto';
  const strategy = settings.imageStrategy as string;
  const search: ('licensed' | 'ai')[] =
    mode === 'licensed' ? ['licensed'] : mode === 'ai' ? ['ai'] : strategy === 'licensed_only' ? ['licensed'] : strategy === 'ai_only' ? ['ai'] : strategy === 'ai_then_licensed' ? ['ai', 'licensed'] : ['licensed', 'ai'];
  // auto: the story's own reusable image first, the photo search next, the news card always last.
  const order: ('source' | 'licensed' | 'ai' | 'card')[] = mode === 'auto' ? ['source', ...(searchExhausted ? [] : search), 'card'] : search;
  const category = article.category ? await CategoryModel.findById(article.category).select('name englishName slug').lean() : null;
  const suggestion = article.ai.imageSuggestion || {};
  const alt = (suggestion.alt || article.title).slice(0, 300);

  const finishJob = (set: Record<string, unknown>) =>
    ArticleModel.updateOne({ _id: articleId }, { $set: { ...Object.fromEntries(Object.entries(set).map(([k, v]) => [`ai.imageJob.${k}`, v])), 'ai.imageJob.updatedAt': new Date() } });

  try {
    for (const kind of order) {
      if (kind === 'source') {
        const r = await trySource(articleId, article, alt, opts, attempts);
        if (r) {
          await finishJob({ status: 'done', kind: 'source', provider: r.provider, lastError: '' });
          return { status: 'assigned', kind: 'source', provider: r.provider, url: r.url, message: `The source's own image (${r.provider}) assigned.`, attempts };
        }
      } else if (kind === 'card') {
        const r = await tryCard(articleId, article, (category as any)?.name || '', opts, attempts);
        if (r) {
          await finishJob({ status: 'done', kind: 'card', provider: 'news-card', lastError: '' });
          return { status: 'assigned', kind: 'card', provider: 'news-card', url: r.url, message: 'KHAREELAAL news card assigned (no suitable photo).', attempts };
        }
      } else if (kind === 'licensed') {
        if ((await aiCallsLeftToday(settings)) < IMAGE_JUDGE_RESERVE) {
          attempts.push({ kind: 'licensed', provider: '-', status: 'skipped', message: `Photo search skipped: fewer than ${IMAGE_JUDGE_RESERVE} AI calls left today (kept for drafting).` });
          continue;
        }
        const r = await tryLicensed(articleId, article, settings, alt, (category as any)?.englishName || (category as any)?.slug || '', opts, attempts);
        if (r) {
          await finishJob({ status: 'done', kind: 'licensed', provider: r.provider, lastError: '' });
          return { status: 'assigned', kind: 'licensed', provider: r.provider, url: r.url, message: `Licensed photo from ${r.provider} assigned.`, attempts };
        }
      } else {
        if (!settings.aiImagesEnabled && mode !== 'ai') {
          attempts.push({ kind: 'ai', provider: settings.aiImageProvider, status: 'skipped', message: 'AI images are switched off.' });
          continue;
        }
        if (!settings.aiImagesEnabled && mode === 'ai') throw new ApiError(400, 'AI images are switched off in AI News Automation → Settings → Images.', 'AI_IMAGES_OFF');
        const r = await tryAi(articleId, article, settings, alt, (category as any)?.englishName || (category as any)?.slug || '', opts, attempts);
        if (r) {
          await finishJob({ status: 'done', kind: 'ai', provider: r.provider, lastError: '' });
          return { status: 'assigned', kind: 'ai', provider: r.provider, url: r.url, message: `AI illustration assigned (${r.provider}).`, attempts };
        }
      }
    }
    const reason = attempts.map((a) => `${a.kind}/${a.provider}: ${a.message}`).join(' | ').slice(0, 900) || 'No image source available';
    await finishJob({ status: 'pending', lastError: reason });
    return { status: 'pending', message: 'No suitable rights-cleared image was found; the image is left for an editor.', attempts };
  } catch (err) {
    await finishJob({ status: 'failed', lastError: (err as Error).message.slice(0, 900) });
    throw err;
  }
}

async function tryLicensed(articleId: string, article: ArticleLean, settings: AutomationSettingsDoc, alt: string, categoryName: string, opts: { trigger: 'automation' | 'manual'; actorId?: string }, attempts: ImageOutcome['attempts']) {
  const providers = ((settings.licensedImageProviders || []) as string[]).filter((p): p is LicensedProvider => p in LICENSED_SEARCH);
  const queries = searchQueries(article);
  if (!queries.length) {
    attempts.push({ kind: 'licensed', provider: '-', status: 'skipped', message: 'No English search keywords for this story.' });
    return null;
  }
  for (const provider of providers) {
    if (!licensedProviderConfigured(provider)) {
      attempts.push({ kind: 'licensed', provider, status: 'skipped', message: 'Not configured (API key missing on the server).' });
      continue;
    }
    for (const terms of queries) {
      let found: { candidates: LicensedCandidate[]; rejected: string[] };
      try {
        found = await LICENSED_SEARCH[provider](terms);
      } catch (err) {
        const e = err as ImageSearchError;
        attempts.push({ kind: 'licensed', provider, status: 'failed', message: e.message });
        await ImageAssetModel.create({ article: articleId, kind: 'licensed', provider, status: 'failed', trigger: opts.trigger, searchQuery: terms.join(' '), error: e.message, errorCode: e.code || 'ERROR', createdBy: opts.actorId });
        break; // next provider
      }
      const relevant = found.candidates
        .map((c) => ({ c, r: relevance(terms, c.matchText) }))
        .filter(({ c }) => isRelevant(terms, c.matchText))
        // Stock libraries: never a photo of people (it could be read as the person in the story).
        .filter(({ c }) => c.provider === 'wikimedia' || !stockShowsPeople(`${c.title} ${c.matchText}`))
        .sort((a, b) => b.r.score - a.r.score || b.c.width - a.c.width);
      if (!relevant.length) {
        attempts.push({ kind: 'licensed', provider, status: 'skipped', message: `No relevant rights-cleared photo for "${terms.join(' ')}" (${found.candidates.length} licensed, ${found.rejected.length} refused on licence/size).` });
        continue;
      }
      // Second, semantic check by the newsroom's text model: keyword overlap alone can pick the wrong scene.
      let verdict;
      try {
        verdict = await judgeRelevance(settings, { headline: article.en?.title || article.title, brief: article.ai?.imageSuggestion?.brief || '', category: categoryName, location: article.location || '' }, relevant.slice(0, 6).map((x) => x.c));
      } catch (err) {
        const e = err as ApiError;
        attempts.push({ kind: 'licensed', provider, status: 'skipped', message: `Relevance check unavailable (${e.message}); no photo used.` });
        await ImageAssetModel.create({ article: articleId, kind: 'licensed', provider, status: 'skipped', trigger: opts.trigger, searchQuery: terms.join(' '), error: `Relevance check unavailable: ${e.message}`.slice(0, 500), errorCode: e.code || 'RELEVANCE_UNAVAILABLE', createdBy: opts.actorId });
        return null;
      }
      if (verdict.index < 0) {
        // One relevance call per article: when nothing fits, the news card is used instead of searching on.
        attempts.push({ kind: 'licensed', provider, status: 'skipped', message: `No candidate fits the story for "${terms.join(' ')}" (AI check: ${verdict.reason || 'none fits'}).` });
        return null;
      }
      const chosen = relevant[verdict.index];
      for (const { c, r } of [chosen]) {
        try {
          const file = await download(c.downloadUrl);
          const caption = `प्रतीकात्मक फ़ोटो${c.title ? `: ${c.title.replace(/\.(jpe?g|png|webp)$/i, '')}` : ''}`.slice(0, 500);
          const licenseNote = `${c.licenseName} — ${c.sourcePage}`.slice(0, 300);
          const uploaded = await store(article, file.buffer, { alt, caption, credit: c.credit, license: c.license, licenseNote, originalName: c.title });
          const image = { url: uploaded.url, publicId: uploaded.publicId, width: uploaded.width, height: uploaded.height, alt, caption, credit: c.credit.slice(0, 200), license: c.license, licenseNote };
          const asset = await ImageAssetModel.create({
            article: articleId,
            kind: 'licensed',
            provider,
            status: 'success',
            trigger: opts.trigger,
            url: uploaded.url,
            publicId: uploaded.publicId,
            width: uploaded.width,
            height: uploaded.height,
            bytes: uploaded.bytes,
            originalUrl: c.originalUrl,
            sourcePage: c.sourcePage,
            title: c.title,
            creator: c.creator,
            licenseName: c.licenseName,
            licenseUrl: c.licenseUrl,
            license: c.license,
            attributionRequired: c.attributionRequired,
            attributionText: c.credit,
            copyrightStatus: c.copyrightStatus,
            evidence: c.evidence,
            searchQuery: terms.join(' '),
            relevanceScore: Math.round(r.score * 100) / 100,
            relevanceNote: `AI check (${verdict.model}): ${verdict.reason}`.slice(0, 400),
            createdBy: opts.actorId,
          });
          if (!(await assign(articleId, article.featuredImage?.url || undefined, image, uploaded.publicId))) {
            await ImageAssetModel.updateOne({ _id: asset._id }, { $set: { status: 'skipped', error: 'The article image changed meanwhile; not replaced.' } });
            attempts.push({ kind: 'licensed', provider, status: 'skipped', message: 'The article image changed meanwhile; not replaced.' });
            return null;
          }
          await ImageAssetModel.updateMany({ article: articleId, _id: { $ne: asset._id } }, { $set: { active: false } });
          await ImageAssetModel.updateOne({ _id: asset._id }, { $set: { active: true } });
          attempts.push({ kind: 'licensed', provider, status: 'success', message: `${c.title} (${c.licenseName})` });
          return { provider, url: uploaded.url };
        } catch (err) {
          const e = err as ImageSearchError & ApiError;
          attempts.push({ kind: 'licensed', provider, status: 'failed', message: `${c.title}: ${e.message}` });
          await ImageAssetModel.create({ article: articleId, kind: 'licensed', provider, status: 'failed', trigger: opts.trigger, originalUrl: c.originalUrl, sourcePage: c.sourcePage, title: c.title, searchQuery: terms.join(' '), error: e.message.slice(0, 500), errorCode: e.code || 'ERROR', createdBy: opts.actorId });
        }
      }
    }
  }
  return null;
}

async function tryAi(articleId: string, article: ArticleLean, settings: AutomationSettingsDoc, alt: string, categoryName: string, opts: { trigger: 'automation' | 'manual'; actorId?: string }, attempts: ImageOutcome['attempts']) {
  const provider = settings.aiImageProvider as AiImageProvider;
  const model = settings.aiImageModel || defaultImageModel(provider);
  if (!aiImageProviderConfigured(provider)) {
    attempts.push({ kind: 'ai', provider, status: 'skipped', message: 'The AI image provider key is not set on the server.' });
    await ImageAssetModel.create({ article: articleId, kind: 'ai', provider, model, status: 'skipped', trigger: opts.trigger, error: 'Provider not configured', errorCode: 'IMAGE_NOT_CONFIGURED', createdBy: opts.actorId });
    return null;
  }
  const s = article.ai?.imageSuggestion || {};
  const subject = s.brief || s.searchTerms || article.en?.title || article.focusKeyword || article.title;
  const prompt = buildImagePrompt({ subject, category: categoryName, location: article.location, sensitivity: article.ai?.sensitivity || [], aspectRatio: settings.imageAspectRatio });

  let reservation: { release: () => Promise<void> };
  try {
    reservation = await reserveAiImage(settings);
  } catch (err) {
    attempts.push({ kind: 'ai', provider, status: 'skipped', message: (err as Error).message });
    await ImageAssetModel.create({ article: articleId, kind: 'ai', provider, model, status: 'skipped', trigger: opts.trigger, prompt, error: (err as Error).message, errorCode: 'LIMIT_REACHED', createdBy: opts.actorId });
    return null;
  }
  let result;
  try {
    result = await generateAiImage(provider, model, prompt, { aspectRatio: settings.imageAspectRatio, quality: settings.imageQuality as 'standard' | 'high' });
  } catch (err) {
    const e = err as ApiError;
    // A rejected request is not charged: give the daily slot back.
    await reservation.release();
    attempts.push({ kind: 'ai', provider, status: 'failed', message: e.message });
    await ImageAssetModel.create({ article: articleId, kind: 'ai', provider, model, status: 'failed', trigger: opts.trigger, prompt, error: e.message.slice(0, 500), errorCode: e.code || 'ERROR', createdBy: opts.actorId });
    if (['IMAGE_AUTH', 'IMAGE_NO_CREDIT', 'IMAGE_MODEL_NOT_FOUND'].includes(e.code || '')) void raiseAlert(`image:${e.code}`, 'AI image generation failed', e.message);
    return null;
  }
  const costUsd = Number.isFinite(result.costUsd) ? result.costUsd : settings.aiImageMaxCostUsd;
  const costSource = Number.isFinite(result.costUsd) ? result.costSource : 'estimated';
  const caption = 'प्रतीकात्मक चित्र: यह AI से बनाया गया चित्रण है, घटना की वास्तविक तस्वीर नहीं।';
  const credit = 'AI-generated illustration / खबरीलाल';
  const licenseNote = `AI illustration (${provider} · ${result.model}), ${new Date().toISOString().slice(0, 10)}; not a photograph of the event`;
  try {
    const uploaded = await store(article, result.buffer, { alt, caption, credit, license: 'ai_generated', licenseNote, originalName: `ai-illustration-${articleId}` });
    const image = { url: uploaded.url, publicId: uploaded.publicId, width: uploaded.width, height: uploaded.height, alt, caption, credit, license: 'ai_generated', licenseNote };
    const asset = await ImageAssetModel.create({
      article: articleId,
      kind: 'ai',
      provider,
      model: result.model,
      status: 'success',
      trigger: opts.trigger,
      url: uploaded.url,
      publicId: uploaded.publicId,
      width: uploaded.width,
      height: uploaded.height,
      bytes: uploaded.bytes,
      license: 'ai_generated',
      licenseName: 'AI-generated (owned by the publisher, subject to the provider terms)',
      copyrightStatus: 'AI-generated illustration, labelled for readers',
      attributionText: credit,
      prompt,
      costUsd,
      costSource,
      durationMs: result.durationMs,
      createdBy: opts.actorId,
    });
    if (!(await assign(articleId, article.featuredImage?.url || undefined, image, uploaded.publicId))) {
      await ImageAssetModel.updateOne({ _id: asset._id }, { $set: { status: 'skipped', error: 'The article image changed meanwhile; not replaced.' } });
      attempts.push({ kind: 'ai', provider, status: 'skipped', message: 'The article image changed meanwhile; not replaced.' });
      return null;
    }
    await ImageAssetModel.updateMany({ article: articleId, _id: { $ne: asset._id } }, { $set: { active: false } });
    await ImageAssetModel.updateOne({ _id: asset._id }, { $set: { active: true } });
    attempts.push({ kind: 'ai', provider, status: 'success', message: `${result.model}, $${costUsd.toFixed(4)}` });
    return { provider, url: uploaded.url };
  } catch (err) {
    // The provider charged for the image even though storing it failed: keep the cost on record.
    const e = err as ApiError;
    attempts.push({ kind: 'ai', provider, status: 'failed', message: `Upload failed: ${e.message}` });
    await ImageAssetModel.create({ article: articleId, kind: 'ai', provider, model: result.model, status: 'failed', trigger: opts.trigger, prompt, costUsd, costSource, error: `Upload failed: ${e.message}`.slice(0, 500), errorCode: e.code || 'UPLOAD_FAILED', createdBy: opts.actorId });
    return null;
  }
}

/** Step 1: the story's own image, only from a feed whose images may be reused (see NewsSource.imagesReusable). */
async function trySource(articleId: string, article: ArticleLean, alt: string, opts: { trigger: 'automation' | 'manual'; actorId?: string }, attempts: ImageOutcome['attempts']) {
  const item = article.ai?.newsItem ? await NewsItemModel.findById(article.ai.newsItem).select('cluster').lean() : null;
  if (!item) return null;
  const members = await NewsItemModel.find({ cluster: item.cluster || item._id, imageUrl: { $nin: ['', null] } }).select('source imageUrl title description url').lean();
  if (!members.length) {
    attempts.push({ kind: 'source', provider: '-', status: 'skipped', message: 'No reusable image in the source feed.' });
    return null;
  }
  for (const m of members) {
    const src = await NewsSourceModel.findById(m.source).select('name catalogKey imagesReusable imageLicense imageCredit attributionName termsUrl').lean();
    if (!src?.imagesReusable) continue;
    const provider = (src as any).catalogKey || 'source';
    if (thirdPartyCredited(`${m.title} ${m.description || ''}`)) {
      attempts.push({ kind: 'source', provider, status: 'skipped', message: 'The feed credits a third party for this item; its image is not reused.' });
      continue;
    }
    try {
      const file = await download(String(m.imageUrl));
      const meta = await sharp(file.buffer).metadata();
      if ((meta.width || 0) < SOURCE_MIN_WIDTH || (meta.height || 0) < SOURCE_MIN_HEIGHT) {
        attempts.push({ kind: 'source', provider, status: 'skipped', message: `The source image is too small (${meta.width}×${meta.height}).` });
        continue;
      }
      const credit = ((src as any).imageCredit || src.attributionName || src.name).slice(0, 200);
      const license = ((src as any).imageLicense || 'government') as ImageLicense;
      const caption = `तस्वीर: ${credit}`.slice(0, 500);
      const licenseNote = `Image from the ${src.name} feed (${license === 'public_domain' ? 'public domain' : 'government material, reuse with acknowledgement'}) — ${m.url}`.slice(0, 300);
      const uploaded = await store(article, file.buffer, { alt, caption, credit, license, licenseNote, originalName: String(m.imageUrl).split('/').pop() || 'source-image' });
      const image = { url: uploaded.url, publicId: uploaded.publicId, width: uploaded.width, height: uploaded.height, alt, caption, credit, license, licenseNote };
      const asset = await ImageAssetModel.create({
        article: articleId, kind: 'source', provider, status: 'success', trigger: opts.trigger, url: uploaded.url, publicId: uploaded.publicId,
        width: uploaded.width, height: uploaded.height, bytes: uploaded.bytes, originalUrl: m.imageUrl, sourcePage: m.url, title: m.title,
        creator: credit, licenseName: license === 'public_domain' ? 'Public domain (US Government work)' : 'Government material (reuse with acknowledgement)',
        licenseUrl: (src as any).termsUrl || '', license, attributionRequired: true, attributionText: credit,
        copyrightStatus: license === 'public_domain' ? 'Public domain' : 'Reproduction permitted with acknowledgement', createdBy: opts.actorId,
      });
      if (!(await assign(articleId, article.featuredImage?.url || undefined, image, uploaded.publicId))) {
        await ImageAssetModel.updateOne({ _id: asset._id }, { $set: { status: 'skipped', error: 'The article image changed meanwhile; not replaced.' } });
        return null;
      }
      await ImageAssetModel.updateMany({ article: articleId, _id: { $ne: asset._id } }, { $set: { active: false } });
      await ImageAssetModel.updateOne({ _id: asset._id }, { $set: { active: true } });
      attempts.push({ kind: 'source', provider, status: 'success', message: `${src.name} image (${credit})` });
      return { provider, url: uploaded.url };
    } catch (err) {
      attempts.push({ kind: 'source', provider, status: 'failed', message: (err as Error).message.slice(0, 200) });
    }
  }
  return null;
}

/** Step 4 (always works): the branded news card with the Hindi headline. */
async function tryCard(articleId: string, article: ArticleLean, categoryName: string, opts: { trigger: 'automation' | 'manual'; actorId?: string }, attempts: ImageOutcome['attempts']) {
  try {
    const buffer = await renderNewsCard({ headline: article.title, category: categoryName });
    const alt = `${article.title} — खबरीलाल न्यूज़ कार्ड`.slice(0, 300);
    const licenseNote = 'News card generated by KHAREELAAL (logo, headline and category; no photograph)';
    const uploaded = await store(article, buffer, { alt, caption: '', credit: CARD_CREDIT, license: 'own', licenseNote, originalName: `news-card-${articleId}.png` });
    const image = { url: uploaded.url, publicId: uploaded.publicId, width: uploaded.width, height: uploaded.height, alt, caption: '', credit: CARD_CREDIT, license: 'own', licenseNote };
    const asset = await ImageAssetModel.create({
      article: articleId, kind: 'card', provider: 'news-card', status: 'success', trigger: opts.trigger, url: uploaded.url, publicId: uploaded.publicId,
      width: uploaded.width, height: uploaded.height, bytes: uploaded.bytes, license: 'own', licenseName: 'Own work (KHAREELAAL)', attributionText: CARD_CREDIT,
      copyrightStatus: 'Own graphic', createdBy: opts.actorId,
    });
    if (!(await assign(articleId, article.featuredImage?.url || undefined, image, uploaded.publicId))) {
      await ImageAssetModel.updateOne({ _id: asset._id }, { $set: { status: 'skipped', error: 'The article image changed meanwhile; not replaced.' } });
      return null;
    }
    await ImageAssetModel.updateMany({ article: articleId, _id: { $ne: asset._id } }, { $set: { active: false } });
    await ImageAssetModel.updateOne({ _id: asset._id }, { $set: { active: true } });
    attempts.push({ kind: 'card', provider: 'news-card', status: 'success', message: 'News card created.' });
    return { url: uploaded.url };
  } catch (err) {
    attempts.push({ kind: 'card', provider: 'news-card', status: 'failed', message: (err as Error).message.slice(0, 200) });
    await ImageAssetModel.create({ article: articleId, kind: 'card', provider: 'news-card', status: 'failed', trigger: opts.trigger, error: (err as Error).message.slice(0, 500), errorCode: 'CARD_FAILED', createdBy: opts.actorId }).catch(() => undefined);
    logger.error(`News card for ${articleId} failed`, err);
    return null;
  }
}

/**
 * Called right before ANY publication (automatic, manual or scheduled): an article without an image gets one
 * (AI drafts: the full pipeline; newsroom articles: the news card). Returns true when the article has an image.
 */
export async function ensureImageForPublish(articleId: string, actorId?: string): Promise<boolean> {
  const has = async () => Boolean((await ArticleModel.findById(articleId).select('featuredImage.url').lean())?.featuredImage?.url);
  if (await has()) return true;
  try {
    await ensureFeaturedImage(articleId, { trigger: 'automation', requireImage: true, actorId });
  } catch (err) {
    logger.warn(`Image before publishing ${articleId}: ${(err as Error).message}`);
  }
  return has();
}

/**
 * Gives every published article without an image one (same pipeline: source image, photo, news card) and
 * refreshes its pages. dryRun lists them only.
 */
export async function backfillPublishedImages(opts: { dryRun: boolean; limit?: number; actorId?: string }) {
  const list = await ArticleModel.find({ status: 'published', isTestData: { $ne: true }, $or: [{ featuredImage: { $exists: false } }, { featuredImage: null }, { 'featuredImage.url': { $in: [null, ''] } }] })
    .select('_id title slug ai.newsItem')
    .sort({ publishedAt: -1 })
    .limit(Math.min(opts.limit || 100, 200))
    .lean();
  const results: { articleId: string; title: string; slug: string; status: string; kind?: string; provider?: string }[] = [];
  for (const a of list) {
    if (opts.dryRun) {
      results.push({ articleId: String(a._id), title: a.title, slug: a.slug, status: 'missing' });
      continue;
    }
    try {
      const outcome = await ensureFeaturedImage(String(a._id), { trigger: 'automation', requireImage: true, actorId: opts.actorId });
      results.push({ articleId: String(a._id), title: a.title, slug: a.slug, status: outcome.status, kind: outcome.kind, provider: outcome.provider });
      if (outcome.status === 'assigned') revalidateArticle(a._id, 'image backfill');
    } catch (err) {
      results.push({ articleId: String(a._id), title: a.title, slug: a.slug, status: `error: ${(err as Error).message.slice(0, 120)}` });
    }
  }
  return results;
}

/** Fire-and-forget wrapper for the generation pipeline: never throws, never blocks publishing rules. */
export async function featuredImageAfterDraft(articleId: string): Promise<ImageOutcome | null> {
  try {
    return await ensureFeaturedImage(articleId, { trigger: 'automation' });
  } catch (err) {
    logger.warn(`Featured image for ${articleId} failed: ${(err as Error).message}`);
    return null;
  }
}

export async function listImageAssets(q: { article?: string; status?: string; kind?: string; page?: number; limit?: number }) {
  const filter: Record<string, unknown> = {};
  if (q.article) filter.article = q.article;
  if (q.status) filter.status = q.status;
  if (q.kind) filter.kind = q.kind;
  const limit = Math.min(100, q.limit || 30);
  const page = Math.max(1, q.page || 1);
  const [data, total] = await Promise.all([
    ImageAssetModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate('article', 'title slug status').lean(),
    ImageAssetModel.countDocuments(filter),
  ]);
  return { data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}
