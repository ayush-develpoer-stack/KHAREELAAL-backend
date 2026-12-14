import { z } from 'zod';

const password = z
  .string()
  .min(10, 'The password must be at least 10 characters long')
  .max(128)
  .refine((v) => /[A-Za-z]/.test(v) && /\d/.test(v), 'The password must contain both letters and numbers');

const roleKey = z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_]{1,39}$/, 'Invalid role');

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email address').max(200),
  password: z.string().min(1, 'Password is required').max(128),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: password,
});

const phone = z.string().trim().max(20).regex(/^[+\d\s-]*$/, 'Invalid mobile number');

export const createUserSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().email().max(200),
  password,
  role: roleKey.default('reporter'),
  phone: phone.optional().default(''),
  designation: z.string().trim().max(120).optional().default(''),
});

export const updateUserSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  role: roleKey.optional(),
  isActive: z.boolean().optional(),
  password: password.optional(),
  phone: phone.optional(),
  designation: z.string().trim().max(120).optional(),
});

export const userListQuery = z.object({
  role: roleKey.optional(),
  q: z.string().trim().max(100).optional(),
  status: z.enum(['active', 'inactive']).optional(),
});

const permissionList = z.array(z.string().trim().max(60)).max(100);

export const createRoleSchema = z.object({
  key: z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_]{1,39}$/, 'Key: lowercase English letters, digits and _ (e.g. sports_desk)'),
  name: z.string().trim().min(2).max(80),
  nameEnglish: z.string().trim().max(80).optional().default(''),
  description: z.string().trim().max(400).optional().default(''),
  level: z.coerce.number().int().min(11).max(99),
  permissions: permissionList.default([]),
});

export const updateRoleSchema = createRoleSchema.omit({ key: true }).partial();

export { password as passwordSchema };
