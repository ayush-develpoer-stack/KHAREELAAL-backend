import { Router, type Request, type Response } from 'express';
import { env } from '../config/env';
import { requireAuth, requirePermission } from '../middleware/auth';
import { analyticsLimiter } from '../middleware/rateLimit';
import { idParams, validate } from '../middleware/validate';
import { ModerationReportModel } from '../models';
import { trackArticleView, trackPageview } from '../services/analytics.service';
import { listAudit } from '../services/audit.service';
import { getDashboard } from '../services/dashboard.service';
import { listNotifications, markRead } from '../services/notification.service';
import * as reports from '../services/report.service';
import { actorOf } from '../controllers/article.controller';
import { recordAudit } from '../services/audit.service';
import { buildPaginationMeta, parsePagination, sendSuccess } from '../utils/response';
import { articleStatsQuery, exportQuery, markReadSchema, rangeQuery, trackSchema } from '../validators/insights.validator';

const ownHosts = [...env.frontendOrigins, ...env.adminOrigins].map((o) => {
  try {
    return new URL(o).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
});

const range = (req: Request) => reports.resolveRange(req.validatedQuery.range, req.validatedQuery.from, req.validatedQuery.to);

/* ---------- /api/analytics ---------- */
export const analyticsRouter = Router();
/** Public beacon from the website. Answers 204 whether or not the hit was counted. */
analyticsRouter.post('/track', analyticsLimiter, validate({ body: trackSchema }), async (req: Request, res: Response) => {
  if (req.body.articleId) await trackArticleView(req, req.body, ownHosts);
  else await trackPageview(req, req.body, ownHosts);
  res.status(204).end();
});
analyticsRouter.get('/overview', requireAuth, requirePermission('analytics.view'), validate({ query: rangeQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await reports.overview(range(req)));
});
analyticsRouter.get('/articles/stats', requireAuth, validate({ query: articleStatsQuery }), async (req: Request, res: Response) => {
  // Per-article numbers are not personal data; any dashboard user may see stats of articles they can list.
  sendSuccess(res, await reports.articleStats(String(req.validatedQuery.ids).split(',').slice(0, 100)));
});

/* ---------- /api/reports ---------- */
export const reportRouter = Router();
reportRouter.use(requireAuth, requirePermission('reports.view'));
reportRouter.get('/summary', validate({ query: rangeQuery }), async (req: Request, res: Response) => {
  const r = range(req);
  const limit = req.validatedQuery.limit || 10;
  const [ov, top, least, categories, employees, weekly, monthly] = await Promise.all([
    reports.overview(r),
    reports.topArticles(r, limit),
    reports.leastViewedArticles(r, limit),
    reports.topCategories(r, limit),
    reports.employeePerformance(r),
    reports.periodSeries(r, 'week'),
    reports.periodSeries(r, 'month'),
  ]);
  sendSuccess(res, { ...ov, topArticles: top, leastViewed: least, topCategories: categories, employees, weekly, monthly });
});
reportRouter.get('/export', requirePermission('reports.export'), validate({ query: exportQuery }), async (req: Request, res: Response) => {
  const { filename, csv } = await reports.exportCsv(req.validatedQuery.type, range(req));
  await recordAudit(req, 'report.export', 'Report', req.validatedQuery.type, { from: req.validatedQuery.from, to: req.validatedQuery.to });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
});
reportRouter.get('/audit', requirePermission('system.manage'), async (req: Request, res: Response) => {
  const { page, limit } = parsePagination(req.query as Record<string, unknown>, { limit: 50, max: 100 });
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : undefined);
  const date = (v: unknown) => {
    const d = typeof v === 'string' && v ? new Date(v) : undefined;
    return d && !Number.isNaN(d.getTime()) ? d : undefined;
  };
  const to = date(req.query.to);
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to))) to.setUTCHours(23, 59, 59, 999);
  const { items, total } = await listAudit(page, limit, {
    action: text(req.query.action),
    entity: text(req.query.entity),
    actor: text(req.query.actor),
    from: date(req.query.from),
    to,
  });
  sendSuccess(res, items, 200, { total, page, pagination: buildPaginationMeta(page, limit, total) });
});

/* ---------- /api/dashboard ---------- */
export const dashboardRouter = Router();
dashboardRouter.get('/', requireAuth, async (req: Request, res: Response) => sendSuccess(res, await getDashboard(actorOf(req))));

/* ---------- /api/notifications ---------- */
export const notificationRouter = Router();
notificationRouter.use(requireAuth);
notificationRouter.get('/', async (req: Request, res: Response) => {
  const result = await listNotifications(req.user!.id, { unreadOnly: req.query.unread === 'true', limit: Number(req.query.limit) || 30, page: Number(req.query.page) || 1 });
  sendSuccess(res, result, 200, { pagination: buildPaginationMeta(result.page, result.limit, result.total) });
});
notificationRouter.post('/read', validate({ body: markReadSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, { updated: await markRead(req.user!.id, req.body.ids) });
});

/* ---------- /api/moderation ---------- */
export const moderationRouter = Router();
moderationRouter.get('/submission/:id', requireAuth, requirePermission('submissions.view'), validate({ params: idParams }), async (req: Request, res: Response) => {
  sendSuccess(res, await ModerationReportModel.find({ submission: String(req.params.id) }).sort({ createdAt: -1 }).lean());
});
