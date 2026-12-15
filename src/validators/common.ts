import { IMAGE_LICENSES } from '../models/shared';
import { z } from 'zod';
import { objectId } from '../middleware/validate';

export { objectId };

export const trimmed = (max: number) => z.string().trim().max(max);
export const optionalTrimmed = (max: number) => z.string().trim().max(max).optional();

export const httpUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((v) => v === '' || /^https?:\/\//i.test(v), 'The URL must start with http:// or https://');

export const booleanish = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((v) => v === true || v === 'true' || v === '1');

export const imageInput = z
  .object({
    url: httpUrl,
    publicId: optionalTrimmed(300),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    alt: optionalTrimmed(300),
    caption: optionalTrimmed(500),
    credit: optionalTrimmed(200),
    license: z.enum(IMAGE_LICENSES).optional(),
    licenseNote: optionalTrimmed(300),
  })
  .nullable();

export const socialLinksInput = z
  .object({
    facebook: httpUrl.optional(),
    x: httpUrl.optional(),
    youtube: httpUrl.optional(),
    instagram: httpUrl.optional(),
    whatsapp: httpUrl.optional(),
    telegram: httpUrl.optional(),
    linkedin: httpUrl.optional(),
  })
  .partial();

export const paginationQuery = z.object({
  page: z.coerce.number().int().min(1).max(10000).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const slugInput = z
  .string()
  .trim()
  .toLowerCase()
  .max(120)
  .regex(/^[a-z0-9ऀ-ॿ]+(?:-[a-z0-9ऀ-ॿ]+)*$/, 'The slug may contain only letters, digits and hyphens (-)');
