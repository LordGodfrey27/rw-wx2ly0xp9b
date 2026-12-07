// Load, validate and sync the canonical source catalog (config/india-news-rss.json).
import fs from 'node:fs';

const LANGS = ['en', 'hi', 'ta', 'bn', 'kn', 'ml', 'gu', 'te', 'mr', 'or', 'pa', 'ur', 'as'];
const TIERS = ['high', 'medium', 'fallback'];

// Ownership groups: outlets under one owner are NOT independent of each other for corroboration.
const OWNERSHIP_GROUPS = {
  'indiatoday.in': 'india-today-group', 'aajtak.in': 'india-today-group',
  'bbci.co.uk': 'bbc', 'bbc.co.uk': 'bbc', 'bbc.com': 'bbc',
  'hindustantimes.com': 'ht-media', 'livemint.com': 'ht-media', 'livehindustan.com': 'ht-media',
  'news18.com': 'network18', 'firstpost.com': 'network18', 'moneycontrol.com': 'network18',
  'indiatimes.com': 'times-group', 'timesnownews.com': 'times-group', 'timesofindia.com': 'times-group',
  'ndtv.com': 'ndtv', 'ndtv.in': 'ndtv',
  'newindianexpress.com': 'nie-group', 'dinamani.com': 'nie-group',
  'zeenews.com': 'zee', 'india.com': 'zee', 'wionews.com': 'zee', 'zeenews.india.com': 'zee',
  'indiatvnews.com': 'india-tv', 'indiatv.in': 'india-tv',
  'thewire.in': 'thewire', 'aajtak.in': 'india-today-group', 'theweek.in': 'manorama-group', 'onmanorama.com': 'manorama-group',
  'tribuneindia.com': 'tribune', 'nationalheraldindia.com': 'national-herald',
  'navjivanindia.com': 'national-herald', 'manoramaonline.com': 'manorama-group', 'divyabhaskar.co.in': 'bhaskar.com', 'prajavani.net': 'deccanherald.com',
  'tv9hindi.com': 'tv9-network', 'tv9marathi.com': 'tv9-network', 'tv9telugu.com': 'tv9-network', 'tv9bangla.com': 'tv9-network', 'tv9kannada.com': 'tv9-network', 'tv9gujarati.com': 'tv9-network',
  'hindutamil.in': 'thehindu.com', 'thehindubusinessline.com': 'thehindu.com', 'cnbctv18.com': 'network18',
  'pib.gov.in': 'govt-of-india', 'newsonair.gov.in': 'prasar-bharati', 'ddnews.gov.in': 'prasar-bharati',
};
const ID_PUBLISHER_OVERRIDES = { 'ndtv-feedburner': 'ndtv.com' };
// Publisher-run feeds hosted on FeedBurner are attributed via the catalog's publisher_domain field.

export function registrableDomain(host) {
  const h = host.toLowerCase().replace(/\.$/, '');
  const parts = h.split('.');
  if (parts.length >= 3 && ['co.uk', 'co.in', 'org.uk', 'gov.in', 'nic.in'].includes(parts.slice(-2).join('.'))) return parts.slice(-3).join('.');
  return parts.slice(-2).join('.');
}

/** Publisher identity used for same-publisher dedupe and for independence grouping. */
export function publisherFor(feed) {
  if (ID_PUBLISHER_OVERRIDES[feed.id]) return ID_PUBLISHER_OVERRIDES[feed.id];
  if (feed.publisher_domain) return groupForDomain(feed.publisher_domain);
  if (feed.source_type === 'google_news') return 'google-news'; // per-item publisher is resolved at ingest
  return groupForDomain(new URL(feed.url).hostname);
}

