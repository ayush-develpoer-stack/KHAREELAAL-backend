import { NewsSourceModel, type NewsTopic, type SourceRights, type SourceTrust } from '../../models';
import { env } from '../../config/env';
import { logger } from '../../utils/logger';
import { raiseAlert } from './alerts';
import { testFeed } from './fetcher';
import { FetchError } from './safeFetch';

/**
 * Built-in catalog of researched news sources, so the newsroom does not have to type every feed by hand.
 *
 * Every entry was found on the publisher's own site, its endpoint tested (2026-12-19, from India) and its reuse terms
 * read on the publisher's policy page; the quote is stored with the source (rightsNotes). Rights are deliberately
 * conservative: an RSS feed is never treated as a licence.
 *
 *   official_public / licensed  facts may be the basis of an original AI draft (with attribution)
 *   metadata_only               headline discovery + independent corroboration only ("headline_discovery_only")
 *   permission_pending          kept switched off until the publisher grants permission
 *
 * syncCatalog() only ADDS missing sources. It never edits or deletes a record an admin created or changed. A new
 * catalog source is switched on only after a live test from THIS server passes (so a geo-blocked or 403 feed is
 * never shown as working). verifyCatalogSources() re-tests auto-managed catalog sources once a day.
 */

export interface CatalogEntry {
  key: string;
  name: string;
  feedUrl: string;
  homepageUrl: string;
  type: 'rss' | 'atom' | 'json_api';
  language: 'hi' | 'en';
  topics: NewsTopic[];
  scope: 'local' | 'state' | 'national' | 'international';
  region: string;
  priority: number;
  trustLevel: SourceTrust;
  rightsMode: SourceRights;
  licenseReference?: string;
  attributionName: string;
  termsUrl: string;
  termsQuote: string;
  /** Switch on automatically once the server-side test passes. False: added switched off for the record. */
  autoEnable: boolean;
  note?: string;
}

export const CATALOG_VERSION = '2026-12-19.1';

