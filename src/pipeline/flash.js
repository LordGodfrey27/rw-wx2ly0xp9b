import { normParty } from '../lib/parties.js';
// Build, validate and publish a Flash for an event; keep full revision history and review gates.
import { validate, FLASH_SCHEMA, TOPICS } from '../lib/schema.js';
import { computeVerification } from './verify.js';
import { SYNTH_SCHEMA } from '../lib/schema.js';
import { SYNTH_SYSTEM } from './llm.js';
import { nextSeq } from '../db/index.js';
import { logger } from '../lib/logger.js';
import { truncate } from '../lib/text.js';

const TIER_RANK = { high: 0, medium: 1, fallback: 2 };
const URG_RANK = { breaking: 0, developing: 1, routine: 2 };

function eventSources(db, eventId) {
  return db.all(`SELECT a.*, es.independent_group, es.is_wire, f.name AS feed_name, f.tier AS feed_tier, f.id AS fid
      FROM event_source es JOIN raw_article a ON a.id = es.article_id JOIN feed_source f ON f.id = a.feed_id
      WHERE es.event_id = ? AND a.enrich_status IN ('done','fallback') ORDER BY a.published_at`, eventId)
    .map((r) => ({ ...r, enr: JSON.parse(r.enrichment_json) }));
}

function unionCap(lists, cap = 15) {
  const seen = new Map();
  for (const l of lists) for (const x of l || []) { const k = String(x).toLowerCase(); if (!seen.has(k)) seen.set(k, x); }
  return [...seen.values()].slice(0, cap);
}

import { heuristicSentiment } from './classify.js';
function majoritySentiment(sources) {
  const c = { positive: 0, neutral: 0, negative: 0 };
  for (const s of sources) c[s.enr.sentiment || heuristicSentiment(s.enr.headline_en || s.title)]++;
  return c.negative > c.positive && c.negative >= c.neutral ? 'negative' : c.positive > c.negative && c.positive >= c.neutral ? 'positive'
    : c.negative > c.positive ? 'negative' : c.positive > c.negative ? 'positive' : 'neutral';
}
/** Per-subject tone across a story's AI-read reports: majority per subject; low confidence counts as neutral; a positive/negative tie is neutral. */
export function mergeTones(sources) {
  const votes = new Map();
  for (const s of sources) for (const t of Array.isArray(s.enr?.tones) ? s.enr.tones : []) {
    if (!t || typeof t.name !== 'string' || t.name.trim().length < 2) continue;
    const kind = ['party', 'person', 'ministry'].includes(t.kind) ? t.kind : undefined;
    const name = kind === 'party' ? normParty(t.name) : t.name.trim();
    const conf = Number(t.confidence);
    let tone = ['positive', 'negative', 'neutral'].includes(String(t.tone).toLowerCase()) ? String(t.tone).toLowerCase() : 'neutral';
    if (Number.isFinite(conf) && conf < 0.5) tone = 'neutral';
    const v = votes.get(name) || { positive: 0, neutral: 0, negative: 0, kind, reasons: {} };
    v[tone]++; v.kind ||= kind;
    if (t.reason && !v.reasons[tone]) v.reasons[tone] = String(t.reason).slice(0, 160);
    votes.set(name, v);
  }
  if (!votes.size) return undefined;
  const out = {};
  for (const [name, v] of [...votes].sort((a, b) => (b[1].positive + b[1].neutral + b[1].negative) - (a[1].positive + a[1].neutral + a[1].negative)).slice(0, 12)) {
    const tone = v.positive > v.negative && v.positive >= v.neutral ? 'positive' : v.negative > v.positive && v.negative >= v.neutral ? 'negative' : 'neutral';
    out[name] = { tone, ...(v.kind ? { kind: v.kind } : {}), ...(v.reasons[tone] ? { reason: v.reasons[tone] } : {}) };
  }
  return out;
}
const stable = (p) => JSON.stringify({ ...p, updated_at: undefined, revision: undefined, status: undefined });

