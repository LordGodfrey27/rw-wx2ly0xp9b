// Tiny strict JSON-schema-like validator (subset): type, enum, required, properties,
// additionalProperties:false, items, minLength/maxLength, minimum/maximum, nullable, pattern, minItems/maxItems.

/** @returns {string[]} list of errors (empty = valid) */
export function validate(schema, value, path = '$') {
  const errs = [];
  const t = schema.type;
  if (value === null) {
    if (schema.nullable) return errs;
    errs.push(`${path}: null not allowed`);
    return errs;
  }
  if (value === undefined) { errs.push(`${path}: missing`); return errs; }
  if (t) {
    const ok =
      t === 'string' ? typeof value === 'string'
      : t === 'number' ? typeof value === 'number' && Number.isFinite(value)
      : t === 'integer' ? Number.isInteger(value)
      : t === 'boolean' ? typeof value === 'boolean'
      : t === 'array' ? Array.isArray(value)
      : t === 'object' ? typeof value === 'object' && !Array.isArray(value)
      : false;
    if (!ok) { errs.push(`${path}: expected ${t}`); return errs; }
  }
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${path}: not in enum [${schema.enum.join(', ')}]`);
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errs.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errs.push(`${path}: longer than ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errs.push(`${path}: does not match pattern`);
    if (schema.format === 'date-time' && Number.isNaN(Date.parse(value))) errs.push(`${path}: invalid date-time`);
    if (schema.format === 'uri' && !/^https?:\/\//.test(value)) errs.push(`${path}: invalid uri`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${path}: < ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errs.push(`${path}: > ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errs.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errs.push(`${path}: more than ${schema.maxItems} items`);
    if (schema.items) value.forEach((v, i) => errs.push(...validate(schema.items, v, `${path}[${i}]`)));
  }
  if (t === 'object') {
    const props = schema.properties || {};
    for (const r of schema.required || []) if (!(r in value)) errs.push(`${path}.${r}: required`);
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) errs.push(...validate(props[k], v, `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}.${k}: unexpected property`);
    }
  }
  return errs;
}

export const TOPICS = ['elections', 'parliament_government', 'parties_leaders', 'state_politics', 'courts_institutions',
  'protests', 'international', 'policy_economy', 'security', 'other_politics'];
export const URGENCY = ['breaking', 'developing', 'routine'];
export const VERIFICATION = ['unverified_single_source', 'corroborated', 'officially_confirmed', 'disputed'];
export const FLASH_STATUS = ['published', 'held_for_review', 'retracted', 'out_of_scope', 'merged'];
export const SENTIMENT = ['positive', 'neutral', 'negative'];

const str = (max, extra = {}) => ({ type: 'string', maxLength: max, ...extra });
const strArr = (maxItems = 15) => ({ type: 'array', maxItems, items: str(120) });
/** 0-5 short attributed bullets, drawn only from the input reports. */
const KEY_POINTS = { type: 'array', maxItems: 5, items: str(240, { minLength: 3 }) };

/** Coverage stance towards the Union Government (the ruling NDA/BJP-led government at the Centre). */
export const GOVT_STANCE = ['favourable', 'unfavourable', 'neutral', 'not_applicable'];
/** Union ministries/offices used for the Ministry filter (short canonical names). */
export const MINISTRIES = ['PMO', 'Home Affairs', 'Finance', 'Defence', 'External Affairs', 'Law & Justice', 'Health & Family Welfare',
  'Education', 'Agriculture & Farmers Welfare', 'Railways', 'Road Transport & Highways', 'Commerce & Industry', 'Electronics & IT',
  'Information & Broadcasting', 'Rural Development', 'Housing & Urban Affairs', 'Labour & Employment', 'Environment & Climate Change',
  'Petroleum & Natural Gas', 'Power', 'Civil Aviation', 'Parliamentary Affairs', 'Women & Child Development', 'Social Justice & Empowerment',
  'Tribal Affairs', 'Minority Affairs', 'Jal Shakti', 'Cooperation', 'Communications', 'Coal', 'Mines', 'Food & Consumer Affairs',
  'Ports & Shipping', 'Youth Affairs & Sports', 'Culture', 'Tourism', 'Science & Technology', 'MSME', 'Corporate Affairs',
  'Personnel (DoPT)', 'North Eastern Region', 'Panchayati Raj', 'Fisheries & Animal Husbandry', 'Textiles', 'Steel', 'Heavy Industries',
  'New & Renewable Energy', 'Chemicals & Fertilizers', 'Skill Development', 'AYUSH', 'Earth Sciences', 'Food Processing Industries',
  'Statistics & Programme Implementation', 'Space (Dept.)', 'Atomic Energy (Dept.)'];

/** Tone of the coverage towards each named party, person or Union ministry (not the tone of the event). */
const TONES = { type: 'array', maxItems: 10, items: { type: 'object', required: ['name', 'tone'],
  properties: { name: str(80, { minLength: 2 }), kind: str(20), tone: str(20), reason: str(160) } } }; // tone/confidence are normalised in flash.js (mergeTones)
/** Merged per-subject tone on a flash: { "<name>": { tone, kind?, reason? } }. */
const FLASH_TONES = { type: 'object' };

