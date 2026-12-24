import os from 'node:os';
/**
 * Runs every API test suite against a fresh, isolated backend:
 *   - in-memory MongoDB (discarded afterwards; your dev data is never touched),
 *   - local stubs instead of OpenRouter and Resend (no real AI calls, no real emails),
 *   - no Cloudinary (uploads report "not configured").
 *
 *   npm run test:isolated
 */
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const API_PORT = Number(process.env.TEST_API_PORT || 5055);
const STUB_PORT = Number(process.env.TEST_STUB_PORT || 5056);
const ADMIN_EMAIL = 'superadmin@test.local';
const ADMIN_PASSWORD = 'TestPassw0rd!x';

/* ---------- stubs ---------- */
const sentEmails = [];
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
/* ---------- auto-publishing scenarios (tests/auto-publish.e2e.mjs) ---------- */
const AUTOPUB_FILLER = [
  'आयोजन से जुड़ी विस्तृत जानकारी आयोजकों की ओर से जारी सूचना में दी गई है और आगे की सूचना समय-समय पर साझा की जाएगी।',
  'स्थानीय निवासियों से कहा गया है कि वे कार्यक्रम से संबंधित ताज़ा जानकारी के लिए आधिकारिक सूचनाओं पर ही भरोसा करें।',
  'आयोजकों का कहना है कि व्यवस्था को सुचारु रखने के लिए स्वयंसेवकों की टीमें अलग-अलग स्थानों पर मौजूद रहेंगी।',
  'शहर के कई शैक्षणिक संस्थानों और सामाजिक संगठनों ने भी इस पहल में भाग लेने की इच्छा जताई है।',
  'नागरिकों से अपील की गई है कि वे आयोजन स्थल पर साफ-सफाई बनाए रखें और निर्धारित नियमों का पालन करें।',
  'इस तरह की पहल शहर में सामुदायिक भागीदारी को बढ़ावा देती है और लोगों को एक साथ आने का अवसर देती है।',
  'आयोजन से जुड़े आगे के कार्यक्रमों की घोषणा संबंधित विभाग की ओर से अलग से की जाएगी।',
  'खबरीलाल इस विषय पर आधिकारिक जानकारी आने पर इस खबर को अपडेट करेगा।',
];
const AUTOPUB_TOPICS = {
  book: {
    headline: 'भोपाल पुस्तक मेला 12 दिसंबर से, 150 प्रकाशक होंगे शामिल',
    paras: ['जिला प्रशासन की जानकारी के मुताबिक, भोपाल में इस बार का पुस्तक मेला 12 दिसंबर को शुरू होकर 20 दिसंबर तक चलेगा।', 'मेले में कुल 150 प्रकाशकों के स्टॉल लगाए जाने की बात कही गई है।'],
    claims: [{ text: 'भोपाल में पुस्तक मेला 12 दिसंबर से 20 दिसंबर तक', type: 'official_claim', sources: [1] }, { text: '150 प्रकाशक हिस्सा लेंगे', type: 'official_claim', sources: [1] }],
    en: 'Bhopal book fair to open on December 12 with 150 publishers',
    slug: 'bhopal-book-fair-december',
  },
  tree: {
    headline: 'भोपाल के 40 उद्यानों में लगेंगे 5000 पौधे, सात दिन चलेगा अभियान',
    paras: ['नगर निगम की ओर से दी गई जानकारी के अनुसार शहर के 40 उद्यानों को इस हरियाली अभियान में शामिल किया गया है।', 'अभियान के दौरान कुल 5000 पौधे रोपे जाएँगे और यह 7 दिनों तक जारी रहेगा।'],
    claims: [{ text: '40 उद्यानों में 5000 पौधे', type: 'official_claim', sources: [1] }, { text: 'अभियान 7 दिन चलेगा', type: 'official_claim', sources: [1] }],
    en: 'Five thousand saplings for 40 Bhopal gardens in week-long drive',
    slug: 'bhopal-gardens-sapling-drive',
  },
  library: {
    headline: 'भोपाल में 15 जनवरी से खुलेगा 300 सीटों का नया वाचनालय',
    paras: ['नगर निगम ने जानकारी दी है कि शहर का नया वाचनालय 15 जनवरी से पाठकों के लिए खोला जाएगा।', 'इस वाचनालय में एक साथ 300 पाठकों के बैठने की व्यवस्था होगी।'],
    claims: [{ text: '300 सीटों वाला वाचनालय', type: 'official_claim', sources: [1] }, { text: 'वाचनालय 15 जनवरी से खुलेगा', type: 'official_claim', sources: [1] }],
    en: 'New 300-seat reading room in Bhopal opens on January 15',
    slug: 'bhopal-new-reading-room',
  },
  sports: {
    headline: 'भोपाल में 25 विद्यालयों के खिलाड़ी तीन दिन दिखाएँगे दमखम',
    paras: ['जिला खेल अधिकारी के मुताबिक शहर के 25 विद्यालयों की टीमें इन स्पर्धाओं में उतरेंगी।', 'प्रतियोगिताएँ कुल 3 दिन तक आयोजित की जाएँगी।'],
    claims: [{ text: '25 विद्यालयों की स्पर्धाएँ', type: 'official_claim', sources: [1] }, { text: 'स्पर्धाएँ 3 दिन चलेंगी', type: 'official_claim', sources: [1] }],
    en: 'Students from 25 Bhopal schools to compete over three days',
    slug: 'bhopal-schools-sports-week',
  },
  museum: {
    headline: 'भोपाल के राज्य संग्रहालय में 1 फरवरी से 8 नई दीर्घाएँ',
    paras: ['संग्रहालय प्रबंधन ने बताया है कि आगंतुक 1 फरवरी से नई दीर्घाएँ देख सकेंगे।', 'संग्रहालय में कुल 8 नई दीर्घाएँ जोड़ी गई हैं।'],
    claims: [{ text: '8 नई दीर्घाएँ', type: 'official_claim', sources: [1] }, { text: '1 फरवरी से खुलेंगी', type: 'official_claim', sources: [1] }],
    en: 'Eight new galleries at Bhopal state museum from February 1',
    slug: 'bhopal-museum-new-galleries',
  },
  crime: {
    headline: 'भोपाल: वाहन चोरी के मामले में तीन लोग गिरफ्तार',
    paras: ['पुलिस के मुताबिक वाहन चोरी के एक मामले में 3 लोगों को पकड़ा गया है।', 'आगे की जानकारी पुलिस की ओर से दी जाएगी।'],
    claims: [{ text: 'वाहन चोरी के मामले में 3 लोग गिरफ्तार', type: 'official_claim', sources: [1] }, { text: 'भोपाल में कार्रवाई', type: 'official_claim', sources: [1] }],
    en: 'Three held in Bhopal vehicle theft case',
    slug: 'bhopal-vehicle-theft-arrests',
  },
  clean: {
    headline: 'भोपाल के 85 वार्डों में 14 दिन का सफाई पखवाड़ा',
    paras: ['नगर निगम ने बताया कि भोपाल के सभी 85 वार्डों में सफाई पखवाड़ा 14 दिन तक चलाया जाएगा।', 'हर वार्ड में अलग टीम तैनात रहेगी।'],
    claims: [{ text: '85 वार्डों में सफाई पखवाड़ा', type: 'official_claim', sources: [1] }, { text: 'पखवाड़ा 14 दिन चलेगा', type: 'official_claim', sources: [1] }],
    en: 'Fortnight-long cleanliness drive across 85 Bhopal wards',
    slug: 'bhopal-ward-cleanliness-drive',
  },
  /* Routine public notices (AI labels them "politics"; see the routine-notice exemption). */
  poster: {
    headline: 'विज्ञान दिवस पोस्टर प्रतियोगिता: प्रविष्टियाँ 31 जनवरी तक, 10 विजेताओं को प्रमाणपत्र',
    paras: ['पोर्टल पर जारी सूचना बताती है कि विज्ञान दिवस पर आधारित पोस्टर 31 जनवरी तक जमा किए जा सकते हैं।', 'चुने गए 10 विजेताओं को प्रमाणपत्र दिए जाने की बात सूचना में कही गई है।'],
    claims: [{ text: 'प्रविष्टियाँ 31 जनवरी तक', type: 'official_claim', sources: [1] }, { text: '10 विजेताओं को प्रमाणपत्र', type: 'official_claim', sources: [1] }],
    en: 'Science Day poster contest open until January 31, ten winners to get certificates',
    slug: 'science-day-poster-contest',
  },
  quiz: {
    headline: 'साइबर सुरक्षा क्विज में 5000 प्रतिभागी, 25 विजेताओं की सूची जारी',
    paras: ['पोर्टल की सूचना के मुताबिक इस ऑनलाइन क्विज में कुल 5000 लोगों ने भाग लिया।', 'आयोजकों ने 25 विजेताओं के नाम सार्वजनिक किए हैं।'],
    claims: [{ text: '5000 प्रतिभागी शामिल', type: 'official_claim', sources: [1] }, { text: '25 विजेताओं की सूची', type: 'official_claim', sources: [1] }],
    en: 'Cyber safety quiz draws 5,000 participants, 25 winners named',
    slug: 'cyber-safety-quiz-winners',
  },
  mkb: {
    headline: 'कार्यक्रम के लिए सुझाव 20 जनवरी तक, 3 चुने हुए सुझाव प्रसारित होंगे',
    paras: ['पोर्टल की सूचना के अनुसार इस कार्यक्रम के लिए सुझाव 20 जनवरी तक भेजे जा सकते हैं।', 'कुल 3 चुने हुए सुझावों को प्रसारण में शामिल करने की बात कही गई है।'],
    claims: [{ text: 'सुझाव 20 जनवरी तक', type: 'official_claim', sources: [1] }, { text: '3 चुने हुए सुझाव प्रसारित', type: 'official_claim', sources: [1] }],
    en: 'Suggestions for the programme accepted until January 20',
    slug: 'programme-suggestions-january',
  },
  essay: {
    headline: 'जल संरक्षण पर निबंध प्रतियोगिता, 15 फरवरी तक भेजें 500 शब्दों का निबंध',
    paras: ['जिला कार्यालय की सूचना बताती है कि निबंध 15 फरवरी तक जमा किए जा सकेंगे।', 'हर निबंध अधिकतम 500 शब्दों का होना चाहिए।'],
    claims: [{ text: 'निबंध 15 फरवरी तक', type: 'official_claim', sources: [1] }, { text: '500 शब्दों के निबंध', type: 'official_claim', sources: [1] }],
    en: 'Water conservation essay contest: 500-word entries until February 15',
    slug: 'water-conservation-essay-contest',
  },
  art: {
    headline: 'भोपाल में दस दिन चलेगी कला प्रदर्शनी',
    paras: ['संस्कृति विभाग की जानकारी के अनुसार कला प्रदर्शनी 10 दिन तक खुली रहेगी।', 'प्रदर्शनी में 200 कलाकारों की कृतियाँ प्रदर्शित होंगी।'],
    claims: [{ text: 'प्रदर्शनी 10 दिन चलेगी', type: 'official_claim', sources: [1] }, { text: '200 कलाकार भाग लेंगे', type: 'confirmed', sources: [1] }],
    en: 'Ten-day art exhibition in Bhopal',
    slug: 'bhopal-art-exhibition',
  },
};
function autoPubDraftReply(user, topicKey) {
  const t = AUTOPUB_TOPICS[topicKey];
  const bhopal = (user.match(/^([a-f0-9]{24}) \| भोपाल(?: |$)/m) || user.match(/^([a-f0-9]{24}) \|/m) || [])[1] || '';
  const enBody = [
    `${t.en}, according to the official information released by the organisers.`,
    'The organisers said further details will be shared through official notices, and residents have been asked to rely on those notices for updates.',
    'Volunteer teams will be present at different locations to keep arrangements smooth, and several schools and community groups have shown interest in taking part.',
    'KHAREELAAL will update this story when more official information becomes available.',
  ];
  return {
    hi: {
      headline: t.headline,
      subtitle: 'आधिकारिक जानकारी पर आधारित खबर',
      summary: `${t.paras[0]} ${t.paras[1]}`.slice(0, 220),
      body: [...t.paras, ...AUTOPUB_FILLER].map((text) => ({ type: 'paragraph', text })),
      seoTitle: t.headline.slice(0, 60),
      seoDescription: `${t.paras[0]}`.slice(0, 160),
      ogTitle: t.headline.slice(0, 120),
      ogDescription: t.paras[1],
    },
    en: { headline: t.en, subtitle: 'Based on official information', summary: enBody[0], body: enBody.map((text) => ({ type: 'paragraph', text })), seoTitle: t.en.slice(0, 60), seoDescription: enBody[0].slice(0, 160), ogTitle: t.en, ogDescription: enBody[0] },
    categoryId: bhopal,
    subcategoryId: '',
    focusKeyword: t.headline.split(' ').slice(0, 3).join(' '),
    slug: t.slug,
    tags: ['भोपाल', 'शहर'],
    // The routine notices get the AI's over-cautious "politics" label (quiz: also health).
    sensitivity: topicKey === 'crime' ? ['crime'] : { poster: ['politics'], mkb: ['politics'], essay: ['politics'], quiz: ['politics', 'health'] }[topicKey] || [],
    sufficientInformation: true,
    claims: t.claims,
    missingInformation: [],
    verificationNotes: [],
    image: { alt: 'भोपाल शहर की संपादकीय तस्वीर', caption: 'भोपाल (फाइल फोटो)', brief: 'File photo of the city' },
  };
}

