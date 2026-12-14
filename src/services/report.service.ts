import { Types, type PipelineStage } from 'mongoose';
import { AnalyticsEventModel, ArticleModel, ArticleViewModel, UserModel } from '../models';
import { ApiError } from '../utils/ApiError';
import { istDay } from './analytics.service';

/* ----------------------------------------------------------------------------
 * Date ranges (all in IST)
 * ------------------------------------------------------------------------- */

export const RANGE_PRESETS = ['today', 'yesterday', 'last7', 'this_week', 'this_month', 'last_month', 'last30', 'custom'] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];

export interface DateRange {
  preset: RangePreset;
  from: string; // YYYY-MM-DD (IST, inclusive)
  to: string; // YYYY-MM-DD (IST, inclusive)
  start: Date;
  end: Date; // exclusive
}

const TZ = 'Asia/Kolkata';
const dayStart = (day: string) => new Date(`${day}T00:00:00.000+05:30`);
/** Calendar arithmetic on YYYY-MM-DD strings (UTC noon avoids any DST/offset edge). */
const addDays = (day: string, n: number) => new Date(new Date(`${day}T12:00:00Z`).getTime() + n * 86400_000).toISOString().slice(0, 10);

export function resolveRange(preset: RangePreset = 'last7', from?: string, to?: string): DateRange {
  const today = istDay();
  let f: string;
  let t: string;
  switch (preset) {
    case 'today':
      f = t = today;
      break;
    case 'yesterday':
      f = t = addDays(today, -1);
      break;
    case 'this_week': {
      // Week starts on Monday. Noon UTC of the IST date gives its weekday without timezone drift.
      const weekday = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7;
      f = addDays(today, -weekday);
      t = today;
      break;
    }
    case 'this_month':
      f = `${today.slice(0, 7)}-01`;
      t = today;
      break;
    case 'last_month': {
      const firstThis = `${today.slice(0, 7)}-01`;
      t = addDays(firstThis, -1);
      f = `${t.slice(0, 7)}-01`;
      break;
    }
    case 'last30':
      f = addDays(today, -29);
      t = today;
      break;
    case 'custom': {
      if (!from || !to) throw ApiError.badRequest('Enter a start and end date for a custom range');
      if (from > to) throw ApiError.badRequest('The start date must be before the end date');
      const span = (dayStart(to).getTime() - dayStart(from).getTime()) / 86400_000;
      if (span > 400) throw ApiError.badRequest('The range can be at most 400 days');
      f = from;
      t = to;
      break;
    }
    case 'last7':
    default:
      f = addDays(today, -6);
      t = today;
  }
  return { preset, from: f, to: t, start: dayStart(f), end: dayStart(addDays(t, 1)) };
}

function eachDay(range: DateRange): string[] {
  const days: string[] = [];
  for (let d = range.from; d <= range.to && days.length < 401; d = addDays(d, 1)) days.push(d);
  return days;
}

const inRange = (range: DateRange) => ({ at: { $gte: range.start, $lt: range.end } });

/* ----------------------------------------------------------------------------
 * Overview + trends
 * ------------------------------------------------------------------------- */

export async function overview(range: DateRange) {
  const [pageViews, articleViews, visitors, daily] = await Promise.all([
    AnalyticsEventModel.countDocuments(inRange(range)),
    ArticleViewModel.countDocuments(inRange(range)),
    AnalyticsEventModel.aggregate<{ unique: number; newVisitors: number }>([
      { $match: inRange(range) },
      { $group: { _id: '$visitorHash', isNew: { $max: { $cond: ['$newVisitor', 1, 0] } } } },
      { $group: { _id: null, unique: { $sum: 1 }, newVisitors: { $sum: '$isNew' } } },
    ]),
    dailySeries(range),
  ]);
  const v = visitors[0] || { unique: 0, newVisitors: 0 };
  return {
    range: { preset: range.preset, from: range.from, to: range.to },
    totals: {
      pageViews,
      articleViews,
      uniqueVisitors: v.unique,
      newVisitors: v.newVisitors,
      returningVisitors: Math.max(0, v.unique - v.newVisitors),
    },
    daily,
  };
}

