/**
 * DEMO advertisements – sample campaigns that show how the website looks with advertisers.
 *
 *   npm run seed:demo-ads            # create the demo campaigns (skips any that already exist)
 *   npm run seed:demo-ads -- --reset # remove the demo campaigns, then create them again
 *   npm run seed:demo-ads:clear      # remove ONLY the demo campaigns, their stats and their images
 *
 * Rules:
 *  - every campaign carries isDemoData: true and a demoKey; the advertisers are fictional and the
 *    website labels each creative "DEMO AD / डेमो विज्ञापन". Destinations are the site's own demo
 *    landing page (/hi/demo-ad/<key>), which states that it is a sample advertisement;
 *  - idempotent: a campaign whose demoKey already exists is left untouched (no duplicates, never
 *    overwritten); real campaigns are never read for changes, modified or deleted;
 *  - clearing deletes only advertisements with isDemoData: true AND a demoKey, their AdStat rows,
 *    and the media records this script uploaded (isDemoData + originalName "demo-ad-…");
 *  - images: photographs from Unsplash (Unsplash License, free to use), composed into creatives by
 *    e2e/tools/render-demo-ad-creatives.cjs and stored in backend/seed-assets/demo-ads; uploaded
 *    through the normal image pipeline (Cloudinary when configured, local uploads otherwise);
 *  - --expect-db NAME aborts unless the connected database is exactly NAME (use it for a remote demo database);
 *  - refuses NODE_ENV=production (add --allow-production deliberately; demo ads are still hidden in
 *    production unless ADS_DEMO_IN_PRODUCTION=true) and non-local databases (--allow-remote).
 */
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env';
import { connectDatabase, describeMongoUri, disconnectDatabase } from '../config/db';
import { AdStatModel, AdvertisementModel } from '../models/Advertisement';
import { MediaModel } from '../models/Media';
import { deleteImage, uploadImageBuffer } from '../services/cloudinary.service';
import { ensureAdPlacements } from '../services/ads.service';

const ASSETS = path.resolve(__dirname, '..', '..', 'seed-assets', 'demo-ads');
const argv = process.argv.slice(2);
const has = (flag: string) => argv.includes(flag);
const PHOTO_CREDIT = 'Photo: Unsplash (Unsplash License) · DEMO creative';
/** End of the demo campaigns' flight (IST end of day). */
const DEMO_END = new Date('2027-06-30T18:29:59.000Z');
const argValue = (flag: string) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};

type Type = 'image' | 'banner' | 'sponsored';
interface DemoAd {
  key: string;
  advertiser: string;
  campaign: string;
  type: Type;
  /** creative file suffixes in seed-assets: wide / mobile / box / card */
  image: 'wide' | 'box' | 'card';
  mobile?: 'mobile';
  alt: string;
  title: string;
  body: string;
  cta: string;
  placements: string[];
  priority: number;
  landing: string;
  /** English title / body / landing text for /en/demo-ad/<key>. */
  en: { title: string; body: string; landing: string };
}

