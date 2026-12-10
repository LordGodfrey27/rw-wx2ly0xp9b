import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDb, testConfig, POLICY, insertFeed, publicLookup, rss, rfc822, mockFetch, mockLlm } from './helpers.js';
import { enqueue, claimJob, failJob, completeJob, recoverExpiredLeases, retryDeadJob } from '../src/worker/queue.js';
import { createWorker } from '../src/worker/index.js';
import { exportSiteData } from '../src/worker/run-once.js';
import { Db, migrate, pendingMigrations } from '../src/db/index.js';
import os from 'node:os';

test('enqueue is idempotent by dedupe key', () => {
  const db = tmpDb();
  const a = enqueue(db, 'poll_feed', { feedId: 'x' }, { dedupeKey: 'poll:x:1' });
  const b = enqueue(db, 'poll_feed', { feedId: 'x' }, { dedupeKey: 'poll:x:1' });
  assert.equal(a.id, b.id);
  assert.equal(b.created, false);
  assert.equal(db.get('SELECT COUNT(*) c FROM job').c, 1);
});

test('retries with backoff, then dead-letter with JobFailure rows and an admin alert', () => {
  const db = tmpDb();
  enqueue(db, 'process_article', { articleId: 1 }, { maxAttempts: 3 });
  for (let i = 1; i <= 3; i++) {
    const job = claimJob(db, 'w1', { now: new Date(Date.now() + i * 3600_000) });
    assert.ok(job, `attempt ${i} claimable`);
    assert.equal(job.attempts, i);
    const { dead } = failJob(db, job, new Error(`fail ${i}`), { now: new Date(Date.now() + i * 3600_000) });
    assert.equal(dead, i === 3);
  }
  assert.equal(db.get('SELECT status FROM job').status, 'dead');
  assert.equal(db.get('SELECT COUNT(*) c FROM job_failure').c, 3);
  assert.equal(db.get('SELECT COUNT(*) c FROM job_failure WHERE dead = 1').c, 1);
  assert.equal(db.get("SELECT COUNT(*) c FROM admin_alert WHERE kind='job_dead'").c, 1);
  assert.equal(retryDeadJob(db, db.get('SELECT id FROM job').id), 1);
  assert.equal(db.get('SELECT status FROM job').status, 'queued');
});

test('permanent errors dead-letter immediately', () => {
  const db = tmpDb();
  enqueue(db, 'x', {}, { maxAttempts: 5 });
  const job = claimJob(db, 'w');
  const e = new Error('schema'); e.permanent = true;
  assert.equal(failJob(db, job, e).dead, true);
});

test('restart recovery: expired leases from a crashed worker are re-queued', () => {
  const db = tmpDb();
  enqueue(db, 'poll_feed', { feedId: 'a' });
  const job = claimJob(db, 'crashed-worker', { leaseMs: 1000 });
  assert.equal(db.get('SELECT status FROM job WHERE id=?', job.id).status, 'running');
  assert.equal(claimJob(db, 'w2'), null);
  assert.equal(recoverExpiredLeases(db, new Date(Date.now() + 5000)), 1);
  const again = claimJob(db, 'w2');
  assert.equal(again.id, job.id);
  completeJob(db, again);
  assert.equal(db.get('SELECT status FROM job WHERE id=?', job.id).status, 'done');
});

