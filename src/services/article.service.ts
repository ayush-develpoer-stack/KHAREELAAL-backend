import { Types, type PipelineStage } from 'mongoose';
import { revalidateArticle } from './revalidate.service';
import {
  APPROVED_STATUSES,
  AUTHOR_EDITABLE_STATUSES,
  ArticleHistoryModel,
  ArticleModel,
  AuthorModel,
  CategoryModel,
  TagModel,
  type ArticleStatus,
} from '../models';
import { ApiError } from '../utils/ApiError';
import { buildPaginationMeta } from '../utils/response';
import { collectImagePublicIds, docToPlainText, readingTimeMinutes, sanitizeDoc, type RichDoc } from '../utils/richText';
import { escapeRegex, uniqueSlug } from '../utils/slug';
import { findActiveCategoryBySlug, getActiveCategories, getCategoryTreeIds } from './category.service';
import { recordHistory, type WorkflowActor } from './publish.service';
import { hasPermission } from './rbac.service';
import { resolveTags } from './tag.service';

/* ----------------------------------------------------------------------------
 * Shared query helpers
 * ------------------------------------------------------------------------- */

/** Fields returned in list/card responses (content body is excluded). */
export const CARD_FIELDS =
  'title subtitle slug excerpt featuredImage category author publishedAt contentUpdatedAt readingTime isBreaking isFeatured isTrending isSpecial location views en.title en.subtitle en.excerpt en.status isDemoData';

const CATEGORY_POPULATE = { path: 'category', select: 'name englishName slug parent isDistrict' };
const AUTHOR_POPULATE = { path: 'author', select: 'name slug designation avatar isDesk' };

export function publicFilter(extra: Record<string, unknown> = {}): Record<string, any> {
  return { status: 'published', publishedAt: { $lte: new Date() }, ...extra };
}

function istDayBounds(date: string, end = false): Date {
  return new Date(`${date}T${end ? '23:59:59.999' : '00:00:00.000'}+05:30`);
}

/** Public cards carry English fields only once an editor has reviewed the translation. */
export function publicEnglish<T extends { en?: any }>(doc: T): T {
  if (doc.en && doc.en.status !== 'reviewed') doc.en = { status: doc.en.status || 'none' };
  return doc;
}

/**
 * Public order everywhere: newest published first. `_id` breaks ties so pagination is stable
 * (no duplicates or skipped stories between pages when several articles share a publish second).
 */
export const NEWEST_FIRST = { publishedAt: -1, _id: -1 } as const;
const POPULAR_FIRST = { views: -1, publishedAt: -1, _id: -1 } as const;

/**
 * Manual pins (breaking / featured / trending flags) lead the homepage only while they are fresh;
 * an old pin must not keep yesterday's news above today's. After the window the story simply takes
 * its normal newest-first place.
 */
export const PIN_FRESH_HOURS = { breaking: 24, featured: 72, trending: 72 } as const;

/** Pinned stories first, then the newest stories, without repeats. */
export function pinnedThenNewest<T extends { _id: unknown }>(pinned: T[], newest: T[], limit: number): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const a of [...pinned, ...newest]) {
    const id = String(a._id);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(a);
    if (out.length >= limit) break;
  }
  return out;
}

async function findCards(filter: Record<string, unknown>, opts: { limit: number; skip?: number; sort?: Record<string, 1 | -1 | { $meta: 'textScore' }> }) {
  const docs = await ArticleModel.find(filter)
    .select(CARD_FIELDS)
    .sort(opts.sort || NEWEST_FIRST)
    .skip(opts.skip || 0)
    .limit(opts.limit)
    .populate(CATEGORY_POPULATE)
    .populate(AUTHOR_POPULATE)
    .lean();
  return docs.map(publicEnglish);
}

/* ----------------------------------------------------------------------------
 * Public listing & search
 * ------------------------------------------------------------------------- */

export interface PublicListQuery {
  page?: number;
  limit?: number;
  category?: string;
  tag?: string;
  author?: string;
  q?: string;
  from?: string;
  to?: string;
  sort?: 'latest' | 'popular' | 'relevance';
  featured?: boolean;
  trending?: boolean;
  breaking?: boolean;
  special?: boolean;
  exclude?: string;
}