export async function dailySeries(range: DateRange) {
  const [pages, articles] = await Promise.all([
    AnalyticsEventModel.aggregate<{ _id: string; pageViews: number; visitors: number }>([
      { $match: inRange(range) },
      { $group: { _id: '$day', pageViews: { $sum: 1 }, v: { $addToSet: '$visitorHash' } } },
      { $project: { pageViews: 1, visitors: { $size: '$v' } } },
    ]),
    ArticleViewModel.aggregate<{ _id: string; articleViews: number }>([{ $match: inRange(range) }, { $group: { _id: '$day', articleViews: { $sum: 1 } } }]),
  ]);
  const p = new Map(pages.map((x) => [x._id, x]));
  const a = new Map(articles.map((x) => [x._id, x.articleViews]));
  return eachDay(range).map((day) => ({ day, pageViews: p.get(day)?.pageViews || 0, visitors: p.get(day)?.visitors || 0, articleViews: a.get(day) || 0 }));
}

/** Weekly (ISO week, IST) or monthly totals. */
export async function periodSeries(range: DateRange, period: 'week' | 'month') {
  const format = period === 'week' ? '%G-W%V' : '%Y-%m';
  const rows = await ArticleViewModel.aggregate<{ _id: string; articleViews: number; visitors: number }>([
    { $match: inRange(range) },
    { $group: { _id: { $dateToString: { format, date: '$at', timezone: TZ } }, articleViews: { $sum: 1 }, v: { $addToSet: '$visitorHash' } } },
    { $project: { articleViews: 1, visitors: { $size: '$v' } } },
    { $sort: { _id: 1 } },
  ]);
  return rows.map((r) => ({ period: r._id, articleViews: r.articleViews, visitors: r.visitors }));
}

/* ----------------------------------------------------------------------------
 * Articles, categories, employees
 * ------------------------------------------------------------------------- */

const ARTICLE_LOOKUP: PipelineStage[] = [
  {
    $lookup: {
      from: 'articles',
      localField: '_id',
      foreignField: '_id',
      as: 'article',
      pipeline: [{ $project: { title: 1, slug: 1, category: 1, createdBy: 1, publishedAt: 1, status: 1, views: 1, uniqueViews: 1 } }],
    },
  },
  { $unwind: '$article' },
  { $lookup: { from: 'categories', localField: 'article.category', foreignField: '_id', as: 'category', pipeline: [{ $project: { name: 1 } }] } },
  { $lookup: { from: 'users', localField: 'article.createdBy', foreignField: '_id', as: 'author', pipeline: [{ $project: { name: 1 } }] } },
  {
    $project: {
      _id: 1,
      views: 1,
      uniqueVisitors: 1,
      title: '$article.title',
      slug: '$article.slug',
      status: '$article.status',
      publishedAt: '$article.publishedAt',
      totalViews: '$article.views',
      category: { $ifNull: [{ $first: '$category.name' }, ''] },
      createdBy: { $ifNull: [{ $first: '$author.name' }, ''] },
    },
  },
];

export async function topArticles(range: DateRange, limit = 10) {
  return ArticleViewModel.aggregate([
    { $match: inRange(range) },
    { $group: { _id: '$article', views: { $sum: 1 }, v: { $addToSet: '$visitorHash' } } },
    { $project: { views: 1, uniqueVisitors: { $size: '$v' } } },
    { $sort: { views: -1 } },
    { $limit: limit },
    ...ARTICLE_LOOKUP,
    { $sort: { views: -1 } },
  ]);
}