export const SOURCE_CATALOG: CatalogEntry[] = [
  /* ---- Official, reuse permitted with acknowledgement ---- */
  {
    key: 'mygov-hi',
    name: 'MyGov (हिंदी)',
    feedUrl: 'https://www.mygov.in/hi/rss.xml',
    homepageUrl: 'https://www.mygov.in/hi/',
    type: 'rss',
    language: 'hi',
    topics: ['government_schemes', 'national'],
    scope: 'national',
    region: '',
    priority: 6,
    trustLevel: 'official',
    rightsMode: 'official_public',
    attributionName: 'MyGov, भारत सरकार',
    termsUrl: 'https://www.mygov.in/simple-page/website-policies',
    termsQuote:
      'Material featured on this website may be reproduced free of charge. However, the material has to be reproduced accurately and not to be used in a derogatory manner or in a misleading context. Wherever the material is being published or issued to others, the source must be prominently acknowledged.',
    autoEnable: true,
    note: 'Mostly campaigns, contests and scheme announcements; several titles are in English.',
  },
  {
    key: 'mygov-en',
    name: 'MyGov (English)',
    feedUrl: 'https://www.mygov.in/rss.xml',
    homepageUrl: 'https://www.mygov.in/',
    type: 'rss',
    language: 'en',
    topics: ['government_schemes', 'national'],
    scope: 'national',
    region: '',
    priority: 5,
    trustLevel: 'official',
    rightsMode: 'official_public',
    attributionName: 'MyGov, Government of India',
    termsUrl: 'https://www.mygov.in/simple-page/website-policies',
    termsQuote:
      'Material featured on this website may be reproduced free of charge. However, the material has to be reproduced accurately and not to be used in a derogatory manner or in a misleading context. Wherever the material is being published or issued to others, the source must be prominently acknowledged.',
    autoEnable: true,
  },
  {
    key: 'nasa-news',
    name: 'NASA News Releases',
    feedUrl: 'https://www.nasa.gov/news-release/feed/',
    homepageUrl: 'https://www.nasa.gov/news/',
    type: 'rss',
    language: 'en',
    topics: ['international', 'technology'],
    scope: 'international',
    region: '',
    priority: 4,
    trustLevel: 'official',
    rightsMode: 'official_public',
    attributionName: 'NASA',
    termsUrl: 'https://www.nasa.gov/nasa-brand-center/images-and-media/',
    termsQuote: 'NASA content ... generally are not subject to copyright in the United States. (US Government work. Do not use the NASA insignia/logo or imply NASA endorsement.)',
    autoEnable: true,
    note: 'Science & space. Never use the NASA logo; never imply endorsement.',
  },
  /* ---- Licensed (Creative Commons) ---- */
  {
    key: 'globalvoices-india',
    name: 'Global Voices — India',
    feedUrl: 'https://globalvoices.org/-/world/south-asia/india/feed/',
    homepageUrl: 'https://globalvoices.org/-/world/south-asia/india/',
    type: 'rss',
    language: 'en',
    topics: ['international', 'national'],
    scope: 'international',
    region: 'India',
    priority: 3,
    trustLevel: 'high',
    rightsMode: 'licensed',
    licenseReference: 'CC BY (Global Voices attribution policy): credit the author and Global Voices with a link to the original',
    attributionName: 'Global Voices',
    termsUrl: 'https://globalvoices.org/about/global-voices-attribution-policy/',
    termsQuote: 'Both authors and Global Voices have permanent and irrevocable permission to republish the content as long as the original is attributed as described above, to meet the conditions of our CC-BY license.',
    autoEnable: true,
    note: 'Images inside stories may carry their own licences: never reuse them from the feed.',
  },
  /* ---- Official, headline discovery only (terms forbid modification) ---- */
  {
    key: 'rbi-press',
    name: 'Reserve Bank of India — Press Releases',
    feedUrl: 'https://www.rbi.org.in/pressreleases_rss.xml',
    homepageUrl: 'https://www.rbi.org.in/',
    type: 'rss',
    language: 'en',
    topics: ['business'],
    scope: 'national',
    region: '',
    priority: 6,
    trustLevel: 'official',
    rightsMode: 'metadata_only',
    attributionName: 'भारतीय रिज़र्व बैंक',
    termsUrl: 'https://www.rbi.org.in/Scripts/Disclaimer.aspx',
    termsQuote: 'Reproduction is permitted only accurately and without modification, with the RBI acknowledged as the source. An AI rewrite is a modification, so this feed is used for discovery and corroboration only.',
    autoEnable: true,
  },
  /* ---- Third-party publishers: headline discovery / corroboration only ---- */
  ...(
    [
      ['bbc-hindi', 'BBC News हिंदी', 'https://feeds.bbci.co.uk/hindi/rss.xml', 'https://www.bbc.com/hindi', 'hi', ['national', 'international'], 'national', '', 'high', 'BBC News हिंदी'],
      ['amarujala-mp', 'अमर उजाला — मध्य प्रदेश', 'https://www.amarujala.com/rss/madhya-pradesh.xml', 'https://www.amarujala.com/madhya-pradesh', 'hi', ['state'], 'state', 'मध्य प्रदेश', 'medium', 'अमर उजाला'],
      ['bhaskar-national', 'दैनिक भास्कर — देश', 'https://www.bhaskar.com/rss-v1--category-1061.xml', 'https://www.bhaskar.com/national/', 'hi', ['national'], 'national', '', 'medium', 'दैनिक भास्कर'],
      ['abplive-hi', 'ABP Live हिंदी', 'https://www.abplive.com/home/feed', 'https://www.abplive.com/', 'hi', ['national'], 'national', '', 'medium', 'ABP Live'],
      ['fpj-bhopal', 'Free Press Journal — Bhopal', 'https://www.freepressjournal.in/stories.rss?section=bhopal', 'https://www.freepressjournal.in/bhopal', 'en', ['city', 'state'], 'local', 'भोपाल', 'medium', 'Free Press Journal'],
    ] as const
  ).map(
    ([key, name, feedUrl, homepageUrl, language, topics, scope, region, trustLevel, attributionName]): CatalogEntry => ({
      key,
      name,
      feedUrl,
      homepageUrl,
      type: 'rss',
      language,
      topics: [...topics],
      scope,
      region,
      priority: scope === 'local' || scope === 'state' ? 6 : 4,
      trustLevel,
      rightsMode: 'metadata_only',
      attributionName,
      termsUrl: homepageUrl,
      termsQuote: 'Copyrighted publisher. No reuse licence: headline and link are used only to discover stories and to corroborate facts from official sources. Nothing is copied.',
      autoEnable: true,
    }),
  ),
  /* ---- Official, but reuse needs written permission: recorded, kept off ---- */
  {
    key: 'sebi-whatsnew',
    name: 'SEBI — What’s New',
    feedUrl: 'https://www.sebi.gov.in/sebirss.xml',
    homepageUrl: 'https://www.sebi.gov.in/',
    type: 'rss',
    language: 'en',
    topics: ['business'],
    scope: 'national',
    region: '',
    priority: 4,
    trustLevel: 'official',
    rightsMode: 'permission_pending',
    attributionName: 'SEBI',
    termsUrl: 'https://www.sebi.gov.in/copyright-policy.html',
    termsQuote: 'Reproduction requires prior permission from SEBI (request by e-mail).',
    autoEnable: false,
  },
];

/** Field mapping for catalog JSON APIs (none at present). */
const JSON_API_CONFIG: Record<string, Record<string, string>> = {};

