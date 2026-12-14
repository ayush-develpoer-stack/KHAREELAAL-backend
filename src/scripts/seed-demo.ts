/**
 * Development-only DEMO content for the public website (so the layout can be seen with real-looking news).
 *
 *   npm run seed:demo              # create demo content (does nothing if demo data already exists)
 *   npm run seed:demo -- --reset   # delete existing demo data, then create it again
 *   npm run seed:demo:clear        # delete demo data (shows counts, asks to type DELETE DEMO DATA; --yes to skip)
 *
 * This is separate from seed-dev.ts (isTestData). Rules:
 *  - every record created here carries isDemoData: true (never isTestData);
 *  - clearing deletes ONLY documents with isDemoData: true (and never one that has isTestData), plus the
 *    generated SVG files in the local uploads folder "demo/" — nothing else on disk;
 *  - records with isTestData are never read, modified or deleted; real records are never modified;
 *  - refuses to run with NODE_ENV=production or against a non-local MongoDB (--allow-remote to override,
 *    only for a disposable development database);
 *  - articles go through the normal service layer (createArticle → translation update/review → publishNow /
 *    submit / review / schedule) with a WorkflowActor for an inactive demo admin user, so slugs, SEO fields,
 *    history and sitemaps are filled exactly as in normal use. Dates are then spread over the last 10 days;
 *  - all stories are fictional (invented places and people) and end with a disclaimer paragraph;
 *  - images are original SVGs generated here (no downloads).
 *
 * Live-demo mode (a dedicated demo database that a deployed site reads):
 *   npm run seed:demo -- --allow-remote --live --expect-db khareelaal
 *  - --live: no generated views / analytics events / view counters (no fabricated traffic) and no
 *    category SVGs (they would live only on this machine's disk); article photos go through the
 *    normal image pipeline (Cloudinary) exactly as in development;
 *  - --expect-db NAME: aborts after connecting unless the connected database is exactly NAME.
 *
 * The demo user ("Demo Seeder (automated approval)") is inactive and has a random password that is never
 * stored or printed, so it can never log in.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { Types } from 'mongoose';
import { env } from '../config/env';
import { connectDatabase, describeMongoUri, disconnectDatabase } from '../config/db';
import { AIUsageLogModel } from '../models/AIUsageLog';
import { AnalyticsEventModel } from '../models/AnalyticsEvent';
import { ArticleModel } from '../models/Article';
import { ArticleHistoryModel } from '../models/ArticleHistory';
import { ArticleViewModel } from '../models/ArticleView';
import { AuthorModel } from '../models/Author';
import { CategoryModel } from '../models/Category';
import { MediaModel } from '../models/Media';
import { NotificationModel } from '../models/Notification';
import { PublicSubmissionModel } from '../models/PublicSubmission';
import { ScheduledJobModel } from '../models/ScheduledJob';
import { TagModel } from '../models/Tag';
import { UserModel } from '../models/User';
import { createArticle, reviewTranslation, updateArticle } from '../services/article.service';
import { hashPassword } from '../services/auth.service';
import { deleteImage } from '../services/cloudinary.service';
import { saveGeneratedSvg, uploadsRoot } from '../services/localStorage.service';
import { publishNow, schedule, startReview, submitForReview, type WorkflowActor } from '../services/publish.service';
import { hasPermission, resolveRole } from '../services/rbac.service';
import { escapeRegex, uniqueSlug } from '../utils/slug';
import { applyDemoPhotos } from './demo-photos';
import { EXTRA_ENGLISH } from './seed-demo-content-en';
import { DEMO_DISCLAIMER_EN, DEMO_DISCLAIMER_HI, PENDING_STORIES, PUBLISHED_STORIES, type DemoStory } from './seed-demo-content';

const D = { isDemoData: true } as const;
/** The only filter used for counting/deleting demo data. Test data (isTestData) is excluded explicitly. */
const DEMO_FILTER = { isDemoData: true, isTestData: { $ne: true } } as const;

/** Models in delete order (children first). */
export const DEMO_DATA_MODELS = [
  ['article views', ArticleViewModel],
  ['analytics events', AnalyticsEventModel],
  ['AI usage logs', AIUsageLogModel],
  ['notifications', NotificationModel],
  ['scheduled jobs', ScheduledJobModel],
  ['article history', ArticleHistoryModel],
  ['public submissions', PublicSubmissionModel],
  ['media', MediaModel],
  ['articles', ArticleModel],
  ['tags', TagModel],
  ['authors', AuthorModel],
  ['users', UserModel],
  ['categories', CategoryModel],
] as const;