/** Independence group for a publisher domain (ownership groups collapse sister outlets). */
export function groupForDomain(host) {
  const dom = registrableDomain(String(host).replace(/^https?:\/\//, '').split('/')[0]);
  return OWNERSHIP_GROUPS[dom] || dom;
}

/** @returns {{errors:string[], warnings:string[], feeds:any[], policy:any, healthChecks:any}} */
export function validateCatalog(cat) {
  const errors = [], warnings = [];
  if (!cat || typeof cat !== 'object') return { errors: ['Catalog is not an object'], warnings, feeds: [], policy: {}, healthChecks: {} };
  if (cat.schema_version !== '1.0') errors.push(`Unsupported schema_version ${cat.schema_version}`);
  const p = cat.policy || {};
  const reqNum = ['default_interval_minutes', 'minimum_poll_interval_minutes', 'request_timeout_seconds', 'max_attempts_per_poll', 'new_item_max_age_hours'];
  for (const k of reqNum) if (!(typeof p[k] === 'number' && p[k] > 0)) errors.push(`policy.${k} must be a positive number`);
  if (p.timezone !== 'Asia/Kolkata') warnings.push(`policy.timezone is ${p.timezone}; UI defaults to Asia/Kolkata`);
  if (p.allow_full_article_republication !== false) errors.push('policy.allow_full_article_republication must be false');
  if (p.fail_closed_on_parse_error !== true) warnings.push('policy.fail_closed_on_parse_error should be true');
  const minPoll = Math.max(5, p.minimum_poll_interval_minutes || 5);

  const all = [...(cat.feeds || []).map((f) => ({ ...f, is_fallback: false })), ...(cat.optional_fallbacks || []).map((f) => ({ ...f, is_fallback: true }))];
  if (!Array.isArray(cat.feeds) || !cat.feeds.length) errors.push('feeds must be a non-empty array');
  const ids = new Set(), urls = new Set();
  const feeds = [];
  for (const [i, f] of all.entries()) {
    const at = `feeds[${f.id || i}]`;
    const fe = [];
    for (const k of ['id', 'name', 'url', 'language', 'beat', 'tier', 'source_type', 'verification_state']) {
      if (typeof f[k] !== 'string' || !f[k]) fe.push(`${at}.${k} missing`);
    }
    if (typeof f.enabled !== 'boolean') fe.push(`${at}.enabled must be boolean`);
    if (!Number.isInteger(f.poll_interval_minutes)) fe.push(`${at}.poll_interval_minutes must be an integer`);
    if (f.id && !/^[a-z0-9-]{2,60}$/.test(f.id)) fe.push(`${at}.id has invalid characters`);
    if (ids.has(f.id)) fe.push(`${at}: duplicate id`);
    ids.add(f.id);
    let host = '';
    try {
      const u = new URL(f.url);
      if (u.protocol !== 'https:') fe.push(`${at}.url must be https`);
      host = u.hostname.toLowerCase();
    } catch { fe.push(`${at}.url invalid`); }
    if (urls.has(f.url)) fe.push(`${at}: duplicate url`);
    urls.add(f.url);
    if (f.language && !LANGS.includes(f.language)) fe.push(`${at}.language ${f.language} unsupported`);
    if (f.tier && !TIERS.includes(f.tier)) fe.push(`${at}.tier ${f.tier} unsupported`);
    if (f.scope !== undefined && !['india', 'international'].includes(f.scope)) fe.push(`${at}.scope must be india or international`);
    let interval = f.poll_interval_minutes;
    if (Number.isInteger(interval) && interval < minPoll) {
      warnings.push(`${at}: poll interval ${interval}m raised to minimum ${minPoll}m`);
      interval = minPoll;
    }
    if (f.verification_state === 'candidate_verify_on_deploy') { /* expected: verified at runtime by first successful poll */ }
    if (f.is_fallback && f.enabled) warnings.push(`${at}: fallback feed is enabled; validate provenance and terms`);
    if (f.source_type === 'redistributed_rss') warnings.push(`${at}: third-party redistributed feed (${f.note || 'verify provenance'})`);
    if (fe.length) { errors.push(...fe); continue; }
    feeds.push({ ...f, host, poll_interval_minutes: interval, publisher: publisherFor(f), scope: f.scope === 'international' ? 'international' : 'india' });
  }
  const candidates = feeds.filter((f) => f.verification_state === 'candidate_verify_on_deploy').length;
  if (candidates) warnings.push(`${candidates} feeds are unverified candidates; they are verified by their first successful poll in deployment`);
  return { errors, warnings, feeds, policy: p, healthChecks: cat.health_checks || {} };
}

export function loadCatalog(file) {
  let json;
  try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    return { errors: [`Cannot read catalog: ${e.message}`], warnings: [], feeds: [], policy: {}, healthChecks: {} };
  }
  return validateCatalog(json);
}

/** Upsert catalog feeds into feed_source without overriding admin decisions or runtime state. */
export function syncCatalog(db, feeds) {
  const now = new Date().toISOString();
  db.tx(() => {
    for (const f of feeds) {
      const ex = db.get('SELECT id, url FROM feed_source WHERE id = ?', f.id);
      if (ex && ex.url !== f.url) {
        // A feed whose address was corrected in the catalog gets a fresh start (its old failures were for the old address).
        db.run(`UPDATE feed_source SET disabled_reason=NULL, consecutive_failures=0, last_error=NULL, etag=NULL, last_modified=NULL,
          verification_state='candidate_verify_on_deploy', next_poll_at=NULL WHERE id=?`, f.id);
      }
      if (ex) {
        db.run(`UPDATE feed_source SET name=?, url=?, host=?, publisher=?, language=?, beat=?, tier=?, source_type=?,
          poll_interval_minutes=?, catalog_enabled=?, is_fallback=?, expect_domain=?, scope=?, updated_at=? WHERE id=?`,
        f.name, f.url, f.host, f.publisher, f.language, f.beat, f.tier, f.source_type, f.poll_interval_minutes,
        f.enabled ? 1 : 0, f.is_fallback ? 1 : 0, f.expect_domain || null, f.scope || 'india', now, f.id);
      } else {
        db.run(`INSERT INTO feed_source(id, name, url, host, publisher, language, beat, tier, source_type, poll_interval_minutes,
          catalog_enabled, is_fallback, verification_state, next_poll_at, expect_domain, scope, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        f.id, f.name, f.url, f.host, f.publisher, f.language, f.beat, f.tier, f.source_type, f.poll_interval_minutes,
        f.enabled ? 1 : 0, f.is_fallback ? 1 : 0, f.verification_state, now, f.expect_domain || null, f.scope || 'india', now, now);
      }
    }
  });
}

export const isFeedEnabled = (row) => (row.admin_enabled === null || row.admin_enabled === undefined ? !!row.catalog_enabled : !!row.admin_enabled) && !row.disabled_reason;
