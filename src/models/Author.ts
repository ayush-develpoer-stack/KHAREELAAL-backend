import { Schema, model, type InferSchemaType } from 'mongoose';
import { imageSubSchema, socialLinksSchema, stripVersion, TEST_DATA_FIELD, DEMO_DATA_FIELD } from './shared';

const authorSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    slug: { type: String, required: true, unique: true, trim: true, maxlength: 140 },
    designation: { type: String, trim: true, maxlength: 120, default: '' },
    bio: { type: String, trim: true, maxlength: 2000, default: '' },
    email: { type: String, trim: true, lowercase: true, maxlength: 200, default: '' },
    avatar: { type: imageSubSchema, default: undefined },
    social: { type: socialLinksSchema, default: () => ({}) },
    /** A "desk" byline represents the newsroom (rendered as Organization in schema.org). */
    isDesk: { type: Boolean, default: false },
    /** Optional link to an admin user account. */
    user: { type: Schema.Types.ObjectId, ref: 'User' },
    isActive: { type: Boolean, default: true, index: true },
  },
  { timestamps: true, toJSON: { transform: stripVersion } },
);

export type Author = InferSchemaType<typeof authorSchema>;
authorSchema.add({ isTestData: TEST_DATA_FIELD, isDemoData: DEMO_DATA_FIELD });
export const AuthorModel = model('Author', authorSchema);
