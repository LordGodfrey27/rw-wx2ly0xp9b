// Server-side LLM client with strict JSON-schema validation, one safe retry, cost ceilings and
// non-sensitive error logging. The API key never leaves the server process.
import { MINISTRIES } from '../lib/schema.js';
import { validate } from '../lib/schema.js';
import { logger } from '../lib/logger.js';

export class LlmUnavailable extends Error { constructor(m) { super(m); this.name = 'LlmUnavailable'; } }
export class LlmInvalidOutput extends Error { constructor(m) { super(m); this.name = 'LlmInvalidOutput'; } }

export function spendSince(db, sinceIso) {
  return db.get('SELECT IFNULL(SUM(cost_usd),0) c FROM model_call WHERE at >= ?', sinceIso).c;
}
function startOfDayIst(now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  ist.setUTCHours(0, 0, 0, 0);
  return new Date(ist.getTime() - 5.5 * 3600_000).toISOString();
}
function startOfMonthIst(now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 5.5 * 3600_000).toISOString();
}

export function budgetStatus(db, cfg) {
  const day = spendSince(db, startOfDayIst());
  const month = spendSince(db, startOfMonthIst());
  return { day, month, dayLimit: cfg.llmDailyBudgetUsd, monthLimit: cfg.llmMonthlyBudgetUsd,
    exceeded: day >= cfg.llmDailyBudgetUsd || month >= cfg.llmMonthlyBudgetUsd };
}

export function extractJson(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a === -1 || b <= a) throw new LlmInvalidOutput('No JSON object in model output');
  try { return JSON.parse(t.slice(a, b + 1)); } catch { throw new LlmInvalidOutput('Model output is not valid JSON'); }
}

/** Describe the stored key's shape without revealing it (for run diagnostics). */
export function describeKey(key) {
  const k = String(key || '');
  const t = k.trim();
  if (!t) return 'empty';
  const kind = t.startsWith('sk-ant-api') ? 'anthropic-api-key' : t.startsWith('sk-ant-') ? 'anthropic-non-api-key' : t.startsWith('AIza') ? 'google-gemini-key' : t.startsWith('gsk_') ? 'groq-key' : t.startsWith('xai-') ? 'xai-grok-key' : t.startsWith('sk-') ? 'openai-style-key' : 'unrecognised';
  return `${kind} len=${t.length}${k !== t ? ' (had surrounding spaces)' : ''}${/["'\s]/.test(t) ? ' (contains quotes/spaces)' : ''}`;
}

/** Anthropic Messages API transport. Returns {text, inputTokens, outputTokens}. */
export function anthropicTransport(cfg, fetchImpl = fetch) {
  return async ({ system, user, maxTokens }) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), cfg.llmTimeoutMs);
    try {
      const res = await fetchImpl(`${cfg.llmBaseUrl.replace(/\/$/, '')}/v1/messages`, {
        method: 'POST', signal: ctrl.signal,
        headers: { 'content-type': 'application/json', 'x-api-key': String(cfg.llmApiKey).trim(), 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: cfg.llmModel, max_tokens: maxTokens, temperature: 0, system, messages: [{ role: 'user', content: user }] }),
      });
      if (!res.ok) {
        let detail = '';
        try { const e = await res.json(); detail = e?.error?.message ? ` (${String(e.error.message).slice(0, 160)})` : ''; } catch { /* ignore */ }
        throw new LlmUnavailable(`LLM HTTP ${res.status}${detail}`);
      }
      const j = await res.json();
      const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
      return { text, inputTokens: j.usage?.input_tokens || 0, outputTokens: j.usage?.output_tokens || 0, model: j.model || cfg.llmModel };
    } catch (e) {
      if (e instanceof LlmUnavailable) throw e;
      throw new LlmUnavailable(e.name === 'AbortError' ? 'LLM timeout' : 'LLM network error');
    } finally { clearTimeout(timer); }
  };
}

async function errDetail(res) {
  try {
    const raw = await res.text();
    let m = raw;
    try { const e = JSON.parse(raw); m = e?.error?.message || (typeof e?.error === 'string' ? e.error : '') || e?.message || e?.code || e?.error?.status || raw; } catch { /* plain text */ }
    m = String(m).replace(/\s+/g, ' ').replace(/(xai-|sk-|gsk_|AIza)[\w-]+/g, '[key]').trim();
    return m ? ` (${m.slice(0, 200)})` : '';
  } catch { return ''; }
}

