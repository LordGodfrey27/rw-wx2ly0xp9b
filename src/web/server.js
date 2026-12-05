// Web/API service: public pages + API, SSE live updates, health endpoints, admin dashboard + API.
// No secrets are ever sent to the browser; all LLM calls happen in the worker.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config as defaultConfig } from '../lib/env.js';
import { logger } from '../lib/logger.js';
import { openDb, audit } from '../db/index.js';
import { getSystemStatus } from './status.js';
import { parseFlashQuery, listFlashes, facets, flashDetail, changesSince } from './queries.js';
import { hashPassword, verifyPassword, signSession, readSession, newSession, parseCookies, hasRole } from './auth.js';
import { buildFlash } from '../pipeline/flash.js';
import { isOfficialUrl } from '../pipeline/verify.js';
import { enqueue, retryDeadJob } from '../worker/queue.js';
import { budgetStatus } from '../pipeline/llm.js';
import { isSafeHttpUrl } from '../lib/text.js';
import { nextSeq, raiseAlert } from '../db/index.js';
import { notifyAlert } from '../pipeline/alerts.js';
import { isFeedEnabled } from '../pipeline/catalog.js';
import crypto from 'node:crypto';
import { exportSocial, loadSocialAccounts } from '../pipeline/social-meltwater.js';

const PUBLIC_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), 'public');
const SCHEMA_VERSION = '1.0';
const DUMMY_HASH = hashPassword('timing-equalizer-not-a-real-password');
const MIME = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.html': 'text/html; charset=utf-8' };

const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self' https://platform.twitter.com; style-src 'self' https://fonts.googleapis.com; img-src 'self' data: https://pbs.twimg.com https://abs.twimg.com; connect-src 'self'; font-src 'self' https://fonts.gstatic.com; frame-src https://platform.twitter.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'cross-origin-opener-policy': 'same-origin',
};

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

function rateLimiter(perMinute) {
  const buckets = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.t > 120_000) buckets.delete(k); }, 60_000).unref();
  return (key) => {
    const now = Date.now();
    const b = buckets.get(key) || { tokens: perMinute, t: now };
    b.tokens = Math.min(perMinute, b.tokens + ((now - b.t) / 60_000) * perMinute);
    b.t = now;
    if (b.tokens < 1) { buckets.set(key, b); return false; }
    b.tokens -= 1; buckets.set(key, b); return true;
  };
}

