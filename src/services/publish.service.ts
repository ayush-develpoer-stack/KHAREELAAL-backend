import type { PermissionKey } from '../config/permissions';
import {
  ArticleHistoryModel,
  ArticleModel,
  ScheduledJobModel,
  UserModel,
  type ArticleDocument,
  type ArticleStatus,
  type HistoryAction,
  type ScheduledJobDocument,
} from '../models';
import { PublicSubmissionModel } from '../models/PublicSubmission';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';
import { docToPlainText, type RichDoc } from '../utils/richText';
import { notifyPermission, notifyUsers } from './notification.service';
import { hasPermission, resolveRole } from './rbac.service';
import { onArticlePublished } from './social/social.service';
import { revalidateArticle } from './revalidate.service';
import { ensureImageForPublish } from './newsAutomation/images';

/**
 * Editorial workflow (state machine). Every transition:
 *   - checks the actor's permission on the server,
 *   - only starts from the statuses listed for it,
 *   - is written to ArticleHistory,
 *   - notifies the people who need to act next.
 *
 *   draft / changes_requested / rejected ──submit──▶ submitted
 *   submitted ──start review──▶ under_review
 *   submitted / under_review ──editor approve──▶ editor_approved
 *   editor_approved (or earlier, for admins) ──admin approve──▶ admin_approved
 *   admin_approved ──publish──▶ published      admin_approved ──schedule──▶ scheduled ──(job)──▶ published
 *   any review stage ──request changes──▶ changes_requested      ──reject──▶ rejected
 *
 * Reporters cannot publish, editors cannot give final approval: only holders of
 * articles.approve / articles.publish (admins and the super admin by default) can.
 */

export interface WorkflowActor {
  id: string;
  name: string;
  permissions: string[];
}

const MIN_BODY_CHARS = 50;
const REVIEW_STAGES: ArticleStatus[] = ['submitted', 'under_review', 'editor_approved', 'admin_approved'];
/** Statuses from which an admin may approve-and-publish in one step. */
const PRE_APPROVAL: ArticleStatus[] = ['draft', 'submitted', 'under_review', 'editor_approved', 'changes_requested'];

function need(actor: WorkflowActor, permission: PermissionKey) {
  if (!hasPermission(actor.permissions, permission)) throw ApiError.forbidden();
}

function assertFrom(article: ArticleDocument, allowed: ArticleStatus[], action: string) {
  if (!allowed.includes(article.status as ArticleStatus)) {
    throw ApiError.conflict(`The action "${action}" is not allowed in the "${STATUS_LABELS[article.status as ArticleStatus]}" status`, 'INVALID_TRANSITION', {
      status: article.status,
      allowed,
    });
  }
}

export const STATUS_LABELS: Record<ArticleStatus, string> = {
  draft: 'Draft',
  submitted: 'Pending review',
  under_review: 'Under review',
  changes_requested: 'Changes requested',
  editor_approved: 'Editor approved',
  admin_approved: 'Final approval granted',
  scheduled: 'Scheduled',
  published: 'Published',
  rejected: 'Rejected',
  archived: 'Archived',
};

function bodyText(article: ArticleDocument): string {
  return (article as any).contentText || docToPlainText(article.content as RichDoc);
}

/** Minimum to send an article for review. */
function assertReadyForReview(article: ArticleDocument) {
  const problems: string[] = [];
  if (!article.title || article.title.length < 5) problems.push('A title is required');
  if (!article.category) problems.push('A category is required');
  const text = bodyText(article);
  if (!text || text.length < MIN_BODY_CHARS) problems.push(`The article body must be at least ${MIN_BODY_CHARS} characters long`);
  if (problems.length) throw ApiError.badRequest('The article is not ready for review', problems.map((message) => ({ path: 'article', message })));
}

