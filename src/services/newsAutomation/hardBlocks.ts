import { extractNumbers } from './dedupe';
import { SENSITIVITY_KEYWORDS } from './sensitivity';

/**
 * Full auto-publish policy: the ONLY reasons an AI draft is held for an editor (hard-blocks).
 *
 *   (a) allegation against a person/organisation, unless an official source (police, court, government)
 *       carried it and every claim matches that source's text
 *   (b) communal / religious tension (plain temple or festival news is NOT blocked)
 *   (c) viral claim not confirmed by an official source
 *   (d) [VERIFY] marker, failed fact check, conflicting sources, or the AI says information is insufficient
 *   (e) election speculation / results not matching an official (ECI) source
 *   (f) copied wording or headline (computed in autoPublish.ts: needs the source texts and recent articles)
 *   (g) health advice: medicine names, dosage, treatment advice, home remedies (official health
 *       announcements such as vaccination camps or hospital facilities may still publish)
 *
 * Every function here is pure (no database, no network, no AI call) so each rule is unit-tested.
 * Detection is keyword based and deliberately cautious: it may hold too much, never too little.
 */

export interface PolicyCheck {
  key: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface SourceInfo {
  trustLevel?: string;
  rightsMode?: string;
  title: string;
  description?: string;
}

export interface ClaimInfo {
  text?: string;
  type?: string;
  check?: string;
}

export interface HardBlockInput {
  /** Hindi article text (title, subtitle, summary, body). */
  hiText: string;
  /** English article text (title, summary, body). */
  enText: string;
  claims: ClaimInfo[];
  /** Labels the AI gave at draft time (only some rules use them, and never to clear a story). */
  aiSensitivity: string[];
  /** The stories in the cluster (the draft's sources). */
  sources: SourceInfo[];
  verificationStatus?: string;
  /** Number of disagreements between sources found by the automated pre-check. */
  conflicts: number;
  /** False when the AI said the sources do not contain enough information. */
  sufficientInformation: boolean;
  /** Lone placeholders already removed from the texts (see markerCleanupPlan); reported in (d). */
  removedMarkers?: number;
}

export const MARKER = /\[(पुष्टि करें|पुष्टि आवश्यक|VERIFY)[^\]]*\]/i;
const MARKER_ALL = new RegExp(MARKER.source, 'gi');