async function timed(cfg, fn, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || cfg.llmTimeoutMs);
  try { return await fn(ctrl.signal); } catch (e) {
    if (e instanceof LlmUnavailable) throw e;
    throw new LlmUnavailable(e.name === 'AbortError' ? 'LLM timeout' : 'LLM network error');
  } finally { clearTimeout(timer); }
}

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
/** Start of the current Gemini quota day (midnight Pacific time) as a Date. */
export function pacificDayStart(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
    .formatToParts(now).map((x) => [x.type, x.value]));
  const offset = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(now.getTime() / 1000) * 1000;
  return new Date(Date.UTC(+p.year, +p.month - 1, +p.day) - offset);
}

/** Trim strings/arrays that exceed the schema's maxLength/maxItems (models overshoot slightly; retrying wastes quota). */
export function clampToSchema(v, schema) {
  if (!schema || v === null || v === undefined) return v;
  if (schema.type === 'string' && typeof v === 'string' && schema.maxLength && v.length > schema.maxLength) {
    const cut = v.slice(0, schema.maxLength - 1); const sp = cut.lastIndexOf(' ');
    return `${sp > schema.maxLength * 0.6 ? cut.slice(0, sp) : cut}…`;
  }
  if (schema.type === 'array' && Array.isArray(v)) return (schema.maxItems ? v.slice(0, schema.maxItems) : v).map((x) => clampToSchema(x, schema.items));
  if (schema.type === 'object' && v && typeof v === 'object' && schema.properties) {
    for (const [k, sch] of Object.entries(schema.properties)) if (k in v) v[k] = clampToSchema(v[k], sch);
  }
  return v;
}

/** Pick the newest stable Flash-Lite (else Flash) text model this key can call. */
export function pickGeminiModels(models) {
  const ok = models.filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, ''))
    .filter((n) => /^gemini-[\d.]+-flash/.test(n) && !/preview|exp|image|tts|live|audio|thinking|embed|latest|-\d{3,}$/.test(n));
  const ver = (n) => parseFloat(n.match(/^gemini-([\d.]+)/)[1]);
  const rank = (n) => (/flash-lite/.test(n) ? 0 : 1);
  ok.sort((a, b) => rank(a) - rank(b) || ver(b) - ver(a) || a.length - b.length);
  const lite = ok.filter((n) => /flash-lite/.test(n));
  return lite.length ? lite.slice(0, 2) : ok.slice(0, 1);
}
export const pickGeminiModel = (models) => pickGeminiModels(models)[0] || null;