/** Published articles (live during the range, published within the last 90 days of it) with the fewest views, zero included. */
export async function leastViewedArticles(range: DateRange, limit = 10) {
  const since = new Date(range.end.getTime() - 90 * 86400_000);
  return ArticleModel.aggregate([
    { $match: { status: 'published', publishedAt: { $lt: range.end, $gte: since } } },
    {
      $lookup: {
        from: 'articleviews',
        let: { id: '$_id' },
        pipeline: [{ $match: { $expr: { $eq: ['$article', '$$id'] }, at: { $gte: range.start, $lt: range.end } } }, { $count: 'n' }],
        as: 'rv',
      },
    },
    { $project: { title: 1, slug: 1, publishedAt: 1, totalViews: '$views', category: 1, views: { $ifNull: [{ $first: '$rv.n' }, 0] } } },
    { $sort: { views: 1, publishedAt: 1 } },
    { $limit: limit },
    { $lookup: { from: 'categories', localField: 'category', foreignField: '_id', as: 'c', pipeline: [{ $project: { name: 1 } }] } },
    { $project: { title: 1, slug: 1, publishedAt: 1, totalViews: 1, views: 1, category: { $ifNull: [{ $first: '$c.name' }, ''] } } },
  ]);
}

export async function topCategories(range: DateRange, limit = 10) {
  return ArticleViewModel.aggregate([
    { $match: inRange(range) },
    { $lookup: { from: 'articles', localField: 'article', foreignField: '_id', as: 'a', pipeline: [{ $project: { category: 1 } }] } },
    { $group: { _id: { $first: '$a.category' }, views: { $sum: 1 }, articles: { $addToSet: '$article' } } },
    { $lookup: { from: 'categories', localField: '_id', foreignField: '_id', as: 'c', pipeline: [{ $project: { name: 1, slug: 1 } }] } },
    { $project: { views: 1, articles: { $size: '$articles' }, name: { $ifNull: [{ $first: '$c.name' }, 'Other'] }, slug: { $first: '$c.slug' } } },
    { $sort: { views: -1 } },
    { $limit: limit },
  ]);
}

/** Per staff member: articles they created that were published in the range, and views those articles got in the range. */
export async function employeePerformance(range: DateRange) {
  const [published, views] = await Promise.all([
    ArticleModel.aggregate<{ _id: Types.ObjectId; published: number }>([
      { $match: { status: 'published', publishedAt: { $gte: range.start, $lt: range.end }, createdBy: { $exists: true } } },
      { $group: { _id: '$createdBy', published: { $sum: 1 } } },
    ]),
    ArticleViewModel.aggregate<{ _id: Types.ObjectId; views: number; articles: number }>([
      { $match: inRange(range) },
      { $lookup: { from: 'articles', localField: 'article', foreignField: '_id', as: 'a', pipeline: [{ $project: { createdBy: 1 } }] } },
      { $group: { _id: { $first: '$a.createdBy' }, views: { $sum: 1 }, arts: { $addToSet: '$article' } } },
      { $project: { views: 1, articles: { $size: '$arts' } } },
    ]),
  ]);
  const ids = [...new Set([...published, ...views].map((r) => String(r._id)).filter((id) => id && id !== 'null'))];
  const users = await UserModel.find({ _id: { $in: ids } }).select('name role').lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));
  const pub = new Map(published.map((p) => [String(p._id), p.published]));
  const vw = new Map(views.map((v) => [String(v._id), v]));
  return ids
    .map((id) => {
      const views = vw.get(id)?.views || 0;
      const articlesViewed = vw.get(id)?.articles || 0;
      return { userId: id, name: byId.get(id)?.name || '—', role: byId.get(id)?.role || '', published: pub.get(id) || 0, views, articlesViewed, avgViewsPerArticle: articlesViewed ? Math.round(views / articlesViewed) : 0 };
    })
    .sort((a, b) => b.views - a.views || b.published - a.published);
}

/* ----------------------------------------------------------------------------
 * Per-article stats (shown next to every article in the dashboard)
 * ------------------------------------------------------------------------- */

