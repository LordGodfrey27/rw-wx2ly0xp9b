// One scheduled pass of the worker (for GitHub Actions or any cron runner):
// sync catalog -> poll every due feed -> process all queued items -> maintenance -> export static site data.
// Usage: node src/worker/run-once.js --export site/data.json
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { openDb } from '../db/index.js';
import { loadCatalog, syncCatalog, isFeedEnabled } from '../pipeline/catalog.js';
import { createLlm, describeKey } from '../pipeline/llm.js';
import { createWorker } from './index.js';
import { sweepOutOfScope, mergeLateDuplicates, buildFlash } from '../pipeline/flash.js';
import { processArticle, KP_VERSION } from '../pipeline/process.js';
import { writeArchive, ARCHIVE_DAYS } from './archive.js';
import { heuristicRelevance, isIndiaRelated } from '../pipeline/classify.js';
import { runBriefing } from './briefing.js';
import { runAlerts, loadWatchlist } from '../pipeline/alerts-telegram.js';
import { listFlashes, flashDetail } from '../web/queries.js';
import { getSystemStatus } from '../web/status.js';
import { pollMeltwaterSocial, exportSocial, loadSocialAccounts, backfillHandles } from '../pipeline/social-meltwater.js';

export function exportSiteData(db, cfg = config) {
  const { flashes } = listFlashes(db, { section: 'live', limit: 100, demo: 'exclude' });
  // Up to 7 days, max 400 flashes
  // Indian and international stories are capped separately, so the (far fewer) foreign-media reports are not pushed out by volume.
  const week = new Date(Date.now() - 7 * 86400_000).toISOString();
  const pick = (scope, limit) => db.all(`SELECT f.payload_json FROM flash f JOIN news_event e ON e.id = f.event_id
      WHERE f.status='published' AND f.is_demo=0 AND f.sort_at >= ? AND e.scope = ? ORDER BY f.sort_at DESC LIMIT ?`, week, scope, limit)
    .map((r) => JSON.parse(r.payload_json));
  const more = [...pick('india', 400), ...pick('international', 100)].sort((a, b) => String(b.updated_at || b.published_at).localeCompare(String(a.updated_at || a.published_at)));
  const all = more.length >= flashes.length ? more : flashes;
  const revisions = Object.fromEntries(all.map((f) => [f.event_key, flashDetail(db, f.event_key)?.revisions || []]));
  const st = getSystemStatus(db, cfg);
  const sources = db.all("SELECT * FROM feed_source WHERE id NOT LIKE 'demo-%' ORDER BY is_fallback, rowid").map((r) => ({
    id: r.id, name: r.name, url: r.url, language: r.language, beat: r.beat, tier: r.tier, ownership_group: r.publisher,
    enabled: isFeedEnabled(r), fallback: !!r.is_fallback, verification_state: r.verification_state,
    health: r.disabled_reason ? 'disabled' : !r.last_polled_at ? 'pending' : r.consecutive_failures ? 'failing' : 'ok',
    last_success_at: r.last_success_at, last_new_item_at: r.last_new_item_at,
    ...(r.consecutive_failures || r.disabled_reason ? { failures: r.consecutive_failures, last_error: String(r.disabled_reason || r.last_error || '').replace(/https?:\/\/\S+/g, '').slice(0, 160) } : {}),
  }));
  return {
    schema_version: '1.0',
    processed_at: new Date().toISOString(),
    generated_at: new Date().toISOString(),
    status: { ingest: st.ingest, feeds: st.feeds, stale_after_minutes: cfg.staleAfterMinutes },
    social: exportSocial(db, loadSocialAccounts(cfg.root)),
    watchlist: loadWatchlist(cfg.root),
    sources,
    flashes: all,
    revisions,
  };
}

/** Only stories first reported at/after this time are re-summarised (owner's choice: 5 Dec 2026, 1:30 pm IST onwards). */
export function backfillSince(now = Date.now()) {
  const floor = process.env.SUMMARY_BACKFILL_SINCE || '2026-12-05T08:00:00.000Z';
  const recent = new Date(now - 1.5 * 86400_000).toISOString();
  return recent > floor ? recent : floor;
}

