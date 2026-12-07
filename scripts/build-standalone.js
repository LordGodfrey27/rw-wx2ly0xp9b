// Build dist/india-politics-flash.html: ONE self-contained, editable file (HTML + CSS + JS inline).
//  - Same design and code as the live site (src/web/public/app.js + styles.css).
//  - Embeds the full source catalog (config/india-news-rss.json) for the Sources page.
//  - CONFIG.API_BASE = '' -> preview mode with embedded, clearly-labelled DEMO data.
//    CONFIG.API_BASE = 'https://your-domain' -> live mode: real flashes + realtime stream from your deployed server
//    (the server must allow that origin; serving the file from the same domain is simplest).
// Usage: npm run build:standalone
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Db, migrate } from '../src/db/index.js';
import { seedDemo } from '../src/seed/demo.js';
import { listFlashes, flashDetail } from '../src/web/queries.js';
import { loadCatalog } from '../src/pipeline/catalog.js';
import { config } from '../src/lib/env.js';
import { MINISTRIES } from '../src/lib/schema.js';
import { PARTY_ALIASES } from '../src/lib/parties.js';

process.env.LOG_SILENT = '1';
const staticDir = process.argv.includes('--static') ? process.argv[process.argv.indexOf('--static') + 1] : null;
const root = config.root;
const css = fs.readFileSync(path.join(root, 'src/web/public/styles.css'), 'utf8');
let js = fs.readFileSync(path.join(root, 'src/web/public/app.js'), 'utf8');

// Demo snapshot generated through the real pipeline (fictional, labelled DEMO).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ipf-standalone-'));
const db = new Db(path.join(tmp, 'demo.sqlite'));
migrate(db);
await seedDemo(db);
const flashes = listFlashes(db, { section: 'live', limit: 100, demo: 'include' }).flashes;
const revisions = Object.fromEntries(flashes.map((f) => [f.event_key, flashDetail(db, f.event_key).revisions]));
db.close();
const cat = loadCatalog(config.catalogPath);
const sources = cat.feeds.map((f) => ({ id: f.id, name: f.name, url: f.url, language: f.language, beat: f.beat, tier: f.tier,
  ownership_group: f.publisher, enabled: f.enabled && !f.is_fallback, fallback: !!f.is_fallback, health: 'pending', last_success_at: null }));

// Adapt routing for a single file (hash routes work from file:// and any static host).
const rep = (a, b) => { if (!js.includes(a)) throw new Error(`build-standalone: pattern not found: ${a}`); js = js.split(a).join(b); };
rep("href: `/flash/${", "href: `#/flash/${");
rep("href: '/sources'", "href: '#/sources'");
rep("href: '/' }", "href: '#/' }");
rep("h('a', { href: '/api/flashes' }, 'API')", "(CONFIG.API_BASE ? h('a', { href: CONFIG.API_BASE + '/api/flashes' }, 'API') : CONFIG.DATA_URL ? h('a', { href: CONFIG.DATA_URL }, 'Data (JSON)') : 'Preview mode')");
rep("history.replaceState(null, '', `${location.pathname}${p.toString() ? `?${p}` : ''}`);", "history.replaceState(null, '', `${location.pathname}${p.toString() ? `?${p}` : ''}${location.hash}`);");
rep("  async function api(path) {", "  async function apiRemote(path) {");
rep("    const r = await fetch(path, {", "    const r = await fetch(CONFIG.API_BASE + path, {");
rep(`  readUrl();
  const m = location.pathname.match(/^\\/flash\\/(.+)$/);
  if (m) renderDetail(decodeURIComponent(m[1]));
  else if (location.pathname === '/sources') renderSources();
  else render();`, `  readUrl();
  function route() {
    const hsh = location.hash.replace(/^#/, '');
    const m = hsh.match(/^\\/flash\\/(.+)$/);
    if (m) renderDetail(decodeURIComponent(m[1]));
    else if (hsh === '/sources') renderSources();
    else render();
    window.scrollTo({ top: 0 });
  }
  window.addEventListener('hashchange', route);
  route();`);