/** Google Gemini transport (free tier works). Model from GEMINI_MODEL, else auto-selected once per process. */
export function geminiTransport(cfg, fetchImpl = fetch) {
  const key = String(cfg.geminiApiKey).trim();
  // Free-tier quotas are per model, so when one Flash-Lite model is exhausted (429) the next one is used.
  let models = cfg.geminiModel ? [cfg.geminiModel] : null;
  const exhausted = new Set();
  const resolveModels = async () => {
    if (models) return models;
    const res = await timed(cfg, (signal) => fetchImpl(`${GEMINI_BASE}/models?pageSize=1000`, { headers: { 'x-goog-api-key': key }, signal }));
    if (!res.ok) throw new LlmUnavailable(`Gemini models HTTP ${res.status}${await errDetail(res)}`);
    models = pickGeminiModels((await res.json()).models || []);
    if (!models.length) throw new LlmUnavailable('Gemini: no usable Flash model for this key');
    return models;
  };
  let nextAt = 0; // free tier is rate-limited per minute: space calls out instead of bursting
  let lastModel = null;
  // Daily free quota is shared by story processing and the briefing: the last few requests of each model are kept for
  // the briefing (priority). The cap per model is learned from the day it last ran out (else GEMINI_DAILY_CAP).
  const usage = (m) => (cfg.geminiUsage ? cfg.geminiUsage(m) : null);
  const capOf = (m) => (cfg.geminiCapOf ? cfg.geminiCapOf(m) : null) || cfg.geminiDailyCap || 500;
  const t = async ({ system, user, maxTokens, timeoutMs, priority = false }) => {
    let list = (await resolveModels()).filter((m) => !exhausted.has(m));
    if (!list.length) throw new LlmUnavailable('Gemini: daily free quota used up on all models');
    if (!priority) {
      list = list.filter((m) => { const u = usage(m); return u === null || u < capOf(m) - (cfg.geminiReserve ?? 30); });
      if (!list.length) throw new LlmUnavailable('Gemini: remaining free quota is reserved for the briefing');
    }
    let lastErr;
    for (const m of list) {
      const wait = nextAt - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      nextAt = Date.now() + (cfg.geminiMinIntervalMs ?? 4500);
      try {
        return await timed(cfg, async (signal) => {
          const res = await fetchImpl(`${GEMINI_BASE}/models/${encodeURIComponent(m)}:generateContent`, {
            method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: system }] },
              contents: [{ role: 'user', parts: [{ text: user }] }],
              generationConfig: { temperature: 0, maxOutputTokens: Math.max(2048, maxTokens * 3), responseMimeType: 'application/json' },
            }),
          });
          if (res.status === 429) { const d = await errDetail(res); if (/quota|per day|exceeded/i.test(d)) { exhausted.add(m); cfg.geminiExhausted?.(m, usage(m)); } throw new LlmUnavailable(`Gemini HTTP 429${d}`); }
          if (!res.ok) throw new LlmUnavailable(`Gemini HTTP ${res.status}${await errDetail(res)}`);
          const j = await res.json();
          const text = (j.candidates?.[0]?.content?.parts || []).map((p) => (p.thought ? '' : p.text || '')).join('');
          lastModel = m;
          return { text, inputTokens: j.usageMetadata?.promptTokenCount || 0, outputTokens: j.usageMetadata?.candidatesTokenCount || 0, model: m, provider: 'gemini', free: true };
        }, timeoutMs);
      } catch (e) { lastErr = e; if (!(e instanceof LlmUnavailable) || !exhausted.has(m)) throw e; }
    }
    throw lastErr;
  };
  t.label = () => `gemini:${models ? models.join('|') : 'auto'}`;
  return t;
}

/** Groq (OpenAI-compatible) transport. */
export function groqTransport(cfg, fetchImpl = fetch) {
  const key = String(cfg.groqApiKey).trim();
  const t = async ({ system, user, maxTokens }) => timed(cfg, async (signal) => {
    const res = await fetchImpl('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: cfg.groqModel, temperature: 0, max_tokens: Math.max(1024, maxTokens * 2),
        response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
    });
    if (!res.ok) throw new LlmUnavailable(`Groq HTTP ${res.status}${await errDetail(res)}`);
    const j = await res.json();
    return { text: j.choices?.[0]?.message?.content || '', inputTokens: j.usage?.prompt_tokens || 0, outputTokens: j.usage?.completion_tokens || 0,
      model: j.model || cfg.groqModel, provider: 'groq', free: true };
  });
  t.label = () => `groq:${cfg.groqModel}`;
  return t;
}

/** Pick the cheapest general text Grok model listed for this xAI key. */
export function pickXaiModel(models) {
  const ok = models.filter((m) => /^grok-/.test(m.id || '') && !/imagine|image|vision|voice|stt|tts|code|build|multi-agent|audio/.test(m.id));
  const price = (m) => (typeof m.prompt_text_token_price === 'number' ? m.prompt_text_token_price : Infinity);
  const pref = (id) => (/non-reasoning/.test(id) ? 0 : /fast|mini/.test(id) ? 1 : 2);
  ok.sort((a, b) => price(a) - price(b) || pref(a.id) - pref(b.id) || a.id.length - b.id.length);
  return ok[0]?.id || null;
}