test('end-to-end: worker polls feeds unattended, processes items and publishes flashes; heartbeat recorded', async () => {
  const db = tmpDb();
  const cfg = testConfig();
  const a = insertFeed(db, { publisher: 'hindu.example' });
  const b = insertFeed(db, { publisher: 'ht.example' });
  const now = rfc822(new Date(Date.now() - 10 * 60_000));
  const fetchImpl = mockFetch({
    [a.url]: { body: rss([{ title: 'Bihar assembly passes land bill', link: 'https://hindu.example/1', pubDate: now },
      { title: 'Box office: new film crosses milestone', link: 'https://hindu.example/2', pubDate: now }]) },
    [b.url]: { body: rss([{ title: 'Land reform bill cleared by Bihar assembly', link: 'https://ht.example/1', pubDate: now }]) },
  });
  const llm = mockLlm(db, cfg, {
    'Bihar assembly passes land bill': { headline_en: 'Bihar Assembly passes land reform bill', states: ['Bihar'], entities: { people: [], parties: [], organizations: ['Bihar Assembly'], locations: [] } },
    'Land reform bill cleared': { headline_en: 'Bihar Assembly clears land reform bill', states: ['Bihar'], entities: { people: [], parties: [], organizations: ['Bihar Assembly'], locations: [] } },
  });
  const w = createWorker({ db, cfg, catalog: { policy: POLICY, healthChecks: {} }, llm, fetchImpl, lookup: publicLookup, workerId: 'test-worker' });
  w.heartbeat();
  w.scheduleDuePolls();
  await w.drain();
  assert.equal(db.get("SELECT COUNT(*) c FROM feed_poll WHERE status='ok'").c, 2);
  assert.equal(db.get("SELECT COUNT(*) c FROM raw_article WHERE enrich_status='irrelevant'").c, 1);
  const flashes = db.all("SELECT payload_json FROM flash WHERE status='published'").map((r) => JSON.parse(r.payload_json));
  assert.equal(flashes.length, 1);
  assert.equal(flashes[0].verification_status, 'corroborated');
  assert.equal(db.get("SELECT COUNT(*) c FROM job WHERE status != 'done'").c, 0);
  assert.ok(db.get("SELECT beat_at FROM worker_heartbeat WHERE worker_id='test-worker'"));
  assert.ok(db.get("SELECT COUNT(*) c FROM agent_run WHERE status='ok'").c >= 4);
  // Next poll is scheduled in the future (respecting the interval), so nothing new is due.
  assert.equal(w.scheduleDuePolls(), 0);
  // Static-site export used by the GitHub Pages deployment
  const data = exportSiteData(db, cfg);
  assert.equal(data.schema_version, '1.0');
  assert.equal(data.flashes.length, 1);
  assert.equal(data.sources.length, 2);
  assert.ok(data.revisions[data.flashes[0].event_key].length >= 1);
  assert.ok(data.status.ingest.ok);
  assert.ok(!JSON.stringify(data).includes('description'), 'teasers must not be exported');
});

test('worker stop releases leases and removes its heartbeat', async () => {
  const db = tmpDb();
  const w = createWorker({ db, cfg: testConfig(), catalog: { policy: POLICY, healthChecks: {} }, llm: null, fetchImpl: mockFetch({}), lookup: publicLookup, workerId: 'w-stop' });
  w.heartbeat();
  enqueue(db, 'maintenance', {});
  claimJob(db, 'w-stop');
  await w.stop(10);
  assert.equal(db.get("SELECT status FROM job").status, 'queued');
  assert.equal(db.get("SELECT COUNT(*) c FROM worker_heartbeat").c, 0);
});

test('maintenance raises a stale-ingest alert when feeds stop updating', () => {
  const db = tmpDb();
  insertFeed(db);
  db.run('UPDATE feed_source SET last_success_at = ?', new Date(Date.now() - 3 * 3600_000).toISOString());
  const w = createWorker({ db, cfg: testConfig(), catalog: { policy: POLICY, healthChecks: {} }, llm: null, fetchImpl: mockFetch({}), lookup: publicLookup });
  w.maintenance();
  assert.equal(db.get("SELECT COUNT(*) c FROM admin_alert WHERE kind='ingest_stale'").c, 1);
});

