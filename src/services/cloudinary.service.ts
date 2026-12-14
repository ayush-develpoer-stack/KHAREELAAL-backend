import type { UploadApiResponse } from 'cloudinary';
import { cloudinary } from '../config/cloudinary';
import { env } from '../config/env';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';
import { deleteLocalImage, LOCAL_PREFIX, saveLocalImage } from './localStorage.service';

export interface UploadedImage {
  publicId: string;
  url: string;
  width: number;
  height: number;
  format: string;
  bytes: number;
}

function assertConfigured() {
  if (!env.cloudinaryConfigured) {
    throw ApiError.unavailable(
      'Image upload is not configured: add CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET to backend/.env (in development, local storage is used when LOCAL_UPLOADS_ENABLED is not false).',
      'CLOUDINARY_NOT_CONFIGURED',
    );
  }
}

/**
 * Cloudinary secure URLs embed a version segment (/v1712345678/). We store URLs without it so
 * replacing an image (same public_id, overwrite + CDN invalidation) keeps every stored URL valid.
 */
export function stripVersion(url: string): string {
  return url.replace(/\/upload\/v\d+\//, '/upload/');
}

export async function uploadImageBuffer(
  buffer: Buffer,
  options: { folder: string; publicId?: string; overwrite?: boolean },
): Promise<UploadedImage> {
  // Development fallback: local disk (replacing keeps no old file; a new local file is written).
  if (!env.cloudinaryConfigured && env.localUploadsEnabled) {
    if (options.publicId?.startsWith(LOCAL_PREFIX)) await deleteLocalImage(options.publicId).catch(() => undefined);
    const folder = options.publicId?.startsWith(LOCAL_PREFIX) ? options.publicId.slice(LOCAL_PREFIX.length).split('/').slice(0, -1).join('/') : options.folder || 'general';
    return saveLocalImage(buffer, folder);
  }
  if (options.publicId?.startsWith(LOCAL_PREFIX)) {
    throw ApiError.badRequest('This image is stored locally (development); upload it again as a new image.');
  }
  assertConfigured();
  const result = await new Promise<UploadApiResponse>((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: 'image',
        folder: options.publicId ? undefined : `${env.CLOUDINARY_FOLDER}/${options.folder}`,
        public_id: options.publicId,
        overwrite: options.overwrite ?? false,
        invalidate: options.overwrite ?? false,
        unique_filename: true,
        // Incoming transformation: cap the stored original to a sane size and strip metadata.
        transformation: [{ width: 2400, height: 2400, crop: 'limit' }],
        image_metadata: false,
      },
      (error, res) => {
        if (error || !res) reject(error || new Error('Empty Cloudinary response'));
        else resolve(res);
      },
    );
    stream.end(buffer);
  }).catch((err: any) => {
    logger.error('Cloudinary upload failed', err);
    const status = err?.http_code;
    if (status === 401 || status === 403) throw ApiError.unavailable('Invalid Cloudinary credentials', 'CLOUDINARY_AUTH');
    throw new ApiError(502, 'Image upload failed. Please try again.', 'CLOUDINARY_UPLOAD_FAILED');
  });

  return {
    publicId: result.public_id,
    url: stripVersion(result.secure_url),
    width: result.width,
    height: result.height,
    format: result.format,
    bytes: result.bytes,
  };
}

export async function deleteImage(publicId: string): Promise<void> {
  if (publicId.startsWith(LOCAL_PREFIX)) {
    if (env.isProduction) return; // never touch the disk in production; the record is removed by the caller
    return deleteLocalImage(publicId);
  }
  assertConfigured();
  try {
    const res = await cloudinary.uploader.destroy(publicId, { invalidate: true, resource_type: 'image' });
    if (res.result !== 'ok' && res.result !== 'not found') throw new Error(`Unexpected result: ${res.result}`);
  } catch (err) {
    logger.error(`Cloudinary delete failed for ${publicId}`, err);
    throw new ApiError(502, 'Failed to delete the image from Cloudinary', 'CLOUDINARY_DELETE_FAILED');
  }
}
