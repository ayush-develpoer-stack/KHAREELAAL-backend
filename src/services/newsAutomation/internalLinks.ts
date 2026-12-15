import { Types } from 'mongoose';
import { ArticleModel } from '../../models';
import { logger } from '../../utils/logger';
import { publicFilter } from '../article.service';

/**
 * Internal-link suggestions for a draft: existing, published KHAREELAAL articles found by the
 * article text index (focus keyword + tags + headline), falling back to recent stories in the
 * same category. Only real articles are suggested; the editor decides whether to link them.
 */
export async function suggestInternalLinks(opts: { excludeId?: string; categoryId: string; focusKeyword: string; tags: string[]; headline: string }, limit = 5) {
  const out: { article: Types.ObjectId; title: string; slug: string }[] = [];
  const exclude = opts.excludeId && Types.ObjectId.isValid(opts.excludeId) ? [new Types.ObjectId(opts.excludeId)] : [];
  const terms = [opts.focusKeyword, ...opts.tags].map((t) => t.replace(/["\\]/g, ' ').trim()).filter(Boolean).slice(0, 8).join(' ');
  try {
    if (terms) {
      const found = await ArticleModel.find(publicFilter({ _id: { $nin: exclude }, $text: { $search: terms } }), { score: { $meta: 'textScore' } })
        .sort({ score: { $meta: 'textScore' } })
        .limit(limit)
        .select('title slug')
        .lean();
      for (const a of found) out.push({ article: a._id as Types.ObjectId, title: a.title, slug: a.slug });
    }
    if (out.length < limit && Types.ObjectId.isValid(opts.categoryId)) {
      const recent = await ArticleModel.find(publicFilter({ _id: { $nin: [...exclude, ...out.map((o) => o.article)] }, category: new Types.ObjectId(opts.categoryId) }))
        .sort({ publishedAt: -1 })
        .limit(limit - out.length)
        .select('title slug')
        .lean();
      for (const a of recent) out.push({ article: a._id as Types.ObjectId, title: a.title, slug: a.slug });
    }
  } catch (err) {
    logger.warn(`News automation: internal link suggestions failed: ${(err as Error).message}`);
  }
  return out;
}
