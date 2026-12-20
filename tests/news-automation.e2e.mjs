/**
 * AI News Automation — API integration test. Run through `npm run test:isolated` only
 * (in-memory MongoDB, local stub for feeds and the AI provider; no real sites or AI calls).
 */
import { MongoClient, ObjectId } from 'mongodb';

const API = (process.env.E2E_API_URL || '').replace(/\/$/, '');
const STUB = (process.env.E2E_STUB_URL || '').replace(/\/$/, '');
const EMAIL = process.env.E2E_EMAIL;
const PASSWORD = process.env.E2E_PASSWORD;
const ORIGIN = process.env.E2E_ORIGIN || 'http://localhost:3001';
const CRON_SECRET = process.env.E2E_CRON_SECRET;
const MONGO_URI = process.env.E2E_MONGO_URI;
if (!API || !STUB || !MONGO_URI) {
  console.error('Run this suite through `npm run test:isolated`.');
  process.exit(1);
}

let passed = 0;
let failed = 0;
const cookies = new Map();
async function call(method, url, { body, auth = true, headers: extra = {} } = {}) {
  const headers = { Origin: ORIGIN, 'X-Client-Lang': 'en', ...extra };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && cookies.size) headers.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  if (auth && cookies.get('kl_csrf')) headers['X-CSRF-Token'] = cookies.get('kl_csrf');
  const res = await fetch(`${API}${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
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
function check(name, condition, info) {
  if (condition) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✘ ${name}`, info !== undefined ? JSON.stringify(info).slice(0, 500) : '');
  }
}
async function waitFor(fn, ms = 30_000, step = 500) {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, step));
  }
  return last;
}
const NA = '/api/news-automation';

