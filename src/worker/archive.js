// Day-by-day archive for the static site: archive/YYYY-MM-DD.json (IST days) + archive/index.json.
// The live page keeps loading the small data.json; the date filter and Excel download fetch only the days asked for.
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../lib/logger.js';
import { siteUrlFromEnv, config } from '../lib/env.js';
import { writeMedia } from './media.js';
import { normParty } from '../lib/parties.js';
export { normParty };

export const ARCHIVE_DAYS = 90;
const istDay = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso));

/** Published, non-demo flashes from the last `days` days, grouped by the IST day the page shows them under. */
export function buildArchive(db, { days = ARCHIVE_DAYS, now = Date.now() } = {}) {
  const oldest = istDay(new Date(now - (days - 1) * 86400_000).toISOString());
  const rows = db.all("SELECT payload_json FROM flash WHERE status='published' AND is_demo=0 AND sort_at >= ? ORDER BY sort_at DESC",
    new Date(now - (days + 1) * 86400_000).toISOString());
  const byDay = new Map();
  for (const r of rows) {
    const f = JSON.parse(r.payload_json);
    const t = f.published_at || f.updated_at;
    if (!t) continue;
    const d = istDay(t);
    if (d < oldest) continue;
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(f);
  }
  return { oldest, byDay };
}

/**
 * Write the archive into <siteDir>/archive. Days the database no longer has (e.g. after a cache reset) are copied
 * from the currently published site, so history is not lost.
 */
export async function writeArchive(db, siteDir, { seedUrl = siteUrlFromEnv(), days = ARCHIVE_DAYS, fetchImpl = fetch } = {}) {
  const dir = path.join(siteDir, 'archive');
  fs.mkdirSync(dir, { recursive: true });
  const { oldest, byDay } = buildArchive(db, { days });
  const index = {};
  for (const [d, flashes] of byDay) {
    fs.writeFileSync(path.join(dir, `${d}.json`), JSON.stringify({ date: d, flashes }));
    index[d] = flashes.length;
  }
  let seeded = 0;
  if (seedUrl) {
    try {
      const base = seedUrl.replace(/\/?$/, '/');
      const r = await fetchImpl(`${base}archive/index.json?t=${Date.now()}`, { cache: 'no-store' });
      if (r.ok) {
        const prev = (await r.json()).days || {};
        for (const d of Object.keys(prev)) {
          if (d < oldest || index[d] !== undefined || !/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
          const fr = await fetchImpl(`${base}archive/${d}.json`);
          if (!fr.ok) continue;
          const body = await fr.json();
          if (!Array.isArray(body.flashes)) continue;
          fs.writeFileSync(path.join(dir, `${d}.json`), JSON.stringify({ date: d, flashes: body.flashes }));
          index[d] = body.flashes.length; seeded++;
        }
      }
    } catch (e) { logger.warn('archive seed skipped', { error: e.message }); }
  }
  const sorted = Object.fromEntries(Object.entries(index).sort(([a], [b]) => (a < b ? 1 : -1)));
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ generated_at: new Date().toISOString(), keep_days: days, oldest, days: sorted }));
  writeTrends(siteDir);
  try { writeMedia(siteDir, config.root); } catch (e) { logger.warn('media files skipped', { error: e.message }); }
  return { days: Object.keys(sorted).length, stories: Object.values(sorted).reduce((a, b) => a + b, 0), seeded };
}

// ── Trends (precomputed so the Trends view loads one small file for up to 90 days) ──

/** Per-day counts for the Trends view, from every archive day file present in <siteDir>/archive. */
export function writeTrends(siteDir) {
  const dir = path.join(siteDir, 'archive');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  const days = [];
  for (const f of files) {
    let flashes;
    try { flashes = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).flashes || []; } catch { continue; }
    const c = (keys) => { const m = {}; for (const k of keys) if (k) m[k] = (m[k] || 0) + 1; return m; };
    const top = (m, n) => Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n));
    days.push({
      date: f.slice(0, 10), stories: flashes.length,
      stance: c(flashes.map((x) => x.govt_stance)), sentiment: c(flashes.map((x) => x.sentiment || 'neutral')),
      parties: top(c(flashes.flatMap((x) => [...new Set((x.entities?.parties || []).map(normParty))])), 25),
      people: top(c(flashes.flatMap((x) => [...new Set(x.entities?.people || [])])), 25),
      ministries: top(c(flashes.flatMap((x) => x.ministries || [])), 15),
      languages: c(flashes.map((x) => x.original_language)),
    });
  }
  fs.writeFileSync(path.join(siteDir, 'trends.json'), JSON.stringify({ generated_at: new Date().toISOString(), days }));
  return days.length;
}
