import { ArticleModel, AuthorModel, TagModel } from '../models';
import { getActiveCategories } from './category.service';
import { publicFilter } from './article.service';

const MAX_SITEMAP_URLS = 45_000; // stays under the 50k-per-sitemap protocol limit

/** Everything needed for /sitemap.xml. */
export async function getSitemapData() {
  const [articles, categories, tags, authors] = await Promise.all([
    ArticleModel.find(publicFilter())
      .select('slug publishedAt contentUpdatedAt updatedAt featuredImage.url en.status')
      .sort({ publishedAt: -1, _id: -1 })
      .limit(MAX_SITEMAP_URLS)
      .lean(),
    getActiveCategories(),
    TagModel.aggregate([
      { $lookup: { from: 'articles', let: { tagId: '$_id' }, pipeline: [{ $match: { $expr: { $in: ['$$tagId', '$tags'] }, status: 'published' } }, { $limit: 1 }], as: 'used' } },
      { $match: { 'used.0': { $exists: true } } },
      { $project: { slug: 1, updatedAt: 1 } },
      { $limit: 5000 },
    ]),
    AuthorModel.find({ isActive: true }).select('slug updatedAt').lean(),
  ]);
  return {
    articles: articles.map((a) => ({
      slug: a.slug,
      lastModified: a.contentUpdatedAt || a.publishedAt || a.updatedAt,
      image: a.featuredImage?.url,
      // Reviewed English version exists: the sitemap lists both URLs with hreflang alternates.
      hasEnglish: (a as any).en?.status === 'reviewed',
    })),
    categories: categories.map((c) => ({ slug: c.slug })),
    tags: tags.map((t) => ({ slug: t.slug, lastModified: t.updatedAt })),
    authors: authors.map((a) => ({ slug: a.slug, lastModified: a.updatedAt })),
  };
}

/** Google News sitemap: articles published in the last 48 hours (max 1000). */
export async function getNewsSitemapData() {
  const since = new Date(Date.now() - 48 * 3600_000);
  const articles = await ArticleModel.find(publicFilter({ publishedAt: { $gte: since, $lte: new Date() } }))
    .select('slug title publishedAt en.title en.status')
    .sort({ publishedAt: -1, _id: -1 })
    .limit(1000)
    .populate({ path: 'tags', select: 'name' })
    .lean();
  return articles.map((a) => ({
    slug: a.slug,
    title: a.title,
    titleEnglish: (a as any).en?.status === 'reviewed' ? (a as any).en.title : undefined,
    publishedAt: a.publishedAt,
    keywords: ((a.tags as unknown as { name: string }[]) || []).map((t) => t.name).slice(0, 10),
  }));
}

/** Data for the RSS feed. */
export async function getFeedData(limit = 50) {
  return ArticleModel.find(publicFilter())
    .select('slug title excerpt publishedAt contentUpdatedAt featuredImage category author')
    .sort({ publishedAt: -1, _id: -1 })
    .limit(limit)
    .populate({ path: 'category', select: 'name slug' })
    .populate({ path: 'author', select: 'name' })
    .lean();
}