/** Models carrying isTestData; used only to COUNT test records before/after (proof they are untouched). */
const TEST_COUNT_MODELS = [
  ['articles', ArticleModel], ['authors', AuthorModel], ['users', UserModel], ['tags', TagModel], ['categories', CategoryModel],
  ['article history', ArticleHistoryModel], ['article views', ArticleViewModel], ['analytics events', AnalyticsEventModel],
  ['scheduled jobs', ScheduledJobModel], ['notifications', NotificationModel], ['public submissions', PublicSubmissionModel],
  ['AI usage logs', AIUsageLogModel],
] as const;

type CountableModel = {
  countDocuments: (f: object) => Promise<number>;
  deleteMany: (f: object) => Promise<{ deletedCount?: number }>;
};
const asCountable = (m: unknown) => m as CountableModel;
/**
 * Demo advertisement creatives (npm run seed:demo-ads, usage "ad") are demo media too, but belong to
 * the demo ads and are removed by seed:demo-ads:clear — never by this script.
 */
const filterFor = (model: unknown) => (model === MediaModel ? { ...DEMO_FILTER, usage: { $ne: 'ad' } } : DEMO_FILTER);

const DEMO_IMAGE_FOLDER = 'demo';
const IMAGE_NAME = /^[a-z0-9][a-z0-9_-]{0,80}\.svg$/;

const argv = process.argv.slice(2);
const has = (flag: string) => argv.includes(flag);
const argValue = (flag: string) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};
const LIVE = has('--live');

/** With --expect-db NAME, stop unless the connection really points at database NAME. */
export async function assertExpectedDatabase() {
  const expected = argValue('--expect-db');
  if (!expected) return;
  const { default: mongoose } = await import('mongoose');
  const actual = mongoose.connection.name;
  if (actual !== expected) throw new Error(`Connected to database "${actual}", expected "${expected}". Nothing was written.`);
}

function assertSafeTarget() {
  if (env.isProduction) throw new Error('Refusing to run: NODE_ENV=production. Demo data is for development only.');
  const where = describeMongoUri(env.MONGODB_URI);
  const local = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(where);
  if (!local && !has('--allow-remote')) {
    throw new Error(`Refusing to run against a non-local database (${where.split('/')[0]}). Add --allow-remote only if this is a disposable development database.`);
  }
  return where;
}

/* ------------------------------------------------------------------ demo image files */

/** Absolute path of uploads/demo, verified to be a direct child of the uploads root. */
function demoImageDir(): string {
  const root = path.resolve(uploadsRoot());
  const dir = path.resolve(root, DEMO_IMAGE_FOLDER);
  if (path.dirname(dir) !== root || path.basename(dir) !== DEMO_IMAGE_FOLDER) throw new Error('Unexpected demo image folder location');
  return dir;
}

/** Generated demo SVGs currently on disk (regular files with a safe name only; links/folders are ignored). */
function listDemoImageFiles(): string[] {
  const dir = demoImageDir();
  if (!fs.existsSync(dir)) return [];
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('The uploads demo path is not a folder; refusing to touch it');
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && IMAGE_NAME.test(e.name))
    .map((e) => e.name);
}

function deleteDemoImageFiles(): number {
  const dir = demoImageDir();
  let n = 0;
  for (const name of listDemoImageFiles()) {
    const file = path.resolve(dir, name);
    if (path.dirname(file) !== dir) continue; // path traversal guard
    fs.unlinkSync(file);
    n += 1;
  }
  if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  return n;
}

/* ------------------------------------------------------------------ clear */

export async function countDemoData(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [label, model] of DEMO_DATA_MODELS) out[label] = await asCountable(model).countDocuments(filterFor(model));
  out['image files (uploads/demo)'] = listDemoImageFiles().length;
  return out;
}

