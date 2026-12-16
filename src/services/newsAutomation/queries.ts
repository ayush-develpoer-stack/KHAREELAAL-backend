import { Types, type PipelineStage } from 'mongoose';
import { AIUsageLogModel, ArticleModel, AutomationRunLogModel, NewsItemModel, NewsSourceModel, SourceFetchLogModel } from '../../models';
import { istDayStart } from './settings';
import { ApiError } from '../../utils/ApiError';
import { escapeRegex } from '../../utils/slug';

/** The eight queues of the "AI News Automation" dashboard. Every story is in exactly one. */
export const QUEUES = ['collected', 'pending', 'drafts', 'needs_verification', 'duplicates', 'approved', 'rejected', 'failed'] as const;
export type Queue = (typeof QUEUES)[number];

const APPROVED = ['admin_approved', 'scheduled', 'published'];
const CLOSED = ['rejected', 'archived'];

/** Adds `art` (linked article summary) and `queue` to each item. */
function queueStages(): PipelineStage[] {
  return [
    {
      $lookup: {
        from: ArticleModel.collection.name,
        localField: 'article',
        foreignField: '_id',
        as: 'art',
        pipeline: [
          {
            $project: {
              title: 1,
              slug: 1,
              status: 1,
              publishedAt: 1,
              'ai.requiresEditorVerification': 1,
              'ai.editorVerifiedAt': 1,
              'ai.verificationStatus': 1,
              'ai.sourceCoverage': 1,
              'ai.sensitivity': 1,
              'ai.estimatedCostUsd': 1,
              'ai.provider': 1,
              'ai.model': 1,
              'ai.fallbackUsed': 1,
              'ai.autoPublish.decision': 1,
              'ai.autoPublish.reasons': 1,
              'en.status': 1,
              'en.title': 1,
              featuredImage: 1,
            },
          },
        ],
      },
    },
    { $set: { art: { $first: '$art' } } },
    {
      $set: {
        queue: {
          $switch: {
            branches: [
              { case: { $eq: ['$status', 'failed'] }, then: 'failed' },
              { case: { $eq: ['$status', 'duplicate'] }, then: 'duplicates' },
              { case: { $eq: ['$status', 'ignored'] }, then: 'rejected' },
              { case: { $in: ['$status', ['queued', 'generating']] }, then: 'pending' },
              { case: { $eq: ['$status', 'new'] }, then: 'collected' },
              { case: { $in: ['$art.status', APPROVED] }, then: 'approved' },
              { case: { $in: ['$art.status', CLOSED] }, then: 'rejected' },
              { case: { $eq: ['$status', 'needs_research'] }, then: 'needs_verification' },
              {
                case: { $and: [{ $eq: ['$art.ai.requiresEditorVerification', true] }, { $not: ['$art.ai.editorVerifiedAt'] }] },
                then: 'needs_verification',
              },
              { case: { $in: ['$art.ai.verificationStatus', ['conflicting', 'needs_review']] }, then: 'needs_verification' },
              { case: { $ifNull: ['$art', false] }, then: 'drafts' },
            ],
            default: 'failed', // generated without an article (article deleted) — needs attention
          },
        },
      },
    },
  ];
}

export async function queueCounts(): Promise<Record<Queue, number>> {
  const rows = await NewsItemModel.aggregate([...queueStages(), { $group: { _id: '$queue', n: { $sum: 1 } } }]);
  const out = Object.fromEntries(QUEUES.map((q) => [q, 0])) as Record<Queue, number>;
  for (const r of rows) if ((QUEUES as readonly string[]).includes(r._id)) out[r._id as Queue] = r.n;
  return out;
}

export interface ItemListQuery {
  queue?: Queue;
  source?: string;
  q?: string;
  topic?: string;
  sensitivity?: string;
  rights?: string;
  language?: string;
  verification?: string;
  autoPublish?: string;
  sort?: 'newest' | 'oldest' | 'priority' | 'published' | 'sources';
  page?: number;
  limit?: number;
}

const SORTS: Record<string, Record<string, 1 | -1>> = {
  newest: { createdAt: -1 },
  oldest: { createdAt: 1 },
  priority: { priority: -1, createdAt: -1 },
  published: { sourcePublishedAt: -1, createdAt: -1 },
  sources: { clusterSize: -1, createdAt: -1 },
};

