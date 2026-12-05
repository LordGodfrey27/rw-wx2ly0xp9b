// Watchlist alerts via a Telegram bot the owner created. The bot token is a GitHub secret (TELEGRAM_BOT_TOKEN).
// Recipient: TELEGRAM_CHAT_ID if set; otherwise the FIRST private chat that messaged the bot is adopted and kept
// (later strangers who find the bot are ignored). Only stories first published in the last 30 minutes are alerted.
import fs from 'node:fs';
import path from 'node:path';
import { compileTerms, matchWatch } from '../lib/watch.js';
import { logger } from '../lib/logger.js';

const API = 'https://api.telegram.org';
const html = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function loadWatchlist(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'config', 'watchlist.json'), 'utf8')).terms || []; } catch { return []; }
}

async function tg(token, method, body, fetchImpl) {
  const r = await fetchImpl(`${API}/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Telegram ${method}: ${String(j.description || r.status).slice(0, 120)}`);
  return j.result;
}

async function resolveChat(db, token, env, fetchImpl) {
  if (env.TELEGRAM_CHAT_ID) return { id: env.TELEGRAM_CHAT_ID, how: 'configured' };
  const saved = db.get("SELECT v FROM meta WHERE k = 'telegram_chat'");
  if (saved) return { ...JSON.parse(saved.v), how: 'saved' };
  const updates = await tg(token, 'getUpdates', { allowed_updates: ['message'], timeout: 0 }, fetchImpl);
  const first = updates.map((u) => u.message?.chat).find((c) => c && c.type === 'private');
  if (!first) return null;
  const chat = { id: String(first.id), name: [first.first_name, first.last_name].filter(Boolean).join(' ') || first.username || 'private chat' };
  db.run("INSERT OR REPLACE INTO meta(k, v) VALUES ('telegram_chat', ?)", JSON.stringify(chat));
  await tg(token, 'sendMessage', { chat_id: chat.id, text: 'Live Wire alerts are connected. You will get a message when a new story matches your watchlist.' }, fetchImpl);
  return { ...chat, how: 'adopted' };
}

export function formatAlert(f, terms) {
  const when = f.published_at ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(f.published_at)) : '';
  const outlets = [f.source?.name, ...(f.related_sources || []).map((s) => s.name)].filter((v, i, a) => v && a.indexOf(v) === i);
  return [`🔔 <b>${html(terms.join(', '))}</b>`, `<b>${html(f.headline_en)}</b>`,
    html([outlets[0] + (outlets.length > 1 ? ` +${outlets.length - 1}` : ''), when && `${when} IST`].filter(Boolean).join(' · ')),
    ...(f.key_points || []).slice(0, 3).map((k) => `• ${html(k)}`),
    f.source?.url && /^https?:\/\//.test(f.source.url) ? `<a href="${html(f.source.url)}">Read at ${html(f.source.name || 'source')}</a>` : ''].filter(Boolean).join('\n');
}

export async function runAlerts(db, cfg, { env = process.env, fetchImpl = fetch, now = Date.now() } = {}) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const terms = compileTerms(loadWatchlist(cfg.root));
  if (!token) return { status: 'not_configured', terms: terms.length };
  if (!terms.length) return { status: 'no_terms' };
  let chat;
  try { chat = await resolveChat(db, token, env, fetchImpl); } catch (e) { return { status: 'error', error: e.message }; }
  if (!chat) return { status: 'waiting_for_hi', terms: terms.length };
  const since = new Date(now - 30 * 60_000).toISOString();
  const rows = db.all(`SELECT f.payload_json FROM flash f LEFT JOIN alert_sent s ON s.event_key = f.event_key
      WHERE f.status = 'published' AND f.is_demo = 0 AND s.event_key IS NULL AND f.sort_at >= ? ORDER BY f.sort_at ASC LIMIT 200`, since);
  let sent = 0; let errors = 0;
  for (const r of rows) {
    const f = JSON.parse(r.payload_json);
    const m = matchWatch(f, terms);
    if (!m.length) continue;
    if (sent >= 10) break;
    try {
      await tg(token, 'sendMessage', { chat_id: chat.id, text: formatAlert(f, m), parse_mode: 'HTML', link_preview_options: { is_disabled: true } }, fetchImpl);
      db.run('INSERT OR IGNORE INTO alert_sent(event_key, terms, sent_at) VALUES (?,?,?)', f.event_key, m.join('|'), new Date().toISOString());
      sent++;
    } catch (e) { errors++; logger.warn('telegram alert failed', { error: e.message }); if (errors >= 2) break; }
  }
  return { status: 'ok', chat: chat.how === 'adopted' ? `connected to ${chat.name}` : chat.how, terms: terms.length, sent, errors };
}
