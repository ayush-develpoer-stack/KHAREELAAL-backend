/**
 * Real photographs for the fictional DEMO stories (replaces the generated SVG illustrations).
 *
 *   npm run seed:demo-photos     # attach photos to existing demo articles (idempotent)
 *
 * Also called by `npm run seed:demo` after the demo stories are created.
 *
 * Rules:
 *  - only articles with isDemoData: true (never isTestData, never real articles) whose featured image
 *    is still a generated demo SVG (publicId "local:demo/…") or missing are changed; an article that
 *    already has a photo is left alone, so running it again changes nothing;
 *  - photos come from backend/seed-assets/demo-news (1600×900 JPEG crops of Unsplash photos, Unsplash
 *    License — free to use without permission; credited anyway); no hotlinking: each file is uploaded
 *    through the normal image pipeline (Cloudinary when configured, local uploads otherwise) and
 *    registered in the Media Library as demo media;
 *  - the stories are fictional, so every caption and alt text says the photo is symbolic
 *    (प्रतीकात्मक फ़ोटो) — it does not show the event described.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ArticleModel } from '../models/Article';
import { MediaModel } from '../models/Media';
import { uploadImageBuffer } from '../services/cloudinary.service';

const ASSETS = path.resolve(__dirname, '..', '..', 'seed-assets', 'demo-news');
export const DEMO_PHOTO_CREDIT = 'फ़ोटो: Unsplash (Unsplash License) · प्रतीकात्मक';

interface PhotoDef {
  unsplash: string;
  hi: string;
  en: string;
}

export function loadDemoPhotos(): Record<string, PhotoDef> {
  const file = path.join(ASSETS, 'photos.json');
  if (!fs.existsSync(file)) return {};
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { photos: Record<string, PhotoDef> }).photos;
}

/** Article keys (seed slugs) → photo. Returns how many articles got a photo, were skipped, or had no file. */
export async function applyDemoPhotos(log: (line: string) => void = console.log) {
  const photos = loadDemoPhotos();
  let applied = 0;
  let kept = 0;
  let missing = 0;
  for (const [key, p] of Object.entries(photos)) {
    const article = await ArticleModel.findOne({ isDemoData: true, isTestData: { $ne: true }, slug: key }).select('_id slug featuredImage imagePublicIds').lean();
    if (!article) {
      missing += 1;
      continue;
    }
    const current = article.featuredImage?.publicId || '';
    if (current && !current.startsWith('local:demo/')) {
      kept += 1;
      continue;
    }
    const file = path.join(ASSETS, `${key}.jpg`);
    if (!fs.existsSync(file)) {
      log(`  ! no photo file for ${key}`);
      missing += 1;
      continue;
    }
    const uploaded = await uploadImageBuffer(fs.readFileSync(file), { folder: 'articles/featured' });
    const alt = `${p.hi} — प्रतीकात्मक फ़ोटो (डेमो खबर)`;
    const caption = `प्रतीकात्मक फ़ोटो: ${p.hi}। यह चित्र इस डेमो खबर की घटना का नहीं है।`;
    // isDemoData is added to the media schema with schema.add(), so it is not in the inferred type.
    const media: Record<string, unknown> = {
      ...uploaded,
      originalName: `demo-news-${key}.jpg`,
      alt,
      caption,
      credit: DEMO_PHOTO_CREDIT,
      usage: 'featured',
      isDemoData: true,
    };
    await MediaModel.create(media);
    const ids = new Set((article.imagePublicIds || []).filter((id) => id !== current));
    ids.add(uploaded.publicId);
    await ArticleModel.collection.updateOne(
      { _id: article._id, isDemoData: true },
      {
        $set: {
          featuredImage: { url: uploaded.url, publicId: uploaded.publicId, width: uploaded.width, height: uploaded.height, alt, caption, credit: DEMO_PHOTO_CREDIT },
          imagePublicIds: [...ids],
        },
      },
    );
    // The replaced SVG stays on disk until `seed:demo:clear`; its Media Library entry is removed now.
    if (current) await MediaModel.deleteOne({ publicId: current, isDemoData: true });
    applied += 1;
    log(`  + ${key}`);
  }
  return { applied, kept, missing, defined: Object.keys(photos).length };
}
