/**
 * One-off data repair: give every PUBLISHED article without a publishedAt the moment it was first
 * published, so it sorts correctly (newest first) and shows a correct "x minutes ago".
 *
 *   npm run backfill:published-at            # dry run: lists what would change, writes nothing
 *   npm run backfill:published-at -- --apply # writes publishedAt only (no other field is touched)
 *
 * Source of the date, in order: the first "published" / "auto_published" entry in the article's
 * history, otherwise updatedAt. Every change is logged with the article id and the chosen date.
 * Uses the database from the normal environment (.env / MONGODB_URI).
 */
import { connectDatabase, disconnectDatabase } from '../config/db';
import { ArticleHistoryModel } from '../models/ArticleHistory';
import { ArticleModel } from '../models/Article';

const PUBLISH_ACTIONS = ['published', 'auto_published'];

async function main() {
  const apply = process.argv.includes('--apply');
  await connectDatabase();
  const missing = await ArticleModel.find({ status: 'published', $or: [{ publishedAt: null }, { publishedAt: { $exists: false } }] })
    .select('_id slug updatedAt')
    .lean();
  console.log(`Published articles without publishedAt: ${missing.length}${apply ? '' : ' (dry run, nothing written)'}`);

  let changed = 0;
  for (const a of missing) {
    const filter: Record<string, unknown> = { article: a._id, action: { $in: PUBLISH_ACTIONS } };
    const first = await ArticleHistoryModel.findOne(filter)
      .sort({ createdAt: 1, _id: 1 })
      .select('createdAt')
      .lean();
    const when = (first?.createdAt as Date | undefined) || (a.updatedAt as Date | undefined);
    const from = first ? 'history' : 'updatedAt';
    if (!when) {
      console.log(`  skip ${a._id} (${a.slug}): no history entry and no updatedAt`);
      continue;
    }
    console.log(`  ${apply ? 'set' : 'would set'} ${a._id} (${a.slug}) publishedAt=${when.toISOString()} [from ${from}]`);
    if (apply) {
      // Conditional and field-limited: only fills a still-missing publishedAt; timestamps are not bumped.
      const r = await ArticleModel.updateOne(
        { _id: a._id, status: 'published', $or: [{ publishedAt: null }, { publishedAt: { $exists: false } }] },
        { $set: { publishedAt: when } },
        { timestamps: false },
      );
      changed += r.modifiedCount;
    }
  }
  if (apply) console.log(`Updated: ${changed}`);
  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await disconnectDatabase().catch(() => undefined);
  process.exit(1);
});