/** Most common Centre-coverage stance among reports that have one; ties lean to 'neutral'. */
function majorityStance(sources) {
  const c = { favourable: 0, unfavourable: 0, neutral: 0, not_applicable: 0 };
  let any = false;
  for (const s of sources) if (s.enr.govt_stance && c[s.enr.govt_stance] !== undefined) { c[s.enr.govt_stance]++; any = true; }
  if (!any) return undefined;
  const top = Object.entries(c).sort((a, b) => b[1] - a[1]);
  if (top[0][0] !== 'neutral' && top[1][1] === top[0][1] && top[0][1] > 0) return 'neutral';
  return top[0][0];
}

async function maybeSynthesize(db, event, sources, llm) {
  if (sources.length < 2) return null;
  const cached = event.synth_json ? JSON.parse(event.synth_json) : null;
  if (cached && event.synth_source_count >= sources.length && (cached.kp_v >= 2 || !llm?.available)) return cached;
  if (!llm?.available) return cached;
  const user = sources.slice(0, 8).map((s, i) =>
    `Report ${i + 1} — ${s.feed_name} (${s.published_at || 'time unknown'}):\nHeadline: ${s.enr.headline_en}\nSummary: ${s.enr.summary_en}${s.enr.key_points?.length ? `\nPoints: ${s.enr.key_points.join(' | ')}` : ''}`).join('\n\n');
  try {
    const { value } = await llm.structured({ purpose: 'synthesize_event', system: SYNTH_SYSTEM, user, schema: SYNTH_SCHEMA, maxTokens: 600, ref: `event:${event.id}` });
    value.kp_v = 2;
    db.run('UPDATE news_event SET synth_json=?, synth_source_count=? WHERE id=?', JSON.stringify(value), sources.length, event.id);
    return value;
  } catch (e) {
    logger.warn('event synthesis unavailable; using primary report', { event: event.id, error: e.message });
    return cached;
  }
}

/**
 * Build or update the flash for an event.
 * @returns {Promise<{flashId:number|null, changed:boolean, status?:string, revision?:number, errors?:string[]}>}
 */
import { isIndiaRelated } from './classify.js';

/** Hide recent published flashes that fail the India scope check (keeps an auditable revision). */
export function sweepOutOfScope(db, days = 7) {
  const rows = db.all("SELECT * FROM flash WHERE status = 'published' AND is_demo = 0 AND sort_at >= ?", new Date(Date.now() - days * 86400_000).toISOString());
  let n = 0;
  for (const f of rows) {
    const p = JSON.parse(f.payload_json);
    const text = [p.headline_en, p.original_headline, p.summary_en, ...p.states, ...Object.values(p.entities).flat(),
      ...p.related_sources.map((r) => r.headline)].join(' ');
    if (isIndiaRelated(text)) continue;
    db.tx(() => {
      const payload = { ...p, status: 'out_of_scope', revision: f.current_revision + 1, updated_at: new Date().toISOString() };
      const seq = nextSeq(db);
      db.run('UPDATE flash SET status=?, current_revision=?, payload_json=?, updated_at=?, seq=? WHERE id=?',
        'out_of_scope', payload.revision, JSON.stringify(payload), payload.updated_at, seq, f.id);
      db.run('INSERT INTO flash_revision(flash_id, revision, payload_json, reason, actor, created_at) VALUES (?,?,?,?,?,?)',
        f.id, payload.revision, JSON.stringify(payload), 'out_of_scope: not Indian politics', 'agent', payload.updated_at);
    });
    n++;
  }
  return n;
}

/**
 * One-time cleanup for stories published before late-report matching existed: a story whose reports all came after an
 * earlier story about the same development is folded into that earlier story (its outlets become "+N" there).
 * Bounded per run to protect the model quota; each story is checked once.
 */
