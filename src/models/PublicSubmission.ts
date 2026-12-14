import { Schema, model, type InferSchemaType, type HydratedDocument } from 'mongoose';
import { stripVersion, TEST_DATA_FIELD, DEMO_DATA_FIELD } from './shared';

export const SUBMISSION_STATUSES = [
  'submitted',
  'ai_pending',
  'under_review',
  'changes_required',
  'approved',
  'rejected',
  'published',
] as const;
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];

export const RISK_LEVELS = ['unknown', 'low', 'medium', 'high'] as const;

const statusEntrySchema = new Schema(
  {
    status: { type: String, enum: SUBMISSION_STATUSES, required: true },
    at: { type: Date, default: Date.now },
    by: { type: Schema.Types.ObjectId, ref: 'User' },
    /** Internal note (never shown to the submitter). */
    note: { type: String, trim: true, maxlength: 2000, default: '' },
  },
  { _id: false },
);

const submissionImageSchema = new Schema(
  {
    url: { type: String, required: true },
    publicId: { type: String, required: true },
    width: Number,
    height: Number,
    bytes: Number,
  },
  { _id: false },
);

/**
 * News sent by a reader through /submit-news. Never published directly: it is moderated
 * (AI screening + rules), reviewed by an authorised admin, and can be converted into a
 * draft article that then follows the normal editorial workflow.
 */
const publicSubmissionSchema = new Schema(
  {
    trackingCode: { type: String, required: true, unique: true },
    /** SHA-256 of the secret token handed to the submitter; the token itself is never stored. */
    trackingTokenHash: { type: String, required: true, select: false },

    // Submitter (personal data: visible only to users with submissions.view)
    name: { type: String, required: true, trim: true, maxlength: 100 },
    mobile: { type: String, required: true, trim: true, maxlength: 20 },
    email: { type: String, trim: true, lowercase: true, maxlength: 200, default: '' },

    headline: { type: String, required: true, trim: true, maxlength: 200 },
    category: { type: Schema.Types.ObjectId, ref: 'Category' },
    district: { type: String, trim: true, maxlength: 100, default: '' },
    description: { type: String, required: true, trim: true, maxlength: 10000 },
    images: { type: [submissionImageSchema], default: [] },
    links: { type: [String], default: [] },
    sourceInfo: { type: String, trim: true, maxlength: 1000, default: '' },

    consent: {
      accepted: { type: Boolean, required: true },
      at: { type: Date, required: true },
      text: { type: String, default: '' },
    },

    status: { type: String, enum: SUBMISSION_STATUSES, default: 'submitted', index: true },
    statusHistory: { type: [statusEntrySchema], default: [] },
    /** Message for the submitter, shown on the tracking page (e.g. what to correct). */
    publicMessage: { type: String, trim: true, maxlength: 2000, default: '' },
    adminNotes: { type: String, trim: true, maxlength: 4000, default: '' },

    moderation: { type: Schema.Types.ObjectId, ref: 'ModerationReport' },
    riskScore: { type: Number, min: 0, max: 100 },
    riskLevel: { type: String, enum: RISK_LEVELS, default: 'unknown', index: true },
    /** High risk: needs additional human verification before approval. */
    needsVerification: { type: Boolean, default: false, index: true },
    duplicateOf: [{ type: Schema.Types.ObjectId, ref: 'PublicSubmission' }],

    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    convertedArticle: { type: Schema.Types.ObjectId, ref: 'Article' },

    /** Hashed IP (spam control); the raw address is never stored. */
    ipHash: { type: String, default: '', select: false },
    resubmissions: { type: Number, default: 0 },
  },
  { timestamps: true, toJSON: { transform: stripVersion }, minimize: false },
);

publicSubmissionSchema.index({ createdAt: -1 });
publicSubmissionSchema.index({ status: 1, createdAt: -1 });
publicSubmissionSchema.index({ ipHash: 1, createdAt: -1 });
publicSubmissionSchema.index({ headline: 'text', description: 'text' }, { default_language: 'none', name: 'submission_text' });

export type PublicSubmission = InferSchemaType<typeof publicSubmissionSchema>;
export type PublicSubmissionDocument = HydratedDocument<PublicSubmission>;
publicSubmissionSchema.add({ isTestData: TEST_DATA_FIELD, isDemoData: DEMO_DATA_FIELD });
export const PublicSubmissionModel = model('PublicSubmission', publicSubmissionSchema);