export async function listItems(query: ItemListQuery) {
  const page = query.page || 1;
  const limit = query.limit || 20;
  const pre: Record<string, unknown> = {};
  if (query.source) pre.source = new Types.ObjectId(query.source);
  if (query.q) pre.title = { $regex: escapeRegex(query.q.slice(0, 100)), $options: 'i' };
  if (query.topic) pre.topics = query.topic;
  if (query.sensitivity) pre.sensitivity = query.sensitivity === 'any' ? { $exists: true, $ne: [] } : query.sensitivity;
  if (query.rights) pre.rightsMode = query.rights;
  if (query.language) pre.language = query.language;
  const clusterSizeStages: PipelineStage.FacetPipelineStage[] = [
    { $lookup: { from: NewsItemModel.collection.name, localField: 'cluster', foreignField: 'cluster', as: 'clusterMembers', pipeline: [{ $project: { _id: 1 } }] } },
    { $set: { clusterSize: { $size: '$clusterMembers' } } },
    { $project: { clusterMembers: 0 } },
  ];
  const sortBySources = query.sort === 'sources';
  // Narrow by item status before the (more expensive) article lookup where the queue allows it.
  const statusPrefilter: Partial<Record<Queue, unknown>> = {
    collected: 'new',
    pending: { $in: ['queued', 'generating'] },
    duplicates: 'duplicate',
    failed: { $in: ['failed', 'generated'] },
    drafts: { $in: ['generated', 'needs_research'] },
    needs_verification: { $in: ['generated', 'needs_research'] },
    approved: { $in: ['generated', 'needs_research'] },
    rejected: { $in: ['ignored', 'generated', 'needs_research'] },
  };
  if (query.queue && statusPrefilter[query.queue]) pre.status = statusPrefilter[query.queue];

  const [res] = await NewsItemModel.aggregate([
    { $match: pre },
    ...queueStages(),
    ...(query.queue ? [{ $match: { queue: query.queue } }] : []),
    ...(query.verification ? [{ $match: query.verification === 'not_checked' ? { $or: [{ 'art.ai.verificationStatus': { $exists: false } }, { 'art.ai.verificationStatus': 'not_checked' }] } : { 'art.ai.verificationStatus': query.verification } }] : []),
    ...(query.autoPublish ? [{ $match: { 'art.ai.autoPublish.decision': query.autoPublish } }] : []),
    ...(sortBySources ? clusterSizeStages : []),
    { $sort: SORTS[query.sort || 'priority'] },
    {
      $facet: {
        items: [
          { $skip: (page - 1) * limit },
          { $limit: limit },
          { $lookup: { from: NewsSourceModel.collection.name, localField: 'source', foreignField: '_id', as: 'src', pipeline: [{ $project: { name: 1, homepageUrl: 1, enabled: 1 } }] } },
          { $set: { src: { $first: '$src' } } },
          ...(sortBySources ? [] : clusterSizeStages),
          { $project: { normalizedTitle: 0, lockedBy: 0 } },
        ],
        total: [{ $count: 'n' }],
      },
    },
  ]);
  const total = res?.total?.[0]?.n || 0;
  return {
    items: res?.items || [],
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)), hasPrev: page > 1, hasNext: page * limit < total },
  };
}

export async function getItemDetail(id: string) {
  const [item] = await NewsItemModel.aggregate([{ $match: { _id: new Types.ObjectId(id) } }, ...queueStages()]);
  if (!item) throw ApiError.notFound('Story not found');
  const [source, cluster, article] = await Promise.all([
    NewsSourceModel.findById(item.source).select('name homepageUrl rightsMode trustLevel licenseReference rightsNotes scope region topics').lean(),
    NewsItemModel.find({ cluster: item.cluster, _id: { $ne: item._id } }).select('sourceName title url rightsMode trustLevel status similarity sourcePublishedAt isClusterLeader').sort({ createdAt: 1 }).limit(50).lean(),
    item.article
      ? ArticleModel.findById(item.article)
          .select('title slug status category ai.claims ai.internalLinks ai.imageSuggestion ai.verificationNotes ai.verificationStatus ai.sourceCoverage ai.editorVerificationNote ai.editorVerifiedAt ai.provider ai.model ai.fallbackUsed ai.estimatedCostUsd sourceReferences')
          .populate('category', 'name')
          .lean()
      : null,
  ]);
  return { ...item, sourceDoc: source, cluster, articleDetail: article };
}

/** Removes stale, untouched stories (no draft) after 30 days so the collection stays small. */
export async function purgeStaleItems(days = 30) {
  const before = new Date(Date.now() - days * 86400_000);
  const r = await NewsItemModel.deleteMany({ createdAt: { $lt: before }, status: { $in: ['new', 'duplicate', 'ignored'] }, article: { $exists: false } });
  return r.deletedCount;
}

