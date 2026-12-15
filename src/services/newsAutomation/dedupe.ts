/**
 * Duplicate detection helpers: URL normalisation and headline similarity (works for Hindi and English).
 */

const TRACKING_PARAMS = /^(utm_[a-z_]+|fbclid|gclid|dclid|msclkid|igshid|mc_cid|mc_eid|ref|ref_src|refsrc|cmpid|cmp|s_cid|ito|src|source|from|ocid|_ga|yclid|twclid|share|amp)$/i;

/** Canonical form used for exact duplicate detection (stored with a unique index). */
export function normalizeUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return raw.trim().toLowerCase();
  }
  url.protocol = 'https:';
  url.hostname = url.hostname.toLowerCase().replace(/^(www|m|amp|mobile)\./, '');
  url.hash = '';
  url.username = '';
  url.password = '';
  if (url.port === '443' || url.port === '80') url.port = '';
  const kept = [...url.searchParams.entries()].filter(([k]) => !TRACKING_PARAMS.test(k)).sort(([a], [b]) => a.localeCompare(b));
  url.search = '';
  for (const [k, v] of kept) url.searchParams.append(k, v);
  let path = decodeSafe(url.pathname)
    .replace(/\/amp\/?$/i, '')
    .replace(/\.amp(\.html?)?$/i, '$1')
    .replace(/\/+$/, '');
  if (!path) path = '/';
  return `${url.protocol}//${url.host}${path}${url.search}`;
}

function decodeSafe(s: string) {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
}

const STOPWORDS = new Set([
  // Hindi
  'का', 'की', 'के', 'को', 'में', 'से', 'पर', 'है', 'हैं', 'था', 'थी', 'थे', 'और', 'या', 'भी', 'ने', 'यह', 'वह', 'इस', 'उस', 'एक', 'तो', 'ही', 'लिए', 'कि', 'जो', 'हो', 'गया', 'गई', 'गए', 'कर', 'करें', 'रहा', 'रही', 'रहे', 'अब', 'बड़ा', 'बड़ी', 'नया', 'नई',
  // English
  'the', 'a', 'an', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'was', 'were', 'be', 'by', 'with', 'at', 'from', 'as', 'after', 'over', 'its', 'it', 'this', 'that', 'new', 'says', 'said', 'live', 'updates', 'news', 'latest', 'breaking',
]);

/** Lowercase, punctuation-free, stopword-free headline (Unicode letters, marks and digits kept). */
export function normalizeTitle(title: string): string {
  return title
    .normalize('NFC')
    .toLowerCase()
    .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x966))
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .split(' ')
    .filter((w) => w && !STOPWORDS.has(w))
    .join(' ')
    .trim();
}

function trigrams(s: string): Map<string, number> {
  const padded = ` ${s} `;
  const out = new Map<string, number>();
  const chars = [...padded];
  for (let i = 0; i + 3 <= chars.length; i += 1) {
    const g = chars.slice(i, i + 3).join('');
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

function dice(a: Map<string, number>, b: Map<string, number>): number {
  let inter = 0;
  let total = 0;
  for (const [, n] of a) total += n;
  for (const [, n] of b) total += n;
  for (const [g, n] of a) inter += Math.min(n, b.get(g) || 0);
  return total ? (2 * inter) / total : 0;
}

/**
 * Similarity in [0, 1] between two normalised headlines: 60 % character-trigram Dice (robust to
 * inflection and matra variants) + 40 % word Jaccard (robust to word order).
 */
export function titleSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const wa = new Set(a.split(' '));
  const wb = new Set(b.split(' '));
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter += 1;
  const jaccard = inter / (wa.size + wb.size - inter || 1);
  return Math.round((0.6 * dice(trigrams(a), trigrams(b)) + 0.4 * jaccard) * 1000) / 1000;
}

/** Numbers mentioned in a text (Devanagari digits converted), used for the automated conflict pre-check. */
export function extractNumbers(text: string): string[] {
  const latin = text.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x966));
  const found = latin.match(/\d[\d,]*(?:\.\d+)?/g) || [];
  return [...new Set(found.map((n) => n.replace(/,/g, '')).filter((n) => n.length >= 2 || Number(n) > 0))];
}
