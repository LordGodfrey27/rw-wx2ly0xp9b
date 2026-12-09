// Media Intelligence data: one small file per IST day (site/media/YYYY-MM-DD.json) with a compact record per story,
// so the dashboard can load 7, 30 or 90 days without the full archive files.
import fs from 'node:fs';
import path from 'node:path';
import { normParty } from '../lib/parties.js';
import { extractParties } from '../pipeline/classify.js';

/** Media type of an outlet: 'national' press, 'regional' & language press, 'broadcast' (TV/radio), 'digital' (online-only), 'international'. */
export function loadOutletTypes(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'config', 'outlet-types.json'), 'utf8')).types || {}; } catch { return {}; }
}

// Bylines that name a desk, agency or the outlet itself rather than a journalist.
const DESK = /\b(desk|bureau|staff|online|service|network|team|correspondents?|reporters?|agenc(y|ies)|web|digital|news|editor(s|ial)?|dhns|pti|ani|ians|uni|reuters|afp|ap|press trust)\b|\.(in|com)\b|^(news18|aajtak|mid-day|tv9 \S+|dna|et|ht)$|செய்தி|डेस्क|दैनिक|ব্যুরো|नेटवर्क|ब्यूरो|संवाददाता|अमर उजाला|दिव्य भास्कर|દિવ્ય ભાસ્કર|સંદેશ|प्रभात खबर|आज तक|ব্যুরো|প্রতিবেদন|ಬ್ಯೂರೋ|ബ്യൂറോ/i;
export function namedJournalist(author, outletName = '') {
  const raw = String(author || '').trim().replace(/^by\s+/i, '');
  if (DESK.test(raw)) return null;
  const a = raw.replace(/(\p{L})\.(\p{L})/gu, '$1 $2');
  if (a.length < 4 || a.length > 60 || DESK.test(a)) return null;
  const o = String(outletName).toLowerCase();
  if (o && (o.includes(a.toLowerCase()) || a.toLowerCase().includes(o.split(' —')[0]))) return null;
  if (/\d|@|,.*,/.test(a) || a.split(/\s+/).length < 2) return null;
  return a;
}

const uniq = (a) => [...new Set(a.filter(Boolean))];

/** Compact record for one published story. */
export function mediaRecord(f, types = {}) {
  const outlets = [f.source, ...(f.related_sources || [])].filter((s) => s?.id);
  const parties = uniq([...(f.entities?.parties || []).map(normParty), ...extractParties(`${f.headline_en || ''} ${f.original_headline || ''}`).map(normParty)]);
  const rec = {
    k: f.event_key,
    d: f.published_at || f.updated_at,
    h: f.headline_en || f.original_headline || '',
    u: f.source?.url || null,
    o: uniq(outlets.map((s) => s.id)),
    j: outlets.map((s) => [s.id, namedJournalist(s.author, s.name)]).filter(([, a]) => a),
    s: { positive: 'p', neutral: 'n', negative: 'g' }[f.sentiment] || 'u',
    p: parties.slice(0, 8),
    e: (f.entities?.people || []).slice(0, 8),
    m: (f.ministries || []).slice(0, 6),
    st: (f.states || []).slice(0, 6),
    l: f.original_language || 'en',
  };
  // Tone towards each named subject (AI only): tn = { name: p|n|g }, tr = { name: reason }.
  if (f.tones && typeof f.tones === 'object') {
    const code = { positive: 'p', neutral: 'n', negative: 'g' };
    const tn = {}, tr = {};
    for (const [name, v] of Object.entries(f.tones)) { if (!code[v?.tone]) continue; tn[name] = code[v.tone]; if (v.reason) tr[name] = String(v.reason).slice(0, 140); }
    if (Object.keys(tn).length) { rec.tn = tn; if (Object.keys(tr).length) rec.tr = tr; }
  }
  if (f.scope === 'international') rec.x = 1;
  if (f.ai_generated) rec.a = 1;
  if (f.ai_generated && f.summary_en) rec.sm = String(f.summary_en).slice(0, 280);
  return rec;
}

/** Outlet directory for every outlet seen in these stories: name, tier-1 flag and media type. */
export function outletDirectory(flashes, types = {}) {
  const out = {};
  for (const f of flashes) for (const s of [f.source, ...(f.related_sources || [])]) {
    if (!s?.id || out[s.id]) continue;
    out[s.id] = { n: String(s.name || s.id).replace(/ \(via Google News\)$/, ''), t1: s.tier === 'high' ? 1 : 0, type: types[s.id] || (f.scope === 'international' ? 'international' : 'national') };
  }
  return out;
}

/** Writes site/media/<day>.json for every archive day file, plus site/media/outlets.json. Returns the number of days written. */
export function writeMedia(siteDir, root) {
  const types = loadOutletTypes(root);
  const src = path.join(siteDir, 'archive');
  const dir = path.join(siteDir, 'media');
  fs.mkdirSync(dir, { recursive: true });
  const files = fs.readdirSync(src).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  const outlets = {};
  const days = {};
  for (const f of files) {
    let flashes;
    try { flashes = JSON.parse(fs.readFileSync(path.join(src, f), 'utf8')).flashes || []; } catch { continue; }
    Object.assign(outlets, outletDirectory(flashes, types), outlets);
    const stories = flashes.map((x) => mediaRecord(x, types));
    fs.writeFileSync(path.join(dir, f), JSON.stringify({ date: f.slice(0, 10), stories }));
    days[f.slice(0, 10)] = stories.length;
  }
  for (const old of fs.readdirSync(dir)) if (/^\d{4}-\d{2}-\d{2}\.json$/.test(old) && !days[old.slice(0, 10)]) fs.rmSync(path.join(dir, old));
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ generated_at: new Date().toISOString(), days, outlets }));
  return Object.keys(days).length;
}
