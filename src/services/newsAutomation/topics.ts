import { CategoryModel, NEWS_TOPICS, type NewsTopic } from '../../models';

/**
 * Discovery-time classification of a collected story: beats (topics), places, and a suggested
 * existing category. Keyword based and transparent; it suggests, it never decides publication.
 */

const TOPIC_KEYWORDS: Record<Exclude<NewsTopic, 'national' | 'international' | 'state' | 'city' | 'breaking'>, { hi: string[]; en: string[] }> = {
  politics: {
    hi: ['चुनाव', 'भाजपा', 'कांग्रेस', 'मुख्यमंत्री', 'प्रधानमंत्री', 'विधायक', 'सांसद', 'मंत्री', 'विपक्ष', 'राजनीति', 'विधानसभा', 'लोकसभा', 'राज्यसभा'],
    en: ['election', 'bjp', 'congress', 'chief minister', 'prime minister', 'mla', 'mp', 'minister', 'opposition', 'politics', 'assembly', 'lok sabha', 'rajya sabha', 'parliament'],
  },
  business: {
    hi: ['कारोबार', 'व्यापार', 'शेयर', 'सेंसेक्स', 'निफ्टी', 'बाजार', 'कंपनी', 'जीएसटी', 'आरबीआई', 'महंगाई', 'निर्यात', 'आयात', 'उद्योग', 'बजट'],
    en: ['business', 'market', 'stock', 'sensex', 'nifty', 'company', 'gst', 'rbi', 'inflation', 'export', 'import', 'industry', 'economy', 'budget', 'startup'],
  },
  technology: {
    hi: ['तकनीक', 'टेक्नोलॉजी', 'मोबाइल', 'स्मार्टफोन', 'इंटरनेट', 'साइबर', 'एआई', 'ऐप', 'सॉफ्टवेयर', 'इसरो', 'उपग्रह'],
    en: ['technology', 'tech', 'smartphone', 'mobile', 'internet', 'cyber', 'artificial intelligence', 'ai', 'app', 'software', 'isro', 'satellite', 'digital'],
  },
  sports: {
    hi: ['क्रिकेट', 'खेल', 'मैच', 'टूर्नामेंट', 'ओलंपिक', 'फुटबॉल', 'हॉकी', 'खिलाड़ी', 'विश्व कप', 'आईपीएल', 'कबड्डी'],
    en: ['cricket', 'sport', 'sports', 'match', 'tournament', 'olympic', 'football', 'hockey', 'player', 'world cup', 'ipl', 'kabaddi', 'medal'],
  },
  education: {
    hi: ['शिक्षा', 'स्कूल', 'कॉलेज', 'विश्वविद्यालय', 'परीक्षा', 'रिजल्ट', 'परिणाम', 'छात्र', 'बोर्ड', 'प्रवेश', 'भर्ती'],
    en: ['education', 'school', 'college', 'university', 'exam', 'result', 'student', 'board exam', 'admission', 'recruitment', 'neet', 'jee', 'cbse'],
  },
  entertainment: {
    hi: ['फिल्म', 'बॉलीवुड', 'अभिनेता', 'अभिनेत्री', 'गाना', 'सिनेमा', 'वेब सीरीज', 'टीवी', 'मनोरंजन'],
    en: ['film', 'movie', 'bollywood', 'actor', 'actress', 'song', 'cinema', 'web series', 'tv show', 'entertainment', 'box office'],
  },
  health: {
    hi: ['स्वास्थ्य', 'अस्पताल', 'बीमारी', 'डॉक्टर', 'वायरस', 'टीका', 'वैक्सीन', 'दवा', 'इलाज', 'संक्रमण'],
    en: ['health', 'hospital', 'disease', 'doctor', 'virus', 'vaccine', 'medicine', 'treatment', 'infection', 'outbreak'],
  },
  crime: {
    hi: ['हत्या', 'गिरफ्तार', 'अपराध', 'लूट', 'आरोपी', 'एफआईआर', 'चोरी', 'धोखाधड़ी', 'अपहरण', 'पुलिस', 'दुष्कर्म'],
    en: ['murder', 'arrested', 'crime', 'robbery', 'accused', 'fir', 'theft', 'fraud', 'kidnap', 'police', 'killed'],
  },
  government_schemes: {
    hi: ['योजना', 'लाभार्थी', 'सब्सिडी', 'पेंशन', 'आवास योजना', 'किसान सम्मान', 'राशन', 'आयुष्मान', 'लाडली', 'सरकारी योजना'],
    en: ['scheme', 'yojana', 'beneficiary', 'beneficiaries', 'subsidy', 'pension', 'welfare', 'ayushman', 'pm-kisan', 'ration card'],
  },
};

