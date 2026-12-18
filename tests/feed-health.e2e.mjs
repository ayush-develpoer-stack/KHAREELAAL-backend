/**
 * Feed health: genuine source tests and fetch diagnostics for every failure type (403 CDN block, 404,
 * 429, 5xx, timeout, empty, HTML, invalid XML, redirects, rights). Uses its own admin user so the
 * per-user source-test rate limit (30 per 10 min) is exercised as in production, not relaxed.
 * Run through `npm run test:isolated` only (in-memory MongoDB, stub feeds).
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
const NA = '/api/news-automation';

async function main() {
  console.log(`Feed health suite against ${API}`);
  const mongo = new MongoClient(MONGO_URI);
  await mongo.connect();
  const db = mongo.db();
  const u = Date.now().toString(36);
  const pw = 'FeedHealth1pass!';
  const sa = client();
  check('super admin logs in', (await sa.login(SUPER.email, SUPER.password)).status === 200);
  const mkUser = async (role, tag) => {
    const r = await sa.call('POST', '/api/users', { body: { name: `${tag} ${u}`, email: `${tag}.${u}@test.local`, password: pw, role } });
    return { email: `${tag}.${u}@test.local`, ok: r.status === 201 };
  };
  const adminU = await mkUser('admin', 'fhadmin');
  const repU = await mkUser('reporter', 'fhrep');
  check('test users created (admin, reporter)', adminU.ok && repU.ok);
  const admin = client();
  const rep = client();
  await admin.login(adminU.email, pw);
  await rep.login(repU.email, pw);

  const repTest = await rep.call('POST', `${NA}/sources/test`, { body: { type: 'rss', feedUrl: `${STUB}/feeds/atom.xml` } });
  check('reporter cannot run source tests (403)', repTest.status === 403, repTest.status);
  const anonClient = client();
  const anonTest = await anonClient.call('POST', `${NA}/sources/test`, { body: { type: 'rss', feedUrl: `${STUB}/feeds/atom.xml` } });
  check('anonymous source test refused (401)', anonTest.status === 401, anonTest.status);
  const ssrf = await admin.call('POST', `${NA}/sources/test`, { body: { type: 'rss', feedUrl: 'ftp://example.com/feed' } });
  check('invalid URL scheme refused (400), nothing fetched', ssrf.status === 400, ssrf.status);

  const mk = async (name, feedUrl, extra = {}) => (await admin.call('POST', `${NA}/sources`, { body: { name: `${name} ${u}`, type: 'rss', feedUrl, rightsMode: 'metadata_only', enabled: false, ...extra } })).json?.data?._id;
  const officialId = await mk('FH official', `${STUB}/feeds/atom.xml?fh=${u}`, { rightsMode: 'official_public', trustLevel: 'official' });
  check('official test source created', Boolean(officialId));

  /* ---------- feed health: genuine test results per failure type (nothing stored) ---------- */
  const itemsBeforeTests = await db.collection('newsitems').countDocuments();
  const ft = async (path, extra = {}) => (await admin.call('POST', `${NA}/sources/test`, { body: { type: 'rss', feedUrl: `${STUB}${path}`, ...extra } })).json?.data;
  const tRss = await ft('/feeds/official.xml', { rightsMode: 'official_public' });
  check('feed test: valid RSS → ok, format rss, items, rights allow AI', tRss?.ok === true && tRss.code === 'OK' && tRss.format === 'rss' && tRss.validFeed && tRss.itemsFound === 3 && tRss.httpStatus === 200 && tRss.rights.generationAllowed === true, tRss);
  const tAtom = await ft('/feeds/atom.xml');
  check('feed test: valid Atom → ok, 2 items; headline-only rights reported (no AI)', tAtom?.ok === true && tAtom.format === 'atom' && tAtom.itemsFound === 2 && tAtom.rights.mode === 'metadata_only' && tAtom.rights.generationAllowed === false, tAtom);
  const tRdf = await ft('/feeds/rdf.xml');
  check('feed test: valid RSS 1.0 (RDF) XML → ok', tRdf?.ok === true && tRdf.format === 'rdf' && tRdf.itemsFound === 1, tRdf);
  const tGov = await ft('/feeds/govstyle.xml', { rightsMode: 'permission_pending' });
  check('feed test: BOM + lowercase pubdate "… IST" parsed (government feed style)', tGov?.ok === true && tGov.itemsFound === 1 && tGov.sample[0].publishedAt === '2026-12-16T16:27:00.000Z' && tGov.rights.generationAllowed === false, tGov);
  const tEmpty = await ft('/feeds/empty-valid.xml');
  check('feed test: valid but empty feed → ok with EMPTY_FEED, not a failure', tEmpty?.ok === true && tEmpty.code === 'EMPTY_FEED' && tEmpty.empty === true && tEmpty.itemsFound === 0, tEmpty);
  const tNoBody = await ft('/feeds/empty-body');
  check('feed test: HTTP 200 with empty body → NOT ok (EMPTY_RESPONSE)', tNoBody?.ok === false && tNoBody.code === 'EMPTY_RESPONSE' && tNoBody.httpStatus === 200 && tNoBody.validFeed === false, tNoBody);
  const tHtml = await ft('/feeds/broken');
  check('feed test: HTTP 200 HTML page → NOT ok (NOT_A_FEED)', tHtml?.ok === false && tHtml.code === 'NOT_A_FEED' && tHtml.httpStatus === 200 && tHtml.contentType === 'text/html', tHtml);
  const tBad = await ft('/feeds/invalid.xml');
  check('feed test: invalid XML → NOT ok (PARSE_ERROR)', tBad?.ok === false && tBad.code === 'PARSE_ERROR', tBad);
  const t403 = await ft('/feeds/cdn-denied');
  check('feed test: 403 from a CDN firewall → ACCESS_DENIED, names the CDN, says it is not bypassed', t403?.ok === false && t403.code === 'ACCESS_DENIED' && t403.httpStatus === 403 && /Akamai/.test(t403.message) && /does not bypass/.test(t403.message), t403);
  const t404 = await ft('/feeds/gone');
  check('feed test: 404 → NOT_FOUND', t404?.ok === false && t404.code === 'NOT_FOUND' && t404.httpStatus === 404, t404);
  const t429 = await ft('/feeds/ratelimited');
  check('feed test: 429 → RATE_LIMITED with Retry-After', t429?.ok === false && t429.code === 'RATE_LIMITED' && /120 s/.test(t429.message), t429);
  const t500 = await ft('/feeds/server-error');
  check('feed test: 500 → SERVER_ERROR (temporary)', t500?.ok === false && t500.code === 'SERVER_ERROR' && t500.httpStatus === 500, t500);
  const tSlow = await ft('/feeds/slow');
  check('feed test: timeout → TIMEOUT', tSlow?.ok === false && tSlow.code === 'TIMEOUT', tSlow);
  const tRedirect = await ft('/feeds/redirect');
  check('feed test: redirect followed safely → ok', tRedirect?.ok === true && tRedirect.format === 'atom' && tRedirect.itemsFound === 2, tRedirect);
  const tLoop = await ft('/feeds/redirect-loop');
  check('feed test: redirect loop refused (BAD_REDIRECT)', tLoop?.ok === false && tLoop.code === 'BAD_REDIRECT', tLoop);
  const tLic = await ft('/feeds/official.xml', { rightsMode: 'licensed' });
  check('feed test: licensed without a licence reference → NOT ok (rights invalid) even with HTTP 200', tLic?.ok === false && tLic.code === 'RIGHTS_INVALID' && tLic.httpStatus === 200 && tLic.validFeed === true, tLic);
  check('feed tests stored no stories', (await db.collection('newsitems').countDocuments()) === itemsBeforeTests);

  /* ---------- permanent vs temporary failures in scheduled fetching ---------- */
  const deniedId = await mk('CDN denied', `${STUB}/feeds/cdn-denied?fh=${u}`);
  const dn = await admin.call('POST', `${NA}/sources/${deniedId}/fetch`);
  const dnDoc = await db.collection('newssources').findOne({ _id: new ObjectId(deniedId) });
  check('403: recorded as ACCESS_DENIED, permanent → next try in ~24 h (not every cycle)', dn.json?.data?.errorCode === 'ACCESS_DENIED' && dnDoc.lastErrorCode === 'ACCESS_DENIED' && dnDoc.lastHttpStatus === 403 && dnDoc.nextFetchAt.getTime() >= Date.now() + 23 * 3600_000, { out: dn.json?.data, next: dnDoc?.nextFetchAt });
  const seId = await mk('Server error', `${STUB}/feeds/server-error?fh=${u}`);
  await admin.call('POST', `${NA}/sources/${seId}/fetch`);
  const seDoc = await db.collection('newssources').findOne({ _id: new ObjectId(seId) });
  check('500: temporary → exponential backoff (well under 24 h)', seDoc.lastErrorCode === 'SERVER_ERROR' && seDoc.nextFetchAt.getTime() < Date.now() + 6 * 3600_000, seDoc?.nextFetchAt);
  // Reproduce a record written before diagnostics were classified (what production's PIB source showed).
  await db.collection('newssources').updateOne({ _id: new ObjectId(deniedId) }, { $set: { lastError: 'The source answered HTTP 403', lastErrorCode: '' } });
  const savedTest = await admin.call('POST', `${NA}/sources/${deniedId}/test`);
  const afterTest = await db.collection('newssources').findOne({ _id: new ObjectId(deniedId) });
  const testLog = await db.collection('sourcefetchlogs').findOne({ source: new ObjectId(deniedId), trigger: 'test' });
  check('saved-source test: result kept on the source + history, schedule unchanged', savedTest.status === 200 && savedTest.json.data.ok === false && afterTest.lastTest?.code === 'ACCESS_DENIED' && afterTest.lastTest.httpStatus === 403 && String(afterTest.nextFetchAt) === String(dnDoc.nextFetchAt) && testLog?.errorCode === 'ACCESS_DENIED', { status: savedTest.status, body: savedTest.json, lastTest: afterTest?.lastTest ?? null, testLog });
  check('saved-source test: a stale un-classified failure reason is replaced, failure count unchanged', afterTest.lastErrorCode === 'ACCESS_DENIED' && /^Access denied \(HTTP 403\)/.test(afterTest.lastError) && afterTest.lastHttpStatus === 403 && afterTest.consecutiveFailures === dnDoc.consecutiveFailures, { lastError: afterTest?.lastError, code: afterTest?.lastErrorCode, fails: [dnDoc?.consecutiveFailures, afterTest?.consecutiveFailures] });
  const neverFailedId = await mk('Never fetched, denied', `${STUB}/feeds/cdn-denied?fh=${u}&nf=1`);
  await admin.call('POST', `${NA}/sources/${neverFailedId}/test`);
  const nfDoc = await db.collection('newssources').findOne({ _id: new ObjectId(neverFailedId) });
  check('saved-source test on a source with no fetch failures does not invent one', nfDoc.lastTest?.code === 'ACCESS_DENIED' && !nfDoc.lastError && !nfDoc.lastErrorCode && (nfDoc.consecutiveFailures || 0) === 0, { lastError: nfDoc?.lastError, fails: nfDoc?.consecutiveFailures });
  const okSaved = await admin.call('POST', `${NA}/sources/${officialId}/test`);
  check('saved-source test on a working official feed → ok, rights allow AI', okSaved.json?.data?.ok === true && okSaved.json.data.rights.mode === 'official_public', okSaved.json?.data);

  await mongo.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
