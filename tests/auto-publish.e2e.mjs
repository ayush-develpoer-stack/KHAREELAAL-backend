/**
 * Automatic AI news publishing + employee approval workflow + social compatibility.
 * Run through `npm run test:isolated` only (in-memory MongoDB, stub feeds / AI / social APIs).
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
    console.log(`  ✘ ${name}`, info !== undefined ? JSON.stringify(info).slice(0, 700) : '');
  }
}
async function waitFor(fn, ms = 30_000, step = 300) {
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
const doc = (...paragraphs) => ({ type: 'doc', content: paragraphs.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })) });
const BODY = 'भोपाल नगर निगम ने शहर के पार्कों में नई रोशनी व्यवस्था लगाने का काम शुरू किया है। यह काम अगले महीने तक पूरा होने की उम्मीद है।';
const NA = '/api/news-automation';

async function main() {
  console.log(`Auto-publish + approval workflow suite against ${API}`);
  const mongo = new MongoClient(MONGO_URI);
  await mongo.connect();
  const db = mongo.db();
  const u = Date.now().toString(36);
  const pw = 'AutoPub1pass!';

  const sa = client();
  check('super admin logs in', (await sa.login(SUPER.email, SUPER.password)).status === 200);
  const mkUser = async (role, tag) => {
    const r = await sa.call('POST', '/api/users', { body: { name: `${tag} ${u}`, email: `${tag}.${u}@test.local`, password: pw, role } });
    return { email: `${tag}.${u}@test.local`, id: r.json?.data?._id, ok: r.status === 201 };
  };
  const adminU = await mkUser('admin', 'apadmin');
  const editorU = await mkUser('editor', 'apeditor');
  const repU = await mkUser('reporter', 'aprep');
  check('test users created (admin, editor, reporter)', adminU.ok && editorU.ok && repU.ok);
  const admin = client();
  const editor = client();
  const rep = client();
  await admin.login(adminU.email, pw);
  await editor.login(editorU.email, pw);
  await rep.login(repU.email, pw);

  /* ================= 1. Defaults and settings safety ================= */
  console.log('\nDefaults and settings safety');
  const s0 = (await admin.call('GET', `${NA}/settings`)).json?.data?.settings;
  check(
    'defaults: auto-publish ON (kill switch), manual approval OFF, 40/day, English hidden, sensitive review locked',
    s0 && s0.autoPublishEnabled === true && s0.autoPublishManualApproval === false && s0.maxAutoPublishPerDay === 40 && s0.manualApprovalRequired === true && s0.autoPublishEnglish === false,
    s0,
  );
  const lock = await admin.call('PUT', `${NA}/settings`, { body: { manualApprovalRequired: false } });
  check('sensitive news review cannot be switched off (400)', lock.status === 400, lock.json);
  const edTry = await editor.call('PUT', `${NA}/settings`, { body: { autoPublishEnabled: true } });
  check('editor cannot enable auto-publishing (403)', edTry.status === 403, edTry.status);
  const repTry = await rep.call('PUT', `${NA}/settings`, { body: { autoPublishEnabled: true } });
  check('reporter cannot enable auto-publishing (403)', repTry.status === 403, repTry.status);

  const cats = (await sa.call('GET', '/api/categories/admin/all')).json?.data || [];
  const bhopal = cats.find((c) => c.name === 'भोपाल');
  check('test category (Bhopal) exists', Boolean(bhopal));
  const base = await admin.call('PUT', `${NA}/settings`, {
    body: {
      paused: false,
      autoFetchEnabled: false,
      autoGenerateDrafts: false,
      aiGenerationEnabled: true,
      aiProvider: 'openrouter',
      aiModel: 'stub/model',
      fallbackProvider: '',
      maxGenerationsPerDay: 500,
      dailyBudgetUsd: 50,
      monthlyBudgetUsd: 500,
      modelPricing: [{ provider: 'openrouter', model: 'stub/model', inputPerMillion: 1, outputPerMillion: 1 }],
    },
  });
  check('admin configures AI drafting', base.status === 200, base.json);

  /* ================= 2. Authorised fetching and duplicates ================= */
  console.log('\nAuthorised sources and duplicate detection');
  const src = await admin.call('POST', `${NA}/sources`, {
    body: { name: `Stub Official ${u}`, type: 'rss', feedUrl: `${STUB}/feeds/autopub.xml`, rightsMode: 'official_public', trustLevel: 'official', priority: 8, defaultCategory: bhopal?._id, enabled: false, attributionName: 'District Office (stub)' },
  });
  check('official (authorised) source created', src.status === 201, src.json);
  const srcId = src.json?.data?._id;
  const f1 = await admin.call('POST', `${NA}/sources/${srcId}/fetch`);
  check('fetch: 9 stories collected', f1.json?.data?.itemsNew === 9, f1.json?.data);
  const items = await db.collection('newsitems').find({ source: new ObjectId(srcId) }).toArray();
  const byKey = (k) => items.find((i) => i.description.includes(k));
  check('attribution saved: source name, URL, title, date; no full text', items.every((i) => i.sourceName === 'District Office (stub)' && i.url && i.title && i.sourcePublishedAt && !JSON.stringify(i).includes('PUBLISHER FULL TEXT')));
  const f2 = await admin.call('POST', `${NA}/sources/${srcId}/fetch`);
  check('re-fetch: no duplicate stories stored', f2.json?.data?.itemsNew === 0 && (await db.collection('newsitems').countDocuments({ source: new ObjectId(srcId) })) === 9, f2.json?.data);
  check('crime story flagged sensitive at collection', byKey('AUTOPUB_SENS_crime')?.sensitivity?.includes('crime'), byKey('AUTOPUB_SENS_crime')?.sensitivity);

  async function generate(key) {
    const item = byKey(key);
    const r = await admin.call('POST', `${NA}/items/${item._id}/generate`, { body: {} });
    if (r.status !== 202 && r.status !== 200) return { error: r };
    const art = await waitFor(async () => {
      const a = await db.collection('articles').findOne({ 'ai.newsItem': item._id });
      return a?.ai?.autoPublish?.decision ? a : null;
    }, 40_000);
    return { item, art };
  }
  const failedChecks = (a) => (a?.ai?.autoPublish?.checks || []).filter((c) => !c.passed).map((c) => c.key);

  /* ================= 3. Auto-publishing disabled = dry run ================= */
  console.log('\nAuto-publishing switched off (kill switch)');
  await admin.call('PUT', `${NA}/settings`, { body: { autoPublishEnabled: false } });
  const book = await generate('AUTOPUB_OK_book');
  check('AI draft generated: Hindi + English, slug, SEO, focus keyword, tags, sources', book.art && book.art.title && book.art.en?.title && book.art.slug && book.art.seoTitle && book.art.metaDescription && book.art.focusKeyword && book.art.tags?.length && book.art.sourceReferences?.length, book.error?.json || book.art?.ai?.autoPublish);
  check('kill switch OFF: ordinary story passes every check but stays a draft (decision "off")', book.art?.status === 'draft' && book.art.ai.autoPublish.decision === 'off' && failedChecks(book.art).length === 0 && book.art.ai.autoPublish.reasons.some((r) => /kill switch/i.test(r)), { status: book.art?.status, ap: book.art?.ai?.autoPublish });
  check('fact check never says "verified" on its own', book.art?.ai?.verificationStatus === 'partially_verified', book.art?.ai?.verificationStatus);

  /* ================= 4. Evidence requirement and manual approval mode ================= */
  console.log('\nEvidence requirements and manual approval mode');
  await admin.call('PUT', `${NA}/settings`, { body: { autoPublishEnabled: true, autoPublishManualApproval: true } });
  const tree = await generate('AUTOPUB_OK_tree');
  const treeLink = (tree.art?.ai?.autoPublish?.checks || []).find((c) => c.key === 'source_link');
  check('one rights-cleared source link is enough (no two-source rule) → eligible', tree.art?.status === 'draft' && tree.art.ai.autoPublish.decision === 'ready' && treeLink?.passed === true && failedChecks(tree.art).length === 0, tree.art?.ai?.autoPublish);
  const sports = await generate('AUTOPUB_OK_sports');
  check('manual approval mode ON → eligible article marked "ready", not published', sports.art?.status === 'draft' && sports.art.ai.autoPublish.decision === 'ready', sports.art?.ai?.autoPublish);

  /* ================= 5. Automatic publishing ================= */
  console.log('\nAutomatic publishing of ordinary news');
  const socialSet = await sa.call('PATCH', '/api/social/settings', { body: { enabled: true, manualApproval: true, autoPublish: false } });
  const fb = await db.collection('socialaccounts').findOne({ platform: 'facebook' });
  if (fb?.connected && !fb.enabled) await sa.call('POST', '/api/social/accounts/facebook/enabled', { body: { enabled: true } });
  const socialActive = socialSet.status === 200 && Boolean(fb?.connected);
  await admin.call('PUT', `${NA}/settings`, { body: { autoPublishManualApproval: false, maxAutoPublishPerDay: 5 } });
  const lib = await generate('AUTOPUB_OK_library');
  const libArt = lib.art;
  check('eligible ordinary story published automatically', libArt?.status === 'published' && libArt.publishedAt && libArt.ai.autoPublish.decision === 'published' && libArt.ai.autoPublish.checks.every((c) => c.passed), libArt?.ai?.autoPublish);
  check('the auto-published article has an image with credit and licence', libArt?.featuredImage?.url && libArt.featuredImage.credit && libArt.featuredImage.license, libArt?.featuredImage);
  check('English version stays hidden (unreviewed) unless enabled', libArt?.en?.status === 'ai_draft', libArt?.en?.status);
  const hist = await db.collection('articlehistories').find({ article: libArt?._id }).toArray();
  check('audit trail: AI generation, checks and publication recorded', ['ai_generated', 'auto_publish_checked', 'auto_published'].every((a) => hist.some((h) => h.action === a)) && hist.find((h) => h.action === 'auto_published')?.actorName === 'AI News Automation', hist.map((h) => h.action));
  check('no human recorded as approver of the auto-published article', !libArt?.workflow?.adminApprovedBy && !libArt?.ai?.approvedBy && !libArt?.ai?.editorVerifiedAt);
  const pub = await client().call('GET', `/api/articles/slug/${libArt?.slug}`);
  check('live on the public website with source references and AI flag', pub.status === 200 && pub.json?.data?.article?.sourceReferences?.length > 0 && pub.json.data.article.aiGenerated === true && !pub.json.data.article.ai, pub.json?.data?.article && Object.keys(pub.json.data.article));
  const notif = await admin.call('GET', '/api/notifications');
  check('admins notified of the automatic publication', notif.json?.data?.items?.some((n) => n.type === 'article.auto_published'), notif.json?.data?.items?.map((n) => n.type));

  /* ================= 6. Sensitive, unsupported, copied and duplicate stories ================= */
  console.log('\nSafeguards');
  const crime = await generate('AUTOPUB_SENS_crime');
  check('crime news from the police (no allegation, claims matched) is not a hard-block → published', crime.art?.status === 'published' && crime.art.ai.autoPublish.decision === 'published' && failedChecks(crime.art).length === 0, crime.art?.ai?.autoPublish);
  const art = await generate('AUTOPUB_UNSUP_art');
  check('claim not found in the sources → held (hard-block d) with a reason', art.art?.status === 'draft' && art.art.ai.autoPublish.decision === 'held' && failedChecks(art.art).includes('hb_fact_check') && art.art.ai.autoPublish.reasons.length > 0, art.art?.ai?.autoPublish);
  const clean = await generate('AUTOPUB_COPY_clean');
  check('wording copied from a source → held (hard-block f: originality)', clean.art?.status === 'draft' && clean.art.ai.autoPublish.decision === 'held' && failedChecks(clean.art).includes('hb_originality'), clean.art?.ai?.autoPublish);
  const dupLib = await generate('AUTOPUB_DUP_library');
  check('same story as a published article → not published (duplicate)', dupLib.art?.status === 'draft' && dupLib.art.ai.autoPublish.decision === 'quality_rejected' && failedChecks(dupLib.art).includes('no_duplicate'), dupLib.art?.ai?.autoPublish);

  /* ================= 7. Daily cap and pause ================= */
  console.log('\nDaily cap and pause');
  await admin.call('PUT', `${NA}/settings`, { body: { maxAutoPublishPerDay: 1 } });
  const museum = await generate('AUTOPUB_OK_museum');
  check('daily auto-publishing limit reached → waits for an editor', museum.art?.status === 'draft' && museum.art.ai.autoPublish.decision === 'ready' && museum.art.ai.autoPublish.reasons.some((r) => /daily auto-publish(ing)? limit/i.test(r)), museum.art?.ai?.autoPublish);
  await admin.call('PUT', `${NA}/settings`, { body: { maxAutoPublishPerDay: 5, paused: true } });
  const before = book.art.ai.autoPublish.checkedAt;
  const regen = await admin.call('POST', `${NA}/items/${book.item._id}/regenerate`, { body: {} });
  const book2 = await waitFor(async () => {
    const a = await db.collection('articles').findOne({ _id: book.art._id });
    return a?.ai?.autoPublish?.checkedAt && String(a.ai.autoPublish.checkedAt) !== String(before) ? a : null;
  }, 40_000);
  check('"Pause all automation" stops automatic publishing', regen.status < 300 && book2?.status === 'draft' && book2.ai.autoPublish.decision === 'off' && book2.ai.autoPublish.reasons.some((r) => /paused/i.test(r)), { regen: regen.status, ap: book2?.ai?.autoPublish });
  await admin.call('PUT', `${NA}/settings`, { body: { paused: false } });

  /* ================= 7a. Re-check of held drafts under the current rules ================= */
  console.log('\nRe-check (dry run, kill switch, apply, unpublish)');
  const RC = `${NA}/auto-publish/recheck`;
  const dry = await admin.call('POST', RC, { body: { articleIds: [String(book.art._id)] } });
  const bookAfterDry = await db.collection('articles').findOne({ _id: book.art._id });
  check('re-check dry run: would publish, but writes nothing', dry.json?.data?.dryRun === true && dry.json.data.results?.[0]?.decision === 'published' && bookAfterDry.status === 'draft', dry.json?.data);
  await admin.call('PUT', `${NA}/settings`, { body: { autoPublishEnabled: false } });
  const dryOff = await admin.call('POST', RC, { body: { articleIds: [String(book.art._id)] } });
  check('kill switch OFF → re-check reports "off"', dryOff.json?.data?.results?.[0]?.decision === 'off', dryOff.json?.data);
  await admin.call('PUT', `${NA}/settings`, { body: { autoPublishEnabled: true } });
  const edApply = await editor.call('POST', RC, { body: { apply: true, articleIds: [String(museum.art._id)] } });
  check('editor cannot publish through the re-check (403)', edApply.status === 403, edApply.status);
  const apply = await admin.call('POST', RC, { body: { apply: true, articleIds: [String(museum.art._id)] } });
  const museumPub = await db.collection('articles').findOne({ _id: museum.art._id });
  const museumHist = await db.collection('articlehistories').find({ article: museum.art._id, action: 'auto_published' }).toArray();
  check('re-check apply publishes an eligible draft with "published after re-check" in its history', apply.json?.data?.byDecision?.published === 1 && museumPub.status === 'published' && museumHist.some((h) => /re-check/i.test(h.note || h.meta?.note || '')), { apply: apply.json?.data?.byDecision, hist: museumHist });
  const unpub = await admin.call('POST', `/api/articles/${museum.art._id}/unpublish`);
  const museumUn = await db.collection('articles').findOne({ _id: museum.art._id });
  check('1-click unpublish takes the auto-published article off the site', unpub.status === 200 && museumUn.status !== 'published', { status: unpub.status, now: museumUn.status });

  /* ================= 7a-2. Lone [VERIFY] placeholder for a side detail ================= */
  console.log('\nLone [VERIFY] placeholder (side detail) vs several placeholders');
  const withMarker = (art, markers) => {
    const content = JSON.parse(JSON.stringify(art.content));
    const para = content.content.find((n) => n.type === 'paragraph' && n.content?.[0]?.text);
    para.content[0].text = `${para.content[0].text} ${markers.map((m) => `[पुष्टि करें: ${m}]`).join(' और ')}`;
    return content;
  };
  const treeNow = await db.collection('articles').findOne({ _id: tree.art._id });
  await db.collection('articles').updateOne({ _id: tree.art._id }, { $set: { content: withMarker(treeNow, ['उद्घाटन की तारीख']), updatedAt: new Date() } });
  const sportsNow = await db.collection('articles').findOne({ _id: sports.art._id });
  await db.collection('articles').updateOne({ _id: sports.art._id }, { $set: { content: withMarker(sportsNow, ['खिलाड़ियों के नाम', 'स्कोर']), updatedAt: new Date() } });
  const lone = await admin.call('POST', RC, { body: { apply: true, articleIds: [String(tree.art._id), String(sports.art._id)] } });
  const treePub = await db.collection('articles').findOne({ _id: tree.art._id }, { projection: { status: 1, content: 1, contentText: 1, ai: 1 } });
  const treeHist = await db.collection('articlehistories').find({ article: tree.art._id, action: 'auto_publish_checked' }).toArray();
  check('one placeholder in the body → removed and published', treePub.status === 'published' && !/पुष्टि करें/.test(JSON.stringify(treePub.content)) && !/पुष्टि करें/.test(treePub.contentText || ''), { status: treePub.status, ap: treePub.ai?.autoPublish?.reasons, res: lone.json?.data });
  check('history records the removed placeholder', treeHist.some((h) => /placeholder/i.test(h.note || '')), treeHist.map((h) => h.note));
  const sportsAfter = await db.collection('articles').findOne({ _id: sports.art._id });
  check('two placeholders → still held (hard-block d), text unchanged', sportsAfter.status === 'draft' && sportsAfter.ai.autoPublish.decision === 'held' && failedChecks(sportsAfter).includes('hb_fact_check') && /पुष्टि करें/.test(JSON.stringify(sportsAfter.content)), sportsAfter.ai?.autoPublish);
  await admin.call('POST', `/api/articles/${tree.art._id}/unpublish`);

  /* ================= 7a-3. (g) health advice is rewritten, not held ================= */
  console.log('\nRewrite instead of hold: (g) health advice sentence');
  const sportsClean = JSON.parse(JSON.stringify(sportsNow.content));
  const p0 = sportsClean.content.find((n) => n.type === 'paragraph' && n.content?.[0]?.text);
  p0.content[0].text = `${p0.content[0].text} खिलाड़ियों को रोज़ 500 मिलीग्राम पैरासिटामोल लेने की सलाह दी गई।`;
  await db.collection('articles').updateOne({ _id: sports.art._id }, { $set: { content: sportsClean, updatedAt: new Date() } });
  await admin.call('POST', RC, { body: { apply: true, articleIds: [String(sports.art._id)] } });
  const sportsPub = await db.collection('articles').findOne({ _id: sports.art._id }, { projection: { status: 1, content: 1, contentText: 1, ai: 1, featuredImage: 1 } });
  const sportsHist = await db.collection('articlehistories').find({ article: sports.art._id, action: 'auto_publish_checked' }).toArray();
  check('(g) dosage sentence removed, rest published', sportsPub.status === 'published' && !/पैरासिटामोल/.test(JSON.stringify(sportsPub.content)) && !/पैरासिटामोल/.test(sportsPub.contentText || ''), { status: sportsPub.status, reasons: sportsPub.ai?.autoPublish?.reasons });
  check('rewrite recorded (decision record + history)', (sportsPub.ai?.autoPublish?.rewrites || []).some((r) => r.kind === 'risky_g' && /पैरासिटामोल/.test(r.text)) && sportsHist.some((h) => /health-advice sentence/i.test(h.note || '')), { rw: sportsPub.ai?.autoPublish?.rewrites, notes: sportsHist.map((h) => h.note) });
  check('published with an image', Boolean(sportsPub.featuredImage?.url), sportsPub.featuredImage);
  await admin.call('POST', `/api/articles/${sports.art._id}/unpublish`);

  /* ================= 7b. Routine public notices: AI-only "politics" label ================= */
  console.log('\nRoutine public notices (approved official catalog source)');
  // Manual approval ON here: an eligible notice becomes "ready" (never published by this test).
  await admin.call('PUT', `${NA}/settings`, { body: { autoPublishManualApproval: true } });
  const mkSource = async (name, path) => (await admin.call('POST', `${NA}/sources`, { body: { name: `${name} ${u}`, type: 'rss', feedUrl: `${STUB}${path}`, rightsMode: 'official_public', trustLevel: 'official', priority: 6, defaultCategory: bhopal?._id, enabled: false, attributionName: name } })).json?.data?._id;
  const myGovId = await mkSource('MyGov (stub)', '/feeds/mygov-notices.xml');
  const plainId = await mkSource('District notices (stub)', '/feeds/plain-notices.xml');
  await db.collection('newssources').updateMany({ catalogKey: 'mygov-en' }, { $unset: { catalogKey: '' } });
  await db.collection('newssources').updateOne({ _id: new ObjectId(myGovId) }, { $set: { catalogKey: 'mygov-en' } });
  await admin.call('POST', `${NA}/sources/${myGovId}/fetch`);
  await admin.call('POST', `${NA}/sources/${plainId}/fetch`);
  const noticeItems = await db.collection('newsitems').find({ source: { $in: [new ObjectId(myGovId), new ObjectId(plainId)] } }).toArray();
  check('notice feeds collected (3 MyGov + 1 other official source)', noticeItems.length === 4, noticeItems.length);
  check('keyword screen does not flag the notices as politics at collection', noticeItems.every((i) => !(i.sensitivity || []).includes('politics')), noticeItems.map((i) => i.sensitivity));
  const genNotice = async (key) => {
    const item = noticeItems.find((i) => i.description.includes(key));
    const r = await admin.call('POST', `${NA}/items/${item?._id}/generate`, { body: {} });
    if (r.status >= 300) return { error: r.json };
    const a = await waitFor(async () => {
      const x = await db.collection('articles').findOne({ 'ai.newsItem': item._id });
      return x?.ai?.autoPublish?.decision ? x : null;
    }, 40_000);
    return { item, art: a };
  };
  const poster = await genNotice('AUTOPUB_NOTICE_poster');
  const quiz = await genNotice('AUTOPUB_NOTICE_quiz');
  const mkb = await genNotice('AUTOPUB_NOTICE_mkb');
  const essay = await genNotice('AUTOPUB_NOTICE_essay');
  const notices = { poster, quiz, mkb, essay };
  check('AI-only "politics"/"health" labels are not hard-blocks: all 4 notices eligible ("ready" in manual-approval mode)', Object.values(notices).every((n) => n.art?.ai?.autoPublish?.decision === 'ready' && failedChecks(n.art).length === 0), Object.fromEntries(Object.entries(notices).map(([k, n]) => [k, { decision: n.art?.ai?.autoPublish?.decision, failed: failedChecks(n.art), error: n.error }])));
  check('the AI labels themselves are kept on the record (audit)', (poster.art?.ai?.sensitivity || []).includes('politics') && (quiz.art?.ai?.sensitivity || []).includes('health'), [poster.art?.ai?.sensitivity, quiz.art?.ai?.sensitivity]);
  check('fact check: exempt contest "partially_verified" (claims matched); quiz with health stays "needs_review"', poster.art?.ai?.verificationStatus === 'partially_verified' && quiz.art?.ai?.verificationStatus === 'needs_review', [poster.art?.ai?.verificationStatus, quiz.art?.ai?.verificationStatus]);
  check('no routine notice was published by the automation in manual-approval mode', Object.values(notices).every((n) => n.art?.status === 'draft'));
  await admin.call('PUT', `${NA}/settings`, { body: { autoPublishManualApproval: false } });

  /* ================= 8. Logs, stats and audit ================= */
  console.log('\nLogs and audit');
  const t0 = new Date();
  const queuedAgain = await db.collection('newsitems').updateOne({ _id: art.item._id }, { $set: { status: 'queued', attempts: 0 }, $unset: { nextAttemptAt: '' } });
  await db.collection('articles').updateOne({ _id: art.art._id }, { $unset: { 'ai.autoPublish': '' } });
  void queuedAgain;
  await admin.call('POST', `${NA}/run`);
  const runLog = await waitFor(() => db.collection('automationrunlogs').findOne({ createdAt: { $gte: t0 }, heldForReview: { $gte: 1 } }), 40_000);
  check('worker run log counts auto-publishing decisions', Boolean(runLog), await db.collection('automationrunlogs').find({ createdAt: { $gte: t0 } }).toArray());
  const ov = await admin.call('GET', `${NA}/overview`);
  const st = ov.json?.data?.stats;
  check('dashboard: auto-published, ready, held and quality-rejected counts', st && st.autoPublishedToday >= 1 && st.readyToPublish >= 2 && st.heldForReview >= 2 && st.qualityRejected >= 1 && ov.json.data.settings.autoPublishedToday >= 1, st);
  const filtered = await admin.call('GET', `${NA}/items?autoPublish=published`);
  check('story list filter by auto-publishing decision', filtered.json?.data?.some((i) => String(i._id) === String(lib.item._id)) && filtered.json.data.every((i) => i.art?.ai?.autoPublish?.decision === 'published'), filtered.json?.data?.length);
  const audit = await db.collection('auditlogs').find({ action: 'news_automation.settings', 'meta.autoPublish': { $exists: true } }).toArray();
  check('settings changes to auto-publishing are audit-logged with their values', audit.length >= 3 && audit.some((a) => a.meta.autoPublish.autoPublishEnabled === true), audit.length);

  /* ================= 9. Social compatibility ================= */
  console.log('\nSocial media compatibility');
  // (tree was published in 7a-2 and unpublished again, like museum.)
  const draftIds = [book, art, clean, dupLib].map((x) => x.art?._id).filter(Boolean);
  check('no social post for any article that is not published', (await db.collection('socialposts').countDocuments({ article: { $in: draftIds } })) === 0);
  if (socialActive) {
    const libPosts = await waitFor(async () => {
      const p = await db.collection('socialposts').find({ article: libArt._id }).toArray();
      return p.length ? p : null;
    }, 15_000);
    check('auto-published article enters the social queue; manual approval respected (Instagram skipped: no image)', libPosts?.length >= 1 && libPosts.some((p) => p.status === 'pending_approval') && libPosts.every((p) => ['pending_approval', 'skipped'].includes(p.status) && !p.url), libPosts?.map((p) => [p.platform, p.status]));
    const again = await sa.call('POST', `/api/social/articles/${libArt._id}/posts`);
    const after = await db.collection('socialposts').countDocuments({ article: libArt._id });
    check('creating social posts twice does not duplicate them', after === libPosts?.length, { again: again.json, after });
  } else {
    check('social module has a connected account for the compatibility check (from the social suite)', false, { socialSet: socialSet.status, fb });
  }
  const draftShare = await sa.call('POST', `/api/social/articles/${sports.art._id}/posts`);
  check('a draft cannot be sent to social media (409)', draftShare.status === 409, draftShare.json);

  /* ================= 10. Employee submission approval ================= */
  console.log('\nEmployee submission approval');
  const mkArticle = async (title) => (await rep.call('POST', '/api/articles', { body: { title, category: bhopal._id, content: doc(BODY), sourceReferences: [{ title: 'नगर निगम प्रेस नोट', url: 'https://example.org/press-note' }] } })).json?.data;
  const a1 = await mkArticle(`कर्मचारी की खबर ${u}: पार्कों में नई रोशनी`);
  check('employee saves a draft', a1?.status === 'draft', a1);
  const sneaky = await rep.call('PUT', `/api/articles/${a1._id}`, { body: { status: 'published', publishedAt: new Date().toISOString() } });
  const a1db = await db.collection('articles').findOne({ _id: new ObjectId(a1._id) });
  check('employee cannot set the status through the edit API', a1db.status === 'draft' && !a1db.publishedAt, { status: sneaky.status, db: a1db.status });
  for (const [path, body] of [['publish', {}], ['approve', {}], ['schedule', { scheduledAt: new Date(Date.now() + 3600_000).toISOString() }], ['editor-approve', {}]]) {
    const r = await rep.call('POST', `/api/articles/${a1._id}/${path}`, { body });
    check(`employee cannot ${path} (403), even their own article`, r.status === 403, r.status);
  }
  const sub = await rep.call('POST', `/api/articles/${a1._id}/submit`, { body: { note: 'कृपया जाँचें' } });
  check('submission gets the pending-review status ("submitted")', sub.json?.data?.status === 'submitted' && sub.json?.data?.workflow?.submittedAt, sub.json);
  const pendingList = await admin.call('GET', '/api/articles/admin/list?queue=review&limit=100');
  const row = pendingList.json?.data?.find((r) => r._id === a1._id);
  check('appears in the admin approval queue with employee, date, category and sources', row && row.createdBy?.name && row.workflow?.submittedAt && row.category && row.sourceReferences?.length === 1, row);
  const locked = await rep.call('PUT', `/api/articles/${a1._id}`, { body: { subtitle: 'बदलाव' } });
  check('employee cannot edit while it is pending review (409)', locked.status === 409, locked.json);
  const corr = await admin.call('POST', `/api/articles/${a1._id}/request-changes`, { body: { reason: 'स्रोत का लिंक अपडेट करें' } });
  check('admin requests corrections', corr.json?.data?.status === 'changes_requested', corr.json);
  const mine = await rep.call('GET', `/api/articles/admin/${a1._id}`);
  check('employee sees the status and admin feedback', mine.json?.data?.status === 'changes_requested' && mine.json?.data?.workflow?.feedback === 'स्रोत का लिंक अपडेट करें', mine.json?.data?.workflow);
  await rep.call('PUT', `/api/articles/${a1._id}`, { body: { subtitle: 'नगर निगम के अनुसार' } });
  await rep.call('POST', `/api/articles/${a1._id}/submit`, { body: {} });
  const adminEdit = await admin.call('PUT', `/api/articles/${a1._id}`, { body: { subtitle: 'नगर निगम के अनुसार (संपादित)' } });
  check('admin can edit the submission', adminEdit.status === 200, adminEdit.json);
  const pubA1 = await admin.call('POST', `/api/articles/${a1._id}/publish`, { body: {} });
  check('admin approves and publishes', pubA1.json?.data?.status === 'published', pubA1.json);
  const a1pub = await db.collection('articles').findOne({ _id: new ObjectId(a1._id) });
  check('no image → a KHAREELAAL news card is attached at publication (never published without an image)', a1pub.featuredImage?.url && /news card/i.test(a1pub.featuredImage.credit || '') && a1pub.featuredImage.license === 'own' && a1pub.featuredImage.alt, a1pub.featuredImage);
  const h1 = await db.collection('articlehistories').find({ article: new ObjectId(a1._id) }).toArray();
  const actor = (action) => String(h1.find((h) => h.action === action)?.actor || '');
  check('history records who submitted, requested changes, edited, approved and published', actor('submitted') === repU.id && actor('changes_requested') === adminU.id && actor('admin_approved') === adminU.id && actor('published') === adminU.id && h1.some((h) => h.action === 'edited' && String(h.actor) === adminU.id), h1.map((h) => [h.action, h.actorName]));

  const a2 = await mkArticle(`कर्मचारी की दूसरी खबर ${u}: सड़क किनारे पौधे`);
  await rep.call('POST', `/api/articles/${a2._id}/submit`, { body: {} });
  const rej = await admin.call('POST', `/api/articles/${a2._id}/reject`, { body: { reason: 'स्रोत अपर्याप्त' } });
  check('admin rejects with a reason', rej.json?.data?.status === 'rejected' && rej.json?.data?.workflow?.feedback === 'स्रोत अपर्याप्त', rej.json);
  const rejPub = await rep.call('POST', `/api/articles/${a2._id}/publish`, { body: {} });
  check('rejected submission cannot be published by the employee (403)', rejPub.status === 403, rejPub.status);

  const a3 = await mkArticle(`कर्मचारी की तीसरी खबर ${u}: पुस्तकालय का समय बदला`);
  await rep.call('POST', `/api/articles/${a3._id}/submit`, { body: {} });
  const edApprove = await editor.call('POST', `/api/articles/${a3._id}/editor-approve`, { body: {} });
  const edPublish = await editor.call('POST', `/api/articles/${a3._id}/publish`, { body: {} });
  check('editor can recommend but cannot publish (403)', edApprove.json?.data?.status === 'editor_approved' && edPublish.status === 403, { a: edApprove.status, p: edPublish.status });
  const sched = await admin.call('POST', `/api/articles/${a3._id}/schedule`, { body: { scheduledAt: new Date(Date.now() + 2 * 3600_000).toISOString() } });
  check('admin approves and schedules', sched.json?.data?.status === 'scheduled', sched.json);
  check('scheduled (unpublished) submission has no social posts', (await db.collection('socialposts').countDocuments({ article: new ObjectId(a3._id) })) === 0);
  if (socialActive) {
    const a1Posts = await waitFor(async () => (await db.collection('socialposts').countDocuments({ article: new ObjectId(a1._id) })) || null, 15_000);
    check('approved and published submission enters the social queue', a1Posts >= 1, a1Posts);
  }
  const a4 = await mkArticle(`कर्मचारी की चौथी खबर ${u}: रविवार को बाजार`);
  await rep.call('POST', `/api/articles/${a4._id}/submit`, { body: {} });
  check('pending submission (not approved) has no social posts', (await db.collection('socialposts').countDocuments({ article: new ObjectId(a4._id) })) === 0);

  await mongo.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
