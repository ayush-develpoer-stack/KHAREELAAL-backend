/**
 * Development-only sample data for exploring the dashboard.
 *
 *   npm run seed:dev            # insert sample data (refuses if sample data already exists)
 *   npm run seed:dev -- --reset # remove previous sample data first, then insert fresh
 *   npm run seed:clear          # remove sample data (asks for confirmation; --yes to skip)
 *
 * Safety:
 *  - every inserted document carries isTestData: true; seed:clear deletes ONLY such documents;
 *  - refuses to run with NODE_ENV=production, and against a non-local MongoDB unless --allow-remote;
 *  - nothing is published: sample articles stay in non-public states (draft, review, approved,
 *    rejected, archived, or scheduled far ahead — and the scheduler/publisher refuse test data);
 *  - sample subscribers use reserved example.com addresses and are excluded from campaign sending;
 *  - all news is clearly fictional sample text without real people, quotes or statistics.
 *
 * Passwords for the sample employees: SEED_USER_PASSWORD if set, otherwise a random password that
 * is written to backend/.data/seed-credentials.txt (git-ignored) and never printed.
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
import { ModerationReportModel } from '../models/ModerationReport';
import { NewsletterSubscriberModel } from '../models/NewsletterSubscriber';
import { NotificationModel } from '../models/Notification';
import { PublicSubmissionModel } from '../models/PublicSubmission';
import { ScheduledJobModel } from '../models/ScheduledJob';
import { TagModel } from '../models/Tag';
import { UserModel } from '../models/User';
import { hashPassword } from '../services/auth.service';
import { ensureRbacBootstrap } from '../services/rbac.service';
import { docToPlainText, readingTimeMinutes } from '../utils/richText';
import { passwordSchema } from '../validators/auth.validator';

const T = { isTestData: true } as const;
/** Models in delete order (children first). */
export const TEST_DATA_MODELS = [
  ['article views', ArticleViewModel],
  ['analytics events', AnalyticsEventModel],
  ['AI usage logs', AIUsageLogModel],
  ['notifications', NotificationModel],
  ['scheduled jobs', ScheduledJobModel],
  ['article history', ArticleHistoryModel],
  ['moderation reports', ModerationReportModel],
  ['public submissions', PublicSubmissionModel],
  ['newsletter subscribers', NewsletterSubscriberModel],
  ['articles', ArticleModel],
  ['tags', TagModel],
  ['authors', AuthorModel],
  ['users', UserModel],
  ['categories', CategoryModel],
] as const;

const argv = process.argv.slice(2);
const has = (flag: string) => argv.includes(flag);

function assertSafeTarget() {
  if (env.isProduction) throw new Error('Refusing to run: NODE_ENV=production. Sample data is for development only.');
  const where = describeMongoUri(env.MONGODB_URI);
  const local = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(where);
  if (!local && !has('--allow-remote')) {
    throw new Error(`Refusing to run against a non-local database (${where.split('/')[0]}). Add --allow-remote only if this is a disposable development database.`);
  }
  return where;
}

export async function clearTestData(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [label, model] of TEST_DATA_MODELS) {
    // isTestData: true is the only filter — real records never carry it.
    const r = await (model as unknown as { deleteMany: (f: object) => Promise<{ deletedCount?: number }> }).deleteMany({ isTestData: true });
    out[label] = r.deletedCount ?? 0;
  }
  return out;
}

/* ------------------------------------------------------------------ helpers */
let seed = 20261213;
function rand() {
  // Deterministic PRNG so repeated seeds look the same.
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
}
const pick = <X>(list: readonly X[]) => list[Math.floor(rand() * list.length)];
const days = (n: number) => new Date(Date.now() - n * 86400000);
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const doc = (paragraphs: string[]) => ({ type: 'doc', content: paragraphs.map(para) });
const DISCLAIMER_HI = 'यह विकास और परीक्षण के लिए बनाई गई काल्पनिक नमूना सामग्री है। इसमें बताई गई घटना वास्तविक नहीं है।';
const DISCLAIMER_EN = 'This is fictional sample content created for development and testing. The event described is not real.';