const DEMO_ADS: DemoAd[] = [
  {
    key: 'bright-future-academy', advertiser: 'Bright Future Academy', campaign: 'Admissions 2027 – Coaching', type: 'banner', image: 'wide', mobile: 'mobile',
    alt: 'छात्र लैपटॉप के साथ पढ़ाई करते हुए – Bright Future Academy डेमो विज्ञापन', title: 'अपने भविष्य को दें नई उड़ान', body: 'Admissions Open – JEE, NEET और बोर्ड परीक्षा की तैयारी।', cta: 'Enquire Now',
    placements: ['home_top', 'category_top'], priority: 70,
    landing: 'यह एक नमूना (डेमो) विज्ञापन है। Bright Future Academy एक काल्पनिक कोचिंग संस्थान है, जिसका उपयोग केवल यह दिखाने के लिए किया गया है कि शिक्षा संस्थानों के विज्ञापन KHAREELAAL पर कैसे दिखेंगे।',
    en: { title: 'Give your future new wings', body: 'Admissions open – coaching for JEE, NEET and board exams.', landing: 'This is a sample (demo) advertisement. Bright Future Academy is a fictional coaching institute, used only to show how education advertisements will look on KHAREELAAL.' },
  },
  {
    key: 'citycare-hospital', advertiser: 'CityCare Hospital', campaign: 'Specialist OPD – Awareness', type: 'image', image: 'box',
    alt: 'आधुनिक अस्पताल भवन – CityCare Hospital डेमो विज्ञापन', title: 'आपकी सेहत, हमारी प्राथमिकता', body: '24×7 Emergency · Specialist OPD', cta: 'Book an Appointment',
    placements: ['home_sidebar_top', 'article_sidebar'], priority: 60,
    landing: 'यह एक नमूना (डेमो) विज्ञापन है। CityCare Hospital एक काल्पनिक अस्पताल है; यहाँ कोई अपॉइंटमेंट बुक नहीं होता और कोई चिकित्सा सलाह नहीं दी जाती।',
    en: { title: 'Your health, our priority', body: '24×7 Emergency · Specialist OPD', landing: 'This is a sample (demo) advertisement. CityCare Hospital is a fictional hospital; no appointments are booked here and no medical advice is given.' },
  },
  {
    key: 'prime-properties', advertiser: 'Prime Properties', campaign: 'Ready-to-move Homes', type: 'banner', image: 'wide', mobile: 'mobile',
    alt: 'स्विमिंग पूल वाला आधुनिक घर – Prime Properties डेमो विज्ञापन', title: 'अपने सपनों का घर खोजें', body: '2 और 3 BHK घर, रहने के लिए तैयार।', cta: 'Explore Properties',
    placements: ['home_middle', 'article_bottom'], priority: 55,
    landing: 'यह एक नमूना (डेमो) विज्ञापन है। Prime Properties एक काल्पनिक रियल एस्टेट कंपनी है; कोई भी संपत्ति वास्तव में बिक्री के लिए उपलब्ध नहीं है।',
    en: { title: 'Find the home of your dreams', body: '2 and 3 BHK homes, ready to move in.', landing: 'This is a sample (demo) advertisement. Prime Properties is a fictional real-estate company; no property is actually for sale.' },
  },
  {
    key: 'autodrive-motors', advertiser: 'AutoDrive Motors', campaign: 'Year-end Car Offers', type: 'image', image: 'box',
    alt: 'शोरूम में खड़ी कार – AutoDrive Motors डेमो विज्ञापन', title: 'नई कार खरीदने का शानदार मौका', body: 'Year-end offers · Easy EMI', cta: 'View Offers',
    placements: ['home_sidebar_bottom'], priority: 50,
    landing: 'यह एक नमूना (डेमो) विज्ञापन है। AutoDrive Motors एक काल्पनिक डीलरशिप है और यह किसी भी वाहन निर्माता से संबद्ध नहीं है। कोई ऑफ़र वास्तविक नहीं है।',
    en: { title: 'A great time to buy a new car', body: 'Year-end offers · Easy EMI', landing: 'This is a sample (demo) advertisement. AutoDrive Motors is a fictional dealership and is not affiliated with any vehicle manufacturer. No offer is real.' },
  },
  {
    key: 'urban-shopping-hub', advertiser: 'Urban Shopping Hub', campaign: 'Festive Shopping', type: 'banner', image: 'wide', mobile: 'mobile',
    alt: 'कपड़ों की दुकान का अंदरूनी दृश्य – Urban Shopping Hub डेमो विज्ञापन', title: 'त्योहारों की खरीदारी, एक ही जगह', body: 'Fashion · Home · Electronics', cta: 'Shop Now',
    placements: ['footer_top'], priority: 50,
    landing: 'यह एक नमूना (डेमो) विज्ञापन है। Urban Shopping Hub एक काल्पनिक स्टोर है; यहाँ कोई खरीदारी नहीं होती।',
    en: { title: 'All your festive shopping in one place', body: 'Fashion · Home · Electronics', landing: 'This is a sample (demo) advertisement. Urban Shopping Hub is a fictional store; nothing can be bought here.' },
  },
  {
    key: 'food-junction', advertiser: 'Food Junction', campaign: 'New Thali & Tandoori Specials', type: 'sponsored', image: 'card',
    alt: 'पनीर टिक्का की प्लेट – Food Junction डेमो विज्ञापन', title: 'स्वाद जो याद रह जाए', body: 'Food Junction की नई फ़ैमिली थाली और तंदूरी स्पेशल – परिवार के साथ आइए।', cta: 'Explore Menu',
    placements: ['trending', 'category_middle'], priority: 50,
    landing: 'यह एक नमूना (डेमो) प्रायोजित सामग्री है। Food Junction एक काल्पनिक रेस्टोरेंट है; मेन्यू और ऑफ़र केवल प्रदर्शन के लिए हैं।',
    en: { title: 'Flavours you will remember', body: 'New family thali and tandoori specials at Food Junction – come with your family.', landing: 'This is sample (demo) sponsored content. Food Junction is a fictional restaurant; the menu and offers are for display only.' },
  },
  {
    key: 'technova-solutions', advertiser: 'TechNova Solutions', campaign: 'IT Services for Business', type: 'banner', image: 'wide', mobile: 'mobile',
    alt: 'लैपटॉप पर काम करती टीम – TechNova Solutions डेमो विज्ञापन', title: 'आपके बिज़नेस के लिए स्मार्ट IT समाधान', body: 'Websites · Cloud · Custom software', cta: 'Free Consultation',
    placements: ['article_top'], priority: 50,
    landing: 'यह एक नमूना (डेमो) विज्ञापन है। TechNova Solutions एक काल्पनिक IT कंपनी है; कोई सेवा वास्तव में उपलब्ध नहीं है।',
    en: { title: 'Smart IT solutions for your business', body: 'Websites · Cloud · Custom software', landing: 'This is a sample (demo) advertisement. TechNova Solutions is a fictional IT company; no service is actually available.' },
  },
  {
    key: 'smart-skills-institute', advertiser: 'Smart Skills Institute', campaign: 'Computer & Coding Courses', type: 'sponsored', image: 'card',
    alt: 'कंप्यूटर पर सीखते छात्र – Smart Skills Institute डेमो विज्ञापन', title: 'कंप्यूटर और कोडिंग सीखें, करियर बनाएं', body: '3 महीने के प्रैक्टिकल कोर्स – Python, Web Design, Tally। नया बैच जल्द।', cta: 'Free Demo Class',
    placements: ['article_incontent'], priority: 50,
    landing: 'यह एक नमूना (डेमो) प्रायोजित सामग्री है। Smart Skills Institute एक काल्पनिक संस्थान है; कोई कोर्स या बैच वास्तविक नहीं है।',
    en: { title: 'Learn computers and coding, build a career', body: '3-month practical courses – Python, Web Design, Tally. New batch soon.', landing: 'This is sample (demo) sponsored content. Smart Skills Institute is a fictional institute; no course or batch is real.' },
  },
  {
    key: 'safegrow-finance', advertiser: 'SafeGrow Finance', campaign: 'Savings Planner', type: 'image', image: 'box',
    alt: 'सिक्कों के ढेर से उगता पौधा – SafeGrow Finance डेमो विज्ञापन', title: 'छोटी बचत, बड़ा भविष्य', body: 'Savings planning made simple', cta: 'Start Planning',
    placements: ['home_sidebar_middle'], priority: 50,
    landing: 'यह एक नमूना (डेमो) विज्ञापन है। SafeGrow Finance काल्पनिक है और यह कोई बैंक या पंजीकृत वित्तीय संस्था नहीं है। यह कोई वित्तीय सलाह या उत्पाद नहीं है।',
    en: { title: 'Small savings, a big future', body: 'Savings planning made simple', landing: 'This is a sample (demo) advertisement. SafeGrow Finance is fictional and is not a bank or registered financial institution. This is not financial advice or a financial product.' },
  },
  {
    key: 'homefix-services', advertiser: 'HomeFix Services', campaign: 'Home Repairs On Call', type: 'banner', image: 'wide', mobile: 'mobile',
    alt: 'बिजली का काम करता इलेक्ट्रीशियन – HomeFix Services डेमो विज्ञापन', title: 'घर की हर मरम्मत, एक कॉल पर', body: 'Electrician · Plumber · AC service', cta: 'Book a Visit',
    placements: ['footer'], priority: 50,
    landing: 'यह एक नमूना (डेमो) विज्ञापन है। HomeFix Services एक काल्पनिक सेवा प्रदाता है; कोई बुकिंग नहीं होती।',
    en: { title: 'Every home repair, one call away', body: 'Electrician · Plumber · AC service', landing: 'This is a sample (demo) advertisement. HomeFix Services is a fictional service provider; no bookings are made.' },
  },
];