test('migrations: fresh database gets every model table; re-running is a no-op', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipf-mig-'));
  const db = new Db(path.join(dir, 'm.sqlite'));
  assert.deepEqual(migrate(db), ['001_init.sql', '002_sentiment.sql', '003_item_source.sql', '004_feed_options.sql', '005_sort_by_first_report.sql', '006_social.sql', '007_social_verified_authors.sql', '008_social_refresh_now.sql', '009_social_author.sql', '010_social_refresh_now.sql', '011_social_refresh_now.sql', '012_social_refresh_after_query_change.sql', '013_daily_briefing.sql', '014_alerts.sql', '015_scope.sql']);
  assert.deepEqual(migrate(db), []);
  assert.deepEqual(pendingMigrations(db), []);
  const tables = new Set(db.all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name));
  for (const t of ['feed_source', 'feed_poll', 'raw_article', 'news_event', 'event_source', 'claim_evidence', 'flash', 'flash_revision',
    'review_task', 'agent_run', 'job', 'job_failure', 'admin_audit_log', 'admin_user', 'model_call', 'worker_heartbeat', 'admin_alert']) {
    assert.ok(tables.has(t), `missing ${t}`);
  }
  // Uniqueness constraints that make ingestion idempotent
  db.run("INSERT INTO feed_source(id,name,url,host,publisher,language,beat,tier,source_type,poll_interval_minutes,catalog_enabled,verification_state,created_at,updated_at) VALUES ('f','f','https://f','f','p','en','b','high','t',5,1,'v','t','t')");
  const ins = () => db.run("INSERT INTO raw_article(feed_id,publisher,guid,url,url_canonical,title,language,fetched_at,title_hash) VALUES ('f','p','g','u','u','t','en','t','h')");
  ins();
  assert.throws(ins, /UNIQUE/);
});

test('re-enrich: an item still waiting after an earlier attempt (AI was down) is queued again', async () => {
  const { enqueue } = await import('../src/worker/queue.js');
  const db = tmpDb();
  const a = enqueue(db, 'process_article', { articleId: 1, reenrich: true }, { dedupeKey: 'reenrich:1' });
  db.run("UPDATE job SET status='done' WHERE id=?", a.id);
  assert.equal(enqueue(db, 'process_article', { articleId: 1, reenrich: true }, { dedupeKey: 'reenrich:1' }).requeued, undefined);
  assert.equal(enqueue(db, 'process_article', { articleId: 1, reenrich: true }, { dedupeKey: 'reenrich:1', requeueIfFinished: true }).requeued, true);
});

test('auto-disabled feed that worked recently gets a retry after 6 hours; never-working feeds stay off', async () => {
  const db = tmpDb();
  const { createWorker } = await import('../src/worker/index.js');
  const ok = insertFeed(db, { id: 'was-ok' }), never = insertFeed(db, { id: 'never-ok' });
  const old = new Date(Date.now() - 7 * 3600_000).toISOString(), day = new Date(Date.now() - 24 * 3600_000).toISOString();
  db.run("UPDATE feed_source SET disabled_reason='Auto-disabled after 3 consecutive failures: HTTP 403', consecutive_failures=3, last_success_at=?, last_polled_at=?, updated_at=datetime('now') WHERE id=?", day, old, ok.id);
  db.run("UPDATE feed_source SET disabled_reason='Auto-disabled after 3 consecutive failures: HTTP 403', consecutive_failures=3, last_success_at=NULL, last_polled_at=? WHERE id=?", old, never.id);
  createWorker({ db, cfg: testConfig(), catalog: { policy: POLICY, healthChecks: {} }, llm: null, fetchImpl: mockFetch({}), lookup: publicLookup, workerId: 'w-revive' }).maintenance();
  const a = db.get('SELECT disabled_reason, consecutive_failures FROM feed_source WHERE id=?', ok.id);
  assert.equal(a.disabled_reason, null); assert.equal(a.consecutive_failures, 2);
  assert.ok(db.get('SELECT disabled_reason FROM feed_source WHERE id=?', never.id).disabled_reason);
});

test('a feed retried within the last 6 hours is not retried again yet', async () => {
  const db = tmpDb();
  const { createWorker } = await import('../src/worker/index.js');
  const f = insertFeed(db, { id: 'recent-fail' });
  db.run("UPDATE feed_source SET disabled_reason='Auto-disabled after 3 consecutive failures: x', last_success_at=?, last_polled_at=? WHERE id=?",
    new Date(Date.now() - 86400_000).toISOString(), new Date(Date.now() - 3600_000).toISOString(), f.id);
  createWorker({ db, cfg: testConfig(), catalog: { policy: POLICY, healthChecks: {} }, llm: null, fetchImpl: mockFetch({}), lookup: publicLookup, workerId: 'w-r2' }).maintenance();
  assert.ok(db.get('SELECT disabled_reason FROM feed_source WHERE id=?', f.id).disabled_reason);
});