function istDay(d: Date) {
  return new Date(d.getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ data */
const PEOPLE = {
  reporters: [
    { name: 'Aarav Mehta (Test)', email: 'test.reporter1@example.com' },
    { name: 'Riya Sharma (Test)', email: 'test.reporter2@example.com' },
    { name: 'Kabir Verma (Test)', email: 'test.reporter3@example.com' },
    { name: 'Meera Joshi (Test)', email: 'test.reporter4@example.com' },
  ],
  editors: [
    { name: 'Vikram Rao (Test)', email: 'test.editor1@example.com' },
    { name: 'Ananya Gupta (Test)', email: 'test.editor2@example.com' },
  ],
  admin: { name: 'Neha Kulkarni (Test)', email: 'test.admin@example.com' },
};

/** [category slug, Hindi title, English title or '' for Hindi-only] — all fictional sample stories. */
const STORIES: [string, string, string][] = [
  ['rajniti', 'नमूना खबर: नगर परिषद की काल्पनिक बैठक में सड़क रखरखाव पर चर्चा', 'Sample story: fictional city council meeting discusses road maintenance'],
  ['madhya-pradesh', 'नमूना खबर: प्रदेश में काल्पनिक पुस्तक सप्ताह की तैयारी', 'Sample story: preparations for a fictional state book week'],
  ['bhopal', 'नमूना खबर: भोपाल के एक काल्पनिक पार्क में सफाई अभियान', 'Sample story: clean-up drive in a fictional Bhopal park'],
  ['bharat', 'नमूना खबर: देश भर में काल्पनिक विज्ञान प्रदर्शनी का आयोजन', ''],
  ['duniya', 'नमूना खबर: विदेश में काल्पनिक सांस्कृतिक उत्सव की झलक', 'Sample story: a glimpse of a fictional cultural festival abroad'],
  ['khel', 'नमूना खबर: जिला स्तरीय काल्पनिक कबड्डी प्रतियोगिता शुरू', ''],
  ['manoranjan', 'नमूना खबर: काल्पनिक लोक संगीत संध्या का आयोजन', ''],
  ['arthvyavastha', 'नमूना खबर: स्थानीय हाट बाज़ार के काल्पनिक नए समय', 'Sample story: new timings for a fictional local weekly market'],
  ['shiksha', 'नमूना खबर: स्कूलों में काल्पनिक पठन प्रतियोगिता', ''],
  ['takneek', 'नमूना खबर: काल्पनिक डिजिटल साक्षरता कार्यशाला', 'Sample story: fictional digital literacy workshop'],
  ['rajniti', 'नमूना खबर: वार्ड समिति की काल्पनिक जनसुनवाई', ''],
  ['bhopal', 'नमूना खबर: झील किनारे काल्पनिक साइकिल रैली', 'Sample story: fictional cycle rally by the lake'],
  ['khel', 'नमूना खबर: विद्यालयों की काल्पनिक खो-खो लीग', ''],
  ['manoranjan', 'नमूना खबर: काल्पनिक नाट्य महोत्सव की तैयारियाँ', ''],
  ['shiksha', 'नमूना खबर: काल्पनिक करियर मार्गदर्शन शिविर', 'Sample story: fictional career guidance camp'],
  ['madhya-pradesh', 'नमूना खबर: गाँवों में काल्पनिक पौधारोपण सप्ताह', ''],
  ['takneek', 'नमूना खबर: काल्पनिक मोबाइल ऐप प्रशिक्षण सत्र', ''],
  ['arthvyavastha', 'नमूना खबर: काल्पनिक हस्तशिल्प मेले में स्टॉल', ''],
  ['duniya', 'नमूना खबर: काल्पनिक अंतरराष्ट्रीय छात्र विनिमय कार्यक्रम', ''],
  ['bharat', 'नमूना खबर: काल्पनिक राष्ट्रीय पुस्तकालय सप्ताह', ''],
];

/** 20 statuses, none public. Scheduled ones are far in the future and are never published (test data). */
const STATUSES = [
  'draft', 'draft', 'draft', 'draft',
  'submitted', 'submitted', 'submitted',
  'under_review', 'under_review',
  'changes_requested', 'changes_requested',
  'editor_approved', 'editor_approved',
  'admin_approved', 'admin_approved',
  'scheduled', 'scheduled',
  'rejected', 'rejected',
  'archived',
] as const;

const SUBMISSIONS: { headline: string; district: string; status: 'under_review' | 'changes_required' | 'rejected' | 'approved'; risk: 'low' | 'medium' | 'high'; outcome: 'safe' | 'needs_review' | 'high_risk'; message?: string }[] = [
  { headline: 'नमूना सूचना: मोहल्ले की काल्पनिक स्ट्रीट लाइट खराब', district: 'भोपाल', status: 'under_review', risk: 'low', outcome: 'safe' },
  { headline: 'नमूना सूचना: काल्पनिक सामुदायिक पुस्तकालय का उद्घाटन', district: 'इंदौर', status: 'under_review', risk: 'low', outcome: 'safe' },
  { headline: 'नमूना सूचना: काल्पनिक बस स्टॉप पर शेड की माँग', district: 'जबलपुर', status: 'under_review', risk: 'medium', outcome: 'needs_review' },
  { headline: 'नमूना सूचना: काल्पनिक नाले की सफाई का अनुरोध', district: 'सागर', status: 'changes_required', risk: 'medium', outcome: 'needs_review', message: 'Sample request: please add the date and location of the complaint.' },
  { headline: 'नमूना सूचना: काल्पनिक खेल मैदान की मरम्मत', district: 'उज्जैन', status: 'changes_required', risk: 'low', outcome: 'safe', message: 'Sample request: please attach a photo of the ground.' },
  { headline: 'नमूना सूचना: बिना प्रमाण के काल्पनिक आरोप', district: 'रीवा', status: 'rejected', risk: 'high', outcome: 'high_risk', message: 'Sample: not accepted because the claims could not be verified.' },
  { headline: 'नमूना सूचना: दोहराई गई काल्पनिक सूचना', district: 'भोपाल', status: 'rejected', risk: 'medium', outcome: 'needs_review', message: 'Sample: duplicate of an earlier submission.' },
  { headline: 'नमूना सूचना: काल्पनिक रक्तदान शिविर की जानकारी', district: 'ग्वालियर', status: 'approved', risk: 'low', outcome: 'safe' },
];

/* ------------------------------------------------------------------ seeding */
async function ensureCategory(slug: string, name: string, englishName: string, created: string[]) {
  const existing = await CategoryModel.findOne({ slug });
  if (existing) return existing._id as Types.ObjectId;
  // Hidden from the public navigation and homepage; removed again by seed:clear.
  const c = await CategoryModel.create({ ...T, slug, name, englishName, showInNav: false, showOnHome: false, description: 'Sample category (test data)' });
  created.push(slug);
  return c._id as Types.ObjectId;
}

async function seedDev() {
  const where = assertSafeTarget();
  await connectDatabase();
  await ensureRbacBootstrap();
  console.log(`Target database: ${where}`);

  const existing = await ArticleModel.countDocuments(T);
  if (existing && !has('--reset')) {
    console.log(`Sample data already exists (${existing} sample articles). Nothing inserted. Use --reset to replace it, or npm run seed:clear.`);
    return;
  }
  if (existing) {
    const removed = await clearTestData();
    console.log('Removed previous sample data:', Object.entries(removed).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', '));
  }

  // Passwords for sample employees (never printed).
  let password = process.env.SEED_USER_PASSWORD || '';
  let credentialsFile = '';
  if (password) {
    const ok = passwordSchema.safeParse(password);
    if (!ok.success) throw new Error('SEED_USER_PASSWORD must be at least 10 characters with letters and digits.');
  } else {
    password = `Test${crypto.randomBytes(9).toString('base64url')}7`;
    credentialsFile = path.resolve(__dirname, '..', '..', '.data', 'seed-credentials.txt');
  }
  const passwordHash = await hashPassword(password);

  // Categories: reuse existing ones; create only missing Sports / Entertainment (hidden, test data).
  const createdCats: string[] = [];
  const catIds: Record<string, Types.ObjectId> = {};
  for (const [slug, name, en] of [
    ['rajniti', 'राजनीति', 'Politics'], ['madhya-pradesh', 'मध्य प्रदेश', 'Madhya Pradesh'], ['bhopal', 'भोपाल', 'Bhopal'],
    ['bharat', 'देश', 'India'], ['duniya', 'विदेश', 'World'], ['khel', 'खेल', 'Sports'], ['manoranjan', 'मनोरंजन', 'Entertainment'],
    ['arthvyavastha', 'व्यापार', 'Business'], ['shiksha', 'शिक्षा', 'Education'], ['takneek', 'टेक्नोलॉजी', 'Technology'],
  ] as const) {
    catIds[slug] = await ensureCategory(slug, name, en, createdCats);
  }

  // Employees (skips any email that already exists, so a real account is never touched).
  const users: Record<string, Types.ObjectId[]> = { reporter: [], editor: [], admin: [] };
  const authors: Types.ObjectId[] = [];
  const createdUsers: string[] = [];
  const mkUser = async (p: { name: string; email: string }, role: 'reporter' | 'editor' | 'admin', designation: string) => {
    const found = await UserModel.findOne({ email: p.email });
    if (found) {
      if (found.get('isTestData')) users[role].push(found._id as Types.ObjectId);
      return;
    }
    const u = await UserModel.create({ ...T, name: p.name, email: p.email, role, passwordHash, designation, phone: '' });
    users[role].push(u._id as Types.ObjectId);
    createdUsers.push(`${role}: ${p.email}`);
    if (role === 'reporter') {
      const slug = `test-${p.email.split('@')[0].replace(/\./g, '-')}`;
      const a = await AuthorModel.create({ ...T, name: p.name, slug, designation: 'Reporter (sample)', user: u._id, email: p.email });
      authors.push(a._id as Types.ObjectId);
    }
  };
  for (const p of PEOPLE.reporters) await mkUser(p, 'reporter', 'Reporter (sample)');
  for (const p of PEOPLE.editors) await mkUser(p, 'editor', 'Editor (sample)');
  await mkUser(PEOPLE.admin, 'admin', 'Admin (sample)');
  const realAdmin = await UserModel.findOne({ role: 'super_admin', isTestData: { $ne: true } }).select('_id name');

  const tags = await TagModel.insertMany(
    [['test-sample', 'नमूना'], ['test-local', 'स्थानीय (नमूना)'], ['test-events', 'आयोजन (नमूना)']].map(([slug, name]) => ({ ...T, slug, name })),
  );

  // Articles.
  const articles: { _id: Types.ObjectId; status: string; title: string }[] = [];
  for (let i = 0; i < STORIES.length; i++) {
    const [cat, title, titleEn] = STORIES[i];
    const status = STATUSES[i];
    const reporterIdx = i % Math.max(1, users.reporter.length);
    const createdBy = users.reporter[reporterIdx] ?? realAdmin?._id;
    const editor = users.editor[i % Math.max(1, users.editor.length)] ?? realAdmin?._id;
    const approver = users.admin[0] ?? realAdmin?._id;
    const createdAt = days(2 + ((i * 3) % 55));
    const body = [
      `${title.replace('नमूना खबर: ', '')} — यह एक काल्पनिक घटना का नमूना विवरण है, जिसे डैशबोर्ड और संपादकीय कार्यप्रवाह को परखने के लिए लिखा गया है।`,
      'इस अनुच्छेद में किसी वास्तविक व्यक्ति, संस्था के बयान या आँकड़े का उल्लेख नहीं है। संपादक इसे संपादन, समीक्षा और अनुमोदन के चरणों में आज़मा सकते हैं।',
      DISCLAIMER_HI,
    ];
    const content = doc(body);
    const text = docToPlainText(content as never);
    const wf: Record<string, unknown> = {};
    const at = (h: number) => new Date(createdAt.getTime() + h * 3600000);
    if (status !== 'draft') Object.assign(wf, { submittedBy: createdBy, submittedAt: at(2) });
    if (['under_review', 'changes_requested', 'editor_approved', 'admin_approved', 'scheduled', 'rejected', 'archived'].includes(status)) Object.assign(wf, { reviewedBy: editor, reviewStartedAt: at(4) });
    if (['editor_approved', 'admin_approved', 'scheduled', 'archived'].includes(status)) Object.assign(wf, { editorApprovedBy: editor, editorApprovedAt: at(6) });
    if (['admin_approved', 'scheduled', 'archived'].includes(status)) Object.assign(wf, { adminApprovedBy: approver, adminApprovedAt: at(8) });
    if (status === 'changes_requested') Object.assign(wf, { feedback: 'Sample feedback: please add the event venue and time.', feedbackBy: editor, feedbackAt: at(5) });
    if (status === 'rejected') Object.assign(wf, { feedback: 'Sample rejection: the story lacks a verifiable source.', feedbackBy: editor, feedbackAt: at(5) });

    const scheduledAt = status === 'scheduled' ? new Date(Date.now() + (45 + i) * 86400000) : undefined;
    const slug = `test-sample-${String(i + 1).padStart(2, '0')}`;
    const en = titleEn
      ? {
          title: titleEn,
          subtitle: 'Fictional sample story for testing',
          excerpt: 'A fictional sample story used to test the bilingual workflow.',
          content: doc([`${titleEn.replace('Sample story: ', '')} — a fictional sample event written to test the dashboard.`, DISCLAIMER_EN]),
          contentText: `${titleEn} ${DISCLAIMER_EN}`,
          seoTitle: titleEn.slice(0, 60),
          metaDescription: 'Fictional sample story used to test the bilingual publishing workflow.',
          status: (i % 4 === 0 ? 'ai_draft' : 'reviewed') as 'ai_draft' | 'reviewed',
          aiGenerated: i % 4 === 0,
        }
      : { status: 'none' as const };
    const a = await ArticleModel.create({
      ...T,
      title,
      subtitle: 'विकास परीक्षण के लिए काल्पनिक नमूना खबर',
      slug,
      excerpt: 'डैशबोर्ड परीक्षण के लिए बनाई गई काल्पनिक नमूना खबर।',
      content,
      contentText: text,
      readingTime: readingTimeMinutes(text),
      category: catIds[cat],
      tags: [tags[0]._id, pick(tags)._id],
      author: authors[reporterIdx],
      createdBy,
      updatedBy: createdBy,
      status,
      seoTitle: title.slice(0, 60),
      metaDescription: 'विकास परीक्षण के लिए काल्पनिक नमूना खबर, वास्तविक घटना नहीं।',
      focusKeyword: 'नमूना खबर',
      socialDescription: 'काल्पनिक नमूना खबर (परीक्षण डेटा)',
      location: 'भोपाल',
      scheduledAt,
      aiGenerated: i % 5 === 0,
      ai: i % 5 === 0 ? { model: 'sample/model', topic: 'sample topic', generatedAt: createdAt, alternativeHeadlines: [], verificationNotes: ['Sample: verify all details before publishing'] } : undefined,
      sourceReferences: [{ title: 'Sample reference (fictional)', url: 'https://example.com/sample-reference' }],
      workflow: wf,
      en,
      createdAt,
      updatedAt: at(9),
    });
    articles.push({ _id: a._id as Types.ObjectId, status, title });

    // History trail matching the status.
    const steps: [string, string, string, Types.ObjectId | undefined, number, string?][] = [['created', '', 'draft', createdBy, 0]];
    if (status !== 'draft') steps.push(['submitted', 'draft', 'submitted', createdBy, 2]);
    if (wf.reviewStartedAt) steps.push(['review_started', 'submitted', 'under_review', editor, 4]);
    if (status === 'changes_requested') steps.push(['changes_requested', 'under_review', 'changes_requested', editor, 5, String(wf.feedback)]);
    if (status === 'rejected') steps.push(['rejected', 'under_review', 'rejected', editor, 5, String(wf.feedback)]);
    if (wf.editorApprovedAt) steps.push(['editor_approved', 'under_review', 'editor_approved', editor, 6]);
    if (wf.adminApprovedAt) steps.push(['admin_approved', 'editor_approved', 'admin_approved', approver, 8]);
    if (status === 'scheduled') steps.push(['scheduled', 'admin_approved', 'scheduled', approver, 9]);
    if (status === 'archived') steps.push(['archived', 'admin_approved', 'archived', approver, 9]);
    await ArticleHistoryModel.insertMany(
      steps.map(([action, fromStatus, toStatus, actor, h, note]) => ({ ...T, article: a._id, action, fromStatus, toStatus, actor, note: note || '', createdAt: at(h) })),
      { ordered: false },
    ).catch(() => undefined); // tolerate a history action name this schema version doesn't know

    if (scheduledAt) await ScheduledJobModel.create({ ...T, article: a._id, runAt: scheduledAt, status: 'pending', active: true, createdBy: approver });
  }

  // Article views over the last 60 days with uneven popularity (for charts and "most viewed").
  const views: Record<string, unknown>[] = [];
  const pageviews: Record<string, unknown>[] = [];
  const devices = ['mobile', 'mobile', 'mobile', 'desktop', 'tablet'] as const;
  const refs = ['', '', 'google.com', 'facebook.com', 'x.com', 'whatsapp.com'];
  articles.forEach((a, idx) => {
    const popularity = Math.max(3, Math.round(180 / (idx + 1.5)));
    const visitors = Array.from({ length: Math.ceil(popularity / 2) }, (_, k) => sha256(`test-visitor-${idx}-${k}`).slice(0, 32));
    let total = 0;
    let unique = 0;
    let last: Date | undefined;
    const seen = new Set<string>();
    for (let d = 59; d >= 0; d--) {
      const n = Math.round(popularity / 20 + rand() * (popularity / 12) * (d < 7 ? 1.6 : 1));
      for (let v = 0; v < n; v++) {
        const at = new Date(Date.now() - d * 86400000 - Math.floor(rand() * 86400000));
        const visitorHash = pick(visitors);
        const isUnique = !seen.has(visitorHash);
        seen.add(visitorHash);
        views.push({ ...T, article: a._id, visitorHash, day: istDay(at), at, unique: isUnique, newVisitor: isUnique && rand() < 0.5, referrerHost: pick(refs), device: pick(devices), lang: rand() < 0.85 ? 'hi' : 'en' });
        total += 1;
        if (isUnique) unique += 1;
        if (!last || at > last) last = at;
      }
    }
    void ArticleModel.updateOne({ _id: a._id }, { $set: { views: total, uniqueViews: unique, lastViewedAt: last } }).exec();
  });
  for (let d = 59; d >= 0; d--) {
    const n = 30 + Math.round(rand() * 40) + (d % 7 === 0 ? 25 : 0);
    for (let v = 0; v < n; v++) {
      const at = new Date(Date.now() - d * 86400000 - Math.floor(rand() * 86400000));
      pageviews.push({ ...T, type: 'pageview', path: pick(['/hi', '/hi/latest', '/hi/category/bhopal', '/en', '/hi/category/rajniti', '/hi/submit-news']), visitorHash: sha256(`test-pv-${d}-${v % 25}`).slice(0, 32), day: istDay(at), at, newVisitor: rand() < 0.4, referrerHost: pick(refs), device: pick(devices), lang: rand() < 0.85 ? 'hi' : 'en' });
    }
  }
  await ArticleViewModel.insertMany(views);
  await AnalyticsEventModel.insertMany(pageviews);
  // Let the counter updates above finish.
  await new Promise((r) => setTimeout(r, 300));
  await Promise.all(
    articles.map(async (a) => {
      const agg = await ArticleViewModel.aggregate([{ $match: { article: a._id } }, { $group: { _id: null, n: { $sum: 1 }, u: { $sum: { $cond: ['$unique', 1, 0] } }, last: { $max: '$at' } } }]);
      if (agg[0]) await ArticleModel.updateOne({ _id: a._id }, { $set: { views: agg[0].n, uniqueViews: agg[0].u, lastViewedAt: agg[0].last } });
    }),
  );

  // Public submissions with moderation reports.
  for (let i = 0; i < SUBMISSIONS.length; i++) {
    const s = SUBMISSIONS[i];
    const createdAt = days(1 + i * 2);
    const code = `DLTEST${String(i + 1).padStart(4, '0')}`.slice(0, 10);
    const history: { status: string; at: Date; note: string; by?: unknown }[] = [
      { status: 'submitted', at: createdAt, note: '' },
      { status: 'ai_pending', at: new Date(createdAt.getTime() + 1000), note: '' },
      { status: 'under_review', at: new Date(createdAt.getTime() + 60000), note: `Sample screening: ${s.outcome}` },
    ];
    if (s.status !== 'under_review') history.push({ status: s.status, at: new Date(createdAt.getTime() + 86400000), note: s.message || '', by: users.editor[0] ?? realAdmin?._id });
    const sub = await PublicSubmissionModel.create({
      ...T,
      trackingCode: code,
      trackingTokenHash: sha256(crypto.randomBytes(24).toString('base64url')),
      name: `नमूना पाठक ${i + 1}`,
      mobile: `90000000${String(10 + i)}`,
      email: `test.reader${i + 1}@example.com`,
      headline: s.headline,
      category: catIds[pick(['bhopal', 'madhya-pradesh', 'shiksha'])],
      district: s.district,
      description: `${s.headline.replace('नमूना सूचना: ', '')} — यह एक काल्पनिक पाठक सूचना है, जिसे समीक्षा कतार परखने के लिए बनाया गया है। ${DISCLAIMER_HI}`,
      links: i % 3 === 0 ? ['https://example.com/sample-link'] : [],
      sourceInfo: 'नमूना स्रोत (काल्पनिक)',
      consent: { accepted: true, at: createdAt, text: 'Sample consent (test data)' },
      status: s.status,
      statusHistory: history,
      publicMessage: s.message || '',
      riskScore: s.risk === 'high' ? 82 : s.risk === 'medium' ? 45 : 12,
      riskLevel: s.risk,
      needsVerification: s.risk !== 'low',
      reviewedBy: s.status === 'under_review' ? undefined : users.editor[0] ?? realAdmin?._id,
      reviewedAt: s.status === 'under_review' ? undefined : new Date(createdAt.getTime() + 86400000),
      createdAt,
      updatedAt: new Date(createdAt.getTime() + 86400000),
    });
    const report = await ModerationReportModel.create({
      ...T,
      submission: sub._id,
      engine: i % 2 ? 'rules' : 'ai',
      model: i % 2 ? '' : 'sample/model',
      riskScore: sub.riskScore ?? undefined,
      outcome: s.outcome,
      issues: s.risk === 'high' ? [{ type: 'other', severity: 'high', detail: 'Sample: allegation without evidence' }] : [],
      verificationWarnings: ['Sample: confirm details with the local office'],
      recommendedAction: s.risk === 'high' ? 'Sample: independent verification required' : 'Sample: routine review',
      summary: 'Sample moderation summary (test data).',
    });
    await PublicSubmissionModel.updateOne({ _id: sub._id }, { $set: { moderation: report._id } });
  }

  // Newsletter subscribers (reserved example.com addresses; excluded from sending).
  await NewsletterSubscriberModel.insertMany(
    Array.from({ length: 12 }, (_, i) => {
      const status = i < 7 ? 'active' : i < 10 ? 'pending' : 'unsubscribed';
      const at = days(3 + i * 4);
      return {
        ...T,
        email: `test.subscriber${String(i + 1).padStart(2, '0')}@example.com`,
        name: `Test Subscriber ${i + 1}`,
        language: i % 4 === 0 ? 'en' : 'hi',
        status,
        confirmedAt: status === 'pending' ? undefined : at,
        unsubscribedAt: status === 'unsubscribed' ? days(1) : undefined,
        consent: { at, text: 'Sample consent (test data)', source: 'seed:dev' },
        createdAt: at,
      };
    }),
  );

  // AI usage logs.
  const aiActions = ['generate_article', 'regenerate_field', 'translate_article', 'moderate_submission'] as const;
  await AIUsageLogModel.insertMany(
    Array.from({ length: 16 }, (_, i) => ({
      ...T,
      user: users.reporter[i % Math.max(1, users.reporter.length)] ?? realAdmin?._id,
      action: aiActions[i % aiActions.length],
      model: 'sample/model',
      promptTokens: 400 + i * 37,
      completionTokens: 600 + i * 51,
      totalTokens: 1000 + i * 88,
      durationMs: 2500 + i * 300,
      success: i % 7 !== 6,
      errorCode: i % 7 === 6 ? 'SAMPLE_TIMEOUT' : '',
      createdAt: days(i * 3),
    })),
  );

  // A few notifications for the real super admin (so the bell shows something), marked as test data.
  if (realAdmin) {
    const pending = articles.filter((a) => a.status === 'editor_approved').slice(0, 2);
    await NotificationModel.insertMany([
      ...pending.map((a) => ({ ...T, user: realAdmin._id, type: 'article_editor_approved', title: 'Sample: article ready for final approval', message: 'Test data notification', article: a._id, link: `/news/edit/${a._id}` })),
      { ...T, user: realAdmin._id, type: 'submission_new', title: 'Sample: new public submission awaiting review', message: 'Test data notification', link: '/submissions' },
    ]);
  }

  if (credentialsFile) {
    fs.mkdirSync(path.dirname(credentialsFile), { recursive: true });
    fs.writeFileSync(
      credentialsFile,
      `Sample employee accounts created by npm run seed:dev (development only).\nPassword for all of them: ${password}\n\n${createdUsers.join('\n')}\n`,
      { mode: 0o600 },
    );
  }

  console.log('Sample data inserted (all marked isTestData):');
  console.log(`  employees ${createdUsers.length} (${createdUsers.map((u) => u.split(': ')[1]).join(', ') || 'already present'})`);
  console.log(`  categories created ${createdCats.length}${createdCats.length ? ` (${createdCats.join(', ')}; hidden from public navigation)` : ''}`);
  console.log(`  articles ${articles.length} (12 Hindi-only, 8 bilingual; none published)`);
  console.log(`  submissions ${SUBMISSIONS.length}, subscribers 12, AI logs 16, article views ${views.length}, page views ${pageviews.length}`);
  if (createdUsers.length) {
    console.log(
      credentialsFile
        ? `  employee password saved to backend/.data/seed-credentials.txt (not printed)`
        : '  employee password: the value of SEED_USER_PASSWORD',
    );
  }
}

async function ask(q: string) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<string>((resolve) => rl.question(q, (a) => (rl.close(), resolve(a.trim()))));
}

