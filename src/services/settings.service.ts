import { WebsiteSettingsModel } from '../models';

let cache: { value: any; expires: number } | null = null;
const TTL_MS = 30_000;

export async function getSettings() {
  if (cache && cache.expires > Date.now()) return cache.value;
  const doc = await WebsiteSettingsModel.findOneAndUpdate(
    { key: 'site' },
    { $setOnInsert: { key: 'site' } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );
  // Hydrate (not lean) so schema defaults fill fields added after this document was created,
  // e.g. taglineEnglish; nothing is written back.
  const value = doc ? doc.toObject() : doc;
  cache = { value, expires: Date.now() + TTL_MS };
  return value;
}

/** Deep-merge nested objects (seo, socialLinks) so partial updates don't wipe sibling fields. */
function flatten(obj: Record<string, unknown>, prefix = '', out: Record<string, unknown> = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    const isPlainObject = v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
    // Image objects (logo, defaultOgImage) are replaced whole.
    if (isPlainObject && !['logo', 'seo.defaultOgImage'].includes(key)) flatten(v as Record<string, unknown>, key, out);
    else out[key] = v;
  }
  return out;
}

const valueAt = (obj: Record<string, unknown>, dotted: string) => dotted.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);

export async function updateSettings(input: Record<string, unknown>) {
  const current = await getSettings(); // ensure the singleton exists
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  delete input.sampleFields; // maintained here only
  for (const [k, v] of Object.entries(flatten(input))) {
    if (v === null) $unset[k] = '';
    else if (v !== undefined) $set[k] = v;
  }
  // A sample field becomes "real" once an admin saves a different value (or clears it).
  const samples: string[] = current?.sampleFields || [];
  if (samples.length) {
    const left = samples.filter((f) => !(f in $unset) && !(f in $set && $set[f] !== valueAt(current, f)));
    if (left.length !== samples.length) $set.sampleFields = left;
  }
  const doc = await WebsiteSettingsModel.findOneAndUpdate(
    { key: 'site' },
    { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  cache = null;
  return doc;
}

/** Only fields that are safe and useful for the public site. */
export async function getPublicSettings() {
  const s = await getSettings();
  return {
    siteName: s.siteName,
    siteNameEnglish: s.siteNameEnglish,
    tagline: s.tagline,
    taglineEnglish: s.taglineEnglish,
    description: s.description,
    descriptionEnglish: s.descriptionEnglish,
    logo: s.logo,
    dateline: s.dateline,
    contactEmail: s.contactEmail,
    contactPhone: s.contactPhone,
    address: s.address,
    editorName: s.editorName,
    aboutText: s.aboutText,
    footerText: s.footerText,
    socialLinks: s.socialLinks,
    seo: s.seo,
    breakingTickerEnabled: s.breakingTickerEnabled,
    articlesPerPage: s.articlesPerPage,
    updatedAt: s.updatedAt,
  };
}

export function clearSettingsCache() {
  cache = null;
}
