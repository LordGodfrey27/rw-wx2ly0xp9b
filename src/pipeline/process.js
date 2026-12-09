// Article processing: relevance prefilter -> enrichment (LLM or fallback) -> clustering -> flash build.
import { heuristicRelevance, fallbackEnrichment, detectWireAgency, isIndiaRelated } from './classify.js';
import { ENRICH_SCHEMA } from '../lib/schema.js';
import { ENRICH_SYSTEM, LlmUnavailable } from './llm.js';
import { assignEvent, headlineMatch, matchLateReport } from './cluster.js';
import { buildFlash } from './flash.js';
import { logger } from '../lib/logger.js';
import { languageName } from './classify.js';
import { readArticle } from './article.js';

/** Bump when the summary style changes, so recent stories are re-summarised by the backfill. */
export const KP_VERSION = 3;

export const LLM_RELEVANCE_THRESHOLD = 0.7;
export const FALLBACK_RELEVANCE_THRESHOLD = 0.3;
/** Languages with keyword relevance/India-scope signals; others need the model. */
export const KEYWORD_LANGS = ['en', 'hi', 'ta', 'bn'];

export async function enrichArticle(article, feed, llm, { cfg = {}, db = null } = {}) {
  if (llm?.available) {
    const art = await readArticle(article, feed, cfg);
    if (art?.author && db && !article.author) { db.run('UPDATE raw_article SET author=? WHERE id=?', art.author, article.id); article.author = art.author; }
    const user = [
      `Publisher: ${feed.name}`, `Language: ${languageName(article.language)} (${article.language})`,
      `Published: ${article.published_at || 'unknown'}`, `Headline: ${article.title}`,
      article.description ? `Teaser: ${article.description.slice(0, 600)}` : 'Teaser: (none)',
      article.author ? `Byline: ${article.author}` : '',
      art?.text ? `Article text (from the publisher's page; use for analysis, do not quote at length):\n${art.text}` : 'Article text: (not available — work from the headline and teaser only)',
    ].filter(Boolean).join('\n');
    try {
      const { value } = await llm.structured({ purpose: 'enrich_article', system: ENRICH_SYSTEM, user, schema: ENRICH_SCHEMA, maxTokens: 1300, ref: `article:${article.id}` });
      // Deterministic wire detection backs up the model.
      value.wire_agency = value.wire_agency || detectWireAgency(article);
      value.kp_v = KP_VERSION;
      value.from_article_text = !!art?.text;
      return { enr: value, mode: 'done' };
    } catch (e) {
      logger.warn('LLM enrichment failed; using fallback', { article: article.id, error: e.message, kind: e.name });
      if (!(e instanceof LlmUnavailable) && e.name !== 'LlmInvalidOutput') throw e;
    }
  }
  return { enr: fallbackEnrichment(article, feed.name), mode: 'fallback' };
}

/**
 * Idempotent: safe to run more than once for the same article.
 * @returns {Promise<{outcome:string, eventId?:number, flash?:any}>}
 */
export async function processArticle(db, articleId, { llm, cfg = {}, reenrich = false } = {}) {
  const a = db.get('SELECT * FROM raw_article WHERE id = ?', articleId);
  if (!a) return { outcome: 'missing' };
  const feed = db.get('SELECT * FROM feed_source WHERE id = ?', a.feed_id);
  if (['irrelevant', 'too_old'].includes(a.enrich_status) && !reenrich) return { outcome: a.enrich_status };

  if (a.event_id && !reenrich) {
    const flash = await buildFlash(db, a.event_id, { llm, cfg, reason: 'reprocess' });
    return { outcome: 'already_processed', eventId: a.event_id, flash };
  }

  // Cheap prefilter before spending model tokens.
  const h = heuristicRelevance({ ...a, beat: feed.beat });
  // Languages without keyword signals (mr, te, kn, ml, gu, or, pa, ur, as) can only be judged by the model:
  // while it is unavailable they wait as 'deferred' and are re-checked once it is back, instead of being dropped.
  const modelOnlyLang = !KEYWORD_LANGS.includes(a.language);
  // Foreign outlets often write about India without the Indian political vocabulary the keyword check looks for
  // ("India's top court", "New Delhi warns"): an India-related report from an international feed is judged by the
  // model rather than dropped on keywords, and waits as 'deferred' while the model is unavailable.
  const intlIndia = feed?.scope === 'international' && !h.nonPolitical.length && isIndiaRelated(`${a.title} ${a.description || ''}`);
  const needsModel = modelOnlyLang || (intlIndia && h.score === 0);
  if (!reenrich && h.score === 0 && !h.nonPolitical.length && !llm?.available && (modelOnlyLang || intlIndia)) {
    db.run("UPDATE raw_article SET enrich_status='deferred' WHERE id=?", a.id);
    return { outcome: 'deferred' };
  }
  if (!reenrich && h.score === 0 && (h.nonPolitical.length || !llm?.available || (a.language === 'en' && !intlIndia))) {
    db.run("UPDATE raw_article SET enrich_status='irrelevant', relevance=0 WHERE id=?", a.id);
    return { outcome: 'irrelevant' };
  }

  // India scope (cheap, before spending model tokens): headline + teaser must show an Indian political signal.
  // (Keyword signals exist for en/hi/ta/bn; other Indian languages are judged by the model, which scores non-Indian politics < 0.1.)
  if (!reenrich && KEYWORD_LANGS.includes(a.language) && !isIndiaRelated(`${a.title} ${a.description || ''}`)) {
    db.run("UPDATE raw_article SET enrich_status='irrelevant', relevance=0 WHERE id=?", a.id);
    return { outcome: 'not_india' };
  }
  const { enr, mode } = await enrichArticle(a, feed, llm, { cfg, db });
  const threshold = mode === 'done' ? LLM_RELEVANCE_THRESHOLD : FALLBACK_RELEVANCE_THRESHOLD;
  if (mode !== 'done' && needsModel && enr.politics_relevance < threshold) {
    db.run("UPDATE raw_article SET enrich_status='deferred' WHERE id=?", a.id);
    return { outcome: 'deferred' };
  }
  if (enr.politics_relevance < threshold) {
    db.run("UPDATE raw_article SET enrich_status='irrelevant', relevance=?, enrichment_json=? WHERE id=?", enr.politics_relevance, JSON.stringify(enr), a.id);
    return { outcome: 'irrelevant' };
  }
  db.run('UPDATE raw_article SET enrich_status=?, relevance=?, enrichment_json=? WHERE id=?', mode, enr.politics_relevance, JSON.stringify(enr), a.id);

  let eventId = a.event_id;
  if (!eventId) {
    const fresh = db.get('SELECT * FROM raw_article WHERE id = ?', a.id);
    const late = headlineMatch(db, fresh, enr) ? null : await matchLateReport(db, fresh, enr, mode === 'done' ? llm : null);
    ({ eventId } = assignEvent(db, fresh, enr, { forceEventId: late }));
    // Checked for an earlier story now (model available) -> the catch-up sweep can skip it.
    if (mode === 'done') db.run("INSERT OR REPLACE INTO meta(k, v) VALUES ('late_checked:' || ?, ?)", eventId, new Date().toISOString());
  }
  const flash = await buildFlash(db, eventId, { llm, cfg, reason: reenrich ? 're_enriched' : 'new_source' });
  return { outcome: mode, eventId, flash };
}
