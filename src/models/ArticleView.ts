import { Schema, model, type InferSchemaType } from 'mongoose';
import { TEST_DATA_FIELD, DEMO_DATA_FIELD } from './shared';

/**
 * One counted view of a published article. No personal data: the visitor is a salted
 * one-way hash, the referrer is reduced to its host. Raw rows expire after ~13 months;
 * all-time totals live on the Article document (views / uniqueViews).
 */
const articleViewSchema = new Schema(
  {
    article: { type: Schema.Types.ObjectId, ref: 'Article', required: true },
    visitorHash: { type: String, required: true },
    /** IST calendar day, YYYY-MM-DD (fast daily grouping). */
    day: { type: String, required: true },
    at: { type: Date, required: true, default: Date.now },
    /** First view of this article by this visitor. */
    unique: { type: Boolean, default: false },
    /** First time this visitor was ever seen on the site. */
    newVisitor: { type: Boolean, default: false },
    referrerHost: { type: String, default: '' },
    device: { type: String, enum: ['mobile', 'tablet', 'desktop', 'unknown'], default: 'unknown' },
    lang: { type: String, enum: ['hi', 'en'], default: 'hi' },
  },
  { versionKey: false },
);

articleViewSchema.index({ at: -1 });
articleViewSchema.index({ article: 1, at: -1 });
articleViewSchema.index({ visitorHash: 1, article: 1, at: -1 });
articleViewSchema.index({ at: 1 }, { expireAfterSeconds: 400 * 86400, name: 'article_view_ttl' });

export type ArticleView = InferSchemaType<typeof articleViewSchema>;
articleViewSchema.add({ isTestData: TEST_DATA_FIELD, isDemoData: DEMO_DATA_FIELD });
export const ArticleViewModel = model('ArticleView', articleViewSchema);