export async function clearDemoData(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  // Uploaded demo photos (Cloudinary or local uploads outside "demo/"): delete the files first.
  const photoFilter: Record<string, unknown> = { ...filterFor(MediaModel), publicId: { $not: /^local:demo\// } };
  const uploaded = await MediaModel.find(photoFilter).select('publicId').lean();
  let photos = 0;
  for (const m of uploaded) {
    await deleteImage(m.publicId)
      .then(() => (photos += 1))
      .catch((e) => console.warn(`  could not delete image ${m.publicId}: ${(e as Error).message}`));
  }
  out['uploaded demo photos'] = photos;
  for (const [label, model] of DEMO_DATA_MODELS) {
    // isDemoData: true is the only selector; records with isTestData are excluded explicitly.
    const r = await asCountable(model).deleteMany(filterFor(model));
    out[label] = r.deletedCount ?? 0;
  }
  out['image files (uploads/demo)'] = deleteDemoImageFiles();
  return out;
}

async function countTestData(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [label, model] of TEST_COUNT_MODELS) out[label] = await asCountable(model).countDocuments({ isTestData: true });
  return out;
}

const fmt = (counts: Record<string, number>) =>
  Object.entries(counts)
    .filter(([, n]) => n)
    .map(([k, n]) => `${k} ${n}`)
    .join(', ') || 'nothing';

/* ------------------------------------------------------------------ helpers */

let seed = 4242;
function rand() {
  // Deterministic PRNG so repeated seeds look the same.
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
}
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const doc = (paragraphs: string[]) => ({ type: 'doc', content: paragraphs.map(para) });
const istDay = (d: Date) => new Date(d.getTime() + 5.5 * HOUR).toISOString().slice(0, 10);

function xml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/* ------------------------------------------------------------------ SVG images */

const CATEGORY_HUES: Record<string, number> = {
  'madhya-pradesh': 24, bharat: 210, rajniti: 265, arthvyavastha: 160, shiksha: 45, swasthya: 350, takneek: 195,
  krishi: 100, duniya: 225, samaj: 300, rozgar: 175, paryavaran: 130, vishesh: 5, jile: 30,
};
function hueFor(slug: string) {
  if (slug in CATEGORY_HUES) return CATEGORY_HUES[slug];
  return parseInt(sha256(slug).slice(0, 4), 16) % 360;
}

const FONT = `'Noto Sans Devanagari','Nirmala UI','Mangal',sans-serif`;

function demoSvg(o: { width: number; height: number; hue: number; title: string; subtitle?: string; variant: number }) {
  const { width: w, height: h, hue } = o;
  const r = (k: number) => {
    // Small deterministic sequence per image.
    const x = Math.sin(o.variant * 97.13 + k * 13.7) * 10000;
    return x - Math.floor(x);
  };
  const c1 = `hsl(${hue},62%,30%)`;
  const c2 = `hsl(${(hue + 38) % 360},68%,50%)`;
  const circles = [0, 1, 2, 3]
    .map((k) => {
      const cx = Math.round(r(k) * w);
      const cy = Math.round(r(k + 10) * h);
      const rad = Math.round((0.12 + r(k + 20) * 0.3) * Math.min(w, h));
      return `<circle cx="${cx}" cy="${cy}" r="${rad}" fill="#ffffff" fill-opacity="${(0.05 + r(k + 30) * 0.08).toFixed(2)}"/>`;
    })
    .join('');
  const ring = `<circle cx="${Math.round(w * (0.75 + r(40) * 0.15))}" cy="${Math.round(h * (0.2 + r(41) * 0.2))}" r="${Math.round(Math.min(w, h) * 0.16)}" fill="none" stroke="#ffffff" stroke-opacity="0.18" stroke-width="${Math.max(3, Math.round(w / 220))}"/>`;
  const waveY = Math.round(h * 0.78);
  const amp = Math.round(h * (0.04 + r(50) * 0.04));
  const wave = `<path d="M0 ${waveY} C ${Math.round(w * 0.25)} ${waveY - amp * 2}, ${Math.round(w * 0.5)} ${waveY + amp * 2}, ${w} ${waveY - amp} L ${w} ${h} L 0 ${h} Z" fill="#000000" fill-opacity="0.16"/>`;
  const titleLen = Math.max(4, [...o.title].length);
  const titleSize = Math.round(Math.min(h * 0.2, (w * 0.82) / (titleLen * 0.62)));
  const subSize = Math.round(Math.min(h * 0.06, titleSize * 0.42));
  const labelSize = Math.round(Math.max(18, h * 0.04));
  const pad = Math.round(labelSize * 0.9);
  const labelW = Math.round(labelSize * 6.2);
  const titleY = Math.round(h * (o.subtitle ? 0.46 : 0.52));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${xml(o.title)} — डेमो चित्र">`,
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs>`,
    `<rect width="${w}" height="${h}" fill="url(#g)"/>`,
    circles,
    ring,
    wave,
    `<text x="${w / 2}" y="${titleY}" text-anchor="middle" dominant-baseline="middle" font-family="${FONT}" font-size="${titleSize}" font-weight="700" fill="#ffffff">${xml(o.title)}</text>`,
    o.subtitle
      ? `<text x="${w / 2}" y="${Math.round(titleY + titleSize * 0.85)}" text-anchor="middle" dominant-baseline="middle" font-family="${FONT}" font-size="${subSize}" fill="#ffffff" fill-opacity="0.9">${xml(o.subtitle)}</text>`
      : '',
    `<rect x="${pad}" y="${pad}" width="${labelW}" height="${Math.round(labelSize * 1.8)}" rx="${Math.round(labelSize * 0.5)}" fill="#000000" fill-opacity="0.32"/>`,
    `<text x="${pad + labelW / 2}" y="${pad + Math.round(labelSize * 0.9)}" text-anchor="middle" dominant-baseline="middle" font-family="${FONT}" font-size="${labelSize}" fill="#ffffff">डेमो चित्र</text>`,
    '</svg>',
  ].join('');
}

interface SavedImage {
  url: string;
  publicId: string;
  width: number;
  height: number;
}

async function saveImage(
  name: string,
  size: { width: number; height: number },
  svgOpts: { hue: number; title: string; subtitle?: string; variant: number },
  media: { alt: string; caption: string; usage: 'featured' | 'general'; uploadedBy: Types.ObjectId },
): Promise<SavedImage> {
  if (!IMAGE_NAME.test(name)) throw new Error(`Invalid demo image name: ${name}`);
  const svg = demoSvg({ ...size, ...svgOpts });
  const saved = await saveGeneratedSvg(svg, DEMO_IMAGE_FOLDER, name, size);
  await MediaModel.create({
    ...D,
    publicId: saved.publicId,
    url: saved.url,
    format: saved.format,
    width: saved.width,
    height: saved.height,
    bytes: saved.bytes,
    originalName: name,
    alt: media.alt,
    caption: media.caption,
    credit: 'डेमो चित्र',
    usage: media.usage,
    uploadedBy: media.uploadedBy,
  });
  return { url: saved.url, publicId: saved.publicId, width: saved.width, height: saved.height };
}

/* ------------------------------------------------------------------ seeding */

/** English version of a story: inline in seed-demo-content.ts or in seed-demo-content-en.ts. */
export const englishOf = (story: DemoStory) => story.en ?? EXTRA_ENGLISH[story.key];

const enInput = (story: DemoStory) => {
  const en = englishOf(story)!;
  return {
    en: {
      title: en.title,
      subtitle: en.subtitle,
      excerpt: en.excerpt,
      content: doc([...en.paragraphs, DEMO_DISCLAIMER_EN]),
      seoTitle: en.seoTitle,
      metaDescription: en.metaDescription,
      socialTitle: en.seoTitle,
      socialDescription: en.excerpt,
    },
  };
};

/**
 * `npm run seed:demo-english`: adds the reviewed English version to existing published demo stories that
 * have none (through updateArticle + reviewTranslation, as an editor would). Demo articles only; an article
 * that already has an English title is left alone, so running it again changes nothing.
 */
async function seedDemoEnglish() {
  const where = assertSafeTarget();
  await connectDatabase();
  await assertExpectedDatabase();
  console.log(`Target database: ${where}${LIVE ? ' (live demo: no generated traffic)' : ''}`);
  const user = await UserModel.findOne({ email: DEMO_USER_EMAIL, isDemoData: true }).select('_id name').lean();
  if (!user) throw new Error('Demo seeder user not found. Run "npm run seed:demo" first.');
  const role = await resolveRole('admin');
  const actor: WorkflowActor = { id: String(user._id), name: user.name, permissions: role.permissions };
  let added = 0;
  let kept = 0;
  for (const story of [...PUBLISHED_STORIES, ...PENDING_STORIES]) {
    if (!englishOf(story)) continue;
    const article = await ArticleModel.findOne({ slug: story.key, ...DEMO_FILTER }).select('_id en.title updatedAt').lean();
    if (!article) continue;
    if (article.en?.title) {
      kept += 1;
      continue;
    }
    const id = String(article._id);
    await updateArticle(id, enInput(story), actor);
    await reviewTranslation(id, actor);
    await ArticleHistoryModel.updateMany({ article: article._id, isTestData: { $ne: true } }, { $set: D });
    added += 1;
    console.log(`  + ${story.key}`);
  }
  console.log(`English versions: ${added} added and reviewed, ${kept} already present.`);
}

const DEMO_USER_EMAIL = 'demo.seeder@example.invalid';
const DEMO_AUTHORS = [
  { key: 'desk', name: 'डेमो डेस्क', slug: 'demo-desk', designation: 'डेमो समाचार डेस्क', bio: 'यह डेमो सामग्री के लिए बनाया गया काल्पनिक बायलाइन है। इसके नाम से प्रकाशित सभी खबरें काल्पनिक हैं।' },
  { key: 'r1', name: 'अमन तिवारी (डेमो)', slug: 'demo-reporter-aman', designation: 'डेमो संवाददाता', bio: 'काल्पनिक डेमो संवाददाता। यह कोई वास्तविक व्यक्ति नहीं है।' },
  { key: 'r2', name: 'सीमा नागर (डेमो)', slug: 'demo-reporter-seema', designation: 'डेमो संवाददाता', bio: 'काल्पनिक डेमो संवाददाता। यह कोई वास्तविक व्यक्ति नहीं है।' },
] as const;

/** Homepage flags by position in PUBLISHED_STORIES (index 0 = newest). */
const FLAGS = {
  isBreaking: [0, 2, 4, 7],
  isFeatured: [1, 3, 5],
  isTrending: [6, 8, 10, 12, 14, 16],
  isSpecial: [9, 13, 18, 21],
} as const;

/**
 * Moves an article's timeline: history rows (in their original order) are spread between `start` and `end`,
 * the article's createdAt/updatedAt and the matching workflow/translation dates follow the history.
 * Uses the raw collection so Mongoose timestamps/immutability don't interfere. Demo documents only.
 */
async function retime(articleId: Types.ObjectId, start: Date, end: Date, extra: Record<string, unknown> = {}) {
  const rows = await ArticleHistoryModel.find({ article: articleId, ...DEMO_FILTER }).sort({ createdAt: 1, _id: 1 }).select('_id action').lean();
  const step = rows.length > 1 ? (end.getTime() - start.getTime()) / (rows.length - 1) : 0;
  const set: Record<string, unknown> = { createdAt: start, updatedAt: end, ...extra };
  const fieldFor: Record<string, string> = {
    submitted: 'workflow.submittedAt',
    review_started: 'workflow.reviewStartedAt',
    editor_approved: 'workflow.editorApprovedAt',
    admin_approved: 'workflow.adminApprovedAt',
    translation_reviewed: 'en.reviewedAt',
  };
  for (let i = 0; i < rows.length; i++) {
    const at = new Date(start.getTime() + Math.round(step * i));
    await ArticleHistoryModel.collection.updateOne({ _id: rows[i]._id, isDemoData: true }, { $set: { createdAt: at } });
    const field = fieldFor[rows[i].action as string];
    if (field) set[field] = at;
  }
  await ArticleModel.collection.updateOne({ _id: articleId, isDemoData: true }, { $set: set });
}

function storyInput(story: DemoStory, ids: { category: string; author: string; tags: string[] }, image: SavedImage, alt: string, flags: Record<string, boolean>) {
  return {
    title: story.title,
    subtitle: story.subtitle,
    slug: story.key,
    excerpt: story.excerpt,
    content: doc([...story.paragraphs, DEMO_DISCLAIMER_HI]),
    featuredImage: { url: image.url, publicId: image.publicId, width: image.width, height: image.height, alt, caption: `${story.location} — प्रतीकात्मक डेमो चित्र`, credit: 'डेमो चित्र' },
    category: ids.category,
    tags: ids.tags,
    author: ids.author,
    seoTitle: story.seoTitle,
    metaDescription: story.metaDescription,
    focusKeyword: story.focusKeyword,
    socialTitle: story.seoTitle,
    socialDescription: story.excerpt,
    location: story.location,
    ...flags,
  };
}

async function seedDemo() {
  const where = assertSafeTarget();
  await connectDatabase();
  await assertExpectedDatabase();
  console.log(`Target database: ${where}${LIVE ? ' (live demo: no generated traffic)' : ''}`);

  const existing = await countDemoData();
  const existingTotal = Object.values(existing).reduce((a, b) => a + b, 0);
  if (existingTotal && !has('--reset')) {
    console.log(`Demo data already exists (${fmt(existing)}). Nothing created. Use "npm run seed:demo -- --reset" to recreate it, or "npm run seed:demo:clear" to remove it.`);
    return;
  }
  if (existingTotal) console.log('Removed previous demo data:', fmt(await clearDemoData()));

  const testBefore = await countTestData();

  // The approving actor gets the admin role's permissions (resolved from the Role collection, as at login).
  const role = await resolveRole('admin');
  for (const p of ['articles.create', 'articles.edit_any', 'articles.submit', 'articles.review', 'articles.approve', 'articles.publish'] as const) {
    if (!hasPermission(role.permissions, p)) throw new Error(`The "admin" role lacks ${p}. Start the backend once so the built-in roles are created, then retry.`);
  }

  // Categories: existing active, non-test ones only. Nothing is created.
  const categories = await CategoryModel.find({ isActive: true, isTestData: { $ne: true } }).select('_id name slug isDistrict parent').lean();
  const catBySlug = new Map(categories.map((c) => [c.slug, c]));
  const allStories = [...PUBLISHED_STORIES, ...PENDING_STORIES];
  const missing = [...new Set(allStories.map((s) => s.category).filter((slug) => !catBySlug.has(slug)))];
  if (missing.length) console.warn(`Skipping stories for missing/inactive categories: ${missing.join(', ')}`);

  // Demo user: inactive, admin role, random password that is neither stored nor printed.
  if (await UserModel.exists({ email: DEMO_USER_EMAIL })) {
    throw new Error(`A user with ${DEMO_USER_EMAIL} exists but is not demo data. Refusing to touch it.`);
  }
  const user = await UserModel.create({
    ...D,
    name: 'Demo Seeder (automated approval)',
    email: DEMO_USER_EMAIL,
    role: 'admin',
    isActive: false,
    passwordHash: await hashPassword(crypto.randomBytes(48).toString('base64url')),
    designation: 'Automated demo content seeder (cannot log in)',
  });
  const userId = user._id as Types.ObjectId;
  const actor: WorkflowActor = { id: String(userId), name: user.name, permissions: role.permissions };

  // Demo bylines. Not marked isDesk, so the real desk stays the default byline for real articles.
  const authorIds: Record<string, string> = {};
  for (const a of DEMO_AUTHORS) {
    const slug = await uniqueSlug(AuthorModel, a.slug, undefined, 'demo-author');
    const created = await AuthorModel.create({ ...D, name: a.name, slug, designation: a.designation, bio: a.bio, isDesk: false, isActive: true });
    authorIds[a.key] = String(created._id);
  }
  const bylines = [authorIds.desk, authorIds.desk, authorIds.r1, authorIds.desk, authorIds.r2];

  // Tags: reuse an existing real tag of the same name (referenced, not modified); otherwise create a demo tag.
  const tagIds = new Map<string, string>();
  let tagsCreated = 0;
  for (const name of [...new Set(allStories.flatMap((s) => s.tags))]) {
    const found = await TagModel.findOne({ name: { $regex: `^${escapeRegex(name)}$`, $options: 'i' }, isTestData: { $ne: true } }).select('_id').lean();
    if (found) {
      tagIds.set(name, String(found._id));
      continue;
    }
    const slug = await uniqueSlug(TagModel, name, undefined, 'tag');
    const t = await TagModel.create({ ...D, name, slug });
    tagIds.set(name, String(t._id));
    tagsCreated += 1;
  }

  // Category image variants (4:3 and 1:1) for every active category, registered in the Media Library.
  let mediaCount = 0;
  for (const c of LIVE ? [] : categories) {
    const hue = hueFor(c.slug);
    for (const [suffix, size] of [['4x3', { width: 1200, height: 900 }], ['1x1', { width: 800, height: 800 }]] as const) {
      await saveImage(`category-${c.slug}-${suffix}.svg`, size, { hue, title: c.name, variant: mediaCount + 1 }, {
        alt: `${c.name} — डेमो चित्र`,
        caption: `${c.name} श्रेणी का प्रतीकात्मक डेमो चित्र`,
        usage: 'general',
        uploadedBy: userId,
      });
      mediaCount += 1;
    }
  }

  const prepare = async (story: DemoStory, idx: number) => {
    const cat = catBySlug.get(story.category)!;
    const alt = `${cat.name}: ${story.focusKeyword} — प्रतीकात्मक डेमो चित्र`;
    const image = await saveImage(`article-${story.key}.svg`, { width: 1600, height: 900 }, { hue: hueFor(cat.slug), title: cat.name, subtitle: story.location, variant: 1000 + idx }, {
      alt,
      caption: `${story.location} — प्रतीकात्मक डेमो चित्र`,
      usage: 'featured',
      uploadedBy: userId,
    });
    mediaCount += 1;
    const ids = { category: String(cat._id), author: bylines[idx % bylines.length], tags: story.tags.map((t) => tagIds.get(t)!).filter(Boolean) };
    return { image, alt, ids };
  };

  /* ---- published stories ---- */
  const now = Date.now();
  const published: { _id: Types.ObjectId; slug: string; publishedAt: Date; hasEn: boolean }[] = [];
  const stories = PUBLISHED_STORIES.filter((s) => catBySlug.has(s.category));
  const spacing = (10 * DAY - 2 * HOUR) / Math.max(1, stories.length);
  for (let i = 0; i < stories.length; i++) {
    const story = stories[i];
    const { image, alt, ids } = await prepare(story, i);
    const flags = Object.fromEntries(Object.entries(FLAGS).map(([flag, list]) => [flag, (list as readonly number[]).includes(i)]));
    const created = await createArticle(storyInput(story, ids, image, alt, flags), actor, { ...D });
    const id = String(created._id);
    if (englishOf(story)) {
      await updateArticle(id, enInput(story), actor);
      await reviewTranslation(id, actor);
    }
    await publishNow(id, actor);
    await ArticleHistoryModel.updateMany({ article: created._id }, { $set: D });

    // Spread publication dates over the last 10 days (newest first), history and workflow dates follow.
    const publishedAt = new Date(now - i * spacing - (5 + Math.round(rand() * 25)) * 60_000);
    const createdAt = new Date(publishedAt.getTime() - (2 + rand() * 3) * HOUR);
    await retime(created._id as Types.ObjectId, createdAt, publishedAt, { publishedAt });
    published.push({ _id: created._id as Types.ObjectId, slug: created.slug, publishedAt, hasEn: Boolean(englishOf(story)) });
  }

  /* ---- non-public stories for the admin screens ---- */
  const pendingCounts: Record<string, number> = {};
  const pendingIds: Types.ObjectId[] = [];
  const pending = PENDING_STORIES.filter((s) => catBySlug.has(s.category));
  let scheduledN = 0;
  for (let k = 0; k < pending.length; k++) {
    const story = pending[k];
    const { image, alt, ids } = await prepare(story, stories.length + k);
    const created = await createArticle(storyInput(story, ids, image, alt, {}), actor, { ...D });
    const id = String(created._id);
    if (story.state === 'submitted' || story.state === 'under_review') await submitForReview(id, actor, 'डेमो: समीक्षा के लिए भेजा गया');
    if (story.state === 'under_review') await startReview(id, actor);
    if (story.state === 'scheduled') {
      const runAt = new Date(now + (30 + scheduledN * 8) * DAY);
      runAt.setUTCHours(3, 30, 0, 0); // 09:00 IST
      scheduledN += 1;
      await schedule(id, runAt, actor);
    }
    await ArticleHistoryModel.updateMany({ article: created._id }, { $set: D });
    const end = new Date(now - (1 + k * 5) * HOUR);
    await retime(created._id as Types.ObjectId, new Date(end.getTime() - (3 + rand() * 4) * HOUR), end);
    pendingIds.push(created._id as Types.ObjectId);
    pendingCounts[story.state] = (pendingCounts[story.state] || 0) + 1;
  }

  // Side records the services created for demo articles: mark them as demo data so clearing removes them.
  const demoArticleIds = [...published.map((p) => p._id), ...pendingIds];
  const jobs = await ScheduledJobModel.updateMany({ article: { $in: demoArticleIds }, isTestData: { $ne: true } }, { $set: D });
  const notes = await NotificationModel.updateMany({ article: { $in: demoArticleIds }, isTestData: { $ne: true } }, { $set: D });
  await ArticleHistoryModel.updateMany({ article: { $in: demoArticleIds }, isTestData: { $ne: true } }, { $set: D });

  /* ---- views (most read, analytics) — development only; never in --live mode ---- */
  const viewRows: Record<string, unknown>[] = [];
  const eventRows: Record<string, unknown>[] = [];
  if (!LIVE) {
    const devices = ['mobile', 'mobile', 'mobile', 'mobile', 'desktop', 'desktop', 'tablet'] as const;
    const refs = ['', '', '', 'google.com', 'google.com', 'facebook.com', 'x.com', 'news.example'];
    const order = published.map((p) => ({ p, r: rand() })).sort((a, b) => a.r - b.r).map((x) => x.p);
    order.forEach((a, rank) => {
      const total = Math.round(420 / (rank + 1.3)) + 8 + Math.round(rand() * 10);
      const visitors = Array.from({ length: Math.max(3, Math.ceil(total * 0.75)) }, (_, k) => sha256(`demo-visitor-${a.slug}-${k}`).slice(0, 32));
      const span = Math.max(HOUR, now - a.publishedAt.getTime() - 60_000);
      for (let v = 0; v < total; v++) {
        // More views shortly after publication.
        const at = new Date(a.publishedAt.getTime() + Math.floor(Math.pow(rand(), 1.8) * span));
        const lang = a.hasEn && rand() < 0.25 ? 'en' : 'hi';
        const row = { ...D, article: a._id, visitorHash: visitors[Math.floor(rand() * visitors.length)], day: istDay(at), at, referrerHost: refs[Math.floor(rand() * refs.length)], device: devices[Math.floor(rand() * devices.length)], lang };
        viewRows.push(row);
        eventRows.push({ ...D, type: 'pageview', path: `/${lang}/news/${a.slug}`, visitorHash: row.visitorHash, day: row.day, at, referrerHost: row.referrerHost, device: row.device, lang });
      }
    });
    // Site-wide page views (home, latest, categories) over the last 10 days.
    const sitePaths = ['/hi', '/hi', '/hi', '/hi/latest', '/hi/districts', '/en', ...categories.filter((c) => !c.isDistrict).map((c) => `/hi/category/${c.slug}`)];
    for (let d = 9; d >= 0; d--) {
      const n = 45 + Math.round(rand() * 35);
      for (let v = 0; v < n; v++) {
        const at = new Date(now - d * DAY - Math.floor(rand() * (d === 0 ? Math.min(DAY, 6 * HOUR) : DAY)));
        const p = sitePaths[Math.floor(rand() * sitePaths.length)];
        eventRows.push({ ...D, type: 'pageview', path: p, visitorHash: sha256(`demo-site-${d}-${v % 30}`).slice(0, 32), day: istDay(at), at, referrerHost: refs[Math.floor(rand() * refs.length)], device: devices[Math.floor(rand() * devices.length)], lang: p.startsWith('/en') ? 'en' : 'hi' });
      }
    }
    // unique = first view of an article by a visitor; newVisitor = first time the visitor is seen at all (chronologically).
    viewRows.sort((a, b) => (a.at as Date).getTime() - (b.at as Date).getTime());
    eventRows.sort((a, b) => (a.at as Date).getTime() - (b.at as Date).getTime());
    const seenEvent = new Set<string>();
    for (const e of eventRows) {
      e.newVisitor = !seenEvent.has(e.visitorHash as string);
      seenEvent.add(e.visitorHash as string);
    }
    const seenView = new Set<string>();
    const firstSeen = new Map<string, number>();
    for (const e of eventRows) if (!firstSeen.has(e.visitorHash as string)) firstSeen.set(e.visitorHash as string, (e.at as Date).getTime());
    for (const v of viewRows) {
      const key = `${v.visitorHash}|${v.article}`;
      v.unique = !seenView.has(key);
      seenView.add(key);
      v.newVisitor = firstSeen.get(v.visitorHash as string) === (v.at as Date).getTime();
    }
    await ArticleViewModel.insertMany(viewRows);
    await AnalyticsEventModel.insertMany(eventRows);
    // Counters on the article, as analytics.service maintains them (views, uniqueViews, lastViewedAt; no updatedAt change).
    const agg = await ArticleViewModel.aggregate<{ _id: Types.ObjectId; n: number; u: number; last: Date }>([
      { $match: { article: { $in: published.map((p) => p._id) }, isDemoData: true } },
      { $group: { _id: '$article', n: { $sum: 1 }, u: { $sum: { $cond: ['$unique', 1, 0] } }, last: { $max: '$at' } } },
    ]);
    for (const a of agg) {
      await ArticleModel.collection.updateOne({ _id: a._id, isDemoData: true }, { $set: { views: a.n, uniqueViews: a.u, lastViewedAt: a.last } });
    }
  }

  /* ---- real photographs instead of the generated SVGs (seed-assets/demo-news) ---- */
  const photoResult = await applyDemoPhotos(() => {});

  /* ---- summary ---- */
  const testAfter = await countTestData();
  const testUnchanged = JSON.stringify(testBefore) === JSON.stringify(testAfter);
  const byCategory = new Map<string, number>();
  for (const s of stories) byCategory.set(s.category, (byCategory.get(s.category) || 0) + 1);
  console.log('Demo data created (all marked isDemoData):');
  console.log(`  published articles ${published.length} (English reviewed ${published.filter((p) => p.hasEn).length}), dates ${istDay(published[published.length - 1].publishedAt)} … ${istDay(published[0].publishedAt)}`);
  console.log(`  flags: breaking ${FLAGS.isBreaking.length}, featured ${FLAGS.isFeatured.length}, trending ${FLAGS.isTrending.length}, special ${FLAGS.isSpecial.length}`);
  console.log(`  by category: ${[...byCategory].map(([k, n]) => `${k} ${n}`).join(', ')}`);
  console.log(`  non-public articles: ${Object.entries(pendingCounts).map(([k, n]) => `${k} ${n}`).join(', ')} (scheduled jobs ${jobs.modifiedCount})`);
  console.log(`  authors ${DEMO_AUTHORS.length}, demo user 1 (inactive), tags created ${tagsCreated} (reused ${tagIds.size - tagsCreated})`);
  console.log(`  images/media ${mediaCount} (uploads/${DEMO_IMAGE_FOLDER}/), article views ${viewRows.length}, page views ${eventRows.length}, notifications ${notes.modifiedCount}`);
  console.log(`  photos attached ${photoResult.applied}/${photoResult.defined} (Unsplash, seed-assets/demo-news)`);
  console.log(`  history rows ${await ArticleHistoryModel.countDocuments(DEMO_FILTER)}`);
  console.log(`  test data (isTestData) untouched: ${testUnchanged ? 'yes' : `NO — before ${fmt(testBefore)} / after ${fmt(testAfter)}`}`);
}

async function ask(q: string) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<string>((resolve) => rl.question(q, (a) => (rl.close(), resolve(a.trim()))));
}

async function seedDemoClear() {
  const where = assertSafeTarget();
  await connectDatabase();
  await assertExpectedDatabase();
  const counts = await countDemoData();
  const lines = Object.entries(counts).map(([k, n]) => `${k}: ${n}`);
  if (!Object.values(counts).some(Boolean)) {
    console.log('No demo data found. Nothing to remove.');
    return;
  }
  console.log(`Database: ${where}\nDemo records (isDemoData: true) that will be deleted:\n  ${lines.join('\n  ')}\nReal records and test data (isTestData) are not affected.`);
  if (!has('--yes')) {
    if (!process.stdin.isTTY) throw new Error('No terminal to confirm. Re-run with --yes to confirm deletion of the demo data.');
    const answer = await ask('Type DELETE DEMO DATA to confirm: ');
    if (answer !== 'DELETE DEMO DATA') {
      console.log('Cancelled. Nothing was deleted.');
      return;
    }
  }
  console.log('Deleted:', fmt(await clearDemoData()));
}

if (require.main === module) {
  (has('--clear') ? seedDemoClear() : has('--english') ? seedDemoEnglish() : seedDemo())
    .catch((err) => {
      console.error(`seed:demo failed: ${(err as Error).message}`);
      process.exitCode = 1;
    })
    .finally(() => disconnectDatabase().then(() => process.exit(process.exitCode ?? 0)));
}