/** Filter for articles created by the news automation. */
const automated = (extra: Record<string, unknown> = {}): Record<string, any> => ({ 'ai.newsItem': { $exists: true }, ...extra });
const PENDING_STATUSES: string[] = ['draft', 'submitted', 'under_review', 'changes_requested', 'editor_approved'];


/** Dashboard cards. Every number is a real count from the database (nothing estimated except AI cost). */
export async function dashboardStats() {
  const today = istDayStart();
  const [sourcesTotal, sourcesActive, fetchedToday, newStories, duplicatesToday, draftsToday, draftsTotal, pendingApproval, verified, published, publishedToday] = await Promise.all([
    NewsSourceModel.countDocuments(),
    NewsSourceModel.countDocuments({ enabled: true }),
    NewsItemModel.countDocuments({ createdAt: { $gte: today } }),
    NewsItemModel.countDocuments({ status: 'new' }),
    NewsItemModel.countDocuments({ status: 'duplicate', createdAt: { $gte: today } }),
    AIUsageLogModel.countDocuments({ action: 'news_draft', success: true, createdAt: { $gte: today } }),
    ArticleModel.countDocuments(automated()),
    ArticleModel.countDocuments(automated({ status: { $in: PENDING_STATUSES } })),
    ArticleModel.countDocuments(automated({ 'ai.verificationStatus': 'verified' })),
    ArticleModel.countDocuments(automated({ status: 'published' })),
    ArticleModel.countDocuments(automated({ status: 'published', publishedAt: { $gte: today } })),
  ]);
  // Auto-publishing (machine decisions, see autoPublish.ts). "Ready"/"held" count articles still in the newsroom.
  const [autoPublishedToday, autoPublishedTotal, readyToPublish, heldForReview, qualityRejected] = await Promise.all([
    ArticleModel.countDocuments(automated({ 'ai.autoPublish.decision': 'published', 'ai.autoPublish.publishedAt': { $gte: today } })),
    ArticleModel.countDocuments(automated({ 'ai.autoPublish.decision': 'published' })),
    ArticleModel.countDocuments(automated({ 'ai.autoPublish.decision': { $in: ['ready', 'off'] }, status: 'draft' })),
    ArticleModel.countDocuments(automated({ 'ai.autoPublish.decision': 'held', status: { $in: PENDING_STATUSES } })),
    ArticleModel.countDocuments(automated({ 'ai.autoPublish.decision': 'quality_rejected', status: { $in: PENDING_STATUSES } })),
  ]);
  return {
    sourcesTotal, sourcesActive, fetchedToday, newStories, duplicatesToday, draftsToday, draftsTotal, pendingApproval, verified, published, publishedToday,
    autoPublishedToday, autoPublishedTotal, readyToPublish, heldForReview, qualityRejected,
  };
}

/** Automation logs: worker runs, source fetches, or AI calls (no prompts, no keys). */
export async function listLogs(query: { type?: 'runs' | 'fetch' | 'ai'; status?: string; source?: string; page?: number; limit?: number }) {
  const page = query.page || 1;
  const limit = query.limit || 30;
  const skip = (page - 1) * limit;
  const type = query.type || 'runs';
  let items: unknown[];
  let total: number;
  if (type === 'fetch') {
    const filter: Record<string, unknown> = {};
    if (query.source) filter.source = new Types.ObjectId(query.source);
    if (query.status) filter.status = query.status;
    [items, total] = await Promise.all([
      SourceFetchLogModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate('source', 'name').lean(),
      SourceFetchLogModel.countDocuments(filter),
    ]);
  } else if (type === 'ai') {
    const filter: Record<string, unknown> = { action: 'news_draft' };
    if (query.status === 'success') filter.success = true;
    if (query.status === 'error') filter.success = false;
    [items, total] = await Promise.all([
      AIUsageLogModel.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .select('provider model success errorCode errorMessage promptTokens completionTokens totalTokens costUsd costSource durationMs article newsItem user createdAt')
        .populate('user', 'name')
        .populate('article', 'title')
        .lean(),
      AIUsageLogModel.countDocuments(filter),
    ]);
  } else {
    const filter: Record<string, unknown> = {};
    if (query.status) filter.status = query.status;
    [items, total] = await Promise.all([AutomationRunLogModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(), AutomationRunLogModel.countDocuments(filter)]);
  }
  return { items, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)), hasPrev: page > 1, hasNext: page * limit < total } };
}
