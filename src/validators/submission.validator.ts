import { z } from 'zod';
import { SUBMISSION_STATUSES } from '../models/PublicSubmission';
import { booleanish, objectId, paginationQuery } from './common';

/** Multipart forms send strings; links may come as a newline/comma separated string or repeated fields. */
const links = z.preprocess(
  (v) => {
    const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\n,]+/) : [];
    return list.map((s) => String(s).trim()).filter(Boolean);
  },
  z.array(z.string().url('मान्य लिंक दें (https://…)').max(500).refine((u) => /^https?:\/\//i.test(u), 'केवल http/https लिंक')).max(5, 'अधिकतम 5 लिंक'),
);

const mobile = z
  .string()
  .trim()
  .transform((v) => v.replace(/[\s-]/g, ''))
  .pipe(z.string().regex(/^(\+91)?[6-9]\d{9}$/, 'मान्य 10 अंकों का मोबाइल नंबर दें'));

export const createSubmissionSchema = z.object({
  name: z.string().trim().min(2, 'पूरा नाम लिखें').max(100),
  mobile,
  email: z.union([z.literal(''), z.string().trim().toLowerCase().email('मान्य ईमेल दें').max(200)]).optional().default(''),
  headline: z.string().trim().min(10, 'शीर्षक कम से कम 10 अक्षरों का हो').max(200),
  category: z.union([z.literal(''), objectId]).optional().default(''),
  district: z.string().trim().max(100).optional().default(''),
  description: z.string().trim().min(50, 'विवरण कम से कम 50 अक्षरों का हो').max(10000),
  links: links.default([]),
  sourceInfo: z.string().trim().max(1000).optional().default(''),
  consent: z.preprocess((v) => v === true || v === 'true' || v === 'on' || v === '1', z.boolean()),
  /** Honeypot: hidden field, must stay empty. */
  website: z.string().max(200).optional().default(''),
  startedAt: z.coerce.number().int().positive().optional(),
});

export const trackQuery = z.object({
  code: z.string().trim().toUpperCase().regex(/^(KL|DL)[A-Z0-9]{8}$/, 'अमान्य ट्रैकिंग कोड'),
  token: z.string().trim().min(20).max(64),
});

export const resubmitSchema = trackQuery.extend({
  description: z.string().trim().min(50, 'विवरण कम से कम 50 अक्षरों का हो').max(10000),
  sourceInfo: z.string().trim().max(1000).optional().default(''),
  links: links.default([]),
});

export const submissionListQuery = paginationQuery.extend({
  status: z.enum(SUBMISSION_STATUSES).optional(),
  risk: z.enum(['low', 'medium', 'high', 'unknown']).optional(),
  needsVerification: booleanish.optional(),
  q: z.string().trim().max(100).optional(),
});

export const approveSubmissionSchema = z.object({
  note: z.string().trim().max(2000).optional(),
  publicMessage: z.string().trim().max(2000).optional(),
  verified: z.boolean().optional(),
});
export const rejectSubmissionSchema = z.object({
  reason: z.string().trim().min(5, 'Enter a reason').max(2000),
  publicMessage: z.string().trim().max(2000).optional(),
});
export const changesSubmissionSchema = z.object({ message: z.string().trim().min(10, 'Write a clear message for the reader').max(2000) });
export const notesSchema = z.object({ notes: z.string().trim().max(4000) });
export const convertSchema = z.object({ category: objectId.optional() });