function newsDraftReply(user) {
  const autopub = (user.split('CATEGORIES')[0].match(/AUTOPUB_[A-Z]+_([a-z]+)/) || [])[1];
  if (autopub && AUTOPUB_TOPICS[autopub]) return autoPubDraftReply(user, autopub);
  const cat = (user.match(/^([a-f0-9]{24}) \|/m) || [])[1] || '';
  // Only the source material counts (the category list contains district names too).
  const thin = /THIN_STORY/.test(user.split('CATEGORIES')[0]);
  return {
    hi: {
      headline: 'भोपाल में 250 करोड़ की जल परियोजना की आधारशिला रखी गई',
      subtitle: 'राज्य सरकार की ओर से जारी जानकारी पर आधारित',
      summary: 'सरकारी विज्ञप्ति के अनुसार भोपाल में जल परियोजना का शिलान्यास हुआ।',
      body: [
        { type: 'paragraph', text: 'राज्य सरकार की ओर से जारी विज्ञप्ति के अनुसार, मुख्यमंत्री ने भोपाल में 250 करोड़ रुपये की जल परियोजना का शिलान्यास किया।' },
        { type: 'paragraph', text: 'परियोजना कब तक पूरी होगी, इसकी जानकारी विज्ञप्ति में नहीं दी गई है [पुष्टि करें: पूरा होने की तारीख]।' },
      ],
      seoTitle: 'भोपाल जल परियोजना शिलान्यास', seoDescription: 'भोपाल में 250 करोड़ रुपये की जल परियोजना का शिलान्यास, सरकारी विज्ञप्ति के अनुसार।',
      ogTitle: 'भोपाल को 250 करोड़ की जल परियोजना', ogDescription: 'सरकारी विज्ञप्ति के आधार पर।',
    },
    en: {
      headline: 'Foundation stone laid for Rs 250 crore water project in Bhopal',
      subtitle: 'Based on the state government release',
      summary: 'According to a state government release, the CM laid the foundation of a water project.',
      body: [{ type: 'paragraph', text: 'According to a release issued by the state government, the Chief Minister laid the foundation stone of a Rs 250 crore water project in Bhopal. [VERIFY: completion date]' }],
      seoTitle: 'Bhopal water project', seoDescription: 'Rs 250 crore water project foundation laid in Bhopal, according to the state government.',
      ogTitle: 'Bhopal water project', ogDescription: 'Based on the official release.',
    },
    categoryId: cat, subcategoryId: '', focusKeyword: 'भोपाल जल परियोजना', slug: 'bhopal-water-project-foundation-stone',
    tags: ['भोपाल', 'जल परियोजना'], sensitivity: ['politics'], sufficientInformation: !thin,
    claims: [
      { text: '250 करोड़ की परियोजना', type: 'official_claim', sources: [1] },
      { text: 'परियोजना से 5 लाख लोगों को लाभ', type: 'confirmed', sources: [] },
    ],
    missingInformation: ['पूरा होने की तारीख'], verificationNotes: ['विज्ञप्ति से राशि मिलाएँ'],
    image: { alt: 'भोपाल जल परियोजना स्थल की संपादकीय तस्वीर', caption: 'भोपाल में जल परियोजना (फाइल फोटो)', brief: 'Newsroom photo of the project site or a file photo of the city waterworks' },
  };
}
const feedLog = [];
// A real 1600×900 JPEG for the "source image" step (a public-domain feed image).
const SOURCE_JPEG = await (await import('sharp')).default(Buffer.from(Array.from({ length: 1600 * 900 * 3 }, (_, i) => (i * 7919) % 251)), { raw: { width: 1600, height: 900, channels: 3 } }).jpeg({ quality: 80 }).toBuffer();
const imageLog = [];
const STUB_PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(30_000, 3)]).toString('base64');
function feedRoute(req, res) {
  const u = new URL(req.url, 'http://stub');
  const base = `http://127.0.0.1:${STUB_PORT}`;
  const rss = (items) => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Stub</title>${items.map((i) => `<item><title><![CDATA[${i.t}]]></title><link>${i.l}</link><guid>${i.l}</guid><pubDate>${new Date(Date.now() - 3600_000).toUTCString()}</pubDate><description><![CDATA[<p>${i.d || ''}</p><img src="${base}/img.jpg"/>]]></description><content:encoded><![CDATA[PUBLISHER FULL TEXT]]></content:encoded></item>`).join('')}</channel></rss>`;
  feedLog.push(u.pathname);
  switch (u.pathname) {
    case '/robots.txt':
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('User-agent: *\nDisallow: /private/\n'), true;
    case '/feeds/official.xml':
      // Like globalvoices.org: the empty 304 repeats "Content-Encoding: gzip" (was a READ_ERROR before the fix).
      if (req.headers['if-none-match'] === '"v1"') return res.writeHead(304, { 'Content-Encoding': 'gzip', ETag: '"v1"' }).end(), true;
      res.writeHead(200, { 'Content-Type': 'application/rss+xml', ETag: '"v1"' });
      return res.end(rss([
        { t: 'मुख्यमंत्री ने भोपाल में 250 करोड़ की जल परियोजना का शिलान्यास किया', l: `${base}/news/water-project`, d: 'राज्य सरकार की विज्ञप्ति: 250 करोड़ की परियोजना।' },
        { t: 'इंदौर में नई इलेक्ट्रिक बस सेवा शुरू, 40 बसें चलेंगी', l: `${base}/news/ebus`, d: 'नगर निगम के अनुसार 40 बसें।' },
        { t: 'FAIL_AI सड़क निर्माण कार्यों की समीक्षा बैठक आयोजित', l: `${base}/news/fail`, d: 'समीक्षा बैठक।' },
      ])), true;
    case '/feeds/related.xml':
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(rss([
        { t: 'मुख्यमंत्री ने भोपाल में 250 करोड़ रुपये की जल परियोजना का किया शिलान्यास', l: `${base}/other/water`, d: 'दूसरे प्रकाशक का सार' },
        { t: 'इंदौर इलेक्ट्रिक बस', l: `${base}/news/ebus?utm_source=rss&utm_medium=feed` },
        { t: 'ग्वालियर में किसानों के लिए नया मंडी भवन खुला', l: `${base}/other/mandi`, d: 'मंडी भवन' },
      ])), true;
    case '/feeds/fallback.xml':
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(rss([{ t: 'FAIL_PRIMARY जबलपुर में नए सरकारी अस्पताल भवन का लोकार्पण', l: `${base}/news/hospital`, d: 'जबलपुर में 120 बिस्तर का अस्पताल भवन।' }])), true;
    case '/feeds/third.xml':
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(rss([{ t: 'भोपाल: मुख्यमंत्री ने 250 करोड़ की जल परियोजना का शिलान्यास किया', l: `${base}/third/water` }])), true;
    case '/feeds/autopub.xml':
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(rss([
        { t: 'भोपाल में पुस्तक मेले की तैयारी पूरी', l: `${base}/ap/book`, d: 'AUTOPUB_OK_book जिला प्रशासन के अनुसार भोपाल में पुस्तक मेला 12 दिसंबर से 20 दिसंबर तक लगेगा, जिसमें 150 प्रकाशक हिस्सा लेंगे।' },
        { t: 'उद्यानों में हरियाली अभियान की शुरुआत', l: `${base}/ap/tree`, d: 'AUTOPUB_OK_tree नगर निगम के अनुसार भोपाल के 40 उद्यानों में 5000 पौधे लगाए जाएंगे और यह अभियान 7 दिन चलेगा।' },
        { t: 'नया वाचनालय पाठकों के लिए तैयार', l: `${base}/ap/library`, d: 'AUTOPUB_OK_library नगर निगम के अनुसार भोपाल में 300 सीटों वाला नया वाचनालय 15 जनवरी से खुलेगा।' },
        { t: 'विद्यालयी खेल सप्ताह की घोषणा', l: `${base}/ap/sports`, d: 'AUTOPUB_OK_sports जिला खेल अधिकारी के अनुसार भोपाल में 25 विद्यालयों की खेल स्पर्धाएँ 3 दिन चलेंगी।' },
        { t: 'राज्य संग्रहालय का विस्तार', l: `${base}/ap/museum`, d: 'AUTOPUB_OK_museum संग्रहालय प्रबंधन के अनुसार भोपाल के राज्य संग्रहालय में 8 नई दीर्घाएँ 1 फरवरी से खुलेंगी।' },
        { t: 'वाहन चोरी के मामले में तीन गिरफ्तार', l: `${base}/ap/crime`, d: 'AUTOPUB_SENS_crime पुलिस के अनुसार भोपाल में वाहन चोरी के मामले में 3 लोगों को गिरफ्तार किया गया।' },
        { t: 'सफाई पखवाड़े का कार्यक्रम जारी', l: `${base}/ap/clean`, d: 'AUTOPUB_COPY_clean नगर निगम ने बताया कि भोपाल के सभी 85 वार्डों में सफाई पखवाड़ा 14 दिन तक चलाया जाएगा।' },
        { t: 'कला प्रदर्शनी का आयोजन', l: `${base}/ap/art`, d: 'AUTOPUB_UNSUP_art संस्कृति विभाग के अनुसार भोपाल में कला प्रदर्शनी 10 दिन चलेगी।' },
        { t: 'डिजिटल पढ़ाई के लिए नई सुविधा', l: `${base}/ap/library-dup`, d: 'AUTOPUB_DUP_library नगर निगम ने कहा कि 300 सीटों की यह सुविधा 15 जनवरी से उपलब्ध होगी।' },
      ])), true;
    case '/feeds/pacing.xml': {
      // Pacing suite: unique stories per ?run=, each one a draft that is HELD by a hard-block (copied wording /
      // unsupported claim), so "held → the next cycle tries the next story" can be observed.
      const r = u.searchParams.get('run') || '1';
      // Different headlines per run, so a new run is not clustered as a duplicate of the previous one.
      const titles = r === '1'
        ? ['वार्ड सफाई पखवाड़ा समीक्षा', 'संस्कृति विभाग कला दीर्घा उद्घाटन', 'नगर स्वच्छता रैंकिंग तैयारी बैठक']
        : ['जलापूर्ति पाइपलाइन मरम्मत कार्य पूरा', 'खेल परिसर में तैराकी प्रशिक्षण शिविर', 'पुराने पुल पर यातायात परिवर्तन लागू'];
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(rss([
        { t: titles[0], l: `${base}/pace/${r}/a`, d: 'AUTOPUB_COPY_clean नगर निगम ने बताया कि भोपाल के सभी 85 वार्डों में सफाई पखवाड़ा 14 दिन तक चलाया जाएगा।' },
        { t: titles[1], l: `${base}/pace/${r}/b`, d: 'AUTOPUB_UNSUP_art संस्कृति विभाग के अनुसार भोपाल में कला प्रदर्शनी 10 दिन चलेगी।' },
        { t: titles[2], l: `${base}/pace/${r}/c`, d: 'AUTOPUB_COPY_clean नगर निगम ने बताया कि भोपाल के सभी 85 वार्डों में सफाई पखवाड़ा 14 दिन तक चलाया जाएगा।' },
      ])), true;
    }
    case '/feeds/mygov-notices.xml':
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(rss([
        { t: 'National Science Day 2027 Poster Making Competition', l: `${base}/mygov/poster`, d: 'AUTOPUB_NOTICE_poster MyGov के अनुसार विज्ञान दिवस पोस्टर प्रतियोगिता में 31 जनवरी तक प्रविष्टियाँ भेजी जा सकती हैं और 10 विजेताओं को प्रमाणपत्र मिलेगा।' },
        { t: 'Winner Announcement for Online Quiz on Cyber Safety', l: `${base}/mygov/quiz`, d: 'AUTOPUB_NOTICE_quiz MyGov के अनुसार साइबर सुरक्षा क्विज में 5000 प्रतिभागी शामिल हुए और 25 विजेताओं की सूची जारी की गई।' },
        { t: 'Suggest Ideas for MKB 2027', l: `${base}/mygov/mkb`, d: 'AUTOPUB_NOTICE_mkb MyGov के अनुसार MKB कार्यक्रम के लिए 20 जनवरी तक सुझाव भेजे जा सकते हैं और 3 चुने हुए सुझाव प्रसारित होंगे।' },
      ])), true;
    case '/feeds/plain-notices.xml':
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(rss([
        { t: 'जल संरक्षण निबंध प्रतियोगिता 2027', l: `${base}/plain/essay`, d: 'AUTOPUB_NOTICE_essay जिला कार्यालय के अनुसार जल संरक्षण निबंध प्रतियोगिता में 15 फरवरी तक 500 शब्दों के निबंध भेजे जा सकते हैं।' },
      ])), true;
    case '/feeds/nasa-images.xml':
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Stub NASA</title><item><title>IMGSRC Space station crew prepares new science experiment</title><link>${base}/nasa/iss-science?v=${u.search.slice(1)}</link><guid>${base}/nasa/iss-science?v=${u.search.slice(1)}</guid><pubDate>${new Date(Date.now() - 3600_000).toUTCString()}</pubDate><description>The crew aboard the space station prepared a new plant growth experiment on Thursday.</description><enclosure url="${base}/img/nasa-big.jpg" length="1000" type="image/jpeg"/></item></channel></rss>`), true;
    case '/img/nasa-big.jpg':
      imageLog.push({ api: 'download', path: u.pathname });
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      return res.end(SOURCE_JPEG), true;
    case '/feeds/images.xml':
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(rss([{ t: 'IMGTEST नर्मदा तट पर नया घाट तैयार, 2 करोड़ की लागत', l: `${base}/img-news/ghat`, d: 'जिला प्रशासन के अनुसार 2 करोड़ रुपये की लागत से नया घाट बनाया गया है।' }])), true;
    case '/private/feed.xml':
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(rss([{ t: 'should never be read', l: `${base}/private/x` }])), true;
    case '/feeds/ratelimited':
      return res.writeHead(429, { 'Retry-After': '120' }).end('slow down'), true;
    case '/feeds/broken':
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<html><body>not a feed</body></html>'), true;
    /* ---- feed health cases (source test / fetch diagnostics) ---- */
    case '/feeds/atom.xml':
      res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
      return res.end(`<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Stub Atom</title><entry><title>भोपाल में नई लाइब्रेरी खुली</title><link rel="alternate" href="${base}/atom/1"/><id>${base}/atom/1</id><updated>${new Date().toISOString()}</updated><summary>सार</summary></entry><entry><title>इंदौर में खेल मेला</title><link href="${base}/atom/2"/><id>${base}/atom/2</id><updated>${new Date().toISOString()}</updated></entry></feed>`), true;
    case '/feeds/rdf.xml':
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end(`<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel rdf:about="${base}"><title>Stub RDF</title></channel><item rdf:about="${base}/rdf/1"><title>RDF story</title><link>${base}/rdf/1</link><dc:date>${new Date().toISOString()}</dc:date></item></rdf:RDF>`), true;
    case '/feeds/govstyle.xml':
      // Non-standard but real-world: BOM, lowercase <pubdate> in "Weekday, Month D, YYYY,   HH:MM IST".
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      return res.end(`\uFEFF<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Gov style</title><item><title>Paddy procurement crosses 8 lakh tonnes</title><link>${base}/gov/1?id=²°²&amp;x=1</link><pubdate>Wednesday, December 16, 2026,   21:57 IST</pubdate><description>Procurement update - 16/12/2026</description></item></channel></rss>`), true;
    case '/feeds/empty-valid.xml':
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>Nothing today</title></channel></rss>'), true;
    case '/feeds/empty-body':
      res.writeHead(200, { 'Content-Type': 'text/xml', 'Content-Length': '0' });
      return res.end(), true;
    case '/feeds/invalid.xml':
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end('<?xml version="1.0"?><rss version="2.0"><channel><title>Broken<item><title>x</title></channel></rss>'), true;
    case '/feeds/cdn-denied':
      // Shape of an Akamai bot-protection refusal (as served by pib.gov.in to automated clients).
      res.writeHead(403, { 'Content-Type': 'text/html', 'Server-Timing': 'ak_p; desc="1_2_3"' });
      return res.end('<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY><H1>Access Denied</H1>You don\'t have permission to access this server.<P>Reference&#32;&#35;18&#46;abc&#46;123<P>https&#58;&#47;&#47;errors&#46;edgesuite&#46;net&#47;18</BODY></HTML>'), true;
    case '/feeds/gone':
      return res.writeHead(404, { 'Content-Type': 'text/html' }).end('<html><body>Not found</body></html>'), true;
    case '/feeds/server-error':
      return res.writeHead(500, { 'Content-Type': 'text/plain' }).end('oops'), true;
    case '/feeds/slow':
      setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) res.writeHead(200, { 'Content-Type': 'application/rss+xml' }).end('<rss><channel></channel></rss>');
      }, 6000);
      return true;
    case '/feeds/redirect':
      return res.writeHead(301, { Location: '/feeds/atom.xml' }).end(), true;
    case '/feeds/redirect-loop':
      return res.writeHead(302, { Location: '/feeds/redirect-loop' }).end(), true;
    case '/api/news':
      if (req.headers['x-api-key'] !== 'test-news-api-key') return json(res, 401, { error: 'unauthorised' }), true;
      return json(res, 200, { articles: [{ title: 'राज्य स्तरीय खेल प्रतियोगिता का समापन समारोह', url: `${base}/api-story/1`, description: 'खेल', publishedAt: new Date(Date.now() - 7200_000).toISOString() }] }), true;
    case '/__feedlog':
      return json(res, 200, feedLog), true;
    /* ---- featured images: Wikimedia Commons API + image files (tests/images.e2e.mjs) ---- */
    case '/commons/api.php': {
      const q = u.searchParams.get('gsrsearch') || '';
      imageLog.push({ api: 'commons', q });
      if (q.includes('busy')) return json(res, 200, { error: { code: 'cirrussearch-too-busy-error', info: 'Search is currently too busy.' } }), true;
      const page = (index, title, w, h, meta, file = 'lake.jpg') => ({ index, title: `File:${title}`, imageinfo: [{ url: `${base}/img/${file}`, thumburl: `${base}/img/${file}`, thumbwidth: Math.min(w, 1600), thumbheight: Math.round((Math.min(w, 1600) * h) / w), width: w, height: h, mime: 'image/jpeg', descriptionurl: `${base}/commons/wiki/${encodeURIComponent(title)}`, extmetadata: Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, { value: v }])) }] });
      const ccbysa = { License: 'cc-by-sa-4.0', LicenseShortName: 'CC BY-SA 4.0', LicenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0', AttributionRequired: 'true', Artist: '<a href="//commons.wikimedia.org/wiki/User:Test">Test Photographer</a>', ImageDescription: 'Upper Lake in Bhopal at sunset', Restrictions: '' };
      if (q.includes('wrongscene')) return json(res, 200, { query: { pages: [page(1, 'Portal of Government College of Commerce.jpg', 2000, 1200, { ...ccbysa, ImageDescription: 'Entrance portal of a government college' })] } }), true;
      if (q.includes('nomatch')) return json(res, 200, { query: { pages: [page(1, 'Football ground.jpg', 2000, 1200, { ...ccbysa, ImageDescription: 'A football ground' })] } }), true;
      if (q.includes('htmlfile')) return json(res, 200, { query: { pages: [page(1, 'Htmlfile lake Bhopal.jpg', 2000, 1200, ccbysa, 'not-an-image.jpg')] } }), true;
      return json(res, 200, {
        query: {
          pages: [
            page(1, 'Bhopal lake noncommercial.jpg', 3000, 2000, { ...ccbysa, License: 'cc-by-nc-sa-4.0', LicenseShortName: 'CC BY-NC-SA 4.0' }),
            page(2, 'Bhopal lake portrait.jpg', 900, 1600, ccbysa),
            page(3, 'Bhopal lake person.jpg', 3000, 2000, { ...ccbysa, Restrictions: 'personality' }),
            page(4, 'Upper Lake, Bhopal.jpg', 3200, 1800, ccbysa),
          ],
        },
      }), true;
    }
    case '/img/lake.jpg':
      imageLog.push({ api: 'download', path: u.pathname });
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      return res.end(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(24_000, 7)])), true;
    case '/img/not-an-image.jpg':
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      return res.end('<html>'.padEnd(20_000, ' ')), true;
    case '/__images':
      return json(res, 200, imageLog), true;
    default:
      return false;
  }
}
function aiReply(messages) {
  const system = messages[0]?.content || '';
  const user = messages.at(-1)?.content || '';
  if (system.includes('KHAREELAAL_NEWS_AUTOMATION_DRAFT')) return newsDraftReply(user);
  if (system.includes('KHAREELAAL_IMAGE_RELEVANCE')) {
    // Picks the candidate that really shows the Upper Lake; rejects everything else (e.g. a college gate).
    const lines = user.split('\n').filter((l) => /^\d+\. /.test(l));
    const hit = lines.find((l) => /Upper Lake/i.test(l));
    return hit ? { choice: Number(hit.split('.')[0]), reason: 'shows the lake' } : { choice: 0, reason: 'no candidate shows the subject' };
  }
  if (system.includes('social media posts for KHAREELAAL')) {
    const post = (p) => ({ caption: `AI कैप्शन (${p}): ${(user.match(/Headline: (.*)/) || [])[1] || ''}`, hashtags: ['#खबर', 'Bhopal'] });
    return { imageText: 'भोपाल की बड़ी खबर', posts: { facebook: post('facebook'), instagram: post('instagram'), linkedin: post('linkedin') } };
  }
  if (system.includes('screen news tips')) {
    const risky = /RISKY/.test(user);
    return {
      riskScore: risky ? 85 : 10,
      outcome: risky ? 'high_risk' : 'safe',
      issues: risky ? [{ type: 'defamation', severity: 'high', detail: 'व्यक्ति पर बिना प्रमाण आरोप' }] : [],
      verificationWarnings: ['स्थानीय प्रशासन से पुष्टि करें'],
      recommendedAction: risky ? 'स्वतंत्र पुष्टि आवश्यक' : 'सामान्य समीक्षा',
      summary: 'सारांश',
    };
  }
  if (system.includes('translate Hindi news')) {
    return {
      title: 'New bus service starts in Bhopal for test',
      subtitle: 'Test subtitle',
      excerpt: 'Short English summary.',
      body: [{ type: 'paragraph', text: 'This is the English translation of the test article. It has enough words to pass the minimum length check.' }],
      seoTitle: 'Bhopal bus service',
      metaDescription: 'English meta description for the test article.',
      socialDescription: 'Social text',
      notes: [],
    };
  }
  return {
    headline: 'परीक्षण: जल आपूर्ति का नया समय तय',
    alternativeHeadlines: ['विकल्प 1'],
    subtitle: 'उप-शीर्षक',
    excerpt: 'सार',
    body: [{ type: 'paragraph', text: 'नगर निगम ने जल आपूर्ति का नया समय तय किया है [पुष्टि करें: समय]। यह परीक्षण के लिए पर्याप्त लंबा पाठ है।' }],
    seoTitle: 'जल आपूर्ति',
    metaDescription: 'मेटा',
    focusKeyword: 'जल आपूर्ति',
    tags: ['जल'],
    slug: 'water-supply-test',
    socialDescription: 'सोशल',
    missingInformation: ['समय'],
    verificationNotes: ['स्रोत जाँचें'],
    value: 'नया शीर्षक परीक्षण के लिए',
  };
}

