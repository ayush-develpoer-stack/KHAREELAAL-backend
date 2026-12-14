import { Schema, model, type InferSchemaType, type HydratedDocument } from 'mongoose';
import { stripVersion, TEST_DATA_FIELD, DEMO_DATA_FIELD } from './shared';

export const JOB_STATUSES = ['pending', 'processing', 'completed', 'failed', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/**
 * Persistent job queue for scheduled publishing. Jobs live in MongoDB, so they survive
 * restarts; workers claim them atomically, so an article is never published twice.
 */
const scheduledJobSchema = new Schema(
  {
    type: { type: String, enum: ['publish_article'], default: 'publish_article' },
    article: { type: Schema.Types.ObjectId, ref: 'Article', required: true, index: true },
    runAt: { type: Date, required: true },
    status: { type: String, enum: JOB_STATUSES, default: 'pending' },
    /** true while pending/processing — backs the "one active job per article" unique index. */
    active: { type: Boolean, default: true },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 5 },
    lastError: { type: String, default: '' },
    lockedAt: { type: Date },
    lockedBy: { type: String },
    completedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

scheduledJobSchema.index({ status: 1, runAt: 1 });
scheduledJobSchema.index({ article: 1 }, { unique: true, partialFilterExpression: { active: true }, name: 'one_active_job_per_article' });

export type ScheduledJob = InferSchemaType<typeof scheduledJobSchema>;
export type ScheduledJobDocument = HydratedDocument<ScheduledJob>;
scheduledJobSchema.add({ isTestData: TEST_DATA_FIELD, isDemoData: DEMO_DATA_FIELD });
export const ScheduledJobModel = model('ScheduledJob', scheduledJobSchema);