rep("    if (!('EventSource' in window)) return startPolling();", "    if (CONFIG.DATA_URL) return startStaticPolling();\n    if (!CONFIG.API_BASE) { setMode('preview'); return; }\n    if (!('EventSource' in window)) return startPolling();");
rep("    const es = new EventSource('/api/stream');", "    const es = new EventSource(CONFIG.API_BASE + '/api/stream');");
rep("state.mode === 'offline' ? 'Offline' : 'Connecting';", "state.mode === 'offline' ? 'Offline' : state.mode === 'preview' ? 'Preview · sample data' : 'Connecting';");

// Local data layer used in preview mode: same API shape as the server, computed from the embedded snapshot.
const local = `
  // ── Data: live server when CONFIG.API_BASE is set; otherwise the embedded preview snapshot. ──
  const SECTION_URG = { breaking: ['breaking', 'developing'] };
  // Day archive (static mode): archive/YYYY-MM-DD.json, fetched only for the dates asked for.
  const ARCHIVE = { index: null, days: new Map() };
  async function ensureArchive(from, to) {
    if (!CONFIG.ARCHIVE_URL) return [];
    if (!ARCHIVE.index || Date.now() - ARCHIVE.index.at > 120_000) {
      const r = await fetch(CONFIG.ARCHIVE_URL + 'index.json?t=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) throw new Error('archive HTTP ' + r.status);
      ARCHIVE.index = { at: Date.now(), days: (await r.json()).days || {} };
    }
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const want = Object.keys(ARCHIVE.index.days).filter((d) => (!from || d >= from) && (!to || d <= to));
    await Promise.all(want.filter((d) => !ARCHIVE.days.has(d) || d >= today).map(async (d) => {
      const r = await fetch(CONFIG.ARCHIVE_URL + d + '.json' + (d >= today ? '?t=' + Date.now() : ''), d >= today ? { cache: 'no-store' } : {});
      if (r.ok) ARCHIVE.days.set(d, (await r.json()).flashes || []);
    }));
    // Today's stories: the live data.json is fresher than the archive copy.
    const seen = new Set();
    const out = [];
    for (const f of [...(DATA.flashes || []), ...want.flatMap((d) => ARCHIVE.days.get(d) || [])]) {
      if (seen.has(f.event_key)) continue; seen.add(f.event_key); out.push(f);
    }
    return out;
  }
  // Watchlist: terms published with the data (config/watchlist.json); matched on headline, summary, points and entities.
  function normPartyLocal(x) { const k = String(x).trim(); return PARTY_LOOKUP_LOCAL.get(k.toLowerCase()) || k; }
  function watchMatch(f) {
    const terms = (DATA.watchlist || []).map((t) => String(t).trim()).filter((t) => t.length >= 2);
    if (!terms.length) return false;
    const text = [f.headline_en, f.summary_en, f.original_headline, ...(f.key_points || []), ...(f.ministries || []), ...f.states, ...Object.values(f.entities).flat()].join(' | ');
    const low = text.toLowerCase();
    const isWord = (c) => !!c && /[a-z0-9]/.test(c);
    return terms.some((t) => {
      const q = t.toLowerCase();
      if (!/^[ -~]+$/.test(t)) return low.includes(q);
      for (let k = low.indexOf(q); k !== -1; k = low.indexOf(q, k + 1)) if (!isWord(low[k - 1]) && !isWord(low[k + q.length])) return true;
      return false;
    });
  }
  function localApi(path, pool) {
    const u = new URL(path, 'https://local.invalid');
    const p = u.searchParams;
    const m = u.pathname.match(/^\\/api\\/flashes\\/(.+)$/);
    if (m) {
      const key = decodeURIComponent(m[1]);
      const f = DATA.flashes.find((x) => x.event_key === key) || [...ARCHIVE.days.values()].flat().find((x) => x.event_key === key);
      if (!f) throw new Error('Not found');
      return { flash: f, revisions: DATA.revisions[key] || [] };
    }
    if (u.pathname === '/api/status') return { preview: true, stale: false, worker_ok: false, ingest: { ok: true, last_successful_poll_at: null }, feeds: { healthy: 0, enabled: DATA.sources.filter((s) => s.enabled).length, failing: 0, disabled: 0 }, content: { demo_flashes: DATA.flashes.length } };
    if (u.pathname === '/api/sources') return { sources: DATA.sources };
    if (u.pathname === '/api/social') return DATA.social || { accounts: [], posts: [] };
    const has = (list, v) => list.map((x) => String(x).toLowerCase()).includes(String(v).toLowerCase());
    const hasParty = (list, v) => list.some((x) => normPartyLocal(x).toLowerCase() === String(v).toLowerCase());
    const istDay = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso));
    const match = (f, skip = '') => {
      const q = (p.get('q') || '').toLowerCase();
      const t = f.published_at || f.updated_at;
      if (q && ![f.headline_en, f.summary_en, f.original_headline, f.source.name, ...Object.values(f.entities).flat()].join(' ').toLowerCase().includes(q)) return false;
      if (p.get('from') && istDay(t) < p.get('from')) return false;
      if (p.get('to') && istDay(t) > p.get('to')) return false;
      if (skip !== 'f' && p.get('state') && !has(f.states, p.get('state'))) return false;
      if (skip !== 'f' && p.get('party') && !hasParty(f.entities.parties, p.get('party'))) return false;
      if (skip !== 'f' && p.get('person') && !has(f.entities.people, p.get('person'))) return false;
      if (skip !== 'f' && p.get('topic') && !f.topics.includes(p.get('topic'))) return false;
      if (skip !== 'f' && p.get('source') && ![f.source, ...f.related_sources].some((s) => s.id === p.get('source'))) return false;
      if (skip !== 'f' && p.get('language') && f.original_language !== p.get('language')) return false;
      if (skip !== 'f' && p.get('verification') && f.verification_status !== p.get('verification')) return false;
      if (p.get('urgency') && f.urgency !== p.get('urgency')) return false;
      if (skip !== 'f' && p.get('sentiment') && (f.sentiment || 'neutral') !== p.get('sentiment')) return false;
      if (skip !== 'f' && p.get('stance') && f.govt_stance !== p.get('stance')) return false;
      if (skip !== 'f' && p.get('ministry') && !(f.ministries || []).includes(p.get('ministry'))) return false;
      if (p.get('watch') && !watchMatch(f)) return false;
      if (p.get('scope') === 'international' && f.scope !== 'international') return false;
      if (p.get('scope') === 'india' && f.scope === 'international') return false;
      const kws = (p.get('keywords') || '').split(',').map((k) => k.trim().toLowerCase()).filter(Boolean);
      if (kws.length) {
        const text = [f.headline_en, f.summary_en, f.original_headline, f.source.name, ...f.states, ...Object.values(f.entities).flat()].join(' ').toLowerCase();
        if (!kws.some((k) => text.includes(k))) return false;
      }
      return true;
    };
    if (u.pathname === '/api/facets') {
      const c = { topics: {}, states: {}, parties: {}, people: {}, sources: {}, languages: {}, verification: {}, ministries: {} };
      const inc = (o, k) => { o[k] = (o[k] || 0) + 1; };
      for (const f of (pool || DATA.flashes).filter((x) => match(x, 'f'))) {
        try {
          const e = f.entities || {};
          (f.ministries || []).forEach((x) => inc(c.ministries, x));
          (f.topics || []).forEach((x) => inc(c.topics, x)); [...new Set(f.states || [])].forEach((x) => inc(c.states, x));
          [...new Set((e.parties || []).map(normPartyLocal))].forEach((x) => inc(c.parties, x));
          [...new Set(e.people || [])].forEach((x) => inc(c.people, x));
          [f.source, ...(f.related_sources || [])].filter(Boolean).forEach((s) => inc(c.sources, s.id)); inc(c.languages, f.original_language); inc(c.verification, f.verification_status);
        } catch (err) { console.warn('facets: skipped one story', err); }
      }
      return c;
    }
    const all = (pool || DATA.flashes).filter((x) => match(x));
    return { schema_version: '1.0', processed_at: new Date().toISOString(), stale: false, flashes: all, next_cursor: null };
  }
  let lastLoad = 0;
  async function ensureData(force) {
    if (!CONFIG.DATA_URL || (!force && DATA.loaded && Date.now() - lastLoad < 30_000)) return;
    const r = await fetch(CONFIG.DATA_URL + (CONFIG.DATA_URL.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) throw new Error('data HTTP ' + r.status);
    const d = await r.json();
    Object.assign(DATA, { flashes: d.flashes || [], revisions: d.revisions || {}, sources: d.sources || [], status: d.status || {}, social: d.social || DATA.social, watchlist: d.watchlist || [], generated_at: d.generated_at, loaded: true });
    window.RW_WATCH = DATA.watchlist;
    lastLoad = Date.now();
  }
  function staticStatus() {
    const ageMin = DATA.generated_at ? (Date.now() - Date.parse(DATA.generated_at)) / 60000 : Infinity;
    const fresh = ageMin <= CONFIG.STALE_AFTER_MINUTES;
    const ingestOk = !!DATA.status?.ingest?.ok;
    return { stale: !fresh || !ingestOk, worker_ok: fresh, ingest: { ok: ingestOk, last_successful_poll_at: DATA.status?.ingest?.last_successful_poll_at || null },
      feeds: DATA.status?.feeds || { healthy: 0, enabled: 0, failing: 0, disabled: 0 }, content: { demo_flashes: 0 }, generated_at: DATA.generated_at };
  }
  function startStaticPolling() {
    setMode('polling');
    let lastVersion = null;
    const tick = async () => {
      try {
        const r = await fetch(CONFIG.VERSION_URL + '?t=' + Date.now(), { cache: 'no-store' });
        if (!r.ok) throw new Error('version HTTP ' + r.status);
        const v = await r.json();
        const key = v.generated_at + '|' + v.latest + '|' + v.count;
        if (key !== lastVersion) {
          const first = lastVersion === null;
          lastVersion = key;
          await ensureData(!first || !DATA.loaded);
          if (!first) scheduleRefresh();
        }
        DATA.generated_at = v.generated_at;
        if (DATA.status && DATA.status.ingest) Object.assign(DATA.status.ingest, { ok: v.ingest_ok, last_successful_poll_at: v.last_successful_poll_at });
        applyStatus(staticStatus());
        if (state.mode === 'offline') setMode('polling');
      } catch { setMode('offline'); }
    };
    tick();
    setInterval(tick, CONFIG.CHECK_EVERY_SECONDS * 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
  }
  async function api(path) {
    if (CONFIG.API_BASE) return apiRemote(path);
    if (CONFIG.DATA_URL) {
      await ensureData(false);
      if (path.startsWith('/api/status')) return staticStatus();
      const q = new URL(path, 'https://local.invalid');
      if ((q.pathname === '/api/flashes' || q.pathname === '/api/facets') && (q.searchParams.get('from') || q.searchParams.get('to')))
        return localApi(path, await ensureArchive(q.searchParams.get('from'), q.searchParams.get('to')));
    }
    return localApi(path);
  }
`;
rep("  const state = {", local + "\n  const state = {");
rep("st.worker_ok ? 'Running' : 'Not reporting'", "st.preview ? 'Not connected (preview file)' : st.worker_ok ? 'Running' : 'Not reporting'");
rep("st.stale ? 'Stale' : 'Fresh'", "st.preview ? 'Fictional sample data' : st.stale ? 'Stale' : 'Fresh'");
rep("`${st.feeds.healthy} of ${st.feeds.enabled}`", "st.preview ? `${st.feeds.enabled} configured; checked once deployed` : `${st.feeds.healthy} of ${st.feeds.enabled}`");