/** Everything that must be true before an article can be approved or go live. */
function assertPublishable(article: ArticleDocument) {
  assertReadyForReview(article);
  const problems: string[] = [];
  if (/\[(पुष्टि करें|पुष्टि आवश्यक|VERIFY)[^\]]*\]/i.test(bodyText(article))) {
    problems.push('The article still contains "[पुष्टि करें…]" / "[VERIFY…]" markers. Verify these facts and remove the markers.');
  }
  if (article.featuredImage?.url && !article.featuredImage.alt) problems.push('Alternative text (alt) is required for the featured image');
  // AI News Automation drafts (only articles with ai.newsItem; all other articles are unaffected).
  if (article.ai?.newsItem) {
    const status = article.ai.verificationStatus;
    if (article.ai.requiresEditorVerification && !article.ai.editorVerifiedAt) {
      problems.push('This automated story needs an editor to verify its facts first (AI News Automation → "Mark facts verified").');
    } else if (status === 'conflicting' || status === 'needs_review') {
      problems.push(`The fact-check status is "${status === 'conflicting' ? 'conflicting information' : 'requires human review'}". Resolve it and mark the facts verified before publishing.`);
    }
    if (article.featuredImage?.url && !article.featuredImage.credit) {
      problems.push('A credit / copyright line is required for the featured image of an automated story (use only licensed or own images).');
    }
    if (article.featuredImage?.url && !(article.featuredImage as { license?: string }).license) {
      problems.push('Record the image rights (own, licensed, agency, Creative Commons, public domain, government or handout) for the featured image of an automated story.');
    }
  }
  if (problems.length) throw ApiError.badRequest('The article is not ready for publication', problems.map((message) => ({ path: 'article', message })));
}

function applyAiApproval(article: ArticleDocument, approve: boolean | undefined, userId: string) {
  if (!article.aiGenerated || article.ai?.approvedAt) return;
  if (!approve) {
    throw ApiError.conflict('This article was generated by AI. Before approving, confirm that you have checked the facts.', 'AI_APPROVAL_REQUIRED');
  }
  article.set('ai.approvedBy', userId);
  article.set('ai.approvedAt', new Date());
}

export async function recordHistory(
  articleId: unknown,
  action: HistoryAction,
  actor: { id?: string; name?: string } | null,
  opts: { from?: string; to?: string; note?: string; meta?: Record<string, unknown> } = {},
) {
  try {
    await ArticleHistoryModel.create({
      article: articleId as any,
      action,
      fromStatus: opts.from || '',
      toStatus: opts.to || '',
      actor: actor?.id,
      actorName: actor?.name || 'System',
      note: opts.note || '',
      meta: opts.meta,
    });
  } catch (err) {
    logger.error(`History write failed (${action})`, err);
  }
}

export async function getHistory(articleId: string) {
  return ArticleHistoryModel.find({ article: articleId }).sort({ createdAt: -1 }).limit(200).lean();
}

async function cancelActiveJobs(articleId: string, reason: string) {
  await ScheduledJobModel.updateMany(
    { article: articleId, active: true },
    { $set: { status: 'cancelled', active: false, lastError: reason, completedAt: new Date() } },
  );
}

async function loadArticle(id: string) {
  const article = await ArticleModel.findById(id).select('+contentText');
  if (!article) throw ApiError.notFound('Article not found');
  return article;
}

/** Development seed records (npm run seed:dev) must never reach the public site. */
function isTestData(article: { get(path: string): unknown }) {
  return article.get('isTestData') === true;
}

function refuseTestData(article: { get(path: string): unknown }) {
  if (isTestData(article)) throw ApiError.conflict('This is development test data and cannot be published or scheduled', 'TEST_DATA');
}

function link(article: ArticleDocument) {
  return `/news/edit/${article._id}`;
}

async function transition(
  article: ArticleDocument,
  to: ArticleStatus,
  action: HistoryAction,
  actor: WorkflowActor,
  note = '',
  meta?: Record<string, unknown>,
) {
  const from = article.status;
  article.status = to;
  article.updatedBy = actor.id as any;
  await article.save();
  await recordHistory(article._id, action, actor, { from, to, note, meta });
}