export async function listPublicArticles(query: PublicListQuery) {
  const page = query.page || 1;
  const limit = Math.min(query.limit || 12, 50);
  const skip = (page - 1) * limit;
  const filter: Record<string, any> = publicFilter();
  const context: Record<string, unknown> = {};

  if (query.category) {
    const category = await findActiveCategoryBySlug(query.category);
    if (!category) throw ApiError.notFound('श्रेणी नहीं मिली');
    filter.category = { $in: await getCategoryTreeIds(category._id) };
    context.category = category;
  }
  if (query.tag) {
    const tag = await TagModel.findOne({ slug: query.tag }).lean();
    if (!tag) throw ApiError.notFound('टैग नहीं मिला');
    filter.tags = tag._id;
    context.tag = tag;
  }
  if (query.author) {
    const author = await AuthorModel.findOne({ slug: query.author, isActive: true }).lean();
    if (!author) throw ApiError.notFound('लेखक नहीं मिला');
    filter.author = author._id;
    context.author = author;
  }
  if (query.featured) filter.isFeatured = true;
  if (query.trending) filter.isTrending = true;
  if (query.breaking) filter.isBreaking = true;
  if (query.special) filter.isSpecial = true;
  if (query.from || query.to) {
    filter.publishedAt = { $lte: new Date() };
    if (query.from) filter.publishedAt.$gte = istDayBounds(query.from);
    if (query.to) {
      const to = istDayBounds(query.to, true);
      if (to < filter.publishedAt.$lte) filter.publishedAt.$lte = to;
    }
  }
  if (query.exclude) {
    const ids = query.exclude.split(',').filter((id) => /^[a-f\d]{24}$/i.test(id));
    if (ids.length) filter._id = { $nin: ids.map((id) => new Types.ObjectId(id)) };
  }

  let sort: Record<string, any> = query.sort === 'popular' ? { ...POPULAR_FIRST } : { ...NEWEST_FIRST };

  if (query.q) {
    const textFilter = { ...filter, $text: { $search: query.q } };
    // Relevance first when asked; equal relevance falls back to newest first.
    const textSort = query.sort === 'relevance' ? { score: { $meta: 'textScore' }, ...NEWEST_FIRST } : sort;
    const [items, total] = await Promise.all([
      ArticleModel.find(textFilter, query.sort === 'relevance' ? { score: { $meta: 'textScore' } } : {})
        .select(CARD_FIELDS)
        .sort(textSort as any)
        .skip(skip)
        .limit(limit)
        .populate(CATEGORY_POPULATE)
        .populate(AUTHOR_POPULATE)
        .lean(),
      ArticleModel.countDocuments(textFilter),
    ]);
    if (total > 0) return { items: items.map(publicEnglish), meta: buildPaginationMeta(page, limit, total), context };

    // Fallback: substring match on headline/summary (helps partial Hindi words that the text index can't match).
    const rx = { $regex: escapeRegex(query.q), $options: 'i' };
    const fallback: Record<string, unknown> = { ...filter, $or: [{ title: rx }, { subtitle: rx }, { excerpt: rx }, { focusKeyword: rx }, { 'en.title': rx, 'en.status': 'reviewed' }] };
    const [fbItems, fbTotal] = await Promise.all([findCards(fallback, { limit, skip, sort }), ArticleModel.countDocuments(fallback)]);
    return { items: fbItems, meta: buildPaginationMeta(page, limit, fbTotal), context };
  }

  const [items, total] = await Promise.all([findCards(filter, { limit, skip, sort }), ArticleModel.countDocuments(filter)]);
  return { items, meta: buildPaginationMeta(page, limit, total), context };
}

/* ----------------------------------------------------------------------------
 * Homepage aggregate — one request powers every homepage section.
 * ------------------------------------------------------------------------- */

const SECTION_LIMITS: Record<string, number> = { grid: 6, list: 6, lead: 5, compact: 8 };

