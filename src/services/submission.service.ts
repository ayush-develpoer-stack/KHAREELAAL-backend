import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { env } from '../config/env';
import { CategoryModel, PublicSubmissionModel, type SubmissionStatus } from '../models';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';
import { privacyHash, randomToken, sha256, timingSafeEqualStr } from '../utils/privacy';
import { buildPaginationMeta } from '../utils/response';
import { blocksToDoc } from '../utils/richText';
import { escapeRegex } from '../utils/slug';
import { createArticle } from './article.service';
import { uploadImageBuffer } from './cloudinary.service';
import { emailLayout, escapeHtml, sendEmailQuietly } from './email.service';
import { moderateSubmission } from './moderation.service';
import { notifyPermission } from './notification.service';
import type { WorkflowActor } from './publish.service';
import { hasPermission } from './rbac.service';
import { getSettings } from './settings.service';

/** Same IP may submit at most this many tips per day (on top of the per-hour rate limiter). */
const MAX_PER_IP_PER_DAY = 10;
/** Honest humans need more than this to fill the form; bots usually don't wait. */
const MIN_FILL_SECONDS = 5;

export const CONSENT_TEXT =
  'मैं पुष्टि करता/करती हूँ कि दी गई जानकारी मेरी जानकारी के अनुसार सही है, मेरे पास छवियाँ साझा करने का अधिकार है, और मैं सहमत हूँ कि संपादकीय टीम इसे जाँचकर संपादित या अस्वीकार कर सकती है।';

export const PUBLIC_STATUS_LABELS: Record<SubmissionStatus, { hi: string; en: string }> = {
  submitted: { hi: 'प्राप्त हुई', en: 'Received' },
  ai_pending: { hi: 'प्रारंभिक जाँच जारी', en: 'Initial screening' },
  under_review: { hi: 'संपादकीय समीक्षा में', en: 'Under editorial review' },
  changes_required: { hi: 'जानकारी/सुधार आवश्यक', en: 'Changes required' },
  approved: { hi: 'स्वीकृत', en: 'Approved' },
  rejected: { hi: 'अस्वीकृत', en: 'Not accepted' },
  published: { hi: 'प्रकाशित', en: 'Published' },
};

function newTrackingCode(): string {
  // KL (KHAREELAAL) + 8 characters from an unambiguous alphabet (no 0/O, 1/I).
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  return `KL${[...bytes].map((b) => alphabet[b % alphabet.length]).join('')}`;
}

function siteUrl() {
  return env.frontendOrigins[0] || 'http://localhost:3000';
}

function trackingUrl(code: string, token: string) {
  return `${siteUrl()}/hi/submit-news/track?code=${encodeURIComponent(code)}&token=${encodeURIComponent(token)}`;
}

async function emailSubmitter(sub: { email?: string | null; name: string; trackingCode: string; headline: string }, subject: string, paragraphs: string[]) {
  if (!sub.email) return;
  const settings = await getSettings().catch(() => null);
  const siteName = settings?.siteName || env.NEWSLETTER_FROM_NAME;
  sendEmailQuietly({
    to: sub.email,
    subject: `${subject} — ${sub.trackingCode}`,
    html: emailLayout({
      title: subject,
      siteName,
      siteUrl: siteUrl(),
      bodyHtml: [`<p>नमस्ते ${escapeHtml(sub.name)},</p>`, `<p><strong>${escapeHtml(sub.headline)}</strong></p>`, ...paragraphs].join(''),
      footerHtml: `ट्रैकिंग कोड: <strong>${escapeHtml(sub.trackingCode)}</strong>. यह ईमेल आपके द्वारा भेजी गई खबर के बारे में है।`,
    }),
  });
}

/* ----------------------------------------------------------------------------
 * Public: create, track, resubmit
 * ------------------------------------------------------------------------- */

export interface SubmissionInput {
  name: string;
  mobile: string;
  email?: string;
  headline: string;
  category?: string;
  district?: string;
  description: string;
  links: string[];
  sourceInfo?: string;
  consent: boolean;
  website?: string; // honeypot
  startedAt?: number;
}

