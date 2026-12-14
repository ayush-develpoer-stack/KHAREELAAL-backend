import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config/env';
import { detectImageType } from '../middleware/upload';
import { ApiError } from '../utils/ApiError';
import type { UploadedImage } from './cloudinary.service';

/**
 * Development-only image storage on local disk (backend/.data/uploads by default), used when
 * Cloudinary is not configured. Files are served read-only by the API at /uploads/… outside
 * production. Public ids carry a "local:" prefix so deletes go to the right store.
 */
export const LOCAL_PREFIX = 'local:';

export function uploadsRoot() {
  return path.resolve(__dirname, '..', '..', env.LOCAL_UPLOADS_DIR);
}

const SAFE_SEGMENT = /^[a-z0-9][a-z0-9_-]{0,60}$/;

function safeFolder(folder: string) {
  const parts = folder.split('/').filter(Boolean);
  if (!parts.length || !parts.every((p) => SAFE_SEGMENT.test(p))) throw new Error(`Invalid upload folder: ${folder}`);
  return parts.join('/');
}

/** Width/height from the image header (PNG, GIF, JPEG, WEBP); 0 when unknown. */
export function imageSize(buf: Buffer, type: string): { width: number; height: number } {
  try {
    if (type === 'png') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (type === 'gif') return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    if (type === 'webp') {
      const chunk = buf.subarray(12, 16).toString('ascii');
      if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
      }
    }
    if (type === 'jpeg') {
      let i = 2;
      while (i < buf.length) {
        if (buf[i] !== 0xff) return { width: 0, height: 0 };
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        i += 2 + len;
      }
    }
  } catch {
    /* truncated header */
  }
  return { width: 0, height: 0 };
}

async function writeFile(folder: string, name: string, data: Buffer | string) {
  const dir = path.join(uploadsRoot(), safeFolder(folder));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), data);
  const rel = `${safeFolder(folder)}/${name}`;
  return { rel, url: `${env.publicApiUrl}/uploads/${rel}` };
}

/** Store an uploaded raster image. The signature is checked again here; SVG is never accepted. */
export async function saveLocalImage(buffer: Buffer, folder: string): Promise<UploadedImage> {
  if (!env.localUploadsEnabled) throw ApiError.unavailable('Local image storage is disabled', 'LOCAL_UPLOADS_DISABLED');
  const type = detectImageType(buffer);
  if (!type) throw ApiError.badRequest('The file is not a valid image');
  const ext = type === 'jpeg' ? 'jpg' : type;
  const { rel, url } = await writeFile(folder, `${Date.now().toString(36)}-${randomBytes(6).toString('hex')}.${ext}`, buffer);
  const { width, height } = imageSize(buffer, type);
  return { publicId: `${LOCAL_PREFIX}${rel}`, url, width, height, format: type, bytes: buffer.length };
}

/** For seeders only (demo images): write a generated SVG under /uploads. Not reachable from any route. */
export async function saveGeneratedSvg(svg: string, folder: string, name: string, size: { width: number; height: number }): Promise<UploadedImage> {
  if (env.isProduction) throw new Error('Generated images are for development only');
  if (!/^[a-z0-9][a-z0-9_-]{0,80}\.svg$/.test(name)) throw new Error(`Invalid file name: ${name}`);
  const { rel, url } = await writeFile(folder, name, svg);
  return { publicId: `${LOCAL_PREFIX}${rel}`, url, width: size.width, height: size.height, format: 'svg', bytes: Buffer.byteLength(svg) };
}

export async function deleteLocalImage(publicId: string) {
  const rel = publicId.slice(LOCAL_PREFIX.length);
  const file = path.resolve(uploadsRoot(), rel);
  if (!file.startsWith(uploadsRoot() + path.sep)) throw ApiError.badRequest('Invalid image id');
  await fs.rm(file, { force: true });
}