export async function getHomepageData() {
  const categories = await getActiveCategories();
  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 86400_000);

  const homeCategories = categories.filter((c) => c.showOnHome).sort((a, b) => (a.homeOrder ?? 100) - (b.homeOrder ?? 100));
  const districtCategories = categories.filter((c) => c.isDistrict);
  const districtIds = districtCategories.map((c) => c._id);
  const specialCategory = categories.find((c) => c.slug === 'vishesh');

  const freshSince = (hours: number) => ({ $lte: now, $gte: new Date(now.getTime() - hours * 3600_000) });

  const [breakingPinned, featuredPinned, trendingPinned, latest, popularRecent, special, districtNews, sections] = await Promise.all([
    findCards(publicFilter({ isBreaking: true, publishedAt: freshSince(PIN_FRESH_HOURS.breaking) }), { limit: 10 }),
    findCards(publicFilter({ isFeatured: true, publishedAt: freshSince(PIN_FRESH_HOURS.featured) }), { limit: 5 }),
    findCards(publicFilter({ isTrending: true, publishedAt: freshSince(PIN_FRESH_HOURS.trending) }), { limit: 6 }),
    findCards(publicFilter(), { limit: 12 }),
    findCards(publicFilter({ publishedAt: { $lte: now, $gte: thirtyDaysAgo } }), { limit: 6, sort: POPULAR_FIRST }),
    findCards(
      publicFilter(specialCategory ? { $or: [{ isSpecial: true }, { category: specialCategory._id }] } : { isSpecial: true }),
      { limit: 4 },
    ),
    districtIds.length ? findCards(publicFilter({ category: { $in: districtIds } }), { limit: 8 }) : Promise.resolve([]),
    Promise.all(
      homeCategories.map(async (c) => ({
        category: { _id: c._id, name: c.name, slug: c.slug },
        title: c.homeTitle || c.name,
        layout: c.homeLayout || 'grid',
        articles: await findCards(publicFilter({ category: { $in: await getCategoryTreeIds(c._id) } }), {
          limit: SECTION_LIMITS[c.homeLayout || 'grid'] || 6,
        }),
      })),
    ),
  ]);

  // Popular falls back to all-time views when the last 30 days are quiet.
  const popular = popularRecent.length >= 4 ? popularRecent : await findCards(publicFilter(), { limit: 6, sort: POPULAR_FIRST });

  return {
    // Ticker and hero: fresh pins on top, then the newest stories.
    breaking: pinnedThenNewest(breakingPinned, latest, 10),
    featured: pinnedThenNewest(featuredPinned, latest, 5),
    trending: trendingPinned.length ? trendingPinned : popular.slice(0, 6),
    latest,
    popular,
    special,
    districts: {
      categories: districtCategories.map((c) => ({ _id: c._id, name: c.name, slug: c.slug })),
      articles: districtNews,
    },
    sections: sections.filter((s) => s.articles.length > 0),
  };
}

/* ----------------------------------------------------------------------------
 * Article detail
 * ------------------------------------------------------------------------- */

export async function getPublishedArticleBySlug(slug: string) {
  const article = await ArticleModel.findOne(publicFilter({ slug }))
    .select('-contentText -en.contentText -ai -createdBy -updatedBy -imagePublicIds -workflow -sourceSubmission')
    .populate({ path: 'category', select: 'name englishName slug parent isDistrict', populate: { path: 'parent', select: 'name englishName slug' } })
    .populate({ path: 'tags', select: 'name slug' })
    .populate({ path: 'author', select: 'name slug designation bio avatar social isDesk' })
    .lean();
  if (!article) throw ApiError.notFound('समाचार नहीं मिला');
  // An English version is public only after an editor has reviewed it.
  if ((article as any).en?.status !== 'reviewed') (article as any).en = { status: (article as any).en?.status || 'none' };

  const categoryId = (article.category as any)?._id;
  let related = categoryId
    ? await findCards(publicFilter({ category: categoryId, _id: { $ne: article._id } }), { limit: 4 })
    : [];
  if (related.length < 4) {
    const more = await findCards(publicFilter({ _id: { $nin: [article._id, ...related.map((r) => r._id)] } }), { limit: 4 - related.length });
    related = [...related, ...more];
  }
  return { article, related };
}