export async function createSubmission(input: SubmissionInput, files: Express.Multer.File[], ip: string) {
  // Spam traps. Respond like a success so bots learn nothing, but store nothing.
  const tooFast = input.startedAt && Date.now() - input.startedAt < MIN_FILL_SECONDS * 1000;
  if (input.website || tooFast) {
    logger.warn('Submission rejected by spam trap');
    return { trackingCode: newTrackingCode(), trackingToken: randomToken(), status: 'submitted' as const };
  }
  if (!input.consent) throw ApiError.badRequest('कृपया घोषणा व सहमति स्वीकार करें');

  const ipHash = privacyHash(ip || 'unknown', 'submission');
  const today = await PublicSubmissionModel.countDocuments({ ipHash, createdAt: { $gte: new Date(Date.now() - 86400_000) } });
  if (today >= MAX_PER_IP_PER_DAY) throw new ApiError(429, 'आज के लिए खबर भेजने की सीमा पूरी हो गई। कल पुनः प्रयास करें।', 'SUBMISSION_LIMIT');

  if (input.category && !(await CategoryModel.exists({ _id: input.category, isActive: true }))) {
    throw ApiError.badRequest('चयनित श्रेणी मौजूद नहीं है');
  }
  if (files.length && !env.cloudinaryConfigured && !env.localUploadsEnabled) {
    throw ApiError.unavailable('अभी छवि अपलोड उपलब्ध नहीं है। कृपया छवियों के बिना भेजें या बाद में प्रयास करें।', 'UPLOADS_UNAVAILABLE');
  }
  const images = [];
  for (const file of files) {
    const img = await uploadImageBuffer(file.buffer, { folder: 'submissions' });
    images.push({ url: img.url, publicId: img.publicId, width: img.width, height: img.height, bytes: img.bytes });
  }

  const token = randomToken(24);
  let trackingCode = newTrackingCode();
  while (await PublicSubmissionModel.exists({ trackingCode })) trackingCode = newTrackingCode();
  const now = new Date();
  const sub = await PublicSubmissionModel.create({
    trackingCode,
    trackingTokenHash: sha256(token),
    name: input.name,
    mobile: input.mobile,
    email: input.email || '',
    headline: input.headline,
    category: input.category || undefined,
    district: input.district || '',
    description: input.description,
    images,
    links: input.links,
    sourceInfo: input.sourceInfo || '',
    consent: { accepted: true, at: now, text: CONSENT_TEXT },
    status: 'ai_pending',
    statusHistory: [
      { status: 'submitted', at: now },
      { status: 'ai_pending', at: now },
    ],
    ipHash,
  });

  runModerationInBackground(String(sub._id), true);
  await emailSubmitter(sub, 'आपकी खबर हमें मिल गई है', [
    '<p>धन्यवाद! हमारी संपादकीय टीम आपकी भेजी जानकारी की जाँच करेगी। जाँच के बिना कोई भी खबर प्रकाशित नहीं की जाती।</p>',
    `<p><a href="${escapeHtml(trackingUrl(trackingCode, token))}">यहाँ क्लिक करके स्थिति देखें</a></p>`,
  ]);
  return { trackingCode, trackingToken: token, status: sub.status };
}

/** Moderation runs after the response is sent, then the review team is notified. */
function runModerationInBackground(id: string, isNew: boolean) {
  setImmediate(async () => {
    try {
      const outcome = await moderateSubmission(id);
      const sub = await PublicSubmissionModel.findById(id).select('headline').lean();
      if (!sub) return;
      const high = outcome?.needsVerification;
      await notifyPermission('submissions.view', {
        type: 'submission.new',
        title: high ? '⚠ High risk: new reader submission (extra verification required)' : isNew ? 'New reader submission for review' : 'Reader resubmitted a story after corrections',
        message: sub.headline,
        link: `/submissions/${id}`,
        submission: id,
      });
    } catch (err) {
      logger.error(`Moderation of submission ${id} failed`, err);
      // Never leave a submission stuck in screening: move it to human review.
      await PublicSubmissionModel.updateOne(
        { _id: id, status: 'ai_pending' },
        { $set: { status: 'under_review', riskLevel: 'unknown' }, $push: { statusHistory: { status: 'under_review', at: new Date(), note: 'Screening failed' } } },
      ).catch(() => undefined);
    }
  });
}

async function findByTracking(code: string, token: string) {
  const sub = await PublicSubmissionModel.findOne({ trackingCode: code.trim().toUpperCase() }).select('+trackingTokenHash');
  // Same answer for "no such code" and "wrong token": nothing to enumerate.
  if (!sub || !timingSafeEqualStr(sub.trackingTokenHash, sha256(token))) throw ApiError.notFound('ट्रैकिंग कोड या टोकन गलत है');
  return sub;
}