async function seedClear() {
  const where = assertSafeTarget();
  await connectDatabase();
  const counts: string[] = [];
  for (const [label, model] of TEST_DATA_MODELS) {
    const n = await (model as unknown as { countDocuments: (f: object) => Promise<number> }).countDocuments({ isTestData: true });
    if (n) counts.push(`${label}: ${n}`);
  }
  if (!counts.length) {
    console.log('No sample data found. Nothing to remove.');
    return;
  }
  console.log(`Database: ${where}\nSample records (isTestData: true) that will be deleted:\n  ${counts.join('\n  ')}\nReal records are not affected.`);
  if (!has('--yes')) {
    if (!process.stdin.isTTY) throw new Error('No terminal to confirm. Re-run with --yes to confirm deletion of the sample data.');
    const answer = await ask('Type DELETE TEST DATA to confirm: ');
    if (answer !== 'DELETE TEST DATA') {
      console.log('Cancelled. Nothing was deleted.');
      return;
    }
  }
  const removed = await clearTestData();
  console.log('Deleted:', Object.entries(removed).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', '));
  const credentialsFile = path.resolve(__dirname, '..', '..', '.data', 'seed-credentials.txt');
  if (fs.existsSync(credentialsFile)) fs.unlinkSync(credentialsFile);
}

if (require.main === module) {
  (has('--clear') ? seedClear() : seedDev())
    .catch((err) => {
      console.error(`seed failed: ${(err as Error).message}`);
      process.exitCode = 1;
    })
    .finally(() => disconnectDatabase().then(() => process.exit(process.exitCode ?? 0)));
}