export async function mergeLateDuplicates(db, llm, { limit = 4, since = new Date(Date.now() - 36 * 3600_000).toISOString() } = {}) {
  if (!llm?.available) return 0;
  const { lateCandidates, matchLateReport } = await import('./cluster.js');
  const rows = db.all(`SELECT f.id, f.event_id, f.payload_json, e.first_seen_at FROM flash f JOIN news_event e ON e.id = f.event_id
      WHERE f.status = 'published' AND f.is_demo = 0 AND e.created_at >= ?
        AND NOT EXISTS (SELECT 1 FROM meta m WHERE m.k = 'late_checked:' || f.event_id)
        AND EXISTS (SELECT 1 FROM event_source es JOIN raw_article a ON a.id = es.article_id WHERE es.event_id = f.event_id AND a.enrich_status = 'done')
      ORDER BY f.sort_at DESC LIMIT 40`, since);
  let merged = 0, asked = 0;
  for (const r of rows) {
    if (asked >= limit || !llm.available) break;
    db.run("INSERT OR REPLACE INTO meta(k, v) VALUES ('late_checked:' || ?, ?)", r.event_id, new Date().toISOString());
    const p = JSON.parse(r.payload_json);
    const art = db.get("SELECT a.* FROM raw_article a JOIN event_source es ON es.article_id = a.id WHERE es.event_id = ? AND a.enrich_status = 'done' ORDER BY a.published_at LIMIT 1", r.event_id);
    if (!art?.enrichment_json) continue;
    const enr = JSON.parse(art.enrichment_json);
    const older = lateCandidates(db, art, enr).filter((c) => c.id !== r.event_id && String(c.flash.published_at || '') < String(p.published_at || '~'));
    if (!older.length) continue;
    asked++;
    const into = await matchLateReport(db, art, enr, llm, older);
    if (!into) continue;
    db.tx(() => {
      db.run('UPDATE OR IGNORE event_source SET event_id = ? WHERE event_id = ?', into, r.event_id);
      db.run('UPDATE raw_article SET event_id = ? WHERE event_id = ?', into, r.event_id);
      const payload = { ...p, status: 'merged', revision: (p.revision || 1) + 1, updated_at: new Date().toISOString() };
      db.run('UPDATE flash SET status=?, current_revision=?, payload_json=?, updated_at=?, seq=? WHERE id=?', 'merged', payload.revision, JSON.stringify(payload), payload.updated_at, nextSeq(db), r.id);
      db.run('INSERT INTO flash_revision(flash_id, revision, payload_json, reason, actor, created_at) VALUES (?,?,?,?,?,?)',
        r.id, payload.revision, JSON.stringify(payload), `merged: later report of event ${into}`, 'agent', payload.updated_at);
    });
    await buildFlash(db, into, { llm, reason: 'late_report_merged' });
    merged++;
  }
  return merged;
}