export async function getTracking(code: string, token: string) {
  const sub = await findByTracking(code, token);
  return {
    trackingCode: sub.trackingCode,
    headline: sub.headline,
    status: sub.status,
    statusLabel: PUBLIC_STATUS_LABELS[sub.status as SubmissionStatus],
    publicMessage: sub.publicMessage,
    submittedAt: sub.createdAt,
    updatedAt: sub.updatedAt,
    timeline: sub.statusHistory.map((h) => ({ status: h.status, label: PUBLIC_STATUS_LABELS[h.status as SubmissionStatus], at: h.at })),
    canResubmit: sub.status === 'changes_required',
    description: sub.status === 'changes_required' ? sub.description : undefined,
    sourceInfo: sub.status === 'changes_required' ? sub.sourceInfo : undefined,
    links: sub.status === 'changes_required' ? sub.links : undefined,
  };
}

export async function resubmit(code: string, token: string, input: { description: string; sourceInfo?: string; links: string[] }) {
  const sub = await findByTracking(code, token);
  if (sub.status !== 'changes_required') throw ApiError.conflict('इस खबर में अभी बदलाव नहीं किए जा सकते', 'NOT_EDITABLE');
  if (sub.resubmissions >= 5) throw ApiError.conflict('इस खबर को बहुत बार दोबारा भेजा जा चुका है', 'TOO_MANY_RESUBMISSIONS');
  sub.description = input.description;
  sub.sourceInfo = input.sourceInfo || '';
  sub.links = input.links;
  sub.resubmissions += 1;
  sub.status = 'ai_pending';
  sub.statusHistory.push({ status: 'ai_pending', at: new Date(), note: 'Resubmitted after corrections' } as any);
  await sub.save();
  runModerationInBackground(String(sub._id), false);
  return getTracking(code, token);
}

/* ----------------------------------------------------------------------------
 * Dashboard
 * ------------------------------------------------------------------------- */

export interface SubmissionListQuery {
  page?: number;
  limit?: number;
  status?: SubmissionStatus;
  risk?: 'low' | 'medium' | 'high' | 'unknown';
  needsVerification?: boolean;
  q?: string;
}