const INTERNATIONAL = {
  hi: ['अमेरिका', 'चीन', 'पाकिस्तान', 'रूस', 'यूक्रेन', 'ब्रिटेन', 'नेपाल', 'बांग्लादेश', 'श्रीलंका', 'इजराइल', 'ईरान', 'संयुक्त राष्ट्र', 'विदेश', 'दुनिया', 'अंतरराष्ट्रीय'],
  en: ['united states', 'usa', 'us president', 'china', 'pakistan', 'russia', 'ukraine', 'britain', 'uk', 'nepal', 'bangladesh', 'sri lanka', 'israel', 'iran', 'united nations', 'world', 'international', 'global'],
};

const BREAKING = { hi: ['ब्रेकिंग', 'बड़ी खबर', 'अभी-अभी', 'ताजा खबर'], en: ['breaking', 'just in', 'live updates'] };

/** Indian states and union territories (Hindi / English). */
export const STATES: { hi: string; en: string }[] = [
  ['आंध्र प्रदेश', 'Andhra Pradesh'], ['अरुणाचल प्रदेश', 'Arunachal Pradesh'], ['असम', 'Assam'], ['बिहार', 'Bihar'], ['छत्तीसगढ़', 'Chhattisgarh'],
  ['गोवा', 'Goa'], ['गुजरात', 'Gujarat'], ['हरियाणा', 'Haryana'], ['हिमाचल प्रदेश', 'Himachal Pradesh'], ['झारखंड', 'Jharkhand'], ['कर्नाटक', 'Karnataka'],
  ['केरल', 'Kerala'], ['मध्य प्रदेश', 'Madhya Pradesh'], ['महाराष्ट्र', 'Maharashtra'], ['मणिपुर', 'Manipur'], ['मेघालय', 'Meghalaya'], ['मिजोरम', 'Mizoram'],
  ['नगालैंड', 'Nagaland'], ['ओडिशा', 'Odisha'], ['पंजाब', 'Punjab'], ['राजस्थान', 'Rajasthan'], ['सिक्किम', 'Sikkim'], ['तमिलनाडु', 'Tamil Nadu'],
  ['तेलंगाना', 'Telangana'], ['त्रिपुरा', 'Tripura'], ['उत्तर प्रदेश', 'Uttar Pradesh'], ['उत्तराखंड', 'Uttarakhand'], ['पश्चिम बंगाल', 'West Bengal'],
  ['दिल्ली', 'Delhi'], ['जम्मू-कश्मीर', 'Jammu and Kashmir'], ['लद्दाख', 'Ladakh'], ['चंडीगढ़', 'Chandigarh'], ['पुडुचेरी', 'Puducherry'],
  ['अंडमान और निकोबार', 'Andaman and Nicobar'], ['दादरा और नगर हवेली और दमन और दीव', 'Dadra and Nagar Haveli and Daman and Diu'], ['लक्षद्वीप', 'Lakshadweep'],
].map(([hi, en]) => ({ hi, en }));

/** Beats mapped to likely category names (Hindi / English) so a story can be routed to an existing category. */
const TOPIC_CATEGORY_NAMES: Partial<Record<NewsTopic, string[]>> = {
  national: ['देश', 'भारत', 'राष्ट्रीय', 'national', 'india', 'nation'],
  international: ['विदेश', 'दुनिया', 'अंतरराष्ट्रीय', 'world', 'international'],
  politics: ['राजनीति', 'politics'],
  business: ['व्यापार', 'कारोबार', 'बिजनेस', 'अर्थव्यवस्था', 'business', 'economy'],
  technology: ['टेक', 'तकनीक', 'टेक्नोलॉजी', 'technology', 'tech'],
  sports: ['खेल', 'sports', 'sport'],
  education: ['शिक्षा', 'करियर', 'education', 'career'],
  entertainment: ['मनोरंजन', 'entertainment', 'bollywood'],
  health: ['स्वास्थ्य', 'सेहत', 'health'],
  crime: ['अपराध', 'क्राइम', 'crime'],
  government_schemes: ['सरकारी योजना', 'योजना', 'योजनाएं', 'schemes', 'government schemes', 'yojana'],
};

