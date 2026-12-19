import { extractNumbers } from './dedupe';
import type { VerificationStatus } from '../../models';

/**
 * Topics that always need a human to verify facts before publication, and that are NEVER published
 * automatically (whatever the settings say). Detection is a keyword pre-screen (plus the AI's own
 * classification at draft time); it can over-flag, never "clear" a story.
 */
export const SENSITIVE_TOPICS = [
  'politics',
  'elections',
  'crime',
  'communal',
  'health',
  'finance',
  'allegations',
  'national_security',
  'disaster',
  'legal',
  'viral_claim',
] as const;
export type SensitiveTopic = (typeof SENSITIVE_TOPICS)[number];

export const SENSITIVITY_KEYWORDS: Record<SensitiveTopic, { hi: string[]; en: string[] }> = {
  politics: {
    hi: ['चुनाव', 'भाजपा', 'कांग्रेस', 'मुख्यमंत्री', 'प्रधानमंत्री', 'विधायक', 'सांसद', 'मंत्री', 'विपक्ष', 'राजनीति', 'पार्टी', 'मतदान', 'विधानसभा', 'लोकसभा'],
    en: ['election', 'bjp', 'congress', 'chief minister', 'prime minister', 'mla', 'minister', 'opposition', 'politics', 'political', 'party', 'poll', 'assembly', 'lok sabha', 'parliament'],
  },
  elections: {
    hi: ['चुनाव', 'मतदान', 'मतगणना', 'निर्वाचन', 'उपचुनाव', 'प्रत्याशी', 'उम्मीदवार', 'ईवीएम', 'आचार संहिता', 'नामांकन'],
    en: ['election', 'elections', 'polling', 'vote count', 'counting of votes', 'bypoll', 'by-election', 'candidate', 'evm', 'model code of conduct', 'nomination', 'election commission'],
  },
  allegations: {
    hi: ['आरोप', 'आरोपित', 'कथित', 'कथित तौर', 'घोटाला', 'भ्रष्टाचार', 'रिश्वत', 'शिकायत दर्ज'],
    en: ['alleged', 'allegedly', 'allegation', 'allegations', 'accused of', 'scam', 'corruption', 'bribe', 'bribery', 'complaint filed'],
  },
  crime: {
    hi: ['हत्या', 'बलात्कार', 'दुष्कर्म', 'गिरफ्तार', 'अपराध', 'लूट', 'आरोपी', 'एफआईआर', 'हमला', 'चोरी', 'धोखाधड़ी', 'अपहरण', 'पुलिस'],
    en: ['murder', 'rape', 'arrested', 'arrest', 'crime', 'robbery', 'accused', 'fir', 'assault', 'theft', 'fraud', 'kidnap', 'police', 'killed'],
  },
  communal: {
    hi: ['सांप्रदायिक', 'दंगा', 'मंदिर', 'मस्जिद', 'चर्च', 'गुरुद्वारा', 'हिंदू', 'मुस्लिम', 'ईसाई', 'सिख', 'धार्मिक', 'धर्म', 'जाति', 'दलित', 'धर्मांतरण'],
    en: ['communal', 'riot', 'temple', 'mosque', 'church', 'gurdwara', 'hindu', 'muslim', 'christian', 'sikh', 'religious', 'religion', 'caste', 'dalit', 'conversion', 'blasphemy'],
  },
  health: {
    hi: ['अस्पताल', 'बीमारी', 'वायरस', 'टीका', 'वैक्सीन', 'दवा', 'संक्रमण', 'महामारी', 'मौत', 'इलाज', 'डॉक्टर', 'उपचार', 'लक्षण', 'स्वास्थ्य'],
    en: ['hospital', 'disease', 'virus', 'vaccine', 'medicine', 'infection', 'outbreak', 'pandemic', 'death', 'treatment', 'covid', 'doctor', 'doctors', 'symptom', 'symptoms', 'cure', 'medical', 'diet'],
  },
  finance: {
    hi: ['शेयर', 'सेंसेक्स', 'निफ्टी', 'आरबीआई', 'बैंक', 'ब्याज', 'निवेश', 'कर्ज', 'जीएसटी', 'बजट', 'महंगाई', 'म्यूचुअल फंड', 'बीमा'],
    en: ['stock', 'stocks', 'sensex', 'nifty', 'rbi', 'bank', 'interest rate', 'investment', 'invest', 'loan', 'gst', 'budget', 'inflation', 'crypto', 'ipo', 'mutual fund', 'insurance', 'returns', 'trading', 'shares'],
  },
  national_security: {
    hi: ['सेना', 'आतंक', 'घुसपैठ', 'रक्षा मंत्रालय', 'सुरक्षा बल', 'जवान', 'नक्सल', 'माओवादी', 'मिसाइल', 'खुफिया', 'सीमा पर', 'राष्ट्रीय सुरक्षा', 'सैन्य'],
    en: ['army', 'military', 'terror', 'terrorist', 'terrorism', 'border', 'infiltration', 'defence', 'defense', 'national security', 'militant', 'militants', 'naxal', 'maoist', 'missile', 'intelligence agency', 'soldier', 'soldiers', 'armed forces'],
  },
  disaster: {
    hi: ['मौत', 'मृत्यु', 'मृतक', 'निधन', 'शव', 'हादसा', 'हादसे', 'दुर्घटना', 'आपदा', 'बाढ़', 'भूकंप', 'आग लग', 'आगजनी', 'विस्फोट', 'धमाका', 'चक्रवात', 'भूस्खलन', 'आपातकाल', 'बचाव अभियान', 'घायल', 'जान गई', 'लापता'],
    en: ['death', 'deaths', 'died', 'dies', 'dead', 'killed', 'accident', 'crash', 'disaster', 'flood', 'floods', 'earthquake', 'fire', 'explosion', 'blast', 'cyclone', 'landslide', 'emergency', 'rescue', 'injured', 'casualties', 'tragedy', 'missing'],
  },
  legal: {
    hi: ['अदालत', 'कोर्ट', 'न्यायालय', 'मुकदमा', 'याचिका', 'सुनवाई', 'जमानत', 'सजा', 'अवमानना', 'केस दर्ज', 'मामला दर्ज', 'कानूनी नोटिस', 'मानहानि'],
    en: ['court', 'lawsuit', 'petition', 'hearing', 'bail', 'convicted', 'sentenced', 'verdict', 'charged', 'indicted', 'sued', 'defamation', 'legal notice', 'case registered'],
  },
  viral_claim: {
    hi: ['वायरल', 'फर्जी', 'अफवाह', 'दावा किया जा रहा', 'फैक्ट चेक', 'भ्रामक', 'सोशल मीडिया पर दावा'],
    en: ['viral', 'fake news', 'rumour', 'rumor', 'rumours', 'misleading', 'fact check', 'fact-check', 'hoax', 'deepfake', 'claims on social media', 'unverified'],
  },
};

