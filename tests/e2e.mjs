/**
 * End-to-end API test against a running backend.
 *
 *   npm run test:e2e
 *
 * Env: E2E_API_URL (default http://127.0.0.1:5000), E2E_EMAIL / E2E_PASSWORD
 * (default: ADMIN_EMAIL / ADMIN_PASSWORD from backend/.env.development).
 * Creates and deletes its own test articles; safe to run on a dev database only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(here, '..', '.env.development');
const fileEnv = fs.existsSync(envFile)
  ? Object.fromEntries(
      fs
        .readFileSync(envFile, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l && !l.startsWith('#') && l.includes('='))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    )
  : {};

const API = (process.env.E2E_API_URL || 'http://127.0.0.1:5000').replace(/\/$/, '');
const EMAIL = process.env.E2E_EMAIL || fileEnv.ADMIN_EMAIL;
const PASSWORD = process.env.E2E_PASSWORD || fileEnv.ADMIN_PASSWORD;
const ORIGIN = process.env.E2E_ORIGIN || (fileEnv.ADMIN_URL || 'http://localhost:3001').split(',')[0];

let passed = 0;
let failed = 0;
const cookies = new Map();
const cleanup = [];

function cookieHeader() {
  return [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function call(method, url, { body, auth = true, csrf = true, raw } = {}) {
  const headers = { Origin: ORIGIN };
  if (body !== undefined && !raw) headers['Content-Type'] = 'application/json';
  if (auth && cookies.size) headers.Cookie = cookieHeader();
  if (csrf && cookies.get('kl_csrf')) headers['X-CSRF-Token'] = cookies.get('kl_csrf');
  const res = await fetch(`${API}${url}`, { method, headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
  for (const c of res.headers.getSetCookie?.() || []) {
    const [pair] = c.split(';');
    const [k, ...v] = pair.split('=');
    const value = v.join('=');
    if (!value || /Expires=Thu, 01 Jan 1970/i.test(c)) cookies.delete(k);
    else cookies.set(k, value);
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
    console.log(`  ✘ ${name}`, info !== undefined ? JSON.stringify(info).slice(0, 400) : '');
  }
}

const doc = (...paragraphs) => ({
  type: 'doc',
  content: paragraphs.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })),
});

async function main() {
  console.log(`E2E against ${API}`);
  if (!EMAIL || !PASSWORD) throw new Error('Set E2E_EMAIL / E2E_PASSWORD (or ADMIN_* in .env.development)');

  console.log('\n[health & auth]');
  const health = await call('GET', '/api/health', { auth: false });
  check('health ok', health.status === 200 && health.json?.data?.database === 'connected', health.json);

  const anon = await call('GET', '/api/articles/admin/list', { auth: false });
  check('admin API rejects anonymous (401)', anon.status === 401, anon.status);

  const bad = await call('POST', '/api/auth/login', { body: { email: EMAIL, password: 'wrong-password-1' }, auth: false });
  check('wrong password rejected (401)', bad.status === 401, bad.json);

  const login = await call('POST', '/api/auth/login', { body: { email: EMAIL, password: PASSWORD }, auth: false });
  check('login succeeds', login.status === 200 && login.json?.data?.user?.email === EMAIL.toLowerCase(), login.json);
  check('session + csrf cookies set', cookies.has('kl_session') && cookies.has('kl_csrf'));
  check('password hash never returned', !JSON.stringify(login.json).includes('passwordHash'));

  const me = await call('GET', '/api/auth/me');
  check('/auth/me returns user with role and permissions', me.status === 200 && ['super_admin', 'admin'].includes(me.json?.data?.user?.role) && Array.isArray(me.json?.data?.permissions), me.json);

  console.log('\n[taxonomy]');
  const cats = await call('GET', '/api/categories', { auth: false });
  const mp = cats.json?.data?.find((c) => c.slug === 'madhya-pradesh');
  const bhopal = cats.json?.data?.find((c) => c.slug === 'bhopal');
  check('seeded categories present', Boolean(mp && bhopal), cats.json?.data?.length);

  console.log('\n[article lifecycle]');
  const noCsrf = await call('POST', '/api/articles', { body: { title: 'CSRF test', category: mp._id }, csrf: false });
  check('mutation without CSRF token rejected (403)', noCsrf.status === 403, noCsrf.json);

  const unique = Date.now().toString(36);
  const createBody = {
    title: `[QA TEST] परीक्षण समाचार ${unique}: भोपाल में नई बस सेवा शुरू`,
    subtitle: 'स्वचालित परीक्षण द्वारा बनाया गया लेख',
    category: bhopal._id,
    tags: ['परीक्षण', 'भोपाल'],
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'यह एक परीक्षण लेख है जिसका उपयोग स्वचालित जाँच के लिए किया जा रहा है। इसमें पर्याप्त पाठ है।' }] },
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'मुख्य बिंदु' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'खतरनाक लिंक', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'सुरक्षित लिंक', marks: [{ type: 'bold' }, { type: 'link', attrs: { href: 'https://example.com/a' } }] }] },
        { type: 'script', content: [{ type: 'text', text: 'alert(1)' }] },
        { type: 'embed', attrs: { url: '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe>' } },
        { type: 'embed', attrs: { url: 'https://evil.example.com/x' } },
        { type: 'image', attrs: { src: 'javascript:alert(1)', alt: 'x' } },
      ],
    },
  };
  const created = await call('POST', '/api/articles', { body: createBody });
  const art = created.json?.data;
  if (art?._id) cleanup.push(art._id);
  check('create draft', created.status === 201 && art?.status === 'draft', created.json);
  const nodes = art?.content?.content || [];
  const json = JSON.stringify(art?.content || {});
  check('sanitizer: javascript: link stripped', !json.includes('javascript:'));
  check('sanitizer: h1 downgraded to h2', nodes.some((n) => n.type === 'heading' && n.attrs.level === 2));
  check('sanitizer: unknown node converted, no raw script node', !nodes.some((n) => n.type === 'script'));
  check('sanitizer: YouTube embed parsed from iframe code', nodes.some((n) => n.type === 'embed' && n.attrs.provider === 'youtube' && n.attrs.embedId === 'dQw4w9WgXcQ'));
  check('sanitizer: unsupported embed dropped', nodes.filter((n) => n.type === 'embed').length === 1);
  check('tags resolved/created', art?.tags?.length === 2, art?.tags);
  check('slug generated', typeof art?.slug === 'string' && art.slug.length > 5, art?.slug);
  check('excerpt auto-generated', Boolean(art?.excerpt), art?.excerpt);

  const hidden = await call('GET', `/api/articles/slug/${encodeURIComponent(art.slug)}`, { auth: false });
  check('draft not publicly visible (404)', hidden.status === 404, hidden.status);

  const published = await call('POST', `/api/articles/${art._id}/publish`, { body: {} });
  check('publish', published.status === 200 && published.json?.data?.status === 'published', published.json);
  check('publishedAt set', Boolean(published.json?.data?.publishedAt));

  const pub = await call('GET', `/api/articles/slug/${encodeURIComponent(art.slug)}`, { auth: false });
  check('published article publicly visible', pub.status === 200 && pub.json?.data?.article?._id === art._id, pub.status);
  check('public payload hides internal fields', pub.json && !('contentText' in pub.json.data.article) && !('createdBy' in pub.json.data.article));
  check('related articles array present', Array.isArray(pub.json?.data?.related));

  const view = await call('POST', '/api/analytics/track', { auth: false, csrf: false, body: { path: `/hi/news/${art.slug}`, articleId: art._id, visitorId: 'e2e-visitor-0000000001' } });
  check('view beacon accepted (204)', view.status === 204, view.status);

  const byDistrict = await call('GET', '/api/articles?category=jile', { auth: false });
  check('parent category "jile" includes district articles', byDistrict.json?.data?.some((a) => a._id === art._id), byDistrict.json?.meta);

  const home = await call('GET', '/api/articles/home', { auth: false });
  check('homepage includes article in latest', home.json?.data?.latest?.some((a) => a._id === art._id));
  check('homepage district block populated', home.json?.data?.districts?.articles?.some((a) => a._id === art._id));

  const search = await call('GET', `/api/articles?q=${encodeURIComponent(unique)}`, { auth: false });
  check('search finds article by title token', search.json?.data?.some((a) => a._id === art._id), search.json?.meta);
  const search2 = await call('GET', `/api/articles?q=${encodeURIComponent('बस सेवा')}`, { auth: false });
  check('Hindi search works', search2.json?.data?.some((a) => a._id === art._id), search2.json?.meta);
  const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const byDate = await call('GET', `/api/articles?from=${today}&to=${today}`, { auth: false });
  check('date filter (IST today) includes article', byDate.json?.data?.some((a) => a._id === art._id), byDate.json?.meta);
  const badQuery = await call('GET', '/api/articles?from=not-a-date', { auth: false });
  check('invalid query rejected (400)', badQuery.status === 400, badQuery.status);

  const stale = await call('PUT', `/api/articles/${art._id}`, { body: { subtitle: 'x', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' } });
  check('stale edit rejected (409 EDIT_CONFLICT)', stale.status === 409 && stale.json?.error?.code === 'EDIT_CONFLICT', stale.json);

  const edited = await call('PUT', `/api/articles/${art._id}`, { body: { subtitle: 'संपादित उप-शीर्षक', expectedUpdatedAt: published.json.data.updatedAt } });
  check('edit published article', edited.status === 200 && edited.json?.data?.subtitle === 'संपादित उप-शीर्षक', edited.json);
  check('contentUpdatedAt recorded on published edit', Boolean(edited.json?.data?.contentUpdatedAt));

  const flags = await call('PATCH', `/api/articles/${art._id}/flags`, { body: { isBreaking: true, isFeatured: true } });
  check('set breaking/featured flags', flags.status === 200 && flags.json?.data?.isBreaking === true, flags.json);
  const home2 = await call('GET', '/api/articles/home', { auth: false });
  check('breaking flag reflected on homepage', home2.json?.data?.breaking?.some((a) => a._id === art._id));

  const unpub = await call('POST', `/api/articles/${art._id}/unpublish`, { body: {} });
  check('unpublish keeps approval (admin_approved)', unpub.status === 200 && unpub.json?.data?.status === 'admin_approved', unpub.json);
  const gone = await call('GET', `/api/articles/slug/${encodeURIComponent(art.slug)}`, { auth: false });
  check('unpublished article hidden (404)', gone.status === 404);

  console.log('\n[ordering: newest first everywhere]');
  {
    const mkArticle = async (label) => {
      const r = await call('POST', '/api/articles', {
        body: {
          title: `[QA TEST] क्रम परीक्षण ${label} ${unique}: भोपाल में नया उद्यान`,
          subtitle: 'क्रम परीक्षण',
          category: bhopal._id,
          content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'यह लेख समाचारों के क्रम की स्वचालित जाँच के लिए बनाया गया है और इसमें पर्याप्त पाठ है।' }] }] },
        },
      });
      const a = r.json?.data;
      if (a?._id) cleanup.push(a._id);
      const p = await call('POST', `/api/articles/${a?._id}/publish`, { body: {} });
      return p.json?.data || a;
    };
    const older = await mkArticle('पुराना');
    await new Promise((r) => setTimeout(r, 1100));
    const newer = await mkArticle('नया');
    check('ordering: both test articles published', older?.status === 'published' && newer?.status === 'published' && new Date(newer.publishedAt) > new Date(older.publishedAt), [older?.status, newer?.status]);
    const ids = (list) => (list || []).map((a) => String(a._id));
    const freshPin = (a, flag, hours) => a[flag] && Date.now() - new Date(a.publishedAt).getTime() <= hours * 3600_000;
    // First article that is not a fresh pin (pins legitimately stay on top).
    const firstUnpinned = (list, flag, hours) => (list || []).find((a) => !freshPin(a, flag, hours));

    const list = await call('GET', '/api/articles?limit=50', { auth: false });
    check('latest list: newest published article is first', ids(list.json?.data)[0] === newer._id && ids(list.json?.data).indexOf(older._id) === 1, ids(list.json?.data).slice(0, 3));
    const sorted = (list.json?.data || []).every((a, i, arr) => i === 0 || new Date(arr[i - 1].publishedAt) >= new Date(a.publishedAt));
    check('latest list: strictly newest-first by publishedAt', sorted);
    const cat = await call('GET', '/api/articles?category=bhopal&limit=10', { auth: false });
    check('category page: newest published article is first', ids(cat.json?.data)[0] === newer._id, ids(cat.json?.data).slice(0, 3));
    const rss = await call('GET', '/api/seo/feed', { auth: false });
    check('RSS feed: newest published article is first', rss.json?.data?.[0]?.slug === newer.slug, rss.json?.data?.slice(0, 2).map((a) => a.slug));
    const ns = await call('GET', '/api/seo/news-sitemap', { auth: false });
    const nsList = Array.isArray(ns.json?.data) ? ns.json.data : ns.json?.data?.articles || [];
    check('news sitemap: newest published article is first', nsList[0]?.slug === newer.slug, nsList.slice(0, 2).map((a) => a.slug));
    const h1 = await call('GET', '/api/articles/home', { auth: false });
    check('homepage "latest": newest published article is first', ids(h1.json?.data?.latest)[0] === newer._id, ids(h1.json?.data?.latest).slice(0, 3));
    check('homepage hero: newest article leads after any fresh pins', String(firstUnpinned(h1.json?.data?.featured, 'isFeatured', 72)?._id) === newer._id, ids(h1.json?.data?.featured));
    check('homepage ticker: newest article leads after any fresh breaking pins', String(firstUnpinned(h1.json?.data?.breaking, 'isBreaking', 24)?._id) === newer._id, ids(h1.json?.data?.breaking));

    const before = older.publishedAt;
    const ed = await call('PUT', `/api/articles/${older._id}`, { body: { subtitle: 'क्रम परीक्षण (संपादित)', expectedUpdatedAt: older.updatedAt } });
    const list2 = await call('GET', '/api/articles?limit=50', { auth: false });
    check('editing an older article keeps its publishedAt', ed.status === 200 && ed.json?.data?.publishedAt === before, [ed.status, ed.json?.data?.publishedAt, before]);
    check('editing an older article does not move it to the top', ids(list2.json?.data)[0] === newer._id && ids(list2.json?.data).indexOf(older._id) === 1, ids(list2.json?.data).slice(0, 3));

    const pages = [];
    for (let pg = 1; pg <= 3; pg += 1) pages.push(...ids((await call('GET', `/api/articles?limit=2&page=${pg}`, { auth: false })).json?.data));
    const one = ids((await call('GET', '/api/articles?limit=6', { auth: false })).json?.data);
    check('pagination: pages 1-3 continue the same order (no duplicates, nothing skipped)', pages.length === one.length && pages.every((id, i) => id === one[i]) && new Set(pages).size === pages.length, { pages, one });

    const pin = await call('PATCH', `/api/articles/${older._id}/flags`, { body: { isFeatured: true } });
    const h2 = await call('GET', '/api/articles/home', { auth: false });
    const feat2 = ids(h2.json?.data?.featured);
    check('a fresh featured pin stays on top of the hero, then newest first', pin.status === 200 && feat2.indexOf(older._id) < feat2.indexOf(newer._id) && feat2.includes(newer._id), feat2);
    if (process.env.E2E_MONGO_URI) {
      const { MongoClient } = await import('mongodb');
      const mongo = new MongoClient(process.env.E2E_MONGO_URI);
      await mongo.connect();
      const { ObjectId } = await import('mongodb');
      await mongo.db().collection('articles').updateOne({ _id: new ObjectId(older._id) }, { $set: { publishedAt: new Date(Date.now() - 5 * 86400_000) } });
      const h3 = await call('GET', '/api/articles/home', { auth: false });
      const feat3 = ids(h3.json?.data?.featured);
      check('a stale pin (5 days old) no longer holds the top: newest article leads', feat3[0] !== older._id && String(firstUnpinned(h3.json?.data?.featured, 'isFeatured', 72)?._id) === newer._id, feat3);
      await mongo.close();
    }
  }

  console.log('\n[scheduling]');
  const past = await call('POST', `/api/articles/${art._id}/schedule`, { body: { scheduledAt: '2020-01-01T10:00' } });
  check('schedule in the past rejected (400)', past.status === 400, past.json);
  const runAt = new Date(Date.now() + 70_000).toISOString();
  const sched = await call('POST', `/api/articles/${art._id}/schedule`, { body: { scheduledAt: runAt } });
  check('schedule +70s', sched.status === 200 && sched.json?.data?.status === 'scheduled', sched.json);
  const resched = await call('POST', `/api/articles/${art._id}/schedule`, { body: { scheduledAt: new Date(Date.now() + 120_000).toISOString() } });
  check('reschedule replaces job', resched.status === 200, resched.json);
  const jobs = await call('GET', '/api/scheduler/jobs?status=pending');
  const activeForArticle = jobs.json?.data?.filter((j) => j.article?._id === art._id) || [];
  check('exactly one pending job per article', activeForArticle.length === 1, activeForArticle.length);
  const unsched = await call('POST', `/api/articles/${art._id}/unschedule`, { body: {} });
  check('cancel schedule → admin_approved', unsched.status === 200 && unsched.json?.data?.status === 'admin_approved', unsched.json);
  const jobsAfter = await call('GET', '/api/scheduler/jobs?status=pending');
  check('no pending job after cancel', !jobsAfter.json?.data?.some((j) => j.article?._id === art._id));

  // IST-local input form: "YYYY-MM-DDTHH:mm" is interpreted as Asia/Kolkata
  const istLocal = new Date(Date.now() + 5.5 * 3600_000 + 3600_000).toISOString().slice(0, 16);
  const schedIst = await call('POST', `/api/articles/${art._id}/schedule`, { body: { scheduledAt: istLocal } });
  const diffMin = schedIst.json?.data?.scheduledAt ? Math.round((new Date(schedIst.json.data.scheduledAt).getTime() - Date.now()) / 60000) : null;
  check('IST local time parsed correctly (~60 min ahead)', diffMin !== null && diffMin >= 58 && diffMin <= 61, { diffMin });
  await call('POST', `/api/articles/${art._id}/unschedule`, { body: {} });

  console.log('\n[validation & integrations]');
  const invalid = await call('POST', '/api/articles', { body: { title: 'abc', category: 'nope' } });
  check('invalid article rejected (400) with details', invalid.status === 400 && Array.isArray(invalid.json?.error?.details), invalid.json);
  const notReady = await call('POST', '/api/articles', { body: { title: '[QA TEST] खाली लेख जिसका कोई पाठ नहीं है', category: mp._id } });
  if (notReady.json?.data?._id) cleanup.push(notReady.json.data._id);
  const cantPublish = await call('POST', `/api/articles/${notReady.json?.data?._id}/publish`, { body: {} });
  check('empty article cannot be published (400)', cantPublish.status === 400, cantPublish.json);

  const ai = await call('GET', '/api/ai/status');
  check('AI status endpoint', ai.status === 200 && typeof ai.json?.data?.configured === 'boolean', ai.json);
  if (!ai.json?.data?.configured) {
    const gen = await call('POST', '/api/ai/generate', { body: { topic: 'परीक्षण विषय', category: mp._id } });
    check('AI generate without key → 503 AI_NOT_CONFIGURED', gen.status === 503 && gen.json?.error?.code === 'AI_NOT_CONFIGURED', gen.json);
  } else {
    // Runs when AI is configured. Point OPENROUTER_BASE_URL at a local stub for deterministic output.
    const gen = await call('POST', '/api/ai/generate', {
      body: { topic: 'परीक्षण: जल आपूर्ति का नया समय', category: mp._id, sourceText: 'परीक्षण स्रोत सामग्री।', length: 'short' },
    });
    const draft = gen.json?.data;
    if (draft?._id) cleanup.push(draft._id);
    check('AI generate → draft (never published)', gen.status === 201 && draft?.status === 'draft' && draft?.aiGenerated === true, gen.json);
    check('AI draft keeps verification notes', Array.isArray(draft?.ai?.verificationNotes) && draft.ai.verificationNotes.length > 0, draft?.ai);

    const regen = await call('POST', '/api/ai/regenerate', { body: { field: 'title', articleId: draft?._id, context: { title: draft?.title } } });
    const after = await call('GET', `/api/articles/admin/${draft?._id}`);
    check('AI regenerate returns a value without saving it', regen.status === 200 && typeof regen.json?.data?.value === 'string' && after.json?.data?.title === draft?.title, regen.json);

    const blocked = await call('POST', `/api/articles/${draft?._id}/publish`, { body: { approveAiContent: true } });
    check('publish blocked while [पुष्टि करें…] markers remain (400)', blocked.status === 400, blocked.json);

    const cleaned = JSON.parse(JSON.stringify(after.json?.data?.content).replace(/\s*\[पुष्टि करें:[^\]]*\]/g, ' जल्द ही'));
    const upd = await call('PUT', `/api/articles/${draft?._id}`, { body: { content: cleaned } });
    check('editor removes markers', upd.status === 200, upd.json);

    const noApproval = await call('POST', `/api/articles/${draft?._id}/publish`, { body: {} });
    check('AI draft publish without approval → 409 AI_APPROVAL_REQUIRED', noApproval.status === 409 && noApproval.json?.error?.code === 'AI_APPROVAL_REQUIRED', noApproval.json);
    const noApprovalSchedule = await call('POST', `/api/articles/${draft?._id}/schedule`, { body: { scheduledAt: new Date(Date.now() + 3600_000).toISOString() } });
    check('AI draft schedule without approval → 409', noApprovalSchedule.status === 409, noApprovalSchedule.json);

    const approved = await call('POST', `/api/articles/${draft?._id}/publish`, { body: { approveAiContent: true } });
    check('AI draft publishes after explicit approval', approved.status === 200 && approved.json?.data?.status === 'published' && Boolean(approved.json?.data?.ai?.approvedAt), approved.json);
  }

  const embed = await call('POST', '/api/media/embed/parse', { body: { input: 'https://x.com/someuser/status/1234567890123456789?s=20' } });
  check('embed parser normalises X URL', embed.json?.data?.provider === 'twitter' && embed.json?.data?.embedId === '1234567890123456789', embed.json);
  const insta = await call('POST', '/api/media/embed/parse', { body: { input: '<blockquote class="instagram-media" data-instgrm-permalink="https://www.instagram.com/reel/AbC123xyz/?utm_source=ig_embed"></blockquote>' } });
  check('embed parser reads Instagram embed code', insta.json?.data?.provider === 'instagram' && insta.json?.data?.url === 'https://www.instagram.com/reel/AbC123xyz/', insta.json);

  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from('not an image at all, definitely not')], { type: 'image/png' }), 'fake.png');
  const fakeUpload = await call('POST', '/api/media', { raw: fd });
  check('fake image rejected by signature check (400)', fakeUpload.status === 400, fakeUpload.json);

  const sitemap = await call('GET', '/api/seo/sitemap', { auth: false });
  check('sitemap data', sitemap.status === 200 && Array.isArray(sitemap.json?.data?.categories), sitemap.status);
  const news = await call('GET', '/api/seo/news-sitemap', { auth: false });
  check('news sitemap data', news.status === 200 && Array.isArray(news.json?.data), news.status);
  const settings = await call('GET', '/api/settings/public', { auth: false });
  check('public settings', settings.status === 200 && Boolean(settings.json?.data?.siteName), settings.json);

  console.log('\n[temporary password must be changed at first sign-in]');
  if (process.env.E2E_MONGO_URI) {
    // A second session with its own cookies, for a staff user that has a temporary password.
    const jar = new Map();
    const tcall = async (method, url, body) => {
      const headers = { Origin: ORIGIN };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      if (jar.get('kl_csrf')) headers['X-CSRF-Token'] = jar.get('kl_csrf');
      const res = await fetch(`${API}${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
      for (const c of res.headers.getSetCookie?.() || []) {
        const [pair] = c.split(';');
        const [k, ...v] = pair.split('=');
        if (!v.join('=') || /Expires=Thu, 01 Jan 1970/i.test(c)) jar.delete(k);
        else jar.set(k, v.join('='));
      }
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : null };
    };
    const tempEmail = `Temp.Admin.${Date.now()}@Test.Local`;
    const tempPw = 'TempPassw0rd!1';
    const newPw = 'NewPassw0rd!22';
    const created = await call('POST', '/api/users', { body: { name: 'Temp Password Admin', email: tempEmail, password: tempPw, role: 'admin' } });
    check('staff user created', created.status === 201 || created.status === 200, created.json);
    const { MongoClient } = await import('mongodb');
    const mongo = new MongoClient(process.env.E2E_MONGO_URI);
    await mongo.connect();
    const users = mongo.db().collection('users');
    // What admin:create now does for a new account / --reset-password.
    await users.updateOne({ email: tempEmail.toLowerCase() }, { $set: { mustChangePassword: true } });

    const tl = await tcall('POST', '/api/auth/login', { email: tempEmail, password: tempPw });
    check('mixed-case email logs in (stored lowercased)', tl.status === 200, tl.json);
    check('login reports mustChangePassword', tl.json?.data?.user?.mustChangePassword === true, tl.json?.data?.user);
    const tme = await tcall('GET', '/api/auth/me');
    check('/auth/me allowed while change is required', tme.status === 200 && tme.json?.data?.user?.mustChangePassword === true, tme.status);
    const blocked = await tcall('GET', '/api/articles/admin/list');
    check('other staff API blocked (403 PASSWORD_CHANGE_REQUIRED)', blocked.status === 403 && blocked.json?.error?.code === 'PASSWORD_CHANGE_REQUIRED', blocked.json);
    const blockedWrite = await tcall('POST', '/api/categories', { name: 'Blocked', slug: `blocked-${Date.now()}` });
    check('writes blocked too (403)', blockedWrite.status === 403, blockedWrite.json);
    const same = await tcall('POST', '/api/auth/change-password', { currentPassword: tempPw, newPassword: tempPw });
    check('reusing the temporary password is refused (400)', same.status === 400, same.json);
    const wrong = await tcall('POST', '/api/auth/change-password', { currentPassword: 'NotThePassw0rd', newPassword: newPw });
    check('wrong current password refused (400)', wrong.status === 400, wrong.json);
    const changed = await tcall('POST', '/api/auth/change-password', { currentPassword: tempPw, newPassword: newPw });
    check('password changed (200)', changed.status === 200, changed.json);
    const open = await tcall('GET', '/api/articles/admin/list');
    check('dashboard API open after the change (same session, re-issued cookie)', open.status === 200, open.json);
    const flag = await users.findOne({ email: tempEmail.toLowerCase() }, { projection: { mustChangePassword: 1, passwordHash: 1 } });
    check('flag cleared and password stored as bcrypt hash', flag?.mustChangePassword === false && /^\$2[aby]\$/.test(flag?.passwordHash || ''), flag?.mustChangePassword);
    const oldPw = await tcall('POST', '/api/auth/login', { email: tempEmail, password: tempPw });
    check('old temporary password no longer works (401)', oldPw.status === 401, oldPw.status);
    await tcall('POST', '/api/auth/logout', {});
    const out = await tcall('GET', '/api/auth/me');
    check('logout ends the session (401)', out.status === 401, out.status);
    await users.deleteOne({ email: tempEmail.toLowerCase() });
    await mongo.close();
  } else {
    console.log('  (skipped: E2E_MONGO_URI not set)');
  }

  console.log('\n[cleanup & logout]');
  for (const id of cleanup) {
    const del = await call('DELETE', `/api/articles/${id}`);
    check(`delete test article ${id}`, del.status === 200, del.json);
  }
  await call('POST', '/api/auth/logout', { body: {} });
  const after = await call('GET', '/api/auth/me');
  check('logged out', after.status === 401, after.status);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
