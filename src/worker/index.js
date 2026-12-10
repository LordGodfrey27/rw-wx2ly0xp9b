// Always-on ingestion worker. Runs independently of any browser session.
// Start: npm run worker   (run as a separate long-lived process/service from the web server)
import os from 'node:os';
import crypto from 'node:crypto';
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { openDb, raiseAlert } from '../db/index.js';
import { loadCatalog, syncCatalog, isFeedEnabled } from '../pipeline/catalog.js';
import { enqueue, claimJob, completeJob, failJob, recoverExpiredLeases } from './queue.js';
import { pollFeed } from '../pipeline/ingest.js';
import { processArticle } from '../pipeline/process.js';
import { buildFlash } from '../pipeline/flash.js';
import { createLlm } from '../pipeline/llm.js';
import { notifyAlert } from '../pipeline/alerts.js';
import { minutesAgo } from '../lib/time.js';

export function createWorker({ db, cfg = config, catalog, llm, fetchImpl, lookup, workerId } = {}) {
  const id = workerId || `${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const policy = { ...catalog.policy, ...catalog.healthChecks };
  let running = false;
  const active = new Set();
  const timers = [];

  function scheduleDuePolls(now = new Date()) {
    const feeds = db.all('SELECT * FROM feed_source');
    let n = 0;
    for (const f of feeds) {
      if (!isFeedEnabled(f)) continue;
      if (f.next_poll_at && f.next_poll_at > now.toISOString()) continue;
      // Idempotent: one job per feed per scheduled slot.
      const r = enqueue(db, 'poll_feed', { feedId: f.id }, { dedupeKey: `poll:${f.id}:${f.next_poll_at || 'initial'}`, maxAttempts: 1 });
      if (r.created) n++;
    }
    return n;
  }

  async function runJob(job) {
    const run = Number(db.run('INSERT INTO agent_run(kind, worker_id, started_at, status) VALUES (?,?,?,?)', job.type, id, new Date().toISOString(), 'running').lastInsertRowid);
    let result;
    try {
      switch (job.type) {
        case 'poll_feed': {
          const feed = db.get('SELECT * FROM feed_source WHERE id = ?', job.payload.feedId);
          if (!feed || !isFeedEnabled(feed)) { result = { skipped: 'disabled' }; break; }
          result = await pollFeed(db, feed.id, { cfg, policy, fetchImpl, lookup, jobId: job.id });
          break;
        }
        case 'process_article':
          result = await processArticle(db, job.payload.articleId, { llm, cfg, reenrich: !!job.payload.reenrich });
          break;
        case 'rebuild_flash':
          result = await buildFlash(db, job.payload.eventId, { llm, cfg, reason: job.payload.reason || 'manual_reprocess', actor: job.payload.actor || 'agent' });
          break;
        case 'maintenance':
          result = maintenance();
          break;
        default: {
          const e = new Error(`Unknown job type ${job.type}`); e.permanent = true; throw e;
        }
      }
      completeJob(db, job);
      db.run('UPDATE agent_run SET finished_at=?, status=?, stats_json=? WHERE id=?', new Date().toISOString(), 'ok', JSON.stringify(result ?? {}).slice(0, 2000), run);
    } catch (e) {
      logger.error('job failed', { job: job.id, type: job.type, error: e });
      const { dead } = failJob(db, job, e);
      if (dead) notifyAlert(cfg, `Job ${job.id} (${job.type}) dead-lettered: ${String(e.message).slice(0, 200)}`);
      db.run('UPDATE agent_run SET finished_at=?, status=?, stats_json=? WHERE id=?', new Date().toISOString(), 'error', JSON.stringify({ error: String(e.message).slice(0, 300) }), run);
    }
  }

  function maintenance() {
    const now = Date.now();
    const iso = (h) => new Date(now - h * 3600_000).toISOString();
    db.run('DELETE FROM app_log WHERE id NOT IN (SELECT id FROM app_log ORDER BY id DESC LIMIT 20000)');
    db.run('DELETE FROM feed_poll WHERE started_at < ?', iso(24 * 30));
    db.run("DELETE FROM job WHERE status = 'done' AND updated_at < ?", iso(24 * 7));
    db.run('DELETE FROM agent_run WHERE started_at < ?', iso(24 * 14));
    // Quiet feeds (catalog: warn_if_no_new_items_hours)
    const quietH = policy.warn_if_no_new_items_hours || 24;
    for (const f of db.all('SELECT * FROM feed_source')) {
      if (!isFeedEnabled(f) || !f.last_success_at) continue;
      if (minutesAgo(f.last_new_item_at || f.created_at) > quietH * 60) raiseAlert(db, 'warn', 'feed_quiet', f.id, `No new items from ${f.id} for over ${quietH}h`);
    }
    // Global staleness
    const last = db.get('SELECT MAX(last_success_at) t FROM feed_source').t;
    if (minutesAgo(last) > cfg.staleAfterMinutes) raiseAlert(db, 'error', 'ingest_stale', null, `No successful feed poll for over ${cfg.staleAfterMinutes} minutes`);
    else db.run("UPDATE admin_alert SET acknowledged = 1 WHERE kind = 'ingest_stale' AND acknowledged = 0");
    // Feeds switched off after a run of failures get one retry every 6 hours if they worked within the last 14 days:
    // most such failures (a broken page, a temporary block) clear on their own. A further failure switches them off again.
    const revived = db.run(`UPDATE feed_source SET disabled_reason = NULL, verification_state = 'retrying', consecutive_failures = 2, next_poll_at = ?, updated_at = ?
      WHERE disabled_reason LIKE 'Auto-disabled%' AND catalog_enabled = 1 AND last_success_at >= ? AND COALESCE(last_polled_at, '') <= ?`,
      new Date().toISOString(), new Date().toISOString(), iso(14 * 24), iso(6)).changes;
    if (revived) logger.info('feeds retried after auto-disable', { revived });
    // Re-enrich recent fallback items once the LLM is available again
    let reenrich = 0;
    if (llm?.available) {
      // International (foreign-media) reports are few, so they get first call and a 9-day window (the 7-day page plus margin).
      const intl = "feed_id IN (SELECT id FROM feed_source WHERE scope = 'international')";
      const due = db.all(`SELECT id FROM raw_article WHERE (enrich_status = 'fallback' AND fetched_at >= ?)
        OR (enrich_status = 'deferred' AND COALESCE(published_at, fetched_at) >= ?)
        OR (enrich_status = 'deferred' AND ${intl} AND COALESCE(published_at, fetched_at) >= ?)
        ORDER BY (${intl}) DESC, id DESC LIMIT 50`, iso(6), iso(12), iso(9 * 24));
      for (const a of due) {
        // requeueIfFinished: an earlier attempt that ran while the AI was down left the item waiting; try again now.
        enqueue(db, 'process_article', { articleId: a.id, reenrich: true }, { dedupeKey: `reenrich:${a.id}`, maxAttempts: 2, requeueIfFinished: true });
        reenrich++;
      }
    }
    // Tone re-rating: stories from the last 9 days read before per-subject tones existed (or never read by the AI)
    // get a full AI read, a few per run and only when no fresh stories are waiting, so new coverage always comes first.
    let toneQueued = 0;
    const perRun = Number(process.env.TONE_BACKFILL_PER_RUN ?? 10);
    if (llm?.available && perRun > 0 && !db.get("SELECT 1 FROM job WHERE type = 'process_article' AND status IN ('queued', 'running') LIMIT 1")) {
      for (const a of db.all(`SELECT a.id FROM raw_article a JOIN flash f ON f.event_id = a.event_id AND f.status = 'published'
          WHERE a.enrich_status IN ('done', 'fallback') AND COALESCE(a.published_at, a.fetched_at) >= ?
          AND (a.enrichment_json IS NULL OR a.enrichment_json NOT LIKE '%"tones"%')
          ORDER BY COALESCE(a.published_at, a.fetched_at) DESC LIMIT ?`, iso(9 * 24), perRun)) {
        enqueue(db, 'process_article', { articleId: a.id, reenrich: true }, { dedupeKey: `tones:${a.id}`, maxAttempts: 1 });
        toneQueued++;
      }
    }
    return { reenrichQueued: reenrich, toneQueued };
  }

  function heartbeat() {
    const now = new Date().toISOString();
    db.run(`INSERT INTO worker_heartbeat(worker_id, pid, started_at, beat_at, info_json) VALUES (?,?,?,?,?)
        ON CONFLICT(worker_id) DO UPDATE SET beat_at=excluded.beat_at, info_json=excluded.info_json`,
    id, process.pid, now, now, JSON.stringify({ active: active.size, llm: llm?.status?.() ? { configured: llm.status().configured, circuitOpen: llm.status().circuitOpen } : null }));
  }

  async function pump() {
    if (!running) return;
    try {
      recoverExpiredLeases(db);
      scheduleDuePolls();
      while (running && active.size < cfg.workerConcurrency) {
        const job = claimJob(db, id);
        if (!job) break;
        const p = runJob(job).finally(() => active.delete(p));
        active.add(p);
      }
    } catch (e) { logger.error('worker pump error', { error: e }); }
  }

  return {
    id,
    scheduleDuePolls, runJob, maintenance, heartbeat, pump,
    async drain(deadline = Infinity) { // run until no runnable jobs remain, or until the deadline (ms epoch); the rest stay queued
      for (let i = 0; i < 500; i++) {
        if (Date.now() >= deadline) { if (active.size) await Promise.all(active); return; }
        const job = claimJob(db, id);
        if (!job) { if (!active.size) return; await Promise.all(active); continue; }
        await runJob(job);
      }
    },
    start() {
      running = true;
      heartbeat();
      enqueue(db, 'maintenance', {}, { dedupeKey: `maintenance:${new Date().toISOString().slice(0, 13)}` });
      timers.push(setInterval(heartbeat, 15_000));
      timers.push(setInterval(pump, 2_000));
      timers.push(setInterval(() => enqueue(db, 'maintenance', {}, { dedupeKey: `maintenance:${new Date().toISOString().slice(0, 13)}` }), 10 * 60_000));
      pump();
      logger.info('worker started', { worker: id, concurrency: cfg.workerConcurrency, llm: llm?.status?.().configured ? 'configured' : 'heuristic-only' });
    },
    async stop(timeoutMs = 20_000) {
      running = false;
      timers.forEach(clearInterval);
      await Promise.race([Promise.allSettled([...active]), new Promise((r) => setTimeout(r, timeoutMs))]);
      // Release leases so another worker can pick up immediately.
      db.run("UPDATE job SET status='queued', locked_by=NULL, locked_until=NULL WHERE status='running' AND locked_by=?", id);
      db.run('DELETE FROM worker_heartbeat WHERE worker_id = ?', id);
      logger.info('worker stopped', { worker: id });
    },
  };
}

// Entrypoint
if (import.meta.url === `file://${process.argv[1]}`) {
  const catalog = loadCatalog(config.catalogPath);
  for (const w of catalog.warnings) logger.warn('catalog warning', { warning: w });
  if (catalog.errors.length) {
    for (const e of catalog.errors) logger.error('catalog error', { error: e });
    logger.error('Catalog invalid; refusing to start worker (fail closed).');
    process.exit(1);
  }
  const db = openDb(config.databasePath, 'worker');
  syncCatalog(db, catalog.feeds);
  const llm = createLlm(db, config);
  if (!llm.status().configured) {
    raiseAlert(db, 'warn', 'llm_not_configured', null, 'LLM_API_KEY not set: running in heuristic mode (no translation or AI summaries).');
  }
  const worker = createWorker({ db, cfg: config, catalog, llm });
  worker.start();
  const shutdown = async (sig) => {
    logger.info('shutdown signal', { sig });
    await worker.stop();
    db.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (e) => logger.error('unhandledRejection', { error: e }));
}
