import { Schema, model, type InferSchemaType, type HydratedDocument } from 'mongoose';
import { TEST_DATA_FIELD, DEMO_DATA_FIELD } from './shared';

/** Role key (see Role model). Built-in: super_admin, admin, editor, reporter, contributor. */
export type UserRole = string;

const userSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 200 },
    passwordHash: { type: String, required: true, select: false },
    role: { type: String, required: true, trim: true, lowercase: true, maxlength: 40, default: 'reporter', index: true },
    phone: { type: String, trim: true, maxlength: 20, default: '' },
    designation: { type: String, trim: true, maxlength: 120, default: '' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    isActive: { type: Boolean, default: true },
    /**
     * Set when an account gets a temporary password (admin:create, --reset-password). Until the user
     * changes it, requireAuth allows only /auth/me, /auth/change-password and logout.
     */
    mustChangePassword: { type: Boolean, default: false },
    lastLoginAt: { type: Date },
    /** Incremented on password change / forced logout to invalidate existing JWTs. */
    tokenVersion: { type: Number, default: 0 },
    failedLoginAttempts: { type: Number, default: 0, select: false },
    lockUntil: { type: Date, select: false },
  },
  { timestamps: true },
);

userSchema.set('toJSON', {
  transform: (_doc, ret: Record<string, unknown>) => {
    delete ret.passwordHash;
    delete ret.failedLoginAttempts;
    delete ret.lockUntil;
    delete ret.__v;
    return ret;
  },
});

export type User = InferSchemaType<typeof userSchema>;
export type UserDocument = HydratedDocument<User>;
userSchema.add({ isTestData: TEST_DATA_FIELD, isDemoData: DEMO_DATA_FIELD });
export const UserModel = model('User', userSchema);
