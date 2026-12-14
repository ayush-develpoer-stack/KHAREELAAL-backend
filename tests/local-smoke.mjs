/**
 * Smoke test for the RUNNING local stack (backend :5000, frontend :3000, admin :3001).
 * Goes through the same /api proxies the browser uses and cleans up everything it creates.
 *
 *   $env:SMOKE_EMAIL = 'you@example.com'      # an existing super admin
 *   $env:SMOKE_PASSWORD = '...'               # (not stored anywhere)
 *   npm run test:local
 *
 * Optional: SMOKE_ADMIN_URL (http://localhost:3001), SMOKE_SITE_URL (http://localhost:3000),
 * SMOKE_API_URL (http://127.0.0.1:5000), SMOKE_MONGO_URI (to delete the test submission;
 * without it the submission is rejected instead, and stays in the queue as "rejected").
 */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const ADMIN = (process.env.SMOKE_ADMIN_URL || 'http://localhost:3001').replace(/\/$/, '');
const SITE = (process.env.SMOKE_SITE_URL || 'http://localhost:3000').replace(/\/$/, '');
const API = (process.env.SMOKE_API_URL || 'http://127.0.0.1:5000').replace(/\/$/, '');
const EMAIL = process.env.SMOKE_EMAIL;
const PASSWORD = process.env.SMOKE_PASSWORD;
const MONGO_URI = process.env.SMOKE_MONGO_URI;
if (!EMAIL || !PASSWORD) {
  console.error('Set SMOKE_EMAIL and SMOKE_PASSWORD (an existing super admin). Create one with: npm run admin:create');
  process.exit(2);
}

