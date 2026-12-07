// Cross-source event clustering and independence grouping (wire-copy detection).
import { tokens, jaccard, shingles, sha256, slug } from '../lib/text.js';

const WINDOW_HOURS = 36;
export const MATCH_THRESHOLD = 0.34;
export const MIN_TOKEN_SIMILARITY = 0.2;

const norm = (s) => String(s).toLowerCase().trim();
export function entityKeys(e) {
  if (!e) return new Set();
  return new Set([...(e.people || []), ...(e.parties || []), ...(e.organizations || []), ...(e.locations || [])].map(norm).filter(Boolean));
}

export function matchTokens(enr) {
  return [...new Set([...tokens(enr.headline_en), ...[...entityKeys(enr.entities)].flatMap((x) => tokens(x))])];
}

/** Similarity between an article enrichment and an event. Uses English tokens so cross-language reports match. */
export function eventScore(enr, eventTokens, eventEntities) {
  const tok = jaccard(matchTokens(enr), eventTokens);
  const ents = entityKeys(enr.entities);
  const ee = new Set(eventEntities);
  let entOverlap = 0;
  if (ents.size && ee.size) {
    let inter = 0;
    for (const x of ents) if (ee.has(x)) inter++;
    entOverlap = inter / Math.min(ents.size, ee.size);
  }
  // Shared entities alone (e.g. two different stories that both mention "DMK") must never merge events:
  // entity overlap only counts once the headlines themselves are similar.
  if (tok < MIN_TOKEN_SIMILARITY) return 0.65 * tok;
  return 0.65 * tok + 0.35 * entOverlap;
}

export function makeEventKey(enr, publishedAt) {
  const d = (publishedAt ? new Date(publishedAt) : new Date());
  const ist = new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
  const s = slug(tokens(enr.headline_en).slice(0, 6).join(' ')) || 'event';
  return `${ist}-${s}-${sha256(enr.headline_en + publishedAt + Math.random()).slice(0, 6)}`;
}

/**
 * Determine the independence group for an article joining an event.
 * Wire copy (declared agency, or near-identical text to another publisher's item) is NOT independent.
 */
export function independenceGroup(db, eventId, article, enr) {
  if (enr.wire_agency) return { group: `wire:${enr.wire_agency}`, isWire: true };
  const mine = shingles(`${article.title} ${article.description || ''}`);
  const others = db.all(`SELECT a.title, a.description, a.publisher, es.independent_group FROM event_source es
      JOIN raw_article a ON a.id = es.article_id WHERE es.event_id = ? AND a.publisher != ?`, eventId, article.publisher);
  for (const o of others) {
    if (jaccard(mine, shingles(`${o.title} ${o.description || ''}`)) >= 0.8) {
      // Syndicated/copied text joins the original's independence group, so it cannot corroborate it.
      return { group: o.independent_group, isWire: true, copiedFrom: o.publisher };
    }
  }
  return { group: article.publisher, isWire: false };
}

// ── Late or differently-worded reports of an earlier story ──
// Headline-word matching misses paraphrases ("PM to visit Tamil Nadu" vs "BJP plans kolams for PM's visit"), so when it
// finds nothing, recent stories that share people/parties/places are shown to the model, which decides whether the new
// report covers the same development. If so the outlet is added to that story instead of starting a new one.
export const LATE_WINDOW_HOURS = 72;
const SAME_EVENT_SCHEMA = { type: 'object', additionalProperties: false, required: ['match'],
  properties: { match: { type: 'integer', minimum: 1, maximum: 8, nullable: true } } };
const SAME_EVENT_SYSTEM = `You match Indian political news reports to stories already on a news wire.
You get ONE new report and up to 8 numbered existing stories. Answer which existing story the new report covers.
It is the SAME story when the report is mainly about the same specific development: the same incident, announcement, visit, statement, decision, vote, ruling or campaign — even if published later, worded differently, in another language, or adding minor details.
It is NOT the same story when it merely involves the same people, party, place or topic, or reports a clearly new development (a different event, a new decision, a separate statement on another matter).
Reply with ONLY {"match": <number of the existing story>} or {"match": null}.`;

/** India or international: stories from foreign outlets never merge with Indian ones. */
export const scopeOf = (db, article) => (article?.feed_id == null ? 'india' : db.get('SELECT scope FROM feed_source WHERE id = ?', article.feed_id)?.scope || 'india');

