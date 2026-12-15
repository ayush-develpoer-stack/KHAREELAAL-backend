import { XMLParser } from 'fast-xml-parser';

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
}

export class FeedParseError extends Error {
  code = 'PARSE_ERROR';
}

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

function parseDate(value: unknown): Date | undefined {
  const s = textOf(value).trim();
  if (!s) return undefined;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return undefined;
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
export function parseFeedXml(xml: string): { title: string; items: ParsedFeedItem[] } {
  // No DTDs: blocks entity-expansion ("billion laughs") and external entity tricks outright.
  if (/<!DOCTYPE|<!ENTITY/i.test(xml.slice(0, 5000))) throw new FeedParseError('Feeds with a DOCTYPE/ENTITY declaration are not accepted');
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
      items: asArray(channel.item).map((it: any) => ({
        title: toPlainText(it.title, 500),
        url: textOf(it.link).trim() || (isUrl(textOf(it.guid)) ? textOf(it.guid).trim() : ''),
        guid: textOf(it.guid).trim(),
        description: toPlainText(it.description),
        publishedAt: parseDate(it.pubDate ?? it['dc:date']),
        category: toPlainText(asArray(it.category)[0], 120),
      })),
    };
  }
  if (doc?.feed) {
    const feed = doc.feed;
    return {
      title: toPlainText(feed.title, 200),
      items: asArray(feed.entry).map((e: any) => ({
        title: toPlainText(e.title, 500),
        url: atomLink(e.link),
        guid: textOf(e.id).trim(),
        description: toPlainText(e.summary),
        publishedAt: parseDate(e.published ?? e.updated),
        category: toPlainText(asArray(e.category).map((c: any) => c?.['@_term'] ?? c)[0], 120),
      })),
    };
  }
  const rdf = doc?.['rdf:RDF'];
  if (rdf) {
    return {
      title: toPlainText(rdf.channel?.title, 200),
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
  throw new FeedParseError('Unrecognised feed format (expected RSS or Atom)');
}

function getPath(obj: unknown, path: string): unknown {
  if (!path) return obj;
  return path.split('.').reduce<unknown>((acc, key) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined), obj);
}

/** Parses a JSON news API response using the source's field mapping. */
export function parseJsonApi(
  body: string,
  map: { itemsPath?: string; titleField?: string; urlField?: string; descriptionField?: string; publishedField?: string },
): { title: string; items: ParsedFeedItem[] } {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new FeedParseError('The API response is not valid JSON');
  }
  const list = getPath(json, map.itemsPath || 'articles');
  if (!Array.isArray(list)) throw new FeedParseError(`No item list found at "${map.itemsPath || 'articles'}" in the API response`);
  return {
    title: '',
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
