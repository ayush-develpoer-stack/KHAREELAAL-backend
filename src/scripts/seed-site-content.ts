/**
 * Sample website copy so the public site looks complete before the official details are entered.
 *
 *   npm run seed:site-content
 *
 * Rules:
 *  - fills a setting ONLY when it is empty; anything an admin has entered is never overwritten;
 *  - every field it fills is listed in WebsiteSettings.sampleFields, so the admin shows it as
 *    "SAMPLE CONTENT" until someone saves a different value (Admin → Website Settings / SEO);
 *  - never writes contact details (email, phone, address), the editor's name, social profile URLs,
 *    verification codes, founding date or any credential — those need genuine information. The
 *    public site already hides empty ones ("contact details will be added soon");
 *  - the copy describes only what the site actually has (sections, editorial review workflow,
 *    corrections policy, news submission form): no audience figures, awards, partners or history;
 *  - categories: adds an English name / English description only where missing (translations of the
 *    existing Hindi descriptions);
 *  - refuses NODE_ENV=production and non-local databases (--allow-remote to override).
 */
import { env } from '../config/env';
import { connectDatabase, describeMongoUri, disconnectDatabase } from '../config/db';
import { CategoryModel } from '../models/Category';
import { WebsiteSettingsModel } from '../models/WebsiteSettings';

const has = (flag: string) => process.argv.slice(2).includes(flag);

const SITE_SAMPLES: Record<string, string> = {
  description: 'देश, प्रदेश और दुनिया की ताज़ा खबरें, राजनीति, शिक्षा, व्यापार, खेल और तकनीक से जुड़ी विश्वसनीय जानकारी।',
  descriptionEnglish: 'Latest news from India, Madhya Pradesh and the world, with reliable coverage of politics, education, business, sports and technology.',
  aboutText: [
    'खबरीलाल (KHAREELAAL) एक डिजिटल समाचार मंच है, जो मध्य प्रदेश, देश और दुनिया की खबरें सरल हिंदी में पाठकों तक पहुँचाता है।',
    'हमारी कवरेज में राष्ट्रीय और क्षेत्रीय समाचार, ज़िलों की खबरें, शिक्षा, अर्थव्यवस्था और कारोबार, तकनीक, खेल, कृषि, स्वास्थ्य, पर्यावरण तथा जनहित से जुड़े विषय शामिल हैं। जिन खबरों का संपादक द्वारा समीक्षित अंग्रेज़ी अनुवाद उपलब्ध है, वे अंग्रेज़ी में भी पढ़ी जा सकती हैं।',
    'हर खबर प्रकाशन से पहले संपादकीय समीक्षा से गुज़रती है। तथ्यों की जाँच, स्रोतों की स्पष्टता और त्रुटि सुधार की पारदर्शी प्रक्रिया हमारी संपादकीय नीति का हिस्सा है। किसी गलती की जानकारी मिलने पर उसे सुधारकर पाठकों को बताया जाता है।',
    'पाठक अपने क्षेत्र की खबरें, सूचनाएँ और सुझाव ‘खबर भेजें’ पेज के माध्यम से हमें भेज सकते हैं।',
  ].join('\n\n'),
  footerText: 'खबरीलाल — मध्य प्रदेश, देश और दुनिया की खबरें, सरल हिंदी में।',
  'seo.defaultTitle': 'खबरीलाल — मध्य प्रदेश, भारत और दुनिया की ताज़ा खबरें',
  'seo.defaultDescription': 'मध्य प्रदेश, भारत और दुनिया की ताज़ा खबरें: राजनीति, शिक्षा, अर्थव्यवस्था, तकनीक, खेल, कृषि और ज़िलों के समाचार हिंदी में।',
  'seo.defaultTitleEnglish': 'KHAREELAAL — Latest news from Madhya Pradesh, India and the world',
  'seo.defaultDescriptionEnglish': 'Latest news from Madhya Pradesh, India and the world: politics, education, economy, technology, sports, agriculture and district news.',
  'seo.newsPublicationName': 'खबरीलाल',
};

