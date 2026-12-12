// Official party X posts via the Meltwater API (saved search). Meltwater returns only post and author IDs for X
// (X terms of service), so we store IDs and the site renders each post with X's official embed.
// Enabled when MELTWATER_API_KEY and MELTWATER_SEARCH_ID are set. The key is never logged.
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../lib/logger.js';
import { checkRobots } from '../lib/robots.js';

const API = 'https://api.meltwater.com/v3';

export function loadSocialAccounts(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'config', 'social-accounts.json'), 'utf8')); } catch { return []; }
}

/** Find the first array of documents in a Meltwater response, whatever its envelope looks like. */
export function findDocuments(obj, depth = 0) {
  if (!obj || depth > 4) return [];
  if (Array.isArray(obj)) return obj.some((d) => d && typeof d === 'object' && ('document_external_id' in d || 'external_id' in d)) ? obj : [];
  for (const v of Object.values(obj)) {
    const r = typeof v === 'object' ? findDocuments(v, depth + 1) : [];
    if (r.length) return r;
  }
  return [];
}

const pick = (o, keys) => { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return null; };

export function mapDocument(d, accounts, authorHandles = {}) {
  const id = String(pick(d, ['document_external_id', 'external_id']) || '');
  if (!/^\d{5,25}$/.test(id)) return null; // X post IDs are numeric
  // Meltwater v3 uses "author" (object); older exports use "document_authors" (array).
  const author = (d.author && typeof d.author === 'object' && !Array.isArray(d.author) ? d.author
    : (Array.isArray(d.author) ? d.author[0] : null)) || (d.document_authors || d.authors || [])[0] || {};
  let handle = pick(author, ['author_handle', 'handle', 'screen_name', 'username', 'author_screen_name', 'user_name']);
  if (!handle && typeof d.author === 'string') handle = d.author;
  if (!handle) {
    const aid = pick(author, ['external_id', 'author_external_id', 'id']);
    if (aid && authorHandles[String(aid)]) handle = authorHandles[String(aid)];
  }
  if (!handle) {
    const prof = pick(author, ['profile_url', 'author_profile_url', 'url']);
    const m = typeof prof === 'string' && prof.match(/(?:x|twitter)\.com\/(?:#!\/)?@?([A-Za-z0-9_]{1,15})(?:[/?#]|$)/);
    if (m && !['i', 'intent', 'home', 'search'].includes(m[1].toLowerCase())) handle = m[1];
  }
  const url = pick(d, ['document_url', 'url']);
  if (!handle && typeof url === 'string') { const m = url.match(/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\//); if (m) handle = m[1]; }
  handle = handle ? String(handle).replace(/^@/, '') : null;
  const known = accounts.map((a) => a.handle.toLowerCase());
  // Only posts whose author is confirmed as one of the listed party accounts are shown as official posts.
  if (!handle) return { skip: 'unknown_author' };
  if (!known.includes(handle.toLowerCase())) return { skip: 'other_author' };
  const posted = pick(d, ['document_publish_date', 'published_date', 'date', 'created_at']);
  return {
    external_id: id,
    handle: handle ? accounts.find((a) => a.handle.toLowerCase() === handle.toLowerCase()).handle : null,
    author_external_id: pick(author, ['author_external_id', 'external_id', 'id']) ? String(pick(author, ['author_external_id', 'external_id', 'id'])) : null,
    posted_at: posted && !Number.isNaN(Date.parse(posted)) ? new Date(posted).toISOString() : null,
    url: handle ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/status/${id}`,
  };
}

/** @returns {Promise<{status:string, found?:number, stored?:number, keys?:string[], error?:string}>} */
export async function pollMeltwaterSocial(db, { apiKey, searchId, accounts, fetchImpl = fetch, now = new Date(), lookbackHours = 24 } = {}) {
  if (!apiKey || !searchId) return { status: 'not_configured' };
  if (!/^\d+$/.test(String(searchId))) return { status: 'error', error: 'MELTWATER_SEARCH_ID must be numeric' };
  const fmt = (d) => d.toISOString().slice(0, 19);
  const body = { start: fmt(new Date(now.getTime() - lookbackHours * 3600_000)), end: fmt(now), tz: 'UTC', page: 1, page_size: 100, sort_by: 'date', sort_order: 'desc' };
  let res;
  try {
    res = await fetchImpl(`${API}/search/${searchId}`, {
      method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', apikey: apiKey },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
  } catch (e) { return { status: 'error', error: `network: ${e.name}` }; }
  const hdr = (n) => (res.headers && typeof res.headers.get === 'function' ? res.headers.get(n) : null);
  const quota = { day_limit: hdr('ratelimit-day-limit'), day_remaining: hdr('ratelimit-day-remaining') };
  if (!res.ok) {
    const reset = Number(hdr('ratelimit-day-reset'));
    const retryAfter = Number(hdr('retry-after'));
    const retryAt = res.status === 429 || res.status === 403
      ? (reset > 1e9 ? new Date(reset * 1000) // reset given as a timestamp
        : reset > 0 ? new Date(now.getTime() + reset * 1000) // reset given as seconds from now
        : retryAfter > 0 ? new Date(now.getTime() + retryAfter * 1000)
        // Daily allowance used up and no reset time given: wait for the next day's allowance (UTC midnight) instead of retrying hourly.
        : quota.day_remaining === '0' ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 5))
        : new Date(now.getTime() + 60 * 60_000)).toISOString()
      : null;
    return { status: 'error', error: `Meltwater HTTP ${res.status}`, retry_at: retryAt, ...quota };
  }
  let json;
  try { json = await res.json(); } catch { return { status: 'error', error: 'invalid JSON from Meltwater' }; }
  const docs = findDocuments(json);
  // Resolve unknown numeric author ids to handles via X's public oEmbed (one post per author, cached).
  const authorHandles = Object.fromEntries(db.all('SELECT author_external_id, handle FROM social_author').map((r) => [r.author_external_id, r.handle]));
  for (const a of accounts) if (a.x_user_id) authorHandles[String(a.x_user_id)] = a.handle; // configured ids win
  const unresolved = new Map();
  for (const d of docs) {
    const aid = d.author && typeof d.author === 'object' ? d.author.external_id : null;
    const pid = pick(d, ['document_external_id', 'external_id']);
    if (aid && !(String(aid) in authorHandles) && !unresolved.has(String(aid)) && /^\d+$/.test(String(pid))) unresolved.set(String(aid), String(pid));
  }
  let resolvedNow = 0, oembedDiag = '';
  if (unresolved.size) {
    const rob = await checkRobots('https://publish.twitter.com/oembed', { userAgent: 'IndiaPoliticsFlashBot/1.0',
      fetchText: async (u) => { const r = await fetchImpl(u, { signal: AbortSignal.timeout(10_000) }); return { status: r.status, body: await r.text() }; } }).catch(() => ({ allowed: false }));
    oembedDiag = `robots=${rob.allowed ? 'allow' : rob.transient ? 'unreachable' : 'disallow'}`;
    if (rob.allowed) {
      for (const [aid, pid] of [...unresolved].slice(0, 20)) {
        let h = null;
        try {
          const r = await fetchImpl(`https://publish.twitter.com/oembed?omit_script=1&dnt=true&url=${encodeURIComponent(`https://twitter.com/i/status/${pid}`)}`, { signal: AbortSignal.timeout(10_000) });
          if (!oembedDiag.includes('first_status')) oembedDiag += ` first_status=${r.status}`;
          if (r.ok) { const j = await r.json(); const m = String(j.author_url || '').match(/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})/); if (m) h = m[1]; }
          else if (r.status !== 404 && r.status !== 403) continue; // transient: retry next time
        } catch (e) { if (!oembedDiag.includes('first_status')) oembedDiag += ` first_error=${e.name}`; continue; }
        db.run('INSERT OR REPLACE INTO social_author(author_external_id, handle, resolved_at) VALUES (?,?,?)', aid, h, now.toISOString());
        authorHandles[aid] = h;
        resolvedNow++;
      }
    }
  }
  const distinctIds = [...new Set(docs.map((d) => d.author?.external_id).filter(Boolean).map(String))];
  // The saved search is defined on the configured accounts. If it returns no more distinct authors than accounts,
  // posts with an unresolved handle are accepted as official (the X embed shows the real author). If the search
  // ever widens beyond that, unresolved posts are dropped again.
  const trustScope = distinctIds.length > 0 && distinctIds.length <= accounts.length;
  let stored = 0, otherAuthors = 0, unknownAuthor = 0;
  const iso = now.toISOString();
  for (const d of docs) {
    let m = mapDocument(d, accounts, authorHandles);
    if (m?.skip === 'unknown_author' && trustScope) {
      const id = String(pick(d, ['document_external_id', 'external_id']));
      const posted = pick(d, ['document_publish_date', 'published_date', 'date', 'created_at']);
      m = { external_id: id, handle: null, author_external_id: d.author?.external_id ? String(d.author.external_id) : null,
        posted_at: posted && !Number.isNaN(Date.parse(posted)) ? new Date(posted).toISOString() : null, url: `https://x.com/i/status/${id}` };
    }
    if (!m) continue;
    if (m.skip === 'unknown_author') { unknownAuthor++; continue; }
    if (m.skip) { otherAuthors++; continue; }
    const r = db.run('INSERT OR IGNORE INTO social_post(platform, external_id, handle, author_external_id, posted_at, url, fetched_at) VALUES (?,?,?,?,?,?,?)',
      'x', m.external_id, m.handle, m.author_external_id, m.posted_at, m.url, iso);
    stored += r.changes;
  }
  // Which author fields carry values (yes/no only; never the values themselves)
  const filled = (k) => docs.filter((d) => d.author && d.author[k] !== undefined && d.author[k] !== null && d.author[k] !== '').length;
  const fill = docs.length && docs[0].author && typeof docs[0].author === 'object'
    ? Object.keys(docs[0].author).map((k) => `author.${k}:${filled(k)}/${docs.length}`) : [];
  const keys = docs[0] ? [...Object.keys(docs[0]).slice(0, 25), ...fill] : Object.keys(json || {}).slice(0, 10);
  logger.info('meltwater social polled', { found: docs.length, stored, otherAuthors });
  const distinctAuthors = new Set(docs.map((d) => d.author?.external_id).filter(Boolean)).size;
  const authorSamples = distinctIds.map((id) => {
    const d = docs.find((x) => String(x.author?.external_id) === id);
    return `${id}${authorHandles[id] ? `=@${authorHandles[id]}` : ''}:${docs.filter((x) => String(x.author?.external_id) === id).length} posts e.g. https://x.com/i/status/${pick(d, ['document_external_id', 'external_id'])}`;
  });
  return { status: 'ok', ...quota, found: docs.length, stored, otherAuthors, unknownAuthor, distinctAuthors, resolvedNow, oembedDiag, trustScope, authorSamples, keys };
}

/** Label stored posts with their account using configured numeric X ids (fixes posts stored before mapping). */
export function backfillHandles(db, accounts) {
  let n = 0;
  for (const a of accounts) {
    if (!a.x_user_id) continue;
    n += db.run(`UPDATE social_post SET handle = ?, url = 'https://x.com/' || ? || '/status/' || external_id
        WHERE author_external_id = ? AND (handle IS NULL OR handle != ?)`, a.handle, a.handle, String(a.x_user_id), a.handle).changes;
  }
  return n;
}

export function exportSocial(db, accounts, days = 7) {
  const posts = db.all('SELECT platform, external_id, handle, posted_at, url FROM social_post WHERE IFNULL(posted_at, fetched_at) >= ? ORDER BY IFNULL(posted_at, fetched_at) DESC LIMIT 150',
    new Date(Date.now() - days * 86400_000).toISOString());
  // Only show posts from accounts currently configured (removing an account hides its posts).
  const allowed = new Set(accounts.map((a) => String(a.handle).toLowerCase()));
  return { accounts, posts: posts.filter((p) => p.handle && allowed.has(String(p.handle).toLowerCase())) };
}
