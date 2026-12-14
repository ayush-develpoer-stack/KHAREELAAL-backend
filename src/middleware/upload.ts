import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { env } from '../config/env';
import { ApiError } from '../utils/ApiError';

const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);

/** Files are kept in memory and streamed to Cloudinary; nothing is written to local disk. */
export const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 10 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) {
      cb(ApiError.badRequest('Only JPG, PNG, WEBP, GIF or AVIF images are accepted'));
      return;
    }
    cb(null, true);
  },
});

/** Verify the real file signature — the client-supplied MIME type can't be trusted. */
export function detectImageType(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a') return 'gif';
  if (buf.subarray(4, 12).toString('ascii').startsWith('ftypavi')) return 'avif';
  return null;
}

export function verifyImageSignature(req: Request, _res: Response, next: NextFunction) {
  if (!req.file) return next(ApiError.badRequest('Please choose an image file'));
  if (!detectImageType(req.file.buffer)) return next(ApiError.badRequest('The file is not a valid image'));
  next();
}

/** Public news submissions: up to 4 images, same type/size rules as the dashboard. */
export const submissionUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.MAX_UPLOAD_MB * 1024 * 1024, files: 4, fields: 30, fieldSize: 64 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) {
      cb(ApiError.badRequest('केवल JPG, PNG, WEBP, GIF या AVIF छवियाँ स्वीकार्य हैं'));
      return;
    }
    cb(null, true);
  },
});

export function verifyOptionalImages(req: Request, _res: Response, next: NextFunction) {
  const files = (req.files as Express.Multer.File[] | undefined) || [];
  if (files.some((f) => !detectImageType(f.buffer))) return next(ApiError.badRequest('एक या अधिक फ़ाइलें मान्य छवि नहीं हैं'));
  next();
}