/* ---------- Meta Graph API + LinkedIn stubs (social media automation) ---------- */
const socialCalls = [];
const FB_PAGE = { id: '111000111', name: 'KHAREELAAL Test Page', category: 'Media/news company', instagram_business_account: { id: '222000222', username: 'khareelaal_test' } };
const TEST_META_APP = { id: '1234567890', secret: '0123456789abcdef0123456789abcdef' };
const META_SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'instagram_basic', 'instagram_content_publish'];
// Images Instagram fetches (served for https://res.cloudinary.com/... via SOCIAL_TEST_IMAGE_ORIGIN).
const sharpLib = (await import('sharp')).default;
const TALL_JPEG = await sharpLib({ create: { width: 500, height: 1000, channels: 3, background: { r: 90, g: 120, b: 150 } } }).jpeg().toBuffer();
const SQUARE_JPEG = await sharpLib({ create: { width: 1080, height: 1080, channels: 3, background: { r: 30, g: 140, b: 90 } } }).jpeg().toBuffer();
let igContainerSeq = 0;
let igMediaSeq = 0;
const containers = new Map();
function socialRoute(req, res, body) {
  const u = new URL(req.url, 'http://stub');
  if (u.pathname === '/__social') return json(res, 200, socialCalls), true;
  if (u.pathname.startsWith('/cdn/')) {
    socialCalls.push({ api: 'image', method: req.method, path: u.pathname });
    if (u.pathname.includes('notfound')) return json(res, 404, { error: 'not found' }), true;
    if (u.pathname.includes('pngfile')) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      return res.end(Buffer.from(STUB_PNG, 'base64')), true;
    }
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    return res.end(u.pathname.includes('tall') ? TALL_JPEG : SQUARE_JPEG), true;
  }
  const graph = u.pathname.match(/^\/graph\/(v\d+\.\d+)\/(.+)$/);
  if (graph) {
    const params = req.method === 'POST' ? new URLSearchParams(body) : u.searchParams;
    const token = params.get('access_token') || '';
    const path = graph[2];
    const record = { api: 'graph', version: graph[1], method: req.method, path, params: Object.fromEntries([...params].filter(([k]) => k !== 'access_token')), tokenSent: Boolean(token) };
    socialCalls.push(record);
    if (path === 'oauth/access_token') {
      // Long-lived token exchange: authenticated by the app secret, not by an access token.
      const ok = params.get('client_id') === TEST_META_APP.id && params.get('client_secret') === TEST_META_APP.secret && (params.get('fb_exchange_token') || '').startsWith('fb-user-token');
      if (!ok) return json(res, 400, { error: { message: 'Error validating client secret.', type: 'OAuthException', code: 1 } }), true;
      return json(res, 200, { access_token: `${params.get('fb_exchange_token')}-long`, token_type: 'bearer', expires_in: 5184000 }), true;
    }
    if (path === 'debug_token') {
      if (token !== `${TEST_META_APP.id}|${TEST_META_APP.secret}`) return json(res, 400, { error: { message: 'Invalid app token', code: 190 } }), true;
      const input = params.get('input_token') || '';
      if (input.includes('revoked')) return json(res, 200, { data: { type: 'PAGE', is_valid: false, expires_at: 0, scopes: [] } }), true;
      const scopes = input.includes('noperm') ? ['pages_show_list', 'pages_read_engagement'] : META_SCOPES;
      return json(res, 200, { data: { app_id: TEST_META_APP.id, type: input.startsWith('fb-user-token') ? 'USER' : 'PAGE', is_valid: true, expires_at: 0, scopes, profile_id: FB_PAGE.id } }), true;
    }
    if (!token.startsWith('fb-page-token') && !token.startsWith('fb-user-token')) return json(res, 400, { error: { message: 'Invalid OAuth access token - Cannot parse access token', type: 'OAuthException', code: 190 } }), true;
    if (req.method === 'GET' && path === 'me') {
      if (token.startsWith('fb-user-token')) return json(res, 200, { id: '999', name: 'Some Person' }), true;
      if (token.includes('noig')) return json(res, 200, { ...FB_PAGE, instagram_business_account: undefined }), true;
      return json(res, 200, FB_PAGE), true;
    }
    if (req.method === 'GET' && path === 'me/accounts') {
      if (!token.startsWith('fb-user-token')) return json(res, 400, { error: { message: '(#100) Tried accessing nonexisting field (accounts) on node type (Page)', code: 100 } }), true;
      if (token.includes('nopages')) return json(res, 200, { data: [] }), true;
      // A long-lived user token yields a Page token that does not expire.
      return json(res, 200, { data: [{ id: FB_PAGE.id, name: FB_PAGE.name, category: FB_PAGE.category, access_token: `fb-page-token-derived${token.endsWith('-long') ? '-longlived' : ''}-0123456789` }] }), true;
    }
    if (req.method === 'POST' && path === `${FB_PAGE.id}/feed`) {
      const msg = params.get('message') || '';
      if (msg.includes('FB_SLOW')) {
        setTimeout(() => json(res, 200, { id: `${FB_PAGE.id}_slow` }), 3500);
        return true;
      }
      if (msg.includes('FB_DOWN')) return json(res, 503, { error: { message: 'Service temporarily unavailable', code: 2 } }), true;
      return json(res, 200, { id: `${FB_PAGE.id}_${900 + socialCalls.filter((c) => c.path.endsWith('/feed') && c.method === 'POST').length}` }), true;
    }
    if (req.method === 'POST' && path === `${FB_PAGE.instagram_business_account.id}/media`) {
      if ((params.get('caption') || '').includes('IG_REJECT')) return json(res, 400, { error: { message: 'Only photo or video can be accepted as media type.', code: 9004 } }), true;
      const id = `cont${++igContainerSeq}`;
      containers.set(id, 'FINISHED');
      return json(res, 200, { id }), true;
    }
    if (req.method === 'POST' && path === `${FB_PAGE.instagram_business_account.id}/media_publish`) {
      const c = params.get('creation_id');
      if (!containers.has(c)) return json(res, 400, { error: { message: 'Invalid creation id', code: 100 } }), true;
      if (containers.get(c) === 'PUBLISHED') return json(res, 400, { error: { message: 'The media has already been published', code: 9007 } }), true;
      containers.set(c, 'PUBLISHED');
      return json(res, 200, { id: `media${++igMediaSeq}` }), true;
    }
    if (req.method === 'GET' && containers.has(path)) return json(res, 200, { status_code: containers.get(path), id: path }), true;
    if (req.method === 'GET' && /^media\d+$/.test(path)) return json(res, 200, { permalink: `https://www.instagram.com/p/${path}/` }), true;
    return json(res, 404, { error: { message: `unknown graph path ${path}`, code: 803 } }), true;
  }
  if (u.pathname.startsWith('/li/')) {
    const auth = String(req.headers.authorization || '');
    socialCalls.push({ api: 'linkedin', method: req.method, path: u.pathname, version: req.headers['linkedin-version'], restli: req.headers['x-restli-protocol-version'], body: body ? JSON.parse(body) : null, tokenSent: auth.startsWith('Bearer ') });
    if (auth === 'Bearer li-noaccess-token-0123456789') return json(res, 403, { status: 403, serviceErrorCode: 100, message: 'Not enough permissions to access: organizationAcls.FINDER-roleAssignee' }), true;
    if (!auth.startsWith('Bearer li-token')) return json(res, 401, { status: 401, serviceErrorCode: 65600, message: 'Invalid access token' }), true;
    if (u.pathname === '/li/rest/organizationAcls') return json(res, 200, { elements: [{ organization: 'urn:li:organization:333000333', role: 'ADMINISTRATOR', state: 'APPROVED' }] }), true;
    if (u.pathname === '/li/rest/posts' && req.method === 'POST') {
      res.writeHead(201, { 'x-restli-id': 'urn:li:share:7000000000000000001' });
      res.end();
      return true;
    }
    return json(res, 404, { status: 404, message: 'not found' }), true;
  }
  return false;
}
const stub = http.createServer((req, res) => {
  if (req.method === 'GET' && feedRoute(req, res)) return;
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (socialRoute(req, res, body)) return;
    let data = {};
    try {
      data = body ? JSON.parse(body) : {};
    } catch {
      return json(res, 400, { message: 'bad json' });
    }
    if (req.url === '/v1/chat/completions' && Array.isArray(data.modalities) && data.modalities.includes('image')) {
      const prompt = String(data.messages?.at(-1)?.content || '');
      imageLog.push({ api: 'ai-image', model: data.model, modalities: data.modalities, aspect: data.image_config?.aspect_ratio, prompt });
      if (prompt.includes('nocredit')) return json(res, 402, { error: { message: 'This request requires at least $1.00 in balance for image or video output.', code: 402 } });
      return json(res, 200, { model: data.model, choices: [{ message: { content: '', images: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${STUB_PNG}` } }] }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 1290, total_tokens: 1330, cost: 0.039 } });
    }
    if (req.url === '/v1/chat/completions') {
      const last = data.messages?.at(-1)?.content || '';
      if (String(data.messages?.[0]?.content || '').includes('KHAREELAAL_NEWS_AUTOMATION_DRAFT')) {
        if (last.includes('FAIL_AI')) return json(res, 503, { error: { message: 'stub provider unavailable' } });
        // Provider fallback test: the primary (OpenRouter stub key) fails, the secondary (OpenAI stub key) works.
        if (last.includes('FAIL_PRIMARY') && String(req.headers.authorization || '') === 'Bearer stub-key') return json(res, 503, { error: { message: 'stub primary unavailable' } });
        return json(res, 200, { model: 'stub/model', choices: [{ message: { content: JSON.stringify(aiReply(data.messages)) }, finish_reason: 'stop' }], usage: { prompt_tokens: 1200, completion_tokens: 900, total_tokens: 2100, cost: 0.0012 } });
      }
      return json(res, 200, { model: 'stub/model', choices: [{ message: { content: JSON.stringify(aiReply(data.messages)) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } });
    }
    if (req.url === '/emails') {
      sentEmails.push(data);
      return json(res, 200, { id: `em_${sentEmails.length}` });
    }
    if (req.url === '/emails/batch') {
      sentEmails.push(...data);
      return json(res, 200, { data: data.map((_, i) => ({ id: `em_b_${sentEmails.length}_${i}` })) });
    }
    // Lets the test suites read what was "sent".
    if (req.url === '/__emails') return json(res, 200, sentEmails);
    json(res, 404, { message: 'not found' });
  });
});

/* ---------- run ---------- */
function run(cmd, args, env) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: root, env: { ...process.env, ...env }, stdio: 'inherit', shell: process.platform === 'win32' });
    p.on('exit', (code) => resolve(code ?? 1));
  });
}

async function waitForHealth(url, ms = 180_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

await new Promise((r) => stub.listen(STUB_PORT, '127.0.0.1', r));
const serverEnv = {
  NODE_ENV: 'test',
  PORT: String(API_PORT),
  JWT_SECRET: 'test-secret-that-is-definitely-long-enough-1234567890',
  FRONTEND_URL: 'http://localhost:3000',
  ADMIN_URL: 'http://localhost:3001',
  ADMIN_NAME: 'Test Super Admin',
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  OPENROUTER_API_KEY: 'stub-key',
  OPENROUTER_BASE_URL: `http://127.0.0.1:${STUB_PORT}/v1`,
  RESEND_API_KEY: 'stub-key',
  RESEND_BASE_URL: `http://127.0.0.1:${STUB_PORT}`,
  RESEND_MIN_INTERVAL_MS: '100',
  NEWSLETTER_FROM_EMAIL: 'news@test.local',
  CLOUDINARY_CLOUD_NAME: '',
  CLOUDINARY_API_KEY: '',
  CLOUDINARY_API_SECRET: '',
  SCHEDULER_INTERVAL_MS: '5000',
  TRUST_PROXY: '0',
  // Exercise the development local-disk image store (Cloudinary is empty here) in a throwaway folder.
  LOCAL_UPLOADS_ENABLED: 'true',
  LOCAL_UPLOADS_DIR: path.join(os.tmpdir(), `khareelaal-test-uploads-${process.pid}`),
  PUBLIC_API_URL: `http://127.0.0.1:${API_PORT}`,
  // News automation: feeds are served by the local stub (private hosts allowed only in this test mode).
  NEWS_FETCH_ALLOW_PRIVATE_HOSTS: 'true',
  NEWS_FETCH_TIMEOUT_MS: '3000',
  NEWS_AUTOMATION_CRON_SECRET: 'test-cron-secret-0123456789-abcdefghijkl',
  NEWS_API_KEY_TEST: 'test-news-api-key',
  NEWS_AUTOMATION_TICK_MS: '5000',
  OPENAI_API_KEY: 'stub-openai-key',
  OPENAI_BASE_URL: `http://127.0.0.1:${STUB_PORT}/v1`,
  // Social media automation: Graph API / LinkedIn stubs, short timeout for the "outcome unknown" test.
  SOCIAL_TOKEN_SECRET: 'test-social-token-secret-0123456789-abcdef',
  META_GRAPH_BASE_URL: `http://127.0.0.1:${STUB_PORT}/graph`,
  LINKEDIN_API_BASE_URL: `http://127.0.0.1:${STUB_PORT}/li`,
  SOCIAL_HTTP_TIMEOUT_MS: '2000',
  META_APP_ID: TEST_META_APP.id,
  META_APP_SECRET: TEST_META_APP.secret,
  // Server-side credentials for "Connect using server credentials" (a user token, exchanged on connect).
  META_ACCESS_TOKEN: 'fb-user-token-serverenv-0123456789',
  FACEBOOK_PAGE_ID: '111000111',
  INSTAGRAM_ACCOUNT_ID: '222000222',
  SOCIAL_TEST_IMAGE_ORIGIN: `http://127.0.0.1:${STUB_PORT}/cdn`,
  PUBLIC_SITE_URL: 'https://khareelaal.test',
  // Featured images: Commons API stub; the built-in source catalog must not reach the internet in tests.
  WIKIMEDIA_API_URL: `http://127.0.0.1:${STUB_PORT}/commons/api.php`,
  IMAGE_HTTP_TIMEOUT_MS: '5000',
  SOURCE_CATALOG_AUTO_SYNC: 'false',
  // These suites exercise the provider stubs (incl. paid-provider paths); the zero-budget guard has its own unit tests.
  AI_FREE_ONLY: 'false',
};
// A server left over from an aborted run would silently answer instead of a fresh one.
if (await fetch(`http://127.0.0.1:${API_PORT}/api/health`).then(() => true, () => false)) {
  console.error(`Port ${API_PORT} is already in use (a leftover test server?). Stop it or set TEST_API_PORT.`);
  process.exit(1);
}
const server = spawn('npx', ['tsx', 'src/scripts/test-server.ts'], { cwd: root, env: { ...process.env, ...serverEnv }, stdio: ['ignore', 'pipe', 'inherit'], shell: process.platform === 'win32' });
let testMongoUri = '';
server.stdout.on('data', (d) => {
  const m = String(d).match(/\[test-server\] mongo (mongodb:\/\/\S+)/);
  if (m) testMongoUri = m[1];
  if (process.env.TEST_VERBOSE) process.stdout.write(d);
});

let code = 1;
try {
  if (!(await waitForHealth(`http://127.0.0.1:${API_PORT}/api/health`))) throw new Error('API did not start');
  const testEnv = { E2E_API_URL: `http://127.0.0.1:${API_PORT}`, E2E_EMAIL: ADMIN_EMAIL, E2E_PASSWORD: ADMIN_PASSWORD, E2E_STUB_URL: `http://127.0.0.1:${STUB_PORT}`, E2E_ORIGIN: 'http://localhost:3001', E2E_MONGO_URI: testMongoUri, E2E_JWT_SECRET: serverEnv.JWT_SECRET };
  // Optional TEST_SUITES=social,auto-publish runs a subset (default: all). Skipped suites count as passed.
  const only = (process.env.TEST_SUITES || '').split(',').map((x) => x.trim()).filter(Boolean);
  const want = (name) => !only.length || only.includes(name);
  const a = want('e2e') ? await run('node', ['tests/e2e.mjs'], testEnv) : 0;
  const b = want('workflow') ? await run('node', ['tests/workflow.e2e.mjs'], testEnv) : 0;
  const c = want('news-automation') ? await run('node', ['tests/news-automation.e2e.mjs'], { ...testEnv, E2E_CRON_SECRET: serverEnv.NEWS_AUTOMATION_CRON_SECRET }) : 0;
  const d = want('social') ? await run('node', ['tests/social.e2e.mjs'], { ...testEnv, E2E_CRON_SECRET: serverEnv.NEWS_AUTOMATION_CRON_SECRET }) : 0;
  const e = want('auto-publish') ? await run('node', ['tests/auto-publish.e2e.mjs'], testEnv) : 0;
  const f = want('feed-health') ? await run('node', ['tests/feed-health.e2e.mjs'], testEnv) : 0;
  const g = want('images') ? await run('node', ['tests/images.e2e.mjs'], testEnv) : 0;
  const h = want('pacing') ? await run('node', ['tests/pacing.e2e.mjs'], { ...testEnv, E2E_CRON_SECRET: serverEnv.NEWS_AUTOMATION_CRON_SECRET }) : 0;
  if (only.length) console.log(`(subset run: ${only.join(', ')})`);
  code = a || b || c || d || e || f || g || h;
  console.log(`\n=== Suites: e2e ${a === 0 ? 'PASSED' : 'FAILED'}, workflow ${b === 0 ? 'PASSED' : 'FAILED'}, news-automation ${c === 0 ? 'PASSED' : 'FAILED'}, social ${d === 0 ? 'PASSED' : 'FAILED'}, auto-publish ${e === 0 ? 'PASSED' : 'FAILED'}, feed-health ${f === 0 ? 'PASSED' : 'FAILED'}, images ${g === 0 ? 'PASSED' : 'FAILED'}, pacing ${h === 0 ? 'PASSED' : 'FAILED'} ===`);
} catch (err) {
  console.error(err);
} finally {
  // On Windows the child is a cmd.exe shell: kill its whole tree synchronously *before* the shell
  // itself, otherwise the node/mongod grandchildren are orphaned and keep the port.
  if (process.platform === 'win32' && server.pid) spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  else server.kill('SIGTERM');
  stub.close();
}
process.exit(code);
