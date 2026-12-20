/**
 * Unit tests for the news automation building blocks (no database, no network).
 *   npm run test:news-unit
 */
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://127.0.0.1:1/unit-test-not-used';
process.env.JWT_SECRET ||= 'unit-test-secret-that-is-long-enough-123456';
delete process.env.NEWS_FETCH_ALLOW_PRIVATE_HOSTS;
// Zero-budget guard tests: a local stub stands in for OpenRouter (set before env is parsed).
const FREE_STUB_PORT = 5099;
process.env.OPENROUTER_API_KEY = 'unit-stub-key';
process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${FREE_STUB_PORT}/v1`;
process.env.OPENROUTER_MODEL = 'openai/gpt-4o-mini';
process.env.AI_FREE_ONLY = 'true';
process.env.OPENAI_API_KEY = 'unit-openai-key';
delete process.env.GEMINI_FREE_TIER;

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean, info?: unknown) {
  if (condition) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✘ ${name}`, info !== undefined ? JSON.stringify(info).slice(0, 300) : '');
  }
}
function throwsCode(fn: () => unknown, code: string) {
  try {
    fn();
    return false;
  } catch (e: any) {
    return e?.code === code;
  }
}

async function main() {
  const { isBlockedAddress, assertSafeUrl, parseRobots, robotsAllows, safeFetch } = await import('../src/services/newsAutomation/safeFetch');
  const { normalizeUrl, normalizeTitle, titleSimilarity, extractNumbers } = await import('../src/services/newsAutomation/dedupe');
  const { parseFeedXml, parseJsonApi, toPlainText } = await import('../src/services/newsAutomation/feedParser');
  const { detectSensitivity, precheckCluster } = await import('../src/services/newsAutomation/sensitivity');

  console.log('SSRF guard');
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', '2002:7f00:1::1', '224.0.0.1']) {
    check(`blocks ${ip}`, isBlockedAddress(ip));
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) check(`allows ${ip}`, !isBlockedAddress(ip));
  check('rejects localhost URL', throwsCode(() => assertSafeUrl('http://localhost/feed'), 'BLOCKED_HOST'));
  check('rejects metadata IP URL', throwsCode(() => assertSafeUrl('http://169.254.169.254/latest/meta-data'), 'BLOCKED_HOST'));
  check('rejects IPv6 loopback URL', throwsCode(() => assertSafeUrl('http://[::1]/x'), 'BLOCKED_HOST'));
  check('rejects decimal-encoded loopback (http://2130706433)', throwsCode(() => assertSafeUrl('http://2130706433/'), 'BLOCKED_HOST'));
  check('rejects non-standard port', throwsCode(() => assertSafeUrl('https://example.com:8443/feed'), 'BLOCKED_HOST'));
  check('rejects credentials in URL', throwsCode(() => assertSafeUrl('https://user:pw@example.com/feed'), 'INVALID_URL'));
  check('rejects file: scheme', throwsCode(() => assertSafeUrl('file:///etc/passwd'), 'INVALID_URL'));
  check('rejects single-label host', throwsCode(() => assertSafeUrl('http://intranet/feed'), 'BLOCKED_HOST'));
  check('accepts public https URL', assertSafeUrl('https://pib.gov.in/RssMain.aspx?ModId=6').hostname === 'pib.gov.in');
  // DNS resolution guard: a hostname that resolves to loopback must be refused at connect time.
  const viaDns = await safeFetch('http://localtest.me/').then(
    () => 'fetched',
    (e: any) => e?.code || 'error',
  );
  check('refuses hostname resolving to 127.0.0.1 (localtest.me) at connect time', viaDns === 'BLOCKED_HOST' || viaDns === 'NETWORK_ERROR', viaDns);

  console.log('URL normalisation');
  check('strips tracking params, www, fragment, trailing slash', normalizeUrl('http://www.ndtv.com/india-news/story-123/?utm_source=rss&utm_medium=x#top') === 'https://ndtv.com/india-news/story-123');
  check('keeps meaningful params sorted', normalizeUrl('https://site.in/a?b=2&a=1&fbclid=z') === 'https://site.in/a?a=1&b=2');
  check('AMP variant equals canonical', normalizeUrl('https://m.site.in/news/x/amp') === normalizeUrl('https://site.in/news/x'));

  console.log('Title similarity (Hindi & English)');
  const a = normalizeTitle('भोपाल में मुख्यमंत्री ने 250 करोड़ की जल परियोजना का शिलान्यास किया');
  const b = normalizeTitle('मुख्यमंत्री ने भोपाल में 250 करोड़ रुपये की जल परियोजना का किया शिलान्यास');
  const c = normalizeTitle('इंदौर में भारी बारिश से कई इलाकों में जलभराव');
  check('same Hindi story, reworded ≥ 0.55', titleSimilarity(a, b) >= 0.55, titleSimilarity(a, b));
  check('different Hindi story < 0.4', titleSimilarity(a, c) < 0.4, titleSimilarity(a, c));
  check('Devanagari digits normalised', normalizeTitle('२५० करोड़').includes('250'));
  const e1 = normalizeTitle('RBI keeps repo rate unchanged at 6.5% for the fifth time');
  const e2 = normalizeTitle('RBI holds repo rate at 6.5 per cent, fifth time in a row');
  check('same English story ≥ 0.55', titleSimilarity(e1, e2) >= 0.55, titleSimilarity(e1, e2));
  check('extractNumbers handles Devanagari and commas', JSON.stringify(extractNumbers('मृतकों की संख्या २३ और 1,200 घायल')) === JSON.stringify(['23', '1200']));

  console.log('Feed parsing');
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>PIB</title>
    <item><title><![CDATA[प्रधानमंत्री ने <b>योजना</b> शुरू की]]></title><link>https://pib.gov.in/x?id=1</link><guid>pib-1</guid>
      <pubDate>Mon, 14 Dec 2026 10:00:00 +0530</pubDate><description><![CDATA[<p>योजना &amp; विवरण <img src="https://pib.gov.in/a.jpg"/></p>]]></description>
      <content:encoded><![CDATA[FULL TEXT MUST BE IGNORED]]></content:encoded><enclosure url="https://pib.gov.in/a.jpg" type="image/jpeg"/></item>
    <item><title>Second</title><link>https://pib.gov.in/x?id=2</link></item></channel></rss>`;
  const r = parseFeedXml(rss);
  check('RSS: 2 items', r.items.length === 2, r.items.length);
  check('RSS: CDATA title stripped of HTML', r.items[0].title === 'प्रधानमंत्री ने योजना शुरू की', r.items[0].title);
  check('RSS: description plain text, entities decoded, no image', r.items[0].description === 'योजना & विवरण', r.items[0].description);
  check('RSS: full text (content:encoded) not captured', !JSON.stringify(r).includes('FULL TEXT'));
  check('RSS: date parsed', r.items[0].publishedAt instanceof Date);
  const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Dept</title>
    <entry><title type="html">Notice &lt;1&gt;</title><link rel="alternate" href="https://dept.gov.in/n1"/><link rel="enclosure" href="https://dept.gov.in/f.pdf"/><id>tag:1</id><updated>2026-12-14T08:00:00Z</updated><summary>Short</summary></entry></feed>`;
  const at = parseFeedXml(atom);
  check('Atom: alternate link chosen', at.items[0]?.url === 'https://dept.gov.in/n1', at.items[0]);
  check('Atom: entity-decoded title', at.items[0]?.title === 'Notice <1>', at.items[0]?.title);
  let doctypeRejected = false;
  try {
    parseFeedXml('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><rss><channel><item><title>&a;</title></item></channel></rss>');
  } catch {
    doctypeRejected = true;
  }
  check('DOCTYPE/ENTITY feeds rejected (entity expansion)', doctypeRejected);
  let badXml = false;
  try {
    parseFeedXml('<html><body>not a feed</body></html>');
  } catch {
    badXml = true;
  }
  check('non-feed document rejected', badXml);
  const api = parseJsonApi(JSON.stringify({ data: { items: [{ headline: 'API story', link: 'https://api.example.com/s/1', publishedAt: '2026-12-14T09:00:00Z' }] } }), { itemsPath: 'data.items', titleField: 'headline', urlField: 'link' });
  check('JSON API mapping', api.items[0]?.title === 'API story' && api.items[0]?.url === 'https://api.example.com/s/1');
  check('toPlainText caps length', toPlainText('x '.repeat(2000)).length <= 1001);

  console.log('robots.txt');
  const rules = parseRobots('User-agent: *\nDisallow: /private\nAllow: /private/rss\n\nUser-agent: BadBot\nDisallow: /');
  check('robots: disallowed path', !robotsAllows(rules, '/private/x'));
  check('robots: longer Allow wins', robotsAllows(rules, '/private/rss/feed.xml'));
  check('robots: other path allowed', robotsAllows(rules, '/rss'));
  const ours = parseRobots('User-agent: KhareelaalNewsBot\nDisallow: /\n\nUser-agent: *\nAllow: /');
  check('robots: group for our agent wins over *', !robotsAllows(ours, '/feed'));

  console.log('Sensitivity & pre-check');
  check('politics detected (Hindi)', detectSensitivity('मुख्यमंत्री ने घोषणा की').includes('politics'));
  check('crime detected (English)', detectSensitivity('Man arrested for murder').includes('crime'));
  check('"Madhya Pradesh" alone is not politics', !detectSensitivity('Madhya Pradesh weather update').includes('politics'));
  const m = (source: string, name: string, title: string, extra: Partial<{ trustLevel: string; rightsMode: string }> = {}) => ({ source, sourceName: name, title, description: '', trustLevel: 'medium', rightsMode: 'metadata_only', ...extra });
  check('single source → single_source', precheckCluster([m('a', 'A', 'x')]).status === 'single_source');
  check('two sources → corroborated', precheckCluster([m('a', 'A', 'x'), m('b', 'B', 'x')]).status === 'corroborated');
  check('official source → official_source', precheckCluster([m('a', 'A', 'x', { trustLevel: 'official' })]).status === 'official_source');
  const conflict = precheckCluster([m('a', 'A', 'हादसे में 12 की मौत'), m('b', 'B', 'हादसे में 15 की मौत')]);
  check('differing numbers → conflicting with note', conflict.status === 'conflicting' && conflict.conflicts[0].includes('12') && conflict.conflicts[0].includes('15'), conflict);
  check('pre-check never claims verification', precheckCluster([m('a', 'A', 'x')]).notes[0].startsWith('Automated pre-check, not a verification'));


  /* ---------- Phase 2: sensitivity, classification, fact check ---------- */
  check('elections flagged', detectSensitivity('विधानसभा उपचुनाव में मतदान आज').includes('elections'));
  // Auto-publishing: every category the newsroom treats as "always human review"
  check('national security flagged', detectSensitivity('सीमा पर घुसपैठ की कोशिश नाकाम').includes('national_security') && detectSensitivity('Army foils infiltration bid').includes('national_security'));
  check('deaths / disasters flagged', detectSensitivity('सड़क हादसे में दो की मौत').includes('disaster') && detectSensitivity('Flood alert issued after heavy rain').includes('disaster'));
  check('legal accusations flagged', detectSensitivity('अदालत ने जमानत याचिका पर सुनवाई टाली').includes('legal') && detectSensitivity('Court hearing on defamation case').includes('legal'));
  check('viral / unverified claims flagged', detectSensitivity('सोशल मीडिया पर वायरल दावा').includes('viral_claim') && detectSensitivity('Viral video claim is misleading').includes('viral_claim'));
  check('medical advice flagged as health', detectSensitivity('डॉक्टर ने बताए लक्षण और उपचार').includes('health'));
  check('investment claims flagged as finance', detectSensitivity('इस शेयर में निवेश से दोगुना रिटर्न').includes('finance'));
  check('an ordinary civic story is not sensitive', detectSensitivity('भोपाल में 15 जनवरी से खुलेगा 300 सीटों का नया वाचनालय').length === 0, detectSensitivity('भोपाल में 15 जनवरी से खुलेगा 300 सीटों का नया वाचनालय'));
  const { sharedRun } = await import('../src/services/newsAutomation/autoPublish');
  check('copy check: 8 words copied from a source are detected', sharedRun('नगर निगम ने बताया कि भोपाल के सभी 85 वार्डों में सफाई होगी', ['सूचना: नगर निगम ने बताया कि भोपाल के सभी 85 वार्डों में अभियान']) !== '');
  check('copy check: rephrased text passes', sharedRun('भोपाल के 85 वार्डों में दो सप्ताह तक सफाई अभियान चलेगा', ['नगर निगम ने बताया कि भोपाल के सभी 85 वार्डों में सफाई पखवाड़ा 14 दिन तक चलाया जाएगा']) === '');
  {
    const { publicTextsForOriginality } = await import('../src/services/newsAutomation/autoPublish');
    const src = ['The Ministry of Tribal Affairs Government of India invites entries for the national folk song contest'];
    const hi = { title: 'राष्ट्रीय लोक गीत प्रतियोगिता', body: 'जनजातीय कार्य मंत्रालय ने लोक गीत प्रतियोगिता के लिए प्रविष्टियाँ आमंत्रित की हैं' };
    const en = { title: 'Folk song contest', body: 'The Ministry of Tribal Affairs Government of India invites entries for the contest' };
    const hidden = publicTextsForOriginality(hi, en, false);
    const shown = publicTextsForOriginality(hi, en, true);
    check('originality: a hidden English draft repeating an official name is not counted', sharedRun(hidden.body, src) === '' && hidden.titles.length === 1);
    check('originality: the English version is checked when it is published too', sharedRun(shown.body, src) !== '' && shown.titles.length === 2);
  }
  check('allegations flagged', detectSensitivity('Minister accused of bribery in contract').includes('allegations'));
  check('religion flagged as communal', detectSensitivity('गुरुद्वारा परिसर में विवाद').includes('communal'));
  check('neutral story not flagged', detectSensitivity('नई ट्रेन का समय बदला').length === 0);

  // Routine public notices: an AI-only "politics" label may be set aside only when ALL conditions hold.
  {
    const { routinePublicNoticeExemption: ex, isRoutinePublicNoticeTitle, politicalMarkers } = await import('../src/services/newsAutomation/sensitivity');
    const myGov = (title: string, description = '', catalogKey = 'mygov-en') => ({ catalogKey, rightsMode: 'official_public', title, description });
    const neutralArticle = 'श्रमदान फोटो प्रतियोगिता 2026 में नागरिक अपनी तस्वीरें 31 दिसंबर तक MyGov पोर्टल पर भेज सकते हैं।';
    // Positive cases (real MyGov headlines from production)
    check('exempt: MyGov photo contest', ex({ sources: [myGov('Shramdan Photo Contest 2026', 'MyGov invites citizens to share photographs of voluntary community work.')], articleText: neutralArticle }).exempt);
    check('exempt: MyGov Hindi poster contest', ex({ sources: [myGov('राष्ट्रीय विज्ञान दिवस 2027 के लिए पोस्टर प्रतियोगिता', 'विज्ञान और प्रौद्योगिकी विभाग पोस्टर आमंत्रित करता है।', 'mygov-hi')], articleText: 'विद्यार्थी पोस्टर भेज सकते हैं।' }).exempt);
    check('exempt: MyGov quiz winner announcement', ex({ sources: [myGov('Winner Announcement for Online Quiz on Cyber Hygiene Practices')], articleText: 'साइबर स्वच्छता क्विज के विजेताओं की सूची जारी।' }).exempt);
    check('exempt: MyGov call for suggestions', ex({ sources: [myGov('Inviting Suggestions on Care and Protection of Children of Incarcerated Parents')], articleText: 'आयोग ने मसौदे पर सुझाव आमंत्रित किए हैं।' }).exempt);
    check('routine headline patterns recognised', ['Logo Design Contest 2026', 'Reel-Making Competition', 'Census Pulse – Reel Challenge', 'Inviting Ideas and Suggestions', 'लोक गीत प्रतियोगिता', 'विजेताओं की घोषणा'].every(isRoutinePublicNoticeTitle));
    // Condition 1: approved official catalog source only
    check('not exempt: source outside the approved catalog list', !ex({ sources: [myGov('Photo Contest 2026', '', 'pib-hindi')], articleText: neutralArticle }).exempt);
    check('not exempt: manually added source without a catalog key', !ex({ sources: [{ catalogKey: undefined, rightsMode: 'official_public', title: 'Photo Contest 2026' }], articleText: neutralArticle }).exempt);
    check('not exempt: MyGov key but not official_public rights', !ex({ sources: [{ ...myGov('Photo Contest 2026'), rightsMode: 'licensed' }], articleText: neutralArticle }).exempt);
    check('not exempt: cluster mixes MyGov with a news outlet', !ex({ sources: [myGov('Photo Contest 2026'), { catalogKey: 'fpj-bhopal', rightsMode: 'metadata_only', title: 'Photo contest launched' }], articleText: neutralArticle }).exempt);
    check('not exempt: no source story', !ex({ sources: [], articleText: neutralArticle }).exempt);
    // Condition 2: clearly a routine notice
    check('not exempt: MyGov item that is not a contest/quiz/suggestion call', !ex({ sources: [myGov('Indian Telecom Sector', 'Initiatives in the telecom sector.')], articleText: 'दूरसंचार क्षेत्र में नई पहल।' }).exempt);
    check('ordinary headlines are not routine notices', !isRoutinePublicNoticeTitle('Indian Telecom Sector') && !isRoutinePublicNoticeTitle('Government launches new scheme'));
    // Condition 3: deterministic keyword screen (negative political / election / communal / allegation tests)
    check('not exempt: Mann Ki Baat by the Prime Minister (keyword)', !ex({ sources: [myGov('Inviting Ideas for Mann Ki Baat by Prime Minister Narendra Modi', '27 दिसंबर 2026 को प्रधानमंत्री नरेन्द्र मोदी के मन की बात कार्यक्रम के लिए सुझाव')], articleText: 'प्रधानमंत्री के कार्यक्रम के लिए सुझाव आमंत्रित।' }).exempt);
    check('not exempt: party contest (BJP)', !ex({ sources: [myGov('BJP poster competition for party workers')], articleText: 'भाजपा की पोस्टर प्रतियोगिता।' }).exempt);
    check('not exempt: election quiz (bypoll)', !ex({ sources: [myGov('Quiz on the bypoll process', 'Learn about polling and the EVM.')], articleText: 'उपचुनाव पर क्विज।' }).exempt);
    check('not exempt: communal / religious content', !ex({ sources: [myGov('मंदिर दर्शन फोटो प्रतियोगिता', 'धार्मिक स्थलों की तस्वीरें', 'mygov-hi')], articleText: 'मंदिर की तस्वीरें भेजें।' }).exempt);
    check('not exempt: caste content', !ex({ sources: [myGov('Essay competition on caste identity')], articleText: 'जाति पर निबंध प्रतियोगिता।' }).exempt);
    check('not exempt: allegation in the text', !ex({ sources: [myGov('Quiz winners announced', 'Results delayed after alleged scam in scoring.')], articleText: 'कथित घोटाले के बाद परिणाम टले।' }).exempt);
    check('not exempt: keyword only in the generated article', !ex({ sources: [myGov('Photo Contest 2026')], articleText: 'मुख्यमंत्री ने प्रतियोगिता की घोषणा की।' }).exempt);
    // Condition 4: political statements / campaigns without a keyword hit
    check('not exempt: "MKB" (Mann Ki Baat) abbreviation', !ex({ sources: [myGov('Suggest Ideas for MKB, Celebrate Republic Day 2027 with Us')], articleText: 'गणतंत्र दिवस के लिए सुझाव।' }).exempt);
    check('not exempt: leader named in the article', !ex({ sources: [myGov('Reel-Making Competition')], articleText: 'मोदी ने नागरिकों से भाग लेने को कहा।' }).exempt);
    check('not exempt: rally / campaign wording', !ex({ sources: [myGov('Rally poster competition')], articleText: 'रैली के पोस्टर।' }).exempt);
    check('not exempt: voting appeal', !ex({ sources: [myGov('Slogan contest', 'Encourage every voter to vote.')], articleText: 'मतदाता जागरूकता नारा प्रतियोगिता।' }).exempt);
    check('political markers detected', politicalMarkers('Mann Ki Baat episode').length > 0 && politicalMarkers('पार्टी नेता की रैली').length > 0 && politicalMarkers('Photo contest for students').length === 0);
    // FULL AUTO-PUBLISH hard-blocks (a–e, g), quality number match, queue priority
    {
      const hb = await import('../src/services/newsAutomation/hardBlocks');
      const official = [{ trustLevel: 'official', rightsMode: 'official_public', title: 'Police press note', description: '' }];
      const licensed = [{ trustLevel: 'medium', rightsMode: 'licensed', title: 'Global Voices story', description: '' }];
      const ok = [{ text: 'a', type: 'official_claim', check: 'supported' }, { text: 'b', type: 'official_claim', check: 'supported' }];
      const base = (o: Partial<Parameters<typeof hb.evaluateHardBlocks>[0]> = {}) => ({ hiText: '', enText: '', claims: ok, aiSensitivity: [], sources: official, conflicts: 0, sufficientInformation: true, ...o });
      const passes = (c: { passed: boolean }) => c.passed;
      // (a) allegations
      check('(a) allegation from a non-official source is held', !hb.checkAllegations(base({ hiText: 'ठेकेदार पर रिश्वत लेने का आरोप लगा', sources: licensed })).passed);
      check('(a) allegation claim type is held when a claim is unmatched', !hb.checkAllegations(base({ claims: [{ text: 'x', type: 'allegation', check: 'unsupported' }] })).passed);
      check('(a) official source (police) whose text matches every claim may publish', passes(hb.checkAllegations(base({ hiText: 'पुलिस के अनुसार आरोपी को गिरफ्तार किया गया', claims: [{ text: 'आरोपी गिरफ्तार', type: 'allegation', check: 'supported' }] }))));
      check('(a) official source but an unmatched claim is held', !hb.checkAllegations(base({ hiText: 'कथित घोटाले में अधिकारी', claims: [{ text: 'x', type: 'official_claim', check: 'unsupported' }] })).passed);
      check('(a) ordinary story without allegations passes', passes(hb.checkAllegations(base({ hiText: 'भोपाल में नया पुस्तकालय खुला', sources: licensed }))));
      // (b) communal / religious tension
      check('(b) explicit communal riot is held', !hb.checkCommunalTension(base({ hiText: 'शहर में सांप्रदायिक दंगा, कर्फ्यू लगाया गया' })).passed);
      check('(b) religion + tension (stone pelting at a procession) is held', !hb.checkCommunalTension(base({ hiText: 'जुलूस के दौरान पथराव, इलाके में तनाव' })).passed);
      check('(b) English mosque clash is held', !hb.checkCommunalTension(base({ enText: 'Clashes near a mosque after a dispute; police deployed' })).passed);
      check('(b) plain temple news is NOT blocked', passes(hb.checkCommunalTension(base({ hiText: 'उज्जैन के महाकाल मंदिर में नए दर्शन मार्ग की शुरुआत' }))));
      check('(b) festival news is NOT blocked', passes(hb.checkCommunalTension(base({ hiText: 'दिवाली पर बाजारों में रौनक, मंदिरों में विशेष पूजा', enText: 'Eid prayers held peacefully at the city mosque' }))));
      check('(b) tension without a religious context is not communal', passes(hb.checkCommunalTension(base({ hiText: 'पानी को लेकर दो गांवों में विवाद' }))));
      // (c) viral claims
      check('(c) viral claim from a non-official source is held', !hb.checkViralClaim(base({ hiText: 'सोशल मीडिया पर वायरल दावा', sources: licensed })).passed);
      check('(c) AI viral label on a non-official source is held', !hb.checkViralClaim(base({ aiSensitivity: ['viral_claim'], sources: licensed })).passed);
      check('(c) viral claim addressed by an official source may publish', passes(hb.checkViralClaim(base({ hiText: 'वायरल संदेश फर्जी: सरकार', sources: official }))));
      check('(c) no viral wording passes', passes(hb.checkViralClaim(base({ sources: licensed }))));
      // (d) fact check
      check('(d) [VERIFY] marker is held', !hb.checkFactCheck(base({ hiText: 'परियोजना की लागत [पुष्टि करें] है' })).passed);
      check('(d) unmatched claim is held', !hb.checkFactCheck(base({ claims: [...ok, { text: 'c', check: 'unsupported' }] })).passed);
      check('(d) partial claim match is held', !hb.checkFactCheck(base({ claims: [{ text: 'c', check: 'partial' }] })).passed);
      check('(d) conflicting sources are held', !hb.checkFactCheck(base({ conflicts: 1 })).passed && !hb.checkFactCheck(base({ verificationStatus: 'conflicting' })).passed);
      check('(d) AI "not enough information" is held', !hb.checkFactCheck(base({ sufficientInformation: false })).passed);
      check('(d) no checkable claim is held', !hb.checkFactCheck(base({ claims: [] })).passed);
      check('(d) every claim matched, no marker passes', passes(hb.checkFactCheck(base())));
      // (e) elections
      check('(e) exit-poll speculation is held (even from an official source)', !hb.checkElectionSpeculation(base({ hiText: 'एग्जिट पोल के अनुसार उपचुनाव में भाजपा आगे' })).passed);
      check('(e) election result from a non-official source is held', !hb.checkElectionSpeculation(base({ hiText: 'उपचुनाव में मतगणना पूरी', sources: licensed })).passed);
      check('(e) official (ECI) election schedule matching its source may publish', passes(hb.checkElectionSpeculation(base({ hiText: 'निर्वाचन आयोग ने उपचुनाव की तारीख घोषित की, मतदान 12 फरवरी को' }))));
      check('(e) non-election story passes', passes(hb.checkElectionSpeculation(base({ hiText: 'नई ट्रेन का समय बदला', sources: licensed }))));
      // (g) health advice
      check('(g) medicine name + dosage is held', !hb.checkHealthAdvice(base({ hiText: 'बुखार में पैरासिटामोल की 500 मिलीग्राम की खुराक लें', sources: licensed })).passed);
      check('(g) home remedy is held (even from an official source)', !hb.checkHealthAdvice(base({ hiText: 'सर्दी-जुकाम के लिए घरेलू नुस्खे और काढ़ा' })).passed);
      check('(g) treatment advice is held', !hb.checkHealthAdvice(base({ enText: 'Doctors say this is how to treat diabetes at home; take this tablet daily', sources: licensed })).passed);
      check('(g) official vaccination camp announcement may publish', passes(hb.checkHealthAdvice(base({ hiText: 'स्वास्थ्य विभाग शनिवार को टीकाकरण शिविर लगाएगा, बच्चों को पोलियो की खुराक दी जाएगी' }))));
      check('(g) official hospital facility news may publish', passes(hb.checkHealthAdvice(base({ hiText: 'जिला अस्पताल में 50 नए बिस्तर और नई ओपीडी शुरू' }))));
      check('(g) dosage news from a NON-official source is held', !hb.checkHealthAdvice(base({ hiText: 'टीकाकरण अभियान में बूस्टर डोज', sources: licensed })).passed);
      check('(g) health news without advice passes', passes(hb.checkHealthAdvice(base({ hiText: 'शहर में डेंगू के 12 नए मामले, अस्पताल में भर्ती', sources: licensed }))));
      check('(g) a shooting ("गोली") is not health advice', passes(hb.checkHealthAdvice(base({ hiText: 'बदमाशों ने गोली चलाई, पुलिस ने दो को पकड़ा', sources: licensed }))));
      // Topics that are no longer hard-blocks: crime, finance, politics, national security, disaster
      const plain = (t: string) => hb.evaluateHardBlocks(base({ hiText: t, sources: licensed, aiSensitivity: ['politics', 'finance', 'crime', 'national_security', 'disaster'] })).every(passes);
      check('crime (police arrest, no allegation wording) is not a hard-block', plain('वाहन चोरी के मामले में तीन लोग पकड़े गए'));
      check('finance / budget news is not a hard-block', plain('आरबीआई ने रेपो दर 6.5 प्रतिशत पर स्थिर रखी'));
      check('politics (a minister inaugurates a project) is not a hard-block', plain('मुख्यमंत्री ने 250 करोड़ की जल परियोजना का शिलान्यास किया'));
      check('national security / disaster wording is not a hard-block', plain('सेना ने बाढ़ प्रभावित इलाकों में बचाव अभियान चलाया'));
      // Quality: numbers in headline / summary
      check('numbers: all found in the source → none unmatched', hb.unmatchedNumbers('भोपाल में 300 सीटों का वाचनालय 15 जनवरी से', ['नगर निगम के अनुसार 300 सीटों वाला वाचनालय 15 जनवरी से खुलेगा']).length === 0);
      check('numbers: an invented number is reported', JSON.stringify(hb.unmatchedNumbers('500 सीटों का वाचनालय', ['300 सीटों वाला वाचनालय'])) === '["500"]');
      check('numbers: Devanagari digits and thousands separators match', hb.unmatchedNumbers('५,००० प्रतिभागी', ['5000 participants']).length === 0);
      // Queue priority and age
      check('priority: breaking > trending > local > rest', hb.queueRank({ topics: ['breaking'] }) > hb.queueRank({ distinctSources: 2 }) && hb.queueRank({ distinctSources: 2 }) > hb.queueRank({ locations: ['भोपाल'] }) && hb.queueRank({ locations: ['भोपाल'] }) > hb.queueRank({ topics: ['national'] }));
      check('priority: MP state / city topics count as local', hb.queueRank({ topics: ['state'] }) === hb.QUEUE_RANK.local && hb.queueRank({ topics: ['city'] }) === hb.QUEUE_RANK.local);
      const now = Date.now();
      const order = hb.sortByQueuePriority([
        { id: 'old-local', rank: 100, publishedAt: new Date(now - 5 * 3600_000) },
        { id: 'rest', rank: 0, publishedAt: new Date(now - 600_000) },
        { id: 'new-local', rank: 100, publishedAt: new Date(now - 3600_000) },
        { id: 'breaking', rank: 300, publishedAt: new Date(now - 10 * 3600_000) },
      ]).map((x) => x.id);
      check('priority: sorted by rank, newest first within a rank', JSON.stringify(order) === '["breaking","new-local","old-local","rest"]', order);
      check('age: news older than 72 hours is skipped for auto-drafting', hb.tooOldForAutoDraft(new Date(now - 73 * 3600_000), null) && !hb.tooOldForAutoDraft(new Date(now - 71 * 3600_000), null));
      check('age: falls back to the collection date when the source date is missing', hb.tooOldForAutoDraft(null, new Date(now - 80 * 3600_000)) && !hb.tooOldForAutoDraft(null, new Date(now - 3600_000)));
    }
    // The exemption is about politics only: other sensitive topics are still detected as before
    check('other topics unaffected: health still detected in a MyGov notice', detectSensitivity('Inviting Suggestions on drug use prevention in children; doctors and hospital staff').includes('health'));
  }

  const { classifyStory, placesIn } = await import('../src/services/newsAutomation/topics');
  const cats = [
    { _id: 'c-bhopal', name: 'भोपाल', isDistrict: true },
    { _id: 'c-sports', name: 'खेल', englishName: 'Sports' },
    { _id: 'c-biz', name: 'अर्थव्यवस्था', englishName: 'Business & Economy' },
    { _id: 'c-world', name: 'दुनिया', englishName: 'World' },
    { _id: 'c-india', name: 'भारत', englishName: 'India' },
  ];
  const city = classifyStory('भोपाल में नई सड़क का उद्घाटन', {}, cats);
  check('district named → city beat, location, district category', city.topics.includes('city') && city.locations.includes('भोपाल') && city.suggestedCategory === 'c-bhopal', city);
  const state = classifyStory('Rajasthan announces new pension scheme for farmers', {}, cats);
  check('state named → state beat + government scheme', state.topics.includes('state') && state.topics.includes('government_schemes') && state.locations.includes('Rajasthan'), state);
  const sport = classifyStory('क्रिकेट: भारत ने मैच जीता', {}, cats);
  check('sports beat → Sports category', sport.topics.includes('sports') && sport.suggestedCategory === 'c-sports', sport);
  const biz = classifyStory('Sensex closes higher as markets rally', {}, cats);
  check('business beat → "Business & Economy" category (partial name match)', biz.topics.includes('business') && biz.suggestedCategory === 'c-biz', biz);
  const world = classifyStory('संयुक्त राष्ट्र में जलवायु पर बैठक', {}, cats);
  check('international beat → World category', world.topics.includes('international') && world.suggestedCategory === 'c-world', world);
  const brk = classifyStory('Breaking: bridge collapses', {}, cats);
  check('breaking keyword → breaking beat', brk.topics.includes('breaking'));
  const srcTopic = classifyStory('कार्यक्रम आयोजित', { topics: ['education'], scope: 'national' }, cats);
  check('source beats are inherited; national scope → national', srcTopic.topics.includes('education') && srcTopic.topics.includes('national'), srcTopic);
  check('no false "ai" match inside words', !classifyStory('He said the train was late', {}, cats).topics.includes('technology'));
  check('placesIn matches Hindi and English state names alike', placesIn('मध्य प्रदेश', cats).has('madhya pradesh') && placesIn('Madhya Pradesh', cats).has('madhya pradesh'));

  const { checkClaims } = await import('../src/services/newsAutomation/factCheck');
  const material = [
    { name: 'PIB', usable: true, text: 'भोपाल में 250 करोड़ की जल परियोजना' },
    { name: 'Other paper', usable: false, text: 'भोपाल में 300 करोड़ की परियोजना' },
  ];
  const base = { material, editorNotes: '', categories: cats, sourcesConflict: false, sufficientInformation: true, sensitivity: [] as string[] };
  const ok = checkClaims({ ...base, claims: [{ text: 'भोपाल में 250 करोड़ की परियोजना', type: 'confirmed', sources: [1] }] });
  check('claim matching cited source → supported → partially_verified (never verified)', ok.claims[0].check === 'supported' && ok.status === 'partially_verified', ok);
  const num = checkClaims({ ...base, claims: [{ text: 'परियोजना 400 करोड़ की है', type: 'confirmed', sources: [1] }] });
  check('number absent from cited source → partial with detail', num.claims[0].check === 'partial' && num.claims[0].detail.includes('400'), num);
  const place = checkClaims({ ...base, claims: [{ text: 'Project in Rajasthan', type: 'confirmed', sources: [1] }] });
  check('place absent from cited source → partial', place.claims[0].check === 'partial' && place.claims[0].detail.includes('rajasthan'), place);
  const none = checkClaims({ ...base, claims: [{ text: '5 लाख लाभार्थी', type: 'confirmed', sources: [] }] });
  check('uncited claim → unsupported → needs_review', none.claims[0].check === 'unsupported' && none.status === 'needs_review', none);
  const hl = checkClaims({ ...base, claims: [{ text: '300 करोड़', type: 'confirmed', sources: [2] }] });
  check('claim citing only a headline-only source → unsupported', hl.claims[0].check === 'unsupported', hl);
  const notes = checkClaims({ ...base, editorNotes: 'संपादक: परियोजना से 5 लाख लोग लाभान्वित होंगे (कलेक्टर कार्यालय)।', claims: [{ text: '5 लाख लोग लाभान्वित', type: 'confirmed', sources: [2] }] });
  check('editor-verified notes count as a usable basis', notes.claims[0].check === 'supported', notes);
  const conf = checkClaims({ ...base, sourcesConflict: true, claims: [{ text: '250 करोड़', type: 'confirmed', sources: [1] }] });
  check('sources disagree → conflicting', conf.status === 'conflicting' && conf.claims[0].check === 'conflict', conf);
  const sens = checkClaims({ ...base, sensitivity: ['politics'], claims: [{ text: 'भोपाल में 250 करोड़', type: 'confirmed', sources: [1] }] });
  check('sensitive story → needs_review even when claims match', sens.status === 'needs_review', sens);
  check('no claims → needs_review', checkClaims({ ...base, claims: [] }).status === 'needs_review');
  check('thin story → needs_review', checkClaims({ ...base, sufficientInformation: false, claims: [{ text: '250 करोड़', type: 'x', sources: [1] }] }).status === 'needs_review');

  /* ---------- feed health ---------- */
  const fp = await import('../src/services/newsAutomation/feedParser');
  const fh = await import('../src/services/newsAutomation/feedHealth');
  check('date: government style "Wednesday, December 16, 2026,   21:57 IST"', fp.parseLooseDate('Wednesday, December 16, 2026,   21:57 IST')?.toISOString() === '2026-12-16T16:27:00.000Z');
  check('date: RFC 822 still parsed', fp.parseLooseDate('Wed, 16 Dec 2026 10:00:00 +0530')?.toISOString() === '2026-12-16T04:30:00.000Z');
  check('date: dd/mm/yyyy read in Indian order (IST midnight)', fp.parseLooseDate('05/11/2026')?.toISOString() === '2026-11-04T18:30:00.000Z');
  check('date: nonsense → undefined', fp.parseLooseDate('not a date') === undefined);
  check('HTML page detected', fp.looksLikeHtml('<!DOCTYPE html><html><head><title>x</title></head></html>') && fp.looksLikeHtml('\uFEFF  <HTML><HEAD><TITLE>Access Denied</TITLE>'));
  check('RSS is not mistaken for HTML', !fp.looksLikeHtml('<?xml version="1.0"?><rss><channel><title>t</title><description>&lt;body&gt;</description></channel></rss>') && !fp.looksLikeHtml('<rss version="2.0"><channel><title>t</title></channel></rss>'));
  check('empty body → EMPTY_RESPONSE', throwsCode(() => fp.parseFeedXml('  '), 'EMPTY_RESPONSE'));
  check('unclosed tags → PARSE_ERROR', throwsCode(() => fp.parseFeedXml('<rss><channel><item><title>a</title></rss>'), 'PARSE_ERROR'));
  check('valid XML that is not a feed → NOT_A_FEED', throwsCode(() => fp.parseFeedXml('<?xml version="1.0"?><urlset><url/></urlset>'), 'NOT_A_FEED'));
  check('DOCTYPE refused → UNSAFE_XML', throwsCode(() => fp.parseFeedXml('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><rss/>'), 'UNSAFE_XML'));
  const akamai = fh.httpFailure({ status: 403, headers: { 'server-timing': 'ak_p; desc="1"' }, body: '<HTML><TITLE>Access Denied</TITLE>Reference&#32;&#35;18&#46;ab&#46;1 https&#58;&#47;&#47;errors&#46;edgesuite&#46;net</HTML>' }, 'www.pib.gov.in');
  check('403 from Akamai → ACCESS_DENIED, permanent, reference kept', akamai.code === 'ACCESS_DENIED' && akamai.permanent && /Akamai/.test(akamai.message) && /18\.ab\.1/.test(akamai.message), akamai.message);
  const plain403 = fh.httpFailure({ status: 403, headers: {}, body: 'Forbidden' }, 'example.org');
  check('plain 403 → ACCESS_DENIED without blaming a CDN', plain403.code === 'ACCESS_DENIED' && !/CDN|firewall/.test(plain403.message));
  check('404 → NOT_FOUND permanent; 429/503 → temporary with Retry-After', fh.httpFailure({ status: 404, headers: {}, body: '' }, 'h').permanent && fh.httpFailure({ status: 429, headers: { 'retry-after': '60' }, body: '' }, 'h').retryAfterSeconds === 60 && !fh.httpFailure({ status: 503, headers: {}, body: '' }, 'h').permanent);
  const { FETCH_USER_AGENT } = await import('../src/services/newsAutomation/safeFetch');
  check('User-Agent is an honest bot identity with a contact URL (no browser imitation)', /^KhareelaalNewsBot\/\d/.test(FETCH_USER_AGENT) && /\+https?:\/\//.test(FETCH_USER_AGENT) && !/Mozilla|Chrome|Safari/.test(FETCH_USER_AGENT), FETCH_USER_AGENT);

  console.log('Featured images: licence checks, relevance, prompt safety');
  const lic = await import('../src/services/newsAutomation/images/licensed');
  const ai = await import('../src/services/newsAutomation/images/aiImage');
  const img = await import('../src/services/newsAutomation/images');
  const cm = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));
  check('Commons CC BY-SA 4.0 → creative_commons with attribution', (() => { const r = lic.classifyCommonsLicense(cm({ License: 'cc-by-sa-4.0', LicenseShortName: 'CC BY-SA 4.0', AttributionRequired: 'true' })); return r.ok && r.license === 'creative_commons' && r.attribution; })());
  check('Commons CC0 and PD → public_domain', lic.classifyCommonsLicense(cm({ License: 'cc0' })).license === 'public_domain' && lic.classifyCommonsLicense(cm({ License: 'pd' })).ok);
  check('Commons NC / ND refused', !lic.classifyCommonsLicense(cm({ License: 'cc-by-nc-4.0' })).ok && !lic.classifyCommonsLicense(cm({ License: 'cc-by-nd-2.0' })).ok && !lic.classifyCommonsLicense(cm({ License: 'cc-by-nc-sa-3.0' })).ok);
  check('Commons fair use / GFDL-only / missing licence refused', !lic.classifyCommonsLicense(cm({ License: 'fair use' })).ok && !lic.classifyCommonsLicense(cm({ License: 'gfdl' })).ok && !lic.classifyCommonsLicense(cm({})).ok);
  check('Commons personality / trademark restrictions refused even with CC BY', !lic.classifyCommonsLicense(cm({ License: 'cc-by-4.0', Restrictions: 'personality' })).ok);
  check('keywords: English only, stop-words removed', JSON.stringify(lic.keywords('Photo of the Bhopal Municipal Corporation building in भोपाल')) === JSON.stringify(['bhopal', 'municipal', 'corporation', 'building']));
  check('relevance: needs two matching keywords', lic.isRelevant(['bhopal', 'lake'], 'Upper Lake, Bhopal at dusk') && !lic.isRelevant(['bhopal', 'lake'], 'Bhopal railway station'));
  check('relevance: one-word query needs that word', lic.isRelevant(['classroom'], 'A classroom in a school') && !lic.isRelevant(['classroom'], 'Football ground'));
  const q = img.searchQueries({ ai: { imageSuggestion: { searchTerms: 'Bhopal collectorate building', brief: 'file photo of collectorate' } }, en: { title: 'Collector reviews preparations' }, location: 'Bhopal' } as any);
  check('search queries: AI keywords first, de-duplicated', q[0].join(' ') === 'bhopal collectorate building' && q.length === 3, q);
  const q2 = img.searchQueries({ ai: { imageSuggestion: { searchTerms: 'Panchayat Advancement Index, government portal, village development' } }, en: { title: '' } } as any);
  check('search queries: each comma phrase is also searched on its own', q2.some((k) => k.join(' ') === 'village development') && q2.some((k) => k.join(' ') === 'government portal'), q2);
  const sensitive = ai.buildImagePrompt({ subject: 'road accident on highway', sensitivity: ['crime', 'disaster'], aspectRatio: '16:9' });
  check('AI prompt: sensitive story → no people, illustration, no text/logos', /No people/.test(sensitive) && /NOT a photograph/.test(sensitive) && /no text/i.test(sensitive) && /logos/.test(sensitive));
  const ordinary = ai.buildImagePrompt({ subject: 'library opens', aspectRatio: '16:9' });
  check('AI prompt: ordinary story → only anonymous figures, no public figures', /anonymous/.test(ordinary) && /no real public figures/.test(ordinary) && /16:9/.test(ordinary));
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20000)]);
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20000)]);
  check('image sniffing: PNG/JPEG accepted, HTML and tiny files refused', ai.sniffImage(png) === 'image/png' && ai.sniffImage(jpg) === 'image/jpeg' && ai.sniffImage(Buffer.from('<html>'.padEnd(20000, ' '))) === null && ai.sniffImage(png.subarray(0, 100)) === null);

  console.log('Source catalog');
  const cat = await import('../src/services/newsAutomation/sourceCatalog');
  check('catalog keys and feed URLs are unique', new Set(cat.SOURCE_CATALOG.map((e) => e.key)).size === cat.SOURCE_CATALOG.length && new Set(cat.SOURCE_CATALOG.map((e) => e.feedUrl)).size === cat.SOURCE_CATALOG.length);
  check('every catalog entry records its terms page and quote', cat.SOURCE_CATALOG.every((e) => /^https:\/\//.test(e.termsUrl) && e.termsQuote.length > 20));
  check('permission_pending entries are never auto-enabled', cat.SOURCE_CATALOG.filter((e) => e.rightsMode === 'permission_pending').every((e) => !e.autoEnable));
  check('licensed entries carry a licence reference', cat.SOURCE_CATALOG.filter((e) => e.rightsMode === 'licensed').every((e) => Boolean(e.licenseReference)));
  check('third-party publishers are discovery-only (metadata_only)', cat.SOURCE_CATALOG.filter((e) => e.trustLevel !== 'official').every((e) => e.rightsMode === 'metadata_only' || e.rightsMode === 'licensed'));
  check('RBI (no-modification terms) is not used as a generation source', cat.SOURCE_CATALOG.filter((e) => e.key.startsWith('rbi')).every((e) => e.rightsMode === 'metadata_only'));

  console.log('All-India category geography guard');
  const { regionalCategoryFix } = await import('../src/services/newsAutomation/topics');
  const gc = [
    { _id: 'mp', name: 'मध्य प्रदेश', slug: 'madhya-pradesh', englishName: 'Madhya Pradesh' },
    { _id: 'in', name: 'भारत', slug: 'bharat', englishName: 'India' },
    { _id: 'world', name: 'दुनिया', slug: 'duniya', englishName: 'World' },
    { _id: 'sport', name: 'खेल', slug: 'khel', englishName: 'Sports' },
    { _id: 'jile', name: 'जिले', slug: 'jile' },
    { _id: 'bpl', name: 'भोपाल', slug: 'bhopal', isDistrict: true, parent: 'jile' },
  ];
  check('national story wrongly put under MP → भारत', regionalCategoryFix('mp', { text: 'पंचायत विकास सूचकांक पोर्टल पर नागरिक अपनी पंचायत का स्कोर देख सकते हैं' }, gc).categoryId === 'in');
  check('story that names Madhya Pradesh stays under MP', regionalCategoryFix('mp', { text: 'मध्य प्रदेश सरकार ने नई योजना शुरू की' }, gc).categoryId === 'mp');
  check('story naming an MP district stays under MP', regionalCategoryFix('mp', { text: 'भोपाल में नया पुल खुला' }, gc).categoryId === 'mp');
  check('district category kept only when that district is named', regionalCategoryFix('bpl', { text: 'भोपाल नगर निगम ने बताया' }, gc).categoryId === 'bpl' && regionalCategoryFix('bpl', { text: 'Lucknow metro expands' }, gc).categoryId === 'in');
  check('another state (Uttar Pradesh) → भारत when no "राज्य" category exists', regionalCategoryFix('mp', { text: 'उत्तर प्रदेश में नई मेट्रो लाइन शुरू' }, gc).categoryId === 'in');
  check('international scope → दुनिया', regionalCategoryFix('mp', { text: 'NASA launches a new probe', scope: 'international' }, gc).categoryId === 'world');
  check('a beat suggestion (sports) wins over the generic national category', regionalCategoryFix('mp', { text: 'भारत ने टेस्ट मैच जीता', suggested: 'sport' }, gc).categoryId === 'sport');
  check('non-regional AI choices are never touched', regionalCategoryFix('sport', { text: 'anything' }, gc).categoryId === 'sport');

  console.log('Zero budget: free models only, no paid calls');
  const http = await import('node:http');
  const seen: any[] = [];
  let mode: 'ok' | 'quota' = 'ok';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push(JSON.parse(body || '{}'));
      if (mode === 'quota') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day', code: 429 } }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: seen.at(-1).model, choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10, cost: 0 } }));
    });
  });
  await new Promise<void>((r) => server.listen(FREE_STUB_PORT, '127.0.0.1', () => r()));
  const freeAi = await import('../src/services/freeAi');
  const { chatJson } = await import('../src/services/openrouter.service');
  const prov = await import('../src/services/newsAutomation/aiProviders');
  const { priceFor } = await import('../src/services/newsAutomation/settings');
  check('free-model detection: only ids ending ":free"', freeAi.isFreeOpenRouterModel('nvidia/nemotron-3.5-super-vl:free') && !freeAi.isFreeOpenRouterModel('openai/gpt-4o-mini') && !freeAi.isFreeOpenRouterModel('free/model'));
  await chatJson([{ role: 'user', content: 'x' }], { model: 'openai/gpt-4o-mini' });
  check('a paid model id is never sent: the free default model is used instead', seen.at(-1).model === 'nvidia/nemotron-3.5-super-vl:free', seen.at(-1).model);
  check('free reasoning models get room to answer (≥16k output tokens) and brief reasoning', seen.at(-1).max_tokens >= 16000 && seen.at(-1).reasoning?.effort === 'low', { max: seen.at(-1).max_tokens, r: seen.at(-1).reasoning });
  check('fallback routing lists only free models', Array.isArray(seen.at(-1).models) && seen.at(-1).models.length >= 2 && seen.at(-1).models.every((m: string) => m.endsWith(':free')), seen.at(-1).models);
  await chatJson([{ role: 'user', content: 'x' }]);
  check('the server default (OPENROUTER_MODEL = a paid model) is also replaced', seen.at(-1).model.endsWith(':free'));
  check('resolveProviderModel maps a paid OpenRouter model to the free one', prov.resolveProviderModel('openrouter', 'anthropic/claude-sonnet-5-5').model.endsWith(':free'));
  check('paid direct providers are refused before any network call (OpenAI, Claude, Gemini without free-tier flag)', ['openai', 'anthropic', 'gemini'].every((p) => throwsCode(() => prov.resolveProviderModel(p as any, ''), 'AI_PAID_PROVIDER_BLOCKED')));
  const before = seen.length;
  let blocked = '';
  try {
    await prov.generateJson('openai', 'gpt-4o-mini', 's', 'u', 10);
  } catch (e: any) {
    blocked = e.code;
  }
  check('generateJson refuses a paid provider even when called directly (no request made)', blocked === 'AI_PAID_PROVIDER_BLOCKED' && seen.length === before, blocked);
  check('free models are priced at $0 for the budget', JSON.stringify(priceFor({ modelPricing: [] } as any, 'openrouter', 'x/y:free')).includes('"inputPerMillion":0'));
  mode = 'quota';
  let quota = '';
  try {
    await chatJson([{ role: 'user', content: 'x' }]);
  } catch (e: any) {
    quota = e.code;
  }
  check('daily free allowance used up → AI_FREE_QUOTA_EXHAUSTED (drafting pauses, no paid fallback)', quota === 'AI_FREE_QUOTA_EXHAUSTED', quota);
  const reset = freeAi.nextFreeQuotaReset(new Date('2026-12-19T18:00:00Z'));
  check('quota pause lasts until just after the next UTC midnight', reset.toISOString() === '2026-12-20T00:05:00.000Z', reset.toISOString());
  const aiImg = await import('../src/services/newsAutomation/images/aiImage');
  let imgCode = '';
  try {
    await aiImg.generateAiImage('openrouter', 'x', 'p', { aspectRatio: '16:9', quality: 'standard' });
  } catch (e: any) {
    imgCode = e.code;
  }
  check('AI images (paid everywhere) are refused in zero-budget mode', imgCode === 'IMAGE_PAID_BLOCKED' && !aiImg.aiImageProviderConfigured('openrouter'), imgCode);
  server.close();

  {
    const { pinnedThenNewest, NEWEST_FIRST, PIN_FRESH_HOURS } = await import('../src/services/article.service');
    const a = (id: string) => ({ _id: id });
    const newest = [a('n1'), a('n2'), a('p1'), a('n3')];
    check('order: fresh pins first, then newest, no repeats', JSON.stringify(pinnedThenNewest([a('p1')], newest, 4).map((x) => x._id)) === JSON.stringify(['p1', 'n1', 'n2', 'n3']));
    check('order: without pins the newest stories lead', pinnedThenNewest([], newest, 2).map((x) => x._id).join() === 'n1,n2');
    check('order: limit respected', pinnedThenNewest([a('p1'), a('p2')], newest, 3).length === 3);
    check('order: newest-first sort with a stable _id tie-breaker', JSON.stringify(NEWEST_FIRST) === JSON.stringify({ publishedAt: -1, _id: -1 }));
    check('order: pins expire (breaking 24 h, featured/trending 72 h)', PIN_FRESH_HOURS.breaking === 24 && PIN_FRESH_HOURS.featured === 72 && PIN_FRESH_HOURS.trending === 72);
  }

  {
    console.log('\nPacing (spread the free daily AI calls over the day)');
    const { planDrafting, spreadAllowance, publishStale, nextResetAt, SPREAD_BURST } = await import('../src/services/newsAutomation/pacing');
    const dayStart = new Date('2026-12-20T00:00:00+05:30');
    const at = (hhmm: string) => new Date(`2026-12-20T${hhmm}:00+05:30`);
    const base = { dayStart, maxAiCallsPerCycle: 1, minMinutesBetweenPublishes: 30, spreadAcrossDay: true, maxPerDay: 40, usedToday: 0, lastAutoPublishAt: null as Date | null };
    const p0 = planDrafting({ ...base, now: at('00:06') });
    check('pacing: right after the reset only 1 call per cycle (not a burst of 40)', p0.slots === 1 && p0.reason === 'ok', p0);
    const p1 = planDrafting({ ...base, maxAiCallsPerCycle: 2, now: at('00:06') });
    check('pacing: calls per cycle is configurable (2)', p1.slots === 2, p1);
    const p2 = planDrafting({ ...base, spreadAcrossDay: false, maxAiCallsPerCycle: 5, now: at('12:00'), usedToday: 39 });
    check('pacing: never more than what is left of the daily limit', p2.slots === 1, p2);
    const p3 = planDrafting({ ...base, now: at('15:00'), usedToday: 40 });
    check('pacing: limit reached → no call, next draft after the 00:05 IST reset', p3.slots === 0 && p3.reason === 'daily_limit' && p3.nextDraftAt?.toISOString() === nextResetAt(dayStart).toISOString() && p3.nextDraftAt?.toISOString() === '2026-12-20T18:35:00.000Z', p3);
    const p4 = planDrafting({ ...base, now: at('10:20'), usedToday: 10, lastAutoPublishAt: at('10:00') });
    check('pacing: minimum gap after an auto-published article (30 min) blocks the next draft', p4.slots === 0 && p4.reason === 'min_gap' && p4.nextDraftAt?.getTime() === at('10:30').getTime(), p4);
    const p5 = planDrafting({ ...base, now: at('10:31'), usedToday: 10, lastAutoPublishAt: at('10:00') });
    check('pacing: after the gap the next draft may start', p5.slots === 1 && p5.reason === 'ok', p5);
    const p6 = planDrafting({ ...base, minMinutesBetweenPublishes: 0, now: at('10:05'), usedToday: 10, lastAutoPublishAt: at('10:00') });
    check('pacing: gap 0 = no minimum gap', p6.slots === 1, p6);
    const p7 = planDrafting({ ...base, now: at('01:00'), usedToday: 3 });
    check('pacing: spread — 3 calls by 01:00 is ahead of the even line (40/day): wait', p7.slots === 0 && p7.reason === 'spread' && Boolean(p7.nextDraftAt && p7.nextDraftAt > at('01:00') && p7.nextDraftAt < at('02:00')), p7);
    const p7b = planDrafting({ ...base, now: p7.nextDraftAt!, usedToday: 3 });
    check('pacing: spread — at the computed time the next call is allowed', p7b.slots === 1, p7b);
    const p8 = planDrafting({ ...base, spreadAcrossDay: false, now: at('01:00'), usedToday: 3 });
    check('pacing: spread can be switched off', p8.slots === 1, p8);
    check('pacing: the spread line reaches the full limit by the end of the day', spreadAllowance(at('23:59'), dayStart, 40) >= 39 && spreadAllowance(at('00:05'), dayStart, 40) === SPREAD_BURST);
    // A held/rejected draft does not count as a publish: with the same calls used, the next cycle may try the next story.
    const p9 = planDrafting({ ...base, now: at('12:00'), usedToday: 20, lastAutoPublishAt: at('09:00') });
    check('pacing: a held draft (no new publish) leaves the next cycle free to try the next story', p9.slots === 1 && p9.reason === 'ok', p9);
    const p10 = planDrafting({ ...base, maxAiCallsPerCycle: 0, now: at('12:00') });
    check('pacing: 0 calls per cycle switches automatic drafting off', p10.slots === 0 && p10.reason === 'disabled', p10);
    // Expected volume: one call about every 36 minutes all day long.
    let used = 0;
    let lastPub: Date | null = null;
    const hours = new Set<number>();
    for (let t = at('00:05').getTime(); t < at('23:59').getTime(); t += 2 * 60_000) {
      const plan = planDrafting({ ...base, now: new Date(t), usedToday: used, lastAutoPublishAt: lastPub });
      if (plan.slots > 0) {
        used += 1;
        lastPub = new Date(t);
        hours.add(new Date(t + 5.5 * 3600_000).getUTCHours());
      }
    }
    check('pacing: simulated day (every draft published) uses ≤ 40 calls spread over ≥ 22 different hours', used <= 40 && used >= 30 && hours.size >= 22, { used, hours: hours.size });
    console.log('\nMonitoring: publishStale');
    const ps = (o: Partial<Parameters<typeof publishStale>[0]>) => publishStale({ now: at('15:00'), dayStart, lastAutoPublishAt: at('11:00'), limitReached: false, active: true, ...o });
    check('monitor: no publish for 4 h while calls are left → stale', ps({}) === true);
    check('monitor: publish 1 h ago → fine', ps({ lastAutoPublishAt: at('14:00') }) === false);
    check('monitor: daily limit used up → not reported', ps({ limitReached: true }) === false);
    check('monitor: within 3 h after the reset → not reported', ps({ now: at('02:00'), lastAutoPublishAt: null }) === false);
    check('monitor: automation paused/off → not reported', ps({ active: false }) === false);
  }

  {
    // Overnight 20 Dec 2026: false positives fixed, real blocks still held (cases from the production drafts).
    console.log('\nFalse-positive fixes (overnight 2026-12-20 drafts)');
    const hb = await import('../src/services/newsAutomation/hardBlocks');
    const { checkClaims } = await import('../src/services/newsAutomation/factCheck');
    const { stripMarkersInDoc } = await import('../src/services/newsAutomation/autoPublish');
    const { needsResearchDecision } = await import('../src/services/newsAutomation/needsResearch');
    const licensed = [{ trustLevel: 'high', rightsMode: 'licensed', title: 'Global Voices story', description: '' }];
    const official = [{ trustLevel: 'official', rightsMode: 'official_public', title: 'NASA', description: '' }];
    const ok = [{ text: 'a', type: 'confirmed', check: 'supported' }];
    const base = (o: Partial<Parameters<typeof hb.evaluateHardBlocks>[0]> = {}) => ({ hiText: '', enText: '', claims: ok, aiSensitivity: [], sources: licensed, conflicts: 0, sufficientInformation: true, ...o });

    // (b) "चर्चा" (discussion) is not "चर्च" (church): cockroach-protests analysis
    const cockroach = 'ग्लोबल वॉयस के लेख में डिजिटल निगरानी पर चर्चा की गई है। लोकतांत्रिक स्वतंत्रता के लिए राज्य हिंसा से सुरक्षा जरूरी है और इस पर तनाव की बात कही गई।';
    check('FIXED (b): "चर्चा" + "हिंसा"/"तनाव" is not communal', hb.checkCommunalTension(base({ hiText: cockroach, enText: 'protection from direct state violence' })).passed);
    check('FIXED (b): "सिखाया" (taught) + "विवाद" is not communal', hb.checkCommunalTension(base({ hiText: 'शिक्षक ने बच्चों को गणित सिखाया, फीस पर विवाद' })).passed);
    check('STILL HELD (b): चर्च + हिंसा', !hb.checkCommunalTension(base({ hiText: 'चर्च के बाहर हिंसा, इलाके में तनाव' })).passed);
    check('STILL HELD (b): चर्चों में तोड़फोड़ (plural)', !hb.checkCommunalTension(base({ hiText: 'दो चर्चों में तोड़फोड़ के बाद तनाव' })).passed);
    check('STILL HELD (b): मंदिर + पथराव', !hb.checkCommunalTension(base({ hiText: 'मंदिर के पास पथराव, कर्फ्यू' })).passed);
    check('STILL HELD (b): explicit सांप्रदायिक', !hb.checkCommunalTension(base({ hiText: 'सांप्रदायिक तनाव के बाद इंटरनेट बंद' })).passed);

    // (e) "बढ़ती" (rising) is not "बढ़त" (a lead in the count)
    const pushIn = 'बांग्लादेश में 2024 के राजनीतिक बदलाव के बाद सीमा पर पुश-इन की घटनाएं बढ़ती गई हैं।';
    const e1 = hb.checkElectionSpeculation(base({ hiText: pushIn, enText: 'How two elections reshaped the India–Bangladesh border' }));
    check('FIXED (e): "बढ़ती" is not reported as speculation', !/बढ़त/.test(e1.detail), e1.detail);
    check('STILL HELD (e): the push-in story is an election story without an official source', !e1.passed, e1.detail);
    check('STILL HELD (e): "भाजपा को बढ़त" in a vote count', !hb.checkElectionSpeculation(base({ hiText: 'मतगणना में भाजपा को बढ़त', sources: official })).passed);
    check('STILL HELD (e): exit poll', !hb.checkElectionSpeculation(base({ hiText: 'चुनाव के एग्जिट पोल में कांग्रेस आगे', sources: official })).passed);
    check('not an election story: rising prices pass (e)', hb.checkElectionSpeculation(base({ hiText: 'सब्जियों के दाम बढ़ती मांग से ऊपर' })).passed);

    // (d) publication dates count as sourced (ISS portrait: "18 दिसंबर 2026" = source published 18 Dec)
    const nasa = { name: 'NASA', usable: true, text: 'Space Station Festivities\nNASA astronauts pose for a festive holiday portrait on Dec. 14, 2026.', publishedAt: '2026-12-18T17:10:13.000Z' };
    const cc = (text: string, material = [nasa]) => checkClaims({ claims: [{ text, type: 'official_claim', sources: [1] }], material, editorNotes: '', categories: [], sourcesConflict: false, sufficientInformation: true, sensitivity: [] }).claims[0].check;
    check('FIXED (d): "तस्वीर 18 दिसंबर 2026 को प्रकाशित" matches the publication date', cc('तस्वीर 18 दिसंबर 2026 को नासा की वेबसाइट पर प्रकाशित की गई।') === 'supported');
    check('FIXED (d): English "Dec. 18, 2026" too', cc('NASA published the photo on Dec. 18, 2026.') === 'supported');
    check('FIXED (d): IST date (21 Oct 23:56 UTC = 22 Oct IST)', cc('लेख 22 अक्टूबर 2026 को प्रकाशित हुआ', [{ ...nasa, text: 'Protest as a pillar of democracy', publishedAt: '2026-10-21T23:56:56Z' }]) === 'supported');
    check('STILL HELD (d): a different date is not sourced', cc('तस्वीर 19 दिसंबर 2026 को प्रकाशित की गई।') === 'partial');
    check('STILL HELD (d): a bare number equal to the day is not sourced', cc('18 अंतरिक्ष यात्री स्टेशन पर हैं') === 'partial');
    check('STILL HELD (d): right day, wrong year', cc('तस्वीर 18 दिसंबर 2025 को ली गई') === 'partial');
    check('existing (d): source numbers still match', cc('14 दिसंबर 2026 को उत्सव तस्वीर') === 'supported');
    check('FIXED quality gate: publication date in the headline/summary counts', hb.unmatchedNumbers('ग्लोबल वॉयस ने 15 सितंबर 2026 को लेख प्रकाशित किया', ['What India’s protests reveal'], ['2026-09-15T08:33:09Z']).length === 0);
    check('STILL REJECTED quality gate: a number not in the source', hb.unmatchedNumbers('15 सितंबर को 300 लोग जुटे', ['What India’s protests reveal'], ['2026-09-15T08:33:09Z']).join() === '300');

    // (d) lone [VERIFY] placeholder for a side detail (Dragonfly launch year, Juang subscriber count)
    const plan = (o: Partial<Parameters<typeof hb.markerCleanupPlan>[0]>) => hb.markerCleanupPlan({ hiHead: 'शीर्षक', hiBody: '', enHead: 'Headline', enBody: '', sufficientInformation: true, ...o });
    const dragonHi = 'ड्रैगनफ्लाई को जुलाई में प्रक्षेपित किया जाना है [पुष्टि करें: प्रक्षेपण का वर्ष और तारीख]। नासा के अनुसार यह टाइटन जाएगा।';
    const dragonEn = 'Dragonfly is scheduled to launch in July [VERIFY: launch year and date]. NASA said it will travel to Titan.';
    check('FIXED (d): one placeholder per language in the body may be removed', plan({ hiBody: dragonHi, enBody: dragonEn }).allowed);
    check('FIXED (d): removal leaves a clean sentence', hb.removeMarkers(dragonHi) === 'ड्रैगनफ्लाई को जुलाई में प्रक्षेपित किया जाना है। नासा के अनुसार यह टाइटन जाएगा।', hb.removeMarkers(dragonHi));
    check('FIXED (d): cleaned text passes the fact check', hb.checkFactCheck(base({ hiText: hb.removeMarkers(dragonHi), enText: hb.removeMarkers(dragonEn), removedMarkers: 2 })).passed);
    const doc = { type: 'doc' as const, content: [{ type: 'paragraph', content: [{ type: 'text', text: dragonHi }] }] };
    const stripped = stripMarkersInDoc(doc);
    check('FIXED (d): placeholder removed from the stored rich text', stripped.removed === 1 && !hb.MARKER.test(JSON.stringify(stripped.doc)));
    check('STILL HELD (d): two placeholders in the Hindi body (Netflix / cockroach drafts)', !plan({ hiBody: 'क [पुष्टि करें: नाम] ख [पुष्टि करें: तारीख]' }).allowed);
    check('STILL HELD (d): placeholder in the headline or summary', !plan({ hiHead: 'शीर्षक [पुष्टि करें: नाम]', hiBody: 'ठीक' }).allowed);
    check('STILL HELD (d): AI said information is insufficient', !plan({ hiBody: 'क [पुष्टि करें: नाम]', sufficientInformation: false }).allowed);
    check('STILL HELD (d): an uncleaned placeholder blocks', !hb.checkFactCheck(base({ hiText: dragonHi })).passed);

    // Pre-check before spending an AI call
    check('pre-check: election story is NOT skipped any more ((e) is rewritten, not held)', hb.precheckSourceRisk([{ ...licensed[0], title: 'How two elections reshaped the India–Bangladesh border' }]).length === 0);
    check('pre-check: allegation wording from a non-official source is skipped', hb.precheckSourceRisk([{ ...licensed[0], title: 'Contractor accused of bribery in road project' }]).some((r) => r.startsWith('(a)')));
    check('pre-check: communal riot is skipped', hb.precheckSourceRisk([{ ...licensed[0], title: 'Communal clash in town' }]).some((r) => r.startsWith('(b)')));
    check('pre-check: health story is NOT skipped any more ((g) is rewritten)', hb.precheckSourceRisk([{ ...licensed[0], title: 'सर्दी के घरेलू नुस्खे' }]).length === 0);
    check('pre-check: viral-claim story is NOT skipped any more ((c) is rewritten)', hb.precheckSourceRisk([{ ...licensed[0], title: 'Viral video claims flood in city' }]).length === 0);
    check('pre-check: NASA science story is NOT skipped', hb.precheckSourceRisk([{ ...official[0], title: 'NASA’s Dragonfly Gears Up to Probe Titan', description: 'Science instruments continue to arrive at APL.' }]).length === 0);
    check('pre-check: a discussion ("चर्चा") story is NOT skipped', hb.precheckSourceRisk([{ ...licensed[0], title: 'डिजिटल निगरानी पर चर्चा', description: 'राज्य हिंसा से सुरक्षा' }]).length === 0);
    check('pre-check: official election notice is not skipped for lack of an official source', !hb.precheckSourceRisk([{ ...official[0], title: 'Election Commission announces bypoll schedule' }]).some((r) => r.includes('without an official source')));

    // needs_research: second source → requeue; else drop after 24 h
    const at = (h: number) => new Date(Date.UTC(2026, 11, 20, h));
    const gv = { source: 'gv', sourceName: 'Global Voices', rightsMode: 'licensed', createdAt: at(0) };
    check('needs_research: waits under 24 h', needsResearchDecision({ item: { source: 'gv', since: at(1) }, members: [gv], now: at(10) }).action === 'wait');
    check('needs_research: dropped after 24 h without a second source', needsResearchDecision({ item: { source: 'gv', since: at(1) }, members: [gv], now: new Date(at(1).getTime() + 25 * 3600_000) }).action === 'drop');
    check('needs_research: a new rights-cleared source → requeued', needsResearchDecision({ item: { source: 'gv', since: at(1) }, members: [gv, { source: 'mygov', sourceName: 'MyGov', rightsMode: 'official_public', createdAt: at(5) }], now: at(6) }).action === 'requeue');
    check('needs_research: a headline-only source does not count', needsResearchDecision({ item: { source: 'gv', since: at(1) }, members: [gv, { source: 'x', sourceName: 'X', rightsMode: 'metadata_only', createdAt: at(5) }], now: at(6) }).action === 'wait');
  }

  {
    console.log('\nMaximum auto-publish (2026-12-20): rewrite instead of hold, number units, images');
    const hb = await import('../src/services/newsAutomation/hardBlocks');
    const ap = await import('../src/services/newsAutomation/autoPublish');
    const { checkClaims } = await import('../src/services/newsAutomation/factCheck');
    const img = await import('../src/services/newsAutomation/images');
    const card = await import('../src/services/newsAutomation/images/newsCard');
    const sharpLib = (await import('sharp')).default;
    const licensed = [{ trustLevel: 'high', rightsMode: 'licensed', title: 'x', description: '' }];
    const official = [{ trustLevel: 'official', rightsMode: 'official_public', title: 'x', description: '' }];
    const ok = [{ text: 'a', type: 'confirmed', check: 'supported' }];
    const base = (o: Partial<Parameters<typeof hb.evaluateHardBlocks>[0]> = {}) => ({ hiText: '', enText: '', claims: ok, aiSensitivity: [], sources: licensed, conflicts: 0, sufficientInformation: true, ...o });

    // Only a, b, d remain in evaluateHardBlocks (f is in autoPublish.ts)
    const keys = hb.evaluateHardBlocks(base()).map((c) => c.key);
    check('hard-blocks kept: (a), (b), (d) only (+ (f) in autoPublish)', keys.join(',') === 'hb_allegation,hb_communal,hb_fact_check', keys);
    check('(a) still held: allegation from a non-official source', !hb.checkAllegations(base({ hiText: 'ठेकेदार पर रिश्वत लेने का आरोप' })).passed);
    check('(b) still held: communal tension', !hb.checkCommunalTension(base({ hiText: 'मस्जिद के पास पथराव, तनाव' })).passed);

    // (c) / (e) / (g) → sentence rewrite
    const elect = { sources: licensed, aiSensitivity: [], fullText: 'उपचुनाव में मतदान हुआ' };
    check('(e) speculation sentence in an election story is flagged for removal', hb.riskySentence('सर्वे के मुताबिक कांग्रेस जीत सकती है।', elect).some((r) => r.rule === 'e'));
    check('(e) factual election sentence is kept', hb.riskySentence('उपचुनाव में 62 प्रतिशत मतदान हुआ।', elect).length === 0);
    check('(e) "forecast" outside an election story is kept (weather)', hb.riskySentence('मौसम विभाग का forecast है कि बारिश होगी।', { sources: licensed, aiSensitivity: [], fullText: 'मौसम' }).length === 0);
    const health = { sources: licensed, aiSensitivity: ['health'], fullText: 'अस्पताल में बुखार के मरीज' };
    check('(g) dosage sentence is flagged', hb.riskySentence('मरीज रोज़ 500 मिलीग्राम पैरासिटामोल लें।', health).some((r) => r.rule === 'g'));
    check('(g) home remedy sentence is flagged', hb.riskySentence('काढ़ा पीने से बुखार ठीक होता है।', health).some((r) => r.rule === 'g'));
    check('(g) hospital news sentence is kept', hb.riskySentence('जिला अस्पताल में 20 नए बिस्तर जोड़े गए।', health).length === 0);
    check('(g) official health announcement may name a medicine', hb.riskySentence('शिविर में आयरन टैबलेट बांटी जाएंगी।', { sources: official, aiSensitivity: ['health'], fullText: 'स्वास्थ्य विभाग का टीकाकरण शिविर' }).length === 0);
    check('(c) viral-claim sentence from a non-official source is flagged', hb.riskySentence('सोशल मीडिया पर वायरल वीडियो में दावा किया गया।', { sources: licensed, aiSensitivity: [], fullText: '' }).some((r) => r.rule === 'c'));
    check('(c) official source may mention a viral rumour (fact check by police)', hb.riskySentence('पुलिस ने वायरल अफवाह को फर्जी बताया।', { sources: official, aiSensitivity: [], fullText: '' }).length === 0);
    const docOf = (...paras: string[]) => ({ type: 'doc' as const, content: paras.map((t) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })) });
    const rw = ap.removeSentencesInDoc(docOf('उपचुनाव में 62 प्रतिशत मतदान हुआ। सर्वे के मुताबिक कांग्रेस जीत सकती है।', 'एग्जिट पोल में भाजपा आगे।'), (s) => (hb.riskySentence(s, elect).length ? 'e' : null));
    const rwText = JSON.stringify(rw.doc);
    check('rewrite: speculation sentences removed, fact kept, empty paragraph dropped', rw.removed.length === 2 && rwText.includes('62 प्रतिशत') && !rwText.includes('सर्वे') && !rwText.includes('एग्जिट') && (rw.doc?.content.length || 0) === 1, rw);
    check('rewrite: appendParagraph adds the source note', JSON.stringify(ap.appendParagraph(docOf('क'), 'यह खबर NASA की ओर से जारी जानकारी पर आधारित है।')).includes('NASA की ओर से'));
    check('split: Hindi danda and English full stop', hb.splitSentences('पहला वाक्य। दूसरा वाक्य! Third one. Fourth?').length === 4);

    // Number formats in the claim check
    check('numbers: "1.5 लाख" matches "150,000"', hb.missingNumbersIn('1.5 लाख किसानों को लाभ', '150,000 farmers benefit').length === 0);
    check('numbers: "250 करोड़" matches "Rs 250 crore"', hb.missingNumbersIn('250 करोड़ की परियोजना', 'Rs 250 crore project').length === 0);
    check('numbers: "2.5 billion" matches "2,500 million"', hb.missingNumbersIn('2.5 billion dollars', '2,500 million dollars').length === 0);
    check('numbers: Devanagari digits "१५०" match "150"', hb.missingNumbersIn('१५० बसें', '150 buses').length === 0);
    check('numbers: a different amount is still missing', hb.missingNumbersIn('300 करोड़ की परियोजना', 'Rs 250 crore project').join() === '300');
    check('claim check uses units: "1.5 लाख" claim supported by "150000"', checkClaims({ claims: [{ text: 'योजना से 1.5 लाख किसान लाभान्वित', type: 'official_claim', sources: [1] }], material: [{ name: 'MyGov', usable: true, text: 'Scheme benefits 150000 farmers' }], editorNotes: '', categories: [], sourcesConflict: false, sufficientInformation: true, sensitivity: [] }).claims[0].check === 'supported');
    check('places: Hindi "भोपाल" vs English "Bhopal" already match (district list)', checkClaims({ claims: [{ text: 'भोपाल में नई बसें', type: 'confirmed', sources: [1] }], material: [{ name: 'X', usable: true, text: 'New buses in Bhopal' }], editorNotes: '', categories: [{ _id: '1', name: 'भोपाल', englishName: 'Bhopal', isDistrict: true } as any], sourcesConflict: false, sufficientInformation: true, sensitivity: [] }).claims[0].check === 'supported');

    // Pre-check: only (a) and (b)
    check('pre-check: allegation still skipped (a)', hb.precheckSourceRisk([{ ...licensed[0], title: 'Contractor accused of bribery' }]).some((r) => r.startsWith('(a)')));
    check('pre-check: communal still skipped (b)', hb.precheckSourceRisk([{ ...licensed[0], title: 'Communal clash in town' }]).some((r) => r.startsWith('(b)')));

    // Images: licence filters, order, fallback card
    check('image: stock photo with people is refused', img.stockShowsPeople('Smiling businessman in office') && img.stockShowsPeople('portrait of a woman') && !img.stockShowsPeople('rain clouds over a city skyline'));
    check('image: third-party credit in a NASA feed item is not reused', img.thirdPartyCredited('The final ESA/Hubble Picture of the Month') && img.thirdPartyCredited('Photo: Getty Images') && !img.thirdPartyCredited('Four Expedition 75 flight engineers pose aboard the station'));
    const { classifyCommonsLicense } = await import('../src/services/newsAutomation/images/licensed');
    const lic = (code: string, extra: Record<string, string> = {}) => classifyCommonsLicense(Object.fromEntries(Object.entries({ License: code, LicenseShortName: code, ...extra }).map(([k, v]) => [k, { value: v }])));
    check('Commons: CC0 / CC BY / CC BY-SA accepted', lic('cc0').ok && lic('cc-by-4.0').ok && lic('cc-by-sa-4.0').ok);
    check('Commons: NC / ND / unknown / restricted refused', !lic('cc-by-nc-4.0').ok && !lic('cc-by-nd-4.0').ok && !lic('gfdl').ok && !lic('cc-by-4.0', { Restrictions: 'personality' }).ok);
    const cardPng = await card.renderNewsCard({ headline: 'मध्य प्रदेश में किसानों के लिए नई योजना: क्षेत्रीय कृषि केंद्रों में प्रशिक्षण शुरू', category: 'मध्य प्रदेश' });
    const meta = await sharpLib(cardPng).metadata();
    check('news card: 1200×630 PNG', meta.width === 1200 && meta.height === 630 && meta.format === 'png', meta);
    // stats() reads the input image, so the crop is materialised first.
    const stats = await sharpLib(await sharpLib(cardPng).extract({ left: 60, top: 260, width: 1080, height: 200 }).png().toBuffer()).stats();
    const whiteish = stats.channels.slice(0, 3).every((c) => c.max > 240);
    check('news card: Hindi headline is drawn (white text pixels in the headline area)', whiteish, stats.channels.map((c) => c.max));
    const plain = await sharpLib(await sharpLib(await card.renderNewsCard({ headline: 'क', category: '' })).extract({ left: 60, top: 400, width: 1080, height: 100 }).png().toBuffer()).stats();
    check('news card: a 1-letter headline leaves the lower area empty (text placement is real)', plain.channels.slice(0, 3).every((c) => c.max < 200), plain.channels.map((c) => c.max));
    const { parseFeedXml, feedImageUrl } = await import('../src/services/newsAutomation/feedParser');
    const glued = '<?xml version="1.0"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"xmlns:media="http://search.yahoo.com/mrss/"><channel><title>T</title><item><title>A</title><link>https://x.org/a</link><enclosure url="https://x.org/a.jpg" type="image/jpeg"/></item></channel></rss>';
    const gp = parseFeedXml(glued);
    check('feed parser: glued xmlns attributes (NASA Science) are tolerated', gp.items.length === 1 && gp.items[0].imageUrl === 'https://x.org/a.jpg');
    check('feed image: <img> in the description is found', feedImageUrl({ description: '<p><img src="https://x.org/b.jpg?w=1&amp;h=2"/></p>' }) === 'https://x.org/b.jpg?w=1&h=2');
    check('news card: headline tidied (no placeholders, ≤160 chars)', !card.cardHeadline('शीर्षक [पुष्टि करें: नाम]').includes('[') && card.cardHeadline('क '.repeat(200)).length <= 161);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
