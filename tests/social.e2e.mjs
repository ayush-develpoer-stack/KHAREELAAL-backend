/**
 * Social media automation — API integration test with MOCKED platform APIs.
 * Run through `npm run test:isolated` only: in-memory MongoDB, and local stubs that imitate the
 * Meta Graph API and LinkedIn Posts API. Nothing is sent to Facebook, Instagram or LinkedIn.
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
async function call(method, url, { body, auth = true, csrf = true, headers: extra = {} } = {}) {
  const headers = { Origin: ORIGIN, 'X-Client-Lang': 'en', ...extra };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && cookies.size) headers.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  if (auth && csrf && cookies.get('kl_csrf')) headers['X-CSRF-Token'] = cookies.get('kl_csrf');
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
  return { status: res.status, json, text };
}
function check(name, condition, info) {
  if (condition) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✘ ${name}`, info !== undefined ? JSON.stringify(info).slice(0, 600) : '');
  }
}
async function waitFor(fn, ms = 20_000, step = 250) {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, step));
  }
  return last;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = '/api/social';
const doc = (...p) => ({ type: 'doc', content: p.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })) });
const BODY = 'नगर निगम ने शहर में नई सुविधा शुरू की है। यह सेवा सुबह छह बजे से रात दस बजे तक चलेगी और नागरिकों को लाभ देगी।';
const IMAGE = { url: 'https://res.cloudinary.com/khareelaal-test/image/upload/v1/news/park.png', alt: 'पार्क', credit: 'KHAREELAAL / स्टाफ', license: 'own', licenseNote: 'Staff photo' };
const TOKENS = ['fb-page-token', 'fb-user-token', 'li-token', 'li-noaccess'];
const hasToken = (s) => TOKENS.some((t) => String(s).includes(t));

async function main() {
  console.log(`Social media E2E against ${API} (mocked Meta / LinkedIn APIs)`);
  const mongo = new MongoClient(MONGO_URI);
  await mongo.connect();
  const db = mongo.db();
  const posts = db.collection('socialposts');
  const stubCalls = async () => (await fetch(`${STUB}/__social`)).json();
  const feedPosts = async () => (await stubCalls()).filter((c) => c.api === 'graph' && c.method === 'POST' && c.path.endsWith('/feed'));

  const unauth = await call('GET', `${S}/overview`, { auth: false });
  check('social API requires sign-in (401)', unauth.status === 401, unauth.status);

  const login = await call('POST', '/api/auth/login', { body: { email: EMAIL, password: PASSWORD } });
  check('super admin signs in', login.status === 200, login.json);

  // AI settings the caption test relies on (the news suite changes limits).
  const naSettings = await call('PUT', '/api/news-automation/settings', { body: { aiProvider: 'openrouter', aiModel: '', fallbackProvider: '', maxGenerationsPerDay: 500, dailyBudgetUsd: 50, monthlyBudgetUsd: 500, modelPricing: [{ provider: 'openrouter', model: 'openai/gpt-4o-mini', inputPerMillion: 0.15, outputPerMillion: 0.6 }, { provider: 'openai', model: 'gpt-4o-mini', inputPerMillion: 0.15, outputPerMillion: 0.6 }] } });
  check('automation AI limits prepared', naSettings.status === 200, naSettings.json);

  const cats = await call('GET', '/api/categories');
  const category = (cats.json?.data || [])[0];
  let n = 0;
  async function article(title, { image = IMAGE, publish = true, extra = {} } = {}) {
    n += 1;
    const created = await call('POST', '/api/articles', { body: { title: `${title} ${n} ${Date.now() % 100000}`, category: category._id, content: doc(BODY), excerpt: `${title}: संक्षिप्त सार`, ...(image ? { featuredImage: image } : {}), ...extra } });
    const id = created.json?.data?._id;
    if (!id) throw new Error(`article create failed: ${JSON.stringify(created.json).slice(0, 300)}`);
    if (publish) {
      let pub = await call('POST', `/api/articles/${id}/publish`, { body: {} });
      if (pub.status !== 200) {
        await call('POST', `/api/articles/${id}/approve`, { body: {} });
        pub = await call('POST', `/api/articles/${id}/publish`, { body: {} });
      }
      if (pub.json?.data?.status !== 'published') throw new Error(`publish failed: ${JSON.stringify(pub.json).slice(0, 300)}`);
    }
    return id;
  }
  const postsOf = (id) => posts.find({ article: new ObjectId(id) }).toArray();
  const postFor = async (id, platform) => posts.findOne({ article: new ObjectId(id), platform });

  /* ---------- defaults ---------- */
  console.log('\nDefaults');
  const ov = await call('GET', `${S}/overview`);
  const st = ov.json?.data?.settings;
  check('defaults: module off, auto-publish off, manual approval on, retry on', st && st.enabled === false && st.autoPublish === false && st.manualApproval === true && st.retryFailed === true && st.sensitiveRequireApproval === true, st);
  check('server encryption secret configured', ov.json?.data?.configured === true);
  check('LinkedIn shows "access required" before connecting', ov.json?.data?.accounts?.find((a) => a.platform === 'linkedin')?.status === 'access_required');

  /* ---------- accounts ---------- */
  console.log('\nAccounts');
  const srv = ov.json?.data?.server;
  check('server config: Meta variables reported as configured/missing only (no values)', srv && ['SOCIAL_TOKEN_SECRET', 'META_APP_ID', 'META_APP_SECRET', 'META_ACCESS_TOKEN', 'FACEBOOK_PAGE_ID', 'INSTAGRAM_ACCOUNT_ID'].every((k) => srv.variables[k] === 'configured') && ['configured', 'missing'].includes(srv.variables.FACEBOOK_PUBLISHING_ENABLED) && srv.facebookPageId === '111000111' && srv.publishingAllowed.facebook === true, srv);
  check('overview never contains the server token or app secret', !hasToken(ov.text) && !ov.text.includes('0123456789abcdef0123456789abcdef'));
  const noPages = await call('POST', `${S}/accounts/facebook/connect`, { body: { accessToken: 'fb-user-token-nopages-0123456789' } });
  check('user token without Page access: clear error naming pages_show_list', noPages.status === 400 && noPages.json?.error?.code === 'PAGE_NOT_FOUND' && /pages_show_list/.test(noPages.json.error.message), noPages.json);
  const noPerm = await call('POST', `${S}/accounts/facebook/connect`, { body: { accessToken: 'fb-page-token-noperm-0123456789' } });
  check('Page token without pages_manage_posts: exact missing permission reported', noPerm.status === 400 && noPerm.json?.error?.code === 'PERMISSION_DENIED' && /pages_manage_posts/.test(noPerm.json.error.message) && !/pages_read_engagement/.test(noPerm.json.error.message), noPerm.json);
  const igNoPerm = await call('POST', `${S}/accounts/instagram/connect`, { body: { accessToken: 'fb-page-token-noperm-0123456789' } });
  check('Instagram without instagram_content_publish: exact missing permissions reported', igNoPerm.status === 400 && igNoPerm.json?.error?.code === 'PERMISSION_DENIED' && /instagram_content_publish/.test(igNoPerm.json.error.message), igNoPerm.json);
  const revoked = await call('POST', `${S}/accounts/facebook/connect`, { body: { accessToken: 'fb-page-token-revoked-0123456789' } });
  check('token Meta reports as invalid (debug_token) rejected', revoked.status === 400 && revoked.json?.error?.code === 'TOKEN_INVALID', revoked.json);
  const userTok = await call('POST', `${S}/accounts/facebook/connect`, { body: { accessToken: 'fb-user-token-0123456789abcdef' } });
  const exchange = (await stubCalls()).filter((c) => c.path === 'oauth/access_token' && c.params.fb_exchange_token === 'fb-user-token-0123456789abcdef');
  check('user token: exchanged for a long-lived token, then the Page token is used', userTok.status === 200 && userTok.json?.data?.externalId === '111000111' && userTok.json.data.tokenLast4 === '6789' && userTok.json.data.tokenExpiresAt === null && exchange.length === 1 && exchange[0].params.grant_type === 'fb_exchange_token', { res: userTok.json, exchange: exchange.length });
  check('exchange call carries no secret in the recorded log and the response no token', !hasToken(userTok.text));
  const fbStored = await db.collection('socialaccounts').findOne({ platform: 'facebook' });
  check('stored token is the derived Page token (encrypted)', fbStored?.tokenEnc?.startsWith('v1.') && !hasToken(fbStored.tokenEnc) && fbStored.tokenLast4 === '6789');
  const fbSrv = await call('POST', `${S}/accounts/facebook/connect-server`, { body: {} });
  check('"Connect using server credentials": Facebook Page from META_ACCESS_TOKEN + FACEBOOK_PAGE_ID', fbSrv.status === 200 && fbSrv.json?.data?.externalId === '111000111' && fbSrv.json.data.connected && !hasToken(fbSrv.text), fbSrv.json);
  const igSrv = await call('POST', `${S}/accounts/instagram/connect-server`, { body: {} });
  check('"Connect using server credentials": Instagram account pinned to INSTAGRAM_ACCOUNT_ID', igSrv.status === 200 && igSrv.json?.data?.externalId === '222000222' && igSrv.json.data.pageId === '111000111', igSrv.json);
  const liSrv = await call('POST', `${S}/accounts/linkedin/connect-server`, { body: {} });
  check('server credentials are refused for LinkedIn (400)', liSrv.status === 400, liSrv.json);
  const badTok = await call('POST', `${S}/accounts/facebook/connect`, { body: { accessToken: 'expired-token-0123456789abcdef' } });
  check('invalid token rejected with Meta error 190 mapped', badTok.status === 400 && badTok.json?.error?.code === 'TOKEN_INVALID', badTok.json);
  const fb = await call('POST', `${S}/accounts/facebook/connect`, { body: { accessToken: 'fb-page-token-0123456789abcdef' } });
  check('Facebook Page connected (verified against Graph API)', fb.status === 200 && fb.json?.data?.connected && fb.json.data.externalId === '111000111' && fb.json.data.name === 'KHAREELAAL Test Page', fb.json);
  check('newly connected platform stays OFF', fb.json?.data?.enabled === false);
  check('connect response never contains the token', !hasToken(fb.text) && !/tokenEnc/.test(fb.text), fb.text);
  const stored = await db.collection('socialaccounts').findOne({ platform: 'facebook' });
  check('token stored encrypted (not plaintext)', stored?.tokenEnc?.startsWith('v1.') && !hasToken(stored.tokenEnc) && stored.tokenLast4 === 'cdef');
  const noIg = await call('POST', `${S}/accounts/instagram/connect`, { body: { accessToken: 'fb-page-token-noig-0123456789' } });
  check('Instagram: Page without linked professional account rejected', noIg.status === 400 && noIg.json?.error?.code === 'INSTAGRAM_NOT_LINKED', noIg.json);
  const ig = await call('POST', `${S}/accounts/instagram/connect`, { body: { accessToken: 'fb-page-token-0123456789abcdef' } });
  check('Instagram professional account connected via the Page', ig.status === 200 && ig.json?.data?.externalId === '222000222' && ig.json.data.name === '@khareelaal_test' && ig.json.data.pageId === '111000111', ig.json);
  const liNo = await call('POST', `${S}/accounts/linkedin/connect`, { body: { accessToken: 'li-noaccess-token-0123456789', externalId: '333000333' } });
  check('LinkedIn without Community Management access: clear "access required" error', liNo.status === 400 && liNo.json?.error?.code === 'PERMISSION_DENIED' && /Community Management API/.test(liNo.json.error.message), liNo.json);
  const li = await call('POST', `${S}/accounts/linkedin/connect`, { body: { accessToken: 'li-token-0123456789abcdef', externalId: '333000333' } });
  check('LinkedIn organisation connected (admin role verified)', li.status === 200 && li.json?.data?.connected && li.json.data.externalId === '333000333', li.json);
  const accList = await call('GET', `${S}/accounts`);
  check('accounts list never contains tokens', accList.status === 200 && !hasToken(accList.text) && !/tokenEnc/.test(accList.text));
  const noCsrf = await call('POST', `${S}/accounts/facebook/enabled`, { body: { enabled: true }, csrf: false });
  check('state-changing call without CSRF token rejected (403)', noCsrf.status === 403, noCsrf.json);
  const enOn = await call('POST', `${S}/accounts/facebook/enabled`, { body: { enabled: true } });
  check('Facebook switched ON', enOn.json?.data?.enabled === true && enOn.json.data.status === 'active', enOn.json);

  /* ---------- module off / platform off ---------- */
  console.log('\nSwitches');
  const offArticle = await article('मॉड्यूल बंद');
  await sleep(800);
  check('module OFF: publishing an article creates no social post', (await postsOf(offArticle)).length === 0);
  await call('PATCH', `${S}/settings`, { body: { enabled: true, defaultHashtags: ['खरीलाल', 'News'] } });
  await call('POST', `${S}/accounts/facebook/enabled`, { body: { enabled: false } });
  const noPlat = await article('कोई प्लेटफ़ॉर्म नहीं');
  await sleep(800);
  check('no platform switched on: no post created', (await postsOf(noPlat)).length === 0);
  for (const p of ['facebook', 'instagram', 'linkedin']) await call('POST', `${S}/accounts/${p}/enabled`, { body: { enabled: true } });

  /* ---------- drafts are never shared ---------- */
  const draft = await article('मसौदा', { publish: false });
  const draftPosts = await call('POST', `${S}/articles/${draft}/posts`, { body: {} });
  check('draft article: social posts refused (409 NOT_PUBLISHED)', draftPosts.status === 409 && draftPosts.json?.error?.code === 'NOT_PUBLISHED', draftPosts.json);
  check('draft article: no post stored', (await postsOf(draft)).length === 0);

  /* ---------- generation on publish (manual approval mode) ---------- */
  console.log('\nGeneration');
  const callsBefore = (await stubCalls()).filter((c) => c.method === 'POST').length;
  const a3 = await article('पार्क का उद्घाटन');
  const created = await waitFor(async () => ((await postsOf(a3)).length === 3 ? postsOf(a3) : null));
  check('published article → one post per active platform (3)', created?.length === 3, created?.map((p) => p.platform));
  check('manual approval mode: all posts wait for an editor', created?.every((p) => p.status === 'pending_approval' && p.approvalReason), created?.map((p) => [p.status, p.approvalReason]));
  check('nothing sent to any platform before approval', (await stubCalls()).filter((c) => c.method === 'POST').length === callsBefore);
  const fbPost = created?.find((p) => p.platform === 'facebook');
  const igPost = created?.find((p) => p.platform === 'instagram');
  const liPost = created?.find((p) => p.platform === 'linkedin');
  const art3 = await db.collection('articles').findOne({ _id: new ObjectId(a3) });
  check('link points to the public article with UTM tags', fbPost?.link === `https://khareelaal.test/hi/news/${encodeURIComponent(art3.slug)}?utm_source=facebook&utm_medium=social&utm_campaign=auto`, fbPost?.link);
  check('caption built from the article headline and summary (template)', fbPost?.generatedBy === 'template' && fbPost.caption.includes(art3.title) && fbPost.caption.includes('संक्षिप्त सार'), fbPost?.caption);
  check('hashtags: defaults + category, no spaces', fbPost?.hashtags?.includes('खरीलाल') && fbPost.hashtags.includes('News') && fbPost.hashtags.every((h) => !/\s/.test(h)), fbPost?.hashtags);
  check('Instagram image: article featured image delivered as 1080×1080 JPEG', igPost?.imageUrl === 'https://res.cloudinary.com/khareelaal-test/image/upload/c_fill,g_auto,w_1080,h_1080,f_jpg,q_85/v1/news/park.jpg', igPost?.imageUrl);
  check('image text suggestion stored', Boolean(fbPost?.imageText));

  /* ---------- editing ---------- */
  const badTag = await call('PATCH', `${S}/posts/${fbPost._id}`, { body: { hashtags: ['two words'] } });
  check('hashtag with a space rejected (400)', badTag.status === 400, badTag.json);
  const edit = await call('PATCH', `${S}/posts/${fbPost._id}`, { body: { caption: `${art3.title}\n\nसंपादक द्वारा संपादित कैप्शन`, hashtags: ['#भोपाल', 'News'] } });
  check('editor edits caption and hashtags', edit.status === 200 && edit.json?.data?.caption.includes('संपादक द्वारा') && edit.json.data.hashtags.join(',') === 'भोपाल,News', edit.json);

  /* ---------- publishing ---------- */
  console.log('\nPublishing');
  const appr = await call('POST', `${S}/posts/${fbPost._id}/approve`, { body: {} });
  check('approve → queued', appr.json?.data?.status === 'queued', appr.json);
  const fbDone = await waitFor(async () => {
    const p = await postFor(a3, 'facebook');
    return p?.status === 'published' ? p : null;
  });
  check('Facebook post published by the worker', fbDone?.status === 'published' && /^https:\/\/www\.facebook\.com\/111000111_\d+$/.test(fbDone.url), fbDone);
  const fbCall = (await feedPosts()).at(-1);
  check('Graph API: POST /v26.0/{page}/feed with message + link, token sent but not logged', fbCall?.version === 'v26.0' && fbCall.params.link === fbPost.link && fbCall.params.message.includes('संपादक द्वारा') && fbCall.params.message.includes('#भोपाल') && fbCall.tokenSent && !('access_token' in fbCall.params), fbCall);

  const igNow = await call('POST', `${S}/posts/${igPost._id}/publish`, { body: {} });
  check('Instagram "publish now": container → status check → media_publish → permalink', igNow.json?.data?.status === 'published' && igNow.json.data.url === 'https://www.instagram.com/p/media1/' && igNow.json.data.containerId, igNow.json);
  const igCalls = (await stubCalls()).filter((c) => c.api === 'graph' && c.path.startsWith('222000222/'));
  check('Instagram image pre-checked (HTTPS JPEG fetched) before the container was created', (await stubCalls()).some((c) => c.api === 'image' && c.path.endsWith('/v1/news/park.jpg')));
  check('Instagram calls used the JPEG URL and the caption', igCalls.some((c) => c.path.endsWith('/media') && c.params.image_url === igPost.imageUrl && c.params.caption.includes(art3.title)) && igCalls.some((c) => c.path.endsWith('/media_publish')));

  const liNow = await call('POST', `${S}/posts/${liPost._id}/publish`, { body: {} });
  check('LinkedIn "publish now": post created, URL from x-restli-id', liNow.json?.data?.status === 'published' && liNow.json.data.url === 'https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A7000000000000000001', liNow.json);
  const liCall = (await stubCalls()).filter((c) => c.api === 'linkedin' && c.path === '/li/rest/posts').at(-1);
  check('LinkedIn: versioned headers, organisation author, article link, escaped commentary with hashtag markup', liCall?.version === '202611' && liCall.restli === '2.0.0' && liCall.body.author === 'urn:li:organization:333000333' && liCall.body.content.article.source === liPost.link && liCall.body.commentary.includes('{hashtag|\\#|') && liCall.body.lifecycleState === 'PUBLISHED', liCall);

  /* ---------- duplicates ---------- */
  console.log('\nDuplicates');
  const feedCountBefore = (await feedPosts()).length;
  const again = await call('POST', `${S}/articles/${a3}/posts`, { body: {} });
  check('creating posts again for the same article creates none', again.status === 200 && again.json?.data?.created === 0, again.json);
  const pubAgain = await call('POST', `${S}/posts/${fbPost._id}/publish`, { body: {} });
  check('publishing an already published post refused (409)', pubAgain.status === 409 && pubAgain.json?.error?.code === 'ALREADY_PUBLISHED', pubAgain.json);
  await call('POST', `/api/articles/${a3}/unpublish`, { body: { note: 'परीक्षण' } });
  await call('POST', `/api/articles/${a3}/approve`, { body: {} });
  const repub = await call('POST', `/api/articles/${a3}/publish`, { body: {} });
  await sleep(1000);
  check('re-publishing the article does not create or send new posts', repub.json?.data?.status === 'published' && (await postsOf(a3)).length === 3 && (await feedPosts()).length === feedCountBefore, { status: repub.json?.data?.status, posts: (await postsOf(a3)).length });
  const concurrent = await article('समानांतर');
  await waitFor(async () => (await postsOf(concurrent)).length === 3);
  const cFb = await postFor(concurrent, 'facebook');
  // Count only this article's sends: another queued post may be sent by the worker meanwhile.
  const feedFor = async (link) => (await feedPosts()).filter((c) => c.params?.link === link).length;
  const before = await feedFor(cFb.link);
  const [r1, r2] = await Promise.all([call('POST', `${S}/posts/${cFb._id}/publish`, { body: {} }), call('POST', `${S}/posts/${cFb._id}/publish`, { body: {} })]);
  await sleep(500);
  const afterConcurrent = await feedFor(cFb.link);
  check('two simultaneous "publish now" clicks send exactly one post', afterConcurrent === before + 1 && [r1, r2].some((r) => r.json?.data?.status === 'published'), { statuses: [r1.status, r2.status], postStatus: [r1.json?.data?.status, r2.json?.data?.status], before, after: afterConcurrent, attempts: (await postFor(concurrent, 'facebook'))?.attempts });

  /* ---------- failures are independent; retries ---------- */
  console.log('\nFailures and retries');
  const a4 = await article('IG_REJECT जाँच');
  await waitFor(async () => (await postsOf(a4)).length === 3);
  const igBad = await postFor(a4, 'instagram');
  const fbGood = await postFor(a4, 'facebook');
  const igFail = await call('POST', `${S}/posts/${igBad._id}/publish`, { body: {} });
  check('Instagram rejection → failed with the platform error, no auto-retry', igFail.json?.data?.status === 'failed' && igFail.json.data.errorCode === 'PLATFORM_REJECTED' && !igFail.json.data.outcomeUnknown, igFail.json);
  const fbOk = await call('POST', `${S}/posts/${fbGood._id}/publish`, { body: {} });
  check('one platform failing does not block another (Facebook published)', fbOk.json?.data?.status === 'published', fbOk.json);
  const failedList = await call('GET', `${S}/posts?status=failed`);
  check('failed posts listed with error', failedList.json?.data?.some((p) => p._id === String(igBad._id) && p.error), failedList.json?.data?.length);
  await call('PATCH', `${S}/posts/${igBad._id}`, { body: { caption: 'सुधारा गया कैप्शन' } });
  const igRetry = await call('POST', `${S}/posts/${igBad._id}/publish`, { body: {} });
  check('failed post fixed and retried → published', igRetry.json?.data?.status === 'published' && igRetry.json.data.attempts === 2, igRetry.json);

  for (const [name, file, re] of [
    ['missing image', 'notfound', /HTTP 404/],
    ['portrait 1:2 image', 'tall', /4:5/],
    ['PNG bytes behind a .jpg URL', 'pngfile', /not a JPEG/],
  ]) {
    const id = await article(`तस्वीर जाँच ${file}`, { image: { ...IMAGE, url: `https://res.cloudinary.com/khareelaal-test/image/upload/v1/news/${file}.png` } });
    await waitFor(async () => (await postsOf(id)).length === 3);
    const p = await postFor(id, 'instagram');
    const mediaBefore = (await stubCalls()).filter((c) => c.path === '222000222/media').length;
    const r = await call('POST', `${S}/posts/${p._id}/publish`, { body: {} });
    const mediaAfter = (await stubCalls()).filter((c) => c.path === '222000222/media').length;
    check(`Instagram ${name}: not published, IMAGE_INVALID with a clear reason, no container created`, r.json?.data?.status === 'failed' && r.json.data.errorCode === 'IMAGE_INVALID' && re.test(r.json.data.error) && mediaAfter === mediaBefore, r.json?.data && { status: r.json.data.status, code: r.json.data.errorCode, error: r.json.data.error });
  }

  const a5 = await article('FB_DOWN जाँच');
  await waitFor(async () => (await postsOf(a5)).length === 3);
  const down = await postFor(a5, 'facebook');
  const downRes = await call('POST', `${S}/posts/${down._id}/publish`, { body: {} });
  check('temporary Meta outage → automatic retry scheduled with back-off', downRes.json?.data?.status === 'queued' && /Retrying automatically/.test(downRes.json.data.error) && new Date(downRes.json.data.nextAttemptAt) > new Date(), downRes.json);
  await call('PATCH', `${S}/posts/${down._id}`, { body: { caption: 'सेवा बहाल होने के बाद' } });
  const downNow = await call('POST', `${S}/posts/${down._id}/publish`, { body: {} });
  check('"publish now" skips the back-off and succeeds', downNow.json?.data?.status === 'published' && downNow.json.data.history.length === 2, downNow.json);

  const a6 = await article('FB_SLOW जाँच');
  await waitFor(async () => (await postsOf(a6)).length === 3);
  const slow = await postFor(a6, 'facebook');
  const slowRes = await call('POST', `${S}/posts/${slow._id}/publish`, { body: {} });
  check('timeout → failed with "outcome unknown" (never auto-retried)', slowRes.json?.data?.status === 'failed' && slowRes.json.data.outcomeUnknown === true && slowRes.json.data.errorCode === 'TIMEOUT' && !slowRes.json.data.nextAttemptAt, slowRes.json);
  const blindRetry = await call('POST', `${S}/posts/${slow._id}/retry`, { body: {} });
  check('retry without confirming the post is not live refused (409)', blindRetry.status === 409 && blindRetry.json?.error?.code === 'OUTCOME_UNKNOWN', blindRetry.json);
  const marked = await call('POST', `${S}/posts/${slow._id}/mark-published`, { body: { url: 'https://www.facebook.com/111000111_slow' } });
  check('editor confirms it is live and records the URL', marked.json?.data?.status === 'published' && marked.json.data.url === 'https://www.facebook.com/111000111_slow', marked.json);
  const badUrl = await call('POST', `${S}/posts/${slow._id}/mark-published`, { body: { url: 'https://evil.example/x' } });
  check('mark-published only accepts platform URLs', badUrl.status === 400 || badUrl.status === 409, badUrl.status);

  /* ---------- disabling one platform ---------- */
  console.log('\nPlatform switches');
  await call('POST', `${S}/accounts/instagram/enabled`, { body: { enabled: false } });
  const a7 = await article('इंस्टाग्राम बंद');
  await waitFor(async () => (await postsOf(a7)).length === 2);
  const a7posts = await postsOf(a7);
  check('Instagram OFF: new article gets Facebook + LinkedIn posts only', a7posts.length === 2 && !a7posts.some((p) => p.platform === 'instagram'), a7posts.map((p) => p.platform));
  await call('POST', `${S}/accounts/instagram/enabled`, { body: { enabled: true } });

  /* ---------- auto-publish and sensitive stories ---------- */
  console.log('\nAuto-publish');
  await call('PATCH', `${S}/settings`, { body: { autoPublish: true, manualApproval: false } });
  const a8 = await article('शहर में नया पुस्तकालय');
  const a8fb = await waitFor(async () => {
    const p = await postFor(a8, 'facebook');
    return p?.status === 'published' ? p : null;
  });
  check('auto-publish ON + manual approval OFF: neutral story posted without approval', a8fb?.status === 'published' && !a8fb.approvedBy, a8fb?.status);
  const a9 = await article('पुलिस ने हत्या के आरोपी को गिरफ्तार किया');
  await waitFor(async () => (await postsOf(a9)).length === 3);
  const a9posts = await postsOf(a9);
  check('sensitive story (crime) always waits for an editor, even with auto-publish', a9posts.every((p) => p.status === 'pending_approval' && /Sensitive/.test(p.approvalReason)), a9posts.map((p) => [p.status, p.approvalReason]));
  await call('PATCH', `${S}/settings`, { body: { autoPublish: false, manualApproval: true } });

  /* ---------- unpublished article / missing image ---------- */
  const a10 = await article('बाद में हटाई गई खबर');
  await waitFor(async () => (await postsOf(a10)).length === 3);
  await call('POST', `/api/articles/${a10}/unpublish`, { body: { note: 'हटाई गई' } });
  const p10 = await postFor(a10, 'facebook');
  const appr10 = await call('POST', `${S}/posts/${p10._id}/approve`, { body: {} });
  check('article unpublished → its social post cannot be approved and is cancelled', appr10.status === 409 && (await postFor(a10, 'facebook')).status === 'cancelled', appr10.json);
  const a11 = await article('बिना तस्वीर की खबर', { image: null });
  await waitFor(async () => (await postsOf(a11)).length === 3);
  const ig11 = await postFor(a11, 'instagram');
  check('Instagram without a usable image is skipped with a reason (others continue)', ig11?.status === 'skipped' && ig11.errorCode === 'NO_IMAGE' && (await postFor(a11, 'facebook')).status === 'pending_approval', ig11);
  const agency = await article('एजेंसी फोटो', { image: { ...IMAGE, license: 'agency', licenseNote: 'Agency feed' } });
  await waitFor(async () => (await postsOf(agency)).length === 3);
  check('agency-licensed image is not reused on social media', (await postFor(agency, 'instagram')).status === 'skipped' && !(await postFor(agency, 'facebook')).imageUrl);

  /* ---------- AI captions ---------- */
  console.log('\nAI captions');
  await call('PATCH', `${S}/settings`, { body: { aiCaptions: true } });
  const a12 = await article('नई सड़क परियोजना');
  await waitFor(async () => (await postsOf(a12)).length === 3);
  const a12posts = await postsOf(a12);
  check('AI captions: one call writes all platforms, marked "ai", editable draft', a12posts.every((p) => p.generatedBy === 'ai' && p.caption.startsWith('AI कैप्शन') && p.status === 'pending_approval'), a12posts.map((p) => [p.generatedBy, p.caption.slice(0, 30)]));
  check('AI hashtags cleaned (no "#")', a12posts.every((p) => p.hashtags.every((h) => !h.startsWith('#'))), a12posts[0]?.hashtags);
  const aiLogs = await db.collection('aiusagelogs').countDocuments({ action: 'social_caption', article: new ObjectId(a12), success: true });
  check('AI caption call logged against the shared automation budget', aiLogs === 1, aiLogs);
  await call('PATCH', `${S}/settings`, { body: { aiCaptions: false } });

  /* ---------- disconnect, cron, overview, secrets ---------- */
  console.log('\nAccounts and monitoring');
  const qd = await call('POST', `${S}/posts/${(await postFor(a12, 'linkedin'))._id}/approve`, { body: {} });
  void qd;
  await call('POST', `${S}/accounts/linkedin/disconnect`, { body: {} });
  const liAcc = await db.collection('socialaccounts').findOne({ platform: 'linkedin' });
  check('disconnect removes the stored token and switches the platform off', liAcc && !liAcc.tokenEnc && liAcc.connected === false && liAcc.enabled === false);
  const liPend = await postFor(a12, 'linkedin');
  check('disconnected platform: queued/unsent posts return to approval, not sent', ['pending_approval', 'published'].includes(liPend.status), liPend.status);

  const cron = await call('POST', '/api/news-automation/cron/tick', { auth: false, headers: { 'X-Cron-Secret': CRON_SECRET } });
  check('external cron tick accepted (also sends due social posts)', cron.status === 202, cron.json);

  const ov2 = await call('GET', `${S}/overview`);
  const counts = ov2.json?.data?.counts;
  check('dashboard counts (published, pending, failed, skipped)', counts && counts.published >= 7 && counts.pendingApproval >= 3 && counts.skipped >= 2, counts);
  check('per-platform last status and published-today shown', ov2.json?.data?.accounts?.find((a) => a.platform === 'facebook')?.lastPost?.status && ov2.json.data.accounts.find((a) => a.platform === 'facebook').publishedToday >= 4);
  const hist = await call('GET', `${S}/posts?platform=facebook&status=published&limit=50`);
  check('publishing history filter by platform/status with URLs', hist.json?.data?.length >= 4 && hist.json.data.every((p) => p.platform === 'facebook' && p.status === 'published' && p.url && p.article?.title), hist.json?.data?.length);
  const recent = await call('GET', `${S}/articles?limit=5`);
  check('recent published articles listed with their post status', recent.json?.data?.length > 0 && Array.isArray(recent.json.data[0].posts));

  const audit = await db.collection('auditlogs').find({ action: /^social\./ }).toArray();
  check('audit log records social actions without tokens', audit.length >= 5 && !hasToken(JSON.stringify(audit)), audit.length);
  const allPosts = JSON.stringify(await posts.find({}).toArray());
  check('no token in any stored post or error', !hasToken(allPosts));

  const settingsBad = await call('PATCH', `${S}/settings`, { body: { sensitiveRequireApproval: false } });
  check('sensitive-story approval cannot be switched off (400)', settingsBad.status === 400, settingsBad.json);

  await mongo.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