async function main() {
  console.log(`News automation E2E against ${API}`);
  const mongo = new MongoClient(MONGO_URI);
  await mongo.connect();
  const db = mongo.db();
  const articlesBefore = await db.collection('articles').find({}, { projection: { _id: 1, updatedAt: 1, status: 1, title: 1 } }).toArray();

  /* ---------- auth & permissions ---------- */
  const anon = await call('GET', `${NA}/overview`, { auth: false });
  check('anonymous access refused (401)', anon.status === 401, anon.status);
  const login = await call('POST', '/api/auth/login', { body: { email: EMAIL, password: PASSWORD } });
  check('login', login.status === 200, login.json);
  const ov = await call('GET', `${NA}/overview`);
  check('overview: everything starts switched off', ov.status === 200 && ov.json.data.settings.autoFetchEnabled === false && ov.json.data.settings.aiGenerationEnabled === false && ov.json.data.settings.manualApprovalRequired === true, ov.json);
  check('overview: eight queues', Object.keys(ov.json?.data?.counts || {}).length === 8, ov.json?.data?.counts);
  const settingsView = await call('GET', `${NA}/settings`);
  check('settings: providers listed without secrets', settingsView.status === 200 && !JSON.stringify(settingsView.json).includes('stub-key') && !JSON.stringify(settingsView.json).includes('stub-openai-key') && settingsView.json.data.providers.some((p) => p.provider === 'openrouter' && p.configured), settingsView.json?.data?.providers);

  const cats = await call('GET', '/api/categories', { auth: false });
  const category = cats.json.data[0];

  /* ---------- source validation ---------- */
  const badScheme = await call('POST', `${NA}/sources`, { body: { name: 'Bad', type: 'rss', feedUrl: 'ftp://example.com/feed', rightsMode: 'metadata_only' } });
  check('source: non-http URL rejected (400)', badScheme.status === 400, badScheme.json);
  const badEnv = await call('POST', `${NA}/sources`, { body: { name: 'Leak', type: 'json_api', feedUrl: `${STUB}/api/news`, rightsMode: 'licensed', licenseReference: 'x', apiConfig: { apiKeyEnvVar: 'JWT_SECRET', apiKeyIn: 'query', apiKeyName: 'k' } } });
  check('source: API key env var must be NEWS_API_KEY_* (no secret exfiltration)', badEnv.status === 400, badEnv.json);
  const noLicence = await call('POST', `${NA}/sources`, { body: { name: 'Licensed', type: 'rss', feedUrl: `${STUB}/feeds/x.xml`, rightsMode: 'licensed' } });
  check('source: licensed requires a licence reference', noLicence.status === 400, noLicence.json);

  /* ---------- test + create + fetch ---------- */
  const preview = await call('POST', `${NA}/sources/test`, { body: { type: 'rss', feedUrl: `${STUB}/feeds/official.xml` } });
  check('test source: 3 items parsed, nothing stored', preview.status === 200 && preview.json.data.itemsFound === 3 && (await db.collection('newsitems').countDocuments()) === 0, preview.json);
  check('test source: preview carries no full text or images', !JSON.stringify(preview.json).includes('PUBLISHER FULL TEXT') && !JSON.stringify(preview.json).includes('img.jpg'));

  const official = await call('POST', `${NA}/sources`, {
    body: { name: 'Stub PIB', type: 'rss', feedUrl: `${STUB}/feeds/official.xml`, rightsMode: 'official_public', trustLevel: 'official', priority: 9, defaultCategory: category._id, enabled: true, attributionName: 'PIB (stub)' },
  });
  check('create official source', official.status === 201 && official.json.data.enabled === true, official.json);
  const officialId = official.json?.data?._id;
  const dupSource = await call('POST', `${NA}/sources`, { body: { name: 'Again', type: 'rss', feedUrl: `${STUB}/feeds/official.xml`, rightsMode: 'metadata_only' } });
  check('duplicate feed URL refused (409)', dupSource.status === 409, dupSource.json);

  const f1 = await call('POST', `${NA}/sources/${officialId}/fetch`);
  check('fetch official: 3 new items', f1.status === 200 && f1.json.data.status === 'success' && f1.json.data.itemsNew === 3, f1.json);
  const stored = await db.collection('newsitems').find({ source: new ObjectId(officialId) }).toArray();
  check('stored: source name, URL, date, description; no full text', stored.length === 3 && stored.every((i) => i.sourceName === 'PIB (stub)' && i.url && i.sourcePublishedAt && !JSON.stringify(i).includes('PUBLISHER FULL TEXT')), stored[0]);
  check('stored: politics flagged on CM story', stored.find((i) => i.title.includes('जल परियोजना'))?.sensitivity?.includes('politics'));
  const f2 = await call('POST', `${NA}/sources/${officialId}/fetch`);
  check('re-fetch uses ETag → not_modified, no duplicates', f2.json?.data?.status === 'not_modified' && (await db.collection('newsitems').countDocuments()) === 3, f2.json);

  const related = await call('POST', `${NA}/sources`, { body: { name: 'Stub Other Publisher', type: 'rss', feedUrl: `${STUB}/feeds/related.xml`, rightsMode: 'metadata_only', trustLevel: 'high', enabled: true } });
  const relatedId = related.json?.data?._id;
  const f3 = await call('POST', `${NA}/sources/${relatedId}/fetch`);
  check('related feed: 1 new, 1 duplicate (story grouping), tracking-URL copy skipped', f3.json?.data?.itemsNew === 1 && f3.json?.data?.itemsDuplicate === 1 && f3.json?.data?.itemsFound === 3, f3.json);
  const waterLeader = await db.collection('newsitems').findOne({ url: `${STUB}/news/water-project` });
  const waterDup = await db.collection('newsitems').findOne({ url: `${STUB}/other/water` });
  check('duplicate joins the leader’s cluster', waterDup?.status === 'duplicate' && String(waterDup.cluster) === String(waterLeader._id) && waterDup.similarity >= 0.55, waterDup);

  /* ---------- Phase 2: discovery classification ---------- */
  const bhopalCat = await db.collection('categories').findOne({ name: 'भोपाल', isDistrict: true });
  check('classification: CM story → politics + city beat, place Bhopal, Bhopal district category suggested', waterLeader.topics.includes('politics') && waterLeader.topics.includes('city') && waterLeader.locations.includes('भोपाल') && String(waterLeader.suggestedCategory) === String(bhopalCat?._id), { topics: waterLeader.topics, locations: waterLeader.locations, s: waterLeader.suggestedCategory });
  const ebus = await db.collection('newsitems').findOne({ url: `${STUB}/news/ebus` });
  check('classification: Indore story located in Indore', ebus.locations.includes('इंदौर') && ebus.topics.includes('city'), ebus.locations);

  /* ---------- failure handling ---------- */
  const mk = async (name, feedUrl, extra = {}) => (await call('POST', `${NA}/sources`, { body: { name, type: 'rss', feedUrl, rightsMode: 'metadata_only', enabled: false, ...extra } })).json?.data?._id;
  const robotsId = await mk('Robots blocked', `${STUB}/private/feed.xml`);
  const rb = await call('POST', `${NA}/sources/${robotsId}/fetch`);
  const feedLog = await (await fetch(`${STUB}/__feedlog`)).json();
  check('robots.txt disallow respected (error, feed never requested)', rb.json?.data?.status === 'error' && /robots/i.test(rb.json?.data?.error) && !feedLog.includes('/private/feed.xml'), rb.json);
  const rlId = await mk('Rate limited', `${STUB}/feeds/ratelimited`);
  const rl = await call('POST', `${NA}/sources/${rlId}/fetch`);
  const rlDoc = await db.collection('newssources').findOne({ _id: new ObjectId(rlId) });
  check('429: error recorded, Retry-After honoured in nextFetchAt', rl.json?.data?.httpStatus === 429 && rlDoc.nextFetchAt.getTime() >= Date.now() + 100_000 && rlDoc.consecutiveFailures === 1, { out: rl.json, next: rlDoc?.nextFetchAt });
  const brId = await mk('Broken', `${STUB}/feeds/broken`);
  const br = await call('POST', `${NA}/sources/${brId}/fetch`);
  check('non-feed response: parse error recorded', br.json?.data?.status === 'error' && /feed format/i.test(br.json?.data?.error), br.json);
  const logs = await call('GET', `${NA}/sources/${brId}/logs`);
  check('fetch history visible', logs.status === 200 && logs.json.data[0]?.status === 'error', logs.json);
  const apiId = (await call('POST', `${NA}/sources`, { body: { name: 'Stub API', type: 'json_api', feedUrl: `${STUB}/api/news`, rightsMode: 'licensed', licenseReference: 'TEST-LICENCE-1', apiConfig: { apiKeyEnvVar: 'NEWS_API_KEY_TEST', apiKeyIn: 'header', apiKeyName: 'X-Api-Key' } } })).json?.data?._id;
  const apiFetch = await call('POST', `${NA}/sources/${apiId}/fetch`);
  check('authorised API (key from env var, sent as header): 1 new item', apiFetch.json?.data?.itemsNew === 1, apiFetch.json);
  const sportsItem = await db.collection('newsitems').findOne({ url: `${STUB}/api-story/1` });
  check('classification: API sports story → sports beat', sportsItem?.topics?.includes('sports'), sportsItem?.topics);
  const apiBad = await call('PUT', `${NA}/sources/${apiId}`, { body: { apiConfig: { apiKeyEnvVar: 'NEWS_API_KEY_MISSING' } } });
  const apiBadFetch = await call('POST', `${NA}/sources/${apiId}/fetch`);
  check('missing API key env var → clear config error, no secret in message', apiBad.status === 200 && /NEWS_API_KEY_MISSING is not set/.test(apiBadFetch.json?.data?.error || '') && !/test-news-api-key/.test(JSON.stringify(apiBadFetch.json)), apiBadFetch.json);

  /* ---------- queues & editor actions on stories ---------- */
  const collected = await call('GET', `${NA}/items?queue=collected`);
  const dups = await call('GET', `${NA}/items?queue=duplicates`);
  check('queue: collected lists leaders', collected.status === 200 && collected.json.data.some((i) => String(i._id) === String(waterLeader._id)) && collected.json.data.find((i) => String(i._id) === String(waterLeader._id))?.clusterSize === 2, collected.json?.data?.map((i) => i.title));
  check('queue: duplicates lists the grouped copy', dups.json?.data?.some((i) => String(i._id) === String(waterDup._id)));
  const byTopic = await call('GET', `${NA}/items?topic=sports`);
  check('filter by beat (sports) returns only sports stories', byTopic.status === 200 && byTopic.json.data.length >= 1 && byTopic.json.data.every((i) => i.topics.includes('sports')), byTopic.json?.data?.map((i) => i.topics));
  const bySources = await call('GET', `${NA}/items?sort=sources`);
  check('sort by number of sources puts the 2-source story first', bySources.status === 200 && bySources.json.data[0]?.clusterSize === 2, bySources.json?.data?.map((i) => i.clusterSize));
  const bySens = await call('GET', `${NA}/items?sensitivity=politics&rights=official_public`);
  check('filter by sensitivity + rights', bySens.status === 200 && bySens.json.data.length >= 1 && bySens.json.data.every((i) => i.sensitivity.includes('politics') && i.rightsMode === 'official_public'), bySens.json?.data?.length);
  const badSort = await call('GET', `${NA}/items?sort=evil`);
  check('invalid sort rejected (400)', badSort.status === 400);
  const genOff = await call('POST', `${NA}/items/${waterLeader._id}/generate`, { body: {} });
  check('generate while AI is off refused (409)', genOff.status === 409 && genOff.json.error.code === 'AI_GENERATION_OFF', genOff.json);

  const manualOff = await call('PUT', `${NA}/settings`, { body: { manualApprovalRequired: false } });
  check('manual approval cannot be switched off (400)', manualOff.status === 400, manualOff.json);
  const noPrice = await call('PUT', `${NA}/settings`, { body: { aiGenerationEnabled: true, aiProvider: 'openrouter', aiModel: 'stub/unpriced' } });
  check('settings saved', noPrice.status === 200, noPrice.json);
  const genDup = await call('POST', `${NA}/items/${waterDup._id}/generate`, { body: {} });
  check('generate on a duplicate refused (409)', genDup.status === 409 && genDup.json.error.code === 'DUPLICATE_STORY', genDup.json);
  const unpriced = await db.collection('newsitems').findOne({ url: `${STUB}/news/ebus` });
  await call('POST', `${NA}/items/${unpriced._id}/generate`, { body: {} });
  const unpricedDone = await waitFor(async () => {
    const d = await db.collection('newsitems').findOne({ _id: unpriced._id });
    return d.status === 'failed' ? d : null;
  });
  check('unknown model price → generation refused before any AI call (budget cannot be enforced)', /No price is configured/.test(unpricedDone?.lastError || ''), unpricedDone);
  const usageBefore = await db.collection('aiusagelogs').countDocuments({ action: 'news_draft' });
  check('…and no AI usage was logged', usageBefore === 0, usageBefore);

  const set = await call('PUT', `${NA}/settings`, { body: { aiModel: 'stub/model', modelPricing: [{ provider: 'openrouter', model: 'stub/model', inputPerMillion: 1, outputPerMillion: 2 }], dailyBudgetUsd: 1, monthlyBudgetUsd: 5, maxGenerationsPerDay: 10 } });
  check('pricing + limits saved', set.status === 200 && set.json.data.settings.maxGenerationsPerDay === 10, set.json);

  /* ---------- generation ---------- */
  const gen = await call('POST', `${NA}/items/${waterLeader._id}/generate`, { body: {} });
  check('generate accepted (202, queued, non-blocking)', gen.status === 202 && ['queued', 'generating'].includes(gen.json.data.status), gen.json);
  const done = await waitFor(async () => {
    const d = await db.collection('newsitems').findOne({ _id: waterLeader._id });
    return ['generated', 'needs_research', 'failed'].includes(d.status) ? d : null;
  });
  check('story generated', done?.status === 'generated' && done.article, done);
  const art = await db.collection('articles').findOne({ _id: done?.article });
  check('article: status draft, AI-generated, never published', art?.status === 'draft' && art.aiGenerated === true && !art.publishedAt, art?.status);
  check('article: Hindi headline/body', /जल परियोजना/.test(art?.title) && /विज्ञप्ति के अनुसार/.test(art?.contentText || JSON.stringify(art?.content)), art?.title);
  check('article: English headline/body as unreviewed ai_draft', /water project/i.test(art?.en?.title) && art?.en?.status === 'ai_draft' && /According to/.test(JSON.stringify(art?.en?.content)), art?.en);
  check('article: English slug, SEO, OG, focus keyword, summary', art?.slug === 'bhopal-water-project-foundation-stone' && art.seoTitle && art.metaDescription && art.socialTitle && art.socialDescription && art.focusKeyword && art.excerpt && art.en.seoTitle && art.en.socialTitle, art);
  check('article: existing category reused, tags resolved', String(art?.category) === String(category._id) && art?.tags?.length === 2);
  check('article: source attribution (name + original URL) for both sources', art?.sourceReferences?.some((s) => s.url === `${STUB}/news/water-project` && s.title.startsWith('PIB (stub):')) && art.sourceReferences.some((s) => s.url === `${STUB}/other/water`), art?.sourceReferences);
  check('article: no featured image taken from the publisher', !art?.featuredImage?.url);
  check('article: fact-check status "needs_review" (sensitive + unsupported claim), coverage official, editor check required', art?.ai?.verificationStatus === 'needs_review' && art.ai.sourceCoverage === 'official_source' && art.ai.sensitivity.includes('politics') && art.ai.requiresEditorVerification === true, art?.ai);
  const c250 = art?.ai?.claims?.find((c) => c.text.includes('250'));
  const c5 = art?.ai?.claims?.find((c) => c.text.includes('5 लाख'));
  check('article: claim matching the official source → supported; uncited claim → unsupported', c250?.check === 'supported' && c250.sources.includes('PIB (stub)') && c5?.check === 'unsupported', art?.ai?.claims);
  check('article: never auto-"verified"', art?.ai?.verificationStatus !== 'verified' && !art?.ai?.editorVerifiedAt);
  check('article: English subheadline + Hindi subheadline', Boolean(art?.subtitle) && art?.en?.subtitle === 'Based on the state government release', [art?.subtitle, art?.en?.subtitle]);
  check('article: image alt/caption suggestions stored, no image chosen', art?.ai?.imageSuggestion?.alt && art.ai.imageSuggestion.caption && !art.featuredImage?.url, art?.ai?.imageSuggestion);
  check('article: internal link suggestions are real published articles', Array.isArray(art?.ai?.internalLinks) && (await Promise.all((art.ai.internalLinks || []).map(async (l) => (await db.collection('articles').findOne({ _id: l.article }))?.status === 'published'))).every(Boolean), art?.ai?.internalLinks);
  check('article: provider recorded, no fallback used', art?.ai?.provider === 'openrouter' && art.ai.fallbackUsed === false, [art?.ai?.provider, art?.ai?.fallbackUsed]);
  check('article: location set from the detected place', art?.location === 'भोपाल', art?.location);
  check('article: unsupported AI claim surfaced, never hidden', art?.ai?.verificationNotes?.some((n) => n.startsWith('UNSUPPORTED') && n.includes('5 लाख')), art?.ai?.verificationNotes);
  check('article: pre-check labelled as automated, not verified', art?.ai?.verificationNotes?.[0]?.startsWith('Automated pre-check, not a verification'));
  const usageLog = await db.collection('aiusagelogs').findOne({ action: 'news_draft', success: true });
  check('usage logged with provider-reported cost', usageLog?.costUsd === 0.0012 && usageLog.costSource === 'provider' && usageLog.totalTokens === 2100, usageLog);
  const pub404 = await call('GET', `/api/articles/slug/${art?.slug}`, { auth: false });
  check('draft not publicly visible (404)', pub404.status === 404, pub404.status);

  const again = await call('POST', `${NA}/items/${waterLeader._id}/generate`, { body: {} });
  check('second generate refused (DRAFT_EXISTS)', again.status === 409 && again.json.error.code === 'DRAFT_EXISTS', again.json);
  const regen = await call('POST', `${NA}/items/${waterLeader._id}/regenerate`, { body: { editorNotes: 'संपादक: राशि की पुष्टि विज्ञप्ति से हो चुकी है।' } });
  check('regenerate accepted', regen.status === 202, regen.json);
  await waitFor(async () => (await db.collection('newsitems').findOne({ _id: waterLeader._id })).status === 'generated' && (await db.collection('articlehistories').countDocuments({ article: art._id, note: /regenerated/ })) > 0);
  check('regenerate updates the same article (no duplicate article)', (await db.collection('articles').countDocuments({ 'ai.newsItem': waterLeader._id })) === 1);

  /* ---------- rights: headline-only story → needs research, no AI call ---------- */
  const mandi = await db.collection('newsitems').findOne({ url: `${STUB}/other/mandi` });
  const logsBefore = await db.collection('aiusagelogs').countDocuments({ action: 'news_draft' });
  await call('POST', `${NA}/items/${mandi._id}/generate`, { body: {} });
  const mandiDone = await waitFor(async () => {
    const d = await db.collection('newsitems').findOne({ _id: mandi._id });
    return d.status === 'needs_research' ? d : null;
  });
  check('metadata-only story → needs_research, no draft, no AI call', mandiDone && !mandiDone.article && (await db.collection('aiusagelogs').countDocuments({ action: 'news_draft' })) === logsBefore, mandiDone);
  const nv = await call('GET', `${NA}/items?queue=needs_verification`);
  check('queue: needs verification lists it', nv.json?.data?.some((i) => String(i._id) === String(mandi._id)));

  /* ---------- transient AI failure → automatic retry with backoff ---------- */
  const failItem = await db.collection('newsitems').findOne({ url: `${STUB}/news/fail` });
  await call('POST', `${NA}/items/${failItem._id}/generate`, { body: {} });
  const failDone = await waitFor(async () => {
    const d = await db.collection('newsitems').findOne({ _id: failItem._id });
    return d.attempts >= 1 && d.status === 'queued' && d.nextAttemptAt ? d : null;
  });
  check('provider 503 → re-queued with backoff, error recorded', failDone && /Retrying automatically/.test(failDone.lastError) && new Date(failDone.nextAttemptAt) > new Date(), failDone);
  check('failed AI call logged as failure', (await db.collection('aiusagelogs').countDocuments({ action: 'news_draft', success: false, newsItem: failItem._id })) >= 1);
  check('no fallback configured → only the primary provider was called', (await db.collection('aiusagelogs').countDocuments({ newsItem: failItem._id, provider: { $ne: 'openrouter' } })) === 0);
  // Exhaust retries quickly: pretend two attempts already happened and make it due now.
  await db.collection('newsitems').updateOne({ _id: failItem._id }, { $set: { attempts: 2, nextAttemptAt: new Date(0) } });
  await call('POST', `${NA}/run`);
  const failFinal = await waitFor(async () => {
    const d = await db.collection('newsitems').findOne({ _id: failItem._id });
    return d.status === 'failed' ? d : null;
  });
  check('after 3 attempts → failed queue', failFinal?.status === 'failed', failFinal);
  check('failed AI generation created no article (nothing empty can be published)', (await db.collection('articles').countDocuments({ 'ai.newsItem': failItem._id })) === 0 && !failFinal?.article);
  const fq = await call('GET', `${NA}/items?queue=failed`);
  check('queue: failed lists it', fq.json?.data?.some((i) => String(i._id) === String(failItem._id)));

  /* ---------- daily limit is enforced, never exceeded ---------- */
  const used = (await db.collection('automationcounters').findOne({}))?.count || 0;
  await call('PUT', `${NA}/settings`, { body: { maxGenerationsPerDay: used } });
  const apiItem = await db.collection('newsitems').findOne({ url: `${STUB}/api-story/1` });
  await call('POST', `${NA}/items/${apiItem._id}/generate`, { body: {} });
  const limited = await waitFor(async () => {
    const d = await db.collection('newsitems').findOne({ _id: apiItem._id });
    return d.status === 'queued' && /limit reached/.test(d.lastError || '') ? d : null;
  });
  check('daily generation limit reached → clear error, no AI call', /Daily AI generation limit reached/.test(limited?.lastError || '') && !(await db.collection('articles').findOne({ 'ai.newsItem': apiItem._id })), limited);
  check('…the story is kept in the queue for the next IST day (not failed, attempt not counted)', limited?.status === 'queued' && new Date(limited.nextAttemptAt) > new Date(Date.now() + 60_000) && (limited.attempts || 0) === 0, limited);
  const limitAlert = await waitFor(async () => db.collection('notifications').findOne({ type: 'automation_alert', title: /limit reached/ }));
  check('limit reached → in-app alert to automation managers', Boolean(limitAlert), limitAlert);
  await call('PUT', `${NA}/settings`, { body: { maxGenerationsPerDay: used + 5, dailyBudgetUsd: 0.000001 } });
  await call('POST', `${NA}/items/${apiItem._id}/retry`);
  const budget = await waitFor(async () => {
    const d = await db.collection('newsitems').findOne({ _id: apiItem._id, lastError: /budget/ });
    return d;
  });
  check('daily budget enforced before the call', /Daily AI budget would be exceeded/.test(budget?.lastError || ''), budget);
  await call('PUT', `${NA}/settings`, { body: { dailyBudgetUsd: 1 } });

  /* ---------- provider fallback (secondary only after the primary fails) ---------- */
  const sameFallback = await call('PUT', `${NA}/settings`, { body: { fallbackProvider: 'openrouter', fallbackModel: 'stub/model' } });
  check('fallback identical to the primary is refused (400)', sameFallback.status === 400, sameFallback.json);
  const fbSet = await call('PUT', `${NA}/settings`, {
    body: { fallbackProvider: 'openai', fallbackModel: 'stub/model', modelPricing: [{ provider: 'openrouter', model: 'stub/model', inputPerMillion: 1, outputPerMillion: 2 }, { provider: 'openai', model: 'stub/model', inputPerMillion: 1, outputPerMillion: 2 }] },
  });
  check('fallback provider saved', fbSet.status === 200 && fbSet.json.data.settings.fallbackProvider === 'openai', fbSet.json);
  const fbSource = (await call('POST', `${NA}/sources`, { body: { name: 'Stub Health Dept', type: 'rss', feedUrl: `${STUB}/feeds/fallback.xml`, rightsMode: 'official_public', trustLevel: 'official' } })).json?.data?._id;
  await call('POST', `${NA}/sources/${fbSource}/fetch`);
  const fbItem = await db.collection('newsitems').findOne({ url: `${STUB}/news/hospital` });
  await call('POST', `${NA}/items/${fbItem._id}/generate`, { body: {} });
  const fbDone = await waitFor(async () => {
    const d = await db.collection('newsitems').findOne({ _id: fbItem._id });
    return ['generated', 'needs_research', 'failed'].includes(d.status) ? d : null;
  });
  const fbArt = fbDone?.article ? await db.collection('articles').findOne({ _id: fbDone.article }) : null;
  check('primary failed → secondary provider produced the draft (recorded on the draft)', fbDone?.status === 'generated' && fbArt?.ai?.provider === 'openai' && fbArt.ai.fallbackUsed === true, { item: fbDone?.lastError, ai: fbArt?.ai?.provider });
  const fbLogs = await db.collection('aiusagelogs').find({ newsItem: fbItem._id }).toArray();
  check('exactly two calls: primary failure + secondary success (estimated cost)', fbLogs.length === 2 && fbLogs.some((l) => l.provider === 'openrouter' && !l.success) && fbLogs.some((l) => l.provider === 'openai' && l.success && l.costSource === 'estimated' && l.costUsd > 0), fbLogs.map((l) => [l.provider, l.success, l.costSource]));
  check('fallback noted for the editor', fbArt?.ai?.verificationNotes?.some((n) => n.includes('fallback provider')));
  check('health story flagged sensitive and sent to verification', fbArt?.ai?.sensitivity?.includes('health') && fbArt.ai.requiresEditorVerification === true, fbArt?.ai?.sensitivity);
  await call('PUT', `${NA}/settings`, { body: { fallbackProvider: '' } });

  /* ---------- review, verification and publishing through the existing pipeline ---------- */
  const pubNoVerify = await call('POST', `/api/articles/${art._id}/publish`, { body: { approveAiContent: true } });
  check('publish blocked until an editor verifies facts', pubNoVerify.status === 400 && JSON.stringify(pubNoVerify.json).includes('verify its facts'), pubNoVerify.json);
  // Editors fix the generated text (the [पुष्टि करें] marker also blocks publishing, as before).
  const fullArt = await call('GET', `/api/articles/admin/${art._id}`);
  const edit = await call('PUT', `/api/articles/${art._id}`, {
    body: {
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'राज्य सरकार की ओर से जारी विज्ञप्ति के अनुसार, मुख्यमंत्री ने भोपाल में 250 करोड़ रुपये की जल परियोजना का शिलान्यास किया। संपादक ने विज्ञप्ति से तथ्य मिलाए।' }] }] },
      expectedUpdatedAt: fullArt.json?.data?.updatedAt,
    },
  });
  check('editor can edit all generated fields', edit.status === 200, edit.json);
  const conflictMark = await call('POST', `${NA}/articles/${art._id}/verify`, { body: { status: 'conflicting', note: 'दो स्रोतों में राशि अलग है, जाँच जारी' } });
  check('editor can record "conflicting information"', conflictMark.status === 200 && conflictMark.json.data.verificationStatus === 'conflicting' && !conflictMark.json.data.editorVerifiedAt, conflictMark.json);
  const pubConflict = await call('POST', `/api/articles/${art._id}/publish`, { body: { approveAiContent: true } });
  check('conflicting status blocks publishing', pubConflict.status === 400, pubConflict.json);
  const nvq = await call('GET', `${NA}/items?queue=needs_verification&verification=conflicting`);
  check('verification queue filter shows the conflicting story', nvq.json?.data?.some((i) => String(i._id) === String(waterLeader._id)), nvq.json?.data?.length);
  const badStatus = await call('POST', `${NA}/articles/${art._id}/verify`, { body: { status: 'auto_verified', note: 'trying an invalid status' } });
  check('unknown verification status rejected (400)', badStatus.status === 400);
  const shortNote = await call('POST', `${NA}/articles/${art._id}/verify`, { body: { note: 'ok' } });
  check('verification needs a real note (400)', shortNote.status === 400, shortNote.json);
  const verify = await call('POST', `${NA}/articles/${art._id}/verify`, { body: { note: 'राशि और स्थान PIB विज्ञप्ति से मिलाए' } });
  check('editor marks facts verified', verify.status === 200 && verify.json.data.editorVerifiedAt && verify.json.data.verificationStatus === 'verified', verify.json);
  // Image rights: credit alone is not enough for an automated story; the rights basis must be recorded.
  const fa = await call('GET', `/api/articles/admin/${art._id}`);
  const imgNoLicence = await call('PUT', `/api/articles/${art._id}`, { body: { featuredImage: { url: 'https://images.example.org/own/bhopal-waterworks.jpg', alt: 'भोपाल जलकार्य', credit: 'KHAREELAAL / स्टाफ', caption: 'फाइल फोटो' }, expectedUpdatedAt: fa.json?.data?.updatedAt } });
  const pubNoLicence = await call('POST', `/api/articles/${art._id}/publish`, { body: { approveAiContent: true } });
  check('featured image without rights basis blocks publishing', imgNoLicence.status === 200 && pubNoLicence.status === 400 && JSON.stringify(pubNoLicence.json).includes('image rights'), [imgNoLicence.status, pubNoLicence.json]);
  const fb2 = await call('GET', `/api/articles/admin/${art._id}`);
  const imgLicence = await call('PUT', `/api/articles/${art._id}`, { body: { featuredImage: { url: 'https://images.example.org/own/bhopal-waterworks.jpg', alt: 'भोपाल जलकार्य', credit: 'KHAREELAAL / स्टाफ', caption: 'फाइल फोटो', license: 'own', licenseNote: 'Staff photographer, 2026' }, expectedUpdatedAt: fb2.json?.data?.updatedAt } });
  check('image licence metadata saved on the article', imgLicence.status === 200, imgLicence.json);
  const pubNoAiOk = await call('POST', `/api/articles/${art._id}/publish`, { body: {} });
  check('existing AI-approval confirmation still required', pubNoAiOk.status === 409 && pubNoAiOk.json.error.code === 'AI_APPROVAL_REQUIRED', pubNoAiOk.json);
  const pub = await call('POST', `/api/articles/${art._id}/publish`, { body: { approveAiContent: true } });
  check('publish via the existing pipeline', pub.status === 200 && pub.json.data.status === 'published', pub.json);
  const pubView = await call('GET', `/api/articles/slug/${art.slug}`, { auth: false });
  const pa = pubView.json?.data?.article;
  check('public article shows source attribution links', pubView.status === 200 && pa.sourceReferences.some((s) => s.url === `${STUB}/news/water-project`), pa?.sourceReferences);
  check('unreviewed English draft is not public', !pa?.en?.title, pa?.en);
  /* ---------- public website integration (backend SEO feeds used by the Next.js site) ---------- */
  const sm = await call('GET', '/api/seo/sitemap', { auth: false });
  const smEntry = sm.json?.data?.articles?.find((a) => a.slug === art.slug);
  check('sitemap lists the published automated article (Hindi only until English is reviewed)', sm.status === 200 && smEntry && smEntry.hasEnglish === false, smEntry);
  check('sitemap excludes unpublished automated drafts', !sm.json?.data?.articles?.some((a) => fbArt && a.slug === fbArt.slug), fbArt?.slug);
  const nsm = await call('GET', '/api/seo/news-sitemap', { auth: false });
  check('Google News sitemap lists it', JSON.stringify(nsm.json?.data || {}).includes(art.slug));
  const rssFeed = await call('GET', '/api/seo/feed', { auth: false });
  check('RSS feed lists it and not the draft', JSON.stringify(rssFeed.json?.data || {}).includes(art.slug) && !(fbArt && JSON.stringify(rssFeed.json?.data || {}).includes(fbArt.slug)));
  const draftPublic = fbArt ? await call('GET', `/api/articles/slug/${fbArt.slug}`, { auth: false }) : { status: 404 };
  check('draft automated article is not publicly reachable (404)', draftPublic.status === 404, draftPublic.status);

  /* ---------- dashboard stats ---------- */
  const ov2 = await call('GET', `${NA}/overview`);
  const st = ov2.json?.data?.stats;
  check('dashboard stats are real counts', st && st.published === 1 && st.draftsTotal === 2 && st.pendingApproval === 1 && st.verified === 1 && st.sourcesTotal >= 5 && st.fetchedToday >= 7 && st.draftsToday >= 2, st);

  const approved = await call('GET', `${NA}/items?queue=approved`);
  check('queue: approved lists the published story', approved.json?.data?.some((i) => String(i._id) === String(waterLeader._id)));

  /* ---------- story grouping: 3 outlets within 3 h → breaking candidate ---------- */
  const thirdId = (await call('POST', `${NA}/sources`, { body: { name: 'Stub Third Paper', type: 'rss', feedUrl: `${STUB}/feeds/third.xml`, rightsMode: 'metadata_only' } })).json?.data?._id;
  const f4 = await call('POST', `${NA}/sources/${thirdId}/fetch`);
  const leaderAfter = await db.collection('newsitems').findOne({ _id: waterLeader._id });
  const thirdItem = await db.collection('newsitems').findOne({ url: `${STUB}/third/water` });
  check('third outlet grouped into the same story (no new story)', f4.json?.data?.itemsDuplicate === 1 && String(thirdItem?.cluster) === String(waterLeader._id), f4.json);
  check('story carried by 3 sources within 3 h → flagged as breaking candidate', leaderAfter.topics.includes('breaking'), leaderAfter.topics);

  /* ---------- reject / restore ---------- */
  const api2 = await call('POST', `${NA}/items/${apiItem._id}/ignore`, { body: { reason: 'not relevant' } });
  check('reject a collected story', api2.status === 200 && api2.json.data.status === 'ignored', api2.json);
  const rq = await call('GET', `${NA}/items?queue=rejected`);
  check('queue: rejected lists it', rq.json?.data?.some((i) => String(i._id) === String(apiItem._id)));
  const restore = await call('POST', `${NA}/items/${waterDup._id}/restore`);
  check('"not a duplicate" restores the story as its own cluster', restore.status === 200 && restore.json.data.status === 'new' && String(restore.json.data.cluster) === String(waterDup._id), restore.json);
  const ignoreDrafted = await call('POST', `${NA}/items/${waterLeader._id}/ignore`, { body: {} });
  check('a story with a draft cannot be silently rejected here (409)', ignoreDrafted.status === 409, ignoreDrafted.json);

  /* ---------- usage report ---------- */
  const usage = await call('GET', `${NA}/usage?days=7`);
  check('usage report: requests, failures and cost', usage.status === 200 && usage.json.data.totals.requests >= 3 && usage.json.data.totals.failures >= 1 && usage.json.data.totals.costUsd > 0, usage.json?.data?.totals);

  /* ---------- source failure alert ---------- */
  await call('PUT', `${NA}/settings`, { body: { sourceFailureAlertThreshold: 1 } });
  await call('POST', `${NA}/sources/${brId}/fetch`);
  const srcAlert = await waitFor(async () => db.collection('notifications').findOne({ type: 'automation_alert', title: /News source failing: Broken/ }));
  check('failing source → one alert (de-duplicated per day)', Boolean(srcAlert), srcAlert);
  await call('POST', `${NA}/sources/${brId}/fetch`);
  await new Promise((r) => setTimeout(r, 300));
  const admins = await db.collection('notifications').distinct('user', { title: /News source failing: Broken/ });
  check('…not repeated on the next failure', (await db.collection('notifications').countDocuments({ title: /News source failing: Broken/ })) === admins.length);

  /* ---------- pause / resume ---------- */
  const pause = await call('PUT', `${NA}/settings`, { body: { paused: true, autoFetchEnabled: true } });
  check('automation paused (who/when recorded)', pause.status === 200 && pause.json.data.settings.paused === true && pause.json.data.settings.pausedAt, pause.json?.data?.settings);
  await db.collection('newssources').updateOne({ _id: new ObjectId(officialId) }, { $set: { nextFetchAt: new Date(0) } });
  const fetchedBeforePause = (await db.collection('newssources').findOne({ _id: new ObjectId(officialId) })).lastFetchAt;
  await call('POST', `${NA}/cron/tick`, { auth: false, headers: { 'X-Cron-Secret': CRON_SECRET } });
  const pausedRun = await waitFor(async () => db.collection('automationrunlogs').findOne({ trigger: 'cron', status: 'skipped' }), 15_000, 200);
  const afterPause = await db.collection('newssources').findOne({ _id: new ObjectId(officialId) });
  check('paused: cron cycle does nothing and is logged as skipped', Boolean(pausedRun) && String(afterPause.lastFetchAt) === String(fetchedBeforePause), pausedRun);
  const resume = await call('PUT', `${NA}/settings`, { body: { paused: false, autoFetchEnabled: false } });
  check('automation resumed', resume.status === 200 && resume.json.data.settings.paused === false);
  await db.collection('newssources').updateOne({ _id: new ObjectId(officialId) }, { $set: { nextFetchAt: new Date(Date.now() + 3600_000) } });

  /* ---------- automation logs ---------- */
  const runLogs = await call('GET', `${NA}/logs?type=runs`);
  check('logs: worker runs listed (manual/cron)', runLogs.status === 200 && runLogs.json.data.some((r) => r.trigger === 'manual') && runLogs.json.meta?.pagination, runLogs.json?.data?.map((r) => r.trigger));
  const fetchLogs = await call('GET', `${NA}/logs?type=fetch&status=error`);
  check('logs: fetch errors with source names', fetchLogs.status === 200 && fetchLogs.json.data.length >= 3 && fetchLogs.json.data.every((l) => l.status === 'error' && l.source?.name), fetchLogs.json?.data?.length);
  const aiLogs = await call('GET', `${NA}/logs?type=ai`);
  check('logs: AI calls with provider, tokens and cost; no secrets', aiLogs.status === 200 && aiLogs.json.data.some((l) => l.success && l.costUsd > 0) && aiLogs.json.data.some((l) => !l.success) && !/stub-key|stub-openai-key/.test(JSON.stringify(aiLogs.json)), aiLogs.json?.data?.length);
  const editorLogs = await call('GET', `${NA}/logs?type=ai`, { auth: false });
  check('logs require authentication', editorLogs.status === 401);

  /* ---------- external cron trigger ---------- */
  const cronNo = await call('POST', `${NA}/cron/tick`, { auth: false });
  const cronBad = await call('POST', `${NA}/cron/tick`, { auth: false, headers: { 'X-Cron-Secret': 'wrong' } });
  check('cron: missing/wrong secret refused (401)', cronNo.status === 401 && cronBad.status === 401, [cronNo.status, cronBad.status]);
  const cronAt = Date.now();
  const cronOk = await call('POST', `${NA}/cron/tick`, { auth: false, headers: { 'X-Cron-Secret': CRON_SECRET } });
  check('cron: valid secret starts a cycle (202)', cronOk.status === 202, cronOk.json);
  // Wait for THIS cron cycle (an earlier cron cycle may have left lastRunTrigger = cron already).
  const cronRun = await waitFor(async () => {
    const lock = await db.collection('automationlocks').findOne({ key: 'news-worker' });
    return lock?.lastRunTrigger === 'cron' && new Date(lock.lastRunAt).getTime() >= cronAt && new Date(lock.lockedUntil).getTime() <= Date.now() ? lock : null;
  }, 90_000, 150);
  const cronLock = await db.collection('automationlocks').findOne({ key: 'news-worker' });
  console.log('    cron cycle took', cronRun ? new Date(cronRun.lastRunAt).getTime() - cronAt : 'n/a', 'ms; lock now', JSON.stringify({ trig: cronLock?.lastRunTrigger, at: cronLock?.lastRunAt, until: cronLock?.lockedUntil, err: cronLock?.lastRunError, sum: cronLock?.lastRunSummary }).slice(0, 600));
  check('cron cycle completed and released the lock', cronRun && new Date(cronRun.lockedUntil).getTime() <= Date.now(), cronRun);

  /* ---------- job locking: a held lease blocks other cycles ---------- */
  await db.collection('automationlocks').updateOne({ key: 'news-worker' }, { $set: { lockedBy: 'other-instance:1', lockedUntil: new Date(Date.now() + 60_000), lastRunTrigger: 'held' } });
  await call('POST', `${NA}/run`);
  await new Promise((r) => setTimeout(r, 2500));
  const held = await db.collection('automationlocks').findOne({ key: 'news-worker' });
  check('another instance’s lease is respected (no overlapping cycle)', held.lockedBy === 'other-instance:1' && held.lastRunTrigger === 'held', held);
  await db.collection('automationlocks').updateOne({ key: 'news-worker' }, { $set: { lockedBy: '', lockedUntil: new Date(0) } });

  /* ---------- scheduled worker (timer, 5 s tick in this test) ---------- */
  await db.collection('newssources').updateOne({ _id: new ObjectId(officialId) }, { $set: { nextFetchAt: new Date(0), etag: '' } });
  const lastFetchBefore = (await db.collection('newssources').findOne({ _id: new ObjectId(officialId) })).lastFetchAt;
  await call('PUT', `${NA}/settings`, { body: { autoFetchEnabled: true, fetchIntervalMinutes: 10 } });
  const scheduled = await waitFor(async () => {
    const s = await db.collection('newssources').findOne({ _id: new ObjectId(officialId) });
    const lock = await db.collection('automationlocks').findOne({ key: 'news-worker' });
    return s.lastFetchAt > lastFetchBefore && lock.lastRunTrigger === 'schedule' ? { s, lock } : null;
  }, 40_000, 1000);
  check('timer-driven cycle fetched a due source', Boolean(scheduled), scheduled);
  check('next fetch scheduled by the admin interval (~10 min)', scheduled && Math.abs(new Date(scheduled.s.nextFetchAt).getTime() - Date.now() - 600_000) < 60_000, scheduled?.s?.nextFetchAt);
  check('scheduled fetch created no duplicate stories', (await db.collection('newsitems').countDocuments({ source: new ObjectId(officialId) })) === 3);
  await call('PUT', `${NA}/settings`, { body: { autoFetchEnabled: false, aiGenerationEnabled: false } });

  /* ---------- existing data untouched ---------- */
  const after = await db.collection('articles').find({ _id: { $in: articlesBefore.map((a) => a._id) } }, { projection: { updatedAt: 1, status: 1, title: 1 } }).toArray();
  const unchanged = articlesBefore.every((a) => {
    const b = after.find((x) => String(x._id) === String(a._id));
    return b && String(b.updatedAt) === String(a.updatedAt) && b.status === a.status && b.title === a.title;
  });
  check(`existing articles unchanged (${articlesBefore.length} checked)`, unchanged && after.length === articlesBefore.length);
  check('exactly one automation article per drafted story (2 stories → 2 articles)', (await db.collection('articles').countDocuments({ 'ai.newsItem': { $exists: true } })) === 2);
  const idx = await db.collection('newsitems').indexes();
  check('unique indexes: normalized URL and one item per article', idx.some((i) => i.name === 'unique_normalized_url' && i.unique) && idx.some((i) => i.name === 'one_item_per_article' && i.unique));

  /* ---------- source delete rules ---------- */
  const delUsed = await call('DELETE', `${NA}/sources/${officialId}`);
  check('source with stories cannot be deleted (disable instead)', delUsed.status === 409, delUsed.json);
  const delEmpty = await call('DELETE', `${NA}/sources/${brId}`);
  check('empty source can be deleted', delEmpty.status === 200, delEmpty.json);

  await mongo.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