/** xAI Grok (OpenAI-compatible, paid per token; spend counts toward the LLM budget caps). */
export function xaiTransport(cfg, fetchImpl = fetch) {
  const key = String(cfg.xaiApiKey).trim();
  let model = cfg.xaiModel || null;
  const resolveModel = async () => {
    if (model) return model;
    const res = await timed(cfg, (signal) => fetchImpl('https://api.x.ai/v1/models', { headers: { authorization: `Bearer ${key}` }, signal }));
    if (!res.ok) throw new LlmUnavailable(`xAI models HTTP ${res.status}${await errDetail(res)}`);
    model = pickXaiModel((await res.json()).data || []);
    if (!model) throw new LlmUnavailable('xAI: no usable Grok text model for this key');
    return model;
  };
  const t = async ({ system, user, maxTokens, timeoutMs }) => {
    const m = await resolveModel();
    return timed(cfg, async (signal) => {
      const res = await fetchImpl('https://api.x.ai/v1/chat/completions', {
        method: 'POST', signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: m, temperature: 0, max_tokens: Math.max(1024, maxTokens * 2),
          response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
      });
      if (!res.ok) throw new LlmUnavailable(`xAI HTTP ${res.status}${await errDetail(res)}`);
      const j = await res.json();
      return { text: j.choices?.[0]?.message?.content || '', inputTokens: j.usage?.prompt_tokens || 0, outputTokens: j.usage?.completion_tokens || 0,
        model: j.model || m, provider: 'xai', free: false };
    }, timeoutMs);
  };
  t.label = () => `xai:${model || 'auto'}`;
  return t;
}

/** Try each configured provider in order; move to the next when one is unavailable (bad key, quota, outage). */
export function chainTransport(list) {
  const errors = [];
  const t = async (req) => {
    let last;
    for (const tr of list) {
      try { return await tr(req); } catch (e) {
        if (!(e instanceof LlmUnavailable)) throw e;
        last = e; errors.push(`${tr.label?.() || 'provider'}: ${e.message}`);
      }
    }
    throw new LlmUnavailable(list.length > 1 ? `All providers failed — ${errors.slice(-list.length).join(' / ')}`.slice(0, 290) : last.message);
  };
  t.label = () => list.map((x) => x.label?.() || '?').join(' > ');
  return t;
}

/** Providers in priority order, from whichever keys are configured. */
export function configuredTransport(cfg) {
  const list = [];
  if (cfg.geminiApiKey) list.push(geminiTransport(cfg));
  if (cfg.groqApiKey) list.push(groqTransport(cfg));
  if (cfg.xaiApiKey) list.push(xaiTransport(cfg));
  if (cfg.llmApiKey) { const a = anthropicTransport(cfg); a.label = () => `anthropic:${cfg.llmModel}`; list.push(a); }
  return list.length ? chainTransport(list) : null;
}

/**
 * Create an LLM client. `transport` may be injected (tests use a mock).
 * Returns null-safe client: if no key configured, `available` is false and the pipeline uses heuristics.
 */
