/**
 * RBAC, editorial workflow, translations, public submissions, analytics, reports and
 * newsletter. Needs a running API with AI + email pointed at stubs:
 *
 *   npm run test:isolated        (recommended: starts everything in isolation)
 *
 * Env: E2E_API_URL, E2E_EMAIL / E2E_PASSWORD (a super admin), E2E_STUB_URL, E2E_ORIGIN.
 */

const API = (process.env.E2E_API_URL || 'http://localhost:5055').replace(/\/$/, '');
const STUB = process.env.E2E_STUB_URL || '';
const ORIGIN = process.env.E2E_ORIGIN || 'http://localhost:3001';
const SUPER = { email: process.env.E2E_EMAIL, password: process.env.E2E_PASSWORD };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36';

let passed = 0;
let failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Polls until fn() is truthy (max 20 s); the following check reports the state if it never is.
const pollUntil = async (fn, timeoutMs = 20_000, everyMs = 250) => {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await fn()) return true;
    await sleep(everyMs);
  }
  return false;
};

function check(name, condition, info) {
  if (condition) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✘ ${name}`, info !== undefined ? JSON.stringify(info).slice(0, 500) : '');
  }
}

/** A client with its own cookie jar (one per signed-in person). */
function client(label) {
  const cookies = new Map();
  async function call(method, url, { body, form, headers = {}, csrf = true } = {}) {
    const h = { Origin: ORIGIN, 'User-Agent': UA, ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (cookies.size) h.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (csrf && cookies.get('kl_csrf') && method !== 'GET') h['X-CSRF-Token'] = cookies.get('kl_csrf');
    const res = await fetch(`${API}${url}`, { method, headers: h, body: form ?? (body !== undefined ? JSON.stringify(body) : undefined) });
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
      /* csv etc. */
    }
    return { status: res.status, json, text, headers: res.headers };
  }
  return {
    label,
    call,
    login: (email, password) => call('POST', '/api/auth/login', { body: { email, password } }),
  };
}

const doc = (...paragraphs) => ({ type: 'doc', content: paragraphs.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })) });
const BODY = 'भोपाल नगर निगम ने शहर में नई बस सेवा शुरू की है। यह सेवा सुबह छह बजे से रात दस बजे तक चलेगी और यात्रियों को सुविधा देगी।';

async function emails() {
  if (!STUB) return [];
  const r = await fetch(`${STUB}/__emails`);
  return r.json();
}

async function main() {
  console.log(`Workflow suite against ${API}`);
  if (!SUPER.email || !SUPER.password) throw new Error('Set E2E_EMAIL / E2E_PASSWORD');
  const u = Date.now().toString(36);
  const pw = 'Reporter1pass!';

  /* ------------------------------------------------------------------ */
  console.log('\n[RBAC: roles, users, hierarchy]');
  const sa = client('super');
  const login = await sa.login(SUPER.email, SUPER.password);
  check('super admin logs in', login.status === 200 && login.json?.data?.role?.key === 'super_admin', login.json);
  check('super admin has every permission', login.json?.data?.permissions?.includes('roles.manage') && login.json?.data?.permissions?.includes('system.manage'));

  const roles = await sa.call('GET', '/api/roles');
  const keys = (roles.json?.data || []).map((r) => r.key);
  check('5 built-in roles exist', ['super_admin', 'admin', 'editor', 'reporter', 'contributor'].every((k) => keys.includes(k)), keys);
  check('built-in role names are English (admin dashboard)', (roles.json?.data || []).find((r) => r.key === 'super_admin')?.name === 'Super Admin', (roles.json?.data || []).map((r) => r.name));
  const perms = await sa.call('GET', '/api/permissions');
  check('permission catalogue listed', perms.status === 200 && perms.json?.data?.length > 20, perms.json?.data?.length);
  const noDevanagari = (v) => !/[\u0900-\u097F]/.test(JSON.stringify(v ?? ''));
  check('permission labels and groups are English', noDevanagari(perms.json?.data), perms.json?.data?.slice?.(0, 3));

  console.log('\n[messages: English for staff, Hindi/English for the public site]');
  const wrongPw = await client('wrong').login(SUPER.email, 'Definitely-wrong-1');
  check('staff login error is English (401)', wrongPw.status === 401 && wrongPw.json?.error?.message === 'Incorrect email or password', wrongPw.json);
  const emptyLogin = await client('empty').login('', '');
  check('login form validation is English (400)', emptyLogin.status === 400 && emptyLogin.json?.error?.message === 'Please correct the errors in the form' && noDevanagari(emptyLogin.json?.error), emptyLogin.json?.error);

  const mk = async (role, tag = role) => {
    const r = await sa.call('POST', '/api/users', { body: { name: `${tag} ${u}`, email: `${tag}.${u}@test.local`, password: pw, role } });
    check(`super admin creates ${tag}`, r.status === 201, r.json);
    return { email: `${tag}.${u}@test.local`, id: r.json?.data?._id };
  };
  const adminU = await mk('admin');
  const editorU = await mk('editor');
  const reporterU = await mk('reporter');
  const reporter2U = await mk('reporter', 'reporter2');
  const contribU = await mk('contributor');

  const contrib = client('contributor');
  const cLogin = await contrib.login(contribU.email, pw);
  check('contributor cannot sign in to the dashboard (403)', cLogin.status === 403, cLogin.json);

  const admin = client('admin');
  const editor = client('editor');
  const reporter = client('reporter');
  const reporter2 = client('reporter2');
  await admin.login(adminU.email, pw);
  await editor.login(editorU.email, pw);
  await reporter.login(reporterU.email, pw);
  const r2 = await reporter2.login(reporter2U.email, pw);
  check('reporter logs in with limited permissions', r2.status === 200 && !r2.json?.data?.permissions?.includes('articles.publish'), r2.json?.data?.permissions);

  const adminMakesSuper = await admin.call('POST', '/api/users', { body: { name: 'Xx One', email: `x1.${u}@test.local`, password: pw, role: 'super_admin' } });
  check('admin cannot create a super admin (403)', adminMakesSuper.status === 403, adminMakesSuper.json);
  const adminMakesAdmin = await admin.call('POST', '/api/users', { body: { name: 'Xx Two', email: `x2.${u}@test.local`, password: pw, role: 'admin' } });
  check('admin cannot create another admin (403)', adminMakesAdmin.status === 403, adminMakesAdmin.json);
  const adminMakesReporter = await admin.call('POST', '/api/users', { body: { name: 'Rep Three', email: `rep3.${u}@test.local`, password: pw, role: 'reporter' } });
  check('admin can create a reporter', adminMakesReporter.status === 201, adminMakesReporter.json);
  const editorUsers = await editor.call('GET', '/api/users');
  check('editor cannot list employees (403)', editorUsers.status === 403, editorUsers.status);
  const editorSettings = await editor.call('PUT', '/api/settings', { body: { siteName: 'Hacked' } });
  check('editor cannot change website settings (403)', editorSettings.status === 403, editorSettings.status);
  const lastSuper = await sa.call('PUT', `/api/users/${login.json.data.user._id}`, { body: { isActive: false } });
  check('cannot deactivate yourself', lastSuper.status === 400, lastSuper.json);

  const custom = await sa.call('POST', '/api/roles', { body: { key: `desk_${u}`.replace(/[^a-z0-9_]/g, ''), name: 'स्पोर्ट्स डेस्क', level: 50, permissions: ['articles.create', 'articles.publish', 'articles.approve', 'media.upload', 'dashboard.access'] } });
  check('custom role created', custom.status === 201, custom.json);
  check('admin-only permissions stripped from a lower-level custom role', custom.json?.data && !custom.json.data.permissions.includes('articles.publish') && !custom.json.data.permissions.includes('articles.approve'), custom.json?.data?.permissions);
  const sysEdit = await sa.call('PUT', `/api/roles/${roles.json.data.find((r) => r.key === 'editor')._id}`, { body: { permissions: ['articles.publish'] } });
  check('built-in roles cannot be edited (400)', sysEdit.status === 400, sysEdit.json);

  const cats = await sa.call('GET', '/api/categories');
  const bhopal = cats.json?.data?.find((c) => c.slug === 'bhopal');
  const mp = cats.json?.data?.find((c) => c.slug === 'madhya-pradesh');

  /* ------------------------------------------------------------------ */
  console.log('\n[editorial workflow]');
  const created = await reporter.call('POST', '/api/articles', { body: { title: `रिपोर्टर की खबर ${u}: नई बस सेवा`, category: bhopal._id, content: doc(BODY) } });
  const art = created.json?.data;
  check('reporter creates a draft', created.status === 201 && art?.status === 'draft', created.json);

  const otherDraft = await reporter2.call('POST', '/api/articles', { body: { title: `दूसरे रिपोर्टर की खबर ${u}`, category: mp._id, content: doc(BODY) } });
  const list = await reporter.call('GET', '/api/articles/admin/list?limit=100');
  check('reporter sees only own articles', list.json?.data?.every((a) => String(a.createdBy?._id || a.createdBy) === reporterU.id), list.json?.data?.map((a) => a.createdBy));
  const peek = await reporter.call('GET', `/api/articles/admin/${otherDraft.json?.data?._id}`);
  check("reporter cannot open another reporter's article (404)", peek.status === 404, peek.status);
  const editOther = await reporter.call('PUT', `/api/articles/${otherDraft.json?.data?._id}`, { body: { subtitle: 'x' } });
  check("reporter cannot edit another reporter's article (403)", editOther.status === 403, editOther.json);

  const repPublish = await reporter.call('POST', `/api/articles/${art._id}/publish`, { body: {} });
  check('reporter cannot publish (403)', repPublish.status === 403, repPublish.status);
  const repApprove = await reporter.call('POST', `/api/articles/${art._id}/approve`, { body: {} });
  check('reporter cannot approve (403)', repApprove.status === 403, repApprove.status);

  const submitted = await reporter.call('POST', `/api/articles/${art._id}/submit`, { body: { note: 'कृपया देखें' } });
  check('reporter submits for review', submitted.json?.data?.status === 'submitted', submitted.json);
  const locked = await reporter.call('PUT', `/api/articles/${art._id}`, { body: { subtitle: 'बदलाव' } });
  check('reporter cannot edit while under review (409)', locked.status === 409 && locked.json?.error?.code === 'LOCKED_FOR_REVIEW', locked.json);

  const queue = await editor.call('GET', '/api/articles/admin/list?queue=review&limit=100');
  check('article appears in editor review queue', queue.json?.data?.some((a) => a._id === art._id));
  const edNotif = await editor.call('GET', '/api/notifications');
  check('editor notified of submission', edNotif.json?.data?.items?.some((n) => n.type === 'article.submitted' && String(n.article) === art._id), edNotif.json?.data?.items?.map((n) => n.type));
  check('staff notification title is English', edNotif.json?.data?.items?.some((n) => n.type === 'article.submitted' && n.title === 'New article submitted for review'), edNotif.json?.data?.items?.map((n) => n.title));

  const startRev = await editor.call('POST', `/api/articles/${art._id}/start-review`, { body: {} });
  check('editor starts review', startRev.json?.data?.status === 'under_review', startRev.json);
  const noReason = await editor.call('POST', `/api/articles/${art._id}/request-changes`, { body: { reason: '' } });
  check('request changes requires a reason (400)', noReason.status === 400, noReason.json);
  check('staff validation messages are English', noDevanagari(noReason.json?.error) && noReason.json?.error?.message === 'Please correct the errors in the form', noReason.json?.error);
  const changes = await editor.call('POST', `/api/articles/${art._id}/request-changes`, { body: { reason: 'स्रोत का नाम जोड़ें' } });
  check('editor requests changes', changes.json?.data?.status === 'changes_requested' && changes.json?.data?.workflow?.feedback === 'स्रोत का नाम जोड़ें', changes.json);
  const repNotif = await reporter.call('GET', '/api/notifications');
  check('reporter notified about requested changes', repNotif.json?.data?.items?.some((n) => n.type === 'article.changes_requested'), repNotif.json?.data?.items?.map((n) => n.type));
  check('reporter notification title is English', repNotif.json?.data?.items?.some((n) => n.type === 'article.changes_requested' && n.title === 'Changes requested on your article'), repNotif.json?.data?.items?.map((n) => n.title));

  const fixed = await reporter.call('PUT', `/api/articles/${art._id}`, { body: { subtitle: 'नगर निगम के अनुसार' } });
  check('reporter edits after changes requested', fixed.status === 200, fixed.json);
  const resub = await reporter.call('POST', `/api/articles/${art._id}/submit`, { body: {} });
  check('reporter resubmits', resub.json?.data?.status === 'submitted', resub.json);

  const edApprove = await editor.call('POST', `/api/articles/${art._id}/editor-approve`, { body: { note: 'ठीक है' } });
  check('editor approves → editor_approved', edApprove.json?.data?.status === 'editor_approved', edApprove.json);
  const edFinal = await editor.call('POST', `/api/articles/${art._id}/approve`, { body: {} });
  check('editor cannot give final approval (403)', edFinal.status === 403, edFinal.status);
  const edPublish = await editor.call('POST', `/api/articles/${art._id}/publish`, { body: {} });
  check('editor cannot publish (403)', edPublish.status === 403, edPublish.status);

  const approval = await admin.call('GET', '/api/articles/admin/list?queue=approval&limit=100');
  check('article in admin approval queue', approval.json?.data?.some((a) => a._id === art._id));
  const finalOk = await admin.call('POST', `/api/articles/${art._id}/approve`, { body: {} });
  check('admin gives final approval', finalOk.json?.data?.status === 'admin_approved', finalOk.json);
  const editApproved = await editor.call('PUT', `/api/articles/${art._id}`, { body: { subtitle: 'चुपके से बदलाव' } });
  check('editor cannot edit an approved article (403)', editApproved.status === 403, editApproved.json);
  const pub = await admin.call('POST', `/api/articles/${art._id}/publish`, { body: {} });
  check('admin publishes', pub.json?.data?.status === 'published' && Boolean(pub.json?.data?.workflow?.publishedBy), pub.json);

  const hist = await reporter.call('GET', `/api/articles/admin/${art._id}/history`);
  const actions = (hist.json?.data || []).map((h) => h.action).reverse();
  const expected = ['created', 'submitted', 'review_started', 'changes_requested', 'edited', 'submitted', 'editor_approved', 'admin_approved', 'published'];
  check('history records every step in order', JSON.stringify(actions) === JSON.stringify(expected), actions);
  check('history has actor names', (hist.json?.data || []).every((h) => h.actorName));

  // Reject + resubmit path
  const art2 = (await reporter.call('POST', '/api/articles', { body: { title: `अस्वीकृति परीक्षण ${u}`, category: mp._id, content: doc(BODY) } })).json?.data;
  await reporter.call('POST', `/api/articles/${art2._id}/submit`, { body: {} });
  const rej = await editor.call('POST', `/api/articles/${art2._id}/reject`, { body: { reason: 'तथ्य अपुष्ट हैं' } });
  check('editor rejects with reason', rej.json?.data?.status === 'rejected', rej.json);
  const reEdit = await reporter.call('PUT', `/api/articles/${art2._id}`, { body: { subtitle: 'सुधार' } });
  const reSub = await reporter.call('POST', `/api/articles/${art2._id}/submit`, { body: {} });
  check('rejected article can be edited and resubmitted', reEdit.status === 200 && reSub.json?.data?.status === 'submitted', reSub.json);

  // Admin can approve-and-publish own draft in one step (recorded as approval + publish)
  const own = (await admin.call('POST', '/api/articles', { body: { title: `एडमिन की सीधी खबर ${u}`, category: mp._id, content: doc(BODY) } })).json?.data;
  const direct = await admin.call('POST', `/api/articles/${own._id}/publish`, { body: {} });
  const ownHist = (await admin.call('GET', `/api/articles/admin/${own._id}/history`)).json?.data?.map((h) => h.action) || [];
  check('admin approve+publish in one step is recorded as both', direct.json?.data?.status === 'published' && ownHist.includes('admin_approved') && ownHist.includes('published'), ownHist);

  /* ------------------------------------------------------------------ */
  console.log('\n[translation]');
  const tr = await editor.call('POST', '/api/ai/translate', { body: { articleId: art._id } });
  check('AI translation saved as unreviewed draft', tr.status === 200 && tr.json?.data?.article?.en?.status === 'ai_draft', tr.json);
  const pubBefore = await sa.call('GET', `/api/articles/slug/${encodeURIComponent(art.slug)}`);
  check('unreviewed translation not public', pubBefore.json?.data?.article?.en?.status === 'ai_draft' && !pubBefore.json?.data?.article?.en?.title, pubBefore.json?.data?.article?.en);
  const repReview = await reporter.call('POST', `/api/articles/${art._id}/translation/review`, { body: {} });
  check('reporter cannot approve a translation (403)', repReview.status === 403, repReview.status);
  const reviewed = await admin.call('POST', `/api/articles/${art._id}/translation/review`, { body: {} });
  check('translation reviewed', reviewed.json?.data?.en?.status === 'reviewed', reviewed.json);
  const pubAfter = await sa.call('GET', `/api/articles/slug/${encodeURIComponent(art.slug)}`);
  check('reviewed translation is public', Boolean(pubAfter.json?.data?.article?.en?.title), pubAfter.json?.data?.article?.en);
  const enEdit = await admin.call('PUT', `/api/articles/${art._id}`, { body: { en: { title: 'Edited English headline for the test' } } });
  check('editing the translation resets it to draft', enEdit.json?.data?.en?.status === 'draft', enEdit.json?.data?.en);
  await admin.call('POST', `/api/articles/${art._id}/translation/review`, { body: {} });

  /* ------------------------------------------------------------------ */
  console.log('\n[public news submissions]');
  const anon = client('public');
  const form = (fields) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    return fd;
  };
  const base = {
    name: 'राम कुमार',
    mobile: '9876543210',
    email: `reader.${u}@test.local`,
    category: bhopal._id,
    district: 'भोपाल',
    sourceInfo: 'मैं स्वयं मौके पर मौजूद था',
    consent: 'true',
    startedAt: String(Date.now() - 60_000),
  };
  const s1 = await anon.call('POST', '/api/submissions', { form: form({ ...base, headline: `कॉलोनी में पानी की समस्या ${u}`, description: 'हमारी कॉलोनी में पिछले पाँच दिनों से नल में पानी नहीं आ रहा है। लोग टैंकर पर निर्भर हैं और शिकायत के बाद भी कोई सुनवाई नहीं हुई।' }) });
  check('public submission accepted with tracking code + token', s1.status === 201 && /^KL[A-Z0-9]{8}$/.test(s1.json?.data?.trackingCode) && s1.json?.data?.trackingToken?.length >= 20, s1.json);
  const noConsent = await anon.call('POST', '/api/submissions', { form: form({ ...base, consent: 'false', headline: 'बिना सहमति की खबर परीक्षण', description: 'x'.repeat(60) }) });
  check('submission without consent rejected (400)', noConsent.status === 400, noConsent.json);
  const badMobile = await anon.call('POST', '/api/submissions', { form: form({ ...base, mobile: '12345', headline: 'गलत मोबाइल परीक्षण खबर', description: 'x'.repeat(60) }) });
  check('invalid mobile rejected (400)', badMobile.status === 400, badMobile.json);
  check('public validation error is Hindi by default', badMobile.json?.error?.message === 'कृपया फ़ॉर्म की त्रुटियाँ ठीक करें' && badMobile.json?.error?.details?.some((d) => d.message === 'मान्य 10 अंकों का मोबाइल नंबर दें'), badMobile.json?.error);
  // Tracking lookups use a separate (larger) limiter, so the submission limiter is not exhausted here.
  const badTrackHi = await anon.call('GET', '/api/submissions/track?code=XX1&token=short');
  check('public tracking validation error is Hindi by default', badTrackHi.status === 400 && badTrackHi.json?.error?.message === 'अमान्य क्वेरी' && badTrackHi.json?.error?.details?.some((d) => d.message === 'अमान्य ट्रैकिंग कोड'), badTrackHi.json?.error);
  const badTrackEn = await anon.call('GET', '/api/submissions/track?code=XX1&token=short', { headers: { 'X-Client-Lang': 'en' } });
  check('public tracking validation error is English with X-Client-Lang: en', badTrackEn.status === 400 && badTrackEn.json?.error?.message === 'Invalid query' && badTrackEn.json?.error?.details?.some((d) => d.message === 'Invalid tracking code') && noDevanagari(badTrackEn.json?.error), badTrackEn.json?.error);
  const wrongTokenEn = await anon.call('GET', `/api/submissions/track?code=${s1.json?.data?.trackingCode}&token=${'x'.repeat(32)}`, { headers: { 'X-Client-Lang': 'en' } });
  check('public service error is English with X-Client-Lang: en', wrongTokenEn.status === 404 && wrongTokenEn.json?.error?.message === 'Incorrect tracking code or token', wrongTokenEn.json?.error);
  const consentEn = await anon.call('GET', '/api/submissions/consent', { headers: { 'X-Client-Lang': 'en' } });
  check('submission consent text in English with X-Client-Lang: en', consentEn.status === 200 && consentEn.json?.data?.text?.startsWith('I confirm'), consentEn.json);
  const honeypot = await anon.call('POST', '/api/submissions', { form: form({ ...base, website: 'spam.example', headline: 'हनीपॉट परीक्षण खबर', description: 'y'.repeat(60) }) });
  const hpTrack = await anon.call('GET', `/api/submissions/track?code=${honeypot.json?.data?.trackingCode}&token=${honeypot.json?.data?.trackingToken}`);
  check('honeypot submission looks accepted but is not stored', honeypot.status === 201 && hpTrack.status === 404, hpTrack.status);

  const s2 = await anon.call('POST', '/api/submissions', { form: form({ ...base, headline: `RISKY नेता पर गंभीर आरोप ${u}`, description: 'RISKY स्थानीय नेता ने करोड़ों का घोटाला किया है, सब जानते हैं। इसका कोई दस्तावेज़ नहीं है पर यह सच है, तुरंत छापें।' }) });
  check('second submission accepted', s2.status === 201, s2.json);

  // Wait for AI screening of both submissions (asynchronous) instead of a fixed delay.
  const screened = async (code, token) => (await anon.call('GET', `/api/submissions/track?code=${code}&token=${token}`)).json?.data?.status !== 'ai_pending';
  await pollUntil(async () => (await screened(s1.json.data.trackingCode, s1.json.data.trackingToken)) && (await screened(s2.json.data.trackingCode, s2.json.data.trackingToken)));
  const wrongToken = await anon.call('GET', `/api/submissions/track?code=${s1.json.data.trackingCode}&token=${'x'.repeat(32)}`);
  check('tracking with wrong token → 404', wrongToken.status === 404, wrongToken.status);
  const tracked = await anon.call('GET', `/api/submissions/track?code=${s1.json.data.trackingCode}&token=${s1.json.data.trackingToken}`);
  check('tracking shows status after screening', tracked.status === 200 && tracked.json?.data?.status === 'under_review', tracked.json);
  check('tracking response contains no personal/internal data', tracked.json && !('mobile' in tracked.json.data) && !('adminNotes' in tracked.json.data));

  const repSubs = await reporter.call('GET', '/api/submissions');
  check('reporter cannot see public submissions (403)', repSubs.status === 403, repSubs.status);
  const subList = await admin.call('GET', '/api/submissions?limit=50');
  const sub1 = subList.json?.data?.find((s) => s.trackingCode === s1.json.data.trackingCode);
  const sub2 = subList.json?.data?.find((s) => s.trackingCode === s2.json.data.trackingCode);
  check('admin sees both submissions in queue', Boolean(sub1 && sub2), subList.json?.data?.length);
  check('low-risk submission scored low', sub1?.riskLevel === 'low' && !sub1?.needsVerification, sub1);
  check('risky submission flagged for extra verification', sub2?.riskLevel === 'high' && sub2?.needsVerification === true, sub2);
  const detail = await admin.call('GET', `/api/submissions/${sub2._id}`);
  check('moderation report attached (AI engine, issues, warnings)', detail.json?.data?.moderation?.engine === 'ai' && detail.json.data.moderation.issues.length > 0 && detail.json.data.moderation.verificationWarnings.length > 0, detail.json?.data?.moderation);

  const edApproveSub = await editor.call('POST', `/api/submissions/${sub1._id}/approve`, { body: {} });
  check('editor (view only) cannot approve submissions (403)', edApproveSub.status === 403, edApproveSub.status);
  const riskyNoVerify = await admin.call('POST', `/api/submissions/${sub2._id}/approve`, { body: {} });
  check('high-risk approval needs explicit verification (409)', riskyNoVerify.status === 409 && riskyNoVerify.json?.error?.code === 'VERIFICATION_REQUIRED', riskyNoVerify.json);
  const rejectRisky = await admin.call('POST', `/api/submissions/${sub2._id}/reject`, { body: { reason: 'अपुष्ट आरोप' } });
  check('admin rejects risky submission', rejectRisky.json?.data?.status === 'rejected', rejectRisky.json);

  const askChanges = await admin.call('POST', `/api/submissions/${sub1._id}/request-changes`, { body: { message: 'कृपया नगर निगम को की गई शिकायत की तारीख बताएं' } });
  check('admin requests corrections from reader', askChanges.json?.data?.status === 'changes_required', askChanges.json);
  const trackChanges = await anon.call('GET', `/api/submissions/track?code=${s1.json.data.trackingCode}&token=${s1.json.data.trackingToken}`);
  check('reader sees the correction request', trackChanges.json?.data?.canResubmit === true && trackChanges.json?.data?.publicMessage.includes('शिकायत'), trackChanges.json);
  const resubmit = await anon.call('POST', '/api/submissions/track/resubmit', {
    body: { code: s1.json.data.trackingCode, token: s1.json.data.trackingToken, description: 'हमारी कॉलोनी में पिछले पाँच दिनों से पानी नहीं आ रहा है। 10 तारीख को नगर निगम में लिखित शिकायत दी गई थी, जिसकी रसीद मेरे पास है।', links: [] },
  });
  check('reader resubmits corrections', resubmit.status === 200 && resubmit.json?.data?.status === 'ai_pending', resubmit.json);
  await pollUntil(() => screened(s1.json.data.trackingCode, s1.json.data.trackingToken));
  const approveSub = await admin.call('POST', `/api/submissions/${sub1._id}/approve`, { body: { note: 'जाँचा गया' } });
  check('admin approves submission after re-screening', approveSub.json?.data?.status === 'approved', approveSub.json);
  const convert = await admin.call('POST', `/api/submissions/${sub1._id}/convert`, { body: {} });
  const fromSub = convert.json?.data?.article;
  check('approved submission converted to a draft article', convert.status === 201 && fromSub?.status === 'draft' && String(fromSub?.sourceSubmission) === sub1._id, convert.json);
  const twice = await admin.call('POST', `/api/submissions/${sub1._id}/convert`, { body: {} });
  check('cannot convert twice (409)', twice.status === 409, twice.json);
  await admin.call('POST', `/api/articles/${fromSub._id}/publish`, { body: {} });
  const finalTrack = await anon.call('GET', `/api/submissions/track?code=${s1.json.data.trackingCode}&token=${s1.json.data.trackingToken}`);
  check('submission becomes "published" when its article is published', finalTrack.json?.data?.status === 'published', finalTrack.json?.data?.status);
  const readerMails = (await emails()).filter((m) => m.to?.[0] === `reader.${u}@test.local`);
  check('reader received status emails', readerMails.length >= 3, readerMails.map((m) => m.subject));

  /* ------------------------------------------------------------------ */
  console.log('\n[analytics & reports]');
  const viewer = client('viewer');
  const track = (c, extra = {}, headers = {}) =>
    c.call('POST', '/api/analytics/track', { body: { path: `/hi/news/${art.slug}`, articleId: art._id, visitorId: `visitor-${u}-aaaaaaaaaa`, lang: 'hi', ...extra }, headers, csrf: false });
  const before = (await admin.call('GET', `/api/analytics/articles/stats?ids=${art._id}`)).json?.data?.[art._id]?.totalViews ?? 0;
  check('view beacon accepted (204)', (await track(viewer)).status === 204);
  await track(viewer); // immediate repeat: deduplicated
  await track(viewer, { visitorId: `visitor-${u}-bbbbbbbbbb` }); // second visitor
  await track(viewer, { visitorId: `visitor-${u}-cccccccccc` }, { 'User-Agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' }); // bot
  await track(admin, { visitorId: `visitor-${u}-dddddddddd` }); // staff session
  await viewer.call('POST', '/api/analytics/track', { body: { path: '/hi', visitorId: `visitor-${u}-aaaaaaaaaa` }, csrf: false });
  const stats = (await admin.call('GET', `/api/analytics/articles/stats?ids=${art._id}`)).json?.data?.[art._id];
  check('counts 2 views: repeat, bot and staff traffic excluded', stats?.totalViews - before === 2, { before, stats });
  check('unique visitors and today/week/month windows reported', stats?.uniqueVisitors >= 2 && stats?.viewsToday >= 2 && stats?.viewsThisWeek >= 2 && stats?.viewsThisMonth >= 2 && Boolean(stats?.lastViewedAt), stats);

  for (const range of ['today', 'yesterday', 'last7', 'this_week', 'this_month', 'last_month']) {
    const r = await admin.call('GET', `/api/reports/summary?range=${range}`);
    check(`report "${range}" responds`, r.status === 200 && typeof r.json?.data?.totals?.pageViews === 'number', r.json);
  }
  const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const summary = await admin.call('GET', `/api/reports/summary?range=custom&from=${today}&to=${today}`);
  check('custom range: page views, visitors, top article', summary.json?.data?.totals?.pageViews >= 3 && summary.json?.data?.totals?.uniqueVisitors >= 2 && summary.json?.data?.topArticles?.[0]?._id === art._id, summary.json?.data?.totals);
  check('report includes categories, employees, least viewed, weekly, monthly', ['topCategories', 'employees', 'leastViewed', 'weekly', 'monthly', 'daily'].every((k) => Array.isArray(summary.json?.data?.[k])));
  check('employee report credits the reporter', summary.json?.data?.employees?.some((e) => e.userId === reporterU.id && e.views >= 2), summary.json?.data?.employees);
  const badRange = await admin.call('GET', '/api/reports/summary?range=custom&from=2025-02-10&to=2025-01-01');
  check('invalid custom range rejected (400)', badRange.status === 400, badRange.json);
  const csv = await admin.call('GET', `/api/reports/export?type=articles&range=custom&from=${today}&to=${today}`);
  check('CSV export', csv.status === 200 && /text\/csv/.test(csv.headers.get('content-type')) && csv.text.includes('Title,Slug'), csv.text.slice(0, 80));
  const edCsv = await editor.call('GET', '/api/reports/export?type=daily&range=last7');
  check('editor can view but not export reports (403)', edCsv.status === 403, edCsv.status);
  const repReports = await reporter.call('GET', '/api/reports/summary');
  check('reporter cannot view reports (403)', repReports.status === 403, repReports.status);

  const dashRep = await reporter.call('GET', '/api/dashboard');
  check('reporter dashboard scoped to own articles', dashRep.json?.data?.scope === 'mine' && dashRep.json?.data?.totals?.publicSubmissions === null, dashRep.json?.data?.totals);
  const dashAdmin = await admin.call('GET', '/api/dashboard');
  check('admin dashboard shows totals + trend', dashAdmin.json?.data?.scope === 'all' && Array.isArray(dashAdmin.json?.data?.viewsTrend) && typeof dashAdmin.json?.data?.totals?.newsletterSubscribers === 'number', dashAdmin.json?.data?.totals);

  /* ------------------------------------------------------------------ */
  console.log('\n[newsletter]');
  const reader = client('reader');
  const subEmail = `subscriber.${u}@test.local`;
  const noConsentSub = await reader.call('POST', '/api/newsletter/subscribe', { body: { email: subEmail }, csrf: false });
  check('subscribe without consent rejected (400)', noConsentSub.status === 400, noConsentSub.json);
  const subRes = await reader.call('POST', '/api/newsletter/subscribe', { body: { email: subEmail, consent: true, categories: [bhopal._id] }, csrf: false });
  check('subscribe → confirmation sent', subRes.status === 200 && subRes.json?.data?.status === 'confirmation_sent', subRes.json);
  const confirmMail = (await emails()).filter((m) => m.to?.[0] === subEmail).at(-1);
  const token = confirmMail?.html?.match(/token=([A-Za-z0-9_-]+)/)?.[1];
  check('confirmation email contains a token link', Boolean(token), confirmMail?.subject);
  const pendingList = await admin.call('GET', `/api/newsletter/subscribers?q=${encodeURIComponent(subEmail)}`);
  check('subscriber pending until confirmed', pendingList.json?.data?.[0]?.status === 'pending', pendingList.json?.data);
  const conf = await reader.call('POST', '/api/newsletter/confirm', { body: { token }, csrf: false });
  check('confirm → active', conf.json?.data?.status === 'active', conf.json);
  const countBefore = (await emails()).length;
  const dup = await reader.call('POST', '/api/newsletter/subscribe', { body: { email: subEmail, consent: true }, csrf: false });
  check('duplicate subscription: same answer, no new email', dup.json?.data?.status === 'confirmation_sent' && (await emails()).length === countBefore, dup.json);

  const repNl = await reporter.call('GET', '/api/newsletter/subscribers');
  check('reporter cannot manage newsletter (403)', repNl.status === 403, repNl.status);
  const camp = await admin.call('POST', '/api/newsletter/campaigns', { body: { subject: `आज की खबरें ${u}`, intro: 'नमस्ते, आज की प्रमुख खबरें।', articles: [art._id], categories: [bhopal._id] } });
  check('campaign draft created', camp.status === 201 && camp.json?.data?.status === 'draft', camp.json);
  const prev = await admin.call('GET', `/api/newsletter/campaigns/${camp.json.data._id}/preview`);
  check('preview renders article + unsubscribe link, audience counted', prev.json?.data?.html?.includes(art.title) && prev.json.data.html.includes('unsubscribe') && prev.json.data.audience >= 1, prev.json?.data?.audience);
  const testMail = await admin.call('POST', `/api/newsletter/campaigns/${camp.json.data._id}/test`, { body: { to: `editor.desk.${u}@test.local` } });
  check('test email sent', testMail.json?.data?.sent === true, testMail.json);
  const send = await admin.call('POST', `/api/newsletter/campaigns/${camp.json.data._id}/send`, { body: {} });
  check('campaign sending started', send.json?.data?.status === 'sending', send.json);
  const sendAgain = await admin.call('POST', `/api/newsletter/campaigns/${camp.json.data._id}/send`, { body: {} });
  check('cannot send the same campaign twice (409)', sendAgain.status === 409, sendAgain.json);
  await pollUntil(async () => (await admin.call('GET', `/api/newsletter/campaigns/${camp.json.data._id}`)).json?.data?.status === 'sent');
  const sent = await admin.call('GET', `/api/newsletter/campaigns/${camp.json.data._id}`);
  check('campaign delivered with stats', sent.json?.data?.status === 'sent' && sent.json.data.stats.accepted >= 1, sent.json?.data);
  const delivered = (await emails()).filter((m) => m.to?.[0] === subEmail && m.subject === `आज की खबरें ${u}`).at(-1);
  check('delivered email has one-click List-Unsubscribe headers', Boolean(delivered?.headers?.['List-Unsubscribe']) && delivered.headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click', delivered?.headers);
  const unsubUrl = delivered?.html?.match(/newsletter\/unsubscribe\?u=([a-f0-9]{24})&amp;s=([A-Za-z0-9_-]+)/);
  const badSig = await reader.call('POST', '/api/newsletter/unsubscribe', { body: { u: unsubUrl?.[1], s: 'forged-signature-123' }, csrf: false });
  check('forged unsubscribe signature rejected (400)', badSig.status === 400, badSig.json);
  const unsub = await reader.call('POST', '/api/newsletter/unsubscribe', { body: { u: unsubUrl?.[1], s: unsubUrl?.[2] }, csrf: false });
  check('unsubscribe via signed link', unsub.json?.data?.status === 'unsubscribed', unsub.json);
  const camp2 = await admin.call('POST', '/api/newsletter/campaigns', { body: { subject: `दूसरा ${u}`, intro: 'परीक्षण', categories: [bhopal._id] } });
  const allGone = await admin.call('GET', `/api/newsletter/audience?categories=${bhopal._id}`);
  const send2 = await admin.call('POST', `/api/newsletter/campaigns/${camp2.json.data._id}/send`, { body: {} });
  check('unsubscribed address never receives campaigns', !(await emails()).some((m) => m.to?.[0] === subEmail && m.subject === `दूसरा ${u}`) && (send2.status === 400 || allGone.json?.data?.count >= 0), send2.json);
  const exp = await admin.call('GET', '/api/newsletter/subscribers/export');
  check('subscriber CSV export', exp.status === 200 && exp.text.includes(subEmail), exp.status);

  /* ------------------------------------------------------------------ */
  console.log('\n[security]');
  const forgedOrigin = await admin.call('POST', '/api/articles', { body: { title: 'origin test खबर', category: mp._id }, headers: { Origin: 'https://evil.example' } });
  check('state change from a foreign origin rejected (403)', forgedOrigin.status === 403, forgedOrigin.json);
  const deact = await sa.call('PUT', `/api/users/${reporter2U.id}`, { body: { isActive: false } });
  const afterDeact = await reporter2.call('GET', '/api/auth/me');
  check('deactivated user is logged out immediately (401)', deact.status === 200 && afterDeact.status === 401, afterDeact.status);
  const roleChange = await sa.call('PUT', `/api/users/${reporterU.id}`, { body: { role: 'editor' } });
  const afterRole = await reporter.call('GET', '/api/auth/me');
  check('role change forces a fresh login (401)', roleChange.status === 200 && afterRole.status === 401, afterRole.status);
  const audit = await sa.call('GET', '/api/reports/audit');
  check('audit log records user/role/report actions', ['user.create', 'role.create', 'report.export', 'newsletter.send'].every((a) => audit.json?.data?.some((x) => x.action === a)), audit.json?.data?.map((x) => x.action));

  check('audit log is paginated', audit.json?.meta?.pagination?.page === 1 && audit.json.meta.pagination.total >= audit.json.data.length, audit.json?.meta);
  const auditFiltered = await sa.call('GET', '/api/reports/audit?action=user.&limit=5');
  check('audit log filters by action prefix', auditFiltered.status === 200 && auditFiltered.json.data.length > 0 && auditFiltered.json.data.every((x) => x.action.startsWith('user.')), auditFiltered.json?.data?.map((x) => x.action));
  const auditForbidden = await editor.call('GET', '/api/reports/audit');
  check('audit log requires system.manage (403 for editor)', auditForbidden.status === 403, auditForbidden.status);
  const notifPage = await editor.call('GET', '/api/notifications?page=1&limit=2');
  check('notifications are paginated with unread count', notifPage.status === 200 && Array.isArray(notifPage.json.data.items) && notifPage.json.data.items.length <= 2 && typeof notifPage.json.data.unread === 'number' && notifPage.json.meta?.pagination?.limit === 2, notifPage.json?.meta);
  const dashAll = await sa.call('GET', '/api/dashboard');
  const dd = dashAll.json?.data;
  check('dashboard has employees, recent, most viewed and latest submissions', typeof dd?.totals?.totalEmployees === 'number' && Array.isArray(dd.recentArticles) && Array.isArray(dd.mostViewed) && Array.isArray(dd.latestSubmissions), dd && Object.keys(dd));
  const dashEditor = await editor.call('GET', '/api/dashboard');
  check('dashboard hides employee count without users.view', dashEditor.json?.data?.totals?.totalEmployees == null, dashEditor.json?.data?.totals);

  /* ------------------------------------------------------------------ */
  const og = await admin.call('POST', '/api/articles', { body: { title: `ओजी शीर्षक जांच ${u}`, category: mp._id, socialTitle: 'Custom OG title', socialDescription: 'Custom OG description', en: { title: 'OG check', socialTitle: 'English OG title' } } });
  const ogGet = og.json?.data?._id ? await admin.call('GET', `/api/articles/admin/${og.json.data._id}`) : null;
  check('OG/social title saved (Hindi and English)', ogGet?.json?.data?.socialTitle === 'Custom OG title' && ogGet.json.data.en?.socialTitle === 'English OG title', ogGet?.json?.data && { socialTitle: ogGet.json.data.socialTitle, en: ogGet.json.data.en?.socialTitle, status: og.status });
  if (og.json?.data?._id) await sa.call('DELETE', `/api/articles/${og.json.data._id}`);

  /* ------------------------------------------------------------------ */
  console.log('\n[integrations, local uploads]');
  const integ = await editor.call('GET', '/api/settings/integrations');
  check('integrations status says what is configured, without secrets', integ.status === 200 && integ.json.data.images.provider === 'local' && integ.json.data.email.configured === true && Array.isArray(integ.json.data.ai.envVars) && !/stub-key/.test(integ.text), integ.json?.data);
  const anonInteg = await client('anon-integ').call('GET', '/api/settings/integrations');
  check('integrations status needs a session (401)', anonInteg.status === 401, anonInteg.status);
  const PNG_1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const upForm = new FormData();
  upForm.append('file', new Blob([PNG_1x1], { type: 'image/png' }), 'dot.png');
  upForm.append('alt', 'test dot');
  const up = await admin.call('POST', '/api/media', { form: upForm });
  check('image upload works without Cloudinary (local development store)', up.status === 201 && up.json?.data?.publicId?.startsWith('local:') && up.json.data.width === 1 && up.json.data.height === 1, up.json);
  const upUrl = up.json?.data?.url || '';
  const served = upUrl ? await fetch(upUrl) : null;
  check('local upload is served with image type, nosniff and a locked-down CSP', served?.status === 200 && served.headers.get('content-type') === 'image/png' && served.headers.get('x-content-type-options') === 'nosniff' && /default-src 'none'/.test(served.headers.get('content-security-policy') || ''), served && [served.status, served.headers.get('content-type')]);
  const traversal = await fetch(`${API}/uploads/..%2F..%2Fpackage.json`);
  check('path traversal under /uploads is refused', traversal.status === 404 || traversal.status === 400 || traversal.status === 403, traversal.status);
  const svgForm = new FormData();
  svgForm.append('file', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: 'image/png' }), 'x.png');
  const svgUp = await admin.call('POST', '/api/media', { form: svgForm });
  check('SVG disguised as PNG is rejected by the signature check (400)', svgUp.status === 400, svgUp.json);
  if (up.json?.data?._id) {
    const del = await admin.call('DELETE', `/api/media/${up.json.data._id}`);
    const gone = await fetch(upUrl);
    check('deleting local media removes the file', del.status === 200 && gone.status === 404, [del.status, gone.status]);
  }

  /* ------------------------------------------------------------------ */
  console.log('\n[assign, my articles, time zones]');
  const rep4U = await mk('reporter', 'rep4');
  const rep4 = client('rep4');
  await rep4.login(rep4U.email, pw);
  const asg = await admin.call('POST', '/api/articles', { body: { title: `सौंपी गई खबर ${u}`, category: mp._id, content: doc(BODY) } });
  const asgId = asg.json?.data?._id;
  const asgByEditor = await editor.call('POST', `/api/articles/${asgId}/assign`, { body: { userId: rep4U.id } });
  check('editor cannot assign articles (403)', asgByEditor.status === 403, asgByEditor.status);
  const asgBad = await admin.call('POST', `/api/articles/${asgId}/assign`, { body: { userId: contribU.id } });
  check('cannot assign to a role that cannot write (400)', asgBad.status === 400, asgBad.json);
  const asgOk = await admin.call('POST', `/api/articles/${asgId}/assign`, { body: { userId: rep4U.id, note: 'कृपया पूरा करें' } });
  check('admin assigns an article to a reporter', asgOk.status === 200 && String(asgOk.json?.data?.createdBy?._id || asgOk.json?.data?.createdBy) === rep4U.id && asgOk.json.data.status === 'draft', asgOk.json?.data?.createdBy);
  const repEdit = await rep4.call('PUT', `/api/articles/${asgId}`, { body: { subtitle: 'रिपोर्टर ने जोड़ा' } });
  check('assignee can now edit it', repEdit.status === 200, repEdit.json);
  const repNotes = await rep4.call('GET', '/api/notifications?limit=5');
  check('assignee is notified', repNotes.json?.data?.items?.some((n) => n.type === 'article.assigned'), repNotes.json?.data?.items?.map((n) => n.type));
  const asgHist = await admin.call('GET', `/api/articles/admin/${asgId}/history`);
  check('assignment recorded in history', asgHist.json?.data?.some((h) => h.action === 'assigned'), asgHist.json?.data?.map((h) => h.action));
  const asgAgain = await admin.call('POST', `/api/articles/${asgId}/assign`, { body: { userId: rep4U.id } });
  check('assigning to the same person again is a conflict (409)', asgAgain.status === 409, asgAgain.status);
  const mineDrafts = await rep4.call('GET', '/api/articles/admin/list?queue=mine&group=drafts');
  check('My Articles: drafts section lists only own drafts, with section counts', mineDrafts.status === 200 && mineDrafts.json.data.every((a) => a.status === 'draft') && typeof mineDrafts.json.meta?.groups?.drafts === 'number' && mineDrafts.json.meta.groups.all >= mineDrafts.json.meta.groups.drafts, mineDrafts.json?.meta?.groups);
  const minePending = await rep4.call('GET', '/api/articles/admin/list?group=pending');
  check('My Articles: pending section holds only submitted/under review', minePending.status === 200 && minePending.json.data.every((a) => ['submitted', 'under_review'].includes(a.status)), minePending.json?.data?.map((a) => a.status));
  const badGroup = await rep4.call('GET', '/api/articles/admin/list?group=everything');
  check('unknown section rejected (400)', badGroup.status === 400, badGroup.status);
  // Schedule given in another time zone arrives as UTC and is stored exactly.
  const tzArt = await admin.call('POST', '/api/articles', { body: { title: `समय क्षेत्र जांच ${u}`, category: mp._id, content: doc(BODY) } });
  const tzId = tzArt.json?.data?._id;
  const when = new Date(Date.now() + 3 * 86400_000);
  when.setUTCSeconds(0, 0);
  const tzSched = await admin.call('POST', `/api/articles/${tzId}/schedule`, { body: { scheduledAt: when.toISOString() } });
  check('schedule sent as UTC (any time zone) is stored exactly', tzSched.status === 200 && new Date(tzSched.json?.data?.scheduledAt).getTime() === when.getTime(), [tzSched.status, tzSched.json?.data?.scheduledAt, when.toISOString()]);
  if (tzId) {
    await admin.call('POST', `/api/articles/${tzId}/unschedule`, { body: {} });
    await sa.call('DELETE', `/api/articles/${tzId}`);
  }
  if (asgId) await sa.call('DELETE', `/api/articles/${asgId}`);

  console.log('\n[test data guard]');
  if (process.env.E2E_MONGO_URI) {
    const { MongoClient, ObjectId } = await import('mongodb');
    const mongo = new MongoClient(process.env.E2E_MONGO_URI);
    await mongo.connect();
    const db = mongo.db();
    const td = await admin.call('POST', '/api/articles', { body: { title: `टेस्ट डेटा गार्ड ${u}`, content: '<p>परीक्षण सामग्री जो प्रकाशित नहीं होनी चाहिए। यह केवल जांच के लिए है।</p>', category: mp._id } });
    const tdId = td.json?.data?._id;
    await db.collection('articles').updateOne({ _id: new ObjectId(tdId) }, { $set: { isTestData: true, status: 'admin_approved', 'workflow.adminApprovedAt': new Date() } });
    const tdPub = await admin.call('POST', `/api/articles/${tdId}/publish`, { body: {} });
    check('test-data article cannot be published (409 TEST_DATA)', tdPub.status === 409 && tdPub.json?.error?.code === 'TEST_DATA', tdPub.json);
    const tdSched = await admin.call('POST', `/api/articles/${tdId}/schedule`, { body: { scheduledAt: new Date(Date.now() + 86400_000).toISOString() } });
    check('test-data article cannot be scheduled (409)', tdSched.status === 409, tdSched.json);
    // A scheduled job that already exists for test data is skipped by the scheduler.
    await db.collection('articles').updateOne({ _id: new ObjectId(tdId) }, { $set: { status: 'scheduled', scheduledAt: new Date(Date.now() - 1000) } });
    await db.collection('scheduledjobs').insertOne({ article: new ObjectId(tdId), runAt: new Date(Date.now() - 1000), status: 'pending', attempts: 0, maxAttempts: 3, createdAt: new Date(), updatedAt: new Date() });
    await admin.call('POST', '/api/scheduler/run', { body: {} });
    const after = await db.collection('articles').findOne({ _id: new ObjectId(tdId) });
    check('scheduler never publishes test-data articles', after?.status === 'scheduled', after?.status);
    const pubList = await reader.call('GET', '/api/articles?limit=50');
    check('test-data article absent from public list', !pubList.json?.data?.some((a) => a._id === tdId), pubList.status);
    const before = (await admin.call('GET', `/api/newsletter/audience`)).json?.data?.count;
    await db.collection('newslettersubscribers').insertOne({ email: `seed-${u}@example.invalid`, status: 'active', categories: [], isTestData: true, createdAt: new Date(), updatedAt: new Date() });
    const afterCount = (await admin.call('GET', `/api/newsletter/audience`)).json?.data?.count;
    check('test-data subscribers excluded from campaign audience', typeof before === 'number' && afterCount === before, { before, afterCount });

    console.log('\n[scheduled publishing, controlled clock]');
    const sp = await admin.call('POST', '/api/articles', { body: { title: `अनुसूचित प्रकाशन जांच ${u}`, category: mp._id, content: doc(BODY) } });
    const spId = sp.json?.data?._id;
    await db.collection('articles').updateOne({ _id: new ObjectId(spId) }, { $set: { status: 'admin_approved', 'workflow.adminApprovedAt': new Date() } });
    const spSched = await admin.call('POST', `/api/articles/${spId}/schedule`, { body: { scheduledAt: new Date(Date.now() + 86400_000).toISOString() } });
    check('approved article scheduled for tomorrow', spSched.status === 200 && spSched.json?.data?.status === 'scheduled', spSched.json);
    const notYet = await reader.call('GET', `/api/articles/slug/${encodeURIComponent(sp.json?.data?.slug)}`);
    check('scheduled article is not public before its time (404)', notYet.status === 404, notYet.status);
    // Move the clock: make the job and article due now, then run the scheduler twice.
    const past = new Date(Date.now() - 5000);
    await db.collection('scheduledjobs').updateMany({ article: new ObjectId(spId), status: 'pending' }, { $set: { runAt: past } });
    await db.collection('articles').updateOne({ _id: new ObjectId(spId) }, { $set: { scheduledAt: past } });
    await admin.call('POST', '/api/scheduler/run', { body: {} });
    await admin.call('POST', '/api/scheduler/run', { body: {} });
    const spAfter = await db.collection('articles').findOne({ _id: new ObjectId(spId) });
    check('due scheduled article is published by the scheduler', spAfter?.status === 'published' && spAfter?.publishedAt, spAfter?.status);
    const spHist = await admin.call('GET', `/api/articles/admin/${spId}/history`);
    const pubEvents = (spHist.json?.data || []).filter((h) => /publish/.test(h.action) && !/unpublish/.test(h.action));
    check('published exactly once even when the scheduler runs twice', pubEvents.length === 1, (spHist.json?.data || []).map((h) => h.action));
    const spJobs = await db.collection('scheduledjobs').find({ article: new ObjectId(spId) }).toArray();
    check('scheduled job is closed, none left pending', spJobs.length > 0 && spJobs.every((j) => j.status !== 'pending'), spJobs.map((j) => j.status));
    const nowPublic = await reader.call('GET', `/api/articles/slug/${encodeURIComponent(spAfter?.slug)}`);
    check('scheduled article becomes public after publishing', nowPublic.status === 200, nowPublic.status);
    if (spId) await sa.call('DELETE', `/api/articles/${spId}`);

    console.log('\n[session token integrity]');
    if (process.env.E2E_JWT_SECRET) {
      const jwt = (await import('jsonwebtoken')).default;
      const me = await admin.call('GET', '/api/auth/me');
      const meId = me.json?.data?.user?._id || me.json?.data?._id || me.json?.data?.id || me.json?.data?.user?.id;
      const meDoc = await db.collection('users').findOne({ _id: new ObjectId(meId) });
      const ver = meDoc?.tokenVersion ?? 0;
      const callWith = (token) => fetch(`${API}/api/auth/me`, { headers: { Cookie: `kl_session=${token}`, Origin: ORIGIN, 'User-Agent': UA } });
      const good = jwt.sign({ sub: String(meId), ver }, process.env.E2E_JWT_SECRET, { algorithm: 'HS256', expiresIn: 60 });
      check('control: freshly signed token is accepted', (await callWith(good)).status === 200, meId);
      const expired = jwt.sign({ sub: String(meId), ver, iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 }, process.env.E2E_JWT_SECRET, { algorithm: 'HS256' });
      check('expired session token is refused (401)', (await callWith(expired)).status === 401);
      const wrongKey = jwt.sign({ sub: String(meId), ver }, 'some-other-secret-that-is-long-enough-000000', { algorithm: 'HS256', expiresIn: 60 });
      check('token signed with another key is refused (401)', (await callWith(wrongKey)).status === 401);
      const staleVer = jwt.sign({ sub: String(meId), ver: ver - 1 }, process.env.E2E_JWT_SECRET, { algorithm: 'HS256', expiresIn: 60 });
      check('token from before a logout-everywhere / password change (old version) is refused (401)', (await callWith(staleVer)).status === 401);
      const [h, p] = good.split('.');
      const noneAlg = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${p}.`;
      check('unsigned (alg none) token is refused (401)', (await callWith(noneAlg)).status === 401, h.length);
    } else {
      console.log('  (skipped: E2E_JWT_SECRET not set)');
    }
    await db.collection('scheduledjobs').deleteMany({ article: new ObjectId(tdId) });
    await db.collection('articles').deleteOne({ _id: new ObjectId(tdId) });
    await db.collection('newslettersubscribers').deleteOne({ email: `seed-${u}@example.invalid` });
    await mongo.close();
  } else {
    console.log('  (skipped: E2E_MONGO_URI not set)');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