export async function articleStats(articleIds: string[]) {
  const ids = articleIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
  if (!ids.length) return {};
  const today = resolveRange('today');
  const week = resolveRange('last7');
  const month = resolveRange('this_month');
  const [articles, windows] = await Promise.all([
    ArticleModel.find({ _id: { $in: ids } }).select('views uniqueViews lastViewedAt publishedAt').lean(),
    ArticleViewModel.aggregate<{ _id: Types.ObjectId; today: number; week: number; month: number }>([
      { $match: { article: { $in: ids }, at: { $gte: new Date(Math.min(week.start.getTime(), month.start.getTime())) } } },
      {
        $group: {
          _id: '$article',
          today: { $sum: { $cond: [{ $gte: ['$at', today.start] }, 1, 0] } },
          week: { $sum: { $cond: [{ $gte: ['$at', week.start] }, 1, 0] } },
          month: { $sum: { $cond: [{ $gte: ['$at', month.start] }, 1, 0] } },
        },
      },
    ]),
  ]);
  const w = new Map(windows.map((x) => [String(x._id), x]));
  return Object.fromEntries(
    articles.map((a) => {
      const x = w.get(String(a._id));
      return [
        String(a._id),
        {
          totalViews: a.views || 0,
          uniqueVisitors: a.uniqueViews || 0,
          viewsToday: x?.today || 0,
          viewsThisWeek: x?.week || 0,
          viewsThisMonth: x?.month || 0,
          lastViewedAt: a.lastViewedAt || null,
          publishedAt: a.publishedAt || null,
        },
      ];
    }),
  );
}

/* ----------------------------------------------------------------------------
 * CSV export
 * ------------------------------------------------------------------------- */

export const EXPORT_TYPES = ['daily', 'articles', 'least_viewed', 'categories', 'employees', 'weekly', 'monthly'] as const;
export type ExportType = (typeof EXPORT_TYPES)[number];

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let s = value instanceof Date ? value.toISOString() : String(value);
  // Neutralise spreadsheet formula injection.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(headers: string[], rows: unknown[][]): string {
  // BOM so Excel opens Hindi text as UTF-8.
  return `﻿${[headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

export async function exportCsv(type: ExportType, range: DateRange): Promise<{ filename: string; csv: string }> {
  const suffix = `${range.from}_to_${range.to}`;
  switch (type) {
    case 'daily': {
      const rows = await dailySeries(range);
      return { filename: `daily-${suffix}.csv`, csv: toCsv(['Date', 'Page views', 'Article views', 'Visitors'], rows.map((r) => [r.day, r.pageViews, r.articleViews, r.visitors])) };
    }
    case 'weekly':
    case 'monthly': {
      const rows = await periodSeries(range, type === 'weekly' ? 'week' : 'month');
      return { filename: `${type}-${suffix}.csv`, csv: toCsv(['Period', 'Article views', 'Visitors'], rows.map((r) => [r.period, r.articleViews, r.visitors])) };
    }
    case 'articles': {
      const rows = await topArticles(range, 500);
      return {
        filename: `articles-${suffix}.csv`,
        csv: toCsv(['Title', 'Slug', 'Category', 'Created by', 'Published at', 'Views (period)', 'Unique visitors (period)', 'Total views'], rows.map((r: any) => [r.title, r.slug, r.category, r.createdBy, r.publishedAt, r.views, r.uniqueVisitors, r.totalViews])),
      };
    }
    case 'least_viewed': {
      const rows = await leastViewedArticles(range, 500);
      return { filename: `least-viewed-${suffix}.csv`, csv: toCsv(['Title', 'Slug', 'Category', 'Published at', 'Views (period)', 'Total views'], rows.map((r: any) => [r.title, r.slug, r.category, r.publishedAt, r.views, r.totalViews])) };
    }
    case 'categories': {
      const rows = await topCategories(range, 200);
      return { filename: `categories-${suffix}.csv`, csv: toCsv(['Category', 'Views', 'Articles viewed'], rows.map((r: any) => [r.name, r.views, r.articles])) };
    }
    case 'employees': {
      const rows = await employeePerformance(range);
      return {
        filename: `employees-${suffix}.csv`,
        csv: toCsv(['Name', 'Role', 'Published (period)', 'Views (period)', 'Articles viewed', 'Avg views per article'], rows.map((r) => [r.name, r.role, r.published, r.views, r.articlesViewed, r.avgViewsPerArticle])),
      };
    }
  }
}