export function createLlm(db, cfg, transport) {
  const tr = transport || configuredTransport({ ...cfg,
    geminiUsage: (m) => db.get("SELECT COUNT(*) n FROM model_call WHERE provider = 'gemini' AND model = ? AND (ok = 1 OR error LIKE 'invalid_output%') AND at >= ?", m, pacificDayStart().toISOString()).n,
    geminiCapOf: (m) => Number(db.get('SELECT v FROM meta WHERE k = ?', `gemini_cap:${m}`)?.v) || null,
    geminiExhausted: (m, used) => { if (used && used >= 50) db.run('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)', `gemini_cap:${m}`, String(used)); },
  });
  const record = (purpose, model, inTok, outTok, ok, error, ref, r = null) => {
    const rates = r?.provider === 'xai' ? [cfg.xaiInputUsdPerMTok ?? 0.2, cfg.xaiOutputUsdPerMTok ?? 0.5] : [cfg.llmInputUsdPerMTok, cfg.llmOutputUsdPerMTok];
    const cost = r?.free ? 0 : (inTok * rates[0] + outTok * rates[1]) / 1e6;
    db.run('INSERT INTO model_call(at, provider, model, purpose, input_tokens, output_tokens, cost_usd, ok, error, ref) VALUES (?,?,?,?,?,?,?,?,?,?)',
      new Date().toISOString(), r?.provider || cfg.llmProvider, model, purpose, inTok, outTok, cost, ok ? 1 : 0, error ? String(error).slice(0, 300) : null, ref ?? null);
  };
  let circuitOpenUntil = 0, consecutiveFailures = 0;
  return {
    get available() { return !!tr && Date.now() >= circuitOpenUntil && !budgetStatus(db, cfg).exceeded; },
    get model() { return tr?.label ? tr.label() : cfg.llmModel; },
    status() {
      return { configured: !!tr, circuitOpen: Date.now() < circuitOpenUntil, budget: budgetStatus(db, cfg), model: tr?.label ? tr.label() : cfg.llmModel };
    },
    /** @returns {Promise<any>} validated object */
    async structured({ purpose, system, user, schema, maxTokens = 900, ref, timeoutMs }) {
      if (!tr) throw new LlmUnavailable('No LLM configured');
      if (Date.now() < circuitOpenUntil) throw new LlmUnavailable('LLM circuit open');
      if (budgetStatus(db, cfg).exceeded) throw new LlmUnavailable('LLM cost ceiling reached');
      let prompt = user;
      for (let attempt = 1; attempt <= 2; attempt++) {
        let r;
        try {
          r = await tr({ system, user: prompt, maxTokens, timeoutMs, priority: purpose === 'daily_briefing' });
        } catch (e) {
          record(purpose, cfg.llmModel, 0, 0, false, e.message, ref);
          if (++consecutiveFailures >= 3) { circuitOpenUntil = Date.now() + 5 * 60_000; consecutiveFailures = 0; logger.warn('LLM circuit opened for 5 minutes'); }
          throw e instanceof LlmUnavailable ? e : new LlmUnavailable('LLM call failed');
        }
        consecutiveFailures = 0;
        try {
          const obj = clampToSchema(extractJson(r.text), schema);
          const errs = validate(schema, obj);
          if (errs.length) throw new LlmInvalidOutput(errs.slice(0, 5).join('; '));
          record(purpose, r.model || cfg.llmModel, r.inputTokens, r.outputTokens, true, null, ref, r);
          return { value: obj, model: r.model || cfg.llmModel };
        } catch (e) {
          record(purpose, r.model || cfg.llmModel, r.inputTokens, r.outputTokens, false, `invalid_output: ${e.message}`, ref, r);
          logger.warn('LLM output rejected', { purpose, attempt, error: e.message.slice(0, 200) });
          if (attempt === 2) throw e;
          prompt = `${user}\n\nYour previous reply was rejected by the validator (${e.message.slice(0, 300)}). Reply again with ONLY one JSON object that satisfies the schema.`;
        }
      }
      throw new LlmInvalidOutput('unreachable');
    },
  };
}