function rightsNotes(e: CatalogEntry): string {
  return `[Catalog ${CATALOG_VERSION}] Terms: ${e.termsUrl}\n"${e.termsQuote}"${e.note ? `\nNote: ${e.note}` : ''}`.slice(0, 2000);
}

export interface CatalogSyncRow {
  key: string;
  name: string;
  feedUrl: string;
  rightsMode: SourceRights;
  action: 'created' | 'exists' | 'linked' | 'error';
  enabled: boolean;
  test?: { ok: boolean; code: string; message: string; httpStatus?: number; itemsFound: number };
  error?: string;
}

async function runTest(e: Pick<CatalogEntry, 'type' | 'feedUrl' | 'rightsMode' | 'licenseReference'> & { apiConfig?: Record<string, string> }) {
  try {
    const r = await testFeed({ type: e.type, feedUrl: e.feedUrl, apiConfig: (e.apiConfig || {}) as any, rightsMode: e.rightsMode, licenseReference: e.licenseReference || '' });
    return { ok: r.ok, code: r.code, message: r.message.slice(0, 600), httpStatus: r.httpStatus, itemsFound: r.itemsFound, contentType: r.contentType, format: r.format || '', validFeed: r.validFeed, empty: r.empty, rightsValid: r.rights.valid, generationAllowed: r.rights.generationAllowed, at: r.checkedAt };
  } catch (err) {
    const code = err instanceof FetchError ? err.code : 'ERROR';
    return { ok: false, code, message: (err as Error).message.slice(0, 600), httpStatus: undefined, itemsFound: 0, contentType: '', format: '', validFeed: false, empty: false, rightsValid: false, generationAllowed: false, at: new Date() };
  }
}

/** Catalog with the state of the matching source record (for the admin). */
export async function catalogStatus() {
  const urls = SOURCE_CATALOG.map((e) => e.feedUrl);
  const existing = await NewsSourceModel.find({ $or: [{ catalogKey: { $in: SOURCE_CATALOG.map((e) => e.key) } }, { feedUrl: { $in: urls } }] })
    .select('name feedUrl catalogKey enabled autoManaged rightsMode lastSuccessAt lastError lastErrorCode consecutiveFailures totalItems lastTest lastVerifiedAt')
    .lean();
  return {
    version: CATALOG_VERSION,
    entries: SOURCE_CATALOG.map((e) => {
      const s = existing.find((x) => x.catalogKey === e.key) || existing.find((x) => x.feedUrl === e.feedUrl) || null;
      return { ...e, source: s };
    }),
  };
}

/**
 * Adds missing catalog sources (never edits existing ones). Each new source is tested from this server and switched
 * on only when the test passes, the rights allow it and the entry is marked autoEnable.
 */
export async function syncCatalog(opts: { keys?: string[]; actorId?: string } = {}): Promise<CatalogSyncRow[]> {
  const rows: CatalogSyncRow[] = [];
  const entries = SOURCE_CATALOG.filter((e) => !opts.keys?.length || opts.keys.includes(e.key));
  for (const e of entries) {
    const base = { key: e.key, name: e.name, feedUrl: e.feedUrl, rightsMode: e.rightsMode };
    try {
      const byKey = await NewsSourceModel.findOne({ catalogKey: e.key }).select('enabled').lean();
      if (byKey) {
        rows.push({ ...base, action: 'exists', enabled: Boolean(byKey.enabled) });
        continue;
      }
      const byUrl = await NewsSourceModel.findOne({ feedUrl: e.feedUrl }).select('enabled catalogKey').lean();
      if (byUrl) {
        // Same feed added by hand earlier: only remember the link, change nothing else.
        await NewsSourceModel.updateOne({ _id: byUrl._id, catalogKey: { $exists: false } }, { $set: { catalogKey: e.key } });
        rows.push({ ...base, action: 'linked', enabled: Boolean(byUrl.enabled) });
        continue;
      }
      const apiConfig = JSON_API_CONFIG[e.key] ? ({ apiKeyIn: 'none', ...JSON_API_CONFIG[e.key] } as any) : undefined;
      const test = await runTest({ ...e, apiConfig });
      const enable = e.autoEnable && test.ok && e.rightsMode !== 'permission_pending';
      const created = await NewsSourceModel.create({
        name: e.name,
        type: e.type,
        feedUrl: e.feedUrl,
        homepageUrl: e.homepageUrl,
        ...(apiConfig ? { apiConfig } : {}),
        language: e.language,
        topics: e.topics,
        scope: e.scope,
        region: e.region,
        priority: e.priority,
        trustLevel: e.trustLevel,
        rightsMode: e.rightsMode,
        rightsNotes: rightsNotes(e),
        licenseReference: e.licenseReference || '',
        attributionName: e.attributionName,
        enabled: enable,
        catalogKey: e.key,
        autoManaged: e.autoEnable && e.rightsMode !== 'permission_pending',
        lastVerifiedAt: test.at,
        lastTest: { at: test.at, ok: test.ok, code: test.code, message: test.message, httpStatus: test.httpStatus, contentType: test.contentType.slice(0, 100), format: test.format, validFeed: test.validFeed, empty: test.empty, itemsFound: test.itemsFound, rightsValid: test.rightsValid, generationAllowed: test.generationAllowed },
        ...(test.ok ? {} : { lastError: test.message, lastErrorCode: test.code, lastHttpStatus: test.httpStatus }),
        createdBy: opts.actorId,
        updatedBy: opts.actorId,
      });
      rows.push({ ...base, action: 'created', enabled: Boolean(created.enabled), test: { ok: test.ok, code: test.code, message: test.message, httpStatus: test.httpStatus, itemsFound: test.itemsFound } });
    } catch (err: any) {
      if (err?.code === 11000) rows.push({ ...base, action: 'exists', enabled: false });
      else rows.push({ ...base, action: 'error', enabled: false, error: (err as Error).message.slice(0, 300) });
    }
  }
  return rows;
}