export function lateCandidates(db, article, enr, { limit = 8 } = {}) {
  const pubAt = article.published_at || article.fetched_at;
  const since = new Date(new Date(pubAt).getTime() - LATE_WINDOW_HOURS * 3600_000).toISOString();
  const mine = entityKeys(enr.entities);
  const mt = matchTokens(enr);
  const rows = db.all(`SELECT e.id, e.match_tokens, e.entities_json, f.payload_json FROM news_event e JOIN flash f ON f.event_id = e.id
      WHERE e.last_article_at >= ? AND e.is_demo = ? AND e.scope = ? AND f.status = 'published'`, since, article.is_demo ? 1 : 0, scopeOf(db, article));
  const out = [];
  for (const r of rows) {
    const ee = JSON.parse(r.entities_json);
    const shared = ee.filter((x) => mine.has(x)).length;
    const tok = jaccard(mt, JSON.parse(r.match_tokens));
    if (shared === 0 && tok < 0.12) continue;
    out.push({ id: r.id, rank: shared + tok * 4, flash: JSON.parse(r.payload_json) });
  }
  return out.sort((a, b) => b.rank - a.rank).slice(0, limit);
}

/** Ask the model whether a report with no headline match is a (late) report of a recent story. Returns event id or null. */
export function headlineMatch(db, article, enr) {
  const pubAt = article.published_at || article.fetched_at;
  const since = new Date(new Date(pubAt).getTime() - WINDOW_HOURS * 3600_000).toISOString();
  const cands = db.all('SELECT id, match_tokens, entities_json FROM news_event WHERE last_article_at >= ? AND is_demo = ? AND scope = ?', since, article.is_demo ? 1 : 0, scopeOf(db, article));
  return cands.some((c) => eventScore(enr, JSON.parse(c.match_tokens), JSON.parse(c.entities_json)) >= MATCH_THRESHOLD);
}

export async function matchLateReport(db, article, enr, llm, candidates = null) {
  if (!llm?.available) return null;
  const cands = candidates || lateCandidates(db, article, enr);
  if (!cands.length) return null;
  const when = (iso) => (iso ? new Date(iso).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'time unknown');
  const user = `NEW REPORT (${when(article.published_at)}): ${enr.headline_en}\n${enr.summary_en}\n\nEXISTING STORIES:\n`
    + cands.map((c, i) => `${i + 1}. (${when(c.flash.published_at)}) ${c.flash.headline_en} — ${c.flash.summary_en}`).join('\n');
  try {
    const { value } = await llm.structured({ purpose: 'match_event', system: SAME_EVENT_SYSTEM, user, schema: SAME_EVENT_SCHEMA, maxTokens: 60, ref: `article:${article.id}` });
    return value.match ? cands[value.match - 1]?.id ?? null : null;
  } catch { return null; }
}

/** Attach the article to a matching recent event or create a new one. Returns event id. */
export function assignEvent(db, article, enr, { forceEventId = null } = {}) {
  const now = new Date().toISOString();
  const pubAt = article.published_at || article.fetched_at;
  const since = new Date(new Date(pubAt).getTime() - WINDOW_HOURS * 3600_000).toISOString();
  const scope = scopeOf(db, article);
  const cands = db.all('SELECT id, match_tokens, entities_json FROM news_event WHERE last_article_at >= ? AND is_demo = ? AND scope = ?', since, article.is_demo ? 1 : 0, scope);
  let best = null;
  if (forceEventId) {
    const row = db.get('SELECT id, match_tokens, entities_json FROM news_event WHERE id = ?', forceEventId);
    if (row) best = { id: row.id, score: 1, row, late: true };
  }
  if (!best) for (const c of cands) {
    const score = eventScore(enr, JSON.parse(c.match_tokens), JSON.parse(c.entities_json));
    if (score >= MATCH_THRESHOLD && (!best || score > best.score)) best = { id: c.id, score, row: c };
  }
  return db.tx(() => {
    let eventId;
    const mt = matchTokens(enr);
    const ents = [...entityKeys(enr.entities)];
    if (best) {
      eventId = best.id;
      const merged = [...new Set([...JSON.parse(best.row.match_tokens), ...mt])].slice(0, 80);
      const mergedEnts = [...new Set([...JSON.parse(best.row.entities_json), ...ents])].slice(0, 60);
      db.run('UPDATE news_event SET match_tokens=?, entities_json=?, last_article_at=MAX(last_article_at, ?), updated_at=? WHERE id=?',
        JSON.stringify(merged), JSON.stringify(mergedEnts), pubAt, now, eventId);
    } else {
      eventId = Number(db.run(`INSERT INTO news_event(event_key, first_seen_at, last_article_at, match_tokens, entities_json, is_demo, scope, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`, makeEventKey(enr, pubAt), pubAt, pubAt, JSON.stringify(mt), JSON.stringify(ents), article.is_demo ? 1 : 0, scope, now, now).lastInsertRowid);
    }
    const g = independenceGroup(db, eventId, article, enr);
    db.run('INSERT OR IGNORE INTO event_source(event_id, article_id, independent_group, is_wire, added_at) VALUES (?,?,?,?,?)',
      eventId, article.id, g.group, g.isWire ? 1 : 0, now);
    db.run('UPDATE raw_article SET event_id=? WHERE id=?', eventId, article.id);
    return { eventId, matched: !!best, score: best?.score ?? null, late: !!best?.late };
  });
}
