import { Schema, model, type InferSchemaType } from 'mongoose';
import { TEST_DATA_FIELD, DEMO_DATA_FIELD } from './shared';

/** Site-wide page views (every public page, article pages included). Same privacy rules as ArticleView. */
const analyticsEventSchema = new Schema(
  {
    type: { type: String, enum: ['pageview'], default: 'pageview' },
    path: { type: String, required: true, maxlength: 300 },
    visitorHash: { type: String, required: true },
    day: { type: String, required: true },
    at: { type: Date, required: true, default: Date.now },
    newVisitor: { type: Boolean, default: false },
    referrerHost: { type: String, default: '' },
    device: { type: String, enum: ['mobile', 'tablet', 'desktop', 'unknown'], default: 'unknown' },
    lang: { type: String, enum: ['hi', 'en'], default: 'hi' },
  },
  { versionKey: false },
);

analyticsEventSchema.index({ at: -1 });
analyticsEventSchema.index({ visitorHash: 1, at: 1 });
analyticsEventSchema.index({ path: 1, at: -1 });
analyticsEventSchema.index({ at: 1 }, { expireAfterSeconds: 400 * 86400, name: 'analytics_event_ttl' });

export type AnalyticsEvent = InferSchemaType<typeof analyticsEventSchema>;
analyticsEventSchema.add({ isTestData: TEST_DATA_FIELD, isDemoData: DEMO_DATA_FIELD });
export const AnalyticsEventModel = model('AnalyticsEvent', analyticsEventSchema);
