'use strict';
// Alertes hors du téléphone : quand une app plante, ne répond plus, qu'une mise à jour est annulée ou
// qu'une tâche planifiée échoue, StackDroid prévient aussi par Telegram, Discord, ntfy (notification sur
// n'importe quel téléphone ou ordinateur) ou un webhook HTTP à vous. Pratique quand le téléphone-serveur
// est dans un tiroir.
//
// Réglages dans settings.json (clé « alerts ») ; les tokens ne sortent jamais de l'API (masqués).
const settings = require('./settings');
const bus = require('./events');
const log = require('./logger');

const MASK = '••••••';
const LEVELS = ['info', 'warn', 'error'];
const SECRET_KEYS = { telegram: ['botToken'], discord: ['url'], ntfy: ['token'], webhook: ['url'] };
// pas plus d'une alerte identique toutes les 5 minutes (une app qui plante en boucle)
const DEDUP_MS = 5 * 60 * 1000;

function conf() { return settings.get('alerts', {}) || {}; }

/** Vue publique : secrets masqués. */
function view() {
  const c = conf(); const out = { level: c.level || 'error', channels: {} };
  for (const [k, ch] of Object.entries(c.channels || {})) {
    const v = { ...ch };
    for (const s of SECRET_KEYS[k] || []) if (v[s]) v[s] = MASK;
    out.channels[k] = v;
  }
  return out;
}

function update(body = {}) {
  const c = conf(); const channels = { ...(c.channels || {}) };
  if (body.level !== undefined) {
    if (!LEVELS.includes(body.level)) throw Object.assign(new Error('Niveau invalide'), { status: 400 });
    c.level = body.level;
  }
  for (const [k, v] of Object.entries(body.channels || {})) {
    if (!SECRET_KEYS[k]) throw Object.assign(new Error(`Canal inconnu : ${k}`), { status: 400 });
    if (v === null) { delete channels[k]; continue; }
    const cur = { ...(channels[k] || {}) };
    for (const [f, val] of Object.entries(v)) {
      if (val === MASK) continue; // valeur masquée renvoyée telle quelle : on garde l'ancienne
      cur[f] = typeof val === 'boolean' ? val : String(val ?? '').trim();
    }
    if (cur.enabled === undefined) cur.enabled = true;
    validate(k, cur);
    channels[k] = cur;
  }
  c.channels = channels;
  settings.set('alerts', c);
  return view();
}

function validate(k, c) {
  const bad = (m) => { throw Object.assign(new Error(m), { status: 400 }); };
  const url = (u) => { try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) throw 0; } catch (_) { bad('Adresse invalide (https://…)'); } };
  if (k === 'telegram') { if (!c.botToken || !/^\d+:[\w-]+$/.test(c.botToken)) bad('Token du bot Telegram invalide (123456:ABC…)'); if (!c.chatId) bad('Identifiant de discussion (chat id) manquant'); }
  if (k === 'discord') { url(c.url); if (!/discord(app)?\.com\/api\/webhooks\//.test(c.url)) bad('Adresse de webhook Discord attendue (…/api/webhooks/…)'); }
  if (k === 'ntfy') { if (!c.topic || !/^[\w-]{1,64}$/.test(c.topic)) bad('Sujet ntfy invalide (lettres, chiffres, - _)'); if (c.server) url(c.server); }
  if (k === 'webhook') url(c.url);
}

const ICON = { error: '🔴', warn: '🟠', info: '🟢' };

async function post(url, body, headers = {}) {
  const r = await fetch(url, { method: 'POST', headers: { 'User-Agent': 'StackDroid', ...headers }, body, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}${r.status === 401 || r.status === 403 ? ' (token refusé)' : r.status === 404 ? ' (adresse introuvable)' : ''}`);
}

async function sendTo(k, c, ev) {
  const title = `StackDroid${ev.app ? ` · ${ev.app}` : ''}`;
  const text = `${ICON[ev.level] || ''} ${ev.message}`.trim();
  if (k === 'telegram') {
    const api = process.env.DROIDNODE_TELEGRAM_API || 'https://api.telegram.org';
    return post(`${api}/bot${c.botToken}/sendMessage`, JSON.stringify({ chat_id: c.chatId, text: `${title}\n${text}`, disable_web_page_preview: true }), { 'Content-Type': 'application/json' });
  }
  if (k === 'discord') return post(c.url, JSON.stringify({ username: 'StackDroid', content: `**${title}**\n${text}` }), { 'Content-Type': 'application/json' });
  if (k === 'ntfy') {
    const server = (c.server || 'https://ntfy.sh').replace(/\/$/, '');
    return post(`${server}/${c.topic}`, ev.message, {
      Title: encodeURIComponent(title).length === title.length ? title : 'StackDroid', Priority: ev.level === 'error' ? 'high' : 'default', Tags: ev.level === 'error' ? 'warning' : 'white_check_mark',
      ...(c.token ? { Authorization: `Bearer ${c.token}` } : {}),
    });
  }
  if (k === 'webhook') return post(c.url, JSON.stringify({ source: 'stackdroid', ...ev }), { 'Content-Type': 'application/json' });
  return undefined;
}

const recent = new Map();
/** Envoie un événement à tous les canaux actifs ; renvoie { canal: 'ok' | message d'erreur }. */
async function dispatch(ev, { force = false } = {}) {
  const c = conf(); const out = {};
  for (const [k, ch] of Object.entries(c.channels || {})) {
    if (!ch.enabled && !force) continue;
    try { await sendTo(k, ch, ev); out[k] = 'ok'; } catch (e) { out[k] = e.message; log.warn('alertes', `${k} : ${e.message}`); }
  }
  return out;
}

function shouldSend(ev) {
  const c = conf();
  if (!Object.values(c.channels || {}).some((x) => x.enabled)) return false;
  const min = LEVELS.indexOf(c.level || 'error');
  // niveau « info » : seulement les événements notables (notifications Android : mises à jour…), pas le bruit
  if (LEVELS.indexOf(ev.level) < min) return false;
  if (ev.level === 'info' && !ev.notify) return false;
  const key = `${ev.type}|${ev.app}|${ev.message}`;
  const last = recent.get(key);
  if (last && Date.now() - last < DEDUP_MS) return false;
  recent.set(key, Date.now());
  if (recent.size > 500) recent.clear();
  return true;
}

function start() {
  bus.on('event', (ev) => { if (shouldSend(ev)) dispatch(ev).catch(() => {}); });
}

function test() {
  return dispatch({ id: 0, at: new Date().toISOString(), type: 'test', app: null, level: 'info', message: 'Test : les alertes StackDroid arrivent bien ici.' }, { force: true });
}

module.exports = { view, update, start, test, dispatch, MASK };