/**
 * No article goes live without an image: an article without one gets the automatic image (AI drafts: source
 * image / licensed photo / news card; newsroom articles: the KHAREELAAL news card). Fails only if even the
 * news card cannot be made.
 */
async function attachImageBeforePublish(article: ArticleDocument, actorId?: string) {
  if (article.featuredImage?.url) return;
  if (!(await ensureImageForPublish(String(article._id), actorId))) {
    throw ApiError.badRequest('The article has no image and the automatic news card could not be created. Add a featured image and try again.');
  }
  const fresh = await ArticleModel.findById(article._id).select('featuredImage').lean();
  if (fresh?.featuredImage) article.set('featuredImage', fresh.featuredImage);
}

/** Marks the reader submission an article came from as published (if any). */
async function markSourceSubmissionPublished(article: { _id: unknown; sourceSubmission?: unknown }) {
  if (!article.sourceSubmission) return;
  await PublicSubmissionModel.updateOne(
    { _id: article.sourceSubmission, status: { $ne: 'published' } },
    { $set: { status: 'published' }, $push: { statusHistory: { status: 'published', at: new Date(), note: '' } } },
  ).catch((err) => logger.error('Could not mark submission published', err));
}

/* ----------------------------------------------------------------------------
 * Reporter
 * ------------------------------------------------------------------------- */

export async function submitForReview(id: string, actor: WorkflowActor, note = '') {
  need(actor, 'articles.submit');
  const article = await loadArticle(id);
  const isOwner = String(article.createdBy) === actor.id;
  if (!isOwner && !hasPermission(actor.permissions, 'articles.edit_any')) throw ApiError.forbidden('You can only submit your own articles for review');
  assertFrom(article, ['draft', 'changes_requested', 'rejected'], 'submit for review');
  assertReadyForReview(article);
  article.set('workflow.submittedBy', actor.id);
  article.set('workflow.submittedAt', new Date());
  await transition(article, 'submitted', 'submitted', actor, note);
  await notifyPermission(
    'articles.review',
    { type: 'article.submitted', title: 'New article submitted for review', message: `${actor.name}: ${article.title}`, link: link(article), article: String(article._id) },
    actor.id,
  );
  return article;
}

/* ----------------------------------------------------------------------------
 * Editor
 * ------------------------------------------------------------------------- */

export async function startReview(id: string, actor: WorkflowActor) {
  need(actor, 'articles.review');
  const article = await loadArticle(id);
  assertFrom(article, ['submitted'], 'start review');
  article.set('workflow.reviewedBy', actor.id);
  article.set('workflow.reviewStartedAt', new Date());
  await transition(article, 'under_review', 'review_started', actor);
  await notifyUsers([String(article.createdBy)], { type: 'article.review_started', title: 'Review of your article has started', message: article.title, link: link(article), article: String(article._id) }, actor.id);
  return article;
}

export async function requestChanges(id: string, actor: WorkflowActor, reason: string) {
  need(actor, 'articles.review');
  const article = await loadArticle(id);
  assertFrom(article, REVIEW_STAGES, 'request changes');
  if (article.status === 'admin_approved') need(actor, 'articles.approve');
  article.set('workflow.feedback', reason);
  article.set('workflow.feedbackBy', actor.id);
  article.set('workflow.feedbackAt', new Date());
  await transition(article, 'changes_requested', 'changes_requested', actor, reason);
  await notifyUsers([String(article.createdBy)], { type: 'article.changes_requested', title: 'Changes requested on your article', message: `${article.title} — ${reason}`, link: link(article), article: String(article._id) }, actor.id);
  return article;
}

