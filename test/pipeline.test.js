import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpDb, testConfig, insertFeed, mockLlm } from './helpers.js';
import { processArticle } from '../src/pipeline/process.js';
import { buildFlash } from '../src/pipeline/flash.js';
import { computeVerification, isOfficialUrl } from '../src/pipeline/verify.js';
import { validate, FLASH_SCHEMA } from '../src/lib/schema.js';
import { sha256, normalizeText } from '../src/lib/text.js';
import { heuristicRelevance, detectWireAgency } from '../src/pipeline/classify.js';

const cfg = testConfig();
let k = 0;
function addArticle(db, feed, { title, description = '', author = null, minsAgo = 5, language }) {
  k++;
  const url = `https://${feed.host}/s/${k}`;
  const pub = new Date(Date.now() - minsAgo * 60_000).toISOString();
  return Number(db.run(`INSERT INTO raw_article(feed_id, publisher, guid, url, url_canonical, title, description, language, author, published_at, fetched_at, title_hash)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, feed.id, feed.publisher, url, url, url, title, description, language || feed.language, author, pub, new Date().toISOString(),
  sha256(normalizeText(title))).lastInsertRowid);
}
const flashOf = (db, articleId) => {
  const a = db.get('SELECT event_id FROM raw_article WHERE id = ?', articleId);
  const f = db.get('SELECT * FROM flash WHERE event_id = ?', a.event_id);
  return f ? { ...f, payload: JSON.parse(f.payload_json) } : null;
};

const TN = { headline_en: 'Tamil Nadu Assembly passes bill on state education policy', entities: { people: [], parties: ['DMK'], organizations: ['Tamil Nadu Assembly'], locations: ['Chennai'] }, states: ['Tamil Nadu'] };

test('cross-language deduplication: English + Hindi reports of the same event form one corroborated flash', async () => {
  const db = tmpDb();
  const en = insertFeed(db, { publisher: 'thehindu.com' });
  const hi = insertFeed(db, { publisher: 'amarujala.com', language: 'hi' });
  const llm = mockLlm(db, cfg, {
    'Assembly passes education bill': TN,
    'विधानसभा ने शिक्षा विधेयक पारित किया': { ...TN, headline_en: 'Tamil Nadu Assembly passes state education policy bill' },
  });
  const a1 = addArticle(db, en, { title: 'Tamil Nadu: Assembly passes education bill' });
  const a2 = addArticle(db, hi, { title: 'तमिलनाडु विधानसभा ने शिक्षा विधेयक पारित किया' });
  await processArticle(db, a1, { llm, cfg });
  const r2 = await processArticle(db, a2, { llm, cfg });
  assert.equal(db.get('SELECT COUNT(*) c FROM news_event').c, 1);
  const f = flashOf(db, a2);
  assert.equal(f.payload.verification_status, 'corroborated');
  assert.equal(f.payload.related_sources.length, 1);
  assert.equal(f.payload.headline_en, 'Combined headline for event'); // synthesis used
  assert.equal(r2.flash.revision, 2);
  assert.deepEqual(validate(FLASH_SCHEMA, f.payload), []);
});

test('unrelated stories do not cluster', async () => {
  const db = tmpDb();
  const a = insertFeed(db);
  const b = insertFeed(db);
  const llm = mockLlm(db, cfg, {
    'education bill': TN,
    'Maharashtra': { headline_en: 'Maharashtra Congress names candidates for municipal polls', entities: { people: [], parties: ['INC'], organizations: [], locations: ['Mumbai'] }, states: ['Maharashtra'], topics: ['elections'] },
  });
  await processArticle(db, addArticle(db, a, { title: 'Tamil Nadu education bill passed' }), { llm, cfg });
  await processArticle(db, addArticle(db, b, { title: 'Maharashtra Congress candidates list' }), { llm, cfg });
  assert.equal(db.get('SELECT COUNT(*) c FROM news_event').c, 2);
});

test('wire copy repeated by different publishers is not independent corroboration', async () => {
  const db = tmpDb();
  const a = insertFeed(db, { publisher: 'pubA.com' });
  const b = insertFeed(db, { publisher: 'pubB.com' });
  const llm = mockLlm(db, cfg, { 'bypoll': { headline_en: 'Election Commission announces bypoll schedule for Kerala seat', topics: ['elections'], states: ['Kerala'], entities: { people: [], parties: [], organizations: ['Election Commission'], locations: [] } } });
  const desc = 'New Delhi, Dec 3 (PTI) The Election Commission on Thursday announced the schedule for the bypoll.';
  await processArticle(db, addArticle(db, a, { title: 'EC announces bypoll schedule in Kerala', description: desc }), { llm, cfg });
  const id2 = addArticle(db, b, { title: 'EC announces bypoll schedule for Kerala', description: desc });
  await processArticle(db, id2, { llm, cfg });
  const f = flashOf(db, id2);
  assert.equal(db.get('SELECT COUNT(*) c FROM event_source').c, 2);
  assert.equal(f.payload.verification_status, 'unverified_single_source');
  assert.match(f.payload.caveat, /same PTI wire report/);
});

test('near-identical syndicated text without a byline is also collapsed', async () => {
  const db = tmpDb();
  const a = insertFeed(db, { publisher: 'one.com' });
  const b = insertFeed(db, { publisher: 'two.com' });
  const llm = mockLlm(db, cfg, { 'Governor': { headline_en: 'Governor returns bill to Punjab assembly', states: ['Punjab'], entities: { people: [], parties: [], organizations: ['Punjab Assembly'], locations: [] } } });
  const text = 'The Governor on Thursday returned the bill to the Punjab assembly seeking reconsideration of two clauses, officials said.';
  await processArticle(db, addArticle(db, a, { title: 'Governor returns bill to Punjab assembly', description: text }), { llm, cfg });
  const id2 = addArticle(db, b, { title: 'Governor returns bill to Punjab assembly', description: text });
  await processArticle(db, id2, { llm, cfg });
  assert.equal(flashOf(db, id2).payload.verification_status, 'unverified_single_source');
});

test('same owner (e.g. India Today + Aaj Tak) counts once', () => {
  const v = computeVerification({ groups: ['india-today-group', 'india-today-group'] });
  assert.equal(v.status, 'unverified_single_source');
  assert.equal(computeVerification({ groups: ['thehindu.com', 'hindustantimes.com'] }).status, 'corroborated');
});

test('official confirmation requires an official-domain record; disputed requires conflicting evidence', () => {
  assert.ok(isOfficialUrl('https://eci.gov.in/press'));
  assert.ok(isOfficialUrl('https://pib.gov.in/PressRelease.aspx?x=1'));
  assert.ok(!isOfficialUrl('https://gov.in.evil.com/'));
  assert.ok(!isOfficialUrl('http://eci.gov.in/'));
  assert.equal(computeVerification({ groups: ['a'], evidence: [{ kind: 'official_record' }] }).status, 'officially_confirmed');
  const d = computeVerification({ groups: ['a', 'b'], evidence: [{ kind: 'conflicting_report' }] });
  assert.equal(d.status, 'disputed');
  assert.ok(d.reviewReasons.includes('disputed'));
});

test('high-stakes single-source claims are prominently unverified and sent to review', async () => {
  const db = tmpDb();
  const a = insertFeed(db);
  const llm = mockLlm(db, cfg, { 'clash': { headline_en: 'Clashes reported during rally in Manipur, says local outlet', topics: ['protests'], states: ['Manipur'], urgency: 'breaking',
    sensitivity: { election_result: false, unrest: true, national_security: false, communal: false, legal: false, defamation_risk: false } } });
  const id = addArticle(db, a, { title: 'clash at BJP rally in Manipur' });
  await processArticle(db, id, { llm, cfg });
  const f = flashOf(db, id);
  assert.equal(f.status, 'published'); // default policy: publish flagged
  assert.match(f.payload.caveat, /^UNVERIFIED high-stakes report \(unrest\)/);
  assert.equal(db.get("SELECT COUNT(*) c FROM review_task WHERE status='open'").c, 1);
});

test('review gate: potentially defamatory single-source allegation is held until a human approves', async () => {
  const db = tmpDb();
  const a = insertFeed(db);
  const llm = mockLlm(db, cfg, { 'scam': { headline_en: 'Opposition leader alleges minister involved in tender irregularities', claim_type: 'allegation',
    sensitivity: { election_result: false, unrest: false, national_security: false, communal: false, legal: false, defamation_risk: true } } });
  const id = addArticle(db, a, { title: 'Opposition leader alleges scam by Delhi minister' });
  await processArticle(db, id, { llm, cfg });
  let f = flashOf(db, id);
  assert.equal(f.status, 'held_for_review');
  assert.equal(f.payload.status, 'held_for_review');
  const task = db.get("SELECT * FROM review_task WHERE status='open'");
  assert.match(task.reason, /potential_defamation/);
  // Approve -> published; reprocessing does not re-hold for the same reasons
  db.run("UPDATE review_task SET status='approved', resolved_by='editor' WHERE id=?", task.id);
  await buildFlash(db, f.event_id, { cfg, reason: 'review_approved', actor: 'user:editor' });
  f = flashOf(db, id);
  assert.equal(f.status, 'published');
  await buildFlash(db, f.event_id, { cfg });
  assert.equal(flashOf(db, id).status, 'published');
});

test('revision history is preserved and unchanged rebuilds do not create revisions', async () => {
  const db = tmpDb();
  const a = insertFeed(db);
  const llm = mockLlm(db, cfg, { 'education': TN });
  const id = addArticle(db, a, { title: 'Tamil Nadu education bill' });
  await processArticle(db, id, { llm, cfg });
  const f = flashOf(db, id);
  const r = await buildFlash(db, f.event_id, { llm, cfg });
  assert.equal(r.changed, false);
  db.run("INSERT INTO claim_evidence(event_id, kind, url, description, added_by, added_at) VALUES (?, 'official_record', 'https://tnassembly.gov.in/bill', 'Gazette', 'ed', ?)", f.event_id, new Date().toISOString());
  const r2 = await buildFlash(db, f.event_id, { llm, cfg, reason: 'evidence_added' });
  assert.equal(r2.revision, 2);
  const revs = db.all('SELECT revision, reason FROM flash_revision WHERE flash_id = ? ORDER BY revision', f.id);
  assert.deepEqual(revs.map((x) => x.revision), [1, 2]);
  assert.equal(JSON.parse(db.get('SELECT payload_json FROM flash_revision WHERE flash_id=? AND revision=1', f.id).payload_json).verification_status, 'unverified_single_source');
  assert.equal(flashOf(db, id).payload.verification_status, 'officially_confirmed');
});

test('model-detected conflicts mark the flash disputed and open a review', async () => {
  const db = tmpDb();
  const a = insertFeed(db, { publisher: 'x.com' });
  const b = insertFeed(db, { publisher: 'y.com' });
  const llm = mockLlm(db, cfg, { __conflict: true, 'trust vote': { headline_en: 'Karnataka government wins trust vote in assembly', states: ['Karnataka'], entities: { people: [], parties: ['INC'], organizations: ['Karnataka Assembly'], locations: [] } } });
  await processArticle(db, addArticle(db, a, { title: 'Karnataka trust vote won 120' }), { llm, cfg });
  const id = addArticle(db, b, { title: 'Karnataka trust vote won 118' });
  await processArticle(db, id, { llm, cfg });
  const f = flashOf(db, id);
  assert.equal(f.payload.verification_status, 'disputed');
  assert.match(f.payload.caveat, /vote count/);
});

test('invalid model output is rejected, retried once, and recorded', async () => {
  const db = tmpDb();
  const a = insertFeed(db);
  const llm = mockLlm(db, cfg, { 'education': TN }, { invalidFirst: true });
  const id = addArticle(db, a, { title: 'Tamil Nadu education bill' });
  const r = await processArticle(db, id, { llm, cfg });
  assert.equal(r.outcome, 'done');
  assert.equal(db.get('SELECT COUNT(*) c FROM model_call WHERE ok = 0').c, 1);
  assert.match(db.get('SELECT error FROM model_call WHERE ok = 0').error, /invalid_output/);
});

test('LLM outage falls back to heuristic headline-only flashes with honest caveats', async () => {
  const db = tmpDb();
  const hi = insertFeed(db, { language: 'hi', publisher: 'hi.com' });
  const llm = mockLlm(db, cfg, {}, { fail: true });
  const id = addArticle(db, hi, { title: 'मुख्यमंत्री ने विधानसभा में बजट पेश किया' });
  const r = await processArticle(db, id, { llm, cfg });
  assert.equal(r.outcome, 'fallback');
  const f = flashOf(db, id).payload;
  assert.equal(f.ai_generated, false);
  assert.equal(f.original_language, 'hi');
  assert.match(f.caveat, /translation pending/);
  assert.match(f.why_it_matters, /Unknown/);
});

test('cost ceiling stops model calls and uses fallback', async () => {
  const db = tmpDb();
  const a = insertFeed(db);
  db.run("INSERT INTO model_call(at, provider, model, purpose, cost_usd, ok) VALUES (?, 'anthropic', 'm', 'x', 999, 1)", new Date().toISOString());
  const llm = mockLlm(db, cfg, { 'education': TN });
  assert.equal(llm.available, false);
  const r = await processArticle(db, addArticle(db, a, { title: 'Kerala Assembly education bill passed by government' }), { llm, cfg });
  assert.equal(r.outcome, 'fallback');
  assert.equal(llm.callCount(), 0);
});

test('sports/entertainment items are dropped without spending model tokens', async () => {
  const db = tmpDb();
  const a = insertFeed(db, { beat: 'national_politics' });
  const llm = mockLlm(db, cfg, {});
  const r = await processArticle(db, addArticle(db, a, { title: 'India beat Australia in second ODI as cricket fans celebrate' }), { llm, cfg });
  assert.equal(r.outcome, 'irrelevant');
  assert.equal(llm.callCount(), 0);
  assert.ok(heuristicRelevance({ title: 'Cricket star joins BJP ahead of polls', beat: 'politics' }).score > 0);
});

test('processing is idempotent', async () => {
  const db = tmpDb();
  const a = insertFeed(db);
  const llm = mockLlm(db, cfg, { 'education': TN });
  const id = addArticle(db, a, { title: 'Tamil Nadu education bill' });
  await processArticle(db, id, { llm, cfg });
  const before = llm.callCount();
  const r = await processArticle(db, id, { llm, cfg });
  assert.equal(r.outcome, 'already_processed');
  assert.equal(llm.callCount(), before);
  assert.equal(db.get('SELECT COUNT(*) c FROM event_source').c, 1);
});

test('wire agency detection', () => {
  assert.equal(detectWireAgency({ description: 'New Delhi, Dec 3 (PTI) The...' }), 'PTI');
  assert.equal(detectWireAgency({ author: 'ANI' }), 'ANI');
  assert.equal(detectWireAgency({ title: 'Ministers meet in Delhi', description: 'Appointed officials met.' }), null);
});

test('stories that only share a party name are NOT merged (no false corroboration)', async () => {
  const db = tmpDb();
  const a = insertFeed(db, { publisher: 'p1.com' });
  const b = insertFeed(db, { publisher: 'p2.com' });
  const llm = mockLlm(db, cfg, {
    'delimitation': { headline_en: 'Tamil Nadu minister alleges DMK backed delimitation bill', entities: { people: [], parties: ['DMK'], organizations: [], locations: [] } },
    'alliance': { headline_en: 'Rahul Gandhi comments on ties with DMK and INDIA bloc', entities: { people: ['Rahul Gandhi'], parties: ['DMK'], organizations: [], locations: [] } },
  });
  await processArticle(db, addArticle(db, a, { title: 'DMK delimitation story' }), { llm, cfg });
  const id = addArticle(db, b, { title: 'DMK alliance story' });
  await processArticle(db, id, { llm, cfg });
  assert.equal(db.get('SELECT COUNT(*) c FROM news_event').c, 2);
  assert.equal(flashOf(db, id).payload.verification_status, 'unverified_single_source');
});

test('sentiment: model value is carried to the flash; fallback uses the tone lexicon', async () => {
  const db = tmpDb();
  const a = insertFeed(db);
  const llm = mockLlm(db, cfg, { 'violence': { headline_en: 'Violence reported after municipal poll results in Howrah', sentiment: 'negative', states: ['West Bengal'] } });
  const id = addArticle(db, a, { title: 'Election violence in Howrah, West Bengal' });
  await processArticle(db, id, { llm, cfg });
  assert.equal(flashOf(db, id).payload.sentiment, 'negative');
  const { heuristicSentiment } = await import('../src/pipeline/classify.js');
  assert.equal(heuristicSentiment('Cabinet approves new metro project, CM inaugurates station'), 'positive');
  assert.equal(heuristicSentiment('MLA arrested in bribery scam'), 'negative');
  assert.equal(heuristicSentiment('Parliament session to begin on Monday'), 'neutral');
});

test('India scope: world politics is excluded, Indian politics (any language) passes', async () => {
  const { isIndiaRelated } = await import('../src/pipeline/classify.js');
  for (const t of ['Burnham Heads to Commonwealth Summit Facing UK Reparations Call', 'Japan Works to Shield Takaichi From Any Xi Snub at China Summit',
    "Paraguay's New President Overhauls Cabinet After Peña Ouster", 'US Congress passes budget bill', 'UK Parliament debates immigration'])
    assert.equal(isIndiaRelated(t), false, t);
  for (const t of ['Tech advances making drug detection harder: Karnataka Minister', 'Nitin Nabin Says BJP To Contest Uttarakhand Polls',
    'Youth Congress workers protest at Telangana Bhavan', 'Jaishankar meets Chinese counterpart at SCO', 'मुख्यमंत्री ने विधानसभा में बजट पेश किया',
    'திமுக அரசு புதிய திட்டம்', 'তৃণমূলের নতুন প্রার্থী তালিকা'])
    assert.equal(isIndiaRelated(t), true, t);
  const db = tmpDb();
  const a = insertFeed(db);
  const llm = mockLlm(db, cfg, {});
  const r = await processArticle(db, addArticle(db, a, { title: 'Paraguay president overhauls cabinet after election defeat' }), { llm, cfg });
  assert.equal(r.outcome, 'not_india');
  assert.equal(llm.callCount(), 0);
});

test('already published non-India flashes are swept out of the feed', async () => {
  const { sweepOutOfScope } = await import('../src/pipeline/flash.js');
  const db = tmpDb();
  const a = insertFeed(db);
  const llm = mockLlm(db, cfg, { 'Commonwealth': { headline_en: 'Burnham heads to Commonwealth summit facing reparations call', states: [] } });
  // bypass the new pre-check to simulate a flash published before it existed
  const id = addArticle(db, a, { title: 'Commonwealth summit minister cabinet' });
  await processArticle(db, id, { llm, cfg, reenrich: true });
  assert.equal(flashOf(db, id).status, 'published');
  assert.equal(sweepOutOfScope(db), 1);
  assert.equal(flashOf(db, id).status, 'out_of_scope');
  assert.equal(sweepOutOfScope(db), 0);
});

test('regional-language story is deferred (not dropped) while the model is unavailable, then processed when it returns', async () => {
  const db = tmpDb();
  const mr = insertFeed(db, { publisher: 'tv9marathi.com', language: 'mr' });
  const id = addArticle(db, mr, { title: 'मुख्यमंत्र्यांनी मंत्रिमंडळ विस्ताराची घोषणा केली' });
  const off = await processArticle(db, id, { llm: null, cfg });
  assert.equal(off.outcome, 'deferred');
  assert.equal(db.get('SELECT enrich_status s FROM raw_article WHERE id = ?', id).s, 'deferred');
  const llm = mockLlm(db, cfg, { 'मंत्रिमंडळ विस्ताराची': { headline_en: 'Maharashtra Chief Minister announces cabinet expansion', states: ['Maharashtra'] } });
  const on = await processArticle(db, id, { llm, cfg, reenrich: true });
  assert.notEqual(on.outcome, 'deferred');
  assert.notEqual(on.outcome, 'irrelevant');
});

test('foreign-media report about India without political keywords is judged by the model, not dropped', async () => {
  const db = tmpDb();
  const intl = insertFeed(db, { publisher: 'khaleejtimes.com', language: 'en' });
  db.run("UPDATE feed_source SET scope = 'international' WHERE id = ?", intl.id);
  const id = addArticle(db, intl, { title: "India's top court orders review of Kashmir detentions" });
  const off = await processArticle(db, id, { llm: null, cfg });
  assert.equal(off.outcome, 'deferred');
  const llm = mockLlm(db, cfg, { 'Kashmir detentions': { headline_en: "India's Supreme Court orders review of Kashmir detentions", states: ['Jammu and Kashmir'] } });
  const on = await processArticle(db, id, { llm, cfg, reenrich: true });
  assert.ok(!['deferred', 'irrelevant'].includes(on.outcome), on.outcome);
  // The same headline from an Indian outlet still goes through the normal keyword check.
  const ind = insertFeed(db, { publisher: 'example.in', language: 'en' });
  const id2 = addArticle(db, ind, { title: "India's top court orders review of Kashmir detentions" });
  assert.notEqual((await processArticle(db, id2, { llm: null, cfg })).outcome, 'deferred');
});

test('per-subject tone: each named subject is rated on its own and carried on the story', async () => {
  const { mergeTones } = await import('../src/pipeline/flash.js');
  const db = tmpDb();
  const feed = insertFeed(db, {});
  const id = addArticle(db, feed, { title: 'Congress slams BJP government over delimitation bill in Lok Sabha' });
  const llm = mockLlm(db, cfg, { 'Congress slams BJP': { headline_en: 'Congress criticises BJP government over delimitation bill',
    tones: [{ name: 'BJP', kind: 'party', tone: 'negative', confidence: 0.8, reason: 'Criticised by the opposition over the bill' },
      { name: 'Indian National Congress', kind: 'party', tone: 'neutral', confidence: 0.7, reason: 'Makes the criticism' },
      { name: 'Rahul Gandhi', kind: 'person', tone: 'Positive', confidence: 0.3 }] } });
  const out = await processArticle(db, id, { llm, cfg });
  assert.ok(out.flash || out.eventId);
  const f = flashOf(db, id);
  const T = f.payload.tones;
  assert.equal(T.BJP.tone, 'negative');
  assert.equal(T.INC.tone, 'neutral');
  assert.equal(T["Rahul Gandhi"].tone, 'neutral', 'low confidence counts as neutral');
  // Majority across reports; a positive/negative tie is neutral.
  const m = mergeTones([{ enr: { tones: [{ name: 'AAP', kind: 'party', tone: 'positive' }] } }, { enr: { tones: [{ name: 'AAP', kind: 'party', tone: 'negative' }] } }]);
  assert.equal(m.AAP.tone, 'neutral');
  assert.equal(mergeTones([{ enr: {} }]), undefined);
});
