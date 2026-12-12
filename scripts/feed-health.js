// Feed health check (every 12 hours, GitHub Actions). Reads the live site's status, re-tests every feed that is failing,
// switched off or quiet, and for broken ones looks for a replacement feed on the same site (robots.txt always honoured).
// Writes feed-health.md (also the job summary) and keeps one open GitHub issue labelled "feed-health" up to date:
// a new report while there are problems, closed once everything is healthy.
import fs from 'node:fs';
import { fetchFeed } from '../src/lib/http-fetch.js';
import { parseFeed } from '../src/lib/feed-parser.js';
import { checkRobots } from '../src/lib/robots.js';
import { parseFeedDate } from '../src/lib/time.js';
import { config } from '../src/lib/env.js';

const SITE = process.env.SITE_URL || 'https://lordgodfrey27.github.io/rw-wx2ly0xp9b';
const QUIET_HOURS = 48;
const ist = (d) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }).format(d);
const ago = (iso) => { if (!iso) return 'never'; const h = (Date.now() - new Date(iso).getTime()) / 3600_000; return h < 1 ? `${Math.round(h * 60)} min ago` : h < 48 ? `${Math.round(h)} h ago` : `${Math.round(h / 24)} days ago`; };

const siteHost = new URL(SITE).hostname;
const get = (url, hosts, extra = {}) => fetchFeed(url, { timeoutMs: 25000, maxAttempts: 2, userAgent: config.feedUserAgent, allowedHosts: new Set(hosts), maxBytes: 6 * 1024 * 1024, ...extra });
const data = JSON.parse((await get(`${SITE}/data.json?t=${Date.now()}`, [siteHost])).body);

async function probe(url) {
  const host = new URL(url).hostname.toLowerCase();
  const rob = await checkRobots(url, { userAgent: config.feedUserAgent, fetchText: (u) => get(u, [host], { maxAttempts: 2, maxBytes: 512 * 1024 }) });
  if (!rob.allowed) return { ok: false, why: rob.transient ? 'robots.txt unreachable' : 'blocked by robots.txt' };
  try {
    const res = await get(url, [host]);
    const items = parseFeed(res.body).items;
    const newest = items.map((i) => parseFeedDate(i.rawDate)).filter(Boolean).sort((a, b) => b - a)[0];
    return { ok: items.length > 0, items: items.length, newest: newest?.toISOString(), why: items.length ? null : 'feed is empty' };
  } catch (e) { return { ok: false, why: String(e.message || e).slice(0, 120) }; }
}

// Same-site replacement: feeds the publisher advertises on its home page (<link rel="alternate" type="application/rss+xml">).
async function discover(feedUrl) {
  const u = new URL(feedUrl); const home = `${u.protocol}//${u.hostname}/`;
  try {
    const rob = await checkRobots(home, { userAgent: config.feedUserAgent, fetchText: (x) => get(x, [u.hostname], { maxBytes: 512 * 1024 }) });
    if (!rob.allowed) return [];
    const html = (await get(home, [u.hostname], { maxBytes: 2 * 1024 * 1024 })).body;
    const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]).filter((t) => /rel=["']?alternate/i.test(t) && /(rss|atom)\+xml/i.test(t))
      .map((t) => (t.match(/href=["']([^"']+)["']/i) || [])[1]).filter(Boolean).map((h) => new URL(h, home).href)
      .filter((h) => new URL(h).hostname.endsWith(u.hostname.replace(/^www\./, '')) && h !== feedUrl);
    const out = [];
    for (const h of [...new Set(links)].slice(0, 4)) { const p = await probe(h); if (p.ok) out.push({ url: h, items: p.items, newest: p.newest }); }
    return out;
  } catch { return []; }
}

const enabledInCatalog = (s) => s.enabled || s.health === 'disabled';
const problems = [];
for (const s of data.sources || []) {
  if (s.fallback) continue;
  const quiet = s.health === 'ok' && (!s.last_new_item_at || Date.now() - new Date(s.last_new_item_at).getTime() > QUIET_HOURS * 3600_000);
  const knownBlocked = s.health === 'disabled' && !s.last_success_at; // never worked (e.g. publisher blocks automated readers)
  if (!enabledInCatalog(s) || (s.health === 'ok' && !quiet) || s.health === 'pending') continue;
  const p = await probe(s.url);
  const alt = p.ok ? [] : await discover(s.url);
  problems.push({ s, kind: knownBlocked ? 'known-blocked' : quiet ? 'quiet' : s.health, p, alt });
}

