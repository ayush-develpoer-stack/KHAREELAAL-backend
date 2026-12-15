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
function newsDraftReply(user) {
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
      if (req.headers['if-none-match'] === '"v1"') return res.writeHead(304).end(), true;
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
    case '/private/feed.xml':
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(rss([{ t: 'should never be read', l: `${base}/private/x` }])), true;
    case '/feeds/ratelimited':
      return res.writeHead(429, { 'Retry-After': '120' }).end('slow down'), true;
    case '/feeds/broken':
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<html><body>not a feed</body></html>'), true;
    case '/api/news':
      if (req.headers['x-api-key'] !== 'test-news-api-key') return json(res, 401, { error: 'unauthorised' }), true;
      return json(res, 200, { articles: [{ title: 'राज्य स्तरीय खेल प्रतियोगिता का समापन समारोह', url: `${base}/api-story/1`, description: 'खेल', publishedAt: new Date(Date.now() - 7200_000).toISOString() }] }), true;
    case '/__feedlog':
      return json(res, 200, feedLog), true;
    default:
      return false;
  }
}
function aiReply(messages) {
  const system = messages[0]?.content || '';
  const user = messages.at(-1)?.content || '';
  if (system.includes('KHAREELAAL_NEWS_AUTOMATION_DRAFT')) return newsDraftReply(user);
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
let igContainerSeq = 0;
let igMediaSeq = 0;
const containers = new Map();
function socialRoute(req, res, body) {
  const u = new URL(req.url, 'http://stub');
  if (u.pathname === '/__social') return json(res, 200, socialCalls), true;
  const graph = u.pathname.match(/^\/graph\/(v\d+\.\d+)\/(.+)$/);
  if (graph) {
    const params = req.method === 'POST' ? new URLSearchParams(body) : u.searchParams;
    const token = params.get('access_token') || '';
    const path = graph[2];
    const record = { api: 'graph', version: graph[1], method: req.method, path, params: Object.fromEntries([...params].filter(([k]) => k !== 'access_token')), tokenSent: Boolean(token) };
    socialCalls.push(record);
    if (!token.startsWith('fb-page-token') && !token.startsWith('fb-user-token')) return json(res, 400, { error: { message: 'Invalid OAuth access token - Cannot parse access token', type: 'OAuthException', code: 190 } }), true;
    if (req.method === 'GET' && path === 'me') {
      if (token.startsWith('fb-user-token')) return json(res, 200, { id: '999', name: 'Some Person' }), true;
      if (token.includes('noig')) return json(res, 200, { ...FB_PAGE, instagram_business_account: undefined }), true;
      return json(res, 200, FB_PAGE), true;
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
  PUBLIC_SITE_URL: 'https://khareelaal.test',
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
  const a = await run('node', ['tests/e2e.mjs'], testEnv);
  const b = await run('node', ['tests/workflow.e2e.mjs'], testEnv);
  const c = await run('node', ['tests/news-automation.e2e.mjs'], { ...testEnv, E2E_CRON_SECRET: serverEnv.NEWS_AUTOMATION_CRON_SECRET });
  const d = await run('node', ['tests/social.e2e.mjs'], { ...testEnv, E2E_CRON_SECRET: serverEnv.NEWS_AUTOMATION_CRON_SECRET });
  code = a || b || c || d;
  console.log(`\n=== Suites: e2e ${a === 0 ? 'PASSED' : 'FAILED'}, workflow ${b === 0 ? 'PASSED' : 'FAILED'}, news-automation ${c === 0 ? 'PASSED' : 'FAILED'}, social ${d === 0 ? 'PASSED' : 'FAILED'} ===`);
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
