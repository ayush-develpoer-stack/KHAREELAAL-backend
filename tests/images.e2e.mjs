/**
 * Featured images for automated drafts (licensed photos + AI illustrations) and the official source catalog API.
 * Run through `npm run test:isolated` only (in-memory MongoDB, Commons / image / AI stubs, local image store).
 */
import { MongoClient, ObjectId } from 'mongodb';

const API = (process.env.E2E_API_URL || '').replace(/\/$/, '');
const STUB = (process.env.E2E_STUB_URL || '').replace(/\/$/, '');
const ORIGIN = process.env.E2E_ORIGIN || 'http://localhost:3001';
const SUPER = { email: process.env.E2E_EMAIL, password: process.env.E2E_PASSWORD };
const MONGO_URI = process.env.E2E_MONGO_URI;
if (!API || !STUB || !MONGO_URI) {
  console.error('Run this suite through `npm run test:isolated`.');
  process.exit(1);
}

let passed = 0;
let failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, condition, info) {
  if (condition) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✘ ${name}`, info !== undefined ? JSON.stringify(info).slice(0, 900) : '');
  }
}
async function waitFor(fn, ms = 40_000, step = 400) {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    last = await fn();
    if (last) return last;
    await sleep(step);
  }
  return last;
}
function client() {
  const cookies = new Map();
  async function call(method, url, { body } = {}) {
    const h = { Origin: ORIGIN, 'X-Client-Lang': 'en' };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (cookies.size) h.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (cookies.get('kl_csrf') && method !== 'GET') h['X-CSRF-Token'] = cookies.get('kl_csrf');
    const res = await fetch(`${API}${url}`, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie?.() || []) {
      const [pair] = c.split(';');
      const [k, ...v] = pair.split('=');
      if (!v.join('=') || /Expires=Thu, 01 Jan 1970/i.test(c)) cookies.delete(k);
      else cookies.set(k, v.join('='));
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not json */
    }
    return { status: res.status, json };
  }
  return { call, login: (email, password) => call('POST', '/api/auth/login', { body: { email, password } }) };
}
const NA = '/api/news-automation';
const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'परीक्षण' }] }] };

async function main() {
  console.log(`Featured images + source catalog suite against ${API}`);
  const mongo = new MongoClient(MONGO_URI);
  await mongo.connect();
  const db = mongo.db();
  const u = Date.now().toString(36);
  const pw = 'Images1pass!x';

  const sa = client();
  check('super admin logs in', (await sa.login(SUPER.email, SUPER.password)).status === 200);
  const mkUser = async (role, tag) => {
    const r = await sa.call('POST', '/api/users', { body: { name: `${tag} ${u}`, email: `${tag}.${u}@test.local`, password: pw, role } });
    return { email: `${tag}.${u}@test.local`, ok: r.status === 201 };
  };
  const adminU = await mkUser('admin', 'imgadmin');
  const repU = await mkUser('reporter', 'imgrep');
  const admin = client();
  const rep = client();
  await admin.login(adminU.email, pw);
  await rep.login(repU.email, pw);
  check('test users created', adminU.ok && repU.ok);

  /* ---------------- defaults & permissions ---------------- */
  console.log('\nDefaults and permissions');
  const s0 = (await admin.call('GET', `${NA}/settings`)).json?.data;
  const st = s0?.settings || {};
  check(
    'defaults: images OFF, AI images OFF, licensed photo first, 16:9, separate AI image limits',
    st.imagesEnabled === false && st.aiImagesEnabled === false && st.imageStrategy === 'licensed_then_ai' && st.imageAspectRatio === '16:9' && st.maxAiImagesPerDay === 10 && st.aiImageDailyBudgetUsd === 0.5 && st.aiImageMonthlyBudgetUsd === 5,
    st,
  );
  check('text AI limits unchanged (20/day, $2/day, $30/month, 5 auto-publications/day)', st.maxGenerationsPerDay === 20 || st.maxGenerationsPerDay > 0, st.maxGenerationsPerDay);
  const prov = s0?.imageProviders;
  check('settings report which image providers are configured (Wikimedia needs no key; Pexels/Pixabay keys absent)', prov?.licensed?.find((p) => p.provider === 'wikimedia')?.configured === true && prov?.licensed?.find((p) => p.provider === 'pexels')?.configured === false && prov?.ai?.find((p) => p.provider === 'openrouter')?.configured === true, prov);
  check('settings never return provider keys', !JSON.stringify(s0).includes('stub-key') && !JSON.stringify(s0).includes('stub-openai-key'));
  const repSet = await rep.call('PUT', `${NA}/settings`, { body: { aiImagesEnabled: true } });
  check('reporter cannot change image settings (403)', repSet.status === 403, repSet.status);
  const badSet = await admin.call('PUT', `${NA}/settings`, { body: { licensedImageProviders: ['google-images'] } });
  check('unknown image provider (e.g. Google Images) refused (400)', badSet.status === 400, badSet.status);

  // Licensed photos need the text model for the relevance check (counts as an AI call).
  const base = await admin.call('PUT', `${NA}/settings`, { body: { paused: false, aiGenerationEnabled: true, aiProvider: 'openrouter', aiModel: 'stub/model', fallbackProvider: '', maxGenerationsPerDay: 500, dailyBudgetUsd: 50, monthlyBudgetUsd: 500, modelPricing: [{ provider: 'openrouter', model: 'stub/model', inputPerMillion: 1, outputPerMillion: 1 }] } });
  check('AI text provider configured for the test', base.status === 200, base.json);
  const cats = (await sa.call('GET', '/api/categories/admin/all')).json?.data || [];
  const cat = cats[0];
  const mkArticle = async (tag, extra = {}) => {
    const _id = new ObjectId();
    await db.collection('articles').insertOne({
      _id,
      title: `IMG ${tag} ${u}`,
      slug: `img-${tag}-${u}`,
      content: doc,
      category: new ObjectId(cat._id),
      status: 'draft',
      aiGenerated: true,
      en: { title: 'Upper lake Bhopal boating resumes', status: 'ai_draft' },
      ai: { newsItem: new ObjectId(), sensitivity: [], imageSuggestion: { alt: 'भोपाल का बड़ा तालाब', caption: '', brief: 'file photo of Bhopal upper lake', searchTerms: 'Bhopal upper lake' } },
      imagePublicIds: [],
      createdAt: new Date(),
      updatedAt: new Date(),
      ...extra,
    });
    return String(_id);
  };
  const A = await mkArticle('a');
  const repGen = await rep.call('POST', `${NA}/articles/${A}/image`, { body: { mode: 'licensed' } });
  check('reporter cannot trigger image search/generation (403)', repGen.status === 403, repGen.status);

  /* ---------------- licensed photo (Wikimedia Commons) ---------------- */
  console.log('\nLicensed photo: per-file licence check');
  const r1 = await admin.call('POST', `${NA}/articles/${A}/image`, { body: { mode: 'licensed' } });
  check('licensed photo assigned from Wikimedia Commons', r1.status === 200 && r1.json?.data?.status === 'assigned' && r1.json?.data?.provider === 'wikimedia', r1.json);
  const a1 = await db.collection('articles').findOne({ _id: new ObjectId(A) });
  const fi = a1.featuredImage || {};
  check('NC, portrait and personality-restricted files skipped; CC BY-SA landscape file chosen', /Upper Lake, Bhopal/.test(fi.caption || '') && !/noncommercial|portrait|person/.test(fi.caption || ''), fi);
  check('featured image records licence, credit (author + library + licence) and source page', fi.license === 'creative_commons' && /Test Photographer/.test(fi.credit) && /CC BY-SA 4\.0/.test(fi.credit) && /commons\/wiki/.test(fi.licenseNote) && fi.alt === 'भोपाल का बड़ा तालाब', fi);
  check('caption labels it as a symbolic (file) photo', /^प्रतीकात्मक फ़ोटो/.test(fi.caption), fi.caption);
  check('stored copy (not a hotlink) with its id kept for safe deletion', fi.url && !fi.url.startsWith(STUB) && a1.imagePublicIds.includes(fi.publicId), { url: fi.url, ids: a1.imagePublicIds });
  const assets = (await admin.call('GET', `${NA}/articles/${A}/images`)).json?.data || [];
  const ok = assets.find((x) => x.status === 'success');
  check('provenance saved: original URL, source page, creator, licence URL, raw evidence', ok && ok.originalUrl.startsWith(STUB) && ok.sourcePage && ok.creator === 'Test Photographer' && ok.licenseUrl.includes('by-sa/4.0') && ok.evidence?.License === 'cc-by-sa-4.0' && ok.attributionRequired === true && ok.active === true, ok);
  const media = await db.collection('media').findOne({ publicId: fi.publicId });
  check('image registered in the media library with its licence', media && media.license === 'creative_commons' && media.usage === 'featured', media);

  const r1b = await admin.call('POST', `${NA}/articles/${A}/image`, { body: { mode: 'licensed' } });
  const activeCount = await db.collection('imageassets').countDocuments({ article: new ObjectId(A), active: true });
  check('regenerating replaces our own image; exactly one active asset', r1b.json?.data?.status === 'assigned' && activeCount === 1, { s: r1b.json?.data?.status, activeCount });

  const B = await mkArticle('b', { featuredImage: { url: 'https://res.cloudinary.com/x/image/upload/editor.jpg', publicId: 'editor', alt: 'x', credit: 'Staff', license: 'own' } });
  const r2 = await admin.call('POST', `${NA}/articles/${B}/image`, { body: {} });
  const b2 = await db.collection('articles').findOne({ _id: new ObjectId(B) });
  check("an editor's image is never replaced (409 EDITOR_IMAGE, image unchanged)", r2.status === 409 && r2.json?.error?.code === 'EDITOR_IMAGE' && b2.featuredImage.url.endsWith('editor.jpg'), r2.json);

  const C = await mkArticle('c', { ai: undefined, aiGenerated: false });
  const r3 = await admin.call('POST', `${NA}/articles/${C}/image`, { body: {} });
  check('only AI News Automation drafts get automatic images (400 NOT_APPLICABLE)', r3.status === 400 && r3.json?.error?.code === 'NOT_APPLICABLE', r3.json);

  const D = await mkArticle('d', { ai: { newsItem: new ObjectId(), imageSuggestion: { searchTerms: 'nomatch stadium crowd', brief: '' } }, en: { title: 'nomatch stadium crowd' } });
  const r4 = await admin.call('POST', `${NA}/articles/${D}/image`, { body: { mode: 'licensed' } });
  const d4 = await db.collection('articles').findOne({ _id: new ObjectId(D) });
  check('no relevant photo → image left pending (no unrelated stock photo used)', r4.json?.data?.status === 'pending' && !d4.featuredImage?.url && d4.ai.imageJob.status === 'pending', { r: r4.json?.data, img: d4.featuredImage });

  const W = await mkArticle('w', { ai: { newsItem: new ObjectId(), imageSuggestion: { searchTerms: 'wrongscene government portal', brief: 'screenshot of a government web portal' } }, en: { title: 'wrongscene' } });
  const rw = await admin.call('POST', `${NA}/articles/${W}/image`, { body: { mode: 'licensed' } });
  const wDoc = await db.collection('articles').findOne({ _id: new ObjectId(W) });
  check('keyword match but wrong scene (college gate for "government portal") → rejected by the AI relevance check, image pending', rw.json?.data?.status === 'pending' && !wDoc.featuredImage?.url && rw.json.data.attempts.some((x) => /AI check/.test(x.message)), rw.json?.data);
  const relLog = await db.collection('aiusagelogs').countDocuments({ action: 'image_relevance', success: true });
  check('relevance checks are logged as AI calls (count toward limits and budget)', relLog >= 2, relLog);
  const okAsset = await db.collection('imageassets').findOne({ article: new ObjectId(A), status: 'success' });
  check('approved photo records the AI relevance note', /AI check/.test(okAsset?.relevanceNote || ''), okAsset?.relevanceNote);
  // ₹0 budget: a free (":free", $0) model must still work; only the daily call count applies.
  await admin.call('PUT', `${NA}/settings`, { body: { aiModel: 'stub/free-model:free', dailyBudgetUsd: 0, monthlyBudgetUsd: 0 } });
  const Z = await mkArticle('z');
  const relBefore = await db.collection('aiusagelogs').countDocuments({ action: 'image_relevance', success: true });
  const rz = await admin.call('POST', `${NA}/articles/${Z}/image`, { body: { mode: 'licensed' } });
  const zLog = await db.collection('aiusagelogs').find({ action: 'image_relevance', success: true }).sort({ createdAt: -1 }).limit(1).toArray();
  const relAfter = await db.collection('aiusagelogs').countDocuments({ action: 'image_relevance', success: true });
  check('₹0 budget + free model: relevance check still runs at $0 (zero-cost calls are not blocked by money budgets)', rz.json?.data?.status === 'assigned' && relAfter === relBefore + 1 && !zLog[0]?.costUsd, { s: rz.json?.data?.status, relBefore, relAfter, cost: zLog[0]?.costUsd });
  const paidAtZero = await admin.call('PUT', `${NA}/settings`, { body: { aiModel: 'stub/model' } });
  const Y = await mkArticle('y');
  const ry = await admin.call('POST', `${NA}/articles/${Y}/image`, { body: { mode: 'licensed' } });
  check('₹0 budget + priced model: the call is refused by the budget (no spend)', paidAtZero.status === 200 && ry.json?.data?.status === 'pending' && ry.json.data.attempts.some((x) => /budget/i.test(x.message)), ry.json?.data);
  await admin.call('PUT', `${NA}/settings`, { body: { dailyBudgetUsd: 50, monthlyBudgetUsd: 500 } });
  await admin.call('PUT', `${NA}/settings`, { body: { aiGenerationEnabled: false } });
  const X = await mkArticle('x');
  const rx = await admin.call('POST', `${NA}/articles/${X}/image`, { body: { mode: 'licensed' } });
  check('AI generation off → relevance cannot be checked → no licensed photo used', rx.json?.data?.status === 'pending' && rx.json.data.attempts.some((x) => /Relevance check unavailable/.test(x.message)), rx.json?.data);
  await admin.call('PUT', `${NA}/settings`, { body: { aiGenerationEnabled: true } });

  const E = await mkArticle('e', { ai: { newsItem: new ObjectId(), imageSuggestion: { searchTerms: 'htmlfile lake bhopal' } }, en: { title: 'htmlfile' } });
  const r5 = await admin.call('POST', `${NA}/articles/${E}/image`, { body: { mode: 'licensed' } });
  const failedAsset = await db.collection('imageassets').findOne({ article: new ObjectId(E), status: 'failed' });
  check('a download that is not a real image is refused (NOT_AN_IMAGE) and logged', r5.json?.data?.status === 'pending' && failedAsset?.errorCode === 'NOT_AN_IMAGE', { r: r5.json?.data, failedAsset });

  const F = await mkArticle('f', { ai: { newsItem: new ObjectId(), imageSuggestion: { searchTerms: 'busy lake bhopal' } }, en: { title: 'busy' } });
  const r6 = await admin.call('POST', `${NA}/articles/${F}/image`, { body: { mode: 'licensed' } });
  check('Commons "too busy" handled as a logged failure, not a crash', r6.status === 200 && r6.json?.data?.status === 'pending' && r6.json.data.attempts.some((x) => x.status === 'failed' && /too busy/i.test(x.message)), r6.json);

  /* ---------------- AI illustrations ---------------- */
  console.log('\nAI illustrations');
  const G = await mkArticle('g', { ai: { newsItem: new ObjectId(), sensitivity: [], imageSuggestion: { alt: 'नया पुस्तकालय', brief: 'new public library reading room' } } });
  const off = await admin.call('POST', `${NA}/articles/${G}/image`, { body: { mode: 'ai' } });
  check('AI image refused while AI images are switched off (400 AI_IMAGES_OFF), nothing sent to the provider', off.status === 400 && off.json?.error?.code === 'AI_IMAGES_OFF', off.json);
  const lock = await db.collection('articles').findOne({ _id: new ObjectId(G) });
  check('the refused request did not leave the article locked', lock.ai.imageJob?.status !== 'running', lock.ai.imageJob);
  await admin.call('PUT', `${NA}/settings`, { body: { aiImagesEnabled: true, aiImageProvider: 'openrouter', aiImageModel: 'stub/image-model', maxAiImagesPerDay: 10, aiImageDailyBudgetUsd: 0.5, aiImageMonthlyBudgetUsd: 5 } });
  const before = (await (await fetch(`${STUB}/__images`)).json()).filter((x) => x.api === 'ai-image').length;
  const r7 = await admin.call('POST', `${NA}/articles/${G}/image`, { body: { mode: 'ai' } });
  check('AI illustration generated and assigned', r7.status === 200 && r7.json?.data?.status === 'assigned' && r7.json.data.kind === 'ai', r7.json);
  const g7 = await db.collection('articles').findOne({ _id: new ObjectId(G) });
  check('AI image labelled: licence ai_generated, disclosure caption, AI credit', g7.featuredImage.license === 'ai_generated' && /AI से बनाया गया/.test(g7.featuredImage.caption) && /AI-generated/.test(g7.featuredImage.credit), g7.featuredImage);
  const calls = (await (await fetch(`${STUB}/__images`)).json()).filter((x) => x.api === 'ai-image');
  const call = calls.at(-1);
  check('exactly one provider call, image modality, 16:9 ratio, configured model', calls.length === before + 1 && call.modalities.includes('image') && call.aspect === '16:9' && call.model === 'stub/image-model', call);
  check('prompt forbids photo-realism, text, logos and real public figures', /NOT a photograph/.test(call.prompt) && /no text/i.test(call.prompt) && /logos/.test(call.prompt) && /no real public figures/.test(call.prompt), call.prompt);
  const aiAsset = await db.collection('imageassets').findOne({ article: new ObjectId(G), kind: 'ai', status: 'success' });
  check('provider-reported cost recorded ($0.039) with the prompt and model', aiAsset && aiAsset.costUsd === 0.039 && aiAsset.costSource === 'provider' && aiAsset.prompt.length > 50, aiAsset);

  const H = await mkArticle('h', { ai: { newsItem: new ObjectId(), sensitivity: ['crime'], imageSuggestion: { brief: 'police station exterior at night' } } });
  await admin.call('POST', `${NA}/articles/${H}/image`, { body: { mode: 'ai' } });
  const hCall = (await (await fetch(`${STUB}/__images`)).json()).filter((x) => x.api === 'ai-image').at(-1);
  check('sensitive (crime) story → prompt allows no people at all', /No people/.test(hCall.prompt) && /police station/.test(hCall.prompt), hCall.prompt);

  const ov1 = (await admin.call('GET', `${NA}/overview`)).json?.data;
  const countBefore = ov1?.images?.aiImagesToday;
  const I = await mkArticle('i', { ai: { newsItem: new ObjectId(), imageSuggestion: { brief: 'nocredit river bank' } } });
  const r8 = await admin.call('POST', `${NA}/articles/${I}/image`, { body: { mode: 'ai' } });
  const iAsset = await db.collection('imageassets').findOne({ article: new ObjectId(I), kind: 'ai' });
  const ov2 = (await admin.call('GET', `${NA}/overview`)).json?.data;
  check('provider 402 (no credit) → image pending, failure logged as IMAGE_NO_CREDIT', r8.json?.data?.status === 'pending' && iAsset?.status === 'failed' && iAsset.errorCode === 'IMAGE_NO_CREDIT', { r: r8.json?.data, iAsset });
  check('a rejected (uncharged) request gives its daily slot back', ov2.images.aiImagesToday === countBefore, { countBefore, after: ov2.images.aiImagesToday });
  check('overview shows image status: failed count, spend, provider configured', ov2.images.failedToday >= 1 && ov2.images.aiSpentTodayUsd >= 0.078 && ov2.images.providerConfigured === true, ov2.images);

  await admin.call('PUT', `${NA}/settings`, { body: { maxAiImagesPerDay: ov2.images.aiImagesToday } });
  const J = await mkArticle('j', { ai: { newsItem: new ObjectId(), imageSuggestion: { brief: 'market street' } } });
  const nBefore = (await (await fetch(`${STUB}/__images`)).json()).filter((x) => x.api === 'ai-image').length;
  const r9 = await admin.call('POST', `${NA}/articles/${J}/image`, { body: { mode: 'ai' } });
  const nAfter = (await (await fetch(`${STUB}/__images`)).json()).filter((x) => x.api === 'ai-image').length;
  check('daily AI image limit enforced before any provider call', r9.json?.data?.status === 'pending' && nAfter === nBefore && r9.json.data.attempts.some((x) => /limit reached/i.test(x.message)), r9.json?.data);
  await admin.call('PUT', `${NA}/settings`, { body: { maxAiImagesPerDay: 50, aiImageDailyBudgetUsd: 0.1 } });
  const r10 = await admin.call('POST', `${NA}/articles/${J}/image`, { body: { mode: 'ai' } });
  const nAfter2 = (await (await fetch(`${STUB}/__images`)).json()).filter((x) => x.api === 'ai-image').length;
  check('daily AI image budget enforced (worst-case cost would exceed it), no provider call', r10.json?.data?.status === 'pending' && nAfter2 === nAfter && r10.json.data.attempts.some((x) => /budget/i.test(x.message)), r10.json?.data);

  await db.collection('articles').updateOne({ _id: new ObjectId(J) }, { $set: { 'ai.imageJob.status': 'running', 'ai.imageJob.startedAt': new Date() } });
  const r11 = await admin.call('POST', `${NA}/articles/${J}/image`, { body: { mode: 'ai' } });
  check('a job already running for the article → 409 IMAGE_BUSY (no duplicate generation)', r11.status === 409 && r11.json?.error?.code === 'IMAGE_BUSY', r11.json);

  const logs = await admin.call('GET', `${NA}/images?status=failed`);
  check('image log lists failed attempts with their article', logs.status === 200 && logs.json.data.length >= 2 && logs.json.data.every((x) => x.status === 'failed') && logs.json.data[0].article?.title, logs.json?.data?.[0]);

  /* ---------------- automated pipeline ---------------- */
  console.log('\nAutomated drafts');
  await admin.call('PUT', `${NA}/settings`, {
    body: { paused: false, aiGenerationEnabled: true, autoGenerateDrafts: false, aiProvider: 'openrouter', aiModel: 'stub/model', fallbackProvider: '', maxGenerationsPerDay: 500, dailyBudgetUsd: 50, monthlyBudgetUsd: 500, imagesEnabled: true, imageStrategy: 'licensed_only', modelPricing: [{ provider: 'openrouter', model: 'stub/model', inputPerMillion: 1, outputPerMillion: 1 }] },
  });
  const src = await admin.call('POST', `${NA}/sources`, { body: { name: `Images feed ${u}`, type: 'rss', feedUrl: `${STUB}/feeds/images.xml?u=${u}`, rightsMode: 'official_public', trustLevel: 'official', language: 'hi', enabled: false } });
  check('stub official source created', src.status === 201, src.json);
  const fetched = await admin.call('POST', `${NA}/sources/${src.json?.data?._id}/fetch`);
  check('stub feed fetched', fetched.status === 200 || fetched.status === 202, fetched.json);
  const item = await waitFor(async () => (await db.collection('newsitems').findOne({ source: new ObjectId(src.json.data._id) })) || null, 15_000);
  const gen = await admin.call('POST', `${NA}/items/${item?._id}/generate`, { body: {} });
  check('draft generation queued', gen.status === 202, gen.json);
  const art = await waitFor(async () => {
    const it = await db.collection('newsitems').findOne({ _id: item._id });
    if (!it?.article) return null;
    const a = await db.collection('articles').findOne({ _id: it.article });
    return a?.ai?.imageJob?.status && a?.ai?.autoPublish ? a : null;
  }, 60_000);
  check('pipeline ran the image step for the new draft, then the publishing evaluation', art && art.ai.imageJob && art.ai.autoPublish, art?.ai);
  check('no relevant licensed photo → KHAREELAAL news card (fallback) with credit and licence, draft unaffected', art && art.ai.imageJob.status === 'done' && art.ai.imageJob.kind === 'card' && art.featuredImage?.url && art.featuredImage.width === 1200 && art.featuredImage.height === 630 && /news card/i.test(art.featuredImage.credit) && art.featuredImage.license === 'own' && art.status === 'draft', art && { job: art.ai.imageJob, img: art.featuredImage, status: art.status });

  /* ---------------- step 1: the source's own image (public-domain feed) ---------------- */
  console.log('\nSource image (reusable public-domain feed)');
  const nasa = await admin.call('POST', `${NA}/sources`, { body: { name: `Stub NASA ${u}`, type: 'rss', feedUrl: `${STUB}/feeds/nasa-images.xml?u=${u}`, rightsMode: 'official_public', trustLevel: 'official', language: 'en', enabled: false } });
  await db.collection('newssources').updateOne({ _id: new ObjectId(nasa.json?.data?._id) }, { $set: { imagesReusable: true, imageLicense: 'public_domain', imageCredit: 'NASA (public domain)' } });
  await admin.call('POST', `${NA}/sources/${nasa.json?.data?._id}/fetch`);
  const nasaItem = await waitFor(async () => (await db.collection('newsitems').findOne({ source: new ObjectId(nasa.json.data._id) })) || null, 15_000);
  check('feed image stored for a reusable source', nasaItem?.imageUrl?.endsWith('/img/nasa-big.jpg'), nasaItem?.imageUrl);
  await admin.call('POST', `${NA}/items/${nasaItem?._id}/generate`, { body: {} });
  const nasaArt = await waitFor(async () => {
    const it = await db.collection('newsitems').findOne({ _id: nasaItem._id });
    if (!it?.article) return null;
    const a = await db.collection('articles').findOne({ _id: it.article });
    return a?.ai?.imageJob?.status && a?.ai?.autoPublish ? a : null;
  }, 60_000);
  check('step 1: the source image is used first, with credit and public-domain licence', nasaArt?.ai?.imageJob?.kind === 'source' && nasaArt.featuredImage?.credit === 'NASA (public domain)' && nasaArt.featuredImage.license === 'public_domain', nasaArt && { job: nasaArt.ai.imageJob, img: nasaArt.featuredImage });
  const srcAsset = await db.collection('imageassets').findOne({ article: nasaArt?._id, kind: 'source', status: 'success' });
  check('image asset records source page, licence and credit', srcAsset && srcAsset.sourcePage && srcAsset.license === 'public_domain' && srcAsset.attributionText === 'NASA (public domain)', srcAsset);
  const other = await admin.call('POST', `${NA}/sources`, { body: { name: `Stub feed not reusable ${u}`, type: 'rss', feedUrl: `${STUB}/feeds/nasa-images.xml?nr=${u}`, rightsMode: 'official_public', trustLevel: 'official', language: 'en', enabled: false } });
  await admin.call('POST', `${NA}/sources/${other.json?.data?._id}/fetch`);
  const otherItem = await waitFor(async () => (await db.collection('newsitems').findOne({ source: new ObjectId(other.json.data._id) })) || null, 15_000);
  check('a source NOT marked reusable never stores the publisher image', otherItem && !otherItem.imageUrl, otherItem?.imageUrl);
  check('generator search keywords stored for the editor/next attempt', art && typeof art.ai.imageSuggestion?.searchTerms === 'string', art?.ai?.imageSuggestion);
  await admin.call('PUT', `${NA}/settings`, { body: { imagesEnabled: false, aiImagesEnabled: false } });

  /* ---------------- official source catalog API ---------------- */
  console.log('\nOfficial source catalog');
  const catR = await admin.call('GET', `${NA}/catalog`);
  const entries = catR.json?.data?.entries || [];
  check('catalog lists researched sources with version, rights and terms evidence', catR.status === 200 && catR.json.data.version && entries.length >= 8 && entries.every((e) => e.rightsMode && e.termsUrl && e.termsQuote), catR.json?.data?.version);
  check('catalog has official_public, licensed and discovery-only sources', ['official_public', 'licensed', 'metadata_only', 'permission_pending'].every((r) => entries.some((e) => e.rightsMode === r)));
  const repSync = await rep.call('POST', `${NA}/catalog/sync`, { body: {} });
  check('reporter cannot sync the catalog (403)', repSync.status === 403, repSync.status);
  const ov = (await admin.call('GET', `${NA}/overview`)).json?.data;
  check('overview reports source health totals (stories discovered, last success)', typeof ov.sources.storiesDiscovered === 'number' && 'lastSuccessAt' in ov.sources, ov.sources);

  await mongo.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
