import { Schema, model, type InferSchemaType } from 'mongoose';
import { stripVersion, TEST_DATA_FIELD, DEMO_DATA_FIELD } from './shared';

export const HISTORY_ACTIONS = [
  'created',
  'edited',
  'submitted',
  'review_started',
  'changes_requested',
  'editor_approved',
  'admin_approved',
  'rejected',
  'published',
  'scheduled',
  'unscheduled',
  'unpublished',
  'archived',
  'restored',
  'translation_updated',
  'translation_reviewed',
  'ai_generated',
  'assigned',
  'auto_publish_checked',
  'auto_published',
] as const;
export type HistoryAction = (typeof HISTORY_ACTIONS)[number];

/** Append-only trail of every editorial action on an article. */
const articleHistorySchema = new Schema(
  {
    article: { type: Schema.Types.ObjectId, ref: 'Article', required: true },
    action: { type: String, enum: HISTORY_ACTIONS, required: true },
    fromStatus: { type: String, default: '' },
    toStatus: { type: String, default: '' },
    actor: { type: Schema.Types.ObjectId, ref: 'User' },
    actorName: { type: String, default: '' },
    note: { type: String, trim: true, maxlength: 2000, default: '' },
    meta: { type: Schema.Types.Mixed, default: undefined },
  },
  { timestamps: { createdAt: true, updatedAt: false }, toJSON: { transform: stripVersion } },
);

articleHistorySchema.index({ article: 1, createdAt: -1 });

export type ArticleHistory = InferSchemaType<typeof articleHistorySchema>;
articleHistorySchema.add({ isTestData: TEST_DATA_FIELD, isDemoData: DEMO_DATA_FIELD });
export const ArticleHistoryModel = model('ArticleHistory', articleHistorySchema);