function page(title, bodyClass, scripts, inner = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Carlito:wght@400;700&display=swap"><link rel="stylesheet" href="/static/${bodyClass === 'admin' ? 'admin' : 'styles'}.css"><link rel="icon" href="/static/favicon.svg" type="image/svg+xml"></head>
<body class="${bodyClass}">${inner}<noscript><p class="noscript">This site needs JavaScript for live updates. The JSON API is at <a href="/api/flashes">/api/flashes</a>.</p></noscript>
${scripts.map((s) => `<script src="/static/${s}" defer></script>`).join('')}</body></html>`;
}

export function createServer({ db, cfg = defaultConfig } = {}) {
  const apiLimit = rateLimiter(cfg.apiRateLimitPerMinute);
  const loginLimit = rateLimiter(cfg.loginRateLimitPerMinute);
  const sseClients = new Set();
  let lastSeq = Number(db.get("SELECT v FROM meta WHERE k='flash_seq'").v);
  if (!cfg.sessionSecret || cfg.sessionSecret.length < 32) {
    if (cfg.nodeEnv === 'production') throw new Error('SESSION_SECRET (>=32 chars) is required in production');
    logger.warn('SESSION_SECRET missing/short: admin login disabled until configured');
  }
  const secure = cfg.publicBaseUrl.startsWith('https://');
  const httpCounts = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
  let lastErrorNotify = 0;

  // SSE fan-out: poll the DB sequence (cheap) and push changes to all clients.
  const sseTimer = setInterval(() => {
    try {
      const cur = Number(db.get("SELECT v FROM meta WHERE k='flash_seq'").v);
      if (cur > lastSeq) {
        const changes = changesSince(db, lastSeq, 200);
        lastSeq = cur;
        for (const c of changes) for (const client of sseClients) sseSend(client, 'flash', c, c.seq);
      }
    } catch (e) { logger.error('sse poll failed', { error: e }); }
  }, 2000);
  const statusTimer = setInterval(() => {
    if (!sseClients.size) return;
    const s = publicStatus();
    for (const client of sseClients) sseSend(client, 'status', s);
  }, 30_000);
  const pingTimer = setInterval(() => { for (const c of sseClients) c.write(': ping\n\n'); }, 20_000);

  function sseSend(res, event, data, id) {
    res.write(`${id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function publicStatus() {
    const s = getSystemStatus(db, cfg);
    return { stale: s.stale, worker_ok: !!s.worker?.ok, ingest: s.ingest, feeds: s.feeds, content: s.content, checked_at: s.checked_at };
  }

  function send(res, status, body, headers = {}) {
    const isStr = typeof body === 'string';
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'content-type': isStr ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(secure ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {}),
      ...headers,
    });
    res.end(isStr ? body : JSON.stringify(body));
  }

  function clientIp(req) {
    if (cfg.trustProxy) { const xf = req.headers['x-forwarded-for']; if (xf) return String(xf).split(',')[0].trim(); }
    return req.socket.remoteAddress || 'unknown';
  }

  async function readJson(req, max = 32_768) {
    const ct = req.headers['content-type'] || '';
    if (!ct.startsWith('application/json')) throw new HttpError(415, 'Expected application/json');
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > max) throw new HttpError(413, 'Body too large'); chunks.push(c); }
    try { return JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { throw new HttpError(400, 'Invalid JSON'); }
  }

  function session(req) { return readSession(parseCookies(req.headers.cookie).ipf_session, cfg.sessionSecret); }

  function requireRole(req, role, { mutate = false } = {}) {
    const s = session(req);
    if (!s) throw new HttpError(401, 'Authentication required');
    if (!hasRole(s, role)) throw new HttpError(403, 'Insufficient role');
    if (mutate) {
      if (req.headers['x-csrf-token'] !== s.csrf) throw new HttpError(403, 'CSRF token invalid');
      const origin = req.headers.origin;
      if (origin && origin !== new URL(cfg.publicBaseUrl).origin) throw new HttpError(403, 'Cross-origin request rejected');
    }
    return s;
  }

  const str = (v, max, name, { required = false } = {}) => {
    if (v === undefined || v === null || v === '') { if (required) throw new HttpError(400, `${name} required`); return null; }
    if (typeof v !== 'string' || v.length > max) throw new HttpError(400, `${name} invalid`);
    return v.trim();
  };

  function getFlashRow(key) {
    const f = db.get('SELECT * FROM flash WHERE event_key = ?', key);
    if (!f) throw new HttpError(404, 'Flash not found');
    return f;
  }

  function setFlashStatus(f, status, actor, reason) {
    db.tx(() => {
      const payload = { ...JSON.parse(f.payload_json), status, revision: f.current_revision + 1, updated_at: new Date().toISOString() };
      const seq = nextSeq(db);
      db.run('UPDATE flash SET status=?, current_revision=?, payload_json=?, updated_at=?, seq=? WHERE id=?',
        status, payload.revision, JSON.stringify(payload), payload.updated_at, seq, f.id);
      db.run('INSERT INTO flash_revision(flash_id, revision, payload_json, reason, actor, created_at) VALUES (?,?,?,?,?,?)',
        f.id, payload.revision, JSON.stringify(payload), reason, actor, payload.updated_at);
    });
  }

  // ---------- route table ----------
  const routes = [];
  const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler });

  // Pages
  route('GET', '/', (req, res) => send(res, 200, page('Live Wire', 'public', ['app.js'], '<div id="app"></div>')));
  route('GET', '/flash/:key', (req, res) => send(res, 200, page('Live Wire — Story', 'public', ['app.js'], '<div id="app"></div>')));
  route('GET', '/sources', (req, res) => send(res, 200, page('Live Wire — Sources & System Health', 'public', ['app.js'], '<div id="app"></div>')));
  route('GET', '/admin/login', (req, res) => send(res, 200, page('Admin sign-in — Live Wire', 'admin', ['admin.js'], '<div id="admin"></div>')));
  route('GET', '/admin', (req, res) => {
    if (!session(req)) return send(res, 302, '', { location: '/admin/login' });
    send(res, 200, page('Admin — Live Wire', 'admin', ['admin.js'], '<div id="admin"></div>'));
  });

  // Health
  route('GET', '/api/health/live', (req, res) => send(res, 200, { status: 'ok', uptime_s: Math.round(process.uptime()) }));
  route('GET', '/api/health/ready', (req, res) => {
    const s = getSystemStatus(db, cfg);
    send(res, s.ready ? 200 : 503, {
      status: s.ready ? 'ready' : 'not_ready',
      checks: { database: s.database, worker_heartbeat: s.worker, feed_ingest: s.ingest },
      checked_at: s.checked_at,
    });
  });
  route('GET', '/api/health/worker', (req, res) => {
    const s = getSystemStatus(db, cfg);
    send(res, s.worker?.ok ? 200 : 503, s.worker);
  });

  // Public API
  route('GET', '/api/flashes', (req, res, { url }) => {
    const { q, errors } = parseFlashQuery(url.searchParams);
    if (errors.length) throw new HttpError(400, `Invalid parameters: ${errors.join(', ')}`);
    const r = listFlashes(db, q);
    send(res, 200, { schema_version: SCHEMA_VERSION, processed_at: new Date().toISOString(), stale: getSystemStatus(db, cfg).stale, ...r });
  });
  route('GET', '/api/flashes/:key', (req, res, { params }) => {
    const d = flashDetail(db, decodeURIComponent(params.key));
    if (!d) throw new HttpError(404, 'Flash not found');
    send(res, 200, { schema_version: SCHEMA_VERSION, processed_at: new Date().toISOString(), ...d });
  });
  route('GET', '/api/facets', (req, res, { url }) => {
    const { q, errors } = parseFlashQuery(url.searchParams);
    if (errors.length) throw new HttpError(400, `Invalid parameters: ${errors.join(', ')}`);
    send(res, 200, facets(db, q));
  });
  route('GET', '/api/status', (req, res) => send(res, 200, publicStatus()));
  route('GET', '/api/social', (req, res) => send(res, 200, exportSocial(db, loadSocialAccounts(cfg.root))));
  route('GET', '/api/sources', (req, res) => {
    const rows = db.all(`SELECT id, name, url, language, beat, tier, publisher, source_type, is_fallback, catalog_enabled, admin_enabled,
        disabled_reason, verification_state, last_success_at, last_polled_at, last_new_item_at, consecutive_failures FROM feed_source
        WHERE id NOT LIKE 'demo-%' ORDER BY is_fallback, rowid`);
    send(res, 200, { sources: rows.map((r) => ({
      id: r.id, name: r.name, url: r.url, language: r.language, beat: r.beat, tier: r.tier, ownership_group: r.publisher,
      source_type: r.source_type, enabled: (r.admin_enabled ?? r.catalog_enabled) === 1 && !r.disabled_reason, fallback: !!r.is_fallback,
      verification_state: r.verification_state, health: r.disabled_reason ? 'disabled' : !r.last_polled_at ? 'pending' : r.consecutive_failures ? 'failing' : 'ok',
      last_success_at: r.last_success_at, last_new_item_at: r.last_new_item_at,
    })) });
  });
  route('GET', '/api/stream', (req, res) => {
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 5000\n\n');
    const lastId = Number(req.headers['last-event-id']);
    if (Number.isFinite(lastId) && lastId > 0) for (const c of changesSince(db, lastId, 200)) sseSend(res, 'flash', c, c.seq);
    sseSend(res, 'status', publicStatus());
    if (sseClients.size > 5000) { res.end(); return; }
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
  });


  // Prometheus metrics. Auth: Authorization: Bearer $METRICS_TOKEN, or an admin session.
  route('GET', '/api/metrics', (req, res) => {
    const auth = String(req.headers.authorization || '');
    const tok = process.env.METRICS_TOKEN || cfg.metricsToken || '';
    const okToken = tok.length >= 24 && auth.startsWith('Bearer ') &&
      crypto.timingSafeEqual(Buffer.from(crypto.createHash('sha256').update(auth.slice(7)).digest()), Buffer.from(crypto.createHash('sha256').update(tok).digest()));
    if (!okToken) requireRole(req, 'admin');
    const L = [];
    const g = (name, help, rows) => { L.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`); for (const [labels, v] of rows) L.push(`${name}${labels} ${Number(v) || 0}`); };
    const esc = (v) => String(v).replace(/["\\\n]/g, '_');
    const feeds = db.all("SELECT * FROM feed_source WHERE id NOT LIKE 'demo-%'");
    g('ipf_feed_enabled', 'Feed enabled (1) or disabled (0)', feeds.map((f) => [`{feed="${esc(f.id)}"}`, isFeedEnabled(f) ? 1 : 0]));
    g('ipf_feed_consecutive_failures', 'Consecutive poll failures', feeds.map((f) => [`{feed="${esc(f.id)}"}`, f.consecutive_failures]));
    g('ipf_feed_last_success_timestamp_seconds', 'Last successful poll (unix seconds)', feeds.map((f) => [`{feed="${esc(f.id)}"}`, f.last_success_at ? Date.parse(f.last_success_at) / 1000 : 0]));
    g('ipf_jobs', 'Jobs by status', db.all('SELECT status, COUNT(*) c FROM job GROUP BY status').map((r) => [`{status="${r.status}"}`, r.c]));
    g('ipf_flashes', 'Flashes by status', db.all('SELECT status, COUNT(*) c FROM flash WHERE is_demo = 0 GROUP BY status').map((r) => [`{status="${r.status}"}`, r.c]));
    g('ipf_review_open', 'Open review tasks', [['', db.get("SELECT COUNT(*) c FROM review_task WHERE status='open'").c]]);
    const hb = db.get('SELECT MAX(beat_at) t FROM worker_heartbeat').t;
    g('ipf_worker_heartbeat_age_seconds', 'Seconds since last worker heartbeat (-1 = none)', [['', hb ? Math.round((Date.now() - Date.parse(hb)) / 1000) : -1]]);
    const st = getSystemStatus(db, cfg);
    g('ipf_ready', 'Readiness (1 = ready)', [['', st.ready ? 1 : 0]]);
    g('ipf_ingest_stale', 'Ingest stale (1 = stale)', [['', st.ingest?.ok ? 0 : 1]]);
    const b = budgetStatus(db, cfg);
    g('ipf_llm_spend_usd', 'LLM spend in USD', [['{window="day"}', b.day], ['{window="month"}', b.month]]);
    g('ipf_model_calls_24h', 'Model calls in last 24h', db.all('SELECT ok, COUNT(*) c FROM model_call WHERE at >= ? GROUP BY ok', new Date(Date.now() - 86400_000).toISOString()).map((r) => [`{ok="${r.ok}"}`, r.c]));
    L.push('# HELP ipf_http_responses_total HTTP responses since process start', '# TYPE ipf_http_responses_total counter');
    for (const [k, v] of Object.entries(httpCounts)) L.push(`ipf_http_responses_total{class="${k}"} ${v}`);
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/plain; version=0.0.4', 'cache-control': 'no-store' });
    res.end(L.join('\n') + '\n');
  });

  // Admin auth
  route('POST', '/admin/api/login', async (req, res) => {
    if (!loginLimit(clientIp(req))) throw new HttpError(429, 'Too many attempts; try again in a minute');
    if (!cfg.sessionSecret || cfg.sessionSecret.length < 32) throw new HttpError(503, 'Admin login is not configured');
    const body = await readJson(req);
    const username = str(body.username, 60, 'username', { required: true });
    const password = str(body.password, 200, 'password', { required: true });
    const user = db.get('SELECT * FROM admin_user WHERE username = ? AND disabled = 0', username);
    // Equalize timing for unknown usernames.
    const ok = user ? verifyPassword(password, user.password_hash) : (verifyPassword(password, DUMMY_HASH), false);
    if (!ok) { audit(db, username, 'login_failed', null, { ip: clientIp(req) }); throw new HttpError(401, 'Invalid credentials'); }
    const s = newSession(user);
    audit(db, user.username, 'login', null, { ip: clientIp(req) });
    send(res, 200, { ok: true, user: user.username, role: user.role }, {
      'set-cookie': `ipf_session=${encodeURIComponent(signSession(s, cfg.sessionSecret))}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${secure ? '; Secure' : ''}`,
    });
  });
  route('POST', '/admin/api/logout', (req, res) => send(res, 200, { ok: true }, { 'set-cookie': `ipf_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}` }));
  route('GET', '/admin/api/me', (req, res) => { const s = requireRole(req, 'reviewer'); send(res, 200, { user: s.u, role: s.role, csrf: s.csrf }); });

  // Admin read endpoints
  route('GET', '/admin/api/overview', (req, res) => {
    requireRole(req, 'reviewer');
    const status = getSystemStatus(db, cfg);
    const counts = Object.fromEntries(db.all('SELECT status, COUNT(*) c FROM job GROUP BY status').map((r) => [r.status, r.c]));
    send(res, 200, {
      status, jobs: counts,
      flashes: Object.fromEntries(db.all('SELECT status, COUNT(*) c FROM flash GROUP BY status').map((r) => [r.status, r.c])),
      open_reviews: db.get("SELECT COUNT(*) c FROM review_task WHERE status='open'").c,
      alerts: db.all('SELECT * FROM admin_alert WHERE acknowledged = 0 ORDER BY id DESC LIMIT 50'),
      llm: { model: cfg.llmModel, configured: !!cfg.llmApiKey, budget: budgetStatus(db, cfg) },
      workers: db.all('SELECT * FROM worker_heartbeat ORDER BY beat_at DESC'),
      articles_24h: db.get('SELECT COUNT(*) c FROM raw_article WHERE is_demo = 0 AND fetched_at >= ?', new Date(Date.now() - 86400_000).toISOString()).c,
    });
  });
  route('GET', '/admin/api/feeds', (req, res) => {
    requireRole(req, 'reviewer');
    const feeds = db.all('SELECT * FROM feed_source ORDER BY id');
    const polls = db.all(`SELECT feed_id, status, http_status, items_seen, items_new, started_at, error, duration_ms FROM feed_poll
        WHERE id IN (SELECT MAX(id) FROM feed_poll GROUP BY feed_id)`);
    const byId = Object.fromEntries(polls.map((p) => [p.feed_id, p]));
    send(res, 200, { feeds: feeds.map((f) => ({ ...f, etag: undefined, last_poll: byId[f.id] || null })) });
  });
  route('GET', '/admin/api/jobs', (req, res, { url }) => {
    requireRole(req, 'reviewer');
    const st = url.searchParams.get('status') || 'dead';
    if (!['queued', 'running', 'done', 'dead'].includes(st)) throw new HttpError(400, 'status invalid');
    send(res, 200, {
      jobs: db.all('SELECT id, type, payload_json, status, attempts, max_attempts, run_at, last_error, updated_at FROM job WHERE status = ? ORDER BY id DESC LIMIT 200', st),
      failures: db.all('SELECT * FROM job_failure ORDER BY id DESC LIMIT 100'),
    });
  });
  route('GET', '/admin/api/reviews', (req, res, { url }) => {
    requireRole(req, 'reviewer');
    const st = url.searchParams.get('status') || 'open';
    if (!['open', 'approved', 'rejected'].includes(st)) throw new HttpError(400, 'status invalid');
    const rows = db.all(`SELECT r.*, f.event_key, f.status AS flash_status, f.payload_json FROM review_task r JOIN flash f ON f.id = r.flash_id
        WHERE r.status = ? ORDER BY r.id DESC LIMIT 200`, st);
    send(res, 200, { reviews: rows.map(({ payload_json, ...r }) => ({ ...r, flash: JSON.parse(payload_json) })) });
  });
  route('GET', '/admin/api/flashes/:key', (req, res, { params }) => {
    requireRole(req, 'reviewer');
    const key = decodeURIComponent(params.key);
    const d = flashDetail(db, key, { includeHeld: true });
    if (!d) throw new HttpError(404, 'Flash not found');
    const f = getFlashRow(key);
    send(res, 200, { ...d, evidence: db.all('SELECT * FROM claim_evidence WHERE event_id = ?', f.event_id),
      override: JSON.parse(db.get('SELECT override_json FROM news_event WHERE id = ?', f.event_id).override_json || '{}') });
  });
  route('GET', '/admin/api/model-calls', (req, res) => {
    requireRole(req, 'reviewer');
    send(res, 200, {
      budget: budgetStatus(db, cfg),
      by_day: db.all(`SELECT substr(at,1,10) day, purpose, COUNT(*) calls, SUM(ok) ok, SUM(input_tokens) input_tokens, SUM(output_tokens) output_tokens,
          ROUND(SUM(cost_usd),4) cost_usd FROM model_call WHERE at >= ? GROUP BY day, purpose ORDER BY day DESC`, new Date(Date.now() - 30 * 86400_000).toISOString()),
      recent: db.all('SELECT at, model, purpose, input_tokens, output_tokens, cost_usd, ok, error, ref FROM model_call ORDER BY id DESC LIMIT 100'),
    });
  });
  route('GET', '/admin/api/logs', (req, res, { url }) => {
    requireRole(req, 'admin');
    const lvl = url.searchParams.get('level');
    const rows = lvl && ['info', 'warn', 'error'].includes(lvl)
      ? db.all('SELECT * FROM app_log WHERE level = ? ORDER BY id DESC LIMIT 300', lvl)
      : db.all('SELECT * FROM app_log ORDER BY id DESC LIMIT 300');
    send(res, 200, { logs: rows });
  });
  route('GET', '/admin/api/audit', (req, res) => { requireRole(req, 'reviewer'); send(res, 200, { audit: db.all('SELECT * FROM admin_audit_log ORDER BY id DESC LIMIT 300') }); });
  route('GET', '/admin/api/held', (req, res) => {
    requireRole(req, 'reviewer');
    send(res, 200, { flashes: db.all("SELECT payload_json FROM flash WHERE status = 'held_for_review' ORDER BY sort_at DESC LIMIT 200").map((r) => JSON.parse(r.payload_json)) });
  });

  // Admin mutations (CSRF-protected, audited)
  route('POST', '/admin/api/feeds/:id', async (req, res, { params }) => {
    const s = requireRole(req, 'admin', { mutate: true });
    const body = await readJson(req);
    const f = db.get('SELECT * FROM feed_source WHERE id = ?', params.id);
    if (!f) throw new HttpError(404, 'Feed not found');
    const now = new Date().toISOString();
    switch (body.action) {
      case 'enable': db.run('UPDATE feed_source SET admin_enabled=1, disabled_reason=NULL, consecutive_failures=0, next_poll_at=?, updated_at=? WHERE id=?', now, now, f.id); break;
      case 'disable': db.run('UPDATE feed_source SET admin_enabled=0, updated_at=? WHERE id=?', now, f.id); break;
      case 'follow_catalog': db.run('UPDATE feed_source SET admin_enabled=NULL, disabled_reason=NULL, consecutive_failures=0, updated_at=? WHERE id=?', now, f.id); break;
      case 'poll_now': db.run('UPDATE feed_source SET next_poll_at=?, updated_at=? WHERE id=?', now, now, f.id); break;
      case 'set_interval': {
        const n = Number(body.poll_interval_minutes);
        if (!Number.isInteger(n) || n < 5 || n > 1440) throw new HttpError(400, 'poll_interval_minutes must be an integer 5..1440');
        db.run('UPDATE feed_source SET poll_interval_minutes=?, updated_at=? WHERE id=?', n, now, f.id); break;
      }
      default: throw new HttpError(400, 'Unknown action');
    }
    audit(db, s.u, `feed_${body.action}`, f.id, body.action === 'set_interval' ? { poll_interval_minutes: body.poll_interval_minutes } : null);
    send(res, 200, { ok: true });
  });
  route('POST', '/admin/api/jobs/:id/retry', (req, res, { params }) => {
    const s = requireRole(req, 'admin', { mutate: true });
    const n = retryDeadJob(db, Number(params.id));
    if (!n) throw new HttpError(404, 'No dead job with that id');
    audit(db, s.u, 'job_retry', `job:${params.id}`);
    send(res, 200, { ok: true });
  });
  route('POST', '/admin/api/alerts/:id/ack', (req, res, { params }) => {
    const s = requireRole(req, 'reviewer', { mutate: true });
    db.run('UPDATE admin_alert SET acknowledged = 1 WHERE id = ?', Number(params.id));
    audit(db, s.u, 'alert_ack', `alert:${params.id}`);
    send(res, 200, { ok: true });
  });
  route('POST', '/admin/api/reviews/:id', async (req, res, { params }) => {
    const s = requireRole(req, 'reviewer', { mutate: true });
    const body = await readJson(req);
    const t = db.get("SELECT * FROM review_task WHERE id = ? AND status = 'open'", Number(params.id));
    if (!t) throw new HttpError(404, 'Open review not found');
    if (!['approve', 'reject'].includes(body.decision)) throw new HttpError(400, 'decision must be approve or reject');
    const notes = str(body.notes, 1000, 'notes');
    const f = db.get('SELECT * FROM flash WHERE id = ?', t.flash_id);
    db.run('UPDATE review_task SET status=?, resolved_at=?, resolved_by=?, notes=? WHERE id=?',
      body.decision === 'approve' ? 'approved' : 'rejected', new Date().toISOString(), s.u, notes, t.id);
    if (body.decision === 'reject') setFlashStatus(f, 'retracted', `user:${s.u}`, `review_rejected: ${notes || 'no notes'}`);
    else await buildFlash(db, f.event_id, { cfg, reason: 'review_approved', actor: `user:${s.u}` });
    audit(db, s.u, `review_${body.decision}`, f.event_key, { reason: t.reason, notes });
    send(res, 200, { ok: true });
  });
  route('POST', '/admin/api/flashes/:key/edit', async (req, res, { params }) => {
    const s = requireRole(req, 'reviewer', { mutate: true });
    const body = await readJson(req);
    const f = getFlashRow(decodeURIComponent(params.key));
    const reason = str(body.reason, 300, 'reason', { required: true });
    const ov = {};
    for (const [k, max] of [['headline_en', 200], ['summary_en', 500], ['why_it_matters', 300], ['caveat', 200]]) {
      const v = str(body[k], max, k);
      if (v) ov[k] = v;
    }
    const prev = db.get('SELECT override_json FROM news_event WHERE id = ?', f.event_id).override_json;
    db.run('UPDATE news_event SET override_json = ? WHERE id = ?', Object.keys(ov).length ? JSON.stringify(ov) : null, f.event_id);
    const r = await buildFlash(db, f.event_id, { cfg, reason: `editor_correction: ${reason}`, actor: `user:${s.u}` });
    audit(db, s.u, 'flash_edit', f.event_key, { before: prev ? JSON.parse(prev) : null, after: ov, reason });
    send(res, 200, { ok: true, revision: r.revision });
  });
  route('POST', '/admin/api/flashes/:key/evidence', async (req, res, { params }) => {
    const s = requireRole(req, 'reviewer', { mutate: true });
    const body = await readJson(req);
    const f = getFlashRow(decodeURIComponent(params.key));
    if (!['official_record', 'conflicting_report'].includes(body.kind)) throw new HttpError(400, 'kind must be official_record or conflicting_report');
    const url = str(body.url, 2000, 'url', { required: true });
    const description = str(body.description, 500, 'description', { required: true });
    if (body.kind === 'official_record' && !isOfficialUrl(url)) throw new HttpError(400, 'Official records must be https links on an official Indian government domain (gov.in, nic.in, sansad.in)');
    if (!isSafeHttpUrl(url)) throw new HttpError(400, 'url must be http(s)');
    db.run('INSERT INTO claim_evidence(event_id, kind, url, description, added_by, added_at) VALUES (?,?,?,?,?,?)',
      f.event_id, body.kind, url, description, s.u, new Date().toISOString());
    const r = await buildFlash(db, f.event_id, { cfg, reason: `evidence_added:${body.kind}`, actor: `user:${s.u}` });
    audit(db, s.u, 'evidence_add', f.event_key, { kind: body.kind, url });
    send(res, 200, { ok: true, revision: r.revision });
  });
  route('POST', '/admin/api/flashes/:key/retract', async (req, res, { params }) => {
    const s = requireRole(req, 'reviewer', { mutate: true });
    const body = await readJson(req);
    const reason = str(body.reason, 300, 'reason', { required: true });
    const f = getFlashRow(decodeURIComponent(params.key));
    setFlashStatus(f, 'retracted', `user:${s.u}`, `retracted: ${reason}`);
    audit(db, s.u, 'flash_retract', f.event_key, { reason });
    send(res, 200, { ok: true });
  });
  route('POST', '/admin/api/flashes/:key/restore', async (req, res, { params }) => {
    const s = requireRole(req, 'admin', { mutate: true });
    const f = getFlashRow(decodeURIComponent(params.key));
    setFlashStatus(f, 'published', `user:${s.u}`, 'restored_by_admin');
    await buildFlash(db, f.event_id, { cfg, reason: 'restored', actor: `user:${s.u}` });
    audit(db, s.u, 'flash_restore', f.event_key);
    send(res, 200, { ok: true });
  });
  route('POST', '/admin/api/flashes/:key/reprocess', (req, res, { params }) => {
    const s = requireRole(req, 'admin', { mutate: true });
    const f = getFlashRow(decodeURIComponent(params.key));
    db.run('UPDATE news_event SET synth_source_count = 0 WHERE id = ?', f.event_id);
    enqueue(db, 'rebuild_flash', { eventId: f.event_id, reason: 'manual_reprocess', actor: `user:${s.u}` }, { dedupeKey: `rebuild:${f.event_id}`, requeueIfFinished: true });
    audit(db, s.u, 'flash_reprocess', f.event_key);
    send(res, 202, { ok: true, queued: true });
  });

  async function handler(req, res) {
    const started = Date.now();
    let url;
    try { url = new URL(req.url, 'http://local'); } catch { return send(res, 400, { error: 'Bad URL' }); }
    try {
      if (url.pathname.startsWith('/static/')) {
        const file = path.normalize(path.join(PUBLIC_DIR, url.pathname.slice(8)));
        if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file)) throw new HttpError(404, 'Not found');
        res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'public, max-age=300' });
        return fs.createReadStream(file).pipe(res);
      }
      // Public, read-only, credential-free data may be read cross-origin (e.g. by the standalone page). Never admin or metrics.
      if (req.method === 'GET' && url.pathname.startsWith('/api/') && url.pathname !== '/api/metrics') res.setHeader('access-control-allow-origin', '*');
      if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/health') && url.pathname !== '/api/stream') {
        if (!apiLimit(clientIp(req))) throw new HttpError(429, 'Rate limit exceeded');
      }
      for (const r of routes) {
        if (r.method !== req.method && !(req.method === 'HEAD' && r.method === 'GET')) continue;
        const m = url.pathname.match(r.re);
        if (m) return await r.handler(req, res, { url, params: m.groups || {} });
      }
      throw new HttpError(404, 'Not found');
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status >= 500) {
        logger.error('request failed', { path: url.pathname, error: e });
        // Error tracking: collapse into one open admin alert; notify the webhook at most every 10 minutes.
        try { raiseAlert(db, 'error', 'http_5xx', null, `Server error on ${req.method} ${url.pathname}: ${String(e.message).slice(0, 200)}`); } catch { /* db down */ }
        if (Date.now() - lastErrorNotify > 600_000) { lastErrorNotify = Date.now(); notifyAlert(cfg, `HTTP 500 on ${url.pathname}: ${String(e.message).slice(0, 200)}`); }
      }
      if (!res.headersSent) send(res, status, { error: status >= 500 ? 'Internal error' : e.message });
    } finally {
      const c = `${String(res.statusCode)[0]}xx`; if (c in httpCounts) httpCounts[c]++;
      if (url.pathname !== '/api/stream') logger.debug('req', { m: req.method, p: url.pathname, ms: Date.now() - started });
    }
  }

  const server = http.createServer(handler);
  server.on('close', () => { clearInterval(sseTimer); clearInterval(statusTimer); clearInterval(pingTimer); for (const c of sseClients) c.end(); });
  server.closeAll = () => { for (const c of sseClients) c.end(); sseClients.clear(); server.close(); };
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = openDb(defaultConfig.databasePath, 'web');
  const server = createServer({ db });
  server.listen(defaultConfig.port, () => logger.info('web listening', { port: defaultConfig.port }));
  const stop = () => { server.closeAll(); setTimeout(() => process.exit(0), 500).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
