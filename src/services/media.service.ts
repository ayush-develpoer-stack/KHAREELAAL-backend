import type { ImageLicense } from '../models/shared';
import { AdvertisementModel, ArticleModel, AuthorModel, MediaModel, WebsiteSettingsModel } from '../models';
import { ApiError } from '../utils/ApiError';
import { buildPaginationMeta } from '../utils/response';
import { escapeRegex } from '../utils/slug';
import { adsUsingImage } from './ads.service';
import { deleteImage, uploadImageBuffer } from './cloudinary.service';
import { clearSettingsCache } from './settings.service';

type Usage = 'featured' | 'content' | 'avatar' | 'branding' | 'general' | 'ad';

const FOLDER_BY_USAGE: Record<Usage, string> = {
  featured: 'articles/featured',
  content: 'articles/content',
  avatar: 'authors',
  branding: 'branding',
  general: 'general',
  ad: 'ads',
};

export async function uploadMedia(
  file: Express.Multer.File,
  meta: { alt?: string; caption?: string; credit?: string; license?: ImageLicense; licenseNote?: string; usage?: Usage },
  userId: string,
) {
  const usage = meta.usage || 'general';
  const uploaded = await uploadImageBuffer(file.buffer, { folder: FOLDER_BY_USAGE[usage] });
  return MediaModel.create({
    ...uploaded,
    originalName: file.originalname.slice(0, 300),
    alt: meta.alt || '',
    caption: meta.caption || '',
    credit: meta.credit || '',
    license: meta.license || '',
    licenseNote: meta.licenseNote || '',
    usage,
    uploadedBy: userId,
  });
}

export async function listMedia(query: { page?: number; limit?: number; q?: string; usage?: Usage }) {
  const page = query.page || 1;
  const limit = Math.min(query.limit || 24, 100);
  const filter: Record<string, unknown> = {};
  if (query.usage) filter.usage = query.usage;
  if (query.q) {
    const rx = { $regex: escapeRegex(query.q), $options: 'i' };
    filter.$or = [{ alt: rx }, { originalName: rx }, { caption: rx }];
  }
  const [items, total] = await Promise.all([
    MediaModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate('uploadedBy', 'name').lean(),
    MediaModel.countDocuments(filter),
  ]);
  return { items, meta: buildPaginationMeta(page, limit, total) };
}

export async function updateMediaMeta(id: string, meta: { alt?: string; caption?: string; credit?: string; license?: ImageLicense; licenseNote?: string }) {
  const media = await MediaModel.findByIdAndUpdate(id, { $set: meta }, { returnDocument: 'after' }).lean();
  if (!media) throw ApiError.notFound('Media not found');
  // Keep alt text on featured images in sync.
  if (meta.alt !== undefined) {
    await ArticleModel.updateMany({ 'featuredImage.publicId': media.publicId, 'featuredImage.alt': '' }, { $set: { 'featuredImage.alt': meta.alt } });
  }
  return media;
}

/** Overwrite the Cloudinary asset in place: same public_id and URL, CDN cache invalidated. */
export async function replaceMedia(id: string, file: Express.Multer.File) {
  const media = await MediaModel.findById(id);
  if (!media) throw ApiError.notFound('Media not found');
  const uploaded = await uploadImageBuffer(file.buffer, { folder: '', publicId: media.publicId, overwrite: true });
  media.set({ url: uploaded.url, width: uploaded.width, height: uploaded.height, format: uploaded.format, bytes: uploaded.bytes, originalName: file.originalname.slice(0, 300) });
  await media.save();
  await ArticleModel.updateMany(
    { 'featuredImage.publicId': media.publicId },
    { $set: { 'featuredImage.url': uploaded.url, 'featuredImage.width': uploaded.width, 'featuredImage.height': uploaded.height } },
  );
  return media.toJSON();
}

export async function getMediaUsage(publicId: string) {
  const [articles, authors, settings, ads] = await Promise.all([
    ArticleModel.find({ imagePublicIds: publicId }).select('title slug status').limit(20).lean(),
    AuthorModel.countDocuments({ 'avatar.publicId': publicId }),
    WebsiteSettingsModel.countDocuments({ $or: [{ 'logo.publicId': publicId }, { 'seo.defaultOgImage.publicId': publicId }] }),
    adsUsingImage(publicId),
  ]);
  return { articles, authorCount: authors, usedInSettings: settings > 0, adCount: ads, inUse: articles.length > 0 || authors > 0 || settings > 0 || ads > 0 };
}

export async function deleteMedia(id: string, force: boolean) {
  const media = await MediaModel.findById(id);
  if (!media) throw ApiError.notFound('Media not found');
  const usage = await getMediaUsage(media.publicId);
  if (usage.inUse && !force) {
    throw ApiError.conflict('This image is in use. Deleting it will remove the image from the related articles.', 'MEDIA_IN_USE', usage);
  }
  await deleteImage(media.publicId);
  await media.deleteOne();
  if (force && usage.inUse) {
    await ArticleModel.updateMany({ 'featuredImage.publicId': media.publicId }, { $unset: { featuredImage: '' }, $pull: { imagePublicIds: media.publicId } });
    await AuthorModel.updateMany({ 'avatar.publicId': media.publicId }, { $unset: { avatar: '' } });
    await WebsiteSettingsModel.updateMany({ 'logo.publicId': media.publicId }, { $unset: { logo: '' } });
    // Campaigns lose the image; image/banner campaigns then stop serving (incomplete) instead of showing a broken image.
    await AdvertisementModel.updateMany({ 'image.publicId': media.publicId }, { $unset: { image: '' } });
    await AdvertisementModel.updateMany({ 'mobileImage.publicId': media.publicId }, { $unset: { mobileImage: '' } });
    clearSettingsCache();
  }
}
