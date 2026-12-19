/**
 * Hands-off scheduling: /health keep-alive, the cron endpoint (secret, idempotent, overlap skip) and
 * pacing of automatic drafting (calls per cycle, minimum gap, held draft → next story, daily limit).
 * Run through `npm run test:isolated` only (in-memory MongoDB, stub feeds / AI). The in-process worker
 * ticks every 5 s in the test server, like the Render timer does in production.
 */
import { MongoClient, ObjectId } from 'mongodb';

const API = (process.env.E2E_API_URL || '').replace(/\/$/, '');
const STUB = (process.env.E2E_STUB_URL || '').replace(/\/$/, '');
const ORIGIN = process.env.E2E_ORIGIN || 'http://localhost:3001';
const SUPER = { email: process.env.E2E_EMAIL, password: process.env.E2E_PASSWORD };
const MONGO_URI = process.env.E2E_MONGO_URI;
const CRON_SECRET = process.env.E2E_CRON_SECRET;
if (!API || !STUB || !MONGO_URI || !CRON_SECRET) {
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
  async function call(method, url, { body, headers = {} } = {}) {
    const h = { Origin: ORIGIN, 'X-Client-Lang': 'en', ...headers };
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
    return { status: res.status, json, headers: res.headers };
  }
  return { call, login: (email, password) => call('POST', '/api/auth/login', { body: { email, password } }) };
}
const NA = '/api/news-automation';
const istDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const cron = () => fetch(`${API}${NA}/cron/tick`, { method: 'POST', headers: { 'X-Cron-Secret': CRON_SECRET } }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

async function main() {
  console.log(`Pacing + hands-off scheduling suite against ${API}`);
  const mongo = new MongoClient(MONGO_URI);
  await mongo.connect();
  const db = mongo.db();
  const counterKey = `gen:${istDay()}`;
  const used = async () => (await db.collection('automationcounters').findOne({ key: counterKey }))?.count || 0;
  const lockSummary = async () => (await db.collection('automationlocks').findOne({ key: 'news-worker' }))?.lastRunSummary || {};

  /* ---------- 1. keep-alive health ---------- */
  console.log('\nKeep-alive /health');
  const h1 = await fetch(`${API}/health`);
  const h1j = await h1.json().catch(() => null);
  check('GET /health → 200 without any secret or session', h1.status === 200 && h1j?.status === 'ok', h1j);
  check('/health is never cached', /no-store/.test(h1.headers.get('cache-control') || ''), h1.headers.get('cache-control'));
  const h2 = await fetch(`${API}/health`, { method: 'HEAD' });
  check('HEAD /health → 200 (uptime monitors)', h2.status === 200, h2.status);
  check('/health exposes no configuration', h1j && Object.keys(h1j).sort().join() === 'status,time', h1j);

  /* ---------- 2. admin + settings ---------- */
  const sa = client();
  check('super admin logs in', (await sa.login(SUPER.email, SUPER.password)).status === 200);
  const bad = await sa.call('PUT', `${NA}/settings`, { body: { maxAiCallsPerCycle: 11 } });
  check('settings: more than 10 AI calls per cycle refused (400)', bad.status === 400, bad.json);
  const bad2 = await sa.call('PUT', `${NA}/settings`, { body: { minMinutesBetweenPublishes: -1 } });
  check('settings: negative minimum gap refused (400)', bad2.status === 400, bad2.json);
  // Leftover stories from earlier suites must not be drafted here.
  await db.collection('newsitems').updateMany({ status: { $in: ['new', 'queued'] } }, { $set: { status: 'ignored' } });
  const set = await sa.call('PUT', `${NA}/settings`, {
    body: {
      paused: false,
      autoFetchEnabled: false,
      aiGenerationEnabled: true,
      autoGenerateDrafts: false,
      autoGenerateTopics: [],
      aiProvider: 'openrouter',
      aiModel: 'stub/model',
      fallbackProvider: '',
      maxGenerationsPerDay: 500,
      dailyBudgetUsd: 50,
      monthlyBudgetUsd: 500,
      modelPricing: [{ provider: 'openrouter', model: 'stub/model', inputPerMillion: 1, outputPerMillion: 1 }],
      autoPublishEnabled: true,
      autoPublishManualApproval: false,
      maxAiCallsPerCycle: 1,
      minMinutesBetweenPublishes: 30,
      spreadAiCallsAcrossDay: false,
    },
  });
  const st = set.json?.data?.settings;
  check('settings: pacing saved (1 call per cycle, 30 min gap, spread off)', set.status === 200 && st?.maxAiCallsPerCycle === 1 && st?.minMinutesBetweenPublishes === 30 && st?.spreadAiCallsAcrossDay === false, set.json);

  /* ---------- 3. cron endpoint ---------- */
  console.log('\nCron endpoint');
  const noSecret = await fetch(`${API}${NA}/cron/tick`, { method: 'POST' });
  check('cron: no secret → 401', noSecret.status === 401, noSecret.status);
  const getTick = await fetch(`${API}${NA}/cron/tick`, { headers: { 'X-Cron-Secret': CRON_SECRET } });
  check('cron: GET is not a trigger', getTick.status !== 202 && getTick.status >= 400, getTick.status);
  const t1 = await cron();
  const hh = t1.json?.data?.health;
  check('cron: valid secret → 202 at once, with a status snapshot', t1.status === 202 && typeof t1.json?.data?.alreadyRunning === 'boolean' && hh && typeof hh.aiCallsToday === 'number' && typeof hh.queueSize === 'number' && typeof hh.publishStale === 'boolean' && 'lastCycleAt' in hh, t1.json);
  check('cron: the reply carries no secret', !JSON.stringify(t1.json).includes(CRON_SECRET));
  const lastCron = await waitFor(async () => (await db.collection('automationlocks').findOne({ key: 'news-worker' }))?.lastCronAt, 5000);
  check('cron: the call is recorded (last cron time for the dashboard)', Boolean(lastCron) && Date.now() - new Date(lastCron).getTime() < 60_000, lastCron);

  /* ---------- 4. stories ---------- */
  const cats = (await sa.call('GET', '/api/categories/admin/all')).json?.data || [];
  const bhopal = cats.find((c) => c.name === 'भोपाल');
  const src = await sa.call('POST', `${NA}/sources`, {
    body: { name: `Pacing stub ${Date.now()}`, type: 'rss', feedUrl: `${STUB}/feeds/pacing.xml?run=1`, rightsMode: 'official_public', trustLevel: 'official', priority: 5, defaultCategory: bhopal?._id, enabled: false, attributionName: 'District Office (stub)' },
  });
  const srcId = src.json?.data?._id;
  const f1 = await sa.call('POST', `${NA}/sources/${srcId}/fetch`);
  check('3 fresh official stories collected', f1.json?.data?.itemsNew === 3, f1.json?.data);
  const pace1 = () => db.collection('newsitems').find({ source: new ObjectId(srcId) }).toArray();

  /* ---------- 5. minimum gap after an auto-published article ---------- */
  console.log('\nMinimum gap between automatic publishes');
  // Articles auto-published by earlier suites are moved 2 h back, so the marker below is the newest.
  const longAgo = new Date(Date.now() - 2 * 3600_000);
  await db.collection('articles').updateMany({ 'ai.autoPublish.decision': 'published' }, { $set: { publishedAt: longAgo, 'ai.autoPublish.publishedAt': longAgo } });
  const fakeId = new ObjectId();
  const twoMinAgo = new Date(Date.now() - 2 * 60_000);
  await db.collection('articles').insertOne({ _id: fakeId, title: 'Pacing marker (test only)', slug: `pacing-marker-${Date.now()}`, status: 'draft', createdAt: twoMinAgo, updatedAt: twoMinAgo });
  // Status published + auto-publish record, written directly (a stand-in for "an article was auto-published 2 minutes ago").
  await db.collection('articles').updateOne({ _id: fakeId }, { $set: { status: 'published', publishedAt: twoMinAgo, 'ai.autoPublish': { decision: 'published', publishedAt: twoMinAgo, reasons: [] } } });
  const before = await used();
  await sa.call('PUT', `${NA}/settings`, { body: { autoGenerateDrafts: true } });
  await sleep(12_000); // at least two worker ticks
  const ov = (await sa.call('GET', `${NA}/overview`)).json?.data?.health;
  check('gap: no AI call within 30 min of the last automatic publish', (await used()) === before, { before, now: await used() });
  check('gap: stories stay waiting (not drafted, not lost)', (await pace1()).every((i) => i.status === 'new'), (await pace1()).map((i) => i.status));
  check('gap: dashboard shows why and when the next draft may start', ov?.pacing?.reason === 'min_gap' && ov.pacing.slotsNow === 0 && new Date(ov.pacing.nextDraftAt).getTime() > Date.now() + 20 * 60_000, ov?.pacing);
  check('dashboard: last published article and time', ov?.lastAutoPublishedTitle === 'Pacing marker (test only)' && Boolean(ov.lastAutoPublishAt), ov);
  check('dashboard: cycle is fresh (no 60-minute warning)', ov?.cycleStale === false && Boolean(ov.lastCycleAt), ov);

  /* ---------- 6. held draft → the next cycle tries the next story ---------- */
  console.log('\nHeld draft → next story');
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
  await db.collection('articles').updateMany({ 'ai.autoPublish.decision': 'published' }, { $set: { publishedAt: twoHoursAgo, 'ai.autoPublish.publishedAt': twoHoursAgo } });
  const t0 = Date.now();
  const all3 = await waitFor(async () => {
    const items = await pace1();
    return items.every((i) => ['generated', 'needs_research'].includes(i.status)) ? items : null;
  }, 60_000, 500);
  const tookMs = Date.now() - t0;
  check('held drafts do not block: all 3 stories drafted one after another within a minute', Boolean(all3), (await pace1()).map((i) => [i.status, i.lastError]));
  check('…in well under the 30-minute publish gap', tookMs < 60_000, tookMs);
  const arts = await db.collection('articles').find({ 'ai.newsItem': { $in: (all3 || []).map((i) => i._id) } }).toArray();
  check('…and every one of them was held by a hard-block (nothing published)', arts.length === 3 && arts.every((a) => a.status !== 'published' && ['held', 'quality_rejected'].includes(a.ai?.autoPublish?.decision)), arts.map((a) => [a.status, a.ai?.autoPublish?.decision]));
  const runs = await db.collection('automationrunlogs').find({ startedAt: { $gte: new Date(t0 - 15_000) }, aiCalls: { $gt: 0 } }).toArray();
  check('calls per cycle: each cycle made at most 1 AI call (3 cycles for 3 stories)', runs.length >= 3 && runs.every((r) => r.aiCalls <= 1), runs.map((r) => [r.trigger, r.aiCalls, r.drafts, r.pacing]));
  check('run log records the pacing decision', runs.every((r) => r.pacing === 'ok'), runs.map((r) => r.pacing));
  check('AI counter grew by exactly 3', (await used()) - before === 3, { before, after: await used() });

  /* ---------- 7. daily limit reached → stories stay queued ---------- */
  console.log('\nDaily limit');
  await db.collection('newsitems').updateMany({ status: { $in: ['new', 'queued'] } }, { $set: { status: 'ignored' } });
  const saved = await used();
  await db.collection('automationcounters').updateOne({ key: counterKey }, { $set: { count: 500 } }, { upsert: true });
  await sa.call('PUT', `${NA}/sources/${srcId}`, { body: { feedUrl: `${STUB}/feeds/pacing.xml?run=2` } });
  const f2 = await sa.call('POST', `${NA}/sources/${srcId}/fetch`);
  check('3 more stories collected', f2.json?.data?.itemsNew === 3, f2.json?.data);
  const run2 = await db.collection('newsitems').find({ source: new ObjectId(srcId), url: /\/pace\/2\// }).toArray();
  // One of them already waits in the queue (as after a limit hit).
  await db.collection('newsitems').updateOne({ _id: run2[0]._id }, { $set: { status: 'queued', queueRank: 1 } });
  await sleep(12_000);
  const after2 = await db.collection('newsitems').find({ _id: { $in: run2.map((i) => i._id) } }).toArray();
  check('limit reached: no AI call is made', (await used()) === 500, await used());
  check('limit reached: the queued story stays queued, the others stay new', after2.find((i) => String(i._id) === String(run2[0]._id))?.status === 'queued' && after2.filter((i) => i.status === 'new').length === 2, after2.map((i) => i.status));
  const s7 = await lockSummary();
  const ov7 = (await sa.call('GET', `${NA}/overview`)).json?.data?.health;
  check('limit reached: pacing says daily_limit and the dashboard shows 500/500', s7.pacing?.reason === 'daily_limit' && ov7?.aiCallsToday === 500 && ov7.limitReached === true && ov7.publishStale === false, { s7: s7.pacing, ov7 });
  await db.collection('automationcounters').updateOne({ key: counterKey }, { $set: { count: saved } });
  await sa.call('PUT', `${NA}/settings`, { body: { autoGenerateDrafts: false } });
  await db.collection('newsitems').updateMany({ _id: { $in: run2.map((i) => i._id) } }, { $set: { status: 'ignored' } });

  /* ---------- 8. overlap: a cron call during a running cycle is a no-op ---------- */
  console.log('\nOverlap protection');
  const slow = await sa.call('POST', `${NA}/sources`, { body: { name: `Pacing slow ${Date.now()}`, type: 'rss', feedUrl: `${STUB}/feeds/slow`, rightsMode: 'official_public', trustLevel: 'official', priority: 9, enabled: true } });
  await sa.call('PUT', `${NA}/settings`, { body: { autoFetchEnabled: true } });
  const since = new Date();
  const a = await cron();
  await sleep(300);
  const b = await cron();
  check('overlap: both calls answered at once (202)', a.status === 202 && b.status === 202, [a.status, b.status]);
  check('overlap: the call during a running cycle reports alreadyRunning and starts nothing', b.json?.data?.alreadyRunning === true && b.json.data.started === false, b.json?.data);
  await sa.call('PUT', `${NA}/settings`, { body: { autoFetchEnabled: false } });
  await sa.call('PUT', `${NA}/sources/${slow.json?.data?._id}`, { body: { enabled: false } });
  await sleep(6000);
  const logs = await db.collection('automationrunlogs').find({ startedAt: { $gte: new Date(since.getTime() - 10_000) } }).sort({ startedAt: 1 }).toArray();
  const overlaps = logs.filter((l, i) => i > 0 && logs[i - 1].startedAt.getTime() + logs[i - 1].durationMs > l.startedAt.getTime() + 50);
  check('overlap: cycles never ran at the same time (lock)', logs.length > 0 && overlaps.length === 0, logs.map((l) => [l.trigger, l.startedAt, l.durationMs]));

  await db.collection('articles').deleteOne({ _id: fakeId });
  await mongo.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