const CATEGORY_ENGLISH: Record<string, { name?: string; description: string }> = {
  'madhya-pradesh': { description: 'Latest news from Madhya Pradesh: government, administration and public life.' },
  bharat: { description: 'Top news from across India.' },
  rajniti: { description: 'News on politics, elections and policy decisions.' },
  arthvyavastha: { description: 'News on markets, business, budgets and the economy.' },
  shiksha: { description: 'News about schools, colleges, examinations and results.' },
  swasthya: { description: 'News on health, medicine and lifestyle.' },
  takneek: { description: 'News from technology, gadgets and the digital world.' },
  krishi: { description: 'News on farming, farmers, mandi prices and agriculture schemes.' },
  duniya: { description: 'Top news from around the world.' },
  samaj: { description: 'News on society, culture and public interest.' },
  rozgar: { description: 'News on government and private jobs, recruitment and careers.' },
  paryavaran: { description: 'News on the environment, weather and climate.' },
  vishesh: { description: 'Special reports, analysis and ground stories.' },
  jile: { description: 'News from the districts of Madhya Pradesh.' },
  bhopal: { name: 'Bhopal', description: 'Latest news from Bhopal district.' },
  indore: { name: 'Indore', description: 'Latest news from Indore district.' },
  jabalpur: { name: 'Jabalpur', description: 'Latest news from Jabalpur district.' },
  gwalior: { name: 'Gwalior', description: 'Latest news from Gwalior district.' },
  ujjain: { name: 'Ujjain', description: 'Latest news from Ujjain district.' },
  sagar: { name: 'Sagar', description: 'Latest news from Sagar district.' },
  rewa: { name: 'Rewa', description: 'Latest news from Rewa district.' },
  satna: { name: 'Satna', description: 'Latest news from Satna district.' },
  ratlam: { name: 'Ratlam', description: 'Latest news from Ratlam district.' },
  chhindwara: { name: 'Chhindwara', description: 'Latest news from Chhindwara district.' },
  dewas: { name: 'Dewas', description: 'Latest news from Dewas district.' },
  narmadapuram: { name: 'Narmadapuram (Hoshangabad)', description: 'Latest news from Narmadapuram (Hoshangabad) district.' },
};

const valueAt = (obj: Record<string, unknown>, dotted: string) =>
  dotted.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);

async function main() {
  if (env.isProduction) throw new Error('Refusing to run: NODE_ENV=production. Enter real content in the admin instead.');
  const where = describeMongoUri(env.MONGODB_URI);
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(where) && !has('--allow-remote')) {
    throw new Error(`Refusing to run against a non-local database (${where.split('/')[0]}). Add --allow-remote only if intended.`);
  }
  await connectDatabase();
  console.log(`Database: ${where}`);

  await WebsiteSettingsModel.updateOne({ key: 'site' }, { $setOnInsert: { key: 'site' } }, { upsert: true });
  const current = (await WebsiteSettingsModel.findOne({ key: 'site' }).lean()) as unknown as Record<string, unknown>;
  const $set: Record<string, unknown> = {};
  const filled: string[] = [];
  for (const [field, text] of Object.entries(SITE_SAMPLES)) {
    const v = valueAt(current, field);
    if (typeof v === 'string' && v.trim()) continue; // keep whatever is there
    $set[field] = text;
    filled.push(field);
  }
  const samples = new Set<string>((current.sampleFields as string[] | undefined) || []);
  for (const f of filled) samples.add(f);
  if (filled.length) {
    $set.sampleFields = [...samples];
    await WebsiteSettingsModel.updateOne({ key: 'site' }, { $set });
  }
  console.log(`Website settings: ${filled.length} empty field(s) filled with sample text${filled.length ? ` (${filled.join(', ')})` : ''}; ${Object.keys(SITE_SAMPLES).length - filled.length} already had a value.`);
  console.log('Left empty on purpose (need genuine details): contact email, phone, address, editor name, social profile links, search-console verification codes, founding date.');

  let catChanges = 0;
  for (const [slug, en] of Object.entries(CATEGORY_ENGLISH)) {
    const c = await CategoryModel.findOne({ slug, isTestData: { $ne: true } }).select('englishName englishDescription').lean();
    if (!c) continue;
    const set: Record<string, string> = {};
    if (en.name && !c.englishName?.trim()) set.englishName = en.name;
    if (!c.englishDescription?.trim()) set.englishDescription = en.description;
    if (Object.keys(set).length) {
      await CategoryModel.updateOne({ _id: c._id }, { $set: set });
      catChanges += 1;
    }
  }
  console.log(`Categories: English name/description added to ${catChanges} categor${catChanges === 1 ? 'y' : 'ies'} (existing values kept).`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase().then(() => process.exit(process.exitCode ?? 0)));