export async function backfillSummaries(db, llm, cfg, limit) {
  if (!llm?.available || limit <= 0) return 0;
  // One report per story whose summary predates the current briefing style (or has none), newest stories first.
  const rows = db.all(`SELECT MIN(a.id) AS id FROM raw_article a JOIN flash f ON f.event_id = a.event_id
      WHERE a.enrich_status IN ('fallback','done') AND IFNULL(json_extract(a.enrichment_json, '$.kp_v'), 0) < ?
        AND f.status = 'published' AND f.is_demo = 0 AND f.sort_at >= ?
      GROUP BY a.event_id ORDER BY MAX(f.sort_at) DESC LIMIT ?`, KP_VERSION, backfillSince(), limit);
  let n = 0;
  for (const r of rows) {
    if (!llm.available) break;
    try { const out = await processArticle(db, r.id, { llm, cfg, reenrich: true }); if (out.outcome === 'done') n++; } catch (e) { logger.warn('summary backfill failed', { article: r.id, error: e.message }); }
  }
  return n;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const exportPath = process.argv.includes('--export') ? process.argv[process.argv.indexOf('--export') + 1] : null;
  const catalog = loadCatalog(config.catalogPath);
  if (catalog.errors.length) { catalog.errors.forEach((e) => logger.error('catalog error', { error: e })); process.exit(1); }
  const db = openDb(config.databasePath, 'run-once');
  syncCatalog(db, catalog.feeds);
  const llm = createLlm(db, config);
  const worker = createWorker({ db, cfg: config, catalog, llm, workerId: `run-once-${process.env.GITHUB_RUN_ID || process.pid}` });
  const started = Date.now();
  worker.heartbeat();
  // Look ahead 3 min so feeds due just after this pass are not skipped until the next scheduled run (~10 min).
  const queued = worker.scheduleDuePolls(new Date(Date.now() + 3 * 60_000));
  // Time budget: the job has 20 minutes; work left over (e.g. a backlog after the quota resets) stays queued for the next run.
  const budgetMs = Number(process.env.RUN_BUDGET_MINUTES || 11) * 60_000;
  await worker.drain(started + budgetMs);
  // One-off (7 Dec): regional-language stories dropped before 'deferred' existed get a second look once the model is back.
  if (!db.get("SELECT 1 FROM meta WHERE k = 'requeue_regional_v1'")) {
    db.run(`UPDATE raw_article SET enrich_status = 'deferred' WHERE enrich_status = 'irrelevant' AND event_id IS NULL
      AND language NOT IN ('en','hi','ta','bn') AND COALESCE(published_at, fetched_at) >= ?`, new Date(Date.now() - 12 * 3600_000).toISOString());
    // Stories whose flash failed to save because their language was missing from the schema list are rebuilt.
    for (const e of db.all(`SELECT DISTINCT a.event_id id FROM raw_article a LEFT JOIN flash f ON f.event_id = a.event_id
        WHERE a.event_id IS NOT NULL AND f.id IS NULL AND a.fetched_at >= ? LIMIT 150`, new Date(Date.now() - 36 * 3600_000).toISOString())) {
      try { await buildFlash(db, e.id, { llm, cfg: config, reason: 'language_fix' }); } catch (err) { logger.warn('flash rebuild failed', { event: e.id, error: err.message }); }
    }
    db.run("INSERT INTO meta(k, v) VALUES ('requeue_regional_v1', ?)", new Date().toISOString());
  }
  // One-off (8 Dec): foreign-media reports about India dropped by the keyword check since 2 Dec get a model review.
  if (!db.get("SELECT 1 FROM meta WHERE k = 'requeue_intl_v1'")) {
    let n = 0;
    for (const a of db.all(`SELECT a.id, a.title, a.description, a.language FROM raw_article a JOIN feed_source f ON f.id = a.feed_id
        WHERE f.scope = 'international' AND a.enrich_status = 'irrelevant' AND a.enrichment_json IS NULL AND a.event_id IS NULL
        AND COALESCE(a.published_at, a.fetched_at) >= '2026-12-01T18:30:00.000Z'`)) {
      if (heuristicRelevance(a).nonPolitical.length || !isIndiaRelated(`${a.title} ${a.description || ''}`)) continue;
      db.run("UPDATE raw_article SET enrich_status = 'deferred' WHERE id = ?", a.id); n++;
    }
    if (process.env.GITHUB_ACTIONS) console.log(`::notice title=International backfill::queued ${n} foreign-media reports about India for review`);
    db.run("INSERT INTO meta(k, v) VALUES ('requeue_intl_v1', ?)", new Date().toISOString());
  }
  worker.maintenance();
  await worker.drain(started + budgetMs + 60_000);
  // International News health: what happened to foreign-media reports about India over the last 9 days.
  if (process.env.GITHUB_ACTIONS) {
    const since = new Date(Date.now() - 9 * 86400_000).toISOString();
    const rows = db.all(`SELECT a.enrich_status s, COUNT(*) n, SUM(CASE WHEN a.relevance >= 0.5 AND a.relevance < 0.7 THEN 1 ELSE 0 END) near FROM raw_article a JOIN feed_source f ON f.id = a.feed_id
      WHERE f.scope = 'international' AND COALESCE(a.published_at, a.fetched_at) >= ? GROUP BY a.enrich_status`, since);
    const ex = db.all(`SELECT a.title t, a.relevance r FROM raw_article a JOIN feed_source f ON f.id = a.feed_id
      WHERE f.scope = 'international' AND a.enrich_status = 'irrelevant' AND a.enrichment_json IS NOT NULL AND COALESCE(a.published_at, a.fetched_at) >= ?
      ORDER BY a.relevance DESC LIMIT 6`, since);
    const live = db.get(`SELECT COUNT(*) n FROM flash fl JOIN news_event e ON e.id = fl.event_id WHERE e.scope = 'international' AND fl.status = 'published' AND fl.sort_at >= ?`, since).n;
    console.log(`::notice title=International News::published=${live} | articles ${rows.map((r) => `${r.s}=${r.n}${r.near ? ` (near-miss ${r.near})` : ''}`).join(' ')} | top AI-rejected: ${ex.map((e) => `${String(e.t).slice(0, 70)} [${Number(e.r).toFixed(2)}]`).join(' ; ')}`);
  } // any re-enrichment queued by maintenance
  const outOfScope = sweepOutOfScope(db);
  const lateMerged = await mergeLateDuplicates(db, llm);
  // Backfill: give a few recent headline-only stories an AI summary each pass (keeps within free-tier quotas).
  const summarised = await backfillSummaries(db, llm, config, Number(process.env.SUMMARY_BACKFILL_PER_RUN || 4));
  // Social media refreshes every SOCIAL_REFRESH_MINUTES (default 15), independent of the 5-minute news cycle.
  const lastSocial = db.get("SELECT v FROM meta WHERE k = 'social_last_poll'")?.v;
  // After a rate-limit (429) Meltwater is left alone until its quota resets, so retries don't burn the next day's allowance.
  const socialRetryAt = db.get("SELECT v FROM meta WHERE k = 'social_retry_at'")?.v;
  const socialBackoff = socialRetryAt && Date.now() < Date.parse(socialRetryAt);
  const socialDue = !socialBackoff && (!lastSocial || Date.now() - Date.parse(lastSocial) >= (config.socialRefreshMinutes - 1) * 60_000);
  const social = socialDue
    ? await pollMeltwaterSocial(db, { apiKey: config.meltwaterApiKey, searchId: config.meltwaterSearchId, accounts: loadSocialAccounts(config.root) })
    : { status: 'skipped', error: socialBackoff ? `rate-limited; next try after ${socialRetryAt}` : `next refresh after ${new Date(Date.parse(lastSocial) + config.socialRefreshMinutes * 60_000).toISOString()}` };
  social.relabelled = backfillHandles(db, loadSocialAccounts(config.root));
  const setMeta = (k, v) => db.run('INSERT INTO meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
  // Any real attempt counts towards the refresh interval, so errors are retried every SOCIAL_REFRESH_MINUTES, not every run.
  if (socialDue && social.status !== 'not_configured') setMeta('social_last_poll', new Date().toISOString());
  if (social.retry_at) setMeta('social_retry_at', social.retry_at);
  else if (social.status === 'ok') db.run("DELETE FROM meta WHERE k = 'social_retry_at'");
  db.run('DELETE FROM worker_heartbeat');
  // Non-sensitive diagnostics as GitHub annotations (never prints secrets or article text).
  if (process.env.GITHUB_ACTIONS) {
    const since = new Date(started).toISOString();
    const mc = db.get('SELECT COUNT(*) n, IFNULL(SUM(ok),0) ok FROM model_call WHERE at >= ?', since);
    const okModel = db.get('SELECT provider, model FROM model_call WHERE ok = 1 AND at >= ? ORDER BY id DESC LIMIT 1', since);
    const lastErr = db.get('SELECT error FROM model_call WHERE ok = 0 AND at >= ? ORDER BY id DESC LIMIT 1', since);
    const arts = Object.fromEntries(db.all('SELECT enrich_status s, COUNT(*) c FROM raw_article WHERE fetched_at >= ? GROUP BY s', since).map((r) => [r.s, r.c]));
    const clean = (x) => String(x || '').replace(/[\r\n%]/g, ' ').slice(0, 300);
    const sc = (x) => String(x || '').replace(/[\r\n%]/g, ' ').slice(0, 400);
    console.log(`::notice title=Social (Meltwater)::status=${social.status}${social.error ? ` error=${sc(social.error)}` : ''}${social.day_limit ? ` day_quota=${sc(social.day_remaining)}/${sc(social.day_limit)}` : ''}${social.retry_at ? ` retry_at=${social.retry_at}` : ''}${social.found !== undefined ? ` found=${social.found} stored=${social.stored} other_authors=${social.otherAuthors} unknown_author=${social.unknownAuthor} distinct_authors=${social.distinctAuthors} trusted_scope=${social.trustScope} relabelled=${social.relabelled} authors=[${sc((social.authorSamples || []).join(' | '))}]` : ''}`);
    {
      // Quality sample: the newest story summarised from its article text (for operators; public data only).
      const ex = db.get(`SELECT a.author, a.enrichment_json, f.payload_json FROM raw_article a JOIN flash f ON f.event_id = a.event_id
          WHERE json_extract(a.enrichment_json, '$.from_article_text') = 1 AND f.status = 'published' ORDER BY a.id DESC LIMIT 1`);
      const read = db.get(`SELECT COUNT(*) n, SUM(json_extract(enrichment_json, '$.from_article_text') = 1) t, SUM(author IS NOT NULL) au
          FROM raw_article WHERE json_extract(enrichment_json, '$.kp_v') = 2`);
      if (ex) {
        const pl = JSON.parse(ex.payload_json || '{}');
        console.log(`::notice title=Summary sample::new-style summaries=${read.n} (article text used=${read.t || 0}, bylines=${read.au || 0}) | ${clean(pl.headline_en || '')} | by ${clean(ex.author || 'n/a')} | sentiment=${pl.sentiment} | ${clean((pl.key_points || []).join(' // '))}`);
      }
    }
    console.log(`::notice title=Worker pass::LLM configured=${llm.status().configured ? 'yes' : 'NO (no GEMINI_API_KEY / GROQ_API_KEY / LLM_API_KEY)'} providers=${llm.model} gemini_key=${describeKey(config.geminiApiKey)} xai_key=${describeKey(config.xaiApiKey)} anthropic_key=${describeKey(config.llmApiKey)}; model calls ok=${mc.ok}/${mc.n}${lastErr ? `; last LLM error: ${clean(lastErr.error)}` : ''}${okModel ? `; answered_by=${okModel.provider}:${okModel.model}` : ''}; summaries_backfilled=${summarised}; out_of_scope_hidden=${outOfScope}; late_duplicates_merged=${lateMerged}; new articles by outcome=${clean(JSON.stringify(arts))}`);
    for (const f of db.all("SELECT id, consecutive_failures, last_error, disabled_reason FROM feed_source WHERE id NOT LIKE 'demo-%' AND (consecutive_failures > 0 OR disabled_reason IS NOT NULL) AND is_fallback = 0")) {
      console.log(`::warning title=Feed ${f.id}::${clean(f.disabled_reason || `${f.consecutive_failures} consecutive failures: ${f.last_error}`)}`);
    }
  }
  const polls = db.all('SELECT status, COUNT(*) c FROM feed_poll WHERE started_at >= ? GROUP BY status', new Date(started).toISOString());
  logger.info('run-once complete', { pollsQueued: queued, polls: Object.fromEntries(polls.map((p) => [p.status, p.c])), seconds: Math.round((Date.now() - started) / 1000) });
  if (exportPath) {
    const data = exportSiteData(db);
    fs.mkdirSync(path.dirname(exportPath), { recursive: true });
    fs.writeFileSync(exportPath, JSON.stringify(data));
    // Tiny file the page checks every few seconds; it downloads data.json only when this changes.
    fs.writeFileSync(path.join(path.dirname(exportPath), 'version.json'), JSON.stringify({
      generated_at: data.generated_at, latest: data.flashes[0]?.updated_at || null, count: data.flashes.length,
      ingest_ok: !!data.status.ingest?.ok, last_successful_poll_at: data.status.ingest?.last_successful_poll_at || null,
    }));
    logger.info('site data exported', { path: exportPath, flashes: data.flashes.length });
    const arc = await writeArchive(db, path.dirname(exportPath));
    const al = await runAlerts(db, config);
    if (process.env.GITHUB_ACTIONS) console.log(`::notice title=Watchlist alerts::${Object.entries(al).map(([k, v]) => `${k}=${v}`).join(' ').replace(/[\r\n%]/g, ' ')}`);
    const br = await runBriefing(db, llm, path.dirname(exportPath));
    if (process.env.GITHUB_ACTIONS) console.log(`::notice title=Daily briefing::${br.generated ? `generated ${br.generated}` : "no new edition this run"}; available=${br.available}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::notice title=Archive::days=${arc.days} stories=${arc.stories} restored_from_site=${arc.seeded} (keeps ${ARCHIVE_DAYS} days)`);
  }
  db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
}