export async function reject(id: string, actor: WorkflowActor, reason: string) {
  need(actor, 'articles.review');
  const article = await loadArticle(id);
  assertFrom(article, REVIEW_STAGES, 'reject');
  if (article.status === 'admin_approved') need(actor, 'articles.approve');
  article.set('workflow.feedback', reason);
  article.set('workflow.feedbackBy', actor.id);
  article.set('workflow.feedbackAt', new Date());
  await transition(article, 'rejected', 'rejected', actor, reason);
  await notifyUsers([String(article.createdBy)], { type: 'article.rejected', title: 'Your article was rejected', message: `${article.title} — ${reason}`, link: link(article), article: String(article._id) }, actor.id);
  return article;
}

export async function editorApprove(id: string, actor: WorkflowActor, note = '') {
  need(actor, 'articles.review');
  const article = await loadArticle(id);
  assertFrom(article, ['submitted', 'under_review'], 'editorial approval');
  assertPublishable(article);
  article.set('workflow.editorApprovedBy', actor.id);
  article.set('workflow.editorApprovedAt', new Date());
  article.set('workflow.feedback', '');
  await transition(article, 'editor_approved', 'editor_approved', actor, note);
  await notifyPermission(
    'articles.approve',
    { type: 'article.editor_approved', title: 'Article ready for final approval', message: article.title, link: link(article), article: String(article._id) },
    actor.id,
  );
  await notifyUsers([String(article.createdBy)], { type: 'article.editor_approved', title: 'The editor approved your article', message: article.title, link: link(article), article: String(article._id) }, actor.id);
  return article;
}

/* ----------------------------------------------------------------------------
 * Admin
 * ------------------------------------------------------------------------- */

async function applyAdminApproval(article: ArticleDocument, actor: WorkflowActor, approveAiContent: boolean | undefined, note = '') {
  assertPublishable(article);
  applyAiApproval(article, approveAiContent, actor.id);
  article.set('workflow.adminApprovedBy', actor.id);
  article.set('workflow.adminApprovedAt', new Date());
  article.set('workflow.feedback', '');
  await transition(article, 'admin_approved', 'admin_approved', actor, note);
}

export async function adminApprove(id: string, actor: WorkflowActor, approveAiContent?: boolean, note = '') {
  need(actor, 'articles.approve');
  const article = await loadArticle(id);
  assertFrom(article, ['editor_approved', 'submitted', 'under_review'], 'final approval');
  await applyAdminApproval(article, actor, approveAiContent, note);
  await notifyUsers([String(article.createdBy)], { type: 'article.admin_approved', title: 'Your article received final approval', message: article.title, link: link(article), article: String(article._id) }, actor.id);
  return article;
}

/** Brings an article to admin_approved, approving it on the way if the actor may do so. */
async function ensureApproved(article: ArticleDocument, actor: WorkflowActor, approveAiContent?: boolean) {
  if (article.status === 'admin_approved') {
    // Approved earlier (possibly before an AI flag was cleared): re-check readiness.
    assertPublishable(article);
    applyAiApproval(article, approveAiContent, actor.id);
    return;
  }
  if (PRE_APPROVAL.includes(article.status as ArticleStatus) && hasPermission(actor.permissions, 'articles.approve')) {
    await applyAdminApproval(article, actor, approveAiContent, 'Approved on publication');
    return;
  }
  throw ApiError.conflict('Only an article with final approval can be published or scheduled', 'NOT_APPROVED', { status: article.status });
}

export async function publishNow(id: string, actor: WorkflowActor, approveAiContent?: boolean) {
  need(actor, 'articles.publish');
  const article = await loadArticle(id);
  refuseTestData(article);
  if (article.status === 'published') throw ApiError.conflict('The article is already published', 'ALREADY_PUBLISHED');
  if (article.status === 'scheduled') {
    await cancelActiveJobs(id, 'Published manually');
    article.status = 'admin_approved';
  }
  await ensureApproved(article, actor, approveAiContent);
  await attachImageBeforePublish(article, actor.id);

  // Keep the original publication date when re-publishing a previously unpublished story.
  if (!article.publishedAt) article.publishedAt = new Date();
  else article.contentUpdatedAt = new Date();
  article.scheduledAt = undefined;
  article.set('workflow.publishedBy', actor.id);
  await transition(article, 'published', 'published', actor);
  await markSourceSubmissionPublished(article);
  onArticlePublished(article._id);
  revalidateArticle(article._id, 'published');
  await notifyUsers([String(article.createdBy)], { type: 'article.published', title: 'Your article was published', message: article.title, link: link(article), article: String(article._id) }, actor.id);
  return article;
}

