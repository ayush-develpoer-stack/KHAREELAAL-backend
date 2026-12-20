import { XMLParser, XMLValidator } from 'fast-xml-parser';

/**
 * Feed → plain story metadata. Deliberately ignores full-text fields (content:encoded, atom content)
 * and media (enclosures, media:content, images): the system stores headline, link, date and a short
 * description only, and never downloads or reuses publisher images.
 */

export interface ParsedFeedItem {
  title: string;
  url: string;
  guid: string;
  description: string;
  publishedAt?: Date;
  category: string;
  /** The item's image (enclosure / media:content / first <img>), used only for sources whose images may be reused. */
  imageUrl?: string;
}

/** First image URL of a feed item: image enclosure, media:content/thumbnail, or the first <img> in its HTML. */
export function feedImageUrl(it: any): string {
  const ok = (u: unknown) => (typeof u === 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(u.trim()) ? u.trim() : '');
  for (const enc of asArray(it?.enclosure)) {
    if (/^image\//i.test(String(enc?.['@_type'] || '')) && ok(enc?.['@_url'])) return ok(enc['@_url']);
  }
  for (const m of [...asArray(it?.['media:content']), ...asArray(it?.['media:group']?.['media:content'])]) {
    const type = String(m?.['@_type'] || m?.['@_medium'] || '');
    if ((/image/i.test(type) || /\.(jpe?g|png|webp)(\?|$)/i.test(String(m?.['@_url'] || ''))) && ok(m?.['@_url'])) return ok(m['@_url']);
  }
  for (const t of asArray(it?.['media:thumbnail'])) if (ok(t?.['@_url'])) return ok(t['@_url']);
  for (const html of [textOf(it?.description), textOf(it?.['content:encoded']), textOf(it?.content), textOf(it?.summary)]) {
    const m = /<img[^>]+src=["']([^"']+)["']/i.exec(html || '');
    if (m) {
      const url = ok(m[1].replace(/&amp;/g, '&'));
      if (url) return url;
    }
  }
  return '';
}

/**
 * codes: PARSE_ERROR (not valid XML/JSON), NOT_A_FEED (valid document but not RSS/Atom, e.g. an HTML page),
 * EMPTY_RESPONSE (the server sent no content at all), UNSAFE_XML (DOCTYPE/ENTITY declarations).
 */
export class FeedParseError extends Error {
  constructor(
    message: string,
    public code: 'PARSE_ERROR' | 'NOT_A_FEED' | 'EMPTY_RESPONSE' | 'UNSAFE_XML' = 'PARSE_ERROR',
  ) {
    super(message);
    this.name = 'FeedParseError';
  }
}

export type FeedFormat = 'rss' | 'atom' | 'rdf' | 'json';

const MAX_DESCRIPTION = 1000;

/** Strips tags and decodes the common entities; collapses whitespace; caps the length. */
export function toPlainText(value: unknown, max = MAX_DESCRIPTION): string {
  const raw = textOf(value);
  const text = raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?[a-zA-Z][^>]*>|<!--[\s\S]*?-->/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, d) => safeCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > max * 0.6 ? lastSpace : max).trim()}…`;
}

function safeCodePoint(n: number): string {
  try {
    return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
  } catch {
    return ' ';
  }
}

function textOf(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return textOf(value[0]);
  if (typeof value === 'object') {
    const v = value as Record<string, unknown>;
    return textOf(v['#text'] ?? v['__cdata'] ?? '');
  }
  return '';
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

/**
 * RFC 822 / ISO dates, plus the loose forms some government feeds use, e.g.
 * "Wednesday, December 16, 2026,   21:57 IST" (weekday prefix, comma before the time, "IST" zone).
 */
export function parseLooseDate(raw: string): Date | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  // dd/mm/yyyy (Indian order) first: JavaScript would read "05/11/2026" as 11 May. Midnight IST.
  const dmy = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (dmy) {
    const d = new Date(`${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}T00:00:00+05:30`);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  let d = new Date(s);
  if (Number.isNaN(d.getTime())) {
    const cleaned = s
      .replace(/^\s*[A-Za-z]+day,\s*/i, '')
      .replace(/,(\s+\d{1,2}:\d{2})/, '$1')
      .replace(/\bIST\b/, 'GMT+0530')
      .replace(/\s+/g, ' ')
      .trim();
    d = new Date(cleaned);
  }
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function parseDate(value: unknown): Date | undefined {
  const d = parseLooseDate(textOf(value));
  if (!d) return undefined;
  // Reject absurd dates (feeds sometimes carry 1970 or far-future values).
  if (d.getTime() < Date.UTC(2000, 0, 1) || d.getTime() > Date.now() + 2 * 86400_000) return undefined;
  return d;
}

function atomLink(links: unknown): string {
  const list = asArray(links as any);
  const alt = list.find((l: any) => typeof l === 'object' && (!l['@_rel'] || l['@_rel'] === 'alternate') && l['@_href']);
  if (alt) return String((alt as any)['@_href']);
  const first = list[0] as any;
  return typeof first === 'string' ? first : first?.['@_href'] ? String(first['@_href']) : '';
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  cdataPropName: '__cdata',
  processEntities: true,
  htmlEntities: false,
  trimValues: true,
  parseTagValue: false,
  removeNSPrefix: false,
});

/** Parses RSS 2.0, RSS 1.0 (RDF) and Atom. */
export function parseFeedXml(input: string): { title: string; format: FeedFormat; items: ParsedFeedItem[] } {
  // Many real feeds put bare "&" in links (…?a=1&b=2). Escape those instead of rejecting the whole feed.
  const xml = input
    .replace(/^\uFEFF/, '')
    .trimStart()
    .replace(/&(?!(?:[A-Za-z][A-Za-z0-9]*|#\d+|#x[0-9A-Fa-f]+);)/g, '&amp;')
    // Some feeds (science.nasa.gov) glue namespace declarations together: ..."xmlns:media="... → add the space.
    .replace(/^([\s\S]{0,4000}?<(?:rss|feed|rdf:RDF)\b[^>]*)/, (head) => head.replace(/"(xmlns:[A-Za-z]+=)/g, '" $1'));
  if (!xml.trim()) throw new FeedParseError('The source returned an empty response (no feed content)', 'EMPTY_RESPONSE');
  if (looksLikeHtml(xml)) throw new FeedParseError('The source returned a web page (HTML) instead of an RSS/Atom feed (not a recognised feed format)', 'NOT_A_FEED');
  // No DTDs: blocks entity-expansion ("billion laughs") and external entity tricks outright.
  if (/<!DOCTYPE|<!ENTITY/i.test(xml.slice(0, 5000))) throw new FeedParseError('Feeds with a DOCTYPE/ENTITY declaration are not accepted', 'UNSAFE_XML');
  if (!xml.startsWith('<')) throw new FeedParseError('The response is not XML (it does not start with a tag)', 'PARSE_ERROR');
  const valid = XMLValidator.validate(xml);
  if (valid !== true) throw new FeedParseError(`The feed is not valid XML (line ${valid.err.line}: ${valid.err.msg.slice(0, 120)})`, 'PARSE_ERROR');
  let doc: any;
  try {
    doc = parser.parse(xml);
  } catch {
    throw new FeedParseError('The feed is not valid XML');
  }
  if (doc?.rss?.channel) {
    const channel = Array.isArray(doc.rss.channel) ? doc.rss.channel[0] : doc.rss.channel;
    return {
      title: toPlainText(channel.title, 200),
      format: 'rss',
      items: asArray(channel.item).map((it: any) => ({
        title: toPlainText(it.title, 500),
        url: textOf(it.link).trim() || (isUrl(textOf(it.guid)) ? textOf(it.guid).trim() : ''),
        guid: textOf(it.guid).trim(),
        description: toPlainText(it.description),
        publishedAt: parseDate(it.pubDate ?? it.pubdate ?? it.PubDate ?? it['dc:date']),
        category: toPlainText(asArray(it.category)[0], 120),
        imageUrl: feedImageUrl(it),
      })),
    };
  }
  if (doc?.feed) {
    const feed = doc.feed;
    return {
      title: toPlainText(feed.title, 200),
      format: 'atom',
      items: asArray(feed.entry).map((e: any) => ({
        title: toPlainText(e.title, 500),
        url: atomLink(e.link),
        guid: textOf(e.id).trim(),
        description: toPlainText(e.summary),
        publishedAt: parseDate(e.published ?? e.updated),
        imageUrl: feedImageUrl(e),
        category: toPlainText(asArray(e.category).map((c: any) => c?.['@_term'] ?? c)[0], 120),
      })),
    };
  }
  const rdf = doc?.['rdf:RDF'];
  if (rdf) {
    return {
      title: toPlainText(rdf.channel?.title, 200),
      format: 'rdf',
      items: asArray(rdf.item).map((it: any) => ({
        title: toPlainText(it.title, 500),
        url: textOf(it.link).trim(),
        guid: textOf(it['@_rdf:about']).trim(),
        description: toPlainText(it.description),
        publishedAt: parseDate(it['dc:date']),
        category: '',
      })),
    };
  }
  throw new FeedParseError('Unrecognised feed format (valid XML, but not RSS or Atom)', 'NOT_A_FEED');
}

/** True for HTML documents (error pages, login/CAPTCHA pages, publisher home pages). */
export function looksLikeHtml(body: string): boolean {
  const head = body.replace(/^\uFEFF/, '').trimStart().slice(0, 1000).toLowerCase();
  return head.startsWith('<!doctype html') || /^<html[\s>]/.test(head) || (!head.startsWith('<?xml') && /<(head|body|title)[\s>]/.test(head) && !/<(rss|feed|rdf:rdf)[\s>]/.test(head));
}

function getPath(obj: unknown, path: string): unknown {
  if (!path) return obj;
  return path.split('.').reduce<unknown>((acc, key) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined), obj);
}

/** Parses a JSON news API response using the source's field mapping. */
export function parseJsonApi(
  body: string,
  map: { itemsPath?: string; titleField?: string; urlField?: string; descriptionField?: string; publishedField?: string },
): { title: string; format: FeedFormat; items: ParsedFeedItem[] } {
  if (!body.trim()) throw new FeedParseError('The API returned an empty response', 'EMPTY_RESPONSE');
  if (looksLikeHtml(body)) throw new FeedParseError('The API returned a web page (HTML) instead of JSON', 'NOT_A_FEED');
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new FeedParseError('The API response is not valid JSON');
  }
  const list = getPath(json, map.itemsPath || 'articles');
  if (!Array.isArray(list)) throw new FeedParseError(`No item list found at "${map.itemsPath || 'articles'}" in the API response`, 'NOT_A_FEED');
  return {
    title: '',
    format: 'json',
    items: list.map((it) => {
      const url = textOf(getPath(it, map.urlField || 'url')).trim();
      return {
        title: toPlainText(getPath(it, map.titleField || 'title'), 500),
        url,
        guid: url,
        description: toPlainText(getPath(it, map.descriptionField || 'description')),
        publishedAt: parseDate(getPath(it, map.publishedField || 'publishedAt')),
        category: '',
      };
    }),
  };
}

function isUrl(s: string) {
  return /^https?:\/\//i.test(s.trim());
}