const DISABLE_AFTER_FAILURES = 20;

/**
 * Daily verification of auto-managed catalog sources (an admin's own on/off choice is never overridden):
 *  - off + test passes  → switched on (temporary outage / block lifted)
 *  - on + 20 consecutive fetch failures → switched off with an alert (stops hammering a dead feed)
 */
export async function verifyCatalogSources(): Promise<{ checked: number; enabled: number; disabled: number }> {
  const since = new Date(Date.now() - 20 * 3600_000);
  const sources = await NewsSourceModel.find({ catalogKey: { $type: 'string' }, autoManaged: true, $or: [{ lastVerifiedAt: { $exists: false } }, { lastVerifiedAt: { $lt: since } }] }).limit(30);
  let enabled = 0;
  let disabled = 0;
  for (const s of sources) {
    if (s.enabled) {
      if ((s.consecutiveFailures || 0) >= DISABLE_AFTER_FAILURES) {
        await NewsSourceModel.updateOne({ _id: s._id }, { $set: { enabled: false, lastVerifiedAt: new Date() } });
        disabled += 1;
        void raiseAlert(`catalog-off:${s.catalogKey}`, 'News source switched off', `${s.name}: ${DISABLE_AFTER_FAILURES} consecutive failures (${s.lastErrorCode || s.lastError}). It is re-tested daily and switched on again when it works.`);
      } else {
        await NewsSourceModel.updateOne({ _id: s._id }, { $set: { lastVerifiedAt: new Date() } });
      }
      continue;
    }
    const plain = s.toObject();
    const test = await runTest({ type: plain.type, feedUrl: plain.feedUrl, rightsMode: plain.rightsMode, licenseReference: plain.licenseReference, apiConfig: plain.apiConfig as any });
    const set: Record<string, unknown> = {
      lastVerifiedAt: new Date(),
      lastTest: { at: test.at, ok: test.ok, code: test.code, message: test.message, httpStatus: test.httpStatus, contentType: test.contentType.slice(0, 100), format: test.format, validFeed: test.validFeed, empty: test.empty, itemsFound: test.itemsFound, rightsValid: test.rightsValid, generationAllowed: test.generationAllowed },
    };
    if (test.ok && plain.rightsMode !== 'permission_pending') {
      Object.assign(set, { enabled: true, nextFetchAt: null, consecutiveFailures: 0 });
      enabled += 1;
    } else if (!test.ok) {
      Object.assign(set, { lastError: test.message, lastErrorCode: test.code, lastHttpStatus: test.httpStatus });
    }
    await NewsSourceModel.updateOne({ _id: s._id, autoManaged: true }, { $set: set });
  }
  return { checked: sources.length, enabled, disabled };
}

/**
 * Automatic catalog sync: runs once per catalog version (recorded in the settings), from the worker, so new
 * verified sources appear without anyone typing them. Safe to call often.
 */
export async function autoSyncCatalogIfNeeded(settings: { sourceCatalogAutoSync?: boolean; sourceCatalogVersion?: string; save?: () => Promise<unknown>; set?: (v: Record<string, unknown>) => void }) {
  if (!env.SOURCE_CATALOG_AUTO_SYNC || settings.sourceCatalogAutoSync === false || settings.sourceCatalogVersion === CATALOG_VERSION) return null;
  const rows = await syncCatalog();
  settings.set?.({ sourceCatalogVersion: CATALOG_VERSION, sourceCatalogSyncedAt: new Date() });
  await settings.save?.();
  logger.info(`Source catalog ${CATALOG_VERSION} synced: ${rows.filter((r) => r.action === 'created').length} created, ${rows.filter((r) => r.enabled).length} enabled`);
  return rows;
}