function assertSafeTarget() {
  if (env.isProduction && !has('--allow-production')) {
    throw new Error('Refusing to run: NODE_ENV=production. Demo ads are for previews; add --allow-production only if you really want them in this database (they stay hidden unless ADS_DEMO_IN_PRODUCTION=true).');
  }
  const where = describeMongoUri(env.MONGODB_URI);
  const local = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(where);
  if (!local && !has('--allow-remote')) throw new Error(`Refusing to run against a non-local database (${where.split('/')[0]}). Add --allow-remote only if intended.`);
  return where;
}

async function upload(file: string, alt: string) {
  const full = path.join(ASSETS, file);
  if (!fs.existsSync(full)) throw new Error(`Missing creative: ${full} (run e2e/tools/render-demo-ad-creatives.cjs)`);
  const uploaded = await uploadImageBuffer(fs.readFileSync(full), { folder: 'ads' });
  // isDemoData is added to the media schema with schema.add(), so it is not in the inferred type.
  const record: Record<string, unknown> = { ...uploaded, originalName: `demo-ad-${file}`, alt, credit: PHOTO_CREDIT, usage: 'ad', isDemoData: true };
  await MediaModel.create(record);
  return { url: uploaded.url, publicId: uploaded.publicId, width: uploaded.width, height: uploaded.height, alt };
}