export function detectSensitivity(text: string): SensitiveTopic[] {
  const lower = text.toLowerCase();
  return SENSITIVE_TOPICS.filter((topic) => {
    const { hi, en } = SENSITIVITY_KEYWORDS[topic];
    return hi.some((w) => lower.includes(w)) || en.some((w) => new RegExp(`\\b${w.replace(/ /g, '\\s+')}\\b`, 'i').test(lower));
  });
}

/* ------------------------------------------------------------------------------------------------
 * Routine public notices from approved official catalog sources (e.g. MyGov contests).
 *
 * The AI is told "when unsure, include it", so it labels almost every government notice "politics".
 * An AI-only "politics" label (one the deterministic keyword screen did NOT find) may be set aside,
 * and only when ALL of these hold:
 *   1. every story in the cluster comes from an approved official public catalog source;
 *   2. a source headline is clearly a contest, quiz, winner announcement or call for suggestions;
 *   3. the keyword screen finds no politics / elections / communal / allegation term anywhere;
 *   4. no political statement or campaign marker appears (Mann Ki Baat, party, leader, vote, rally...).
 * Nothing else changes: every other sensitive topic, the politics beat and all evidence and quality
 * rules still apply. The exemption never adds publishability by itself.
 * ---------------------------------------------------------------------------------------------- */

/** Catalog keys of official sources whose routine notices may use the exemption. */
export const ROUTINE_NOTICE_CATALOG_KEYS = ['mygov-hi', 'mygov-en'] as const;

const ROUTINE_NOTICE_EN: RegExp[] = [
  /\bcontests?\b/i,
  /\bcompetitions?\b/i,
  /\bquiz(zes)?\b/i,
  /\bchallenge\b/i,
  /\bwinners?\s+announce/i,
  /\bannounce\w*\s+(of\s+)?(the\s+)?winners?\b/i,
  /\binvit\w*\s+(ideas|suggestions|comments|inputs|entries|nominations|feedback)\b/i,
  /\b(ideas|suggestions|comments|inputs|entries)\s+(are\s+)?invited\b/i,
  /\bsuggest\s+ideas\b/i,
];
const ROUTINE_NOTICE_HI = ['प्रतियोगिता', 'क्विज़', 'क्विज', 'प्रश्नोत्तरी', 'विजेता', 'सुझाव आमंत्रित', 'विचार आमंत्रित', 'सुझाव मांगे', 'सुझाव माँगे', 'प्रविष्टियाँ आमंत्रित', 'प्रविष्टियां आमंत्रित'];

/** Political statements / campaigns that keep a notice in review even if no keyword fired. */
const POLITICAL_MARKERS_EN = [
  'mann ki baat', 'mkb', 'modi', 'rally', 'rallies', 'manifesto', 'vote', 'votes', 'voting', 'voter', 'voters',
  'campaign trail', 'political', 'party', 'parties', 'aap', 'samajwadi', 'bsp', 'tmc', 'dmk', 'shiv sena', 'leader of',
];
const POLITICAL_MARKERS_HI = ['मन की बात', 'मोदी', 'रैली', 'घोषणापत्र', 'घोषणा पत्र', 'वोट', 'मतदाता', 'नेता', 'चुनाव प्रचार', 'राजनीतिक', 'दल के', 'पार्टी'];