export async function buildFlash(db, eventId, { llm = null, cfg = {}, reason = 'pipeline_update', actor = 'agent' } = {}) {
  const event = db.get('SELECT * FROM news_event WHERE id = ?', eventId);
  if (!event) return { flashId: null, changed: false };
  const sources = eventSources(db, eventId);
  if (!sources.length) return { flashId: null, changed: false };

  // The story is shown under the outlet that reported it FIRST, at that time; later reports (however prominent the
  // outlet) join it as "+N" and never move it to the top of the wire.
  const primary = [...sources].sort((a, b) => String(a.published_at || a.fetched_at).localeCompare(String(b.published_at || b.fetched_at))
    || (TIER_RANK[a.feed_tier] ?? 3) - (TIER_RANK[b.feed_tier] ?? 3))[0];
  const synth = await maybeSynthesize(db, event, sources, llm);
  const evidence = db.all('SELECT kind, url FROM claim_evidence WHERE event_id = ?', eventId);
  const sensitivity = {};
  for (const s of sources) for (const [k, v] of Object.entries(s.enr.sensitivity || {})) sensitivity[k] = sensitivity[k] || v;
  const ver = computeVerification({
    groups: sources.map((s) => s.independent_group), evidence, conflictDetected: !!synth?.conflicting_claims,
    sensitivity, reviewMode: cfg.sensitiveReviewMode || 'flag',
  });

  // Caveats: be explicit about unknowns.
  const caveats = [...ver.caveats];
  if (sources.some((s) => s.is_wire && !s.independent_group.startsWith('wire:'))) {
    caveats.push('Some reports carry near-identical syndicated text and are not counted as independent sources.');
  }
  if (synth?.conflicting_claims && synth.conflict_note) caveats.push(`Conflict: ${synth.conflict_note}`);
  const flags = new Set(sources.flatMap((s) => (s.published_flags ? JSON.parse(s.published_flags) : [])));
  if (flags.has('publisher_timestamp_in_future')) caveats.push('A publisher timestamp was in the future and was replaced with the fetch time.');
  if (!primary.published_at) caveats.push('Publication time unknown.');
  if (primary.enr.translation_pending) caveats.push(`English translation pending; original ${primary.language} headline shown.`);
  const anyFallback = sources.some((s) => s.enrich_status === 'fallback');
  if (anyFallback && !primary.enr.translation_pending) caveats.push('Automated summary unavailable for some reports.');

  const topicCounts = new Map();
  for (const s of sources) for (const t of s.enr.topics || []) topicCounts.set(t, (topicCounts.get(t) || 0) + 1);
  const topics = [...topicCounts.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t).filter((t) => TOPICS.includes(t)).slice(0, 4);
  let urgency = sources.map((s) => s.enr.urgency || 'routine').sort((a, b) => URG_RANK[a] - URG_RANK[b])[0];
  const groups = new Set(sources.map((s) => s.independent_group));
  if (urgency === 'routine' && groups.size >= 3) urgency = 'developing';
  // Order and group by when the story first broke, so a day's banner only holds that day's stories.
  const firstReport = sources.reduce((m, s) => { const t = String(s.published_at || s.fetched_at); return !m || t < m ? t : m; }, '');

  const override = event.override_json ? JSON.parse(event.override_json) : {};
  const srcRef = (s) => ({ id: s.fid, name: s.source_name ? `${s.source_name} (via Google News)` : s.feed_name, tier: s.feed_tier, url: s.url, ...(s.author ? { author: truncate(s.author, 120) } : {}) });
  const payload = {
    event_key: event.event_key,
    status: 'published',
    politics_relevance: Math.max(...sources.map((s) => s.enr.politics_relevance ?? 0)),
    headline_en: truncate(override.headline_en || synth?.headline_en || primary.enr.headline_en, 200),
    summary_en: truncate(override.summary_en || synth?.summary_en || primary.enr.summary_en, 500),
    original_headline: primary.title,
    original_language: primary.language,
    scope: event.scope === 'international' ? 'international' : 'india',
    published_at: primary.published_at || null,
    event_at: sources.map((s) => s.enr.event_at).find(Boolean) || null,
    updated_at: new Date().toISOString(),
    source: srcRef(primary),
    verification_status: ver.status,
    related_sources: sources.filter((s) => s.id !== primary.id).map((s) => ({
      ...srcRef(s), headline: s.title, published_at: s.published_at || null, independent_group: s.independent_group })),
    entities: {
      people: unionCap(sources.map((s) => s.enr.entities?.people)), parties: unionCap(sources.map((s) => (s.enr.entities?.parties || []).map(normParty))),
      organizations: unionCap(sources.map((s) => s.enr.entities?.organizations)), locations: unionCap(sources.map((s) => s.enr.entities?.locations)),
    },
    states: unionCap(sources.map((s) => s.enr.states), 10),
    topics: topics.length ? topics : ['other_politics'],
    urgency,
    sentiment: majoritySentiment(sources),
    ...(majorityStance(sources) ? { govt_stance: majorityStance(sources) } : {}),
    ...(mergeTones(sources) ? { tones: mergeTones(sources) } : {}),
    ministries: unionCap(sources.map((s) => s.enr.ministries), 6),
    source_languages: [...new Set(sources.map((s) => s.language).filter(Boolean))].slice(0, 12),
    key_points: (synth?.key_points?.length ? synth.key_points : primary.enr.key_points || []).slice(0, 3).map((k) => truncate(String(k), 240)),
    why_it_matters: truncate(override.why_it_matters || synth?.why_it_matters || primary.enr.why_it_matters || 'Unknown from available reporting.', 300),
    caveat: caveats.length ? truncate([override.caveat, ...caveats].filter(Boolean).join(' '), 400) : (override.caveat || null),
    revision: 1,
    is_demo: !!event.is_demo,
    ai_generated: sources.some((s) => s.enrich_status === 'done') || !!synth,
  };

  const existing = db.get('SELECT * FROM flash WHERE event_id = ?', eventId);
  // A human approval only clears the hold for the same set of review reasons it was given for.
  const approved = existing ? db.get("SELECT id FROM review_task WHERE flash_id = ? AND status = 'approved' AND reason = ?",
    existing.id, ver.reviewReasons.join('; ')) : null;
  let status = ver.hold && !approved ? 'held_for_review' : 'published';
  if (existing?.status === 'retracted') status = 'retracted';
  if (existing?.status === 'out_of_scope') status = 'out_of_scope';
  payload.status = status;

  if (existing && stable(JSON.parse(existing.payload_json)) === stable(payload) && existing.status === status) {
    return { flashId: existing.id, changed: false, status, revision: existing.current_revision };
  }
  payload.revision = existing ? existing.current_revision + 1 : 1;
  const errors = validate(FLASH_SCHEMA, payload);
  if (errors.length) {
    logger.error('flash failed schema validation; not published', { event: eventId, errors: errors.slice(0, 5) });
    const e = new Error(`Flash schema validation failed: ${errors.slice(0, 3).join('; ')}`);
    e.permanent = true;
    throw e;
  }

  const cols = {
    verification_status: payload.verification_status, urgency: payload.urgency, sentiment: payload.sentiment, language: payload.original_language,
    topics: `|${payload.topics.join('|')}|`, states: `|${payload.states.join('|')}|`, parties: `|${payload.entities.parties.join('|')}|`,
    sources: `|${[payload.source.id, ...payload.related_sources.map((r) => r.id)].join('|')}|`,
    search_text: [payload.headline_en, payload.summary_en, payload.original_headline, ...Object.values(payload.entities).flat(),
      payload.source.name, ...payload.related_sources.map((r) => r.name)].join(' ').toLowerCase(),
    sort_at: payload.published_at || firstReport || payload.updated_at,
  };
  return db.tx(() => {
    const seq = nextSeq(db);
    let flashId;
    if (existing) {
      flashId = existing.id;
      db.run(`UPDATE flash SET status=?, current_revision=?, payload_json=?, verification_status=?, urgency=?, sentiment=?, language=?, topics=?, states=?,
          parties=?, sources=?, search_text=?, sort_at=?, updated_at=?, seq=? WHERE id=?`,
      status, payload.revision, JSON.stringify(payload), cols.verification_status, cols.urgency, cols.sentiment, cols.language, cols.topics, cols.states,
      cols.parties, cols.sources, cols.search_text, cols.sort_at, payload.updated_at, seq, flashId);
    } else {
      flashId = Number(db.run(`INSERT INTO flash(event_id, event_key, status, current_revision, payload_json, verification_status, urgency, sentiment, language,
          topics, states, parties, sources, search_text, sort_at, updated_at, seq, is_demo) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      eventId, event.event_key, status, payload.revision, JSON.stringify(payload), cols.verification_status, cols.urgency, cols.sentiment, cols.language,
      cols.topics, cols.states, cols.parties, cols.sources, cols.search_text, cols.sort_at, payload.updated_at, seq, event.is_demo).lastInsertRowid);
    }
    db.run('INSERT INTO flash_revision(flash_id, revision, payload_json, reason, actor, model, created_at) VALUES (?,?,?,?,?,?,?)',
      flashId, payload.revision, JSON.stringify(payload), reason, actor, payload.ai_generated ? (llm?.model || null) : null, payload.updated_at);
    if (ver.reviewReasons.length) {
      const r = ver.reviewReasons.join('; ');
      const seen = db.get('SELECT id FROM review_task WHERE flash_id = ? AND reason = ?', flashId, r);
      const open = db.get("SELECT id FROM review_task WHERE flash_id = ? AND status = 'open'", flashId);
      if (open) db.run('UPDATE review_task SET reason = ? WHERE id = ?', r, open.id);
      else if (!seen) db.run("INSERT INTO review_task(flash_id, reason, status, created_at) VALUES (?,?,'open',?)", flashId, r, payload.updated_at);
    }
    return { flashId, changed: true, status, revision: payload.revision };
  });
}