async function clear() {
  const ads = await AdvertisementModel.find({ isDemoData: true, demoKey: { $type: 'string' } }).select('_id demoKey').lean();
  const ids = ads.map((a) => a._id);
  const stats = await AdStatModel.deleteMany({ ad: { $in: ids } });
  const deleted = await AdvertisementModel.deleteMany({ _id: { $in: ids }, isDemoData: true });
  const media = await MediaModel.find({ isDemoData: true, usage: 'ad', originalName: /^demo-ad-/ }).lean();
  let removedImages = 0;
  for (const m of media) {
    await deleteImage(m.publicId).catch((e) => console.warn(`  could not delete image ${m.publicId}: ${(e as Error).message}`));
    await MediaModel.deleteOne({ _id: m._id });
    removedImages += 1;
  }
  console.log(`Removed ${deleted.deletedCount} demo campaigns, ${stats.deletedCount} demo stat rows, ${removedImages} demo images.`);
}

async function seed() {
  await ensureAdPlacements();
  const origin = (env.frontendOrigins[0] || 'http://localhost:3000').replace(/\/$/, '');
  let created = 0;
  let skipped = 0;
  for (const d of DEMO_ADS) {
    if (await AdvertisementModel.exists({ demoKey: d.key })) {
      skipped += 1;
      console.log(`  = ${d.advertiser} (already exists, left unchanged)`);
      continue;
    }
    const image = await upload(`${d.key}-${d.image}.jpg`, d.alt);
    const mobileImage = d.mobile ? await upload(`${d.key}-${d.mobile}.jpg`, d.alt) : undefined;
    const landingImage = d.image === 'card' ? image : await upload(`${d.key}-card.jpg`, d.alt);
    await AdvertisementModel.create({
      campaignName: `DEMO – ${d.advertiser} – ${d.campaign}`,
      advertiser: d.advertiser,
      type: d.type,
      image,
      mobileImage,
      title: d.title,
      body: d.body,
      ctaLabel: d.cta,
      destinationUrl: `${origin}/hi/demo-ad/${d.key}`,
      placements: d.placements,
      devices: ['desktop', 'mobile'],
      priority: d.priority,
      status: 'active',
      startAt: new Date(Date.now() - 60_000),
      // A fixed demo flight, so the admin shows real start/end dates; extend from the dashboard if needed.
      endAt: DEMO_END,
      notes: 'Demo campaign created by npm run seed:demo-ads. Fictional advertiser – not a client or partner of KHAREELAAL. Not commercial revenue.',
      isDemoData: true,
      demoKey: d.key,
      demoLanding: { image: landingImage, text: d.landing, titleEn: d.en.title, bodyEn: d.en.body, textEn: d.en.landing },
    });
    created += 1;
    console.log(`  + ${d.advertiser} → ${d.placements.join(', ')}`);
  }
  console.log(`Demo ads: ${created} created, ${skipped} already present (${DEMO_ADS.length} defined).`);
}

async function main() {
  const where = assertSafeTarget();
  await connectDatabase();
  const expected = argValue('--expect-db');
  if (expected) {
    const { default: mongoose } = await import('mongoose');
    if (mongoose.connection.name !== expected) throw new Error(`Connected to database "${mongoose.connection.name}", expected "${expected}". Nothing was written.`);
  }
  console.log(`Database: ${where} · images: ${env.cloudinaryConfigured ? 'Cloudinary' : 'local uploads'}`);
  try {
    if (has('--clear')) await clear();
    else {
      if (has('--reset')) await clear();
      await seed();
    }
  } finally {
    await disconnectDatabase();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