let passed = 0;
let failed = 0;
function check(name, ok, info) {
  if (ok) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✘ ${name}`, info === undefined ? '' : JSON.stringify(info).slice(0, 400));
  }
}

/** A browser-like client: own cookie jar, CSRF header, Origin of the app it talks through. */
function client(base) {
  const cookies = new Map();
  const setCookies = [];
  async function call(method, path, { body, form, headers = {} } = {}) {
    const h = { Origin: base, ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (cookies.size) h.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (cookies.get('kl_csrf') && method !== 'GET') h['X-CSRF-Token'] = cookies.get('kl_csrf');
    const res = await fetch(`${base}${path}`, { method, headers: h, redirect: 'manual', body: form ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    for (const c of res.headers.getSetCookie?.() || []) {
      setCookies.push(c);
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
      /* html */
    }
    return { status: res.status, json, text, headers: res.headers };
  }
  return { call, cookies, setCookies, login: (email, password) => call('POST', '/api/auth/login', { body: { email, password } }) };
}

const tag = randomBytes(3).toString('hex');
const created = { users: [], articles: [], submissions: [] };
const tempPassword = `Smoke${randomBytes(9).toString('base64url')}9`;

try {
  console.log('\n[services]');
  const health = await fetch(`${API}/api/health`).then((r) => r.json().then((j) => ({ s: r.status, j })));
  check('backend /api/health is ok and database connected', health.s === 200 && health.j?.data?.database === 'connected', health.j);
  const home = await fetch(`${SITE}/hi`);
  check('website /hi renders (200)', home.status === 200, home.status);
  const loginPage = await fetch(`${ADMIN}/login`, { redirect: 'manual' });
  check('admin /login renders (200)', loginPage.status === 200, loginPage.status);

  console.log('\n[authentication through the admin proxy]');
  const anon = client(ADMIN);
  check('no session: /auth/me is 401', (await anon.call('GET', '/api/auth/me')).status === 401);
  check('no session: /users is 401', (await anon.call('GET', '/api/users')).status === 401);
  const dash = await fetch(`${ADMIN}/dashboard`, { redirect: 'manual' });
  check('no session: /dashboard redirects to /login', dash.status >= 300 && dash.status < 400 && /\/login/.test(dash.headers.get('location') || ''), dash.headers.get('location'));

  console.log('\n[login]');
  const probe = client(ADMIN);
  const missing = await probe.call('POST', '/api/auth/login', { body: {} });
  check('missing credentials: 400 validation error', missing.status === 400, missing.json);
  const unknown = await probe.login(`no-such-user-${tag}@example.com`, 'SomePassword123');
  check('unknown email: 401', unknown.status === 401, unknown.json);
  // One wrong attempt only (the account locks after several); the successful login below resets the counter.
  const wrongOwn = await probe.login(EMAIL, `${PASSWORD}-wrong-${tag}`);
  check('this account with a wrong password: 401', wrongOwn.status === 401, wrongOwn.json);
  check('unknown email and wrong password give the same message (no account probing)', unknown.json?.error?.message === wrongOwn.json?.error?.message, [unknown.json?.error?.message, wrongOwn.json?.error?.message]);

  const sup = client(ADMIN);
  const login = await sup.login(EMAIL, PASSWORD);
  check('super admin login succeeds', login.status === 200 && login.json?.success, login.json);
  const sessionCookie = sup.setCookies.find((c) => c.startsWith('kl_session='));
  check('session cookie is HttpOnly and persistent (survives a page refresh / browser restart)', /HttpOnly/i.test(sessionCookie || '') && /Max-Age=\d+|Expires=/i.test(sessionCookie || ''), sessionCookie?.replace(/=[^;]+/, '=…'));
  const me = await sup.call('GET', '/api/auth/me');
  check('/auth/me returns the user with role and permissions', me.status === 200 && me.json?.data?.role?.key && Array.isArray(me.json?.data?.permissions), me.json?.data?.role);
  if (process.env.SMOKE_EXPECT_ROLE) check(`signed-in account has role ${process.env.SMOKE_EXPECT_ROLE}`, me.json?.data?.role?.key === process.env.SMOKE_EXPECT_ROLE, me.json?.data?.role?.key);
  check('login response exposes no password hash or secrets', !/passwordHash|tokenVersion|\$2[aby]\$/.test(JSON.stringify(login.json)) && !/passwordHash|\$2[aby]\$/.test(JSON.stringify(me.json)));
  const me2 = await sup.call('GET', '/api/auth/me');
  check('still signed in on the next request (refresh)', me2.status === 200);
  const dashAuthed = await sup.call('GET', '/dashboard');
  check('with session: /dashboard page is served (200)', dashAuthed.status === 200, dashAuthed.status);
  const NAV = ['/dashboard', '/news', '/news?status=published', '/news/create', '/news/ai', '/pending', '/scheduler', '/submissions', '/categories', '/tags', '/authors', '/media', '/users', '/roles', '/analytics', '/reports', '/newsletter', '/notifications', '/audit', '/seo', '/settings', '/social-links', '/account'];
  const navResults = await Promise.all(NAV.map(async (route) => [route, (await sup.call('GET', route)).status]));
  const brokenNav = navResults.filter(([, status]) => status !== 200);
  check(`all ${NAV.length} admin sidebar pages load (200)`, brokenNav.length === 0, brokenNav);
  const enHome = await fetch(`${SITE}/en`).then((r) => r.text());
  const hiHome = await fetch(`${SITE}/hi`).then((r) => r.text());
  check('website has Hindi and English versions with hreflang', /hrefLang="hi-IN"/.test(enHome) && /hrefLang="en-IN"/.test(hiHome));
  check('no "Desi Lalkar" branding on website or admin', !/desi[\s_-]*lalkar/i.test(enHome + hiHome + (await sup.call('GET', '/dashboard')).text));
  const loginAgain = await sup.call('GET', '/login');
  check('with session: /login redirects to /dashboard', loginAgain.status >= 300 && /\/dashboard/.test(loginAgain.headers.get('location') || ''), loginAgain.headers.get('location'));

  console.log('\n[employees and roles]');
  const mkUser = async (role) => {
    const r = await sup.call('POST', '/api/users', { body: { name: `Smoke ${role} ${tag}`, email: `smoke-${role}-${tag}@example.com`, password: tempPassword, role, designation: 'local smoke test' } });
    if (r.json?.data?._id) created.users.push(r.json.data._id);
    return r;
  };
  const rep = await mkUser('reporter');
  check('super admin creates a reporter (employee)', rep.status === 201, rep.json);
  const ed = await mkUser('editor');
  check('super admin creates an editor', ed.status === 201, ed.json);

  const bad = client(ADMIN);
  const wrong = await bad.login(`smoke-reporter-${tag}@example.com`, 'WrongPassword123');
  check('wrong password: 401 with a clear message', wrong.status === 401 && typeof wrong.json?.error?.message === 'string', wrong.json);

  const reporter = client(ADMIN);
  check('employee (reporter) login succeeds', (await reporter.login(`smoke-reporter-${tag}@example.com`, tempPassword)).status === 200);
  const editor = client(ADMIN);
  check('editor login succeeds', (await editor.login(`smoke-editor-${tag}@example.com`, tempPassword)).status === 200);
  check('reporter cannot list users (403)', (await reporter.call('GET', '/api/users')).status === 403);
  check('reporter cannot change settings (403)', (await reporter.call('PUT', '/api/settings', { body: { siteName: 'x' } })).status === 403);

  console.log('\n[article workflow]');
  const cats = await sup.call('GET', '/api/categories');
  const category = cats.json?.data?.[0];
  check('categories available', Boolean(category), cats.json);
  const para = (t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] });
  const art = await reporter.call('POST', '/api/articles', {
    body: {
      title: `स्थानीय परीक्षण ${tag}: नगर में नई पेयजल योजना शुरू`,
      category: category?._id,
      content: { type: 'doc', content: [para('यह स्वचालित स्थानीय परीक्षण का लेख है। इसमें पर्याप्त लंबा पाठ है ताकि सभी जाँचें पास हों और कार्यप्रवाह परखा जा सके।'), para('परीक्षण के बाद यह लेख अपने-आप हटा दिया जाता है।')] },
    },
  });
  const article = art.json?.data;
  if (article?._id) created.articles.push(article._id);
  check('reporter creates a draft', art.status === 201 && article?.status === 'draft', art.json);
  const id = article?._id;
  check('reporter cannot publish (403)', (await reporter.call('POST', `/api/articles/${id}/publish`, { body: {} })).status === 403);
  const sub = await reporter.call('POST', `/api/articles/${id}/submit`, { body: { note: 'please review' } });
  check('reporter submits for review', sub.status === 200 && sub.json?.data?.status === 'submitted', sub.json);
  const sr = await editor.call('POST', `/api/articles/${id}/start-review`, { body: {} });
  check('editor starts review', sr.status === 200 && sr.json?.data?.status === 'under_review', sr.json);
  const ea = await editor.call('POST', `/api/articles/${id}/editor-approve`, { body: {} });
  check('editor approves', ea.status === 200 && ea.json?.data?.status === 'editor_approved', ea.json);
  check('editor cannot publish (403)', (await editor.call('POST', `/api/articles/${id}/publish`, { body: {} })).status === 403);
  check('editor cannot give final approval (403)', (await editor.call('POST', `/api/articles/${id}/approve`, { body: {} })).status === 403);
  const aa = await sup.call('POST', `/api/articles/${id}/approve`, { body: {} });
  check('admin gives final approval', aa.status === 200 && aa.json?.data?.status === 'admin_approved', aa.json);
  const pub = await sup.call('POST', `/api/articles/${id}/publish`, { body: {} });
  check('admin publishes', pub.status === 200 && pub.json?.data?.status === 'published', pub.json);
  const hist = await sup.call('GET', `/api/articles/admin/${id}/history`);
  check('workflow history recorded', hist.status === 200 && (hist.json?.data?.length || 0) >= 5, hist.json?.data?.length);
  const slug = pub.json?.data?.slug;
  const pubApi = await fetch(`${SITE}/api/articles/slug/${encodeURIComponent(slug || 'x')}`);
  check('published article is public through the website proxy', pubApi.status === 200, pubApi.status);
  const page = await fetch(`${SITE}/hi/news/${encodeURIComponent(slug || 'x')}`);
  check('article page renders on the website (/hi/news/…)', page.status === 200, page.status);

  console.log('\n[public news submission]');
  const fd = new FormData();
  const fields = {
    name: 'Smoke Reader',
    mobile: '9876543210',
    headline: `स्थानीय परीक्षण ${tag}: गाँव की सड़क की मरम्मत शुरू`,
    description: 'ग्राम पंचायत ने आज सुबह मुख्य सड़क की मरम्मत का काम शुरू किया। ग्रामीणों ने लंबे समय से इसकी माँग की थी और अब काम चल रहा है।',
    consent: 'true',
    website: '',
    startedAt: String(Date.now() - 30_000),
  };
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const reader = client(SITE);
  const sres = await reader.call('POST', '/api/submissions', { form: fd });
  const subm = sres.json?.data;
  check('reader submits news through the website proxy', sres.status === 201 && /^KL/.test(subm?.trackingCode || ''), sres.json);
  const tr = await reader.call('GET', `/api/submissions/track?code=${subm?.trackingCode}&token=${subm?.trackingToken}`);
  check('reader can track the submission', tr.status === 200 && tr.json?.data?.trackingCode === subm?.trackingCode, tr.json);
  check('submission is not published automatically', !['published', 'approved'].includes(tr.json?.data?.status), tr.json?.data?.status);
  const list = await sup.call('GET', `/api/submissions?q=${encodeURIComponent(tag)}`);
  const found = list.json?.data?.find((s) => s.trackingCode === subm?.trackingCode);
  if (found?._id) created.submissions.push(found._id);
  check('submission appears in the admin queue', Boolean(found), list.json?.data?.length);

  console.log('\n[logout]');
  const out = await reporter.call('POST', '/api/auth/logout', { body: {} });
  check('logout succeeds', out.status === 200, out.json);
  check('after logout /auth/me is 401', (await reporter.call('GET', '/api/auth/me')).status === 401);
  const supOut = await sup.call('POST', '/api/auth/logout', { body: {} });
  check('this account logs out', supOut.status === 200 && (await sup.call('GET', '/api/auth/me')).status === 401, supOut.status);
  const dashAfter = await sup.call('GET', '/dashboard');
  check('after logout /dashboard redirects to /login', dashAfter.status >= 300 && dashAfter.status < 400, dashAfter.status);
} catch (err) {
  failed += 1;
  console.error('  ✘ unexpected error', err);
} finally {
  console.log('\n[cleanup]');
  const sup = client(ADMIN);
  await sup.login(EMAIL, PASSWORD);
  for (const id of created.articles) check(`delete test article ${id}`, (await sup.call('DELETE', `/api/articles/${id}`)).status === 200);
  for (const id of created.users) check(`delete test user ${id}`, (await sup.call('DELETE', `/api/users/${id}`)).status === 200);
  if (created.submissions.length) {
    if (MONGO_URI) {
      const require = createRequire(new URL('../package.json', import.meta.url));
      const { MongoClient, ObjectId } = require('mongodb');
      const mc = await MongoClient.connect(MONGO_URI, { directConnection: true });
      const ids = created.submissions.map((s) => new ObjectId(s));
      const r = await mc.db().collection('publicsubmissions').deleteMany({ _id: { $in: ids } });
      await mc.db().collection('moderationreports').deleteMany({ submission: { $in: ids } }).catch(() => undefined);
      await mc.close();
      check('delete test submission', r.deletedCount === ids.length, r.deletedCount);
    } else {
      for (const id of created.submissions) {
        const r = await sup.call('POST', `/api/submissions/${id}/reject`, { body: { reason: 'Automated local smoke test (not real news)' } });
        check('reject test submission (set SMOKE_MONGO_URI to delete it instead)', r.status === 200, r.json);
      }
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