export async function schedule(id: string, runAt: Date, actor: WorkflowActor, approveAiContent?: boolean) {
  need(actor, 'articles.publish');
  if (runAt.getTime() < Date.now() + 60_000) throw ApiError.badRequest('The scheduled time must be at least 1 minute from now');
  if (runAt.getTime() > Date.now() + 366 * 86400_000) throw ApiError.badRequest('The scheduled time must be within one year');

  const article = await loadArticle(id);
  refuseTestData(article);
  if (article.status === 'published') throw ApiError.conflict('A published article cannot be scheduled. Unpublish it first.', 'ALREADY_PUBLISHED');
  if (article.status === 'scheduled') article.status = 'admin_approved'; // rescheduling
  await ensureApproved(article, actor, approveAiContent);

  // Replace any existing schedule (this is also how a schedule is edited).
  await cancelActiveJobs(id, 'Rescheduled');
  try {
    await ScheduledJobModel.create({ article: article._id, runAt, createdBy: actor.id });
  } catch (err: any) {
    if (err?.code === 11000) throw ApiError.conflict('A schedule is already active for this article. Please try again.', 'SCHEDULE_CONFLICT');
    throw err;
  }
  article.scheduledAt = runAt;
  article.set('workflow.publishedBy', actor.id);
  await transition(article, 'scheduled', 'scheduled', actor, '', { runAt });
  return article;
}

/**
 * Admin hands an article to another employee (e.g. a draft made from a reader submission, or a story a
 * reporter can't finish). The assignee becomes the owner: they can edit and submit it, and it appears in
 * their "My Articles". The status does not change, so no review step is skipped.
 */
export async function assign(id: string, assigneeId: string, actor: WorkflowActor, note = '') {
  need(actor, 'articles.approve');
  const article = await loadArticle(id);
  if (['published', 'scheduled', 'archived'].includes(article.status)) {
    throw ApiError.conflict('Published, scheduled or archived articles cannot be reassigned', 'NOT_ASSIGNABLE', { status: article.status });
  }
  const user = await UserModel.findById(assigneeId).select('name role isActive').lean();
  if (!user || !user.isActive) throw ApiError.badRequest('Choose an active employee');
  const role = await resolveRole(user.role);
  if (!hasPermission(role.permissions, 'articles.create')) throw ApiError.badRequest('This user’s role cannot write articles');
  const previous = article.createdBy ? String(article.createdBy) : '';
  if (previous === assigneeId) throw ApiError.conflict('The article is already assigned to this employee', 'ALREADY_ASSIGNED');

  article.createdBy = assigneeId as any;
  article.updatedBy = actor.id as any;
  await article.save();
  await recordHistory(article._id, 'assigned', actor, { from: article.status, to: article.status, note: note || `Assigned to ${user.name}`, meta: { from: previous, to: assigneeId, toName: user.name } });
  await notifyUsers([assigneeId], { type: 'article.assigned', title: 'An article was assigned to you', message: article.title, link: link(article), article: String(article._id) }, actor.id);
  if (previous) await notifyUsers([previous], { type: 'article.reassigned', title: 'Your article was reassigned', message: `${article.title} → ${user.name}`, link: '/news?queue=mine', article: String(article._id) }, actor.id);
  return article;
}