/** Topics whose keyword hit always blocks the exemption. */
const EXEMPTION_BLOCKING_TOPICS: SensitiveTopic[] = ['politics', 'elections', 'communal', 'allegations'];

const hasEnWord = (text: string, w: string) => new RegExp(`\\b${w.replace(/ /g, '\\s+')}\\b`, 'i').test(text);

export function isRoutinePublicNoticeTitle(title: string): boolean {
  const t = (title || '').toLowerCase();
  return ROUTINE_NOTICE_EN.some((r) => r.test(t)) || ROUTINE_NOTICE_HI.some((w) => t.includes(w));
}

export function politicalMarkers(text: string): string[] {
  const t = (text || '').toLowerCase();
  return [...POLITICAL_MARKERS_HI.filter((w) => t.includes(w)), ...POLITICAL_MARKERS_EN.filter((w) => hasEnWord(t, w))];
}

export interface RoutineNoticeInput {
  /** One entry per story in the cluster. */
  sources: { catalogKey?: string | null; rightsMode?: string; title: string; description?: string }[];
  /** Generated article text (Hindi + English) and category names. */
  articleText: string;
}

/** Decides whether an AI-only "politics" label may be set aside. Pure: no database, no network. */
export function routinePublicNoticeExemption(input: RoutineNoticeInput): { exempt: boolean; reason: string } {
  const { sources, articleText } = input;
  if (!sources.length) return { exempt: false, reason: 'No source story.' };
  const approved = sources.every(
    (s) => s.rightsMode === 'official_public' && !!s.catalogKey && (ROUTINE_NOTICE_CATALOG_KEYS as readonly string[]).includes(s.catalogKey),
  );
  if (!approved) return { exempt: false, reason: 'Not every source is an approved official catalog source.' };
  if (!sources.some((s) => isRoutinePublicNoticeTitle(s.title))) return { exempt: false, reason: 'The source headline is not a contest, quiz, winner announcement or call for suggestions.' };
  const allText = [...sources.map((s) => `${s.title}\n${s.description || ''}`), articleText].join('\n');
  const blocking = detectSensitivity(allText).filter((t) => EXEMPTION_BLOCKING_TOPICS.includes(t));
  if (blocking.length) return { exempt: false, reason: `Keyword screen found: ${blocking.join(', ')}.` };
  const markers = politicalMarkers(allText);
  if (markers.length) return { exempt: false, reason: `Political marker(s): ${[...new Set(markers)].slice(0, 5).join(', ')}.` };
  return { exempt: true, reason: 'Routine public notice from an approved official source; no political, election, communal or allegation term found.' };
}

export interface ClusterMember {
  sourceName: string;
  source: string;
  trustLevel: string;
  rightsMode: string;
  title: string;
  description: string;
}

/**
 * Automated, transparent pre-check over the story cluster. It only reports what it can actually
 * observe (how many distinct sources carried the story, whether an official source is among them,
 * numbers that differ between sources). It never claims facts were verified.
 */
export function precheckCluster(members: ClusterMember[]): {
  status: VerificationStatus;
  sourceCount: number;
  hasOfficialSource: boolean;
  conflicts: string[];
  notes: string[];
} {
  const bySource = new Map<string, ClusterMember[]>();
  for (const m of members) bySource.set(m.source, [...(bySource.get(m.source) || []), m]);
  const sourceCount = bySource.size;
  const hasOfficialSource = members.some((m) => m.trustLevel === 'official' || m.rightsMode === 'official_public');

  const conflicts: string[] = [];
  if (sourceCount >= 2) {
    const numbers = [...bySource.entries()].map(([, ms]) => ({
      name: ms[0].sourceName,
      nums: new Set(ms.flatMap((m) => extractNumbers(`${m.title} ${m.description}`))),
    }));
    const withNumbers = numbers.filter((n) => n.nums.size);
    if (withNumbers.length >= 2) {
      const all = new Set(withNumbers.flatMap((n) => [...n.nums]));
      const notShared = [...all].filter((x) => !withNumbers.every((n) => n.nums.has(x)));
      if (notShared.length) {
        conflicts.push(
          `Numbers differ between sources (automated check): ${withNumbers.map((n) => `${n.name}: ${[...n.nums].join(', ')}`).join(' | ')}`,
        );
      }
    }
  }

  const notes = [
    `Automated pre-check, not a verification: ${sourceCount} distinct source(s) carried this story${hasOfficialSource ? ', including an official source' : ''}.`,
  ];
  let status: VerificationStatus;
  if (conflicts.length) status = 'conflicting';
  else if (hasOfficialSource) status = 'official_source';
  else if (sourceCount >= 2) status = 'corroborated';
  else status = 'single_source';
  if (status === 'corroborated') notes.push('"Corroborated" means at least two independent outlets ran the same headline. Individual facts still need checking.');
  return { status, sourceCount, hasOfficialSource, conflicts, notes };
}