const genAge = (Date.now() - new Date(data.generated_at).getTime()) / 60000;
const healthy = (data.sources || []).filter((s) => s.health === 'ok' && !s.fallback).length;
const active = (data.sources || []).filter((s) => s.enabled && !s.fallback).length;
// Needs attention only if it still fails when re-tested now; a feed that works on re-test is recovering from a temporary error.
const actionable = problems.filter((x) => x.kind !== 'known-blocked' && !x.p.ok);
const lines = [`# Live Wire feed health — ${ist(new Date())} IST`, '',
  `- Site data: updated ${Math.round(genAge)} min ago ${genAge > 20 ? '⚠️ **stale** (updates should run every 5 min)' : '✅'}`,
  `- Feeds: ${healthy} of ${active} active feeds healthy`,
  `- Needing attention: **${actionable.length}**`, ''];
const row = (x) => {
  const was = x.s.last_error ? ` (site error: ${x.s.last_error})` : '';
  const st = x.p.ok ? `works now (${x.p.items} items, newest ${ago(x.p.newest)})` : `still failing: ${x.p.why}`;
  const alt = x.alt.length ? `<br>Replacement found on the same site: ${x.alt.map((a) => `${a.url} (${a.items} items)`).join(', ')}` : '';
  return `| ${x.s.name} | ${x.kind}${was} | ${ago(x.s.last_success_at)} | ${st}${alt} |`;
};
const table = (list) => ['| Feed | Status on site | Last success | Re-test now |', '|---|---|---|---|', ...list.map(row)];
if (actionable.length) lines.push('## Needs attention', '', ...table(actionable), '');
const recovering = problems.filter((x) => x.kind !== 'known-blocked' && !actionable.includes(x));
if (recovering.length) lines.push('## Recovering or quiet (re-test works: a temporary error, or a slow section with no new items for 48 h)', '', ...table(recovering), '');
const blocked = problems.filter((x) => x.kind === 'known-blocked');
if (blocked.length) lines.push(`<details><summary>Known blocked feeds (${blocked.length}, never worked; retested anyway)</summary>`, '', ...table(blocked), '', '</details>', '');
lines.push('Automatic safeguards: failing feeds back off and retry; a feed switched off after repeated failures is retried every 6 hours if it worked in the last 14 days.');
const md = lines.join('\n');
fs.writeFileSync('feed-health.md', md);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
console.log(md);
console.log(`::notice title=Feed health::${healthy}/${active} healthy · ${actionable.length} need attention${genAge > 20 ? ' · SITE DATA STALE' : ''}`);

// One open issue labelled "feed-health": comment a new report while problems remain, close it once all is well.
const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
if (token && repo) {
  const gh = (path, opts = {}) => fetch(`https://api.github.com/repos/${repo}${path}`, { ...opts, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' } }).then((r) => r.json());
  const open = (await gh('/issues?labels=feed-health&state=open&per_page=1'))[0];
  const bad = actionable.length > 0 || genAge > 20;
  if (bad && !open) await gh('/issues', { method: 'POST', body: JSON.stringify({ title: `Feed health: ${actionable.length} feed(s) need attention`, body: md, labels: ['feed-health'] }) });
  else if (bad && open) {
    await gh(`/issues/${open.number}/comments`, { method: 'POST', body: JSON.stringify({ body: md }) });
    await gh(`/issues/${open.number}`, { method: 'PATCH', body: JSON.stringify({ title: `Feed health: ${actionable.length} feed(s) need attention` }) });
  } else if (!bad && open) {
    await gh(`/issues/${open.number}/comments`, { method: 'POST', body: JSON.stringify({ body: `All feeds healthy again.\n\n${md}` }) });
    await gh(`/issues/${open.number}`, { method: 'PATCH', body: JSON.stringify({ state: 'closed' }) });
  }
}