export async function listSubmissions(query: SubmissionListQuery) {
  const page = query.page || 1;
  const limit = Math.min(query.limit || 20, 100);
  const filter: Record<string, unknown> = {};
  if (query.status) filter.status = query.status;
  if (query.risk) filter.riskLevel = query.risk;
  if (query.needsVerification !== undefined) filter.needsVerification = query.needsVerification;
  if (query.q) {
    const rx = { $regex: escapeRegex(query.q), $options: 'i' };
    filter.$or = [{ headline: rx }, { trackingCode: rx }, { district: rx }, { name: rx }];
  }
  const [items, total, counts] = await Promise.all([
    PublicSubmissionModel.find(filter)
      .select('trackingCode headline name district category status riskScore riskLevel needsVerification images createdAt convertedArticle isTestData')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('category', 'name')
      .lean(),
    PublicSubmissionModel.countDocuments(filter),
    PublicSubmissionModel.aggregate<{ _id: string; count: number }>([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
  ]);
  return { items, meta: buildPaginationMeta(page, limit, total), counts: Object.fromEntries(counts.map((c) => [c._id, c.count])) };
}

export async function getSubmission(id: string) {
  const sub = await PublicSubmissionModel.findById(id)
    .populate('category', 'name slug')
    .populate('moderation')
    .populate('duplicateOf', 'trackingCode headline status createdAt')
    .populate('reviewedBy', 'name')
    .populate('statusHistory.by', 'name')
    .populate('convertedArticle', 'title status slug')
    .lean();
  if (!sub) throw ApiError.notFound('Submission not found');
  return sub;
}

async function setStatus(
  id: string,
  actor: WorkflowActor,
  to: SubmissionStatus,
  opts: { note?: string; publicMessage?: string; allowedFrom: SubmissionStatus[] },
) {
  const sub = await PublicSubmissionModel.findById(id);
  if (!sub) throw ApiError.notFound('Submission not found');
  if (!opts.allowedFrom.includes(sub.status as SubmissionStatus)) {
    throw ApiError.conflict(`This action is not allowed in the current status (${PUBLIC_STATUS_LABELS[sub.status as SubmissionStatus].en})`, 'INVALID_TRANSITION');
  }
  sub.status = to;
  if (opts.publicMessage !== undefined) sub.publicMessage = opts.publicMessage;
  sub.reviewedBy = new Types.ObjectId(actor.id);
  sub.reviewedAt = new Date();
  sub.statusHistory.push({ status: to, at: new Date(), by: actor.id, note: opts.note || '' } as any);
  await sub.save();
  return sub;
}

const REVIEWABLE: SubmissionStatus[] = ['under_review', 'ai_pending', 'submitted', 'changes_required'];

export async function approveSubmission(id: string, actor: WorkflowActor, input: { note?: string; publicMessage?: string; verified?: boolean }) {
  const current = await PublicSubmissionModel.findById(id).select('needsVerification').lean();
  if (current?.needsVerification && !input.verified) {
    throw ApiError.conflict('This is a high-risk submission. Before approving, confirm that you have independently verified the facts.', 'VERIFICATION_REQUIRED');
  }
  const sub = await setStatus(id, actor, 'approved', {
    note: input.note,
    publicMessage: input.publicMessage ?? 'आपकी खबर संपादकीय टीम ने स्वीकार कर ली है। प्रकाशन से पहले इसे संपादित किया जा सकता है।',
    allowedFrom: REVIEWABLE,
  });
  await emailSubmitter(sub, 'आपकी खबर स्वीकृत हुई', [`<p>${escapeHtml(sub.publicMessage)}</p>`]);
  return getSubmission(id);
}

export async function rejectSubmission(id: string, actor: WorkflowActor, input: { reason: string; publicMessage?: string }) {
  const sub = await setStatus(id, actor, 'rejected', {
    note: input.reason,
    publicMessage: input.publicMessage ?? 'संपादकीय जाँच के बाद यह खबर स्वीकार नहीं की जा सकी।',
    allowedFrom: [...REVIEWABLE, 'approved'],
  });
  await emailSubmitter(sub, 'आपकी खबर के बारे में अपडेट', [`<p>${escapeHtml(sub.publicMessage)}</p>`]);
  return getSubmission(id);
}

export async function requestSubmissionChanges(id: string, actor: WorkflowActor, input: { message: string }) {
  const sub = await PublicSubmissionModel.findById(id).select('+trackingTokenHash');
  if (!sub) throw ApiError.notFound('Submission not found');
  await setStatus(id, actor, 'changes_required', { note: input.message, publicMessage: input.message, allowedFrom: ['under_review', 'ai_pending', 'submitted'] });
  await emailSubmitter(sub, 'आपकी खबर में जानकारी/सुधार आवश्यक', [
    `<p>${escapeHtml(input.message)}</p>`,
    '<p>कृपया अपने ट्रैकिंग लिंक से (जो खबर भेजते समय दिखाया गया था) आवश्यक जानकारी जोड़कर दोबारा भेजें।</p>',
  ]);
  return getSubmission(id);
}

export async function updateNotes(id: string, notes: string) {
  const sub = await PublicSubmissionModel.findByIdAndUpdate(id, { $set: { adminNotes: notes } }, { returnDocument: 'after' });
  if (!sub) throw ApiError.notFound('Submission not found');
  return getSubmission(id);
}

/** Creates a draft article from an approved submission. It then follows the normal editorial workflow. */
export async function convertToArticle(id: string, actor: WorkflowActor, input: { category?: string }) {
  if (!hasPermission(actor.permissions, 'articles.create')) throw ApiError.forbidden();
  const sub = await PublicSubmissionModel.findById(id);
  if (!sub) throw ApiError.notFound('Submission not found');
  if (sub.status !== 'approved') throw ApiError.conflict('Approve the submission first, then create the article', 'NOT_APPROVED');
  if (sub.convertedArticle) throw ApiError.conflict('An article has already been created from this submission', 'ALREADY_CONVERTED');
  const category = input.category || (sub.category ? String(sub.category) : '');
  if (!category) throw ApiError.badRequest('Choose a category for the article');

  const paragraphs = sub.description.split(/\n{2,}|\r?\n/).map((t) => t.trim()).filter(Boolean);
  const first = sub.images[0];
  const article = await createArticle(
    {
      title: sub.headline.length >= 5 ? sub.headline : `${sub.headline} (पाठक की खबर)`,
      category,
      location: sub.district || '',
      content: blocksToDoc(paragraphs.map((text) => ({ type: 'paragraph', text }))),
      featuredImage: first ? { url: first.url, publicId: first.publicId, width: first.width, height: first.height, alt: sub.headline.slice(0, 250), caption: '', credit: 'पाठक द्वारा भेजी गई' } : undefined,
      sourceReferences: sub.links.map((url) => ({ title: 'पाठक द्वारा दिया गया लिंक', url })),
    },
    actor,
    { sourceSubmission: sub._id },
  );
  sub.convertedArticle = article._id as any;
  sub.statusHistory.push({ status: 'approved', at: new Date(), by: actor.id, note: 'Article draft created' } as any);
  await sub.save();
  return { article, submission: await getSubmission(id) };
}