function has(text: string, lower: string, words: { hi: string[]; en: string[] }) {
  return words.hi.some((w) => text.includes(w)) || words.en.some((w) => new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')}([^a-z]|$)`).test(lower));
}

export interface CategoryLite {
  _id: unknown;
  name: string;
  englishName?: string;
  isDistrict?: boolean;
  parent?: unknown;
}

let cache: { at: number; cats: CategoryLite[] } | null = null;
/** Active categories (cached for 5 minutes: classification runs for every collected item). */
export async function activeCategories(): Promise<CategoryLite[]> {
  if (cache && Date.now() - cache.at < 5 * 60_000) return cache.cats;
  const cats = (await CategoryModel.find({ isActive: true }).select('name englishName isDistrict parent').lean()) as CategoryLite[];
  cache = { at: Date.now(), cats };
  return cats;
}
export function clearCategoryCache() {
  cache = null;
}

function mentions(text: string, lower: string, name?: string) {
  if (!name || name.trim().length < 3) return false;
  const n = name.trim();
  return /[a-z]/i.test(n) ? new RegExp(`(^|[^a-z])${n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`).test(lower) : text.includes(n);
}

/** "Business & Economy" → ["business & economy", "business", "economy"] (plus the Hindi name). */
function categoryNameParts(c: CategoryLite): string[] {
  const out = [c.name.trim().toLowerCase()];
  const en = (c.englishName || '').trim().toLowerCase();
  if (en) out.push(en, ...en.split(/\s*(?:&|,|\/|\band\b)\s*/).filter(Boolean));
  return out;
}

export interface Classification {
  topics: NewsTopic[];
  locations: string[];
  suggestedCategory?: string;
}

/**
 * @param text headline + teaser
 * @param source the source's configured beats, scope and region
 */
export function classifyStory(
  text: string,
  source: { topics?: string[]; scope?: string; region?: string },
  categories: CategoryLite[],
): Classification {
  const lower = text.toLowerCase();
  const topics = new Set<NewsTopic>();
  for (const [topic, words] of Object.entries(TOPIC_KEYWORDS)) if (has(text, lower, words)) topics.add(topic as NewsTopic);
  if (has(text, lower, BREAKING)) topics.add('breaking');
  for (const t of source.topics || []) if ((NEWS_TOPICS as readonly string[]).includes(t)) topics.add(t as NewsTopic);

  // Places: district/city categories first (most specific), then states.
  const locations: string[] = [];
  const placeCategories = categories.filter((c) => c.isDistrict && (mentions(text, lower, c.name) || mentions(text, lower, c.englishName)));
  for (const c of placeCategories) locations.push(c.englishName || c.name);
  const states = STATES.filter((s) => text.includes(s.hi) || mentions(text, lower, s.en));
  for (const s of states) locations.push(s.en);
  if (!locations.length && source.region) locations.push(source.region);

  if (placeCategories.length || source.scope === 'local') topics.add('city');
  else if (states.length || source.scope === 'state') topics.add('state');
  if (has(text, lower, INTERNATIONAL) || source.scope === 'international') topics.add('international');
  else if (!placeCategories.length && !states.length && (source.scope === 'national' || !source.scope)) topics.add('national');

  // Category suggestion: a matching district category, else a beat category, else nothing (source default applies later).
  let suggestedCategory: string | undefined;
  if (placeCategories.length) suggestedCategory = String(placeCategories[0]._id);
  else {
    const order: NewsTopic[] = ['crime', 'sports', 'business', 'technology', 'education', 'entertainment', 'health', 'government_schemes', 'politics', 'international', 'national'];
    for (const t of order) {
      if (!topics.has(t)) continue;
      const names = TOPIC_CATEGORY_NAMES[t] || [];
      const cat = categories.find((c) => !c.isDistrict && names.some((n) => categoryNameParts(c).includes(n.toLowerCase())));
      if (cat) {
        suggestedCategory = String(cat._id);
        break;
      }
    }
  }
  return { topics: [...topics], locations: [...new Set(locations)].slice(0, 8), suggestedCategory };
}

/** Known places (states + district categories) mentioned in a text, as canonical English names. Used by the claim check. */
export function placesIn(text: string, categories: CategoryLite[]): Set<string> {
  const lower = text.toLowerCase();
  const out = new Set<string>();
  for (const s of STATES) if (text.includes(s.hi) || mentions(text, lower, s.en)) out.add(s.en.toLowerCase());
  for (const c of categories) if (c.isDistrict && (mentions(text, lower, c.name) || mentions(text, lower, c.englishName))) out.add((c.englishName || c.name).toLowerCase());
  return out;
}

type GeoCat = { _id: unknown; name: string; englishName?: string; slug?: string; isDistrict?: boolean; parent?: unknown };

/**
 * Geography guard for the AI's category choice (the newsroom is Madhya Pradesh-based, and models tend to pick
 * "मध्य प्रदेश" for any Indian story). A Madhya Pradesh / district category is kept only when the story actually
 * names Madhya Pradesh or that district; otherwise the story is filed by its real geography:
 * international → दुनिया, another state → "राज्य" (if such a category exists) else भारत, national → भारत.
 * A non-regional beat category suggested by the classifier (sports, business…) wins over the generic ones.
 */
export function regionalCategoryFix(categoryId: string, story: { text: string; scope?: string; suggested?: string }, cats: GeoCat[]): { categoryId: string; note?: string } {
  const byId = new Map(cats.map((c) => [String(c._id), c]));
  const chosen = byId.get(categoryId);
  if (!chosen) return { categoryId };
  const districts = cats.find((c) => c.slug === 'jile');
  const isRegional = (c?: GeoCat) => Boolean(c && (c.slug === 'madhya-pradesh' || c.isDistrict || (districts && (String(c._id) === String(districts._id) || String(c.parent) === String(districts._id)))));
  if (!isRegional(chosen)) return { categoryId };
  const text = story.text;
  const lower = text.toLowerCase();
  const mentionsMp = text.includes('मध्य प्रदेश') || text.includes('मध्यप्रदेश') || /madhya pradesh/i.test(text);
  const districtHit = (c: GeoCat) => mentions(text, lower, c.name) || mentions(text, lower, c.englishName);
  const keep = chosen.isDistrict ? districtHit(chosen) : mentionsMp || cats.some((c) => c.isDistrict && districtHit(c));
  if (keep) return { categoryId };
  const pick = (...slugs: string[]) => slugs.map((s) => cats.find((c) => c.slug === s)).find(Boolean);
  const otherState = STATES.some((s) => s.en !== 'Madhya Pradesh' && (text.includes(s.hi) || mentions(text, lower, s.en)));
  const suggested = story.suggested ? byId.get(story.suggested) : undefined;
  const target =
    suggested && !isRegional(suggested) && !['bharat', 'duniya'].includes(suggested.slug || '')
      ? suggested
      : story.scope === 'international' || has(text, lower, INTERNATIONAL)
        ? pick('duniya', 'bharat')
        : otherState
          ? pick('rajya', 'states', 'bharat')
          : pick('bharat', 'desh', 'national');
  if (!target) return { categoryId };
  return { categoryId: String(target._id), note: `Category changed from "${chosen.name}" to "${target.name}": the story does not mention Madhya Pradesh${chosen.isDistrict ? ` or ${chosen.name}` : ''}.` };
}

export async function regionalCategoryFixFromDb(categoryId: string, story: { text: string; scope?: string; suggested?: string }) {
  const cats = (await CategoryModel.find({ isActive: true }).select('name englishName slug isDistrict parent').lean()) as GeoCat[];
  return regionalCategoryFix(categoryId, story, cats);
}