const escapeRe = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
const enWord = (text: string, w: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(w)}($|[^\\p{L}\\p{N}])`, 'iu').test(text);
/**
 * Hindi whole word (letters AND vowel signs count as part of a word), optionally with the plural ending "ों".
 * Needed where a short term is the start of an unrelated word: "चर्च" in "चर्चा" (discussion), "सिख" in
 * "सिखाया" (taught), "बढ़त" (lead, in an election) in "बढ़ती" (rising).
 */
const hiWord = (text: string, w: string) => new RegExp(`(^|[^\\p{L}\\p{M}\\p{N}])${escapeRe(w)}(ों)?($|[^\\p{L}\\p{M}\\p{N}])`, 'u').test(text);
/** Terms found in a text: Hindi by substring (catches inflections) or, with hiWholeWord, by whole word; English by whole word. */
export function findTerms(text: string, terms: { hi: string[]; en: string[] }, opts: { hiWholeWord?: boolean } = {}): string[] {
  const t = (text || '').toLowerCase();
  return [...terms.hi.filter((w) => (opts.hiWholeWord ? hiWord(t, w) : t.includes(w))), ...terms.en.filter((w) => enWord(t, w))];
}

/* ---------------- lone [VERIFY] markers ---------------- */
export function countMarkers(text: string): number {
  return ((text || '').match(MARKER_ALL) || []).length;
}

/** Removes [पुष्टि करें: …] / [VERIFY: …] placeholders and tidies the spacing around them. */
export function removeMarkers(text: string): string {
  return (text || '')
    .replace(new RegExp(`[ \\t]*${MARKER.source}`, 'gi'), '')
    .replace(/[ \t]+([।.,;:!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * May the AI's [VERIFY] placeholders be removed instead of holding the draft?
 *
 * The AI sometimes adds a placeholder for a peripheral detail the source simply does not give (a launch
 * year, a YouTube subscriber count). The placeholder replaces the fact, so the text asserts nothing about
 * it: removing the placeholder leaves only sourced statements. Allowed ONLY when
 *   - the headline, subtitle and summary have no placeholder;
 *   - the Hindi body and the English body each have at most ONE (several = core facts are missing);
 *   - the AI said the sources contain enough information.
 * Every other part of hard-block (d) still applies to the cleaned text (claims, conflicts, ...).
 */
export function markerCleanupPlan(p: { hiHead: string; hiBody: string; enHead: string; enBody: string; sufficientInformation: boolean }): { allowed: boolean; removed: number; reason: string } {
  const hiBody = countMarkers(p.hiBody);
  const enBody = countMarkers(p.enBody);
  const head = countMarkers(p.hiHead) + countMarkers(p.enHead);
  const removed = hiBody + enBody;
  if (!removed && !head) return { allowed: false, removed: 0, reason: 'No placeholder.' };
  if (head) return { allowed: false, removed: 0, reason: 'A placeholder is in the headline, subtitle or summary.' };
  if (hiBody > 1 || enBody > 1) return { allowed: false, removed: 0, reason: `${hiBody} Hindi / ${enBody} English placeholders: several facts are missing.` };
  if (!p.sufficientInformation) return { allowed: false, removed: 0, reason: 'The AI said the sources do not contain enough information.' };
  return { allowed: true, removed, reason: `${removed} lone placeholder(s) for a missing side detail removed; the detail is left out.` };
}

export const isOfficialSource = (s: SourceInfo) => s.trustLevel === 'official' || s.rightsMode === 'official_public';
const allOfficial = (sources: SourceInfo[]) => sources.length > 0 && sources.every(isOfficialSource);
const allClaimsSupported = (claims: ClaimInfo[]) => claims.length > 0 && claims.every((c) => c.check === 'supported');
const short = (list: string[]) => [...new Set(list)].slice(0, 4).join(', ');

/* ---------------- (a) allegations ---------------- */
export function checkAllegations(input: HardBlockInput): PolicyCheck {
  const text = `${input.hiText}\n${input.enText}`;
  const terms = findTerms(text, SENSITIVITY_KEYWORDS.allegations);
  const allegationClaims = input.claims.filter((c) => /alleg/i.test(c.type || ''));
  const label = 'Hard-block (a): allegation without an official source';
  if (!terms.length && !allegationClaims.length) return { key: 'hb_allegation', label, passed: true, detail: 'No allegation found.' };
  const exception = allOfficial(input.sources) && allClaimsSupported(input.claims);
  return exception
    ? { key: 'hb_allegation', label, passed: true, detail: `Allegation wording (${short(terms) || 'allegation claim'}) comes from an official source and every claim matches its text.` }
    : { key: 'hb_allegation', label, passed: false, detail: `Allegation (${short(terms) || `${allegationClaims.length} allegation claim(s)`}) not confirmed by an official source whose text matches every claim.` };
}

/* ---------------- (b) communal / religious tension ---------------- */
const RELIGION = {
  hi: ['मंदिर', 'मस्जिद', 'चर्च', 'गुरुद्वारा', 'हिंदू', 'हिन्दू', 'मुस्लिम', 'ईसाई', 'सिख', 'धार्मिक', 'धर्म', 'जुलूस', 'ताजिया', 'शोभायात्रा', 'नमाज', 'मजार', 'दरगाह'],
  en: ['temple', 'mosque', 'church', 'gurdwara', 'hindu', 'muslim', 'christian', 'sikh', 'religious', 'religion', 'procession', 'namaz', 'dargah'],
};
const TENSION = {
  hi: ['तनाव', 'झड़प', 'पथराव', 'हिंसा', 'आगजनी', 'बवाल', 'उपद्रव', 'विवाद', 'भड़क', 'कर्फ्यू', 'धारा 144', 'टकराव', 'मारपीट', 'भावनाएं आहत', 'भावना आहत', 'तोड़फोड़', 'बेअदबी'],
  en: ['tension', 'tensions', 'clash', 'clashes', 'violence', 'stone pelting', 'arson', 'curfew', 'unrest', 'vandalised', 'vandalized', 'desecration', 'mob', 'hurt religious sentiments', 'section 144'],
};
const COMMUNAL_EXPLICIT = {
  hi: ['सांप्रदायिक', 'साम्प्रदायिक', 'दंगा', 'दंगे', 'दंगाई', 'मॉब लिंचिंग', 'लिंचिंग', 'धर्मांतरण'],
  en: ['communal', 'riot', 'riots', 'rioting', 'lynching', 'blasphemy', 'religious conversion'],
};
export function checkCommunalTension(input: HardBlockInput): PolicyCheck {
  const text = `${input.hiText}\n${input.enText}`;
  const label = 'Hard-block (b): communal / religious tension';
  const explicit = findTerms(text, COMMUNAL_EXPLICIT);
  // Whole words: "चर्च" must not match "चर्चा" (discussion), nor "सिख" "सिखाया" (taught).
  const religion = findTerms(text, RELIGION, { hiWholeWord: true });
  const tension = findTerms(text, TENSION);
  const aiCommunal = input.aiSensitivity.includes('communal');
  if (explicit.length) return { key: 'hb_communal', label, passed: false, detail: `Communal terms: ${short(explicit)}.` };
  if (tension.length && (religion.length || aiCommunal)) return { key: 'hb_communal', label, passed: false, detail: `Religious context (${short(religion) || 'AI label: communal'}) with tension terms (${short(tension)}).` };
  return { key: 'hb_communal', label, passed: true, detail: religion.length ? `Religious context (${short(religion)}) without tension: allowed.` : 'No communal or religious tension.' };
}

/* ---------------- (c) unconfirmed viral claims ---------------- */
export function checkViralClaim(input: HardBlockInput): PolicyCheck {
  const label = 'Hard-block (c): unconfirmed viral claim';
  const terms = findTerms(`${input.hiText}\n${input.enText}`, SENSITIVITY_KEYWORDS.viral_claim);
  const ai = input.aiSensitivity.includes('viral_claim');
  if (!terms.length && !ai) return { key: 'hb_viral', label, passed: true, detail: 'No viral claim.' };
  if (allOfficial(input.sources)) return { key: 'hb_viral', label, passed: true, detail: `Viral-claim wording (${short(terms) || 'AI label'}) but every source is official.` };
  return { key: 'hb_viral', label, passed: false, detail: `Viral claim (${short(terms) || 'AI label: viral_claim'}) not confirmed by an official source.` };
}

/* ---------------- (d) fact check ---------------- */
export function checkFactCheck(input: HardBlockInput): PolicyCheck {
  const label = 'Hard-block (d): fact check';
  const problems: string[] = [];
  if (MARKER.test(input.hiText) || MARKER.test(input.enText)) problems.push('[पुष्टि करें]/[VERIFY] marker left in the text');
  if (!input.sufficientInformation) problems.push('the AI said the sources do not contain enough information');
  if (input.conflicts > 0 || input.verificationStatus === 'conflicting') problems.push('the sources disagree');
  if (!input.claims.length) problems.push('no checkable claim');
  const bad = input.claims.filter((c) => c.check !== 'supported');
  if (bad.length) problems.push(`${bad.length} of ${input.claims.length} claim(s) not found in the source text`);
  return problems.length
    ? { key: 'hb_fact_check', label, passed: false, detail: `${problems.join('; ')}.` }
    : { key: 'hb_fact_check', label, passed: true, detail: `All ${input.claims.length} claim(s) matched the source text (automated match).${input.removedMarkers ? ` ${input.removedMarkers} lone [VERIFY] placeholder(s) for a missing side detail removed.` : ''}` };
}

/* ---------------- (e) election speculation ---------------- */
/** "बढ़त" (a lead in the count) is matched as a whole word: "बढ़ती"/"बढ़ते" (rising) is not speculation. */
const SPECULATION_WHOLE_WORD = { hi: ['बढ़त'], en: [] as string[] };
const SPECULATION = {
  hi: ['एग्जिट पोल', 'एक्जिट पोल', 'ओपिनियन पोल', 'आगे चल रहे', 'पीछे चल रहे', 'जीत सकते', 'जीत सकती', 'हार सकते', 'जीतने की संभावना', 'संभावित नतीजे', 'अनुमान', 'रुझान', 'सीटें मिल सकती', 'सर्वे के मुताबिक', 'सर्वेक्षण के अनुसार'],
  en: ['exit poll', 'exit polls', 'opinion poll', 'projection', 'projected', 'likely to win', 'expected to win', 'could win', 'may win', 'leading in', 'trailing', 'trends show', 'predict', 'predicted', 'prediction', 'swing', 'forecast'],
};
export function checkElectionSpeculation(input: HardBlockInput): PolicyCheck {
  const label = 'Hard-block (e): election speculation';
  const text = `${input.hiText}\n${input.enText}`;
  const election = findTerms(text, SENSITIVITY_KEYWORDS.elections);
  if (!election.length && !input.aiSensitivity.includes('elections')) return { key: 'hb_election', label, passed: true, detail: 'Not an election story.' };
  const spec = [...findTerms(text, SPECULATION), ...findTerms(text, SPECULATION_WHOLE_WORD, { hiWholeWord: true })];
  if (spec.length) return { key: 'hb_election', label, passed: false, detail: `Election story with speculation (${short(spec)}).` };
  if (!(allOfficial(input.sources) && allClaimsSupported(input.claims))) return { key: 'hb_election', label, passed: false, detail: `Election story (${short(election) || 'AI label'}) not matched to an official (ECI / government) source.` };
  return { key: 'hb_election', label, passed: true, detail: 'Election information from an official source; every claim matches it.' };
}

/* ---------------- (g) health advice ---------------- */
const MEDICINE_OR_DOSE = {
  hi: ['खुराक', 'डोज', 'मिलीग्राम', 'टैबलेट', 'कैप्सूल', 'सिरप', 'पैरासिटामोल', 'डोलो', 'क्रोसिन', 'एस्पिरिन', 'आइबुप्रोफेन', 'एंटीबायोटिक', 'आइवरमेक्टिन', 'मेटफॉर्मिन', 'इंसुलिन की मात्रा'],
  en: ['dose', 'doses', 'dosage', 'milligram', 'milligrams', 'mg/kg', 'tablet', 'tablets', 'capsule', 'capsules', 'syrup', 'paracetamol', 'dolo', 'crocin', 'aspirin', 'ibuprofen', 'antibiotic', 'antibiotics', 'azithromycin', 'ivermectin', 'hydroxychloroquine', 'metformin'],
};
const TREATMENT_ADVICE = {
  hi: ['दवा लें', 'दवाई लें', 'दवा लेनी चाहिए', 'सेवन करें', 'सेवन करना चाहिए', 'रोज़ाना लें', 'रोजाना लें', 'इलाज के लिए', 'उपचार के लिए', 'इलाज कैसे', 'ठीक करने के लिए', 'रामबाण', 'लक्षण दिखें तो'],
  en: ['take this', 'should take', 'consume daily', 'treatment for', 'how to treat', 'to cure', 'cures', 'cure for', 'miracle', 'recommended dose', 'over-the-counter'],
};
const HOME_REMEDY = {
  hi: ['घरेलू उपाय', 'घरेलू नुस्खे', 'घरेलू नुस्खा', 'नुस्खा', 'नुस्खे', 'काढ़ा', 'देसी इलाज', 'आयुर्वेदिक उपाय', 'घरेलू इलाज'],
  en: ['home remedy', 'home remedies', 'natural remedy', 'natural cure', 'ayurvedic remedy', 'kadha'],
};
const HEALTH_ANNOUNCEMENT = {
  hi: ['टीकाकरण शिविर', 'टीकाकरण अभियान', 'टीकाकरण', 'स्वास्थ्य शिविर', 'अस्पताल में', 'ओपीडी', 'स्वास्थ्य विभाग', 'स्वास्थ्य मंत्रालय', 'नया अस्पताल', 'बिस्तर', 'एम्बुलेंस', 'आयुष्मान'],
  en: ['vaccination camp', 'vaccination drive', 'immunisation', 'immunization', 'health camp', 'hospital', 'opd', 'health department', 'health ministry', 'ministry of health', 'beds', 'ambulance', 'ayushman'],
};
export function checkHealthAdvice(input: HardBlockInput): PolicyCheck {
  const label = 'Hard-block (g): health advice';
  const text = `${input.hiText}\n${input.enText}`;
  const remedy = findTerms(text, HOME_REMEDY);
  const medicine = findTerms(text, MEDICINE_OR_DOSE);
  const advice = findTerms(text, TREATMENT_ADVICE);
  const healthContext = input.aiSensitivity.includes('health') || findTerms(text, SENSITIVITY_KEYWORDS.health).length > 0;
  if (remedy.length) return { key: 'hb_health_advice', label, passed: false, detail: `Home remedy: ${short(remedy)}.` };
  const isAdvice = medicine.length > 0 || (advice.length > 0 && healthContext);
  if (!isAdvice) return { key: 'hb_health_advice', label, passed: true, detail: healthContext ? 'Health news without medicine, dosage or treatment advice.' : 'No health advice.' };
  const announcement = findTerms(text, HEALTH_ANNOUNCEMENT);
  if (allOfficial(input.sources) && announcement.length && !advice.length) {
    return { key: 'hb_health_advice', label, passed: true, detail: `Official health announcement (${short(announcement)}).` };
  }
  return { key: 'hb_health_advice', label, passed: false, detail: `Medicine, dosage or treatment advice: ${short([...medicine, ...advice])}.` };
}

/** Hard-blocks a, b, c, d, e and g (f is added by autoPublish.ts). */
export function evaluateHardBlocks(input: HardBlockInput): PolicyCheck[] {
  return [checkAllegations(input), checkCommunalTension(input), checkViralClaim(input), checkFactCheck(input), checkElectionSpeculation(input), checkHealthAdvice(input)];
}

/* ---------------- quality gate: numbers in headline and summary ---------------- */
/**
 * Numbers in the headline/summary that do not appear in any source text (empty = all match).
 * A date that is a source's publication date ("15 सितंबर 2026") counts as found (see publicationDateNumbers).
 */
export function unmatchedNumbers(headlineAndSummary: string, sourceTexts: string[], publishedDates: (Date | string | null | undefined)[] = []): string[] {
  const available = new Set(sourceTexts.flatMap((t) => extractNumbers(t)));
  const dates = publicationDateNumbers(headlineAndSummary, publishedDates);
  return extractNumbers(headlineAndSummary).filter((n) => !available.has(n) && !dates.has(n));
}

/* ---------------- pre-check before spending an AI call ---------------- */
/**
 * Cheap keyword screen over the SOURCE headlines and teasers, run before a story is queued automatically.
 * It reports only hard-blocks that the finished draft would certainly hit as well (the same word lists and
 * the same official-source exceptions), so the daily AI calls go to stories that can actually be published.
 * Editors can still ask for a draft of a skipped story ("Generate").
 */
export function precheckSourceRisk(sources: SourceInfo[]): string[] {
  const text = sources.map((s) => `${s.title}\n${s.description || ''}`).join('\n');
  const official = allOfficial(sources);
  const reasons: string[] = [];
  const explicit = findTerms(text, COMMUNAL_EXPLICIT);
  const religion = findTerms(text, RELIGION, { hiWholeWord: true });
  const tension = findTerms(text, TENSION);
  if (explicit.length) reasons.push(`(b) communal terms: ${short(explicit)}`);
  else if (religion.length && tension.length) reasons.push(`(b) religious context (${short(religion)}) with tension (${short(tension)})`);
  const allegation = findTerms(text, SENSITIVITY_KEYWORDS.allegations);
  if (allegation.length && !official) reasons.push(`(a) allegation wording without an official source: ${short(allegation)}`);
  const viral = findTerms(text, SENSITIVITY_KEYWORDS.viral_claim);
  if (viral.length && !official) reasons.push(`(c) viral-claim wording without an official source: ${short(viral)}`);
  const election = findTerms(text, SENSITIVITY_KEYWORDS.elections);
  const spec = [...findTerms(text, SPECULATION), ...findTerms(text, SPECULATION_WHOLE_WORD, { hiWholeWord: true })];
  if (election.length && (spec.length || !official)) reasons.push(`(e) election story ${spec.length ? `with speculation (${short(spec)})` : `(${short(election)}) without an official source`}`);
  const remedy = findTerms(text, HOME_REMEDY);
  const medicine = findTerms(text, MEDICINE_OR_DOSE);
  if (remedy.length) reasons.push(`(g) home remedy: ${short(remedy)}`);
  else if (medicine.length && !(official && findTerms(text, HEALTH_ANNOUNCEMENT).length)) reasons.push(`(g) medicine or dosage: ${short(medicine)}`);
  return reasons;
}

/* ---------------- publication dates ---------------- */
const MONTHS: [RegExp, number][] = [
  [/जनवरी|january|jan/, 1], [/फ़रवरी|फरवरी|february|feb/, 2], [/मार्च|march|mar/, 3], [/अप्रैल|अप्रेल|april|apr/, 4],
  [/मई|may/, 5], [/जून|june|jun/, 6], [/जुलाई|july|jul/, 7], [/अगस्त|august|aug/, 8],
  [/सितंबर|सितम्बर|september|sept|sep/, 9], [/अक्टूबर|अक्तूबर|october|oct/, 10], [/नवंबर|नवम्बर|november|nov/, 11], [/दिसंबर|दिसम्बर|december|dec/, 12],
];
const MONTH_ALT = 'जनवरी|फ़रवरी|फरवरी|मार्च|अप्रैल|अप्रेल|मई|जून|जुलाई|अगस्त|सितंबर|सितम्बर|अक्टूबर|अक्तूबर|नवंबर|नवम्बर|दिसंबर|दिसम्बर|january|february|march|april|may|june|july|august|september|october|november|december|sept|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec';
const monthNumber = (name: string) => MONTHS.find(([re]) => new RegExp(`^(${re.source})$`, 'i').test(name))?.[1] || 0;
const B = '(?<![\\p{L}\\p{M}\\p{N}])';
const E = '(?![\\p{L}\\p{M}\\p{N}])';
const DAY_MONTH = new RegExp(`${B}(\\d{1,2})\\s+(${MONTH_ALT})\\.?${E},?\\s*(\\d{4})?`, 'giu');
const MONTH_DAY = new RegExp(`${B}(${MONTH_ALT})\\.?\\s+(\\d{1,2})${E},?\\s*(\\d{4})?`, 'giu');

/**
 * Number tokens of `text` that belong to a date equal to one of the sources' publication dates
 * (calendar day in UTC or in IST: the AI sees the UTC time stamp, a reader the Indian date).
 * "15 सितंबर 2026" or "Sept. 15, 2026" when a source was published on 15 Sep 2026 → {"15", "2026"}.
 * The AI is shown each source's "Published:" line, so stating that date is a sourced fact. A bare
 * number never matches: it must be written as a date with a month name.
 */
export function publicationDateNumbers(text: string, publishedDates: (Date | string | null | undefined)[]): Set<string> {
  const out = new Set<string>();
  const days: { y: number; m: number; d: number }[] = [];
  for (const raw of publishedDates) {
    if (!raw) continue;
    const t = new Date(raw).getTime();
    if (!Number.isFinite(t)) continue;
    for (const shift of [0, 5.5 * 3600_000]) {
      const x = new Date(t + shift);
      days.push({ y: x.getUTCFullYear(), m: x.getUTCMonth() + 1, d: x.getUTCDate() });
    }
  }
  if (!days.length || !text) return out;
  const latin = text.replace(/[०-९]/g, (c) => String(c.charCodeAt(0) - 0x966));
  const consider = (day: string, month: string, year?: string) => {
    const m = monthNumber(month.toLowerCase());
    const d = Number(day);
    const y = year ? Number(year) : 0;
    if (days.some((x) => x.d === d && x.m === m && (!y || x.y === y))) {
      out.add(day);
      if (year) out.add(year);
    }
  };
  for (const mt of latin.matchAll(DAY_MONTH)) consider(mt[1], mt[2], mt[3]);
  for (const mt of latin.matchAll(MONTH_DAY)) consider(mt[2], mt[1], mt[3]);
  return out;
}

/* ---------------- queue priority ---------------- */
export const QUEUE_RANK = { breaking: 300, trending: 200, local: 100, rest: 0 } as const;
export const AUTO_DRAFT_MAX_AGE_HOURS = 72;

/** breaking > trending (2+ distinct sources) > local (MP / Bhopal / district) > rest. */
export function queueRank(input: { topics?: string[]; locations?: string[]; distinctSources?: number }): number {
  const topics = input.topics || [];
  if (topics.includes('breaking')) return QUEUE_RANK.breaking;
  if ((input.distinctSources || 1) >= 2) return QUEUE_RANK.trending;
  if ((input.locations || []).length > 0 || topics.includes('city') || topics.includes('state')) return QUEUE_RANK.local;
  return QUEUE_RANK.rest;
}

/** Orders candidates: higher rank first, newest first within a rank. */
export function sortByQueuePriority<T extends { rank: number; publishedAt?: Date | string | null; createdAt?: Date | string | null }>(items: T[]): T[] {
  const time = (x: T) => new Date(x.publishedAt || x.createdAt || 0).getTime();
  return [...items].sort((a, b) => b.rank - a.rank || time(b) - time(a));
}

/** True when the story is too old for automatic drafting (manual "Generate" still works). */
export function tooOldForAutoDraft(publishedAt: Date | string | null | undefined, createdAt: Date | string | null | undefined, now = new Date()): boolean {
  const t = new Date(publishedAt || createdAt || now).getTime();
  return now.getTime() - t > AUTO_DRAFT_MAX_AGE_HOURS * 3600_000;
}
