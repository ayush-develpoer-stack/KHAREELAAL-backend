import bcrypt from 'bcryptjs';
import { SUPER_ADMIN_ROLE } from '../config/permissions';
import { UserModel, type UserRole } from '../models';
import { ApiError } from '../utils/ApiError';

const BCRYPT_ROUNDS = 12;
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
// Pre-computed hash used to keep timing constant when the email doesn't exist.
const DUMMY_HASH = bcrypt.hashSync('timing-safe-dummy-password', BCRYPT_ROUNDS);

export function hashPassword(password: string) {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export async function authenticate(email: string, password: string) {
  const user = await UserModel.findOne({ email }).select('+passwordHash +failedLoginAttempts +lockUntil');
  const invalid = ApiError.unauthorized('Incorrect email or password');

  if (!user) {
    await bcrypt.compare(password, DUMMY_HASH);
    throw invalid;
  }
  if (user.lockUntil && user.lockUntil > new Date()) {
    throw new ApiError(423, 'The account is temporarily locked after too many failed attempts. Please try again later.', 'ACCOUNT_LOCKED');
  }
  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) {
    user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1;
    if (user.failedLoginAttempts >= MAX_FAILED_ATTEMPTS) {
      user.lockUntil = new Date(Date.now() + LOCK_MINUTES * 60_000);
      user.failedLoginAttempts = 0;
    }
    await user.save();
    throw invalid;
  }
  if (!user.isActive) throw ApiError.forbidden('This account is inactive');

  user.failedLoginAttempts = 0;
  user.lockUntil = undefined;
  user.lastLoginAt = new Date();
  await user.save();
  return user;
}

export async function changePassword(userId: string, currentPassword: string, newPassword: string) {
  const user = await UserModel.findById(userId).select('+passwordHash');
  if (!user) throw ApiError.notFound('User not found');
  if (!(await bcrypt.compare(currentPassword, user.passwordHash))) throw ApiError.badRequest('The current password is incorrect');
  if (await bcrypt.compare(newPassword, user.passwordHash)) throw ApiError.badRequest('The new password must be different from the current one');
  user.passwordHash = await hashPassword(newPassword);
  user.mustChangePassword = false;
  user.tokenVersion = (user.tokenVersion || 0) + 1; // logs out other sessions
  await user.save();
  return user;
}

export async function createUser(input: { name: string; email: string; password: string; role: UserRole; phone?: string; designation?: string }, createdBy?: string) {
  const exists = await UserModel.exists({ email: input.email });
  if (exists) throw ApiError.conflict('A user with this email already exists');
  return UserModel.create({
    name: input.name,
    email: input.email,
    role: input.role,
    phone: input.phone || '',
    designation: input.designation || '',
    createdBy,
    passwordHash: await hashPassword(input.password),
  });
}

/** The system must always keep at least one active super admin. */
export async function ensureNotLastSuperAdmin(userId: string, change: { role?: UserRole; isActive?: boolean; deleting?: boolean }) {
  const target = await UserModel.findById(userId).lean();
  if (!target) throw ApiError.notFound('User not found');
  const loses = target.role === SUPER_ADMIN_ROLE && (change.deleting || change.isActive === false || (change.role && change.role !== SUPER_ADMIN_ROLE));
  if (loses) {
    const active = await UserModel.countDocuments({ role: SUPER_ADMIN_ROLE, isActive: true });
    if (active <= 1) throw ApiError.conflict('There must be at least one active Super Admin', 'LAST_SUPER_ADMIN');
  }
  return target;
}
