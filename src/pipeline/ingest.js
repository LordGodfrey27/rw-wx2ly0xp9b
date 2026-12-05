// Feed polling: fetch -> parse (fail closed) -> same-publisher dedupe -> store RawArticle -> enqueue processing.
import { fetchFeed, FetchError } from '../lib/http-fetch.js';
import { parseFeed, FeedParseError } from '../lib/feed-parser.js';
import { canonicalUrl, normalizeText, sha256 } from '../lib/text.js';
import { normalizePublished } from '../lib/time.js';
import { logger } from '../lib/logger.js';
import { raiseAlert } from '../db/index.js';
import { enqueue } from '../worker/queue.js';
import { notifyAlert } from './alerts.js';
import { checkRobots } from '../lib/robots.js';
import { groupForDomain } from './catalog.js';

const jitter = (min) => Math.round(min * 60_000 * (0.9 + Math.random() * 0.2));

export function allowedHosts(db) {
  return new Set(db.all('SELECT host FROM feed_source').map((r) => r.host));
}

/**
 * Poll one feed. Idempotent: duplicate items are ignored via unique keys.
 * @returns {Promise<{status:string, itemsSeen:number, itemsNew:number}>}
 */
export async function pollFeed(db, feedId, { cfg, policy, fetchImpl, lookup, now = () => new Date(), jobId = null } = {}) {
  const feed = db.get('SELECT * FROM feed_source WHERE id = ?', feedId);
  if (!feed) throw new Error(`Unknown feed ${feedId}`);
  const started = now();
  const pollId = Number(db.run('INSERT INTO feed_poll(feed_id, job_id, started_at, status) VALUES (?,?,?,?)', feedId, jobId, started.toISOString(), 'running').lastInsertRowid);
  const finish = (status, extra = {}) => {
    db.run('UPDATE feed_poll SET finished_at=?, status=?, http_status=?, attempts=?, items_seen=?, items_new=?, error=?, duration_ms=? WHERE id=?',
      now().toISOString(), status, extra.httpStatus ?? null, extra.attempts ?? null, extra.itemsSeen ?? 0, extra.itemsNew ?? 0,
      extra.error ? String(extra.error).slice(0, 500) : null, now().getTime() - started.getTime(), pollId);
  };

  const baseOpts = {
    timeoutMs: (policy.request_timeout_seconds || 12) * 1000, userAgent: cfg.feedUserAgent, allowedHosts: allowedHosts(db),
    allowPrivateForTests: cfg.ssrfAllowPrivateForTests, fetchImpl, lookup,
  };
  // Catalog policy respect_robots_and_licensing: check robots.txt (cached 24h per host) before fetching.
  const rob = await checkRobots(feed.url, { userAgent: cfg.feedUserAgent,
    fetchText: (u) => fetchFeed(u, { ...baseOpts, maxAttempts: 1, maxBytes: 512 * 1024 }) });
  if (!rob.allowed) {
    finish('robots_blocked', { error: rob.reason });
    if (rob.transient) recordFailure(db, feed, rob.reason, { transient: true, cfg, policy });
    else {
      const iso = now().toISOString();
      db.run(`UPDATE feed_source SET disabled_reason=?, verification_state='failed_runtime', last_polled_at=?, last_error=?, updated_at=? WHERE id=?`,
        `Disabled: ${rob.reason}`, iso, rob.reason, iso, feed.id);
      raiseAlert(db, 'error', 'feed_robots_disallow', feed.id, `Feed ${feed.id} disabled: ${rob.reason}. Review publisher terms before re-enabling.`);
      notifyAlert(cfg, `Feed ${feed.id} disabled: ${rob.reason}`);
    }
    return { status: 'robots_blocked', itemsSeen: 0, itemsNew: 0, error: rob.reason };
  }

  let res;
  try {
    res = await fetchFeed(feed.url, {
      etag: feed.etag, lastModified: feed.last_modified,
      timeoutMs: (policy.request_timeout_seconds || 12) * 1000, maxAttempts: policy.max_attempts_per_poll || 3,
      maxBytes: cfg.feedMaxBytes, userAgent: cfg.feedUserAgent, allowedHosts: allowedHosts(db),
      allowPrivateForTests: cfg.ssrfAllowPrivateForTests, fetchImpl, lookup,
    });
  } catch (e) {
    const err = e instanceof FetchError ? e : new FetchError(e.message);
    finish('error', { httpStatus: err.status, error: err.message, attempts: policy.max_attempts_per_poll });
    recordFailure(db, feed, err.message, { transient: err.transient, retryAfterSec: err.retryAfterSec, cfg, policy });
    return { status: 'error', itemsSeen: 0, itemsNew: 0, error: err.message };
  }

  if (res.notModified) {
    finish('not_modified', { httpStatus: 304, attempts: res.attempts });
    recordSuccess(db, feed, { newItems: 0, etag: res.etag, lastModified: res.lastModified, cfg, now: now() });
    return { status: 'not_modified', itemsSeen: 0, itemsNew: 0 };
  }

  let parsed;
  try {
    parsed = parseFeed(res.body);
  } catch (e) {
    // Fail closed: store nothing from this response.
    const msg = e instanceof FeedParseError ? e.message : 'parse failure';
    finish('parse_error', { httpStatus: res.status, attempts: res.attempts, error: msg });
    recordFailure(db, feed, `Parse error: ${msg}`, { transient: false, cfg, policy });
    return { status: 'parse_error', itemsSeen: 0, itemsNew: 0, error: msg };
  }

  const fetchedAt = now();
  const maxAgeMs = (policy.new_item_max_age_hours || 48) * 3600_000;
  let itemsNew = 0;
  const newIds = [];
  db.tx(() => {
    for (const it of parsed.items) {
      const pub = normalizePublished(it.rawDate, fetchedAt);
      if (pub.publishedAt && fetchedAt.getTime() - new Date(pub.publishedAt).getTime() > maxAgeMs) continue; // too old for "new"
      // Aggregator feeds (Google News): attribute each item to its real publisher; strip " - Publisher" suffix.
      let title = it.title, publisher = feed.publisher, sourceName = null, sourceDomain = null;
      if (feed.source_type === 'google_news') {
        if (!it.sourceUrl) continue; // cannot attribute -> skip
        sourceDomain = new URL(it.sourceUrl).hostname.replace(/^www\./, '');
        sourceName = it.sourceName || sourceDomain;
        publisher = groupForDomain(sourceDomain);
        if (feed.expect_domain && !sourceDomain.endsWith(feed.expect_domain)) continue; // site-specific feed: keep only that site
        const suffix = ` - ${sourceName}`;
        if (title.endsWith(suffix)) title = title.slice(0, -suffix.length).trim();
      }
      const urlC = canonicalUrl(it.link);
      const titleHash = sha256(normalizeText(title));
      // Same-publisher dedupe: identical canonical URL (unique index) or identical title within 72h.
      const dupTitle = db.get(`SELECT id FROM raw_article WHERE publisher = ? AND title_hash = ? AND fetched_at >= ?`,
        publisher, titleHash, new Date(fetchedAt.getTime() - 72 * 3600_000).toISOString());
      if (dupTitle) continue;
      const r = db.run(`INSERT OR IGNORE INTO raw_article(feed_id, publisher, guid, url, url_canonical, title, description, language, author,
          published_at, published_flags, fetched_at, title_hash, source_name, source_domain) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      feed.id, publisher, it.guid, it.link, urlC, title, feed.source_type === 'google_news' ? '' : it.description, feed.language, it.author,
      pub.publishedAt, pub.flags.length ? JSON.stringify(pub.flags) : null, fetchedAt.toISOString(), titleHash, sourceName, sourceDomain);
      if (r.changes) { itemsNew++; newIds.push(Number(r.lastInsertRowid)); }
    }
    for (const id of newIds) enqueue(db, 'process_article', { articleId: id }, { dedupeKey: `article:${id}`, maxAttempts: 3 });
  });

  finish('ok', { httpStatus: res.status, attempts: res.attempts, itemsSeen: parsed.items.length, itemsNew });
  recordSuccess(db, feed, { newItems: itemsNew, etag: res.etag, lastModified: res.lastModified, cfg, now: fetchedAt, parsed });
  logger.info('feed polled', { feed: feed.id, seen: parsed.items.length, new: itemsNew, droppedNoLink: parsed.droppedNoLink });
  return { status: 'ok', itemsSeen: parsed.items.length, itemsNew };
}

function recordSuccess(db, feed, { newItems, etag, lastModified, now }) {
  const iso = now.toISOString();
  db.run(`UPDATE feed_source SET etag=?, last_modified=?, last_polled_at=?, last_success_at=?, consecutive_failures=0, last_error=NULL,
      last_new_item_at = CASE WHEN ? > 0 THEN ? ELSE last_new_item_at END,
      verification_state = CASE WHEN verification_state='candidate_verify_on_deploy' THEN 'verified_runtime' ELSE verification_state END,
      next_poll_at=?, updated_at=? WHERE id=?`,
  etag ?? null, lastModified ?? null, iso, iso, newItems, iso, new Date(now.getTime() + jitter(feed.poll_interval_minutes)).toISOString(), iso, feed.id);
  // Close recovered failure alerts automatically.
  db.run("UPDATE admin_alert SET acknowledged = 1 WHERE target = ? AND kind IN ('feed_failing') AND acknowledged = 0", feed.id);
}

export function recordFailure(db, feed, message, { transient, retryAfterSec = null, cfg, policy }) {
  const now = new Date();
  const fails = feed.consecutive_failures + 1;
  // Back off politely: interval * 2^min(fails,4), capped at 6h; honour Retry-After if longer.
  let delayMs = Math.min(6 * 3600_000, feed.poll_interval_minutes * 60_000 * 2 ** Math.min(fails, 4));
  if (retryAfterSec) delayMs = Math.max(delayMs, retryAfterSec * 1000);
  db.run(`UPDATE feed_source SET consecutive_failures=?, last_error=?, last_polled_at=?, next_poll_at=?, updated_at=? WHERE id=?`,
    fails, message.slice(0, 500), now.toISOString(), new Date(now.getTime() + delayMs).toISOString(), now.toISOString(), feed.id);
  // catalog health_checks.admin_alert_after_consecutive_failures (merged into policy by the worker)
  const threshold = policy?.admin_alert_after_consecutive_failures || 3;
  if (fails >= threshold) {
    // A "not found" from a feed that worked within the last day is usually a temporary site problem or a move: treat it as
    // transient (≈10 attempts with back-off over several hours) instead of switching the feed off after 3.
    const recentlyHealthy = feed.last_success_at && now.getTime() - Date.parse(feed.last_success_at) < 24 * 3600_000;
    const soft = transient || (recentlyHealthy && /HTTP (404|410|5\d\d)/.test(message));
    const disable = !soft || fails >= (cfg?.transientDisableAfter || 10);
    if (disable) {
      db.run(`UPDATE feed_source SET disabled_reason=?, verification_state='failed_runtime', updated_at=? WHERE id=?`,
        `Auto-disabled after ${fails} consecutive failures: ${message.slice(0, 200)}`, now.toISOString(), feed.id);
      raiseAlert(db, 'error', 'feed_disabled', feed.id, `Feed ${feed.id} disabled after ${fails} failures: ${message.slice(0, 200)}`);
      notifyAlert(cfg, `Feed ${feed.id} auto-disabled: ${message.slice(0, 200)}`);
    } else {
      raiseAlert(db, 'warn', 'feed_failing', feed.id, `Feed ${feed.id} has failed ${fails} times in a row: ${message.slice(0, 200)}`);
    }
  }
}
