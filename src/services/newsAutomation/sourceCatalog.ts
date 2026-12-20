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
  /** The publisher's own images may be used as featured images (with this credit). */
  images?: { license: 'public_domain' | 'government'; credit: string };
}

export const CATALOG_VERSION = '2026-12-20.1';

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
    images: { license: 'government', credit: 'MyGov, भारत सरकार' },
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
    images: { license: 'public_domain', credit: 'NASA (public domain)' },
  },
  ...(
    [
      ['nasa-iotd', 'NASA — Image of the Day', 'https://www.nasa.gov/feeds/iotd-feed/', 'https://www.nasa.gov/image-of-the-day/', ['international', 'technology'], 'Daily NASA photo with a short caption; every item carries its image.'],
      ['nasa-science', 'NASA Science', 'https://science.nasa.gov/feed/', 'https://science.nasa.gov/', ['international', 'technology'], 'Science mission news; most items include NASA imagery.'],
      ['nasa-earth-observatory', 'NASA Earth Observatory', 'https://earthobservatory.nasa.gov/feeds/earth-observatory.rss', 'https://earthobservatory.nasa.gov/', ['international', 'technology'], 'Satellite views of weather, climate and disasters; items include satellite images.'],
    ] as const
  ).map(
    ([key, name, feedUrl, homepageUrl, topics, note]): CatalogEntry => ({
      key,
      name,
      feedUrl,
      homepageUrl,
      type: 'rss',
      language: 'en',
      topics: [...topics],
      scope: 'international',
      region: '',
      priority: 3,
      trustLevel: 'official',
      rightsMode: 'official_public',
      attributionName: 'NASA',
      termsUrl: 'https://www.nasa.gov/nasa-brand-center/images-and-media/',
      termsQuote: 'NASA content (images, audio, video, and media files used for educational or informational purposes) generally are not subject to copyright in the United States. Do not use the NASA insignia/logo or imply NASA endorsement. Third-party material credited to others (e.g. ESA) is not reused.',
      autoEnable: true,
      note: `${note} Tested 2026-12-20 (HTTP 200, valid RSS).`,
      images: { license: 'public_domain', credit: 'NASA (public domain)' },
    }),
  ),
  {
    key: 'usgs-significant-quakes',
    name: 'USGS — Significant Earthquakes (week)',
    feedUrl: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/significant_week.atom',
    homepageUrl: 'https://earthquake.usgs.gov/earthquakes/',
    type: 'atom',
    language: 'en',
    topics: ['international'],
    scope: 'international',
    region: '',
    priority: 3,
    trustLevel: 'official',
    rightsMode: 'official_public',
    attributionName: 'U.S. Geological Survey (USGS)',
    termsUrl: 'https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits',
    termsQuote: 'Most U.S. Geological Survey (USGS) information resides in the public domain and may be used without restriction. Credit the USGS as the source.',
    autoEnable: true,
    note: 'Magnitude, place and time of significant earthquakes worldwide. Tested 2026-12-20 (HTTP 200, valid Atom). Feed images are icons, so no source image is used.',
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
      /* All-India coverage (feeds tested 2026-12-19; headline + link discovery only) */
      ['amarujala-india', 'अमर उजाला — देश', 'https://www.amarujala.com/rss/india-news.xml', 'https://www.amarujala.com/india-news', 'hi', ['national'], 'national', '', 'medium', 'अमर उजाला'],
      ['amarujala-up', 'अमर उजाला — उत्तर प्रदेश', 'https://www.amarujala.com/rss/uttar-pradesh.xml', 'https://www.amarujala.com/uttar-pradesh', 'hi', ['state'], 'state', 'उत्तर प्रदेश', 'medium', 'अमर उजाला'],
      ['amarujala-rajasthan', 'अमर उजाला — राजस्थान', 'https://www.amarujala.com/rss/rajasthan.xml', 'https://www.amarujala.com/rajasthan', 'hi', ['state'], 'state', 'राजस्थान', 'medium', 'अमर उजाला'],
      ['amarujala-bihar', 'अमर उजाला — बिहार', 'https://www.amarujala.com/rss/bihar.xml', 'https://www.amarujala.com/bihar', 'hi', ['state'], 'state', 'बिहार', 'medium', 'अमर उजाला'],
      ['amarujala-delhi', 'अमर उजाला — दिल्ली-एनसीआर', 'https://www.amarujala.com/rss/delhi-ncr.xml', 'https://www.amarujala.com/delhi-ncr', 'hi', ['state', 'city'], 'state', 'दिल्ली', 'medium', 'अमर उजाला'],
      ['amarujala-uttarakhand', 'अमर उजाला — उत्तराखंड', 'https://www.amarujala.com/rss/uttarakhand.xml', 'https://www.amarujala.com/uttarakhand', 'hi', ['state'], 'state', 'उत्तराखंड', 'medium', 'अमर उजाला'],
      ['amarujala-haryana', 'अमर उजाला — हरियाणा', 'https://www.amarujala.com/rss/haryana.xml', 'https://www.amarujala.com/haryana', 'hi', ['state'], 'state', 'हरियाणा', 'medium', 'अमर उजाला'],
      ['amarujala-punjab', 'अमर उजाला — पंजाब', 'https://www.amarujala.com/rss/punjab.xml', 'https://www.amarujala.com/punjab', 'hi', ['state'], 'state', 'पंजाब', 'medium', 'अमर उजाला'],
      ['amarujala-himachal', 'अमर उजाला — हिमाचल प्रदेश', 'https://www.amarujala.com/rss/himachal-pradesh.xml', 'https://www.amarujala.com/himachal-pradesh', 'hi', ['state'], 'state', 'हिमाचल प्रदेश', 'medium', 'अमर उजाला'],
      ['amarujala-jk', 'अमर उजाला — जम्मू-कश्मीर', 'https://www.amarujala.com/rss/jammu-and-kashmir.xml', 'https://www.amarujala.com/jammu-and-kashmir', 'hi', ['state'], 'state', 'जम्मू-कश्मीर', 'medium', 'अमर उजाला'],
      ['amarujala-chhattisgarh', 'अमर उजाला — छत्तीसगढ़', 'https://www.amarujala.com/rss/chhattisgarh.xml', 'https://www.amarujala.com/chhattisgarh', 'hi', ['state'], 'state', 'छत्तीसगढ़', 'medium', 'अमर उजाला'],
      ['amarujala-jharkhand', 'अमर उजाला — झारखंड', 'https://www.amarujala.com/rss/jharkhand.xml', 'https://www.amarujala.com/jharkhand', 'hi', ['state'], 'state', 'झारखंड', 'medium', 'अमर उजाला'],
      ['amarujala-business', 'अमर उजाला — कारोबार', 'https://www.amarujala.com/rss/business.xml', 'https://www.amarujala.com/business', 'hi', ['business'], 'national', '', 'medium', 'अमर उजाला'],
      ['amarujala-sports', 'अमर उजाला — खेल', 'https://www.amarujala.com/rss/sports.xml', 'https://www.amarujala.com/sports', 'hi', ['sports'], 'national', '', 'medium', 'अमर उजाला'],
      ['amarujala-education', 'अमर उजाला — शिक्षा', 'https://www.amarujala.com/rss/education.xml', 'https://www.amarujala.com/education', 'hi', ['education'], 'national', '', 'medium', 'अमर उजाला'],
      ['amarujala-entertainment', 'अमर उजाला — मनोरंजन', 'https://www.amarujala.com/rss/entertainment.xml', 'https://www.amarujala.com/entertainment', 'hi', ['entertainment'], 'national', '', 'medium', 'अमर उजाला'],
      ['amarujala-tech', 'अमर उजाला — टेक्नोलॉजी', 'https://www.amarujala.com/rss/technology.xml', 'https://www.amarujala.com/technology', 'hi', ['technology'], 'national', '', 'medium', 'अमर उजाला'],
      ['amarujala-world', 'अमर उजाला — दुनिया', 'https://www.amarujala.com/rss/world.xml', 'https://www.amarujala.com/world', 'hi', ['international'], 'international', '', 'medium', 'अमर उजाला'],
      ['ndtv-khabar', 'NDTV इंडिया (हिंदी)', 'https://feeds.feedburner.com/ndtvkhabar-latest', 'https://ndtv.in/', 'hi', ['national'], 'national', '', 'high', 'NDTV इंडिया'],
      ['aajtak', 'आज तक', 'https://www.aajtak.in/rssfeeds/?id=home', 'https://www.aajtak.in/', 'hi', ['national'], 'national', '', 'medium', 'आज तक'],
      ['thehindu-national', 'The Hindu — National', 'https://www.thehindu.com/news/national/feeder/default.rss', 'https://www.thehindu.com/news/national/', 'en', ['national'], 'national', '', 'high', 'The Hindu'],
      ['thehindu-kerala', 'The Hindu — Kerala', 'https://www.thehindu.com/news/national/kerala/feeder/default.rss', 'https://www.thehindu.com/news/national/kerala/', 'en', ['state'], 'state', 'केरल', 'high', 'The Hindu'],
      ['thehindu-tamilnadu', 'The Hindu — Tamil Nadu', 'https://www.thehindu.com/news/national/tamil-nadu/feeder/default.rss', 'https://www.thehindu.com/news/national/tamil-nadu/', 'en', ['state'], 'state', 'तमिलनाडु', 'high', 'The Hindu'],
      ['thehindu-karnataka', 'The Hindu — Karnataka', 'https://www.thehindu.com/news/national/karnataka/feeder/default.rss', 'https://www.thehindu.com/news/national/karnataka/', 'en', ['state'], 'state', 'कर्नाटक', 'high', 'The Hindu'],
      ['thehindu-andhra', 'The Hindu — Andhra Pradesh', 'https://www.thehindu.com/news/national/andhra-pradesh/feeder/default.rss', 'https://www.thehindu.com/news/national/andhra-pradesh/', 'en', ['state'], 'state', 'आंध्र प्रदेश', 'high', 'The Hindu'],
      ['thehindu-telangana', 'The Hindu — Telangana', 'https://www.thehindu.com/news/national/telangana/feeder/default.rss', 'https://www.thehindu.com/news/national/telangana/', 'en', ['state'], 'state', 'तेलंगाना', 'high', 'The Hindu'],
      ['thehindu-otherstates', 'The Hindu — Other States', 'https://www.thehindu.com/news/national/other-states/feeder/default.rss', 'https://www.thehindu.com/news/national/other-states/', 'en', ['state'], 'state', '', 'high', 'The Hindu'],
      ['thehindu-business', 'The Hindu — Business', 'https://www.thehindu.com/business/feeder/default.rss', 'https://www.thehindu.com/business/', 'en', ['business'], 'national', '', 'high', 'The Hindu'],
      ['thehindu-scitech', 'The Hindu — Science & Technology', 'https://www.thehindu.com/sci-tech/feeder/default.rss', 'https://www.thehindu.com/sci-tech/', 'en', ['technology'], 'national', '', 'high', 'The Hindu'],
      ['indianexpress-india', 'The Indian Express — India', 'https://indianexpress.com/section/india/feed/', 'https://indianexpress.com/section/india/', 'en', ['national'], 'national', '', 'high', 'The Indian Express'],
      ['ht-india', 'Hindustan Times — India', 'https://www.hindustantimes.com/feeds/rss/india-news/rssfeed.xml', 'https://www.hindustantimes.com/india-news', 'en', ['national'], 'national', '', 'medium', 'Hindustan Times'],
      ['ndtv-india-en', 'NDTV — India', 'https://feeds.feedburner.com/ndtvnews-india-news', 'https://www.ndtv.com/india', 'en', ['national'], 'national', '', 'high', 'NDTV'],
      ['eastmojo', 'EastMojo — Northeast India', 'https://www.eastmojo.com/feed/', 'https://www.eastmojo.com/', 'en', ['state'], 'state', 'पूर्वोत्तर', 'medium', 'EastMojo'],
      ['livemint-economy', 'Mint — Economy', 'https://www.livemint.com/rss/economy', 'https://www.livemint.com/economy', 'en', ['business'], 'national', '', 'high', 'Mint'],
      ['inc42', 'Inc42 — Startups', 'https://inc42.com/feed/', 'https://inc42.com/', 'en', ['business', 'technology'], 'national', '', 'medium', 'Inc42'],
      ['sportstar', 'Sportstar', 'https://sportstar.thehindu.com/feeder/default.rss', 'https://sportstar.thehindu.com/', 'en', ['sports'], 'national', '', 'high', 'Sportstar'],
      ['espncricinfo', 'ESPNcricinfo', 'https://www.espncricinfo.com/rss/content/story/feeds/0.xml', 'https://www.espncricinfo.com/', 'en', ['sports'], 'international', '', 'high', 'ESPNcricinfo'],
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
      priority: scope === 'local' ? 6 : scope === 'state' || scope === 'national' ? 5 : 4,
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
    .select('name feedUrl catalogKey enabled autoManaged rightsMode lastSuccessAt lastError lastErrorCode consecutiveFailures autoPausedAt autoPausedReason totalItems lastTest lastVerifiedAt')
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
      if (byKey && e.images) {
        // Additive only: records that never had image-reuse settings get the catalog's (an admin's choice is kept).
        await NewsSourceModel.updateOne(
          { _id: byKey._id, autoManaged: true, $or: [{ imagesReusable: { $exists: false } }, { imagesReusable: false, imageCredit: { $in: ['', null] } }] },
          { $set: { imagesReusable: true, imageLicense: e.images.license, imageCredit: e.images.credit } },
        );
      }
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
        ...(e.images ? { imagesReusable: true, imageLicense: e.images.license, imageCredit: e.images.credit } : {}),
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
