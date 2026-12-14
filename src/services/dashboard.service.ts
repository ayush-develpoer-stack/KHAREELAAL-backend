import { Types } from 'mongoose';
import { ArticleHistoryModel, ArticleModel, NewsletterSubscriberModel, PublicSubmissionModel, UserModel } from '../models';
import { canViewAll } from './article.service';
import type { WorkflowActor } from './publish.service';
import { hasPermission } from './rbac.service';
import { dailySeries, resolveRange } from './report.service';

/**
 * One request for the dashboard home. What is counted follows the user's permissions:
 * reporters see their own articles, reviewers see the review queue, admins see everything.
 */
export async function getDashboard(actor: WorkflowActor) {
  const all = canViewAll(actor);
  const scope: Record<string, unknown> = all ? {} : { createdBy: new Types.ObjectId(actor.id) };
  const can = (p: Parameters<typeof hasPermission>[1]) => hasPermission(actor.permissions, p);

  const [byStatus, viewsAgg, submissionsPending, subscribers, recentHistory, needsMyFix, employees, recentArticles, mostViewed, latestSubmissions] = await Promise.all([
    ArticleModel.aggregate<{ _id: string; count: number }>([{ $match: scope }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    ArticleModel.aggregate<{ views: number }>([{ $match: scope }, { $group: { _id: null, views: { $sum: '$views' } } }]),
    can('submissions.view') ? PublicSubmissionModel.countDocuments({ status: { $in: ['under_review', 'ai_pending', 'submitted'] } }) : Promise.resolve(null),
    can('newsletter.manage') ? NewsletterSubscriberModel.countDocuments({ status: 'active' }) : Promise.resolve(null),
    ArticleHistoryModel.find(all ? {} : { article: { $in: await ArticleModel.find(scope).distinct('_id') } })
      .sort({ createdAt: -1 })
      .limit(10)
      .populate('article', 'title')
      .lean(),
    ArticleModel.find({ createdBy: new Types.ObjectId(actor.id), status: { $in: ['changes_requested', 'rejected'] } })
      .select('title status workflow.feedback updatedAt')
      .sort({ updatedAt: -1 })
      .limit(5)
      .lean(),
    can('users.view') ? UserModel.countDocuments({ isActive: true }) : Promise.resolve(null),
    ArticleModel.find(scope).select('title status updatedAt isTestData').sort({ updatedAt: -1 }).limit(6).lean(),
    ArticleModel.find({ ...scope, views: { $gt: 0 } }).select('title slug status views uniqueViews isTestData').sort({ views: -1 }).limit(5).lean(),
    can('submissions.view')
      ? PublicSubmissionModel.find().select('trackingCode headline status riskLevel createdAt isTestData').sort({ createdAt: -1 }).limit(5).lean()
      : Promise.resolve(null),
  ]);

  const counts = Object.fromEntries(byStatus.map((s) => [s._id, s.count])) as Record<string, number>;
  const total = byStatus.reduce((n, s) => n + s.count, 0);
  const reviewQueue = (counts.submitted || 0) + (counts.under_review || 0);
  const approvalQueue = counts.editor_approved || 0;

  const tasks: { key: string; label: string; count: number; link: string }[] = [];
  if (can('articles.review') && reviewQueue) tasks.push({ key: 'review', label: 'Articles awaiting review', count: reviewQueue, link: '/pending?queue=review' });
  if (can('articles.approve') && approvalQueue) tasks.push({ key: 'approval', label: 'Awaiting final approval', count: approvalQueue, link: '/pending?queue=approval' });
  if (can('articles.publish') && counts.admin_approved) tasks.push({ key: 'publish', label: 'Approved, awaiting publication', count: counts.admin_approved, link: '/news?status=admin_approved' });
  if (submissionsPending) tasks.push({ key: 'submissions', label: 'Reader submissions in review', count: submissionsPending, link: '/submissions' });
  if (needsMyFix.length) tasks.push({ key: 'fix', label: 'Changes requested on your articles', count: needsMyFix.length, link: '/news?queue=mine' });

  return {
    scope: all ? 'all' : 'mine',
    totals: {
      total,
      published: counts.published || 0,
      draft: counts.draft || 0,
      pendingApproval: reviewQueue + approvalQueue,
      scheduled: counts.scheduled || 0,
      changesRequested: counts.changes_requested || 0,
      rejected: counts.rejected || 0,
      totalViews: viewsAgg[0]?.views || 0,
      publicSubmissions: submissionsPending,
      newsletterSubscribers: subscribers,
      totalEmployees: employees,
    },
    recentArticles,
    mostViewed,
    latestSubmissions,
    byStatus: counts,
    tasks,
    needsMyFix,
    recentActivity: recentHistory,
    viewsTrend: can('analytics.view') ? await dailySeries(resolveRange('last7')) : null,
  };
}