export async function unschedule(id: string, actor: WorkflowActor) {
  need(actor, 'articles.publish');
  const article = await loadArticle(id);
  assertFrom(article, ['scheduled'], 'cancel schedule');
  await cancelActiveJobs(id, 'Cancelled by editor');
  article.scheduledAt = undefined;
  await transition(article, 'admin_approved', 'unscheduled', actor);
  return article;
}

export async function unpublish(id: string, actor: WorkflowActor, note = '') {
  need(actor, 'articles.publish');
  const article = await loadArticle(id);
  if (article.status !== 'published') throw ApiError.conflict('Only published articles can be unpublished', 'NOT_PUBLISHED');
  // Stays approved, so it can go live again with one click.
  await transition(article, 'admin_approved', 'unpublished', actor, note);
  revalidateArticle(article._id, 'unpublished');
  return article;
}

export async function archive(id: string, actor: WorkflowActor) {
  need(actor, 'articles.publish');
  const article = await loadArticle(id);
  if (article.status === 'archived') throw ApiError.conflict('The article is already archived', 'ALREADY_ARCHIVED');
  const wasLive = article.status === 'published';
  await cancelActiveJobs(id, 'Archived');
  article.scheduledAt = undefined;
  await transition(article, 'archived', 'archived', actor);
  if (wasLive) revalidateArticle(article._id, 'archived');
  return article;
}

export async function restore(id: string, actor: WorkflowActor) {
  need(actor, 'articles.publish');
  const article = await loadArticle(id);
  assertFrom(article, ['archived'], 'restore');
  await transition(article, 'draft', 'restored', actor);
  return article;
}

export async function deleteArticle(id: string) {
  const article = await ArticleModel.findById(id);
  if (!article) throw ApiError.notFound('Article not found');
  const wasLive = article.status === 'published';
  const slug = article.slug;
  await cancelActiveJobs(id, 'Article deleted');
  await article.deleteOne();
  if (wasLive) revalidateArticle(id, 'deleted', [slug]);
  await ArticleHistoryModel.deleteMany({ article: id });
}

/**
 * Executes a claimed publish job. Idempotent: the status transition is a conditional
 * update (scheduled → published), so a job that runs twice cannot publish twice.
 */
export async function executePublishJob(job: ScheduledJobDocument): Promise<'published' | 'skipped'> {
  const article = await ArticleModel.findById(job.article).select('+contentText');
  if (!article) return 'skipped';
  if (article.status !== 'scheduled') return 'skipped';
  if (isTestData(article)) {
    logger.warn(`Scheduler: skipped test-data article ${article._id}; seed data is never published`);
    return 'skipped';
  }
  if (article.scheduledAt && Math.abs(article.scheduledAt.getTime() - job.runAt.getTime()) > 1000) {
    // Article was rescheduled; this job is stale.
    return 'skipped';
  }
  if (!article.workflow?.adminApprovedAt) throw new Error('Article has no final approval; refusing to publish');
  if (article.aiGenerated && !article.ai?.approvedAt) {
    throw new Error('AI-generated article has no editorial approval; refusing to publish');
  }
  assertPublishable(article);
  await attachImageBeforePublish(article);

  const now = new Date();
  const result = await ArticleModel.updateOne(
    { _id: article._id, status: 'scheduled' },
    {
      $set: { status: 'published', publishedAt: article.publishedAt || now, ...(article.publishedAt ? { contentUpdatedAt: now } : {}) },
      $unset: { scheduledAt: '' },
    },
  );
  if (result.modifiedCount === 1) {
    logger.info(`Scheduler: published article ${article._id} "${article.title}"`);
    await recordHistory(article._id, 'published', null, { from: 'scheduled', to: 'published', note: 'Published as scheduled' });
    await markSourceSubmissionPublished(article);
    onArticlePublished(article._id);
    revalidateArticle(article._id, 'scheduled publish');
    await notifyUsers([String(article.createdBy)], { type: 'article.published', title: 'Your scheduled article was published', message: article.title, link: link(article), article: String(article._id) });
    return 'published';
  }
  return 'skipped';
}