/** Schema for the per-article LLM enrichment response. */
export const ENRICH_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['politics_relevance', 'headline_en', 'summary_en', 'entities', 'topics', 'urgency', 'event_at',
    'why_it_matters', 'claim_type', 'sensitivity', 'wire_agency', 'states', 'sentiment'],
  properties: {
    key_points: KEY_POINTS,
    tones: TONES,
    sentiment: { type: 'string', enum: ['positive', 'neutral', 'negative'] },
    govt_stance: { type: 'string', enum: GOVT_STANCE },
    ministries: { type: 'array', maxItems: 4, items: { type: 'string', enum: MINISTRIES } },
    politics_relevance: { type: 'number', minimum: 0, maximum: 1 },
    headline_en: str(160, { minLength: 5 }),
    summary_en: str(420, { minLength: 10 }),
    entities: {
      type: 'object', additionalProperties: false, required: ['people', 'parties', 'organizations', 'locations'],
      properties: { people: strArr(), parties: strArr(), organizations: strArr(), locations: strArr() },
    },
    states: strArr(10),
    topics: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', enum: TOPICS } },
    urgency: { type: 'string', enum: URGENCY },
    event_at: { type: 'string', format: 'date-time', nullable: true },
    why_it_matters: str(240, { minLength: 5 }),
    claim_type: { type: 'string', enum: ['statement', 'allegation', 'reported_fact', 'official_action', 'result', 'mixed'] },
    sensitivity: {
      type: 'object', additionalProperties: false,
      required: ['election_result', 'unrest', 'national_security', 'communal', 'legal', 'defamation_risk'],
      properties: Object.fromEntries(['election_result', 'unrest', 'national_security', 'communal', 'legal', 'defamation_risk']
        .map((k) => [k, { type: 'boolean' }])),
    },
    wire_agency: { type: 'string', enum: ['PTI', 'ANI', 'IANS', 'UNI', 'Reuters', 'AP', 'AFP'], nullable: true },
  },
};

/** Schema for cluster-level synthesis (multiple sources about one event). */
export const SYNTH_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['headline_en', 'summary_en', 'why_it_matters', 'conflicting_claims', 'conflict_note'],
  properties: {
    key_points: KEY_POINTS,
    headline_en: str(160, { minLength: 5 }),
    summary_en: str(420, { minLength: 10 }),
    why_it_matters: str(240, { minLength: 5 }),
    conflicting_claims: { type: 'boolean' },
    conflict_note: { type: 'string', maxLength: 300, nullable: true },
  },
};

const sourceRef = {
  type: 'object', additionalProperties: false, required: ['id', 'name', 'tier', 'url'],
  properties: { id: str(80), name: str(200), tier: str(20), url: str(2000, { format: 'uri' }), author: str(120) },
};

/** Public output schema for a flash (the deliverable format). Publishing requires this to pass. */
export const FLASH_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['event_key', 'status', 'politics_relevance', 'headline_en', 'summary_en', 'original_headline', 'original_language',
    'published_at', 'event_at', 'updated_at', 'source', 'verification_status', 'related_sources', 'entities', 'states', 'topics',
    'urgency', 'sentiment', 'why_it_matters', 'caveat', 'revision', 'is_demo', 'ai_generated'],
  properties: {
    event_key: str(120, { minLength: 3 }),
    status: { type: 'string', enum: FLASH_STATUS },
    politics_relevance: { type: 'number', minimum: 0, maximum: 1 },
    headline_en: str(200, { minLength: 3 }),
    summary_en: str(500, { minLength: 3 }),
    original_headline: str(400, { minLength: 1 }),
    original_language: { type: 'string', enum: ['en', 'hi', 'ta', 'bn', 'kn', 'ml', 'gu', 'te', 'mr', 'or', 'pa', 'ur', 'as'] },
    published_at: { type: 'string', format: 'date-time', nullable: true },
    event_at: { type: 'string', format: 'date-time', nullable: true },
    updated_at: { type: 'string', format: 'date-time' },
    source: sourceRef,
    verification_status: { type: 'string', enum: VERIFICATION },
    related_sources: { type: 'array', maxItems: 50, items: { ...sourceRef, required: [...sourceRef.required, 'headline', 'published_at', 'independent_group'],
      properties: { ...sourceRef.properties, headline: str(400), published_at: { type: 'string', nullable: true }, independent_group: str(120) } } },
    entities: { type: 'object', additionalProperties: false, required: ['people', 'parties', 'organizations', 'locations'],
      properties: { people: strArr(), parties: strArr(), organizations: strArr(), locations: strArr() } },
    states: strArr(10),
    topics: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', enum: TOPICS } },
    urgency: { type: 'string', enum: URGENCY },
    sentiment: { type: 'string', enum: SENTIMENT },
    why_it_matters: str(300),
    key_points: KEY_POINTS,
    govt_stance: { type: 'string', enum: GOVT_STANCE },
    tones: FLASH_TONES,
    ministries: { type: 'array', maxItems: 6, items: str(60) },
    source_languages: { type: 'array', maxItems: 12, items: str(10) },
    scope: { type: 'string', enum: ['india', 'international'] },
    caveat: { type: 'string', maxLength: 400, nullable: true },
    revision: { type: 'integer', minimum: 1 },
    is_demo: { type: 'boolean' },
    ai_generated: { type: 'boolean' },
  },
};
