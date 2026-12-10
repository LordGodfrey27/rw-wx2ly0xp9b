// Coverage test for candidate aggregator sources (Google News feeds, GDELT queries). Run on a host with internet (GitHub Actions).
// For each candidate: robots.txt, items in the last 24h, how many look political, how many Live Wire does NOT already have
// (no matching headline in the live site's last two archive days), and which outlets are new to Live Wire.
// Writes probe-coverage.json and prints a short summary. Headlines only, no article text.
import fs from 'node:fs';
import { fetchFeed } from '../src/lib/http-fetch.js';
import { parseFeed } from '../src/lib/feed-parser.js';
import { checkRobots } from '../src/lib/robots.js';
import { parseFeedDate } from '../src/lib/time.js';
import { heuristicRelevance } from '../src/pipeline/classify.js';
import { config } from '../src/lib/env.js';

const SITE = 'https://lordgodfrey27.github.io/rw-wx2ly0xp9b';
const list = JSON.parse(fs.readFileSync(process.argv[2] || 'config/candidate-aggregators.json', 'utf8'));
const hosts = new Set([...list.map((c) => new URL(c.url).hostname.toLowerCase()), new URL(SITE).hostname]);
const opts = { timeoutMs: 25000, maxAttempts: 2, userAgent: config.feedUserAgent, allowedHosts: hosts, maxBytes: 8 * 1024 * 1024 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// What Live Wire already has: headlines and outlet domains from the last two archive days, plus our feed hosts.
const words = (t) => new Set(String(t || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 2));
const known = [];
const ourDomains = new Set();
const idx = JSON.parse((await fetchFeed(`${SITE}/archive/index.json`, opts)).body);
for (const d of Object.keys(idx.days || {}).sort().slice(-2)) {
  const day = JSON.parse((await fetchFeed(`${SITE}/archive/${d}.json`, opts)).body);
  for (const f of day.flashes || []) {
    for (const t of [f.headline_en, f.original_headline]) if (t) known.push(words(t));
    for (const s of [f.source, ...(f.related_sources || [])]) { try { ourDomains.add(new URL(s.url).hostname.replace(/^www\./, '')); } catch { /* no url */ } }
  }
}
const data = JSON.parse((await fetchFeed(`${SITE}/data.json`, opts)).body);
for (const s of data.sources || []) { try { ourDomains.add(new URL(s.url).hostname.replace(/^www\./, '')); } catch { /* skip */ } }
const ourBase = (d) => [...ourDomains].some((o) => d === o || d.endsWith(`.${o}`) || o.endsWith(`.${d}`));
const covered = (title) => { const w = words(title); if (w.size < 3) return false;
  for (const k of known) { let n = 0; for (const x of w) if (k.has(x)) n++; if (n / Math.min(w.size, k.size || 1) >= 0.6) return true; } return false; };

const out = [];
const allNew = new Map();
const seenTitles = new Set();
let uniqueMissing = 0, uniqueMissingPolitical = 0;
for (const c of list) {
  const r = { id: c.id, kind: c.kind };
  try {
    const rob = await checkRobots(c.url, { userAgent: config.feedUserAgent, fetchText: (u) => fetchFeed(u, { ...opts, timeoutMs: 60000, maxAttempts: 3, maxBytes: 512 * 1024 }) });
    r.robots = rob.allowed ? 'allow' : rob.transient ? 'unreachable' : 'DISALLOW';
    if (!rob.allowed) throw new Error(rob.reason || 'robots');
    if (c.kind === 'gdelt') await sleep(45000); // shared cloud addresses get rate-limited: go slowly // GDELT asks for about one request every 5 seconds
    let res;
    for (let k = 0; k < 3; k++) { try { res = await fetchFeed(c.url, opts); break; } catch (e) { if (!/429/.test(e.message) || k === 2) throw e; await sleep(60000); } }
    r.http = res.status;
    // GDELT JSON (ArtList) returns up to 250 articles; its RSS output is capped much lower.
    const items = /format=json/i.test(c.url)
      ? (JSON.parse(res.body).articles || []).map((a) => ({ title: a.title, link: a.url, rawDate: a.seendate?.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'), lang: a.language }))
      : parseFeed(res.body).items;
    const now = Date.now();
    r.languages = {}; for (const i of items) if (i.lang) r.languages[i.lang] = (r.languages[i.lang] || 0) + 1;
    const recent = items.map((i) => {
      const domain = (() => { try { return new URL(i.sourceUrl || i.link).hostname.replace(/^www\./, ''); } catch { return null; } })();
      let title = i.title || '';
      if (i.sourceName && title.endsWith(` - ${i.sourceName}`)) title = title.slice(0, -(i.sourceName.length + 3)).trim();
      const at = parseFeedDate(i.rawDate);
      return { title, domain, at };
    }).filter((i) => i.domain && i.domain !== 'news.google.com' && (!i.at || now - i.at.getTime() < 24 * 3600_000));
    r.items = items.length; r.last24h = recent.length;
    let pol = 0, miss = 0, missPol = 0;
    for (const i of recent) {
      const p = heuristicRelevance({ title: i.title, description: '', language: c.language || 'en', beat: 'politics' }).score > 0;
      const have = covered(i.title);
      if (p) pol++;
      if (!have) { miss++; if (p) missPol++; }
      const key = [...words(i.title)].sort().join(' ');
      if (!have && !seenTitles.has(key)) { seenTitles.add(key); uniqueMissing++; if (p) uniqueMissingPolitical++; }
      if (!ourBase(i.domain)) allNew.set(i.domain, (allNew.get(i.domain) || 0) + 1);
    }
    Object.assign(r, { political: pol, notOnLiveWire: miss, notOnLiveWirePolitical: missPol,
      newOutlets: [...new Set(recent.map((i) => i.domain).filter((d) => !ourBase(d)))].length,
      sample: recent.filter((i) => !covered(i.title)).slice(0, 4).map((i) => `${i.title.slice(0, 90)} — ${i.domain}`) });
  } catch (e) { r.error = String(e.message || e).slice(0, 160); }
  out.push(r);
  console.log(JSON.stringify(r));
}
const summary = { at: new Date().toISOString(), liveWireHeadlinesCompared: known.length, ourOutletDomains: ourDomains.size,
  uniqueStoriesNotOnLiveWire: uniqueMissing, uniqueLikelyPolitical: uniqueMissingPolitical,
  newOutlets: allNew.size, topNewOutlets: [...allNew].sort((a, b) => b[1] - a[1]).slice(0, 60) };
fs.writeFileSync('probe-coverage.json', JSON.stringify({ summary, results: out }, null, 1));
console.log(`::notice title=Coverage probe::${JSON.stringify(summary).slice(0, 3000)}`);
