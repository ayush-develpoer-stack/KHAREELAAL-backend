import { Schema, model, type InferSchemaType } from 'mongoose';
import { stripVersion, TEST_DATA_FIELD } from './shared';

export const MODERATION_OUTCOMES = ['safe', 'needs_review', 'high_risk', 'failed'] as const;
export const ISSUE_TYPES = [
  'spam',
  'abusive',
  'hate',
  'defamation',
  'unsupported_claim',
  'misleading_headline',
  'missing_source',
  'duplicate',
  'personal_data',
  'other',
] as const;

const issueSchema = new Schema(
  {
    type: { type: String, enum: ISSUE_TYPES, default: 'other' },
    severity: { type: String, enum: ['low', 'medium', 'high'], default: 'low' },
    detail: { type: String, trim: true, maxlength: 1000, default: '' },
  },
  { _id: false },
);

/**
 * Result of screening a public submission. AI screening is an initial filter, NOT fact
 * verification: whatever the outcome, a human must review the submission.
 */
const moderationReportSchema = new Schema(
  {
    submission: { type: Schema.Types.ObjectId, ref: 'PublicSubmission', required: true, index: true },
    /** "ai" when the model ran, "rules" when only the built-in checks ran (AI off or failed). */
    engine: { type: String, enum: ['ai', 'rules'], required: true },
    model: { type: String, default: '' },
    riskScore: { type: Number, min: 0, max: 100, default: 0 },
    outcome: { type: String, enum: MODERATION_OUTCOMES, required: true },
    issues: { type: [issueSchema], default: [] },
    verificationWarnings: { type: [String], default: [] },
    recommendedAction: { type: String, trim: true, maxlength: 1000, default: '' },
    summary: { type: String, trim: true, maxlength: 2000, default: '' },
    duplicates: [{ type: Schema.Types.ObjectId, ref: 'PublicSubmission' }],
    error: { type: String, default: '' },
    durationMs: { type: Number, default: 0 },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

export type ModerationReport = InferSchemaType<typeof moderationReportSchema>;
moderationReportSchema.add({ isTestData: TEST_DATA_FIELD });
export const ModerationReportModel = model('ModerationReport', moderationReportSchema);