export const ENRICH_SYSTEM = `You are a neutral wire-desk editor for an India politics news flash service.
You receive ONE news item (headline, optional teaser, language, publisher, and when available the article text from the publisher's page). Produce structured metadata.
Rules:
- Use ONLY information present in the input. Never invent names, numbers, quotes, dates, outcomes or confirmations.
- Translate non-English headlines faithfully into English.
- headline_en: short, factual, neutral English headline (no clickbait, no opinion).
- summary_en: 1-2 sentences in your own words, attributing claims ("X said", "according to <publisher>"). Do not copy the teaser verbatim. Distinguish allegations and statements from established facts.
- event_at: ISO-8601 only if the input explicitly states when the event happened; otherwise null.
- why_it_matters: one neutral sentence; if not inferable from input, write "Unknown from available reporting."
- politics_relevance: 0..1 for INDIAN politics only (Indian government, parties, leaders, elections, legislatures, courts, protests, India's foreign policy). Politics of other countries without a direct Indian angle is < 0.1. Sports, entertainment, lifestyle, crime, accidents, disasters, weather, business/markets, civic and human-interest stories are < 0.2 unless a political actor (government, minister, party, legislature, election body, court ruling on governance) is central to the story. Score >= 0.7 only when politics or governance is the main subject.
- sensitivity flags: mark true when the item concerns election results, unrest/violence, national security, communal matters, legal proceedings, or allegations against identifiable people (defamation_risk).
- wire_agency: PTI/ANI/IANS/UNI/Reuters/AP/AFP if the input indicates wire copy, else null.
- sentiment: the tone of the reported EVENT as described in the article text when given (else the headline/teaser): positive = e.g. approvals, launches, agreements, wins, relief; negative = e.g. violence, arrests, scandals, conflict, setbacks, criticism; neutral = routine, procedural or mixed. Judge the substance of the article, not a single word in the headline. It is never a judgement of any person, party or ideology.
- govt_stance: how this coverage reflects on the Union Government (the NDA government at the Centre, its ministers and its policies): favourable (credits, praises or reports success/benefit of the Centre's actions), unfavourable (reports criticism, failure, allegation or setback for the Centre), neutral (factual/balanced mention of the Centre), not_applicable (the Centre is not involved, e.g. purely state-level or opposition-internal news). Judge the article's framing, not your own view.
- tones: how the coverage reflects on EACH of the up-to-8 most prominent parties, people and Union ministries in the story (judge the article text when given, else the headline/teaser). One entry per subject: name (parties: short name such as BJP, INC, AAP, TMC, DMK; people: full name exactly as in entities.people; ministries: a name from the ministries list), kind (party|person|ministry), tone, confidence (0..1), reason (max 15 words, what in the story makes it so).
  positive = the subject is credited, praised, wins, gains support or approval, delivers or announces something reported as beneficial, or is vindicated (e.g. a court ruling in its favour).
  negative = the subject is criticised, accused, blamed, investigated, charged, defeated, loses support, faces protest, scandal, failure or a setback, or a court/authority rules against it.
  neutral = factual or procedural mention, a balanced or mixed report, or the subject merely criticising or attacking someone else (an attack reflects on its target, not on the attacker, unless the story itself criticises the attack).
  Each subject is judged on its own: in "X slams Y over Z", Y is negative and X is usually neutral. Quoted allegations count as negative for the accused only when the story reports them prominently. If unsure, use neutral with low confidence. This is about how the coverage reflects on the subject, never your own view.
- ministries: up to 4 Union ministries/offices the story directly concerns, ONLY from this list: ${MINISTRIES.join('; ')}. [] if none.
- key_points: up to 3 crisp English bullets (max ~30 words each), written as a briefing for a minister's office (OSD/PMO level). Do NOT restate the headline. Draw on the article text:
  1. The substance: the specific decision, figure, quote, demand or development the article reports beyond the headline (who, what, how much).
  2. The significance: the political/governance stakes as the article presents them — who is affected, the positions of key actors (government, opposition, courts, states), any stated reasons or criticism.
  3. What to watch: next steps, deadlines, hearings, votes or reactions the article states or clearly indicates.
  Attribute claims ("X said", "the report says"). Stay neutral: no advice, no partisan judgement, nothing the article does not support. With no article text, give at most 2 bullets from the teaser, or [] if it adds nothing beyond the headline.
- No persuasion, no advocacy, no targeting.
Reply with ONLY a JSON object with exactly these keys:
politics_relevance (number), headline_en, summary_en, entities {people[], parties[], organizations[], locations[]}, states[] (Indian states/UTs),
topics[] (1-4 of: elections, parliament_government, parties_leaders, state_politics, courts_institutions, protests, international, policy_economy, security, other_politics),
urgency (breaking|developing|routine), event_at (string|null), why_it_matters, claim_type (statement|allegation|reported_fact|official_action|result|mixed),
sensitivity {election_result, unrest, national_security, communal, legal, defamation_risk} (booleans), wire_agency (string|null), sentiment (positive|neutral|negative), govt_stance (favourable|unfavourable|neutral|not_applicable), tones ({name, kind, tone, confidence, reason}[]), ministries (string[]), key_points (string[]).`;

export const SYNTH_SYSTEM = `You are a neutral wire-desk editor. You receive several news reports (headlines, short English summaries and briefing points, with publisher names) that an automated system grouped as the same event.
Write a combined flash using ONLY what the reports say. Attribute claims. Never add facts, names, numbers or confirmations.
If the reports materially contradict each other on a factual point (numbers, outcomes, who did what), set conflicting_claims=true and describe the conflict neutrally in conflict_note; otherwise conflicting_claims=false and conflict_note=null.
key_points: up to 3 crisp bullets (max ~30 words each), written as a briefing for a minister's office (OSD/PMO level), not a restatement of the headline: (1) the substance — specifics across the reports; (2) the significance — stakes and positions of key actors as reported; (3) what to watch — stated next steps. Draw on each report's points; attribute to publishers where useful (e.g. "NDTV and The Hindu report..."). Only what the reports support; neutral; no advice; fewer bullets rather than padding.
Reply with ONLY a JSON object: {"headline_en": string, "summary_en": string (1-2 sentences), "why_it_matters": string, "conflicting_claims": boolean, "conflict_note": string|null, "key_points": string[]}`;