/* ----------------------------------------------------------------------------
 * Admin: list / read / create / update / delete
 * ------------------------------------------------------------------------- */

export interface AdminListQuery {
  page?: number;
  limit?: number;
  status?: string;
  category?: string;
  author?: string;
  q?: string;
  aiGenerated?: boolean;
  sort?: 'updated' | 'created' | 'published' | 'scheduled' | 'views';
  /** review: waiting for an editor · approval: waiting for final approval · mine: own articles */
  queue?: 'review' | 'approval' | 'mine';
  group?: keyof typeof STATUS_GROUPS;
  createdBy?: string;
}

/** "My Articles" sections (employee dashboard). */
export const STATUS_GROUPS = {
  drafts: ['draft'],
  pending: ['submitted', 'under_review'],
  approved: ['editor_approved', 'admin_approved', 'scheduled'],
  published: ['published'],
  rejected: ['rejected'],
  changes: ['changes_requested'],
} as const;

export function canViewAll(actor: WorkflowActor) {
  return hasPermission(actor.permissions, 'articles.view_all');
}

export async function listAdminArticles(query: AdminListQuery, actor: WorkflowActor) {
  const page = query.page || 1;
  const limit = Math.min(query.limit || 20, 100);
  const filter: Record<string, unknown> = {};
  // Reporters only ever see their own articles.
  if (!canViewAll(actor) || query.queue === 'mine') filter.createdBy = new Types.ObjectId(actor.id);
  else if (query.createdBy) filter.createdBy = new Types.ObjectId(query.createdBy);
  if (query.queue === 'review') filter.status = { $in: ['submitted', 'under_review'] };
  if (query.queue === 'approval') filter.status = 'editor_approved';
  if (query.group) filter.status = { $in: [...STATUS_GROUPS[query.group]] };
  if (query.status) filter.status = query.status;
  if (query.category) filter.category = query.category;
  if (query.author) filter.author = query.author;
  if (query.aiGenerated !== undefined) filter.aiGenerated = query.aiGenerated;
  if (query.q) {
    const rx = { $regex: escapeRegex(query.q), $options: 'i' };
    filter.$or = [{ title: rx }, { slug: rx }, { focusKeyword: rx }];
  }
  const sortMap = {
    updated: { updatedAt: -1, _id: -1 },
    created: { createdAt: -1, _id: -1 },
    published: { publishedAt: -1, _id: -1 },
    scheduled: { scheduledAt: 1, _id: 1 },
    views: { views: -1, _id: -1 },
  } as const;
  // Default: newest first.
  const sort = sortMap[query.sort || 'created'];
  const [items, total] = await Promise.all([
    ArticleModel.find(filter)
      .select(`${CARD_FIELDS} status scheduledAt aiGenerated ai.approvedAt createdAt updatedAt createdBy uniqueViews lastViewedAt workflow.submittedAt workflow.feedback isTestData sourceReferences`)
      .populate({ path: 'createdBy', select: 'name' })
      .sort(sort as any)
      .skip((page - 1) * limit)
      .limit(limit)
      .populate(CATEGORY_POPULATE)
      .populate(AUTHOR_POPULATE)
      .lean(),
    ArticleModel.countDocuments(filter),
  ]);
  // Section counts for "My Articles" (own articles only).
  let groups: Record<string, number> | undefined;
  if (query.queue === 'mine' || !canViewAll(actor)) {
    const byStatus = await ArticleModel.aggregate<{ _id: string; n: number }>([{ $match: { createdBy: new Types.ObjectId(actor.id) } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
    const counts = Object.fromEntries(byStatus.map((s) => [s._id, s.n])) as Record<string, number>;
    groups = Object.fromEntries(Object.entries(STATUS_GROUPS).map(([k, list]) => [k, list.reduce((n, st) => n + (counts[st] || 0), 0)]));
    groups.all = byStatus.reduce((n, s) => n + s.n, 0);
  }
  return { items, meta: buildPaginationMeta(page, limit, total), groups };
}

export async function getArticleForAdmin(id: string, actor?: WorkflowActor) {
  const article = await ArticleModel.findById(id)
    .select('+en.contentText')
    .populate({ path: 'category', select: 'name slug' })
    .populate({ path: 'tags', select: 'name slug' })
    .populate({ path: 'author', select: 'name slug isDesk' })
    .populate({ path: 'createdBy', select: 'name email' })
    .populate({ path: 'updatedBy', select: 'name email' })
    .populate({ path: 'ai.approvedBy', select: 'name email' })
    .populate({ path: 'workflow.submittedBy workflow.reviewedBy workflow.editorApprovedBy workflow.adminApprovedBy workflow.publishedBy workflow.feedbackBy en.reviewedBy', select: 'name' })
    .lean();
  if (!article) throw ApiError.notFound('Article not found');
  if (actor && !canViewAll(actor) && String((article.createdBy as any)?._id ?? article.createdBy) !== actor.id) {
    throw ApiError.notFound('Article not found');
  }
  return article;
}

/** Server-side edit rule. Mirrors what the dashboard shows, but this is the one that counts. */
export function assertCanEdit(article: { status: string; createdBy?: unknown }, actor: WorkflowActor) {
  const status = article.status as ArticleStatus;
  if (status === 'archived') throw ApiError.conflict('An archived article cannot be edited. Restore it first.', 'ARCHIVED');
  if (APPROVED_STATUSES.includes(status)) {
    if (!hasPermission(actor.permissions, 'articles.approve')) {
      throw ApiError.forbidden('Only admins can edit an approved or published article');
    }
    return;
  }
  if (hasPermission(actor.permissions, 'articles.edit_any')) return;
  const isOwner = String(article.createdBy) === actor.id;
  if (!isOwner || !hasPermission(actor.permissions, 'articles.edit_own')) throw ApiError.forbidden('You can only edit your own articles');
  if (!AUTHOR_EDITABLE_STATUSES.includes(status)) {
    throw ApiError.conflict('The article cannot be edited while under review. Wait for the editor to respond.', 'LOCKED_FOR_REVIEW');
  }
}

export interface ArticleInput {
  title?: string;
  subtitle?: string;
  slug?: string;
  excerpt?: string;
  content?: unknown;
  featuredImage?: Record<string, unknown> | null;
  category?: string;
  tags?: string[];
  author?: string | null;
  isFeatured?: boolean;
  isTrending?: boolean;
  isBreaking?: boolean;
  isSpecial?: boolean;
  seoTitle?: string;
  metaDescription?: string;
  focusKeyword?: string;
  socialTitle?: string;
  socialDescription?: string;
  canonicalUrl?: string;
  location?: string;
  sourceReferences?: { title?: string; url?: string }[];
  expectedUpdatedAt?: string;
  en?: EnglishInput;
}

export interface EnglishInput {
  title?: string;
  subtitle?: string;
  excerpt?: string;
  content?: unknown;
  seoTitle?: string;
  metaDescription?: string;
  socialTitle?: string;
  socialDescription?: string;
}

function autoExcerpt(text: string, max = 220): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastBreak = Math.max(cut.lastIndexOf('।'), cut.lastIndexOf('. '), cut.lastIndexOf(' '));
  return `${cut.slice(0, lastBreak > 80 ? lastBreak + 1 : max).trim()}…`;
}

async function assertReferences(input: ArticleInput) {
  if (input.category) {
    const exists = await CategoryModel.exists({ _id: input.category });
    if (!exists) throw ApiError.badRequest('The selected category does not exist');
  }
  if (input.author) {
    const exists = await AuthorModel.exists({ _id: input.author });
    if (!exists) throw ApiError.badRequest('The selected author does not exist');
  }
}

/** Build the persisted fields from validated input. Content is always re-sanitised here. */
async function buildArticleFields(input: ArticleInput, existingId?: string) {
  const fields: Record<string, unknown> = {};
  const simple = [
    'title', 'subtitle', 'excerpt', 'isFeatured', 'isTrending', 'isBreaking', 'isSpecial',
    'seoTitle', 'metaDescription', 'focusKeyword', 'socialTitle', 'socialDescription', 'canonicalUrl', 'location', 'sourceReferences',
  ] as const;
  for (const key of simple) if (input[key] !== undefined) fields[key] = input[key];

  if (input.category !== undefined) fields.category = input.category;
  if (input.author !== undefined) fields.author = input.author || undefined;
  if (input.featuredImage !== undefined) fields.featuredImage = input.featuredImage || undefined;
  if (input.tags !== undefined) fields.tags = await resolveTags(input.tags);

  if (input.content !== undefined) {
    const doc = sanitizeDoc(input.content);
    const text = docToPlainText(doc);
    fields.content = doc;
    fields.contentText = text;
    fields.readingTime = readingTimeMinutes(text);
  }

  if (input.en !== undefined) {
    const en = input.en;
    for (const key of ['title', 'subtitle', 'excerpt', 'seoTitle', 'metaDescription', 'socialTitle', 'socialDescription'] as const) {
      if (en[key] !== undefined) fields[`en.${key}`] = en[key];
    }
    if (en.content !== undefined) {
      const doc = sanitizeDoc(en.content);
      fields['en.content'] = doc;
      fields['en.contentText'] = docToPlainText(doc);
    }
    // Any change to the translation needs a fresh review before it is shown publicly.
    fields['en.status'] = 'draft';
    fields['en.reviewedBy'] = undefined;
    fields['en.reviewedAt'] = undefined;
  }

  if (input.slug !== undefined || !existingId) {
    const base = input.slug || input.title || '';
    if (base) fields.slug = await uniqueSlug(ArticleModel, base, existingId, 'news');
  }
  return fields;
}

function syncDerived(article: any) {
  const text: string = article.contentText || docToPlainText(article.content as RichDoc);
  if (!article.excerpt && text) article.excerpt = autoExcerpt(text);
  const ids = new Set<string>(collectImagePublicIds(article.content as RichDoc));
  if (article.featuredImage?.publicId) ids.add(article.featuredImage.publicId);
  article.imagePublicIds = [...ids];
}

export async function createArticle(
  input: ArticleInput & { category: string; title: string },
  actor: WorkflowActor,
  extra: Record<string, unknown> = {},
) {
  const userId = actor.id;
  await assertReferences(input);
  if (!input.author) {
    // Default byline: the newsroom desk (an organisation, not an invented person).
    const desk = await AuthorModel.findOne({ isDesk: true, isActive: true }).select('_id').lean();
    if (desk) input = { ...input, author: String(desk._id) };
  }
  const fields = await buildArticleFields({ ...input, content: input.content ?? { type: 'doc', content: [{ type: 'paragraph' }] } });
  const article = new ArticleModel({ ...extra, status: 'draft', createdBy: userId, updatedBy: userId });
  article.set(fields);
  syncDerived(article);
  await article.save();
  await recordHistory(article._id, extra.aiGenerated ? 'ai_generated' : 'created', actor, { to: 'draft' });
  return getArticleForAdmin(String(article._id));
}

/** Consecutive saves by the same person within this window are one "edited" history entry. */
const EDIT_HISTORY_WINDOW_MS = 15 * 60_000;

export async function updateArticle(id: string, input: ArticleInput, actor: WorkflowActor) {
  const userId = actor.id;
  const article = await ArticleModel.findById(id).select('+contentText +en.contentText');
  if (!article) throw ApiError.notFound('Article not found');
  assertCanEdit(article, actor);

  // Optimistic concurrency: refuse to overwrite edits made by someone else since the editor loaded the article.
  if (input.expectedUpdatedAt && article.updatedAt && new Date(input.expectedUpdatedAt).getTime() !== article.updatedAt.getTime()) {
    throw ApiError.conflict(
      'This article was changed by someone else. Copy your changes and refresh the page.',
      'EDIT_CONFLICT',
      { serverUpdatedAt: article.updatedAt },
    );
  }

  await assertReferences(input);
  const previousSlug = article.slug;
  const fields = await buildArticleFields(input, id);
  const contentChanged = ['title', 'subtitle', 'content', 'excerpt'].some((k) => k in fields);
  article.set({ ...fields, updatedBy: userId });
  if (article.status === 'published' && contentChanged) article.contentUpdatedAt = new Date();
  syncDerived(article);
  await article.save();
  if (article.status === 'published') revalidateArticle(article._id, 'edited', previousSlug !== article.slug ? [previousSlug] : []);

  const last = await ArticleHistoryModel.findOne({ article: id }).sort({ createdAt: -1 }).select('action actor createdAt').lean();
  const recentSameEdit = last?.action === 'edited' && String(last.actor) === userId && Date.now() - new Date(last.createdAt as Date).getTime() < EDIT_HISTORY_WINDOW_MS;
  if (!recentSameEdit) {
    await recordHistory(article._id, input.en !== undefined && Object.keys(input).length <= 2 ? 'translation_updated' : 'edited', actor, { meta: { fields: Object.keys(input).filter((k) => k !== 'expectedUpdatedAt') } });
  }
  return getArticleForAdmin(id);
}

/** An editor confirms the English version; only then is it shown on /en pages. */
export async function reviewTranslation(id: string, actor: WorkflowActor) {
  if (!hasPermission(actor.permissions, 'articles.review')) throw ApiError.forbidden();
  const article = await ArticleModel.findById(id).select('+en.contentText');
  if (!article) throw ApiError.notFound('Article not found');
  const en = article.en;
  if (!en?.title || !en.contentText || en.contentText.length < 50) {
    throw ApiError.badRequest('An English title and an English body of at least 50 characters are required');
  }
  if (/\[(VERIFY|पुष्टि करें)[^\]]*\]/i.test(en.contentText)) {
    throw ApiError.badRequest('The translation still contains "[VERIFY…]" markers. Verify the facts and remove them.');
  }
  article.set('en.status', 'reviewed');
  article.set('en.reviewedBy', actor.id);
  article.set('en.reviewedAt', new Date());
  article.updatedBy = actor.id as any;
  await article.save();
  await recordHistory(article._id, 'translation_reviewed', actor);
  return getArticleForAdmin(id);
}

export async function setArticleFlags(id: string, flags: Partial<Record<'isFeatured' | 'isTrending' | 'isBreaking' | 'isSpecial', boolean>>, userId: string) {
  const updated = await ArticleModel.findByIdAndUpdate(id, { $set: { ...flags, updatedBy: userId } }, { returnDocument: 'after' })
    .select(CARD_FIELDS + ' status')
    .lean();
  if (!updated) throw ApiError.notFound('Article not found');
  return updated;
}

export async function getDashboardStats() {
  const [byStatus, aiDrafts, total, recent, upcoming, topViewed] = await Promise.all([
    ArticleModel.aggregate<{ _id: string; count: number }>([{ $group: { _id: '$status', count: { $sum: 1 } } }] as PipelineStage[]),
    ArticleModel.countDocuments({ aiGenerated: true, status: 'draft', 'ai.approvedAt': { $exists: false } }),
    ArticleModel.estimatedDocumentCount(),
    ArticleModel.find().select('title slug status updatedAt publishedAt aiGenerated').sort({ updatedAt: -1 }).limit(8).populate(CATEGORY_POPULATE).lean(),
    ArticleModel.find({ status: 'scheduled' }).select('title slug scheduledAt').sort({ scheduledAt: 1 }).limit(5).lean(),
    ArticleModel.find(publicFilter()).select('title slug views publishedAt').sort({ views: -1 }).limit(5).lean(),
  ]);
  const counts = Object.fromEntries(byStatus.map((s) => [s._id, s.count]));
  return {
    totals: {
      total,
      published: counts.published || 0,
      draft: counts.draft || 0,
      scheduled: counts.scheduled || 0,
      archived: counts.archived || 0,
      aiPendingReview: aiDrafts,
    },
    recent,
    upcoming,
    topViewed,
  };
}