const esc = (o) => JSON.stringify(o).replace(/</g, '\\u003c');
// Installable app (PWA): manifest, icons, iOS home-screen tags, offline service worker. Static mode only.
const APP_HEAD = `<meta name="theme-color" content="#0b1a30">
<meta name="description" content="Live, neutral flashes on Indian politics from across India's newsrooms.">
<link rel="manifest" href="manifest.webmanifest">
<link rel="icon" type="image/png" sizes="192x192" href="icon-192.png">
<link rel="apple-touch-icon" href="apple-touch-icon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Live Wire">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
`;
if (staticDir) {
  const appDir = path.join(root, 'assets', 'app');
  fs.mkdirSync(staticDir, { recursive: true });
  for (const f of fs.readdirSync(appDir)) fs.copyFileSync(path.join(appDir, f), path.resolve(staticDir, f));
  fs.writeFileSync(path.resolve(staticDir, 'manifest.webmanifest'), JSON.stringify({
    id: './', name: 'Live Wire', short_name: 'Live Wire',
    description: "Live, neutral flashes on Indian politics from across India's newsrooms.",
    start_url: './', scope: './', display: 'standalone', orientation: 'portrait',
    background_color: '#ffffff', theme_color: '#0b1a30', lang: 'en-IN', categories: ['news'],
    icons: [
      { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: 'icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
      { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }, null, 2));
}
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Live Wire</title>
${staticDir ? APP_HEAD : ''}<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Carlito:wght@400;700&display=swap">
<!--
  Live Wire — standalone page (editable).
  • Edit the design in <style> below, the behaviour in the <script>, and the settings in CONFIG.
  • CONFIG.API_BASE = ''                      -> preview with embedded fictional DEMO data (opens from disk).
  • CONFIG.API_BASE = 'https://your-domain'   -> live data + realtime updates from your deployed server.
  • Regenerate from the project source with: npm run build:standalone
-->
<style>
${css}
</style>
</head>
<body class="public">
<div id="app"></div>
${staticDir ? '<script>if ("serviceWorker" in navigator) addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));</script>\n' : ''}<script>
// ───────────────────────── SETTINGS (edit me) ─────────────────────────
const CONFIG = {
  API_BASE: '',             // live server mode: e.g. 'https://flash.example.in' (realtime stream)
  DATA_URL: ${staticDir ? "'data.json'" : "''"},
  ARCHIVE_URL: ${staticDir ? "'archive/'" : "''"},          // static mode: one JSON file per IST day, last 90 days             // static mode: JSON published by the scheduled worker (e.g. GitHub Pages)
  VERSION_URL: 'version.json', // static mode: small file checked every CHECK_EVERY_SECONDS; data.json is fetched only on change
  CHECK_EVERY_SECONDS: 15,
  STALE_AFTER_MINUTES: 30,  // static mode: show "Stale data" if the data is older than this
};
// Embedded data: all ${sources.length} catalog sources + a fictional DEMO snapshot used only in preview mode.
const DATA = {
  sources: ${esc(sources)},
  flashes: ${staticDir ? '[]' : esc(flashes)},
  revisions: ${staticDir ? '{}' : esc(revisions)},
  social: ${esc({ accounts: JSON.parse(fs.readFileSync(path.join(root, 'config', 'social-accounts.json'), 'utf8')), posts: [] })},
};
// Union ministries/departments for the Explore panel, and party spellings folded to one name.
window.RW_MINISTRIES = ${esc(MINISTRIES)};
const PARTY_LOOKUP_LOCAL = new Map(Object.entries(${esc(PARTY_ALIASES)}).flatMap(([k, vs]) => vs.map((v) => [v, k])));
// ───────────────────────────────────────────────────────────────────────
${js}
</script>
</body>
</html>
`;
const out = staticDir ? path.resolve(staticDir, 'index.html') : path.join(root, 'dist', 'india-politics-flash.html');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html);
console.log(`Wrote ${path.relative(root, out)} (${Math.round(html.length / 1024)} KB): ${sources.length} sources, ${staticDir ? 'static mode (data.json)' : `${flashes.length} demo flashes`}`);
